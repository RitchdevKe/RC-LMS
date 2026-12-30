import { internalTerms } from '../domain/internalTerms.js';
import { percentOfCents } from '../domain/money.js';
import { OPEN_LOAN_DEMAND } from '../domain/loanDemand.js';
import { ALLOWED_SME_ROLES, TEAM_SELECT } from '../domain/employerOrganisation.js';
import { approvalControl, gateDecision } from '../domain/approvalControls.js';
import { SUPPORT_CASE_SELECT, SUPPORT_MESSAGE_SELECT } from '../domain/supportEvidence.js';
import { findOutboundEvidence, matchOutboundEvidence, reconResolveError } from '../domain/outboundEvidence.js';
import { facilityAgeing } from '../domain/facilityAgeing.js';
import { createHash } from 'node:crypto';
import { queueProgress } from '../middleware/approvalAccess.js';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { allowsDemoData, getDb, newId, runInTx } from '../db/index.js';
import { requireAuth, requireCapability, requirePortal, requireSubmodule } from '../middleware/auth.js';
import { addCalendarDaysISO, formatKes, kesToCents, nowNairobiISO, todayNairobiISO, validateKenyanPhone } from '../domain/money.js';
import { ensureChartOfAccounts, getTrialBalance, postJournal } from '../domain/ledgerEngine.js';
import { calculateKenyaPayroll } from '../domain/kenyaPayroll.js';
import { hashPassword } from '../db/seed.js';
import { PASSWORD_RULE, passwordPolicyError } from '../domain/passwords.js';
import { FEATURES, FEATURE_BY_KEY } from '../domain/features.js';
import { COMPANY_PF_PREFIX, COMPANY_PF_RULE, COMPANY_FEE_PREFIX, COMPANY_FEE_RULE, companyFeeError, companyFeePct } from '../domain/advanceFee.js';
import { applicationTerms, isCompanyLoan, loanTermError, loanTermForKey, repriceOpenLoans } from '../domain/loanTerms.js';
import { familyProduct } from '../domain/products.js';
import { ALL_ADMIN_SUBMODULES, ALL_WIDGET_DEFS, capabilityIn, hasCapability, isSubmoduleAllowed, resolveRoleIdForCode } from '../domain/rbac.js';
import { fetchTililBalance, resolveTililConfig, sendTililSmsBatch } from '../domain/tililSms.js';

export const operationsRouter = Router();
operationsRouter.use(requireAuth);
// Work-item text is shown to every officer and kept in the audit trail, so keep it a sensible size.
operationsRouter.use('/work-items', (req, res, next) => {
  if (req.method === 'GET') return next();
  const limits: Record<string, number> = { title: 200, description: 4000, comment: 2000, resolutionNotes: 2000, body: 4000, assignedTo: 120, assignedRole: 60 };
  const b = (req.body || {}) as Record<string, unknown>;
  for (const [key, max] of Object.entries(limits)) {
    const v = b[key];
    if (v !== undefined && v !== null && (typeof v !== 'string' || v.length > max)) {
      return void res.status(400).json({ error: `${key} must be text of up to ${max} characters.` });
    }
  }
  next();
});

function navTargetFor(queueType: string, entityType: string): string {
  const q = (queueType || '').toUpperCase();
  const e = (entityType || '').toUpperCase();
  if (q.includes('CREDIT') || e === 'CREDIT_APPLICATION') return 'credit:decisions';
  if (q.includes('CHEQUE') || e === 'PAYMENT_RECEIPT') return 'payments:inbound';
  if (q.includes('RECONCILIATION') || e === 'RECONCILIATION') return 'payments:reconciliations';
  if (q.includes('EMPLOYER_COLLECTIONS') || e === 'SALARY_ADVANCE') return 'collections:employer-followups';
  if (q.includes('COLLECTIONS') || e === 'FACILITY') return 'collections:arrears';
  if (q.includes('PAYROLL') || e === 'PAYROLL_BATCH') return 'payroll:batches';
  if (q.includes('KYC') || q.includes('COMPLIANCE') || e === 'DOCUMENT') return 'kyc:documents';
  if (q.includes('AFFILIATE') || e === 'REFERRAL') return 'affiliates:referrals';
  if (q.includes('COLLATERAL') || e === 'ASSET') return 'assets:registry';
  return 'operations:queues';
}

function computeSlaMeta(slaDueAt: string | null | undefined, status: string): {
  sla_state: 'RESOLVED' | 'BREACHED' | 'DUE_SOON' | 'ON_TRACK' | 'NONE';
  hours_remaining: number | null;
} {
  if (status === 'RESOLVED') return { sla_state: 'RESOLVED', hours_remaining: null };
  if (!slaDueAt) return { sla_state: 'NONE', hours_remaining: null };
  const diffMs = new Date(slaDueAt).getTime() - Date.now();
  if (Number.isNaN(diffMs)) return { sla_state: 'NONE', hours_remaining: null };
  const hours = Math.round((diffMs / 3600_000) * 10) / 10;
  if (diffMs < 0) return { sla_state: 'BREACHED', hours_remaining: hours };
  if (diffMs <= 24 * 3600_000) return { sla_state: 'DUE_SOON', hours_remaining: hours };
  return { sla_state: 'ON_TRACK', hours_remaining: hours };
}

export const EOD_CHECKLIST = [
  "Verified KCB Bank & M-Pesa B2C settlement float balances against provider statements",
  "Confirmed all External Payroll batches enforce the 30d / 24th / before-next-payroll maturity rule",
  "Triaged pending clearing cheques (GL 1030 / 2200) and unmatched Paybill suspense lines",
  "Reviewed Collections PAR 30+ escalations, active PTPs, and CBK Reg 40 dispute holds",
  "Confirmed zero unreviewed critical SLA breaches or maker-checker exceptions"
];

function evaluateLiveControls(db: ReturnType<typeof getDb>) {
  ensureChartOfAccounts(db);
  const today = todayNairobiISO();
  const dayOfMonth = Number(today.slice(8, 10));

  // 1. General Ledger Trial Balance integrity
  const tb = getTrialBalance(db);
  const glCheck = {
    key: 'GL_BALANCE',
    category: 'ACCOUNTING',
    label: 'General Ledger Trial Balance (DR = CR)',
    status: tb.isBalanced ? 'PASS' : 'ACTION_REQUIRED',
    metric: tb.isBalanced ? `Balanced (${formatKes(tb.totalDebitsCents)})` : 'OUT OF BALANCE',
    detail: tb.isBalanced
      ? `Total Debits equal Total Credits across ${tb.accounts.length} GL control accounts.`
      : `Debit/Credit mismatch detected (${formatKes(tb.totalDebitsCents)} vs ${formatKes(tb.totalCreditsCents)}).`,
    navTarget: 'accounting:trial-balance',
  };

  // 2. Salary Advance 15th–20th Window Policy
  const cfgStart = (db.prepare(`SELECT value FROM config_register WHERE key = 'SA_WINDOW_START_DAY'`).get() as { value?: string } | undefined)?.value;
  const cfgEnd = (db.prepare(`SELECT value FROM config_register WHERE key = 'SA_WINDOW_END_DAY'`).get() as { value?: string } | undefined)?.value;
  const startDay = Number(cfgStart || 15);
  const endDay = Number(cfgEnd || 20);
  const inWindow = dayOfMonth >= startDay && dayOfMonth <= endDay;
  const openSaCount = (
    db.prepare(`SELECT COUNT(*) AS cnt FROM salary_advances WHERE status IN ('DISBURSED','EMPLOYER_OVERDUE')`).get() as { cnt: number }
  ).cnt;
  const saWindowCheck = {
    key: 'SA_WINDOW',
    category: 'SALARY_ADVANCE',
    label: `Salary Advance Request Window (${startDay}th–${endDay}th Nairobi)`,
    status: 'PASS',
    metric: inWindow ? `OPEN (Day ${dayOfMonth})` : `CLOSED (Day ${dayOfMonth})`,
    detail: `${openSaCount} open employer-backed salary advance(s) currently active; net pay bands and approved limits apply.`,
    navTarget: 'loans:salary-advance',
  };

  // 3. Uncleared Cheques Suspense Control (GL 1030 / 2200)
  const pendingCheques = db
    .prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(amount_cents), 0) AS total FROM payment_receipts WHERE clearing_status = 'PENDING_CLEARING'`)
    .get() as { cnt: number; total: number };
  const chequeCheck = {
    key: 'CHEQUE_SUSPENSE',
    category: 'TREASURY',
    label: 'Uncleared Cheque Suspense Control (GL 1030 / 2200)',
    status: pendingCheques.cnt === 0 ? 'PASS' : 'WARN',
    metric: `${pendingCheques.cnt} pending (${formatKes(pendingCheques.total)})`,
    detail:
      pendingCheques.cnt === 0
        ? 'No cheques awaiting clearing confirmation in suspense.'
        : `${pendingCheques.cnt} cheque(s) held in GL 2200 suspense; confirm clearing before releasing facility limits (PF-06).`,
    navTarget: 'payments:inbound',
  };

  // 4. Payroll Overdraft Maturity Cut-Offs (24th / Before-Next-Payroll Rule)
  const activeDrawdowns = db
    .prepare(`SELECT d.* FROM facility_drawdowns d JOIN facilities f ON f.id = d.facility_id WHERE f.product_family = 'PAYROLL_FINANCING' AND d.outstanding_cents > 0 AND d.status IN ('ACTIVE','PARTIALLY_PAID','OVERDUE')`)
    .all() as any[];
  const todayMs = new Date(`${today}T00:00:00Z`).getTime();
  const dueSoonDrawdowns = activeDrawdowns.filter((d) => {
    const dueMs = new Date(`${d.effective_due_date}T00:00:00Z`).getTime();
    return d.status !== 'OVERDUE' && dueMs >= todayMs && (dueMs - todayMs) / 86400_000 <= 7;
  });
  const overdueDrawdowns = activeDrawdowns.filter((d) => d.status === 'OVERDUE' || d.effective_due_date < today);
  const payrollMatCheck = {
    key: 'PAYROLL_MATURITY',
    category: 'EXTERNAL_PAYROLL',
    label: 'Payroll Overdraft Maturity Guard (30d / 24th / Next Payroll)',
    status: overdueDrawdowns.length > 0 ? 'ACTION_REQUIRED' : dueSoonDrawdowns.length > 0 ? 'WARN' : 'PASS',
    metric: `${dueSoonDrawdowns.length} due <=7d · ${overdueDrawdowns.length} overdue`,
    detail:
      activeDrawdowns.length === 0
        ? 'No open payroll overdraft drawdowns.'
        : `${activeDrawdowns.length} active drawdown(s) monitored; manual employer settlement required (no auto-debit).`,
    navTarget: 'payroll:maturity',
  };

  // 5. Unreconciled Bank / M-Pesa Suspense
  const unmatchedRec = db
    .prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(CASE WHEN match_status='VARIANCE' THEN ABS(variance_cents) ELSE amount_cents END), 0) AS total FROM reconciliation_entries WHERE match_status IN ('UNMATCHED','VARIANCE')`)
    .get() as { cnt: number; total: number };
  const reconCheck = {
    key: 'RECON_SUSPENSE',
    category: 'RECONCILIATIONS',
    label: 'Bank & M-Pesa Paybill Reconciliation Suspense',
    status: unmatchedRec.cnt === 0 ? 'PASS' : unmatchedRec.cnt > 2 ? 'ACTION_REQUIRED' : 'WARN',
    metric: `${unmatchedRec.cnt} open (${formatKes(unmatchedRec.total)})`,
    detail:
      unmatchedRec.cnt === 0
        ? 'All bank EFT, M-Pesa Paybill, and cheque statement lines are matched.'
        : `${unmatchedRec.cnt} statement line(s) require matching or variance resolution in Payments > Reconciliations.`,
    navTarget: 'payments:reconciliations',
  };

  // 6. IFRS-9 / CBK Provision Coverage (GL 1290 vs Recommended)
  const ageFacility = facilityAgeing(db);
  const openFacilities = db.prepare(`SELECT id, status, facility_no, next_due_date, maturity_date, days_past_due, outstanding_principal_cents
    FROM facilities WHERE status IN ('ACTIVE','OVERDUE','RESTRUCTURED')`).all() as Array<Parameters<typeof ageFacility>[0]>;
  const recommendedProv = openFacilities.reduce((total, facility) => total + ageFacility(facility).recommendedProvisionCents, 0);
  const bookedProv = tb.accounts.find((a) => a.code === '1290')?.net_balance_cents ?? 0;
  const provGap = Math.max(0, recommendedProv - bookedProv);
  const provisionCheck = {
    key: 'IFRS9_PROVISION',
    category: 'COLLECTIONS',
    label: 'IFRS-9 / CBK Credit Loss Provision Coverage (GL 1290)',
    status: provGap === 0 ? 'PASS' : 'WARN',
    metric: `${formatKes(bookedProv)} / ${formatKes(recommendedProv)}`,
    detail:
      provGap === 0
        ? 'Booked GL 1290 credit loss allowance meets or exceeds CBK ageing guidelines.'
        : `Provision shortfall of ${formatKes(provGap)} against CBK PAR ageing benchmark; review in Collections > Legal Recovery.`,
    navTarget: 'collections:legal',
  };

  // 7. CBK Reg 40 Dispute Hold & Statutory CRB Notice Control
  const activeCases = db.prepare(`SELECT * FROM collection_cases`).all() as any[];
  const disputeHolds = activeCases.filter((c) => Number(c.crb_dispute_hold) === 1);
  const activeNotices = activeCases.filter((c) => c.stage === 'CRB_30DAY_NOTICE');
  const crbCheck = {
    key: 'CRB_COMPLIANCE',
    category: 'COMPLIANCE',
    label: 'CBK CRB Reg 40 Dispute Hold & 30-Day Statutory Notices',
    status: disputeHolds.length > 0 ? 'WARN' : 'PASS',
    metric: `${activeNotices.length} CRB notice(s) · ${disputeHolds.length} dispute hold(s)`,
    detail:
      disputeHolds.length > 0
        ? `${disputeHolds.length} facility case(s) under active CBK Reg 40 dispute hold (write-off & CRB listing blocked).`
        : 'All legal/CRB escalation stages compliant with Kenya CBK 30-day statutory notice protocol.',
    navTarget: 'collections:legal',
  };

  return [glCheck, saWindowCheck, chequeCheck, payrollMatCheck, reconCheck, provisionCheck, crbCheck];
}

function enrichWorkItems(db: ReturnType<typeof getDb>) {
  const rows = db
    .prepare(
      `SELECT * FROM work_items
       ORDER BY
         CASE status WHEN 'ESCALATED' THEN 0 WHEN 'OPEN' THEN 1 WHEN 'IN_PROGRESS' THEN 2 ELSE 3 END,
         CASE priority WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END,
         created_at DESC`
    )
    .all() as any[];

  const allNotes = db.prepare(`SELECT * FROM work_item_notes ORDER BY created_at DESC`).all() as any[];
  const notesByItem = new Map<string, any[]>();
  for (const n of allNotes) {
    const arr = notesByItem.get(n.work_item_id) || [];
    arr.push(n);
    notesByItem.set(n.work_item_id, arr);
  }

  return rows.map((w) => {
    const sla = computeSlaMeta(w.sla_due_at, w.status);
    return {
      ...w,
      ...sla,
      nav_target: navTargetFor(w.queue_type, w.entity_type),
      notes: notesByItem.get(w.id) || [],
    };
  });
}

operationsRouter.get(
  '/command-center',
  requirePortal('ADMIN'),
  requireSubmodule('operations:queues', 'operations:approvals', 'operations:exceptions', 'operations:controls'),
  requireCapability('canView'),
  (req, res) => {
  const db = getDb();
  const today = todayNairobiISO();
  const workItems = enrichWorkItems(db);

  // 1. Unified Maker-Checker Approvals across the platform
  const payrollBatches = db
    .prepare(
      `SELECT pb.*, s.trading_name AS sme_name, f.facility_no
       FROM payroll_batches pb
       JOIN smes s ON s.id = pb.sme_id
       JOIN facilities f ON f.id = pb.facility_id
       WHERE pb.status IN ('PREPARED','SME_APPROVED','RELEASE_PENDING')
       ORDER BY pb.created_at DESC`
    )
    .all() as any[];

  const pendingCheques = db
    .prepare(
      `SELECT r.*, f.facility_no, f.product_family
       FROM payment_receipts r
       JOIN facilities f ON f.id = r.facility_id
       WHERE r.clearing_status = 'PENDING_CLEARING'
       ORDER BY r.created_at DESC`
    )
    .all() as any[];

  const creditApplications = db
    .prepare(
      `SELECT id, application_no, product_family, product_subtype, borrower_name, requested_amount_cents,
              (SELECT interest_rate_bps FROM application_submission_sources src WHERE src.application_id=credit_applications.id) AS submission_interest_bps,
              tenor_days, tenor_months, repayment_day, structure, borrower_type, borrower_id, product_id, interest_rate_bps, fee_bps, access_fee_bps, maintenance_fee_bps, risk_score, risk_grade, affordability_status, assigned_officer, status, created_at
       FROM credit_applications
       WHERE status IN ('SUBMITTED','UNDERWRITING','CONDITIONALLY_APPROVED')
       ORDER BY created_at DESC`
    )
    .all().map((a: any) => (isCompanyLoan(a) ? { ...a, terms: applicationTerms(db, a) } : a)) as any[];

  const affiliateReferrals = db
    .prepare(
      `SELECT r.*, a.full_name AS affiliate_name, a.affiliate_code
       FROM affiliate_referrals r
       JOIN affiliates a ON a.id = r.affiliate_id
       WHERE r.attribution_status = 'PENDING'
       ORDER BY r.created_at DESC`
    )
    .all() as any[];

  const accruedCommissions = db
    .prepare(
      `SELECT c.*, a.full_name AS affiliate_name, a.affiliate_code, s.trading_name AS sme_name
       FROM commission_accruals c
       JOIN affiliates a ON a.id = c.affiliate_id
       LEFT JOIN smes s ON s.id = c.sme_id
       WHERE c.status = 'ACCRUED'
       ORDER BY c.created_at DESC`
    )
    .all() as any[];

  const pendingKycDocs = db
    .prepare(`SELECT d.*, 'KYC_DOC' AS doc_source, EXISTS(SELECT 1 FROM collateral_document_files f WHERE f.document_id=d.id) AS has_evidence_file FROM documents d WHERE d.status = 'PENDING' ORDER BY d.created_at DESC`)
    .all() as any[];

  const pendingRiskDocs = db
    .prepare(
      `SELECT d.*, ca.application_no, ca.borrower_name, 'RISK_DOC' AS doc_source
       FROM credit_score_documents d
       JOIN credit_applications ca ON ca.id = d.application_id
       WHERE d.review_status = 'PENDING_REVIEW'
       ORDER BY d.created_at DESC`
    )
    .all() as any[];

  const pendingDocuments = [...pendingKycDocs, ...pendingRiskDocs];

  // 2. Live Operational Exceptions & Expiry Watchlist
  const failedPayrollLines = db
    .prepare(
      `SELECT pl.*, pb.batch_no, pb.period_label, pb.status AS batch_status, s.trading_name AS sme_name
       FROM payroll_lines pl
       JOIN payroll_batches pb ON pb.id = pl.batch_id
       JOIN smes s ON s.id = pb.sme_id
       WHERE pl.payout_status IN ('FAILED','RETURNED')
       ORDER BY pl.id DESC`
    )
    .all() as any[];

  const failedInstructions = db
    .prepare(
      `SELECT pi.*, EXISTS(SELECT 1 FROM mpesa_b2c_transactions b WHERE b.instruction_id = pi.id) AS provider_managed FROM payment_instructions pi
       WHERE pi.direction = 'OUTBOUND' AND pi.status IN ('FAILED','RETURNED','UNKNOWN')
         AND NOT (pi.source_type = 'PAYROLL_LINE' AND EXISTS (
           SELECT 1 FROM payroll_lines pl WHERE pl.id = pi.source_id AND pl.payout_status IN ('FAILED','RETURNED','PAID')
         ))
       ORDER BY updated_at DESC`
    )
    .all() as any[];

  const reconciliationBreaks = db
    .prepare(
      `SELECT * FROM reconciliation_entries
       WHERE match_status IN ('UNMATCHED','VARIANCE')
       ORDER BY value_date DESC`
    )
    .all() as any[];

  const employerObligorAlerts = db
    .prepare(
      `SELECT sa.*, s.trading_name AS sme_name, e.status AS employee_status, ri.invoice_no AS recovery_invoice_no, ri.share_token AS recovery_token,
              MAX(0, sa.requested_amount_cents - COALESCE(ri.paid_amount_cents,0)) AS recovery_balance_cents
       FROM salary_advances sa
       LEFT JOIN invoices ri ON ri.id = (SELECT i.id FROM invoices i WHERE i.salary_advance_id = sa.id AND i.status <> 'VOID' ORDER BY i.created_at DESC, i.id DESC LIMIT 1)
       JOIN smes s ON s.id = sa.sme_id
       JOIN sme_employees e ON e.id = sa.employee_id
       WHERE (sa.employer_followup_flag = 1 OR sa.status = 'EMPLOYER_OVERDUE') AND sa.status IN ('DISBURSED','EMPLOYER_OVERDUE')
       ORDER BY sa.requested_at DESC`
    )
    .all() as any[];

  const in180Days = addCalendarDaysISO(today, 180);
  const collateralAlerts = db
    .prepare(
      `SELECT a.*, s.trading_name AS sme_name
       FROM assets_collateral a
       JOIN smes s ON s.id = a.sme_id
       WHERE a.status <> 'RELEASED' AND (a.pledgeable_legal_status != 'PLEDGEABLE_PERFECTED'
          OR (a.expiry_date IS NOT NULL AND a.expiry_date <= ?))
       ORDER BY a.expiry_date ASC`
    )
    .all(in180Days) as any[];

  const documentAlerts = db
    .prepare(
      `SELECT d.*
       FROM documents d
       WHERE d.status IN ('EXPIRED','REJECTED')
          OR (d.expiry_date IS NOT NULL AND d.expiry_date <= ?)
       ORDER BY d.expiry_date ASC`
    )
    .all(in180Days) as any[];

  const expiryWatchlist = [
    ...collateralAlerts.map((a) => ({
      id: a.id,
      kind: 'COLLATERAL',
      title: a.title,
      category: a.asset_category,
      counterparty: a.sme_name,
      identifier: a.identifier_or_serial,
      status: a.pledgeable_legal_status,
      expiry_date: a.expiry_date,
      valuation_cents: a.valuation_cents,
      nav_target: 'assets:registry',
    })),
    ...documentAlerts.map((d) => ({
      id: d.id,
      kind: 'DOCUMENT',
      title: d.title,
      category: d.doc_type,
      counterparty: `${d.subject_type}:${d.subject_id}`,
      identifier: d.file_name,
      status: d.status,
      expiry_date: d.expiry_date,
      valuation_cents: 0,
      nav_target: 'kyc:documents',
    })),
  ];

  // 3. Automated Live Controls & EOD Runbooks
  const controls = evaluateLiveControls(db);
  const runbookRuns = db
    .prepare(`SELECT * FROM ops_runbook_runs ORDER BY created_at DESC, id DESC`)
    .all()
    .map((r: any) => ({
      ...r,
      checks: (() => {
        try {
          return JSON.parse(r.checks_json || '[]');
        } catch {
          return [];
        }
      })(),
      manual_checklist: (() => {
        try {
          return JSON.parse(r.manual_checklist_json || '[]');
        } catch {
          return [];
        }
      })(),
    }));

  const staffDirectory = db
    .prepare(`SELECT id, full_name, role, email FROM users WHERE portal = 'ADMIN' AND status = 'ACTIVE' ORDER BY full_name`)
    .all();
  const smes = db.prepare(`SELECT id, trading_name FROM smes ORDER BY trading_name`).all();
  const facilities = db.prepare(`SELECT id, facility_no, obligor_name, product_family FROM facilities ORDER BY facility_no`).all();

  const pendingApprovalsCount =
    payrollBatches.length +
    pendingCheques.length +
    creditApplications.length +
    affiliateReferrals.length +
    accruedCommissions.length +
    pendingDocuments.length;

  const activeExceptionsCount =
    failedPayrollLines.length +
    failedInstructions.length +
    reconciliationBreaks.length +
    employerObligorAlerts.length +
    expiryWatchlist.length;

  const workloadMap = new Map<string, { officer: string; activeCount: number; breachedCount: number; escalatedCount: number }>();
  for (const w of workItems) {
    if (w.status === 'RESOLVED') continue;
    const key = String(w.assigned_to || 'Unassigned');
    const cur = workloadMap.get(key) || { officer: key, activeCount: 0, breachedCount: 0, escalatedCount: 0 };
    cur.activeCount += 1;
    if (w.sla_state === 'BREACHED') cur.breachedCount += 1;
    if (w.status === 'ESCALATED') cur.escalatedCount += 1;
    workloadMap.set(key, cur);
  }
  const officerWorkload = Array.from(workloadMap.values()).sort((a, b) => b.activeCount - a.activeCount || a.officer.localeCompare(b.officer));

  const sumField = (rows: any[], field: string) => rows.reduce((acc, r) => acc + Number(r[field] || 0), 0);
  const approvalsValueCents =
    sumField(payrollBatches, 'total_payout_cents') +
    sumField(pendingCheques, 'amount_cents') +
    sumField(creditApplications, 'requested_amount_cents') +
    sumField(accruedCommissions, 'commission_amount_cents');

  const exceptionsValueCents =
    sumField(failedPayrollLines, 'net_payout_cents') +
    sumField(failedInstructions, 'amount_cents') +
    sumField(reconciliationBreaks, 'amount_cents') +
    sumField(employerObligorAlerts, 'recovery_balance_cents');

  const recentCheckerDecisions = db
    .prepare(
      `SELECT id, correlation_id, actor_user_id, actor_role, action, entity_type, entity_id, reason, created_at
       FROM audit_events
       WHERE action IN (
         'PAYROLL_BATCH_DISBURSED','PAYROLL_BATCH_PARTIAL_RELEASE','PAYROLL_BATCH_RELEASED','PAYROLL_BATCH_SME_APPROVED',
         'CHEQUE_CLEARED','CHEQUE_RETURNED','CREDIT_DECISION_LOGGED','CREDIT_DECISION',
         'AFFILIATE_ATTRIBUTION_DECISION','REFERRAL_ATTRIBUTION_UPDATED',
         'COMMISSION_PAID','COMMISSION_STATUS_UPDATED',
         'KYC_DOCUMENT_VERIFIED','RISK_DOCUMENT_REVIEWED','RECON_BREAK_RESOLVED'
       )
       ORDER BY created_at DESC
       LIMIT 15`
    )
    .all();

  const summary = {
    openTasks: workItems.filter((w) => w.status === 'OPEN').length,
    inProgressTasks: workItems.filter((w) => w.status === 'IN_PROGRESS').length,
    escalatedTasks: workItems.filter((w) => w.status === 'ESCALATED').length,
    resolvedTasks: workItems.filter((w) => w.status === 'RESOLVED').length,
    slaBreached: workItems.filter((w) => w.sla_state === 'BREACHED').length,
    slaDueSoon: workItems.filter((w) => w.sla_state === 'DUE_SOON').length,
    pendingApprovalsCount,
    approvalsValueCents,
    activeExceptionsCount,
    exceptionsValueCents,
    controlsPassCount: controls.filter((c) => c.status === 'PASS').length,
    controlsTotalCount: controls.length,
    signedOffToday: runbookRuns.some((r) => r.run_date === today),
    todayDate: today,
  };

  const mayRead = (sub: string) => isSubmoduleAllowed(req.auth!.access, 'operations:' + sub);
  res.json({
    summary,
    workItems: mayRead('queues') ? workItems : [],
    officerWorkload: mayRead('queues') ? officerWorkload : [],
    approvalsValueCents,
    exceptionsValueCents,
    recentCheckerDecisions: mayRead('approvals') ? recentCheckerDecisions : [],
    approvalProgress:mayRead('approvals')?queueProgress({batch:payrollBatches,cheque:pendingCheques,credit:creditApplications,
      commission:accruedCommissions,referral:affiliateReferrals,kyc:pendingKycDocs,risk:pendingRiskDocs}):[],
    approvals: {
      payrollBatches: mayRead('approvals') ? payrollBatches : [],
      pendingCheques: mayRead('approvals') ? pendingCheques : [],
      creditApplications: mayRead('approvals') ? creditApplications : [],
      affiliateReferrals: mayRead('approvals') ? affiliateReferrals : [],
      accruedCommissions: mayRead('approvals') ? accruedCommissions : [],
      pendingDocuments: mayRead('approvals') ? pendingDocuments : [],
    },
    exceptions: {
      failedPayrollLines: mayRead('exceptions') ? failedPayrollLines : [],
      failedInstructions: mayRead('exceptions') ? failedInstructions : [],
      reconciliationBreaks: mayRead('exceptions') ? reconciliationBreaks : [],
      employerObligorAlerts: mayRead('exceptions') ? employerObligorAlerts : [],
      expiryWatchlist: mayRead('exceptions') ? expiryWatchlist : [],
    },
    controls: mayRead('controls') ? controls : [],
    runbookRuns: mayRead('controls') ? runbookRuns : [],
    eodChecklist: EOD_CHECKLIST,
    staffDirectory: mayRead('queues') ? staffDirectory : [],
    smes: mayRead('queues') || capabilityIn(req.auth!.access, 'canApprove', 'operations:approvals') ? smes : [],
    facilities: mayRead('queues') ? facilities : [],
  });
});

const OPS_QUEUE_TYPES = new Set([
  'CREDIT_APPROVAL',
  'CHEQUE_CLEARING',
  'COLLECTIONS_FOLLOWUP',
  'RECONCILIATION_EXCEPTION',
  'EMPLOYER_COLLECTIONS',
  'KYC_COMPLIANCE',
  'GENERAL_OPS',
]);
const OPS_PRIORITIES = new Set(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
const WORK_ITEM_STATUSES = new Set(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'ESCALATED']);
const WORK_NOTE_TYPES = new Set(['COMMENT', 'STATUS_CHANGE', 'ASSIGNMENT', 'ESCALATION', 'RESOLUTION']);

operationsRouter.get(
  '/work-items',
  requirePortal('ADMIN'),
  requireSubmodule('operations:queues'),
  requireCapability('canView'),
  (_req, res) => {
    const db = getDb();
    res.json({ workItems: enrichWorkItems(db) });
  }
);

operationsRouter.post(
  '/work-items',
  requirePortal('ADMIN'),
  requireSubmodule('operations:queues', 'operations:exceptions', 'operations:controls'),
  requireCapability('canAdd'),
  (req, res) => {
    const {
      queueType,
      title,
      description,
      entityType,
      entityId,
      priority,
      assignedRole,
      assignedTo,
      slaHours,
      slaDueAt,
    } = req.body as {
      queueType: string;
      title: string;
      description?: string;
      entityType?: string;
      entityId?: string;
      priority?: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
      assignedRole?: string;
      assignedTo?: string;
      slaHours?: number;
      slaDueAt?: string;
    };
    if (!title?.trim()) {
      res.status(400).json({ error: 'title is required' });
      return;
    }
    const cleanQueue = queueType ? String(queueType).trim() : 'GENERAL_OPS';
    if (!OPS_QUEUE_TYPES.has(cleanQueue)) {
      res.status(400).json({ error: `Invalid queueType: ${cleanQueue}` });
      return;
    }
    const cleanPriority = priority ? String(priority).trim() : 'MEDIUM';
    if (!OPS_PRIORITIES.has(cleanPriority)) {
      res.status(400).json({ error: `Invalid priority: ${cleanPriority}` });
      return;
    }
    if (slaHours !== undefined && slaHours !== null) {
      const hrs = Number(slaHours);
      if (!Number.isFinite(hrs) || hrs <= 0 || hrs > 8760) {
        res.status(400).json({ error: 'slaHours must be a positive number up to 8760' });
        return;
      }
    }
    if (slaDueAt !== undefined && slaDueAt !== null && slaDueAt !== '') {
      if (Number.isNaN(new Date(slaDueAt).getTime())) {
        res.status(400).json({ error: 'Invalid slaDueAt timestamp' });
        return;
      }
    }

    const db = getDb();
    const now = nowNairobiISO();
    const id = newId('wrk');
    const sourceType = entityType || 'GENERAL';
    const sourceId = sourceType === 'GENERAL' && (!entityId || entityId === 'N/A') ? id : entityId;
    const sourceTables: Record<string, string> = {
      SME: 'smes', FACILITY: 'facilities', RECONCILIATION: 'reconciliation_entries', SALARY_ADVANCE: 'salary_advances',
      ASSET: 'assets_collateral', DOCUMENT: 'documents', CREDIT_APPLICATION: 'credit_applications', PAYMENT_RECEIPT: 'payment_receipts',
      PAYROLL_BATCH: 'payroll_batches', REFERRAL: 'affiliate_referrals',
    };
    if (sourceType !== 'GENERAL') {
      const table = Object.hasOwn(sourceTables, sourceType) ? sourceTables[sourceType] : null;
      const exists = sourceType === 'CONTROL_CHECK'
        ? evaluateLiveControls(db).some((check) => check.key === sourceId)
        : table && sourceId && db.prepare('SELECT 1 FROM ' + table + ' WHERE id = ?').get(sourceId);
      if (!exists) return void res.status(400).json({ error: 'Select an existing linked record for this task.' });
    }
    if (assignedTo && !db.prepare("SELECT 1 FROM users WHERE portal = 'ADMIN' AND status = 'ACTIVE' AND full_name = ?").get(assignedTo)) {
      return void res.status(400).json({ error: 'Select an active officer.' });
    }
    const computedSla =
      slaDueAt ||
      (slaHours && Number(slaHours) > 0
        ? new Date(Date.now() + Number(slaHours) * 3600_000).toISOString()
        : new Date(Date.now() + 24 * 3600_000).toISOString());

    const inserted = runInTx(db, () => {
      if (req.body.singleOpenSourceTask === true && entityType && entityId && entityId !== 'N/A') {
        const existing = db.prepare("SELECT id FROM work_items WHERE queue_type = ? AND entity_type = ? AND entity_id = ? AND status <> 'RESOLVED' LIMIT 1").get(cleanQueue, entityType, entityId);
        if (existing) return false;
      }
      db.prepare(
        `INSERT INTO work_items (
          id, queue_type, title, description, entity_type, entity_id, priority,
          assigned_role, assigned_to, sla_due_at, status, updated_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`
      ).run(
        id,
        cleanQueue,
        title.trim(),
        description?.trim() || null,
        sourceType,
        sourceId || id,
        cleanPriority,
        assignedRole || 'OPERATIONS',
        assignedTo || null,
        computedSla,
        now,
        now
      );

      db.prepare(
        `INSERT INTO work_item_notes (id, work_item_id, author_name, author_role, note_type, body, created_at)
         VALUES (?, ?, ?, ?, 'STATUS_CHANGE', ?, ?)`
      ).run(
        newId('wn'),
        id,
        req.auth!.fullName,
        req.auth!.role,
        `Work item created in ${cleanQueue} queue with priority ${cleanPriority}.`,
        now
      );

      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'WORK_ITEM_CREATED', 'WORK_ITEM', ?, ?, ?, ?)`
      ).run(
        newId('aud'),
        id,
        req.auth!.userId,
        req.auth!.role,
        id,
        JSON.stringify({ queueType: cleanQueue, title: title.trim(), priority: cleanPriority, assignedTo: assignedTo || null, sourceType, sourceId, slaDueAt: computedSla }),
        description?.trim() || 'Manual operational task created',
        now
      );
      return true;
    });
    if (!inserted) return void res.status(409).json({ error: 'An open task already exists for this source.' });

    const created = enrichWorkItems(db).find((w) => w.id === id);
    res.status(201).json({ workItem: created });
  }
);

operationsRouter.patch(
  '/work-items/:id',
  requirePortal('ADMIN'),
  requireSubmodule('operations:queues'),
  requireCapability('canEdit'),
  (req, res) => {
    const itemId = String(req.params.id);
    const { status, priority, assignedTo, assignedRole, slaDueAt, extendSlaHours, resolutionNotes, comment } = req.body as {
      status?: 'OPEN' | 'IN_PROGRESS' | 'RESOLVED' | 'ESCALATED';
      priority?: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
      assignedTo?: string;
      assignedRole?: string;
      slaDueAt?: string;
      extendSlaHours?: number;
      resolutionNotes?: string;
      comment?: string;
    };
    if (status !== undefined && !WORK_ITEM_STATUSES.has(status)) {
      res.status(400).json({ error: `Invalid status: ${status}` });
      return;
    }
    if (priority !== undefined && !OPS_PRIORITIES.has(priority)) {
      res.status(400).json({ error: `Invalid priority: ${priority}` });
      return;
    }
    if (extendSlaHours !== undefined && extendSlaHours !== null) {
      const ext = Number(extendSlaHours);
      if (!Number.isFinite(ext) || ext <= 0 || ext > 8760) {
        res.status(400).json({ error: 'extendSlaHours must be a positive number up to 8760' });
        return;
      }
    }
    if (slaDueAt !== undefined && slaDueAt !== null && slaDueAt !== '') {
      if (Number.isNaN(new Date(slaDueAt).getTime())) {
        res.status(400).json({ error: 'Invalid slaDueAt timestamp' });
        return;
      }
    }

    const db = getDb();
    const existing = db.prepare(`SELECT * FROM work_items WHERE id = ?`).get(itemId) as any;
    if (!existing) {
      res.status(404).json({ error: 'Work item not found' });
      return;
    }

    const now = nowNairobiISO();
    const nextStatus = status || existing.status;
    const nextPriority = priority || existing.priority;
    if (status === 'RESOLVED' || (existing.status === 'RESOLVED' && (!status || !['OPEN', 'IN_PROGRESS'].includes(status)))) {
      return void res.status(400).json({ error: 'Use Resolve Task to close a task, or reopen a closed task before editing.' });
    }
    if (assignedTo && !db.prepare("SELECT 1 FROM users WHERE portal = 'ADMIN' AND status = 'ACTIVE' AND full_name = ?").get(assignedTo)) {
      return void res.status(400).json({ error: 'Select an active officer.' });
    }
    if ((extendSlaHours || slaDueAt !== undefined) && !comment?.trim()) {
      return void res.status(400).json({ error: 'Explain the reason for the SLA deadline change.' });
    }
    const nextAssignedTo = req.body.claim === true && status === 'IN_PROGRESS' ? req.auth!.fullName : assignedTo !== undefined ? assignedTo || null : existing.assigned_to;
    const nextAssignedRole = assignedRole !== undefined ? assignedRole : existing.assigned_role;

    let nextSla = slaDueAt !== undefined ? slaDueAt : existing.sla_due_at;
    if (extendSlaHours && Number(extendSlaHours) > 0) {
      const existingMs = existing.sla_due_at ? new Date(existing.sla_due_at).getTime() : NaN;
      const baseMs = Number.isNaN(existingMs) ? Date.now() : Math.max(Date.now(), existingMs);
      nextSla = new Date(baseMs + Number(extendSlaHours) * 3600_000).toISOString();
    }

    const nextResNotes =
      resolutionNotes !== undefined
        ? resolutionNotes
        : nextStatus !== 'RESOLVED' && existing.status === 'RESOLVED'
          ? null
          : existing.resolution_notes;
    const nextResolvedBy = nextStatus === 'RESOLVED' ? req.auth!.fullName : null;
    const nextResolvedAt = nextStatus === 'RESOLVED' ? existing.resolved_at || now : null;

    runInTx(db, () => {
      db.prepare(
        `UPDATE work_items
         SET status = ?, priority = ?, assigned_to = ?, assigned_role = ?, sla_due_at = ?,
             resolution_notes = ?, resolved_by = ?, resolved_at = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        nextStatus,
        nextPriority,
        nextAssignedTo,
        nextAssignedRole,
        nextSla,
        nextResNotes,
        nextResolvedBy,
        nextResolvedAt,
        now,
        itemId
      );

      const changes: string[] = [];
      if (nextStatus !== existing.status) changes.push(`Status: ${existing.status} → ${nextStatus}`);
      if (nextPriority !== existing.priority) changes.push(`Priority: ${existing.priority} → ${nextPriority}`);
      if (nextAssignedTo !== existing.assigned_to) changes.push(`Assigned to: ${nextAssignedTo || 'Unassigned'}`);
      if (extendSlaHours && Number(extendSlaHours) > 0) changes.push(`SLA extended by +${Number(extendSlaHours)}h`);
      if (nextSla !== existing.sla_due_at) changes.push(`Deadline: ${existing.sla_due_at || 'none'} → ${nextSla || 'none'}`);
      if (nextAssignedRole !== existing.assigned_role) changes.push(`Assigned role: ${nextAssignedRole}`);
      if (resolutionNotes) changes.push(`Resolution: ${resolutionNotes}`);
      if (comment) changes.push(comment);

      if (changes.length > 0) {
        const noteType =
          nextStatus === 'ESCALATED'
            ? 'ESCALATION'
            : nextStatus === 'RESOLVED'
              ? 'RESOLUTION'
              : nextAssignedTo !== existing.assigned_to && nextStatus === existing.status
                ? 'ASSIGNMENT'
                : 'STATUS_CHANGE';
        db.prepare(
          `INSERT INTO work_item_notes (id, work_item_id, author_name, author_role, note_type, body, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(newId('wn'), itemId, req.auth!.fullName, req.auth!.role, noteType, changes.join(' · '), now);
      }

      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'WORK_ITEM_UPDATED', 'WORK_ITEM', ?, ?, ?, ?, ?)`
      ).run(
        newId('aud'),
        itemId,
        req.auth!.userId,
        req.auth!.role,
        itemId,
        JSON.stringify({ status: existing.status, priority: existing.priority, assignedTo: existing.assigned_to, assignedRole: existing.assigned_role, slaDueAt: existing.sla_due_at }),
        JSON.stringify({ status: nextStatus, priority: nextPriority, assignedTo: nextAssignedTo, assignedRole: nextAssignedRole, slaDueAt: nextSla }),
        resolutionNotes || comment || 'Work item updated',
        now
      );
    });

    const updated = enrichWorkItems(db).find((w) => w.id === itemId);
    res.json({ workItem: updated });
  }
);

