import type { DatabaseSync } from 'node:sqlite';
import type { AuthContext } from '../middleware/auth.js';
import { candidates, policy, reviewState } from './approvalRules.js';
import { capabilityIn, featureRefused, isSubmoduleAllowed } from './rbac.js';
import { canSignApproval, type ApprovalActionKey } from './approvalControls.js';

/**
 * Approval tasks waiting on one signed-in approver, worked out from the live records each time, so an approver
 * is never left without a reminder while something they may decide is pending. Nothing the user prepared
 * themselves is listed, and under a configured approval rule only the person due to sign next sees an item.
 */
export type ApprovalTask = {
  id: string;
  kind: 'APPROVAL_TASK';
  title: string;
  message: string;
  link: string;
  count: number;
  severity: 'WARNING';
  is_read: 0;
  created_at: string;
};

type Row = { id: string; maker: string | null; label: string; created_at: string };

// Each Operations inbox queue: the pending records and who prepared them (matches approvalAccess sources).
const QUEUES: Array<{ kind: string; key: ApprovalActionKey; noun: [string, string]; tab: string; cap: 'canApprove' | 'canPay'; sql: string }> = [
  { kind: 'batch', key: 'PAYROLL_BATCH_RELEASE', noun: ['payroll batch', 'payroll batches'], tab: 'payroll:batches', cap: 'canApprove',
    sql: `SELECT id, prepared_by AS maker, batch_no AS label, created_at FROM payroll_batches
      WHERE status IN ('SME_APPROVED','RELEASE_PENDING','PARTIALLY_DISBURSED')` },
  { kind: 'cheque', key: 'CHEQUE_CLEAR', noun: ['cheque to clear', 'cheques to clear'], tab: 'payments:inbound', cap: 'canApprove',
    sql: `SELECT id, recorded_by AS maker, receipt_no || ' · ' || obligor_name AS label, created_at FROM payment_receipts WHERE channel='CHEQUE' AND clearing_status='PENDING_CLEARING'` },
  { kind: 'credit', key: 'CREDIT_DECISION', noun: ['credit application', 'credit applications'], tab: 'credit:decisions', cap: 'canApprove',
    sql: `SELECT a.id, (SELECT actor_user_id FROM audit_events WHERE entity_type='CREDIT_APPLICATION' AND entity_id=a.id
        AND action IN ('CREDIT_APPLICATION_SUBMITTED','APPLICATION_SUBMITTED') ORDER BY created_at, id LIMIT 1) AS maker,
        a.application_no || ' · ' || a.borrower_name AS label, a.created_at FROM credit_applications a WHERE a.status IN ('SUBMITTED','UNDERWRITING','CONDITIONALLY_APPROVED')` },
  { kind: 'referral', key: 'REFERRAL_APPROVAL', noun: ['referral attribution', 'referral attributions'], tab: 'affiliates:referrals', cap: 'canApprove',
    sql: `SELECT r.id, (SELECT actor_user_id FROM audit_events WHERE entity_type='REFERRAL' AND entity_id=r.id AND action='AFFILIATE_REFERRAL_LOGGED'
        ORDER BY created_at, id LIMIT 1) AS maker, r.business_name AS label, r.created_at FROM affiliate_referrals r WHERE r.attribution_status='PENDING'` },
  { kind: 'commission', key: 'COMMISSION_APPROVAL', noun: ['affiliate commission', 'affiliate commissions'], tab: 'affiliates:commissions', cap: 'canApprove',
    sql: `SELECT c.id, COALESCE((SELECT posted_by FROM journals WHERE source_module='AFFILIATE' AND source_event_id=c.id LIMIT 1),
        (SELECT actor_user_id FROM audit_events WHERE action='COMMISSION_ACCRUED' AND entity_id=c.id LIMIT 1)) AS maker,
        COALESCE((SELECT full_name FROM affiliates WHERE id=c.affiliate_id), c.id) AS label, c.created_at FROM commission_accruals c WHERE c.status='ACCRUED'` },
  { kind: 'kyc', key: 'KYC_VERIFY', noun: ['KYC document', 'KYC documents'], tab: 'kyc:documents', cap: 'canApprove',
    sql: `SELECT id, uploaded_by AS maker, COALESCE(title, file_name, id) AS label, created_at FROM documents WHERE status='PENDING'` },
  { kind: 'risk', key: 'RISK_DOC_VERIFY', noun: ['risk-scoring document', 'risk-scoring documents'], tab: 'credit:affordability', cap: 'canApprove',
    sql: `SELECT d.id, COALESCE((SELECT actor_user_id FROM audit_events WHERE action='RISK_DOCUMENT_UPLOADED' AND correlation_id=d.id LIMIT 1),
        d.uploaded_by) AS maker, COALESCE(d.title, d.file_name, d.id) AS label, d.created_at FROM credit_score_documents d WHERE d.review_status='PENDING_REVIEW'` },
];

