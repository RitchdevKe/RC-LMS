import { installInstalments } from '../domain/instalments.js';
import { ensureChartOfAccounts } from '../domain/ledgerEngine.js';
import {installPaymentNotices} from '../domain/paymentNotices.js';
import {installLoanAccounts} from '../domain/loanAccounts.js';
import { hashPassword } from '../domain/passwords.js';
import { installRecordProvenance } from './provenance.js';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { followUpOwnershipReview } from './followupOwnership.js';
import { installProductLinks } from '../domain/products.js';
import { SCHEMA_SQL, APPLICATION_SOURCE_TRIGGER } from './schema.js';
import { calculateKenyaPayroll } from '../domain/kenyaPayroll.js';

let dbInstance: DatabaseSync | null = null;
const txDepthMap = new WeakMap<DatabaseSync, number>();

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

// Demo fixtures must never be recreated by migrations on a persistent database.
export function allowsDemoData(db: DatabaseSync): boolean {
  return process.env.NODE_ENV !== 'production' &&
    db.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get()?.file === '';
}

function applyIdempotentMigrations(db: DatabaseSync): void {
  const allowExamples = allowsDemoData(db);
  for (const [key, value] of [['SA_WINDOW_START_DAY','15'], ['SA_WINDOW_END_DAY','20']]) {
    db.prepare('UPDATE config_register SET value=?, version=version+1 WHERE key=? AND value<>?').run(value,key,value);
  }
  db.prepare("UPDATE config_register SET value='*658*3#', version=version+1 WHERE key='CONST_USSD_SHORTCODE' AND value='*384*74#'").run();
  if (!hasColumn(db, 'reconciliation_entries', 'imported_by')) db.exec('ALTER TABLE reconciliation_entries ADD COLUMN imported_by TEXT');
  if (!hasColumn(db, 'split_payment_mandates', 'setup_preferences')) {
    db.exec("ALTER TABLE split_payment_mandates ADD COLUMN setup_preferences TEXT");
  }
  if (!hasColumn(db, 'verification_checks', 'findings_json')) db.exec('ALTER TABLE verification_checks ADD COLUMN findings_json TEXT');
  if (!hasColumn(db, 'sessions', 'portal_grant_id')) db.exec('ALTER TABLE sessions ADD COLUMN portal_grant_id TEXT');
  if (!hasColumn(db, 'sessions', 'preview_owner_id')) db.exec('ALTER TABLE sessions ADD COLUMN preview_owner_id TEXT REFERENCES users(id)');
  if (!hasColumn(db, 'sessions', 'preview_return_hash')) db.exec('ALTER TABLE sessions ADD COLUMN preview_return_hash TEXT');
  if (!hasColumn(db, 'users', 'must_change_password')) {
    runInTx(db, () => {
      db.exec(`ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE sessions ADD COLUMN login_activity_id TEXT;
        DELETE FROM sessions;
        UPDATE users SET must_change_password=1 WHERE status='ACTIVE';
        INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,reason,created_at)
          SELECT 'aud_'||lower(hex(randomblob(12))),'access-phase-1','SYSTEM:access-migration','SYSTEM',portal,
            'PASSWORD_CHANGE_REQUIRED','USER',id,'Private password required after next OTP',strftime('%Y-%m-%dT%H:%M:%fZ','now')
          FROM users WHERE status='ACTIVE';`);
      const legacy = db.prepare("SELECT id,password_hash FROM users WHERE length(password_hash)=64 AND password_hash NOT GLOB '*[^a-f0-9]*'").all();
      for (const row of legacy) {
        db.prepare('UPDATE users SET password_hash=? WHERE id=?')
          .run('legacy-' + hashPassword(String(row.password_hash)),row.id);
      }
    });
  }
  // Credentials assigned on persistent installations are temporary. A
  // verified owner change clears the flag in the same UPDATE as the new hash.
  if (db.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get()?.file) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS private_password_on_create AFTER INSERT ON users
      WHEN NEW.must_change_password=0
      BEGIN UPDATE users SET must_change_password=1 WHERE id=NEW.id; END;
      CREATE TRIGGER IF NOT EXISTS private_password_on_reset AFTER UPDATE OF password_hash ON users
      WHEN NEW.password_hash<>OLD.password_hash AND OLD.must_change_password=0
      BEGIN
        UPDATE users SET must_change_password=1 WHERE id=NEW.id;
        DELETE FROM sessions WHERE user_id=NEW.id OR preview_owner_id=NEW.id;
      END;`);
  }
  // Version only the active policy. Historical advances retain their booked fees.
  if (db.prepare("SELECT 1 FROM products WHERE family='SALARY_ADVANCE' AND status='ACTIVE'").get() &&
      !db.prepare("SELECT 1 FROM audit_events WHERE correlation_id='sa-tiers-20261217'").get()) {
    runInTx(db,()=>{
      const now=new Date().toISOString();
      const products=db.prepare("SELECT id,fee_bps,version FROM products WHERE family='SALARY_ADVANCE' AND status='ACTIVE'").all();
      for (const product of products) {
        db.prepare('UPDATE products SET fee_bps=1000,version=version+1 WHERE id=?').run(product.id);
        db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,before_json,after_json,reason,created_at)
          VALUES(?,'sa-tiers-20261217','SYSTEM:pricing-migration','SYSTEM','ADMIN','PRODUCT_PRICING_VERSIONED','PRODUCT',?,?,?,?,?)`)
          .run(newId('aud'),product.id,JSON.stringify({version:product.version,feeBps:product.fee_bps}),
            JSON.stringify({version:Number(product.version)+1,feeBps:1000,tiersKes:[3000,5000,7500,10000]}),
            'Apply ten percent processing fee to new salary advances',now);
      }
      db.prepare(`UPDATE config_register SET value='1000',description='Salary advance processing fee in basis points',version=version+1,
        updated_by='SYSTEM:pricing-migration',updated_at=? WHERE key='SA_PROCESSING_FEE_BPS'`).run(now);
    });
  }
  // Update product metadata only. Existing advances retain their issued limits and fees.
  for (const p of db.prepare("SELECT id,rules_json,version FROM products WHERE family='SALARY_ADVANCE' AND json_valid(rules_json) AND json_extract(rules_json,'$.capRule')='ONE_THIRD_NET_SALARY'").all()) {
    runInTx(db,()=>{
      const rules={...JSON.parse(String(p.rules_json)),capRule:'FIXED_NET_PAY_BANDS',stepKes:1000};
      db.prepare('UPDATE products SET rules_json=?,version=version+1 WHERE id=?').run(JSON.stringify(rules),p.id);
      db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,before_json,after_json,reason,created_at)
        VALUES(?,'sa-net-bands','SYSTEM:policy-migration','SYSTEM','ADMIN','PRODUCT_RULES_UPDATED','PRODUCT',?,?,?,?,?)`)
        .run(newId('aud'),p.id,p.rules_json,JSON.stringify(rules),'Fixed monthly net salary bands for new advances',new Date().toISOString());
    });
  }
  // Old browser-wide tokens have no reliable activity time or per-tab owner.
  if (!hasColumn(db, 'sessions', 'last_activity_ms')) {
    runInTx(db, () => {
      db.exec('ALTER TABLE sessions ADD COLUMN last_activity_ms INTEGER NOT NULL DEFAULT 0');
      db.exec('DELETE FROM sessions WHERE last_activity_ms=0');
    });
  }
  db.exec("INSERT OR IGNORE INTO ledger_accounts (code,name,account_type,normal_balance) VALUES ('5050','M-Pesa B2C Test Expense','EXPENSE','DEBIT')");
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS session_per_owner ON sessions(COALESCE(preview_owner_id,user_id))');
  if (!hasColumn(db, 'report_schedules', 'next_due_at')) {
    db.exec('ALTER TABLE report_schedules ADD COLUMN next_due_at TEXT');
    db.exec("UPDATE report_schedules SET status='PAUSED' WHERE id IN ('sch_seed_1','sch_seed_2','sch_seed_3')");
  }
  if (!hasColumn(db, 'support_tasks', 'assigned_user_id')) {
    db.exec('ALTER TABLE support_tasks ADD COLUMN assigned_user_id TEXT REFERENCES users(id)');
    db.exec(`UPDATE support_tasks SET assigned_user_id = (
      SELECT MIN(id) FROM users WHERE portal='ADMIN' AND full_name=support_tasks.assigned_to HAVING COUNT(*)=1
    ) WHERE assigned_to IS NOT NULL`);
  }
  if (!hasColumn(db, 'support_communications', 'linked_case_id')) {
    db.exec('ALTER TABLE support_communications ADD COLUMN linked_case_id TEXT REFERENCES support_cases(id)');
  }
  for (const column of ['source_type', 'source_id', 'source_ref']) {
    if (!hasColumn(db, 'commission_accruals', column)) db.exec('ALTER TABLE commission_accruals ADD COLUMN '+column+' TEXT');
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS commission_disbursement_source ON commission_accruals(source_type,source_id) WHERE source_id IS NOT NULL');
  // 1. Monthly pricing + Access & Maintenance Fee columns on products & facilities
  if (!hasColumn(db, 'products', 'access_fee_bps')) {
    db.exec(`ALTER TABLE products ADD COLUMN access_fee_bps INTEGER NOT NULL DEFAULT 0`);
  }
  if (!hasColumn(db, 'products', 'maintenance_fee_bps')) {
    db.exec(`ALTER TABLE products ADD COLUMN maintenance_fee_bps INTEGER NOT NULL DEFAULT 0`);
  }
  if (!hasColumn(db, 'products', 'interest_period')) {
    db.exec(`ALTER TABLE products ADD COLUMN interest_period TEXT NOT NULL DEFAULT 'MONTHLY'`);
  }

  if (!hasColumn(db, 'facilities', 'access_fee_bps')) {
    db.exec(`ALTER TABLE facilities ADD COLUMN access_fee_bps INTEGER NOT NULL DEFAULT 0`);
  }
  if (!hasColumn(db, 'facilities', 'maintenance_fee_bps')) {
    db.exec(`ALTER TABLE facilities ADD COLUMN maintenance_fee_bps INTEGER NOT NULL DEFAULT 0`);
  }
  if (!hasColumn(db, 'facilities', 'interest_period')) {
    db.exec(`ALTER TABLE facilities ADD COLUMN interest_period TEXT NOT NULL DEFAULT 'MONTHLY'`);
  }

  // 2. Affiliate configurable rate (0.25%–1.00%, 25–100 bps) & product family on commission accruals
  if (!hasColumn(db, 'affiliates', 'commission_rate_bps')) {
    db.exec(`ALTER TABLE affiliates ADD COLUMN commission_rate_bps INTEGER NOT NULL DEFAULT 100`);
  }
  if (!hasColumn(db, 'commission_accruals', 'product_family')) {
    db.exec(`ALTER TABLE commission_accruals ADD COLUMN product_family TEXT NOT NULL DEFAULT 'PAYROLL_FINANCING'`);
  }

  // 2b. Shareable invoice metadata columns (Email, WhatsApp, SMS, Link sharing & custom line items)
  if (!hasColumn(db, 'payment_receipts', 'ptp_id')) {
    db.exec('ALTER TABLE payment_receipts ADD COLUMN ptp_id TEXT REFERENCES collection_ptps(id)');
    db.exec("UPDATE payment_receipts AS r SET ptp_id = (SELECT p.id FROM collection_ptps p WHERE p.facility_id = r.facility_id AND r.proof_notes = 'Settlement of ' || p.ptp_no) WHERE r.proof_notes LIKE 'Settlement of PTP-%'");
  }
  if (!hasColumn(db, 'payment_receipts', 'invoice_id')) {
    db.exec('ALTER TABLE payment_receipts ADD COLUMN invoice_id TEXT REFERENCES invoices(id)');
    db.exec(`UPDATE payment_receipts AS r SET invoice_id = (
      SELECT i.id FROM invoices i WHERE i.facility_id = r.facility_id
        AND (r.proof_notes = 'Settlement against ' || i.invoice_no OR substr(r.proof_notes, -length('[INV:' || i.id || ']')) = '[INV:' || i.id || ']')
    ) WHERE proof_notes IS NOT NULL`);
  }
  if (!hasColumn(db, 'invoices', 'salary_advance_id')) {
    db.exec('ALTER TABLE invoices ADD COLUMN salary_advance_id TEXT REFERENCES salary_advances(id)');
    db.exec(`UPDATE invoices AS i SET salary_advance_id = (
      SELECT sa.id FROM audit_events a JOIN salary_advances sa ON sa.id = json_extract(a.after_json, '$.salaryAdvanceId')
      WHERE a.action = 'EMPLOYER_RECOVERY_INVOICE_ISSUED' AND a.entity_type = 'INVOICE' AND a.entity_id = i.id AND sa.sme_id = i.obligor_id LIMIT 1
    ) WHERE product_family = 'SALARY_ADVANCE' AND facility_id IS NULL`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_invoices_salary_advance ON invoices(salary_advance_id)');
  if (!hasColumn(db, 'invoices', 'share_token')) {
    db.exec(`ALTER TABLE invoices ADD COLUMN share_token TEXT`);
  }
  if (!hasColumn(db, 'invoices', 'recipient_email')) {
    db.exec(`ALTER TABLE invoices ADD COLUMN recipient_email TEXT`);
  }
  if (!hasColumn(db, 'invoices', 'recipient_phone')) {
    db.exec(`ALTER TABLE invoices ADD COLUMN recipient_phone TEXT`);
  }
  if (!hasColumn(db, 'invoices', 'line_items_json')) {
    db.exec(`ALTER TABLE invoices ADD COLUMN line_items_json TEXT`);
  }
  if (!hasColumn(db, 'invoices', 'last_shared_at')) {
    db.exec(`ALTER TABLE invoices ADD COLUMN last_shared_at TEXT`);
  }
  if (!hasColumn(db, 'invoices', 'share_count')) {
    db.exec(`ALTER TABLE invoices ADD COLUMN share_count INTEGER NOT NULL DEFAULT 0`);
  }
  if (!hasColumn(db, 'documents', 'notes')) {
    db.exec(`ALTER TABLE documents ADD COLUMN notes TEXT`);
  }

  if (allowExamples) {
    // 3. Migrate pre-existing annual product rates to monthly policy defaults (idempotent)
    const legacyAnnual = db
      .prepare(`SELECT COUNT(*) AS cnt FROM products WHERE interest_rate_bps >= 1000 OR (id = 'prd_sa' AND fee_bps = 500)`)
      .get() as { cnt: number };
    if (legacyAnnual.cnt > 0) {
      db.prepare(`UPDATE products SET interest_rate_bps = 300, interest_period = 'MONTHLY', access_fee_bps = 0, maintenance_fee_bps = 0 WHERE family IN ('WORKING_CAPITAL','DIGITAL_INFRASTRUCTURE') AND interest_rate_bps >= 1000`).run();
      db.prepare(`UPDATE products SET interest_rate_bps = 350, interest_period = 'MONTHLY', access_fee_bps = 0, maintenance_fee_bps = 0 WHERE family = 'PAYROLL_FINANCING' AND interest_rate_bps >= 1000`).run();
      db.prepare(`UPDATE products SET interest_rate_bps = 0, fee_bps = 1000, interest_period = 'MONTHLY', access_fee_bps = 0, maintenance_fee_bps = 0 WHERE family = 'SALARY_ADVANCE' AND fee_bps = 500`).run();
      db.prepare(`UPDATE facilities SET interest_rate_bps = 350, interest_period = 'MONTHLY' WHERE product_family = 'PAYROLL_FINANCING' AND interest_rate_bps >= 1000`).run();
      db.prepare(`UPDATE facilities SET interest_rate_bps = 300, interest_period = 'MONTHLY' WHERE product_family IN ('WORKING_CAPITAL','DIGITAL_INFRASTRUCTURE') AND interest_rate_bps >= 1000`).run();
      db.prepare(`UPDATE config_register SET value = '1000', description = 'Salary Advance processing fee in basis points (1000 = 10%)' WHERE key = 'SA_PROCESSING_FEE_BPS' AND value = '500'`).run();
      db.prepare(`UPDATE config_register SET description = 'Year 1 affiliate commission ceiling (1.00% max; range 0.25%–1.00% on Payroll Overdraft & Salary Advances only)' WHERE key = 'AFF_YEAR1_BPS'`).run();
    }

    // 4. Align legacy seeded commission rows on live DB with Year-1 Payroll Overdraft & Salary Advance policy
    db.prepare(`UPDATE commission_accruals SET product_family = 'PAYROLL_FINANCING' WHERE facility_id LIKE 'fac_pf%'`).run();
    db.prepare(`UPDATE commission_accruals SET product_family = 'SALARY_ADVANCE' WHERE facility_id LIKE 'SA-%' OR facility_id LIKE 'sa_%'`).run();
    db.prepare(
      `UPDATE commission_accruals
       SET facility_id = 'fac_pf_1', product_family = 'PAYROLL_FINANCING', activation_year = 1, rate_bps = 100,
           commission_base_cents = 60000000, commission_amount_cents = 600000
       WHERE id = 'com_1' AND facility_id = 'fac_wc_1'`
    ).run();
    db.prepare(
      `UPDATE commission_accruals
       SET referral_id = 'ref_1', sme_id = 'sme_1', facility_id = 'SA-000001', product_family = 'SALARY_ADVANCE',
           activation_year = 1, rate_bps = 100, commission_base_cents = 1000000, commission_amount_cents = 10000
       WHERE id = 'com_3' AND facility_id = 'fac_di_1'`
    ).run();
  }

  // 5. Ensure sample outbound instructions, invoices & reconciliation entries exist on already-seeded live databases
  const hasUsers = (db.prepare(`SELECT COUNT(*) AS cnt FROM users`).get() as { cnt: number }).cnt > 0;
  if (hasUsers) {
    if (allowExamples) {
      const payInstrCount = (db.prepare(`SELECT COUNT(*) AS cnt FROM payment_instructions`).get() as { cnt: number }).cnt;
      if (payInstrCount === 0) {
        const now = new Date().toISOString();
        db.prepare(
          `INSERT OR IGNORE INTO payment_instructions (
            id, idempotency_key, direction, channel, source_type, source_id, counterparty_name, account_ref, amount_cents, provider_ref, status, created_by, created_at, updated_at
          ) VALUES
            ('pay_seed_1', 'seed_sa_1', 'OUTBOUND', 'MPESA_B2C', 'SALARY_ADVANCE', 'sa_seed_1', 'Kevin Otieno', '+254725667788', 925000, 'MPESA-SEED-KVN01', 'SUCCESS', 'usr_emp_1', ?, ?),
            ('pay_seed_2', 'seed_pb_1', 'OUTBOUND', 'BANK_TRANSFER', 'PAYROLL_BATCH', 'pb_seed_1', 'Savanna Fiber Ltd (5 Staff)', 'KCB-BULK-PB001', 65000000, 'PAY-PB-00001-BULK', 'SUCCESS', 'usr_admin_1', ?, ?),
            ('pay_seed_3', 'seed_wc_1', 'OUTBOUND', 'BANK_TRANSFER', 'FACILITY_DISBURSEMENT', 'fac_wc_1', 'Savanna Fiber Ltd', 'NCBA-0100442211', 550000000, 'RTGS-WC-2026-002', 'SUCCESS', 'usr_finance_1', ?, ?)`
        ).run(now, now, now, now, now, now);
      }
      const invCount = (db.prepare(`SELECT COUNT(*) AS cnt FROM invoices`).get() as { cnt: number }).cnt;
      if (invCount === 0) {
        const now = new Date().toISOString();
        db.prepare(
          `INSERT OR IGNORE INTO invoices (
            id, invoice_no, facility_id, obligor_type, obligor_id, obligor_name, product_family,
            billing_period, issue_date, due_date, principal_due_cents, interest_due_cents,
            processing_fee_cents, access_fee_cents, maintenance_fee_cents, total_amount_cents,
            paid_amount_cents, status, notes, created_by, created_at
          ) VALUES
            ('inv_seed_1', 'INV-2026-0001', 'fac_pf_1', 'SME', 'sme_1', 'Savanna Fiber Ltd', 'PAYROLL_FINANCING', '2026-11', '2026-11-01', '2026-11-24', 65000000, 2275000, 0, 0, 0, 67275000, 0, 'ISSUED', 'Monthly Payroll Overdraft statement (3.50% p.m.) — due before 25th rule', 'usr_finance_1', ?),
            ('inv_seed_2', 'INV-2026-0002', 'fac_wc_1', 'SME', 'sme_1', 'Savanna Fiber Ltd', 'WORKING_CAPITAL', '2026-11', '2026-11-01', '2026-12-05', 52400000, 12600000, 0, 0, 0, 65000000, 65000000, 'PAID', 'Working Capital monthly instalment (3.00% p.m.) — settled via KCB-EFT-882910', 'usr_finance_1', ?),
            ('inv_seed_3', 'INV-2026-0003', 'fac_di_1', 'SME', 'sme_2', 'Kifaru Cloud Networks', 'DIGITAL_INFRASTRUCTURE', '2026-11', '2026-11-01', '2026-11-30', 85000000, 34200000, 0, 0, 0, 119200000, 0, 'ISSUED', 'Digital Infrastructure rack facility instalment (3.00% p.m.)', 'usr_finance_1', ?),
            ('inv_seed_4', 'INV-2026-0004', 'fac_wc_2', 'SME', 'sme_3', 'Rift Valley Logistics', 'WORKING_CAPITAL', '2026-10', '2026-10-01', '2026-10-12', 45000000, 4350000, 0, 0, 0, 49350000, 0, 'OVERDUE', 'Overdue Working Capital monthly billing (35 DPD)', 'usr_finance_1', ?)`
        ).run(now, now, now, now);
      }
      const recCount = (db.prepare(`SELECT COUNT(*) AS cnt FROM reconciliation_entries`).get() as { cnt: number }).cnt;
      if (recCount === 0) {
        const now = new Date().toISOString();
        db.prepare(
          `INSERT OR IGNORE INTO reconciliation_entries (
            id, statement_ref, channel, direction, value_date, counterparty, amount_cents,
            matched_entity_type, matched_entity_id, matched_ref, variance_cents, match_status, notes, reconciled_by, created_at
          ) VALUES
            ('rec_seed_1', 'KCB-EFT-882910', 'BANK_TRANSFER', 'INBOUND', '2026-11-05', 'Savanna Fiber Ltd', 65000000, 'PAYMENT_RECEIPT', 'rcp_1', 'RCP-2026-001', 0, 'MATCHED', 'Auto-matched KCB EFT inflow to RCP-2026-001', 'usr_finance_1', ?),
            ('rec_seed_2', 'MPESA-PB-771829', 'MPESA', 'INBOUND', '2026-11-18', 'Unknown Paybill Remitter (0722***911)', 14500000, NULL, NULL, NULL, 14500000, 'UNMATCHED', 'Paybill inflow awaiting facility allocation in suspense 2200', NULL, ?),
            ('rec_seed_3', 'CHQ-004912-NCBA', 'CHEQUE', 'INBOUND', '2026-11-15', 'Savanna Fiber Ltd', 30000000, 'PAYMENT_RECEIPT', 'rcp_2', 'RCP-2026-002', 0, 'VARIANCE', 'Cheque deposited — pending 3-day clearing confirmation', NULL, ?)`
        ).run(now, now, now);
      }
      const riskDocCount = (db.prepare(`SELECT COUNT(*) AS cnt FROM credit_score_documents`).get() as { cnt: number }).cnt;
      if (riskDocCount === 0) {
        const appExists = db.prepare(`SELECT id FROM credit_applications WHERE id = 'app_pending_1'`).get();
        if (appExists) {
          const now = new Date().toISOString();
          db.prepare(
            `INSERT OR IGNORE INTO credit_score_documents (
              id, application_id, doc_category, policy_pillar, title, file_name, stored_path, mime_type,
              file_size_bytes, sha256_hash, coverage_months, source_provenance, review_status, review_notes,
              uploaded_by, reviewed_by, created_at, reviewed_at
            ) VALUES
              ('rdoc_seed_1', 'app_pending_1', 'BANK_STATEMENT', 'CAT1_STATEMENTS', 'KCB Corporate 12-Month Bank Statement', 'savanna_kcb_12m_2026.pdf', NULL, 'application/pdf', 482310, '9f3c7e1a84b20c6d11e2a7f45b8901c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8', 12, 'OFFICIAL_DIGITAL_EXPORT', 'VERIFIED', 'Reconciled opening/closing balances within 0.01% tolerance', 'Brian Ochieng', 'Brian Ochieng', ?, ?),
              ('rdoc_seed_2', 'app_pending_1', 'MPESA_STATEMENT', 'CAT1_STATEMENTS', 'Safaricom M-Pesa Paybill 12-Month Statement', 'savanna_mpesa_paybill_12m.csv', NULL, 'text/csv', 214900, '3a1d9b7c42e81f0a56b3c8d9e0f123456789abcdef0123456789abcdef012345', 12, 'OFFICIAL_DIGITAL_EXPORT', 'VERIFIED', 'Inter-account sweeps deduplicated against KCB corporate inflows', 'Brian Ochieng', 'Brian Ochieng', ?, ?),
              ('rdoc_seed_3', 'app_pending_1', 'COMPANY_CR12', 'CAT3_COMPANY', 'BRS CR12 & Certificate of Incorporation', 'savanna_cr12_2026.pdf', NULL, 'application/pdf', 196420, '7b4e2f901c3d5e6a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a', 0, 'CERTIFIED_REGISTRY_COPY', 'VERIFIED', 'Verified 2021 incorporation and 65%/35% beneficial ownership', 'Brian Ochieng', 'Brian Ochieng', ?, ?)`
          ).run(now, now, now, now, now, now);
        }
      }
    }

    // Backfill share tokens & contact info for any existing invoices without them
    const unsharedInvs = db
      .prepare(`SELECT id, obligor_type, obligor_id FROM invoices WHERE share_token IS NULL OR recipient_email IS NULL`)
      .all() as Array<{ id: string; obligor_type: string; obligor_id: string }>;
    for (const inv of unsharedInvs) {
      const token = `rcinv_${crypto.randomBytes(9).toString('hex')}`;
      let email: string | null = null;
      let phone: string | null = null;
      if (inv.obligor_type === 'SME') {
        const s = db.prepare(`SELECT primary_contact_email, primary_contact_phone FROM smes WHERE id = ?`).get(inv.obligor_id) as
          | { primary_contact_email: string; primary_contact_phone: string }
          | undefined;
        email = s?.primary_contact_email || null;
        phone = s?.primary_contact_phone || null;
      } else if (inv.obligor_type === 'INDIVIDUAL') {
        const ind = db.prepare(`SELECT email, phone FROM individual_customers WHERE id = ?`).get(inv.obligor_id) as
          | { email: string; phone: string }
          | undefined;
        email = ind?.email || null;
        phone = ind?.phone || null;
      }
      db.prepare(
        `UPDATE invoices
         SET share_token = COALESCE(share_token, ?),
             recipient_email = COALESCE(recipient_email, ?),
             recipient_phone = COALESCE(recipient_phone, ?)
         WHERE id = ?`
      ).run(token, email, phone, inv.id);
    }

    // Ensure new IFRS-9 / CBK impairment GL accounts exist on live DB
    db.prepare(`INSERT OR IGNORE INTO ledger_accounts (code, name, account_type, normal_balance) VALUES ('1290', 'Allowance for Credit Losses (IFRS 9 / CBK)', 'ASSET', 'CREDIT')`).run();
    db.prepare(`INSERT OR IGNORE INTO ledger_accounts (code, name, account_type, normal_balance) VALUES ('5030', 'Impairment & Credit Loss Provision Expense', 'EXPENSE', 'DEBIT')`).run();

    if (allowExamples) {
      // Seed initial Collections workbench records (PTP, collector action, escalation case) for overdue facility fac_wc_2 if empty
      const facOverdue = db.prepare(`SELECT id, obligor_name, obligor_id FROM facilities WHERE id = 'fac_wc_2'`).get() as
        | { id: string; obligor_name: string; obligor_id: string }
        | undefined;
      if (facOverdue) {
        const now = new Date().toISOString();
        const ptpCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM collection_ptps`).get() as { cnt: number }).cnt;
        if (ptpCnt === 0) {
          db.prepare(
            `INSERT OR IGNORE INTO collection_ptps (
              id, ptp_no, facility_id, obligor_name, promised_amount_cents, paid_amount_cents,
              promised_date, expected_channel, status, notes, assigned_to, created_by, created_at
            ) VALUES (
              'ptp_seed_1', 'PTP-2026-0001', 'fac_wc_2', 'Rift Valley Logistics', 49350000, 0,
              '2026-11-25', 'BANK_TRANSFER', 'OPEN',
              'Finance Director Esther Wanjiru committed to clear overdue October instalment upon Nakuru depot receivable settlement',
              'Josephat Ndegwa', 'usr_credit_1', ?
            )`
          ).run(now);
        }
        const actCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM collection_actions`).get() as { cnt: number }).cnt;
        if (actCnt === 0) {
          db.prepare(
            `INSERT OR IGNORE INTO collection_actions (
              id, facility_id, sme_id, action_type, channel, recipient, outcome, notes, next_followup_date, logged_by, created_at
            ) VALUES
              ('cact_seed_1', 'fac_wc_2', 'sme_3', 'CALL', 'PHONE', '+254711223344', 'PROMISE_OBTAINED', 'Spoke with Esther Wanjiru; confirmed EFT remittance of KES 493,500 by 25 Nov 2026.', '2026-11-25', 'Josephat Ndegwa', ?),
              ('cact_seed_2', 'fac_wc_2', 'sme_3', 'DEMAND_NOTICE', 'EMAIL', 'finance@riftlogistics.co.ke', 'SENT', 'Issued formal 35-DPD overdue demand notice with M-Pesa Paybill 4092811 & KCB EFT instructions.', '2026-11-24', 'Brian Ochieng', ?)`
          ).run(now, now);
        }
        const caseCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM collection_cases`).get() as { cnt: number }).cnt;
        if (caseCnt === 0) {
          db.prepare(
            `INSERT OR IGNORE INTO collection_cases (
              id, case_no, facility_id, stage, notice_issued_date, crb_notice_expiry_date,
              crb_dispute_hold, external_counsel, provision_cents, notes, updated_by, created_at, updated_at
            ) VALUES (
              'ccas_seed_1', 'COL-2026-0001', 'fac_wc_2', 'DEMAND_LETTER', '2026-11-12', NULL,
              0, NULL, 29000000,
              'Substandard 35 DPD (20% CBK provision benchmark); monitoring active PTP before issuing 30-day statutory CRB notice.',
              'Brian Ochieng', ?, ?
            )`
          ).run(now, now);
        }
      }
    }

    // 6. Operations Control Tower idempotent columns & starter enrichment
    if (!hasColumn(db, 'work_items', 'description')) {
      db.exec(`ALTER TABLE work_items ADD COLUMN description TEXT`);
    }
    if (!hasColumn(db, 'work_items', 'resolution_notes')) {
      db.exec(`ALTER TABLE work_items ADD COLUMN resolution_notes TEXT`);
    }
    if (!hasColumn(db, 'work_items', 'resolved_by')) {
      db.exec(`ALTER TABLE work_items ADD COLUMN resolved_by TEXT`);
    }
    if (!hasColumn(db, 'work_items', 'resolved_at')) {
      db.exec(`ALTER TABLE work_items ADD COLUMN resolved_at TEXT`);
    }
    if (!hasColumn(db, 'work_items', 'updated_at')) {
      db.exec(`ALTER TABLE work_items ADD COLUMN updated_at TEXT`);
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    if (allowExamples) {
      // Backfill realistic SLAs, descriptions & assignees on seeded work items if null
      const plus18h = new Date(nowMs + 18 * 3600_000).toISOString();
      const plus6h = new Date(nowMs + 6 * 3600_000).toISOString();
      const minus4h = new Date(nowMs - 4 * 3600_000).toISOString();

      db.prepare(
        `UPDATE work_items
         SET description = COALESCE(description, 'Review Policy v1.0 100-pt credit scorecard (82/100, Grade A-), verify 12-month KCB & M-Pesa statements, and present to Credit Committee for KES 4.5M iColo Cross-Connect approval.'),
             assigned_to = COALESCE(assigned_to, 'Brian Ochieng'),
             sla_due_at = COALESCE(sla_due_at, ?),
             updated_at = COALESCE(updated_at, ?)
         WHERE id = 'wrk_1'`
      ).run(plus18h, nowIso);

      db.prepare(
        `UPDATE work_items
         SET description = COALESCE(description, 'Verify 3-day NCBA clearing confirmation for CHQ-004912-NCBA (KES 300,000) before releasing GL 2200 suspense and reducing Savanna Fiber Payroll Overdraft DRW-00001.'),
             assigned_to = COALESCE(assigned_to, 'Catherine Muthoni'),
             sla_due_at = COALESCE(sla_due_at, ?),
             updated_at = COALESCE(updated_at, ?)
         WHERE id = 'wrk_2'`
      ).run(plus6h, nowIso);

      db.prepare(
        `UPDATE work_items
         SET description = COALESCE(description, '35 DPD Substandard Working Capital exposure (KES 1.45M). Track active PTP-2026-0001 (KES 493,500 due 25 Nov) and prepare 30-day statutory CBK CRB notice if dishonoured.'),
             assigned_to = COALESCE(assigned_to, 'Josephat Ndegwa'),
             sla_due_at = COALESCE(sla_due_at, ?),
             updated_at = COALESCE(updated_at, ?)
         WHERE id = 'wrk_3'`
      ).run(minus4h, nowIso);

      // Seed initial work_item_notes if empty
      const wrkNoteCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM work_item_notes`).get() as { cnt: number }).cnt;
      if (wrkNoteCnt === 0) {
        const wrkExists = db.prepare(`SELECT id FROM work_items WHERE id = 'wrk_2'`).get();
        if (wrkExists) {
          db.prepare(
            `INSERT OR IGNORE INTO work_item_notes (id, work_item_id, author_name, author_role, note_type, body, created_at)
             VALUES
               ('wn_seed_1', 'wrk_2', 'Catherine Muthoni', 'FINANCE_TREASURY', 'COMMENT', 'Deposit slip verified with NCBA Upper Hill branch; T+3 value date clearing expected today.', ?),
               ('wn_seed_2', 'wrk_3', 'Josephat Ndegwa', 'COLLECTIONS_OFFICER', 'ESCALATION', 'SLA breached at 35 DPD. Finance Director Esther Wanjiru issued PTP-2026-0001 for KES 493,500.', ?)`
          ).run(nowIso, nowIso);
        }
      }

      // Seed prior-day EOD Control Runbook sign-off if empty
      const rbCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM ops_runbook_runs`).get() as { cnt: number }).cnt;
      if (rbCnt === 0) {
        const prevDate = new Date(nowMs - 86400_000).toISOString().slice(0, 10);
        db.prepare(
          `INSERT OR IGNORE INTO ops_runbook_runs (
            id, run_no, run_date, overall_status, checks_json, manual_checklist_json, remarks, signed_off_by, signed_off_role, created_at
          ) VALUES (?, ?, ?, 'PASS_WITH_EXCEPTIONS', ?, ?, ?, 'Wanjiku Mwangi', 'SUPER_ADMIN', ?)`
        ).run(
          'rb_seed_1',
          `EOD-${prevDate}-01`,
          prevDate,
          JSON.stringify([
            { key: 'GL_BALANCE', label: 'General Ledger Trial Balance (DR = CR)', status: 'PASS' },
            { key: 'SA_WINDOW', label: 'Salary Advance 15th–20th Window Policy', status: 'PASS' },
            { key: 'CHEQUE_SUSPENSE', label: 'Uncleared Cheque Suspense Control (GL 1030 / 2200)', status: 'WARN' },
          ]),
          JSON.stringify([
            { label: 'Verified KCB & M-Pesa B2C float balances against bank portal', checked: true },
            { label: 'Confirmed all SME payroll batches adhere to 24th/before-25th maturity rule', checked: true },
            { label: 'Reviewed open exceptions & assigned SLA owners for next business day', checked: true },
          ]),
          'Prior-day EOD signed off cleanly; CHQ-004912-NCBA (KES 300,000) carried forward pending T+3 clearing.',
          new Date(nowMs - 86400_000).toISOString()
        );
      }
    }

    // 7. Collateral & Security Hub idempotent columns & realistic Kenya MPSR / FSV backfill
    if (!hasColumn(db, 'assets_collateral', 'haircut_pct')) {
      db.exec(`ALTER TABLE assets_collateral ADD COLUMN haircut_pct REAL NOT NULL DEFAULT 25`);
    }
    if (!hasColumn(db, 'assets_collateral', 'fsv_cents')) {
      db.exec(`ALTER TABLE assets_collateral ADD COLUMN fsv_cents INTEGER NOT NULL DEFAULT 0`);
    }
    if (!hasColumn(db, 'assets_collateral', 'mpsr_reg_no')) {
      db.exec(`ALTER TABLE assets_collateral ADD COLUMN mpsr_reg_no TEXT`);
    }
    if (!hasColumn(db, 'assets_collateral', 'insurance_expiry_date')) {
      db.exec(`ALTER TABLE assets_collateral ADD COLUMN insurance_expiry_date TEXT`);
    }
    if (!hasColumn(db, 'assets_collateral', 'last_inspected_at')) {
      db.exec(`ALTER TABLE assets_collateral ADD COLUMN last_inspected_at TEXT`);
    }
    if (!hasColumn(db, 'assets_collateral', 'inspection_status')) {
      db.exec(`ALTER TABLE assets_collateral ADD COLUMN inspection_status TEXT NOT NULL DEFAULT 'PENDING'`);
    }
    if (!hasColumn(db, 'assets_collateral', 'location')) {
      db.exec(`ALTER TABLE assets_collateral ADD COLUMN location TEXT`);
    }
    if (!hasColumn(db, 'assets_collateral', 'notes')) {
      db.exec(`ALTER TABLE assets_collateral ADD COLUMN notes TEXT`);
    }
    if (!hasColumn(db, 'assets_collateral', 'released_at')) {
      db.exec(`ALTER TABLE assets_collateral ADD COLUMN released_at TEXT`);
    }

    if (allowExamples) {
      // Backfill FSV, MPSR & location on seeded assets when fsv_cents == 0 and mpsr_reg_no is null
      const ast1 = db.prepare(`SELECT id, mpsr_reg_no FROM assets_collateral WHERE id = 'ast_1'`).get() as
        | { id: string; mpsr_reg_no: string | null }
        | undefined;
      if (ast1 && !ast1.mpsr_reg_no) {
        db.prepare(
          `UPDATE assets_collateral
           SET haircut_pct = 20, fsv_cents = 1480000000, mpsr_reg_no = 'MPSR-KE-2026-08421',
               insurance_expiry_date = '2027-01-15', last_inspected_at = '2026-10-14',
               inspection_status = 'VERIFIED', location = 'iColo NBO1 Data Centre, Mombasa Rd, Nairobi',
               notes = 'Perfected chattel mortgage registered on eCitizen MPSR; Jubilee all-risks cover assigned to MKASH.'
           WHERE id = 'ast_1'`
        ).run();
        db.prepare(
          `UPDATE assets_collateral
           SET haircut_pct = 100, fsv_cents = 0, last_inspected_at = '2026-10-02',
               inspection_status = 'VERIFIED', location = 'CAK Regulatory Registry, Waiyaki Way, Nairobi',
               notes = 'Regulatory operating licence — monitored for business continuity only; excluded from liquidation LTV.'
           WHERE id = 'ast_2'`
        ).run();
        db.prepare(
          `UPDATE assets_collateral
           SET haircut_pct = 100, fsv_cents = 0, last_inspected_at = '2026-10-02',
               inspection_status = 'VERIFIED', location = 'AFRINIC WHOIS Registry',
               notes = 'Non-assignable autonomous system allocation; tracked as operational covenant.'
           WHERE id = 'ast_3'`
        ).run();
        db.prepare(
          `UPDATE assets_collateral
           SET haircut_pct = 0, fsv_cents = 250000000, mpsr_reg_no = 'IND-SF-2026-01',
               last_inspected_at = '2026-11-01', inspection_status = 'VERIFIED',
               location = 'Savanna Fiber HQ, Westlands, Nairobi',
               notes = 'Board-executed Employer Salary Advance & Payroll Overdraft Indemnity securing SA-04/SA-05 obligor liability.'
           WHERE id = 'ast_4'`
        ).run();
      }

      // Seed one pending-perfection network hardware asset (ast_5) on sme_1/fac_wc_1 if not present
      const sme1Exists = db.prepare(`SELECT id FROM smes WHERE id = 'sme_1'`).get();
      const ast5Exists = db.prepare(`SELECT id FROM assets_collateral WHERE id = 'ast_5'`).get();
      if (sme1Exists && !ast5Exists) {
        db.prepare(
          `INSERT OR IGNORE INTO assets_collateral (
            id, sme_id, facility_id, asset_category, title, identifier_or_serial, counterparty_or_issuer,
            valuation_cents, haircut_pct, fsv_cents, pledgeable_legal_status, mpsr_reg_no, expiry_date,
            insurance_policy, insurance_expiry_date, last_inspected_at, inspection_status, location, notes, status, created_at
          ) VALUES (
            'ast_5', 'sme_1', 'fac_wc_1', 'NETWORK_EQUIPMENT',
            'Cisco ASR-9000 Core Routers & Fiber OTDR Fleet (6 Units)', 'CSCO-ASR9K-2026-881',
            'Cisco Systems / Savanna Fiber Ltd', 680000000, 25, 510000000, 'LEGAL_REVIEW_PENDING',
            NULL, '2028-06-30', 'APA-TECH-44019', '2026-12-10', NULL, 'PENDING',
            'Savanna Fiber NOC, Upper Hill, Nairobi',
            'Awaiting eCitizen MPSR notice filing and physical serial number site verification.',
            'ACTIVE', ?
          )`
        ).run(nowIso);
      }

      // Seed starter collateral_events if empty
      const colEvtCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM collateral_events`).get() as { cnt: number }).cnt;
      if (colEvtCnt === 0 && ast1) {
        db.prepare(
          `INSERT OR IGNORE INTO collateral_events (id, asset_id, event_type, previous_value, new_value, notes, actor_name, created_at)
           VALUES
             ('cevt_seed_1', 'ast_1', 'LEGAL_PERFECTION', 'LEGAL_REVIEW_PENDING', 'PLEDGEABLE_PERFECTED', 'Filed eCitizen MPSR notice MPSR-KE-2026-08421 over 12x 42U iColo racks.', 'Brian Ochieng', ?),
             ('cevt_seed_2', 'ast_1', 'INSPECTION', 'PENDING', 'VERIFIED', 'Physical audit at iColo NBO1 confirmed all 12 rack serials intact and powered.', 'Mercy Chebet', ?),
             ('cevt_seed_3', 'ast_5', 'REGISTERED', NULL, 'KES 6,800,000 OMV (FSV KES 5,100,000)', 'Registered core router fleet against FAC-WC-2026-002; pending MPSR filing.', 'Brian Ochieng', ?)`
        ).run(nowIso, nowIso, nowIso);
      }

      // 8. Accounting Periods starter rows (current & prior month OPEN by default)
      const apCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM accounting_periods`).get() as { cnt: number }).cnt;
      if (apCnt === 0) {
        db.prepare(
          `INSERT OR IGNORE INTO accounting_periods (period_key, status, notes, updated_at)
           VALUES
             ('2026-10', 'OPEN', 'October 2026 accounting period (awaiting final sign-off)', ?),
             ('2026-11', 'OPEN', 'Current active accounting period', ?)`
        ).run(nowIso, nowIso);
      }
    }

    // 9. Internal Payroll & Kenya Statutory idempotent columns + itemized backfill
    const intStaffCols: Array<[string, string]> = [
      ['email', 'TEXT'],
      ['phone', 'TEXT'],
      ['national_id', 'TEXT'],
      ['kra_pin', 'TEXT'],
      ['payout_channel', "TEXT NOT NULL DEFAULT 'BANK'"],
      ['payout_account', 'TEXT'],
      ['bank_name', 'TEXT'],
      ['paye_cents', 'INTEGER NOT NULL DEFAULT 0'],
      ['nssf_cents', 'INTEGER NOT NULL DEFAULT 0'],
      ['shif_cents', 'INTEGER NOT NULL DEFAULT 0'],
      ['ahl_cents', 'INTEGER NOT NULL DEFAULT 0'],
    ];
    for (const [col, def] of intStaffCols) {
      if (!hasColumn(db, 'internal_staff', col)) {
        db.exec(`ALTER TABLE internal_staff ADD COLUMN ${col} ${def}`);
      }
    }
    if (!hasColumn(db, 'internal_salary_advances', 'payout_channel')) {
      db.exec(`ALTER TABLE internal_salary_advances ADD COLUMN payout_channel TEXT NOT NULL DEFAULT 'BANK'`);
    }
    for (const col of ['total_paye_cents', 'total_nssf_cents', 'total_shif_cents', 'total_ahl_cents']) {
      if (!hasColumn(db, 'internal_payroll_runs', col)) {
        db.exec(`ALTER TABLE internal_payroll_runs ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
      }
    }

    if (allowExamples) {
      // Backfill real Kenya PAYE/NSSF/SHIF/AHL & bank/KRA profile on internal staff rows where paye_cents == 0
      const uncalcStaff = db
        .prepare(`SELECT id, staff_no, gross_salary_cents, kra_pin FROM internal_staff WHERE paye_cents = 0 AND gross_salary_cents > 0`)
        .all() as Array<{ id: string; staff_no: string; gross_salary_cents: number; kra_pin: string | null }>;
      const seedProfiles: Record<string, { email: string; phone: string; nid: string; kra: string; bank: string; acct: string }> = {
        stf_1: { email: 'wanjiku@ritchcapital.co.ke', phone: '+254722100101', nid: '24510921', kra: 'A004518291K', bank: 'KCB Bank Kenya', acct: '1104882910' },
        stf_2: { email: 'brian@ritchcapital.co.ke', phone: '+254722100102', nid: '28910443', kra: 'A006192044M', bank: 'NCBA Bank Kenya', acct: '0100992841' },
        stf_3: { email: 'catherine@ritchcapital.co.ke', phone: '+254722100103', nid: '29184012', kra: 'A007814320P', bank: 'KCB Bank Kenya', acct: '1105229184' },
      };
      for (const s of uncalcStaff) {
        const calc = calculateKenyaPayroll(s.gross_salary_cents);
        const prof = seedProfiles[s.id];
        db.prepare(
          `UPDATE internal_staff
           SET paye_cents = ?, nssf_cents = ?, shif_cents = ?, ahl_cents = ?,
               statutory_deductions_cents = ?, net_salary_cents = ?,
               email = COALESCE(email, ?), phone = COALESCE(phone, ?), national_id = COALESCE(national_id, ?),
               kra_pin = COALESCE(kra_pin, ?), bank_name = COALESCE(bank_name, ?), payout_account = COALESCE(payout_account, ?)
           WHERE id = ?`
        ).run(
          calc.payeCents,
          calc.nssfCents,
          calc.shifCents,
          calc.ahlCents,
          calc.totalStatutoryCents,
          calc.netSalaryCents,
          prof?.email || null,
          prof?.phone || null,
          prof?.nid || null,
          prof?.kra || null,
          prof?.bank || 'KCB Bank Kenya',
          prof?.acct || null,
          s.id
        );
      }
    }

    // 10. Support, Communications & Tasks idempotent migrations + starter seeds
    const scDef = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'support_cases'`)
      .get() as { sql?: string } | undefined;
    if (scDef?.sql && !scDef.sql.includes('ESCALATED')) {
      db.exec(`PRAGMA foreign_keys = OFF;`);
      db.exec(`
        CREATE TABLE support_cases_new (
          id TEXT PRIMARY KEY,
          case_no TEXT UNIQUE NOT NULL,
          portal TEXT NOT NULL,
          requester_type TEXT NOT NULL,
          requester_id TEXT NOT NULL,
          requester_name TEXT NOT NULL,
          category TEXT NOT NULL,
          subject TEXT NOT NULL,
          description TEXT NOT NULL,
          priority TEXT NOT NULL DEFAULT 'MEDIUM',
          status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','IN_PROGRESS','ESCALATED','RESOLVED','CLOSED')),
          assigned_to TEXT,
          sla_due_at TEXT,
          resolution_notes TEXT,
          updated_at TEXT,
          created_at TEXT NOT NULL
        );
        INSERT INTO support_cases_new (id, case_no, portal, requester_type, requester_id, requester_name, category, subject, description, priority, status, assigned_to, created_at)
        SELECT id, case_no, portal, requester_type, requester_id, requester_name, category, subject, description, priority, status, assigned_to, created_at FROM support_cases;
        DROP TABLE support_cases;
        ALTER TABLE support_cases_new RENAME TO support_cases;
      `);
      db.exec(`PRAGMA foreign_keys = ON;`);
    } else {
      if (!hasColumn(db, 'support_cases', 'sla_due_at')) db.exec(`ALTER TABLE support_cases ADD COLUMN sla_due_at TEXT`);
      if (!hasColumn(db, 'support_cases', 'resolution_notes')) db.exec(`ALTER TABLE support_cases ADD COLUMN resolution_notes TEXT`);
      if (!hasColumn(db, 'support_cases', 'updated_at')) db.exec(`ALTER TABLE support_cases ADD COLUMN updated_at TEXT`);
    }

    if (allowExamples) {
      const supMsgCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM support_case_messages`).get() as { cnt: number }).cnt;
      if (supMsgCnt === 0) {
        const cas1 = db.prepare(`SELECT id FROM support_cases WHERE id = 'cas_1'`).get();
        if (cas1) {
          db.prepare(
            `INSERT OR IGNORE INTO support_case_messages (id, case_id, sender_name, sender_role, is_internal, channel, body, created_at)
             VALUES
               ('cmsg_seed_1', 'cas_1', 'Savanna Fiber Ltd', 'SME_APPROVER', 0, 'PORTAL', 'Please confirm the exact November cut-off date for DRW-00001 so our finance team schedules the KCB EFT ahead of payroll.', ?),
               ('cmsg_seed_2', 'cas_1', 'Mercy Chebet', 'SUPPORT_DESK', 1, 'INTERNAL', 'Checked maturity engine: 24 Nov 2026 controls under the before-25th rule (PF-04). Preparing statement reply.', ?)`
          ).run(nowIso, nowIso);
        }
      }

      const commCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM support_communications`).get() as { cnt: number }).cnt;
      if (commCnt === 0) {
        db.prepare(
          `INSERT OR IGNORE INTO support_communications (
            id, comm_no, mode, channel, audience_segment, recipient_count, recipients_json,
            subject, message_body, template_key, status, sent_by, created_at
          ) VALUES
            ('comm_seed_1', 'MSG-2026-0001', 'BULK', 'IN_APP', 'ALL_EMPLOYEES', 5, ?, 'Salary Advance Window Open (15th–20th)', 'Dear {{name}}, the monthly MKASH Salary Advance window is now open (15th–20th). Dial *658*3# or log in to request up to 1/3 of your confirmed net salary.', 'SA_WINDOW_OPEN', 'SENT', 'Wanjiku Mwangi', ?),
            ('comm_seed_2', 'MSG-2026-0002', 'INDIVIDUAL', 'WHATSAPP', NULL, 1, ?, 'Payroll Overdraft Maturity Reminder', 'Hello Savanna Fiber Ltd, reminder that Payroll Financing drawdown DRW-00001 (KES 650,000) matures on 2026-11-24. Kindly remit manually via KCB EFT or Paybill 4092811 (no auto-debit).', 'PAYROLL_MATURITY', 'SENT', 'Mercy Chebet', ?)`
        ).run(
          JSON.stringify([{ name: 'Savanna Fiber Confirmed Employees (5)', destination: 'EMPLOYEE_PORTAL' }]),
          nowIso,
          JSON.stringify([{ name: 'Savanna Fiber Ltd', destination: '+254722889900' }]),
          nowIso
        );
      }

      const taskCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM support_tasks`).get() as { cnt: number }).cnt;
      if (taskCnt === 0) {
        const due2d = new Date(nowMs + 2 * 86400_000).toISOString().slice(0, 10);
        const due5d = new Date(nowMs + 5 * 86400_000).toISOString().slice(0, 10);
        const cas1Exists = db.prepare(`SELECT id FROM support_cases WHERE id = 'cas_1'`).get();
        const cas2Exists = db.prepare(`SELECT id FROM support_cases WHERE id = 'cas_2'`).get();
        db.prepare(
          `INSERT OR IGNORE INTO support_tasks (
            id, task_no, title, description, category, priority, status, assigned_to, department,
            linked_case_id, linked_entity_label, due_date, status_reason, created_by, created_at, updated_at, completed_at
          ) VALUES
            ('stsk_seed_1', 'TSK-2026-0001', 'Send Savanna Fiber 24 Nov Maturity Statement Breakdown', 'Prepare & share itemized PF-04 maturity schedule for DRW-00001.', 'PAYROLL_SUPPORT', 'HIGH', 'IN_PROGRESS', 'Mercy Chebet', 'Support Desk', ?, 'Savanna Fiber Ltd', ?, NULL, 'Wanjiku Mwangi', ?, ?, NULL),
            ('stsk_seed_2', 'TSK-2026-0002', 'Verify Kifaru Cloud M-Pesa Paybill Remittance Query', 'Client requested confirmation of November invoice INV-2026-0003 payment instructions.', 'BILLING_QUERY', 'MEDIUM', 'RECEIVED', 'Catherine Muthoni', 'Finance & Treasury', NULL, 'Kifaru Cloud Networks', ?, NULL, 'Mercy Chebet', ?, ?, NULL),
            ('stsk_seed_3', 'TSK-2026-0003', 'Escalate Rift Valley Logistics Invoice Dispute Check', 'Verify October working capital statement charges before CRB 30-day notice window expires.', 'DISPUTE_RESOLUTION', 'CRITICAL', 'ESCALATED', 'Brian Ochieng', 'Credit & Risk', NULL, 'Rift Valley Logistics', ?, 'Escalated to Head of Credit for CBK Reg 40 verification.', 'Josephat Ndegwa', ?, ?, NULL),
            ('stsk_seed_4', 'TSK-2026-0004', 'Dispatch Signed Repayment Schedule PDF to Amina Hassan', 'Delivered stamped schedule PDF via email & Client Portal.', 'DOCUMENTS', 'LOW', 'COMPLETED', 'Mercy Chebet', 'Support Desk', ?, 'Amina Hassan', ?, 'Delivered and confirmed by client.', 'Mercy Chebet', ?, ?, ?)`
        ).run(
          cas1Exists ? 'cas_1' : null, due2d, nowIso, nowIso,
          due5d, nowIso, nowIso,
          due2d, nowIso, nowIso,
          cas2Exists ? 'cas_2' : null, due2d, nowIso, nowIso, nowIso
        );

        db.prepare(
          `INSERT OR IGNORE INTO support_task_updates (id, task_id, author_name, event_type, body, created_at)
           VALUES
             ('stup_seed_1', 'stsk_seed_1', 'Wanjiku Mwangi', 'CREATED', 'Task received from Case CASE-2026-041 and assigned to Support Desk.', ?),
             ('stup_seed_2', 'stsk_seed_1', 'Mercy Chebet', 'STATUS_CHANGE', 'Moved to IN_PROGRESS — compiling PF-04 drawdown maturity dates.', ?),
             ('stup_seed_3', 'stsk_seed_3', 'Josephat Ndegwa', 'ESCALATION', 'Escalated to Head of Credit for CBK Reg 40 invoice verification.', ?),
             ('stup_seed_4', 'stsk_seed_4', 'Mercy Chebet', 'COMPLETION', 'Signed PDF schedule dispatched and confirmed.', ?)`
        ).run(nowIso, nowIso, nowIso, nowIso);
      }
    }

  }

  // 11. Settings RBAC, Profile, Constants, Widgets & Login Activity Governance
  if (!hasColumn(db, 'users', 'department')) {
    db.exec(`ALTER TABLE users ADD COLUMN department TEXT`);
  }
  const govNow = new Date().toISOString();
  const extraConfigs: Array<[string, string, string, string, string]> = [
    ['PROFILE_COMPANY_NAME', '', 'PROFILE', 'Official registered entity name', 'Super Admin'],
    ['PROFILE_ADDRESS', '', 'PROFILE', 'Registered physical HQ address', 'Super Admin'],
    ['PROFILE_PHONE', '', 'PROFILE', 'Primary official customer & regulatory phone', 'Super Admin'],
    ['PROFILE_EMAIL', '', 'PROFILE', 'Official entity correspondence email', 'Super Admin'],
    ['PROFILE_KRA_PIN', '', 'PROFILE', 'Corporate KRA PIN certificate number', 'Finance'],
    ['PROFILE_CBK_LICENSE', '', 'PROFILE', 'CBK Non-Deposit Taking Credit Providers license reference', 'Compliance'],
    ['PROFILE_SETTLEMENT_BANK', '', 'PROFILE', 'Primary collection bank & M-Pesa Paybill coordinates', 'Treasury'],
    ['PROFILE_LOGO_DATA_URL', '/images/mkash-logo.png', 'PROFILE', 'Brand logo asset path or uploaded image data URL', 'Super Admin'],

    ['CONST_SOFTWARE_NAME', 'MKASH CORE', 'CONSTANTS', 'Core lending platform software identifier', 'Engineering'],
    ['CONST_PLATFORM_VERSION', 'MKASH Lending Hub v2.6', 'CONSTANTS', 'Active runtime platform release tag', 'Engineering'],
    ['CONST_SUPPORT_TEL', '+254 722 592 592', 'CONSTANTS', '24/7 support helpline displayed on statements & USSD', 'Support Desk'],
    ['CONST_SENDER_EMAIL', 'signin@noreply.mkash.co.ke', 'CONSTANTS', 'Outbound system SMTP sender address', 'Engineering'],
    ['CONST_REPLY_EMAIL', '', 'CONSTANTS', 'Default Reply-To support inbox', 'Support Desk'],
    ['CONST_EMAIL_PASSWORD', '', 'CONSTANTS', 'Encrypted SMTP relay credential (masked)', 'Engineering'],
    ['CONST_BOT_KEY', '', 'CONSTANTS', 'Seer AI portfolio assistant key (masked)', 'Engineering'],
    ['CONST_FIREBASE_KEY', '', 'CONSTANTS', 'Portal push notification server key (masked)', 'Engineering'],
    ['CONST_COMPANY_WEBSITE', 'https://mkash.co.ke', 'CONSTANTS', 'Corporate web portal domain', 'Super Admin'],
    ['CONST_CURRENCY_SYMBOL', 'KES', 'CONSTANTS', 'Primary reporting & settlement currency', 'Finance'],
    ['CONST_MPESA_SHORTCODE', '4092811', 'CONSTANTS', 'Safaricom M-Pesa C2B/B2C Paybill shortcode', 'Treasury'],
    ['CONST_USSD_SHORTCODE', '*658*3#', 'CONSTANTS', 'Employee Salary Advance USSD gateway code', 'Product'],
    ['CONST_DARAJA_CONSUMER_KEY', '', 'CONSTANTS', 'Safaricom Daraja API Consumer Key (masked)', 'Engineering'],
    ['CONST_DARAJA_SECRET_KEY', '', 'CONSTANTS', 'Safaricom Daraja API Secret Key (masked)', 'Engineering'],

    ['AFF_YEAR1_DEFAULT_PCT', '0.50', 'AFFILIATE', 'Default Year-1 commission rate % (0.25%–1.00% on Payroll Overdraft & Salary Advances only)', 'Partnerships'],
    ['PF_MONTHLY_RATE_PCT', '4.0', 'PAYROLL_FINANCING', 'Baseline Payroll Financing monthly interest rate (%)', 'Credit Policy'],
    ['PF_ACCESS_FEE_PCT', '1.5', 'PAYROLL_FINANCING', 'Payroll Financing facility access fee (%)', 'Credit Policy'],
    ['WC_MONTHLY_RATE_PCT', '3.5', 'WORKING_CAPITAL', 'Baseline Working Capital monthly interest rate (%)', 'Credit Policy'],
    ['DI_MONTHLY_RATE_PCT', '3.0', 'DIGITAL_INFRASTRUCTURE', 'Baseline Digital Infrastructure monthly interest rate (%)', 'Credit Policy'],
    ['CBK_CRB_NOTICE_DAYS', '30', 'COLLECTIONS', 'Mandatory statutory pre-listing CRB notice days (CBK Reg 2026)', 'Compliance'],
  ];
  const cfgIns = db.prepare(
    `INSERT OR IGNORE INTO config_register (key, value, category, description, version, owner, updated_by, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, 'SYSTEM:configuration', ?)`
  );
  for (const [k, v, cat, desc, owner] of extraConfigs) {
    cfgIns.run(k, v, cat, desc, owner, govNow);
  }

  // Remove the two historical demonstration values from existing installations.
  const clearDemoCredential = db.prepare('UPDATE config_register SET value = ? WHERE key = ? AND value = ?');
  clearDemoCredential.run('', 'CONST_DARAJA_CONSUMER_KEY', 'daraja_ck_ritch_2026_091');
  clearDemoCredential.run('', 'CONST_DARAJA_SECRET_KEY', 'daraja_sk_ritch_2026_772');

  const roleCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM system_roles`).get() as { cnt: number }).cnt;
  if (roleCnt === 0) {
    // [id, name, code, desc, is_system, add, edit, del, approve, import, activate, deactivate, publish, pay, resolve, view, cancel]
    const rolesSeed: Array<[string, string, string, string, number, ...number[]]> = [
      ['rol_super_admin', 'Super Admin', 'SUPER_ADMIN', 'Full platform governance, role administration, 4-eyes override & treasury oversight', 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
      ['rol_credit_mgr', 'Credit & Risk Officer', 'CREDIT_MANAGER', 'Credit underwriting, Policy v1.0 risk scoring, committee submissions & collateral inspection', 1, 1, 1, 0, 1, 1, 1, 0, 0, 0, 1, 1, 1],
      ['rol_fin_treasury', 'Finance & Treasury', 'FINANCE_TREASURY', 'Disbursements, bank/M-Pesa receipts, cheque clearing, GL journals, invoicing & commission payouts', 1, 1, 1, 0, 1, 1, 1, 0, 1, 1, 1, 1, 0],
      ['rol_payroll_ops', 'Payroll Operations', 'PAYROLL_OPERATIONS', 'Employer payroll batch verification, SA netting & MKASH internal PAYE/SHIF/NSSF payroll', 1, 1, 1, 0, 1, 1, 1, 0, 0, 1, 1, 1, 0],
      ['rol_collections', 'Collections Specialist', 'COLLECTIONS_SPECIALIST', 'PAR ageing monitoring, Promises to Pay, employer recovery follow-ups & 30-day CRB notices', 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1],
      ['rol_support', 'Customer Support', 'CUSTOMER_SUPPORT', 'Multi-portal ticket triage, SMS/WhatsApp/Email/In-App broadcasts & SLA task execution', 1, 1, 1, 0, 0, 0, 0, 0, 1, 0, 1, 1, 1],
      ['rol_compliance', 'Compliance & Audit', 'COMPLIANCE_AUDIT', 'CBK 2026 regulatory monitoring, KYC verification, CRB dispute holds & audit trail oversight', 1, 0, 1, 0, 1, 0, 1, 1, 1, 0, 1, 1, 0],
      ['rol_sme_owner', 'SME Primary Owner', 'PRIMARY_OWNER', 'SME corporate portal owner: facility drawdowns, payroll approvals & statement uploads', 1, 1, 1, 0, 1, 1, 1, 0, 0, 1, 1, 1, 1],
      ['rol_sme_approver', 'SME Payroll Approver', 'PAYROLL_APPROVER', 'Checker approval on employer payroll rosters, drawdowns & EFT settlements', 1, 1, 1, 0, 1, 1, 0, 0, 0, 1, 0, 1, 0],
      ['rol_sme_prep', 'SME Payroll Preparer', 'PAYROLL_PREPARER', 'Maker upload of monthly net-salary rosters & draft payroll batches', 1, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0],
      ['rol_affiliate', 'Affiliate Partner', 'AFFILIATE_PARTNER', 'Partner referral pipeline submission & Year-1 commission tracking portal', 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0],
      ['rol_employee', 'Employee Beneficiary', 'EMPLOYEE_BENEFICIARY', 'Self-service Employee Salary Advance requests (15th–20th window / USSD *658*3#)', 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0],
      ['rol_client', 'Individual Client', 'INDIVIDUAL_BORROWER', 'Client portal access for loan facilities, statements & repayments', 1, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0],
    ];
    const rStmt = db.prepare(
      `INSERT OR IGNORE INTO system_roles (
        id, name, code, description, is_system,
        can_add, can_edit, can_del, can_approve, can_import, can_activate,
        can_deactivate, can_publish, can_pay, can_resolve, can_view, can_cancel,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const r of rolesSeed) {
      rStmt.run(...r, govNow, govNow);
    }
  }

  const permCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM role_permissions`).get() as { cnt: number }).cnt;
  if (permCnt === 0) {
    const allSubmodules: Array<[string, string]> = [
      ['dashboard', 'dashboard:overview'],
      ['dashboard', 'dashboard:quick-stats'],
      ['dashboard', 'dashboard:quick-search'],
      ['dashboard', 'dashboard:seer-ai'],
      ['registration', 'registration:smes'],
      ['registration', 'registration:individuals'],
      ['registration', 'registration:branches'],
      ['registration', 'registration:customer360'],
      ['registration', 'kyc:verification'],
      ['registration', 'kyc:documents'],
      ['registration', 'kyc:compliance'],
      ['crm', 'crm:enquiries'],
      ['crm', 'crm:leads'],
      ['crm', 'crm:campaigns'],
      ['crm', 'crm:opportunities'],
      ['crm', 'crm:timeline'],
      ['credit', 'credit:applications'],
      ['credit', 'credit:affordability'],
      ['credit', 'credit:decisions'],
      ['credit', 'credit:products'],
      ['loans', 'loans:register'],
      ['loans', 'loans:salary-advance'],
      ['loans', 'loans:payroll-financing'],
      ['loans', 'loans:working-capital'],
      ['loans', 'loans:digital-infra'],
      ['payroll', 'payroll:batches'],
      ['payroll', 'payroll:maturity'],
      ['payroll', 'payroll:rosters'],
      ['payments', 'payments:inbound'],
      ['payments', 'payments:outbound'],
      ['payments', 'payments:invoices'],
      ['payments', 'payments:reconciliations'],
      ['payments', 'payments:commissions'],
      ['collections', 'collections:arrears'],
      ['collections', 'collections:ptp'],
      ['collections', 'collections:employer-followups'],
      ['collections', 'collections:legal'],
      ['operations', 'operations:queues'],
      ['assets', 'assets:registry'],
      ['accounting', 'accounting:trial-balance'],
      ['hr', 'hr:staff'],
      ['affiliates', 'affiliates:referrals'],
      ['support', 'support:cases'],
      ['support', 'support:communications'],
      ['support', 'support:tasks'],
      ['reports', 'reports:suite'],
      ['settings', 'settings:profile'],
      ['settings', 'settings:roles'],
      ['settings', 'settings:permissions'],
      ['settings', 'settings:widgets'],
      ['settings', 'settings:rates-rules'],
      ['settings', 'settings:constants'],
      ['settings', 'settings:audit-trail'],
    ];
    const permAllowanceByRole: Record<string, (modKey: string, subId: string) => number> = {
      rol_super_admin: () => 1,
      rol_credit_mgr: (m) => (['dashboard', 'registration', 'crm', 'credit', 'loans', 'assets', 'reports'].includes(m) ? 1 : 0),
      rol_fin_treasury: (m, s) =>
        ['dashboard', 'loans', 'payroll', 'payments', 'accounting', 'hr', 'affiliates', 'reports'].includes(m) || s === 'settings:audit-trail' ? 1 : 0,
      rol_payroll_ops: (m) => (['dashboard', 'loans', 'payroll', 'hr', 'support', 'reports'].includes(m) ? 1 : 0),
      rol_collections: (m) => (['dashboard', 'loans', 'collections', 'payments', 'support', 'reports'].includes(m) ? 1 : 0),
      rol_support: (m, s) => (['dashboard', 'crm', 'support', 'registration'].includes(m) || s === 'reports:suite' ? 1 : 0),
      rol_compliance: (m, s) => (['dashboard', 'registration', 'credit', 'collections', 'assets', 'reports'].includes(m) || s === 'settings:audit-trail' ? 1 : 0),
    };
    const pStmt = db.prepare(
      `INSERT OR IGNORE INTO role_permissions (id, role_id, user_id, module_key, submodule_id, allowed, updated_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?)`
    );
    for (const [roleId, ruleFn] of Object.entries(permAllowanceByRole)) {
      for (const [modKey, subId] of allSubmodules) {
        pStmt.run(`rp_${roleId}_${subId.replace(/[:\-]/g, '_')}`, roleId, modKey, subId, ruleFn(modKey, subId), govNow);
      }
    }
  }

  const wgtCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM role_widgets`).get() as { cnt: number }).cnt;
  if (wgtCnt === 0) {
    const allWidgets: Array<[string, string]> = [
      ['wgt_cutoff_banner', 'Dashboard'],
      ['wgt_core_kpis', 'Dashboard'],
      ['wgt_disbursement_velocity', 'Dashboard'],
      ['wgt_product_mix', 'Dashboard'],
      ['wgt_par_funnel', 'Credit & Risk'],
      ['wgt_risk_heatmap', 'Credit & Risk'],
      ['wgt_collateral_coverage', 'Credit & Risk'],
      ['wgt_cheque_suspense', 'Treasury & Collections'],
      ['wgt_4eyes_approvals', 'Treasury & Collections'],
      ['wgt_crb_notices', 'Treasury & Collections'],
      ['wgt_sa_window', 'Payroll & HR'],
      ['wgt_maturity_calendar', 'Payroll & HR'],
      ['wgt_statutory_due', 'Payroll & HR'],
      ['wgt_seer_ai', 'Portal Widgets'],
      ['wgt_my_tasks', 'Portal Widgets'],
    ];
    const widgetRuleByRole: Record<string, (wKey: string, cat: string) => number> = {
      rol_super_admin: () => 1,
      rol_credit_mgr: (_w, c) => (['Dashboard', 'Credit & Risk', 'Portal Widgets'].includes(c) ? 1 : 0),
      rol_fin_treasury: (_w, c) => (['Dashboard', 'Treasury & Collections', 'Payroll & HR'].includes(c) ? 1 : 0),
      rol_payroll_ops: (_w, c) => (['Dashboard', 'Payroll & HR', 'Portal Widgets'].includes(c) ? 1 : 0),
      rol_collections: (_w, c) => (['Dashboard', 'Credit & Risk', 'Treasury & Collections'].includes(c) ? 1 : 0),
      rol_support: (w) => (['wgt_cutoff_banner', 'wgt_sa_window', 'wgt_seer_ai', 'wgt_my_tasks'].includes(w) ? 1 : 0),
      rol_compliance: (w, c) => (['Credit & Risk', 'Treasury & Collections'].includes(c) || w === 'wgt_cutoff_banner' ? 1 : 0),
    };
    const wStmt = db.prepare(
      `INSERT OR IGNORE INTO role_widgets (id, role_id, widget_key, category, allowed, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const [roleId, ruleFn] of Object.entries(widgetRuleByRole)) {
      for (const [wKey, cat] of allWidgets) {
        wStmt.run(`rw_${roleId}_${wKey}`, roleId, wKey, cat, ruleFn(wKey, cat), govNow);
      }
    }
  }

  if (allowExamples) {
    const ovrCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM rate_overrides`).get() as { cnt: number }).cnt;
    if (ovrCnt === 0) {
      db.prepare(
        `INSERT OR IGNORE INTO rate_overrides (id, entity_type, entity_id, entity_name, rule_key, override_value, notes, updated_by, updated_at)
         VALUES ('ovr_seed_1', 'AFFILIATE', 'aff_1', 'Samuel Kariuki (Pinnacle Tech Advisory)', 'AFF_YEAR1_RATE_PCT', '0.75', 'Year-1 tier rate on Savanna Fiber Payroll Overdraft & Salary Advances', 'usr_admin_1', ?)`
      ).run(govNow);
    }

    const loginCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM login_activity_logs`).get() as { cnt: number }).cnt;
    if (loginCnt === 0) {
      const todayDate = new Date().toISOString().slice(0, 10);
      const seedLogins: Array<[string, string | null, string, string, string, string, string, string, string, string, string, string]> = [
        ['lgl_1', 'usr_admin_1', 'Wanjiku Mwangi', 'admin@ritchcapital.co.ke', 'Super Admin', 'ADMIN', 'Login', 'User authenticated into MKASH Admin Hub', 'Windows (Chrome)', '102.204.88.102', 'SUCCESS', `${todayDate}T08:14:22+03:00`],
        ['lgl_2', 'usr_credit_1', 'Brian Ochieng', 'credit@ritchcapital.co.ke', 'Credit & Risk Officer', 'ADMIN', 'Login', 'Authenticated for Policy v1.0 Risk Scoring Review', 'Windows (Edge)', '102.204.88.118', 'SUCCESS', `${todayDate}T09:05:11+03:00`],
        ['lgl_3', 'usr_finance_1', 'Catherine Muthoni', 'finance@ritchcapital.co.ke', 'Finance & Treasury', 'ADMIN', 'Login', 'Treasury & Paybill Settlement Session Started', 'macOS (Chrome)', '154.159.238.144', 'SUCCESS', `${todayDate}T09:42:05+03:00`],
        ['lgl_4', 'usr_sme1_app', 'David Kamau', 'approver@savannafiber.co.ke', 'SME Payroll Approver', 'SME', 'Login', 'Savanna Fiber Ltd Checker Portal Session', 'Windows (Chrome)', '41.90.184.22', 'SUCCESS', `${todayDate}T10:18:40+03:00`],
        ['lgl_5', 'usr_sme1_prep', 'Grace Njeri', 'preparer@savannafiber.co.ke', 'SME Payroll Preparer', 'SME', 'Login', 'Uploaded November Payroll Net-Salary Roster', 'Windows (Chrome)', '41.90.184.19', 'SUCCESS', `${todayDate}T10:31:53+03:00`],
        ['lgl_6', 'usr_sme2_owner', 'Peter Kiprop', 'owner@kifarucloud.co.ke', 'SME Primary Owner', 'SME', 'Login', 'Kifaru Cloud Networks Facility Dashboard Login', 'macOS (Safari)', '197.232.61.88', 'SUCCESS', `${todayDate}T11:20:09+03:00`],
        ['lgl_7', 'usr_emp_1', 'Faith Mutua', 'faith@savannafiber.co.ke', 'Employee Beneficiary', 'EMPLOYEE', 'Login', 'Checked Salary Advance 1/3 cap eligibility', 'Android (Mobile Web)', '105.163.12.74', 'SUCCESS', `${todayDate}T12:12:33+03:00`],
        ['lgl_8', 'usr_client_1', 'Amina Hassan', 'client@ritchcapital.co.ke', 'Individual Client', 'CLIENT', 'Login', 'Downloaded signed repayment schedule', 'iPhone (Safari)', '196.201.214.51', 'SUCCESS', `${todayDate}T13:04:19+03:00`],
        ['lgl_9', 'usr_aff_1', 'Samuel Kariuki', 'affiliate@ritchcapital.co.ke', 'Affiliate Partner', 'AFFILIATE', 'Login', 'Reviewed Year-1 Savanna Fiber commission accruals', 'Windows (Chrome)', '102.215.32.14', 'SUCCESS', `${todayDate}T14:15:48+03:00`],
        ['lgl_10', null, 'Unknown Attempt', 'treasury-test@external-host.ke', 'Finance & Treasury', 'ADMIN', 'Failed Login', 'Invalid password attempt blocked by session guard', 'Linux (Unknown)', '185.220.101.4', 'FAILED', `${todayDate}T03:22:17+03:00`],
        ['lgl_11', 'usr_admin_1', 'Wanjiku Mwangi', 'admin@ritchcapital.co.ke', 'Super Admin', 'ADMIN', 'Login', 'Re-authenticated for EOD Treasury & RBAC Audit', 'Windows (Chrome)', '102.204.88.102', 'SUCCESS', `${todayDate}T14:51:04+03:00`],
      ];
      const lStmt = db.prepare(
        `INSERT OR IGNORE INTO login_activity_logs (
          id, user_id, full_name, email, role_name, portal, action, details, device, ip_address, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const row of seedLogins) {
        lStmt.run(...row);
      }
    }

    // 12. Reports & Regulatory Analytics starter snapshots & delivery schedules
    const rptCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM generated_reports`).get() as { cnt: number }).cnt;
    if (rptCnt === 0) {
      const todayDate = new Date().toISOString().slice(0, 10);
      db.prepare(
        `INSERT OR IGNORE INTO generated_reports (
          id, report_no, report_key, title, as_of_date, filters_json, columns_json,
          row_count, control_total_cents, summary_json, rows_snapshot_json, generated_by, created_at
        ) VALUES
          ('rpt_seed_1', 'RPT-2026-0001', 'PORTFOLIO', 'Executive Portfolio & Product Mix Pack', ?, ?, ?, 4, 241800000, ?, ?, 'Wanjiku Mwangi', ?),
          ('rpt_seed_2', 'RPT-2026-0002', 'CBK_COMPLIANCE', 'CBK Legal Notice 191 (2026) Readiness Return', ?, ?, ?, 6, 0, ?, ?, 'Brian Ochieng', ?)`
      ).run(
        todayDate,
        JSON.stringify({ productFamily: 'ALL' }),
        JSON.stringify(['facility_no', 'obligor_name', 'product_family', 'outstanding_principal_cents', 'status']),
        JSON.stringify({ label: 'Executive Portfolio Baseline', glBalanced: true }),
        JSON.stringify([]),
        govNow,
        todayDate,
        JSON.stringify({ regulation: 'CBK_LN_191_2026' }),
        JSON.stringify(['control', 'benchmark', 'status', 'evidence']),
        JSON.stringify({ readinessPct: 100, crbNoticeDays: 30 }),
        JSON.stringify([]),
        govNow
      );
    }

    const schCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM report_schedules`).get() as { cnt: number }).cnt;
    if (schCnt === 0) {
      db.prepare(
        `INSERT OR IGNORE INTO report_schedules (
          id, schedule_no, report_key, title, cadence, format, recipients, status, last_run_at, created_by, created_at
        ) VALUES
          ('sch_seed_1', 'SCH-2026-001', 'PORTFOLIO', 'Daily EOD Executive Portfolio & Cashflow Pack', 'DAILY_EOD', 'PDF_PACK', 'board@ritchcapital.co.ke, finance@ritchcapital.co.ke', 'PAUSED', ?, 'Wanjiku Mwangi', ?),
          ('sch_seed_2', 'SCH-2026-002', 'RISK_PAR', 'Weekly Monday Credit Risk, PAR & Employer Netting Digest', 'WEEKLY_MON', 'CSV', 'credit@ritchcapital.co.ke, collections@ritchcapital.co.ke', 'PAUSED', ?, 'Brian Ochieng', ?),
          ('sch_seed_3', 'SCH-2026-003', 'STATUTORY_HR', 'Monthly 9th Kenya PAYE / NSSF / SHIF / AHL Statutory Return', 'MONTHLY_9TH_STATUTORY', 'PDF_PACK', 'finance@ritchcapital.co.ke, compliance@ritchcapital.co.ke', 'PAUSED', NULL, 'Catherine Muthoni', ?)`
      ).run(govNow, govNow, govNow, govNow, govNow);
    }
  }


  // 13. Idempotent MKASH brand migration for live persisted config_register
  db.prepare(`UPDATE config_register SET value = 'MKASH Limited' WHERE key = 'PROFILE_COMPANY_NAME' AND value = 'MKASH Limited'`).run();
  db.prepare(`UPDATE config_register SET value = '/images/mkash-logo.png' WHERE key = 'PROFILE_LOGO_DATA_URL' AND value = '/images/mkash-logo.png'`).run();
  db.prepare(`UPDATE config_register SET value = 'MKASH CORE' WHERE key = 'CONST_SOFTWARE_NAME' AND value = 'MKASH CORE'`).run();
  db.prepare(`UPDATE config_register SET value = 'MKASH Lending Hub v2.6' WHERE key = 'CONST_PLATFORM_VERSION' AND value = 'MKASH Lending Hub v2.6'`).run();
  db.prepare(`UPDATE config_register SET value = 'https://mkash.co.ke' WHERE key = 'CONST_COMPANY_WEBSITE' AND value = 'https://www.ritchcapital.co.ke'`).run();

  // 14. Relational Schema Extensions, System Role Sync & Indexes
  if (!hasColumn(db, 'users', 'role_id')) {
    db.exec(`ALTER TABLE users ADD COLUMN role_id TEXT`);
  }
  if (!hasColumn(db, 'individual_customers', 'county')) {
    db.exec(`ALTER TABLE individual_customers ADD COLUMN county TEXT`);
  }
  if (!hasColumn(db, 'individual_customers', 'referred_by_affiliate_id')) {
    db.exec(`ALTER TABLE individual_customers ADD COLUMN referred_by_affiliate_id TEXT`);
  }
  if (!hasColumn(db, 'individual_customers', 'created_by')) {
    db.exec(`ALTER TABLE individual_customers ADD COLUMN created_by TEXT`);
  }
  if (!hasColumn(db, 'smes', 'working_capital_enabled')) {
    db.exec('ALTER TABLE smes ADD COLUMN working_capital_enabled INTEGER NOT NULL DEFAULT 1 CHECK(working_capital_enabled IN (0,1))');
  }
  if (!hasColumn(db, 'smes', 'created_by')) {
    db.exec(`ALTER TABLE smes ADD COLUMN created_by TEXT`);
  }
  if (!hasColumn(db, 'smes', 'verified_by')) {
    db.exec(`ALTER TABLE smes ADD COLUMN verified_by TEXT`);
  }
  if (!hasColumn(db, 'smes', 'verified_at')) {
    db.exec(`ALTER TABLE smes ADD COLUMN verified_at TEXT`);
  }
  if (!hasColumn(db, 'sme_branches', 'phone')) {
    db.exec(`ALTER TABLE sme_branches ADD COLUMN phone TEXT`);
  }
  if (!hasColumn(db, 'payroll_lines', 'salary_snapshot_id')) {
    db.exec('ALTER TABLE payroll_lines ADD COLUMN salary_snapshot_id TEXT REFERENCES net_salary_snapshots(id)');
  }
  if (!hasColumn(db, 'sme_branches', 'email')) {
    db.exec(`ALTER TABLE sme_branches ADD COLUMN email TEXT`);
  }
  if (!hasColumn(db, 'sme_branches', 'status')) {
    db.exec(`ALTER TABLE sme_branches ADD COLUMN status TEXT NOT NULL DEFAULT 'ACTIVE'`);
  }
  if (!hasColumn(db, 'directors_signatories', 'phone')) {
    db.exec(`ALTER TABLE directors_signatories ADD COLUMN phone TEXT`);
  }
  if (!hasColumn(db, 'directors_signatories', 'email')) {
    db.exec(`ALTER TABLE directors_signatories ADD COLUMN email TEXT`);
  }
  if (!hasColumn(db, 'directors_signatories', 'status')) {
    db.exec(`ALTER TABLE directors_signatories ADD COLUMN status TEXT NOT NULL DEFAULT 'ACTIVE'`);
  }

  db.prepare(
    `INSERT OR IGNORE INTO system_roles (
      id, name, code, description, is_system,
      can_add, can_edit, can_del, can_approve, can_import, can_activate,
      can_deactivate, can_publish, can_pay, can_resolve, can_view, can_cancel,
      created_at, updated_at
    ) VALUES (
      'rol_client_admin', 'SME / Client Account Admin', 'CLIENT_ADMIN',
      'SME & Client portal administrator: manages portal users, roles, applications & repayments',
      1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1, ?, ?
    )`
  ).run(govNow, govNow);

  db.prepare(
    `UPDATE users
     SET role_id = (
       SELECT r.id FROM system_roles r WHERE UPPER(r.code) = UPPER(users.role) LIMIT 1
     )
     WHERE role_id IS NULL OR role_id = ''`
  ).run();

  // Preserve each role/user override across the navigation rename. A conflicting explicit denial wins.
  if (db.prepare("SELECT 1 FROM role_permissions WHERE submodule_id='testing-hub:overview' LIMIT 1").get()) {
    runInTx(db, () => {
      const groups = db.prepare(`SELECT role_id,user_id FROM role_permissions WHERE submodule_id='testing-hub:overview'
        GROUP BY role_id,user_id`).all();
      for (const group of groups) {
        const rows = db.prepare(`SELECT id,allowed FROM role_permissions WHERE role_id=? AND user_id IS ? AND
          submodule_id IN ('testing-dashboard:preview','testing-hub:overview')
          ORDER BY (submodule_id='testing-dashboard:preview') DESC, rowid DESC`).all(group.role_id, group.user_id);
        const keeper = rows[0];
        db.prepare(`DELETE FROM role_permissions WHERE role_id=? AND user_id IS ? AND
          submodule_id IN ('testing-dashboard:preview','testing-hub:overview') AND id<>?`).run(group.role_id,group.user_id,keeper.id);
        db.prepare("UPDATE role_permissions SET module_key='testing-dashboard',submodule_id='testing-dashboard:preview',allowed=? WHERE id=?")
          .run(rows.every(row => row.allowed === 1) ? 1 : 0,keeper.id);
      }
    });
  }
  // Enquiries opens for the roles that already work with leads; each role can then be changed in Widgets.
  db.prepare(`INSERT OR IGNORE INTO role_permissions (id, role_id, user_id, module_key, submodule_id, allowed, updated_at)
    SELECT 'rp_' || role_id || '_crm_enquiries', role_id, NULL, 'crm', 'crm:enquiries', allowed, ? FROM role_permissions l
    WHERE l.submodule_id='crm:leads' AND l.user_id IS NULL AND l.role_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM role_permissions e WHERE e.role_id=l.role_id AND e.user_id IS NULL AND e.submodule_id='crm:enquiries')`).run(govNow);
  // Backfill any newly added ADMIN_NAV_MODULES submodules into role_permissions idempotently
  const extraSubmodules: Array<[string, string]> = [
    ['operations', 'operations:approvals'],
    ['operations', 'operations:exceptions'],
    ['operations', 'operations:controls'],
    ['assets', 'assets:coverage'],
    ['assets', 'assets:compliance'],
    ['accounting', 'accounting:journals'],
    ['accounting', 'accounting:statements'],
    ['accounting', 'accounting:periods'],
    ['hr', 'hr:advances'],
    ['hr', 'hr:payroll'],
    ['hr', 'hr:statutory'],
    ['affiliates', 'affiliates:partners'],
    ['affiliates', 'affiliates:commissions'],
    ['reports', 'reports:portfolio'],
    ['reports', 'reports:risk-payroll'],
    ['reports', 'reports:treasury-compliance'],
    ['reports', 'reports:archive'],
    ['testing-dashboard', 'testing-dashboard:preview'],
  ];
  const extraPermRules: Record<string, (modKey: string, subId: string) => number> = {
    rol_super_admin: () => 1,
    rol_credit_mgr: (m) => (['assets', 'reports'].includes(m) ? 1 : 0),
    rol_fin_treasury: (m) => (['accounting', 'hr', 'affiliates', 'reports'].includes(m) ? 1 : 0),
    rol_payroll_ops: (m) => (['hr', 'reports'].includes(m) ? 1 : 0),
    rol_collections: (m) => (['reports'].includes(m) ? 1 : 0),
    rol_support: (_m, s) => (s === 'reports:portfolio' ? 1 : 0),
    rol_compliance: (m) => (['assets', 'reports'].includes(m) ? 1 : 0),
  };
  const extraPermStmt = db.prepare(
    `INSERT OR IGNORE INTO role_permissions (id, role_id, user_id, module_key, submodule_id, allowed, updated_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?)`
  );
  for (const [roleId, ruleFn] of Object.entries(extraPermRules)) {
    for (const [modKey, subId] of extraSubmodules) {
      if (subId === 'testing-dashboard:preview' && db.prepare('SELECT 1 FROM role_permissions WHERE role_id=? AND user_id IS NULL AND submodule_id=?').get(roleId, subId)) continue;
      extraPermStmt.run(
        `rp_${roleId}_${subId.replace(/[:\-]/g, '_')}`,
        roleId,
        modKey,
        subId,
        ruleFn(modKey, subId),
        govNow
      );
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_users_role_id ON users(role_id);
    CREATE INDEX IF NOT EXISTS idx_users_sme_id ON users(sme_id);
    CREATE INDEX IF NOT EXISTS idx_users_individual_id ON users(individual_id);
    CREATE INDEX IF NOT EXISTS idx_users_employee_id ON users(employee_id);
    CREATE INDEX IF NOT EXISTS idx_role_permissions_lookup ON role_permissions(role_id, user_id, submodule_id);
    CREATE INDEX IF NOT EXISTS idx_role_widgets_lookup ON role_widgets(role_id, widget_key);
    CREATE INDEX IF NOT EXISTS idx_support_case_audits ON audit_events(entity_id, action) WHERE entity_type='SUPPORT_CASE';
    CREATE INDEX IF NOT EXISTS idx_documents_subject ON documents(subject_type, subject_id);
    CREATE INDEX IF NOT EXISTS idx_verification_checks_subject ON verification_checks(subject_type, subject_id);
    CREATE INDEX IF NOT EXISTS idx_sme_branches_sme_id ON sme_branches(sme_id);
    CREATE INDEX IF NOT EXISTS idx_directors_sme_id ON directors_signatories(sme_id);
    CREATE INDEX IF NOT EXISTS idx_smes_affiliate_id ON smes(referred_by_affiliate_id);
  `);
}