operationsRouter.post(
  '/work-items/:id/notes',
  requirePortal('ADMIN'),
  requireSubmodule('operations:queues'),
  requireCapability('canEdit'),
  (req, res) => {
    const itemId = String(req.params.id);
    const { body, noteType } = req.body as {
      body: string;
      noteType?: 'COMMENT' | 'STATUS_CHANGE' | 'ASSIGNMENT' | 'ESCALATION' | 'RESOLUTION';
    };
    if (!body?.trim()) {
      res.status(400).json({ error: 'Comment body is required' });
      return;
    }
    const cleanType = noteType || 'COMMENT';
    if (!WORK_NOTE_TYPES.has(cleanType)) {
      res.status(400).json({ error: `Invalid noteType: ${cleanType}` });
      return;
    }
    const db = getDb();
    const existing = db.prepare(`SELECT id FROM work_items WHERE id = ?`).get(itemId);
    if (!existing) {
      res.status(404).json({ error: 'Work item not found' });
      return;
    }
    const now = nowNairobiISO();
    const id = newId('wn');
    runInTx(db, () => {
      db.prepare(
        `INSERT INTO work_item_notes (id, work_item_id, author_name, author_role, note_type, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(id, itemId, req.auth!.fullName, req.auth!.role, cleanType, body.trim(), now);
      db.prepare(`UPDATE work_items SET updated_at = ? WHERE id = ?`).run(now, itemId);
      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'WORK_ITEM_NOTE_ADDED', 'WORK_ITEM', ?, ?, ?)`
      ).run(newId('aud'), itemId, req.auth!.userId, req.auth!.role, itemId, body.trim(), now);
    });
    res.status(201).json({ note: db.prepare(`SELECT * FROM work_item_notes WHERE id = ?`).get(id) });
  }
);

operationsRouter.post(
  '/work-items/:id/resolve',
  requirePortal('ADMIN'),
  requireSubmodule('operations:queues'),
  requireCapability('canResolve'),
  (req, res) => {
    const itemId = String(req.params.id);
    const { resolutionNotes } = (req.body || {}) as { resolutionNotes?: string };
    const db = getDb();
    const existing = db.prepare(`SELECT * FROM work_items WHERE id = ?`).get(itemId) as any;
    if (!existing) {
      res.status(404).json({ error: 'Work item not found' });
      return;
    }
    if (existing.status === 'RESOLVED') {
      res.status(400).json({ error: 'Work item is already resolved' });
      return;
    }
    const now = nowNairobiISO();
    const noteText = resolutionNotes?.trim();
    if (!noteText) return void res.status(400).json({ error: 'Enter evidence of the completed resolution.' });
    runInTx(db, () => {
      db.prepare(
        `UPDATE work_items SET status = 'RESOLVED', resolution_notes = ?, resolved_by = ?, resolved_at = ?, updated_at = ? WHERE id = ?`
      ).run(noteText, req.auth!.fullName, now, now, itemId);
      db.prepare(
        `INSERT INTO work_item_notes (id, work_item_id, author_name, author_role, note_type, body, created_at)
         VALUES (?, ?, ?, ?, 'RESOLUTION', ?, ?)`
      ).run(newId('wn'), itemId, req.auth!.fullName, req.auth!.role, noteText, now);
      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'WORK_ITEM_RESOLVED', 'WORK_ITEM', ?, ?, ?)`
      ).run(newId('aud'), itemId, req.auth!.userId, req.auth!.role, itemId, noteText, now);
    });

    res.json({ workItem: enrichWorkItems(db).find((w) => w.id === itemId) });
  }
);

operationsRouter.post(
  '/runbooks/sign-off',
  requirePortal('ADMIN'),
  requireSubmodule('operations:controls'),
  requireCapability('canApprove'),
  (req, res) => {
    const { manualChecklist, remarks } = (req.body || {}) as {
      manualChecklist?: Array<{ label: string; checked: boolean }>;
      remarks?: string;
    };
    const db = getDb();
    const today = todayNairobiISO();
    const now = nowNairobiISO();
    const checks = evaluateLiveControls(db);

    const hasActionReq = checks.some((c) => c.status === 'ACTION_REQUIRED');
    const hasWarn = checks.some((c) => c.status === 'WARN');
    const overallStatus = hasActionReq ? 'ACTION_REQUIRED' : hasWarn ? 'PASS_WITH_EXCEPTIONS' : 'PASS';

    if ((remarks !== undefined && typeof remarks !== 'string') || (hasActionReq && !remarks?.trim())) {
      res.status(400).json({ error: 'Operations Manager variance remarks are mandatory when controls show ACTION_REQUIRED.' });
      return;
    }

    if (!Array.isArray(manualChecklist) || manualChecklist.length !== EOD_CHECKLIST.length ||
        !EOD_CHECKLIST.every(label => manualChecklist.some(item => item?.label === label && item.checked === true))) {
      res.status(400).json({ error: 'Confirm each manual review before signing the EOD pack.' });
      return;
    }
    const checklist = EOD_CHECKLIST.map(label => ({ label, checked: true }));
    const id = newId('rb');
    let runNo = '';

    runInTx(db, () => {
      let seq =
        (db.prepare(`SELECT COUNT(*) AS cnt FROM ops_runbook_runs WHERE run_date = ?`).get(today) as { cnt: number }).cnt + 1;
      while (db.prepare(`SELECT 1 FROM ops_runbook_runs WHERE run_no = ?`).get(`EOD-${today}-${String(seq).padStart(2, '0')}`)) {
        seq += 1;
      }
      runNo = `EOD-${today}-${String(seq).padStart(2, '0')}`;

      db.prepare(
        `INSERT INTO ops_runbook_runs (
          id, run_no, run_date, overall_status, checks_json, manual_checklist_json,
          remarks, signed_off_by, signed_off_role, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        runNo,
        today,
        overallStatus,
        JSON.stringify(checks),
        JSON.stringify(checklist),
        remarks?.trim() || 'Daily EOD operations control pack reviewed and signed off.',
        req.auth!.fullName,
        req.auth!.role,
        now
      );

      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'EOD_RUNBOOK_SIGNED_OFF', 'OPS_RUNBOOK', ?, ?, ?, ?)`
      ).run(
        newId('aud'),
        runNo,
        req.auth!.userId,
        req.auth!.role,
        id,
        JSON.stringify({ runNo, runDate: today, overallStatus, checksPassed: checks.filter((c) => c.status === 'PASS').length }),
        remarks?.trim() || 'Daily EOD sign-off',
        now
      );
    });

    res.status(201).json({
      runbook: {
        ...(db.prepare(`SELECT * FROM ops_runbook_runs WHERE id = ?`).get(id) as any),
        checks,
        manual_checklist: checklist,
      },
    });
  }
);

operationsRouter.post(
  '/exceptions/resolve-recon',
  requirePortal('ADMIN'),
  requireSubmodule('operations:exceptions'),
  requireCapability('canResolve'),
  (req, res) => {
    const { reconciliationId, matchedRef, resolutionNotes } = (req.body || {}) as {
      reconciliationId?: string;
      matchedRef?: string;
      resolutionNotes?: string;
    };
    if (!reconciliationId || !resolutionNotes?.trim()) {
      res.status(400).json({ error: 'reconciliationId and resolutionNotes are required' });
      return;
    }

    const db = getDb();
    const existing = db.prepare(`SELECT * FROM reconciliation_entries WHERE id = ?`).get(reconciliationId) as any;
    if (!existing) {
      res.status(404).json({ error: 'Reconciliation entry not found' });
      return;
    }
    if (existing.match_status !== 'UNMATCHED' && existing.match_status !== 'VARIANCE') {
      res.status(400).json({ error: `Reconciliation entry is already ${existing.match_status}` });
      return;
    }
    const resolveError = reconResolveError(existing, req.auth!.userId, resolutionNotes, matchedRef);
    if (resolveError) return void res.status(resolveError.startsWith('You imported') ? 403 : 400).json({ error: resolveError });

    const now = nowNairobiISO();
    const cleanRef = matchedRef?.trim() || existing.matched_ref || existing.statement_ref;
    const cleanNotes = resolutionNotes.trim();

    runInTx(db, () => {
      db.prepare(
        `UPDATE reconciliation_entries
         SET match_status = 'RESOLVED', variance_cents = 0, matched_ref = ?, notes = ?, reconciled_by = ?
         WHERE id = ?`
      ).run(cleanRef, cleanNotes, req.auth!.userId, reconciliationId);

      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'RECON_BREAK_RESOLVED', 'RECONCILIATION', ?, ?, ?, ?, ?)`
      ).run(
        newId('aud'),
        existing.statement_ref,
        req.auth!.userId,
        req.auth!.role,
        reconciliationId,
        JSON.stringify({ matchStatus: existing.match_status, varianceCents: existing.variance_cents }),
        JSON.stringify({ matchStatus: 'RESOLVED', varianceCents: 0, matchedRef: cleanRef }),
        cleanNotes,
        now
      );
    });

    res.json({ reconciliation: db.prepare(`SELECT * FROM reconciliation_entries WHERE id = ?`).get(reconciliationId) });
  }
);

function buildSupportDirectory(db: ReturnType<typeof getDb>) {
  const smes = db
    .prepare(`SELECT id, trading_name AS name, primary_contact_name, primary_contact_phone AS phone, primary_contact_email AS email, status FROM smes ORDER BY trading_name`)
    .all() as any[];
  const individuals = db
    .prepare(`SELECT id, full_name AS name, phone, email, status FROM individual_customers ORDER BY full_name`)
    .all() as any[];
  const employees = db
    .prepare(
      `SELECT e.id, e.sme_id, e.full_name AS name, e.phone, s.trading_name AS sme_name, e.status
       FROM sme_employees e
       JOIN smes s ON s.id = e.sme_id
       ORDER BY e.full_name`
    )
    .all() as any[];
  const affiliates = db
    .prepare(`SELECT id, full_name AS name, affiliate_code, phone, email, status FROM affiliates ORDER BY full_name`)
    .all() as any[];
  const internalStaff = db
    .prepare(`SELECT id, staff_no, full_name AS name, phone, email, department, status FROM internal_staff ORDER BY full_name`)
    .all() as any[];
  const overdueSmes = db
    .prepare(
      `SELECT DISTINCT s.id, s.trading_name AS name, s.primary_contact_phone AS phone, s.primary_contact_email AS email
       FROM facilities f
       JOIN smes s ON s.id = f.obligor_id
       WHERE f.obligor_type = 'SME' AND (f.status = 'OVERDUE' OR f.days_past_due > 0)`
    )
    .all() as any[];

  const directory = [
    ...smes.map((s) => ({ id: s.id, type: 'SME', portal: 'SME', smeId: s.id, name: s.name, phone: s.phone || '', email: s.email || '', extra: `SME · ${s.primary_contact_name || ''}` })),
    ...individuals.map((i) => ({ id: i.id, type: 'INDIVIDUAL', portal: 'CLIENT', name: i.name, phone: i.phone || '', email: i.email || '', extra: 'Individual Client' })),
    ...employees.map((e) => ({ id: e.id, type: 'EMPLOYEE', portal: 'EMPLOYEE', smeId: e.sme_id, name: e.name, phone: e.phone || '', email: '', extra: `Employee · ${e.sme_name}` })),
    ...affiliates.map((a) => ({ id: a.id, type: 'AFFILIATE', portal: 'AFFILIATE', name: a.name, phone: a.phone || '', email: a.email || '', extra: `Affiliate · ${a.affiliate_code}` })),
    ...internalStaff.map((st) => ({ id: st.id, type: 'INTERNAL_STAFF', portal: 'ADMIN', name: st.name, phone: st.phone || '', email: st.email || '', extra: `Staff · ${st.department}` })),
  ];

  const segments = [
    { key: 'ALL_SMES', label: 'All SME Borrowers & Employers', count: smes.length, contacts: smes.map((s) => ({ id: s.id, name: s.name, phone: s.phone || '', email: s.email || '', portal: 'SME', smeId: s.id })) },
    { key: 'ALL_INDIVIDUALS', label: 'All Individual Borrowers', count: individuals.length, contacts: individuals.map((i) => ({ id: i.id, name: i.name, phone: i.phone || '', email: i.email || '', portal: 'CLIENT' })) },
    { key: 'ALL_EMPLOYEES', label: 'All SME Roster Employees', count: employees.length, contacts: employees.map((e) => ({ id: e.id, name: e.name, phone: e.phone || '', email: '', portal: 'EMPLOYEE', smeId: e.sme_id })) },
    { key: 'ALL_AFFILIATES', label: 'All Affiliate Partners', count: affiliates.length, contacts: affiliates.map((a) => ({ id: a.id, name: a.name, phone: a.phone || '', email: a.email || '', portal: 'AFFILIATE' })) },
    { key: 'OVERDUE_BORROWERS', label: 'Overdue Borrowers (PAR > 0)', count: overdueSmes.length, contacts: overdueSmes.map((s) => ({ id: s.id, name: s.name, phone: s.phone || '', email: s.email || '', portal: 'SME', smeId: s.id })) },
    { key: 'INTERNAL_STAFF', label: 'MKASH Internal Staff', count: internalStaff.length, contacts: internalStaff.map((st) => ({ id: st.id, name: st.name, phone: st.phone || '', email: st.email || '', portal: 'ADMIN' })) },
  ];

  return { directory, segments };
}

const SUPPORT_CASE_STATUSES = new Set(['OPEN', 'IN_PROGRESS', 'ESCALATED', 'RESOLVED', 'CLOSED']);
const SUPPORT_PORTALS = new Set(['ADMIN', 'SME', 'CLIENT', 'EMPLOYEE', 'AFFILIATE']);
const SUPPORT_MSG_CHANNELS = new Set(['PORTAL', 'INTERNAL', 'EMAIL', 'SMS', 'WHATSAPP']);
const SUPPORT_COMM_MODES = new Set(['INDIVIDUAL', 'BULK']);
const SUPPORT_COMM_CHANNELS = new Set(['SMS', 'WHATSAPP', 'EMAIL', 'IN_APP']);
const SUPPORT_TASK_STATUSES = new Set(['RECEIVED', 'IN_PROGRESS', 'ESCALATED', 'REJECTED', 'COMPLETED']);

function todayPlusDaysNairobiISO(days: number): string {
  const base = new Date(`${todayNairobiISO()}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

function lookupTargetUserId(
  db: ReturnType<typeof getDb>,
  portal: string,
  requesterType: string,
  requesterId: string
): string | null {
  if (portal === 'SME' || !requesterId) return null;
  const sourceColumn = { CLIENT: requesterType==='SME' ? 'sme_id' : 'individual_id', EMPLOYEE: 'employee_id', AFFILIATE: 'affiliate_id' }[portal];
  const match = sourceColumn ? `(u.${sourceColumn} = ? OR u.id = ?)`
    : portal === 'ADMIN' && requesterType === 'INTERNAL_STAFF'
      ? 'lower(u.email) = (SELECT lower(email) FROM internal_staff WHERE id = ?)'
      : 'u.id = ?';
  const refs = sourceColumn ? [requesterId, requesterId] : [requesterId];
  const users = db.prepare(`SELECT u.id FROM users u WHERE u.portal = ? AND u.status = 'ACTIVE' AND ${match} LIMIT 2`)
    .all(portal, ...refs) as Array<{ id: string }>;
  return users.length === 1 ? users[0].id : null;
}

operationsRouter.get(
  '/support-hub',
  requirePortal('ADMIN'),
  requireSubmodule('support:cases', 'support:communications', 'support:tasks'),
  requireCapability('canView'),
  (req, res) => {
  const db = getDb();

  const access = req.auth!.access;
  const viewCases = isSubmoduleAllowed(access, 'support:cases');
  const viewComms = isSubmoduleAllowed(access, 'support:communications');
  const viewTasks = isSubmoduleAllowed(access, 'support:tasks');
  const caseOptions = viewTasks || viewComms ? db.prepare(
    `SELECT id, case_no${viewCases ? ', subject' : ''}${viewComms ? ', requester_id' : ''} FROM support_cases ORDER BY created_at DESC, rowid DESC`
  ).all() : [];
  const rawCases = viewCases ? db.prepare(`${SUPPORT_CASE_SELECT} ORDER BY c.updated_at DESC,c.created_at DESC,c.rowid DESC`).all() as any[] : [];
  const allMsgs = viewCases ? db.prepare(`${SUPPORT_MESSAGE_SELECT} ORDER BY m.created_at ASC,m.rowid ASC`).all() as any[] : [];
  const msgsByCase = new Map<string, any[]>();
  for (const m of allMsgs) {
    const arr = msgsByCase.get(m.case_id) || [];
    arr.push(m);
    msgsByCase.set(m.case_id, arr);
  }
  const cases = rawCases.map((c) => ({ ...c, messages: msgsByCase.get(c.id) || [] }));

  const communications = viewComms ? db
    .prepare(`SELECT sc.*, c.case_no AS linked_case_no FROM support_communications sc LEFT JOIN support_cases c ON c.id = sc.linked_case_id ORDER BY sc.created_at DESC, sc.rowid DESC`)
    .all()
    .map((c: any) => ({
      ...c,
      recipients: (() => {
        try {
          return JSON.parse(c.recipients_json || '[]');
        } catch {
          return [];
        }
      })(),
    })) : [];

  const rawTasks = viewTasks ? db
    .prepare(
      `SELECT t.*, c.case_no AS linked_case_no
       FROM support_tasks t
       LEFT JOIN support_cases c ON c.id = t.linked_case_id
       ORDER BY CASE t.status
         WHEN 'ESCALATED' THEN 0
         WHEN 'RECEIVED' THEN 1
         WHEN 'IN_PROGRESS' THEN 2
         WHEN 'REJECTED' THEN 3
         ELSE 4
       END, t.updated_at DESC`
    )
    .all() as any[] : [];
  const allUpdates = viewTasks ? db.prepare(`SELECT * FROM support_task_updates ORDER BY created_at DESC, rowid DESC`).all() as any[] : [];
  const updatesByTask = new Map<string, any[]>();
  for (const u of allUpdates) {
    const arr = updatesByTask.get(u.task_id) || [];
    arr.push(u);
    updatesByTask.set(u.task_id, arr);
  }
  const tasks = rawTasks.map((t) => ({ ...t, updates: updatesByTask.get(t.id) || [] }));

  const { directory, segments } = viewCases || viewComms ? buildSupportDirectory(db) : { directory: [], segments: [] };
  const staffDirectory = viewCases || viewTasks ? db
    .prepare(`SELECT id, full_name, role, email FROM users WHERE portal = 'ADMIN' AND status = 'ACTIVE' ORDER BY full_name`)
    .all() : [];

  const summary = {
    openCases: cases.filter((c) => c.status === 'OPEN').length,
    inProgressCases: cases.filter((c) => c.status === 'IN_PROGRESS').length,
    escalatedCases: cases.filter((c) => c.status === 'ESCALATED').length,
    resolvedCases: cases.filter((c) => c.status === 'RESOLVED' || c.status === 'CLOSED').length,
    totalComms: communications.length,
    totalRecipientsReached: communications.reduce((s: number, c: any) => s + Number(c.recipient_count || 0), 0),
    tasksReceived: tasks.filter((t) => t.status === 'RECEIVED').length,
    tasksInProgress: tasks.filter((t) => t.status === 'IN_PROGRESS').length,
    tasksEscalated: tasks.filter((t) => t.status === 'ESCALATED').length,
    tasksRejected: tasks.filter((t) => t.status === 'REJECTED').length,
    tasksCompleted: tasks.filter((t) => t.status === 'COMPLETED').length,
  };

  res.json({
    caseOptions,
    cases,
    communications,
    tasks,
    directory,
    segments: (viewComms ? segments : []).map(({ key, label, count }) => ({ key, label, count })),
    staffDirectory,
    summary,
    bulkRequests: viewComms ? db.prepare(`SELECT id, channel, audience_segment, subject, message_body, recipient_count, status, requested_by, requested_by_name, requested_at
      FROM support_bulk_requests WHERE status = 'PENDING' ORDER BY requested_at`).all() : [],
  });
});

operationsRouter.get('/support-cases', requireSubmodule('support:cases'), requireCapability('canView'), (req, res) => {
  const db = getDb();
  if (req.auth!.portal === 'ADMIN') {
    res.json({ cases: db.prepare(`SELECT * FROM support_cases ORDER BY created_at DESC`).all() });
    return;
  }
  if (['CLIENT', 'EMPLOYEE'].includes(req.auth!.portal) && req.query.includeMessages === 'true') {
    const auth = req.auth!;
    const owner = auth.portal === 'EMPLOYEE' ? auth.employeeId : auth.individualId ?? auth.smeId;
    const scope = 'c.portal=? AND c.requester_id IN (?, ?)';
    const cases = db.prepare(`${SUPPORT_CASE_SELECT} WHERE ${scope} ORDER BY c.created_at DESC, c.rowid DESC`).all(auth.portal, owner ?? auth.userId, auth.userId);
    const messages = db.prepare(`${SUPPORT_MESSAGE_SELECT} WHERE ${scope} AND m.is_internal=0 ORDER BY m.created_at, m.rowid`).all(auth.portal, owner ?? auth.userId, auth.userId);
    const threads = new Map<string, typeof messages>();
    for (const message of messages) {
      const key = String(message.case_id);
      const thread = threads.get(key);
      if (thread) thread.push(message);
      else threads.set(key, [message]);
    }
    return void res.json({cases: cases.map(c => ({...c, messages: threads.get(String(c.id)) ?? []}))});
  }
  const cases = db
    .prepare(`SELECT * FROM support_cases WHERE portal = ? AND (requester_id = ? OR requester_id = ?) ORDER BY created_at DESC`)
    .all(
      req.auth!.portal,
      req.auth!.portal === 'EMPLOYEE' ? req.auth!.employeeId : req.auth!.portal === 'CLIENT' ? (req.auth!.individualId ?? req.auth!.smeId)
        : req.auth!.portal === 'SME' ? req.auth!.smeId : req.auth!.portal === 'AFFILIATE' ? req.auth!.affiliateId : req.auth!.userId,
      req.auth!.userId
    );
  res.json({ cases });
});

operationsRouter.post('/support-cases', requireSubmodule('support:cases'), requireCapability('canAdd'),
  supportTextLimits({ category: 60, subject: 200, description: 4000, requesterName: 160, requesterId: 80, requesterType: 40, portal: 20 }), (req, res) => {
  const { category, subject, description, priority, portal, requesterName, requesterId, requesterType } = req.body as {
    category: string;
    subject: string;
    description: string;
    priority?: string;
    portal?: string;
    requesterName?: string;
    requesterId?: string;
    requesterType?: string;
  };
  if (typeof subject !== 'string' || typeof description !== 'string' || !subject.trim() || !description.trim()) {
    res.status(400).json({ error: 'subject and description are required' });
    return;
  }
  const cleanPriority = priority ? String(priority).trim() : 'MEDIUM';
  if (!OPS_PRIORITIES.has(cleanPriority)) {
    res.status(400).json({ error: `Invalid priority: ${cleanPriority}` });
    return;
  }
  const db = getDb();
  if (req.auth!.portal === 'SME' && !req.auth!.access.capabilities.canAdd) return void res.status(403).json({error:'Your role cannot create support cases.'});
  const onBehalf = req.auth!.portal === 'ADMIN' && [requesterId, requesterName, requesterType, portal].some(value => value !== undefined);
  const contact = onBehalf ? buildSupportDirectory(db).directory.find(item =>
    item.id === requesterId && (!portal || item.portal === portal) && (!requesterType || item.type === requesterType)) : null;
  if (onBehalf && !contact) return void res.status(400).json({ error: 'Choose a registered requester matching the selected portal.' });
  const targetPortal = contact?.portal ?? req.auth!.portal;
  const reqId = contact?.id ?? (req.auth!.portal === 'EMPLOYEE' ? req.auth!.employeeId : req.auth!.portal === 'CLIENT' ? (req.auth!.individualId ?? req.auth!.smeId)
        : req.auth!.portal === 'SME' ? req.auth!.smeId : req.auth!.portal === 'AFFILIATE' ? req.auth!.affiliateId : req.auth!.userId) ?? req.auth!.userId;
  if (req.auth!.portal === 'SME' && (!req.auth!.smeId || !db.prepare('SELECT 1 FROM smes WHERE id=?').get(req.auth!.smeId))) return void res.status(403).json({error:'An employer is required to create this case.'});
  const reqName = contact?.name ?? req.auth!.fullName;
  const reqType = contact?.type ?? (req.auth!.portal==='CLIENT' && req.auth!.smeId ? 'SME' : req.auth!.portal);
  const id = newId('cas');
  const messageId = newId('cmsg');
  const now = nowNairobiISO();

  runInTx(db, () => {
    let seq = (db.prepare(`SELECT COUNT(*) AS cnt FROM support_cases`).get() as { cnt: number }).cnt + 43;
    while (db.prepare(`SELECT 1 FROM support_cases WHERE case_no = ?`).get(`CASE-${now.slice(0, 4)}-${String(seq).padStart(3, '0')}`)) {
      seq += 1;
    }
    const caseNo = `CASE-${now.slice(0, 4)}-${String(seq).padStart(3, '0')}`;

    db.prepare(
      `INSERT INTO support_cases (id, case_no, portal, requester_type, requester_id, requester_name, category, subject, description, priority, status, assigned_to, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', 'Support Desk', ?, ?)`
    ).run(
      id,
      caseNo,
      targetPortal,
      reqType,
      reqId,
      reqName,
      category || 'GENERAL',
      subject.trim(),
      description.trim(),
      cleanPriority,
      now,
      now
    );

    db.prepare(
      `INSERT INTO support_case_messages (id, case_id, sender_name, sender_role, is_internal, channel, body, created_at)
       VALUES (?, ?, ?, ?, 0, 'PORTAL', ?, ?)`
    ).run(messageId, id, req.auth!.fullName, req.auth!.role, description.trim(), now);

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, ?, 'SUPPORT_CASE_CREATED', 'SUPPORT_CASE', ?, ?, ?, ?)`
    ).run(
      newId('aud'),
      caseNo,
      req.auth!.userId,
      req.auth!.role,
      req.auth!.portal,
      id,
      JSON.stringify({ caseNo, portal: targetPortal, priority: cleanPriority, requesterName: reqName, requesterId: reqId, requesterType: reqType, messageId, status: 'OPEN' }),
      subject.trim(),
      now
    );
  });

  res.status(201).json({ caseItem: db.prepare(`${SUPPORT_CASE_SELECT} WHERE c.id = ?`).get(id) });
});

operationsRouter.patch(
  '/support-cases/:id',
  requirePortal('ADMIN'),
  requireSubmodule('support:cases'),
  requireCapability('canEdit'),
  supportTextLimits({ assignedTo: 120, resolutionNotes: 2000, slaDueAt: 40 }),
  (req, res) => {
    const caseId = String(req.params.id);
    const { status, priority, assignedTo, slaDueAt, resolutionNotes } = req.body as {
      status?: 'OPEN' | 'IN_PROGRESS' | 'ESCALATED' | 'RESOLVED' | 'CLOSED';
      priority?: string;
      assignedTo?: string;
      slaDueAt?: string;
      resolutionNotes?: string;
    };
    if (status !== undefined && !SUPPORT_CASE_STATUSES.has(status)) {
      res.status(400).json({ error: `Invalid status: ${status}` });
      return;
    }
    if (priority !== undefined && !OPS_PRIORITIES.has(priority)) {
      res.status(400).json({ error: `Invalid priority: ${priority}` });
      return;
    }
    if (slaDueAt !== undefined && slaDueAt !== null && slaDueAt !== '') {
      if (Number.isNaN(new Date(slaDueAt).getTime())) {
        res.status(400).json({ error: 'Invalid slaDueAt timestamp' });
        return;
      }
    }

    const db = getDb();
    const existing = db.prepare(`SELECT * FROM support_cases WHERE id = ?`).get(caseId) as any;
    if (!existing) {
      res.status(404).json({ error: 'Support case not found' });
      return;
    }

    const now = nowNairobiISO();
    const nextStatus = status || existing.status;
    if (nextStatus !== existing.status && ['RESOLVED', 'CLOSED'].includes(nextStatus) && !hasCapability(req.auth!.access, 'canResolve')) {
      return void res.status(403).json({ error: 'Resolving or closing a case requires resolution permission.' });
    }
    const nextPriority = priority || existing.priority;
    const nextAssigned = assignedTo !== undefined ? assignedTo : existing.assigned_to;
    const nextSla = slaDueAt !== undefined ? slaDueAt : existing.sla_due_at;
    const nextRes = resolutionNotes !== undefined ? resolutionNotes : existing.resolution_notes;

    runInTx(db, () => {
      db.prepare(
        `UPDATE support_cases SET status = ?, priority = ?, assigned_to = ?, sla_due_at = ?, resolution_notes = ?, updated_at = ? WHERE id = ?`
      ).run(nextStatus, nextPriority, nextAssigned, nextSla, nextRes, now, caseId);

      const notes: string[] = [];
      if (nextStatus !== existing.status) notes.push(`Status changed: ${existing.status} → ${nextStatus}`);
      if (nextAssigned !== existing.assigned_to) notes.push(`Assigned to ${nextAssigned || 'Support Desk'}`);
      if (resolutionNotes) notes.push(`Resolution: ${resolutionNotes}`);
      const messageId = notes.length ? newId('cmsg') : null;
      if (messageId) {
        db.prepare(
          `INSERT INTO support_case_messages (id, case_id, sender_name, sender_role, is_internal, channel, body, created_at)
           VALUES (?, ?, ?, ?, 1, 'INTERNAL', ?, ?)`
        ).run(messageId, caseId, req.auth!.fullName, req.auth!.role, notes.join(' · '), now);
      }

      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'SUPPORT_CASE_UPDATED', 'SUPPORT_CASE', ?, ?, ?, ?, ?)`
      ).run(
        newId('aud'),
        existing.case_no,
        req.auth!.userId,
        req.auth!.role,
        caseId,
        JSON.stringify({ status: existing.status, priority: existing.priority, assignedTo: existing.assigned_to, slaDueAt: existing.sla_due_at, resolutionNotes: existing.resolution_notes }),
        JSON.stringify({ messageId, status: nextStatus, priority: nextPriority, assignedTo: nextAssigned, slaDueAt: nextSla, resolutionNotes: nextRes }),
        resolutionNotes || 'Support case updated',
        now
      );
    });

    res.json({ caseItem: db.prepare(`SELECT * FROM support_cases WHERE id = ?`).get(caseId) });
  }
);

