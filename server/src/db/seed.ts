import type { DatabaseSync } from 'node:sqlite';
import { hashPassword } from '../domain/passwords.js';
export { hashPassword, checkPassword } from '../domain/passwords.js';
import { ensureChartOfAccounts, postJournal } from '../domain/ledgerEngine.js';
import { kesToCents, nowNairobiISO } from '../domain/money.js';
import { calculatePayrollMaturity } from '../domain/payrollEngine.js';

interface SeedAuditInput {
  id: string;
  corr: string;
  actorId: string;
  actorRole: string;
  portal: string;
  smeId?: string | null;
  action: string;
  entityType: string;
  entityId: string;
  after?: unknown;
  reason: string;
  at: string;
}

function logSeedAudit(db: DatabaseSync, entry: SeedAuditInput): void {
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
  ).run(
    entry.id,
    entry.corr,
    entry.actorId,
    entry.actorRole,
    entry.portal,
    entry.smeId ?? null,
    entry.action,
    entry.entityType,
    entry.entityId,
    entry.after !== undefined ? JSON.stringify(entry.after) : null,
    entry.reason,
    entry.at
  );
}

/**
 * Seeds a fresh empty database through an 8-stage, chronologically ordered, auditable lifecycle:
 * 1. System Bootstrap & Core Staff Users + Opening Capital GL
 * 2. Affiliates, Individuals, SMEs, Portal Users & Verified KYC/KYB
 * 3. SME Employee Rosters, Net Salary Snapshots & Employee Portal User
 * 4. CRM Leads, Campaigns, Opportunities & Credit Applications (Historical Disbursed + Open Pipeline)
 * 5. Facilities, Collateral Perfection, Payroll Batches, Salary Advance & Per-Facility GL Disbursements
 * 6. Invoices, Cleared & Pending Payment Receipts, Reconciliations, Commissions & GL Repayments
 * 7. Operations Queues, Support Cases, Internal HR Staff & Notifications
 * 8. Signed Baseline Report Snapshot (computed live from seeded portfolio totals)
 */
