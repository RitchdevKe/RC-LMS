import { salaryAdvanceFeeBps } from './advanceFee.js';
import { approvedLimit, advanceUsage, available } from './employerLimits.js';
import { findOutboundEvidence, matchOutboundEvidence } from './outboundEvidence.js';
import { financialAuditActor } from './financialAuditActor.js';
import type { DatabaseSync } from 'node:sqlite';
import { allowsDemoData, newId, runInTx } from '../db/index.js';
import {
  getNairobiDateParts,
  todayNairobiISO,
  nowNairobiISO,
  percentOfCents,
} from './money.js';
import { postJournal } from './ledgerEngine.js';
import { accrueCommissionForDisbursement } from './affiliateEngine.js';

import { advanceAmounts, manualSalaryLimit, salaryLimitCents } from './salaryBands.js';
export interface SalaryAdvanceEligibility {
  permitUser?:string;
  tierCents:number[];
  eligible: boolean;
  reasons: string[];
  employeeId: string;
  employeeName: string;
  employeeStatus: string;
  employerActive: boolean;
  rosterApproved: boolean;
  productActive: boolean;
  payoutReady: boolean;
  payoutChannel: string;
  currentPeriod: string;
  smeId: string;
  smeName: string;
  snapshotId: string | null;
  periodLabel: string | null;
  netSalaryCents: number;
  salaryLimitCents: number;
  usedThisCycleCents: number;
  availableLimitCents: number;
  minimumRequestCents: number;
  maximumRequestCents: number;
  feeBps: number;
  windowStartDay: number;
  windowEndDay: number;
  currentDayOfMonth: number;
  withinWindow: boolean;
  employerObligorNotice: string;
}

export function getConfigNumber(db: DatabaseSync, key: string, fallback: number): number {
  const row = db.prepare(`SELECT value FROM config_register WHERE key = ?`).get(key) as
    | { value: string }
    | undefined;
  if (!row) return fallback;
  const n = Number(row.value);
  return Number.isFinite(n) ? n : fallback;
}

export function getConfigString(db: DatabaseSync, key: string, fallback: string): string {
  const row = db.prepare(`SELECT value FROM config_register WHERE key = ?`).get(key) as
    | { value: string }
    | undefined;
  return row ? row.value : fallback;
}