operationsRouter.post(
  '/support-cases/:id/messages',
  requirePortal('ADMIN'),
  requireSubmodule('support:cases'),
  requireCapability('canEdit'),
  supportTextLimits({ body: 4000, channel: 20 }),
  (req, res) => {
    const caseId = String(req.params.id);
    const { body, isInternal, channel, notifyPortal } = req.body as {
      body: string;
      isInternal?: boolean;
      channel?: string;
      notifyPortal?: boolean;
    };
    if (typeof body !== 'string' || !body.trim()) {
      res.status(400).json({ error: 'Message body is required' });
      return;
    }
    if (isInternal !== undefined && typeof isInternal !== 'boolean') return void res.status(400).json({error:'isInternal must be boolean.'});
    const internalFlag = isInternal ? 1 : 0;
    const cleanChannel = channel || (internalFlag ? 'INTERNAL' : 'PORTAL');
    if (!SUPPORT_MSG_CHANNELS.has(cleanChannel) || (internalFlag === 1) !== (cleanChannel === 'INTERNAL')) {
      res.status(400).json({ error: `Invalid channel: ${cleanChannel}` });
      return;
    }

    const db = getDb();
    const c = db.prepare(`SELECT * FROM support_cases WHERE id = ?`).get(caseId) as any;
    if (!c) {
      res.status(404).json({ error: 'Support case not found' });
      return;
    }
    const now = nowNairobiISO();
    const id = newId('cmsg');
    if (c.status === 'CLOSED') return void res.status(409).json({error:'This case is closed.'});
    const targetPortal = c.portal || 'SME';
    const targetSmeId = targetPortal === 'SME' && db.prepare('SELECT 1 FROM smes WHERE id = ?').get(c.requester_id) ? c.requester_id : null;
    const targetUserId = lookupTargetUserId(db, targetPortal, c.requester_type, c.requester_id);

    const notificationId = !internalFlag && notifyPortal !== false && (targetUserId || targetSmeId) ? newId('ntf') : null;
    runInTx(db, () => {
      db.prepare(
        `INSERT INTO support_case_messages (id, case_id, sender_name, sender_role, is_internal, channel, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(id, caseId, req.auth!.fullName, req.auth!.role, internalFlag, cleanChannel, body.trim(), now);

      if (c.status === 'OPEN' && !internalFlag) {
        db.prepare(`UPDATE support_cases SET status = 'IN_PROGRESS', updated_at = ? WHERE id = ?`).run(now, caseId);
      } else {
        db.prepare(`UPDATE support_cases SET updated_at = ? WHERE id = ?`).run(now, caseId);
      }

      if (notificationId) {
        db.prepare(
          `INSERT INTO notifications (id, target_portal, target_user_id, target_sme_id, title, message, severity, is_read, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'INFO', 0, ?)`
        ).run(
          notificationId,
          targetPortal,
          targetUserId,
          targetSmeId,
          `Support Reply (${c.case_no}): ${c.subject}`,
          body.trim(),
          now
        );
      }

      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'SUPPORT_CASE_MESSAGE_POSTED', 'SUPPORT_CASE', ?, ?, ?, ?)`
      ).run(
        newId('aud'),
        c.case_no,
        req.auth!.userId,
        req.auth!.role,
        caseId,
        JSON.stringify({ messageId: id, notificationId, requesterId: c.requester_id, isInternal: Boolean(internalFlag), channel: cleanChannel, previousStatus: c.status, status: c.status === 'OPEN' && !internalFlag ? 'IN_PROGRESS' : c.status }),
        body.trim(),
        now
      );
    });

    res.status(201).json({ message: db.prepare(`${SUPPORT_MESSAGE_SELECT} WHERE m.id = ?`).get(id), notificationId });
  }
);

/**
 * Send Bulk or Individual Communications (SMS, WhatsApp, Email, In-App Message)
 */
operationsRouter.get(
  '/communications/sms-status',
  requirePortal('ADMIN'),
  requireSubmodule('support:communications', 'settings:constants'),
  requireCapability('canView'),
  async (_req, res) => {
    const db = getDb();
    const status = await fetchTililBalance(db);
    res.json(status);
  }
);

type CommActor = { userId: string; role: string; fullName: string };
async function sendSupportCommunication(db: ReturnType<typeof getDb>, b: any, actor: CommActor,
  opts: { approval?: { requestId: string; requestedByName: string } } = {}): Promise<{ status: number; body: any }> {
    const reply = (status: number, payload: any) => ({ status, body: payload });
    const { mode = 'INDIVIDUAL', channel, audienceSegment, recipients, subject, messageBody, templateKey, linkedCaseId } = b;
    if (!SUPPORT_COMM_MODES.has(mode) || !SUPPORT_COMM_CHANNELS.has(channel) || typeof messageBody !== 'string' || !messageBody.trim()) {
      return reply(400, { error: 'Select a valid mode and channel, and enter a message.' });
    }
    if (messageBody.trim().length > (channel === 'SMS' ? 918 : 2000)) {
      return reply(400, { error: channel === 'SMS' ? 'SMS messages must be 918 characters (6 SMS parts) or fewer.' : 'Messages must be 2,000 characters or fewer.' });
    }
    if (subject !== undefined && subject !== null && (typeof subject !== 'string' || subject.length > 150)) return reply(400, { error: 'Subject must be text of 150 characters or fewer.' });
    if (templateKey !== undefined && templateKey !== null && (typeof templateKey !== 'string' || templateKey.length > 80)) return reply(400, { error: 'Invalid template key.' });
        const { directory, segments } = buildSupportDirectory(db);
    const byId = new Map(directory.map(r => [r.id, r]));
    type Recipient = { id?: string; type?: string; name: string; phone?: string; email?: string; portal?: string; smeId?: string };
    let targets: Recipient[];
    if (mode === 'BULK') {
      const segment = segments.find(s => s.key === audienceSegment);
      if (!segment?.contacts.length) return reply(400, { error: 'Select a non-empty audience segment.' });
      targets = segment.contacts.map(r => byId.get(r.id)!);
    } else {
      if (!Array.isArray(recipients) || recipients.length !== 1 || !recipients[0]) {
        return reply(400, { error: 'Select one individual recipient.' });
      }
      const r = recipients[0];
      if (r.id) {
        const contact = byId.get(r.id);
        if (!contact) return reply(400, { error: 'Directory contact no longer exists.' });
        targets = [contact];
      } else {
        if (channel === 'IN_APP' || typeof r.name !== 'string' || !r.name.trim()) {
          return reply(400, { error: 'Select a directory contact for a portal alert, or enter a named external recipient.' });
        }
        targets = [{ name: r.name.trim(), phone: r.phone, email: r.email }];
      }
    }
    if (linkedCaseId) {
      const linked = typeof linkedCaseId === 'string' && db.prepare('SELECT requester_id, portal FROM support_cases WHERE id = ?').get(linkedCaseId);
      if (mode !== 'INDIVIDUAL' || !linked || !targets[0].id || linked.requester_id !== targets[0].id || linked.portal !== targets[0].portal) {
        return reply(400, { error: 'Select a case belonging to the individual directory recipient.' });
      }
    }
    const rawBody = messageBody.trim();
    const title = typeof subject === 'string' && subject.trim() || `MKASH ${channel} Notice`;
    const id = newId('comm');
    const now = nowNairobiISO();
    const seen = new Set<string>();
    let contacts: any[] = targets.map(r => {
      const userId = channel === 'IN_APP' && r.portal !== 'SME' && r.portal && r.id
        ? lookupTargetUserId(db, r.portal, r.type || '', r.id) : null;
      const smeId = r.smeId || null;
      const phone = typeof r.phone === 'string' ? validateKenyanPhone(r.phone) : null;
      const email = typeof r.email === 'string' && /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(r.email.trim()) ? r.email.trim() : null;
      const destination = channel === 'IN_APP' ? (r.portal === 'SME' ? smeId : userId) : channel === 'EMAIL' ? email : phone;
      const duplicate = !!destination && seen.has(destination.toLowerCase());
      if (destination) seen.add(destination.toLowerCase());
      const issue = !destination ? (channel === 'IN_APP' ? 'No linked mailbox' : 'No valid channel address') : duplicate ? 'Duplicate destination' : null;
      const text = encodeURIComponent(rawBody.replace(/\{\{name\}\}/g, () => r.name));
      const dispatchUrl = issue || channel === 'IN_APP' ? null : channel === 'SMS' ? `sms:${phone}?body=${text}`
        : channel === 'WHATSAPP' ? `https://wa.me/${phone!.slice(1)}?text=${text}`
        : `mailto:${encodeURIComponent(email!)}?subject=${encodeURIComponent(title)}&body=${text}`;
      return { sourceId: r.id || null, sourceType: r.type || 'CUSTOM', name: r.name, destination, portal: r.portal || null,
        smeId, userId, issue, dispatchUrl, notificationId: !issue && channel === 'IN_APP' ? newId('ntf') : null };
    });
    const actionable = contacts.filter(r => !r.issue);
    if (!actionable.length) return reply(400, { error: contacts[0].issue || 'No eligible recipients.' });
    if (mode === 'BULK' && !opts.approval) {
      const requestId = newId('sbr');
      const requestedAt = nowNairobiISO();
      db.prepare(`INSERT INTO support_bulk_requests (id, channel, audience_segment, subject, message_body, template_key, recipient_count, status, requested_by, requested_by_name, requested_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`).run(requestId, channel, audienceSegment, typeof subject === 'string' && subject.trim() ? subject.trim() : null,
        messageBody.trim(), typeof templateKey === 'string' ? templateKey : null, actionable.length, actor.userId, actor.fullName, requestedAt);
      db.prepare(`INSERT INTO audit_events (id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,after_json,reason,created_at)
        VALUES (?,?,?,?,'ADMIN','SUPPORT_BULK_SEND_REQUESTED','SUPPORT_BULK_REQUEST',?,?,?,?)`).run(newId('aud'), requestId, actor.userId, actor.role, requestId,
        JSON.stringify({ channel, audienceSegment, recipientCount: actionable.length }), 'Bulk message waiting for a second approver', requestedAt);
      return reply(202, { pendingApproval: true, requestId, recipientCount: actionable.length,
        message: `Bulk message to ${actionable.length} recipients is waiting for a different approver. Nothing has been sent.` });
    }

    let status = channel !== 'IN_APP' ? 'QUEUED' : actionable.length === contacts.length ? 'SENT' : 'PARTIAL';
    let smsDispatchSummary: {
      mode: string;
      shortcode: string;
      deliveredCount: number;
      failedCount: number;
      lastCreditBalance: number | null;
    } | null = null;

    if (channel === 'SMS' && resolveTililConfig(db).isLiveConfigured) {
      const batch = await sendTililSmsBatch(
        db,
        actionable.map((r) => ({
          mobile: r.destination!,
          message: rawBody.replace(/\{\{name\}\}/g, () => r.name),
        }))
      );
      let idx = 0;
      let deliveredCount = 0;
      let failedCount = 0;
      contacts = contacts.map((c) => {
        if (c.issue) return c;
        const r = batch.results[idx++];
        if (r?.delivered) deliveredCount += 1;
        else failedCount += 1;
        return {
          ...c,
          provider: 'TILIL_TECH',
          providerMessageId: r?.messageId || null,
          providerStatus: r?.delivered ? 'ACCEPTED' : r?.statusDesc || r?.statusCode || 'FAILED',
          deliveryError: r?.delivered ? null : r?.statusDesc || r?.statusCode || 'Delivery failed',
          messageCost: r?.messageCost ?? null,
          creditBalance: r?.creditBalance ?? null,
        };
      });
      const skippedCount = contacts.length - actionable.length;
      status =
        deliveredCount === actionable.length && skippedCount === 0
          ? 'SENT'
          : deliveredCount > 0
            ? 'PARTIAL'
            : 'FAILED';
      smsDispatchSummary = {
        mode: batch.mode,
        shortcode: batch.shortcode,
        deliveredCount,
        failedCount,
        lastCreditBalance: batch.lastCreditBalance,
      };
    }

    const saved = runInTx(db, () => {
      let seq = Number(db.prepare('SELECT COUNT(*) AS n FROM support_communications').get()!.n) + 1;
      const nextNo = () => `MSG-${now.slice(0, 4)}-${String(seq).padStart(4, '0')}`;
      while (db.prepare('SELECT 1 FROM support_communications WHERE comm_no = ?').get(nextNo())) seq++;
      const commNo = nextNo();
      const notify = db.prepare(`INSERT INTO notifications (id,target_portal,target_user_id,target_sme_id,title,message,severity,is_read,created_at)
        VALUES (?,?,?,?,?,?,'INFO',0,?)`);
      for (const r of actionable) {
        if (r.notificationId) notify.run(r.notificationId, r.portal, r.userId, r.smeId, title, rawBody.replace(/\{\{name\}\}/g, () => r.name), now);
      }
      db.prepare(`INSERT INTO support_communications(id,comm_no,mode,channel,audience_segment,recipient_count,recipients_json,
        subject,message_body,template_key,status,sent_by,created_at,linked_case_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, commNo, mode, channel, mode === 'BULK' ? audienceSegment : null, actionable.length, JSON.stringify(contacts), title, rawBody,
          typeof templateKey === 'string' ? templateKey : null, status, opts.approval ? `${opts.approval.requestedByName} (approved by ${actor.fullName})` : actor.fullName, now, linkedCaseId || null);
      db.prepare(`INSERT INTO audit_events (id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,after_json,reason,created_at)
        VALUES (?,?,?,?,'ADMIN',?,'SUPPORT_COMM',?,?,?,?)`).run(newId('aud'), commNo, actor.userId, actor.role,
        smsDispatchSummary ? 'SUPPORT_SMS_DISPATCHED' : channel === 'IN_APP' ? 'SUPPORT_COMMUNICATION_SENT' : 'SUPPORT_COMMUNICATION_PREPARED', id,
        JSON.stringify({ mode, channel, status, recipientCount: actionable.length, skipped: contacts.length - actionable.length, linkedCaseId: linkedCaseId || null, smsDispatchSummary }),
        smsDispatchSummary ? `Dispatched via Tilil Tech (${smsDispatchSummary.shortcode}): ${smsDispatchSummary.deliveredCount} delivered` : channel === 'IN_APP' ? 'Posted to portal inboxes' : 'Prepared external messages for operator dispatch', now);
      return db.prepare('SELECT * FROM support_communications WHERE id = ?').get(id);
    });
    const dispatchLinks: Record<string, string> = {};
    if (!smsDispatchSummary && mode === 'INDIVIDUAL' && actionable[0].dispatchUrl) {
      dispatchLinks[channel === 'WHATSAPP' ? 'whatsappUrl' : channel === 'SMS' ? 'smsUrl' : 'mailtoUrl'] = actionable[0].dispatchUrl;
    }
    return reply(201, { communication: { ...saved, recipients: contacts }, dispatchLinks, smsDispatchSummary });
}

operationsRouter.post(
  '/communications/send',
  requirePortal('ADMIN'),
  requireSubmodule('support:communications'),
  requireCapability('canAdd'),
  async (req, res) => {
    const result = await sendSupportCommunication(getDb(), req.body || {}, req.auth!);
    res.status(result.status).json(result.body);
  }
);

operationsRouter.post(
  '/communications/bulk-requests/:id/decide',
  requirePortal('ADMIN'),
  requireSubmodule('support:communications'),
  requireCapability('canApprove'),
  async (req, res) => {
    const { decision, notes } = (req.body || {}) as { decision?: string; notes?: unknown };
    if (decision !== 'APPROVE' && decision !== 'REJECT') return void res.status(400).json({ error: 'decision must be APPROVE or REJECT.' });
    if (notes !== undefined && (typeof notes !== 'string' || notes.length > 1000)) return void res.status(400).json({ error: 'Notes must be text of 1,000 characters or fewer.' });
    const cleanNotes = typeof notes === 'string' ? notes.trim() : '';
    if (decision === 'REJECT' && !cleanNotes) return void res.status(400).json({ error: 'Give a reason for rejecting this bulk message.' });
    const db = getDb();
    const request = db.prepare('SELECT * FROM support_bulk_requests WHERE id = ?').get(String(req.params.id)) as any;
    if (!request) return void res.status(404).json({ error: 'Bulk message request not found.' });
    if (request.status !== 'PENDING') return void res.status(409).json({ error: `This bulk message is already ${String(request.status).toLowerCase()}.` });
    const gate = runInTx(db, () => gateDecision(db, 'BULK_MESSAGE', request.id, req.auth!, request.requested_by, decision as 'APPROVE' | 'REJECT', [request.channel, request.audience_segment, request.message_body]));
    if ('respond' in gate) return void res.status(gate.respond.status).json(gate.respond.body);
    gate.proceed();
    const now = nowNairobiISO();
    const claimed = db.prepare(`UPDATE support_bulk_requests SET status = ?, decided_by = ?, decided_by_name = ?, decided_at = ?, decision_notes = ?
      WHERE id = ? AND status = 'PENDING'`).run(decision === 'APPROVE' ? 'APPROVED' : 'REJECTED', req.auth!.userId, req.auth!.fullName, now, cleanNotes || null, request.id);
    if (Number(claimed.changes) !== 1) return void res.status(409).json({ error: 'This bulk message was already decided.' });
    if (decision === 'REJECT') {
      db.prepare(`INSERT INTO audit_events (id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,after_json,reason,created_at)
        VALUES (?,?,?,?,'ADMIN','SUPPORT_BULK_SEND_REJECTED','SUPPORT_BULK_REQUEST',?,?,?,?)`).run(newId('aud'), request.id, req.auth!.userId, req.auth!.role, request.id,
        JSON.stringify({ requestedBy: request.requested_by }), cleanNotes, now);
      return void res.json({ ok: true, status: 'REJECTED' });
    }
    const result = await sendSupportCommunication(db, {
      mode: 'BULK', channel: request.channel, audienceSegment: request.audience_segment,
      subject: request.subject ?? undefined, messageBody: request.message_body, templateKey: request.template_key ?? undefined,
    }, req.auth!, { approval: { requestId: request.id, requestedByName: request.requested_by_name } });
    if (result.status >= 400) {
      db.prepare(`UPDATE support_bulk_requests SET status = 'PENDING', decided_by = NULL, decided_by_name = NULL, decided_at = NULL, decision_notes = NULL WHERE id = ?`).run(request.id);
      return void res.status(result.status).json(result.body);
    }
    db.prepare('UPDATE support_bulk_requests SET communication_id = ? WHERE id = ?').run(result.body?.communication?.id ?? null, request.id);
    res.status(result.status).json(result.body);
  }
);

/**
 * Support Tasks Lifecycle: RECEIVED -> IN_PROGRESS -> ESCALATED / REJECTED / COMPLETED
 */
/** Rejects support fields that are not text or are too long, before a handler calls .trim() on them. */
export function supportTextLimits(limits: Record<string, number>) {
  return (req: Request, res: Response, next: NextFunction) => {
    const body = (req.body || {}) as Record<string, unknown>;
    for (const [key, max] of Object.entries(limits)) {
      const value = body[key];
      if (value === undefined || value === null) continue;
      if (typeof value !== 'string') return void res.status(400).json({ error: `${key} must be text.` });
      if (value.trim().length > max) return void res.status(400).json({ error: `${key} must be ${max.toLocaleString('en-US')} characters or fewer.` });
    }
    next();
  };
}

function validTaskDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
}

function resolveTaskAssignee(db: ReturnType<typeof getDb>, identifier: string | null) {
  if (!identifier) return null;
  const rows = db.prepare("SELECT id, full_name FROM users WHERE portal='ADMIN' AND status='ACTIVE' AND (id=? OR full_name=?)")
    .all(identifier,identifier) as Array<{id:string; full_name:string}>;
  return rows.length === 1 ? rows[0] : undefined;
}

operationsRouter.post(
  '/support-tasks',
  requirePortal('ADMIN'),
  requireSubmodule('support:tasks'),
  requireCapability('canAdd'),
  supportTextLimits({ title: 200, description: 4000, category: 60, statusReason: 1000, assignedTo: 120, department: 120, linkedCaseId: 80, linkedEntityLabel: 200, dueDate: 10 }),
  (req, res) => {
    const { title, description, category, priority, status, statusReason, assignedTo, department, linkedCaseId, linkedEntityLabel, dueDate } =
      req.body as {
        title: string;
        statusReason?: string;
        description?: string;
        category?: string;
        priority?: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
        status?: 'RECEIVED' | 'IN_PROGRESS' | 'ESCALATED' | 'REJECTED' | 'COMPLETED';
        assignedTo?: string;
        department?: string;
        linkedCaseId?: string;
        linkedEntityLabel?: string;
        dueDate?: string;
      };
    if (typeof title !== 'string' || !title.trim()) {
      res.status(400).json({ error: 'Task title is required' });
      return;
    }
    const cleanPriority = priority ? String(priority).trim() : 'MEDIUM';
    if (!OPS_PRIORITIES.has(cleanPriority)) {
      res.status(400).json({ error: `Invalid priority: ${cleanPriority}` });
      return;
    }
    const initialStatus = status ? String(status).trim() : 'RECEIVED';
    if (!SUPPORT_TASK_STATUSES.has(initialStatus)) {
      res.status(400).json({ error: `Invalid status: ${initialStatus}` });
      return;
    }
    if (dueDate !== undefined && dueDate !== null && dueDate !== '' && !validTaskDate(dueDate)) {
      res.status(400).json({ error: 'dueDate must be YYYY-MM-DD' });
      return;
    }

    if (['ESCALATED','REJECTED'].includes(initialStatus) && (typeof statusReason !== 'string' || !statusReason.trim())) {
      return void res.status(400).json({error:'Enter a reason for an escalated or rejected task.'});
    }
    const db = getDb();
    const assignee = resolveTaskAssignee(db, assignedTo === undefined ? req.auth!.userId : assignedTo);
    if (assignee === undefined) return void res.status(400).json({error:'Choose an active support assignee from the directory.'});
    if (linkedCaseId) {
      const linkedCase = db.prepare(`SELECT id FROM support_cases WHERE id = ?`).get(linkedCaseId);
      if (!linkedCase) {
        res.status(400).json({ error: `Linked support case not found: ${linkedCaseId}` });
        return;
      }
    }

    const id = newId('stsk');
    const now = nowNairobiISO();

    runInTx(db, () => {
      let seq = (db.prepare(`SELECT COUNT(*) AS cnt FROM support_tasks`).get() as { cnt: number }).cnt + 1;
      while (db.prepare(`SELECT 1 FROM support_tasks WHERE task_no = ?`).get(`TSK-${now.slice(0,4)}-${String(seq).padStart(4, '0')}`)) {
        seq += 1;
      }
      const taskNo = `TSK-${now.slice(0,4)}-${String(seq).padStart(4, '0')}`;

      db.prepare(
        `INSERT INTO support_tasks (
          id, task_no, title, description, category, priority, status, assigned_to, assigned_user_id, department,
          linked_case_id, linked_entity_label, due_date, created_by, created_at, updated_at, completed_at, status_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        taskNo,
        title.trim(),
        description?.trim() || null,
        category || 'CUSTOMER_SUPPORT',
        initialStatus === 'ESCALATED' ? 'CRITICAL' : cleanPriority,
        initialStatus,
        assignee?.full_name || null,
        assignee?.id || null,
        department || 'Support Desk',
        linkedCaseId || null,
        linkedEntityLabel?.trim() || null,
        dueDate || todayPlusDaysNairobiISO(3),
        req.auth!.fullName,
        now,
        now,
        initialStatus === 'COMPLETED' ? now : null,
        statusReason?.trim() || null
      );

      db.prepare(
        `INSERT INTO support_task_updates (id, task_id, author_name, event_type, body, created_at)
         VALUES (?, ?, ?, 'CREATED', ?, ?)`
      ).run(newId('stup'), id, req.auth!.fullName, `Task logged in status ${initialStatus} (${department || 'Support Desk'}).${statusReason?.trim() ? ' '+statusReason.trim() : ''}`, now);

      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'SUPPORT_TASK_CREATED', 'SUPPORT_TASK', ?, ?, 'Support task logged', ?)`
      ).run(newId('aud'), taskNo, req.auth!.userId, req.auth!.role, id, JSON.stringify(db.prepare('SELECT * FROM support_tasks WHERE id=?').get(id)), now);
    });

    const saved = db.prepare(`SELECT * FROM support_tasks WHERE id = ?`).get(id) as any;
    const updates = db.prepare(`SELECT * FROM support_task_updates WHERE task_id = ? ORDER BY created_at DESC, rowid DESC`).all(id);
    res.status(201).json({ task: { ...saved, updates } });
  }
);

operationsRouter.patch(
  '/support-tasks/:id',
  requirePortal('ADMIN'),
  requireSubmodule('support:tasks'),
  requireCapability('canEdit'),
  supportTextLimits({ assignedTo: 120, department: 120, dueDate: 10, statusReason: 1000 }),
  (req, res) => {
    const taskId = String(req.params.id);
    const { status, priority, assignedTo, department, dueDate, statusReason } = req.body as {
      status?: 'RECEIVED' | 'IN_PROGRESS' | 'ESCALATED' | 'REJECTED' | 'COMPLETED';
      priority?: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
      assignedTo?: string;
      department?: string;
      dueDate?: string;
      statusReason?: string;
    };
    if (status !== undefined && !SUPPORT_TASK_STATUSES.has(status)) {
      res.status(400).json({ error: `Invalid status: ${status}` });
      return;
    }
    if (priority !== undefined && !OPS_PRIORITIES.has(priority)) {
      res.status(400).json({ error: `Invalid priority: ${priority}` });
      return;
    }
    if (dueDate !== undefined && dueDate !== null && dueDate !== '' && !validTaskDate(dueDate)) {
      res.status(400).json({ error: 'dueDate must be YYYY-MM-DD' });
      return;
    }

    const db = getDb();
    const existing = db.prepare(`SELECT * FROM support_tasks WHERE id = ?`).get(taskId) as any;
    if (!existing) {
      res.status(404).json({ error: 'Support task not found' });
      return;
    }

    const nextStatus = status || existing.status;
    if ((nextStatus === 'ESCALATED' || nextStatus === 'REJECTED') && nextStatus !== existing.status && !statusReason?.trim()) {
      res.status(400).json({ error: `Mandatory reason is required when marking a task ${nextStatus}.` });
      return;
    }

    const now = nowNairobiISO();
    const nextPriority = priority || (nextStatus === 'ESCALATED' && existing.status !== nextStatus ? 'CRITICAL' : existing.priority);
    const assignee = assignedTo === undefined ? {id:existing.assigned_user_id,full_name:existing.assigned_to} : resolveTaskAssignee(db,assignedTo);
    if (assignee === undefined) return void res.status(400).json({error:'Choose an active support assignee from the directory.'});
    const nextAssigned = assignee?.full_name || null;
    const nextDept = department !== undefined ? department : existing.department;
    const nextDue = dueDate !== undefined ? dueDate || null : existing.due_date;
    const nextReason = statusReason !== undefined ? statusReason.trim() || null : nextStatus === existing.status ? existing.status_reason : null;
    const nextCompleted = nextStatus === 'COMPLETED' ? existing.completed_at || now : null;

    runInTx(db, () => {
      db.prepare(
        `UPDATE support_tasks
         SET status = ?, priority = ?, assigned_to = ?, assigned_user_id = ?, assigned_staff_id = ?, department = ?, due_date = ?, status_reason = ?, updated_at = ?, completed_at = ?
         WHERE id = ?`
      ).run(nextStatus, nextPriority, nextAssigned, assignee?.id || null, assignedTo === undefined ? existing.assigned_staff_id : null, nextDept, nextDue, nextReason, now, nextCompleted, taskId);

      const eventType =
        nextStatus === existing.status ? 'ASSIGNMENT' : nextStatus === 'ESCALATED'
          ? 'ESCALATION'
          : nextStatus === 'REJECTED'
            ? 'REJECTION'
            : nextStatus === 'COMPLETED'
              ? 'COMPLETION'
              : nextStatus !== existing.status
                ? 'STATUS_CHANGE'
                : 'ASSIGNMENT';

      const parts: string[] = [];
      if (nextStatus !== existing.status) parts.push(`Status: ${existing.status} → ${nextStatus}`);
      if (nextPriority !== existing.priority) parts.push('Priority: '+existing.priority+' → '+nextPriority);
      if (nextDue !== existing.due_date) parts.push('Due date: '+(existing.due_date || 'None')+' → '+(nextDue || 'None'));
      if (nextDept !== existing.department) parts.push('Department: '+nextDept);
      if (nextAssigned !== existing.assigned_to || (assignee?.id || null)!==existing.assigned_user_id) parts.push(`Assignee: ${nextAssigned || 'Unassigned'}`);
      if (statusReason?.trim()) parts.push(statusReason.trim());
      if (parts.length > 0) {
        db.prepare(
          `INSERT INTO support_task_updates (id, task_id, author_name, event_type, body, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(newId('stup'), taskId, req.auth!.fullName, eventType, parts.join(' · '), now);
      }

      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'SUPPORT_TASK_UPDATED', 'SUPPORT_TASK', ?, ?, ?, ?, ?)`
      ).run(
        newId('aud'),
        existing.task_no,
        req.auth!.userId,
        req.auth!.role,
        taskId,
        JSON.stringify(existing),
        JSON.stringify(db.prepare('SELECT * FROM support_tasks WHERE id=?').get(taskId)),
        statusReason?.trim() || 'Task updated',
        now
      );
    });

    const updated = db.prepare(`SELECT * FROM support_tasks WHERE id = ?`).get(taskId) as any;
    const updates = db.prepare(`SELECT * FROM support_task_updates WHERE task_id = ? ORDER BY created_at DESC, rowid DESC`).all(taskId);
    res.json({ task: { ...updated, updates } });
  }
);

operationsRouter.post(
  '/support-tasks/:id/notes',
  requirePortal('ADMIN'),
  requireSubmodule('support:tasks'),
  requireCapability('canEdit'),
  supportTextLimits({ body: 2000 }),
  (req, res) => {
    const taskId = String(req.params.id);
    const { body } = req.body as { body: string };
    if (!body?.trim()) {
      res.status(400).json({ error: 'Update note body is required' });
      return;
    }
    const db = getDb();
    const existing = db.prepare(`SELECT id, task_no FROM support_tasks WHERE id = ?`).get(taskId) as { id: string; task_no: string } | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Support task not found' });
      return;
    }
    const now = nowNairobiISO();
    const id = newId('stup');
    runInTx(db, () => {
      db.prepare(
        `INSERT INTO support_task_updates (id, task_id, author_name, event_type, body, created_at)
         VALUES (?, ?, ?, 'COMMENT', ?, ?)`
      ).run(id, taskId, req.auth!.fullName, body.trim(), now);
      db.prepare(`UPDATE support_tasks SET updated_at = ? WHERE id = ?`).run(now, taskId);
      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'SUPPORT_TASK_NOTE_ADDED', 'SUPPORT_TASK', ?, ?, ?)`
      ).run(newId('aud'), existing.task_no, req.auth!.userId, req.auth!.role, taskId, body.trim(), now);
    });
    res.status(201).json({ update: db.prepare(`SELECT * FROM support_task_updates WHERE id = ?`).get(id) });
  }
);

function statutoryDueDateFor(periodLabel: string): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodLabel)) {
    throw new Error('periodLabel must be in valid YYYY-MM format');
  }
  const [yStr, mStr] = periodLabel.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const nextMonth = m === 12 ? 1 : m + 1;
  const nextYear = m === 12 ? y + 1 : y;
  return `${nextYear}-${String(nextMonth).padStart(2, '0')}-09`;
}

operationsRouter.get(
  '/internal-hr',
  requirePortal('ADMIN'),
  requireSubmodule('hr:staff', 'hr:advances', 'hr:payroll', 'hr:statutory'),
  (req, res) => {
    const db = getDb();
    ensureChartOfAccounts(db);
    const staff = db
      .prepare(
        `SELECT st.*,
           (SELECT CASE WHEN EXISTS (SELECT 1 FROM staff_portal_access a WHERE a.registration_id=r.id) THEN 'Staff access enabled'
               WHEN r.expires_ms<=? THEN 'Invitation expired'
               WHEN r.delivery_id IS NOT NULL THEN 'Invitation sent' ELSE 'Awaiting invitation' END
            FROM staff_registrations r WHERE r.staff_id=st.id) AS registration_status,
           (SELECT MIN(created_at) FROM audit_events WHERE entity_id=st.id AND action='INTERNAL_STAFF_CREATED') AS registered_at,
           (SELECT COALESCE(SUM(a.requested_amount_cents), 0)
              FROM internal_salary_advances a
             WHERE a.staff_id = st.id AND a.status = 'DISBURSED') AS active_advance_cents
         FROM internal_staff st
         ORDER BY CASE st.status WHEN 'ACTIVE' THEN 0 WHEN 'ON_LEAVE' THEN 1 ELSE 2 END, st.staff_no`
      )
      .all(Date.now())
      .map((s: any) => {
        const calc = calculateKenyaPayroll(Number(s.gross_salary_cents));
        const terms=internalTerms(db,s.id,calc.netSalaryCents,Number(s.active_advance_cents));
        return {
          ...s,
          paye_cents: calc.payeCents,
          nssf_cents: calc.nssfCents,
          shif_cents: calc.shifCents,
          ahl_cents: calc.ahlCents,
          statutory_deductions_cents: calc.totalStatutoryCents,
          net_salary_cents: calc.netSalaryCents,
          salary_limit_cents: s.status==='ACTIVE'?terms.cap:0,
          advance_fee_bps: terms.feeBps, manual_needed: terms.missingManual,
          available_advance_cents: s.status==='ACTIVE'?terms.free:0,
        };
      });

  const advances = db
    .prepare(
      `SELECT a.*, st.staff_no, st.department, pr.run_no AS payroll_run_no,
              (SELECT r.value_date FROM reconciliation_entries r JOIN payment_instructions p ON p.id=r.matched_entity_id WHERE p.source_type='STAFF_ADVANCE' AND p.source_id=a.id LIMIT 1) AS disbursement_date,
              (SELECT pi.provider_ref FROM payment_instructions pi WHERE pi.source_type='STAFF_ADVANCE' AND pi.source_id=a.id AND pi.status='SUCCESS' ORDER BY pi.created_at DESC, pi.id DESC LIMIT 1) AS provider_ref
       FROM internal_salary_advances a
       LEFT JOIN internal_staff st ON st.id = a.staff_id
       LEFT JOIN internal_payroll_runs pr ON pr.id = a.payroll_run_id
       ORDER BY a.requested_at DESC`
    )
    .all();

  const rawRuns = db.prepare(`SELECT * FROM internal_payroll_runs ORDER BY created_at DESC`).all() as any[];
  const allLines = db.prepare(`SELECT l.*, (SELECT pi.provider_ref FROM payment_instructions pi WHERE pi.source_type='INTERNAL_SALARY' AND pi.source_id=l.id AND pi.status='SUCCESS' ORDER BY pi.created_at DESC, pi.id DESC LIMIT 1) AS settlement_ref FROM internal_payroll_lines l ORDER BY l.staff_no ASC`).all() as any[];
  const linesByRun = new Map<string, any[]>();
  for (const l of allLines) {
    const arr = linesByRun.get(l.run_id) || [];
    arr.push(l);
    linesByRun.set(l.run_id, arr);
  }
  const payrollRuns = rawRuns.map((r) => ({ ...r, lines: linesByRun.get(r.id) || [] }));

  const remittances = db
    .prepare(
      `SELECT r.*, pr.run_no
       FROM internal_statutory_remittances r
       LEFT JOIN internal_payroll_runs pr ON pr.id = r.run_id
       ORDER BY CASE r.status WHEN 'PENDING' THEN 0 ELSE 1 END, r.due_date ASC, r.created_at DESC`
    )
    .all() as any[];

  const activeStaff = staff.filter((s) => s.status === 'ACTIVE');
  const tb = getTrialBalance(db);
  const gl2130 = tb.accounts.find((a) => a.code === '2130')?.net_balance_cents ?? 0;
  const pendingRemits = remittances.filter((r) => r.status === 'PENDING');
  const paidRemits = remittances.filter((r) => r.status === 'PAID');
  const openAdvs = advances.filter((a: any) => a.status === 'DISBURSED');
  const settledAdvs = advances.filter((a: any) => a.status === 'DEDUCTED_IN_PAYROLL');

  const summary = {
    activeStaffCount: activeStaff.length,
    totalStaffCount: staff.length,
    nssfMonthlyMaxCents: calculateKenyaPayroll(100_000_000).nssfCents,
    monthlyGrossCents: activeStaff.reduce((s, m) => s + Number(m.gross_salary_cents || 0), 0),
    monthlyPayeCents: activeStaff.reduce((s, m) => s + Number(m.paye_cents || 0), 0),
    monthlyNssfCents: activeStaff.reduce((s, m) => s + Number(m.nssf_cents || 0), 0),
    monthlyShifCents: activeStaff.reduce((s, m) => s + Number(m.shif_cents || 0), 0),
    monthlyAhlCents: activeStaff.reduce((s, m) => s + Number(m.ahl_cents || 0), 0),
    monthlyStatutoryCents: activeStaff.reduce((s, m) => s + Number(m.statutory_deductions_cents || 0), 0),
    monthlyNetBeforeAdvCents: activeStaff.reduce((s, m) => s + Number(m.net_salary_cents || 0), 0),
    openAdvancesCount: openAdvs.length,
    openAdvancesCents: openAdvs.reduce((s: number, a: any) => s + Number(a.requested_amount_cents || 0), 0),
    settledAdvancesCount: settledAdvs.length,
    settledAdvancesCents: settledAdvs.reduce((s: number, a: any) => s + Number(a.requested_amount_cents || 0), 0),
    totalAvailableAdvanceHeadroomCents: activeStaff.reduce(
      (s, m) => s + Number(m.available_advance_cents || 0),
      0
    ),
    pendingRemittancesCount: pendingRemits.length,
    pendingRemittancesCents: pendingRemits.reduce((s, r) => s + Number(r.amount_cents || 0), 0),
    paidRemittancesCount: paidRemits.length,
    paidRemittancesCents: paidRemits.reduce((s, r) => s + Number(r.amount_cents || 0), 0),
    gl2130BalanceCents: gl2130,
    completedRunsCount: payrollRuns.length,
  };

  const access = req.auth!.access;
  const showPeople = isSubmoduleAllowed(access, 'hr:staff', 'hr:advances', 'hr:payroll');
  const staffChangeRequests = isSubmoduleAllowed(access, 'hr:staff') ? db.prepare(`SELECT r.id, r.staff_id, r.summary_json, r.status, r.requested_by,
      r.requested_by_name, r.requested_at, r.decided_by_name, r.decided_at, r.decision_notes, st.staff_no, st.full_name
    FROM internal_staff_change_requests r JOIN internal_staff st ON st.id=r.staff_id
    ORDER BY CASE r.status WHEN 'PENDING' THEN 0 ELSE 1 END, r.requested_at DESC LIMIT 50`).all() : [];
  res.json({
    staff: showPeople ? staff : [],
    advances: showPeople ? advances : [],
    payrollRuns: isSubmoduleAllowed(access, 'hr:payroll') ? payrollRuns : [],
    remittances: isSubmoduleAllowed(access, 'hr:statutory') ? remittances : [],
    staffChangeRequests,
    summary,
  });
});

