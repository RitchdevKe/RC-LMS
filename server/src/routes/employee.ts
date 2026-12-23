import {payrollEmployees,salaryDestination} from '../domain/payrollDestinations.js';
import {salaryStatement} from '../domain/salaryStatement.js';
import {statement as loanStatement} from '../domain/loanStatement.js';
import { welcomeScreen, services, reviewMenu, submitReview, type Caller, type MenuReply } from '../domain/ussdServices.js';
import { qaAdvanceStatements } from '../domain/qaAdvanceStatements.js';
import { initiateB2cDisbursement, resolveB2cConfig } from '../domain/mpesaDaraja.js';
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { requireAuth, requirePortal, requireSubmodule } from '../middleware/auth.js';
import { checkSalaryAdvanceEligibility, requestSalaryAdvance } from '../domain/salaryAdvance.js';
import { ADVANCE_REMAINING_CENTS_SQL, ADVANCE_REMITTANCE_EVIDENCE_SQL } from '../domain/payrollEngine.js';
import { formatKes, kesToCents, nowNairobiISO } from '../domain/money.js';

export const employeeRouter = Router();
employeeRouter.use(requireAuth, requirePortal('EMPLOYEE', 'ADMIN'), requireSubmodule('loans:salary-advance'));

employeeRouter.use((req, res, next) => {
  const actor = req.auth!;
  if (actor.portal === 'EMPLOYEE' && (!actor.employeeId || !actor.smeId ||
      !getDb().prepare('SELECT 1 FROM staff_employee_profiles WHERE id=? AND sme_id=?').get(actor.employeeId, actor.smeId))) {
    res.status(403).json({error:'Ask Payroll to confirm your employee and employer link.'});
    return;
  }
  // Use a unique approved roster match for this request only. Never reassign the login or payout account.
  if(actor.portal==='EMPLOYEE' && !actor.profileUserId && !actor.isPreview){
    const rows=getDb().prepare(`SELECT DISTINCT e.id FROM verified_staff_contacts c
      JOIN internal_staff i ON i.id=c.staff_id AND i.status IN ('ACTIVE','ONBOARDING')
      JOIN sme_employees e ON e.sme_id=c.sme_id AND e.phone=c.phone AND e.national_id=i.national_id
        AND lower(trim(e.full_name))=lower(trim(i.full_name)) AND e.status='ACTIVE'
      JOIN net_salary_snapshots n ON n.employee_id=e.id AND n.sme_id=e.sme_id
      WHERE c.user_id=? AND c.staff_id=? AND c.sme_id=? AND n.period_label=?
        AND n.id IN (SELECT id FROM approved_salary_sources)
        AND NOT EXISTS (SELECT 1 FROM users u WHERE u.employee_id=e.id AND u.portal='EMPLOYEE')`)
      .all(actor.userId,actor.employeeId!,actor.smeId!,nowNairobiISO().slice(0,7));
    if(rows.length===1) actor.employeeId=String(rows[0].id);
  }
  next();
});

employeeRouter.get('/salary-statement',(req,res)=>{
  const actor=req.auth!;
  if(actor.portal!=='EMPLOYEE'||!actor.employeeId||!actor.smeId)return void res.sendStatus(403);
  const report=salaryStatement(getDb(),actor.smeId,actor.employeeId);
  if(!report)return void res.status(404).json({error:'You have no paid salary advances yet.'});
  res.set('Cache-Control','no-store').json(report);
});

employeeRouter.get('/advances/:id/statement',(req,res)=>{
  const actor=req.auth!,db=getDb(),id=String(req.params.id);
  const row=db.prepare('SELECT employee_id,sme_id FROM salary_advances WHERE id=?').get(id);
  if(!row||(actor.portal!=='ADMIN'&&(actor.employeeId!==row.employee_id||actor.smeId!==row.sme_id)))return void res.sendStatus(404);
  res.json({statement:loanStatement(db,id,true)});
});

