import { bankReferenceError, REFERENCE_ONLY } from './drawdownSettlement.js';
import { payrollReleaseBlocked } from './approvalControls.js';
import {revisionPlan,revisePreparedPayroll,type Revision} from './payrollPaymentReview.js';
import {queueNotice} from './paymentNotices.js';
import {payrollEmployees,salaryDestination} from './payrollDestinations.js';
import { grossPayroll, billPayroll, payrollBills, savePayrollTerms } from './payrollBilling.js';
import { randomBytes } from 'node:crypto';
import { payrollCapacity } from './employerLimits.js';
import { financialAuditActor } from './financialAuditActor.js';
import { findOutboundEvidence, matchOutboundEvidence } from './outboundEvidence.js';
import type { DatabaseSync } from 'node:sqlite';
import { newId, runInTx } from '../db/index.js';
import {
  addCalendarDaysISO,
  dayBeforeISO,
  earliestISODate,
  nowNairobiISO,
  todayNairobiISO,
  twentyFourthOfFollowingMonthISO,
} from './money.js';
import { postJournal } from './ledgerEngine.js';
import { accrueCommissionForDisbursement } from './affiliateEngine.js';

export interface PayrollMaturityCalculation {
  disbursementDate: string;
  constraint30Days: string;
  constraint24thNextMonth: string;
  constraintBeforeNextPayroll: string;
  effectiveDueDate: string;
  controllingConstraint: 'WITHIN_30_DAYS' | 'BEFORE_25TH_NEXT_MONTH' | 'BEFORE_NEXT_PAYROLL';
}

/**
 * Confirmed Payroll Financing Maturity Rule (Section 2.3.1):
 * Earliest of:
 * 1) 30 calendar days from disbursement
 * 2) Before the 25th of the following month (i.e. 24th of following month)
 * 3) Before the SME's recorded next payroll date (day before next payroll)
 */
export function calculatePayrollMaturity(
  disbursementDateISO: string,
  nextPayrollDateISO: string
): PayrollMaturityCalculation {
  const constraint30Days = addCalendarDaysISO(disbursementDateISO, 30);
  const constraint24thNextMonth = twentyFourthOfFollowingMonthISO(disbursementDateISO);
  const constraintBeforeNextPayroll = dayBeforeISO(nextPayrollDateISO);

  const effectiveDueDate = earliestISODate(
    constraint30Days,
    constraint24thNextMonth,
    constraintBeforeNextPayroll
  );

  let controllingConstraint: PayrollMaturityCalculation['controllingConstraint'] = 'WITHIN_30_DAYS';
  if (effectiveDueDate === constraintBeforeNextPayroll) {
    controllingConstraint = 'BEFORE_NEXT_PAYROLL';
  } else if (effectiveDueDate === constraint24thNextMonth) {
    controllingConstraint = 'BEFORE_25TH_NEXT_MONTH';
  }

  return {
    disbursementDate: disbursementDateISO,
    constraint30Days,
    constraint24thNextMonth,
    constraintBeforeNextPayroll,
    effectiveDueDate,
    controllingConstraint,
  };
}