function duplicateStaffIdentity(db: ReturnType<typeof getDb>, id: string, email?: string, nationalId?: string, kraPin?: string) {
  return db.prepare(`SELECT 1 FROM internal_staff WHERE id <> ? AND (
    (email IS NOT NULL AND TRIM(email) <> '' AND UPPER(TRIM(email)) = UPPER(?)) OR
    (national_id IS NOT NULL AND TRIM(national_id) <> '' AND national_id = ?) OR
    (kra_pin IS NOT NULL AND TRIM(kra_pin) <> '' AND UPPER(TRIM(kra_pin)) = UPPER(?))) LIMIT 1`)
    .get(id, email?.trim() || '', nationalId?.trim() || '', kraPin?.trim() || '');
}

operationsRouter.post(
  '/internal-hr/staff',
  requirePortal('ADMIN'),
  requireSubmodule('hr:staff'),
  requireCapability('canAdd'),
  (req, res) => {
    const {
      fullName,
      email,
      phone,
      nationalId,
      kraPin,
      department,
      jobTitle,
      payoutChannel,
      payoutAccount,
      bankName,
      grossSalaryKes,
      leaveBalanceDays,
    } = req.body as {
      fullName: string;
      email?: string;
      phone?: string;
      nationalId?: string;
      kraPin?: string;
      department: string;
      jobTitle: string;
      payoutChannel?: 'BANK' | 'MPESA';
      payoutAccount?: string;
      bankName?: string;
      grossSalaryKes: number;
      leaveBalanceDays?: number;
    };
    const textError = staffTextError(req.body || {});
    if (textError) return void res.status(400).json({ error: textError });
    const parsedGross = Number(grossSalaryKes);
    const parsedLeave = leaveBalanceDays !== undefined ? Number(leaveBalanceDays) : 21;
    const resolvedChannel = payoutChannel || 'BANK';
    if (
      !fullName?.trim() ||
      !department?.trim() ||
      !jobTitle?.trim() ||
      !Number.isFinite(parsedGross) ||
      parsedGross < 1000 || !Number.isSafeInteger(kesToCents(parsedGross)) || kesToCents(parsedGross) / 100 !== parsedGross ||
      !Number.isFinite(parsedLeave) ||
      parsedLeave < 0 ||
      !['ACTIVE','ON_LEAVE','SUSPENDED','EXITED'].includes(req.body.status || 'ACTIVE') ||
      !['BANK', 'MPESA'].includes(resolvedChannel)
    ) {
      res.status(400).json({
        error: 'Valid fullName, department, jobTitle, payoutChannel (BANK|MPESA), leaveBalanceDays >= 0, and grossSalaryKes >= 1,000 are required.',
      });
      return;
    }

    const db = getDb();
    if (duplicateStaffIdentity(db, '', email, nationalId, kraPin)) return void res.status(409).json({ error: 'An employee already uses this email, national ID or KRA PIN.' });
    const cnt = (db.prepare("SELECT COALESCE(MAX(CAST(SUBSTR(staff_no, 8) AS INTEGER)), 0) AS cnt FROM internal_staff WHERE staff_no LIKE 'RC-INT-%'").get() as { cnt: number }).cnt;
    const id = newId('stf');
    const staffNo = `RC-INT-${String(cnt + 1).padStart(3, '0')}`;
    const calc = calculateKenyaPayroll(kesToCents(parsedGross));
    const now = nowNairobiISO();

    runInTx(db, () => {
      db.prepare(
        `INSERT INTO internal_staff (
          id, staff_no, full_name, email, phone, national_id, kra_pin, department, job_title,
          payout_channel, payout_account, bank_name, gross_salary_cents,
          paye_cents, nssf_cents, shif_cents, ahl_cents, statutory_deductions_cents, net_salary_cents,
          leave_balance_days, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        staffNo,
        fullName.trim(),
        email?.trim() || null,
        phone?.trim() || null,
        nationalId?.trim() || null,
        kraPin?.trim().toUpperCase() || null,
        department.trim(),
        jobTitle.trim(),
        resolvedChannel,
        payoutAccount?.trim() || null,
        bankName?.trim() || null,
        calc.grossCents,
        calc.payeCents,
        calc.nssfCents,
        calc.shifCents,
        calc.ahlCents,
        calc.totalStatutoryCents,
        calc.netSalaryCents,
        parsedLeave,
        req.body.status || 'ACTIVE'
      );

      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'INTERNAL_STAFF_CREATED', 'INTERNAL_STAFF', ?, ?, ?, ?)`
      ).run(
        newId('aud'),
        staffNo,
        req.auth!.userId,
        req.auth!.role,
        id,
        JSON.stringify({ staffNo, fullName: fullName.trim(), department: department.trim(), grossCents: calc.grossCents }),
        `Onboarded internal staff ${staffNo} (${fullName.trim()})`,
        now
      );
    });

    res.status(201).json({ staffMember: db.prepare(`SELECT * FROM internal_staff WHERE id = ?`).get(id), breakdown: calc });
  }
);

type StaffPatch = {
  fullName?: string; email?: string; phone?: string; nationalId?: string; kraPin?: string;
  department?: string; jobTitle?: string; payoutChannel?: 'BANK' | 'MPESA'; payoutAccount?: string;
  bankName?: string; grossSalaryKes?: number; leaveBalanceDays?: number;
  status?: 'ACTIVE' | 'ON_LEAVE' | 'SUSPENDED' | 'EXITED';
};
type StaffActor = { userId: string; role: string; fullName: string; email?: string };

const STAFF_TEXT_LIMITS: Array<[keyof StaffPatch, number, string]> = [
  ['fullName', 120, 'Full name'], ['email', 254, 'Email'], ['phone', 20, 'Phone'], ['nationalId', 20, 'National ID'],
  ['kraPin', 20, 'KRA PIN'], ['department', 120, 'Department'], ['jobTitle', 120, 'Job title'],
  ['payoutAccount', 60, 'Payout account'], ['bankName', 120, 'Bank name'],
];
/** Rejects non-string or over-long staff profile text so payroll and payslip records stay well-formed. */
export function staffTextError(b: Record<string, unknown>): string | null {
  for (const [key, max, label] of STAFF_TEXT_LIMITS) {
    const v = b[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') return `${label} must be text.`;
    if (v.trim().length > max) return `${label} must be ${max} characters or fewer.`;
  }
  if (typeof b.email === 'string' && b.email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email.trim())) return 'Enter a valid email address.';
  return null;
}

/** Pay and payout-account changes are the classic payroll-fraud path, so they need a second approver. */
function staffPayChanges(existing: any, b: StaffPatch) {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const norm = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim());
  if (b.grossSalaryKes !== undefined && kesToCents(Number(b.grossSalaryKes)) !== Number(existing.gross_salary_cents))
    changes.grossSalaryKes = { from: Number(existing.gross_salary_cents) / 100, to: Number(b.grossSalaryKes) };
  if (b.payoutChannel !== undefined && b.payoutChannel !== (existing.payout_channel || 'BANK'))
    changes.payoutChannel = { from: existing.payout_channel || 'BANK', to: b.payoutChannel };
  if (b.payoutAccount !== undefined && norm(b.payoutAccount) !== norm(existing.payout_account))
    changes.payoutAccount = { from: existing.payout_account || '', to: norm(b.payoutAccount) };
  if (b.bankName !== undefined && norm(b.bankName) !== norm(existing.bank_name))
    changes.bankName = { from: existing.bank_name || '', to: norm(b.bankName) };
  return changes;
}

function updateInternalStaff(db: ReturnType<typeof getDb>, staffId: string, b: StaffPatch, actor: StaffActor,
  approval?: { requestId: string; requestedBy: string; requestedByName: string }): { status: number; body: unknown } {
  const textError = staffTextError(b as Record<string, unknown>);
  if (textError) return { status: 400, body: { error: textError } };
    const existing = db.prepare(`SELECT * FROM internal_staff WHERE id = ?`).get(staffId) as any;
    if (!existing) {
      return { status: 404, body: { error: 'Internal staff member not found' } };
    }
    if (existing.status==='ONBOARDING' && db.prepare('SELECT 1 FROM staff_registrations WHERE staff_id=?').get(staffId))
      return { status: 409, body: {error:'Finish onboarding before changing this payroll profile.'} };
    if (duplicateStaffIdentity(db, staffId, b.email, b.nationalId, b.kraPin)) return { status: 409, body: { error: 'An employee already uses this email, national ID or KRA PIN.' } };
    if ([b.fullName, b.department, b.jobTitle].some(value => value !== undefined && !value.trim())) return { status: 400, body: { error: 'Name, department and job title cannot be blank.' } };
    if (b.payoutChannel !== undefined && !['BANK', 'MPESA'].includes(b.payoutChannel)) {
      return { status: 400, body: { error: 'payoutChannel must be BANK or MPESA.' } };
    }
    if (b.status !== undefined && !['ACTIVE', 'ON_LEAVE', 'SUSPENDED', 'EXITED'].includes(b.status)) {
      return { status: 400, body: { error: 'status must be ACTIVE, ON_LEAVE, SUSPENDED, or EXITED.' } };
    }
    if (b.leaveBalanceDays !== undefined && (!Number.isFinite(Number(b.leaveBalanceDays)) || Number(b.leaveBalanceDays) < 0)) {
      return { status: 400, body: { error: 'leaveBalanceDays must be a finite non-negative number.' } };
    }

    let nextGrossCents = Number(existing.gross_salary_cents);
    if (b.grossSalaryKes !== undefined) {
      const g = Number(b.grossSalaryKes);
      if (!Number.isFinite(g) || g < 1000 || !Number.isSafeInteger(kesToCents(g)) || kesToCents(g) / 100 !== g) {
        return { status: 400, body: { error: 'grossSalaryKes must be a finite number >= 1,000 KES.' } };
      }
      nextGrossCents = kesToCents(g);
    }

    const calc = calculateKenyaPayroll(nextGrossCents);
    const activeAdvSum = (
      db
        .prepare(`SELECT COALESCE(SUM(requested_amount_cents), 0) AS total FROM internal_salary_advances WHERE staff_id = ? AND status = 'DISBURSED'`)
        .get(staffId) as { total: number }
    ).total;
    if (calc.netSalaryCents < activeAdvSum) {
      return { status: 400, body: {
        error: `Cannot reduce net salary (${calc.netSalaryCents / 100} KES) below open unsettled staff advances (${activeAdvSum / 100} KES).`,
      } };
    }


  const payChanges = staffPayChanges(existing, b);
  if (!approval && db.prepare("SELECT 1 FROM internal_staff_change_requests WHERE staff_id=? AND status='PENDING'").get(staffId))
    return { status: 409, body: { error: 'A pay or payout-account change for this employee is waiting for approval. Approve or reject it before editing again.' } };
  if (!approval && Object.keys(payChanges).length) {
    const requestId = newId('scr');
    const now = nowNairobiISO();
    runInTx(db, () => {
      db.prepare(`INSERT INTO internal_staff_change_requests (id, staff_id, changes_json, summary_json, status, requested_by, requested_by_name, requested_at)
        VALUES (?, ?, ?, ?, 'PENDING', ?, ?, ?)`).run(requestId, staffId, JSON.stringify(b), JSON.stringify(payChanges), actor.userId, actor.fullName, now);
      db.prepare(`INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
        VALUES (?, ?, ?, ?, 'ADMIN', 'INTERNAL_STAFF_PAY_CHANGE_REQUESTED', 'INTERNAL_STAFF', ?, ?, ?, ?, ?)`).run(newId('aud'), existing.staff_no, actor.userId, actor.role,
        staffId, null, JSON.stringify({ requestId, changes: payChanges }), 'Pay or payout-account change submitted for approval', now);
    });
    return { status: 202, body: { pendingApproval: true, requestId, changes: payChanges,
      message: 'Pay and payout-account changes need a different approver. Nothing has changed yet.' } };
  }

    runInTx(db, () => {
    db.prepare(
      `UPDATE internal_staff
       SET full_name = ?, email = ?, phone = ?, national_id = ?, kra_pin = ?,
           department = ?, job_title = ?, payout_channel = ?, payout_account = ?, bank_name = ?,
           gross_salary_cents = ?, paye_cents = ?, nssf_cents = ?, shif_cents = ?, ahl_cents = ?,
           statutory_deductions_cents = ?, net_salary_cents = ?, leave_balance_days = ?, status = ?
       WHERE id = ?`
    ).run(
      b.fullName?.trim() || existing.full_name,
      b.email !== undefined ? b.email.trim() || null : existing.email,
      b.phone !== undefined ? b.phone.trim() || null : existing.phone,
      b.nationalId !== undefined ? b.nationalId.trim() || null : existing.national_id,
      b.kraPin !== undefined ? b.kraPin.trim().toUpperCase() || null : existing.kra_pin,
      b.department?.trim() || existing.department,
      b.jobTitle?.trim() || existing.job_title,
      b.payoutChannel || existing.payout_channel || 'BANK',
      b.payoutAccount !== undefined ? b.payoutAccount.trim() || null : existing.payout_account,
      b.bankName !== undefined ? b.bankName.trim() || null : existing.bank_name,
      calc.grossCents,
      calc.payeCents,
      calc.nssfCents,
      calc.shifCents,
      calc.ahlCents,
      calc.totalStatutoryCents,
      calc.netSalaryCents,
      b.leaveBalanceDays !== undefined ? Number(b.leaveBalanceDays) : existing.leave_balance_days,
      b.status || existing.status,
      staffId
    );

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', 'INTERNAL_STAFF_UPDATED', 'INTERNAL_STAFF', ?, ?, ?, ?, ?)`
    ).run(
      newId('aud'),
      existing.staff_no,
      actor.userId,
      actor.role,
      staffId,
      JSON.stringify({ gross: existing.gross_salary_cents, status: existing.status, leave: existing.leave_balance_days }),
      JSON.stringify({ gross: calc.grossCents, status: b.status || existing.status, leave: b.leaveBalanceDays ?? existing.leave_balance_days }),
      approval ? `Pay/bank change approved by ${actor.fullName} (requested by ${approval.requestedByName})` : 'Internal staff HR/compensation update',
      nowNairobiISO()
    );

    });

  return { status: 200, body: { staffMember: db.prepare(`SELECT * FROM internal_staff WHERE id = ?`).get(staffId), breakdown: calc } };
}

operationsRouter.patch(
  '/internal-hr/staff/:id',
  requirePortal('ADMIN'),
  requireSubmodule('hr:staff'),
  requireCapability('canEdit'),
  (req, res) => {
    const out = updateInternalStaff(getDb(), String(req.params.id), (req.body || {}) as StaffPatch, req.auth!);
    res.status(out.status).json(out.body);
  }
);

operationsRouter.post(
  '/internal-hr/staff-changes/:id/decide',
  requirePortal('ADMIN'),
  requireSubmodule('hr:staff'),
  requireCapability('canApprove'),
  (req, res) => {
    const { decision, notes } = (req.body || {}) as { decision?: string; notes?: unknown };
    if (decision !== 'APPROVE' && decision !== 'REJECT') return void res.status(400).json({ error: 'decision must be APPROVE or REJECT.' });
    if (notes !== undefined && (typeof notes !== 'string' || notes.length > 1000)) return void res.status(400).json({ error: 'Notes must be text of 1,000 characters or fewer.' });
    const cleanNotes = typeof notes === 'string' ? notes.trim() : '';
    if (decision === 'REJECT' && !cleanNotes) return void res.status(400).json({ error: 'Give a reason for rejecting this change.' });
    const db = getDb();
    const request = db.prepare('SELECT r.*, st.email AS staff_email, st.staff_no FROM internal_staff_change_requests r JOIN internal_staff st ON st.id=r.staff_id WHERE r.id=?')
      .get(String(req.params.id)) as any;
    if (!request) return void res.status(404).json({ error: 'Change request not found.' });
    if (request.status !== 'PENDING') return void res.status(409).json({ error: `This change request is already ${String(request.status).toLowerCase()}.` });
    if (request.staff_email && req.auth!.email && String(request.staff_email).trim().toLowerCase() === String(req.auth!.email).trim().toLowerCase())
      return void res.status(403).json({ error: 'You cannot approve a change to your own pay or payout account.' });
    const gate = runInTx(db, () => gateDecision(db, 'STAFF_PAY_CHANGE', request.id, req.auth!, request.requested_by, decision as 'APPROVE' | 'REJECT', request.changes_json));
    if ('respond' in gate) return void res.status(gate.respond.status).json(gate.respond.body);
    gate.proceed();
    const now = nowNairobiISO();
    const close = (status: string) => db.prepare(`UPDATE internal_staff_change_requests SET status=?, decided_by=?, decided_by_name=?, decided_at=?, decision_notes=? WHERE id=? AND status='PENDING'`)
      .run(status, req.auth!.userId, req.auth!.fullName, now, cleanNotes || null, request.id);
    if (decision === 'REJECT') {
      runInTx(db, () => {
        close('REJECTED');
        db.prepare(`INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
          VALUES (?, ?, ?, ?, 'ADMIN', 'INTERNAL_STAFF_PAY_CHANGE_REJECTED', 'INTERNAL_STAFF', ?, ?, ?, ?)`).run(newId('aud'), request.staff_no, req.auth!.userId, req.auth!.role,
          request.staff_id, JSON.stringify({ requestId: request.id }), cleanNotes, now);
      });
      return void res.json({ request: db.prepare('SELECT * FROM internal_staff_change_requests WHERE id=?').get(request.id) });
    }
    let out: { status: number; body: unknown } = { status: 500, body: { error: 'Change could not be applied.' } };
    runInTx(db, () => {
      out = updateInternalStaff(db, request.staff_id, JSON.parse(request.changes_json) as StaffPatch, req.auth!,
        { requestId: request.id, requestedBy: request.requested_by, requestedByName: request.requested_by_name });
      if (out.status === 200) close('APPROVED');
    });
    res.status(out.status).json(out.status === 200 ? { ...(out.body as object), request: db.prepare('SELECT * FROM internal_staff_change_requests WHERE id=?').get(request.id) } : out.body);
  }
);

/**
 * Internal MKASH Staff Salary Advance (strictly separate from External SME Employee Advances)
 * Recognise the gross receivable, net outbound evidence and company processing fee.
 */
operationsRouter.post(
  '/internal-hr/advances',
  requirePortal('ADMIN'),
  requireSubmodule('hr:advances', 'hr:staff'),
  requireCapability('canPay'),
  (req, res) => {
    const { staffId, amountKes, reason, payoutChannel } = req.body as {
      staffId: string;
      amountKes: number;
      reason?: string;
      payoutChannel?: 'BANK' | 'MPESA';
    };
    const parsedAmt = Number(amountKes);
    if (!staffId || !Number.isFinite(parsedAmt) || parsedAmt <= 0 || !Number.isSafeInteger(kesToCents(parsedAmt)) || kesToCents(parsedAmt) / 100 !== parsedAmt) {
      res.status(400).json({ error: 'staffId and positive finite amountKes are required' });
      return;
    }
    const db = getDb();
    ensureChartOfAccounts(db);
    const member = db.prepare(`SELECT * FROM internal_staff WHERE id = ?`).get(staffId) as any;
    if (!member) {
      res.status(404).json({ error: 'Internal staff member not found' });
      return;
    }
    if (member.status !== 'ACTIVE') {
      res.status(400).json({ error: `Staff member ${member.full_name} is ${member.status} and ineligible for salary advance.` });
      return;
    }
    if (member.email && req.auth!.email && String(member.email).trim().toLowerCase() === String(req.auth!.email).trim().toLowerCase())
      return void res.status(403).json({ error: 'You cannot record a salary advance to yourself. Another team member must record it.' });
    if (reason !== undefined && (typeof reason !== 'string' || reason.length > 500))
      return void res.status(400).json({ error: 'Reason must be text of 500 characters or fewer.' });
    if (req.body.providerRef !== undefined && (typeof req.body.providerRef !== 'string' || req.body.providerRef.length > 120))
      return void res.status(400).json({ error: 'Statement reference must be text of 120 characters or fewer.' });

    const channel = payoutChannel || member.payout_channel || 'BANK';
    if (!['BANK', 'MPESA'].includes(channel)) {
      res.status(400).json({ error: 'payoutChannel must be BANK or MPESA.' });
      return;
    }

    const netSalaryCents = calculateKenyaPayroll(Number(member.gross_salary_cents)).netSalaryCents;
    const activeSum = (
      db
        .prepare(`SELECT COALESCE(SUM(requested_amount_cents), 0) AS total FROM internal_salary_advances WHERE staff_id = ? AND status = 'DISBURSED'`)
        .get(staffId) as { total: number }
    ).total;
    const reqCents = kesToCents(parsedAmt);
    const terms=internalTerms(db,staffId,netSalaryCents,activeSum);
    if (!terms.feeReady) return void res.status(409).json({error:'Confirm the employer salary advance fee before recording a payout.'});
    if (terms.missingManual) return void res.status(400).json({error:'Approve a manual employee limit in Employer Credit Limits first.'});
    if (reqCents%100000 || reqCents>terms.free) return void res.status(400).json({error:'Request in KES 1,000 steps. Available '+formatKes(terms.free)+'.'});
    const feeCents=percentOfCents(reqCents,terms.feeBps),netCents=reqCents-feeCents;
    if(channel==='MPESA' && netCents%100) return void res.status(400).json({error:'Choose an amount with a whole-shilling M-Pesa payout or use bank transfer.'});

    const creditAcct = channel === 'MPESA' ? '1020' : '1010';
    const now = nowNairobiISO();
    const today = todayNairobiISO();

    return runInTx(db, () => {
      const reference = typeof req.body.providerRef === 'string' ? req.body.providerRef.trim() : '';
      const rail = channel === 'MPESA' ? 'MPESA' : 'BANK_TRANSFER';
      const account = channel === member.payout_channel ? member.payout_account : channel === 'MPESA' ? member.phone : null;
      if (!reference || !account) return void res.status(400).json({ error: 'Record the payout account on the staff profile and enter the imported outbound statement reference.' });
      const evidence = findOutboundEvidence(db, reference, rail, netCents, member.full_name, account, req.auth!.userId);
      if (!evidence) return void res.status(409).json({ error: 'No unique unused outbound statement matches this reference, amount, channel and staff member.' });
      const cnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM internal_salary_advances`).get() as { cnt: number }).cnt;
      const id = newId('isa');
      const advNo = `INT-SA-${today.slice(0, 4)}-${String(cnt + 1).padStart(4, '0')}`;

      db.prepare(
        `INSERT INTO internal_salary_advances (
          id, advance_no, staff_id, staff_name, net_salary_snapshot_cents, one_third_limit_cents,
          requested_amount_cents, fee_cents, net_payout_cents, payout_channel, reason, status, approved_by, requested_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DISBURSED', ?, ?)`
      ).run(
        id,
        advNo,
        member.id,
        member.full_name,
        netSalaryCents,
        terms.cap,
        reqCents,
        feeCents,
        netCents,
        channel,
        reason?.trim() || 'Internal staff salary advance',
        req.auth!.userId,
        now
      );

      const instructionId = newId('pay');
      db.prepare(
        `INSERT INTO payment_instructions (id, idempotency_key, direction, channel, source_type, source_id, counterparty_name, account_ref, amount_cents, provider_ref, status, created_by, created_at, updated_at)
         VALUES (?, ?, 'OUTBOUND', ?, 'STAFF_ADVANCE', ?, ?, ?, ?, ?, 'SUCCESS', ?, ?, ?)`
      ).run(instructionId, 'staff_advance:' + id, channel === 'MPESA' ? 'MPESA_B2C' : rail, id, member.full_name, account, netCents, evidence.statement_ref, req.auth!.userId, now, now);
      matchOutboundEvidence(db, evidence.id, instructionId, req.auth!.userId);
      const statement = db.prepare('SELECT value_date FROM reconciliation_entries WHERE id = ?').get(evidence.id) as { value_date: string };
      postJournal(db, {
        sourceModule: 'INTERNAL_PAYROLL',
        sourceEventId: id,
        description: `Internal Staff Salary Advance ${advNo} to ${member.full_name} (${channel})`,
        postedBy: req.auth!.userId,
        postingDate: statement.value_date,
        lines: [
          { accountCode: '1260', debitCents: reqCents, subledgerRef: `STAFF:${member.staff_no}`, memo: 'Internal staff advance disbursed' },
          { accountCode: '4010', creditCents: feeCents, subledgerRef: advNo, memo:'Salary advance processing fee' },
          { accountCode: creditAcct, creditCents: netCents, subledgerRef: advNo, memo: `${channel} disbursement to internal staff` },
        ],
      });

      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'INTERNAL_ADVANCE_DISBURSED', 'INTERNAL_SALARY_ADVANCE', ?, ?, ?, ?)`
      ).run(
        newId('aud'),
        advNo,
        req.auth!.userId,
        req.auth!.role,
        id,
        JSON.stringify({ staffId: member.id, staffNo: member.staff_no, amountCents: reqCents, channel, feeCents, netCents, feeBps:terms.feeBps, smeId:terms.sme, salaryLimitCents:terms.cap, statementId: evidence.id, providerRef: evidence.statement_ref, instructionId }),
        reason?.trim() || `Disbursed staff advance ${advNo} to ${member.full_name}`,
        now
      );

      res.status(201).json({ advance: db.prepare(`SELECT * FROM internal_salary_advances WHERE id = ?`).get(id) });
    });
  }
);

/**
 * Execute Monthly Internal Payroll Run (MKASH Staff)
 * Computes itemized Kenya PAYE/NSSF/SHIF/AHL, persists per-employee payslip lines,
 * auto-nets open internal staff salary advances, creates statutory remittance obligations,
 * and posts balanced double-entry GL journal (DR 5020 / CR 2130 + CR 1260 + CR 1010/1020).
 */
operationsRouter.post(
  '/internal-hr/payroll-runs',
  requirePortal('ADMIN'),
  requireSubmodule('hr:payroll'),
  requireCapability('canApprove'),
  (req, res) => {
    const { periodLabel, allowSupplemental, supplementalReason } = (req.body || {}) as {
      periodLabel?: string;
      allowSupplemental?: boolean;
      supplementalReason?: string;
    };
    const period = (periodLabel || todayNairobiISO().slice(0, 7)).trim();
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
      res.status(400).json({ error: 'periodLabel must be in YYYY-MM format (e.g., 2026-11).' });
      return;
    }

    const db = getDb();
    ensureChartOfAccounts(db);

    const closedPeriod = db
      .prepare(`SELECT status FROM accounting_periods WHERE period_key = ? AND status = 'CLOSED'`)
      .get(period) as { status: string } | undefined;
    if (closedPeriod) {
      res.status(400).json({ error: `Accounting period ${period} is CLOSED and locked. Reopen period before running internal payroll.` });
      return;
    }

    if (period < '2024-12' || period > '2027-01') {
      res.status(400).json({ error: 'Payroll rates have been verified for December 2024 through January 2027.' });
      return;
    }
    {
      const existingRun = db
        .prepare(`SELECT run_no FROM internal_payroll_runs WHERE period_label = ?`)
        .get(period) as { run_no: string } | undefined;
      if (existingRun) {
        res.status(409).json({
          error: `Internal payroll for period ${period} has already been executed (${existingRun.run_no}). Duplicate monthly payroll run blocked.`,
        });
        return;
      }
    }

    if (period < todayNairobiISO().slice(0, 7) && req.body?.reviewedHistoricalRoster !== true) {
      res.status(400).json({error:'Confirm the staff roster and pay for this historical period. Current pay and status are used because effective-dated employment records are unavailable.'});
      return;
    }
    const activeStaff = db.prepare(`SELECT st.* FROM internal_staff st WHERE status='ACTIVE' AND NOT EXISTS
      (SELECT 1 FROM audit_events e WHERE e.action='INTERNAL_STAFF_CREATED' AND e.entity_id=st.id AND substr(e.created_at,1,7)>?) ORDER BY staff_no`).all(period) as any[];
    if (activeStaff.length === 0) {
      res.status(400).json({ error: 'No active internal staff found to run payroll.' });
      return;
    }
    const selfSetUp = db.prepare(`SELECT st.full_name FROM internal_staff st WHERE st.status='ACTIVE' AND (
        EXISTS (SELECT 1 FROM audit_events e WHERE e.entity_id=st.id AND e.action='INTERNAL_STAFF_CREATED' AND e.actor_user_id=?
          AND e.created_at > COALESCE((SELECT MAX(created_at) FROM internal_payroll_runs), ''))
        OR EXISTS (SELECT 1 FROM internal_staff_change_requests c WHERE c.staff_id=st.id AND c.status='APPROVED' AND c.requested_by=?
          AND c.decided_at > COALESCE((SELECT MAX(created_at) FROM internal_payroll_runs), '')))
      ORDER BY st.staff_no LIMIT 3`).all(req.auth!.userId, req.auth!.userId) as Array<{ full_name: string }>;
    if (selfSetUp.length)
      return void res.status(403).json({ error: `You added or changed the pay of ${selfSetUp.map((r) => r.full_name).join(', ')}. A different approver must run this payroll.` });
    if (db.prepare("SELECT 1 FROM internal_staff_change_requests WHERE status='PENDING' LIMIT 1").get())
      return void res.status(409).json({ error: 'Approve or reject the pending pay and payout-account changes before running payroll.' });

    const openAdvances = db
      .prepare(`SELECT a.* FROM internal_salary_advances a WHERE a.status='DISBURSED' AND substr(COALESCE(
        (SELECT r.value_date FROM reconciliation_entries r JOIN payment_instructions p ON p.id=r.matched_entity_id
         WHERE p.source_type='STAFF_ADVANCE' AND p.source_id=a.id LIMIT 1), a.requested_at),1,7)<=? ORDER BY a.requested_at, a.id`)
      .all(period) as any[];
    const advByStaff = new Map<string, any[]>();
    for (const a of openAdvances) {
      const list = advByStaff.get(a.staff_id) || [];
      list.push(a);
      advByStaff.set(a.staff_id, list);
    }

    let totalGross = 0;
    let totalPaye = 0;
    let totalNssf = 0;
    let totalShif = 0;
    let totalAhl = 0;
    let totalStat = 0;
    let totalAdvDed = 0;
    let totalNetPayout = 0;
    const settledAdvanceIds: string[] = [];

    const computedLines = activeStaff.map((m) => {
      const calc = calculateKenyaPayroll(Number(m.gross_salary_cents || 0), period);
      let remainingNet = calc.netSalaryCents;
      let staffAdv = 0;
      for (const a of advByStaff.get(m.id) || []) {
        const amt = Number(a.requested_amount_cents || 0);
        if (amt > 0 && amt <= remainingNet) {
          remainingNet -= amt;
          staffAdv += amt;
          settledAdvanceIds.push(a.id);
        }
      }
      const netPayout = calc.netSalaryCents - staffAdv;

      totalGross += calc.grossCents;
      totalPaye += calc.payeCents;
      totalNssf += calc.nssfCents;
      totalShif += calc.shifCents;
      totalAhl += calc.ahlCents;
      totalStat += calc.totalStatutoryCents;
      totalAdvDed += staffAdv;
      totalNetPayout += netPayout;
      return { member: m, calc, staffAdv, netPayout };
    });

    const now = nowNairobiISO();
    const today = todayNairobiISO();
    const dueDate = statutoryDueDateFor(period);

    try {
      return runInTx(db, () => {
        const cnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM internal_payroll_runs`).get() as { cnt: number }).cnt;
        const runId = newId('ipr');
        const runNo = `INT-PR-${period}-${String(cnt + 1).padStart(2, '0')}`;

        db.prepare(
          `INSERT INTO internal_payroll_runs (
            id, run_no, period_label, staff_count, total_gross_cents,
            total_paye_cents, total_nssf_cents, total_shif_cents, total_ahl_cents,
            total_statutory_cents, total_advance_deduction_cents, total_net_payout_cents,
            status, run_by, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          runId,
          runNo,
          period,
          activeStaff.length,
          totalGross,
          totalPaye,
          totalNssf,
          totalShif,
          totalAhl,
          totalStat,
          totalAdvDed,
          totalNetPayout,
          totalNetPayout ? 'ACCRUED' : 'PAID',
          req.auth!.fullName,
          now
        );

        const lineStmt = db.prepare(
          `INSERT INTO internal_payroll_lines (
            id, run_id, period_label, staff_id, staff_no, full_name, department, job_title,
            kra_pin, payout_channel, payout_account, bank_name,
            gross_salary_cents, nssf_cents, shif_cents, ahl_cents, paye_cents,
            statutory_deductions_cents, advance_deduction_cents, net_payout_cents, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (const row of computedLines) {
          lineStmt.run(
            newId('ipl'),
            runId,
            period,
            row.member.id,
            row.member.staff_no,
            row.member.full_name,
            row.member.department,
            row.member.job_title,
            row.member.kra_pin || null,
            row.member.payout_channel || 'BANK',
            row.member.payout_account || null,
            row.member.bank_name || 'KCB Bank Kenya',
            row.calc.grossCents,
            row.calc.nssfCents,
            row.calc.shifCents,
            row.calc.ahlCents,
            row.calc.payeCents,
            row.calc.totalStatutoryCents,
            row.staffAdv,
            row.netPayout,
            now
          );
        }

        // Create itemized statutory remittance obligations due 9th of next month
        const remStmt = db.prepare(
          `INSERT INTO internal_statutory_remittances (id, run_id, period_label, authority, due_date, amount_cents, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?)`
        );
        const authorities: Array<['KRA_PAYE' | 'NSSF' | 'SHA_SHIF' | 'KRA_AHL', number]> = [
          ['KRA_PAYE', totalPaye],
          ['NSSF', 2 * totalNssf],
          ['SHA_SHIF', totalShif],
          ['KRA_AHL', 2 * totalAhl],
        ];
        for (const [auth, amt] of authorities) {
          if (amt > 0) remStmt.run(newId('rem'), runId, period, auth, dueDate, amt, now);
        }

        for (const advId of settledAdvanceIds) {
          db.prepare(
            `UPDATE internal_salary_advances SET status = 'DEDUCTED_IN_PAYROLL', payroll_run_id = ?, settled_at = ? WHERE id = ?`
          ).run(runId, now, advId);
        }

        const lines: Array<{ accountCode: string; debitCents?: number; creditCents?: number; subledgerRef?: string; memo?: string }> = [
          { accountCode: '5020', debitCents: totalGross + totalNssf + totalAhl, subledgerRef: runNo, memo: `MKASH gross payroll and employer NSSF/AHL ${period}` },
          { accountCode: '2130', creditCents: totalStat + totalNssf + totalAhl, subledgerRef: runNo, memo: 'PAYE / NSSF / SHIF / AHL statutory deductions payable' },
        ];
        if (totalAdvDed > 0) {
          lines.push({
            accountCode: '1260',
            creditCents: totalAdvDed,
            subledgerRef: runNo,
            memo: 'Internal staff salary advances netted from payroll',
          });
        }
        if (totalNetPayout > 0) {
          lines.push({ accountCode: '2140', creditCents: totalNetPayout, subledgerRef: runNo, memo: 'Net salaries payable to staff' });
        }

        postJournal(db, {
          sourceModule: 'INTERNAL_PAYROLL',
          sourceEventId: runId,
          description: `Internal MKASH Payroll Run ${runNo} (${period})`,
          postedBy: req.auth!.userId,
          postingDate: new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5)), 0)).toISOString().slice(0, 10),
          lines,
        });

        db.prepare(
          `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
           VALUES (?, ?, ?, ?, 'ADMIN', 'INTERNAL_PAYROLL_EXECUTED', 'INTERNAL_PAYROLL_RUN', ?, ?, ?, ?)`
        ).run(
          newId('aud'),
          runNo,
          req.auth!.userId,
          req.auth!.role,
          runId,
          JSON.stringify({ runNo, period, staffCount: activeStaff.length, totalGross, totalStat, totalAdvDed, totalNetPayout, allowSupplemental: Boolean(allowSupplemental), reviewedHistoricalRoster: req.body?.reviewedHistoricalRoster === true }),
          supplementalReason?.trim() || `Executed internal payroll run ${runNo} (${period})`,
          now
        );

        const savedRun = db.prepare(`SELECT * FROM internal_payroll_runs WHERE id = ?`).get(runId) as any;
        const savedLines = db.prepare(`SELECT * FROM internal_payroll_lines WHERE run_id = ?`).all(runId);
        const savedRemits = db.prepare(`SELECT * FROM internal_statutory_remittances WHERE run_id = ?`).all(runId);

        res.status(201).json({
          payrollRun: { ...savedRun, lines: savedLines },
          remittances: savedRemits,
          nettedAdvancesCount: settledAdvanceIds.length,
        });
      });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Payroll run execution failed.' });
    }
  }
);