function matchesRosterIdentity(employeeId: string, nationalId: unknown, db = getDb()): boolean {
  return typeof nationalId === 'string' && /^\d{1,20}$/.test(nationalId) &&
    Boolean(db.prepare('SELECT id FROM staff_employee_profiles WHERE id=? AND national_id=?').get(employeeId, nationalId));
}

function parseOverrideDay(raw: unknown): number | undefined {
  if (process.env.ENABLE_EMPLOYEE_WINDOW_SIMULATOR !== 'true') return undefined;
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 31) return undefined;
  return num;
}

/**
 * Employee Portal Home (Section 6.3):
 * Strictly scoped to Employee Salary Advance ONLY.
 * NEVER returns the employer's Payroll Financing facility, limit, utilisation, pricing, or drawdowns.
 */
employeeRouter.get('/me', (req, res) => {
  const employeeId =
    req.auth!.portal === 'ADMIN'
      ? String(req.query.employeeId || '')
      : req.auth!.employeeId;

  if (!employeeId) {
    res.status(403).json({ error: 'No employee beneficiary profile linked to this account.' });
    return;
  }

  const overrideDay = parseOverrideDay(req.query.dayOfMonth);
  const db = getDb();
  try {
    const eligibility = checkSalaryAdvanceEligibility(db, employeeId, overrideDay);
    const history = db
      .prepare(
        `SELECT (SELECT account_no FROM salary_loan_accounts WHERE advance_id=a.id) account_no,a.id, a.advance_no, a.employee_id, a.sme_id, a.snapshot_id, a.settled_via_batch_id,
                a.settlement_ref, a.net_salary_snapshot_cents, a.one_third_limit_cents,
                a.requested_amount_cents, a.processing_fee_cents, a.net_payout_cents, a.channel,
                a.payout_destination, a.auto_approved, a.approval_reason, a.status, a.provider_ref,
                a.requested_at, a.settled_at, s.period_label AS salary_period, rp.id AS confirmed_roster_id,
                ${ADVANCE_REMAINING_CENTS_SQL} AS remaining_recovery_cents,
                ${ADVANCE_REMITTANCE_EVIDENCE_SQL},
                b.batch_no AS recovery_batch_no, bj.journal_no AS payroll_netting_journal_no,
                j.journal_no AS disbursement_journal_no, j.id AS disbursement_journal_id,
                j.posting_date AS disbursement_posting_date, j.status AS disbursement_journal_status,
                (SELECT CASE WHEN COUNT(*)=1 THEN MIN(r.statement_ref) END
                 FROM reconciliation_entries r JOIN payment_instructions p ON p.id=r.matched_entity_id
                 WHERE p.source_type='SALARY_ADVANCE' AND p.source_id=a.id AND p.direction='OUTBOUND'
                   AND r.direction='OUTBOUND' AND r.match_status='MATCHED'
                   AND r.matched_entity_type='PAYMENT_INSTRUCTION') AS outbound_statement_ref
         FROM salary_advances a
         LEFT JOIN net_salary_snapshots s ON s.id=a.snapshot_id AND s.employee_id=a.employee_id AND s.sme_id=a.sme_id
         LEFT JOIN employee_roster_periods rp ON rp.id=s.roster_period_id AND rp.sme_id=s.sme_id
              AND rp.period_label=s.period_label AND rp.status='CONFIRMED'
         LEFT JOIN payroll_batches b ON b.id=a.settled_via_batch_id AND b.sme_id=a.sme_id
              AND EXISTS (SELECT 1 FROM payroll_lines pl JOIN json_each(pl.linked_advance_ids) linked ON linked.value=a.id
                          WHERE pl.batch_id=b.id AND pl.employee_id=a.employee_id AND pl.payout_status='PAID')
         LEFT JOIN journals bj ON bj.id=(SELECT CASE WHEN COUNT(*)=1 THEN MIN(jb.id) END FROM journals jb
              WHERE jb.source_event_id=b.id AND jb.source_module='PAYROLL_FINANCING' AND EXISTS
              (SELECT 1 FROM journal_lines jl WHERE jl.journal_id=jb.id AND jl.account_code='1210' AND jl.credit_cents>0))
         LEFT JOIN journals j ON j.id=(SELECT CASE WHEN COUNT(*)=1 THEN MIN(id) END FROM journals
                                      WHERE source_module='SALARY_ADVANCE' AND (source_event_id=a.id OR
                                        (source_event_id='DISB_SA_SEED_1' AND a.id='sa_seed_1' AND a.advance_no='SA-000001'
                                         AND EXISTS (SELECT 1 FROM journal_lines l WHERE l.journal_id=journals.id
                                           AND l.account_code='1210' AND l.debit_cents=a.requested_amount_cents
                                           AND l.subledger_ref='SME:'||a.sme_id||'|EMP:'||a.employee_id))))
         WHERE a.employee_id = ? AND EXISTS (SELECT 1 FROM sme_employees owner WHERE owner.id=a.employee_id AND owner.sme_id=a.sme_id)
         ORDER BY a.requested_at DESC, a.rowid DESC`
      )
      .all(employeeId);

    const employeeProfile = db
      .prepare(
        `SELECT id, employee_code, full_name, national_id, phone, payout_channel, payout_account, bank_name, net_salary_cents, status, effective_period, updated_at
         FROM staff_employee_profiles WHERE id = ?`
      )
      .get(employeeId);
    const salary=db.prepare('SELECT * FROM '+payrollEmployees+' WHERE id=?').get(employeeId);
    if(employeeProfile&&salary)Object.assign(employeeProfile,{salaryDestination:salaryDestination(salary)});

    const snapshots = db
      .prepare(
        `SELECT ns.id, ns.employee_id, ns.sme_id, ns.period_label, ns.net_salary_cents, ns.employee_status,
                ns.effective_date, ns.created_at, rp.id AS roster_period_id, rp.confirmed_at, rp.approved_by
         FROM net_salary_snapshots ns
         JOIN sme_employees e ON e.id=ns.employee_id AND e.sme_id=ns.sme_id
         JOIN employee_roster_periods rp ON rp.id=ns.roster_period_id AND rp.sme_id=ns.sme_id
           AND rp.period_label=ns.period_label AND rp.status='CONFIRMED'
         WHERE ns.employee_id=? ORDER BY ns.period_label DESC, ns.created_at DESC, ns.rowid DESC`
      )
      .all(employeeId);

    const supportCases = db
      .prepare(
        `SELECT * FROM support_cases WHERE portal = 'EMPLOYEE' AND (requester_id = ? OR requester_id = ?) ORDER BY created_at DESC`
      )
      .all(employeeId, req.auth!.userId);

    const signIns = req.auth!.portal === 'EMPLOYEE' ? db.prepare(
      `SELECT l.id, l.action, l.status, l.device, l.created_at, a.id AS audit_id
       FROM login_activity_logs l
       LEFT JOIN audit_events a ON a.correlation_id=l.id AND a.action='USER_LOGIN'
         AND a.actor_user_id=l.user_id AND a.entity_id=l.user_id AND a.portal=l.portal
       WHERE l.user_id=? AND l.portal='EMPLOYEE'
       ORDER BY l.created_at DESC,l.rowid DESC LIMIT 10`
    ).all(req.auth!.userId) : [];
    res.set('Cache-Control', 'private, no-store');
    res.json({ qaStatements:req.auth!.portal === 'EMPLOYEE' ? qaAdvanceStatements(db,req.auth!.profileUserId || req.auth!.userId) : [], signIns, windowSimulatorEnabled: process.env.ENABLE_EMPLOYEE_WINDOW_SIMULATOR === 'true' && process.env.NODE_ENV !== 'production' && db.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get()?.file === '', eligibility, history, employeeProfile, snapshots, supportCases });
  } catch (err: unknown) {
    res.status(404).json({ error: err instanceof Error ? err.message : 'Employee not found' });
  }
});

