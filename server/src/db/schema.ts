/**
 * Normalized relational database schema for MKASH (Siscom Capital Redevelopment)
 * Covers all 13 domain boundaries in Section 9 of the Master Specification.
 */

export const SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS qa_staff_advances (
  id TEXT PRIMARY KEY CHECK(id LIKE 'QA-SA-%'),
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  employee_id TEXT NOT NULL REFERENCES sme_employees(id),
  sme_id TEXT NOT NULL REFERENCES smes(id),
  snapshot_id TEXT NOT NULL REFERENCES net_salary_snapshots(id),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS qa_staff_journal_lines (
  advance_id TEXT NOT NULL REFERENCES qa_staff_advances(id),
  posting TEXT NOT NULL CHECK(posting IN ('PAYOUT','REPAYMENT')),
  account TEXT NOT NULL CHECK(account IN ('QA_CASH','QA_ADVANCE_RECEIVABLE','QA_FEE_INCOME')),
  debit_cents INTEGER NOT NULL CHECK(debit_cents>=0),
  credit_cents INTEGER NOT NULL CHECK(credit_cents>=0),
  CHECK((debit_cents>0 AND credit_cents=0) OR (credit_cents>0 AND debit_cents=0)),
  PRIMARY KEY(advance_id,posting,account)
);

-- 1. Identity & Access
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  phone TEXT,
  full_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  portal TEXT NOT NULL CHECK (portal IN ('ADMIN','CLIENT','SME','EMPLOYEE','AFFILIATE')),
  role TEXT NOT NULL,
  role_id TEXT,
  sme_id TEXT,
  individual_id TEXT,
  employee_id TEXT,
  affiliate_id TEXT,
  mfa_enabled INTEGER NOT NULL DEFAULT 1,
  department TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','LOCKED')),
  created_at TEXT NOT NULL
);