export function preparePayrollBatch(
  db: DatabaseSync,
  params: {
    smeId: string;
    facilityId: string;
    periodLabel: string;
    preparedBy: string;
    requireRoster?: boolean;
    lines: Array<{
      employeeId: string;
      netSalaryCents: number;
      payoutChannel?: 'MPESA' | 'BANK' | 'AIRTEL';
      payoutBank?:string|null;destinationId?:string;
      payoutAccount?: string;
    }>;
  }
) {
  return runInTx(db, () => {
    const facility = db
      .prepare(
        `SELECT * FROM facilities WHERE id = ? AND obligor_type='SME' AND obligor_id = ? AND product_family = 'PAYROLL_FINANCING'`
      )
      .get(params.facilityId, params.smeId) as
      | {
          id: string;
          interest_rate_bps:number;fee_bps:number;
          approved_limit_cents: number;
          outstanding_principal_cents: number;
          status: string;
        }
      | undefined;

    if (!facility || facility.status !== 'ACTIVE') {
      throw new Error('Active Payroll Financing facility not found for this SME.');
    }

    if (!params.lines || params.lines.length === 0) {
      throw new Error('Payroll batch must contain at least one employee line.');
    }

    // Prevent overlapping pending batches from reserving the same unsettled Salary Advances twice
    const activePendingAdvanceIds = new Set<string>();
    const pendingLineRows = db
      .prepare(
        `SELECT pl.linked_advance_ids
         FROM payroll_lines pl
         JOIN payroll_batches pb ON pb.id = pl.batch_id
         WHERE pb.sme_id = ? AND pb.status IN ('PREPARED','SME_APPROVED','RELEASE_PENDING','PARTIALLY_DISBURSED')`
      )
      .all(params.smeId) as Array<{ linked_advance_ids: string | null }>;
    for (const pr of pendingLineRows) {
      try {
        const ids: string[] = JSON.parse(pr.linked_advance_ids || '[]');
        for (const id of ids) activePendingAdvanceIds.add(id);
      } catch {
        // ignore malformed JSON
      }
    }

    // Validate duplicates and active employee status
    const seenEmployeeIds = new Set<string>();
    const resolvedLines: Array<{
      employeeId: string;
      employeeName: string;
      snapshotId: string | null;
      nationalId: string;
      payoutBank:string|null;
      payoutChannel: string;
      payoutAccount: string;
      netSalaryCents: number;
      saDeductionCents: number;
      linkedAdvanceIds: string[];
      netPayoutCents: number;
    }> = [];

    for (const inputLine of params.lines) {
      if (seenEmployeeIds.has(inputLine.employeeId)) {
        throw new Error(`Duplicate employee row in batch: ${inputLine.employeeId}`);
      }
      seenEmployeeIds.add(inputLine.employeeId);

      const emp = db
        .prepare(`SELECT * FROM ${payrollEmployees} WHERE id = ? AND sme_id = ?`)
        .get(inputLine.employeeId, params.smeId) as
        | {
            id: string;
            full_name: string;
            net_salary_cents:number;
            national_id: string;
            salary_channel:string;salary_account:string;salary_bank:string|null;preference_id:string|null;
            status: string;
          }
        | undefined;

      if (!emp) {
        throw new Error(`Employee ${inputLine.employeeId} does not belong to this SME.`);
      }
      if (emp.status !== 'ACTIVE') {
        throw new Error(`Employee ${emp.full_name} is ${emp.status} and cannot be included in payroll payout.`);
      }
      if ((inputLine.payoutChannel !== undefined && inputLine.payoutChannel !== emp.salary_channel) ||
          (inputLine.payoutAccount !== undefined && inputLine.payoutAccount !== emp.salary_account) ||
          (inputLine.payoutBank!==undefined&&inputLine.payoutBank!==emp.salary_bank)||
          (emp.preference_id||inputLine.destinationId)&&emp.preference_id!==inputLine.destinationId) {
        throw new Error('Payout details changed. Refresh the roster before preparing payroll.');
      }
      if (!Number.isSafeInteger(inputLine.netSalaryCents) || inputLine.netSalaryCents <= 0) {
        throw new Error(`Net salary for ${emp.full_name} must be positive.`);
      }

      // Lookup unsettled Salary Advances for netting (SA-06)
      const openAdvances = db
        .prepare(
          `SELECT id, advance_no, requested_amount_cents FROM salary_advances
           WHERE sme_id = ? AND employee_id = ?
             AND status IN ('DISBURSED','EMPLOYER_OVERDUE')
             AND settlement_ref IS NULL`
        )
        .all(params.smeId, emp.id) as Array<{ id: string; advance_no: string; requested_amount_cents: number }>;

      for (const adv of openAdvances) {
        if (activePendingAdvanceIds.has(adv.id)) {
          throw new Error(
            `Salary Advance ${adv.advance_no} for ${emp.full_name} is already locked in a pending payroll batch.`
          );
        }
      }

      const saDeductionCents = openAdvances.reduce((s, a) => s + recoveryBalance(db, a.id, a.requested_amount_cents), 0);
      const netPayoutCents = inputLine.netSalaryCents - saDeductionCents;
      if (netPayoutCents < 0) {
        throw new Error(
          `Salary Advance deduction (${saDeductionCents / 100}) exceeds net salary for ${emp.full_name}.`
        );
      }

      const snapshot = db.prepare(`SELECT ns.id, ns.employee_status, ns.net_salary_cents FROM net_salary_snapshots ns
        JOIN employee_roster_periods rp ON rp.id = ns.roster_period_id AND rp.sme_id = ns.sme_id
        WHERE ns.sme_id = ? AND ns.employee_id = ? AND rp.status = 'CONFIRMED' AND ns.period_label <= ?
          AND rp.period_label=ns.period_label
          AND ns.period_label GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]' AND substr(ns.period_label,6) BETWEEN '01' AND '12'
        ORDER BY ns.period_label DESC, ns.created_at DESC, ns.rowid DESC LIMIT 1`)
        .get(params.smeId, emp.id, params.periodLabel);
      if (params.requireRoster && (!snapshot || snapshot.employee_status !== 'ACTIVE')) {
        throw new Error(`Confirm an active salary roster for ${emp.full_name} before preparing payroll.`);
      }
      // The approved roster salary is the ceiling: a batch may pay less (part-month, deductions), never more.
      if (snapshot && inputLine.netSalaryCents > Number(snapshot.net_salary_cents)) {
        throw new Error(`Net salary for ${emp.full_name} is above the approved roster amount (${Number(snapshot.net_salary_cents) / 100} KES). Update the monthly roll call first.`);
      }
      if (params.requireRoster && inputLine.netSalaryCents>Number(emp.net_salary_cents)) throw new Error('This salary exceeds the current employee payroll amount. Review the roster.');
      resolvedLines.push({
        snapshotId: snapshot ? String(snapshot.id) : null,
        employeeId: emp.id,
        employeeName: emp.full_name,
        nationalId: emp.national_id,
        payoutChannel: emp.salary_channel,
        payoutAccount: emp.salary_account,
        payoutBank:emp.salary_bank,
        netSalaryCents: inputLine.netSalaryCents,
        saDeductionCents,
        linkedAdvanceIds: openAdvances.map((a) => a.id),
        netPayoutCents,
      });
    }

    const totalNetSalaryCents = resolvedLines.reduce((s, l) => s + l.netSalaryCents, 0);
    const totalSaDeductionCents = resolvedLines.reduce((s, l) => s + l.saDeductionCents, 0);
    const totalPayoutCents = resolvedLines.reduce((s, l) => s + l.netPayoutCents, 0);

    const capacity = payrollCapacity(db,facility.id);
    if(capacity.expired) throw new Error('Payroll financing limit expired. Request a renewal before preparing payroll.');
    const availableLimitCents = capacity.available;
    if (grossPayroll(totalNetSalaryCents,facility.fee_bps) > availableLimitCents) {
      throw new Error(
        `Batch funding including processing fee (${grossPayroll(totalNetSalaryCents,facility.fee_bps) / 100} KES) exceeds available Payroll Financing limit (${availableLimitCents / 100} KES).`
      );
    }

    const now = nowNairobiISO();
    let bSeq = (db.prepare(`SELECT COUNT(*) AS cnt FROM payroll_batches`).get() as { cnt: number }).cnt + 1;
    let batchNo = `PB-${String(bSeq).padStart(5, '0')}`;
    while (db.prepare(`SELECT 1 FROM payroll_batches WHERE batch_no = ?`).get(batchNo)) {
      bSeq += 1;
      batchNo = `PB-${String(bSeq).padStart(5, '0')}`;
    }
    const batchId = newId('pb');

    db.prepare(
      `INSERT INTO payroll_batches (
        id, batch_no, sme_id, facility_id, period_label, version,
        total_employees, total_net_salary_cents, total_sa_deduction_cents, total_payout_cents,
        prepared_by, status, created_at
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'PREPARED', ?)`
    ).run(
      batchId,
      batchNo,
      params.smeId,
      params.facilityId,
      params.periodLabel,
      resolvedLines.length,
      totalNetSalaryCents,
      totalSaDeductionCents,
      totalPayoutCents,
      params.preparedBy,
      now
    );

    savePayrollTerms(db,batchId,params.smeId,facility);
    const lineStmt = db.prepare(
      `INSERT INTO payroll_lines (
        id, batch_id, employee_id, employee_name, national_id, payout_channel, payout_account,
        net_salary_cents, sa_deduction_cents, linked_advance_ids, net_payout_cents, payout_status, salary_snapshot_id,payout_bank_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?,?)`
    );

    for (const l of resolvedLines) {
      lineStmt.run(
        newId('pl'),
        batchId,
        l.employeeId,
        l.employeeName,
        l.nationalId,
        l.payoutChannel,
        l.payoutAccount,
        l.netSalaryCents,
        l.saDeductionCents,
        JSON.stringify(l.linkedAdvanceIds),
        l.netPayoutCents,
        l.snapshotId,l.payoutBank
      );
    }

    const preparer = financialAuditActor(db,params.preparedBy);
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'PAYROLL_BATCH_PREPARED', 'PAYROLL_BATCH', ?, ?, ?)`
    ).run(
      newId('aud'),
      batchNo,
      params.preparedBy, preparer.role, preparer.portal,
      params.smeId,
      batchId,
      JSON.stringify({ batchNo, terms:db.prepare('SELECT rate_bps,fee_bps FROM payroll_batch_terms WHERE batch_id=?').get(batchId),totalEmployees: resolvedLines.length, totalNetSalaryCents, totalSaDeductionCents, totalPayoutCents }),
      now
    );

    return getPayrollBatchDetails(db, batchId);
  });
}

export function approvePayrollBatchBySme(
  db: DatabaseSync,
  params: {
    smeId: string;
    batchId: string;
    approverUserId: string;
    version?:number;
  }
) {
  const batch = db
    .prepare(`SELECT * FROM payroll_batches WHERE id = ? AND sme_id = ?`)
    .get(params.batchId, params.smeId) as
    | {
        id: string;
        batch_no: string;
        prepared_by: string;
        status: string;
      }
    | undefined;

  if (!batch) {
    throw new Error('Payroll batch not found for this SME.');
  }
  if (batch.status !== 'PREPARED') {
    throw new Error(`Batch is in status ${batch.status} and cannot be approved.`);
  }
  if (batch.prepared_by === params.approverUserId) {
    const err = new Error(
      'Maker-checker violation (SME-01): Payroll batch preparer cannot approve their own batch.'
    );
    (err as Error & { statusCode?: number }).statusCode = 403;
    throw err;
  }

  const now = nowNairobiISO();
  return runInTx(db, () => {
    if(db.prepare(`SELECT 1 FROM manual_repayments p JOIN json_each(p.summary_json,'$.revisions') c
      JOIN payroll_batches b ON b.batch_no=json_extract(c.value,'$.batch') AND b.sme_id=p.borrower_id
      WHERE p.status='PENDING' AND b.id=?`).get(params.batchId))
      throw Error('A paybill repayment is awaiting independent review. Resolve it in Main payments before locking this batch.');
    const changed = db.prepare(
      `UPDATE payroll_batches
       SET status = 'SME_APPROVED', approved_by_sme = ?, locked_at = ?
       WHERE id = ? AND status='PREPARED' AND version=?`
    ).run(params.approverUserId, now, params.batchId,params.version??1);

    if (changed.changes !== 1) throw new Error('The batch was revised or locked. Reload and review its payment details before approval.');
    const approver = financialAuditActor(db,params.approverUserId);
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'PAYROLL_BATCH_SME_APPROVED', 'PAYROLL_BATCH', ?, ?)`
    ).run(newId('aud'), batch.batch_no, params.approverUserId, approver.role, approver.portal, params.smeId, params.batchId, now);

    return getPayrollBatchDetails(db, params.batchId);
  });
}