function evidenceForInternalPayment(
  db: ReturnType<typeof getDb>, sourceType: 'INTERNAL_SALARY' | 'INTERNAL_STATUTORY', sourceId: string,
  statementRef: string, rail: 'MPESA' | 'BANK_TRANSFER', amount: number, payee: string, account: string, actor: string
) {
  const evidence = findOutboundEvidence(db, statementRef, rail, amount, payee, account, actor);
  if (!evidence) throw new Error('Import an unmatched outbound statement for the same reference, channel, amount and payee.');
  const statement = db.prepare('SELECT value_date FROM reconciliation_entries WHERE id=?').get(evidence.id) as { value_date: string };
  const instructionId = newId('pay');
  const now = nowNairobiISO();
  db.prepare(`INSERT INTO payment_instructions
    (id,idempotency_key,direction,channel,source_type,source_id,counterparty_name,account_ref,amount_cents,provider_ref,status,created_by,created_at,updated_at)
    VALUES (?,?,'OUTBOUND',?,?,?,?,?,?,?,'SUCCESS',?,?,?)`).run(instructionId, sourceType+':'+sourceId, rail === 'MPESA' ? 'MPESA_B2C' : rail,
      sourceType, sourceId, payee, account, amount, evidence.statement_ref, actor, now, now);
  matchOutboundEvidence(db, evidence.id, instructionId, actor);
  return { statementId: evidence.id, providerRef: evidence.statement_ref, instructionId, valueDate: statement.value_date };
}

operationsRouter.post('/internal-hr/payroll-runs/:runId/lines/:lineId/settle', requirePortal('ADMIN'), requireSubmodule('hr:payroll'), requireCapability('canPay'), (req, res) => {
  const db = getDb();
  try {
    const result = runInTx(db, () => {
      const line = db.prepare(`SELECT l.*, r.status AS run_status, r.run_no FROM internal_payroll_lines l JOIN internal_payroll_runs r ON r.id=l.run_id
        WHERE l.run_id=? AND l.id=?`).get(String(req.params.runId), String(req.params.lineId)) as any;
      if (!line || !['ACCRUED','PARTIALLY_PAID'].includes(line.run_status) || line.net_payout_cents <= 0) throw new Error('No outstanding salary for this payroll line.');
      const rail = line.payout_channel === 'MPESA' ? 'MPESA' : 'BANK_TRANSFER';
      const evidence = evidenceForInternalPayment(db, 'INTERNAL_SALARY', line.id, String(req.body?.statementRef || ''), rail, line.net_payout_cents,
        line.full_name, line.payout_account || line.full_name, req.auth!.userId);
      postJournal(db, { sourceModule: 'INTERNAL_PAYROLL', sourceEventId: 'SAL-'+line.id, description: 'Salary settlement '+line.staff_no+' '+line.period_label,
        postingDate: evidence.valueDate, postedBy: req.auth!.userId, lines: [
          {accountCode:'2140', debitCents:line.net_payout_cents, subledgerRef:line.run_no},
          {accountCode:rail === 'MPESA' ? '1020' : '1010', creditCents:line.net_payout_cents, subledgerRef:evidence.providerRef}
        ] });
      const open = db.prepare(`SELECT l.id FROM internal_payroll_lines l WHERE run_id=? AND net_payout_cents>0 AND NOT EXISTS
        (SELECT 1 FROM payment_instructions p WHERE p.source_type='INTERNAL_SALARY' AND p.source_id=l.id AND p.status='SUCCESS') LIMIT 1`).get(line.run_id);
      db.prepare('UPDATE internal_payroll_runs SET status=? WHERE id=?').run(open ? 'PARTIALLY_PAID' : 'PAID', line.run_id);
      db.prepare(`INSERT INTO audit_events (id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,after_json,reason,created_at)
        VALUES (?,?,?,?,'ADMIN','INTERNAL_SALARY_SETTLED','INTERNAL_PAYROLL_LINE',?,?,?,?)`).run(newId('aud'),line.run_no,req.auth!.userId,req.auth!.role,line.id,
          JSON.stringify(evidence),'Matched salary payout to imported statement',nowNairobiISO());
      return evidence;
    });
    res.json(result);
  } catch (err) { res.status(400).json({error: err instanceof Error ? err.message : 'Salary payout could not be recorded.'}); }
});

/**
 * Settle Statutory Remittance (KRA PAYE, NSSF, SHA SHIF, Housing Levy)
 * Posts balanced GL journal DR 2130 Statutory Payable / CR 1010 Bank Settlement.
 */
operationsRouter.post(
  '/internal-hr/remittances/:id/pay',
  requirePortal('ADMIN'),
  requireSubmodule('hr:statutory'),
  requireCapability('canPay'),
  (req, res) => {
    const remId = String(req.params.id);
    const { referenceNo } = req.body as { referenceNo: string };
    const cleanRef = typeof referenceNo === 'string' ? referenceNo.trim() : '';
    if (cleanRef.length > 80) return void res.status(400).json({ error: 'Receipt reference must be 80 characters or fewer.' });
    if (!cleanRef) {
      res.status(400).json({ error: 'KRA iTax PRN / eCitizen receipt referenceNo is required' });
      return;
    }
    const db = getDb();
    ensureChartOfAccounts(db);
    const rem = db.prepare(`SELECT * FROM internal_statutory_remittances WHERE id = ?`).get(remId) as any;
    if (!rem) {
      res.status(404).json({ error: 'Statutory remittance record not found' });
      return;
    }
    if (rem.status === 'PAID') {
      res.status(400).json({ error: 'Statutory remittance is already marked PAID' });
      return;
    }

    const dupRef = db
      .prepare(`SELECT id, period_label FROM internal_statutory_remittances WHERE authority = ? AND UPPER(reference_no) = UPPER(?) AND status = 'PAID'`)
      .get(rem.authority, cleanRef) as { id: string; period_label: string } | undefined;
    if (dupRef) {
      res.status(409).json({
        error: `Receipt reference ${cleanRef} was already used to settle ${rem.authority} (${dupRef.period_label}).`,
      });
      return;
    }

    const now = nowNairobiISO();
    const today = todayNairobiISO();
    try {
      return runInTx(db, () => {
        const payees: Record<string,string> = { KRA_PAYE:'Kenya Revenue Authority', KRA_AHL:'Kenya Revenue Authority', NSSF:'National Social Security Fund', SHA_SHIF:'Social Health Authority' };
        const evidence = evidenceForInternalPayment(db, 'INTERNAL_STATUTORY', rem.id, String(req.body?.statementRef || cleanRef), 'BANK_TRANSFER',
          rem.amount_cents, payees[rem.authority], rem.authority, req.auth!.userId);
        db.prepare(
          `UPDATE internal_statutory_remittances SET status = 'PAID', reference_no = ?, paid_by = ?, paid_at = ? WHERE id = ?`
        ).run(cleanRef, req.auth!.fullName, now, remId);

        postJournal(db, {
          sourceModule: 'INTERNAL_PAYROLL',
          sourceEventId: `REM-${remId}`,
          description: `Statutory Remittance ${rem.authority} (${rem.period_label}) — Ref ${cleanRef}`,
          postedBy: req.auth!.userId,
          postingDate: evidence.valueDate,
          lines: [
            { accountCode: '2130', debitCents: rem.amount_cents, subledgerRef: `${rem.authority}:${rem.period_label}`, memo: `Clear ${rem.authority} statutory liability` },
            { accountCode: '1010', creditCents: rem.amount_cents, subledgerRef: cleanRef, memo: `Bank remittance to ${rem.authority}` },
          ],
        });

        db.prepare(
          `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
           VALUES (?, ?, ?, ?, 'ADMIN', 'STATUTORY_REMITTANCE_PAID', 'STATUTORY_REMITTANCE', ?, ?, ?, ?, ?)`
        ).run(
          newId('aud'),
          cleanRef,
          req.auth!.userId,
          req.auth!.role,
          remId,
          JSON.stringify({ status: 'PENDING' }),
          JSON.stringify({ status: 'PAID', authority: rem.authority, amountCents: rem.amount_cents, referenceNo: cleanRef, ...evidence }),
          `Settled ${rem.authority} remittance (${rem.period_label}) via ${cleanRef}`,
          now
        );

        res.json({ remittance: db.prepare(`SELECT * FROM internal_statutory_remittances WHERE id = ?`).get(remId) });
      });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Statutory remittance payment failed' });
    }
  }
);

operationsRouter.post(
  '/support-cases/:id/resolve',
  requirePortal('ADMIN'),
  requireSubmodule('support:cases'),
  requireCapability('canResolve'),
  supportTextLimits({ resolutionNotes: 2000 }),
  (req, res) => {
    const caseId = String(req.params.id);
    const db = getDb();
    const existing = db.prepare(`SELECT * FROM support_cases WHERE id = ?`).get(caseId) as any;
    if (!existing) {
      res.status(404).json({ error: 'Support case not found' });
      return;
    }
    if (['RESOLVED', 'CLOSED'].includes(existing.status)) return void res.status(409).json({ error: 'This case is already resolved or closed.' });
    const now = nowNairobiISO();
    const messageId = newId('cmsg');
    const note = (req.body as { resolutionNotes?: string } | undefined)?.resolutionNotes?.trim() || 'Resolved via Support Help Desk';
    runInTx(db, () => {
      db.prepare(`UPDATE support_cases SET status = 'RESOLVED', resolution_notes = ?, updated_at = ? WHERE id = ?`).run(
        note,
        now,
        caseId
      );
      db.prepare(
        `INSERT INTO support_case_messages (id, case_id, sender_name, sender_role, is_internal, channel, body, created_at)
         VALUES (?, ?, ?, ?, 1, 'INTERNAL', ?, ?)`
      ).run(messageId, caseId, req.auth!.fullName, req.auth!.role, `Status changed: ${existing.status} → RESOLVED · ${note}`, now);
      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'SUPPORT_CASE_RESOLVED', 'SUPPORT_CASE', ?, ?, ?, ?, ?)`
      ).run(
        newId('aud'),
        existing.case_no,
        req.auth!.userId,
        req.auth!.role,
        caseId,
        JSON.stringify({ status: existing.status }),
        JSON.stringify({ messageId, status: 'RESOLVED' }),
        note,
        now
      );
    });
    res.json({ caseItem: db.prepare(`SELECT * FROM support_cases WHERE id = ?`).get(caseId) });
  }
);

const MASKED_CONST_KEYS = new Set([
  'CONST_EMAIL_PASSWORD',
  'CONST_BOT_KEY',
  'CONST_FIREBASE_KEY',
  'CONST_DARAJA_CONSUMER_KEY',
  'CONST_DARAJA_SECRET_KEY',
  'CONST_DARAJA_PASSKEY',
  'CONST_DARAJA_SECURITY_CREDENTIAL',
  'CONST_DARAJA_WEBHOOK_SECRET',
  'CONST_TILIL_API_KEY',
]);
const SECRET_MASK = '••••••••••••';

function upsertConfigKey(
  db: ReturnType<typeof getDb>,
  key: string,
  value: string,
  category: string,
  description: string,
  owner: string,
  actorId: string,
  now: string
) {
  const existing = db.prepare(`SELECT key FROM config_register WHERE key = ?`).get(key);
  if (existing) {
    db.prepare(
      `UPDATE config_register SET value = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE key = ?`
    ).run(String(value), actorId, now, key);
  } else {
    db.prepare(
      `INSERT INTO config_register (key, value, category, description, version, owner, updated_by, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?)`
    ).run(key, String(value), category, description, owner, actorId, now);
  }
}

function sanitizeConfigRow(row: any) {
  if (!row) return row;
  if (MASKED_CONST_KEYS.has(row.key)) {
    return { ...row, value: row.value ? SECRET_MASK : '' };
  }
  return row;
}

operationsRouter.get('/settings/training-traces', requirePortal('ADMIN'), requireSubmodule('settings:audit-trail'),
  requireCapability('canView'), (_req, res) => {
    const traces = getDb().prepare(`SELECT a.id, a.after_json, r.disposition,
      substr(a.id, length(a.correlation_id)+2) AS historical
      FROM audit_events a LEFT JOIN ownership_review r ON a.id=a.correlation_id||':'||r.record_id
      WHERE a.correlation_id='ownership-training-v1' AND a.action='TRAINING_WORKFLOW_VERIFIED'
        AND a.entity_type='TRAINING_WORKFLOW' ORDER BY historical`).all().map(row => {
      let payload;
      try { payload = JSON.parse(String(row.after_json)); } catch { payload = null; }
      const trace = payload?.trace?.historical === row.historical ? payload.trace : null;
      return { id: row.id, historical: row.historical, disposition: row.disposition,
        workflow: trace?.workflow || 'Unavailable workflow', evidence: trace?.evidence || {},
        reportSha256: payload?.reportSha256 || 'Unavailable' };
    });
    res.json({ traces });
  });

operationsRouter.get(
  '/settings',
  requirePortal('ADMIN'),
  requireSubmodule(
    'settings:profile',
    'settings:roles',
    'settings:permissions',
    'settings:widgets',
    'settings:rates-rules',
    'settings:constants',
    'settings:audit-trail'
  ),
  requireCapability('canView'),
  (req, res) => {
  const db = getDb();
  const rawConfig = db.prepare(`SELECT * FROM config_register WHERE key<>'SA_ONE_THIRD_DIVISOR' ORDER BY category, key`).all() as any[];
  const cfgMap = new Map<string, string>();
  for (const c of rawConfig) cfgMap.set(c.key, c.value);

  const profile = {
    companyName: cfgMap.get('PROFILE_COMPANY_NAME') ?? '',
    address: cfgMap.get('PROFILE_ADDRESS') ?? '',
    phone: cfgMap.get('PROFILE_PHONE') ?? '',
    email: cfgMap.get('PROFILE_EMAIL') ?? '',
    kraPin: cfgMap.get('PROFILE_KRA_PIN') ?? '',
    cbkLicense: cfgMap.get('PROFILE_CBK_LICENSE') ?? '',
    settlementBank: cfgMap.get('PROFILE_SETTLEMENT_BANK') ?? '',
    logoDataUrl: cfgMap.get('PROFILE_LOGO_DATA_URL') || '/images/mkash-logo.png',
  };

  const constants = {
    softwareName: cfgMap.get('CONST_SOFTWARE_NAME') || 'MKASH CORE',
    platformVersion: cfgMap.get('CONST_PLATFORM_VERSION') || 'MKASH Lending Hub v2.6',
    supportTel: cfgMap.get('CONST_SUPPORT_TEL') || '+254 722 592 592',
    senderEmail: cfgMap.get('CONST_SENDER_EMAIL') || 'signin@noreply.mkash.co.ke',
    replyEmail: cfgMap.get('CONST_REPLY_EMAIL') || '',
    emailPassword: cfgMap.get('CONST_EMAIL_PASSWORD') ? SECRET_MASK : '',
    botKey: cfgMap.get('CONST_BOT_KEY') ? SECRET_MASK : '',
    firebaseKey: cfgMap.get('CONST_FIREBASE_KEY') ? SECRET_MASK : '',
    companyWebsite: cfgMap.get('CONST_COMPANY_WEBSITE') || 'https://mkash.co.ke',
    currencySymbol: cfgMap.get('CONST_CURRENCY_SYMBOL') || 'KES',
    mpesaShortcode: cfgMap.get('CONST_MPESA_SHORTCODE') || '4092811',
    ussdShortcode: cfgMap.get('CONST_USSD_SHORTCODE') || '*658*3#',
    darajaEnv: cfgMap.get('CONST_DARAJA_ENV') || 'sandbox',
    darajaConsumerKey: cfgMap.get('CONST_DARAJA_CONSUMER_KEY') ? SECRET_MASK : '',
    darajaSecretKey: cfgMap.get('CONST_DARAJA_SECRET_KEY') ? SECRET_MASK : '',
    darajaPasskey: cfgMap.get('CONST_DARAJA_PASSKEY') ? SECRET_MASK : '',
    darajaB2cShortcode: cfgMap.get('CONST_DARAJA_B2C_SHORTCODE') || cfgMap.get('CONST_MPESA_SHORTCODE') || '4092811',
    darajaInitiatorName: cfgMap.get('CONST_DARAJA_INITIATOR_NAME') || '',
    darajaSecurityCredential: cfgMap.get('CONST_DARAJA_SECURITY_CREDENTIAL') ? SECRET_MASK : '',
    darajaPullNominatedNumber: cfgMap.get('CONST_DARAJA_PULL_NOMINATED_NUMBER') || '',
    darajaCallbackBaseUrl: cfgMap.get('CONST_DARAJA_CALLBACK_BASE_URL') || 'https://app.mkash.co.ke/api/mpesa',
    tililShortcode: cfgMap.get('CONST_TILIL_SHORTCODE') || 'MKASH',
    tililServiceId: cfgMap.get('CONST_TILIL_SERVICE_ID') || '0',
    tililApiUrl: cfgMap.get('CONST_TILIL_API_URL') || 'https://api.tililtech.com/sms/v3/sendsms',
    tililApiKey: cfgMap.get('CONST_TILIL_API_KEY') ? SECRET_MASK : '',
  };

  const roles = db
    .prepare(
      `SELECT r.*,
              (SELECT COUNT(*) FROM users u WHERE UPPER(u.role) = UPPER(r.code) OR LOWER(u.role) = LOWER(r.name)) AS user_count
       FROM system_roles r
       ORDER BY r.is_system DESC, r.name ASC`
    )
    .all();

  const users = db
    .prepare(
      `${TEAM_SELECT}
       ORDER BY CASE u.portal WHEN 'ADMIN' THEN 1 WHEN 'SME' THEN 2 WHEN 'AFFILIATE' THEN 3 WHEN 'EMPLOYEE' THEN 4 ELSE 5 END, full_name ASC`
    )
    .all();

  const permissions = db.prepare(`SELECT * FROM role_permissions`).all();
  const widgets = db.prepare(`SELECT * FROM role_widgets`).all();
  const rateOverrides = db.prepare(`SELECT * FROM rate_overrides ORDER BY updated_at DESC`).all();

  const affTargets = (
    db.prepare(`SELECT id, full_name, affiliate_code, commission_rate_bps FROM affiliates ORDER BY full_name`).all() as any[]
  ).map((a) => ({
    entityType: 'AFFILIATE' as const,
    id: a.id,
    name: a.full_name,
    meta: `${a.affiliate_code} · Current ${(Number(a.commission_rate_bps || 100) / 100).toFixed(2)}%`,
  }));
  const smeTargets = (
    db.prepare(`SELECT id, trading_name, sector, kyb_status, salary_advance_enabled, working_capital_enabled FROM smes ORDER BY trading_name`).all() as any[]
  ).map((s) => ({
    entityType: 'SME' as const,
    id: s.id,
    name: s.trading_name,
    meta: `${s.sector} · ${s.kyb_status}`,
    advances: s.salary_advance_enabled === 1,
    borrows: s.working_capital_enabled === 1,
  }));

  const canViewAudit = isSubmoduleAllowed(req.auth!.access, 'settings:audit-trail');
  const loginActivity = canViewAudit ? db.prepare(`SELECT * FROM login_activity_logs ORDER BY created_at DESC,rowid DESC LIMIT 200`).all() as any[] : [];
  const auditEvents = canViewAudit ? db.prepare(`SELECT * FROM audit_events ORDER BY created_at DESC,rowid DESC LIMIT 150`).all() as any[] : [];

  const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, label: `${hour}:00`, count: 0 }));
  const bumpHour = (ts: string | undefined) => {
    const m = /T(\d{2}):/.exec(ts || '');
    if (m) {
      const h = Number(m[1]);
      if (h >= 0 && h < 24) hourly[h].count += 1;
    }
  };
  for (const l of loginActivity) bumpHour(l.created_at);
  for (const ev of auditEvents) bumpHour(ev.created_at);

  let authCount = loginActivity.length;
  let creditCount = 0;
  let financeCount = 0;
  let governanceCount = 0;
  for (const ev of auditEvents) {
    const act = String(ev.action || '').toUpperCase();
    // Skip standard USER_LOGIN audit events here since loginActivity already captures every login attempt
    if (act === 'USER_LOGIN') continue;
    if (act.includes('LOGIN') || act.includes('SESSION')) authCount += 1;
    else if (act.includes('CREDIT') || act.includes('FACILITY') || act.includes('COLLATERAL') || act.includes('SCORE')) creditCount += 1;
    else if (act.includes('PAY') || act.includes('INVOICE') || act.includes('JOURNAL') || act.includes('COMMISSION') || act.includes('PAYROLL')) financeCount += 1;
    else governanceCount += 1;
  }

  const portalCounts = canViewAudit ? db
    .prepare(
      `SELECT
         SUM(CASE WHEN portal = 'SME' THEN 1 ELSE 0 END) AS smeLogins,
         SUM(CASE WHEN portal IN ('EMPLOYEE', 'CLIENT') THEN 1 ELSE 0 END) AS employeeClientLogins,
         SUM(CASE WHEN portal = 'AFFILIATE' THEN 1 ELSE 0 END) AS affiliateLogins,
         SUM(CASE WHEN portal = 'ADMIN' THEN 1 ELSE 0 END) AS adminLogins,
         SUM(CASE WHEN status != 'SUCCESS' THEN 1 ELSE 0 END) AS failedAttempts
       FROM login_activity_logs`
    )
    .get() as any : null;

  const portalSummary = {
    smeLogins: Number(portalCounts?.smeLogins || 0),
    employeeClientLogins: Number(portalCounts?.employeeClientLogins || 0),
    affiliateLogins: Number(portalCounts?.affiliateLogins || 0),
    adminLogins: Number(portalCounts?.adminLogins || 0),
    failedAttempts: Number(portalCounts?.failedAttempts || 0),
  };

  const canManageAccess=req.auth!.access.roleCode==='SUPER_ADMIN' && !req.auth!.isPreview;
  const visible=(...ids:string[])=>isSubmoduleAllowed(req.auth!.access,...ids.map(id=>'settings:'+id));
  const profileChoices=canManageAccess ? db.prepare(`
    SELECT 'EMPLOYEE' AS portal,e.id,e.full_name||' / '||s.trading_name||' / '||e.employee_code AS name
      FROM sme_employees e JOIN smes s ON s.id=e.sme_id WHERE e.status='ACTIVE'
    UNION ALL SELECT 'CLIENT',id,full_name||' / '||id FROM individual_customers WHERE status='ACTIVE'
    UNION ALL SELECT 'AFFILIATE',id,full_name||' / '||affiliate_code FROM affiliates WHERE status='ACTIVE'
    ORDER BY name`).all() : [];
  res.json({
    profileChoices,
    config: rawConfig.filter(row=>visible(row.key.startsWith('PROFILE_')?'profile':row.key.startsWith('CONST_')?'constants':'rates-rules')).map(sanitizeConfigRow),
    profile,
    constants:visible('constants')?constants:{},
    roles:visible('roles','permissions','widgets')?roles:[],
    users:visible('roles','permissions','widgets')?users:[],
    permissions:visible('permissions','widgets')?permissions:[],
    featureCatalog:visible('permissions','widgets')?FEATURES:[],
    widgets:visible('permissions','widgets')?widgets:[],
    rateOverrides:visible('rates-rules')?rateOverrides:[],
    rateChangeRequests:visible('rates-rules')?db.prepare("SELECT id, summary_json, reason, requested_by, requested_by_name, requested_at FROM settings_change_requests WHERE kind='RATES_RULES' AND status='PENDING' ORDER BY requested_at").all():[],
    payrollRateBps:db.prepare("SELECT interest_rate_bps FROM products WHERE family='PAYROLL_FINANCING' ORDER BY is_default DESC,version DESC LIMIT 1").get()?.interest_rate_bps,
    loanStandard: familyProduct(db, 'WORKING_CAPITAL'),
    overrideTargets:visible('rates-rules','roles')?[...affTargets, ...smeTargets]:[],
    loginActivity,
    auditEvents,
    analytics: {
      portalSummary,
      hourly,
      actionDistribution: {
        auth: authCount,
        credit: creditCount,
        finance: financeCount,
        governance: governanceCount,
      },
    },
  });
});

operationsRouter.put('/settings/profile', requirePortal('ADMIN'), requireSubmodule('settings:profile'), requireCapability('canEdit'), (req, res) => {
  const { companyName, address, phone, email, kraPin, cbkLicense, settlementBank, logoDataUrl } = req.body as Record<string, string>;
  const limits: Array<[string, unknown, number]> = [['Company name', companyName, 200], ['Address', address, 300], ['Phone', phone, 30], ['Email', email, 254],
    ['KRA PIN', kraPin, 20], ['CBK licence', cbkLicense, 120], ['Settlement bank', settlementBank, 300]];
  for (const [label, value, max] of limits) {
    if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > max)) return void res.status(400).json({ error: `${label} must be text of ${max} characters or fewer.` });
  }
  if (typeof email === 'string' && email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return void res.status(400).json({ error: 'Enter a valid email address.' });
  if (logoDataUrl !== undefined && logoDataUrl !== null && logoDataUrl !== '' && (typeof logoDataUrl !== 'string' || logoDataUrl.length > 700_000 ||
      !(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(logoDataUrl) || /^\/images\/[\w.-]+\.(png|jpe?g|webp)$/.test(logoDataUrl))))
    return void res.status(400).json({ error: 'The logo must be a PNG, JPEG or WebP image under 500 KB.' });
  const db = getDb();
  const now = nowNairobiISO();
  const pairs: Array<[string, string | undefined, string]> = [
    ['PROFILE_COMPANY_NAME', companyName, 'Official registered entity name'],
    ['PROFILE_ADDRESS', address, 'Registered physical HQ address'],
    ['PROFILE_PHONE', phone, 'Primary official customer & regulatory phone'],
    ['PROFILE_EMAIL', email, 'Official entity correspondence email'],
    ['PROFILE_KRA_PIN', kraPin, 'Corporate KRA PIN certificate number'],
    ['PROFILE_CBK_LICENSE', cbkLicense, 'CBK Non-Deposit Taking Credit Providers license reference'],
    ['PROFILE_SETTLEMENT_BANK', settlementBank, 'Primary collection bank & M-Pesa Paybill coordinates'],
    ['PROFILE_LOGO_DATA_URL', logoDataUrl, 'Brand logo asset path or uploaded image data URL'],
  ];

  runInTx(db, () => {
    for (const [k, v, desc] of pairs) {
      if (v !== undefined) upsertConfigKey(db, k, String(v), 'PROFILE', desc, 'Super Admin', req.auth!.userId, now);
    }
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', 'PROFILE_UPDATED', 'CONFIG_REGISTER', 'PROFILE', ?, 'Updated System Profile & Branding', ?)`
    ).run(newId('aud'), 'PROFILE', req.auth!.userId, req.auth!.role, JSON.stringify({ companyName, address, phone, email, kraPin, cbkLicense, settlementBank, logoDataUrl }), now);
  });

  res.json({ ok: true });
});

operationsRouter.put('/settings/constants', requirePortal('ADMIN'), (req,res,next)=>{
  if (req.auth!.access.roleCode!=='SUPER_ADMIN') return void res.status(403).json({error:'Only a Super Admin can change service credentials.'});
  next();
}, requireSubmodule('settings:constants'), requireCapability('canEdit'), (req, res) => {
  const body = req.body as Record<string, string>;
  const db = getDb();
  const now = nowNairobiISO();
  const map: Array<[string, keyof typeof body, string]> = [
    ['CONST_SOFTWARE_NAME', 'softwareName', 'Core lending platform software identifier'],
    ['CONST_PLATFORM_VERSION', 'platformVersion', 'Active runtime platform release tag'],
    ['CONST_SUPPORT_TEL', 'supportTel', '24/7 support helpline'],
    ['CONST_SENDER_EMAIL', 'senderEmail', 'Outbound system SMTP sender address'],
    ['CONST_REPLY_EMAIL', 'replyEmail', 'Default Reply-To support inbox'],
    ['CONST_EMAIL_PASSWORD', 'emailPassword', 'Encrypted SMTP relay credential'],
    ['CONST_BOT_KEY', 'botKey', 'Seer AI portfolio assistant key'],
    ['CONST_FIREBASE_KEY', 'firebaseKey', 'Portal push notification server key'],
    ['CONST_COMPANY_WEBSITE', 'companyWebsite', 'Corporate web portal domain'],
    ['CONST_CURRENCY_SYMBOL', 'currencySymbol', 'Primary reporting currency'],
    ['CONST_MPESA_SHORTCODE', 'mpesaShortcode', 'Safaricom M-Pesa C2B/B2C Paybill shortcode'],
    ['CONST_USSD_SHORTCODE', 'ussdShortcode', 'Employee Salary Advance USSD gateway code'],
    ['CONST_DARAJA_ENV', 'darajaEnv', 'Safaricom Daraja environment (sandbox or production)'],
    ['CONST_DARAJA_CONSUMER_KEY', 'darajaConsumerKey', 'Safaricom Daraja API Consumer Key'],
    ['CONST_DARAJA_SECRET_KEY', 'darajaSecretKey', 'Safaricom Daraja API Secret Key'],
    ['CONST_DARAJA_PASSKEY', 'darajaPasskey', 'Safaricom Lipa Na M-Pesa Online Passkey'],
    ['CONST_DARAJA_B2C_SHORTCODE', 'darajaB2cShortcode', 'Safaricom B2C Bulk Disbursement Shortcode'],
    ['CONST_DARAJA_INITIATOR_NAME', 'darajaInitiatorName', 'Safaricom Org Portal API Initiator Username'],
    ['CONST_DARAJA_SECURITY_CREDENTIAL', 'darajaSecurityCredential', 'Safaricom RSA-encrypted SecurityCredential'],
    ['CONST_DARAJA_PULL_NOMINATED_NUMBER', 'darajaPullNominatedNumber', 'Pull API nominated M-Pesa MSISDN (2547XXXXXXXX)'],
    ['CONST_DARAJA_CALLBACK_BASE_URL', 'darajaCallbackBaseUrl', 'Public HTTPS base URL for Daraja webhooks'],
    ['CONST_TILIL_SHORTCODE', 'tililShortcode', 'Tilil Tech Bulk SMS approved Sender ID'],
    ['CONST_TILIL_SERVICE_ID', 'tililServiceId', 'Tilil Tech Bulk SMS service_id'],
    ['CONST_TILIL_API_URL', 'tililApiUrl', 'Tilil Tech Bulk SMS v3 sendsms endpoint URL'],
    ['CONST_TILIL_API_KEY', 'tililApiKey', 'Tilil Tech Bulk SMS API Key'],
  ];

  for (const [cfgKey, field] of map) {
    const val = body?.[field];
    if (val === undefined) continue;
    if (val !== null && typeof val === 'object') return void res.status(400).json({ error: `${String(field)} must be text.` });
    if (MASKED_CONST_KEYS.has(cfgKey) && (val === SECRET_MASK || String(val).startsWith('••••'))) continue;
    const err = constantValueError(db, cfgKey, String(val).trim());
    if (err) return void res.status(400).json({ error: err });
  }

  runInTx(db, () => {
    for (const [cfgKey, field, desc] of map) {
      const val = body[field];
      if (val === undefined) continue;
      if (MASKED_CONST_KEYS.has(cfgKey) && (val === SECRET_MASK || String(val).startsWith('••••'))) continue;
      upsertConfigKey(db, cfgKey, String(val), 'CONSTANTS', desc, 'Engineering', req.auth!.userId, now);
    }
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', 'CONSTANTS_UPDATED', 'CONFIG_REGISTER', 'CONSTANTS', ?, 'Updated Software Constants & Gateways', ?)`
    ).run(
      newId('aud'),
      'CONSTANTS',
      req.auth!.userId,
      req.auth!.role,
      JSON.stringify({ softwareName: body.softwareName, mpesaShortcode: body.mpesaShortcode, ussdShortcode: body.ussdShortcode }),
      now
    );
  });

  res.json({ ok: true });
});

// A user is a super administrator when either their role text or their role_id resolves to SUPER_ADMIN.
const SUPER_ADMIN_USER_SQL = `(UPPER(role) = 'SUPER_ADMIN' OR role_id IN (SELECT id FROM system_roles WHERE code = 'SUPER_ADMIN'))`;

function roleCodeForId(db: ReturnType<typeof getDb>, roleId: string | null | undefined): string | null {
  if (!roleId) return null;
  return (db.prepare('SELECT code FROM system_roles WHERE id = ?').get(roleId) as { code?: string } | undefined)?.code || null;
}

function isSuperAdminRole(db: ReturnType<typeof getDb>, role: string | null | undefined, roleId?: string | null): boolean {
  if (String(role || '').trim().toUpperCase() === 'SUPER_ADMIN') return true;
  const ids = [roleId, resolveRoleIdForCode(db, role)];
  return ids.some(id => String(roleCodeForId(db, id) || '').toUpperCase() === 'SUPER_ADMIN');
}

const SETTINGS_PORTALS = new Set(['ADMIN', 'CLIENT', 'SME', 'EMPLOYEE', 'AFFILIATE']);
const SETTINGS_USER_STATUSES = new Set(['ACTIVE', 'SUSPENDED', 'LOCKED']);
const ALLOWED_SUBMODULE_IDS = new Set(ALL_ADMIN_SUBMODULES.map((s) => s.submoduleId));
const ALLOWED_WIDGET_KEYS = new Set(ALL_WIDGET_DEFS.map((w) => w.widgetKey));
const POLICY_RULE_BOUNDS: Record<string, { min: number; max: number; label: string }> = {
  SA_PROCESSING_FEE_BPS: { min: 0, max: 5000, label: 'Salary Advance Fee (bps)' },
  SA_WINDOW_START_DAY: { min: 15, max: 15, label: 'Salary Advance Window Start Day' },
  SA_WINDOW_END_DAY: { min: 20, max: 20, label: 'Salary Advance Window End Day' },
  PF_MONTHLY_RATE_PCT: { min: 0, max: 50, label: 'Payroll Financing Monthly Rate %' },
  PF_ACCESS_FEE_PCT: { min: 0, max: 50, label: 'Payroll Financing Access Fee %' },
  PF_MAX_CALENDAR_DAYS: { min: 1, max: 365, label: 'Maximum payroll financing days' },
  PF_BEFORE_25TH_DAY: { min: 1, max: 24, label: 'Latest payroll maturity day before the 25th' },
  SA_SIMULATED_DAY_OF_MONTH: { min: 1, max: 31, label: 'Salary advance simulation day' },
  PF_MATURITY_CAP_DAYS: { min: 1, max: 365, label: 'Payroll Financing Maturity Cap (days)' },
  PF_CUTOFF_DAY_OF_MONTH: { min: 1, max: 31, label: 'Payroll Financing Cut-Off Day' },
  WC_MONTHLY_RATE_PCT: { min: 0, max: 50, label: 'Working Capital Monthly Rate %' },
  DI_MONTHLY_RATE_PCT: { min: 0, max: 50, label: 'Digital Infra Monthly Rate %' },
  ACCESS_FEE_MONTHLY_PCT: { min: 0, max: 50, label: 'Monthly Access Fee %' },
  MAINTENANCE_FEE_MONTHLY_PCT: { min: 0, max: 50, label: 'Monthly Maintenance Fee %' },
  AFF_YEAR1_DEFAULT_PCT: { min: 0.25, max: 1.0, label: 'Year-1 Affiliate Default Rate %' },
  AFF_YEAR1_MIN_BPS: { min: 25, max: 100, label: 'Year-1 Affiliate Min Rate (bps)' },
  AFF_YEAR1_MAX_BPS: { min: 25, max: 100, label: 'Year-1 Affiliate Max Rate (bps)' },
  WC_ISP_ARR_MIN_PCT: { min: 0, max: 100, label: 'WC ISP ARR Min %' },
  WC_ISP_ARR_MAX_PCT: { min: 0, max: 100, label: 'WC ISP ARR Max %' },
  CBK_CRB_NOTICE_DAYS: { min: 1, max: 180, label: 'CBK Pre-CRB Notice Days' },
};