// Only the employee can request an advance or use the menu: MKASH staff never act on their behalf.
function employeeOnly(req: any, res: any) {
  if (req.auth!.portal === 'EMPLOYEE') return true;
  res.status(403).json({ error: 'Only the employee can request an advance from their own Staff login.' });
  return false;
}

employeeRouter.post('/salary-advance/request', (req, res) => {
  if (!employeeOnly(req, res)) return;
  const employeeId = req.auth!.employeeId;

  if (!employeeId) {
    res.status(403).json({ error: 'Employee identity required' });
    return;
  }

  const { amountKes, channel, overrideDayOfMonth, idempotencyKey } = req.body as {
    amountKes: number;
    channel?: 'EMPLOYEE_PORTAL' | 'USSD';
    overrideDayOfMonth?: number;
    idempotencyKey?: string;
  };

  if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.length > 100)) {
    res.status(400).json({ error: 'Invalid request reference.' });
    return;
  }
  if (!matchesRosterIdentity(employeeId, req.body.nationalId)) {
    res.status(403).json({error:'Unable to verify your identity.'});
    return;
  }
  if (channel !== undefined && channel !== 'EMPLOYEE_PORTAL') {
    res.status(400).json({error:'Use the USSD menu to request an advance through USSD.'});
    return;
  }
  if (typeof amountKes !== 'number' || !Number.isFinite(amountKes) || amountKes <= 0 || kesToCents(amountKes) / 100 !== amountKes) {
    res.status(400).json({ error: 'Enter a positive amount in KES with up to two decimal places.' });
    return;
  }

  const parsedOverrideDay = parseOverrideDay(overrideDayOfMonth);
  const db = getDb();
  try {
    const advance = requestSalaryAdvance(db, {
      employeeId,
      requestedAmountCents: kesToCents(amountKes),
      channel: 'EMPLOYEE_PORTAL',
      actorUserId: req.auth!.userId,
      overrideDayOfMonth: parsedOverrideDay,
      idempotencyKey,
      quote: req.body.quote,
    });
    res.status(201).json({
      advance,
      eligibility: checkSalaryAdvanceEligibility(db, employeeId, parsedOverrideDay),
    });
  } catch (err: unknown) {
    const status = (err as Error & { statusCode?: number }).statusCode || 400;
    res.status(status).json({ error: err instanceof Error ? err.message : 'Salary advance failed' });
  }
});

