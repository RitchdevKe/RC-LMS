import { beforeLoanError, closedPeriodError } from '../domain/loanDates.js';
import {reservePayroll} from '../domain/payrollB2c.js';
import { changePayrollAmounts } from '../domain/payrollAmounts.js';
import { payoutRequest, recordPayrollPayout } from '../domain/payrollRecorded.js';
import { salaryLimitCents } from '../domain/salaryBands.js';
import { todayNairobiISO as bandDate } from '../domain/money.js';
import {changeDestination,DestinationError,payrollEmployees,forPayroll} from '../domain/payrollDestinations.js';
import { allocateReceipt, recordInstalmentReceipt } from '../domain/instalments.js';
import {applyFacilityPayment,applyInvoicePayment,invoicePaymentError} from '../domain/invoiceSettlement.js';
import { payrollBills,payrollInvoice } from '../domain/payrollBilling.js';
import {facilityAccounts} from '../domain/loanAccounts.js';
import { confirmedNetPayroll, payrollCapacity, withPayrollCapacity } from '../domain/employerLimits.js';
import { ownsClientRecord } from '../domain/clientOwner.js';
import { qaAdvanceStatements } from '../domain/qaAdvanceStatements.js';
import { approvalCount, queueGate } from '../middleware/approvalAccess.js';
import { ALLOWED_SME_ROLES, TEAM_SELECT, BRANCH_SELECT } from '../domain/employerOrganisation.js';
import { SUPPORT_CASE_SELECT, SUPPORT_MESSAGE_SELECT } from '../domain/supportEvidence.js';
import { COLLATERAL_SELECT, computeFsvCents, defaultHaircutFor, effectiveFsvCents, hasUnreleasedCollateral, validCollateralDate } from '../domain/collateral.js';
import { RECEIPT_EVIDENCE_SELECT } from '../domain/receiptEvidence.js';
import { applyDrawdownPayment, drawdownPaymentError, facilityStatement, matchFacilityStatement } from '../domain/drawdownSettlement.js';
import { selfImportedEvidence } from '../domain/outboundEvidence.js';
import { reportPayment } from './facilityRequests.js';
import { Router } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { hashPassword } from '../db/seed.js';
import { PASSWORD_RULE, passwordPolicyError } from '../domain/passwords.js';
import { payrollReleaseBlocked } from '../domain/approvalControls.js';
import { capabilityIn, isSubmoduleAllowed, resolveUserAccess, resolveRoleIdForCode } from '../domain/rbac.js';
import { requireAuth, requireCapability, requirePortal, requireSubmodule, resolveScopedSmeId } from '../middleware/auth.js';
import { kesToCents, nowNairobiISO, todayNairobiISO, validateKenyanPhone } from '../domain/money.js';
import { monthlyRosterRouter, pendingRosterReviews } from './monthlyRoster.js';
import { salaryStatement } from '../domain/salaryStatement.js';
import { salaryAdvanceFeeBps } from '../domain/advanceFee.js';
import { getConfigNumber } from '../domain/salaryAdvance.js';
import {
  ADVANCE_REMAINING_CENTS_SQL,
  ADVANCE_REMITTANCE_EVIDENCE_SQL,
  approvePayrollBatchBySme,
  getPayrollBatchDetails,
  preparePayrollBatch,
  processEmployerSalaryAdvanceRemittance,
  releasePayrollBatch,
} from '../domain/payrollEngine.js';
import { postJournal } from '../domain/ledgerEngine.js';

const BATCH_SUMMARY_SQL = `SELECT pb.*, s.trading_name AS sme_name, COALESCE(paid.payout,0) AS paid_payout_cents,
                COALESCE(paid.netting,0) AS paid_sa_cents, COALESCE(paid.employees,0) AS paid_employee_count
         FROM payroll_batches pb
         LEFT JOIN (SELECT batch_id, SUM(net_payout_cents) AS payout, SUM(sa_deduction_cents) AS netting, COUNT(*) AS employees
                    FROM payroll_lines WHERE payout_status='PAID' GROUP BY batch_id) paid ON paid.batch_id=pb.id
         JOIN smes s ON s.id = pb.sme_id`;

export const smeRouter = Router();
smeRouter.use(requireAuth);

/**
 * SME Business Dashboard & Tenant-Isolated Overview (TEN-01)
 */
/** The employer's own salary advance statement. The company always comes from the login. */
smeRouter.get('/salary-statement', requirePortal('SME'), requireSubmodule('loans:salary-advance'), requireCapability('canView'), (req, res) => {
  const smeId = req.auth!.smeId;
  if (!smeId) return void res.status(403).json({ error: 'No company is linked to this login.' });
  const report = salaryStatement(getDb(), smeId, null);
  if (!report) return void res.status(404).json({ error: 'No salary advances have been paid out yet.' });
  res.set('Cache-Control', 'no-store').json(report);
});