function validatePolicyUpdate(key: string, value: string): string | null {
  if (key === 'SA_SIMULATED_DAY_OF_MONTH' && value === 'LIVE') return null;
  if (['SA_SIMULATED_DAY_OF_MONTH', 'PF_MAX_CALENDAR_DAYS', 'PF_BEFORE_25TH_DAY'].includes(key) && !Number.isInteger(Number(value))) return 'Enter a whole calendar day.';
  const rule = POLICY_RULE_BOUNDS[key];
  if (!rule) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < rule.min || n > rule.max) {
    if (key === 'AFF_YEAR1_DEFAULT_PCT') {
      return 'Year-1 affiliate default rate must be between 0.25% and 1.00%.';
    }
    if (key === 'AFF_YEAR1_MIN_BPS' || key === 'AFF_YEAR1_MAX_BPS') {
      return 'Year-1 affiliate bps bounds must be between 25 bps (0.25%) and 100 bps (1.00%).';
    }
    return `${rule.label} must be between ${rule.min} and ${rule.max}.`;
  }
  return null;
}

// Rules that span several policy keys. Checked for every policy write, whichever route it uses.
function policyCrossFieldError(db: ReturnType<typeof getDb>, updateMap: Map<string, string>): string | null {
  const cfgVal = (k: string): number | null => {
    const raw = updateMap.has(k)
      ? updateMap.get(k)
      : ((db.prepare(`SELECT value FROM config_register WHERE key = ?`).get(k) as { value?: string } | undefined)?.value);
    if (raw === undefined) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  };
  const minBps = cfgVal('AFF_YEAR1_MIN_BPS') ?? 25;
  const maxBps = cfgVal('AFF_YEAR1_MAX_BPS') ?? 100;
  const defPct = cfgVal('AFF_YEAR1_DEFAULT_PCT') ?? 0.5;
  if (minBps > maxBps) return 'AFF_YEAR1_MIN_BPS cannot exceed AFF_YEAR1_MAX_BPS.';
  if (Math.round(defPct * 100) < minBps || Math.round(defPct * 100) > maxBps)
    return 'AFF_YEAR1_DEFAULT_PCT must fall within [AFF_YEAR1_MIN_BPS, AFF_YEAR1_MAX_BPS].';
  const winStart = cfgVal('SA_WINDOW_START_DAY') ?? 15;
  const winEnd = cfgVal('SA_WINDOW_END_DAY') ?? 20;
  if (winStart > winEnd) return 'SA_WINDOW_START_DAY cannot exceed SA_WINDOW_END_DAY.';
  return null;
}

// Gateway URLs receive provider API keys and callbacks, so they must be HTTPS on the provider's own domain.
const GATEWAY_URL_HOSTS: Record<string, string[]> = {
  CONST_TILIL_API_URL: ['tililtech.com'],
  CONST_TILIL_BALANCE_URL: ['tililtech.com'],
};
function constantValueError(db: ReturnType<typeof getDb>, key: string, value: string): string | null {
  const hosts = GATEWAY_URL_HOSTS[key];
  if (hosts) {
    let url: URL;
    try { url = new URL(value); } catch { return `${key} must be a valid HTTPS URL.`; }
    const host = url.hostname.toLowerCase();
    // Only the in-memory test database may point a gateway at a local mock server.
    const localMock = allowsDemoData(db) && ['127.0.0.1', 'localhost'].includes(host) && ['http:', 'https:'].includes(url.protocol);
    if (localMock) return null;
    if (url.protocol !== 'https:' || url.username || url.password || !hosts.some(h => host === h || host.endsWith('.' + h)))
      return `${key} must be an HTTPS URL on ${hosts.join(' or ')}.`;
  }
  if (key === 'CONST_DARAJA_CALLBACK_BASE_URL' && value) {
    let url: URL;
    try { url = new URL(value); } catch { return 'Daraja callback base URL must be a valid HTTPS URL.'; }
    if (url.protocol !== 'https:' || url.username || url.password) return 'Daraja callback base URL must be a valid HTTPS URL.';
  }
  if (key === 'CONST_DARAJA_ENV' && value && !['sandbox', 'production'].includes(value.toLowerCase())) return 'Daraja environment must be sandbox or production.';
  return null;
}

// PATCH /settings/:key may only change a key that belongs to a sub-module the caller holds.
function requiredSubmoduleForConfig(row: { key: string; category?: string | null }): string | null {
  if (row.category === 'PROFILE' || row.key.startsWith('PROFILE_')) return 'settings:profile';
  if (row.category === 'CONSTANTS' || row.key.startsWith('CONST_')) return 'settings:constants';
  if (POLICY_RULE_BOUNDS[row.key]) return 'settings:rates-rules';
  return null; // Protected or system-managed: not editable through this route.
}

// Delegated settings editors cannot give themselves additional rights.
operationsRouter.use(['/settings/roles','/settings/users','/settings/permissions','/settings/widgets'],(req,res,next)=>{
  if (!['GET','HEAD','OPTIONS'].includes(req.method) && req.auth?.access.roleCode!=='SUPER_ADMIN')
    return void res.status(403).json({error:'Only a Super Admin can change access or service credentials.'});
  next();
});

operationsRouter.post('/settings/roles', requirePortal('ADMIN'), requireSubmodule('settings:roles'), requireCapability('canAdd'), (req, res) => {
  const { name, description, capabilities } = req.body as {
    name?: string;
    description?: string;
    capabilities?: Record<string, boolean>;
  };
  if (!name?.trim()) {
    res.status(400).json({ error: 'Role name is required' });
    return;
  }
  const db = getDb();
  const cleanName = name.trim();
  const code = cleanName.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  if (!code) {
    res.status(400).json({ error: 'Role name must contain at least one letter or digit' });
    return;
  }
  const dup = db.prepare(`SELECT id FROM system_roles WHERE LOWER(name) = LOWER(?) OR code = ?`).get(cleanName, code);
  if (dup) {
    res.status(409).json({ error: 'A role with this name or code already exists' });
    return;
  }

  const now = nowNairobiISO();
  const id = newId('rol');
  const cap = (k: string, def = 0) => (capabilities?.[k] === undefined ? def : capabilities[k] ? 1 : 0);

  runInTx(db, () => {
    db.prepare(
      `INSERT INTO system_roles (
        id, name, code, description, is_system,
        can_add, can_edit, can_del, can_approve, can_import, can_activate,
        can_deactivate, can_publish, can_pay, can_resolve, can_view, can_cancel,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      cleanName,
      code,
      description?.trim() || `${cleanName} operational governance role`,
      cap('can_add'),
      cap('can_edit'),
      cap('can_del'),
      cap('can_approve'),
      cap('can_import'),
      cap('can_activate'),
      cap('can_deactivate'),
      cap('can_publish'),
      cap('can_pay'),
      cap('can_resolve'),
      cap('can_view', 1),
      cap('can_cancel'),
      now,
      now
    );

    // Seed baseline role_permissions and role_widgets so custom roles work immediately in Permissions & Widgets UI
    const pStmt = db.prepare(
      `INSERT OR IGNORE INTO role_permissions (id, role_id, user_id, module_key, submodule_id, allowed, updated_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?)`
    );
    for (const sub of ALL_ADMIN_SUBMODULES) {
      pStmt.run(
        newId('rperm'),
        id,
        sub.moduleKey,
        sub.submoduleId,
        sub.submoduleId === 'dashboard:overview' ? 1 : 0,
        now
      );
    }
    const wStmt = db.prepare(
      `INSERT OR IGNORE INTO role_widgets (id, role_id, widget_key, category, allowed, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const w of ALL_WIDGET_DEFS) {
      wStmt.run(newId('rwgt'), id, w.widgetKey, w.category, w.widgetKey === 'wgt_core_kpis' ? 1 : 0, now);
    }

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', 'ROLE_CREATED', 'SYSTEM_ROLE', ?, ?, 'Created custom RBAC role', ?)`
    ).run(newId('aud'), code, req.auth!.userId, req.auth!.role, id, JSON.stringify({ name: cleanName, code }), now);
  });

  res.status(201).json({ role: db.prepare(`SELECT * FROM system_roles WHERE id = ?`).get(id) });
});

operationsRouter.patch('/settings/roles/:id', requirePortal('ADMIN'), requireSubmodule('settings:roles'), requireCapability('canEdit'), (req, res) => {
  const roleId = String(req.params.id);
  const { name, description, capabilities } = req.body as {
    name?: string;
    description?: string;
    capabilities?: Record<string, boolean>;
  };
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM system_roles WHERE id = ?`).get(roleId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Role not found' });
    return;
  }
  if (existing.code === 'SUPER_ADMIN') {
    if (req.auth!.access.roleCode !== 'SUPER_ADMIN') {
      res.status(403).json({ error: 'Only SUPER_ADMIN may modify the Super Admin role.' });
      return;
    }
    if (capabilities && Object.values(capabilities).some((v) => v === false)) {
      res.status(400).json({ error: 'Capabilities on the protected SUPER_ADMIN role cannot be disabled.' });
      return;
    }
  }

  const capFields = [
    'can_add',
    'can_edit',
    'can_del',
    'can_approve',
    'can_import',
    'can_activate',
    'can_deactivate',
    'can_publish',
    'can_pay',
    'can_resolve',
    'can_view',
    'can_cancel',
  ] as const;

  const now = nowNairobiISO();
  runInTx(db, () => {
    db.prepare(
      `UPDATE system_roles
       SET name = ?, description = ?,
           can_add = ?, can_edit = ?, can_del = ?, can_approve = ?, can_import = ?, can_activate = ?,
           can_deactivate = ?, can_publish = ?, can_pay = ?, can_resolve = ?, can_view = ?, can_cancel = ?,
           updated_at = ?
       WHERE id = ?`
    ).run(
      name?.trim() || existing.name,
      description !== undefined ? description.trim() : existing.description,
      ...capFields.map((f) => (capabilities?.[f] !== undefined ? (capabilities[f] ? 1 : 0) : existing[f])),
      now,
      roleId
    );

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', 'ROLE_UPDATED', 'SYSTEM_ROLE', ?, ?, 'Updated RBAC role capabilities', ?)`
    ).run(newId('aud'), existing.code, req.auth!.userId, req.auth!.role, roleId, JSON.stringify({ name: name || existing.name, capabilities }), now);
  });

  res.json({ role: db.prepare(`SELECT * FROM system_roles WHERE id = ?`).get(roleId) });
});

operationsRouter.delete('/settings/roles/:id', requirePortal('ADMIN'), requireSubmodule('settings:roles'), requireCapability('canDelete'), (req, res) => {
  const roleId = String(req.params.id);
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM system_roles WHERE id = ?`).get(roleId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Role not found' });
    return;
  }
  if (existing.is_system === 1) {
    res.status(400).json({ error: 'Protected system roles cannot be deleted' });
    return;
  }
  const assignedCount = (
    db
      .prepare(`SELECT COUNT(*) AS cnt FROM users WHERE role_id = ? OR role = ?`)
      .get(roleId, existing.code) as { cnt: number }
  ).cnt;
  if (assignedCount > 0) {
    res.status(400).json({ error: `Cannot delete role "${existing.name}" while ${assignedCount} user(s) are assigned to it.` });
    return;
  }
  const now = nowNairobiISO();
  runInTx(db, () => {
    db.prepare(`DELETE FROM role_permissions WHERE role_id = ?`).run(roleId);
    db.prepare(`DELETE FROM role_widgets WHERE role_id = ?`).run(roleId);
    db.prepare(`DELETE FROM system_roles WHERE id = ?`).run(roleId);
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', 'ROLE_DELETED', 'SYSTEM_ROLE', ?, ?, 'Deleted custom RBAC role', ?)`
    ).run(newId('aud'), existing.code, req.auth!.userId, req.auth!.role, roleId, JSON.stringify({ name: existing.name }), now);
  });

  res.json({ deleted: true });
});

operationsRouter.post('/settings/users', requirePortal('ADMIN'), requireSubmodule('settings:roles'), requireCapability('canAdd'), (req, res) => {
  const { fullName, email, phone, portal, role, department, password, smeId, individualId, employeeId, affiliateId } = req.body as {
    fullName?: string;
    email?: string;
    phone?: string;
    portal?: 'ADMIN' | 'CLIENT' | 'SME' | 'EMPLOYEE' | 'AFFILIATE';
    role?: string;
    department?: string;
    password?: string;
    smeId?: string;
    individualId?: string;
    employeeId?: string;
    affiliateId?: string;
  };
  if (!fullName?.trim() || !email?.trim() || !role?.trim()) {
    res.status(400).json({ error: 'Full name, email, and role are required' });
    return;
  }
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail.includes('@')) {
    res.status(400).json({ error: 'Valid email address is required' });
    return;
  }
  const userPortal = portal || 'ADMIN';
  if (!SETTINGS_PORTALS.has(userPortal)) {
    res.status(400).json({ error: `Invalid portal: ${userPortal}` });
    return;
  }
  // Every login gets an explicit initial password: there is no shared default.
  const cleanPassword = typeof password === 'string' ? password : '';
  if (passwordPolicyError(cleanPassword, email)) {
    res.status(400).json({ error: PASSWORD_RULE });
    return;
  }
  const db = getDb();
  const roleId = resolveRoleIdForCode(db, role.trim());
  // Judge the role by what it resolves to, so a role name ("Super Admin") cannot stand in for its code.
  const roleCode = roleId ? roleCodeForId(db, roleId) || role.trim() : role.trim();
  if (isSuperAdminRole(db, roleCode, roleId) && req.auth!.access.roleCode !== 'SUPER_ADMIN') {
    res.status(403).json({ error: 'Only SUPER_ADMIN may provision another SUPER_ADMIN user.' });
    return;
  }

  if (db.prepare(`SELECT id FROM users WHERE LOWER(email) = ?`).get(cleanEmail)) {
    res.status(409).json({ error: 'A user with this email already exists' });
    return;
  }
  if (userPortal === 'ADMIN' && !roleId) {
    res.status(400).json({ error: `Unknown ADMIN role: ${roleCode}` });
    return;
  }

  const now = nowNairobiISO();
  const id = newId('usr');
  let resolvedSmeId: string | null = smeId || null;
  let resolvedIndId: string | null = individualId || null;
  let resolvedEmpId: string | null = employeeId || null;
  let resolvedAffId: string | null = affiliateId || null;

  if (userPortal === 'SME') {
    if (!resolvedSmeId || !db.prepare('SELECT id FROM smes WHERE id=?').get(resolvedSmeId)) return void res.status(400).json({error:'Select an existing employer.'});
    if (!ALLOWED_SME_ROLES.has(roleCode)) return void res.status(400).json({error:'Select a valid employer role.'});
    if (typeof password !== 'string' || !password.trim()) return void res.status(400).json({error:'An explicit password is required for an employer login.'});
  }
  // Require the exact active profile and the corresponding portal role.
  if (userPortal==='CLIENT' && (typeof resolvedIndId!=='string' || !db.prepare("SELECT 1 FROM individual_customers WHERE id=? AND status='ACTIVE'").get(resolvedIndId)
      || !['CLIENT_ADMIN','INDIVIDUAL_BORROWER','FINANCE_MANAGER','OPERATIONS_OFFICER','VIEWER'].includes(roleCode)))
    return void res.status(400).json({error:'Select an active borrower and a valid SME role.'});
  if (userPortal==='EMPLOYEE') {
    const employee=typeof resolvedEmpId==='string' && db.prepare("SELECT sme_id FROM sme_employees WHERE id=? AND status='ACTIVE'").get(resolvedEmpId);
    if (!employee || roleCode!=='EMPLOYEE_BENEFICIARY' || (resolvedSmeId && employee.sme_id!==resolvedSmeId))
      return void res.status(400).json({error:'Select an active employee from this employer.'});
    resolvedSmeId=String(employee.sme_id);
  }
  if (userPortal==='AFFILIATE' && (typeof resolvedAffId!=='string' || !db.prepare("SELECT 1 FROM affiliates WHERE id=? AND status='ACTIVE'").get(resolvedAffId) || roleCode!=='AFFILIATE_PARTNER'))
    return void res.status(400).json({error:'Select an active sales profile.'});
  if (userPortal!=='EMPLOYEE') resolvedEmpId=null;
  if (userPortal!=='SME' && userPortal!=='EMPLOYEE') resolvedSmeId=null;
  if (userPortal!=='CLIENT') resolvedIndId=null;
  if (userPortal!=='AFFILIATE') resolvedAffId=null;

  runInTx(db, () => {
    db.prepare(
      `INSERT INTO users (id, email, phone, full_name, password_hash, portal, role, role_id, sme_id, individual_id, employee_id, affiliate_id, department, mfa_enabled, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'ACTIVE', ?)`
    ).run(
      id,
      cleanEmail,
      phone?.trim() || null,
      fullName.trim(),
      hashPassword(cleanPassword),
      userPortal,
      roleCode,
      roleId,
      resolvedSmeId,
      resolvedIndId,
      resolvedEmpId,
      resolvedAffId,
      department?.trim() || 'Operations',
      now
    );

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', ?, 'USER_CREATED', 'USER', ?, ?, 'Provisioned role-based system user', ?)`
    ).run(newId('aud'), cleanEmail, req.auth!.userId, req.auth!.role, resolvedSmeId, id, JSON.stringify({ email: cleanEmail, portal: userPortal, role: roleCode }), now);
  });

  const saved = db
    .prepare(`SELECT id, email, phone, full_name, portal, role, sme_id, individual_id, employee_id, COALESCE(department, 'Operations') AS department, status, created_at FROM users WHERE id = ?`)
    .get(id);
  res.status(201).json({ user: saved });
});

operationsRouter.patch('/settings/users/:id', requirePortal('ADMIN'), requireSubmodule('settings:roles'), requireCapability('canEdit'), (req, res) => {
  const userId = String(req.params.id);
  const { role, portal, department, status, fullName, phone, password } = req.body as {
    role?: string;
    portal?: 'ADMIN' | 'CLIENT' | 'SME' | 'EMPLOYEE' | 'AFFILIATE';
    department?: string;
    status?: 'ACTIVE' | 'SUSPENDED' | 'LOCKED';
    fullName?: string;
    phone?: string;
    password?: string;
  };
  if (portal !== undefined && !SETTINGS_PORTALS.has(portal)) {
    res.status(400).json({ error: `Invalid portal: ${portal}` });
    return;
  }
  if (status !== undefined && !SETTINGS_USER_STATUSES.has(status)) {
    res.status(400).json({ error: `Invalid status: ${status}` });
    return;
  }
  if ((role !== undefined && (typeof role !== 'string' || !role.trim())) || (department !== undefined && typeof department !== 'string') ||
      (fullName !== undefined && typeof fullName !== 'string') || (phone !== undefined && phone !== null && typeof phone !== 'string') ||
      (password !== undefined && typeof password !== 'string')) {
    res.status(400).json({ error: 'Enter text values for role, name, phone, department and password.' });
    return;
  }
  if (password !== undefined && passwordPolicyError(password)) {
    res.status(400).json({ error: PASSWORD_RULE });
    return;
  }

  const db = getDb();
  const existing = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId) as any;
  if (!existing) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  const targetIsSuperAdmin = isSuperAdminRole(db, existing.role, existing.role_id);
  const requestedRoleId = role !== undefined ? resolveRoleIdForCode(db, role.trim()) : null;
  const nextRole = role !== undefined ? (requestedRoleId && roleCodeForId(db, requestedRoleId)) || role.trim() : existing.role;
  const nextIsSuperAdmin = role !== undefined ? isSuperAdminRole(db, nextRole, requestedRoleId) : targetIsSuperAdmin;
  if ((targetIsSuperAdmin || nextIsSuperAdmin) && req.auth!.access.roleCode !== 'SUPER_ADMIN') {
    res.status(403).json({ error: 'Only SUPER_ADMIN may modify or assign SUPER_ADMIN accounts.' });
    return;
  }

  const nextPortal = portal !== undefined ? portal : existing.portal;
  if (nextPortal!==existing.portal) return void res.status(400).json({error:'Provision a separate login linked to the correct portal profile.'});
  if (nextPortal==='ADMIN' && !db.prepare('SELECT 1 FROM system_roles WHERE code=?').get(nextRole)) return void res.status(400).json({error:'Select an existing administrator role.'});
  if (nextPortal!=='ADMIN' && nextPortal!=='SME' && nextRole!==existing.role)
    return void res.status(400).json({error:'Assign this role from its own portal.'});
  if (nextPortal === 'SME' && (!existing.sme_id || !ALLOWED_SME_ROLES.has(nextRole))) return void res.status(400).json({error:'An employer account requires an employer and valid employer role.'});
  const nextStatus = status !== undefined ? status : existing.status;

  if (userId === req.auth!.userId) {
    if (nextStatus !== 'ACTIVE' || nextPortal !== 'ADMIN' || nextRole !== existing.role) {
      res.status(400).json({ error: 'Cannot suspend, change portal, or change role on your own active admin session.' });
      return;
    }
  }

  if (targetIsSuperAdmin && (!nextIsSuperAdmin || nextStatus !== 'ACTIVE' || nextPortal !== 'ADMIN')) {
    const otherSuper = (
      db
        .prepare(`SELECT COUNT(*) AS cnt FROM users WHERE ${SUPER_ADMIN_USER_SQL} AND status = 'ACTIVE' AND portal = 'ADMIN' AND id != ?`)
        .get(userId) as { cnt: number }
    ).cnt;
    if (otherSuper === 0) {
      res.status(400).json({ error: 'Cannot demote or disable the last active SUPER_ADMIN user.' });
      return;
    }
  }

  const nextRoleId = role !== undefined ? requestedRoleId : existing.role_id || resolveRoleIdForCode(db, nextRole);
  if (nextPortal === 'ADMIN' && (role !== undefined || nextPortal !== existing.portal) && !nextRoleId) {
    res.status(400).json({ error: `Unknown ADMIN role: ${nextRole}` });
    return;
  }

  const now = nowNairobiISO();
  const nextHash = password !== undefined ? hashPassword(password) : existing.password_hash;

  runInTx(db, () => {
    db.prepare(
      `UPDATE users SET role = ?, role_id = ?, portal = ?, department = ?, status = ?, full_name = ?, phone = ?, password_hash = ? WHERE id = ?`
    ).run(
      nextRole,
      nextRoleId,
      nextPortal,
      department !== undefined ? department : existing.department || 'Operations',
      nextStatus,
      fullName?.trim() || existing.full_name,
      phone !== undefined ? phone : existing.phone,
      nextHash,
      userId
    );

    if (password !== undefined) db.prepare('UPDATE users SET must_change_password=1 WHERE id=?').run(userId);
    if (phone!==undefined || nextStatus === 'SUSPENDED' || nextStatus === 'LOCKED' || password !== undefined || nextRole !== existing.role || nextPortal !== existing.portal) {
      db.prepare(`DELETE FROM sessions WHERE user_id = ? OR preview_owner_id = ?`).run(userId, userId);
    }

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', ?, 'USER_ROLE_UPDATED', 'USER', ?, ?, ?, 'Updated system user role/status assignment', ?)`
    ).run(
      newId('aud'),
      existing.email,
      req.auth!.userId,
      req.auth!.role,
      existing.sme_id,
      userId,
      JSON.stringify({ role: existing.role, status: existing.status }),
      JSON.stringify({ role: nextRole, status: nextStatus }),
      now
    );
  });

  const updated = db
    .prepare(`SELECT id, email, phone, full_name, portal, role, COALESCE(department, 'Operations') AS department, status, created_at FROM users WHERE id = ?`)
    .get(userId);
  res.json({ user: updated });
});

operationsRouter.delete('/settings/users/:id', requirePortal('ADMIN'), requireSubmodule('settings:roles'), requireCapability('canDelete'), (req, res) => {
  const userId = String(req.params.id);
  if (userId === req.auth!.userId) {
    res.status(400).json({ error: 'You cannot delete your own active admin session.' });
    return;
  }
  const db = getDb();
  const existing = db.prepare(`SELECT id, email, role, role_id, portal, status, sme_id FROM users WHERE id = ?`).get(userId) as any;
  if (!existing) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  if (isSuperAdminRole(db, existing.role, existing.role_id)) {
    if (req.auth!.access.roleCode !== 'SUPER_ADMIN') {
      res.status(403).json({ error: 'Only SUPER_ADMIN may delete a SUPER_ADMIN user.' });
      return;
    }
    const otherSuper = (
      db
        .prepare(`SELECT COUNT(*) AS cnt FROM users WHERE ${SUPER_ADMIN_USER_SQL} AND status = 'ACTIVE' AND portal = 'ADMIN' AND id != ?`)
        .get(userId) as { cnt: number }
    ).cnt;
    if (otherSuper === 0) {
      res.status(400).json({ error: 'Cannot delete the last active SUPER_ADMIN user.' });
      return;
    }
  }
  runInTx(db, () => {
    db.prepare(`DELETE FROM sessions WHERE user_id = ? OR preview_owner_id = ?`).run(userId, userId);
    db.prepare(`DELETE FROM role_permissions WHERE user_id = ?`).run(userId);
    db.prepare(`DELETE FROM users WHERE id = ?`).run(userId);
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', ?, 'USER_DELETED', 'USER', ?, ?, 'Deleted user account via Admin Settings', ?)`
    ).run(newId('aud'), existing.email, req.auth!.userId, req.auth!.role, existing.sme_id, userId, JSON.stringify(existing), nowNairobiISO());
  });
  res.json({ deleted: true });
});