export function getDb(dbPath?: string): DatabaseSync {
  if (dbInstance) return dbInstance;
  const resolved =
    dbPath ||
    process.env.RITCH_DB_PATH ||
    path.resolve(process.cwd(), 'data', 'ritch_capital.db');

  if (resolved !== ':memory:') {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  }
  dbInstance = openDatabase(resolved);
  return dbInstance;
}

// Never replace the application singleton or open a file for a handset rehearsal.
const isolatedHandles = new WeakSet<DatabaseSync>();
export function openIsolatedDatabase(): DatabaseSync {
  const db = openDatabase(':memory:');
  isolatedHandles.add(db);
  return db;
}

export function isIsolatedDatabase(db: DatabaseSync) {
  return isolatedHandles.has(db);
}

// SQLite CHECK lists cannot be extended in place. Retain the actual columns,
// indexes, triggers and rowids, including columns installed by older releases.
function extendChecks(db:DatabaseSync,tables:string[],marker:string,extend:(sql:string)=>string){
  const ddl=(name:string)=>String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name)!.sql);
  const update=tables.filter(t=>!ddl(t).includes(marker));
  if(update.length){
    db.exec('PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON');
    try{
      runInTx(db,()=>{
        for(const t of update){
          const sql=extend(ddl(t).replace('CREATE TABLE '+t,'CREATE TABLE extend_'+t));
          if(!sql.includes(marker)||!sql.startsWith('CREATE TABLE extend_'+t))throw new Error('Unexpected constraint on '+t);
          const dependent=db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name=? AND type IN ('trigger','index') AND sql IS NOT NULL").all(t);
          db.exec(sql);
          const cols=db.prepare('PRAGMA table_info('+t+')').all().map(c=>'"'+String(c.name).replaceAll('"','""')+'"').join(',');
          db.exec('INSERT INTO extend_'+t+'(rowid,'+cols+') SELECT rowid,'+cols+' FROM '+t);
          db.exec('DROP TABLE '+t+'; ALTER TABLE extend_'+t+' RENAME TO '+t);
          for(const item of dependent)db.exec(String(item.sql));
        }
        if(db.prepare('PRAGMA foreign_key_check').get())throw new Error('Table extension failed its reference check.');
      });
    }finally{ db.exec('PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON'); }
  }
}
function installIndividualLoans(db:DatabaseSync){
  extendChecks(db,['products','credit_applications','facilities'],"'INDIVIDUAL_LOAN'",sql=>
    sql.replace("'DIGITAL_INFRASTRUCTURE'))","'DIGITAL_INFRASTRUCTURE','INDIVIDUAL_LOAN'))"));
  db.prepare(`INSERT INTO products(id,code,family,name,version,audience,structure,min_amount_cents,max_amount_cents,
    interest_rate_bps,interest_period,rules_json,status)
    SELECT 'prd_individual','IL-V1','INDIVIDUAL_LOAN','Individual Loan',1,'INDIVIDUAL','TERM',100000,10000000,1500,'MONTHLY',
    '{"months":[1,2,3],"interest":"UPFRONT"}','ACTIVE' WHERE NOT EXISTS(SELECT 1 FROM products WHERE family='INDIVIDUAL_LOAN')
      AND NOT EXISTS(SELECT 1 FROM audit_events WHERE action='PRODUCT_DELETED' AND entity_id='prd_individual')`).run();
}