// Second-approver requests raised from individual screens.
const REQUESTS: Array<{ key: ApprovalActionKey; noun: [string, string]; tab: string; cap: 'canApprove' | 'canEdit'; sql: string }> = [
  { key: 'MANUAL_JOURNAL', noun: ['manual journal to post', 'manual journals to post'], tab: 'accounting:journals', cap: 'canApprove',
    sql: `SELECT id, requested_by AS maker, description AS label, requested_at AS created_at FROM manual_journal_requests WHERE status='PENDING'` },
  { key: 'EMPLOYER_LIMIT', noun: ['credit limit request','credit limit requests'], tab:'registration:smes', cap:'canApprove',
    sql: `SELECT r.id,r.requested_by maker,s.legal_name label,r.created_at FROM employer_limit_requests r JOIN smes s ON s.id=r.sme_id WHERE r.status='PENDING'` },
  { key: 'PORTAL_REGISTRATION', noun: ['company registration', 'company registrations'], tab: 'crm:enquiries', cap: 'canApprove',
    sql: `SELECT id, prepared_by AS maker, company_name AS label, updated_at AS created_at FROM enquiries WHERE kind='REGISTRATION' AND status='PENDING'` },
  { key: 'PRODUCT_PRICING', noun: ['product change', 'product changes'], tab: 'credit:products', cap: 'canApprove',
    sql: `SELECT id, requested_by AS maker, COALESCE((SELECT name FROM products WHERE id=product_id), json_extract(changes_json,'$.name'), product_id) AS label, created_at FROM product_pricing_requests WHERE status='PENDING'` },
  { key: 'STAFF_PAY_CHANGE', noun: ['staff pay or bank change', 'staff pay or bank changes'], tab: 'hr:staff', cap: 'canApprove',
    sql: `SELECT id, requested_by AS maker, COALESCE((SELECT full_name FROM internal_staff WHERE id=staff_id), staff_id) AS label, requested_at AS created_at FROM internal_staff_change_requests WHERE status='PENDING'` },
  { key: 'PARTNER_PAYOUT_CHANGE', noun: ['partner payout change', 'partner payout changes'], tab: 'affiliates:partners', cap: 'canApprove',
    sql: `SELECT id, requested_by AS maker, COALESCE((SELECT full_name FROM affiliates WHERE id=affiliate_id), affiliate_id) AS label, requested_at AS created_at FROM affiliate_change_requests WHERE status='PENDING'` },
  { key: 'BULK_MESSAGE', noun: ['bulk message to send', 'bulk messages to send'], tab: 'support:communications', cap: 'canApprove',
    sql: `SELECT id, requested_by AS maker, channel || ' to ' || recipient_count || ' recipients' AS label, requested_at AS created_at FROM support_bulk_requests WHERE status='PENDING'` },
  { key: 'COLLATERAL_REVALUATION', noun: ['collateral revaluation', 'collateral revaluations'], tab: 'assets:registry', cap: 'canApprove',
    sql: `SELECT r.id, r.requested_by AS maker, COALESCE((SELECT title FROM assets_collateral WHERE id=json_extract(r.payload_json,'$.assetId')), 'Collateral') AS label, r.requested_at AS created_at FROM settings_change_requests r WHERE r.kind='ASSET_REVALUATION' AND r.status='PENDING'` },
  { key: 'RATES_RULES_CHANGE', noun: ['Rates & Rules change', 'Rates & Rules changes'], tab: 'settings:rates-rules', cap: 'canApprove',
    sql: `SELECT id, requested_by AS maker, 'Rates & Rules' AS label, requested_at AS created_at FROM settings_change_requests WHERE kind='RATES_RULES' AND status='PENDING'` },
  { key: 'COLLATERAL_EARLY_RELEASE', noun: ['early collateral release', 'early collateral releases'], tab: 'assets:registry', cap: 'canEdit',
    sql: `SELECT e.id AS id, e.actor_user_id AS maker, COALESCE((SELECT title FROM assets_collateral WHERE id=e.entity_id), e.entity_id) AS label, e.created_at FROM audit_events e
      WHERE e.entity_type='ASSET_COLLATERAL' AND e.action='COLLATERAL_EARLY_RELEASE_REQUESTED'
        AND e.created_at = (SELECT MAX(x.created_at) FROM audit_events x WHERE x.entity_type='ASSET_COLLATERAL' AND x.entity_id=e.entity_id
          AND x.action IN ('COLLATERAL_EARLY_RELEASE_REQUESTED','COLLATERAL_RELEASED','COLLATERAL_EARLY_RELEASE_CANCELLED'))` },
];