operationsRouter.put('/settings/permissions', requirePortal('ADMIN'), requireSubmodule('settings:permissions', 'settings:widgets'), requireCapability('canEdit'), (req, res) => {
  const { roleId, userId, items } = req.body as {
    roleId?: string;
    userId?: string | null;
    /** submoduleId may also be a feature key (`submodule#action`). allowed: null goes back to the role's own setting. */
    items?: Array<{ moduleKey: string; submoduleId: string; allowed: boolean | null }>;
  };
  if (!roleId || !Array.isArray(items) || items.length === 0) {
    res.status(400).json({ error: 'roleId and items array are required' });
    return;
  }
  if (items.length > 500) return void res.status(400).json({ error: 'Too many permission changes in one request.' });
  for (const item of items) {
    const resets = item?.allowed === null && (Boolean(userId) || Boolean(FEATURE_BY_KEY.get(item.submoduleId)?.capability));
    if (!(ALLOWED_SUBMODULE_IDS.has(item?.submoduleId) || FEATURE_BY_KEY.has(item?.submoduleId)) || typeof item.moduleKey !== 'string' || !item.moduleKey ||
        (typeof item.allowed!=='boolean' && !resets)) {
      res.status(400).json({ error: `Unknown submoduleId: ${item?.submoduleId}` });
      return;
    }
  }
  const db = getDb();
  const roleRow = db.prepare(`SELECT id, code FROM system_roles WHERE id = ?`).get(roleId) as { id: string; code: string } | undefined;
  if (!roleRow) {
    res.status(404).json({ error: 'Role not found' });
    return;
  }
  if (roleRow.code === 'SUPER_ADMIN') {
    res.status(400).json({ error: 'Permissions on the protected SUPER_ADMIN role cannot be modified.' });
    return;
  }
  const targetUserId = userId || null;
  if (targetUserId && !db.prepare(`SELECT id FROM users WHERE id=? AND (role_id=? OR (role_id IS NULL AND role=?))`).get(targetUserId,roleId,roleRow.code)) {
    res.status(404).json({ error: 'Target user not found' });
    return;
  }
  const now = nowNairobiISO();

  // Nobody edits the permissions that govern their own access.
  if (targetUserId === req.auth!.userId || (!targetUserId && roleId === req.auth!.access.roleId)) {
    res.status(403).json({ error: 'You cannot change permissions that apply to your own account or role.' });
    return;
  }
  const changes: Array<{ submoduleId: string; before: boolean | null; after: boolean | null }> = [];

  runInTx(db, () => {
    for (const item of items) {
      // A role's dashboard cards stay in role_widgets; only a person's own card settings are kept here.
      const card = targetUserId ? undefined : FEATURE_BY_KEY.get(item.submoduleId)?.widget;
      if (card) {
        const row = db.prepare('SELECT id, allowed FROM role_widgets WHERE role_id=? AND widget_key=?').get(roleId, card) as { id: string; allowed: number } | undefined;
        if (row) db.prepare('UPDATE role_widgets SET allowed=?, updated_at=? WHERE id=?').run(item.allowed ? 1 : 0, now, row.id);
        else db.prepare(`INSERT INTO role_widgets (id, role_id, widget_key, category, allowed, updated_at) VALUES (?,?,?,'Dashboard',?,?)`)
          .run(newId('rwgt'), roleId, card, item.allowed ? 1 : 0, now);
        if (!row || Boolean(row.allowed) !== item.allowed) changes.push({ submoduleId: item.submoduleId, before: row ? Boolean(row.allowed) : null, after: Boolean(item.allowed) });
        continue;
      }
      const existing = targetUserId
        ? (db
            .prepare(`SELECT id, allowed FROM role_permissions WHERE role_id = ? AND user_id = ? AND submodule_id = ?`)
            .get(roleId, targetUserId, item.submoduleId) as { id: string; allowed: number } | undefined)
        : (db
            .prepare(`SELECT id, allowed FROM role_permissions WHERE role_id = ? AND user_id IS NULL AND submodule_id = ?`)
            .get(roleId, item.submoduleId) as { id: string; allowed: number } | undefined);
      const before = existing ? Boolean(existing.allowed) : null;
      if (item.allowed === null) {
        if (existing) {
          db.prepare('DELETE FROM role_permissions WHERE id=?').run(existing.id);
          changes.push({ submoduleId: item.submoduleId, before, after: null });
        }
        continue;
      }
      if (before !== Boolean(item.allowed)) changes.push({ submoduleId: item.submoduleId, before, after: Boolean(item.allowed) });

      if (existing) {
        db.prepare(`UPDATE role_permissions SET allowed = ?, module_key = ?, updated_at = ? WHERE id = ?`).run(
          item.allowed ? 1 : 0,
          item.moduleKey,
          now,
          existing.id
        );
      } else {
        db.prepare(
          `INSERT INTO role_permissions (id, role_id, user_id, module_key, submodule_id, allowed, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(newId('rperm'), roleId, targetUserId, item.moduleKey, item.submoduleId, item.allowed ? 1 : 0, now);
      }
    }

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', 'PERMISSIONS_UPDATED', 'ROLE_PERMISSION', ?, ?, 'Updated module, submodule and feature access', ?)`
    ).run(
      newId('aud'),
      roleId,
      req.auth!.userId,
      req.auth!.role,
      roleId,
      JSON.stringify({ userId: targetUserId, updatedCount: items.length, changes }),
      now
    );
  });

  res.json({ ok: true, count: items.length });
});

operationsRouter.put('/settings/widgets', requirePortal('ADMIN'), requireSubmodule('settings:widgets'), requireCapability('canEdit'), (req, res) => {
  const { roleId, items } = req.body as {
    roleId?: string;
    items?: Array<{ widgetKey: string; category: string; allowed: boolean }>;
  };
  if (!roleId || !Array.isArray(items) || items.length === 0) {
    res.status(400).json({ error: 'roleId and items array are required' });
    return;
  }
  if (items.length > 200) return void res.status(400).json({ error: 'Too many widget changes in one request.' });
  for (const item of items) {
    if (typeof item?.category !== 'string' || !item.category.trim() || item.category.length > 60 || typeof item.allowed !== 'boolean')
      return void res.status(400).json({ error: 'Each widget needs a category and an allowed true/false value.' });
    if (!ALLOWED_WIDGET_KEYS.has(item?.widgetKey)) {
      res.status(400).json({ error: `Unknown widgetKey: ${item?.widgetKey}` });
      return;
    }
  }
  const db = getDb();
  if (!db.prepare(`SELECT id FROM system_roles WHERE id = ?`).get(roleId)) {
    res.status(404).json({ error: 'Role not found' });
    return;
  }
  const now = nowNairobiISO();

  runInTx(db, () => {
    for (const item of items) {
      const existing = db
        .prepare(`SELECT id FROM role_widgets WHERE role_id = ? AND widget_key = ?`)
        .get(roleId, item.widgetKey) as { id: string } | undefined;
      if (existing) {
        db.prepare(`UPDATE role_widgets SET allowed = ?, category = ?, updated_at = ? WHERE id = ?`).run(
          item.allowed ? 1 : 0,
          item.category,
          now,
          existing.id
        );
      } else {
        db.prepare(
          `INSERT INTO role_widgets (id, role_id, widget_key, category, allowed, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(newId('rwgt'), roleId, item.widgetKey, item.category, item.allowed ? 1 : 0, now);
      }
    }

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', 'WIDGETS_UPDATED', 'ROLE_WIDGET', ?, ?, 'Updated role-based dashboard widget visibility', ?)`
    ).run(newId('aud'), roleId, req.auth!.userId, req.auth!.role, roleId, JSON.stringify({ updatedCount: items.length }), now);
  });

  res.json({ ok: true, count: items.length });
});

operationsRouter.put('/settings/rates-rules', requirePortal('ADMIN'), requireSubmodule('settings:rates-rules'), requireCapability('canEdit'), (req, res) => {
  const { updates, reason } = req.body as {
    updates?: Array<{ key: string; value: string }>;
    reason?: string;
  };
  if (!Array.isArray(updates) || updates.length === 0) {
    res.status(400).json({ error: 'updates array is required' });
    return;
  }

  const updateMap = new Map<string, string>();
  for (const u of updates) {
    if (typeof u?.key === 'string' && rateChange(u.key)) {
      const value = String(u.value ?? '').trim();
      const err = (u.key.startsWith(COMPANY_FEE_PREFIX) && value!=='' && Number(value)===0 ? 'Salary advances require a positive fee.' : null) || rateError(u.key, value) || (companyFeeTarget(getDb(), u.key) ? null : 'Company not found.');
      if (err) return void res.status(400).json({ error: err });
      updateMap.set(u.key, value === '' ? '' : String(Number(value)));
      continue;
    }
    if (!u?.key || !POLICY_RULE_BOUNDS[u.key]) {
      res.status(400).json({ error: `Unsupported or protected rule key: ${u?.key}` });
      return;
    }
    const err = validatePolicyUpdate(u.key, u.value);
    if (err) {
      res.status(400).json({ error: err });
      return;
    }
    updateMap.set(u.key, String(u.value));
  }

  if (reason !== undefined && (typeof reason !== 'string' || reason.length > 500)) return void res.status(400).json({ error: 'Reason must be 500 characters or fewer.' });
  const db = getDb();
  const crossErr = policyCrossFieldError(db, updateMap);
  if (crossErr) {
    res.status(400).json({ error: crossErr });
    return;
  }
  const clean = [...updateMap].map(([key, value]) => ({ key, value }));
  const rule = approvalControl(db, 'RATES_RULES_CHANGE');
  for (const item of clean) {
    if (rateChange(item.key) && db.prepare(`SELECT 1 FROM settings_change_requests r JOIN json_each(r.payload_json) u
        WHERE r.kind='RATES_RULES' AND r.status='PENDING' AND json_extract(u.value,'$.key')=?`).get(item.key))
      return void res.status(409).json({error:'Decide the pending company rate in Rates & Rules first.'});
  }
  if (!(rule.approvers === 1 && rule.allowInitiator)) {
    if (db.prepare("SELECT 1 FROM settings_change_requests WHERE kind='RATES_RULES' AND status='PENDING'").get())
      return void res.status(409).json({ error: 'A Rates & Rules change is already waiting for approval. Approve or reject it first.' });
    const current = new Map((db.prepare('SELECT key, value FROM config_register').all() as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]));
    for (const u of clean) if (rateChange(u.key)) current.set(u.key, companyFeePct(db, u.key.slice(u.key.indexOf(':')+1), companyRule(u.key)) ?? '');
    const changed = clean.filter((u) => current.get(u.key) !== u.value);
    if (!changed.length) return void res.status(400).json({ error: 'Nothing changed. Edit a rate or rule before saving.' });
    const summary = changed.map((u) => rateChange(u.key) ? {
      key: u.key, label: `${loanTermForKey(u.key) ? loanTermForKey(u.key)!.label : companyRule(u.key)===COMPANY_PF_RULE?'Payroll interest':'Salary advance rate'} for ${companyFeeTarget(db, u.key)!.name}`,
      from: current.get(u.key) ? `${current.get(u.key)}%` : (u.key.startsWith(COMPANY_FEE_PREFIX)?'Rate missing':loanTermForKey(u.key)?'Product rate':'Facility rate'), to: u.value ? `${u.value}%` : (u.key.startsWith(COMPANY_FEE_PREFIX)?'Block new advances':loanTermForKey(u.key)?'Product rate':'Facility rate'),
    } : ({ key: u.key, label: POLICY_RULE_BOUNDS[u.key]?.label || u.key, from: current.get(u.key) ?? null, to: u.value }));
    const requestId = newId('scr');
    const now = nowNairobiISO();
    runInTx(db, () => {
      db.prepare(`INSERT INTO settings_change_requests (id, kind, payload_json, summary_json, reason, status, requested_by, requested_by_name, requested_at)
        VALUES (?, 'RATES_RULES', ?, ?, ?, 'PENDING', ?, ?, ?)`).run(requestId, JSON.stringify(changed), JSON.stringify(summary), reason?.trim() || null, req.auth!.userId, req.auth!.fullName, now);
      db.prepare(`INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
        VALUES (?, 'RATES_RULES', ?, ?, 'ADMIN', 'RATES_RULES_CHANGE_REQUESTED', 'SETTINGS_CHANGE_REQUEST', ?, ?, ?, ?)`)
        .run(newId('aud'), req.auth!.userId, req.auth!.role, requestId, JSON.stringify(summary), reason?.trim() || 'Rates & Rules change requested', now);
    });
    return void res.status(202).json({ pendingApproval: true, requestId, message: 'Rates & Rules change sent for approval. Nothing changes until it is approved.' });
  }
  const repriced = applyRatesRules(db, clean, req.auth!, reason || 'Updated Rates & Rules matrix');
  res.json({ ok: true, repriced });
});

const rateError = (key: string, value: string) => (loanTermForKey(key) ? loanTermError(value) : companyFeeError(value));
function companyRule(key:string) {
  return loanTermForKey(key)?.rule ?? (key.startsWith(COMPANY_PF_PREFIX) ? COMPANY_PF_RULE : COMPANY_FEE_RULE);
}
function rateChange(key:string) {
  return !!loanTermForKey(key) || key.startsWith(COMPANY_PF_PREFIX) || key.startsWith(COMPANY_FEE_PREFIX);
}
function companyFeeTarget(db: ReturnType<typeof getDb>, key: string) {
  return db.prepare('SELECT id, trading_name AS name FROM smes WHERE id=?').get(key.slice(key.indexOf(':')+1)) as { id: string; name: string } | undefined;
}

function applyRatesRules(db: ReturnType<typeof getDb>, updates: Array<{ key: string; value: string }>, actor: { userId: string; role: string }, reason: string) {
  const now = nowNairobiISO();
  const repriced: string[] = [];
  runInTx(db, () => {
    for (const u of updates) {
      if (rateChange(u.key)) {
        const sme = companyFeeTarget(db, u.key)!;
        const rule = companyRule(u.key);
        const before = companyFeePct(db, sme.id, rule);
        db.prepare("DELETE FROM rate_overrides WHERE entity_type='SME' AND entity_id=? AND rule_key=?").run(sme.id, rule);
        if (u.value !== '') db.prepare(`INSERT INTO rate_overrides (id, entity_type, entity_id, entity_name, rule_key, override_value, notes, updated_by, updated_at)
          VALUES (?, 'SME', ?, ?, ?, ?, ?, ?, ?)`).run(newId('ovr'), sme.id, sme.name, rule, u.value, reason, actor.userId, now);
        db.prepare(`INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, reason, created_at)
          VALUES (?, 'RATES_RULES', ?, ?, 'ADMIN', ?, ?, 'SME', ?, ?, ?, ?, ?)`)
          .run(newId('aud'), actor.userId, actor.role, sme.id, loanTermForKey(u.key)?'COMPANY_LOAN_TERMS_SET':rule===COMPANY_PF_RULE?'COMPANY_PAYROLL_RATE_SET':'COMPANY_ADVANCE_RATE_SET', sme.id, JSON.stringify({ ...(loanTermForKey(u.key) ? { rule } : {}), ratePct: before }), JSON.stringify({ ...(loanTermForKey(u.key) ? { rule } : {}), ratePct: u.value || null }), reason, now);
        const term = loanTermForKey(u.key);
        for (const loan of term ? repriceOpenLoans(db, sme.id, [term.column]) : []) {
          if (!repriced.includes(loan.facilityNo)) repriced.push(loan.facilityNo);
          db.prepare(`INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, reason, created_at)
            VALUES (?, ?, ?, ?, 'ADMIN', ?, 'FACILITY_RATE_CHANGED', 'FACILITY', ?, ?, ?, ?, ?)`)
            .run(newId('aud'), loan.facilityNo, actor.userId, actor.role, sme.id, loan.id, JSON.stringify(loan.before), JSON.stringify(loan.after), `Settings > Rates & Rules: ${reason}`, now);
        }
        continue;
      }
      upsertConfigKey(db, u.key, String(u.value), 'POLICY', 'Policy rate/rule setting', 'Credit Policy', actor.userId, now);
    }
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, 'RATES_RULES', ?, ?, 'ADMIN', 'RATES_RULES_UPDATED', 'CONFIG_REGISTER', 'RATES_RULES', ?, ?, ?)`
    ).run(newId('aud'), actor.userId, actor.role, JSON.stringify(updates), reason, now);
  });
  return repriced;
}

operationsRouter.post('/settings/change-requests/:id/decide', requirePortal('ADMIN'), requireSubmodule('settings:rates-rules'), requireCapability('canApprove'), (req, res) => {
  const { decision, notes } = (req.body || {}) as { decision?: string; notes?: unknown };
  if (decision !== 'APPROVE' && decision !== 'REJECT') return void res.status(400).json({ error: 'decision must be APPROVE or REJECT.' });
  if (notes !== undefined && (typeof notes !== 'string' || notes.length > 1000)) return void res.status(400).json({ error: 'Notes must be text of 1,000 characters or fewer.' });
  const cleanNotes = typeof notes === 'string' ? notes.trim() : '';
  if (decision === 'REJECT' && !cleanNotes) return void res.status(400).json({ error: 'Give a reason for rejecting this change.' });
  const db = getDb();
  const request = db.prepare('SELECT * FROM settings_change_requests WHERE id = ?').get(String(req.params.id)) as any;
  if (!request) return void res.status(404).json({ error: 'Change request not found.' });
  if (request.status !== 'PENDING') return void res.status(409).json({ error: `This change request is already ${String(request.status).toLowerCase()}.` });
  const gate = runInTx(db, () => gateDecision(db, 'RATES_RULES_CHANGE', request.id, req.auth!, request.requested_by, decision, request.payload_json));
  if ('respond' in gate) return void res.status(gate.respond.status).json(gate.respond.body);
  const updates = JSON.parse(request.payload_json) as Array<{ key: string; value: string }>;
  if (decision === 'APPROVE') {
    for (const u of updates) {
      const err = rateChange(u.key) ? (companyFeeTarget(db, u.key) ? (u.key.startsWith(COMPANY_FEE_PREFIX) && u.value!=='' && Number(u.value)===0?'A positive salary advance fee is required.':rateError(u.key,u.value)) : 'This company no longer exists. Reject the change.') : validatePolicyUpdate(u.key, u.value);
      if (err) return void res.status(409).json({ error: err });
    }
    const crossErr = policyCrossFieldError(db, new Map(updates.map((u) => [u.key, u.value])));
    if (crossErr) return void res.status(409).json({ error: crossErr });
  }
  const now = nowNairobiISO();
  runInTx(db, () => {
    gate.proceed();
    db.prepare(`UPDATE settings_change_requests SET status=?, decided_by=?, decided_by_name=?, decided_at=?, decision_notes=? WHERE id=? AND status='PENDING'`)
      .run(decision === 'APPROVE' ? 'APPROVED' : 'REJECTED', req.auth!.userId, req.auth!.fullName, now, cleanNotes || null, request.id);
    if (decision === 'APPROVE') {
      applyRatesRules(db, updates, req.auth!, `${request.reason || 'Rates & Rules change'} (requested by ${request.requested_by_name}, approved by ${req.auth!.fullName}${gate.signers.length ? ', ' + gate.signers.join(', ') : ''})`);
    } else {
      db.prepare(`INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, reason, created_at)
        VALUES (?, 'RATES_RULES', ?, ?, 'ADMIN', 'RATES_RULES_CHANGE_REJECTED', 'SETTINGS_CHANGE_REQUEST', ?, ?, ?)`).run(newId('aud'), req.auth!.userId, req.auth!.role, request.id, cleanNotes, now);
    }
  });
  res.json({ ok: true, status: decision === 'APPROVE' ? 'APPROVED' : 'REJECTED' });
});

operationsRouter.post('/settings/rate-overrides', requirePortal('ADMIN'), requireSubmodule('settings:rates-rules'), requireCapability('canAdd'), (req, res) => {
  const { entityType, entityId, entityName, ruleKey, overrideValue, notes } = req.body as {
    entityType?: 'AFFILIATE' | 'SME';
    entityId?: string;
    entityName?: string;
    ruleKey?: string;
    overrideValue?: string;
    notes?: string;
  };
  if (!entityType || !entityId || !ruleKey || overrideValue === undefined || overrideValue === '') {
    res.status(400).json({ error: 'entityType, entityId, ruleKey and overrideValue are required' });
    return;
  }
  if (entityType !== 'AFFILIATE' && entityType !== 'SME') {
    res.status(400).json({ error: `Invalid entityType: ${entityType}` });
    return;
  }
  if (entityType === 'AFFILIATE' && ruleKey !== 'AFF_YEAR1_RATE_PCT') {
    res.status(400).json({ error: 'AFFILIATE overrides only support ruleKey AFF_YEAR1_RATE_PCT.' });
    return;
  }
  if (entityType === 'SME' && ruleKey !== 'CUSTOM_MONTHLY_RATE_PCT' && ruleKey !== 'CUSTOM_ACCESS_FEE_PCT') {
    res.status(400).json({ error: `Unsupported SME override ruleKey: ${ruleKey}` });
    return;
  }

  const pct = Number(overrideValue);
  if (ruleKey === 'AFF_YEAR1_RATE_PCT') {
    if (!Number.isFinite(pct) || pct < 0.25 || pct > 1.0) {
      res.status(400).json({ error: 'Affiliate Year-1 override rate must be strictly between 0.25% and 1.00%.' });
      return;
    }
  } else if (!Number.isFinite(pct) || pct < 0 || pct > 50) {
    res.status(400).json({ error: 'SME custom override rate must be between 0% and 50%.' });
    return;
  }

  const db = getDb();
  const targetRow =
    entityType === 'AFFILIATE'
      ? (db.prepare(`SELECT id, full_name AS name FROM affiliates WHERE id = ?`).get(entityId) as { id: string; name: string } | undefined)
      : (db.prepare(`SELECT id, trading_name AS name FROM smes WHERE id = ?`).get(entityId) as { id: string; name: string } | undefined);
  if (!targetRow) {
    res.status(404).json({ error: `${entityType} entity not found: ${entityId}` });
    return;
  }
  if (entityType === 'SME') return void res.status(409).json({ error: 'Set company rates under Loan interest and fees by company, so they follow the approval rule.' });
  if (notes !== undefined && notes !== null && (typeof notes !== 'string' || notes.length > 500)) return void res.status(400).json({ error: 'Notes must be 500 characters or fewer.' });
  const authoritativeName = targetRow.name;
  const now = nowNairobiISO();
  const existing = db
    .prepare(`SELECT id FROM rate_overrides WHERE entity_type = ? AND entity_id = ? AND rule_key = ?`)
    .get(entityType, entityId, ruleKey) as { id: string } | undefined;

  const id = existing?.id || newId('ovr');
  runInTx(db, () => {
    if (existing) {
      db.prepare(
        `UPDATE rate_overrides SET override_value = ?, entity_name = ?, notes = ?, updated_by = ?, updated_at = ? WHERE id = ?`
      ).run(String(overrideValue), authoritativeName, notes?.trim() || null, req.auth!.fullName, now, id);
    } else {
      db.prepare(
        `INSERT INTO rate_overrides (id, entity_type, entity_id, entity_name, rule_key, override_value, notes, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(id, entityType, entityId, authoritativeName, ruleKey, String(overrideValue), notes?.trim() || null, req.auth!.fullName, now);
    }

    if (entityType === 'AFFILIATE' && ruleKey === 'AFF_YEAR1_RATE_PCT') {
      const bps = Math.round(pct * 100);
      db.prepare(`UPDATE affiliates SET commission_rate_bps = ? WHERE id = ?`).run(bps, entityId);
    }

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', 'RATE_OVERRIDE_SAVED', 'RATE_OVERRIDE', ?, ?, ?, ?)`
    ).run(newId('aud'), entityId, req.auth!.userId, req.auth!.role, id, JSON.stringify({ entityType, entityName: authoritativeName, ruleKey, overrideValue }), notes || 'Saved rate override', now);
  });

  res.status(existing ? 200 : 201).json({ override: db.prepare(`SELECT * FROM rate_overrides WHERE id = ?`).get(id) });
});

operationsRouter.delete('/settings/rate-overrides/:id', requirePortal('ADMIN'), requireSubmodule('settings:rates-rules'), requireCapability('canDelete'), (req, res) => {
  const id = String(req.params.id);
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM rate_overrides WHERE id = ?`).get(id) as any;
  if (!existing) {
    res.status(404).json({ error: 'Rate override not found' });
    return;
  }
  if (existing.rule_key === COMPANY_FEE_RULE || existing.rule_key === COMPANY_PF_RULE) return void res.status(409).json({ error: 'Change a company rate under Company rates, so it follows the approval rule.' });
  const now = nowNairobiISO();
  runInTx(db, () => {
    db.prepare(`DELETE FROM rate_overrides WHERE id = ?`).run(id);
    if (existing.entity_type === 'AFFILIATE' && existing.rule_key === 'AFF_YEAR1_RATE_PCT') {
      const defCfg = db.prepare(`SELECT value FROM config_register WHERE key = 'AFF_YEAR1_DEFAULT_PCT'`).get() as { value: string } | undefined;
      const defaultBps = Math.max(25, Math.min(100, Math.round((Number(defCfg?.value) || 0.5) * 100)));
      db.prepare(`UPDATE affiliates SET commission_rate_bps = ? WHERE id = ?`).run(defaultBps, existing.entity_id);
    }
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', 'RATE_OVERRIDE_DELETED', 'RATE_OVERRIDE', ?, ?, 'Removed custom rate override', ?)`
    ).run(newId('aud'), existing.entity_id, req.auth!.userId, req.auth!.role, id, JSON.stringify(existing), now);
  });

  res.json({ deleted: true });
});

operationsRouter.patch('/settings/:key', requirePortal('ADMIN'), requireSubmodule('settings:constants', 'settings:rates-rules', 'settings:profile'), requireCapability('canEdit'), (req, res) => {
  const configKey = String(req.params.key);
  const section=configKey.startsWith('PROFILE_')?'settings:profile':
    Object.hasOwn(POLICY_RULE_BOUNDS,configKey)?'settings:rates-rules':configKey.startsWith('CONST_')?'settings:constants':'';
  if (!section) return void res.status(403).json({error:'This setting is managed by the system.'});
  if (!isSubmoduleAllowed(req.auth!.access,section) ||
      (section==='settings:constants' && req.auth!.access.roleCode!=='SUPER_ADMIN'))
    return void res.status(403).json({error:'Permission denied for this setting.'});
  const { value, reason } = req.body as { value: string; reason?: string };
  if (value === undefined) {
    res.status(400).json({ error: 'value is required' });
    return;
  }
  const strVal = String(value);
  const isSecret = MASKED_CONST_KEYS.has(configKey);
  if (isSecret && (strVal === SECRET_MASK || strVal.startsWith('••••'))) {
    res.status(400).json({ error: 'Cannot overwrite masked secret credential with placeholder bullets.' });
    return;
  }
  const policyErr = validatePolicyUpdate(configKey, strVal);
  if (policyErr) {
    res.status(400).json({ error: policyErr });
    return;
  }

  const db = getDb();
  const existing = db.prepare(`SELECT * FROM config_register WHERE key = ?`).get(configKey) as
    | { key: string; value: string; version: number; category: string | null }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Configuration key not found' });
    return;
  }
  const needed = requiredSubmoduleForConfig(existing);
  if (!needed) {
    res.status(403).json({ error: 'This configuration key is protected and cannot be edited here.' });
    return;
  }
  if (!isSubmoduleAllowed(req.auth!.access, needed)) {
    res.status(403).json({ error: `Role permission denied: ${req.auth!.role} lacks access to ${needed}.` });
    return;
  }
  const valueErr = needed === 'settings:rates-rules'
    ? policyCrossFieldError(db, new Map([[configKey, strVal]]))
    : constantValueError(db, configKey, strVal.trim());
  if (valueErr) {
    res.status(400).json({ error: valueErr });
    return;
  }
  const now = nowNairobiISO();
  runInTx(db, () => {
    db.prepare(
      `UPDATE config_register SET value = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE key = ?`
    ).run(strVal, req.auth!.userId, now, configKey);

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', 'CONFIG_UPDATED', 'CONFIG_REGISTER', ?, ?, ?, ?, ?)`
    ).run(
      newId('aud'),
      configKey,
      req.auth!.userId,
      req.auth!.role,
      configKey,
      JSON.stringify({ value: isSecret ? SECRET_MASK : existing.value, version: existing.version }),
      JSON.stringify({ value: isSecret ? SECRET_MASK : strVal, version: existing.version + 1 }),
      reason || 'Admin configuration update',
      now
    );
  });

  res.json({ config: sanitizeConfigRow(db.prepare(`SELECT * FROM config_register WHERE key = ?`).get(configKey)) });
});

// =========================================================================
// REPORTS & REGULATORY ANALYTICS SUITE (4 Submodules + Signed Archive)
// =========================================================================