export function checkSalaryAdvanceEligibility(
  db: DatabaseSync,
  employeeId: string,
  overrideDayOfMonth?: number,
  handset=false
): SalaryAdvanceEligibility {
  const emp = db
    .prepare(
      `SELECT e.*, CASE WHEN e.internal_profile=1 THEN s.legal_name ELSE s.trading_name END AS sme_name,
              s.status AS sme_status, s.salary_advance_enabled
       FROM staff_employee_profiles e
       JOIN smes s ON s.id = e.sme_id
       WHERE e.id = ?`
    )
    .get(employeeId) as
    | {
        id: string;
        sme_id: string;
        full_name: string;
        status: string;
        pre_approved_salary_advance: number;
        net_salary_cents: number;
        effective_period: string;
        payout_channel: string;
        payout_account: string;
        sme_name: string;
        internal_profile: number;
        sme_status: string;
        salary_advance_enabled: number;
      }
    | undefined;

  if (!emp) {
    throw new Error('Employee record not found');
  }

  const windowStartDay = 15;
  const windowEndDay = 20;
  const feeBps = salaryAdvanceFeeBps(db, emp.sme_id);
  const simDayRaw = getConfigString(db, 'SA_SIMULATED_DAY_OF_MONTH', 'LIVE');

  const ephemeral = db.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get()?.file === '' && process.env.NODE_ENV !== 'production';
  const nairobiDay = ephemeral ? overrideDayOfMonth ??
    (simDayRaw !== 'LIVE' && Number.isFinite(Number(simDayRaw))
      ? Number(simDayRaw)
      : getNairobiDateParts().day) : getNairobiDateParts().day;

  const withinWindow = nairobiDay >= windowStartDay && nairobiDay <= windowEndDay;

  // A confirmed future roster stays visible in Salary Log until its Nairobi month begins.
  const currentPeriod = todayNairobiISO().slice(0, 7);
  const snapshot = db
    .prepare(
      `SELECT s.* FROM net_salary_snapshots s
       JOIN employee_roster_periods r ON r.id = s.roster_period_id AND r.sme_id = s.sme_id
         AND r.period_label = s.period_label AND r.status = 'CONFIRMED'
       WHERE s.employee_id = ? AND s.sme_id = ?
         AND s.period_label GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]' AND substr(s.period_label,6) BETWEEN '01' AND '12'
         AND s.period_label <= ?
         AND ((s.period_label=? AND s.id IN (SELECT id FROM approved_salary_sources))
           OR (?=1 AND s.roster_period_id IN ('rst_sme1_202611','rst_sme2_202611')
             AND NOT EXISTS (SELECT 1 FROM monthly_roll_calls WHERE sme_id=s.sme_id AND state='APPROVED')))
       ORDER BY s.period_label DESC, s.created_at DESC, s.rowid DESC LIMIT 1`
    )
    .get(employeeId, emp.sme_id, currentPeriod,currentPeriod,Number(allowsDemoData(db))) as
    | {
        id: string;
        period_label: string;
        net_salary_cents: number;
        employee_status: string;
      }
    | undefined;

  const netSalaryCents = snapshot?.net_salary_cents ?? 0;


  const usedThisCycleCents = advanceUsage(db,emp.sme_id,employeeId);
  const employeeLimit = approvedLimit(db,emp.sme_id,'EMPLOYEE',employeeId);
  const manual = manualSalaryLimit(netSalaryCents);
  const cap = salaryLimitCents(netSalaryCents,employeeLimit && employeeLimit.expires_on>=todayNairobiISO()?Number(employeeLimit.amount_cents):0);
  const aggregateLimit = approvedLimit(db,emp.sme_id,'AGGREGATE',emp.sme_id);
  const individualFree = available(employeeLimit,usedThisCycleCents);
  const aggregateFree = aggregateLimit ? available(aggregateLimit,advanceUsage(db,emp.sme_id)) : Infinity;
  const permit=snapshot && db.prepare('SELECT * FROM ussd_permitted_sources WHERE id=?').get(snapshot.id);
  // A settled advance still counts against the exceptional total. A timeout
  // is unresolved and must reserve capacity until a definitive provider result.
  const consumed=permit && db.prepare(`SELECT COALESCE(sum(requested_amount_cents),0) cents FROM salary_advances
    WHERE snapshot_id=? AND status<>'FAILED'`).get(snapshot!.id);
  const remaining=permit ? Number(permit.max_cents)-Number(consumed!.cents) : cap;
  const availableLimitCents = Math.max(0,Math.min(remaining,cap-usedThisCycleCents,individualFree,aggregateFree));

  const product = db.prepare("SELECT status, min_amount_cents, max_amount_cents FROM products WHERE family = 'SALARY_ADVANCE' ORDER BY is_default DESC, version DESC LIMIT 1").get();
  const minimumRequestCents = Math.max(100000,Number(product?.min_amount_cents ?? 0));
  const maximumRequestCents = Math.min(availableLimitCents, Number(product?.max_amount_cents ?? 0));
  let tierCents=advanceAmounts(minimumRequestCents,maximumRequestCents);
  const reasons: string[] = [];
  const employerActive = emp.sme_status === 'ACTIVE' && emp.salary_advance_enabled === 1;
  const rosterApproved = emp.pre_approved_salary_advance === 1 && snapshot?.employee_status === 'ACTIVE';
  const productActive = product?.status === 'ACTIVE';
  const payoutReady = Boolean(emp.payout_channel && emp.payout_account?.trim());
  if(permit){ // Existing signed handset approvals cannot expand the permitted set.
    if(!handset)reasons.push('This payroll exception is available only via USSD. Dial *658*3# from your registered M-Pesa number.');
    const signed=db.prepare("SELECT json_extract(after_json,'$.feeBps') fee, json_extract(after_json,'$.tiers') tiers FROM audit_events WHERE id=?").get(String(permit.event_id));
    const allowed:unknown=JSON.parse(String(signed?.tiers || '[]'));
    tierCents=tierCents.filter(n=>Array.isArray(allowed)&&allowed.includes(n/100));
    if(feeBps!==Number(signed?.fee)||todayNairobiISO()>String(permit.expires_on)) reasons.push('Handset approval has expired or pricing changed.');
    if(availableLimitCents<minimumRequestCents)reasons.push('Your temporary salary advance limit has been used.');
  }
  if(snapshot && manual && !employeeLimit) reasons.push('A manual salary advance limit is required above KES 100,000. Contact Payroll.');
  if(snapshot && !manual && !cap) reasons.push('Monthly net pay below KES 10,000 does not qualify for a salary advance.');
  if (!employerActive) {
    reasons.push(emp.sme_status==='ONBOARDING' ? emp.sme_name+' is still completing employer registration. Salary advances will be available only after enrolment and payroll confirmation.'
      : emp.sme_status!=='ACTIVE' ? 'Salary advances are paused for '+emp.sme_name+'. Contact MKASH Customer Care about employer access.'
      : emp.sme_name+' is not enrolled in salary advances. Ask your payroll team about enrolment.');
  }
  if(feeBps<=0 || feeBps>=10000 || !Number.isSafeInteger(feeBps)) reasons.push('Employer rate missing. Ask MKASH to approve your company’s salary advance fee.');
  if (emp.internal_profile) {
    if (employerActive) reasons.push('Your internal payroll record is not linked to a confirmed salary advance roster. Contact your payroll team.');
  }
  if (!tierCents.length && maximumRequestCents>0) reasons.push('Your remaining limit is below the available advance amounts. Check your outstanding advances.');
  if (!payoutReady) reasons.push('Ask Payroll to confirm your payout details.');
  if (!productActive) reasons.push('Salary Advance programme is currently PAUSED or unavailable.');
  if (maximumRequestCents > 0 && maximumRequestCents < minimumRequestCents) reasons.push('Available balance is below the product minimum.');
  if (!emp.internal_profile && emp.status !== 'ACTIVE') {
    reasons.push(`Employee status is ${emp.status}; Salary Advance requests are blocked.`);
  }
  if (!emp.internal_profile && emp.pre_approved_salary_advance !== 1) {
    reasons.push('Your payroll record is not enabled for salary advances. Ask Payroll to check your eligibility.');
  }
  if (!snapshot) {
    reasons.push('Your employer has not confirmed your monthly net salary. Ask Payroll to confirm your roster entry.');
  }
  if (snapshot && snapshot.employee_status !== 'ACTIVE') reasons.push('Employee is not active on the confirmed payroll roster.');
  if (!withinWindow) {
    reasons.push(
      `Salary Advance window is open from the ${windowStartDay}th to the ${windowEndDay}th of each month (current Nairobi day: ${nairobiDay}).`
    );
  }
  if (snapshot && availableLimitCents <= 0) {
    if(aggregateFree===0) reasons.push(aggregateLimit!.expires_on<todayNairobiISO() ? 'Your employer salary advance limit has expired.' : 'Your employer salary advance limit is fully used.');
    else if(individualFree===0) reasons.push(employeeLimit!.expires_on<todayNairobiISO() ? 'Your personal salary advance limit has expired.' : 'Your personal salary advance limit is fully used.');
    else if(cap) reasons.push('Your salary advance limit has been fully used.');
  }

  return {
    eligible: reasons.length === 0 && tierCents.length>0,
    reasons,
    permitUser:permit?String(permit.staff_user_id):undefined,
    employeeId: emp.id,
    employeeName: emp.full_name,
    employeeStatus: emp.status, payoutChannel: emp.payout_channel || '',
    employerActive, rosterApproved, productActive, payoutReady, currentPeriod,
    smeId: emp.sme_id,
    smeName: emp.sme_name,
    snapshotId: snapshot ? snapshot.id : null,
    periodLabel: snapshot?.period_label ?? null,
    netSalaryCents,
    salaryLimitCents: cap,
    usedThisCycleCents,
    availableLimitCents,
    minimumRequestCents,
    maximumRequestCents,
    tierCents:feeBps>0?tierCents:[],
    feeBps,
    windowStartDay,
    windowEndDay,
    currentDayOfMonth: nairobiDay,
    withinWindow,
    employerObligorNotice: `Repayment is managed under your employer's (${emp.sme_name}) signed Salary Advance arrangement. Your employer is the contractual repayment obligor.`,
  };
}