function openDatabase(resolved: string): DatabaseSync {
  const db = new DatabaseSync(resolved);
  db.exec(SCHEMA_SQL);
  installIndividualLoans(db);
  extendChecks(db,['payment_instructions','reconciliation_entries'],"'AIRTEL'",sql=>
    sql.replace(/(channel\s+TEXT\s+NOT NULL\s+CHECK\s*\(channel IN \([^)]*)\)/i,"$1,'AIRTEL')"));
  if(!hasColumn(db,'payroll_lines','approved_payout_cents'))db.exec('ALTER TABLE payroll_lines ADD COLUMN approved_payout_cents INTEGER');
  if(!hasColumn(db,'payroll_lines','payout_bank_name'))db.exec('ALTER TABLE payroll_lines ADD COLUMN payout_bank_name TEXT');
  db.exec("INSERT OR IGNORE INTO ledger_accounts(code,name,account_type,normal_balance) VALUES('1021','Airtel Money payroll float','ASSET','DEBIT')");
  applyIdempotentMigrations(db);
  followUpOwnershipReview(db);
  installProductLinks(db);
  // The day a loan began, which can be earlier than the day it was recorded.
  if (!hasColumn(db, 'facilities', 'start_date')) db.exec('ALTER TABLE facilities ADD COLUMN start_date TEXT');
  // Set when the borrower chose months: the loan then ends on the same day of the month, not after 30-day blocks.
  if (!hasColumn(db, 'approval_signatures', 'terms')) db.exec('ALTER TABLE approval_signatures ADD COLUMN terms TEXT');
  // Interest and fees staff entered on the application. Empty means the company's or product's own terms.
  for (const c of ['interest_rate_bps', 'fee_bps', 'access_fee_bps', 'maintenance_fee_bps']) if (!hasColumn(db, 'credit_applications', c)) db.exec(`ALTER TABLE credit_applications ADD COLUMN ${c} INTEGER`);
  for (const t of ['credit_applications', 'facilities']) if (!hasColumn(db, t, 'repayment_day')) db.exec(`ALTER TABLE ${t} ADD COLUMN repayment_day INTEGER`);
  if (!hasColumn(db, 'credit_applications', 'tenor_months')) db.exec('ALTER TABLE credit_applications ADD COLUMN tenor_months INTEGER');
  db.exec(APPLICATION_SOURCE_TRIGGER);
  installRecordProvenance(db);
  installLoanAccounts(db);
  installInstalments(db);
  ensureChartOfAccounts(db);
  installPaymentNotices(db);
  return db;
}

export function resetDbForTests(dbPath = ':memory:'): DatabaseSync {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {
      // ignore
    }
    dbInstance = null;
  }
  return getDb(dbPath);
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function runInTx<T>(db: DatabaseSync, fn: () => T): T {
  const depth = txDepthMap.get(db) || 0;
  if (depth === 0) {
    db.exec('BEGIN IMMEDIATE');
    txDepthMap.set(db, 1);
    try {
      const result = fn();
      db.exec('COMMIT');
      txDepthMap.set(db, 0);
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      txDepthMap.set(db, 0);
      throw err;
    }
  } else {
    const sp = `sp_${depth}_${crypto.randomUUID().slice(0, 8)}`;
    db.exec(`SAVEPOINT ${sp}`);
    txDepthMap.set(db, depth + 1);
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${sp}`);
      txDepthMap.set(db, depth);
      return result;
    } catch (err) {
      db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      db.exec(`RELEASE SAVEPOINT ${sp}`);
      txDepthMap.set(db, depth);
      throw err;
    }
  }
}