/** The loan screen that shows each family's repayments. */
export const REPAYMENT_TABS: Record<string, string> = { SALARY_ADVANCE: 'loans:salary-advance', PAYROLL_FINANCING: 'loans:payroll-financing',
  WORKING_CAPITAL: 'loans:working-capital', DIGITAL_INFRASTRUCTURE: 'loans:digital-infra', INDIVIDUAL_LOAN: 'loans:register' };

const TABLES: Record<string, string> = { batch: 'payroll_batches', cheque: 'payment_receipts', credit: 'credit_applications',
  commission: 'commission_accruals', referral: 'affiliate_referrals', kyc: 'documents', risk: 'credit_score_documents' };

function safeAll(db: DatabaseSync, sql: string): Row[] {
  try { return db.prepare(sql).all() as Row[]; } catch { return []; }
}

function task(id: string, noun: [string, string], rows: Row[], link: string, note = ''): ApprovalTask {
  const latest = rows.map((r) => String(r.created_at || '')).sort().pop() || '';
  return {
    id: 'task:' + id, kind: 'APPROVAL_TASK', link, count: rows.length, severity: 'WARNING', is_read: 0, created_at: latest,
    title: `${rows.length} ${rows.length === 1 ? noun[0] : noun[1]} awaiting your approval`,
    message: (rows.slice(0, 3).map((r) => r.label).filter(Boolean).join(', ') + (rows.length > 3 ? ` and ${rows.length - 3} more` : '')) + note,
  };
}

/** Whether this user is the one due to sign next for an inbox item under a configured QUEUE approval rule. */
function dueUnderRule(db: DatabaseSync, auth: AuthContext, kind: string, id: string, current: ReturnType<typeof policy>,
  pool: ReturnType<typeof candidates>): boolean {
  const me = pool.find((c) => c.id === auth.userId);
  if (!me || !me.queue) return false;
  const saved = db.prepare('SELECT proposal FROM approval_votes WHERE policy_id=? AND kind=? AND source=? ORDER BY rowid DESC LIMIT 1')
    .get(current.id, kind, id) as { proposal?: string } | undefined;
  let signed: Array<{ actor: string }> = [];
  if (saved?.proposal) {
    const row = db.prepare(`SELECT * FROM ${TABLES[kind]} WHERE id=?`).get(id);
    const lines = kind === 'batch' ? db.prepare('SELECT * FROM payroll_lines WHERE batch_id=? ORDER BY id').all(id) : [];
    signed = reviewState(db, 'QUEUE', kind, id, { row, lines }, JSON.parse(saved.proposal), current).votes as Array<{ actor: string }>;
  }
  if (signed.some((v) => v.actor === auth.userId)) return false;
  const step = current.steps[signed.length];
  return step === 'any' || step === 'user:' + me.id || (!!me.department && step === 'dept:' + me.department);
}