export function requestSalaryAdvance(
  db: DatabaseSync,
  params: {
    employeeId: string;
    requestedAmountCents: number;
    channel: 'EMPLOYEE_PORTAL' | 'USSD';
    actorUserId: string;
    overrideDayOfMonth?: number;
    handsetQuoteId?:string;
    idempotencyKey?: string;
    quote?: {snapshotId: string; feeBps: number; payoutDestination: string};
  }
) {
  if (!Number.isFinite(params.requestedAmountCents) || params.requestedAmountCents <= 0) {
    throw new Error('Requested amount must be greater than zero.');
  }

  return runInTx(db, () => {
    if (params.idempotencyKey) {
      const existingPay = db
        .prepare(
          `SELECT source_id FROM payment_instructions WHERE idempotency_key = ? AND source_type = 'SALARY_ADVANCE' LIMIT 1`
        )
        .get(params.idempotencyKey) as { source_id: string } | undefined;
      if (existingPay) {
        const existingAdv = db.prepare(`SELECT * FROM salary_advances WHERE id = ?`).get(existingPay.source_id);
        if (existingAdv && existingAdv.employee_id === params.employeeId && existingAdv.requested_amount_cents === params.requestedAmountCents && existingAdv.channel === params.channel) return existingAdv;
        throw new Error('This request reference is already assigned to another advance.');
      }
    }

    const elig = checkSalaryAdvanceEligibility(db, params.employeeId, params.overrideDayOfMonth, !!params.handsetQuoteId);
    if(params.handsetQuoteId && (!elig.permitUser || elig.permitUser!==params.actorUserId || params.channel!=='USSD' ||
      !db.prepare(`SELECT 1 FROM ussd_advance_quotes WHERE id=? AND employee_id=? AND snapshot_id=? AND amount_cents=? AND fee_bps=?
        AND advance_id IS NULL AND expires_at>?`).get(params.handsetQuoteId,params.employeeId,elig.snapshotId,params.requestedAmountCents,elig.feeBps,Date.now())))
      throw new Error('Handset quote is no longer valid.');
    if (!elig.eligible) {
      const err = new Error(elig.reasons.join(' '));
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }
    if (params.requestedAmountCents > elig.availableLimitCents) {
      const err = new Error(
        `Requested amount exceeds the available salary advance limit (${elig.availableLimitCents / 100} KES).`
      );
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (params.requestedAmountCents < elig.minimumRequestCents || params.requestedAmountCents > elig.maximumRequestCents) {
      throw Object.assign(new Error('Requested amount is outside the salary advance product limits.'), {statusCode: 400});
    }
    if (!elig.tierCents.includes(params.requestedAmountCents)) throw new Error("Choose a permitted amount in KES 1,000 steps.");
    const emp = db
      .prepare(`SELECT * FROM sme_employees WHERE id = ?`)
      .get(params.employeeId) as {
      id: string;
      sme_id: string;
      full_name: string;
      payout_channel: string;
      payout_account: string;
    };

    const quote = params.quote;
    if (quote !== undefined && (!quote || quote.snapshotId !== elig.snapshotId ||
        quote.feeBps !== elig.feeBps || quote.payoutDestination !== emp.payout_channel + ':' + emp.payout_account)) {
      throw Object.assign(new Error('Payroll, fees or payout details changed. Please review again.'), {statusCode: 409});
    }
    const processingFeeCents = percentOfCents(params.requestedAmountCents, elig.feeBps);
    const netPayoutCents = params.requestedAmountCents - processingFeeCents;
    if(emp.payout_channel==='MPESA' && netPayoutCents%100) throw new Error('Choose an amount that pays whole shillings after the employer fee.');
    const now = nowNairobiISO();

    let advSeq = (db.prepare(`SELECT COUNT(*) AS cnt FROM salary_advances`).get() as { cnt: number }).cnt + 1;
    let advanceNo = `SA-${String(advSeq).padStart(6, '0')}`;
    while (db.prepare(`SELECT 1 FROM salary_advances WHERE advance_no = ?`).get(advanceNo)) {
      advSeq += 1;
      advanceNo = `SA-${String(advSeq).padStart(6, '0')}`;
    }
    const advanceId = newId('sa');

    db.prepare(
      `INSERT INTO salary_advances (
        id, advance_no, sme_id, employee_id, employee_name, snapshot_id,
        net_salary_snapshot_cents, one_third_limit_cents, requested_amount_cents,
        processing_fee_cents, net_payout_cents, channel, payout_destination,
        auto_approved, approval_reason, status, provider_ref, requested_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'REQUESTED', ?, ?)`
    ).run(
      advanceId,
      advanceNo,
      emp.sme_id,
      emp.id,
      emp.full_name,
      elig.snapshotId!,
      elig.netSalaryCents,
      elig.salaryLimitCents, // Historical column stores the actual limit at origination.
      params.requestedAmountCents,
      processingFeeCents,
      netPayoutCents,
      params.channel,
      `${emp.payout_channel}:${emp.payout_account}`,
      elig.permitUser?'Owner-authorized USSD exception within the approved cumulative cap.':'Auto-approved: Employer pre-approved active employee within the approved net pay band or manual limit and 15th-20th window.',
      null,
      now
    );

    // Record idempotent payment instruction
    db.prepare(
      `INSERT INTO payment_instructions (
        id, idempotency_key, direction, channel, source_type, source_id,
        counterparty_name, account_ref, amount_cents, provider_ref, status, created_by, created_at, updated_at
      ) VALUES (?, ?, 'OUTBOUND', ?, 'SALARY_ADVANCE', ?, ?, ?, ?, ?, 'QUEUED', ?, ?, ?)`
    ).run(
      newId('pay'),
      params.idempotencyKey || `sa_${advanceId}`,
      emp.payout_channel === 'MPESA' ? 'MPESA_B2C' : 'BANK_TRANSFER',
      advanceId,
      emp.full_name,
      emp.payout_account,
      netPayoutCents,
      null,
      params.actorUserId,
      now,
      now
    );

    const requester = financialAuditActor(db,params.actorUserId);
    // Audit event
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'SALARY_ADVANCE_REQUESTED', 'SALARY_ADVANCE', ?, ?, ?, ?)`
    ).run(
      newId('aud'),
      advanceNo,
      params.actorUserId,
      requester.role, requester.portal,
      emp.sme_id,
      advanceId,
      JSON.stringify({
        advanceNo,
        requestedAmountCents: params.requestedAmountCents,
        processingFeeCents,
        netPayoutCents,
        employerObligorId: emp.sme_id, employeeId:emp.id, snapshotId:elig.snapshotId, requestChannel:params.channel,
      }),
      elig.permitUser?'Owner-authorized handset confirmation':'Auto-approved within employer roster rules',
      now
    );

    return db.prepare(`SELECT * FROM salary_advances WHERE id = ?`).get(advanceId);
  });
}

export function settleSalaryAdvance(db: DatabaseSync, instructionId: string, statementRef: string, operatorId: string, b2cId?: string) {
  return runInTx(db, () => {
    const advance = db.prepare(`SELECT sa.*, p.amount_cents AS instruction_amount, p.channel AS rail,
        p.counterparty_name, p.account_ref, p.status AS instruction_status
      FROM payment_instructions p JOIN salary_advances sa ON sa.id=p.source_id
      WHERE p.id=? AND p.direction='OUTBOUND' AND p.source_type='SALARY_ADVANCE'`).get(instructionId) as any;
    const settledByProvider = b2cId && db.prepare(`SELECT 1 FROM mpesa_b2c_transactions WHERE id=? AND instruction_id=?
      AND status='COMPLETED' AND mpesa_receipt_no=? AND source_type='SALARY_ADVANCE'`).get(b2cId,instructionId,statementRef);
    const expectedStatus = settledByProvider ? ['SUBMITTED','UNKNOWN'] : ['QUEUED'];
    if (!advance || advance.status !== 'REQUESTED' || !expectedStatus.includes(advance.instruction_status) ||
        advance.net_payout_cents !== advance.instruction_amount || advance.requested_amount_cents !== advance.net_payout_cents + advance.processing_fee_cents) {
      throw new Error('No matching queued salary advance is available for settlement.');
    }
    const rail = advance.rail === 'MPESA_B2C' ? 'MPESA' : advance.rail;
    if (!['MPESA','BANK_TRANSFER'].includes(rail)) throw new Error('Unsupported salary advance payout channel.');
    const evidence = findOutboundEvidence(db,statementRef,rail,advance.net_payout_cents,advance.counterparty_name,advance.account_ref,operatorId);
    if (!evidence) throw new Error('Import a unique outbound statement with matching reference, payee, channel and net amount.');
    const valueDate = String(db.prepare('SELECT value_date FROM reconciliation_entries WHERE id=?').get(evidence.id)!.value_date);
    if (valueDate < String(advance.requested_at).slice(0,10) || valueDate > todayNairobiISO()) throw new Error('Payout date must fall between the request date and today.');
    const now = nowNairobiISO();
    const actor = financialAuditActor(db,operatorId);
    db.prepare("UPDATE salary_advances SET status='DISBURSED', provider_ref=? WHERE id=?").run(evidence.statement_ref,advance.id);
    db.prepare("UPDATE payment_instructions SET status='SUCCESS',provider_ref=?,updated_at=? WHERE id=?").run(evidence.statement_ref,now,instructionId);
    matchOutboundEvidence(db,evidence.id,instructionId,operatorId);
    const journalId = postJournal(db,{sourceModule:'SALARY_ADVANCE',sourceEventId:advance.id,postedBy:operatorId,postingDate:valueDate,
      description:'Salary advance '+advance.advance_no+' to '+advance.employee_name,
      lines:[
        {accountCode:'1210',debitCents:advance.requested_amount_cents,subledgerRef:'SME:'+advance.sme_id+'|EMP:'+advance.employee_id},
        {accountCode:rail==='MPESA'?'1020':'1010',creditCents:advance.net_payout_cents,subledgerRef:evidence.statement_ref},
        {accountCode:'4010',creditCents:advance.processing_fee_cents,subledgerRef:advance.advance_no}
      ]});
    accrueCommissionForDisbursement(db,{smeId:advance.sme_id,facilityId:advance.advance_no,productFamily:'SALARY_ADVANCE',
      source:{source_type:'SALARY_ADVANCE',source_id:advance.id,source_ref:advance.advance_no},
      disbursedPrincipalCents:advance.requested_amount_cents,disbursementDateISO:valueDate,actorUserId:operatorId});
    db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,after_json,reason,created_at)
      VALUES (?,?,?,?,?,?,'SALARY_ADVANCE_DISBURSED','SALARY_ADVANCE',?,?,?,?)`).run(newId('aud'),advance.advance_no,operatorId,actor.role,actor.portal,
        advance.sme_id,advance.id,JSON.stringify({instructionId,statementId:evidence.id,providerRef:evidence.statement_ref,journalId,
        snapshotId:advance.snapshot_id,valueDate}), settledByProvider ? 'Matched M-Pesa B2C result' : 'Matched imported outbound statement',now);
    return db.prepare('SELECT * FROM payment_instructions WHERE id=?').get(instructionId);
  });
}