/**
 * Releases an SME-approved payroll batch (PF-02, PF-03, PF-04, PF-07, SA-06):
 * - Enforces SME_APPROVED status before release
 * - Supports simulated line failure (for testing partial failures & idempotent retry without repaying successful lines)
 * - Deducts Salary Advances once with unique settlement_ref
 * - Creates Payroll Financing drawdown with earliest-of-3 maturity constraints
 * - Posts balanced double-entry accounting journals
 */
export function checkLineDeductions(db:DatabaseSync,smeId:string,line:{employee_id:string;employee_name:string;linked_advance_ids:string;sa_deduction_cents:number;net_salary_cents:number;net_payout_cents:number}) {
  const current=db.prepare(`SELECT a.id,${ADVANCE_REMAINING_CENTS_SQL} due FROM salary_advances a
    WHERE a.sme_id=? AND a.employee_id=? AND a.status IN ('DISBURSED','EMPLOYER_OVERDUE') AND a.settlement_ref IS NULL`)
    .all(smeId,line.employee_id);
  const expected=new Set<string>(JSON.parse(line.linked_advance_ids));
  if(current.length!==expected.size || current.some(a=>!expected.has(String(a.id))) ||
    current.reduce((sum,a)=>sum+Number(a.due),0)!==line.sa_deduction_cents ||
    line.net_salary_cents!==line.net_payout_cents+line.sa_deduction_cents)
    throw Object.assign(new Error('Salary advances changed for '+line.employee_name+'. Review the batch before release.'),{statusCode:409});
}