smeRouter.get('/overview', requirePortal('SME', 'ADMIN'), requireCapability('canView'), (req, res) => {
  const smeId = resolveScopedSmeId(req, res, req.query.smeId as string | undefined);
  if (!smeId) return;

  const db = getDb();
  const sme = db.prepare(`SELECT s.*,e.salary_account,e.payroll_account FROM smes s LEFT JOIN employer_loan_accounts e ON e.sme_id=s.id WHERE s.id = ?`).get(smeId);
  const facilities = db
    .prepare(
      `SELECT *, MAX(0, approved_limit_cents - outstanding_principal_cents) AS available_limit_cents
       FROM ${facilityAccounts} WHERE obligor_type = 'SME' AND obligor_id = ? ORDER BY created_at DESC`
    )
    .all(smeId).map(f=>withPayrollCapacity(db,f));
  const drawdowns = db
    .prepare(`SELECT d.*,t.loan_invoice_id,t.loan_due,t.interest_cents FROM facility_drawdowns d LEFT JOIN (${payrollBills}) t ON t.batch_id=d.payroll_batch_id WHERE d.sme_id = ? ORDER BY effective_due_date ASC`)
    .all(smeId);
  const employees = db
    .prepare(`SELECT * FROM ${payrollEmployees} WHERE sme_id = ? ORDER BY full_name ASC`).all(smeId).map(forPayroll);
  // Apply approved personal limits in one query for the entire roster.
  const limits=new Map(db.prepare(`SELECT target_id, amount_cents, expires_on FROM employer_limit_requests
    WHERE sme_id=? AND kind='EMPLOYEE' AND status='APPROVED' ORDER BY rowid`).all(smeId).map(r=>[r.target_id,r]));
  const asOf=bandDate();
  for(const employee of employees as any[]){
    const limit=limits.get(employee.id);
    const manual=limit ? String(limit.expires_on)>=asOf ? Number(limit.amount_cents):0 : undefined;
    employee.advance_limit_cents=Math.min(salaryLimitCents(Number(employee.net_salary_cents),manual),manual??Infinity);
  }
  const rosterPeriods = db
    .prepare(`SELECT * FROM employee_roster_periods WHERE sme_id = ? ORDER BY created_at DESC,rowid DESC`)
    .all(smeId);
  const payrollSalarySources = db.prepare(`SELECT id,employee_id,roster_period_id,period_label,net_salary_cents,employee_status
    FROM (SELECT ns.*,ROW_NUMBER() OVER (PARTITION BY ns.employee_id,ns.period_label ORDER BY ns.created_at DESC,ns.rowid DESC) AS position
      FROM net_salary_snapshots ns JOIN employee_roster_periods rp ON rp.id=ns.roster_period_id AND rp.sme_id=ns.sme_id
      JOIN sme_employees e ON e.id=ns.employee_id AND e.sme_id=ns.sme_id
      WHERE ns.sme_id=? AND rp.status='CONFIRMED' AND rp.period_label=ns.period_label)
    WHERE position=1 ORDER BY period_label DESC,employee_id`).all(smeId);
  const salaryAdvances = db
    .prepare(`SELECT a.*, ${ADVANCE_REMITTANCE_EVIDENCE_SQL}, s.period_label AS snapshot_period, s.roster_period_id, b.batch_no AS settlement_batch_no,
        ${ADVANCE_REMAINING_CENTS_SQL} AS remaining_recovery_cents,
        (SELECT pb.batch_no FROM payroll_batches pb JOIN payroll_lines pl ON pl.batch_id=pb.id
           JOIN json_each(pl.linked_advance_ids) linked ON linked.value=a.id WHERE pb.sme_id=a.sme_id
           AND pb.status IN ('PREPARED','SME_APPROVED','RELEASE_PENDING','PARTIALLY_DISBURSED') LIMIT 1) AS reserved_batch_no
      FROM salary_advances a
      LEFT JOIN net_salary_snapshots s ON s.id=a.snapshot_id AND s.employee_id=a.employee_id AND s.sme_id=a.sme_id
      LEFT JOIN payroll_batches b ON b.id=a.settled_via_batch_id AND b.sme_id=a.sme_id
      WHERE a.sme_id=? ORDER BY a.requested_at DESC`)
    .all(smeId);
  const payrollBatches = db
    .prepare(`${BATCH_SUMMARY_SQL} WHERE pb.sme_id = ? ORDER BY pb.created_at DESC, pb.rowid DESC`)
    .all(smeId);
  const receipts = db
    .prepare(`${RECEIPT_EVIDENCE_SELECT} WHERE r.obligor_type='SME' AND r.obligor_id=? ORDER BY r.created_at DESC,r.rowid DESC`)
    .all(smeId);
  const teamUsers = db
    .prepare(
      `${TEAM_SELECT} WHERE u.sme_id = ? AND u.portal = 'SME' ORDER BY u.created_at,u.id`
    )
    .all(smeId);
  const applications = db
    .prepare(`SELECT * FROM credit_applications WHERE borrower_type = 'SME' AND borrower_id = ? ORDER BY created_at DESC`)
    .all(smeId);
  const assets = db
    .prepare(`${COLLATERAL_SELECT} WHERE a.sme_id=? ORDER BY a.created_at DESC`)
    .all(smeId).map(a => ({ ...a, fsv_cents: effectiveFsvCents(a) }));
  const collateralEvents = db
    .prepare(
      `SELECT e.*
       FROM collateral_events e
       INNER JOIN assets_collateral a ON a.id = e.asset_id
       WHERE a.sme_id = ?
       ORDER BY e.created_at DESC, e.rowid DESC`
    )
    .all(smeId);
  const documents = db
    .prepare(`SELECT d.*, f.sha256 FROM documents d LEFT JOIN kyc_document_files f ON f.document_id=d.id WHERE d.subject_type = 'SME' AND d.subject_id = ? ORDER BY d.created_at DESC, d.version DESC`)
    .all(smeId);
  const verificationChecks = db
    .prepare(
      // Sanctions screening stays internal so a company under review is not tipped off.
      `SELECT * FROM verification_checks
       WHERE subject_type = 'SME' AND subject_id = ? AND (? = 'ADMIN' OR provider <> 'SANCTIONS')
       ORDER BY checked_at DESC`
    )
    .all(smeId, req.auth!.portal);
  const branches = db
    .prepare(`${BRANCH_SELECT} WHERE b.sme_id = ? ORDER BY b.branch_name,b.id`)
    .all(smeId);
  const directors = db
    .prepare(`SELECT * FROM directors_signatories WHERE sme_id = ?`)
    .all(smeId);
  const statusHistory = db
    .prepare(
      `SELECT h.*, e.full_name AS employee_name, e.employee_code
       FROM employee_status_history h
       LEFT JOIN sme_employees e ON e.id = h.employee_id
       WHERE h.sme_id = ?
       ORDER BY h.created_at DESC LIMIT 50`
    )
    .all(smeId);
  const supportCases = db
    .prepare(`${SUPPORT_CASE_SELECT} WHERE c.portal='SME' AND c.requester_id=? ORDER BY c.updated_at DESC,c.created_at DESC,c.rowid DESC`)
    .all(smeId);
  const supportCaseMessages = db
    .prepare(
      `${SUPPORT_MESSAGE_SELECT}
       WHERE c.portal = 'SME' AND c.requester_id = ? AND m.is_internal = 0
       ORDER BY m.created_at ASC,m.rowid ASC`
    )
    .all(smeId);

  const totalApprovedLimitCents = (facilities as any[]).reduce(
    (s, f) => s + (f.payroll_limit_id ? 0 : Number(f.approved_limit_cents || 0)),
    0
  );
  const totalOutstandingCents = (facilities as any[]).reduce(
    (s, f) => s + Number(f.outstanding_principal_cents || 0),
    0
  );
  const activeEmps = (employees as any[]).filter((e) => e.status === 'ACTIVE');
  const monthlyNetPayrollCents = activeEmps.reduce(
    (s, e) => s + Number(e.net_salary_cents || 0),
    0
  );
  const totalTheoreticalSaCapCents = activeEmps.reduce(
    (s, e) => s + Number(e.advance_limit_cents || 0),
    0
  );
  const activeAdvancesList = (salaryAdvances as any[]).filter((a) =>
    ['DISBURSED', 'APPROVED', 'EMPLOYER_OVERDUE'].includes(a.status)
  );
  const activeSaCents = activeAdvancesList.reduce(
    (s, a) => s + Number(a.status==='APPROVED'?a.requested_amount_cents:(a.remaining_recovery_cents??a.requested_amount_cents)),
    0
  );
  const activeAdvanceEmpIds = new Set(activeAdvancesList.map((a) => a.employee_id));
  const departedObligorStaffCount = (employees as any[]).filter(
    (e) => e.status !== 'ACTIVE' && activeAdvanceEmpIds.has(e.id)
  ).length;
  const clearedReceiptsCents = (receipts as any[])
    .filter((r) => r.clearing_status === 'CLEARED')
    .reduce((s, r) => s + Number(r.amount_cents || 0), 0);
  const pendingChequesCents = (receipts as any[])
    .filter((r) => r.clearing_status === 'PENDING_CLEARING')
    .reduce((s, r) => s + Number(r.amount_cents || 0), 0);

  const analytics = {
    totalApprovedLimitCents,
    totalOutstandingCents,
    utilizationPct:
      totalApprovedLimitCents > 0
        ? Math.round((totalOutstandingCents / totalApprovedLimitCents) * 1000) / 10
        : 0,
    monthlyNetPayrollCents,
    totalTheoreticalSaCapCents,
    activeSaCents,
    saAdoptionPct:
      totalTheoreticalSaCapCents > 0
        ? Math.round((activeSaCents / totalTheoreticalSaCapCents) * 1000) / 10
        : 0,
    mpesaStaffCount: activeEmps.filter((e) => e.payout_channel === 'MPESA').length,
    bankStaffCount: activeEmps.filter((e) => e.payout_channel === 'BANK').length,
    airtelStaffCount: activeEmps.filter((e) => e.payout_channel === 'AIRTEL').length,
    clearedReceiptsCents,
    pendingChequesCents,
    pendingBatchApprovalCount: (payrollBatches as any[]).filter(
      (b) => b.status === 'PREPARED'
    ).length,
    departedObligorStaffCount,
  };

  const saConfig = {
    enabled: Boolean((sme as any)?.salary_advance_enabled ?? 1),
    windowStartDay: getConfigNumber(db, 'SA_WINDOW_START_DAY', 15),
    windowEndDay: getConfigNumber(db, 'SA_WINDOW_END_DAY', 20),
    feeBps: salaryAdvanceFeeBps(db, String((sme as any)?.id || '')),
  };

  res.json({
    sme,
    facilities,
    drawdowns,
    employees,
    rosterPeriods,
    qaStatements: req.auth!.portal === 'SME' && req.auth!.access.capabilities.canView
      ? qaAdvanceStatements(db, null, null, smeId) : [],
    salaryAdvances,
    payrollBatches,
    payrollFeeBps:db.prepare("SELECT fee_bps FROM products WHERE family='PAYROLL_FINANCING' ORDER BY is_default DESC,version DESC LIMIT 1").get()?.fee_bps,
    confirmedPayrollCents: confirmedNetPayroll(db,smeId).cents,
    payrollSalarySources,
    receipts,
    teamUsers,
    teamRolePermissions: Object.fromEntries([...ALLOWED_SME_ROLES].map(role => [role, resolveUserAccess(db, {portal: 'SME', role}).capabilities])),
    applications,
    assets,
    collateralEvents,
    documents,
    verificationChecks,
    branches,
    directors,
    statusHistory,
    supportCases,
    supportCaseMessages,
    analytics,
    saConfig,
  });
});



/**
 * SME Team & Role management (SME-01)
 */
const SME_MANAGERS = ['PRIMARY_OWNER', 'PAYROLL_APPROVER', 'DIRECTOR'];

// A team manager may delegate management only within their own effective authority.
function mayManageTeamRole(db: ReturnType<typeof getDb>, actor: NonNullable<import('express').Request['auth']>, role: string) {
  if (actor.portal === 'ADMIN' || !SME_MANAGERS.includes(role)) return true;
  const target = resolveUserAccess(db, {portal: 'SME', role}).capabilities;
  return (Object.keys(target) as Array<keyof typeof target>).every(key => !target[key] || actor.access.capabilities[key]);
}