export function seedDatabase(db: DatabaseSync): void {
  if (db.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get()?.file !== '') {
    throw new Error('Sample data requires an in-memory test database.');
  }
  const existingUsers = db.prepare(`SELECT COUNT(*) AS cnt FROM users`).get() as { cnt: number };
  if (existingUsers.cnt > 0) return;

  // A value exists only in the in-memory fixture for the credential masking test.
  db.prepare("UPDATE config_register SET value='test-only-mask-fixture' WHERE key='CONST_EMAIL_PASSWORD'").run();
  ensureChartOfAccounts(db);

  const now = nowNairobiISO();
  const pwHash = hashPassword('Ritch@2026!');

  // Chronological lifecycle timestamps (EAT +03:00) progressing 2026-07 -> 2026-11
  const T = {
    bootstrap: '2026-07-01T08:00:00+03:00',
    capital: '2026-07-02T09:00:00+03:00',
    affiliates: '2026-07-05T10:00:00+03:00',
    ind1: '2026-07-10T11:00:00+03:00',
    sme3: '2026-07-15T10:00:00+03:00',
    app4Sub: '2026-07-18T09:30:00+03:00',
    app4Dec: '2026-07-20T15:00:00+03:00',
    facWc2Disb: '2026-07-22T11:00:00+03:00',
    sme2: '2026-08-05T10:00:00+03:00',
    app3Sub: '2026-08-10T10:00:00+03:00',
    sme1: '2026-08-12T14:00:00+03:00',
    app3Dec: '2026-08-14T16:00:00+03:00',
    facDi1Disb: '2026-08-18T11:00:00+03:00',
    rcpHist1: '2026-08-20T14:30:00+03:00',
    rosterInit: '2026-09-01T09:00:00+03:00',
    app5Sub: '2026-09-05T10:00:00+03:00',
    app5Dec: '2026-09-08T15:00:00+03:00',
    facInd1Disb: '2026-09-10T11:00:00+03:00',
    rcpHist2: '2026-09-12T12:00:00+03:00',
    app2Sub: '2026-09-15T09:30:00+03:00',
    app2Dec: '2026-09-18T16:00:00+03:00',
    app1Sub: '2026-09-20T10:00:00+03:00',
    facWc1Disb: '2026-09-22T11:00:00+03:00',
    app1Dec: '2026-09-24T15:00:00+03:00',
    rcpHist3: '2026-09-25T14:00:00+03:00',
    facPf1Disb: '2026-09-28T11:00:00+03:00',
    rcpHist5: '2026-10-10T10:30:00+03:00',
    rcpHist6: '2026-10-15T11:00:00+03:00',
    rcpHist7: '2026-10-20T13:00:00+03:00',
    rcpHist4: '2026-10-25T15:00:00+03:00',
    pbCreated: '2026-10-28T10:00:00+03:00',
    pbLocked: '2026-10-28T10:14:00+03:00',
    rosterNov: '2026-11-01T08:30:00+03:00',
    invNov: '2026-11-01T09:00:00+03:00',
    rcp1: '2026-11-05T14:20:00+03:00',
    appPending1: '2026-11-10T10:00:00+03:00',
    rcp2: '2026-11-15T11:30:00+03:00',
    sa1: '2026-11-16T10:15:00+03:00',
    appPending2: '2026-11-16T14:00:00+03:00',
    appPending3: '2026-11-18T11:00:00+03:00',
    reportSnap: '2026-11-20T17:00:00+03:00',
  };

  // =========================================================================
  // STAGE 1: System Config, Confirmed Products & Core Internal Staff Users
  // =========================================================================
  const usrStmt = db.prepare(
    `INSERT INTO users (id, email, phone, full_name, password_hash, portal, role, sme_id, individual_id, employee_id, affiliate_id, mfa_enabled, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'ACTIVE', ?)`
  );

  // Register core internal staff FIRST so every subsequent entity has a valid creator/approver
  const staffUsers = [
    ['usr_admin_1', 'admin@ritchcapital.co.ke', '+254700100100', 'Wanjiku Mwangi', 'ADMIN', 'SUPER_ADMIN'],
    ['usr_credit_1', 'credit@ritchcapital.co.ke', '+254700100101', 'Brian Ochieng', 'ADMIN', 'CREDIT_MANAGER'],
    ['usr_finance_1', 'finance@ritchcapital.co.ke', '+254700100102', 'Catherine Muthoni', 'ADMIN', 'FINANCE_TREASURY'],
  ] as const;
  for (const [id, email, phone, name, portal, role] of staffUsers) {
    usrStmt.run(id, email, phone, name, pwHash, portal, role, null, null, null, null, T.bootstrap);
    logSeedAudit(db, {
      id: `aud_reg_${id}`,
      corr: `reg_${id}`,
      actorId: 'usr_admin_1',
      actorRole: 'SUPER_ADMIN',
      portal: 'ADMIN',
      action: 'USER_REGISTERED',
      entityType: 'USER',
      entityId: id,
      after: { email, role, portal },
      reason: `Registered core platform user ${name} (${role})`,
      at: T.bootstrap,
    });
  }

  const configs = [
    ['SA_WINDOW_START_DAY', '15', 'SALARY_ADVANCE', 'Monthly start day (inclusive) for employee Salary Advance requests', 'Head of Product'],
    ['SA_WINDOW_END_DAY', '20', 'SALARY_ADVANCE', 'Monthly end day (inclusive) for employee Salary Advance requests', 'Head of Product'],
    ['SA_PROCESSING_FEE_BPS', '1000', 'SALARY_ADVANCE', 'Salary Advance processing fee in basis points (1000 = 10%)', 'Finance & Pricing'],
    ['SA_SIMULATED_DAY_OF_MONTH', 'LIVE', 'TESTING', 'Override day-of-month (1-31) or LIVE for Africa/Nairobi system clock', 'QA / Admin'],
    ['PF_MAX_CALENDAR_DAYS', '30', 'PAYROLL_FINANCING', 'Maximum calendar days to Payroll Financing maturity', 'Credit Policy'],
    ['PF_BEFORE_25TH_DAY', '24', 'PAYROLL_FINANCING', 'Latest day of following month satisfying before-25th rule', 'Credit Policy'],
    ['PF_AUTO_COLLECTION_ALLOWED', 'FALSE', 'PAYROLL_FINANCING', 'Confirmed rule: manual repayment only (Bank/M-Pesa/Cheque)', 'Operations'],
    ['AFF_YEAR1_MIN_BPS', '25', 'AFFILIATE', 'Minimum Year 1 affiliate commission rate (0.25% on Payroll Overdraft & Salary Advances)', 'Partnerships'],
    ['AFF_YEAR1_MAX_BPS', '100', 'AFFILIATE', 'Maximum Year 1 affiliate commission rate (1.00% on Payroll Overdraft & Salary Advances)', 'Partnerships'],
    ['WC_ISP_ARR_MAX_PCT', '70', 'WORKING_CAPITAL', 'Baseline ISP/Telecom sizing ceiling (% of ARR covered by net revenue)', 'Credit Policy'],
  ];
  const cfgStmt = db.prepare(
    `INSERT INTO config_register (key, value, category, description, version, owner, updated_by, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, 'usr_admin_1', ?)`
  );
  for (const [k, v, cat, desc, owner] of configs) {
    cfgStmt.run(k, v, cat, desc, owner, T.bootstrap);
  }

  const prodStmt = db.prepare(
    `INSERT INTO products (id, code, family, name, version, audience, structure, min_amount_cents, max_amount_cents, fee_bps, access_fee_bps, maintenance_fee_bps, interest_rate_bps, interest_period, rules_json, status)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'MONTHLY', ?, 'ACTIVE')`
  );
  prodStmt.run(
    'prd_sa', 'SA-STD-V1', 'SALARY_ADVANCE', 'Salary Advance (Employer-Backed)',
    'SME Employees (Pre-Approved Roster)', 'ADVANCE',
    kesToCents(1000), kesToCents(200000), 1000, 0, 0, 0,
    JSON.stringify({ capRule: 'FIXED_NET_PAY_BANDS', windowDays: [15, 20], obligor: 'EMPLOYER', autoApprove: true })
  );
  prodStmt.run(
    'prd_pf', 'PF-OVR-V1', 'PAYROLL_FINANCING', 'Payroll Financing / Payroll Overdraft',
    'SMEs & Employers', 'REVOLVING',
    kesToCents(100000), kesToCents(25000000), 250, 0, 0, 350,
    JSON.stringify({ maturityRule: 'EARLIEST_OF_30D_24TH_NEXT_PAYROLL', manualRepaymentOnly: true, statutoryCalc: false })
  );
  prodStmt.run(
    'prd_wc', 'WC-ISP-V1', 'WORKING_CAPITAL', 'Working Capital (General & ISP/Telecom)',
    'SMEs, ISPs & Telecom Operators', 'TERM_OR_REVOLVING',
    kesToCents(250000), kesToCents(50000000), 200, 0, 0, 300,
    JSON.stringify({ supportsDrrMrrArr: true, arrCoverageCeilingPct: 70 })
  );
  prodStmt.run(
    'prd_di', 'DI-INF-V1', 'DIGITAL_INFRASTRUCTURE', 'Digital Infrastructure Financing',
    'ISPs, Data Centres & Infratech', 'TERM_OR_REVOLVING',
    kesToCents(500000), kesToCents(100000000), 200, 0, 0, 300,
    JSON.stringify({ subtypes: ['DATA_CENTRE_RACK', 'COLOCATION_CAPITAL', 'CROSS_CONNECT', 'ASN_NUMBER', 'ISP_LICENCE', 'NETWORK_EQUIPMENT'] })
  );

  postJournal(db, {
    sourceModule: 'TREASURY',
    sourceEventId: 'OPENING_CAPITAL_2026',
    description: 'Opening Capital & Settlement Float Funding',
    postedBy: 'usr_finance_1',
    postingDate: '2026-07-02',
    lines: [
      { accountCode: '1010', debitCents: kesToCents(45000000), memo: 'KCB Bank Settlement Float' },
      { accountCode: '1020', debitCents: kesToCents(10000000), memo: 'M-Pesa B2C Disbursement Float' },
      { accountCode: '3010', creditCents: kesToCents(55000000), memo: 'Capital & Funding Pool' },
    ],
  });

  // =========================================================================
  // STAGE 2: Affiliates, Individual Borrowers, SMEs, Portal Users & KYC/KYB
  // =========================================================================
  db.prepare(
    `INSERT INTO affiliates (id, affiliate_code, full_name, category, phone, email, retainer_monthly_cents, commission_rate_bps, payout_channel, payout_account, agreement_start, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`
  ).run(
    'aff_1', 'RC-AFF-001', 'Samuel Kariuki', 'INDEPENDENT_AFFILIATE', '+254722110099',
    'affiliate@ritchcapital.co.ke', kesToCents(45000), 100, 'MPESA', '+254722110099', '2026-01-10', T.affiliates
  );
  db.prepare(
    `INSERT INTO affiliates (id, affiliate_code, full_name, category, phone, email, retainer_monthly_cents, commission_rate_bps, payout_channel, payout_account, agreement_start, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`
  ).run(
    'aff_2', 'RC-BD-002', 'Linet Akinyi', 'BD_STAFF', '+254733445566',
    'linet@ritchcapital.co.ke', kesToCents(85000), 75, 'BANK', 'KCB-1102998811', '2024-06-01', T.affiliates
  );
  usrStmt.run('usr_aff_1', 'affiliate@ritchcapital.co.ke', '+254722110099', 'Samuel Kariuki', pwHash, 'AFFILIATE', 'AFFILIATE_PARTNER', null, null, null, 'aff_1', T.affiliates);

  // Individual Borrowers + Portal User
  db.prepare(
    `INSERT INTO individual_customers (id, full_name, national_id, phone, email, kra_pin, address, business_activity, kyc_status, risk_rating, relationship_manager, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'VERIFIED', 'LOW', 'Mercy Chebet', 'ACTIVE', ?)`
  ).run(
    'ind_1', 'Amina Hassan', '29884512', '+254712345678', 'client@ritchcapital.co.ke',
    'A009123456Z', 'Kilimani, Nairobi', 'Hassan Fiber Link (Sole Proprietor)', T.ind1
  );
  db.prepare(
    `INSERT INTO individual_customers (id, full_name, national_id, phone, email, kra_pin, address, business_activity, kyc_status, risk_rating, relationship_manager, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'VERIFIED', 'STANDARD', 'Mercy Chebet', 'ACTIVE', ?)`
  ).run(
    'ind_2', 'Brian Mutiso', '31445609', '+254720998877', 'bmutiso@example.co.ke',
    'A007654321K', 'Westlands, Nairobi', 'Last-Mile Fibre Contractor', T.ind1
  );
  usrStmt.run('usr_client_1', 'client@ritchcapital.co.ke', '+254712345678', 'Amina Hassan', pwHash, 'CLIENT', 'INDIVIDUAL_BORROWER', null, 'ind_1', null, null, T.ind1);
  logSeedAudit(db, {
    id: 'aud_ind_1',
    corr: 'onboard_ind_1',
    actorId: 'usr_admin_1',
    actorRole: 'SUPER_ADMIN',
    portal: 'ADMIN',
    action: 'INDIVIDUAL_REGISTERED',
    entityType: 'INDIVIDUAL_CUSTOMER',
    entityId: 'ind_1',
    after: { fullName: 'Amina Hassan', nationalId: '29884512' },
    reason: 'Registered individual borrower & provisioned Client Portal account',
    at: T.ind1,
  });

  // SMEs + Branches + Directors + Portal Users
  db.prepare(
    `INSERT INTO smes (
      id, legal_name, trading_name, registration_number, kra_pin, sector, is_isp_telecom,
      county, address, primary_contact_name, primary_contact_phone, primary_contact_email,
      payroll_day_of_month, next_payroll_date, salary_advance_enabled, payroll_financing_enabled,
      kyb_status, risk_grade, relationship_manager, referred_by_affiliate_id, activation_date, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'VERIFIED', 'A', 'Mercy Chebet', 'aff_1', '2026-08-12', 'ACTIVE', ?)`
  ).run(
    'sme_1', 'Savanna Fiber Communications Ltd', 'Savanna Fiber Ltd', 'PVT-2021-08421', 'P051829301Q',
    'ISP / Telecommunications', 1, 'Nairobi', 'Upper Hill, Mara Road, 4th Flr',
    'David Kamau', '+254722889900', 'approver@savannafiber.co.ke',
    28, '2026-11-28', T.sme1
  );

  db.prepare(
    `INSERT INTO smes (
      id, legal_name, trading_name, registration_number, kra_pin, sector, is_isp_telecom,
      county, address, primary_contact_name, primary_contact_phone, primary_contact_email,
      payroll_day_of_month, next_payroll_date, salary_advance_enabled, payroll_financing_enabled,
      kyb_status, risk_grade, relationship_manager, referred_by_affiliate_id, activation_date, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'VERIFIED', 'B+', 'Mercy Chebet', 'aff_1', '2024-09-15', 'ACTIVE', ?)`
  ).run(
    'sme_2', 'Kifaru Cloud & Data Centres Ltd', 'Kifaru Cloud Networks', 'PVT-2019-44120', 'P051334422M',
    'Digital Infrastructure / Data Centre', 1, 'Nairobi', 'Mombasa Road, Sameer Business Park',
    'Peter Kiprop', '+254733112233', 'owner@kifarucloud.co.ke',
    30, '2026-11-30', T.sme2
  );

  db.prepare(
    `INSERT INTO smes (
      id, legal_name, trading_name, registration_number, kra_pin, sector, is_isp_telecom,
      county, address, primary_contact_name, primary_contact_phone, primary_contact_email,
      payroll_day_of_month, next_payroll_date, salary_advance_enabled, payroll_financing_enabled,
      kyb_status, risk_grade, relationship_manager, referred_by_affiliate_id, activation_date, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'VERIFIED', 'B', 'Josephat Ndegwa', NULL, '2025-11-01', 'ACTIVE', ?)`
  ).run(
    'sme_3', 'Rift Valley Cold Chain Logistics Ltd', 'Rift Valley Logistics', 'PVT-2020-11298', 'P051990011R',
    'Transport & Logistics', 0, 'Nakuru', 'Kenyatta Avenue, Nakuru',
    'Esther Wanjiru', '+254711223344', 'finance@riftlogistics.co.ke',
    27, '2026-11-27', T.sme3
  );

  usrStmt.run('usr_sme2_owner', 'owner@kifarucloud.co.ke', '+254733112233', 'Peter Kiprop', pwHash, 'SME', 'PRIMARY_OWNER', 'sme_2', null, null, null, T.sme2);
  usrStmt.run('usr_sme1_prep', 'preparer@savannafiber.co.ke', '+254722889901', 'Grace Njeri', pwHash, 'SME', 'PAYROLL_PREPARER', 'sme_1', null, null, null, T.sme1);
  usrStmt.run('usr_sme1_app', 'approver@savannafiber.co.ke', '+254722889900', 'David Kamau', pwHash, 'SME', 'PAYROLL_APPROVER', 'sme_1', null, null, null, T.sme1);

  logSeedAudit(db, {
    id: 'aud_sme_3', corr: 'onboard_sme_3', actorId: 'usr_admin_1', actorRole: 'SUPER_ADMIN', portal: 'ADMIN', smeId: 'sme_3',
    action: 'SME_REGISTERED', entityType: 'SME', entityId: 'sme_3', after: { tradingName: 'Rift Valley Logistics', regNo: 'PVT-2020-11298' },
    reason: 'Onboarded SME Rift Valley Cold Chain Logistics Ltd', at: T.sme3,
  });
  logSeedAudit(db, {
    id: 'aud_sme_2', corr: 'onboard_sme_2', actorId: 'usr_admin_1', actorRole: 'SUPER_ADMIN', portal: 'ADMIN', smeId: 'sme_2',
    action: 'SME_REGISTERED', entityType: 'SME', entityId: 'sme_2', after: { tradingName: 'Kifaru Cloud Networks', regNo: 'PVT-2019-44120' },
    reason: 'Onboarded SME Kifaru Cloud Networks & provisioned portal owner', at: T.sme2,
  });
  logSeedAudit(db, {
    id: 'aud_sme_1', corr: 'onboard_sme_1', actorId: 'usr_admin_1', actorRole: 'SUPER_ADMIN', portal: 'ADMIN', smeId: 'sme_1',
    action: 'SME_REGISTERED', entityType: 'SME', entityId: 'sme_1', after: { tradingName: 'Savanna Fiber Ltd', regNo: 'PVT-2021-08421' },
    reason: 'Onboarded SME Savanna Fiber Ltd & provisioned maker/checker portal users', at: T.sme1,
  });

  db.prepare(
    `INSERT INTO sme_branches (id, sme_id, branch_name, branch_type, county, address, gps_coords, contact_person)
     VALUES ('br_1', 'sme_1', 'Upper Hill NOC & HQ', 'HQ / NOC', 'Nairobi', 'Mara Road, Upper Hill', '-1.2989, 36.8147', 'David Kamau')`
  ).run();
  db.prepare(
    `INSERT INTO sme_branches (id, sme_id, branch_name, branch_type, county, address, gps_coords, contact_person)
     VALUES ('br_2', 'sme_2', 'Sameer Tier-III Rack Hall', 'DATA_CENTRE', 'Nairobi', 'Mombasa Road', '-1.3264, 36.8669', 'Peter Kiprop')`
  ).run();
  db.prepare(
    `INSERT INTO directors_signatories (id, sme_id, full_name, national_id, capacity, ownership_pct, verified)
     VALUES ('dir_1', 'sme_1', 'David Kamau', '24551109', 'DIRECTOR', 65, 1),
            ('dir_2', 'sme_1', 'Grace Njeri', '26778812', 'SIGNATORY', 35, 1),
            ('dir_3', 'sme_2', 'Peter Kiprop', '23110044', 'BENEFICIAL_OWNER', 80, 1)`
  ).run();

  db.prepare(
    `INSERT INTO affiliate_referrals (id, affiliate_id, business_name, contact_person, contact_phone, sme_id, attribution_status, activation_date, approved_by, created_at)
     VALUES ('ref_1', 'aff_1', 'Savanna Fiber Ltd', 'David Kamau', '+254722889900', 'sme_1', 'APPROVED', '2026-08-12', 'usr_admin_1', ?),
            ('ref_2', 'aff_1', 'Kifaru Cloud Networks', 'Peter Kiprop', '+254733112233', 'sme_2', 'APPROVED', '2024-09-15', 'usr_admin_1', ?),
            ('ref_3', 'aff_1', 'Turkana Solar Microgrids Ltd', 'Hassan Ali', '+254711009988', NULL, 'PENDING', NULL, NULL, ?)`
  ).run(T.sme1, T.sme2, T.appPending1);

  // KYC/KYB Documents & Verification Checks
  db.prepare(
    `INSERT INTO documents (id, subject_type, subject_id, doc_type, title, file_name, status, verified_by, expiry_date, version, uploaded_by, created_at)
     VALUES
       ('doc_1', 'SME', 'sme_1', 'CR12_OWNERSHIP', 'CR12 Certificate & Beneficial Ownership', 'savanna_cr12_2026.pdf', 'VERIFIED', 'usr_credit_1', '2027-05-01', 1, 'usr_sme1_app', ?),
       ('doc_2', 'SME', 'sme_1', 'KRA_PIN', 'KRA PIN & Tax Compliance Certificate', 'savanna_tcc_2026.pdf', 'VERIFIED', 'usr_credit_1', '2027-06-30', 1, 'usr_sme1_app', ?),
       ('doc_3', 'INDIVIDUAL', 'ind_1', 'NATIONAL_ID', 'National ID Front & Back', 'amina_id.pdf', 'VERIFIED', 'usr_credit_1', NULL, 1, 'usr_client_1', ?)`
  ).run(T.sme1, T.sme1, T.ind1);

  db.prepare(
    `INSERT INTO verification_checks (id, subject_type, subject_id, provider, reference_no, result_status, summary, checked_by, checked_at)
     VALUES
       ('chk_1', 'SME', 'sme_1', 'BRS_CR12', 'BRS-998120', 'MATCHED', 'Directors David Kamau (65%) and Grace Njeri (35%) verified.', 'usr_credit_1', ?),
       ('chk_2', 'INDIVIDUAL', 'ind_1', 'IPRS_ID', 'IPRS-29884512', 'MATCHED', 'Identity details matched National Registry.', 'usr_credit_1', ?),
       ('chk_3', 'SME', 'sme_1', 'CRB_METROPOLE', 'CRB-SF-7712', 'MATCHED', 'Credit score 742 (Performing, zero adverse listings).', 'usr_credit_1', ?)`
  ).run(T.sme1, T.ind1, T.sme1);

  logSeedAudit(db, {
    id: 'aud_kyc_1', corr: 'kyc_sme_1', actorId: 'usr_credit_1', actorRole: 'CREDIT_MANAGER', portal: 'ADMIN', smeId: 'sme_1',
    action: 'KYC_VERIFIED', entityType: 'SME', entityId: 'sme_1', after: { brs: 'MATCHED', crbScore: 742, kraPin: 'VERIFIED' },
    reason: 'Completed KYB/CRB/BRS verification for Savanna Fiber Ltd prior to underwriting', at: T.sme1,
  });

  // =========================================================================
  // STAGE 3: SME Employee Rosters, Net Salary Snapshots & Employee User
  // =========================================================================
  db.prepare(
    `INSERT INTO employee_roster_periods (
      id, sme_id, period_label, uploaded_by, approved_by, status,
      total_employees, new_count, amended_count, inactive_count, total_net_salary_cents, created_at, confirmed_at
    ) VALUES ('rst_sme1_202611', 'sme_1', '2026-11', 'usr_sme1_prep', 'usr_sme1_app', 'CONFIRMED', 5, 0, 1, 0, ?, ?, ?)`
  ).run(kesToCents(315000), T.rosterInit, T.rosterNov);

  db.prepare(
    `INSERT INTO employee_roster_periods (
      id, sme_id, period_label, uploaded_by, approved_by, status,
      total_employees, new_count, amended_count, inactive_count, total_net_salary_cents, created_at, confirmed_at
    ) VALUES ('rst_sme2_202611', 'sme_2', '2026-11', 'usr_sme2_owner', 'usr_sme2_owner', 'CONFIRMED', 2, 0, 0, 0, ?, ?, ?)`
  ).run(kesToCents(190000), T.rosterInit, T.rosterNov);

  // Explicit fixture rates for test employers only. Missing company pricing blocks new borrowing.
  db.exec("INSERT INTO rate_overrides(id,entity_type,entity_id,entity_name,rule_key,override_value,updated_by,updated_at) SELECT 'fixture_fee_'||id,'SME',id,legal_name,'SA_PROCESSING_FEE_PCT','10','usr_admin_1','2026-11-01' FROM smes WHERE id IN ('sme_1','sme_2')");
  const employees = [
    ['emp_1', 'sme_1', 'SF-001', 'Faith Mutua', '32445566', '+254714556677', 'MPESA', '+254714556677', null, 60000, 'ACTIVE', 'rst_sme1_202611'],
    ['emp_2', 'sme_1', 'SF-002', 'Kevin Otieno', '33556677', '+254725667788', 'MPESA', '+254725667788', null, 48000, 'ACTIVE', 'rst_sme1_202611'],
    ['emp_3', 'sme_1', 'SF-003', 'Mercy Wambui', '30112233', '+254735778899', 'BANK', '011092837400', 'Co-op Bank', 75000, 'ACTIVE', 'rst_sme1_202611'],
    ['emp_4', 'sme_1', 'SF-004', 'John Njoroge', '34889900', '+254718990011', 'MPESA', '+254718990011', null, 42000, 'ACTIVE', 'rst_sme1_202611'],
    ['emp_5', 'sme_1', 'SF-005', 'Beatrice Chelangat', '31998877', '+254729001122', 'BANK', '1209384756', 'KCB Bank', 90000, 'ACTIVE', 'rst_sme1_202611'],
    ['emp_6', 'sme_2', 'KC-001', 'Dennis Kipchoge', '33001122', '+254721334455', 'MPESA', '+254721334455', null, 110000, 'ACTIVE', 'rst_sme2_202611'],
    ['emp_7', 'sme_2', 'KC-002', 'Sharon Adhiambo', '34112233', '+254722445566', 'BANK', '0100998877', 'Stanbic', 80000, 'ACTIVE', 'rst_sme2_202611'],
  ] as const;

  const empStmt = db.prepare(
    `INSERT INTO sme_employees (id, sme_id, employee_code, full_name, national_id, phone, payout_channel, payout_account, bank_name, net_salary_cents, pre_approved_salary_advance, status, effective_period, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, '2026-11', ?)`
  );
  const snapStmt = db.prepare(
    `INSERT INTO net_salary_snapshots (id, sme_id, employee_id, roster_period_id, period_label, net_salary_cents, employee_status, effective_date, created_by, created_at)
     VALUES (?, ?, ?, ?, '2026-11', ?, ?, ?, 'usr_sme1_app', ?)`
  );
  for (const [id, smeId, code, name, nid, phone, ch, acc, bank, salKes, st, rstId] of employees) {
    const cents = kesToCents(salKes);
    empStmt.run(id, smeId, code, name, nid, phone, ch, acc, bank, cents, st, T.rosterNov);
    snapStmt.run(`snap_${id}_202611`, smeId, id, rstId, cents, st, '2026-11-01', T.rosterNov);
    if (db.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get()?.file === '')
      db.prepare("INSERT INTO ussd_roster_contacts(snapshot_id,phone) VALUES (?,?)").run(`snap_${id}_202611`,phone);
  }
  usrStmt.run('usr_emp_1', 'faith@savannafiber.co.ke', '+254714556677', 'Faith Mutua', pwHash, 'EMPLOYEE', 'EMPLOYEE_BENEFICIARY', 'sme_1', null, 'emp_1', null, T.rosterInit);
  logSeedAudit(db, {
    id: 'aud_roster_sme1', corr: 'roster_sme1_202611', actorId: 'usr_sme1_app', actorRole: 'PAYROLL_APPROVER', portal: 'SME', smeId: 'sme_1',
    action: 'ROSTER_CONFIRMED', entityType: 'EMPLOYEE_ROSTER_PERIOD', entityId: 'rst_sme1_202611',
    after: { totalEmployees: 5, totalNetSalaryKes: 315000 }, reason: 'Maker-checker confirmed Nov 2026 employee roster for Savanna Fiber Ltd', at: T.rosterNov,
  });

  // =========================================================================
  // STAGE 4: CRM Leads, Campaigns, Opportunities & All Credit Applications
  // =========================================================================
  db.prepare(
    `INSERT INTO leads (id, lead_type, business_or_name, contact_name, phone, email, location, product_interest, source, affiliate_id, assigned_owner, status, estimated_value_cents, notes, created_at)
     VALUES
       ('ld_1', 'ISP_TELECOM', 'Mawingu Metro Fiber Ltd', 'Collins Kiprono', '+254721889900', 'collins@mawingumetro.co.ke', 'Eldoret', 'DIGITAL_INFRASTRUCTURE', 'AFFILIATE', 'aff_1', 'Mercy Chebet', 'QUALIFIED', ?, 'Needs 8M for tower backhaul & cross-connect', ?),
       ('ld_2', 'EMPLOYER', 'Nairobi Fresh Produce Co.', 'Jane Muthoni', '+254733554433', 'hr@nairobifresh.co.ke', 'Nairobi', 'SALARY_ADVANCE', 'WEBSITE', NULL, 'Mercy Chebet', 'CONTACTED', ?, '120 employees interested in 15th-20th Salary Advance', ?),
       ('ld_3', 'SME', 'Turkana Solar Microgrids Ltd', 'Hassan Ali', '+254711009988', 'hassan@turkanasolar.co.ke', 'Lodwar', 'WORKING_CAPITAL', 'AFFILIATE', 'aff_1', 'Josephat Ndegwa', 'NEW', ?, 'Pending affiliate attribution approval', ?),
       ('ld_4', 'ISP_TELECOM', 'Savanna Fiber Communications Ltd', 'David Kamau', '+254722889900', 'approver@savannafiber.co.ke', 'Nairobi', 'PAYROLL_FINANCING', 'AFFILIATE', 'aff_1', 'Mercy Chebet', 'CONVERTED', ?, 'Converted SME client across WC & PF facilities', ?),
       ('ld_5', 'ISP_TELECOM', 'Kifaru Cloud & Data Centres Ltd', 'Peter Kiprop', '+254733112233', 'owner@kifarucloud.co.ke', 'Nairobi', 'DIGITAL_INFRASTRUCTURE', 'AFFILIATE', 'aff_1', 'Mercy Chebet', 'CONVERTED', ?, 'Converted Sameer Tier-III data centre capex facility', ?),
       ('ld_6', 'SME', 'Rift Valley Cold Chain Logistics Ltd', 'Esther Wanjiru', '+254711223344', 'finance@riftlogistics.co.ke', 'Nakuru', 'WORKING_CAPITAL', 'DIRECT', NULL, 'Josephat Ndegwa', 'CONVERTED', ?, 'Converted general working capital term loan', ?)`
  ).run(
    kesToCents(8000000), T.appPending1,
    kesToCents(1800000), T.appPending2,
    kesToCents(5000000), T.appPending3,
    kesToCents(10500000), T.sme1,
    kesToCents(15000000), T.sme2,
    kesToCents(3500000), T.sme3
  );

  db.prepare(
    `INSERT INTO campaigns (id, name, channel, utm_source, budget_cents, leads_count, conversions_count, status, created_at)
     VALUES
       ('cmp_1', 'Q4 ISP & Data Centre Capex Drive', 'LINKEDIN_B2B', 'linkedin_isp', ?, 18, 4, 'ACTIVE', ?),
       ('cmp_2', 'SME Payroll Relief Campaign', 'EMAIL_WHATSAPP', 'wa_payroll', ?, 42, 11, 'ACTIVE', ?)`
  ).run(kesToCents(350000), T.sme1, kesToCents(180000), T.rosterInit);

  db.prepare(
    `INSERT INTO opportunities (id, sme_id, lead_id, title, product_family, proposed_amount_cents, stage, probability, expected_close_date, owner_name, created_at)
     VALUES
       ('opp_1', 'sme_1', NULL, 'Savanna Fiber iColo Cross-Connect Expansion', 'DIGITAL_INFRASTRUCTURE', ?, 'UNDERWRITING', 80, '2026-11-30', 'Mercy Chebet', ?),
       ('opp_2', NULL, 'ld_1', 'Mawingu Metro Fiber Backhaul Facility', 'DIGITAL_INFRASTRUCTURE', ?, 'PROPOSAL', 60, '2026-12-15', 'Mercy Chebet', ?)`
  ).run(kesToCents(4500000), T.appPending1, kesToCents(8000000), T.appPending2);

  // 5 Disbursed Applications backing fac_wc_2, fac_di_1, fac_ind_1, fac_wc_1, fac_pf_1 (1:1 lineage)
  const appStmt = db.prepare(
    `INSERT INTO credit_applications (
      id, application_no, product_family, product_subtype, structure, borrower_type, borrower_id, borrower_name,
      requested_amount_cents, tenor_days, purpose, drr_cents, mrr_cents, arr_cents,
      monthly_revenue_cents, monthly_expense_cents, collateral_summary, technical_notes,
      risk_score, risk_grade, affordability_status, assigned_officer, status, decision_rationale, decided_by, decided_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  appStmt.run(
    'app_4', 'APP-2026-0001', 'WORKING_CAPITAL', 'GENERAL_TERM_LOAN', 'TERM',
    'SME', 'sme_3', 'Rift Valley Logistics', kesToCents(3500000), 180,
    'Cold-chain fleet working capital replenishment',
    0, 0, 0, kesToCents(2800000), kesToCents(1750000), 'Commercial truck chattel + receivables assignment',
    '6-month bank statement cashflow verified', 71, 'B', 'PASS', 'usr_credit_1', 'DISBURSED',
    'Approved under SME Working Capital Policy v1.0', 'usr_admin_1', T.app4Dec, T.app4Sub
  );
  appStmt.run(
    'app_3', 'APP-2026-0002', 'DIGITAL_INFRASTRUCTURE', 'DATA_CENTRE_RACK', 'TERM',
    'SME', 'sme_2', 'Kifaru Cloud Networks', kesToCents(15000000), 540,
    'Sameer Tier-III 12x 42U high-density rack expansion',
    kesToCents(190000), kesToCents(5700000), kesToCents(68400000), kesToCents(5700000), kesToCents(3200000),
    'Perfected rack hall chattel lien + Jubilee insurance',
    'Tier-III colocation leases validated for 36 months', 84, 'B+', 'PASS', 'usr_credit_1', 'DISBURSED',
    'Approved within 70% ISP ARR ceiling', 'usr_admin_1', T.app3Dec, T.app3Sub
  );
  appStmt.run(
    'app_5', 'APP-2026-0003', 'WORKING_CAPITAL', 'SOLE_PROP_TERM', 'TERM',
    'INDIVIDUAL', 'ind_1', 'Amina Hassan (Hassan Fiber Link)', kesToCents(1200000), 270,
    'Last-mile fiber drop installation equipment & inventory',
    0, 0, 0, kesToCents(540000), kesToCents(290000), 'Personal guarantee + M-Pesa merchant statement',
    'Verified IPRS ID and 6-month M-Pesa collections', 80, 'A-', 'PASS', 'usr_credit_1', 'DISBURSED',
    'Approved sole-proprietor term facility', 'usr_credit_1', T.app5Dec, T.app5Sub
  );
  appStmt.run(
    'app_2', 'APP-2026-0004', 'WORKING_CAPITAL', 'ISP_ARR_REVOLVING', 'REVOLVING',
    'SME', 'sme_1', 'Savanna Fiber Ltd', kesToCents(8000000), 330,
    'Metro fiber ISP working capital revolving facility',
    kesToCents(115000), kesToCents(3450000), kesToCents(41400000), kesToCents(3450000), kesToCents(2100000),
    'Employer & ISP cashflow assignment + CRB clear check',
    'CAK NFP Tier 3 licence verified valid until 2029', 86, 'A', 'PASS', 'usr_credit_1', 'DISBURSED',
    'Approved revolving ISP ARR facility', 'usr_admin_1', T.app2Dec, T.app2Sub
  );
  appStmt.run(
    'app_1', 'APP-2026-0005', 'PAYROLL_FINANCING', 'SME_PAYROLL_OVERDRAFT', 'REVOLVING',
    'SME', 'sme_1', 'Savanna Fiber Ltd', kesToCents(2500000), 30,
    'Employer-backed monthly payroll overdraft line',
    kesToCents(115000), kesToCents(3450000), kesToCents(41400000), kesToCents(3450000), kesToCents(2100000),
    'Signed Employer Salary Advance & Payroll Indemnity',
    'Net salary roster confirmed by Savanna maker-checker', 88, 'A', 'PASS', 'usr_credit_1', 'DISBURSED',
    'Approved Payroll Overdraft subject to 30d/24th/next-payroll rule', 'usr_admin_1', T.app1Dec, T.app1Sub
  );

  // Active Demand Pipeline Applications
  appStmt.run(
    'app_pending_1', 'APP-2026-0101', 'DIGITAL_INFRASTRUCTURE', 'CROSS_CONNECT', 'TERM',
    'SME', 'sme_1', 'Savanna Fiber Ltd', kesToCents(4500000), 360,
    'IXP & Tier-1 Cross-Connect expansion at iColo Nairobi',
    kesToCents(115000), kesToCents(3450000), kesToCents(41400000),
    kesToCents(3450000), kesToCents(2100000), 'Cross-connect contract + Cisco ASR router lien',
    'Technical review confirmed 99.98% uptime SLA and CAK ISP licence valid until 2029',
    82, 'A-', 'PASS', 'usr_credit_1', 'UNDERWRITING', null, null, null, T.appPending1
  );
  appStmt.run(
    'app_pending_2', 'APP-2026-0102', 'DIGITAL_INFRASTRUCTURE', 'ASN_NUMBER', 'REVOLVING',
    'SME', 'sme_2', 'Kifaru Cloud Networks', kesToCents(6200000), 180,
    'AFRINIC ASN & IPv4 block lease + optical DWDM equipment',
    kesToCents(165000), kesToCents(4950000), kesToCents(59400000),
    kesToCents(4950000), kesToCents(3000000), 'Network gear chattel mortgage (ASN flagged non-assignable right)',
    'Legal note: ASN allocation cannot be pledged as transferable collateral; security relies on equipment & cashflow',
    76, 'B+', 'PASS', 'usr_credit_1', 'CONDITIONALLY_APPROVED',
    'Approved pending optical gear chattel perfection', 'usr_credit_1', T.appPending2, T.appPending2
  );
  appStmt.run(
    'app_pending_3', 'APP-2026-0103', 'WORKING_CAPITAL', 'SOLE_PROP_REVOLVING', 'REVOLVING',
    'INDIVIDUAL', 'ind_1', 'Amina Hassan', kesToCents(500000), 180,
    'Last-mile ONT router inventory replenishment',
    0, 0, 0, kesToCents(420000), kesToCents(230000), 'Personal guarantee & M-Pesa till statement',
    '6-month M-Pesa statement verified', 79, 'B+', 'PASS', 'usr_credit_1', 'SUBMITTED',
    null, null, null, T.appPending3
  );

  for (const [appId, appNo, atSub, atDec] of [
    ['app_4', 'APP-2026-0001', T.app4Sub, T.app4Dec],
    ['app_3', 'APP-2026-0002', T.app3Sub, T.app3Dec],
    ['app_5', 'APP-2026-0003', T.app5Sub, T.app5Dec],
    ['app_2', 'APP-2026-0004', T.app2Sub, T.app2Dec],
    ['app_1', 'APP-2026-0005', T.app1Sub, T.app1Dec],
  ] as const) {
    logSeedAudit(db, {
      id: `aud_sub_${appId}`, corr: `app_${appId}`, actorId: 'usr_credit_1', actorRole: 'CREDIT_MANAGER', portal: 'ADMIN',
      action: 'APPLICATION_SUBMITTED', entityType: 'CREDIT_APPLICATION', entityId: appId, after: { applicationNo: appNo },
      reason: `Logged application ${appNo} for underwriting`, at: atSub,
    });
    logSeedAudit(db, {
      id: `aud_dec_${appId}`, corr: `app_${appId}`, actorId: 'usr_admin_1', actorRole: 'SUPER_ADMIN', portal: 'ADMIN',
      action: 'APPLICATION_APPROVED', entityType: 'CREDIT_APPLICATION', entityId: appId, after: { applicationNo: appNo, status: 'DISBURSED' },
      reason: `Credit Committee approved ${appNo}`, at: atDec,
    });
  }

  // =========================================================================
  // STAGE 5: Facilities, Collateral, Payroll Drawdowns, SA & Individual GL
  // =========================================================================
  const facStmt = db.prepare(
    `INSERT INTO facilities (
      id, facility_no, application_id, product_family, product_subtype, structure,
      obligor_type, obligor_id, obligor_name, approved_limit_cents, disbursed_principal_cents,
      outstanding_principal_cents, accrued_interest_fees_cents, interest_rate_bps, interest_period, fee_bps, access_fee_bps, maintenance_fee_bps,
      repayment_mode, auto_debit_allowed, next_due_date, maturity_date, days_past_due, status, product_version, agreement_ref, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'MONTHLY', ?, 0, 0, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
  );

  // Originated chronologically across Jul -> Sep 2026
  facStmt.run(
    'fac_wc_2', 'RC-WC-2025-019', 'app_4', 'WORKING_CAPITAL', 'GENERAL_TERM_LOAN', 'TERM',
    'SME', 'sme_3', 'Rift Valley Logistics', kesToCents(3500000), kesToCents(3500000),
    kesToCents(1450000), kesToCents(62000), 300, 200,
    'MONTHLY_BANK_TRANSFER', 1, '2026-10-12', '2027-01-12', 35, 'OVERDUE', 'AGR-WC-2025-019', T.facWc2Disb
  );
  facStmt.run(
    'fac_di_1', 'RC-DI-2026-003', 'app_3', 'DIGITAL_INFRASTRUCTURE', 'DATA_CENTRE_RACK', 'TERM',
    'SME', 'sme_2', 'Kifaru Cloud Networks', kesToCents(15000000), kesToCents(15000000),
    kesToCents(11400000), kesToCents(210000), 300, 200,
    'MONTHLY_INVOICE_TRANSFER', 1, '2026-11-30', '2028-03-15', 0, 'ACTIVE', 'AGR-DI-2026-003', T.facDi1Disb
  );
  facStmt.run(
    'fac_ind_1', 'RC-IND-2026-004', 'app_5', 'WORKING_CAPITAL', 'SOLE_PROP_TERM', 'TERM',
    'INDIVIDUAL', 'ind_1', 'Amina Hassan (Hassan Fiber Link)', kesToCents(1200000), kesToCents(1200000),
    kesToCents(780000), kesToCents(19200), 300, 200,
    'MPESA_OR_BANK', 1, '2026-12-01', '2027-06-01', 0, 'ACTIVE', 'AGR-IND-2026-004', T.facInd1Disb
  );
  facStmt.run(
    'fac_wc_1', 'RC-WC-2026-002', 'app_2', 'WORKING_CAPITAL', 'ISP_ARR_REVOLVING', 'REVOLVING',
    'SME', 'sme_1', 'Savanna Fiber Ltd', kesToCents(8000000), kesToCents(5500000),
    kesToCents(4200000), kesToCents(94000), 300, 200,
    'MONTHLY_BANK_TRANSFER', 1, '2026-12-05', '2027-08-01', 0, 'ACTIVE', 'AGR-WC-2026-002', T.facWc1Disb
  );
  facStmt.run(
    'fac_pf_1', 'RC-PF-2026-001', 'app_1', 'PAYROLL_FINANCING', 'SME_PAYROLL_OVERDRAFT', 'REVOLVING',
    'SME', 'sme_1', 'Savanna Fiber Ltd', kesToCents(2500000), kesToCents(1250000),
    kesToCents(650000), kesToCents(18500), 350, 250,
    'MANUAL_BANK_MPESA_CHEQUE', 0, '2026-11-24', '2026-11-24', 0, 'ACTIVE', 'AGR-PF-2026-001', T.facPf1Disb
  );

  // Per-facility GL disbursement entries & audit events
  const facDisbEntries: Array<[string, string, string, string, number, string, string]> = [
    ['fac_wc_2', 'RC-WC-2025-019', '1230', 'sme_3', 3500000, '2026-07-22', T.facWc2Disb],
    ['fac_di_1', 'RC-DI-2026-003', '1240', 'sme_2', 15000000, '2026-08-18', T.facDi1Disb],
    ['fac_ind_1', 'RC-IND-2026-004', '1250', 'ind_1', 1200000, '2026-09-10', T.facInd1Disb],
    ['fac_wc_1', 'RC-WC-2026-002', '1230', 'sme_1', 5500000, '2026-09-22', T.facWc1Disb],
  ];
  for (const [facId, facNo, acct, obligor, amtKes, pDate, at] of facDisbEntries) {
    postJournal(db, {
      sourceModule: 'LOANS_CORE',
      sourceEventId: `DISB_${facId.toUpperCase()}`,
      description: `Facility disbursement ${facNo} (${obligor})`,
      postedBy: 'usr_finance_1',
      postingDate: pDate,
      lines: [
        { accountCode: acct, debitCents: kesToCents(amtKes), subledgerRef: `FAC:${facId}`, memo: `Principal disbursed ${facNo}` },
        { accountCode: '1010', creditCents: kesToCents(amtKes), memo: `KCB bank disbursement ${facNo}` },
      ],
    });
    logSeedAudit(db, {
      id: `aud_disb_${facId}`, corr: `disb_${facId}`, actorId: 'usr_finance_1', actorRole: 'FINANCE_TREASURY', portal: 'ADMIN',
      smeId: obligor.startsWith('sme_') ? obligor : null,
      action: 'FACILITY_DISBURSED', entityType: 'FACILITY', entityId: facId, after: { facilityNo: facNo, disbursedKes: amtKes },
      reason: `Disbursed ${facNo} via KCB Settlement Bank`, at,
    });
  }

  // Collateral Perfection
  db.prepare(
    `INSERT INTO assets_collateral (id, sme_id, facility_id, asset_category, title, identifier_or_serial, counterparty_or_issuer, valuation_cents, pledgeable_legal_status, expiry_date, insurance_policy, status, created_at)
     VALUES
       ('ast_1', 'sme_2', 'fac_di_1', 'DATA_CENTRE_RACK', '12x 42U High-Density Colocation Racks', 'DC-NBO-RACK-01..12', 'iColo / Digital Realty', ?, 'PLEDGEABLE_PERFECTED', '2029-01-01', 'JUB-DC-99281', 'ACTIVE', ?),
       ('ast_2', 'sme_1', 'fac_wc_1', 'ISP_LICENCE', 'CAK Network Facilities Provider Tier 3 Licence', 'CAK/TL/NFP/04192', 'Communications Authority of Kenya', ?, 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT', '2029-06-30', NULL, 'ACTIVE', ?),
       ('ast_3', 'sme_1', NULL, 'ASN_NUMBER', 'AFRINIC Autonomous System Number Allocation', 'AS328941', 'AFRINIC', ?, 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT', '2027-12-31', NULL, 'ACTIVE', ?),
       ('ast_4', 'sme_1', 'fac_pf_1', 'EMPLOYER_UNDERTAKING', 'Signed Employer Salary Advance & Payroll Indemnity', 'UND-SF-2026-01', 'Savanna Fiber Ltd', ?, 'PLEDGEABLE_PERFECTED', '2027-02-01', NULL, 'ACTIVE', ?)`
  ).run(kesToCents(18500000), T.facDi1Disb, kesToCents(4000000), T.facWc1Disb, kesToCents(1500000), T.facWc1Disb, kesToCents(2500000), T.facPf1Disb);

  // Payroll Batches & Drawdowns: Sept historical settled cycle (600K) + Oct active cycle (650K)
  const matHist = calculatePayrollMaturity('2026-09-28', '2026-10-28');
  db.prepare(
    `INSERT INTO payroll_batches (
      id, batch_no, sme_id, facility_id, period_label, version,
      total_employees, total_net_salary_cents, total_sa_deduction_cents, total_payout_cents,
      prepared_by, approved_by_sme, approved_by_siscom, status, disbursement_date,
      maturity_30d_date, maturity_24th_next_month_date, maturity_before_next_payroll_date,
      effective_maturity_date, controlling_constraint, created_at, locked_at
    ) VALUES ('pb_hist_1', 'PB-HIST-001', 'sme_1', 'fac_pf_1', '2026-09', 1, 5, ?, ?, ?, 'usr_sme1_prep', 'usr_sme1_app', 'usr_admin_1', 'DISBURSED', '2026-09-28', ?, ?, ?, ?, ?, '2026-09-28T09:45:00+03:00', '2026-09-28T10:00:00+03:00')`
  ).run(
    kesToCents(600000), kesToCents(0), kesToCents(600000),
    matHist.constraint30Days, matHist.constraint24thNextMonth, matHist.constraintBeforeNextPayroll,
    matHist.effectiveDueDate, matHist.controllingConstraint
  );
  db.prepare(
    `INSERT INTO facility_drawdowns (
      id, drawdown_no, facility_id, sme_id, payroll_batch_id,
      principal_cents, outstanding_cents, disbursement_date,
      maturity_30d_date, maturity_24th_date, maturity_next_payroll_date,
      effective_due_date, controlling_constraint, status
    ) VALUES ('drw_hist_1', 'DRW-HIST-001', 'fac_pf_1', 'sme_1', 'pb_hist_1', ?, 0, '2026-09-28', ?, ?, ?, ?, ?, 'SETTLED')`
  ).run(
    kesToCents(600000),
    matHist.constraint30Days, matHist.constraint24thNextMonth, matHist.constraintBeforeNextPayroll,
    matHist.effectiveDueDate, matHist.controllingConstraint
  );

  postJournal(db, {
    sourceModule: 'LOANS_CORE',
    sourceEventId: 'DISB_FAC_PF_HIST',
    description: 'Payroll Financing Drawdown DRW-HIST-001 (PB-HIST-001)',
    postedBy: 'usr_finance_1',
    postingDate: '2026-09-28',
    lines: [
      { accountCode: '1220', debitCents: kesToCents(600000), subledgerRef: 'FAC:fac_pf_1|DRW:drw_hist_1', memo: 'September payroll overdraft drawdown' },
      { accountCode: '1010', creditCents: kesToCents(600000), memo: 'Bank payout PB-HIST-001' },
    ],
  });

  const mat = calculatePayrollMaturity('2026-10-28', '2026-11-28');
  db.prepare(
    `INSERT INTO payroll_batches (
      id, batch_no, sme_id, facility_id, period_label, version,
      total_employees, total_net_salary_cents, total_sa_deduction_cents, total_payout_cents,
      prepared_by, approved_by_sme, approved_by_siscom, status, disbursement_date,
      maturity_30d_date, maturity_24th_next_month_date, maturity_before_next_payroll_date,
      effective_maturity_date, controlling_constraint, created_at, locked_at
    ) VALUES ('pb_seed_1', 'PB-00001', 'sme_1', 'fac_pf_1', '2026-10', 1, 5, ?, ?, ?, 'usr_sme1_prep', 'usr_sme1_app', 'usr_admin_1', 'DISBURSED', '2026-10-28', ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    kesToCents(650000), kesToCents(0), kesToCents(650000),
    mat.constraint30Days, mat.constraint24thNextMonth, mat.constraintBeforeNextPayroll,
    mat.effectiveDueDate, mat.controllingConstraint, T.pbCreated, T.pbLocked
  );
  db.prepare(
    `INSERT INTO facility_drawdowns (
      id, drawdown_no, facility_id, sme_id, payroll_batch_id,
      principal_cents, outstanding_cents, disbursement_date,
      maturity_30d_date, maturity_24th_date, maturity_next_payroll_date,
      effective_due_date, controlling_constraint, status
    ) VALUES ('drw_seed_1', 'DRW-00001', 'fac_pf_1', 'sme_1', 'pb_seed_1', ?, ?, '2026-10-28', ?, ?, ?, ?, ?, 'ACTIVE')`
  ).run(
    kesToCents(650000), kesToCents(650000),
    mat.constraint30Days, mat.constraint24thNextMonth, mat.constraintBeforeNextPayroll,
    mat.effectiveDueDate, mat.controllingConstraint
  );

  postJournal(db, {
    sourceModule: 'LOANS_CORE',
    sourceEventId: 'DISB_FAC_PF_1',
    description: 'Payroll Financing Drawdown DRW-00001 (PB-00001)',
    postedBy: 'usr_finance_1',
    postingDate: '2026-10-28',
    lines: [
      { accountCode: '1220', debitCents: kesToCents(650000), subledgerRef: 'FAC:fac_pf_1|DRW:drw_seed_1', memo: 'October payroll overdraft drawdown' },
      { accountCode: '1010', creditCents: kesToCents(650000), memo: 'Bank payout PB-00001' },
    ],
  });
  logSeedAudit(db, {
    id: 'aud_disb_fac_pf_1', corr: 'disb_fac_pf_1', actorId: 'usr_admin_1', actorRole: 'SUPER_ADMIN', portal: 'ADMIN', smeId: 'sme_1',
    action: 'FACILITY_DISBURSED', entityType: 'FACILITY', entityId: 'fac_pf_1', after: { batchNo: 'PB-00001', drawdownKes: 650000 },
    reason: 'Approved & disbursed Payroll Batch PB-00001 under RC-PF-2026-001', at: T.pbLocked,
  });

  // Sample Salary Advance (7.50% processing fee; Kevin Otieno for Payroll Batch netting test)
  db.prepare(
    `INSERT INTO salary_advances (
      id, advance_no, sme_id, employee_id, employee_name, snapshot_id,
      net_salary_snapshot_cents, one_third_limit_cents, requested_amount_cents,
      processing_fee_cents, net_payout_cents, channel, payout_destination,
      auto_approved, approval_reason, status, provider_ref, requested_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'DISBURSED', ?, ?)`
  ).run(
    'sa_seed_1', 'SA-000001', 'sme_1', 'emp_2', 'Kevin Otieno', 'snap_emp_2_202611',
    kesToCents(48000), kesToCents(16000), kesToCents(10000),
    kesToCents(750), kesToCents(9250), 'USSD', 'MPESA:+254725667788',
    'Auto-approved: Employer pre-approved active employee within 1/3 net salary cap and 15th-20th window.',
    'MPESA-SEED-KVN01', T.sa1
  );

  postJournal(db, {
    sourceModule: 'SALARY_ADVANCE',
    sourceEventId: 'sa_seed_1',
    description: 'Salary Advance SA-000001 disbursement & 7.50% fee recognition',
    postedBy: 'usr_finance_1',
    postingDate: '2026-11-16',
    lines: [
      { accountCode: '1210', debitCents: kesToCents(10000), subledgerRef: 'SME:sme_1|EMP:emp_2', memo: 'SA-000001 principal obligor receivable' },
      { accountCode: '1020', creditCents: kesToCents(9250), memo: 'M-Pesa B2C net payout to Kevin Otieno' },
      { accountCode: '4010', creditCents: kesToCents(750), memo: '7.50% SA processing fee income' },
    ],
  });
  logSeedAudit(db, {
    id: 'aud_sa_1', corr: 'sa_seed_1', actorId: 'usr_emp_1', actorRole: 'EMPLOYEE_BENEFICIARY', portal: 'EMPLOYEE', smeId: 'sme_1',
    action: 'SALARY_ADVANCE_DISBURSED', entityType: 'SALARY_ADVANCE', entityId: 'sa_seed_1',
    after: { advanceNo: 'SA-000001', grossKes: 10000, feeKes: 750, netPayoutKes: 9250 },
    reason: 'Auto-approved & disbursed within 1/3 cap and 15th-20th window', at: T.sa1,
  });

  db.prepare(
    `INSERT INTO payment_instructions (
      id, idempotency_key, direction, channel, source_type, source_id, counterparty_name, account_ref, amount_cents, provider_ref, status, created_by, created_at, updated_at
    ) VALUES
      ('pay_seed_1', 'seed_sa_1', 'OUTBOUND', 'MPESA_B2C', 'SALARY_ADVANCE', 'sa_seed_1', 'Kevin Otieno', '+254725667788', ?, 'MPESA-SEED-KVN01', 'SUCCESS', 'usr_emp_1', ?, ?),
      ('pay_seed_2', 'seed_pb_1', 'OUTBOUND', 'BANK_TRANSFER', 'PAYROLL_BATCH', 'pb_seed_1', 'Savanna Fiber Ltd (5 Staff)', 'KCB-BULK-PB001', ?, 'PAY-PB-00001-BULK', 'SUCCESS', 'usr_admin_1', ?, ?),
      ('pay_seed_3', 'seed_wc_1', 'OUTBOUND', 'BANK_TRANSFER', 'FACILITY_DISBURSEMENT', 'fac_wc_1', 'Savanna Fiber Ltd', 'NCBA-0100442211', ?, 'RTGS-WC-2026-002', 'SUCCESS', 'usr_finance_1', ?, ?)`
  ).run(kesToCents(9250), T.sa1, T.sa1, kesToCents(650000), T.pbLocked, T.pbLocked, kesToCents(5500000), T.facWc1Disb, T.facWc1Disb);

  // =========================================================================
  // STAGE 6: Invoices, Historical + Current Payments, Reconciliations & Commissions + GL
  // =========================================================================
  db.prepare(
    `INSERT INTO invoices (
      id, invoice_no, facility_id, obligor_type, obligor_id, obligor_name, product_family,
      billing_period, issue_date, due_date, principal_due_cents, interest_due_cents,
      processing_fee_cents, access_fee_cents, maintenance_fee_cents, total_amount_cents,
      paid_amount_cents, status, notes, share_token, recipient_email, recipient_phone, created_by, created_at
    ) VALUES
      ('inv_hist_1', 'INV-HIST-0001', 'fac_wc_2', 'SME', 'sme_3', 'Rift Valley Logistics', 'WORKING_CAPITAL', '2026-08', '2026-08-01', '2026-08-20', ?, 0, 0, 0, 0, ?, ?, 'PAID', 'August Working Capital instalment settled', 'rcinv_hist0001', 'finance@riftlogistics.co.ke', '+254711223344', 'usr_finance_1', ?),
      ('inv_hist_2', 'INV-HIST-0002', 'fac_wc_2', 'SME', 'sme_3', 'Rift Valley Logistics', 'WORKING_CAPITAL', '2026-09', '2026-09-01', '2026-09-12', ?, 0, 0, 0, 0, ?, ?, 'PAID', 'September Working Capital instalment settled', 'rcinv_hist0002', 'finance@riftlogistics.co.ke', '+254711223344', 'usr_finance_1', ?),
      ('inv_hist_3', 'INV-HIST-0003', 'fac_di_1', 'SME', 'sme_2', 'Kifaru Cloud Networks', 'DIGITAL_INFRASTRUCTURE', '2026-09', '2026-09-01', '2026-09-25', ?, 0, 0, 0, 0, ?, ?, 'PAID', 'September Digital Infrastructure rack instalment', 'rcinv_hist0003', 'owner@kifarucloud.co.ke', '+254733112233', 'usr_finance_1', ?),
      ('inv_hist_4', 'INV-HIST-0004', 'fac_wc_1', 'SME', 'sme_1', 'Savanna Fiber Ltd', 'WORKING_CAPITAL', '2026-10', '2026-10-01', '2026-10-10', ?, 0, 0, 0, 0, ?, ?, 'PAID', 'October Working Capital tranche 1 settled', 'rcinv_hist0004', 'approver@savannafiber.co.ke', '+254722889900', 'usr_finance_1', ?),
      ('inv_hist_5', 'INV-HIST-0005', 'fac_ind_1', 'INDIVIDUAL', 'ind_1', 'Amina Hassan (Hassan Fiber Link)', 'WORKING_CAPITAL', '2026-10', '2026-10-01', '2026-10-15', ?, 0, 0, 0, 0, ?, ?, 'PAID', 'October sole-prop instalment settled', 'rcinv_hist0005', 'client@ritchcapital.co.ke', '+254712345678', 'usr_finance_1', ?),
      ('inv_hist_6', 'INV-HIST-0006', 'fac_pf_1', 'SME', 'sme_1', 'Savanna Fiber Ltd', 'PAYROLL_FINANCING', '2026-10', '2026-10-01', '2026-10-20', ?, 0, 0, 0, 0, ?, ?, 'PAID', 'September Payroll Batch PB-HIST-001 settled', 'rcinv_hist0006', 'approver@savannafiber.co.ke', '+254722889900', 'usr_finance_1', ?),
      ('inv_hist_7', 'INV-HIST-0007', 'fac_di_1', 'SME', 'sme_2', 'Kifaru Cloud Networks', 'DIGITAL_INFRASTRUCTURE', '2026-10', '2026-10-01', '2026-10-25', ?, 0, 0, 0, 0, ?, ?, 'PAID', 'October Digital Infrastructure rack instalment', 'rcinv_hist0007', 'owner@kifarucloud.co.ke', '+254733112233', 'usr_finance_1', ?),
      ('inv_seed_1', 'INV-2026-0001', 'fac_pf_1', 'SME', 'sme_1', 'Savanna Fiber Ltd', 'PAYROLL_FINANCING', '2026-11', '2026-11-01', '2026-11-24', ?, ?, 0, 0, 0, ?, 0, 'ISSUED', 'Monthly Payroll Overdraft statement (3.50% p.m.) — due before 25th rule', 'rcinv_seed0001a1b2c3', 'approver@savannafiber.co.ke', '+254722889900', 'usr_finance_1', ?),
      ('inv_seed_2', 'INV-2026-0002', 'fac_wc_1', 'SME', 'sme_1', 'Savanna Fiber Ltd', 'WORKING_CAPITAL', '2026-11', '2026-11-01', '2026-12-05', ?, ?, 0, 0, 0, ?, ?, 'PAID', 'Working Capital monthly instalment (3.00% p.m.) — settled via KCB-EFT-882910', 'rcinv_seed0002d4e5f6', 'approver@savannafiber.co.ke', '+254722889900', 'usr_finance_1', ?),
      ('inv_seed_3', 'INV-2026-0003', 'fac_di_1', 'SME', 'sme_2', 'Kifaru Cloud Networks', 'DIGITAL_INFRASTRUCTURE', '2026-11', '2026-11-01', '2026-11-30', ?, ?, 0, 0, 0, ?, 0, 'ISSUED', 'Digital Infrastructure rack facility instalment (3.00% p.m.)', 'rcinv_seed0003g7h8i9', 'owner@kifarucloud.co.ke', '+254733112233', 'usr_finance_1', ?),
      ('inv_seed_4', 'INV-2026-0004', 'fac_wc_2', 'SME', 'sme_3', 'Rift Valley Logistics', 'WORKING_CAPITAL', '2026-10', '2026-10-01', '2026-10-12', ?, ?, 0, 0, 0, ?, 0, 'OVERDUE', 'Overdue Working Capital monthly billing (35 DPD)', 'rcinv_seed0004j0k1l2', 'finance@riftlogistics.co.ke', '+254711223344', 'usr_finance_1', ?)`
  ).run(
    kesToCents(1050000), kesToCents(1050000), kesToCents(1050000), T.rcpHist1,
    kesToCents(1000000), kesToCents(1000000), kesToCents(1000000), T.rcpHist2,
    kesToCents(1800000), kesToCents(1800000), kesToCents(1800000), T.rcpHist3,
    kesToCents(650000), kesToCents(650000), kesToCents(650000), T.rcpHist5,
    kesToCents(420000), kesToCents(420000), kesToCents(420000), T.rcpHist6,
    kesToCents(600000), kesToCents(600000), kesToCents(600000), T.rcpHist7,
    kesToCents(1800000), kesToCents(1800000), kesToCents(1800000), T.rcpHist4,
    kesToCents(650000), kesToCents(22750), kesToCents(672750), T.invNov,
    kesToCents(524000), kesToCents(126000), kesToCents(650000), kesToCents(650000), T.invNov,
    kesToCents(850000), kesToCents(342000), kesToCents(1192000), T.invNov,
    kesToCents(450000), kesToCents(43500), kesToCents(493500), T.rcpHist5
  );

  db.prepare(
    `INSERT INTO payment_receipts (
      id, receipt_no, facility_id, drawdown_id, obligor_type, obligor_id, obligor_name,
      channel, external_ref, amount_cents, value_date, clearing_status, allocated_cents, proof_notes, recorded_by, cleared_by, created_at
    ) VALUES
      ('rcp_hist_1', 'RCP-HIST-001', 'fac_wc_2', NULL, 'SME', 'sme_3', 'Rift Valley Logistics', 'BANK_TRANSFER', 'EQT-EFT-880101', ?, '2026-08-20', 'CLEARED', ?, 'August WC principal repayment', 'usr_finance_1', 'usr_finance_1', ?),
      ('rcp_hist_2', 'RCP-HIST-002', 'fac_wc_2', NULL, 'SME', 'sme_3', 'Rift Valley Logistics', 'BANK_TRANSFER', 'EQT-EFT-990210', ?, '2026-09-12', 'CLEARED', ?, 'September WC principal repayment', 'usr_finance_1', 'usr_finance_1', ?),
      ('rcp_hist_3', 'RCP-HIST-003', 'fac_di_1', NULL, 'SME', 'sme_2', 'Kifaru Cloud Networks', 'BANK_TRANSFER', 'STAN-RTGS-3100', ?, '2026-09-25', 'CLEARED', ?, 'September rack facility repayment', 'usr_finance_1', 'usr_finance_1', ?),
      ('rcp_hist_5', 'RCP-HIST-004', 'fac_wc_1', NULL, 'SME', 'sme_1', 'Savanna Fiber Ltd', 'BANK_TRANSFER', 'KCB-EFT-771002', ?, '2026-10-10', 'CLEARED', ?, 'October WC principal repayment', 'usr_finance_1', 'usr_finance_1', ?),
      ('rcp_hist_6', 'RCP-HIST-005', 'fac_ind_1', NULL, 'INDIVIDUAL', 'ind_1', 'Amina Hassan (Hassan Fiber Link)', 'MPESA', 'UF92KL7710', ?, '2026-10-15', 'CLEARED', ?, 'October M-Pesa repayment', 'usr_finance_1', 'usr_finance_1', ?),
      ('rcp_hist_7', 'RCP-HIST-006', 'fac_pf_1', 'drw_hist_1', 'SME', 'sme_1', 'Savanna Fiber Ltd', 'BANK_TRANSFER', 'KCB-EFT-779911', ?, '2026-10-20', 'CLEARED', ?, 'Full settlement PB-HIST-001 before 25th', 'usr_finance_1', 'usr_finance_1', ?),
      ('rcp_hist_4', 'RCP-HIST-007', 'fac_di_1', NULL, 'SME', 'sme_2', 'Kifaru Cloud Networks', 'BANK_TRANSFER', 'STAN-RTGS-4402', ?, '2026-10-25', 'CLEARED', ?, 'October rack facility repayment', 'usr_finance_1', 'usr_finance_1', ?),
      ('rcp_1', 'RCP-2026-001', 'fac_wc_1', NULL, 'SME', 'sme_1', 'Savanna Fiber Ltd', 'BANK_TRANSFER', 'KCB-EFT-882910', ?, '2026-11-05', 'CLEARED', ?, 'Monthly WC repayment', 'usr_finance_1', 'usr_finance_1', ?),
      ('rcp_2', 'RCP-2026-002', 'fac_pf_1', 'drw_seed_1', 'SME', 'sme_1', 'Savanna Fiber Ltd', 'CHEQUE', 'CHQ-004912-NCBA', ?, '2026-11-15', 'PENDING_CLEARING', 0, 'Cheque deposited; awaiting 3-day clearing before facility settlement', 'usr_sme1_app', NULL, ?)`
  ).run(
    kesToCents(1050000), kesToCents(1050000), T.rcpHist1,
    kesToCents(1000000), kesToCents(1000000), T.rcpHist2,
    kesToCents(1800000), kesToCents(1800000), T.rcpHist3,
    kesToCents(650000), kesToCents(650000), T.rcpHist5,
    kesToCents(420000), kesToCents(420000), T.rcpHist6,
    kesToCents(600000), kesToCents(600000), T.rcpHist7,
    kesToCents(1800000), kesToCents(1800000), T.rcpHist4,
    kesToCents(650000), kesToCents(650000), T.rcp1,
    kesToCents(300000), T.rcp2
  );

  // Per-receipt GL settlements matching exact outstanding reductions (DR 1010 / CR Receivable)
  const settledReceiptsGl: Array<[string, string, string, string, number, string, string]> = [
    ['rcp_hist_1', 'fac_wc_2', '1230', 'RCP-HIST-001', 1050000, '2026-08-20', T.rcpHist1],
    ['rcp_hist_2', 'fac_wc_2', '1230', 'RCP-HIST-002', 1000000, '2026-09-12', T.rcpHist2],
    ['rcp_hist_3', 'fac_di_1', '1240', 'RCP-HIST-003', 1800000, '2026-09-25', T.rcpHist3],
    ['rcp_hist_5', 'fac_wc_1', '1230', 'RCP-HIST-004', 650000, '2026-10-10', T.rcpHist5],
    ['rcp_hist_6', 'fac_ind_1', '1250', 'RCP-HIST-005', 420000, '2026-10-15', T.rcpHist6],
    ['rcp_hist_7', 'fac_pf_1', '1220', 'RCP-HIST-006', 600000, '2026-10-20', T.rcpHist7],
    ['rcp_hist_4', 'fac_di_1', '1240', 'RCP-HIST-007', 1800000, '2026-10-25', T.rcpHist4],
    ['rcp_1', 'fac_wc_1', '1230', 'RCP-2026-001', 650000, '2026-11-05', T.rcp1],
  ];
  for (const [rcpId, facId, crAcct, rcpNo, amtKes, vDate, at] of settledReceiptsGl) {
    postJournal(db, {
      sourceModule: 'TREASURY',
      sourceEventId: `RCP_CLEARED_${rcpId.toUpperCase()}`,
      description: `Cleared customer repayment ${rcpNo} -> ${facId}`,
      postedBy: 'usr_finance_1',
      postingDate: vDate,
      lines: [
        { accountCode: '1010', debitCents: kesToCents(amtKes), memo: `Bank collection ${rcpNo}` },
        { accountCode: crAcct, creditCents: kesToCents(amtKes), subledgerRef: `FAC:${facId}`, memo: `Principal settled ${rcpNo}` },
      ],
    });
    logSeedAudit(db, {
      id: `aud_clr_${rcpId}`, corr: `rcp_${rcpId}`, actorId: 'usr_finance_1', actorRole: 'FINANCE_TREASURY', portal: 'ADMIN',
      action: 'PAYMENT_CLEARED', entityType: 'PAYMENT_RECEIPT', entityId: rcpId, after: { receiptNo: rcpNo, facilityId: facId, amountKes: amtKes },
      reason: `Cleared & reconciled ${rcpNo} against ${facId}`, at,
    });
  }
  logSeedAudit(db, {
    id: 'aud_rcp_2', corr: 'rcp_2', actorId: 'usr_sme1_app', actorRole: 'PAYROLL_APPROVER', portal: 'SME', smeId: 'sme_1',
    action: 'PAYMENT_RECEIVED', entityType: 'PAYMENT_RECEIPT', entityId: 'rcp_2',
    after: { receiptNo: 'RCP-2026-002', status: 'PENDING_CLEARING', amountKes: 300000 },
    reason: 'Logged inbound NCBA cheque awaiting 3-day bank clearing confirmation', at: T.rcp2,
  });

  db.prepare(
    `INSERT INTO reconciliation_entries (
      id, statement_ref, channel, direction, value_date, counterparty, amount_cents,
      matched_entity_type, matched_entity_id, matched_ref, variance_cents, match_status, notes, reconciled_by, created_at
    ) VALUES
      ('rec_seed_1', 'KCB-EFT-882910', 'BANK_TRANSFER', 'INBOUND', '2026-11-05', 'Savanna Fiber Ltd', ?, 'PAYMENT_RECEIPT', 'rcp_1', 'RCP-2026-001', 0, 'MATCHED', 'Auto-matched KCB EFT inflow to RCP-2026-001', 'usr_finance_1', ?),
      ('rec_seed_2', 'MPESA-PB-771829', 'MPESA', 'INBOUND', '2026-11-18', 'Unknown Paybill Remitter (0722***911)', ?, NULL, NULL, NULL, ?, 'UNMATCHED', 'Paybill inflow awaiting facility allocation in suspense 2200', NULL, ?),
      ('rec_seed_3', 'CHQ-004912-NCBA', 'CHEQUE', 'INBOUND', '2026-11-15', 'Savanna Fiber Ltd', ?, 'PAYMENT_RECEIPT', 'rcp_2', 'RCP-2026-002', 0, 'VARIANCE', 'Cheque deposited — pending 3-day clearing confirmation', NULL, ?)`
  ).run(kesToCents(650000), T.rcp1, kesToCents(145000), kesToCents(145000), T.sa1, kesToCents(300000), T.rcp2);

  // Affiliate Commissions (Year 1 Only: 0.25%–1.00% on Payroll Overdraft & Salary Advances ONLY)
  db.prepare(
    `INSERT INTO commission_accruals (id, affiliate_id, referral_id, sme_id, facility_id, product_family, disbursement_date, activation_year, rate_bps, commission_base_cents, commission_amount_cents, status, created_at)
     VALUES
       ('com_1', 'aff_1', 'ref_1', 'sme_1', 'fac_pf_1', 'PAYROLL_FINANCING', '2026-09-28', 1, 100, ?, ?, 'PAID', ?),
       ('com_2', 'aff_1', 'ref_1', 'sme_1', 'fac_pf_1', 'PAYROLL_FINANCING', '2026-10-28', 1, 100, ?, ?, 'APPROVED', ?),
       ('com_3', 'aff_1', 'ref_1', 'sme_1', 'SA-000001', 'SALARY_ADVANCE', '2026-11-16', 1, 100, ?, ?, 'ACCRUED', ?)`
  ).run(
    kesToCents(600000), kesToCents(6000), T.facPf1Disb,
    kesToCents(650000), kesToCents(6500), T.pbLocked,
    kesToCents(10000), kesToCents(100), T.sa1
  );

  postJournal(db, {
    sourceModule: 'AFFILIATE',
    sourceEventId: 'SEED_COMMISSIONS',
    description: 'Accrued Year-1 Affiliate Commissions Payable (Payroll Overdraft & Salary Advance)',
    postedBy: 'usr_finance_1',
    postingDate: '2026-11-16',
    lines: [
      { accountCode: '5010', debitCents: kesToCents(6600), memo: 'Year-1 Payroll & Salary Advance affiliate commission expense' },
      { accountCode: '2110', creditCents: kesToCents(6600), memo: 'Affiliate commissions payable (com_2 & com_3)' },
    ],
  });
  logSeedAudit(db, {
    id: 'aud_com_seed', corr: 'com_aff_1', actorId: 'usr_finance_1', actorRole: 'FINANCE_TREASURY', portal: 'ADMIN', smeId: 'sme_1',
    action: 'COMMISSION_ACCRUED', entityType: 'COMMISSION_ACCRUAL', entityId: 'com_2',
    after: { affiliateId: 'aff_1', approvedAndAccruedKes: 6600 },
    reason: 'Accrued Year-1 1.00% commission on Payroll Overdraft & Salary Advance only', at: T.sa1,
  });

  // =========================================================================
  // STAGE 7: Operations Queues, Support Cases, Internal Staff & Notifications
  // =========================================================================
  db.prepare(
    `INSERT INTO work_items (id, queue_type, title, entity_type, entity_id, priority, assigned_role, status, created_at)
     VALUES
       ('wrk_1', 'CREDIT_APPROVAL', 'Approve Savanna Fiber Cross-Connect Facility (KES 4.5M)', 'CREDIT_APPLICATION', 'app_pending_1', 'HIGH', 'CREDIT_MANAGER', 'OPEN', ?),
       ('wrk_2', 'CHEQUE_CLEARING', 'Verify & Clear Cheque CHQ-004912-NCBA (KES 300,000)', 'PAYMENT_RECEIPT', 'rcp_2', 'HIGH', 'FINANCE_TREASURY', 'OPEN', ?),
       ('wrk_3', 'COLLECTIONS_FOLLOWUP', 'Rift Valley Logistics (35 DPD) — KES 1.45M Overdue', 'FACILITY', 'fac_wc_2', 'CRITICAL', 'COLLECTIONS_OFFICER', 'IN_PROGRESS', ?)`
  ).run(T.appPending1, T.rcp2, T.sa1);

  db.prepare(
    `INSERT INTO support_cases (id, case_no, portal, requester_type, requester_id, requester_name, category, subject, description, priority, status, assigned_to, created_at)
     VALUES
       ('cas_1', 'CASE-2026-041', 'SME', 'SME', 'sme_1', 'Savanna Fiber Ltd', 'PAYROLL_BATCH', 'Confirm 24th Nov Payroll Financing maturity cut-off', 'Requesting statement breakdown of controlling due date before Nov 28 payroll.', 'MEDIUM', 'OPEN', 'Mercy Chebet', ?),
       ('cas_2', 'CASE-2026-042', 'CLIENT', 'INDIVIDUAL', 'ind_1', 'Amina Hassan', 'STATEMENT', 'Request signed repayment schedule PDF', 'Need schedule for business audit.', 'LOW', 'RESOLVED', 'Support Desk', ?)`
  ).run(T.pbLocked, T.app5Dec);

  db.prepare(
    `INSERT INTO internal_staff (id, staff_no, full_name, department, job_title, gross_salary_cents, statutory_deductions_cents, net_salary_cents, leave_balance_days, status)
     VALUES
       ('stf_1', 'RC-INT-001', 'Wanjiku Mwangi', 'Executive', 'Managing Director', ?, ?, ?, 18, 'ACTIVE'),
       ('stf_2', 'RC-INT-002', 'Brian Ochieng', 'Credit & Risk', 'Head of Credit', ?, ?, ?, 21, 'ACTIVE'),
       ('stf_3', 'RC-INT-003', 'Catherine Muthoni', 'Finance & Treasury', 'Finance Manager', ?, ?, ?, 15, 'ACTIVE')`
  ).run(
    kesToCents(380000), kesToCents(112000), kesToCents(268000),
    kesToCents(240000), kesToCents(68000), kesToCents(172000),
    kesToCents(220000), kesToCents(61000), kesToCents(159000)
  );

  db.prepare(
    `INSERT INTO notifications (id, target_portal, title, message, severity, is_read, created_at)
     VALUES
       ('ntf_1', 'ADMIN', 'Salary Advance Window Open (15th–20th)', 'Monthly Salary Advance request window is active for confirmed SME employee rosters.', 'INFO', 0, ?),
       ('ntf_2', 'ADMIN', 'Cheque Pending Clearing', 'Cheque CHQ-004912-NCBA (KES 300,000) from Savanna Fiber Ltd awaits clearing confirmation.', 'WARNING', 0, ?),
       ('ntf_3', 'ADMIN', 'Payroll Financing Maturity Alert', 'DRW-00001 (KES 650,000) matures on 2026-11-24 (controlled by before-25th rule).', 'ALERT', 0, ?),
       ('ntf_4', 'SME', 'Roster Confirmed for 2026-11', '5 employees confirmed on Savanna Fiber Ltd roster; Salary Advance eligibility refreshed.', 'SUCCESS', 0, ?),
       ('ntf_5', 'EMPLOYEE', 'Salary Advance Window Open', 'You are eligible for up to KES 20,000 (KES 60,000 net salary band) until the 20th.', 'INFO', 0, ?)`
  ).run(T.sa1, T.rcp2, T.pbLocked, T.rosterNov, T.sa1);

  // =========================================================================
  // STAGE 8: Signed Baseline Portfolio Report Snapshot (Computed Live)
  // =========================================================================
  const facRows = db
    .prepare(`SELECT facility_no, obligor_name, product_family, outstanding_principal_cents, status FROM facilities ORDER BY created_at ASC`)
    .all() as Array<{ facility_no: string; obligor_name: string; product_family: string; outstanding_principal_cents: number; status: string }>;
  const saRow = db
    .prepare(`SELECT COALESCE(SUM(requested_amount_cents), 0) AS sa_cents FROM salary_advances WHERE status IN ('DISBURSED','APPROVED','EMPLOYER_OVERDUE')`)
    .get() as { sa_cents: number };
  const controlTotalCents =
    facRows.reduce((acc, r) => acc + r.outstanding_principal_cents, 0) + (saRow.sa_cents || 0);

  db.prepare(
    `INSERT OR REPLACE INTO generated_reports (
      id, report_no, report_key, title, as_of_date, filters_json, columns_json,
      row_count, control_total_cents, summary_json, rows_snapshot_json, generated_by, created_at
    ) VALUES (
      'rpt_seed_1', 'RPT-2026-0001', 'PORTFOLIO', 'Executive Portfolio & Product Mix Pack',
      '2026-11-20', ?, ?, ?, ?, ?, ?, 'Wanjiku Mwangi', ?
    )`
  ).run(
    JSON.stringify({ productFamily: 'ALL' }),
    JSON.stringify(['facility_no', 'obligor_name', 'product_family', 'outstanding_principal_cents', 'status']),
    facRows.length,
    controlTotalCents,
    JSON.stringify({ label: 'Executive Portfolio Baseline', glBalanced: true, salaryAdvanceOutstandingCents: saRow.sa_cents || 0 }),
    JSON.stringify(facRows),
    T.reportSnap || now
  );

  logSeedAudit(db, {
    id: 'aud_rpt_1', corr: 'rpt_seed_1', actorId: 'usr_admin_1', actorRole: 'SUPER_ADMIN', portal: 'ADMIN',
    action: 'REPORT_GENERATED', entityType: 'GENERATED_REPORT', entityId: 'rpt_seed_1',
    after: { reportNo: 'RPT-2026-0001', rowCount: facRows.length, controlTotalCents },
    reason: 'Signed & archived baseline Executive Portfolio & Product Mix Pack', at: T.reportSnap,
  });
}