function buildReportsHubPayload(
  db: ReturnType<typeof getDb>,
  asOfDateInput?: string,
  productFamilyInput?: string,
  includeArchive = true
) {
  ensureChartOfAccounts(db);
  const asOfDate = (asOfDateInput || todayNairobiISO()).slice(0, 10);
  const productFamily = (productFamilyInput || 'ALL').toUpperCase();

  // Official branding from Settings > Profile for printable packs
  const profileRows = db.prepare(`SELECT key, value FROM config_register WHERE key LIKE 'PROFILE_%' OR key IN ('SA_PROCESSING_FEE_BPS','CBK_CRB_NOTICE_DAYS','AFF_YEAR1_MIN_BPS','AFF_YEAR1_MAX_BPS')`).all() as Array<{ key: string; value: string }>;
  const cfg = new Map<string, string>();
  for (const r of profileRows) cfg.set(r.key, r.value);

  const companyProfile = {
    companyName: cfg.get('PROFILE_COMPANY_NAME') ?? '',
    address: cfg.get('PROFILE_ADDRESS') ?? '',
    phone: cfg.get('PROFILE_PHONE') ?? '',
    email: cfg.get('PROFILE_EMAIL') ?? '',
    kraPin: cfg.get('PROFILE_KRA_PIN') ?? '',
    cbkLicense: cfg.get('PROFILE_CBK_LICENSE') ?? '',
    settlementBank: cfg.get('PROFILE_SETTLEMENT_BANK') ?? '',
    logoDataUrl: cfg.get('PROFILE_LOGO_DATA_URL') || '/images/mkash-logo.png',
  };

  // 1. EXECUTIVE & PORTFOLIO
  const allFacilities = db
    .prepare(
      `SELECT id, facility_no, product_family, structure, obligor_type, obligor_id, obligor_name,
              (SELECT i.limit_facility_id FROM payroll_application_intents i WHERE i.application_id=facilities.application_id) AS payroll_limit_id,
              approved_limit_cents, disbursed_principal_cents, outstanding_principal_cents,
              accrued_interest_fees_cents, interest_rate_bps, fee_bps, access_fee_bps, maintenance_fee_bps,
              next_due_date, maturity_date, days_past_due, status, created_at
       FROM facilities WHERE substr(COALESCE(start_date, created_at), 1, 10) <= ?
       ORDER BY outstanding_principal_cents DESC, facility_no ASC`
    )
    .all(asOfDate) as any[];

  const allAdvances = db
    .prepare(
      `SELECT sa.*, s.trading_name AS sme_name,
              (SELECT COALESCE(SUM(i.paid_amount_cents), 0) FROM invoices i WHERE i.salary_advance_id = sa.id AND i.status <> 'VOID') AS recovered_cents,
              (SELECT MIN(i.due_date) FROM invoices i WHERE i.salary_advance_id = sa.id AND i.status IN ('ISSUED','OVERDUE','PARTIALLY_PAID') AND i.total_amount_cents > i.paid_amount_cents) AS recovery_due_date
       FROM salary_advances sa
       LEFT JOIN smes s ON s.id = sa.sme_id
       WHERE substr(sa.requested_at, 1, 10) <= ?
         AND sa.status IN ('DISBURSED','EMPLOYER_OVERDUE','SETTLED_BY_PAYROLL_NETTING','SETTLED_BY_EMPLOYER_REMITTANCE')
       ORDER BY sa.requested_at DESC`
    )
    .all(asOfDate) as any[];

  const pipelineRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(requested_amount_cents), 0) AS total_cents
       FROM ${OPEN_LOAN_DEMAND}
       WHERE substr(created_at,1,10) <= ? AND (? = 'ALL' OR product_family = ?)`
    )
    .get(asOfDate, productFamily, productFamily) as { cnt: number; total_cents: number };

  const funded = allFacilities.filter(f => f.disbursed_principal_cents > 0);
  const pfFacs = funded.filter((f) => f.product_family === 'PAYROLL_FINANCING');
  const wcFacs = funded.filter((f) => f.product_family === 'WORKING_CAPITAL');
  const diFacs = funded.filter((f) => f.product_family === 'DIGITAL_INFRASTRUCTURE');

  const sumBy = (arr: any[], field: string) => arr.reduce((acc, r) => acc + Number(r[field] || 0), 0);
  const advanceBalance = (a: any) => ['DISBURSED','EMPLOYER_OVERDUE'].includes(a.status) ? Math.max(0, a.requested_amount_cents - a.recovered_cents) : 0;
  const ageFacility = facilityAgeing(db);
  const weightedRate = (rows: any[]) => {
    const principal = sumBy(rows, 'disbursed_principal_cents');
    return principal ? rows.reduce((n, f) => n + Number(f.interest_rate_bps || f.fee_bps || 0) / 100 * f.disbursed_principal_cents, 0) / principal : 0;
  };

  const rawProductMix = [
    {
      family: 'PAYROLL_FINANCING',
      label: 'Payroll Financing (Overdraft)',
      color: '#162E6E',
      count: pfFacs.length,
      disbursedCents: sumBy(pfFacs, 'disbursed_principal_cents'),
      outstandingCents: sumBy(pfFacs, 'outstanding_principal_cents'),
      revenueCents: sumBy(pfFacs, 'accrued_interest_fees_cents'),
      avgRatePct: weightedRate(pfFacs),
    },
    {
      family: 'SALARY_ADVANCE',
      label: `Salary Advances (Net pay bands · company fee)`,
      color: '#0149C5',
      count: allAdvances.length,
      disbursedCents: sumBy(allAdvances, 'requested_amount_cents'),
      outstandingCents: allAdvances.reduce((n, a) => n + advanceBalance(a), 0),
      revenueCents: sumBy(allAdvances, 'processing_fee_cents'),
      avgRatePct: sumBy(allAdvances, 'requested_amount_cents') ? 100 * sumBy(allAdvances, 'processing_fee_cents') / sumBy(allAdvances, 'requested_amount_cents') : 0,
    },
    {
      family: 'WORKING_CAPITAL',
      label: 'Working Capital Loans',
      color: '#0B8BE8',
      count: wcFacs.length,
      disbursedCents: sumBy(wcFacs, 'disbursed_principal_cents'),
      outstandingCents: sumBy(wcFacs, 'outstanding_principal_cents'),
      revenueCents: sumBy(wcFacs, 'accrued_interest_fees_cents'),
      avgRatePct: weightedRate(wcFacs),
    },
    {
      family: 'DIGITAL_INFRASTRUCTURE',
      label: 'Digital Infrastructure Loans',
      color: '#1F9D45',
      count: diFacs.length,
      disbursedCents: sumBy(diFacs, 'disbursed_principal_cents'),
      outstandingCents: sumBy(diFacs, 'outstanding_principal_cents'),
      revenueCents: sumBy(diFacs, 'accrued_interest_fees_cents'),
      avgRatePct: weightedRate(diFacs),
    },
  ];

  const totalBookOutstanding = rawProductMix.reduce((a, p) => a + p.outstandingCents, 0);
  const productMix = rawProductMix.map((p) => ({
    ...p,
    sharePct: totalBookOutstanding > 0 ? Number(((p.outstandingCents / totalBookOutstanding) * 100).toFixed(1)) : 0,
  }));

  const facilityBookRows = [
    ...funded.map((f) => ({
      id: f.id,
      ref_no: f.facility_no,
      obligor_name: f.obligor_name,
      obligor_type: f.obligor_type,
      product_family: f.product_family,
      structure: f.structure,
      approved_limit_cents: f.approved_limit_cents,
      disbursed_principal_cents: f.disbursed_principal_cents,
      outstanding_principal_cents: f.outstanding_principal_cents,
      accrued_interest_fees_cents: f.accrued_interest_fees_cents,
      rate_pct: Number((Number(f.interest_rate_bps || f.fee_bps || 0) / 100).toFixed(2)),
      days_past_due: ageFacility(f).daysPastDue,
      maturity_date: f.maturity_date || f.next_due_date || '—',
      status: f.status,
    })),
    ...allAdvances.map((a) => ({
      id: a.id,
      ref_no: a.advance_no,
      obligor_name: `${a.sme_name || 'Employer'} (${a.employee_name})`,
      obligor_type: 'SME',
      product_family: 'SALARY_ADVANCE',
      structure: 'ADVANCE',
      approved_limit_cents: a.one_third_limit_cents,
      disbursed_principal_cents: a.requested_amount_cents,
      outstanding_principal_cents: advanceBalance(a),
      accrued_interest_fees_cents: a.processing_fee_cents,
      rate_pct:
        a.requested_amount_cents > 0 && a.processing_fee_cents > 0
          ? Number(((Number(a.processing_fee_cents) / Number(a.requested_amount_cents)) * 100).toFixed(2))
          : 0,
      days_past_due: advanceBalance(a) && a.recovery_due_date ? Math.max(0, Math.floor((Date.parse(todayNairobiISO()) - Date.parse(a.recovery_due_date)) / 86400000)) : 0,
      maturity_date: a.recovery_due_date || 'Next Payroll Netting',
      status: a.status,
    })),
  ].filter((r) => productFamily === 'ALL' || r.product_family === productFamily);

  const filteredMix = productFamily === 'ALL' ? productMix : productMix.filter((p) => p.family === productFamily);
  const filteredDisbSum = filteredMix.reduce((a, p) => a + p.disbursedCents, 0);
  const weightedNum = filteredMix.reduce((a, p) => a + p.avgRatePct * p.disbursedCents, 0);
  const portfolioSummary = {
    basis: 'Records originated through cutoff. Balances, assignments, ageing and security reflect current register state.',
    disbursedPrincipalCents: filteredDisbSum,
    outstandingPrincipalCents: filteredMix.reduce((a, p) => a + p.outstandingCents, 0),
    accruedInterestFeesCents: filteredMix.reduce((a, p) => a + p.revenueCents, 0),
    approvedLimitsCents: allFacilities
      .filter((f) => !f.payroll_limit_id && (productFamily === 'ALL' || f.product_family === productFamily))
      .reduce((a, f) => a + Number(f.approved_limit_cents || 0), 0),
    demandPipelineCents: pipelineRow.total_cents,
    pendingApplicationsCount: pipelineRow.cnt,
    activeAccountCount: facilityBookRows.filter((r) => !['SETTLED', 'WRITTEN_OFF', 'SETTLED_BY_PAYROLL_NETTING', 'SETTLED_BY_EMPLOYER_REMITTANCE'].includes(r.status)).length,
    weightedYieldPct:
      filteredDisbSum > 0
        ? Number((weightedNum / filteredDisbSum).toFixed(2))
        : filteredMix.length > 0
          ? Number((filteredMix.reduce((a, p) => a + p.avgRatePct, 0) / filteredMix.length).toFixed(2))
          : 0,
  };

  // 2. PAYROLL & CREDIT RISK
  const scopedFacilities =
    productFamily === 'ALL'
      ? allFacilities
      : allFacilities.filter((f) => f.product_family === productFamily);
  const bucketDefs = [
    { key: 'CURRENT', label: 'Current (0 DPD)', min: 0, max: 0, cbkRatePct: 0, color: '#1F9D45' },
    { key: 'WATCH', label: 'Watch (1–30 DPD)', min: 1, max: 30, cbkRatePct: 1, color: '#F5B70B' },
    { key: 'SUBSTANDARD', label: 'Substandard (31–60 DPD)', min: 31, max: 60, cbkRatePct: 20, color: '#EA7317' },
    { key: 'DOUBTFUL', label: 'Doubtful (61–89 DPD)', min: 61, max: 89, cbkRatePct: 50, color: '#D92D20' },
    { key: 'LOSS', label: 'Loss (90+ DPD)', min: 90, max: Number.MAX_SAFE_INTEGER, cbkRatePct: 100, color: '#7F1D1D' },
  ];
  const parBuckets = bucketDefs.map((b) => {
    const matched = scopedFacilities.filter((f) => {
      const dpd = ageFacility(f).daysPastDue;
      return !['SETTLED','WRITTEN_OFF'].includes(f.status) && f.outstanding_principal_cents > 0 && dpd >= b.min && dpd <= b.max;
    });
    const exposureCents = sumBy(matched, 'outstanding_principal_cents');
    const requiredProvisionCents = matched.reduce((n, f) => n + ageFacility(f).recommendedProvisionCents, 0);
    return {
      ...b,
      facilityCount: matched.length,
      facilityRefs: matched.map((f) => f.facility_no),
      exposureCents,
      requiredProvisionCents,
    };
  });
  const totalFacOutstanding = parBuckets.reduce((n, bucket) => n + bucket.exposureCents, 0);
  const par30ExposureCents = parBuckets
    .filter((b) => ['SUBSTANDARD', 'DOUBTFUL', 'LOSS'].includes(b.key))
    .reduce((a, b) => a + b.exposureCents, 0);
  const totalRequiredProvisionCents = parBuckets.reduce((a, b) => a + b.requiredProvisionCents, 0);
  const bookedProvisionCents = (
    db.prepare(`SELECT COALESCE(SUM(cc.provision_cents), 0) AS total FROM collection_cases cc JOIN facilities f ON f.id = cc.facility_id WHERE substr(COALESCE(f.start_date,f.created_at),1,10) <= ? AND (? = 'ALL' OR f.product_family = ?)`).get(asOfDate, productFamily, productFamily) as { total: number }
  ).total;
  const par30Pct = totalFacOutstanding > 0 ? Number(((par30ExposureCents / totalFacOutstanding) * 100).toFixed(2)) : 0;

  const scorecardGrades = db
    .prepare(
      `SELECT score_band,
              COUNT(*) AS assessments_count,
              ROUND(AVG(policy_score), 1) AS avg_score,
              ROUND(AVG(COALESCE(data_confidence_score, 0)), 1) AS avg_confidence,
              SUM(CASE WHEN is_provisional = 1 THEN 1 ELSE 0 END) AS provisional_count
       FROM credit_score_assessments sc
       WHERE substr(sc.created_at,1,10) <= ? AND EXISTS (
         SELECT 1 FROM credit_applications app WHERE app.id = sc.application_id AND (? = 'ALL' OR app.product_family = ?))
       GROUP BY score_band
       ORDER BY score_band ASC`
    )
    .all(asOfDate, productFamily, productFamily);

  const collateralAssets = db.prepare(`SELECT ac.* FROM assets_collateral ac JOIN facilities f ON f.id = ac.facility_id AND f.obligor_type = 'SME' AND f.obligor_id = ac.sme_id
    WHERE ac.status = 'ACTIVE' AND f.status IN ('ACTIVE','OVERDUE','RESTRUCTURED') AND f.outstanding_principal_cents > 0
    AND substr(ac.created_at,1,10) <= ? AND substr(COALESCE(f.start_date,f.created_at),1,10) <= ? AND (? = 'ALL' OR f.product_family = ?)`).all(asOfDate, asOfDate, productFamily, productFamily) as any[];
  const eligibleAssets = collateralAssets.filter((a) => a.pledgeable_legal_status === 'PLEDGEABLE_PERFECTED');
  const totalOmvCents = sumBy(collateralAssets, 'valuation_cents');
  const eligibleFsvCents = sumBy(eligibleAssets, 'fsv_cents');
  const collateralSummary = {
    totalAssetsCount: collateralAssets.length,
    perfectedCount: collateralAssets.filter((a) => a.pledgeable_legal_status === 'PLEDGEABLE_PERFECTED').length,
    pendingPerfectionCount: collateralAssets.filter((a) => a.pledgeable_legal_status === 'LEGAL_REVIEW_PENDING').length,
    nonAssignableExcludedCount: collateralAssets.filter((a) => a.pledgeable_legal_status === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT').length,
    totalOmvCents,
    eligibleFsvCents,
    fsvCoverageRatioPct:
      totalFacOutstanding > 0 ? Number(((eligibleFsvCents / totalFacOutstanding) * 100).toFixed(1)) : 0,
  };

  const maturitySchedule = db
    .prepare(
      `SELECT d.id, d.drawdown_no, d.principal_cents, d.outstanding_cents, d.disbursement_date,
              d.maturity_30d_date, d.maturity_24th_date, d.maturity_next_payroll_date,
              d.effective_due_date, d.controlling_constraint, d.status,
              f.facility_no, COALESCE(s.trading_name, f.obligor_name) AS obligor_name
       FROM facility_drawdowns d
       JOIN facilities f ON f.id = d.facility_id
       LEFT JOIN smes s ON s.id = d.sme_id
       WHERE substr(d.disbursement_date,1,10) <= ? AND f.product_family = 'PAYROLL_FINANCING' AND (? IN ('ALL','PAYROLL_FINANCING'))
       ORDER BY d.effective_due_date ASC`
    )
    .all(asOfDate, productFamily);

  const smes = db.prepare(`SELECT id, trading_name, sector, next_payroll_date, kyb_status FROM smes WHERE substr(created_at,1,10) <= ? AND (? IN ('ALL','SALARY_ADVANCE','PAYROLL_FINANCING')) ORDER BY trading_name`).all(asOfDate, productFamily) as any[];
  const employerLedger = smes.map((s) => {
    const empRow = db
      .prepare(
        `SELECT COUNT(*) AS total_emp,
                SUM(CASE WHEN status = 'ACTIVE' THEN 1 ELSE 0 END) AS active_emp,
                SUM(CASE WHEN status IN ('FIRED','LEFT','SUSPENDED') THEN 1 ELSE 0 END) AS departed_emp
         FROM sme_employees WHERE sme_id = ?`
      )
      .get(s.id) as { total_emp: number; active_emp: number; departed_emp: number };
    const saList = allAdvances.filter((a) => a.sme_id === s.id);
    const openSa = saList.filter((a) => advanceBalance(a) > 0);
    const departedFollowups = openSa.filter((a) => Number(a.employer_followup_flag) === 1);
    const pfBatches = db.prepare(`SELECT COUNT(*) AS cnt FROM payroll_batches
      WHERE sme_id = ? AND substr(created_at,1,10) <= ?`).get(s.id, asOfDate) as { cnt: number };
    const netted = db.prepare(`SELECT COALESCE(SUM(pl.sa_deduction_cents), 0) AS cents FROM payroll_lines pl
      JOIN payroll_batches pb ON pb.id = pl.batch_id WHERE pb.sme_id = ? AND pl.payout_status = 'PAID' AND substr(pl.paid_at,1,10) <= ?`).get(s.id, asOfDate);
    return {
      sme_id: s.id,
      trading_name: s.trading_name,
      sector: s.sector,
      next_payroll_date: s.next_payroll_date,
      active_employees: empRow.active_emp || 0,
      departed_employees: empRow.departed_emp || 0,
      sa_disbursed_cents: sumBy(saList, 'requested_amount_cents'),
      sa_netted_cents: Number(netted?.cents || 0),
      sa_open_obligor_cents: openSa.reduce((n, a) => n + advanceBalance(a), 0),
      departed_followup_count: departedFollowups.length,
      departed_followup_cents: departedFollowups.reduce((n, a) => n + advanceBalance(a), 0),
      payroll_batches_count: pfBatches.cnt || 0,
    };
  });

  // 3. TREASURY, TAX & COMPLIANCE
  // Receipts are recognized on their value date. A cheque remains pending until its
  // dated clearing or return decision; later decisions must not leak into earlier reports.
  const receipts = db.prepare(`SELECT r.id,r.receipt_no,r.invoice_id,r.amount_cents,r.channel,
      CASE WHEN r.channel<>'CHEQUE' THEN r.clearing_status
           WHEN EXISTS (SELECT 1 FROM audit_events e WHERE e.entity_type='PAYMENT_RECEIPT' AND e.entity_id=r.id
             AND e.action IN ('CHEQUE_CLEARED','CHEQUE_RETURNED')) THEN COALESCE(
             (SELECT CASE e.action WHEN 'CHEQUE_CLEARED' THEN 'CLEARED' ELSE 'RETURNED' END FROM audit_events e
              WHERE e.entity_type='PAYMENT_RECEIPT' AND e.entity_id=r.id AND e.action IN ('CHEQUE_CLEARED','CHEQUE_RETURNED')
                AND substr(e.created_at,1,10)<=? ORDER BY e.created_at DESC,e.rowid DESC LIMIT 1),'PENDING_CLEARING')
           WHEN r.clearing_status='PENDING_CLEARING' OR ?>=? THEN r.clearing_status ELSE 'UNVERIFIED' END AS state
    FROM payment_receipts r WHERE r.value_date<=?`).all(asOfDate,asOfDate,todayNairobiISO(),asOfDate) as any[];
  const cleared = receipts.filter(r => r.state === 'CLEARED');
  const pending = receipts.filter(r => r.state === 'PENDING_CLEARING' && r.channel === 'CHEQUE');
  const receiptStats = {cleared_cents:sumBy(cleared,'amount_cents'),cleared_cnt:cleared.length,pending_cents:sumBy(pending,'amount_cents'),pending_cnt:pending.length};

  const billed = db.prepare(`SELECT i.id,i.total_amount_cents FROM invoices i WHERE i.issue_date<=? AND
    COALESCE((SELECT json_extract(e.before_json,'$.status') FROM audit_events e WHERE e.entity_type='INVOICE'
       AND e.entity_id=i.id AND e.action='INVOICE_STATUS_UPDATED' AND substr(e.created_at,1,10)>?
       ORDER BY e.created_at,e.rowid LIMIT 1),i.status) NOT IN ('DRAFT','VOID')`).all(asOfDate,asOfDate) as any[];
  const billedIds = new Set(billed.map(i=>i.id));
  const standaloneCollections = db.prepare(`SELECT e.entity_id AS invoice_id,l.debit_cents AS amount_cents FROM journals j
      JOIN journal_lines l ON l.journal_id=j.id AND l.account_code IN ('1010','1020') AND l.debit_cents>0
      JOIN audit_events e ON e.id=j.source_event_id AND e.action='INVOICE_PAYMENT_RECORDED'
      WHERE j.source_module='INVOICE_SETTLEMENT' AND j.posting_date<=?`).all(asOfDate) as any[];
  const collections = [...cleared, ...standaloneCollections].filter(r=>billedIds.has(r.invoice_id));
  const invoiceStats = {cnt:billed.length,billed_cents:sumBy(billed,'total_amount_cents'),collected_cents:sumBy(collections,'amount_cents')};

  const tb = getTrialBalance(db, asOfDate);
  const affiliateCommissions = db.prepare(`SELECT ca.*, a.full_name AS affiliate_name,a.affiliate_code,s.trading_name AS sme_name,
      CASE WHEN EXISTS (SELECT 1 FROM journals j WHERE j.source_module='AFFILIATE_PAYOUT' AND j.source_event_id=ca.id AND j.posting_date<=?)
             OR EXISTS (SELECT 1 FROM payment_instructions p WHERE p.source_type='AFFILIATE_COMMISSION' AND p.source_id=ca.id
                  AND p.status='SUCCESS' AND substr(p.created_at,1,10)<=?) THEN 'PAID'
        ELSE COALESCE((SELECT json_extract(e.after_json,'$.status') FROM audit_events e WHERE e.entity_id=ca.id
            AND e.action='COMMISSION_STATUS_UPDATED' AND substr(e.created_at,1,10)<=? ORDER BY e.created_at DESC,e.rowid DESC LIMIT 1),
          (SELECT json_extract(e.before_json,'$.status') FROM audit_events e WHERE e.entity_id=ca.id AND e.action='COMMISSION_STATUS_UPDATED'
            AND substr(e.created_at,1,10)>? ORDER BY e.created_at,e.rowid LIMIT 1),
          CASE WHEN ca.status='ACCRUED' THEN 'ACCRUED' WHEN ?>=? THEN ca.status ELSE 'UNVERIFIED' END)
      END AS cutoff_status
    FROM commission_accruals ca JOIN affiliates a ON a.id=ca.affiliate_id LEFT JOIN smes s ON s.id=ca.sme_id
    WHERE ca.disbursement_date<=? AND (ca.product_family=? OR ?='ALL') ORDER BY ca.disbursement_date DESC,ca.id`)
    .all(asOfDate,asOfDate,asOfDate,asOfDate,asOfDate,todayNairobiISO(),asOfDate,productFamily,productFamily)
    .map(c=>({...c,status:c.cutoff_status})) as any[];
  const totalCommissionAccruedCents = sumBy(affiliateCommissions.filter(c=>c.status!=='REVERSED'),'commission_amount_cents');
  const totalCommissionPaidCents = sumBy(affiliateCommissions.filter(c=>c.status==='PAID'),'commission_amount_cents');

  const payrollRuns = db.prepare(`SELECT * FROM internal_payroll_runs WHERE period_label<=? AND substr(created_at,1,10)<=?
    ORDER BY period_label DESC,created_at DESC,id`).all(asOfDate.slice(0,7),asOfDate) as any[];
  const latestPeriod = payrollRuns[0]?.period_label;
  const periodRuns = payrollRuns.filter(r=>r.period_label===latestPeriod);
  const statutoryRemittances = db.prepare(`SELECT rm.*,r.run_no, j.posting_date AS payment_value_date FROM internal_statutory_remittances rm
    JOIN internal_payroll_runs r ON r.id=rm.run_id LEFT JOIN journals j ON j.source_module='INTERNAL_PAYROLL' AND j.source_event_id='REM-'||rm.id
    WHERE rm.period_label=? AND substr(rm.created_at,1,10)<=? ORDER BY rm.authority,rm.id`).all(latestPeriod || '',asOfDate)
    .map(r=>{
      const paidDate = String(r.payment_value_date || r.paid_at || '').slice(0,10);
      if (r.status==='PAID' && (!paidDate || paidDate>asOfDate)) return {...r,status:paidDate?'PENDING':'UNVERIFIED',reference_no:null,paid_by:null,paid_at:null,payment_value_date:null};
      return r;
    }) as any[];
  const liability = (authority:string) => sumBy(statutoryRemittances.filter(r=>r.authority===authority),'amount_cents');
  const statutorySummary = {runsCount:periodRuns.length,staffCount:sumBy(periodRuns,'staff_count'),latestPeriod:latestPeriod || 'No posted payroll',
    totalGrossCents:sumBy(periodRuns,'total_gross_cents'),totalPayeCents:liability('KRA_PAYE'),totalNssfCents:liability('NSSF'),
    totalShifCents:liability('SHA_SHIF'),totalAhlCents:liability('KRA_AHL'),totalStatutoryCents:sumBy(statutoryRemittances,'amount_cents'),
    totalAdvanceRecoveryCents:sumBy(periodRuns,'total_advance_deduction_cents'),totalNetPayoutCents:sumBy(periodRuns,'total_net_payout_cents')};

  const countAt = (sql:string) => Number(db.prepare(sql).get(asOfDate)?.n || 0);
  const docHashCount = countAt("SELECT COUNT(*) n FROM credit_score_documents WHERE length(sha256_hash)=64 AND lower(sha256_hash) NOT GLOB '*[^0-9a-f]*' AND substr(created_at,1,10)<=?");
  const caseCount = countAt('SELECT COUNT(*) n FROM collection_cases WHERE substr(created_at,1,10)<=?');
  const advanceCount = countAt('SELECT COUNT(*) n FROM salary_advances WHERE substr(requested_at,1,10)<=?');
  const auditCount = countAt('SELECT COUNT(*) n FROM audit_events WHERE substr(created_at,1,10)<=?');
  const loginCount = countAt('SELECT COUNT(*) n FROM login_activity_logs WHERE substr(created_at,1,10)<=?');
  const cbkReadiness = [
    {code:'CBK-GL-01',control:'General ledger',benchmark:'Equal debits and credits at cutoff',status:tb.totalDebitsCents===0?'NO_ACTIVITY':tb.isBalanced?'BALANCED':'ACTION_REQUIRED',
      evidence:tb.totalDebitsCents+' debit cents; '+tb.totalCreditsCents+' credit cents'},
    {code:'CBK-CHQ-02',control:'Cheque clearing',benchmark:'Review pending receipts against bank and clearing journals',status:'REVIEW_REQUIRED',
      evidence:pending.length+' pending cheque receipts; '+receipts.filter(r=>r.state==='UNVERIFIED').length+' historical clearing dates unverified'},
    {code:'CBK-CRB-03',control:'Collections case review',benchmark:'Inspect notices, delivery and dispute evidence per case',status:'REVIEW_REQUIRED',evidence:caseCount+' collection cases opened by cutoff'},
    {code:'CBK-PRICING-04',control:'Salary advance terms',benchmark:'Review the signed terms and salary snapshot for each advance',status:'REVIEW_REQUIRED',evidence:advanceCount+' advance records by cutoff'},
    {code:'CBK-KYC-05',control:'Underwriting document integrity',benchmark:'Recompute the file digest and review the signed decision',status:'REVIEW_REQUIRED',evidence:docHashCount+' records carry a 64-character hexadecimal digest'},
    {code:'CBK-AUD-06',control:'Access and approvals',benchmark:'Review actors, permissions and maker/checker decisions',status:'REVIEW_REQUIRED',evidence:auditCount+' audit events; '+loginCount+' authentication events by cutoff'}
  ];

  // 4. ARCHIVE & SCHEDULES
  const generatedReports = includeArchive ? db.prepare(`SELECT id, report_no, report_key, title, as_of_date, row_count,
    control_total_cents, generated_by, created_at FROM generated_reports ORDER BY created_at DESC, report_no DESC`).all() : [];
  const schedules = includeArchive ? db.prepare('SELECT * FROM report_schedules ORDER BY created_at DESC, schedule_no DESC').all() : [];

  return {
    asOfDate,
    productFamily,
    generatedAtEat: nowNairobiISO(),
    companyProfile,
    portfolio: {
      summary: portfolioSummary,
      productMix,
      facilityBook: facilityBookRows,
    },
    riskPayroll: {
      par30Pct,
      par30ExposureCents,
      totalRequiredProvisionCents,
      bookedProvisionCents,
      parBuckets,
      scorecardGrades,
      collateralSummary,
      maturitySchedule,
      employerLedger,
    },
    treasuryCompliance: {
      cashflow: {
        clearedReceiptsCents: receiptStats.cleared_cents || 0,
        clearedCount: receiptStats.cleared_cnt || 0,
        pendingChequesCents: receiptStats.pending_cents || 0,
        pendingChequesCount: receiptStats.pending_cnt || 0,
        totalInvoicedCents: invoiceStats.billed_cents || 0,
        totalCollectedInvoicedCents: invoiceStats.collected_cents || 0,
        invoiceCount: invoiceStats.cnt || 0,
        collectionRealizationPct:
          (invoiceStats.billed_cents || 0) > 0
            ? Number((((invoiceStats.collected_cents || 0) / invoiceStats.billed_cents) * 100).toFixed(1))
            : 0,
        trialBalance: {
          isBalanced: tb.isBalanced,
          totalDebitsCents: tb.totalDebitsCents,
          totalCreditsCents: tb.totalCreditsCents,
          accountCount: tb.accounts.length,
        },
      },
      affiliateSummary: {
        totalAccruedCents: totalCommissionAccruedCents,
        totalPaidCents: totalCommissionPaidCents,
        accrualCount: affiliateCommissions.length,
        eligibleOnlyVerified: affiliateCommissions.every(
          (c) => (c.product_family === 'PAYROLL_FINANCING' || c.product_family === 'SALARY_ADVANCE') && Number(c.activation_year) === 1
        ),
      },
      affiliateCommissions,
      statutoryHr: {
        summary: statutorySummary,
        remittances: statutoryRemittances,
      },
      cbkReadiness,
    },
    generatedReports,
    schedules,
  };
}

const VALID_REPORT_KEYS = new Set([
  'PORTFOLIO',
  'RISK_PAR',
  'PAYROLL_NETTING',
  'TREASURY_REVENUE',
  'STATUTORY_HR',
  'CBK_COMPLIANCE',
]);
const VALID_PRODUCT_FAMILIES = new Set([
  'ALL',
  'PAYROLL_FINANCING',
  'SALARY_ADVANCE',
  'WORKING_CAPITAL',
  'DIGITAL_INFRASTRUCTURE',
]);
const VALID_SCHEDULE_CADENCES = new Set(['DAILY_EOD', 'WEEKLY_MON', 'MONTHLY_1ST', 'MONTHLY_9TH_STATUTORY']);
const VALID_SCHEDULE_FORMATS = new Set(['PDF_PACK', 'CSV', 'JSON']);
const VALID_SCHEDULE_STATUSES = new Set(['ACTIVE', 'PAUSED']);

const reportColumns: Record<string, string[]> = {
  PORTFOLIO: ['ref_no','obligor_name','product_family','approved_limit_cents','disbursed_principal_cents','outstanding_principal_cents','accrued_interest_fees_cents','status'],
  RISK_PAR: ['label','facilityCount','exposureCents','cbkRatePct','requiredProvisionCents'],
  PAYROLL_NETTING: ['trading_name','active_employees','sa_disbursed_cents','sa_netted_cents','sa_open_obligor_cents','departed_followup_cents'],
  TREASURY_REVENUE: ['id','referral_id','source_ref','affiliate_name','sme_name','product_family','disbursement_date','rate_bps','commission_base_cents','commission_amount_cents','status'],
  STATUTORY_HR: ['id','run_no','period_label','authority','due_date','amount_cents','status','reference_no'],
  CBK_COMPLIANCE: ['code','control','benchmark','status','evidence'],
};

function snapshotDigest(row: Record<string, unknown>) {
  const fields = ['id','report_no','report_key','title','as_of_date','filters_json','columns_json','row_count','control_total_cents',
    'summary_json','rows_snapshot_json','generated_by','created_at'];
  return createHash('sha256').update(JSON.stringify(fields.map(key => row[key]))).digest('hex');
}

function readReportSnapshot(db: ReturnType<typeof getDb>, id: string) {
  const row = db.prepare('SELECT * FROM generated_reports WHERE id = ?').get(id) as Record<string, any> | undefined;
  if (!row) return null;
  const audit = db.prepare("SELECT id, actor_user_id, after_json FROM audit_events WHERE entity_type='GENERATED_REPORT' AND entity_id=? AND action='REPORT_SNAPSHOT_SIGNED' ORDER BY rowid LIMIT 1").get(id);
  const parse = (raw: unknown, fallback: unknown) => { try { return JSON.parse(String(raw)); } catch { return fallback; } };
  const expected = audit && parse(audit.after_json, {})?.sha256;
  const baseline = db.prepare("SELECT source_ref, sha256 FROM ownership_review WHERE record_table='generated_reports' AND record_id=? AND disposition='BACKUP_BASELINE'").get(id);
  const actual = snapshotDigest(row);
  return { ...row, report_no: String(row.report_no), columns: parse(row.columns_json, []), filters: parse(row.filters_json, {}), summary: parse(row.summary_json, {}),
    rowsSnapshot: parse(row.rows_snapshot_json, []), verification: expected ? (expected === actual ? 'Verified' : 'Mismatch') : baseline ? (baseline.sha256 === actual ? 'Matches archived backup' : 'Mismatch') : 'Legacy · unverified',
    backupReference: baseline?.source_ref || null, backupSha256: baseline?.sha256 || null,
    sha256: actual, recordedSha256: expected || null, signingEventId: audit?.id || null, signerId: audit?.actor_user_id || null };
}

/** Each report key belongs to one Reports domain; archive access alone does not open another domain's data. */
function reportDomain(key: string) {
  return key === 'PORTFOLIO' ? 'reports:portfolio' : ['RISK_PAR', 'PAYROLL_NETTING'].includes(key) ? 'reports:risk-payroll' : 'reports:treasury-compliance';
}
function reportDomainAllowed(access: Parameters<typeof isSubmoduleAllowed>[0], key: unknown) {
  return typeof key === 'string' && isSubmoduleAllowed(access, reportDomain(key.toUpperCase()));
}

function validReportRecipients(value: unknown) {
  return typeof value === 'string' && value.length <= 1000 && value.split(',').length <= 20 && value.split(',').every(addr => /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(addr.trim()));
}

export function nextReportDue(cadence: string, from: Date): string {
  const eat = new Date(from.getTime() + 3 * 3600000);
  for (let ahead = 0; ahead <= 32; ahead++) {
    const date = new Date(Date.UTC(eat.getUTCFullYear(), eat.getUTCMonth(), eat.getUTCDate() + ahead));
    if (cadence === 'WEEKLY_MON' && date.getUTCDay() !== 1) continue;
    if (cadence === 'MONTHLY_1ST' && date.getUTCDate() !== 1) continue;
    if (cadence === 'MONTHLY_9TH_STATUTORY' && date.getUTCDate() !== 9) continue;
    const due = new Date(date.getTime() - 3 * 3600000 + (cadence === 'DAILY_EOD' ? 16 * 3600000 : 0));
    if (due > from) return due.toISOString();
  }
  throw Error('Invalid report cadence');
}

function createSignedReportSnapshot(
  db: ReturnType<typeof getDb>,
  params: {
    reportKey: string;
    title?: string;
    asOfDate?: string;
    productFamily?: string;
    columns?: string[];
    actorUserId: string;
    actorRole: string;
    actorName: string;
    scheduled?: { id: string; scheduleNo: string; format: string; recipients: string; dueAt: string | null };
  }
) {
  const hub = buildReportsHubPayload(db, params.asOfDate, params.productFamily, false);
  const key = (params.reportKey || 'PORTFOLIO').toUpperCase();

  let title = params.title?.trim() || 'Executive Portfolio & Product Mix Pack';
  let rows: any[] = [];
  let controlTotalCents = 0;
  let summary: Record<string, unknown> = {};
  let defaultColumns: string[] = [];

  if (key === 'PORTFOLIO') {
    title = params.title?.trim() || `Executive Portfolio & Product Mix (${hub.asOfDate})`;
    rows = hub.portfolio.facilityBook;
    controlTotalCents = hub.portfolio.summary.outstandingPrincipalCents;
    summary = hub.portfolio.summary;
    defaultColumns = ['ref_no', 'obligor_name', 'product_family', 'disbursed_principal_cents', 'outstanding_principal_cents', 'status'];
  } else if (key === 'RISK_PAR') {
    title = params.title?.trim() || `PAR Ageing, Provisioning & Maturity Pack (${hub.asOfDate})`;
    rows = hub.riskPayroll.parBuckets;
    controlTotalCents = hub.riskPayroll.totalRequiredProvisionCents;
    summary = { basis: hub.portfolio.summary.basis, productFamily: hub.productFamily, maturitySchedule: hub.riskPayroll.maturitySchedule, employerLedger: hub.riskPayroll.employerLedger, collateralSummary: hub.riskPayroll.collateralSummary, scorecardGrades: hub.riskPayroll.scorecardGrades, par30Pct: hub.riskPayroll.par30Pct, bookedProvisionCents: hub.riskPayroll.bookedProvisionCents, fsvCoverageRatioPct: hub.riskPayroll.collateralSummary.fsvCoverageRatioPct };
    defaultColumns = ['label', 'facilityCount', 'exposureCents', 'cbkRatePct', 'requiredProvisionCents'];
  } else if (key === 'PAYROLL_NETTING') {
    title = params.title?.trim() || `Employer Payroll & SA Netting Ledger (${hub.asOfDate})`;
    rows = hub.riskPayroll.employerLedger;
    controlTotalCents = rows.reduce((a, r) => a + Number(r.sa_open_obligor_cents || 0), 0);
    summary = { employerCount: rows.length, departedFollowups: rows.reduce((a, r) => a + Number(r.departed_followup_count || 0), 0) };
    defaultColumns = ['trading_name', 'active_employees', 'sa_disbursed_cents', 'sa_netted_cents', 'sa_open_obligor_cents', 'departed_followup_cents'];
  } else if (key === 'TREASURY_REVENUE') {
    title = params.title?.trim() || `Treasury Cashflow & Year-1 Commissions Pack (${hub.asOfDate})`;
    rows = hub.treasuryCompliance.affiliateCommissions;
    controlTotalCents = hub.treasuryCompliance.affiliateSummary.totalAccruedCents;
    summary = { ...hub.treasuryCompliance.cashflow, affiliateAccruedCents: hub.treasuryCompliance.affiliateSummary.totalAccruedCents };
    defaultColumns = ['id','referral_id','source_ref','affiliate_name', 'sme_name', 'product_family', 'rate_bps', 'commission_amount_cents', 'status'];
  } else if (key === 'STATUTORY_HR') {
    title = params.title?.trim() || `Kenya PAYE, NSSF, SHIF & AHL Statutory Pack (${hub.asOfDate})`;
    rows = hub.treasuryCompliance.statutoryHr.remittances;
    controlTotalCents = hub.treasuryCompliance.statutoryHr.summary.totalStatutoryCents;
    summary = hub.treasuryCompliance.statutoryHr.summary;
    defaultColumns = ['id','run_no','period_label', 'authority', 'due_date', 'amount_cents', 'status', 'reference_no'];
  } else {
    title = params.title?.trim() || `Internal Compliance Evidence Checklist (${hub.asOfDate})`;
    rows = hub.treasuryCompliance.cbkReadiness;
    controlTotalCents = 0;
    summary = { totalControls:rows.length, reviewedBalance:hub.treasuryCompliance.cashflow.trialBalance, scope:'Internal evidence checklist; manual review required' };
    defaultColumns = ['code', 'control', 'benchmark', 'status', 'evidence'];
  }

  const chosenCols = Array.isArray(params.columns) && params.columns.length > 0 ? params.columns : defaultColumns;
  const id = newId('rpt');
  const year = todayNairobiISO().slice(0, 4);
  const now = nowNairobiISO();

  runInTx(db, () => {
    let seq = (db.prepare(`SELECT COUNT(*) AS cnt FROM generated_reports`).get() as { cnt: number }).cnt + 1;
    while (db.prepare(`SELECT 1 FROM generated_reports WHERE report_no = ?`).get(`RPT-${year}-${String(seq).padStart(4, '0')}`)) {
      seq += 1;
    }
    const reportNo = `RPT-${year}-${String(seq).padStart(4, '0')}`;

    db.prepare(
      `INSERT INTO generated_reports (
        id, report_no, report_key, title, as_of_date, filters_json, columns_json,
        row_count, control_total_cents, summary_json, rows_snapshot_json, generated_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      reportNo,
      key,
      title,
      hub.asOfDate,
      JSON.stringify({ productFamily: hub.productFamily, asOfDate: hub.asOfDate, ...(params.scheduled ? { schedule: params.scheduled } : {}) }),
      JSON.stringify(chosenCols),
      rows.length,
      controlTotalCents,
      JSON.stringify(summary),
      JSON.stringify(rows.map(row => Object.fromEntries(chosenCols.map(column => [column, row[column] ?? null])))),
      params.actorName,
      now
    );

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', 'REPORT_SNAPSHOT_SIGNED', 'GENERATED_REPORT', ?, ?, ?, ?)`
    ).run(
      newId('aud'),
      reportNo,
      params.actorUserId,
      params.actorRole,
      id,
      JSON.stringify({ reportNo, reportKey: key, rowCount: rows.length, controlTotalCents, sha256: snapshotDigest(db.prepare('SELECT * FROM generated_reports WHERE id = ?').get(id)!) }),
      `Signed governed report snapshot ${reportNo} (${title})`,
      now
    );
  });

  return readReportSnapshot(db, id)!;
}

export function runDueReportSchedules(db: ReturnType<typeof getDb>, clock = new Date()) {
  const instant = clock.toISOString();
  const candidates = db.prepare("SELECT id FROM report_schedules WHERE status='ACTIVE' AND (next_due_at IS NULL OR next_due_at <= ?) ORDER BY id")
    .all(instant) as Array<{ id: string }>;
  for (const { id } of candidates) {
    try {
      runInTx(db, () => {
        const sch = db.prepare("SELECT * FROM report_schedules WHERE id=? AND status='ACTIVE'").get(id) as any;
        if (!sch || (sch.next_due_at && sch.next_due_at > instant)) return;
        const nextDue = nextReportDue(sch.cadence, clock);
        if (!sch.next_due_at) {
          // Start pre-existing user schedules prospectively when timing is first enabled.
          db.prepare('UPDATE report_schedules SET next_due_at=? WHERE id=?').run(nextDue, id);
          return;
        }
        const report = createSignedReportSnapshot(db, {
          reportKey: sch.report_key, title: sch.title, actorUserId: 'SYSTEM_REPORT_SCHEDULER',
          actorRole: 'SYSTEM', actorName: 'Report scheduler',
          scheduled: { id, scheduleNo: sch.schedule_no, format: sch.format, recipients: sch.recipients, dueAt: sch.next_due_at },
        });
        db.prepare('UPDATE report_schedules SET last_run_at=?, next_due_at=? WHERE id=?').run(instant, nextDue, id);
        db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,after_json,reason,created_at)
          VALUES(?,?,'SYSTEM_REPORT_SCHEDULER','SYSTEM','ADMIN','REPORT_SCHEDULE_RUN','REPORT_SCHEDULE',?,?,'Automatic archive run',?)`)
          .run(newId('aud'), sch.schedule_no, id, JSON.stringify({ reportNo: report.report_no, dueAt: sch.next_due_at }), instant);
      });
    } catch (error) {
      console.error('Scheduled report will retry', id, error instanceof Error ? error.message : error);
    }
  }
}

operationsRouter.get(
  '/reports-hub',
  requirePortal('ADMIN'),
  requireSubmodule('reports:portfolio', 'reports:risk-payroll', 'reports:treasury-compliance', 'reports:archive'),
  requireCapability('canView'),
  (req, res) => {
    const asOf = typeof req.query.asOf === 'string' && req.query.asOf.trim() ? req.query.asOf.trim() : undefined;
    const productFamily = typeof req.query.productFamily === 'string' && req.query.productFamily.trim() ? req.query.productFamily.trim().toUpperCase() : undefined;
    if (req.query.asOf !== undefined && (typeof req.query.asOf !== 'string' || (asOf !== undefined &&
        (!/^\d{4}-\d{2}-\d{2}$/.test(asOf) || !Number.isFinite(Date.parse(asOf)) || new Date(asOf).toISOString().slice(0, 10) !== asOf)))) {
      res.status(400).json({ error: 'asOf must be YYYY-MM-DD' });
      return;
    }
    if (productFamily !== undefined && !VALID_PRODUCT_FAMILIES.has(productFamily)) {
      res.status(400).json({ error: `Invalid productFamily: ${productFamily}` });
      return;
    }
    const db = getDb();
    const access = req.auth!.access;
    const archive = isSubmoduleAllowed(access, 'reports:archive');
    const hub = buildReportsHubPayload(db, asOf, productFamily, archive);
    res.json({
      ...hub,
      portfolio: isSubmoduleAllowed(access, 'reports:portfolio') ? hub.portfolio : undefined,
      riskPayroll: isSubmoduleAllowed(access, 'reports:risk-payroll') ? hub.riskPayroll : undefined,
      treasuryCompliance: isSubmoduleAllowed(access, 'reports:treasury-compliance') ? hub.treasuryCompliance : undefined,
      generatedReports: archive ? (hub.generatedReports as Array<{ report_key: string }>).filter((r) => reportDomainAllowed(access, r.report_key)) : [],
      schedules: archive ? (hub.schedules as Array<{ report_key: string }>).filter((r) => reportDomainAllowed(access, r.report_key)) : [],
    });
  }
);

operationsRouter.get('/reports/archive/:id', requirePortal('ADMIN'), requireSubmodule('reports:archive'),
  requireCapability('canView'), (req, res) => {
    const report = readReportSnapshot(getDb(), String(req.params.id));
    if (!report) return void res.status(404).json({ error: 'Archived report not found.' });
    if (!reportDomainAllowed(req.auth!.access, (report as Record<string, unknown>).report_key)) return void res.status(403).json({ error: 'You do not have access to this report domain.' });
    res.json({ report });
  });

operationsRouter.post(
  '/reports/generate',
  requirePortal('ADMIN'),
  requireSubmodule('reports:portfolio', 'reports:risk-payroll', 'reports:treasury-compliance', 'reports:archive'),
  requireCapability('canAdd'),
  (req, res) => {
    const { reportKey, title, asOfDate, productFamily, columns } = req.body as {
      reportKey?: string;
      title?: string;
      asOfDate?: string;
      productFamily?: string;
      columns?: string[];
    };
    const key = typeof reportKey === 'string' ? reportKey.toUpperCase() : '';
    if (!key || !VALID_REPORT_KEYS.has(key)) {
      res.status(400).json({ error: `Valid reportKey is required (${Array.from(VALID_REPORT_KEYS).join(', ')})` });
      return;
    }
    if (!reportDomainAllowed(req.auth!.access, key)) {
      return void res.status(403).json({ error: 'Report domain access is required.' });
    }
    if ((title !== undefined && (typeof title !== 'string' || title.trim().length > 200)) || (productFamily !== undefined && typeof productFamily !== 'string') ||
        (columns !== undefined && (!Array.isArray(columns) || !columns.length || columns.length !== new Set(columns).size || columns.some(c => !reportColumns[key].includes(c))))) {
      return void res.status(400).json({ error: 'Use valid report fields and select at least one supported column.' });
    }
    if (asOfDate !== undefined && asOfDate !== '' && (typeof asOfDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(asOfDate) ||
        !Number.isFinite(Date.parse(asOfDate)) || new Date(asOfDate).toISOString().slice(0, 10) !== asOfDate)) {
      res.status(400).json({ error: 'asOfDate must be YYYY-MM-DD' });
      return;
    }
    const pf = productFamily ? productFamily.toUpperCase() : 'ALL';
    if (!VALID_PRODUCT_FAMILIES.has(pf)) {
      res.status(400).json({ error: `Invalid productFamily: ${pf}` });
      return;
    }
    const db = getDb();
    const report = runInTx(db, () => createSignedReportSnapshot(db, {
      reportKey: key,
      title,
      asOfDate: asOfDate || undefined,
      productFamily: pf,
      columns,
      actorUserId: req.auth!.userId,
      actorRole: req.auth!.role,
      actorName: req.auth!.fullName,
    }));
    res.status(201).json({ report });
  }
);

operationsRouter.post(
  '/reports/schedules',
  requirePortal('ADMIN'),
  requireSubmodule('reports:archive'),
  requireCapability('canAdd'),
  (req, res) => {
    const { reportKey, title, cadence, format, recipients } = req.body as {
      reportKey?: string;
      title?: string;
      cadence?: 'DAILY_EOD' | 'WEEKLY_MON' | 'MONTHLY_1ST' | 'MONTHLY_9TH_STATUTORY';
      format?: 'PDF_PACK' | 'CSV' | 'JSON';
      recipients?: string;
    };
    const key = typeof reportKey === 'string' ? reportKey.toUpperCase() : '';
    if (!key || !VALID_REPORT_KEYS.has(key) || typeof title !== 'string' || !title.trim() || !validReportRecipients(recipients)) {
      res.status(400).json({ error: 'Valid reportKey, title, and recipients are required' });
      return;
    }
    if (title.trim().length > 200) return void res.status(400).json({ error: 'Title must be 200 characters or fewer.' });
    if (!reportDomainAllowed(req.auth!.access, key)) return void res.status(403).json({ error: 'You do not have access to this report domain.' });
    const cleanCadence = cadence || 'WEEKLY_MON';
    if (!VALID_SCHEDULE_CADENCES.has(cleanCadence)) {
      res.status(400).json({ error: `Invalid cadence: ${cleanCadence}` });
      return;
    }
    const cleanFormat = format || 'PDF_PACK';
    if (!VALID_SCHEDULE_FORMATS.has(cleanFormat)) {
      res.status(400).json({ error: `Invalid format: ${cleanFormat}` });
      return;
    }

    const db = getDb();
    const year = todayNairobiISO().slice(0, 4);
    const id = newId('sch');
    const now = nowNairobiISO();

    runInTx(db, () => {
      let seq = (db.prepare(`SELECT COUNT(*) AS cnt FROM report_schedules`).get() as { cnt: number }).cnt + 1;
      while (db.prepare(`SELECT 1 FROM report_schedules WHERE schedule_no = ?`).get(`SCH-${year}-${String(seq).padStart(3, '0')}`)) {
        seq += 1;
      }
      const scheduleNo = `SCH-${year}-${String(seq).padStart(3, '0')}`;

      db.prepare(
        `INSERT INTO report_schedules (id, schedule_no, report_key, title, cadence, format, recipients, status, last_run_at, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', NULL, ?, ?)`
      ).run(
        id,
        scheduleNo,
        key,
        title.trim(),
        cleanCadence,
        cleanFormat,
        recipients!.trim(),
        req.auth!.fullName,
        now
      );

      db.prepare('UPDATE report_schedules SET next_due_at=? WHERE id=?').run(nextReportDue(cleanCadence, new Date(now)), id);
      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'REPORT_SCHEDULE_CREATED', 'REPORT_SCHEDULE', ?, ?, 'Configured automated report schedule', ?)`
      ).run(newId('aud'), scheduleNo, req.auth!.userId, req.auth!.role, id, JSON.stringify({ scheduleNo, reportKey: key, cadence: cleanCadence, format: cleanFormat }), now);
    });

    res.status(201).json({ schedule: db.prepare(`SELECT * FROM report_schedules WHERE id = ?`).get(id) });
  }
);

operationsRouter.patch(
  '/reports/schedules/:id',
  requirePortal('ADMIN'),
  requireSubmodule('reports:archive'),
  requireCapability('canEdit'),
  (req, res) => {
    const id = String(req.params.id);
    const { status, recipients, cadence } = req.body as { status?: 'ACTIVE' | 'PAUSED'; recipients?: string; cadence?: string };
    if (status !== undefined && !VALID_SCHEDULE_STATUSES.has(status)) {
      res.status(400).json({ error: `Invalid schedule status: ${status}` });
      return;
    }
    if (cadence !== undefined && !VALID_SCHEDULE_CADENCES.has(cadence)) {
      res.status(400).json({ error: `Invalid schedule cadence: ${cadence}` });
      return;
    }
    const db = getDb();
    const existing = db.prepare(`SELECT * FROM report_schedules WHERE id = ?`).get(id) as any;
    if (!existing) {
      res.status(404).json({ error: 'Report schedule not found' });
      return;
    }
    if (!reportDomainAllowed(req.auth!.access, existing.report_key)) return void res.status(403).json({ error: 'You do not have access to this report domain.' });
    const nextStatus = status || existing.status;
    if (recipients !== undefined && !validReportRecipients(recipients)) return void res.status(400).json({ error: 'Enter comma-separated email recipients.' });
    const nextRecipients = recipients?.trim() || existing.recipients;
    const nextCadence = cadence || existing.cadence;
    const now = nowNairobiISO();

    runInTx(db, () => {
      if (nextStatus === 'PAUSED' || nextStatus !== existing.status || nextCadence !== existing.cadence) {
        db.prepare('UPDATE report_schedules SET next_due_at=? WHERE id=?').run(nextStatus === 'PAUSED' ? null : nextReportDue(nextCadence, new Date(now)), id);
      }
      db.prepare(`UPDATE report_schedules SET status = ?, recipients = ?, cadence = ? WHERE id = ?`).run(
        nextStatus,
        nextRecipients,
        nextCadence,
        id
      );
      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'REPORT_SCHEDULE_UPDATED', 'REPORT_SCHEDULE', ?, ?, ?, 'Updated automated report schedule', ?)`
      ).run(
        newId('aud'),
        existing.schedule_no,
        req.auth!.userId,
        req.auth!.role,
        id,
        JSON.stringify({ status: existing.status, cadence: existing.cadence }),
        JSON.stringify({ status: nextStatus, cadence: nextCadence, recipients: nextRecipients }),
        now
      );
    });
    res.json({ schedule: db.prepare(`SELECT * FROM report_schedules WHERE id = ?`).get(id) });
  }
);

operationsRouter.post(
  '/reports/schedules/:id/run-now',
  requirePortal('ADMIN'),
  requireSubmodule('reports:archive'),
  requireCapability('canEdit'),
  (req, res) => {
    const id = String(req.params.id);
    const db = getDb();
    const sch = db.prepare(`SELECT * FROM report_schedules WHERE id = ?`).get(id) as any;
    if (!sch) {
      res.status(404).json({ error: 'Report schedule not found' });
      return;
    }
    if (!reportDomainAllowed(req.auth!.access, sch.report_key)) return void res.status(403).json({ error: 'You do not have access to this report domain.' });
    const now = nowNairobiISO();
    let report: any = null;
    runInTx(db, () => {
      report = createSignedReportSnapshot(db, {
        reportKey: sch.report_key,
        title: `${sch.title} (Scheduled Run)`,
        scheduled: { id, scheduleNo: sch.schedule_no, format: sch.format, recipients: sch.recipients, dueAt: null },
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        actorName: req.auth!.fullName,
      });
      db.prepare(`UPDATE report_schedules SET last_run_at = ? WHERE id = ?`).run(now, id);
      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'REPORT_SCHEDULE_RUN', 'REPORT_SCHEDULE', ?, ?, 'Triggered manual run of scheduled report', ?)`
      ).run(newId('aud'), sch.schedule_no, req.auth!.userId, req.auth!.role, id, JSON.stringify({ reportNo: report.report_no }), now);
    });
    res.status(201).json({ report, schedule: db.prepare(`SELECT * FROM report_schedules WHERE id = ?`).get(id) });
  }
);