smeRouter.post('/team', requirePortal('SME', 'ADMIN'), requireSubmodule('settings:roles'), requireCapability('canAdd'), (req, res) => {
  if (!req.auth!.access.capabilities.canAdd) return void res.status(403).json({ error: 'Your role cannot perform this action.' });
  const smeId = resolveScopedSmeId(req, res, req.body.smeId);
  if (!smeId) return;

  if (
    req.auth!.portal === 'SME' &&
    !SME_MANAGERS.includes(req.auth!.role)
  ) {
    res.status(403).json({ error: 'Only Primary Owner or Authorised Approver can create SME users.' });
    return;
  }

  const { fullName, email, phone, role, password } = req.body as {
    fullName: string;
    email: string;
    phone?: string;
    role: string;
    password?: string;
  };
  if (typeof fullName !== 'string' || !fullName.trim() || typeof email !== 'string' || !/^\S+@\S+\.\S+$/.test(email.trim()) || typeof role !== 'string' || (phone != null && typeof phone !== 'string')) {
    res.status(400).json({ error: 'fullName, email, and role are required' });
    return;
  }
  if (!ALLOWED_SME_ROLES.has(role)) {
    res.status(400).json({ error: `Invalid SME role: ${role}` });
    return;
  }
  const cleanPassword = typeof password === 'string' ? password : '';
  if (passwordPolicyError(cleanPassword, email)) {
    res.status(400).json({ error: PASSWORD_RULE });
    return;
  }

  const db = getDb();
  if (!db.prepare('SELECT id FROM smes WHERE id=?').get(smeId)) return void res.status(404).json({error:'Employer not found.'});
  if (!mayManageTeamRole(db, req.auth!, role)) return void res.status(403).json({error:'You cannot grant a manager role above your authority.'});
  const cleanEmail = email.trim().toLowerCase();
  if (db.prepare(`SELECT id FROM users WHERE LOWER(email) = ?`).get(cleanEmail)) {
    res.status(409).json({ error: 'A user with this email already exists.' });
    return;
  }

  const id = newId('usr');
  const now = nowNairobiISO();
  const roleId = resolveRoleIdForCode(db, role);
  runInTx(db, () => {
    db.prepare(
      `INSERT INTO users (id, email, phone, full_name, password_hash, portal, role, role_id, sme_id, mfa_enabled, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'SME', ?, ?, ?, 1, 'ACTIVE', ?)`
    ).run(id, cleanEmail, phone?.trim() || null, fullName.trim(), hashPassword(cleanPassword), role, roleId, smeId, now);

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'USER_CREATED', 'USER', ?, ?, 'Provisioned Employer SME user', ?)`
    ).run(newId('aud'), cleanEmail, req.auth!.userId, req.auth!.role, req.auth!.portal, smeId, id, JSON.stringify({ email: cleanEmail, role }), now);
  });

  res.status(201).json({
    user: db
      .prepare(`${TEAM_SELECT} WHERE u.id=?`)
      .get(id),
  });
});

smeRouter.patch('/team/:userId', requirePortal('SME', 'ADMIN'), requireSubmodule('settings:roles'), requireCapability('canEdit'), (req, res) => {
  if (!req.auth!.access.capabilities.canEdit) return void res.status(403).json({ error: 'Your role cannot perform this action.' });
  const smeId = resolveScopedSmeId(req, res, req.body?.smeId as string | undefined);
  if (!smeId) return;

  if (
    req.auth!.portal === 'SME' &&
    !SME_MANAGERS.includes(req.auth!.role)
  ) {
    res.status(403).json({ error: 'Only Primary Owner or Authorised Approver can modify SME users.' });
    return;
  }

  const userId = String(req.params.userId);
  const { role, status, password, fullName, phone } = req.body as {
    role?: string;
    status?: 'ACTIVE' | 'SUSPENDED';
    password?: string;
    fullName?: string;
    phone?: string;
  };

  const db = getDb();
  const target = db
    .prepare(`SELECT * FROM users WHERE id = ? AND sme_id = ? AND portal = 'SME'`)
    .get(userId, smeId) as any;

  if (!target) {
    res.status(404).json({ error: 'SME team member not found.' });
    return;
  }

  if (role !== undefined && !ALLOWED_SME_ROLES.has(role)) {
    res.status(400).json({ error: `Invalid SME role: ${role}` });
    return;
  }

  if (status !== undefined && !['ACTIVE', 'SUSPENDED'].includes(status)) {
    res.status(400).json({ error: 'Status must be ACTIVE or SUSPENDED.' });
    return;
  }

  if (password !== undefined && passwordPolicyError(password, target.email)) {
    res.status(400).json({ error: PASSWORD_RULE });
    return;
  }

  if (target.id === req.auth!.userId && status === 'SUSPENDED') {
    res.status(400).json({ error: 'You cannot suspend your own active session.' });
    return;
  }

  if (target.id === req.auth!.userId && role !== undefined && role !== target.role) return void res.status(400).json({error:'Cannot change your own role.'});
  if ((fullName !== undefined && (typeof fullName !== 'string' || !fullName.trim())) || (phone !== undefined && typeof phone !== 'string')) return void res.status(400).json({error:'Invalid name or phone.'});
  const nextRole = role ?? target.role;
  if (!mayManageTeamRole(db, req.auth!, target.role) || !mayManageTeamRole(db, req.auth!, nextRole)) return void res.status(403).json({error:'You cannot manage an account above your authority.'});
  const nextRoleId = role !== undefined ? resolveRoleIdForCode(db, nextRole) : target.role_id || resolveRoleIdForCode(db, nextRole);
  const nextStatus = status ?? target.status;
  const nextHash = password !== undefined ? hashPassword(password) : target.password_hash;
  const nextName = fullName?.trim() || target.full_name;
  const nextPhone = phone !== undefined ? phone.trim() : target.phone;
  const nextEmail = req.auth!.portal==='ADMIN' && typeof req.body.email==='string' ? req.body.email.trim().toLowerCase() : target.email;
  if(nextEmail!==target.email && (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(nextEmail) || db.prepare('SELECT 1 FROM users WHERE lower(email)=? AND id<>?').get(nextEmail,userId)))
    return void res.status(409).json({error:'Enter a valid, unique login email.'});
  runInTx(db, () => {

    db.prepare(
      `UPDATE users SET role = ?, role_id = ?, status = ?, password_hash = ?, full_name = ?, phone = ?, email = ? WHERE id = ?`
    ).run(nextRole, nextRoleId, nextStatus, nextHash, nextName, nextPhone, nextEmail, userId);

    if (nextStatus === 'SUSPENDED' || password !== undefined || nextRole !== target.role || nextEmail!==target.email || nextPhone!==target.phone) {
      db.prepare('DELETE FROM sessions WHERE user_id=? OR preview_owner_id=?').run(userId,userId);
    }
    db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,before_json,after_json,reason,created_at)
      VALUES (?,?,?,?,?,?,'USER_ROLE_UPDATED','USER',?,?,?,'Updated employer team account',?)`).run(newId('aud'),target.email,req.auth!.userId,req.auth!.role,req.auth!.portal,smeId,userId,
        JSON.stringify({role:target.role,status:target.status,email:target.email,phone:target.phone}),JSON.stringify({role:nextRole,status:nextStatus,email:nextEmail,phone:nextPhone,passwordChanged:password!==undefined}),nowNairobiISO());
  });

  res.json({
    user: db
      .prepare(`${TEAM_SELECT} WHERE u.id=?`)
      .get(userId),
  });
});