/**
 * Interactive USSD *658*3# Gateway Simulation (Section 6.3 & 10)
 */
employeeRouter.post('/ussd', (req, res) => {
  if (!employeeOnly(req, res)) return;
  const employeeId = req.auth!.employeeId;

  if (!employeeId) {
    res.status(403).json({ error: 'No employee beneficiary profile linked to this account.' });
    return;
  }

  const { inputSequence, overrideDayOfMonth, quoteId, nationalId, sessionId } = req.body as {
    sessionId?: string;
    nationalId?: string;
    quoteId?: string;
    inputSequence: string; // e.g., "" | "1" | "2" | "1*15000" | "1*15000*1"
    overrideDayOfMonth?: number;
  };
  const text = (v: unknown, max: number) => v === undefined || v === null || (typeof v === 'string' && v.length <= max);
  const cancelling = req.body?.cancelSession === true && inputSequence === undefined;
  if ((!cancelling && (typeof inputSequence !== 'string' || inputSequence.length > 120 || !/^[0-9*#]*$/.test(inputSequence)))
      || !text(nationalId, 20) || !text(quoteId, 80) || !text(sessionId, 80)) {
    res.status(400).json({ error: 'Invalid menu input.' });
    return;
  }
  const parsedOverrideDay = parseOverrideDay(overrideDayOfMonth);

  const {status = 200, ...reply} = advanceMenu(employeeId, req.auth!.userId, {
    inputSequence, nationalId, sessionId, quoteId, parsedOverrideDay, cancelSession: req.body.cancelSession
  });
  res.status(status).json(reply);
});

export function advanceMenu(employeeId: string, userId: string, {
  inputSequence, nationalId, sessionId, quoteId, parsedOverrideDay, cancelSession, handsetSession
}: {
  inputSequence: string; nationalId?: string; sessionId?: string; quoteId?: string;
  parsedOverrideDay?: number; cancelSession?: boolean; handsetSession?:string;
}, db = getDb(), compact = false, reviewCaller?:Caller): MenuReply {
  if (cancelSession === true) {
    if (typeof sessionId === 'string') db.prepare('DELETE FROM ussd_identity_sessions WHERE id=? AND user_id=? AND employee_id=?').run(sessionId, userId, employeeId);
    return {type:'END', screen:'Session cancelled.'};
  }
  if (inputSequence === '' && nationalId === undefined && !sessionId) {
    return welcomeScreen();
  }
  let verifiedSession: string;
  if (compact && reviewCaller?.user.startsWith('ROSTER:') && reviewCaller.owner===employeeId) {
    // The gateway revalidates the ordered session, phone and approved source on each step.
    // A roster-only caller has no web account to attach a Staff session to.
    if (!sessionId && (!nationalId || !matchesRosterIdentity(employeeId,nationalId,db)))
      return {type:'END',screen:'Unable to verify your identity. Please dial again.'};
    verifiedSession=sessionId || randomUUID();
  } else if (inputSequence === '' && nationalId !== undefined) {
    if (!matchesRosterIdentity(employeeId, nationalId, db)) {
      return { type: 'END', screen: 'Unable to verify your identity. Please dial again.' };
    }
    if (db.prepare('SELECT 1 FROM staff_employee_profiles WHERE id=? AND internal_profile=1').get(employeeId)) {
      const eligibility=checkSalaryAdvanceEligibility(db,employeeId);
      return {type:'END',screen:eligibility.reasons[0]+' Call MKASH on 0722 592 592.'};
    }
    verifiedSession = randomUUID();
    db.prepare('DELETE FROM ussd_identity_sessions WHERE expires_at <= ?').run(Date.now());
    db.prepare('INSERT INTO ussd_identity_sessions(id,user_id,employee_id,expires_at) VALUES (?,?,?,?)')
      .run(verifiedSession, userId, employeeId, Date.now() + 300000);
  } else {
    const session = typeof sessionId === 'string' && db.prepare(
      'SELECT id FROM ussd_identity_sessions WHERE id=? AND employee_id=? AND user_id=? AND expires_at>?'
    ).get(sessionId, employeeId, userId, Date.now());
    if (!session) {
      return { type: 'END', screen: 'Please dial again and verify your National ID.' };
    }
    verifiedSession = String(session.id);
  }
  if (typeof inputSequence!=='string' || inputSequence.length>40) return {type:'END',screen:'Invalid menu selection.'};
  const employee=db.prepare("SELECT full_name,sme_id FROM sme_employees WHERE id=? AND status='ACTIVE'").get(employeeId);
  if (!employee) return {type:'END',screen:'Unable to verify your identity. Please dial again.'};
  if (!inputSequence) return services(String(employee.full_name),verifiedSession,compact);
  if (inputSequence==='0') return {type:'END',screen:'Thank you for using MKASH.'};
  if (/^[23](?:\*|$)/.test(inputSequence)) {
    const user=db.prepare("SELECT role FROM users WHERE id=? AND status='ACTIVE'").get(userId);
    if (!user && !reviewCaller) return {type:'END',screen:'Please sign in again.'};
    return reviewMenu(db,reviewCaller ?? {user:userId,role:String(user?.role),portal:'EMPLOYEE',owner:employeeId,
      name:String(employee.full_name),source:employeeId,sme:String(employee.sme_id)},
      verifiedSession,inputSequence,quoteId,compact?'USSD':'STAFF_PORTAL');
  }
  if (inputSequence!=='1' && !inputSequence.startsWith('1*')) return {type:'END',screen:'Invalid menu selection.'};
  inputSequence=inputSequence.slice(2);
  let elig;
  try {
    elig = checkSalaryAdvanceEligibility(db, employeeId, parsedOverrideDay,compact&&!!handsetSession);
  } catch (err: unknown) {
    return {type:'END',status:404,screen:err instanceof Error ? err.message : 'Employee not found'};
  }
  const parts = inputSequence ? inputSequence.split('*') : [];
  if (parts.some(p => !p) || parts.length > 3 || (parts[0] !== '1' && parts.length > 1)) {
    return { type: 'END', screen: 'Invalid menu selection.' };
  }

  if (parts.length === 0) {
    return {
      type: 'CON',
      sessionId: verifiedSession,
      screen: `Welcome ${elig.employeeName.trim().replace(/\s+/g,' ').slice(0,22)}\nEmployer: ${elig.smeName.replace(/\s+/g,' ').slice(0,22)}\nAvailable limit: ${formatKes(elig.availableLimitCents)}\n1. Request Salary Advance\n2. View Loan Status\n3. Exit`,
    };
  }

  if (parts[0] === '0' || parts[0] === '3') {
    return { type: 'END', screen: 'Thank you for using MKASH Salary Advance.' };
  }

  if (parts[0] === '2') {
    const latest = db
      .prepare(`SELECT advance_no, requested_amount_cents, status, requested_at, rowid AS seq FROM salary_advances WHERE employee_id = ?
        UNION ALL
        SELECT c.case_no, json_extract(a.after_json,'$.amountCents'), 'IN REVIEW', c.created_at, c.rowid
        FROM support_cases c JOIN audit_events a ON a.entity_id=c.id AND a.action='SUPPORT_CASE_CREATED'
        WHERE c.portal='EMPLOYEE' AND c.requester_id=? AND c.status IN ('OPEN','IN_PROGRESS','ESCALATED')
          AND c.case_no LIKE 'CASE-USSD-%' AND json_extract(a.after_json,'$.option')=1
        ORDER BY requested_at DESC,seq DESC LIMIT 2`)
      .all(employeeId,employeeId) as Array<{ advance_no: string; requested_amount_cents: number; status: string }>;
    const summary =
      latest.length > 0
        ? latest.map((a) => `${a.advance_no}: ${formatKes(a.requested_amount_cents)} (${a.status})`).join('\n')
        : 'No advances recorded yet.';
    return {
      type: 'END',
      screen: compact ? `Recent Advances:\n${summary}` : `Recent Advances:\n${summary}\nNote: Employer is repayment obligor.`,
    };
  }

  if (parts[0] === '1') {
    const reqCents = /^[1-9][0-9]{3,8}$/.test(parts[1] || '') ? Number(parts[1])*100 : 0;
    const quote = parts.length === 3 && typeof quoteId === 'string'
      ? db.prepare('SELECT * FROM ussd_advance_quotes WHERE id=? AND employee_id=?').get(quoteId, employeeId)
      : undefined;
    if (parts.length === 3) {
      if (!quote || !reqCents || quote.amount_cents !== reqCents) {
        return {type:'END', screen:'Please dial again to review the amount and fee.'};
      }
      if (parts[2] === '1' && quote.advance_id) {
        const existing = db.prepare('SELECT advance_no, status FROM salary_advances WHERE id=?').get(quote.advance_id);
        return {type:'END', screen:`Request already received: ${existing?.advance_no} (${existing?.status}).`};
      }
      if (parts[2] !== '1') {
        db.prepare('DELETE FROM ussd_advance_quotes WHERE id=? AND advance_id IS NULL').run(quote.id);
        return {type:'END', screen:parts[2] === '2' ? 'Salary Advance request cancelled.' : 'Invalid confirmation option. Session ended.'};
      }
      if (Number(quote.expires_at) <= Date.now() || quote.fee_bps !== elig.feeBps || quote.snapshot_id !== elig.snapshotId) {
        return {type:'END', screen:'The quote has expired or changed. Dial again for a new quote.'};
      }
    }
    if (!elig.eligible) {
      const reason=!elig.employerActive?'Your employer is not enrolled in salary advances. Contact HR.':
        !elig.feeBps?'Employer rate missing. Ask MKASH to approve the salary advance fee.':
        !elig.withinWindow?'Salary advances are available from the 15th to the 20th.':elig.reasons[0];
      return {type:'END',screen:'Unavailable: '+reason};
    }
    if(elig.permitUser) {
      const config=resolveB2cConfig(db);
      if(!compact||!handsetSession||reviewCaller?.source!==elig.snapshotId||
         process.env.MKASH_USSD_B2C_PERMITS!=='true'||config.env!=='production'||!config.isB2cLiveConfigured||
         !db.prepare('SELECT 1 FROM ussd_permitted_sources WHERE id=? AND shortcode=?').get(elig.snapshotId,config.b2cShortcode))
        return {type:'END',screen:'Mobile payouts are unavailable. Call 0722 592 592.'};
    }
    if (parts.length===1) {
      const max=elig.tierCents.at(-1)!;
      const instructions=elig.permitUser?'Enter KES '+elig.tierCents.map(n=>n/100).join(' or '):'Enter KES '+(elig.tierCents[0]/100)+' to '+(max/100)+' in steps of 1000.';
      return {type:'CON',screen:['Available limit: '+formatKes(elig.availableLimitCents),instructions,'0. Exit'].join('\n')};
    }
    if (parts[1]==='0') return {type:'END',screen:'Thank you for using MKASH.'};
    if (!elig.tierCents.includes(reqCents)) {
      return {type:'END',screen:'Use KES 1,000 steps within your available limit. Please dial again.'};
    }
    const feeCents = Math.round((reqCents * elig.feeBps) / 10000);
    const netPayoutCents = reqCents - feeCents;

    if (elig.payoutChannel==='MPESA' && (netPayoutCents%100!==0 || netPayoutCents<1000)) {
      return {type:'END',screen:'M-Pesa requires a whole-shilling net payout of at least KES 10. Dial again with a different amount.'};
    }
    if (parts.length === 2) {
      const id = newId('ussdq');
      db.prepare('DELETE FROM ussd_advance_quotes WHERE advance_id IS NULL AND expires_at <= ?').run(Date.now());
      db.prepare('INSERT INTO ussd_advance_quotes(id, employee_id, snapshot_id, amount_cents, fee_bps, expires_at) VALUES (?,?,?,?,?,?)')
        .run(id, employeeId, elig.snapshotId, reqCents, elig.feeBps, Date.now()+300000);
      return {quoteId:id,
        type: 'CON',
        screen: `Requested: ${formatKes(reqCents)}\nProcessing fee: ${formatKes(feeCents)}\nNet amount: ${formatKes(netPayoutCents)}\nTotal repayment: ${formatKes(reqCents)}\n1. Confirm${elig.permitUser?' M-Pesa payout':reviewCaller?' for review':''}\n2. Cancel`,
      };
    }

    if (parts[2] === '1' && quote) {
      if(elig.permitUser && handsetSession && reviewCaller && compact){
        const actor=elig.permitUser,requestId=randomUUID();
        const phone=db.prepare("SELECT payout_account FROM sme_employees WHERE id=? AND payout_account=phone").get(employeeId)?.payout_account;
        if(!phone)return {type:'END',screen:'Payout phone changed. Contact HR.'};
        // Reserve the amount before the first network await. Repeated gateway
        // confirmations can never create a second loan or resend an uncertain debit.
        const advance=runInTx(db,()=>{
          const row=requestSalaryAdvance(db,{employeeId,requestedAmountCents:reqCents,channel:'USSD',actorUserId:actor,
            idempotencyKey:'ussd:'+String(quote.id),handsetQuoteId:String(quote.id),
            quote:{snapshotId:String(quote.snapshot_id),feeBps:elig.feeBps,payoutDestination:'MPESA:'+phone}})!;
          db.prepare('UPDATE ussd_advance_quotes SET advance_id=? WHERE id=?').run(row.id,quote.id);
          db.prepare('INSERT INTO ussd_salary_dispatches(advance_id,snapshot_id,session_hash,quote_id,request_id) VALUES(?,?,?,?,?)')
            .run(row.id,quote.snapshot_id,handsetSession,quote.id,requestId);
          return row;
        });
        void initiateB2cDisbursement(db,{phone:String(phone),amountKes:netPayoutCents/100,recipientName:elig.employeeName,
          commandId:'BusinessPayment',sourceType:'SALARY_ADVANCE',sourceId:String(advance.id),requestId,
          remarks:'MKASH salary advance '+advance.advance_no,occasion:'Salary advance',actorUserId:actor,actorRole:reviewCaller.role
        }).catch(()=>{
          // No automatic retry. The instruction remains available for reconciliation.
          console.error('USSD B2C needs operator review',advance.id);
        });
        return {type:'END',screen:'Request '+advance.advance_no+' received. M-Pesa payout '+formatKes(netPayoutCents)+' pending. Check loan status before requesting again.'};
      }
      if (reviewCaller) {
        if (reqCents>elig.maximumRequestCents || reqCents<elig.minimumRequestCents || !elig.snapshotId)
          return {type:'END',screen:'Limit changed. Dial again.'};
        return submitReview(db,reviewCaller,verifiedSession,1,reqCents,'USSD',{feeBps:elig.feeBps,snapshotId:elig.snapshotId});
      }
      try {
        const adv = runInTx(db, () => {
          const current = db.prepare('SELECT * FROM ussd_advance_quotes WHERE id=? AND employee_id=?').get(quote.id, employeeId);
          if (!current || Number(current.expires_at) <= Date.now()) {
            throw new Error('Quote expired or cancelled. Dial again.');
          }
          const terms = checkSalaryAdvanceEligibility(db, employeeId, parsedOverrideDay);
          if (current.fee_bps !== terms.feeBps || current.snapshot_id !== terms.snapshotId) {
            throw new Error('Salary or fee changed. Dial again to review the new quote.');
          }
          const advance = requestSalaryAdvance(db, {
            employeeId,
            requestedAmountCents: reqCents,
            channel: 'USSD',
            idempotencyKey: String(current.id),
            actorUserId: userId,
            overrideDayOfMonth: parsedOverrideDay,
          }) as { id: string; advance_no: string; net_payout_cents: number };
          db.prepare('UPDATE ussd_advance_quotes SET advance_id=? WHERE id=?').run(advance.id, current.id);
          return advance;
        });
        return {
          type: 'END',
          screen: `REQUEST RECEIVED\nRef: ${adv.advance_no}\nNet payout pending: ${formatKes(adv.net_payout_cents)}`,
        };
      } catch (err: unknown) {
        return {
          type: 'END',
          screen: `Declined: ${err instanceof Error ? err.message : 'Rule check failed'}`,
        };
      }
    }

    return { type: 'END', screen: 'Salary Advance request cancelled.' };
  }

  return { type: 'END', screen: 'Invalid menu selection.' };
}