-- A first password is usable only for a short period, until changed or reset.
CREATE TABLE IF NOT EXISTS sme_first_passwords (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  expires_ms INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS clear_sme_first_password AFTER UPDATE OF password_hash ON users
WHEN OLD.password_hash<>NEW.password_hash
BEGIN DELETE FROM sme_first_passwords WHERE user_id=NEW.id; END;

-- An additional portal shares the administrator's credentials, never the profile's password.
-- Pin both the role and tenant, so a moved profile cannot silently change the grant.
CREATE TABLE IF NOT EXISTS portal_access_grants (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  portal TEXT NOT NULL CHECK(portal IN ('CLIENT','SME','EMPLOYEE')),
  role TEXT NOT NULL,
  role_id TEXT,
  sme_id TEXT,
  individual_id TEXT,
  employee_id TEXT,
  created_at TEXT NOT NULL,
  CHECK(owner_id<>profile_id),
  UNIQUE(owner_id,portal)
);

CREATE TABLE IF NOT EXISTS login_authenticators (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  iv BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  tag BLOB NOT NULL,
  last_step INTEGER NOT NULL
);

-- Why a session stopped working: its owner signed in somewhere else. Kept for a day.
CREATE TABLE IF NOT EXISTS replaced_sessions (
  token TEXT PRIMARY KEY,
  device TEXT NOT NULL,
  replaced_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  portal TEXT NOT NULL,
  role TEXT NOT NULL,
  sme_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  preview_owner_id TEXT REFERENCES users(id),
  preview_return_hash TEXT,
  last_activity_ms INTEGER NOT NULL,
  portal_grant_id TEXT
);

-- 2. Marketing & CRM
CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  lead_type TEXT NOT NULL CHECK (lead_type IN ('INDIVIDUAL','SME','EMPLOYER','ISP_TELECOM','INFRASTRUCTURE')),
  business_or_name TEXT NOT NULL,
  contact_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT,
  location TEXT,
  product_interest TEXT NOT NULL,
  source TEXT NOT NULL,
  campaign_id TEXT,
  referral_code TEXT,
  affiliate_id TEXT,
  assigned_owner TEXT,
  status TEXT NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','CONTACTED','QUALIFIED','INVITED','CONVERTED','LOST','NURTURE')),
  estimated_value_cents INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  channel TEXT NOT NULL,
  utm_source TEXT,
  budget_cents INTEGER NOT NULL DEFAULT 0,
  leads_count INTEGER NOT NULL DEFAULT 0,
  conversions_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS crm_activities (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  activity_type TEXT NOT NULL CHECK (activity_type IN ('CALL','MEETING','EMAIL','WHATSAPP','NOTE','FOLLOW_UP')),
  subject TEXT NOT NULL,
  summary TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  due_date TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS opportunities (
  id TEXT PRIMARY KEY,
  sme_id TEXT,
  lead_id TEXT,
  title TEXT NOT NULL,
  product_family TEXT NOT NULL,
  proposed_amount_cents INTEGER NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('DISCOVERY','PROPOSAL','UNDERWRITING','NEGOTIATION','WON','LOST')),
  probability INTEGER NOT NULL DEFAULT 50,
  expected_close_date TEXT,
  owner_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 3. Customer & SME Registry
CREATE TABLE IF NOT EXISTS individual_customers (
  id TEXT PRIMARY KEY,
  full_name TEXT NOT NULL,
  national_id TEXT UNIQUE NOT NULL,
  phone TEXT NOT NULL,
  email TEXT,
  kra_pin TEXT,
  address TEXT,
  business_activity TEXT,
  county TEXT,
  referred_by_affiliate_id TEXT,
  created_by TEXT,
  kyc_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (kyc_status IN ('PENDING','VERIFIED','REJECTED','EXPIRED')),
  risk_rating TEXT NOT NULL DEFAULT 'STANDARD',
  relationship_manager TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS smes (
  id TEXT PRIMARY KEY,
  legal_name TEXT NOT NULL,
  trading_name TEXT NOT NULL,
  registration_number TEXT UNIQUE NOT NULL,
  kra_pin TEXT NOT NULL,
  sector TEXT NOT NULL,
  is_isp_telecom INTEGER NOT NULL DEFAULT 0,
  county TEXT NOT NULL,
  address TEXT NOT NULL,
  primary_contact_name TEXT NOT NULL,
  primary_contact_phone TEXT NOT NULL,
  primary_contact_email TEXT NOT NULL,
  payroll_day_of_month INTEGER NOT NULL DEFAULT 28,
  next_payroll_date TEXT NOT NULL,
  salary_advance_enabled INTEGER NOT NULL DEFAULT 1,
  payroll_financing_enabled INTEGER NOT NULL DEFAULT 1,
  kyb_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (kyb_status IN ('PENDING','VERIFIED','REJECTED','EXCEPTION')),
  risk_grade TEXT NOT NULL DEFAULT 'B',
  relationship_manager TEXT,
  referred_by_affiliate_id TEXT,
  activation_date TEXT,
  created_by TEXT,
  verified_by TEXT,
  verified_at TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ONBOARDING','ACTIVE','SUSPENDED','CLOSED')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sme_branches (
  id TEXT PRIMARY KEY,
  sme_id TEXT NOT NULL REFERENCES smes(id),
  branch_name TEXT NOT NULL,
  branch_type TEXT NOT NULL,
  county TEXT NOT NULL,
  address TEXT NOT NULL,
  gps_coords TEXT,
  contact_person TEXT,
  phone TEXT,
  email TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE'
);

CREATE TABLE IF NOT EXISTS directors_signatories (
  id TEXT PRIMARY KEY,
  sme_id TEXT NOT NULL REFERENCES smes(id),
  full_name TEXT NOT NULL,
  national_id TEXT NOT NULL,
  capacity TEXT NOT NULL CHECK (capacity IN ('DIRECTOR','BENEFICIAL_OWNER','SIGNATORY','GUARANTOR')),
  ownership_pct REAL DEFAULT 0,
  phone TEXT,
  email TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  verified INTEGER NOT NULL DEFAULT 0
);

-- 4. Employee Roster & Immutable Net Salary Snapshots
CREATE TABLE IF NOT EXISTS director_tax_pins (
  director_id TEXT PRIMARY KEY REFERENCES directors_signatories(id) ON DELETE CASCADE,
  kra_pin TEXT NOT NULL,
  recorded_by TEXT NOT NULL REFERENCES users(id),
  recorded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sme_employees (
  id TEXT PRIMARY KEY,
  sme_id TEXT NOT NULL REFERENCES smes(id),
  employee_code TEXT NOT NULL,
  full_name TEXT NOT NULL,
  national_id TEXT NOT NULL,
  phone TEXT NOT NULL,
  payout_channel TEXT NOT NULL CHECK (payout_channel IN ('MPESA','BANK')),
  payout_account TEXT NOT NULL,
  bank_name TEXT,
  net_salary_cents INTEGER NOT NULL,
  pre_approved_salary_advance INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','DEACTIVATED','FIRED','LEFT')),
  effective_period TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(sme_id, national_id)
);

-- A branch is an explicit employer-scoped assignment, independent of salary snapshots.
CREATE UNIQUE INDEX IF NOT EXISTS employee_by_employer ON sme_employees(sme_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS branch_by_employer ON sme_branches(sme_id, id);
CREATE TABLE IF NOT EXISTS employee_branch_assignments (
  employee_id TEXT PRIMARY KEY,
  sme_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  FOREIGN KEY (sme_id, employee_id) REFERENCES sme_employees(sme_id, id) ON DELETE CASCADE,
  FOREIGN KEY (sme_id, branch_id) REFERENCES sme_branches(sme_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS employee_roster_periods (
  id TEXT PRIMARY KEY,
  sme_id TEXT NOT NULL REFERENCES smes(id),
  period_label TEXT NOT NULL,
  uploaded_by TEXT NOT NULL,
  approved_by TEXT,
  status TEXT NOT NULL CHECK (status IN ('DRAFT','SUBMITTED','CONFIRMED','REJECTED')),
  total_employees INTEGER NOT NULL,
  new_count INTEGER NOT NULL DEFAULT 0,
  amended_count INTEGER NOT NULL DEFAULT 0,
  inactive_count INTEGER NOT NULL DEFAULT 0,
  total_net_salary_cents INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  confirmed_at TEXT
);

CREATE TABLE IF NOT EXISTS net_salary_snapshots (
  id TEXT PRIMARY KEY,
  sme_id TEXT NOT NULL REFERENCES smes(id),
  employee_id TEXT NOT NULL REFERENCES sme_employees(id),
  roster_period_id TEXT NOT NULL REFERENCES employee_roster_periods(id),
  period_label TEXT NOT NULL,
  net_salary_cents INTEGER NOT NULL,
  employee_status TEXT NOT NULL,
  effective_date TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Retain the roster contact at confirmation. A later change to the current
-- employee or a login cannot silently replace a confirmed handset number.
CREATE TABLE IF NOT EXISTS ussd_roster_contacts (
  snapshot_id TEXT PRIMARY KEY REFERENCES net_salary_snapshots(id) ON DELETE CASCADE,
  phone TEXT NOT NULL
);

-- Append-only monthly revisions. Only a MKASH approval publishes the snapshot.
-- Imported drafts have no human signature. Only HR can create the first signed submission.
CREATE TABLE IF NOT EXISTS monthly_roster_prefills (
 id TEXT PRIMARY KEY, sme_id TEXT NOT NULL REFERENCES smes(id), period TEXT NOT NULL,
 rows_json TEXT NOT NULL, created_at TEXT NOT NULL,
 source_event_id TEXT UNIQUE NOT NULL REFERENCES audit_events(id),
 UNIQUE(sme_id,period)
);
-- Explicit links between logins of one person confer no access to either portal.
CREATE TABLE IF NOT EXISTS payroll_operator_links (
 payroll_user_id TEXT PRIMARY KEY REFERENCES users(id), admin_user_id TEXT NOT NULL REFERENCES users(id),
 source_event_id TEXT UNIQUE NOT NULL REFERENCES audit_events(id)
);
CREATE TABLE IF NOT EXISTS monthly_roll_calls (
 id TEXT PRIMARY KEY, sme_id TEXT NOT NULL REFERENCES smes(id), period TEXT NOT NULL,
 revision INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('DRAFT','SUBMITTED','RETURNED','APPROVED')),
 actor_id TEXT NOT NULL REFERENCES users(id), submitted_by TEXT REFERENCES users(id),
 rows_json TEXT NOT NULL, note TEXT NOT NULL, created_at TEXT NOT NULL,
 roster_id TEXT UNIQUE REFERENCES employee_roster_periods(id),
 UNIQUE(sme_id,period,revision)
);
CREATE TABLE IF NOT EXISTS monthly_roster_members (
 snapshot_id TEXT PRIMARY KEY REFERENCES net_salary_snapshots(id), national_id TEXT NOT NULL,
 full_name TEXT NOT NULL, phone TEXT NOT NULL, email TEXT
);
CREATE TABLE IF NOT EXISTS monthly_roster_reminders (
 sme_id TEXT NOT NULL REFERENCES smes(id), period TEXT NOT NULL, requested_at TEXT NOT NULL,
 last_attempt INTEGER NOT NULL, receipt TEXT, PRIMARY KEY(sme_id,period)
);

CREATE TABLE IF NOT EXISTS approval_policies (
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, steps TEXT NOT NULL, changed_by TEXT NOT NULL REFERENCES users(id), changed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS approval_scope ON approval_policies(scope);
CREATE TABLE IF NOT EXISTS approval_votes (
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, policy_id TEXT NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL,
 fingerprint TEXT NOT NULL, step INTEGER NOT NULL, actor TEXT NOT NULL REFERENCES users(id),
 proposal TEXT NOT NULL, voted_at TEXT NOT NULL, UNIQUE(fingerprint,actor), UNIQUE(fingerprint,step)
);
CREATE INDEX IF NOT EXISTS approval_history ON approval_votes(kind,source);
CREATE TABLE IF NOT EXISTS approval_controls (
 action_key TEXT PRIMARY KEY, approvers INTEGER NOT NULL DEFAULT 1 CHECK (approvers BETWEEN 1 AND 3),
 allow_initiator INTEGER NOT NULL DEFAULT 0 CHECK (allow_initiator IN (0,1)), changed_by TEXT NOT NULL, changed_by_name TEXT NOT NULL, changed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings_change_requests (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload_json TEXT NOT NULL, summary_json TEXT NOT NULL, reason TEXT,
 status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
 requested_by TEXT NOT NULL, requested_by_name TEXT NOT NULL, requested_at TEXT NOT NULL,
 decided_by TEXT, decided_by_name TEXT, decided_at TEXT, decision_notes TEXT
);
CREATE TABLE IF NOT EXISTS approval_signatures (
 id TEXT PRIMARY KEY, action_key TEXT NOT NULL, record_id TEXT NOT NULL, actor TEXT NOT NULL, actor_name TEXT NOT NULL,
 fingerprint TEXT NOT NULL, signed_at TEXT NOT NULL, UNIQUE(action_key, record_id, actor)
);
CREATE TABLE IF NOT EXISTS late_payroll_approvals (
 id TEXT PRIMARY KEY REFERENCES monthly_roll_calls(id), sme_id TEXT NOT NULL, period TEXT NOT NULL,
 submission TEXT UNIQUE NOT NULL REFERENCES monthly_roll_calls(id), reason TEXT NOT NULL,
 signed_by TEXT NOT NULL REFERENCES users(id), signed_at TEXT NOT NULL, UNIQUE(sme_id,period)
);
-- Handset authorization requires an approved salary source and a signed, audited
-- import, the exact snapshot, verified staff identity and cumulative cap. Each dispatch consumes a unique session.
CREATE TABLE IF NOT EXISTS ussd_salary_permits (
 snapshot_id TEXT PRIMARY KEY REFERENCES net_salary_snapshots(id),
 prefill_id TEXT NOT NULL REFERENCES monthly_roster_prefills(id),
 staff_user_id TEXT NOT NULL REFERENCES users(id),
 event_id TEXT NOT NULL UNIQUE REFERENCES audit_events(id),
 shortcode TEXT NOT NULL, max_cents INTEGER NOT NULL CHECK(max_cents BETWEEN 2000 AND 750000),
 expires_on TEXT NOT NULL, revoked_at TEXT,
 UNIQUE(prefill_id,staff_user_id)
);
CREATE TABLE IF NOT EXISTS ussd_salary_dispatches (
 advance_id TEXT PRIMARY KEY REFERENCES salary_advances(id), snapshot_id TEXT NOT NULL REFERENCES ussd_salary_permits(snapshot_id),
 session_hash TEXT UNIQUE NOT NULL, quote_id TEXT UNIQUE NOT NULL, request_id TEXT UNIQUE NOT NULL
);
DROP VIEW IF EXISTS approved_salary_sources;
DROP VIEW IF EXISTS ussd_permitted_sources;
CREATE VIEW ussd_permitted_sources AS
 SELECT n.id, p.staff_user_id, p.event_id, p.shortcode, p.max_cents, p.expires_on
 FROM ussd_salary_permits p JOIN net_salary_snapshots n ON n.id=p.snapshot_id AND n.employee_status='ACTIVE'
 JOIN employee_roster_periods r ON r.id=n.roster_period_id AND r.sme_id=n.sme_id AND r.period_label=n.period_label
   AND r.status='CONFIRMED' AND r.uploaded_by<>r.approved_by
 JOIN approved_salary_sources verified ON verified.id=n.id
 JOIN monthly_roll_calls decision ON decision.roster_id=r.id AND decision.state='APPROVED'
 JOIN late_payroll_approvals approval ON approval.id=decision.id AND approval.signed_by=r.approved_by
 JOIN approval_votes vote ON vote.scope='LATE' AND vote.kind='roster' AND vote.source=approval.submission AND vote.actor=r.approved_by
 JOIN monthly_roster_prefills f ON f.id=p.prefill_id AND f.sme_id=n.sme_id AND f.period=n.period_label
 JOIN audit_events a ON a.id=p.event_id AND a.action='USSD_PAYOUT_TERMS_APPROVED'
   AND a.entity_id=n.id AND a.sme_id=n.sme_id AND a.created_at=r.confirmed_at AND a.actor_user_id=r.approved_by
   AND json_extract(a.after_json,'$.staffUserId')=p.staff_user_id AND json_extract(a.after_json,'$.maxCents')=p.max_cents
   AND json_extract(a.after_json,'$.shortcode')=p.shortcode AND json_extract(a.after_json,'$.prefillId')=p.prefill_id
 JOIN smes s ON s.id=n.sme_id AND s.status='ACTIVE' AND s.kyb_status='VERIFIED' AND s.salary_advance_enabled=1
 JOIN sme_employees e ON e.id=n.employee_id AND e.sme_id=n.sme_id AND e.effective_period=n.period_label
   AND e.status='ACTIVE' AND e.pre_approved_salary_advance=1 AND e.net_salary_cents=n.net_salary_cents
   AND e.payout_channel='MPESA' AND e.payout_account=e.phone
 JOIN monthly_roster_members m ON m.snapshot_id=n.id AND m.national_id=e.national_id AND m.phone=e.phone AND m.full_name=e.full_name
 JOIN ussd_roster_contacts t ON t.snapshot_id=n.id AND t.phone=e.phone
 JOIN verified_staff_contacts c ON c.user_id=p.staff_user_id AND c.sme_id=n.sme_id AND c.phone=e.phone
 JOIN users u ON u.id=c.user_id AND u.status='ACTIVE'
 JOIN internal_staff i ON i.id=c.staff_id AND i.status IN ('ACTIVE','ONBOARDING') AND i.full_name=e.full_name
   AND i.national_id=e.national_id AND i.net_salary_cents=n.net_salary_cents
 JOIN internal_staff_ussd_clearances cl ON cl.staff_id=i.id AND cl.revoked_at IS NULL
 WHERE p.revoked_at IS NULL AND p.expires_on=f.period||'-20' AND substr(a.created_at,1,7)=f.period
   AND substr(a.created_at,9,2) BETWEEN '15' AND '20'
   AND EXISTS(SELECT 1 FROM json_each(f.rows_json) j WHERE json_extract(j.value,'$.idNo')=e.national_id
     AND json_extract(j.value,'$.name')=e.full_name AND json_extract(j.value,'$.phone')=e.phone
     AND json_extract(j.value,'$.salary')=printf('%.2f',n.net_salary_cents/100.0) AND json_extract(j.value,'$.status')='ACTIVE')
   AND NOT EXISTS (SELECT 1 FROM payroll_operator_links l WHERE l.payroll_user_id=r.uploaded_by AND l.admin_user_id=r.approved_by);
CREATE VIEW approved_salary_sources AS
 SELECT n.id FROM net_salary_snapshots n
 JOIN employee_roster_periods r ON r.id=n.roster_period_id AND r.sme_id=n.sme_id AND r.status='CONFIRMED'
 JOIN monthly_roll_calls c ON c.roster_id=r.id AND c.state='APPROVED' AND c.sme_id=r.sme_id
   AND c.period=n.period_label AND c.period=r.period_label AND c.submitted_by=r.uploaded_by
   AND c.actor_id=r.approved_by AND c.actor_id<>c.submitted_by AND c.created_at=r.confirmed_at
   AND substr(c.created_at,1,7)=c.period AND (
     substr(c.created_at,9,2) BETWEEN '01' AND '14' OR
     (substr(c.created_at,9,2) BETWEEN '15' AND '20' AND EXISTS (
       SELECT 1 FROM late_payroll_approvals a JOIN monthly_roll_calls sub ON sub.id=a.submission
       WHERE a.id=c.id AND a.sme_id=c.sme_id AND a.period=c.period AND a.signed_by=c.actor_id
         AND a.signed_at=c.created_at AND length(trim(a.reason))>=10 AND sub.state='SUBMITTED'
         AND sub.period=c.period AND sub.sme_id=c.sme_id AND sub.actor_id=c.submitted_by AND sub.revision=c.revision-1
     )))
 JOIN smes s ON s.id=r.sme_id AND s.status='ACTIVE' AND s.kyb_status='VERIFIED'
 JOIN sme_employees e ON e.id=n.employee_id AND e.sme_id=n.sme_id AND e.effective_period=n.period_label
   AND e.status='ACTIVE' AND e.net_salary_cents=n.net_salary_cents
 JOIN monthly_roster_members m ON m.snapshot_id=n.id AND m.national_id=e.national_id AND m.phone=e.phone AND m.full_name=e.full_name
 JOIN ussd_roster_contacts t ON t.snapshot_id=n.id AND t.phone=m.phone
 WHERE n.employee_status='ACTIVE' AND NOT EXISTS (
   SELECT 1 FROM monthly_roll_calls x WHERE x.sme_id=c.sme_id AND x.period=c.period AND x.revision>c.revision AND x.state='APPROVED'
 );

CREATE TABLE IF NOT EXISTS employee_status_history (
  id TEXT PRIMARY KEY,
  sme_id TEXT NOT NULL,
  employee_id TEXT NOT NULL REFERENCES sme_employees(id),
  previous_status TEXT,
  new_status TEXT NOT NULL,
  previous_salary_cents INTEGER,
  new_salary_cents INTEGER,
  changed_by TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL
);

-- 5. KYC & Document Management
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('INDIVIDUAL','SME','FACILITY','COLLATERAL','AFFILIATE','EMPLOYEE')),
  subject_id TEXT NOT NULL,
  doc_type TEXT NOT NULL,
  title TEXT NOT NULL,
  file_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','VERIFIED','REJECTED','EXPIRED')),
  verified_by TEXT,
  notes TEXT,
  expiry_date TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  uploaded_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kyc_document_files (
  document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  content BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS collateral_document_files (
  document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  content BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS ownership_review (
  record_table TEXT NOT NULL,
  record_id TEXT NOT NULL,
  disposition TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  sha256 TEXT,
  reviewed_by TEXT NOT NULL,
  reviewed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(record_table,record_id)
);
CREATE TABLE IF NOT EXISTS verification_quarantine (
  id TEXT PRIMARY KEY,
  original_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  quarantined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS verification_checks (
  id TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('IPRS_ID','KRA_PIN','BRS_CR12','CRB_METROPOLE','SANCTIONS')),
  reference_no TEXT NOT NULL,
  result_status TEXT NOT NULL CHECK (result_status IN ('MATCHED','MISMATCH','PENDING','UNAVAILABLE')),
  summary TEXT NOT NULL,
  checked_by TEXT NOT NULL,
  checked_at TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS verify_party_insert BEFORE INSERT ON verification_checks
WHEN NOT EXISTS (SELECT 1 FROM smes WHERE NEW.subject_type='SME' AND id=NEW.subject_id)
 AND NOT EXISTS (SELECT 1 FROM individual_customers WHERE NEW.subject_type='INDIVIDUAL' AND id=NEW.subject_id)
BEGIN SELECT RAISE(ABORT, 'Unknown verification subject'); END;
CREATE TRIGGER IF NOT EXISTS verify_party_update BEFORE UPDATE OF subject_type,subject_id ON verification_checks
WHEN NOT EXISTS (SELECT 1 FROM smes WHERE NEW.subject_type='SME' AND id=NEW.subject_id)
 AND NOT EXISTS (SELECT 1 FROM individual_customers WHERE NEW.subject_type='INDIVIDUAL' AND id=NEW.subject_id)
BEGIN SELECT RAISE(ABORT, 'Unknown verification subject'); END;

-- 6. Products, Pricing & Credit Applications
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  family TEXT NOT NULL CHECK (family IN ('SALARY_ADVANCE','PAYROLL_FINANCING','WORKING_CAPITAL','DIGITAL_INFRASTRUCTURE','INDIVIDUAL_LOAN')),
  name TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  audience TEXT NOT NULL,
  structure TEXT NOT NULL CHECK (structure IN ('ADVANCE','REVOLVING','TERM','TERM_OR_REVOLVING')),
  min_amount_cents INTEGER NOT NULL,
  max_amount_cents INTEGER NOT NULL,
  fee_bps INTEGER NOT NULL DEFAULT 0,
  access_fee_bps INTEGER NOT NULL DEFAULT 0,
  maintenance_fee_bps INTEGER NOT NULL DEFAULT 0,
  interest_rate_bps INTEGER NOT NULL DEFAULT 0,
  interest_period TEXT NOT NULL DEFAULT 'MONTHLY',
  rules_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE'
);

-- Product pricing changes wait here until a second person approves them (four eyes).
CREATE TABLE IF NOT EXISTS product_pricing_requests (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  product_version INTEGER NOT NULL,
  changes_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','WITHDRAWN')),
  requested_by TEXT NOT NULL,
  requested_by_name TEXT NOT NULL,
  decided_by TEXT,
  decided_by_name TEXT,
  decision_note TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_pricing_request_pending ON product_pricing_requests(product_id) WHERE status = 'PENDING';

-- Manual journals are prepared by one person and posted only when a different approver accepts them.
CREATE TABLE IF NOT EXISTS manual_journal_requests (
  id TEXT PRIMARY KEY,
  source_module TEXT NOT NULL,
  source_reference TEXT,
  description TEXT NOT NULL,
  posting_date TEXT NOT NULL,
  lines_json TEXT NOT NULL,
  total_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','POSTED','REJECTED')),
  requested_by TEXT NOT NULL,
  requested_by_name TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  decided_by TEXT,
  decided_by_name TEXT,
  decided_at TEXT,
  decision_notes TEXT,
  journal_id TEXT
);

CREATE TABLE IF NOT EXISTS credit_applications (
  id TEXT PRIMARY KEY,
  application_no TEXT UNIQUE NOT NULL,
  product_family TEXT NOT NULL CHECK (product_family IN ('SALARY_ADVANCE','PAYROLL_FINANCING','WORKING_CAPITAL','DIGITAL_INFRASTRUCTURE','INDIVIDUAL_LOAN')),
  product_subtype TEXT,
  structure TEXT NOT NULL CHECK (structure IN ('TERM','REVOLVING','ADVANCE')),
  borrower_type TEXT NOT NULL CHECK (borrower_type IN ('INDIVIDUAL','SME')),
  borrower_id TEXT NOT NULL,
  borrower_name TEXT NOT NULL,
  requested_amount_cents INTEGER NOT NULL,
  tenor_days INTEGER NOT NULL,
  purpose TEXT NOT NULL,
  drr_cents INTEGER DEFAULT 0,
  mrr_cents INTEGER DEFAULT 0,
  arr_cents INTEGER DEFAULT 0,
  monthly_revenue_cents INTEGER DEFAULT 0,
  monthly_expense_cents INTEGER DEFAULT 0,
  collateral_summary TEXT,
  technical_notes TEXT,
  risk_score INTEGER DEFAULT 72,
  risk_grade TEXT DEFAULT 'B',
  affordability_status TEXT DEFAULT 'PASS',
  assigned_officer TEXT,
  status TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('DRAFT','SUBMITTED','UNDERWRITING','CONDITIONALLY_APPROVED','APPROVED','DECLINED','DISBURSED')),
  decision_rationale TEXT,
  decided_by TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL
);

-- 6b. Alternative-Data Credit Scoring Snapshots & Human Overrides (Policy v1.0)

CREATE TABLE IF NOT EXISTS application_submission_sources (
  application_id TEXT PRIMARY KEY REFERENCES credit_applications(id),
  borrower_type TEXT NOT NULL,
  borrower_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_version INTEGER NOT NULL,
  interest_rate_bps INTEGER NOT NULL,
  interest_period TEXT NOT NULL,
  fee_bps INTEGER NOT NULL,
  access_fee_bps INTEGER NOT NULL,
  maintenance_fee_bps INTEGER NOT NULL,
  documents_json TEXT NOT NULL,
  checks_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS credit_score_assessments (
  id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES credit_applications(id),
  version INTEGER NOT NULL DEFAULT 1,
  policy_version TEXT NOT NULL,
  feature_version TEXT NOT NULL,
  policy_score INTEGER,
  assessed_points INTEGER NOT NULL,
  assessed_max INTEGER NOT NULL,
  is_provisional INTEGER NOT NULL DEFAULT 0,
  score_band TEXT NOT NULL,
  data_confidence_score INTEGER NOT NULL,
  data_confidence_band TEXT NOT NULL,
  ai_pd_12m REAL,
  decision_status TEXT NOT NULL,
  inputs_json TEXT NOT NULL,
  output_json TEXT NOT NULL,
  assessed_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS credit_score_overrides (
  id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES credit_applications(id),
  assessment_version INTEGER NOT NULL,
  factor_code TEXT NOT NULL,
  original_value TEXT NOT NULL,
  corrected_value TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  rationale TEXT NOT NULL,
  reviewer_id TEXT NOT NULL,
  reviewer_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS credit_score_documents (
  id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES credit_applications(id),
  doc_category TEXT NOT NULL CHECK (doc_category IN (
    'BANK_STATEMENT',
    'MPESA_STATEMENT',
    'COMPANY_CR12',
    'CERT_INCORPORATION',
    'KRA_PIN_TCC',
    'ISP_CAK_LICENCE',
    'MANAGEMENT_ACCOUNTS',
    'AUDITED_FINANCIALS',
    'MRR_CONTRACTS',
    'CRB_REPORT',
    'COLLATERAL_DOC',
    'OTHER'
  )),
  policy_pillar TEXT NOT NULL CHECK (policy_pillar IN ('CAT1_STATEMENTS','CAT2_FINANCIALS','CAT3_COMPANY','CAT4_CRB','COLLATERAL')),
  title TEXT NOT NULL,
  file_name TEXT NOT NULL,
  stored_path TEXT,
  mime_type TEXT NOT NULL,
  file_size_bytes INTEGER NOT NULL DEFAULT 0,
  sha256_hash TEXT NOT NULL,
  coverage_months INTEGER DEFAULT 0,
  source_provenance TEXT DEFAULT 'OFFICIAL_DIGITAL_EXPORT',
  review_status TEXT NOT NULL DEFAULT 'PENDING_REVIEW' CHECK (review_status IN ('PENDING_REVIEW','VERIFIED','FLAGGED_INTEGRITY','REJECTED')),
  review_notes TEXT,
  extracted_summary_json TEXT,
  uploaded_by TEXT NOT NULL,
  reviewed_by TEXT,
  created_at TEXT NOT NULL,
  reviewed_at TEXT
);

-- 7. Loans & Facilities
CREATE TABLE IF NOT EXISTS facilities (
  id TEXT PRIMARY KEY,
  facility_no TEXT UNIQUE NOT NULL,
  application_id TEXT,
  product_family TEXT NOT NULL CHECK (product_family IN ('SALARY_ADVANCE','PAYROLL_FINANCING','WORKING_CAPITAL','DIGITAL_INFRASTRUCTURE','INDIVIDUAL_LOAN')),
  product_subtype TEXT,
  structure TEXT NOT NULL CHECK (structure IN ('TERM','REVOLVING','ADVANCE')),
  obligor_type TEXT NOT NULL CHECK (obligor_type IN ('INDIVIDUAL','SME')),
  obligor_id TEXT NOT NULL,
  obligor_name TEXT NOT NULL,
  approved_limit_cents INTEGER NOT NULL,
  disbursed_principal_cents INTEGER NOT NULL DEFAULT 0,
  outstanding_principal_cents INTEGER NOT NULL DEFAULT 0,
  accrued_interest_fees_cents INTEGER NOT NULL DEFAULT 0,
  interest_rate_bps INTEGER NOT NULL DEFAULT 0,
  interest_period TEXT NOT NULL DEFAULT 'MONTHLY',
  fee_bps INTEGER NOT NULL DEFAULT 0,
  access_fee_bps INTEGER NOT NULL DEFAULT 0,
  maintenance_fee_bps INTEGER NOT NULL DEFAULT 0,
  repayment_mode TEXT NOT NULL,
  auto_debit_allowed INTEGER NOT NULL DEFAULT 0,
  next_due_date TEXT,
  maturity_date TEXT,
  days_past_due INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','OVERDUE','RESTRUCTURED','SETTLED','WRITTEN_OFF')),
  product_version INTEGER NOT NULL DEFAULT 1,
  agreement_ref TEXT,
  created_at TEXT NOT NULL
);

-- Limit decisions are immutable after review. The last approval is effective,
-- even if expired (an older limit must never become active again).
-- Payroll purpose is independent of the product's TERM/REVOLVING structure.
CREATE TABLE IF NOT EXISTS payroll_application_intents (
  application_id TEXT PRIMARY KEY REFERENCES credit_applications(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('LIMIT','LOAN')),
  limit_facility_id TEXT REFERENCES facilities(id),
  CHECK (kind='LOAN' OR limit_facility_id IS NULL)
);
CREATE INDEX IF NOT EXISTS payroll_intent_parent ON payroll_application_intents(limit_facility_id);
CREATE TABLE IF NOT EXISTS employer_limit_requests (
  id TEXT PRIMARY KEY, sme_id TEXT NOT NULL REFERENCES smes(id),
  kind TEXT NOT NULL CHECK(kind IN ('PAYROLL','AGGREGATE','EMPLOYEE')),
  target_id TEXT NOT NULL, previous_cents INTEGER, amount_cents INTEGER NOT NULL CHECK(amount_cents>=0),
  expires_on TEXT NOT NULL, review_on TEXT NOT NULL, reason TEXT NOT NULL,
  requested_by TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL,
  product_id TEXT NOT NULL, product_version INTEGER NOT NULL, product_snapshot TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','APPROVED','REJECTED','WITHDRAWN')),
  decided_by TEXT REFERENCES users(id), decided_at TEXT, decision_note TEXT, facility_id TEXT REFERENCES facilities(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS employer_limit_pending ON employer_limit_requests(sme_id,kind,target_id) WHERE status='PENDING';
CREATE INDEX IF NOT EXISTS employer_limit_history ON employer_limit_requests(sme_id,kind,target_id,status);
CREATE INDEX IF NOT EXISTS employer_limit_facility ON employer_limit_requests(facility_id,status);

-- 8. Salary Advance Requests (Employer is Obligor, Employee is Beneficiary)
CREATE TABLE IF NOT EXISTS invoice_email_links (
 token_hash TEXT PRIMARY KEY, invoice_id TEXT NOT NULL REFERENCES invoices(id), share_digest TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS email_link_consents (
 id TEXT PRIMARY KEY, actor TEXT NOT NULL, purpose TEXT NOT NULL, source TEXT NOT NULL,
 terms_url TEXT NOT NULL, policy_url TEXT NOT NULL, version TEXT NOT NULL, accepted_at TEXT NOT NULL
);
-- Registration requests convey no existing portal privileges. A confirmed
-- payroll caller may have a roster identity but no users row.
CREATE TABLE IF NOT EXISTS financing_registrations (
 id TEXT PRIMARY KEY, purpose TEXT NOT NULL CHECK(purpose IN ('PAYROLL','WORKING_CAPITAL')),
 caller_id TEXT NOT NULL, caller_source TEXT NOT NULL, caller_portal TEXT NOT NULL,
 owner_id TEXT NOT NULL, employer_id TEXT REFERENCES smes(id), phone TEXT NOT NULL, email TEXT NOT NULL,
 token_hash TEXT UNIQUE, expires_ms INTEGER NOT NULL, requested_at TEXT NOT NULL, delivery_id TEXT,
 accepted_at TEXT, lead_id TEXT UNIQUE REFERENCES leads(id)
);
CREATE INDEX IF NOT EXISTS registration_caller ON financing_registrations(caller_id,purpose,email);
-- Website enquiries and portal registrations. A registration gives no access until it is approved.
CREATE TABLE IF NOT EXISTS enquiries (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('ENQUIRY','REGISTRATION')),
 status TEXT NOT NULL CHECK(status IN ('NEW','CONTACTED','CLOSED','PENDING','APPROVED','DECLINED')),
 source TEXT NOT NULL, enquiry_type TEXT NOT NULL, portal TEXT CHECK(portal IN ('SME','CLIENT')),
 contact_name TEXT NOT NULL, company_name TEXT, email TEXT, phone TEXT, message TEXT NOT NULL DEFAULT '', notes TEXT,
 registration_number TEXT, kra_pin TEXT, sector TEXT, county TEXT, address TEXT, payday INTEGER, employees INTEGER,
 consent_json TEXT, import_key TEXT UNIQUE, prepared_by TEXT, decided_by TEXT, decided_at TEXT, decision_note TEXT,
 sme_id TEXT REFERENCES smes(id), user_id TEXT REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS enquiries_status ON enquiries(status,created_at);
CREATE TABLE IF NOT EXISTS financing_invitations (
 id TEXT PRIMARY KEY, purpose TEXT NOT NULL CHECK(purpose IN ('PAYROLL','WORKING_CAPITAL')),
 user_id TEXT NOT NULL REFERENCES users(id), portal TEXT NOT NULL, owner_id TEXT NOT NULL,
 caller_id TEXT NOT NULL, caller_source TEXT NOT NULL, email TEXT NOT NULL,
 token_hash TEXT UNIQUE, expires_ms INTEGER NOT NULL, requested_at TEXT NOT NULL, delivery_id TEXT,
 accepted_at TEXT, approved_by TEXT, approved_at TEXT, last_attempt INTEGER, notice_id TEXT
);
CREATE INDEX IF NOT EXISTS financing_owner ON financing_invitations(owner_id,purpose,accepted_at);
CREATE TABLE IF NOT EXISTS ussd_stk_dispatch (
 id TEXT PRIMARY KEY, session_hash TEXT UNIQUE NOT NULL, actor TEXT NOT NULL, source TEXT NOT NULL,
 facility_id TEXT NOT NULL REFERENCES facilities(id), drawdown_id TEXT, amount_cents INTEGER NOT NULL,
 created_at TEXT NOT NULL, state TEXT NOT NULL, stk_id TEXT UNIQUE REFERENCES mpesa_stk_requests(id)
);
CREATE TABLE IF NOT EXISTS ussd_identity_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  employee_id TEXT NOT NULL REFERENCES sme_employees(id),
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ussd_advance_quotes (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES sme_employees(id),
  snapshot_id TEXT NOT NULL REFERENCES net_salary_snapshots(id),
  amount_cents INTEGER NOT NULL,
  fee_bps INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  advance_id TEXT REFERENCES salary_advances(id)
);

CREATE TABLE IF NOT EXISTS salary_advances (
  id TEXT PRIMARY KEY,
  advance_no TEXT UNIQUE NOT NULL,
  sme_id TEXT NOT NULL REFERENCES smes(id),
  employee_id TEXT NOT NULL REFERENCES sme_employees(id),
  employee_name TEXT NOT NULL,
  snapshot_id TEXT NOT NULL REFERENCES net_salary_snapshots(id),
  net_salary_snapshot_cents INTEGER NOT NULL,
  one_third_limit_cents INTEGER NOT NULL,
  requested_amount_cents INTEGER NOT NULL,
  processing_fee_cents INTEGER NOT NULL,
  net_payout_cents INTEGER NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('EMPLOYEE_PORTAL','USSD')),
  payout_destination TEXT NOT NULL,
  auto_approved INTEGER NOT NULL DEFAULT 1,
  approval_reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'DISBURSED' CHECK (status IN ('REQUESTED','APPROVED','DISBURSED','SETTLED_BY_PAYROLL_NETTING','SETTLED_BY_EMPLOYER_REMITTANCE','EMPLOYER_OVERDUE','FAILED')),
  settlement_ref TEXT,
  settled_via_batch_id TEXT,
  provider_ref TEXT,
  employer_followup_flag INTEGER NOT NULL DEFAULT 0,
  requested_at TEXT NOT NULL,
  settled_at TEXT
);

-- 9. Payroll Financing Batches & Drawdowns
CREATE TABLE IF NOT EXISTS payroll_batches (
  id TEXT PRIMARY KEY,
  batch_no TEXT UNIQUE NOT NULL,
  sme_id TEXT NOT NULL REFERENCES smes(id),
  facility_id TEXT NOT NULL REFERENCES facilities(id),
  period_label TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  total_employees INTEGER NOT NULL,
  total_net_salary_cents INTEGER NOT NULL,
  total_sa_deduction_cents INTEGER NOT NULL,
  total_payout_cents INTEGER NOT NULL,
  prepared_by TEXT NOT NULL,
  approved_by_sme TEXT,
  approved_by_siscom TEXT,
  status TEXT NOT NULL DEFAULT 'PREPARED' CHECK (status IN ('PREPARED','SME_APPROVED','RELEASE_PENDING','DISBURSED','PARTIALLY_DISBURSED','SETTLED','REJECTED')),
  disbursement_date TEXT,
  maturity_30d_date TEXT,
  maturity_24th_next_month_date TEXT,
  maturity_before_next_payroll_date TEXT,
  effective_maturity_date TEXT,
  controlling_constraint TEXT,
  created_at TEXT NOT NULL,
  locked_at TEXT
);

CREATE TABLE IF NOT EXISTS payroll_batch_terms (
  batch_id TEXT PRIMARY KEY REFERENCES payroll_batches(id) ON DELETE CASCADE,
  rate_bps INTEGER NOT NULL CHECK(rate_bps BETWEEN 0 AND 10000),
  fee_bps INTEGER NOT NULL CHECK(fee_bps BETWEEN 0 AND 10000),
  funded_cents INTEGER NOT NULL DEFAULT 0,
  interest_cents INTEGER NOT NULL DEFAULT 0,
  fee_cents INTEGER NOT NULL DEFAULT 0,
  loan_invoice_id TEXT UNIQUE REFERENCES invoices(id)
);

-- Payroll preferences are separate from the verified roster phone and advance destination.
CREATE TABLE IF NOT EXISTS employee_payroll_destinations (
  id TEXT PRIMARY KEY,
  sme_id TEXT NOT NULL REFERENCES smes(id),
  employee_id TEXT NOT NULL REFERENCES sme_employees(id),
  channel TEXT NOT NULL CHECK(channel IN ('BANK','MPESA','AIRTEL')),
  account TEXT NOT NULL,
  bank_name TEXT,
  changed_by TEXT NOT NULL REFERENCES users(id),
  changed_at TEXT NOT NULL,
  CHECK ((channel='BANK' AND bank_name IS NOT NULL) OR (channel<>'BANK' AND bank_name IS NULL))
);
CREATE INDEX IF NOT EXISTS payroll_destination_employee ON employee_payroll_destinations(sme_id,employee_id);

CREATE TABLE IF NOT EXISTS payroll_lines (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES payroll_batches(id),
  employee_id TEXT NOT NULL REFERENCES sme_employees(id),
  employee_name TEXT NOT NULL,
  national_id TEXT NOT NULL,
  payout_channel TEXT NOT NULL,
  payout_account TEXT NOT NULL,
  net_salary_cents INTEGER NOT NULL,
  sa_deduction_cents INTEGER NOT NULL DEFAULT 0,
  linked_advance_ids TEXT,
  net_payout_cents INTEGER NOT NULL,
  payout_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (payout_status IN ('PENDING','PAID','FAILED','RETURNED')),
  provider_ref TEXT,
  failure_reason TEXT,
  paid_at TEXT
);

CREATE TABLE IF NOT EXISTS facility_drawdowns (
  id TEXT PRIMARY KEY,
  drawdown_no TEXT UNIQUE NOT NULL,
  facility_id TEXT NOT NULL REFERENCES facilities(id),
  sme_id TEXT,
  payroll_batch_id TEXT,
  principal_cents INTEGER NOT NULL,
  outstanding_cents INTEGER NOT NULL,
  disbursement_date TEXT NOT NULL,
  maturity_30d_date TEXT,
  maturity_24th_date TEXT,
  maturity_next_payroll_date TEXT,
  effective_due_date TEXT NOT NULL,
  controlling_constraint TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PARTIALLY_PAID','SETTLED','OVERDUE'))
);

-- 10. Payments, Receipts & Reconciliations
CREATE TABLE IF NOT EXISTS payment_instructions (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE,
  direction TEXT NOT NULL CHECK (direction IN ('OUTBOUND','INBOUND')),
  channel TEXT NOT NULL CHECK (channel IN ('MPESA_B2C','MPESA_PAYBILL','BANK_TRANSFER','CHEQUE','INTERNAL_NETTING','AIRTEL')),
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  counterparty_name TEXT NOT NULL,
  account_ref TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  provider_ref TEXT,
  status TEXT NOT NULL CHECK (status IN ('QUEUED','SUBMITTED','SUCCESS','FAILED','PENDING_CLEARING','CLEARED','RETURNED','UNKNOWN')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payment_receipts (
  id TEXT PRIMARY KEY,
  receipt_no TEXT UNIQUE NOT NULL,
  invoice_id TEXT REFERENCES invoices(id),
  facility_id TEXT NOT NULL REFERENCES facilities(id),
  drawdown_id TEXT,
  obligor_type TEXT NOT NULL,
  obligor_id TEXT NOT NULL,
  obligor_name TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('BANK_TRANSFER','MPESA','CHEQUE')),
  external_ref TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  value_date TEXT NOT NULL,
  clearing_status TEXT NOT NULL CHECK (clearing_status IN ('CLEARED','PENDING_CLEARING','RETURNED')),
  allocated_cents INTEGER NOT NULL DEFAULT 0,
  proof_notes TEXT,
  recorded_by TEXT NOT NULL,
  cleared_by TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invoices (
  id TEXT PRIMARY KEY,
  invoice_no TEXT UNIQUE NOT NULL,
  salary_advance_id TEXT REFERENCES salary_advances(id),
  facility_id TEXT REFERENCES facilities(id),
  obligor_type TEXT NOT NULL,
  obligor_id TEXT NOT NULL,
  obligor_name TEXT NOT NULL,
  product_family TEXT NOT NULL,
  billing_period TEXT NOT NULL,
  issue_date TEXT NOT NULL,
  due_date TEXT NOT NULL,
  principal_due_cents INTEGER NOT NULL DEFAULT 0,
  interest_due_cents INTEGER NOT NULL DEFAULT 0,
  processing_fee_cents INTEGER NOT NULL DEFAULT 0,
  access_fee_cents INTEGER NOT NULL DEFAULT 0,
  maintenance_fee_cents INTEGER NOT NULL DEFAULT 0,
  total_amount_cents INTEGER NOT NULL,
  paid_amount_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('DRAFT','ISSUED','PARTIALLY_PAID','PAID','OVERDUE','VOID')),
  notes TEXT,
  share_token TEXT UNIQUE,
  recipient_email TEXT,
  recipient_phone TEXT,
  line_items_json TEXT,
  last_shared_at TEXT,
  share_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invoice_share_logs (
  id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL REFERENCES invoices(id),
  channel TEXT NOT NULL CHECK (channel IN ('EMAIL','WHATSAPP','SMS','LINK')),
  recipient TEXT NOT NULL,
  share_url TEXT NOT NULL,
  message_preview TEXT,
  delivery_status TEXT NOT NULL DEFAULT 'DISPATCHED',
  shared_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 10b. Collections, Promises to Pay (PTP) & Legal / CRB Escalations
CREATE TABLE IF NOT EXISTS collection_actions (
  id TEXT PRIMARY KEY,
  facility_id TEXT REFERENCES facilities(id),
  sme_id TEXT,
  salary_advance_id TEXT,
  action_type TEXT NOT NULL CHECK (action_type IN ('CALL','WHATSAPP_REMINDER','EMAIL_REMINDER','SMS_REMINDER','SITE_VISIT','DEMAND_NOTICE','EMPLOYER_INDEMNITY','PTP_FOLLOWUP','ESCALATION')),
  channel TEXT NOT NULL,
  recipient TEXT,
  outcome TEXT NOT NULL,
  notes TEXT NOT NULL,
  next_followup_date TEXT,
  logged_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collection_ptps (
  id TEXT PRIMARY KEY,
  ptp_no TEXT UNIQUE NOT NULL,
  facility_id TEXT NOT NULL REFERENCES facilities(id),
  obligor_name TEXT NOT NULL,
  promised_amount_cents INTEGER NOT NULL,
  paid_amount_cents INTEGER NOT NULL DEFAULT 0,
  promised_date TEXT NOT NULL,
  expected_channel TEXT NOT NULL CHECK (expected_channel IN ('BANK_TRANSFER','MPESA','CHEQUE')),
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','KEPT','PARTIALLY_KEPT','BROKEN','CANCELLED')),
  notes TEXT,
  assigned_to TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS collection_cases (
  id TEXT PRIMARY KEY,
  case_no TEXT UNIQUE NOT NULL,
  facility_id TEXT UNIQUE NOT NULL REFERENCES facilities(id),
  stage TEXT NOT NULL DEFAULT 'EARLY_ARREARS' CHECK (stage IN ('EARLY_ARREARS','DEMAND_LETTER','CRB_30DAY_NOTICE','LEGAL_RECOVERY','RESTRUCTURED','WRITTEN_OFF')),
  notice_issued_date TEXT,
  crb_notice_expiry_date TEXT,
  crb_dispute_hold INTEGER NOT NULL DEFAULT 0,
  external_counsel TEXT,
  provision_cents INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reconciliation_entries (
  id TEXT PRIMARY KEY,
  statement_ref TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('BANK_TRANSFER','MPESA','CHEQUE','AIRTEL')),
  direction TEXT NOT NULL DEFAULT 'INBOUND' CHECK (direction IN ('INBOUND','OUTBOUND')),
  value_date TEXT NOT NULL,
  counterparty TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  matched_entity_type TEXT,
  matched_entity_id TEXT,
  matched_ref TEXT,
  variance_cents INTEGER NOT NULL DEFAULT 0,
  match_status TEXT NOT NULL DEFAULT 'UNMATCHED' CHECK (match_status IN ('MATCHED','UNMATCHED','VARIANCE','RESOLVED')),
  notes TEXT,
  reconciled_by TEXT,
  imported_by TEXT, -- set for lines keyed in by hand; NULL for provider and bank-feed lines
  created_at TEXT NOT NULL
);

-- 11. Assets, Collateral & Infrastructure Rights
CREATE TABLE IF NOT EXISTS assets_collateral (
  id TEXT PRIMARY KEY,
  sme_id TEXT NOT NULL REFERENCES smes(id),
  facility_id TEXT,
  asset_category TEXT NOT NULL CHECK (asset_category IN ('DATA_CENTRE_RACK','CROSS_CONNECT','ASN_NUMBER','ISP_LICENCE','NETWORK_EQUIPMENT','CORPORATE_GUARANTEE','EMPLOYER_UNDERTAKING','REAL_PROPERTY')),
  title TEXT NOT NULL,
  identifier_or_serial TEXT NOT NULL,
  counterparty_or_issuer TEXT,
  valuation_cents INTEGER NOT NULL,
  haircut_pct REAL NOT NULL DEFAULT 25,
  fsv_cents INTEGER NOT NULL DEFAULT 0,
  pledgeable_legal_status TEXT NOT NULL CHECK (pledgeable_legal_status IN ('PLEDGEABLE_PERFECTED','LEGAL_REVIEW_PENDING','NON_ASSIGNABLE_CONTRACTUAL_RIGHT')),
  mpsr_reg_no TEXT,
  expiry_date TEXT,
  insurance_policy TEXT,
  insurance_expiry_date TEXT,
  last_inspected_at TEXT,
  inspection_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (inspection_status IN ('PENDING','VERIFIED','DEFICIENT')),
  location TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','RELEASED','ENFORCEMENT')),
  released_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collateral_events (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES assets_collateral(id),
  event_type TEXT NOT NULL CHECK (event_type IN ('REGISTERED','REVALUATION','LEGAL_PERFECTION','INSPECTION','INSURANCE_UPDATE','FACILITY_LINK','RELEASED','DOCUMENT_ADDED')),
  previous_value TEXT,
  new_value TEXT,
  notes TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 12. Affiliates & Commissions (Year 1 Only: 0.25%–1.00% on Payroll Overdraft & Salary Advances)
CREATE TABLE IF NOT EXISTS affiliates (
  id TEXT PRIMARY KEY,
  affiliate_code TEXT UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('INDEPENDENT_AFFILIATE','BD_STAFF')),
  phone TEXT NOT NULL,
  email TEXT NOT NULL,
  retainer_monthly_cents INTEGER NOT NULL DEFAULT 0,
  commission_rate_bps INTEGER NOT NULL DEFAULT 100,
  payout_channel TEXT NOT NULL,
  payout_account TEXT NOT NULL,
  agreement_start TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PAUSED','TERMINATED')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sales_profiles (
  affiliate_id TEXT PRIMARY KEY REFERENCES affiliates(id),
  staff_number TEXT COLLATE NOCASE UNIQUE,
  follow_default INTEGER NOT NULL DEFAULT 0 CHECK(follow_default IN (0,1))
);
CREATE TABLE IF NOT EXISTS affiliate_referrals (
  id TEXT PRIMARY KEY,
  affiliate_id TEXT NOT NULL REFERENCES affiliates(id),
  business_name TEXT NOT NULL,
  contact_person TEXT NOT NULL,
  contact_phone TEXT NOT NULL,
  sme_id TEXT,
  attribution_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (attribution_status IN ('PENDING','APPROVED','DISPUTED','REJECTED')),
  activation_date TEXT,
  approved_by TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS commission_accruals (
  id TEXT PRIMARY KEY,
  affiliate_id TEXT NOT NULL REFERENCES affiliates(id),
  referral_id TEXT NOT NULL REFERENCES affiliate_referrals(id),
  sme_id TEXT NOT NULL,
  facility_id TEXT NOT NULL,
  product_family TEXT NOT NULL DEFAULT 'PAYROLL_FINANCING',
  disbursement_date TEXT NOT NULL,
  activation_year INTEGER NOT NULL CHECK (activation_year IN (1,2,3)),
  rate_bps INTEGER NOT NULL,
  commission_base_cents INTEGER NOT NULL,
  commission_amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACCRUED' CHECK (status IN ('ACCRUED','APPROVED','PAID','HELD','REVERSED')),
  created_at TEXT NOT NULL
);

-- 13. Double-Entry Accounting & Subledgers
CREATE TABLE IF NOT EXISTS ledger_accounts (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN ('ASSET','LIABILITY','EQUITY','INCOME','EXPENSE')),
  normal_balance TEXT NOT NULL CHECK (normal_balance IN ('DEBIT','CREDIT'))
);

CREATE TABLE IF NOT EXISTS journals (
  id TEXT PRIMARY KEY,
  journal_no TEXT UNIQUE NOT NULL,
  source_module TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  description TEXT NOT NULL,
  posting_date TEXT NOT NULL,
  posted_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','REVERSED')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS manual_repayments (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('LOAN','ADVANCES','INVOICE','PROMISE')),
  record_id TEXT,
  reference TEXT NOT NULL COLLATE NOCASE,
  channel TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK(amount_cents>0),
  borrower_id TEXT NOT NULL,
  family TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','APPROVED','REJECTED','WITHDRAWN')),
  maker TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  checker TEXT REFERENCES users(id),
  decided_at TEXT,
  note TEXT,
  CHECK(status<>'APPROVED' OR (checker IS NOT NULL AND checker<>maker))
);
CREATE UNIQUE INDEX IF NOT EXISTS manual_repayment_pending ON manual_repayments(channel,reference) WHERE status='PENDING';

-- Payments a borrower says they sent, and money they ask for from an approved credit line.
CREATE TABLE IF NOT EXISTS facility_requests (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('PAYMENT','DRAWDOWN')),
  facility_id TEXT NOT NULL REFERENCES facilities(id),
  amount_cents INTEGER NOT NULL CHECK(amount_cents>0),
  channel TEXT,
  reference TEXT COLLATE NOCASE,
  value_date TEXT,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','DONE','DECLINED','WITHDRAWN')),
  decision_note TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  decided_by TEXT REFERENCES users(id),
  decided_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS facility_request_payment ON facility_requests(channel,reference) WHERE kind='PAYMENT' AND status='PENDING';

-- One inbound payment may clear several advances or cover part of one.
CREATE TABLE IF NOT EXISTS advance_payment_allocations (
  statement_id TEXT NOT NULL REFERENCES reconciliation_entries(id),
  journal_id TEXT NOT NULL REFERENCES journals(id),
  advance_id TEXT NOT NULL REFERENCES salary_advances(id),
  amount_cents INTEGER NOT NULL CHECK(amount_cents>0),
  remaining_cents INTEGER NOT NULL CHECK(remaining_cents>=0),
  actor_id TEXT NOT NULL,
  posted_at TEXT NOT NULL,
  PRIMARY KEY(statement_id,advance_id)
);
CREATE INDEX IF NOT EXISTS advance_allocations_by_advance ON advance_payment_allocations(advance_id,posted_at);

CREATE TABLE IF NOT EXISTS journal_lines (
  id TEXT PRIMARY KEY,
  journal_id TEXT NOT NULL REFERENCES journals(id),
  account_code TEXT NOT NULL REFERENCES ledger_accounts(code),
  debit_cents INTEGER NOT NULL DEFAULT 0,
  credit_cents INTEGER NOT NULL DEFAULT 0,
  subledger_ref TEXT,
  memo TEXT
);

CREATE TABLE IF NOT EXISTS accounting_periods (
  period_key TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')),
  total_debits_cents INTEGER NOT NULL DEFAULT 0,
  total_credits_cents INTEGER NOT NULL DEFAULT 0,
  net_income_cents INTEGER NOT NULL DEFAULT 0,
  closed_by TEXT,
  closed_at TEXT,
  notes TEXT,
  updated_at TEXT NOT NULL
);

-- 14. Operations, Support, Internal HR, Config & Audit
CREATE TABLE IF NOT EXISTS work_items (
  id TEXT PRIMARY KEY,
  queue_type TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  priority TEXT NOT NULL CHECK (priority IN ('LOW','MEDIUM','HIGH','CRITICAL')),
  assigned_role TEXT NOT NULL,
  assigned_to TEXT,
  sla_due_at TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','IN_PROGRESS','RESOLVED','ESCALATED')),
  resolution_notes TEXT,
  resolved_by TEXT,
  resolved_at TEXT,
  updated_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS work_item_notes (
  id TEXT PRIMARY KEY,
  work_item_id TEXT NOT NULL REFERENCES work_items(id),
  author_name TEXT NOT NULL,
  author_role TEXT NOT NULL,
  note_type TEXT NOT NULL DEFAULT 'COMMENT' CHECK (note_type IN ('COMMENT','STATUS_CHANGE','ASSIGNMENT','ESCALATION','RESOLUTION')),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ops_runbook_runs (
  id TEXT PRIMARY KEY,
  run_no TEXT UNIQUE NOT NULL,
  run_date TEXT NOT NULL,
  overall_status TEXT NOT NULL CHECK (overall_status IN ('PASS','PASS_WITH_EXCEPTIONS','ACTION_REQUIRED')),
  checks_json TEXT NOT NULL,
  manual_checklist_json TEXT NOT NULL,
  remarks TEXT,
  signed_off_by TEXT NOT NULL,
  signed_off_role TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS support_cases (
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

CREATE TABLE IF NOT EXISTS support_case_messages (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES support_cases(id),
  sender_name TEXT NOT NULL,
  sender_role TEXT NOT NULL,
  is_internal INTEGER NOT NULL DEFAULT 0,
  channel TEXT NOT NULL DEFAULT 'PORTAL',
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS support_communications (
  id TEXT PRIMARY KEY,
  comm_no TEXT UNIQUE NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('INDIVIDUAL','BULK')),
  channel TEXT NOT NULL CHECK (channel IN ('SMS','WHATSAPP','EMAIL','IN_APP')),
  audience_segment TEXT,
  recipient_count INTEGER NOT NULL DEFAULT 1,
  recipients_json TEXT NOT NULL,
  subject TEXT,
  message_body TEXT NOT NULL,
  template_key TEXT,
  status TEXT NOT NULL DEFAULT 'SENT' CHECK (status IN ('SENT','QUEUED','PARTIAL','FAILED')),
  sent_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS support_bulk_requests (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  audience_segment TEXT NOT NULL,
  subject TEXT,
  message_body TEXT NOT NULL,
  template_key TEXT,
  recipient_count INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  requested_by TEXT NOT NULL,
  requested_by_name TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  decided_by TEXT,
  decided_by_name TEXT,
  decided_at TEXT,
  decision_notes TEXT,
  communication_id TEXT
);

CREATE TABLE IF NOT EXISTS support_tasks (
  id TEXT PRIMARY KEY,
  task_no TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  category TEXT NOT NULL DEFAULT 'CUSTOMER_SUPPORT',
  priority TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('LOW','MEDIUM','HIGH','CRITICAL')),
  status TEXT NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED','IN_PROGRESS','ESCALATED','REJECTED','COMPLETED')),
  assigned_to TEXT,
  department TEXT NOT NULL DEFAULT 'Support Desk',
  linked_case_id TEXT REFERENCES support_cases(id),
  linked_entity_label TEXT,
  due_date TEXT,
  status_reason TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS support_task_updates (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES support_tasks(id),
  author_name TEXT NOT NULL,
  event_type TEXT NOT NULL DEFAULT 'COMMENT' CHECK (event_type IN ('CREATED','STATUS_CHANGE','ASSIGNMENT','COMMENT','ESCALATION','REJECTION','COMPLETION')),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS affiliate_change_requests (
  id TEXT PRIMARY KEY,
  affiliate_id TEXT NOT NULL REFERENCES affiliates(id),
  changes_json TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  requested_by TEXT NOT NULL,
  requested_by_name TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  decided_by TEXT,
  decided_by_name TEXT,
  decided_at TEXT,
  decision_notes TEXT
);

CREATE TABLE IF NOT EXISTS internal_staff_change_requests (
  id TEXT PRIMARY KEY,
  staff_id TEXT NOT NULL REFERENCES internal_staff(id),
  changes_json TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED')),
  requested_by TEXT NOT NULL,
  requested_by_name TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  decided_by TEXT,
  decided_by_name TEXT,
  decided_at TEXT,
  decision_notes TEXT
);

CREATE TABLE IF NOT EXISTS internal_staff (
  id TEXT PRIMARY KEY,
  staff_no TEXT UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  national_id TEXT,
  kra_pin TEXT,
  department TEXT NOT NULL,
  job_title TEXT NOT NULL,
  payout_channel TEXT NOT NULL DEFAULT 'BANK',
  payout_account TEXT,
  bank_name TEXT,
  gross_salary_cents INTEGER NOT NULL,
  paye_cents INTEGER NOT NULL DEFAULT 0,
  nssf_cents INTEGER NOT NULL DEFAULT 0,
  shif_cents INTEGER NOT NULL DEFAULT 0,
  ahl_cents INTEGER NOT NULL DEFAULT 0,
  statutory_deductions_cents INTEGER NOT NULL,
  net_salary_cents INTEGER NOT NULL,
  leave_balance_days INTEGER NOT NULL DEFAULT 21,
  status TEXT NOT NULL DEFAULT 'ACTIVE'
);

-- A pending Staff registration has no portal grants, even when a login
-- already uses the same mailbox. Never join the two identities by email.
CREATE TABLE IF NOT EXISTS password_setup_links (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  email TEXT NOT NULL,
  token_hash TEXT UNIQUE,
  expires_ms INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  used_at TEXT
);

CREATE TABLE IF NOT EXISTS staff_registrations (
  id TEXT PRIMARY KEY,
  staff_id TEXT NOT NULL UNIQUE REFERENCES internal_staff(id),
  sme_id TEXT NOT NULL REFERENCES smes(id),
  email TEXT NOT NULL COLLATE NOCASE UNIQUE,
  phone TEXT NOT NULL UNIQUE,
  token_hash TEXT UNIQUE,
  expires_ms INTEGER,
  delivery_id TEXT,
  password_hash TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL,
  CHECK ((password_hash IS NULL AND verified_at IS NULL) OR
         (password_hash IS NOT NULL AND verified_at IS NOT NULL AND token_hash IS NULL))
);

-- Snapshot the exact outstanding links once. A replacement token never inherits this exception.
CREATE TABLE IF NOT EXISTS prior_staff_invites AS
 SELECT id,token_hash,expires_ms FROM staff_registrations
 WHERE verified_at IS NULL AND token_hash IS NOT NULL AND delivery_id IS NOT NULL AND expires_ms>unixepoch()*1000;

-- Verified internal staff do not create an external payroll roster.
-- Employee consent/approval is separate from employer verification and monthly payroll sign-off.
-- Temporary handset exercises. Neither table is a payroll source or payout queue.
CREATE TABLE IF NOT EXISTS ussd_test_access (
 id TEXT PRIMARY KEY, registration_id TEXT NOT NULL REFERENCES staff_registrations(id),
 period TEXT NOT NULL, identity_hash TEXT NOT NULL, enabled_at TEXT NOT NULL,
 revoked_at TEXT, UNIQUE(registration_id,period)
);
CREATE TABLE IF NOT EXISTS ussd_test_confirmations (
 reference TEXT PRIMARY KEY, access_id TEXT NOT NULL REFERENCES ussd_test_access(id),
 session_key TEXT NOT NULL UNIQUE, amount_cents INTEGER NOT NULL, fee_cents INTEGER NOT NULL,
 confirmed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS internal_staff_ussd_clearances (
  staff_id TEXT PRIMARY KEY REFERENCES internal_staff(id),
  registration_id TEXT UNIQUE NOT NULL REFERENCES staff_registrations(id),
  approved_at TEXT NOT NULL,
  approval_event_id TEXT NOT NULL UNIQUE REFERENCES audit_events(id),
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS staff_portal_access (
  registration_id TEXT PRIMARY KEY REFERENCES staff_registrations(id),
  user_id TEXT UNIQUE NOT NULL REFERENCES users(id),
  consumed_digest TEXT UNIQUE,
  activated_at TEXT NOT NULL
);

CREATE VIEW IF NOT EXISTS verified_staff_contacts AS
 SELECT a.user_id,r.email,r.phone,r.staff_id,r.sme_id
 FROM staff_portal_access a JOIN staff_registrations r ON r.id=a.registration_id
 JOIN internal_staff i ON i.id=r.staff_id AND i.email=r.email AND i.phone=r.phone
 JOIN users u ON u.id=a.user_id AND u.portal='EMPLOYEE' AND u.role='EMPLOYEE_BENEFICIARY'
   AND u.employee_id=r.staff_id AND u.sme_id=r.sme_id AND u.phone=r.phone
 WHERE r.verified_at IS NOT NULL AND i.status IN ('ONBOARDING','ACTIVE','ON_LEAVE');

CREATE VIEW IF NOT EXISTS staff_employee_profiles AS
 SELECT id,sme_id,employee_code,full_name,national_id,phone,payout_channel,payout_account,bank_name,
   net_salary_cents,pre_approved_salary_advance,status,effective_period,updated_at,0 AS internal_profile
 FROM sme_employees
 UNION ALL
 SELECT i.id,c.sme_id,i.staff_no,i.full_name,i.national_id,c.phone,i.payout_channel,i.payout_account,i.bank_name,
   NULL,0,i.status,NULL,a.activated_at,1
 FROM verified_staff_contacts c JOIN internal_staff i ON i.id=c.staff_id
 JOIN staff_portal_access a ON a.user_id=c.user_id;

CREATE TABLE IF NOT EXISTS internal_salary_advances (
  id TEXT PRIMARY KEY,
  advance_no TEXT UNIQUE NOT NULL,
  staff_id TEXT NOT NULL REFERENCES internal_staff(id),
  staff_name TEXT NOT NULL,
  net_salary_snapshot_cents INTEGER NOT NULL,
  one_third_limit_cents INTEGER NOT NULL,
  requested_amount_cents INTEGER NOT NULL,
  fee_cents INTEGER NOT NULL DEFAULT 0,
  net_payout_cents INTEGER NOT NULL,
  payout_channel TEXT NOT NULL DEFAULT 'BANK',
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'DISBURSED' CHECK (status IN ('PENDING','APPROVED','DISBURSED','DEDUCTED_IN_PAYROLL','REJECTED')),
  payroll_run_id TEXT,
  approved_by TEXT,
  requested_at TEXT NOT NULL,
  settled_at TEXT
);

CREATE TABLE IF NOT EXISTS internal_payroll_runs (
  id TEXT PRIMARY KEY,
  run_no TEXT UNIQUE NOT NULL,
  period_label TEXT NOT NULL,
  staff_count INTEGER NOT NULL,
  total_gross_cents INTEGER NOT NULL,
  total_paye_cents INTEGER NOT NULL DEFAULT 0,
  total_nssf_cents INTEGER NOT NULL DEFAULT 0,
  total_shif_cents INTEGER NOT NULL DEFAULT 0,
  total_ahl_cents INTEGER NOT NULL DEFAULT 0,
  total_statutory_cents INTEGER NOT NULL,
  total_advance_deduction_cents INTEGER NOT NULL,
  total_net_payout_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'PAID',
  run_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS internal_payroll_lines (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES internal_payroll_runs(id),
  period_label TEXT NOT NULL,
  staff_id TEXT NOT NULL REFERENCES internal_staff(id),
  staff_no TEXT NOT NULL,
  full_name TEXT NOT NULL,
  department TEXT NOT NULL,
  job_title TEXT NOT NULL,
  kra_pin TEXT,
  payout_channel TEXT NOT NULL,
  payout_account TEXT,
  bank_name TEXT,
  gross_salary_cents INTEGER NOT NULL,
  nssf_cents INTEGER NOT NULL,
  shif_cents INTEGER NOT NULL,
  ahl_cents INTEGER NOT NULL,
  paye_cents INTEGER NOT NULL,
  statutory_deductions_cents INTEGER NOT NULL,
  advance_deduction_cents INTEGER NOT NULL DEFAULT 0,
  net_payout_cents INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS internal_statutory_remittances (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES internal_payroll_runs(id),
  period_label TEXT NOT NULL,
  authority TEXT NOT NULL CHECK (authority IN ('KRA_PAYE','NSSF','SHA_SHIF','KRA_AHL')),
  due_date TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PAID')),
  reference_no TEXT,
  paid_by TEXT,
  paid_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS config_register (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  category TEXT NOT NULL,
  description TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  owner TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS sales_default_changed AFTER UPDATE OF value ON config_register
WHEN NEW.key='AFF_YEAR1_DEFAULT_PCT' AND CAST(NEW.value AS REAL) BETWEEN 0.25 AND 1
BEGIN
  UPDATE affiliates SET commission_rate_bps=CAST(ROUND(100*CAST(NEW.value AS REAL)) AS INTEGER)
  WHERE id IN (SELECT affiliate_id FROM sales_profiles WHERE follow_default=1)
    AND status<>'TERMINATED';
END;
CREATE TRIGGER IF NOT EXISTS sales_custom_changed AFTER UPDATE OF commission_rate_bps ON affiliates
WHEN NEW.commission_rate_bps<>CAST(ROUND(100*CAST((SELECT value FROM config_register WHERE key='AFF_YEAR1_DEFAULT_PCT') AS REAL)) AS INTEGER)
BEGIN
  UPDATE sales_profiles SET follow_default=0 WHERE affiliate_id=NEW.id AND follow_default=1;
END;

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  correlation_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  portal TEXT NOT NULL,
  sme_id TEXT,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  reason TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  target_portal TEXT NOT NULL,
  target_user_id TEXT,
  target_sme_id TEXT,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'INFO' CHECK (severity IN ('INFO','SUCCESS','WARNING','ALERT')),
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- 12. Role-Based Access Control, Widgets, Overrides & Login Activity Governance
CREATE TABLE IF NOT EXISTS system_roles (
  id TEXT PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  code TEXT UNIQUE NOT NULL,
  description TEXT,
  is_system INTEGER NOT NULL DEFAULT 0,
  can_add INTEGER NOT NULL DEFAULT 0,
  can_edit INTEGER NOT NULL DEFAULT 0,
  can_del INTEGER NOT NULL DEFAULT 0,
  can_approve INTEGER NOT NULL DEFAULT 0,
  can_import INTEGER NOT NULL DEFAULT 0,
  can_activate INTEGER NOT NULL DEFAULT 0,
  can_deactivate INTEGER NOT NULL DEFAULT 0,
  can_publish INTEGER NOT NULL DEFAULT 0,
  can_pay INTEGER NOT NULL DEFAULT 0,
  can_resolve INTEGER NOT NULL DEFAULT 0,
  can_view INTEGER NOT NULL DEFAULT 1,
  can_cancel INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS role_permissions (
  id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES system_roles(id) ON DELETE CASCADE,
  user_id TEXT,
  module_key TEXT NOT NULL,
  submodule_id TEXT NOT NULL,
  allowed INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS role_widgets (
  id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES system_roles(id) ON DELETE CASCADE,
  widget_key TEXT NOT NULL,
  category TEXT NOT NULL,
  allowed INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_overrides (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('AFFILIATE','SME')),
  entity_id TEXT NOT NULL,
  entity_name TEXT NOT NULL,
  rule_key TEXT NOT NULL,
  override_value TEXT NOT NULL,
  notes TEXT,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS login_activity_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL,
  role_name TEXT NOT NULL,
  portal TEXT NOT NULL,
  action TEXT NOT NULL,
  details TEXT NOT NULL,
  device TEXT,
  ip_address TEXT,
  status TEXT NOT NULL DEFAULT 'SUCCESS' CHECK (status IN ('SUCCESS','FAILED','BLOCKED')),
  created_at TEXT NOT NULL
);

-- 13. Governed Report Snapshots & Recurring Board/CBK Schedules
CREATE TABLE IF NOT EXISTS generated_reports (
  id TEXT PRIMARY KEY,
  report_no TEXT UNIQUE NOT NULL,
  report_key TEXT NOT NULL,
  title TEXT NOT NULL,
  as_of_date TEXT NOT NULL,
  filters_json TEXT,
  columns_json TEXT,
  row_count INTEGER NOT NULL DEFAULT 0,
  control_total_cents INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT,
  rows_snapshot_json TEXT,
  generated_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS report_schedules (
  id TEXT PRIMARY KEY,
  schedule_no TEXT UNIQUE NOT NULL,
  report_key TEXT NOT NULL,
  title TEXT NOT NULL,
  cadence TEXT NOT NULL CHECK (cadence IN ('DAILY_EOD','WEEKLY_MON','MONTHLY_1ST','MONTHLY_9TH_STATUTORY')),
  format TEXT NOT NULL CHECK (format IN ('PDF_PACK','CSV','JSON')),
  recipients TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PAUSED')),
  last_run_at TEXT,
  next_due_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 14. Client Autonomous AI Credit Scoring & Automated Paybill Split Payments
CREATE TABLE IF NOT EXISTS client_ai_scoring_docs (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('CLIENT','SME')),
  owner_id TEXT NOT NULL,
  doc_category TEXT NOT NULL,
  policy_pillar TEXT NOT NULL,
  title TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_size_bytes INTEGER NOT NULL DEFAULT 0,
  sha256_hash TEXT NOT NULL,
  coverage_months INTEGER NOT NULL DEFAULT 0,
  extracted_json TEXT,
  ai_status TEXT NOT NULL DEFAULT 'PARSED',
  uploaded_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scoring_pdf_sources (
  document_id TEXT PRIMARY KEY REFERENCES client_ai_scoring_docs(id) ON DELETE CASCADE,
  content BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS client_ai_scoring_runs (
  id TEXT PRIMARY KEY,
  assessment_no TEXT UNIQUE NOT NULL,
  owner_type TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  policy_score INTEGER,
  assessed_points INTEGER NOT NULL,
  assessed_max INTEGER NOT NULL,
  is_provisional INTEGER NOT NULL DEFAULT 0,
  risk_grade TEXT NOT NULL,
  score_band TEXT NOT NULL,
  data_confidence INTEGER NOT NULL,
  decision_status TEXT NOT NULL,
  qualifying_limit_cents INTEGER NOT NULL,
  arr_70_cap_cents INTEGER NOT NULL,
  dscr_cap_cents INTEGER NOT NULL,
  recommended_tenor_days INTEGER NOT NULL,
  estimated_monthly_cents INTEGER NOT NULL,
  estimated_daily_split_cents INTEGER NOT NULL,
  ai_engine_mode TEXT NOT NULL,
  ai_narrative TEXT NOT NULL,
  pillars_json TEXT NOT NULL,
  timing_json TEXT NOT NULL,
  reason_codes_json TEXT NOT NULL,
  documents_used_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS split_payment_mandates (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  facility_id TEXT,
  company_paybill_no TEXT NOT NULL,
  company_account_name TEXT NOT NULL,
  ritch_paybill_no TEXT NOT NULL DEFAULT '4092811',
  ritch_whitelisted INTEGER NOT NULL DEFAULT 0,
  daraja_consumer_key TEXT,
  daraja_consumer_secret TEXT,
  daraja_passkey TEXT,
  daraja_initiator_name TEXT,
  webhook_url TEXT,
  monthly_instalment_cents INTEGER NOT NULL DEFAULT 0,
  billing_cycle_days INTEGER NOT NULL DEFAULT 30,
  daily_target_cents INTEGER NOT NULL DEFAULT 0,
  mpesa_charge_cents INTEGER NOT NULL DEFAULT 10500,
  sweep_cutoff_eat TEXT NOT NULL DEFAULT '23:00',
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','ACTIVE','PAUSED')),
  last_tested_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner_type, owner_id)
);

CREATE TABLE IF NOT EXISTS split_payment_daily_cycles (
  id TEXT PRIMARY KEY,
  mandate_id TEXT NOT NULL REFERENCES split_payment_mandates(id),
  cycle_date TEXT NOT NULL,
  daily_target_cents INTEGER NOT NULL,
  carry_forward_in_cents INTEGER NOT NULL DEFAULT 0,
  total_required_cents INTEGER NOT NULL,
  mpesa_charge_cents INTEGER NOT NULL,
  gross_inflows_cents INTEGER NOT NULL DEFAULT 0,
  available_paybill_balance_cents INTEGER NOT NULL DEFAULT 0,
  deducted_principal_cents INTEGER NOT NULL DEFAULT 0,
  deducted_mpesa_fee_cents INTEGER NOT NULL DEFAULT 0,
  untouched_sme_funds_cents INTEGER NOT NULL DEFAULT 0,
  carry_forward_out_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'LISTENING' CHECK (status IN ('LISTENING','SATISFIED','PARTIAL_SWEEP_11PM','MISSED_11PM')),
  swept_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(mandate_id, cycle_date)
);

CREATE TABLE IF NOT EXISTS split_payment_events (
  id TEXT PRIMARY KEY,
  mandate_id TEXT NOT NULL REFERENCES split_payment_mandates(id),
  cycle_date TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('INFLOW_RECEIVED','AUTO_DEDUCTED','EXCESS_UNTOUCHED','SWEEP_11PM_PARTIAL','SWEEP_11PM_ZERO','CARRY_FORWARD_POSTED','API_CONNECTED')),
  amount_cents INTEGER NOT NULL DEFAULT 0,
  fee_cents INTEGER NOT NULL DEFAULT 0,
  provider_ref TEXT,
  narration TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 15. M-Pesa STK Push Requests (Client Portal & Employer Portal)
CREATE TABLE IF NOT EXISTS mpesa_stk_requests (
  id TEXT PRIMARY KEY,
  checkout_request_id TEXT UNIQUE NOT NULL,
  merchant_request_id TEXT NOT NULL,
  portal TEXT NOT NULL CHECK (portal IN ('CLIENT','SME','ADMIN')),
  payment_purpose TEXT NOT NULL CHECK (payment_purpose IN ('FACILITY_REPAYMENT','SA_REMITTANCE')),
  obligor_type TEXT NOT NULL,
  obligor_id TEXT NOT NULL,
  obligor_name TEXT NOT NULL,
  facility_id TEXT,
  drawdown_id TEXT,
  advance_ids_json TEXT,
  phone_msisdn TEXT NOT NULL,
  account_reference TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  daraja_mode TEXT NOT NULL CHECK (daraja_mode IN ('LIVE_DARAJA','SANDBOX_SIMULATED')),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','COMPLETED','FAILED','CANCELLED','EXPIRED')),
  result_code INTEGER,
  result_desc TEXT,
  mpesa_receipt_no TEXT,
  receipt_id TEXT,
  settlement_summary_json TEXT,
  initiated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

-- 16. M-Pesa B2C Disbursements (BusinessPayment / SalaryPayment)
CREATE TABLE IF NOT EXISTS mpesa_b2c_transactions (
  id TEXT PRIMARY KEY,
  conversation_id TEXT UNIQUE NOT NULL,
  originator_conversation_id TEXT NOT NULL,
  command_id TEXT NOT NULL CHECK (command_id IN ('BusinessPayment','SalaryPayment','PromotionPayment')),
  phone_msisdn TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'DIRECT_DISBURSEMENT',
  source_id TEXT,
  instruction_id TEXT,
  remarks TEXT,
  occasion TEXT,
  daraja_mode TEXT NOT NULL CHECK (daraja_mode IN ('LIVE_DARAJA','SANDBOX_SIMULATED')),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','COMPLETED','FAILED','TIMEOUT')),
  result_code INTEGER,
  result_desc TEXT,
  mpesa_receipt_no TEXT,
  recipient_name TEXT,
  utility_balance_cents INTEGER,
  working_balance_cents INTEGER,
  initiated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_mpesa_b2c_instruction ON mpesa_b2c_transactions(instruction_id);

-- 17. M-Pesa C2B Paybill Transactions & Pull/Verified Recoveries
CREATE TABLE IF NOT EXISTS mpesa_c2b_transactions (
  id TEXT PRIMARY KEY,
  trans_id TEXT UNIQUE NOT NULL,
  trans_type TEXT NOT NULL DEFAULT 'Pay Bill',
  trans_time TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  business_short_code TEXT NOT NULL,
  bill_ref_number TEXT NOT NULL,
  invoice_number TEXT,
  org_account_balance TEXT,
  msisdn TEXT NOT NULL,
  payer_name TEXT,
  source_channel TEXT NOT NULL CHECK (source_channel IN ('C2B_CALLBACK','PULL_API','TX_STATUS_VERIFY','SANDBOX_SIMULATED')),
  allocation_status TEXT NOT NULL DEFAULT 'SUSPENSE' CHECK (allocation_status IN ('ALLOCATED','SUSPENSE','UNMATCHED')),
  matched_facility_id TEXT,
  receipt_id TEXT,
  reconciliation_id TEXT,
  raw_payload_json TEXT,
  created_at TEXT NOT NULL
);

-- Every Paybill notification that reached the site, including refused and failed ones
CREATE TABLE IF NOT EXISTS mpesa_notifications (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reason TEXT,
  trans_id TEXT,
  amount_cents INTEGER,
  account_ref TEXT,
  created_at TEXT NOT NULL
);

-- 18. M-Pesa Pull API & Transaction Status Verification Logs
CREATE TABLE IF NOT EXISTS mpesa_pull_logs (
  id TEXT PRIMARY KEY,
  pull_type TEXT NOT NULL CHECK (pull_type IN ('PULL_REGISTER','PULL_QUERY','TX_STATUS_QUERY')),
  start_date TEXT,
  end_date TEXT,
  query_ref TEXT,
  transactions_found INTEGER NOT NULL DEFAULT 0,
  newly_recorded INTEGER NOT NULL DEFAULT 0,
  already_recorded INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  response_json TEXT,
  initiated_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

export const APPLICATION_SOURCE_TRIGGER = `DROP TRIGGER IF EXISTS capture_application_submission_sources;
CREATE TRIGGER capture_application_submission_sources
AFTER INSERT ON credit_applications
BEGIN
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM products WHERE family = NEW.product_family AND (NEW.product_id IS NULL OR id = NEW.product_id))
    THEN RAISE(ABORT, 'Missing application product') END;
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM smes WHERE NEW.borrower_type='SME' AND id=NEW.borrower_id)
    AND NOT EXISTS (SELECT 1 FROM individual_customers WHERE NEW.borrower_type='INDIVIDUAL' AND id=NEW.borrower_id)
    THEN RAISE(ABORT, 'Missing application borrower') END;
  INSERT INTO application_submission_sources
  SELECT NEW.id, NEW.borrower_type, NEW.borrower_id, p.id, p.version, p.interest_rate_bps, p.interest_period,
    p.fee_bps, p.access_fee_bps, p.maintenance_fee_bps,
    (SELECT json_group_array(json_object('id',id,'version',version,'status',status)) FROM documents
      WHERE subject_type=NEW.borrower_type AND subject_id=NEW.borrower_id),
    (SELECT json_group_array(json_object('id',id,'reference',reference_no,'status',result_status)) FROM verification_checks
      WHERE subject_type=NEW.borrower_type AND subject_id=NEW.borrower_id)
  FROM products p WHERE p.family=NEW.product_family AND (NEW.product_id IS NULL OR p.id=NEW.product_id)
    ORDER BY p.is_default DESC, p.version DESC, p.id LIMIT 1;
  UPDATE credit_applications SET product_id=(SELECT product_id FROM application_submission_sources WHERE application_id=NEW.id)
    WHERE id=NEW.id AND product_id IS NULL;
END;`;
