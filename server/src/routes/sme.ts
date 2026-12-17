import { qaAdvanceStatements } from '../domain/qaAdvanceStatements.js';
import { ALLOWED_SME_ROLES, TEAM_SELECT, BRANCH_SELECT } from '../domain/employerOrganisation.js';
import { SUPPORT_CASE_SELECT, SUPPORT_MESSAGE_SELECT } from '../domain/supportEvidence.js';
import { COLLATERAL_SELECT, computeFsvCents, defaultHaircutFor, effectiveFsvCents, hasUnreleasedCollateral, validCollateralDate } from '../domain/collateral.js';
import { RECEIPT_EVIDENCE_SELECT } from '../domain/receiptEvidence.js';
import { applyDrawdownPayment, drawdownPaymentError, facilityStatement, matchFacilityStatement } from '../domain/drawdownSettlement.js';
import { Router } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { hashPassword } from '../db/seed.js';
import { isSubmoduleAllowed, resolveUserAccess, resolveRoleIdForCode } from '../domain/rbac.js';
import { requireAuth, requireCapability, requirePortal, requireSubmodule, resolveScopedSmeId } from '../middleware/auth.js';
import { kesToCents, nowNairobiISO, todayNairobiISO, validateKenyanPhone } from '../domain/money.js';
import { getConfigNumber, updateEmployeeStatusWithObligorProtection } from '../domain/salaryAdvance.js';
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
smeRouter.get('/overview', requirePortal('SME', 'ADMIN'), requireCapability('canView'), (req, res) => {
  const smeId = resolveScopedSmeId(req, res, req.query.smeId as string | undefined);
  if (!smeId) return;

  const db = getDb();
  const sme = db.prepare(`SELECT * FROM smes WHERE id = ?`).get(smeId);
  const facilities = db
    .prepare(
      `SELECT *, MAX(0, approved_limit_cents - outstanding_principal_cents) AS available_limit_cents
       FROM facilities WHERE obligor_type = 'SME' AND obligor_id = ? ORDER BY created_at DESC`
    )
    .all(smeId);
  const drawdowns = db
    .prepare(`SELECT * FROM facility_drawdowns WHERE sme_id = ? ORDER BY effective_due_date ASC`)
    .all(smeId);
  const employees = db
    .prepare(`SELECT * FROM sme_employees WHERE sme_id = ? ORDER BY full_name ASC`)
    .all(smeId);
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
      `SELECT * FROM verification_checks
       WHERE subject_type = 'SME' AND subject_id = ?
       ORDER BY checked_at DESC`
    )
    .all(smeId);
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
    (s, f) => s + Number(f.approved_limit_cents || 0),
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
    (s, e) => s + Math.floor(Number(e.net_salary_cents || 0) / 3),
    0
  );
  const activeAdvancesList = (salaryAdvances as any[]).filter((a) =>
    ['DISBURSED', 'APPROVED', 'EMPLOYER_OVERDUE'].includes(a.status)
  );
  const activeSaCents = activeAdvancesList.reduce(
    (s, a) => s + Number(a.requested_amount_cents || 0),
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
    bankStaffCount: activeEmps.filter((e) => e.payout_channel !== 'MPESA').length,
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
    feeBps: getConfigNumber(db, 'SA_PROCESSING_FEE_BPS', 1000),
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
  const cleanPassword = typeof password === 'string' ? password.trim() : '';
  if (cleanPassword.length < 6) {
    res.status(400).json({ error: 'Password must be at least 6 characters long.' });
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

  if (password !== undefined && (typeof password !== 'string' || password.trim().length < 6)) {
    res.status(400).json({ error: 'Password must be at least 6 characters long.' });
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
  const nextHash = password !== undefined ? hashPassword(password.trim()) : target.password_hash;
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
  const employees = db.prepare(`SELECT * FROM sme_employees WHERE sme_id = ? ORDER BY full_name ASC`).all(smeId);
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

smeRouter.post(
  '/roster/employees',
  requirePortal('SME', 'ADMIN'),
  requireSubmodule('payroll:rosters', 'registration:smes'),
  requireCapability('canAdd'),
  (req, res) => {
    if (
      req.auth!.portal === 'SME' &&
      !['PRIMARY_OWNER', 'PAYROLL_PREPARER', 'PAYROLL_APPROVER', 'DIRECTOR'].includes(req.auth!.role)
    ) {
      res.status(403).json({ error: `Role ${req.auth!.role} lacks authority to add roster employees.` });
      return;
    }
    const smeId = resolveScopedSmeId(req, res, req.body.smeId);
    if (!smeId) return;

    const b = req.body as {
      employeeCode?: string;
      fullName: string;
      nationalId: string;
      phone: string;
      netSalaryKes: number;
      payoutChannel?: 'MPESA' | 'BANK';
      payoutAccount?: string;
      bankName?: string;
      periodLabel?: string;
    };

    if (
      !b.fullName?.trim() ||
      !b.nationalId?.trim() ||
      !b.phone?.trim() ||
      typeof b.netSalaryKes !== 'number' ||
      !Number.isFinite(b.netSalaryKes) ||
      b.netSalaryKes <= 0
    ) {
      res.status(400).json({ error: 'fullName, nationalId, phone, and positive finite netSalaryKes are required.' });
      return;
    }

  if ((b.payoutChannel !== undefined && !['MPESA','BANK'].includes(b.payoutChannel)) ||
      (b.payoutAccount !== undefined && (typeof b.payoutAccount !== 'string' || !b.payoutAccount.trim())) ||
      (b.payoutChannel === 'BANK' && !b.payoutAccount?.trim()) ||
      (b.periodLabel !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(b.periodLabel))) {
    return void res.status(400).json({error:'Choose a valid payout channel, account and monthly roster period.'});
  }
  const normalizedPhone = validateKenyanPhone(b.phone);
  if (!normalizedPhone) {
    res.status(400).json({ error: 'Invalid Kenyan phone number format (use +2547XXXXXXXX or 07XXXXXXXX).' });
    return;
  }

  const db = getDb();
  const duplicate = db
    .prepare(`SELECT id FROM sme_employees WHERE sme_id = ? AND national_id = ?`)
    .get(smeId, b.nationalId.trim());
  if (duplicate) {
    res.status(409).json({ error: `Duplicate National ID ${b.nationalId} already exists in this SME roster.` });
    return;
  }

  const now = nowNairobiISO();
  const today = todayNairobiISO();
  const periodLabel = b.periodLabel || today.slice(0, 7);
  const salaryCents = kesToCents(b.netSalaryKes);

  return runInTx(db, () => {
    const cnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM sme_employees WHERE sme_id = ?`).get(smeId) as { cnt: number }).cnt;
    const empId = newId('emp');
    const code = b.employeeCode || `EMP-${String(cnt + 1).padStart(3, '0')}`;

    db.prepare(
      `INSERT INTO sme_employees (
        id, sme_id, employee_code, full_name, national_id, phone,
        payout_channel, payout_account, bank_name, net_salary_cents,
        pre_approved_salary_advance, status, effective_period, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'ACTIVE', ?, ?)`
    ).run(
      empId,
      smeId,
      code,
      b.fullName.trim(),
      b.nationalId.trim(),
      normalizedPhone,
      b.payoutChannel || 'MPESA',
      b.payoutAccount?.trim() || normalizedPhone,
      b.bankName || null,
      salaryCents,
      periodLabel,
      now
    );

    // A single addition confirms this employee. Carry the previous monthly version
    // forward without changing its snapshots or implicitly approving other salary edits.
    const previous = db.prepare(`SELECT id FROM employee_roster_periods WHERE sme_id=? AND period_label=?
      AND status='CONFIRMED' ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(smeId,periodLabel);
    const prior = previous ? db.prepare(`SELECT employee_id,net_salary_cents,employee_status,
      (SELECT phone FROM ussd_roster_contacts WHERE snapshot_id=net_salary_snapshots.id) AS confirmed_phone FROM net_salary_snapshots
      WHERE roster_period_id=? AND sme_id=? ORDER BY rowid`).all(previous.id,smeId) : [];
    const members = [...prior,{employee_id:empId,net_salary_cents:salaryCents,employee_status:'ACTIVE',confirmed_phone:normalizedPhone}];
    const active = members.filter(member => member.employee_status === 'ACTIVE');
    const periodId = newId('rst');
    db.prepare(`INSERT INTO employee_roster_periods(id,sme_id,period_label,uploaded_by,approved_by,status,total_employees,
      new_count,inactive_count,total_net_salary_cents,created_at,confirmed_at) VALUES(?,?,?,?,?,'CONFIRMED',?,1,?,?,?,?)`)
      .run(periodId,smeId,periodLabel,req.auth!.userId,req.auth!.userId,members.length,
        members.length-active.length,active.reduce((total,member)=>total+Number(member.net_salary_cents),0),now,now);
    const insertSnapshot = db.prepare(`INSERT INTO net_salary_snapshots(id,sme_id,employee_id,roster_period_id,
      period_label,net_salary_cents,employee_status,effective_date,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`);
    for (const member of members) {
      const snapshotId=newId('snp');
      insertSnapshot.run(snapshotId,smeId,member.employee_id,periodId,periodLabel,member.net_salary_cents,
        member.employee_status,today,req.auth!.userId,now);
      // A copied monthly snapshot must never verify a profile edit.
      if (member.employee_status==='ACTIVE' && member.confirmed_phone)
        db.prepare('INSERT INTO ussd_roster_contacts(snapshot_id,phone) VALUES (?,?)').run(snapshotId,member.confirmed_phone);
    }

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ROSTER_EMPLOYEE_ADDED', 'SME_EMPLOYEE', ?, ?, 'Added employee to confirmed roster', ?)`
    ).run(
      newId('aud'),
      code,
      req.auth!.userId,
      req.auth!.role,
      req.auth!.portal,
      smeId,
      empId,
      JSON.stringify({ fullName: b.fullName.trim(), netSalaryCents: salaryCents, periodLabel, periodId }),
      now
    );

    res.status(201).json({ employee: db.prepare(`SELECT * FROM sme_employees WHERE id = ?`).get(empId) });
    });
  }
);

smeRouter.patch(
  '/roster/employees/:employeeId',
  requirePortal('SME', 'ADMIN'),
  requireSubmodule('payroll:rosters', 'registration:smes'),
  requireCapability('canEdit'),
  (req, res) => {
    if (
      req.auth!.portal === 'SME' &&
      !['PRIMARY_OWNER', 'PAYROLL_PREPARER', 'PAYROLL_APPROVER', 'DIRECTOR'].includes(req.auth!.role)
    ) {
      res.status(403).json({ error: `Role ${req.auth!.role} lacks authority to modify roster employees.` });
      return;
    }
    const smeId = resolveScopedSmeId(req, res, req.body.smeId);
    if (!smeId) return;

    const { status, netSalaryKes, payoutChannel, payoutAccount, bankName, reason } = req.body as {
      status: 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED' | 'FIRED' | 'LEFT';
      netSalaryKes?: number;
      payoutChannel?: 'MPESA' | 'BANK';
      payoutAccount?: string;
      bankName?: string;
      reason?: string;
    };
    const validStatuses = ['ACTIVE', 'SUSPENDED', 'DEACTIVATED', 'FIRED', 'LEFT'];
    if (!status || !validStatuses.includes(status)) {
      res.status(400).json({ error: `status must be one of: ${validStatuses.join(', ')}` });
      return;
    }
    if (
      netSalaryKes !== undefined &&
      (typeof netSalaryKes !== 'number' || !Number.isFinite(netSalaryKes) || netSalaryKes <= 0)
    ) {
      res.status(400).json({ error: 'netSalaryKes must be a positive finite number.' });
      return;
    }
  const db = getDb();
  if ((payoutChannel !== undefined && !['MPESA','BANK'].includes(payoutChannel)) ||
      (payoutAccount !== undefined && (typeof payoutAccount !== 'string' || !payoutAccount.trim())) ||
      (bankName !== undefined && typeof bankName !== 'string')) {
    return void res.status(400).json({error:'Enter a valid payout channel and account.'});
  }
  try {
    const updated = runInTx(db, () => {
    const empId = String(req.params.employeeId);
    const result = updateEmployeeStatusWithObligorProtection(db, {
      smeId,
      employeeId: empId,
      newStatus: status,
      newNetSalaryCents: netSalaryKes !== undefined ? kesToCents(netSalaryKes) : undefined,
      reason,
      actorUserId: req.auth!.userId,
    });
    if (payoutChannel !== undefined || payoutAccount !== undefined || bankName !== undefined) {
      db.prepare(
        `UPDATE sme_employees
         SET payout_channel = COALESCE(?, payout_channel),
             payout_account = COALESCE(?, payout_account),
             bank_name = CASE WHEN ?='MPESA' THEN NULL ELSE COALESCE(?, bank_name) END,
             updated_at = ?
         WHERE id = ? AND sme_id = ?`
      ).run(
        payoutChannel ?? null,
        payoutAccount !== undefined ? payoutAccount.trim() : null,
        payoutChannel ?? null,
        bankName !== undefined ? (bankName.trim() || null) : null,
        nowNairobiISO(),
        empId,
        smeId
      );
    }
    const employee = db.prepare(`SELECT * FROM sme_employees WHERE id = ? AND sme_id = ?`).get(empId, smeId);
    return { ...result, employee };
    });
    res.json(updated);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Update failed' });
  }
  }
);

/**
 * Bulk CSV Roster Upload & Validation + Immutable Monthly Snapshot Confirmation
 */
smeRouter.post(
  '/roster/confirm-period',
  requirePortal('SME', 'ADMIN'),
  requireSubmodule('payroll:rosters'),
  requireCapability('canEdit'),
  (req, res) => {
    if (
      req.auth!.portal === 'SME' &&
      !['PRIMARY_OWNER', 'PAYROLL_PREPARER', 'PAYROLL_APPROVER', 'DIRECTOR'].includes(req.auth!.role)
    ) {
      res.status(403).json({ error: `Role ${req.auth!.role} lacks authority to confirm roster periods.` });
      return;
    }
    const smeId = resolveScopedSmeId(req, res, req.body.smeId);
    if (!smeId) return;

    const { periodLabel, csvRows } = req.body as {
      periodLabel?: string;
      csvRows?: Array<{
        fullName: string;
        nationalId: string;
        phone: string;
        netSalaryKes: number;
        payoutChannel?: 'MPESA' | 'BANK';
        payoutAccount?: string;
        status?: 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED' | 'FIRED' | 'LEFT';
      }>;
    };

    const db = getDb();
    const now = nowNairobiISO();
    const today = todayNairobiISO();
    const period = periodLabel || today.slice(0, 7);
    const validRowStatuses = ['ACTIVE', 'SUSPENDED', 'DEACTIVATED', 'FIRED', 'LEFT'];

    if ((periodLabel !== undefined && (typeof periodLabel !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(periodLabel))) ||
        (csvRows !== undefined && !Array.isArray(csvRows))) {
      return void res.status(400).json({error:'Provide a monthly period (YYYY-MM) and an array of CSV rows.'});
    }
    // Validate CSV rows if supplied
    if (csvRows && csvRows.length > 0) {
      const seenIds = new Set<string>();
      for (const row of csvRows) {
        if (
          !row.fullName?.trim() ||
          !row.nationalId?.trim() ||
          !row.phone?.trim() ||
          typeof row.netSalaryKes !== 'number' ||
          !Number.isFinite(row.netSalaryKes) ||
          row.netSalaryKes <= 0
        ) {
          res.status(400).json({ error: `Invalid row for ${row.fullName || row.nationalId}: missing required fields or non-positive net salary.` });
          return;
        }
        if ((row.payoutChannel !== undefined && !['MPESA','BANK'].includes(row.payoutChannel)) ||
            (row.payoutChannel === 'BANK' && !row.payoutAccount?.trim())) {
          return void res.status(400).json({error:'Enter a valid payout channel and a bank account for bank payouts.'});
        }
        if (row.status !== undefined && !validRowStatuses.includes(row.status)) {
          res.status(400).json({ error: `Invalid status "${row.status}" for ${row.fullName}.` });
          return;
        }
        if (seenIds.has(row.nationalId.trim())) {
          res.status(400).json({ error: `Duplicate National ID in upload: ${row.nationalId}` });
          return;
        }
        seenIds.add(row.nationalId.trim());
        if (!validateKenyanPhone(row.phone)) {
          res.status(400).json({ error: `Invalid Kenyan phone for ${row.fullName}: ${row.phone}` });
          return;
        }
      }
    }

  return runInTx(db, () => {
    let newCount = 0;
    let amendedCount = 0;
    let inactiveCount = 0;

    const confirmedIds=new Set<string>();
    if (csvRows && csvRows.length > 0) {
      for (const row of csvRows) {
        confirmedIds.add(row.nationalId.trim());
        const phone = validateKenyanPhone(row.phone)!;
        const salCents = kesToCents(row.netSalaryKes);
        const existing = db
          .prepare(`SELECT * FROM sme_employees WHERE sme_id = ? AND national_id = ?`)
          .get(smeId, row.nationalId.trim());
        const channel = row.payoutChannel || (existing?.payout_channel as string | undefined) || 'MPESA';
        const account = row.payoutAccount?.trim() || (existing?.payout_account as string | undefined) || phone;
        const status = row.status || (existing?.status as typeof row.status) || 'ACTIVE';

        if (existing) {
          const changed = existing.net_salary_cents !== salCents || existing.status !== status ||
            existing.full_name !== row.fullName.trim() || existing.phone !== phone ||
            existing.payout_channel !== channel || existing.payout_account !== account;
          if (changed) {
            amendedCount++;
            updateEmployeeStatusWithObligorProtection(db,{smeId,employeeId:String(existing.id),newStatus:status,
              newNetSalaryCents:salCents,reason:'Confirmed roster '+period,actorUserId:req.auth!.userId});
          }
          db.prepare(
            `UPDATE sme_employees SET full_name = ?, phone = ?, net_salary_cents = ?, payout_channel = ?, payout_account = ?, status = ?, effective_period = ?, updated_at = ? WHERE id = ?`
          ).run(
            row.fullName.trim(),
            phone,
            salCents,
            channel,
            account,
            status,
            period,
            now,
            existing.id
          );
        } else {
          newCount++;
          db.prepare(
            `INSERT INTO sme_employees (id, sme_id, employee_code, full_name, national_id, phone, payout_channel, payout_account, net_salary_cents, pre_approved_salary_advance, status, effective_period, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
          ).run(
            newId('emp'),
            smeId,
            `EMP-${row.nationalId.slice(-4)}`,
            row.fullName.trim(),
            row.nationalId.trim(),
            phone,
            channel,
            account,
            salCents,
            status,
            period,
            now
          );
        }
      }
    }

    const allEmps = db.prepare(`SELECT * FROM sme_employees WHERE sme_id = ?`).all(smeId) as Array<{
      id: string;
      national_id: string;
      phone: string;
      net_salary_cents: number;
      status: string;
    }>;

    inactiveCount = allEmps.filter((e) => e.status !== 'ACTIVE').length;
    const totalNetCents = allEmps
      .filter((e) => e.status === 'ACTIVE')
      .reduce((s, e) => s + e.net_salary_cents, 0);

    const periodId = newId('rst');
    db.prepare(
      `INSERT INTO employee_roster_periods (
        id, sme_id, period_label, uploaded_by, approved_by, status,
        total_employees, new_count, amended_count, inactive_count, total_net_salary_cents, created_at, confirmed_at
      ) VALUES (?, ?, ?, ?, ?, 'CONFIRMED', ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      periodId,
      smeId,
      period,
      req.auth!.userId,
      req.auth!.userId,
      allEmps.length,
      newCount,
      amendedCount,
      inactiveCount,
      totalNetCents,
      now,
      now
    );

    const snapStmt = db.prepare(
      `INSERT INTO net_salary_snapshots (id, sme_id, employee_id, roster_period_id, period_label, net_salary_cents, employee_status, effective_date, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const recordContact=db.prepare('INSERT INTO ussd_roster_contacts(snapshot_id,phone) VALUES (?,?)');
    const priorContact=db.prepare(`SELECT c.phone FROM net_salary_snapshots n
      LEFT JOIN ussd_roster_contacts c ON c.snapshot_id=n.id
      JOIN employee_roster_periods r ON r.id=n.roster_period_id AND r.status='CONFIRMED'
      WHERE n.employee_id=? AND n.sme_id=? AND n.period_label=? ORDER BY n.created_at DESC,n.rowid DESC LIMIT 1`);
    for (const e of allEmps) {
      const snapshotId=newId('snp');
      // A partial CSV confirms only the employees named in it.
      const phone=confirmedIds.has(e.national_id) ? e.phone : priorContact.get(e.id,smeId,period)?.phone;
      snapStmt.run(snapshotId, smeId, e.id, periodId, period, e.net_salary_cents, e.status, today, req.auth!.userId, now);
      if (e.status==='ACTIVE' && phone) recordContact.run(snapshotId,phone);
    }

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ROSTER_PERIOD_CONFIRMED', 'ROSTER_PERIOD', ?, ?, ?, ?)`
    ).run(
      newId('aud'),
      period,
      req.auth!.userId,
      req.auth!.role,
      req.auth!.portal,
      smeId,
      periodId,
      JSON.stringify({ periodLabel: period, totalEmployees: allEmps.length, newCount, amendedCount, inactiveCount, totalNetCents }),
      `Confirmed employee roster period ${period}`,
      now
    );

    res.json({
      rosterPeriod: db.prepare(`SELECT * FROM employee_roster_periods WHERE id = ?`).get(periodId),
      summary: { totalEmployees: allEmps.length, newCount, amendedCount, inactiveCount, totalNetCents },
    });
    });
  }
);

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
        `SELECT d.*, f.facility_no, f.obligor_name, pb.batch_no, pb.period_label
         FROM facility_drawdowns d
         LEFT JOIN facilities f ON f.id = d.facility_id
         LEFT JOIN payroll_batches pb ON pb.id = d.payroll_batch_id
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
           (SELECT COALESCE(SUM(f.approved_limit_cents), 0) FROM facilities f WHERE f.obligor_id = s.id AND f.product_family = 'PAYROLL_FINANCING' AND f.status = 'ACTIVE') AS pf_limit_cents,
           (SELECT COALESCE(SUM(f.outstanding_principal_cents), 0) FROM facilities f WHERE f.obligor_id = s.id AND f.product_family = 'PAYROLL_FINANCING' AND f.status = 'ACTIVE') AS pf_outstanding_cents,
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
    res.json({
      batches: isSubmoduleAllowed(access, 'payroll:batches', 'operations:queues', 'operations:approvals') ? batches : [],
      drawdowns: isSubmoduleAllowed(access, 'payroll:maturity') ? drawdowns : [],
      employerProfiles: showRosters ? employerProfiles : [],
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
  res.json(details);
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
      lines: Array<{ employeeId: string; netSalaryKes: number; payoutChannel?: 'MPESA' | 'BANK'; payoutAccount?: string }>;
    };
    if (typeof facilityId !== 'string' || !facilityId.trim() || (periodLabel !== undefined && (typeof periodLabel !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(periodLabel)))) {
      return void res.status(400).json({error:'Select a payroll facility and a valid monthly period (YYYY-MM).'});
    }
    if (!Array.isArray(lines) || !lines.length || lines.some((l) => !l || typeof l.employeeId !== 'string' || !l.employeeId || typeof l.netSalaryKes !== 'number' || !Number.isFinite(l.netSalaryKes) || !Number.isSafeInteger(kesToCents(l.netSalaryKes)) || kesToCents(l.netSalaryKes) < 1)) {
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
        payoutAccount: l.payoutAccount,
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
    });
    res.json(result);
  } catch (err: unknown) {
    const status = (err as Error & { statusCode?: number }).statusCode || 400;
    res.status(status).json({ error: err instanceof Error ? err.message : 'Approval failed' });
  }
});

smeRouter.post(
  '/payroll-batches/:batchId/release',
  requirePortal('ADMIN'),
  (req, res, next) => req.body?.exceptionRetry === true
    ? requireSubmodule('operations:exceptions')(req, res, next)
    : requireSubmodule('payroll:batches', 'operations:approvals', 'operations:queues')(req, res, next),
  requireCapability('canApprove'),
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
      !facilityId ||
      !['BANK_TRANSFER', 'MPESA', 'CHEQUE'].includes(channel) ||
      !externalRef?.trim() ||
      typeof amountKes !== 'number' ||
      !Number.isFinite(amountKes) ||
      amountKes <= 0
    ) {
      res.status(400).json({ error: 'facilityId, valid channel, externalRef, and positive finite amountKes are required.' });
      return;
    }

    const db = getDb();
    const fac = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(facilityId) as
      | {
          id: string;
          facility_no: string;
          obligor_type: string;
          obligor_id: string;
          obligor_name: string;
          product_family: string;
          outstanding_principal_cents: number;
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
    if (req.auth!.portal === 'CLIENT' && (fac.obligor_type !== 'INDIVIDUAL' || fac.obligor_id !== req.auth!.individualId)) {
      res.status(403).json({ error: 'Cannot record repayment on another borrower facility.' });
      return;
    }
    if (fac.status === 'WRITTEN_OFF' || fac.status === 'SETTLED') {
      res.status(400).json({ error: `Cannot record repayment on a ${fac.status} facility.` });
      return;
    }

    const amountCents = kesToCents(amountKes);
    const isCheque = channel === 'CHEQUE';
    if (amountCents > fac.outstanding_principal_cents) {
      res.status(400).json({
        error: `Repayment amount exceeds outstanding facility principal of KES ${Math.round(fac.outstanding_principal_cents / 100).toLocaleString()}.`,
      });
      return;
    }
    {
      const error = drawdownPaymentError(db, fac.id, drawdownId, amountCents);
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
    const clearingStatus = isCheque ? 'PENDING_CLEARING' : 'CLEARED';

    return runInTx(db, () => {
      if (db.prepare('SELECT 1 FROM payment_receipts WHERE channel = ? AND UPPER(TRIM(external_ref)) = UPPER(?)').get(channel, externalRef.trim())) {
        return void res.status(409).json({ error: 'This payment reference is already recorded for the selected channel.' });
      }
      const statement = isCheque ? undefined : facilityStatement(db,fac.id,'INBOUND',channel,externalRef.trim(),amountCents,vDate);
      if (!isCheque && !statement) return void res.status(409).json({error:'Import one unmatched inbound statement with this reference, borrower, channel, value date and amount in Main Payments.'});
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
        const nextOut = Math.max(0, fac.outstanding_principal_cents - amountCents);
        db.prepare(
          `UPDATE facilities SET outstanding_principal_cents = ?, status = CASE WHEN ? = 0 AND accrued_interest_fees_cents = 0 THEN 'SETTLED' ELSE status END WHERE id = ?`
        ).run(nextOut, nextOut, fac.id);

        if (drawdownId) {
          applyDrawdownPayment(db, fac.id, drawdownId, amountCents);
        }

        const recAcct =
          fac.product_family === 'PAYROLL_FINANCING'
            ? '1220'
            : fac.product_family === 'DIGITAL_INFRASTRUCTURE'
            ? '1240'
            : fac.obligor_type === 'INDIVIDUAL'
            ? '1250'
            : '1230';

        postJournal(db, {
          sourceModule: 'PAYMENTS',
          sourceEventId: rcpId,
          description: `Cleared ${channel} repayment ${rcpNo} for ${fac.facility_no}`,
          postedBy: req.auth!.userId,
          postingDate: vDate,
          lines: [
            { accountCode: channel === 'MPESA' ? '1020' : '1010', debitCents: amountCents, subledgerRef: externalRef.trim(), memo: `${channel} receipt` },
            { accountCode: recAcct, creditCents: amountCents, subledgerRef: `FAC:${fac.id}`, memo: 'Facility principal repayment allocated' },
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
  requirePortal('SME', 'ADMIN'),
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
    !advanceIds.every((id) => typeof id === 'string' && id.trim().length > 0)
  ) {
    res.status(400).json({ error: 'advanceIds must be a non-empty array of advance IDs.' });
    return;
  }

  const trimmedRef = typeof externalRef === 'string' ? externalRef.trim() : '';
  if (!trimmedRef) {
    res.status(400).json({ error: 'externalRef is required.' });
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
smeRouter.post('/support-cases/:caseId/reply', requirePortal('SME', 'ADMIN'), requireSubmodule('support:cases'), requireCapability('canEdit'), (req, res) => {
  if (!req.auth!.access.capabilities.canEdit) return void res.status(403).json({error:'Your role cannot reply to support cases.'});
  const smeId = resolveScopedSmeId(req, res, req.body?.smeId as string | undefined);
  if (!smeId) return;

  const caseId = String(req.params.caseId);
  const { body } = req.body as { body?: string };
  const trimmedBody = typeof body === 'string' ? body.trim() : '';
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