export function releasePayrollBatch(
  db: DatabaseSync,
  params: {
    batchId: string;
    siscomApproverUserId: string;
    disbursementDateISO?: string;
    simulateFailEmployeeIds?: string[];
    requireSettlementEvidence?: boolean;
    confirmedB2c?: {lineId:string;instructionId:string;receipt:string};
    /** Paid outside the app by bank or cheque: the reference for each unpaid line. */
    recorded?: {channel:'BANK_TRANSFER'|'CHEQUE';refs:Map<string,string>};
  }
) {
  const batch = db
    .prepare(
      `SELECT pb.*, s.next_payroll_date, s.payroll_day_of_month, s.trading_name AS sme_name
       FROM payroll_batches pb
       JOIN smes s ON s.id = pb.sme_id
       WHERE pb.id = ?`
    )
    .get(params.batchId) as
    | {
        id: string;
        batch_no: string;
        sme_id: string;
        facility_id: string;
        period_label: string;
        total_net_salary_cents: number;
        total_sa_deduction_cents: number;
        total_payout_cents: number;
        status: string;
        next_payroll_date: string;
        payroll_day_of_month: number;
        created_at: string;
        approved_by_sme: string | null;
        prepared_by: string;
        sme_name: string;
      }
    | undefined;

  if (!batch) {
    throw new Error('Payroll batch not found.');
  }
  const blocked = payrollReleaseBlocked(db, batch, params.siscomApproverUserId);
  if (blocked) throw Object.assign(new Error(blocked), { statusCode: 403 });
  if (!batch.approved_by_sme || !['SME_APPROVED','RELEASE_PENDING','PARTIALLY_DISBURSED'].includes(batch.status)) {
    const err = new Error(
      `Cannot release batch in status ${batch.status}. Employer approval (SME_APPROVED) is mandatory.`
    );
    (err as Error & { statusCode?: number }).statusCode = 400;
    throw err;
  }

  if (!params.confirmedB2c && db.prepare(`SELECT 1 FROM payment_instructions p JOIN payroll_lines l ON p.source_id=l.id
      WHERE p.source_type='PAYROLL_LINE' AND l.batch_id=? AND l.payout_status<>'PAID' AND p.status IN ('SUBMITTED','UNKNOWN','SUCCESS','QUEUED')`).get(batch.id))
    throw new Error('A payroll payout is already in progress. Check its M-Pesa result before recording any payment.');
  const disbursementDate = params.disbursementDateISO || todayNairobiISO();
  let nextPayrollDate = batch.next_payroll_date;
  if (nextPayrollDate <= disbursementDate) {
    const [year, month, day] = disbursementDate.split('-').map(Number);
    const payrollDay = batch.payroll_day_of_month;
    if (!Number.isInteger(payrollDay) || payrollDay < 1 || payrollDay > 31) throw new Error('Update the employer payroll calendar before release.');
    const monthIndex = month - 1 + (Math.min(payrollDay, new Date(Date.UTC(year, month, 0)).getUTCDate()) <= day ? 1 : 0);
    const lastDay = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
    nextPayrollDate = new Date(Date.UTC(year, monthIndex, Math.min(lastDay, payrollDay))).toISOString().slice(0, 10);
  }
  const fixed=db.prepare('SELECT b.disbursement_date,t.funded_cents,t.fee_cents,t.fee_bps FROM payroll_batch_terms t JOIN payroll_batches b ON b.id=t.batch_id WHERE b.id=?').get(batch.id);
  const firstRelease=String(fixed?.disbursement_date||disbursementDate);
  const maturity = calculatePayrollMaturity(firstRelease, nextPayrollDate);
  if(fixed){
    maturity.effectiveDueDate=maturity.constraint30Days;
    maturity.controllingConstraint='WITHIN_30_DAYS';
  }
  const now = nowNairobiISO();
  const failSet = new Set(params.simulateFailEmployeeIds || []);

  return runInTx(db, () => {
    const lines = db
      .prepare(`SELECT * FROM payroll_lines WHERE batch_id = ?`)
      .all(batch.id) as Array<{
      id: string;
      employee_id: string;
      employee_name: string;
      payout_channel: string;
      payout_account: string;
      net_salary_cents: number;
      sa_deduction_cents: number;
      linked_advance_ids: string;
      net_payout_cents: number;
      payout_status: string;
    }>;

    let newlyPaidTotalCents = 0;
    let newlySettledSaCents = 0;
    let mpesaPaidCents = 0,airtelPaidCents=0;
    let paidCount = 0;
    let failedCount = 0;

    for (const line of lines) {
      // Idempotency rule PF-03: Never re-pay lines already marked PAID!
      if (line.payout_status === 'PAID') {
        paidCount++;
        continue;
      }

      if (params.confirmedB2c && line.id!==params.confirmedB2c.lineId) { failedCount++; continue; }
      checkLineDeductions(db,batch.sme_id,line);

      if (failSet.has(line.employee_id)) {
        failedCount++;
        db.prepare(
          `UPDATE payroll_lines SET payout_status = 'FAILED', failure_reason = 'Simulated provider timeout / invalid account' WHERE id = ?`
        ).run(line.id);

        db.prepare(
          `INSERT OR IGNORE INTO payment_instructions (
            id, idempotency_key, direction, channel, source_type, source_id,
            counterparty_name, account_ref, amount_cents, status, created_by, created_at, updated_at
          ) VALUES (?, ?, 'OUTBOUND', ?, 'PAYROLL_LINE', ?, ?, ?, ?, 'FAILED', ?, ?, ?)`
        ).run(
          newId('pay'),
          `pl_${batch.id}_${line.id}_${Date.now()}`,
          line.payout_channel === 'MPESA' ? 'MPESA_B2C' : line.payout_channel==='AIRTEL'?'AIRTEL':'BANK_TRANSFER',
          line.id,
          line.employee_name,
          line.payout_account,
          line.net_payout_cents,
          params.siscomApproverUserId,
          now,
          now
        );
        continue;
      }

      paidCount++;
      newlyPaidTotalCents += line.net_payout_cents;
      if(!['BANK','MPESA','AIRTEL'].includes(line.payout_channel))throw new Error('Unknown payroll payment method.');
      const rail = params.recorded?.channel || (line.payout_channel==='BANK'?'BANK_TRANSFER':line.payout_channel);
      let evidence = null;
      if (params.requireSettlementEvidence && line.net_payout_cents > 0) {
        const candidates = db.prepare(
          `SELECT statement_ref FROM reconciliation_entries WHERE direction='OUTBOUND' AND channel=?
             AND amount_cents=? AND LOWER(TRIM(counterparty))=LOWER(TRIM(?))
             AND TRIM(notes)=? AND value_date BETWEEN ? AND ? AND match_status='UNMATCHED'
             AND matched_entity_id IS NULL LIMIT 2`
        ).all(rail, line.net_payout_cents, line.payout_account, batch.batch_no, batch.created_at.slice(0,10), disbursementDate);
        if (candidates.length === 1) {
          evidence = findOutboundEvidence(db, String(candidates[0].statement_ref), rail, line.net_payout_cents, line.employee_name, line.payout_account, params.siscomApproverUserId);
        }
        if (!evidence) throw new Error(`Import one unmatched outbound statement line for ${line.employee_name}, using the payout account as counterparty and ${batch.batch_no} as notes.`);
      }
      const providerRef = params.confirmedB2c?.receipt || params.recorded?.refs.get(line.id) || evidence?.statement_ref || `PAY-${batch.batch_no}-${line.employee_id.slice(-4).toUpperCase()}`;
      if(rail==='AIRTEL')airtelPaidCents+=line.net_payout_cents;
      if (rail === 'MPESA') mpesaPaidCents += line.net_payout_cents;
      const instructionId = params.confirmedB2c?.instructionId || newId('pay');

      db.prepare(
        `UPDATE payroll_lines SET payout_status = 'PAID', provider_ref = ?, failure_reason = NULL, paid_at = ? WHERE id = ?`
      ).run(providerRef, params.recorded && disbursementDate !== now.slice(0, 10) ? disbursementDate + 'T12:00:00+03:00' : now, line.id);

      if (params.confirmedB2c) {
        const updated=db.prepare(`UPDATE payment_instructions SET status='SUCCESS',provider_ref=?,updated_at=?
          WHERE id=? AND source_id=? AND source_type='PAYROLL_LINE' AND channel='MPESA_B2C'
          AND status IN ('UNKNOWN','SUBMITTED') AND amount_cents=? AND EXISTS (
            SELECT 1 FROM mpesa_b2c_transactions t WHERE t.instruction_id=payment_instructions.id AND t.status='COMPLETED'
            AND t.mpesa_receipt_no=? AND t.initiated_by=?)`).run(providerRef,now,instructionId,line.id,line.net_payout_cents,providerRef,params.siscomApproverUserId);
        if(rail!=='MPESA'||!updated.changes)throw Error('No confirmed payroll instruction for this line.');
      } else db.prepare(
        `INSERT INTO payment_instructions (
          id, idempotency_key, direction, channel, source_type, source_id,
          counterparty_name, account_ref, amount_cents, provider_ref, status, created_by, created_at, updated_at
        ) VALUES (?, ?, 'OUTBOUND', ?, 'PAYROLL_LINE', ?, ?, ?, ?, ?, 'SUCCESS', ?, ?, ?)`
      ).run(
        instructionId,
        `pl_${batch.id}_${line.id}`,
        rail === 'MPESA' ? 'MPESA_B2C' : rail,
        line.id,
        line.employee_name,
        line.payout_account,
        line.net_payout_cents,
        providerRef,
        params.siscomApproverUserId,
        now,
        now
      );

      if (evidence) matchOutboundEvidence(db, evidence.id, instructionId, params.siscomApproverUserId);

      // Apply Salary Advance netting once only (SA-06 & SA-07)
      const advIds: string[] = JSON.parse(line.linked_advance_ids || '[]');
      let deductedCents = 0;
      for (const advId of advIds) {
        const adv = db
          .prepare(`SELECT * FROM salary_advances WHERE id = ? AND sme_id = ? AND employee_id = ?`)
          .get(advId, batch.sme_id, line.employee_id) as { id: string; requested_amount_cents: number; settlement_ref: string | null } | undefined;
        if (!adv || adv.settlement_ref) throw new Error('Payroll deduction source missing or already settled: ' + advId);
        deductedCents += recoveryBalance(db, adv.id, adv.requested_amount_cents);
        const settlementRef = `NET-${batch.batch_no}-${adv.id}`;
        db.prepare(
          `UPDATE salary_advances
           SET status = 'SETTLED_BY_PAYROLL_NETTING', settlement_ref = ?, settled_via_batch_id = ?, settled_at = ?, employer_followup_flag = 0
           WHERE id = ?`
        ).run(settlementRef, batch.id, now, adv.id);
        closeRecoveryInvoices(db, adv.id);
      }
      if (deductedCents !== line.sa_deduction_cents) throw new Error('Payroll deduction does not match its linked salary advances.');
      newlySettledSaCents += deductedCents;
    }

    if(params.confirmedB2c && newlyPaidTotalCents===0)throw Error('No pending line matches this result.');
    const finalStatus = failedCount > 0 ? 'PARTIALLY_DISBURSED' : 'DISBURSED';

    db.prepare(
      `UPDATE payroll_batches
       SET status = ?, approved_by_siscom = ?, disbursement_date = ?,
           maturity_30d_date = ?, maturity_24th_next_month_date = ?, maturity_before_next_payroll_date = ?,
           effective_maturity_date = ?, controlling_constraint = ?
       WHERE id = ?`
    ).run(
      finalStatus,
      params.siscomApproverUserId,
      firstRelease,
      maturity.constraint30Days,
      maturity.constraint24thNextMonth,
      maturity.constraintBeforeNextPayroll,
      maturity.effectiveDueDate,
      maturity.controllingConstraint,
      batch.id
    );

    if (newlyPaidTotalCents > 0 || newlySettledSaCents > 0) {
      const netDelta = newlyPaidTotalCents + newlySettledSaCents;
      const totalDrawdownDelta = fixed ? grossPayroll(Number(fixed.funded_cents)-Number(fixed.fee_cents)+netDelta,Number(fixed.fee_bps))-Number(fixed.funded_cents) : netDelta;
      const feeDelta=totalDrawdownDelta-netDelta;
      const pfFac = db
        .prepare(`SELECT approved_limit_cents, outstanding_principal_cents, status FROM facilities WHERE id = ?`)
        .get(batch.facility_id) as
        | { approved_limit_cents: number; outstanding_principal_cents: number; status: string }
        | undefined;
      if (!pfFac || pfFac.status !== 'ACTIVE') {
        const err = new Error('Payroll Financing facility is no longer ACTIVE and cannot fund batch release.');
        (err as Error & { statusCode?: number }).statusCode = 400;
        throw err;
      }
      const free = payrollCapacity(db,batch.facility_id,batch.id);
      if(free.expired) throw Object.assign(new Error('Payroll financing limit expired. Request a renewal before releasing payroll.'),{statusCode:400});
      if (totalDrawdownDelta > free.available) {
        const err = new Error('Batch release exceeds available Payroll Financing facility headroom.');
        (err as Error & { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // Check if drawdown already exists for this batch (in case of partial retry)
      const existingDrawdown = db
        .prepare(`SELECT * FROM facility_drawdowns WHERE payroll_batch_id = ?`)
        .get(batch.id) as { id: string } | undefined;

      if (existingDrawdown) {
        db.prepare(
          `UPDATE facility_drawdowns
           SET principal_cents = principal_cents + ?, outstanding_cents = outstanding_cents + ?,
               status = CASE WHEN status = 'SETTLED' THEN 'PARTIALLY_PAID' ELSE status END
           WHERE id = ?`
        ).run(totalDrawdownDelta, totalDrawdownDelta, existingDrawdown.id);
      } else {
        let dSeq = (db.prepare(`SELECT COUNT(*) AS cnt FROM facility_drawdowns`).get() as { cnt: number }).cnt + 1;
        let drwNo = `DRW-${String(dSeq).padStart(5, '0')}`;
        while (db.prepare(`SELECT 1 FROM facility_drawdowns WHERE drawdown_no = ?`).get(drwNo)) {
          dSeq += 1;
          drwNo = `DRW-${String(dSeq).padStart(5, '0')}`;
        }
        db.prepare(
          `INSERT INTO facility_drawdowns (
            id, drawdown_no, facility_id, sme_id, payroll_batch_id,
            principal_cents, outstanding_cents, disbursement_date,
            maturity_30d_date, maturity_24th_date, maturity_next_payroll_date,
            effective_due_date, controlling_constraint, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`
        ).run(
          newId('drw'),
          drwNo,
          batch.facility_id,
          batch.sme_id,
          batch.id,
          totalDrawdownDelta,
          totalDrawdownDelta,
          disbursementDate,
          maturity.constraint30Days,
          maturity.constraint24thNextMonth,
          maturity.constraintBeforeNextPayroll,
          maturity.effectiveDueDate,
          maturity.controllingConstraint
        );
      }

      billPayroll(db,batch.id,firstRelease,maturity.effectiveDueDate,params.siscomApproverUserId,now,feeDelta);
      // Preserve earliest active drawdown maturity on master facility
      const earliestDrw = db
        .prepare(
          `SELECT MIN(effective_due_date) AS min_due FROM facility_drawdowns
           WHERE facility_id = ? AND status IN ('ACTIVE','PARTIALLY_PAID')`
        )
        .get(batch.facility_id) as { min_due: string | null } | undefined;
      const facilityNextDue = earliestDrw?.min_due || maturity.effectiveDueDate;

      db.prepare(
        `UPDATE facilities
         SET disbursed_principal_cents = disbursed_principal_cents + ?,
             outstanding_principal_cents = outstanding_principal_cents + ?,
             next_due_date = ?, maturity_date = ?
         WHERE id = ?`
      ).run(
        totalDrawdownDelta,
        totalDrawdownDelta,
        facilityNextDue,
        maturity.effectiveDueDate,
        batch.facility_id
      );

      // A request is funded only by released principal. A reusable limit stays approved.
      db.prepare(`UPDATE credit_applications SET status='DISBURSED' WHERE status='APPROVED'
        AND id IN (SELECT f.application_id FROM facilities f JOIN payroll_application_intents i
          ON i.application_id=f.application_id AND i.kind='LOAN'
          WHERE f.id=? AND (f.disbursed_principal_cents>=credit_applications.requested_amount_cents OR
            (?='DISBURSED' AND credit_applications.requested_amount_cents-f.disbursed_principal_cents<10000)))`).run(batch.facility_id,finalStatus);

      // Post balanced double-entry journal:
      // Debit 1220 Payroll Financing Receivable = payouts + recovered advances + withheld processing fee
      // Credit 1010 Bank/M-Pesa Outflow = newlyPaidTotalCents (when > 0)
      // Credit 1210 Salary Advance Receivable (settled by netting) = newlySettledSaCents (when > 0)
      const journalLines: Array<{ accountCode: string; debitCents?: number; creditCents?: number; subledgerRef?: string; memo?: string }> = [
        {
          accountCode: '1220',
          debitCents: totalDrawdownDelta,
          subledgerRef: `SME:${batch.sme_id}|BATCH:${batch.batch_no}`,
          memo: 'Payroll Financing batch drawdown',
        },
      ];
      if (feeDelta>0) journalLines.push({accountCode:'4020',creditCents:feeDelta,subledgerRef:batch.batch_no,memo:'Payroll processing fee withheld at disbursement'});
      if (mpesaPaidCents > 0) journalLines.push({ accountCode: '1020', creditCents: mpesaPaidCents, subledgerRef: batch.batch_no, memo: 'M-Pesa payroll payouts' });
      if(airtelPaidCents>0)journalLines.push({accountCode:'1021',creditCents:airtelPaidCents,subledgerRef:batch.batch_no,memo:'Airtel Money payroll payouts'});
      if (newlyPaidTotalCents > mpesaPaidCents+airtelPaidCents) {
        journalLines.push({
          accountCode: '1010',
          creditCents: newlyPaidTotalCents - mpesaPaidCents-airtelPaidCents,
          subledgerRef: batch.batch_no,
          memo: 'Direct net payroll disbursement to employee beneficiaries',
        });
      }
      if (newlySettledSaCents > 0) {
        journalLines.push({
          accountCode: '1210',
          creditCents: newlySettledSaCents,
          subledgerRef: batch.batch_no,
          memo: 'Salary Advance set-off / netting from payroll batch',
        });
      }

      const commissionJournal = postJournal(db, {
        sourceModule: 'PAYROLL_FINANCING',
        sourceEventId: batch.id,
        description: `Payroll Batch ${batch.batch_no} release for ${batch.sme_name}`,
        postedBy: params.siscomApproverUserId,
        postingDate: disbursementDate,
        lines: journalLines,
      });

      // Year-1 Affiliate Commission Accrual (Payroll Overdraft eligible, 0.25%–1.00%)
      accrueCommissionForDisbursement(db, {
        source: { source_type: 'PAYROLL_JOURNAL', source_id: commissionJournal, source_ref: String(db.prepare('SELECT journal_no FROM journals WHERE id=?').get(commissionJournal)!.journal_no) },
        smeId: batch.sme_id,
        facilityId: batch.facility_id,
        productFamily: 'PAYROLL_FINANCING',
        disbursedPrincipalCents: totalDrawdownDelta,
        disbursementDateISO: disbursementDate,
        actorUserId: params.siscomApproverUserId,
      });
    }

    const releaser = financialAuditActor(db,params.siscomApproverUserId);
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'PAYROLL_BATCH', ?, ?, ?, ?)`
    ).run(
      newId('aud'),
      batch.batch_no,
      params.siscomApproverUserId, releaser.role, releaser.portal,
      batch.sme_id,
      finalStatus === 'PARTIALLY_DISBURSED' ? 'PAYROLL_BATCH_PARTIAL_RELEASE' : 'PAYROLL_BATCH_DISBURSED',
      batch.id,
      JSON.stringify({ status: finalStatus, newlyPaidTotalCents, newlySettledSaCents, failedCount, ...(params.recorded ? { paidBy: params.recorded.channel, references: [...new Set(params.recorded.refs.values())], datePaid: disbursementDate } : {}), effectiveMaturityDate: maturity.effectiveDueDate }),
      `Batch ${batch.batch_no} processed (${finalStatus})${params.recorded ? ` by ${params.recorded.channel === 'CHEQUE' ? 'cheque' : 'bank transfer'}` : ''}`,
      now
    );

    return getPayrollBatchDetails(db, batch.id);
  });
}

/**
 * Checks whether a Salary Advance is already settled (SA-07 duplicate recovery prevention)
 */
export function recoveryBalance(db: DatabaseSync, advanceId: string, principalCents: number): number {
  const row=db.prepare(`SELECT ${ADVANCE_REMAINING_CENTS_SQL} due FROM salary_advances a WHERE a.id=?`).get(advanceId);
  if(!row)throw new Error('Salary advance missing from the employer ledger.');
  return Math.min(principalCents, Number(row.due));
}

function closeRecoveryInvoices(db: DatabaseSync, advanceId: string) {
  db.prepare("UPDATE invoices SET paid_amount_cents = total_amount_cents, status = 'PAID' WHERE salary_advance_id = ? AND status NOT IN ('PAID','VOID')").run(advanceId);
}

export function payrollReservation(db: DatabaseSync, smeId: string, advanceId: string) {
  return db.prepare(
    `SELECT pb.batch_no FROM payroll_lines pl
     JOIN payroll_batches pb ON pb.id = pl.batch_id
     JOIN json_each(pl.linked_advance_ids) linked ON linked.value = ?
     WHERE pb.sme_id = ? AND pb.status IN ('PREPARED','SME_APPROVED','RELEASE_PENDING','PARTIALLY_DISBURSED')
     LIMIT 1`
  ).get(advanceId, smeId);
}

export const ADVANCE_REMAINING_CENTS_SQL = `CASE WHEN a.settlement_ref IS NULL AND a.status IN ('DISBURSED','EMPLOYER_OVERDUE') THEN
  MAX(0,a.requested_amount_cents - COALESCE((SELECT SUM(i.paid_amount_cents) FROM invoices i WHERE i.salary_advance_id=a.id AND i.status<>'VOID'),0))
  ELSE 0 END`;

export const ADVANCE_REMITTANCE_EVIDENCE_SQL = `
  (SELECT id FROM journals WHERE source_module='PAYMENTS' AND source_event_id=a.settlement_ref) AS recovery_journal_id,
  (SELECT journal_no FROM journals WHERE source_module='PAYMENTS' AND source_event_id=a.settlement_ref) AS recovery_journal_no,
  (SELECT jl.credit_cents FROM journals j JOIN journal_lines jl ON jl.journal_id=j.id
   WHERE j.source_module='PAYMENTS' AND j.source_event_id=a.settlement_ref AND jl.account_code='1210'
     AND jl.subledger_ref='SME:' || a.sme_id || '|' || a.advance_no) AS recovery_amount_cents,
  (SELECT r.id FROM reconciliation_entries r JOIN journals j ON r.matched_entity_type='JOURNAL' AND r.matched_entity_id=j.id
   WHERE j.source_module='PAYMENTS' AND j.source_event_id=a.settlement_ref AND r.direction='INBOUND' AND r.match_status='MATCHED') AS recovery_statement_id,
  (SELECT r.statement_ref FROM reconciliation_entries r JOIN journals j ON r.matched_entity_type='JOURNAL' AND r.matched_entity_id=j.id
   WHERE j.source_module='PAYMENTS' AND j.source_event_id=a.settlement_ref AND r.direction='INBOUND' AND r.match_status='MATCHED') AS recovery_statement_ref`;

/** A receipt belongs to the employer. Employee splits must exactly exhaust each older balance first. */
export function followsEmployerOrder(db:DatabaseSync,sme:string,parts:{id:string;amountCents:number}[]){
 const amounts=new Map(parts.map(p=>[p.id,p.amountCents]));
 let left=parts.reduce((n,p)=>n+p.amountCents,0);
 if(!left||amounts.size!==parts.length)return false;
 const rows=db.prepare(`SELECT a.id,${ADVANCE_REMAINING_CENTS_SQL} due FROM salary_advances a
   WHERE a.sme_id=? AND a.status IN ('DISBURSED','EMPLOYER_OVERDUE') AND a.settlement_ref IS NULL
   ORDER BY a.requested_at,a.advance_no,a.id`).all(sme);
 for(const row of rows){
   const used=Math.min(left,Number(row.due));
   if(!used)continue;
   if(amounts.get(String(row.id))!==used)return false;
   amounts.delete(String(row.id));left-=used;
   if(!left)break;
 }
 return left===0&&!amounts.size;
}

export function processEmployerSalaryAdvanceRemittance(
  db: DatabaseSync,
  params: {
    smeId: string;
    advanceIds: string[];
    allocations?: Map<string,{amountCents:number;balanceCents:number}>;
    statementId?: string;
    hold?: (statement:{id:string;value_date:string;amount_cents:number},items:Array<{id:string;advance_no:string;amountCents:number;remaining:number}>,revisions?:Revision[])=>boolean;
    channel: 'BANK_TRANSFER' | 'MPESA' | 'CHEQUE';
    reviseDraft?:boolean;
    externalRef: string;
    actorUserId: string;
    /** A bank payment recorded from its reference, when its statement line has not been imported. */
    bankPayment?: { date: string; recordedBy: string };
    /** A paybill payment already banked in suspense (2200), matched here by a person. */
    paybill?: { id: string; reconciliation_id: string; automatic?:boolean; priorReview?:boolean };
  }
) {
  const { smeId, channel, externalRef, actorUserId } = params;
  const now = nowNairobiISO();
  type Result = { advanceId: string; remainingCents?:number;journalNo?:string; status: 'ALLOCATED' | 'DUPLICATE_REJECTED'; reason: string; amountCents: number };
  return runInTx(db, () => {
    const results: Result[] = [];
    const candidates: Array<{ id: string; advance_no: string; amountCents: number; remaining:number }> = [];
    for (const id of new Set(params.advanceIds)) {
      const adv = db.prepare('SELECT id, advance_no, requested_amount_cents, status, settlement_ref FROM salary_advances WHERE sme_id=? AND id=?')
        .get(smeId, id) as { id: string; advance_no: string; requested_amount_cents: number; status: string; settlement_ref: string | null } | undefined;
      let reason = '';
      if (!adv) reason = 'Advance not found for this employer.';
      else if (adv.settlement_ref || adv.status.startsWith('SETTLED')) {
        reason = 'Already settled. Duplicate recovery blocked.';
        if (!db.prepare("SELECT id FROM work_items WHERE entity_id=? AND queue_type='RECONCILIATION_EXCEPTION' AND status='OPEN' AND title LIKE 'Duplicate Salary Advance recovery%'").get(id)) {
          db.prepare(`INSERT INTO work_items (id, queue_type, title, entity_type, entity_id, priority, assigned_role, status, created_at)
            VALUES (?, 'RECONCILIATION_EXCEPTION', ?, 'SALARY_ADVANCE', ?, 'HIGH', 'FINANCE_OFFICER', 'OPEN', ?)`)
            .run(newId('wrk'), 'Duplicate Salary Advance recovery attempted for ' + adv.advance_no, id, now);
        }
      } else if (!['DISBURSED','EMPLOYER_OVERDUE'].includes(adv.status)) reason = 'Only disbursed outstanding advances can receive a remittance.';
      else {
        const reserved = payrollReservation(db, smeId, id);
        const amountCents = recoveryBalance(db, id, adv.requested_amount_cents);
        if (reserved && !((params.reviseDraft || (params.paybill && !params.paybill.automatic)) && params.hold)) reason = 'Already reserved for payroll batch ' + reserved.batch_no;
        else if (!amountCents) reason = 'Recovery invoice already paid in full.';
        else {
          const requested=params.allocations?.get(id);
          const amount=requested?.amountCents??amountCents;
          if(params.allocations&&requested?.balanceCents!==amountCents)reason='Balance changed for '+adv.advance_no+'. Refresh and review the payment.';
          else if(!Number.isSafeInteger(amount)||amount<=0||amount>amountCents)reason='Invalid allocation for '+adv.advance_no+'.';
          else candidates.push({id,advance_no:adv.advance_no,amountCents:amount,remaining:amountCents-amount});
        }
      }
      if (reason) results.push({ advanceId:id, status:'DUPLICATE_REJECTED', reason, amountCents:0 });
    }

    if (!candidates.length) return results;
    const statement = (params.paybill ? db.prepare(`SELECT id,amount_cents,value_date FROM reconciliation_entries WHERE id=? AND channel='MPESA'
        AND direction='INBOUND' AND match_status='UNMATCHED' AND matched_entity_type='MPESA_C2B' AND matched_entity_id=?`)
      .all(params.paybill.reconciliation_id,params.paybill.id) : db.prepare(`SELECT r.id,r.amount_cents,r.value_date FROM reconciliation_entries r JOIN smes s ON s.id=?
      WHERE r.channel=? AND r.direction='INBOUND' AND upper(trim(r.statement_ref))=upper(?)
        AND r.match_status='UNMATCHED' AND r.matched_entity_id IS NULL
        AND lower(trim(r.counterparty)) IN (lower(trim(s.legal_name)),lower(trim(s.trading_name)))
        AND NOT EXISTS (SELECT 1 FROM smes other WHERE other.id<>s.id AND lower(trim(r.counterparty))
          IN (lower(trim(other.legal_name)),lower(trim(other.trading_name))))`)
      .all(smeId,channel,externalRef)) as Array<{ id:string; amount_cents:number; value_date:string }>;
    const accountCode = params.paybill ? '2200' : channel === 'MPESA' ? '1020' : '1010';
    const used = !params.paybill && db.prepare(`SELECT jl.id FROM journal_lines jl JOIN journals j ON j.id=jl.journal_id
      WHERE j.status='POSTED' AND jl.account_code=? AND jl.debit_cents>0 AND upper(trim(jl.subledger_ref))=upper(?) LIMIT 1`).get(accountCode,externalRef);
    const total = candidates.reduce((sum, adv) => sum + adv.amountCents, 0);
    let evidenceError = '';
    const byReference = !statement.length && !params.paybill && !params.statementId && channel === 'BANK_TRANSFER' && params.bankPayment;
    if (byReference) {
      evidenceError = bankReferenceError(db, externalRef) || '';
      statement.push({ id: '', amount_cents: total, value_date: byReference.date });
    }
    if (evidenceError) { /* keep the clearer reason */ }
    else if (results.length) evidenceError = 'Review the rejected selections and resubmit the outstanding advances.';
    else if (used) evidenceError = 'Payment reference already posted to the ledger.';
    else if (statement.length !== 1) evidenceError = params.paybill ? 'This payment is no longer waiting to be matched.' : 'Main Payments must have one unmatched inbound statement for this employer, channel and reference.';
    else if(params.statementId && statement[0].id!==params.statementId)evidenceError='Statement changed. Refresh and review the payment.';
    else if (statement[0].amount_cents !== total) evidenceError = 'Inbound statement amount must equal the selected remaining recovery amount.';
    if(!evidenceError&&!params.paybill?.priorReview&&!followsEmployerOrder(db,smeId,candidates))
      evidenceError='Apply this payment to the employer account, oldest outstanding advances first. Reserved advances need payroll review.';
    if (evidenceError) {
      for (const adv of candidates) results.push({ advanceId:adv.id, status:'DUPLICATE_REJECTED', reason:evidenceError, amountCents:0 });
      return results;
    }
    const evidence = statement[0]; // Matched in full before any balance is changed.
    const revisions=(params.reviseDraft||params.paybill&&!params.paybill.automatic)&&params.hold?revisionPlan(db,smeId,candidates):[];
    if(params.hold?.(evidence,candidates,revisions.length?revisions:undefined))return [];
    if(byReference){
      evidence.id=newId('rec');
      db.prepare(`INSERT INTO reconciliation_entries(id,statement_ref,channel,direction,value_date,counterparty,amount_cents,match_status,notes,imported_by,created_at)
        SELECT ?,?,'BANK_TRANSFER','INBOUND',?,legal_name,?,'UNMATCHED',?,?,? FROM smes WHERE id=?`)
        .run(evidence.id,externalRef,evidence.value_date,total,REFERENCE_ONLY,byReference.recordedBy,now,smeId);
    }
    const ref = params.allocations?'REM-ALLOC-'+evidence.id:'REM-' + externalRef + '-' + candidates[0].id;
    const journalId = postJournal(db, {
      sourceModule:'PAYMENTS', sourceEventId:ref,
      description:'Employer remittance ' + externalRef + ' for ' + candidates.map(adv => adv.advance_no).join(', '),
      postedBy:actorUserId, postingDate:params.paybill ? todayNairobiISO() : evidence.value_date,
      lines:[{ accountCode, debitCents:total, subledgerRef:externalRef, memo:params.paybill ? 'Paybill payment matched' : 'Employer remittance received' },
        ...candidates.map(adv => ({ accountCode:'1210', creditCents:adv.amountCents, subledgerRef:'SME:' + smeId + '|' + adv.advance_no, memo:adv.remaining?'Partial Salary Advance recovery':'Salary Advance receivable settled' }))],
    });
    const journal = db.prepare('SELECT journal_no FROM journals WHERE id=?').get(journalId)!;
    db.prepare(`UPDATE reconciliation_entries SET matched_entity_type='JOURNAL',matched_entity_id=?,matched_ref=?,
      variance_cents=0,match_status='MATCHED',reconciled_by=? WHERE id=?`).run(journalId,journal.journal_no,actorUserId,evidence.id);
    if (params.paybill) db.prepare("UPDATE mpesa_c2b_transactions SET allocation_status='ALLOCATED' WHERE id=?").run(params.paybill.id);
    const actor = params.paybill?.automatic && actorUserId==='SYSTEM:C2B' ? {role:'SYSTEM',portal:'ADMIN'} : financialAuditActor(db, actorUserId);
    for (const adv of candidates) {
      if(!adv.remaining){
        db.prepare(`UPDATE salary_advances SET status='SETTLED_BY_EMPLOYER_REMITTANCE',
          settlement_ref=?, settled_at=?, employer_followup_flag=0 WHERE id=? AND sme_id=?`).run(ref,now,adv.id,smeId);
        closeRecoveryInvoices(db,adv.id);
      }else{
        // Payroll deductions, future remittances and invoices all read the same
        // paid amount. A first partial payment needs a recovery invoice.
        const invoice=db.prepare("SELECT id FROM invoices WHERE salary_advance_id=? AND status<>'VOID'").get(adv.id);
        if(invoice){
          const result=db.prepare(`UPDATE invoices SET paid_amount_cents=paid_amount_cents+?,status='PARTIALLY_PAID'
            WHERE id=? AND obligor_id=? AND total_amount_cents-paid_amount_cents=?`)
            .run(adv.amountCents,invoice.id,smeId,adv.amountCents+adv.remaining);
          if(!result.changes)throw new Error('Recovery invoice balance changed. Review this advance.');
        }else{
          const inv=newId('inv'),today=todayNairobiISO();
          db.prepare(`INSERT INTO invoices(id,invoice_no,salary_advance_id,obligor_type,obligor_id,obligor_name,product_family,
            billing_period,issue_date,due_date,principal_due_cents,total_amount_cents,paid_amount_cents,status,notes,
            share_token,recipient_email,recipient_phone,line_items_json,created_by,created_at)
            SELECT ?,?,a.id,'SME',s.id,s.legal_name,'SALARY_ADVANCE',?,?,?,a.requested_amount_cents,a.requested_amount_cents,?,
              'PARTIALLY_PAID',?,?,s.primary_contact_email,s.primary_contact_phone,
              json_array(json_object('description','Salary advance recovery '||a.advance_no,'quantity',1,'unitPriceCents',a.requested_amount_cents,'amountCents',a.requested_amount_cents)),?,?
            FROM salary_advances a JOIN smes s ON s.id=a.sme_id WHERE a.id=?`)
            .run(inv,'INV-SA-'+inv.slice(4).toUpperCase(),today.slice(0,7),today,addCalendarDaysISO(today,7),adv.amountCents,
              'Partial recovery for '+adv.advance_no+' against '+externalRef,'rcinv_'+randomBytes(9).toString('hex'),actorUserId,now,adv.id);
        }
      }
      db.prepare('INSERT INTO advance_payment_allocations(statement_id,journal_id,advance_id,amount_cents,remaining_cents,actor_id,posted_at) VALUES(?,?,?,?,?,?,?)')
        .run(evidence.id,journalId,adv.id,adv.amountCents,adv.remaining,actorUserId,now);
      results.push({ advanceId:adv.id,status:'ALLOCATED',reason:adv.remaining?'Partially paid':'Settled by employer remittance',amountCents:adv.amountCents,remainingCents:adv.remaining,journalNo:String(journal.journal_no) });
      db.prepare(`INSERT INTO audit_events (id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,after_json,reason,created_at)
        VALUES (?,?,?,?,?,?,'SALARY_ADVANCE_REMITTANCE_ALLOCATED','SALARY_ADVANCE',?,?,?,?)`)
        .run(newId('aud'),externalRef,actorUserId,actor.role,actor.portal,smeId,adv.id,
          JSON.stringify({ externalRef, channel, journalId, statementId:evidence.id, amountCents:adv.amountCents, remainingCents:adv.remaining }),
          (adv.remaining?'Partially paid ':'Settled ') + adv.advance_no + ' against inbound statement ' + externalRef,now);
    }
    if(revisions.length)revisePreparedPayroll(db,revisions,smeId,externalRef,actorUserId,actor.role);
    if(params.paybill){
      const balance=db.prepare(`SELECT coalesce(sum(${ADVANCE_REMAINING_CENTS_SQL}),0) due FROM salary_advances a WHERE a.sme_id=?`).get(smeId)!;
      queueNotice(db,params.paybill.id,candidates[0].id,total,Number(balance.due));
    }
    return results;
  });
}

export function getPayrollBatchDetails(db: DatabaseSync, batchId: string) {
  const batch = db.prepare(`SELECT b.*,t.rate_bps,t.fee_bps,t.funded_cents,t.interest_cents,t.fee_cents,t.loan_due,t.loan_no FROM payroll_batches b LEFT JOIN (${payrollBills}) t ON t.batch_id=b.id WHERE b.id = ?`).get(batchId);
  const lines = db
    .prepare(`SELECT pl.*, (SELECT GROUP_CONCAT(a.advance_no, ', ') FROM json_each(pl.linked_advance_ids) j JOIN salary_advances a ON a.id=j.value AND a.employee_id=pl.employee_id) AS advance_refs, (SELECT p.channel FROM payment_instructions p WHERE p.source_type='PAYROLL_LINE' AND p.source_id=pl.id AND p.status='SUCCESS' LIMIT 1) AS paid_via, ns.period_label AS roster_period, ns.net_salary_cents AS roster_salary_cents, ns.roster_period_id FROM payroll_lines pl LEFT JOIN net_salary_snapshots ns ON ns.id = pl.salary_snapshot_id WHERE pl.batch_id = ? ORDER BY pl.employee_name ASC`)
    .all(batchId);
  const attempts=db.prepare(`SELECT t.source_id,t.id,t.status FROM mpesa_b2c_transactions t JOIN payroll_lines l ON l.id=t.source_id
    WHERE t.source_type='PAYROLL_LINE' AND l.batch_id=? ORDER BY t.rowid`).all(batchId);
  const latest=new Map(attempts.map(t=>[t.source_id,t]));
  for(const line of lines){
    const tx=latest.get(line.id);
    if(tx)Object.assign(line,{b2c_status:tx.status,b2c_attempt:tx.id});
  }
  if(batch?.status==='PREPARED'){
    batch.pending_payment_reviews=db.prepare(`SELECT count(*) n FROM manual_repayments p JOIN json_each(p.summary_json,'$.revisions') c
      WHERE p.borrower_id=? AND p.status='PENDING' AND json_extract(c.value,'$.batch')=?`).get(batch.sme_id,batch.batch_no)!.n;
    const lookup=db.prepare('SELECT * FROM '+payrollEmployees+' WHERE id=? AND sme_id=?');
    for(const l of lines){
      const emp=lookup.get(l.employee_id,batch.sme_id);
      if(emp)Object.assign(l,{destination:salaryDestination(emp)});
    }
  }
  return { batch, lines };
}