export function approvalTasksFor(db: DatabaseSync, auth: AuthContext): ApprovalTask[] {
  if (auth.portal !== 'ADMIN' || auth.isPreview) return [];
  const access = auth.access;
  const signable = (key: ApprovalActionKey, r: Row) => canSignApproval(db, key, r.id, auth.userId, r.maker, auth.fullName);
  const tasks: ApprovalTask[] = [];

  const inbox = capabilityIn(access, 'canApprove', 'operations:approvals');
  const current = policy(db, 'QUEUE');
  const pool = current.id === 'default' ? [] : candidates(db);
  for (const q of QUEUES) {
    const onScreen = capabilityIn(access, q.cap, q.tab);
    if (!onScreen && (!inbox || featureRefused(access, 'canApprove', q.tab))) continue;
    let rows = safeAll(db, q.sql).filter((r) => signable(q.key, r));
    if (current.id !== 'default') rows = rows.filter((r) => dueUnderRule(db, auth, q.kind, r.id, current, pool));
    if (rows.length) tasks.push(task(q.kind, q.noun, rows, inbox ? 'operations:approvals' : q.tab,
      current.id !== 'default' ? ' · your signature is next' : ''));
  }
  for (const r of REQUESTS) {
    if(r.key==='EMPLOYER_LIMIT'){
      // Limits open from the company page but are decided under Committee.
      if(!isSubmoduleAllowed(access,r.tab)||!capabilityIn(access,'canApprove','credit:decisions'))continue;
      const rows=safeAll(db,r.sql).filter(row=>signable(r.key,row));
      if(rows.length)tasks.push(task(r.tab,r.noun,rows,r.tab));
      continue;
    }
    if (!capabilityIn(access, r.cap, r.tab)) continue;
    const rows = safeAll(db, r.sql).filter((row) => signable(r.key, row));
    if (rows.length) tasks.push(task(r.tab, r.noun, rows, r.tab));
  }
  // Repayments always need a second person, so anyone but the submitter who can approve and open them is told.
  {
    const rows = db.prepare(`SELECT id, maker, family, created_at, json_extract(summary_json,'$.borrower') || ' · ' || reference AS label
      FROM manual_repayments WHERE status='PENDING' AND maker<>?`).all(auth.userId) as Array<Row & { family: string }>;
    const onPayments = isSubmoduleAllowed(access, 'payments:inbound');
    const mine = rows.filter((r) => capabilityIn(access, 'canApprove', 'payments:inbound', 'loans:register', REPAYMENT_TABS[r.family] || 'loans:register') &&
      (onPayments || isSubmoduleAllowed(access, REPAYMENT_TABS[r.family])));
    const link = onPayments ? 'payments:inbound' : REPAYMENT_TABS[mine[0]?.family];
    if (mine.length) tasks.push(task('repayments', ['repayment', 'repayments'], mine, link));
  }
  // Borrowers' payment notices and requests for funds need Finance to act, not a second signature.
  {
    const rows = safeAll(db, `SELECT r.id, r.kind, f.product_family AS family, r.created_at, f.obligor_name || ' · ' || f.facility_no AS label
      FROM facility_requests r JOIN facilities f ON f.id=r.facility_id WHERE r.status='PENDING' AND NOT EXISTS (SELECT 1 FROM payment_receipts p
        WHERE r.kind='PAYMENT' AND p.facility_id=r.facility_id AND p.channel=r.channel AND upper(trim(p.external_ref))=upper(r.reference))`) as Array<Row & { family: string; kind: string }>;
    const onPayments = isSubmoduleAllowed(access, 'payments:inbound');
    const mine = rows.filter((r) => capabilityIn(access, 'canPay', 'payments:inbound', 'loans:register', REPAYMENT_TABS[r.family] || 'loans:register') &&
      (onPayments || isSubmoduleAllowed(access, REPAYMENT_TABS[r.family])));
    const paid = mine.filter((r) => r.kind === 'PAYMENT').length, funds = mine.length - paid;
    if (mine.length) tasks.push({ ...task('borrower-requests', ['', ''], mine, onPayments ? 'payments:inbound' : REPAYMENT_TABS[mine[0].family]),
      title: [paid && `${paid} ${paid === 1 ? 'payment' : 'payments'} to confirm`, funds && `${funds} ${funds === 1 ? 'request' : 'requests'} for funds`].filter(Boolean).join(' and ') + ' from borrowers' });
  }
  return tasks.sort((a, b) => b.created_at.localeCompare(a.created_at));
}