smeRouter.delete('/team/:userId', requirePortal('SME', 'ADMIN'), requireSubmodule('settings:roles'), requireCapability('canDelete'), (req, res) => {
  if (!req.auth!.access.capabilities.canDelete) return void res.status(403).json({ error: 'Your role cannot perform this action.' });
  const smeId = resolveScopedSmeId(req, res, req.query.smeId as string | undefined);
  if (!smeId) return;

  if (
    req.auth!.portal === 'SME' &&
    !SME_MANAGERS.includes(req.auth!.role)
  ) {
    res.status(403).json({ error: 'Only Primary Owner or Authorised Approver can delete SME users.' });
    return;
  }

  const userId = String(req.params.userId);
  if (userId === req.auth!.userId) {
    res.status(400).json({ error: 'You cannot delete your own currently logged-in account.' });
    return;
  }

  const db = getDb();
  const target = db
    .prepare(`SELECT id, email, role FROM users WHERE id = ? AND sme_id = ? AND portal = 'SME'`)
    .get(userId, smeId) as { id: string; email: string; role: string } | undefined;

  if (!target) {
    res.status(404).json({ error: 'SME team member not found.' });
    return;
  }

  if (!mayManageTeamRole(db, req.auth!, target.role)) return void res.status(403).json({error:'You cannot manage an account above your authority.'});

  runInTx(db, () => {
    db.prepare('DELETE FROM sessions WHERE user_id=? OR preview_owner_id=?').run(userId,userId);
    db.prepare('DELETE FROM role_permissions WHERE user_id=?').run(userId);
    db.prepare(`DELETE FROM users WHERE id = ?`).run(userId);
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'USER_DELETED', 'USER', ?, ?, 'Deleted Employer SME user', ?)`
    ).run(newId('aud'), target.email, req.auth!.userId, req.auth!.role, req.auth!.portal, smeId, userId, JSON.stringify(target), nowNairobiISO());
  });

  res.json({ deleted: true });
});

/**
 * Monthly Employee Roster: Add / Edit / Status Change / CSV Bulk Upload + Confirm Period (Section 2.2.3)
 */
smeRouter.get(
  '/roster',
  requirePortal('SME', 'ADMIN'),
  requireSubmodule('payroll:rosters', 'registration:smes', 'loans:salary-advance'),
  (req, res) => {
  const smeId = resolveScopedSmeId(req, res, req.query.smeId as string | undefined);
  if (!smeId) return;
  const db = getDb();
  const employees = db.prepare(`SELECT * FROM ${payrollEmployees} WHERE sme_id = ? ORDER BY full_name ASC`).all(smeId).map(forPayroll);
  const periods = db.prepare(`SELECT * FROM employee_roster_periods WHERE sme_id = ? ORDER BY created_at DESC,rowid DESC`).all(smeId);
  const history = db
    .prepare(
      `SELECT h.*, e.full_name AS employee_name, e.employee_code
       FROM employee_status_history h
       LEFT JOIN sme_employees e ON e.id = h.employee_id
       WHERE h.sme_id = ?
       ORDER BY h.created_at DESC LIMIT 50`
    )
    .all(smeId);
  res.json({ employees, periods, history });
});

// Older clients must not publish an unreviewed snapshot.
smeRouter.all(['/roster/employees','/roster/employees/:employeeId','/roster/confirm-period'],
  requirePortal('SME','ADMIN'),requireCapability('canEdit'),(_req,res)=>{
    res.status(409).json({error:'Refresh Workforce and use Monthly roll call to submit changes for MKASH approval.'});
  });
smeRouter.use('/roster/monthly',monthlyRosterRouter);

/**
 * Payroll Batches: Prepare, Maker-Checker SME Approve, Admin Release & Retry (PF-01..PF-07)
 */
smeRouter.get(
  '/payroll-batches',
  requirePortal('SME', 'ADMIN'),
  requireSubmodule('payroll:batches', 'payroll:maturity', 'payroll:rosters', 'operations:queues', 'operations:approvals'),
  (req, res) => {
  const db = getDb();
  if (req.auth!.portal === 'ADMIN' && !req.query.smeId) {
    const batches = db
      .prepare(
        `${BATCH_SUMMARY_SQL} ORDER BY pb.created_at DESC`
      )
      .all();
    const drawdowns = db
      .prepare(
        `SELECT d.*, f.facility_no, f.obligor_name, pb.batch_no, pb.period_label, t.loan_invoice_id,t.loan_due,t.rate_bps,t.interest_cents
         FROM facility_drawdowns d
         LEFT JOIN facilities f ON f.id = d.facility_id
         LEFT JOIN payroll_batches pb ON pb.id = d.payroll_batch_id
         LEFT JOIN (${payrollBills}) t ON t.batch_id=pb.id
         WHERE f.product_family = 'PAYROLL_FINANCING' OR d.payroll_batch_id IS NOT NULL
         ORDER BY d.effective_due_date ASC`
      )
      .all();
    const employerProfiles = db
      .prepare(
        `SELECT s.id, s.legal_name, s.trading_name, s.payroll_day_of_month, s.next_payroll_date,
           s.salary_advance_enabled, s.payroll_financing_enabled, s.status,
           (SELECT COUNT(*) FROM sme_employees e WHERE e.sme_id = s.id AND e.status = 'ACTIVE') AS active_employees,
           (SELECT COALESCE(SUM(e.net_salary_cents), 0) FROM sme_employees e WHERE e.sme_id = s.id AND e.status = 'ACTIVE') AS monthly_net_payroll_cents,
           (SELECT COALESCE(SUM(f.approved_limit_cents), 0) FROM facilities f WHERE f.obligor_id = s.id AND f.product_family = 'PAYROLL_FINANCING' AND f.status = 'ACTIVE' AND NOT EXISTS (SELECT 1 FROM payroll_application_intents i WHERE i.application_id=f.application_id AND i.limit_facility_id IS NOT NULL)) AS pf_limit_cents,
           (SELECT COALESCE(SUM(f.outstanding_principal_cents), 0) FROM facilities f WHERE f.obligor_id = s.id AND f.product_family = 'PAYROLL_FINANCING' AND f.status = 'ACTIVE') AS pf_outstanding_cents,
           (SELECT period||' '||state FROM monthly_roll_calls WHERE sme_id=s.id ORDER BY period DESC,revision DESC LIMIT 1) AS monthly_review,
           (SELECT erp.status FROM employee_roster_periods erp WHERE erp.sme_id = s.id ORDER BY erp.created_at DESC,erp.rowid DESC LIMIT 1) AS latest_roster_status,
           (SELECT erp.period_label FROM employee_roster_periods erp WHERE erp.sme_id = s.id ORDER BY erp.created_at DESC,erp.rowid DESC LIMIT 1) AS latest_roster_period
         FROM smes s
         ORDER BY s.next_payroll_date ASC`
      )
      .all();
    const rosterPeriods = db
      .prepare(
        `SELECT erp.*, s.trading_name AS sme_name
         FROM employee_roster_periods erp
         JOIN smes s ON s.id = erp.sme_id
         ORDER BY erp.created_at DESC, erp.rowid DESC`
      )
      .all();
    const statusHistory = db
      .prepare(
        `SELECT h.*, s.trading_name AS sme_name, e.full_name AS employee_name
         FROM employee_status_history h
         JOIN smes s ON s.id = h.sme_id
         LEFT JOIN sme_employees e ON e.id = h.employee_id
         ORDER BY h.created_at DESC, h.id DESC`
      )
      .all();
    const access = req.auth!.access;
    const showRosters = isSubmoduleAllowed(access, 'payroll:rosters');
    const reviews = showRosters ? pendingRosterReviews(db,req.auth!) : undefined;
    res.json({
      batches: isSubmoduleAllowed(access, 'payroll:batches', 'operations:queues', 'operations:approvals') ? batches : [],
      drawdowns: isSubmoduleAllowed(access, 'payroll:maturity') ? drawdowns : [],
      employerProfiles: reviews ? employerProfiles.map(employer => {
        const review = reviews.get(String(employer.id));
        employer.pf_available_cents = db.prepare("SELECT id FROM facilities WHERE obligor_type='SME' AND obligor_id=? AND status='ACTIVE' AND product_family='PAYROLL_FINANCING' AND NOT EXISTS (SELECT 1 FROM payroll_application_intents i WHERE i.application_id=facilities.application_id AND i.limit_facility_id IS NOT NULL)")
          .all(employer.id).reduce((sum,f)=>sum+payrollCapacity(db,String(f.id)).available,0);
        return review ? {...employer,monthly_review:review.period+' SUBMITTED',pendingReview:review} : employer;
      }) : [],
      rosterPeriods: showRosters ? rosterPeriods : [],
      statusHistory: showRosters ? statusHistory : [],
    });
    return;
  }
  const smeId = resolveScopedSmeId(req, res, req.query.smeId as string | undefined);
  if (!smeId) return;
  if (req.auth!.portal === 'ADMIN' && !isSubmoduleAllowed(req.auth!.access, 'payroll:batches','operations:queues','operations:approvals')) {
    return void res.status(403).json({error:'Batch access is required to inspect employer payroll batches.'});
  }
  const batches = db
    .prepare(`${BATCH_SUMMARY_SQL} WHERE pb.sme_id = ? ORDER BY pb.created_at DESC, pb.rowid DESC`)
    .all(smeId);
  res.json({ batches });
});

smeRouter.get(
  '/payroll-batches/:batchId',
  requirePortal('SME', 'ADMIN'),
  requireSubmodule('payroll:batches', 'payroll:maturity', 'operations:queues', 'operations:approvals'),
  (req, res) => {
  const db = getDb();
  const details = getPayrollBatchDetails(db, String(req.params.batchId));
  if (!details.batch) {
    res.status(404).json({ error: 'Payroll batch not found' });
    return;
  }
  const batchSmeId = (details.batch as { sme_id: string }).sme_id;
  if (req.auth!.portal === 'SME' && req.auth!.smeId !== batchSmeId) {
    res.status(403).json({ error: 'Tenant isolation violation: cannot inspect another SME payroll batch.' });
    return;
  }
  // Main shows who at the employer can approve, so a waiting batch never looks stuck.
  const employerApprovers = req.auth!.portal !== 'ADMIN' ? undefined : db.prepare(`SELECT id,full_name,portal,role,role_id FROM users
    WHERE portal='SME' AND sme_id=? AND status='ACTIVE' AND id<>?`).all(batchSmeId, String((details.batch as { prepared_by?: string }).prepared_by || ''))
    .filter((u) => SME_MANAGERS.includes(String(u.role)) && resolveUserAccess(db, u as unknown as Parameters<typeof resolveUserAccess>[1]).capabilities.canApprove)
    .map((u) => String(u.full_name));
  // And who in Main may send it, so the preparer knows whom to ask.
  const senders = req.auth!.portal !== 'ADMIN' ? undefined : db.prepare("SELECT id,full_name,portal,role,role_id FROM users WHERE portal='ADMIN' AND status='ACTIVE'").all()
    .filter((u) => {
      const caps = resolveUserAccess(db, u as unknown as Parameters<typeof resolveUserAccess>[1]);
      return capabilityIn(caps, 'canApprove', 'payroll:batches') && capabilityIn(caps, 'canPay', 'payroll:batches') && !payrollReleaseBlocked(db, details.batch as { prepared_by?: unknown; approved_by_sme?: unknown }, String(u.id));
    }).map((u) => String(u.full_name));
  res.json({ ...details, employerApprovers, senders });
});

smeRouter.put('/payroll-destinations/:employeeId',requirePortal('SME','ADMIN'),requireSubmodule('payroll:batches'),requireCapability('canEdit'),(req,res)=>{
  const actor=req.auth!;
  if(actor.isPreview||actor.portal==='ADMIN'&&!req.body?.batchId || actor.portal==='SME'&&!['PRIMARY_OWNER','HR_MANAGER','PAYROLL_PREPARER','PAYROLL_APPROVER','DIRECTOR'].includes(actor.role))
    return void res.status(403).json({error:'You cannot change this payroll destination.'});
  const sme=resolveScopedSmeId(req,res,req.body?.smeId);
  if(!sme)return;
  try{res.json(changeDestination(getDb(),actor,sme,String(req.params.employeeId),req.body||{}));}
  catch(err){if(err instanceof DestinationError)return void res.status(err.status).json({error:err.message});throw err}
});

smeRouter.post(
  '/payroll-batches',
  requirePortal('SME', 'ADMIN'),
  requireSubmodule('payroll:batches'),
  requireCapability('canAdd'),
  (req, res) => {
    const smeId = resolveScopedSmeId(req, res, req.body.smeId);
    if (!smeId) return;

    if (req.auth!.portal === 'SME' && (!ALLOWED_SME_ROLES.has(req.auth!.role) || req.auth!.role === 'ACCOUNTS_OFFICER' || !req.auth!.access.capabilities.canAdd)) {
      res.status(403).json({ error: 'Your role cannot prepare payroll batches.' });
      return;
    }

    const { facilityId, periodLabel, lines } = req.body as {
      facilityId: string;
      periodLabel?: string;
      lines: Array<{ employeeId: string; netSalaryKes: number; payoutChannel?: 'MPESA' | 'BANK' | 'AIRTEL'; payoutAccount?: string; payoutBank?:string|null; destinationId?:string }>;
    };
    if (typeof facilityId !== 'string' || !facilityId.trim() || (periodLabel !== undefined && (typeof periodLabel !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(periodLabel)))) {
      return void res.status(400).json({error:'Select a payroll facility and a valid monthly period (YYYY-MM).'});
    }
    if (!Array.isArray(lines) || !lines.length || lines.length > 5000 || lines.some((l) => !l || typeof l.employeeId !== 'string' || !l.employeeId || l.employeeId.length > 64 || typeof l.netSalaryKes !== 'number' || !Number.isFinite(l.netSalaryKes) || !Number.isSafeInteger(kesToCents(l.netSalaryKes)) || kesToCents(l.netSalaryKes) < 1)) {
      res.status(400).json({ error: 'All payroll batch lines must specify a positive finite netSalaryKes.' });
      return;
    }

  try {
    const result = preparePayrollBatch(getDb(), {
      smeId,
      facilityId,
      periodLabel: periodLabel || todayNairobiISO().slice(0, 7),
      preparedBy: req.auth!.userId,
      requireRoster: true,
      lines: (lines || []).map((l) => ({
        employeeId: l.employeeId,
        netSalaryCents: kesToCents(l.netSalaryKes),
        payoutChannel: l.payoutChannel,
        payoutAccount: l.payoutAccount,payoutBank:l.payoutBank,destinationId:l.destinationId,
      })),
    });
    res.status(201).json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Batch preparation failed' });
  }
});

smeRouter.post(
  '/payroll-batches/:batchId/sme-approve',
  requirePortal('SME'),
  requireSubmodule('payroll:batches'),
  requireCapability('canApprove'),
  (req, res) => {
  const smeId = resolveScopedSmeId(req, res, req.body.smeId);
  if (!smeId) return;

  if (
    req.auth!.portal === 'SME' &&
    (!SME_MANAGERS.includes(req.auth!.role) || !req.auth!.access.capabilities.canApprove)
  ) {
    res.status(403).json({ error: `Role ${req.auth!.role} lacks authority to approve payroll batches (SME-01).` });
    return;
  }

  try {
    const result = approvePayrollBatchBySme(getDb(), {
      smeId,
      batchId: String(req.params.batchId),
      approverUserId: req.auth!.userId,
      version:req.body?.version,
    });
    res.json(result);
  } catch (err: unknown) {
    const status = (err as Error & { statusCode?: number }).statusCode || 400;
    res.status(status).json({ error: err instanceof Error ? err.message : 'Approval failed' });
  }
});

smeRouter.post('/payroll-batches/:batchId/disburse-mpesa',
  requirePortal('ADMIN'),requireSubmodule('payroll:batches'),requireCapability('canApprove'),requireCapability('canPay'),
  (req,res,next)=>{
    const b=req.body||{};
    if(req.auth!.isPreview || b.confirm!==true || !Array.isArray(b.attempts)|| !Number.isSafeInteger(b.amount)||!Number.isSafeInteger(b.version))
      return void res.status(400).json({error:'Review the locked batch and confirm the M-Pesa payouts.'});
    req.body={amount:b.amount,attempts:b.attempts,version:b.version};
    next();
  },queueGate('batch'),approvalCount('batch'),(req,res)=>{
    const db=getDb(),id=String(req.params.batchId);
    try{
      const sends=reservePayroll(db,id,req.auth!,req.body);
      // Approval middleware commits synchronously. Never issue network calls before it commits.
      setImmediate(async()=>{
        for(const send of sends){
          try{await send()}catch{console.error('Check payroll provider acknowledgement',id)}
        }
      });
      res.json(getPayrollBatchDetails(db,id));
    }catch(e){res.status(409).json({error:e instanceof Error?e.message:'Could not reserve payroll payouts.'})}
  });

smeRouter.put('/payroll-batches/:batchId/amounts',
  requirePortal('ADMIN'), requireSubmodule('payroll:batches'), requireCapability('canEdit'), requireCapability('canApprove'), (req, res) => {
    if (req.auth!.isPreview || req.auth!.role !== 'SUPER_ADMIN') return void res.status(403).json({ error: 'Only a Super Admin can change the amounts on an approved payroll.' });
    try {
      res.json(changePayrollAmounts(getDb(), String(req.params.batchId), req.auth!, req.body || {}));
    } catch (e) {
      res.status(409).json({ error: e instanceof Error ? e.message : 'Could not change the amounts.' });
    }
  });

/** Salaries paid by bank or cheque: records the references. The app does not move this money. */
smeRouter.post('/payroll-batches/:batchId/record-payout',
  requirePortal('ADMIN'), requireSubmodule('payroll:batches'), requireCapability('canApprove'), requireCapability('canPay'),
  (req, res, next) => {
    if (req.auth!.isPreview || req.auth!.role !== 'SUPER_ADMIN') return void res.status(403).json({ error: 'Only a Super Admin can pay salaries by bank or cheque.' });
    const parsed = payoutRequest(req.body);
    if (typeof parsed === 'string') return void res.status(400).json({ error: parsed });
    req.body = parsed;
    next();
  }, queueGate('batch'), approvalCount('batch'), (req, res) => {
    try {
      res.json(recordPayrollPayout(getDb(), String(req.params.batchId), req.auth!.userId, req.body));
    } catch (e) {
      res.status((e as { statusCode?: number }).statusCode || 409).json({ error: e instanceof Error ? e.message : 'Could not record these salary payments.' });
    }
  });

smeRouter.post(
  '/payroll-batches/:batchId/release',
  requirePortal('ADMIN'),
  (req, res, next) => req.body?.exceptionRetry === true
    ? requireSubmodule('operations:exceptions')(req, res, next)
    : requireSubmodule('payroll:batches', 'operations:approvals', 'operations:queues')(req, res, next),
  requireCapability('canApprove'),
  queueGate('batch'),
  approvalCount('batch'),
  (req, res) => {
  if (req.body.exceptionRetry === true) {
    const batch = getDb().prepare('SELECT status FROM payroll_batches WHERE id=?').get(String(req.params.batchId));
    if (batch?.status !== 'PARTIALLY_DISBURSED') {
      res.status(409).json({ error: 'Only a partially released batch may be retried from Exceptions.' });
      return;
    }
  }
  if (req.body.simulateFailEmployeeIds || req.body.disbursementDateISO) {
    res.status(400).json({ error: 'Use the actual release date and imported settlement evidence.' });
    return;
  }
  try {
    const result = releasePayrollBatch(getDb(), {
      batchId: String(req.params.batchId),
      siscomApproverUserId: req.auth!.userId,
      requireSettlementEvidence: true,
    });
    res.json(result);
  } catch (err: unknown) {
    const status = (err as Error & { statusCode?: number }).statusCode || 400;
    res.status(status).json({ error: err instanceof Error ? err.message : 'Release failed' });
  }
});

/**
 * Manual Repayment Capture (PF-05 & PF-06):
 * Bank Transfer, M-Pesa, or Cheque (held as PENDING_CLEARING until Finance clears it).
 * No automatic bank/M-Pesa debit permitted for Payroll Financing!
 */
smeRouter.post(
  '/repayments/manual',
  requirePortal('SME', 'CLIENT', 'ADMIN'),
  requireSubmodule('payroll:maturity', 'payments:inbound', 'loans:register'),
  requireCapability('canPay'),
  (req, res) => {
    const { facilityId, drawdownId, channel, externalRef, amountKes, valueDate, proofNotes } = req.body as {
      facilityId: string;
      drawdownId?: string;
      channel: 'BANK_TRANSFER' | 'MPESA' | 'CHEQUE';
      externalRef: string;
      amountKes: number;
      valueDate?: string;
      proofNotes?: string;
    };

    if (
      typeof facilityId !== 'string' || !facilityId ||
      (drawdownId !== undefined && drawdownId !== null && typeof drawdownId !== 'string') ||
      (proofNotes !== undefined && proofNotes !== null && (typeof proofNotes !== 'string' || proofNotes.length > 1000)) ||
      (valueDate !== undefined && typeof valueDate !== 'string') ||
      !['BANK_TRANSFER', 'MPESA', 'CHEQUE'].includes(channel) ||
      typeof externalRef !== 'string' || !externalRef.trim() || externalRef.length > 80 ||
      typeof amountKes !== 'number' ||
      !Number.isFinite(amountKes) ||
      amountKes <= 0
    ) {
      res.status(400).json({ error: 'facilityId, valid channel, externalRef, and positive finite amountKes are required.' });
      return;
    }

    if(req.auth!.portal==='ADMIN')return void res.status(403).json({error:'Use Facilities to submit loan repayments for review.'});
    const db = getDb();
    const fac = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(facilityId) as
      | {
          id: string;
          facility_no: string;
          obligor_type: string;
          obligor_id: string;
          obligor_name: string;
          product_family: string;
          structure: string;
          approved_limit_cents: number;
          outstanding_principal_cents: number;
          accrued_interest_fees_cents: number;
          maturity_date: string | null;
          start_date: string | null;
          status: string;
        }
      | undefined;

    if (!fac) {
      res.status(404).json({ error: 'Facility not found' });
      return;
    }

    if (req.auth!.portal === 'SME' && (fac.obligor_type !== 'SME' || fac.obligor_id !== req.auth!.smeId)) {
      res.status(403).json({ error: 'Tenant isolation violation: cannot record repayment on another SME facility.' });
      return;
    }
    if (req.auth!.portal === 'CLIENT' && (!ownsClientRecord(req.auth!,fac.obligor_type,fac.obligor_id))) {
      res.status(403).json({ error: 'Cannot record repayment on another borrower facility.' });
      return;
    }
    if (fac.status === 'WRITTEN_OFF' || fac.status === 'SETTLED') {
      res.status(400).json({ error: `Cannot record repayment on a ${fac.status} facility.` });
      return;
    }

    const amountCents = kesToCents(amountKes);
    const isCheque = channel === 'CHEQUE';
    const early = beforeLoanError(fac, valueDate || todayNairobiISO());
    if (early) return void res.status(400).json({ error: early });
    if (req.auth!.portal === 'CLIENT' && !isCheque) {
      // A borrower cannot import MKASH's bank statement, so a payment that is not on one yet goes to Finance to confirm.
      const reference = externalRef.trim(), paid = valueDate || todayNairobiISO(), day = new Date(`${paid}T00:00:00Z`);
      if (!Number.isSafeInteger(amountCents) || Math.abs(amountKes * 100 - amountCents) > 0.000001
          || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== paid || paid > todayNairobiISO())
        return void res.status(400).json({ error: 'Use an amount accurate to cents and a valid value date on or before today.' });
      if (db.prepare('SELECT 1 FROM payment_receipts WHERE channel = ? AND UPPER(TRIM(external_ref)) = UPPER(?)').get(channel, reference))
        return void res.status(409).json({ error: 'This payment reference is already recorded for the selected channel.' });
      if (!facilityStatement(db, fac.id, 'INBOUND', channel, reference, amountCents, paid, undefined, req.auth!.userId)) {
        const out = reportPayment(db, req.auth!, fac, { channel, reference, cents: amountCents, date: paid, note: proofNotes });
        return void res.status(out.status).json(out.body);
      }
    }
    const linked=payrollInvoice(db,fac.id,drawdownId);
    const invalid=linked&&invoicePaymentError(linked,fac.id,amountCents);
    if(invalid)return void res.status(400).json({error:invalid});
    const allocation=allocateReceipt(db,fac,linked,amountCents,valueDate&&/^\d{4}-\d\d-\d\d$/.test(valueDate)?valueDate:undefined);
    if (allocation.principalCents > fac.outstanding_principal_cents) {
      res.status(400).json({
        error: `Repayment amount exceeds ${allocation.plan ? 'the full loan balance' : 'outstanding facility principal'} of KES ${Math.round((allocation.plan?.payoffCents ?? fac.outstanding_principal_cents) / 100).toLocaleString()}.`,
      });
      return;
    }
    {
      const error = drawdownPaymentError(db, fac.id, drawdownId, allocation.principalCents);
      if (error) {
        res.status(400).json({ error });
        return;
      }
    }

    const now = nowNairobiISO();
    const vDate = valueDate || todayNairobiISO();
    const date = new Date(`${vDate}T00:00:00Z`);
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || Math.abs(amountKes * 100 - amountCents) > 0.000001
        || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== vDate || vDate > todayNairobiISO()) {
      return void res.status(400).json({ error: 'Use an amount accurate to cents and a valid value date on or before today.' });
    }
    const closed = closedPeriodError(db, vDate);
    if (closed) return void res.status(400).json({ error: closed });
    const clearingStatus = isCheque ? 'PENDING_CLEARING' : 'CLEARED';

    return runInTx(db, () => {
      if (db.prepare('SELECT 1 FROM payment_receipts WHERE channel = ? AND UPPER(TRIM(external_ref)) = UPPER(?)').get(channel, externalRef.trim())) {
        return void res.status(409).json({ error: 'This payment reference is already recorded for the selected channel.' });
      }
      const statement = isCheque ? undefined : facilityStatement(db,fac.id,'INBOUND',channel,externalRef.trim(),amountCents,vDate,undefined,req.auth!.userId);
      if (!isCheque && !statement) return void res.status(409).json({error:selfImportedEvidence(db,externalRef,req.auth!.userId) || 'Import one unmatched inbound statement with this reference, borrower, channel, value date and amount in Main Payments.'});
      let rSeq = (db.prepare(`SELECT COUNT(*) AS cnt FROM payment_receipts`).get() as { cnt: number }).cnt + 1;
      const rcpYear = todayNairobiISO().slice(0, 4);
      let rcpNo = `RCP-${rcpYear}-${String(rSeq).padStart(4, '0')}`;
      while (db.prepare(`SELECT 1 FROM payment_receipts WHERE receipt_no = ?`).get(rcpNo)) {
        rSeq += 1;
        rcpNo = `RCP-${rcpYear}-${String(rSeq).padStart(4, '0')}`;
      }
      const rcpId = newId('rcp');

      db.prepare(
        `INSERT INTO payment_receipts (
          id, receipt_no, facility_id, drawdown_id, obligor_type, obligor_id, obligor_name,
          channel, external_ref, amount_cents, value_date, clearing_status, allocated_cents,
          proof_notes, recorded_by, cleared_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        rcpId,
        rcpNo,
        fac.id,
        drawdownId || null,
        fac.obligor_type,
        fac.obligor_id,
        fac.obligor_name,
        channel,
        externalRef.trim(),
        amountCents,
        vDate,
        clearingStatus,
        isCheque ? 0 : amountCents,
        proofNotes || null,
        req.auth!.userId,
        isCheque ? null : req.auth!.userId,
        now
      );

      if(linked)db.prepare('UPDATE payment_receipts SET invoice_id=? WHERE id=?').run(linked.id,rcpId);
      if (statement) matchFacilityStatement(db,String(statement.id),'PAYMENT_RECEIPT',rcpId,rcpNo,req.auth!.userId);
      if (isCheque) {
        // PF-06: Cheque stays PENDING_CLEARING; facility balance is NOT settled yet!
        postJournal(db, {
          sourceModule: 'PAYMENTS',
          sourceEventId: rcpId,
          description: `Uncleared Cheque ${externalRef} received for ${fac.facility_no} (Pending Clearing)`,
          postedBy: req.auth!.userId,
          postingDate: vDate,
          lines: [
            { accountCode: '1030', debitCents: amountCents, subledgerRef: rcpNo, memo: 'Cheque pending clearing' },
            { accountCode: '2200', creditCents: amountCents, subledgerRef: `FAC:${fac.id}`, memo: 'Unallocated cheque suspense until cleared' },
          ],
        });
      } else {
        applyFacilityPayment(db,fac,allocation);
        recordInstalmentReceipt(db,fac.id,rcpId,allocation,amountCents,vDate);
        if(drawdownId&&allocation.principalCents)applyDrawdownPayment(db,fac.id,drawdownId,allocation.principalCents);
        if(linked)applyInvoicePayment(db,linked,amountCents);
        postJournal(db, {
          sourceModule: 'PAYMENTS',
          sourceEventId: rcpId,
          description: `Cleared ${channel} repayment ${rcpNo} for ${fac.facility_no}`,
          postedBy: req.auth!.userId,
          postingDate: vDate,
          lines: [
            { accountCode: channel === 'MPESA' ? '1020' : '1010', debitCents: amountCents, subledgerRef: externalRef.trim(), memo: `${channel} receipt` },
            ...allocation.credits,
          ],
        });
      }

      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'MANUAL_REPAYMENT_RECORDED', 'PAYMENT_RECEIPT', ?, ?, ?, ?)`
      ).run(
        newId('aud'),
        rcpNo,
        req.auth!.userId,
        req.auth!.role,
        req.auth!.portal,
        fac.obligor_type === 'SME' ? fac.obligor_id : null,
        rcpId,
        JSON.stringify({ receiptNo: rcpNo, facilityId: fac.id, drawdownId: drawdownId || null, channel, amountCents, clearingStatus }),
        proofNotes?.trim() || `${channel} repayment ${rcpNo} recorded`,
        now
      );

      res.status(201).json({
        receipt: db.prepare(`SELECT * FROM payment_receipts WHERE id = ?`).get(rcpId),
        facility: db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(fac.id),
      });
    });
  }
);

/**
 * Direct Employer Salary Advance Remittance Allocation with Duplicate-Recovery Guard (SA-07)
 */
smeRouter.post(
  '/salary-advances/remit',
  requirePortal('SME'),
  requireSubmodule('loans:salary-advance', 'payroll:batches', 'payments:inbound'),
  requireCapability('canPay'),
  (req, res) => {
  const smeId = resolveScopedSmeId(req, res, req.body?.smeId as string | undefined);
  if (!smeId) return;

  const { advanceIds, channel, externalRef } = req.body as {
    advanceIds?: unknown;
    channel?: unknown;
    externalRef?: unknown;
  };

  if (
    !Array.isArray(advanceIds) ||
    advanceIds.length === 0 ||
    advanceIds.length > 500 ||
    !advanceIds.every((id) => typeof id === 'string' && id.trim().length > 0 && id.length <= 64)
  ) {
    res.status(400).json({ error: 'advanceIds must list 1 to 500 advance IDs.' });
    return;
  }

  const trimmedRef = typeof externalRef === 'string' ? externalRef.trim() : '';
  if (!trimmedRef || trimmedRef.length > 80) {
    res.status(400).json({ error: 'externalRef is required (up to 80 characters).' });
    return;
  }

  if (channel !== undefined && channel !== 'BANK_TRANSFER' && channel !== 'MPESA') {
    res.status(400).json({ error: 'Choose BANK_TRANSFER or MPESA.' });
    return;
  }
  const db = getDb();
  const uniqueIds = Array.from(new Set(advanceIds.map((id) => id.trim())));
  const results = processEmployerSalaryAdvanceRemittance(db, {
    smeId,
    advanceIds: uniqueIds,
    channel: channel || 'BANK_TRANSFER',
    externalRef: trimmedRef,
    actorUserId: req.auth!.userId,
  });

  const allocatedResults = results.filter((r) => r.status === 'ALLOCATED');
  const rejectedCount = results.length - allocatedResults.length;
  const totalSettledCents = allocatedResults.reduce(
    (sum, r) => sum + r.amountCents,
    0
  );

  res.json({
    results,
    allocatedCount: allocatedResults.length,
    rejectedCount,
    totalSettledCents,
  });
});

const ALLOWED_ASSET_CATEGORIES = new Set([
  'DATA_CENTRE_RACK',
  'CROSS_CONNECT',
  'ASN_NUMBER',
  'ISP_LICENCE',
  'NETWORK_EQUIPMENT',
  'CORPORATE_GUARANTEE',
  'EMPLOYER_UNDERTAKING',
  'REAL_PROPERTY',
]);

/**
 * Employer Self-Service Collateral Declaration (AST-01 Haircut & Non-Assignable Rules)
 */
smeRouter.post('/assets', requirePortal('SME', 'ADMIN'), requireSubmodule('assets:registry', 'assets:coverage'), requireCapability('canAdd'), (req, res) => {
  if (!req.auth!.access.capabilities.canAdd) return void res.status(403).json({ error: 'Your role cannot change this collateral record.' });
  const smeId = resolveScopedSmeId(req, res, req.body?.smeId as string | undefined);
  if (!smeId) return;

  const b = req.body as {
    facilityId?: string;
    assetCategory?: string;
    title?: string;
    identifierOrSerial?: string;
    counterpartyOrIssuer?: string;
    valuationKes?: number;
    expiryDate?: string;
    insurancePolicy?: string;
    insuranceExpiryDate?: string;
    location?: string;
    notes?: string;
  };

  const assetLimits: Array<[string, unknown, number]> = [['Title', b.title, 200], ['Identifier or serial', b.identifierOrSerial, 120], ['Counterparty', b.counterpartyOrIssuer, 200],
    ['Insurance policy', b.insurancePolicy, 120], ['Location', b.location, 300], ['Notes', b.notes, 1000], ['Category', b.assetCategory, 60], ['Facility', b.facilityId, 64]];
  for (const [label, value, max] of assetLimits)
    if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > max)) return void res.status(400).json({ error: `${label} must be text of ${max} characters or fewer.` });
  if (typeof b.title !== 'string' || !b.title.trim() || typeof b.identifierOrSerial !== 'string' || !b.identifierOrSerial.trim()) {
    res.status(400).json({ error: 'title and identifierOrSerial are required.' });
    return;
  }

  if (!validCollateralDate(b.expiryDate) || !validCollateralDate(b.insuranceExpiryDate)) {
    return void res.status(400).json({ error: 'Enter a valid calendar expiry date.' });
  }
  const valKes = b.valuationKes;
  if (typeof valKes !== 'number' || !Number.isFinite(valKes) || valKes < 0 || !Number.isSafeInteger(kesToCents(valKes)) || valKes !== kesToCents(valKes) / 100) {
    return void res.status(400).json({ error: 'Enter a non-negative valuation in whole cents.' });
  }
  const category = b.assetCategory || 'NETWORK_EQUIPMENT';
  if (!ALLOWED_ASSET_CATEGORIES.has(category)) {
    res.status(400).json({ error: `Invalid assetCategory: ${category}` });
    return;
  }

  const db = getDb();
  if (b.facilityId) {
    const fac = db
      .prepare(`SELECT id FROM facilities WHERE id = ? AND obligor_type='SME' AND obligor_id = ?`)
      .get(b.facilityId, smeId);
    if (!fac) {
      res.status(403).json({ error: 'Selected facility does not belong to this SME.' });
      return;
    }
  }

  const legalStatus = ['ISP_LICENCE', 'ASN_NUMBER'].includes(category)
    ? 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT'
    : 'LEGAL_REVIEW_PENDING';
  const haircut = defaultHaircutFor(category, legalStatus);
  const valCents = kesToCents(valKes);
  const fsvCents = computeFsvCents(valCents, haircut, legalStatus);
  const id = newId('ast');
  const now = nowNairobiISO();

  const created = runInTx(db, () => {
    if (hasUnreleasedCollateral(db, category, b.identifierOrSerial!)) return null;
    db.prepare(
      `INSERT INTO assets_collateral (
        id, sme_id, facility_id, asset_category, title, identifier_or_serial, counterparty_or_issuer,
        valuation_cents, haircut_pct, fsv_cents, pledgeable_legal_status, mpsr_reg_no, expiry_date,
        insurance_policy, insurance_expiry_date, inspection_status, location, notes, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'PENDING', ?, ?, 'ACTIVE', ?)`
    ).run(
      id,
      smeId,
      b.facilityId || null,
      category,
      b.title!.trim(),
      b.identifierOrSerial!.trim(),
      b.counterpartyOrIssuer?.trim() || null,
      valCents,
      haircut,
      fsvCents,
      legalStatus,
      b.expiryDate?.trim() || null,
      b.insurancePolicy?.trim() || null,
      b.insuranceExpiryDate?.trim() || null,
      b.location?.trim() || null,
      b.notes?.trim() || null,
      now
    );

    db.prepare(
      `INSERT INTO collateral_events (
        id, asset_id, event_type, previous_value, new_value, notes, actor_name, created_at
      ) VALUES (?, ?, 'REGISTERED', NULL, ?, ?, ?, ?)`
    ).run(
      newId('cevt'),
      id,
      `OMV KES ${valKes.toLocaleString()} · FSV KES ${Math.round(fsvCents / 100).toLocaleString()} · ${legalStatus}`,
      b.notes?.trim() || `Employer declared ${category} (${b.identifierOrSerial!.trim()}).`,
      req.auth!.fullName,
      now
    );

    db.prepare(`INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'COLLATERAL_REGISTERED', 'ASSET_COLLATERAL', ?, ?, ?)`).run(
      newId('aud'), id, req.auth!.userId, req.auth!.role, req.auth!.portal, smeId, id,
      JSON.stringify({ facilityId: b.facilityId || null, category, valuationCents: valCents, identifier: b.identifierOrSerial!.trim() }), now);
    return db.prepare(`${COLLATERAL_SELECT} WHERE a.id=?`).get(id);
  });

  if (!created) return void res.status(409).json({ error: 'This collateral identifier already belongs to an unreleased security.' });
  res.status(201).json({ asset: created });
});

/**
 * Employer Self-Service Insurance Policy & Expiry Update
 */
smeRouter.patch('/assets/:assetId/insurance', requirePortal('SME', 'ADMIN'), requireSubmodule('assets:registry', 'assets:coverage'), requireCapability('canEdit'), (req, res) => {
  if (!req.auth!.access.capabilities.canEdit) return void res.status(403).json({ error: 'Your role cannot change this collateral record.' });
  const smeId = resolveScopedSmeId(req, res, req.body?.smeId as string | undefined);
  if (!smeId) return;

  const assetId = String(req.params.assetId);
  const { insurancePolicy, insuranceExpiryDate } = req.body as {
    insurancePolicy?: string;
    insuranceExpiryDate?: string | null;
  };

  if (insurancePolicy !== undefined && (typeof insurancePolicy !== 'string' || insurancePolicy.length > 120)) return void res.status(400).json({ error: 'Insurance policy must be 120 characters or fewer.' });
  const trimmedPolicy = typeof insurancePolicy === 'string' ? insurancePolicy.trim() : '';
  if (!trimmedPolicy) {
    res.status(400).json({ error: 'insurancePolicy is required.' });
    return;
  }

  const db = getDb();
  const existing = db
    .prepare(`SELECT * FROM assets_collateral WHERE id = ? AND sme_id = ?`)
    .get(assetId, smeId) as any;

  if (!existing) {
    res.status(404).json({ error: 'Collateral asset not found for this SME.' });
    return;
  }
  if (existing.status !== 'ACTIVE') {
    res.status(400).json({ error: `Cannot update insurance on ${existing.status} collateral.` });
    return;
  }

  if (!validCollateralDate(insuranceExpiryDate)) return void res.status(400).json({ error: 'Enter a valid calendar insurance expiry date.' });
  const nextExpiry =
    typeof insuranceExpiryDate === 'string' && insuranceExpiryDate.trim()
      ? insuranceExpiryDate.trim()
      : null;
  const now = nowNairobiISO();

  const updated = runInTx(db, () => {
    db.prepare(
      `UPDATE assets_collateral
       SET insurance_policy = ?, insurance_expiry_date = ?
       WHERE id = ?`
    ).run(trimmedPolicy, nextExpiry, assetId);

    const prevText = existing.insurance_policy
      ? `${existing.insurance_policy} (exp ${existing.insurance_expiry_date || 'N/A'})`
      : 'None recorded';
    const nextText = `${trimmedPolicy} (exp ${nextExpiry || 'N/A'})`;

    db.prepare(
      `INSERT INTO collateral_events (
        id, asset_id, event_type, previous_value, new_value, notes, actor_name, created_at
      ) VALUES (?, ?, 'INSURANCE_UPDATE', ?, ?, ?, ?, ?)`
    ).run(
      newId('cevt'),
      assetId,
      prevText,
      nextText,
      `Employer updated insurance cover via SME Collateral Vault.`,
      req.auth!.fullName,
      now
    );

    db.prepare(`INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'COLLATERAL_INSURANCE_UPDATED', 'ASSET_COLLATERAL', ?, ?, ?, ?)`).run(
      newId('aud'), assetId, req.auth!.userId, req.auth!.role, req.auth!.portal, smeId, assetId,
      JSON.stringify({ policy: existing.insurance_policy, expiry: existing.insurance_expiry_date }),
      JSON.stringify({ policy: trimmedPolicy, expiry: nextExpiry }), now);
    return db.prepare(`${COLLATERAL_SELECT} WHERE a.id=?`).get(assetId);
  });

  res.json({ asset: updated });
});

/**
 * Register a new SME Operating Site, Data Centre, or Branch
 */
smeRouter.post('/branches', requirePortal('SME', 'ADMIN'), requireSubmodule('registration:branches', 'registration:smes'), requireCapability('canAdd'), (req, res) => {
  if (!req.auth!.access.capabilities.canAdd) return void res.status(403).json({ error: 'Your role cannot perform this action.' });
  const smeId = resolveScopedSmeId(req, res, req.body?.smeId as string | undefined);
  if (!smeId) return;

  const { branchName, branchType, county, address, gpsCoords, contactPerson } = req.body as {
    branchName?: string;
    branchType?: string;
    county?: string;
    address?: string;
    gpsCoords?: string;
    contactPerson?: string;
  };

  if ([branchName, county, address].some(v => typeof v !== 'string' || !v.trim()) || [branchType, gpsCoords, contactPerson].some(v => v != null && typeof v !== 'string')) {
    res.status(400).json({ error: 'branchName, county, and address are required.' });
    return;
  }
  const branchLimits: Array<[string, unknown, number]> = [['Branch name', branchName, 120], ['Branch type', branchType, 40], ['County', county, 60], ['Address', address, 300], ['GPS', gpsCoords, 60], ['Contact person', contactPerson, 120]];
  for (const [label, value, max] of branchLimits)
    if (typeof value === 'string' && value.length > max) return void res.status(400).json({ error: `${label} must be ${max} characters or fewer.` });

  const db = getDb();
  if (!db.prepare('SELECT id FROM smes WHERE id=?').get(smeId)) return void res.status(404).json({error:'Employer not found.'});
  const id = newId('brn');
  runInTx(db, () => {
    db.prepare(
      `INSERT INTO sme_branches (
        id, sme_id, branch_name, branch_type, county, address, gps_coords, contact_person
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      smeId,
      branchName!.trim(),
      (branchType || 'BRANCH_OFFICE').trim(),
      county!.trim(),
      address!.trim(),
      gpsCoords?.trim() || null,
      contactPerson?.trim() || null
    );
    db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,after_json,reason,created_at)
      VALUES (?,?,?,?,?,?,'BRANCH_CREATED','SME_BRANCH',?,?,'Added employer operating site',?)`).run(newId('aud'),smeId,req.auth!.userId,req.auth!.role,req.auth!.portal,smeId,id,JSON.stringify({branchName:branchName!.trim(),county:county!.trim()}),nowNairobiISO());
  });

  res.status(201).json({
    branch: db.prepare(`${BRANCH_SELECT} WHERE b.id=?`).get(id),
  });
});

/**
 * Post a non-internal follow-up reply to an SME Support Case
 */
smeRouter.post('/support-cases/:caseId/reply', requirePortal('SME', 'ADMIN'), requireSubmodule('support:cases'), (req, res) => {
  // Any employer team member may reply on their own company's cases; Main staff need edit rights.
  if (req.auth!.portal === 'ADMIN' ? !req.auth!.access.capabilities.canEdit : !req.auth!.access.capabilities.canView) return void res.status(403).json({error:'Your role cannot reply to support cases.'});
  const smeId = resolveScopedSmeId(req, res, req.body?.smeId as string | undefined);
  if (!smeId) return;

  const caseId = String(req.params.caseId);
  const { body } = req.body as { body?: string };
  const trimmedBody = typeof body === 'string' ? body.trim() : '';
  if (trimmedBody.length > 4000) return void res.status(400).json({ error: 'Reply must be 4,000 characters or fewer.' });
  if (!trimmedBody) {
    res.status(400).json({ error: 'Reply body is required.' });
    return;
  }

  const db = getDb();
  const caseRow = db
    .prepare(`SELECT * FROM support_cases WHERE portal = 'SME' AND id = ? AND requester_id = ?`)
    .get(caseId, smeId) as any;

  if (!caseRow) {
    res.status(404).json({ error: 'Support case not found for this SME.' });
    return;
  }

  const now = nowNairobiISO();
  if (caseRow.status === 'CLOSED') return void res.status(409).json({error:'This case is closed.'});
  const msgId = newId('cmsg');

  const payload = runInTx(db, () => {
    db.prepare(
      `INSERT INTO support_case_messages (
        id, case_id, sender_name, sender_role, is_internal, channel, body, created_at
      ) VALUES (?, ?, ?, ?, 0, 'PORTAL', ?, ?)`
    ).run(msgId, caseId, req.auth!.fullName, req.auth!.role, trimmedBody, now);

    const nextStatus = caseRow.status === 'RESOLVED' ? 'IN_PROGRESS' : caseRow.status;
    db.prepare(`UPDATE support_cases SET resolution_notes=CASE WHEN status='RESOLVED' THEN NULL ELSE resolution_notes END, status = ?, updated_at = ? WHERE id = ?`).run(
      nextStatus,
      now,
      caseId
    );

    db.prepare(`INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id,
      action, entity_type, entity_id, before_json, after_json, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'SUPPORT_CASE_MESSAGE_POSTED', 'SUPPORT_CASE', ?, ?, ?, ?, ?)`).run(
      newId('aud'), caseRow.case_no, req.auth!.userId, req.auth!.role, req.auth!.portal, smeId, caseId,
      JSON.stringify({ status: caseRow.status }), JSON.stringify({ status: nextStatus, messageId: msgId, isInternal: false, channel: 'PORTAL' }),
      'Requester replied via SME portal', now
    );

    return {
      message: db.prepare(`${SUPPORT_MESSAGE_SELECT} WHERE m.id = ?`).get(msgId),
      caseItem: db.prepare(`${SUPPORT_CASE_SELECT} WHERE c.id = ?`).get(caseId),
    };
  });

  res.status(201).json(payload);
});