export function updateEmployeeStatusWithObligorProtection(
  db: DatabaseSync,
  params: {
    smeId: string;
    employeeId: string;
    newStatus: 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED' | 'FIRED' | 'LEFT';
    newNetSalaryCents?: number;
    reason?: string;
    actorUserId: string;
  }
) {
  const emp = db
    .prepare(`SELECT * FROM sme_employees WHERE id = ? AND sme_id = ?`)
    .get(params.employeeId, params.smeId) as
    | {
        id: string;
        sme_id: string;
        full_name: string;
        status: string;
        net_salary_cents: number;
      }
    | undefined;

  if (!emp) {
    throw new Error('Employee not found in this SME tenant.');
  }

  const now = nowNairobiISO();
  const nextSalary = params.newNetSalaryCents ?? emp.net_salary_cents;

  return runInTx(db, () => {
    db.prepare(
      `UPDATE sme_employees
       SET status = ?, net_salary_cents = ?, updated_at = ?
       WHERE id = ? AND sme_id = ?`
    ).run(params.newStatus, nextSalary, now, params.employeeId, params.smeId);

    db.prepare(
      `INSERT INTO employee_status_history (
        id, sme_id, employee_id, previous_status, new_status,
        previous_salary_cents, new_salary_cents, changed_by, reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      newId('esh'),
      params.smeId,
      params.employeeId,
      emp.status,
      params.newStatus,
      emp.net_salary_cents,
      nextSalary,
      params.actorUserId,
      params.reason || null,
      now
    );

    // If employee departed (FIRED/LEFT), flag any outstanding advances for employer follow-up (never convert employee to primary debtor)
    let flaggedCount = 0;
    if (params.newStatus === 'FIRED' || params.newStatus === 'LEFT') {
      const openAdvances = db
        .prepare(
          `SELECT id, advance_no, requested_amount_cents FROM salary_advances
           WHERE employee_id = ? AND status IN ('DISBURSED','APPROVED','EMPLOYER_OVERDUE')`
        )
        .all(params.employeeId) as Array<{
        id: string;
        advance_no: string;
        requested_amount_cents: number;
      }>;

      flaggedCount = openAdvances.length;
      if (openAdvances.length > 0) {
        db.prepare(
          `UPDATE salary_advances SET employer_followup_flag = 1
           WHERE employee_id = ? AND status IN ('DISBURSED','APPROVED','EMPLOYER_OVERDUE')`
        ).run(params.employeeId);

        const totalOutstanding = openAdvances.reduce((s, a) => s + a.requested_amount_cents, 0);
        db.prepare(
          `INSERT INTO work_items (
            id, queue_type, title, entity_type, entity_id, priority, assigned_role, status, created_at
          ) VALUES (?, 'EMPLOYER_COLLECTIONS', ?, 'SME', ?, 'HIGH', 'COLLECTIONS_OFFICER', 'OPEN', ?)`
        ).run(
          newId('wrk'),
          `Departed employee (${emp.full_name} - ${params.newStatus}) has KES ${totalOutstanding / 100} Salary Advance; follow up with Employer Obligor`,
          params.smeId,
          now
        );
      }
    }

    const editor = financialAuditActor(db,params.actorUserId);
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'EMPLOYEE_STATUS_UPDATED', 'SME_EMPLOYEE', ?, ?, ?, ?, ?)`
    ).run(
      newId('aud'),
      params.employeeId,
      params.actorUserId, editor.role, editor.portal,
      params.smeId,
      params.employeeId,
      JSON.stringify({ status: emp.status, netSalaryCents: emp.net_salary_cents }),
      JSON.stringify({ status: params.newStatus, netSalaryCents: nextSalary, flaggedAdvances: flaggedCount }),
      params.reason || 'Roster update',
      now
    );

    return {
      employee: db.prepare(`SELECT * FROM sme_employees WHERE id = ?`).get(params.employeeId),
      flaggedAdvancesForEmployerFollowup: flaggedCount,
    };
  });
}
