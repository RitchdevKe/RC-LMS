import { beforeLoanError, closedPeriodError, pastDateError } from '../domain/loanDates.js';
import {bankSlip,MAX_SLIP_MB} from '../domain/bankSlip.js';
import {capabilityIn as canRevise} from '../domain/rbac.js';
import {payrollInvoice} from '../domain/payrollBilling.js';
import {paymentRegister} from '../domain/paymentRegister.js';
import {issueCredit} from '../domain/loanAccounts.js';
import {manualPayment,repaymentReview} from './manualRepayments.js';
import { qaAdvanceStatements } from '../domain/qaAdvanceStatements.js';
import { gateDecision } from '../domain/approvalControls.js';
import { RECEIPT_EVIDENCE_SELECT } from '../domain/receiptEvidence.js';
import { resolveDarajaConfig } from '../domain/mpesaStk.js';
import { settleSalaryAdvance } from '../domain/salaryAdvance.js';
import { FACILITY_COUNTERPARTY_SQL, REFERENCE_ONLY, applyDrawdownPayment, bankReferenceError, drawdownPaymentError, facilityStatement, matchFacilityStatement } from '../domain/drawdownSettlement.js';
import { payoutForBankLine, findOutboundEvidence, matchOutboundEvidence, reconResolveError, selfImportedEvidence } from '../domain/outboundEvidence.js';
import { approvalAccess } from '../middleware/approvalAccess.js';
import { facilityAgeing } from '../domain/facilityAgeing.js';
import { recordFacilityWriteOff } from './recordFacilityWriteOff.js';
import { allocateReceipt, recordInstalmentReceipt } from '../domain/instalments.js';
import { chargeCredits, receiptAllocation, applyFacilityPayment, invoicePaymentError, applyInvoicePayment } from '../domain/invoiceSettlement.js';
import { Router } from 'express';
import crypto from 'node:crypto';
import { allowsDemoData, getDb, newId, runInTx } from '../db/index.js';
import { hasCapability, isSubmoduleAllowed } from '../domain/rbac.js';
import { requireAuth, requireCapability, requirePortal, requireSubmodule } from '../middleware/auth.js';
import { ensureChartOfAccounts, getFinancialStatements, getTrialBalance, postJournal } from '../domain/ledgerEngine.js';
import { ADVANCE_REMAINING_CENTS_SQL, ADVANCE_REMITTANCE_EVIDENCE_SQL, followsEmployerOrder, payrollReservation, processEmployerSalaryAdvanceRemittance, recoveryBalance } from '../domain/payrollEngine.js';
import { getConfigNumber } from '../domain/salaryAdvance.js';
import { addCalendarDaysISO, kesToCents, nowNairobiISO, todayNairobiISO } from '../domain/money.js';
import { commissionVolumeByReferral, determineActivationYear } from '../domain/affiliateEngine.js';

function openDrawdowns(db: ReturnType<typeof getDb>) {
  return db.prepare('SELECT id, facility_id, drawdown_no, outstanding_cents FROM facility_drawdowns WHERE outstanding_cents > 0 ORDER BY effective_due_date, drawdown_no').all();
}

export const financeRouter = Router();
financeRouter.use(requireAuth, requirePortal('ADMIN'));
financeRouter.use('/repayments',repaymentReview);

function logFinanceAudit(
  db: ReturnType<typeof getDb>,
  req: { auth?: { userId: string; role: string } },
  opts: {
    auditId?: string;
    correlationId: string;
    action: string;
    entityType: string;
    entityId: string;
    reason: string;
    before?: unknown;
    after?: unknown;
    smeId?: string | null;
  }
) {
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    opts.auditId || newId('aud'),
    opts.correlationId,
    req.auth?.userId || 'SYSTEM',
    req.auth?.role || 'ADMIN',
    opts.smeId || null,
    opts.action,
    opts.entityType,
    opts.entityId,
    opts.before !== undefined ? JSON.stringify(opts.before) : null,
    opts.after !== undefined ? JSON.stringify(opts.after) : null,
    opts.reason,
    nowNairobiISO()
  );
}

function normalizeKenyaWhatsAppPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.startsWith('0') && digits.length === 10) return `254${digits.slice(1)}`;
  if (digits.startsWith('7') && digits.length === 9) return `254${digits}`;
  return digits;
}

function invoiceMailUrl(db:ReturnType<typeof getDb>,id:string,token:string){
  const raw=crypto.randomBytes(32).toString('hex');
  const digest=(v:string)=>crypto.createHash('sha256').update(v).digest('hex');
  db.prepare('INSERT INTO invoice_email_links VALUES(?,?,?,?)').run(digest(raw),id,digest(token),nowNairobiISO());
  return 'https://app.mkash.co.ke/email-invoice#'+raw;
}

function generateInvoiceShareToken(): string {
  return `rcinv_${crypto.randomBytes(9).toString('hex')}`;
}

financeRouter.get(
  '/payments',
  requireSubmodule('payments:inbound', 'payments:outbound', 'payments:invoices', 'payments:reconciliations', 'payments:commissions'),
  (_req, res) => {
  const db = getDb();
  const today = todayNairobiISO();

  const instructions = db
    .prepare(`SELECT pi.*, EXISTS(SELECT 1 FROM mpesa_b2c_transactions b WHERE b.instruction_id = pi.id) AS provider_managed
              FROM payment_instructions pi ORDER BY pi.created_at DESC, pi.id DESC`)
    .all();

  const receipts = db
    .prepare(
      `${RECEIPT_EVIDENCE_SELECT} ORDER BY r.created_at DESC,r.rowid DESC`
    )
    .all();

  const unsettledSalaryAdvances = db
    .prepare(
      `SELECT a.*, s.trading_name AS sme_name,
          (SELECT pb.batch_no FROM payroll_lines pl JOIN payroll_batches pb ON pb.id=pl.batch_id
             JOIN json_each(pl.linked_advance_ids) ids ON ids.value=a.id
             WHERE pb.sme_id=a.sme_id AND pb.status IN ('PREPARED','SME_APPROVED','RELEASE_PENDING','PARTIALLY_DISBURSED') LIMIT 1) reserved_batch,
          ${ADVANCE_REMAINING_CENTS_SQL} AS remaining_recovery_cents, ${ADVANCE_REMITTANCE_EVIDENCE_SQL}
         FROM salary_advances a
         JOIN smes s ON s.id = a.sme_id
         ORDER BY a.requested_at DESC`
    )
    .all();

  const facilities = db
    .prepare(
      `SELECT id, (SELECT account_no FROM facility_payment_accounts WHERE facility_id=facilities.id) account_no, facility_no, product_family, obligor_type, obligor_id, obligor_name,
              approved_limit_cents, disbursed_principal_cents, outstanding_principal_cents,
              interest_rate_bps, fee_bps, access_fee_bps, maintenance_fee_bps, next_due_date, status
       FROM facilities
       ORDER BY created_at DESC`
    )
    .all();

  const rawInvoices = db
    .prepare(
      `SELECT i.*, f.facility_no, (SELECT account_no FROM invoice_payment_accounts WHERE id=i.id) mpesaAccount
       FROM invoices i
       LEFT JOIN facilities f ON f.id = i.facility_id
       ORDER BY i.created_at DESC`
    )
    .all() as any[];

  const shareLogs = db
    .prepare(`SELECT * FROM invoice_share_logs ORDER BY created_at DESC, id DESC`)
    .all() as any[];

  const paybill = resolveDarajaConfig(db).shortcode;
  const invoices = rawInvoices.map((inv) => ({
    mpesaPaybill: paybill,
    ...inv,
    line_items: inv.line_items_json ? JSON.parse(inv.line_items_json) : [],
    share_logs: shareLogs.filter((l) => l.invoice_id === inv.id),
  }));

  const smes = db
    .prepare(
      `SELECT id, legal_name, trading_name, primary_contact_name, primary_contact_email, primary_contact_phone
       FROM smes ORDER BY legal_name ASC`
    )
    .all();

  const individuals = db
    .prepare(
      `SELECT id, full_name, email, phone
       FROM individual_customers ORDER BY full_name ASC`
    )
    .all();

  const reconciliations = db
    .prepare(`SELECT * FROM reconciliation_entries ORDER BY value_date DESC, created_at DESC`)
    .all();

  // GL Treasury Control Balances (1010 Bank, 1020 M-Pesa, 1030 Pending Cheques, 2110 Aff Payable, 2200 Suspense)
  const tb = getTrialBalance(db);
  const byCode = new Map(tb.accounts.map((a) => [a.code, a]));
  const glControls = {
    bankBalanceCents: byCode.get('1010')?.net_balance_cents ?? 0,
    mpesaFloatCents: byCode.get('1020')?.net_balance_cents ?? 0,
    pendingChequesCents: byCode.get('1030')?.net_balance_cents ?? 0,
    suspenseLiabilityCents: byCode.get('2200')?.net_balance_cents ?? 0,
    affiliatePayableCents: byCode.get('2110')?.net_balance_cents ?? 0,
    isLedgerBalanced: tb.isBalanced,
  };

  // Affiliates & Year-1 Payroll Overdraft + Salary Advance Portfolio Summary
  const rawAffiliates = db.prepare(`SELECT * FROM affiliates ORDER BY created_at DESC`).all() as any[];
  const referrals = db
    .prepare(
      `SELECT ar.*, a.full_name AS affiliate_name, a.affiliate_code, s.trading_name AS sme_name,
              s.activation_date AS sme_activation_date, s.referred_by_affiliate_id AS registered_partner_id
       FROM affiliate_referrals ar
       JOIN affiliates a ON a.id = ar.affiliate_id
       LEFT JOIN smes s ON s.id = ar.sme_id
       ORDER BY ar.created_at DESC`
    )
    .all() as any[];

  const commissions = db
    .prepare(
      `SELECT ca.*, (SELECT pi.provider_ref FROM payment_instructions pi WHERE pi.source_type = 'AFFILIATE_COMMISSION' AND pi.source_id = ca.id AND pi.status = 'SUCCESS' ORDER BY pi.created_at DESC LIMIT 1) AS payout_ref, a.full_name AS affiliate_name, a.affiliate_code, a.payout_channel, a.payout_account,
              s.trading_name AS business_name
       FROM commission_accruals ca
       JOIN affiliates a ON a.id = ca.affiliate_id
       JOIN smes s ON s.id = ca.sme_id
       ORDER BY ca.disbursement_date DESC, ca.created_at DESC`
    )
    .all() as any[];

  const approvedCounts = new Map<string, number>();
  for (const row of referrals) {
    if (row.sme_id && row.attribution_status === 'APPROVED') {
      approvedCounts.set(row.sme_id, (approvedCounts.get(row.sme_id) ?? 0) + 1);
    }
  }
  const volumeByReferral = commissionVolumeByReferral(db, today);
  const affiliates = rawAffiliates.map((aff) => {
    const isAffActive = aff.status === 'ACTIVE';
    const affRefs = referrals.filter((r) => r.affiliate_id === aff.id && r.attribution_status === 'APPROVED' && r.sme_id);
    let year1PayrollVolumeCents = 0;
    let year1SalaryAdvanceVolumeCents = 0;
    let year1ActiveSmes = 0;
    let expiredSmes = 0;

    for (const r of affRefs) {
      if (approvedCounts.get(r.sme_id) !== 1 || (r.registered_partner_id && r.registered_partner_id !== aff.id)) continue;
      const actDate = r.sme_activation_date || r.activation_date;
      const yr = actDate ? determineActivationYear(actDate, today) : 0;
      if (yr === 1 && isAffActive) {
        year1ActiveSmes++;
        const volume = volumeByReferral.get(r.id);
        year1PayrollVolumeCents += volume?.payroll ?? 0;
        year1SalaryAdvanceVolumeCents += volume?.advances ?? 0;
      } else if (yr > 1) {
        expiredSmes++;
      }
    }

    const affComms = commissions.filter((c) => c.affiliate_id === aff.id && c.status !== 'REVERSED');
    const totalAccruedCents = affComms.reduce((s, c) => s + Number(c.commission_amount_cents || 0), 0);
    const totalPaidCents = affComms
      .filter((c) => c.status === 'PAID')
      .reduce((s, c) => s + Number(c.commission_amount_cents || 0), 0);

    return {
      ...aff,
      year1ActiveSmes,
      expiredSmes,
      year1PayrollVolumeCents,
      year1SalaryAdvanceVolumeCents,
      year1EligiblePortfolioCents: year1PayrollVolumeCents + year1SalaryAdvanceVolumeCents,
      totalAccruedCents,
      totalPaidCents,
      pendingPayoutCents: Math.max(0, totalAccruedCents - totalPaidCents),
    };
  });

  const movements=paymentRegister(db).filter(row=>row.direction==='INBOUND'
    ?isSubmoduleAllowed(_req.auth!.access,'payments:inbound','payments:reconciliations')
    :isSubmoduleAllowed(_req.auth!.access,'payments:outbound','payments:reconciliations'));
  res.json({
    movements,
    instructions,
    receipts,
    openDrawdowns: openDrawdowns(db),
    unsettledSalaryAdvances,
    advancePayments: db.prepare(`SELECT x.statement_id,x.amount_cents,x.remaining_cents,x.posted_at,
        a.sme_id,a.advance_no,a.employee_name,s.legal_name,r.channel,r.statement_ref,r.value_date,
        j.journal_no,j.status journal_status FROM advance_payment_allocations x
        JOIN salary_advances a ON x.advance_id=a.id JOIN smes s ON a.sme_id=s.id
        JOIN reconciliation_entries r ON r.id=x.statement_id JOIN journals j ON j.id=x.journal_id
        ORDER BY x.posted_at DESC,a.requested_at,a.id`).all(),
    facilities,
    invoices,
    smes,
    individuals,
    reconciliations,
    glControls,
    affiliates,
    referrals,
    commissions,
  });
});

/**
 * Record an Inbound Repayment from Admin Treasury (Bank EFT, M-Pesa Paybill, or Cheque)
 * - Cheque -> PENDING_CLEARING (DR 1030 / CR 2200; does not reduce facility until cleared)
 * - Bank/M-Pesa -> CLEARED immediately, reduces facility outstanding & posts balanced GL
 * - Optional invoiceId updates invoice paid_amount_cents and status
 */
financeRouter.post(
  '/payments/inbound',
  requireSubmodule('payments:inbound', 'collections:arrears','payroll:maturity','loans:register','loans:payroll-financing','loans:working-capital','loans:digital-infra'),
  requireCapability('canPay'),
  manualPayment('LOAN',(req, res, hold, review) => {
    const { facilityId, channel, externalRef, amountKes, valueDate, proofNotes, invoiceId:inputInvoice, drawdownId } = req.body as {
      facilityId: string;
      channel: 'BANK_TRANSFER' | 'MPESA' | 'CHEQUE';
      externalRef: string;
      amountKes: number;
      valueDate?: string;
      proofNotes?: string;
      invoiceId?: string;
      drawdownId?: string;
    };
    const parsedAmt = Number(amountKes);
    if (!facilityId || !['BANK_TRANSFER', 'MPESA', 'CHEQUE'].includes(channel) || !externalRef?.trim() || !Number.isFinite(parsedAmt) || parsedAmt <= 0) {
      res.status(400).json({ error: 'facilityId, valid channel, externalRef, and positive finite amountKes are required.' });
      return;
    }

    const db = getDb();
    const fac = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(facilityId) as any;
    if (!fac) {
      res.status(404).json({ error: 'Facility not found.' });
      return;
    }
    if (fac.status === 'WRITTEN_OFF' || fac.status === 'SETTLED') {
      res.status(400).json({ error: `Facility ${fac.facility_no} is ${fac.status} and cannot receive inbound repayments.` });
      return;
    }

    const tab=({PAYROLL_FINANCING:'loans:payroll-financing',WORKING_CAPITAL:'loans:working-capital',DIGITAL_INFRASTRUCTURE:'loans:digital-infra'} as Record<string,string>)[fac.product_family]||'loans:register';
    if(!review&&!(fac.product_family==='PAYROLL_FINANCING'&&isSubmoduleAllowed(req.auth!.access,'payroll:maturity'))&&!isSubmoduleAllowed(req.auth!.access,tab,'loans:register','payments:inbound','collections:arrears'))return void res.sendStatus(403);
    const amountCents = kesToCents(parsedAmt);
    const linked=payrollInvoice(db,fac.id,drawdownId);
    const invoiceId=inputInvoice || (linked && String(linked.id));
    if(linked && invoiceId!==linked.id || invoiceId && !linked && db.prepare('SELECT 1 FROM payroll_batch_terms WHERE loan_invoice_id=?').get(invoiceId))
      return void res.status(400).json({error:'Select the payroll invoice and its matching drawdown.'});
    if(linked)req.body.invoiceId=invoiceId;
    const invoice = invoiceId ? db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId) : null;
    const error = invoiceId && invoicePaymentError(invoice, fac.id, amountCents);
    if (error) return void res.status(400).json({ error });
    const allocation = allocateReceipt(db, fac, invoice, amountCents, valueDate && /^\d{4}-\d\d-\d\d$/.test(valueDate) ? valueDate : undefined);
    if (!Number.isSafeInteger(amountCents) || amountCents < 1 || parsedAmt !== amountCents / 100) {
      res.status(400).json({ error: 'Enter a positive amount in whole cents.' });
      return;
    }
    const drawdownError = drawdownPaymentError(db,fac.id,drawdownId,allocation.principalCents);
    if (drawdownError) return void res.status(400).json({error:drawdownError});
    const outstandingCents = Number(fac.outstanding_principal_cents || 0);
    if (allocation.principalCents > outstandingCents) {
      res.status(400).json({
        error: allocation.plan ? `Clearing this loan on that date takes KES ${(allocation.plan.payoffCents / 100).toFixed(2)}, which is less than the amount entered.`
          : `Inbound amount (${parsedAmt} KES) exceeds facility outstanding principal (${outstandingCents / 100} KES).`,
      });
      return;
    }
    const slip=bankSlip(req.body.bankSlip)?.meta;
    if(req.body.bankSlip!==undefined&&(!slip||channel!=='BANK_TRANSFER'))return void res.status(400).json({error:`Use a valid PDF, JPG or PNG bank slip up to ${MAX_SLIP_MB} MB.`});
    const now = nowNairobiISO();
    const vDate = valueDate || todayNairobiISO();
    if(!/^\d{4}-\d\d-\d\d$/.test(vDate)||!Number.isFinite(Date.parse(vDate))||new Date(vDate).toISOString().slice(0,10)!==vDate||vDate>todayNairobiISO())return void res.status(400).json({error:'Enter a valid payment date no later than today.'});
    const dateIssue=beforeLoanError(fac,vDate)||closedPeriodError(db,vDate);
    if(dateIssue)return void res.status(400).json({error:dateIssue});
    req.body.valueDate=vDate;
    const isCheque = channel === 'CHEQUE';

    return runInTx(db, () => {
      const existing = db.prepare('SELECT receipt_no FROM payment_receipts WHERE channel = ? AND external_ref = ? COLLATE NOCASE').get(channel, externalRef.trim());
      if (existing) {
        res.status(409).json({ error: 'This payment reference is already recorded on receipt ' + existing.receipt_no + '.' });
        return;
      }
      const statement = isCheque ? undefined : facilityStatement(db,fac.id,'INBOUND',channel,externalRef.trim(),amountCents,vDate,undefined,
        channel==='BANK_TRANSFER'&&!req.body.statementId?undefined:review||!req.body.statementId?req.auth!.userId:undefined);
      // A bank payment needs its reference and a second person's approval. Its statement line can be imported later.
      const refIssue = channel==='BANK_TRANSFER' && !statement && !req.body.statementId ? bankReferenceError(db,externalRef) : null;
      if (refIssue) return void res.status(409).json({error:refIssue});
      if (!isCheque && !statement && (channel!=='BANK_TRANSFER' || req.body.statementId)) return void res.status(409).json({error:selfImportedEvidence(db,externalRef,req.auth!.userId) || 'Import one unmatched inbound statement with this reference, borrower, channel, value date and amount in Main Payments.'});
      if(req.body.statementId&&statement?.id!==req.body.statementId)return void res.status(409).json({error:'Statement changed. Review the payment.'});
      req.body.valueDate=vDate;
      if(hold({...(slip?{slip}:{}),reference:externalRef.trim(),channel,amount:amountCents,date:vDate,borrowerId:fac.obligor_id,borrower:fac.obligor_name,
        family:fac.product_family,statement:statement?String(statement.id):undefined,invoice:invoice?String(invoice.invoice_no):undefined,
        drawdown:drawdownId?String(db.prepare('SELECT drawdown_no FROM facility_drawdowns WHERE id=?').get(drawdownId)?.drawdown_no):undefined,
        ...(allocation.plan?{instalment:{expected:allocation.plan.expectedNowCents,interest:allocation.interestCents-allocation.maintenanceCents,...(allocation.maintenanceCents?{maintenance:allocation.maintenanceCents}:{}),principal:allocation.principalCents,...(amountCents>=allocation.plan.payoffCents?{clears:true}:{})}}:{}),
        items:[{ref:fac.facility_no,name:fac.obligor_name,amount:amountCents,balance:outstandingCents}]}))return;
      const cnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM payment_receipts`).get() as { cnt: number }).cnt;
      const rcpId = newId('rcp');
      const rcpNo = `RCP-${vDate.slice(0, 4)}-${String(cnt + 1).padStart(4, '0')}`;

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
        isCheque ? 'PENDING_CLEARING' : 'CLEARED',
        isCheque ? 0 : amountCents,
        proofNotes || `Inbound ${channel} recorded by Treasury`,
        review!,
        isCheque ? null : req.auth!.userId,
        now
      );

      if (invoiceId) db.prepare('UPDATE payment_receipts SET invoice_id = ? WHERE id = ?').run(invoiceId, rcpId);
      if (statement) matchFacilityStatement(db,String(statement.id),'PAYMENT_RECEIPT',rcpId,rcpNo,req.auth!.userId);
      if (isCheque) {
        postJournal(db, {
          sourceModule: 'PAYMENTS',
          sourceEventId: rcpId,
          description: `Uncleared Cheque ${externalRef.trim()} (${rcpNo}) received from ${fac.obligor_name}`,
          postedBy: req.auth!.userId,
          postingDate: vDate,
          lines: [
            { accountCode: '1030', debitCents: amountCents, subledgerRef: externalRef.trim(), memo: 'Cheque pending clearing' },
            { accountCode: '2200', creditCents: amountCents, subledgerRef: rcpNo, memo: 'Unallocated cheque suspense' },
          ],
        });
      } else {
        applyFacilityPayment(db, fac, allocation);
        if (drawdownId && allocation.principalCents) applyDrawdownPayment(db,fac.id,drawdownId,allocation.principalCents);
        recordInstalmentReceipt(db, fac.id, rcpId, allocation, amountCents, vDate);
        const cashAcct = channel === 'MPESA' ? '1020' : '1010';
        postJournal(db, {
          sourceModule: 'PAYMENTS',
          sourceEventId: rcpId,
          description: `Inbound ${channel} ${externalRef.trim()} (${rcpNo}) allocated to ${fac.facility_no}`,
          postedBy: req.auth!.userId,
          postingDate: vDate,
          lines: [
            { accountCode: cashAcct, debitCents: amountCents, subledgerRef: externalRef.trim(), memo: `Inbound ${channel} settlement` },
            ...allocation.credits,
          ],
        });

        if (invoice) applyInvoicePayment(db, invoice, amountCents);
      }

      logFinanceAudit(db, req, {
        correlationId: rcpNo,
        action: isCheque ? 'INBOUND_CHEQUE_LOGGED' : 'INBOUND_PAYMENT_RECORDED',
        entityType: 'PAYMENT_RECEIPT',
        entityId: rcpId,
        smeId: fac.obligor_type === 'SME' ? fac.obligor_id : null,
        after: { receiptNo: rcpNo, facilityId: fac.id, channel, amountCents, externalRef: externalRef.trim() },
        reason: `Recorded inbound ${channel} receipt ${rcpNo} against ${fac.facility_no}`,
      });

      res.status(201).json({
        receipt: db.prepare(`SELECT * FROM payment_receipts WHERE id = ?`).get(rcpId),
        facility: db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(fac.id),
      });
    });
  })
);

/**
 * Idempotent Retry / Execute for FAILED or QUEUED Outbound Payment Instructions
 */
financeRouter.post(
  '/payments/outbound/:id/retry',
  requireSubmodule('payments:outbound'),
  requireCapability('canPay'),
  (req, res) => {
    const payId = String(req.params.id);
    const db = getDb();
    const pi = db.prepare(`SELECT * FROM payment_instructions WHERE id = ?`).get(payId) as any;
    if (!pi) {
      res.status(404).json({ error: 'Payment instruction not found.' });
      return;
    }
    if (!['FAILED', 'QUEUED', 'UNKNOWN'].includes(pi.status)) {
      res.status(400).json({ error: `Instruction is already ${pi.status} and cannot be retried.` });
      return;
    }
    const now = nowNairobiISO();
    if (pi.direction !== 'OUTBOUND' || ['PAYROLL_BATCH', 'PAYROLL_LINE', 'AFFILIATE_COMMISSION'].includes(pi.source_type)) {
      res.status(409).json({ error: 'Confirm this instruction through its originating payment workflow.' });
      return;
    }
    if (db.prepare('SELECT 1 FROM mpesa_b2c_transactions WHERE instruction_id = ?').get(payId)) {
      res.status(409).json({ error: 'This payout requires a Daraja result or reconciliation.' });
      return;
    }
    const providerRef = typeof req.body?.providerRef === 'string' ? req.body.providerRef.trim() : '';
    if (!providerRef) {
      res.status(400).json({ error: 'An external provider settlement reference is required.' });
      return;
    }
    if (pi.source_type === 'SALARY_ADVANCE') {
      try {
        return void res.json({ instruction:settleSalaryAdvance(db,payId,providerRef,req.auth!.userId) });
      } catch (err) {
        return void res.status(400).json({ error:err instanceof Error ? err.message : 'Unable to settle salary advance.' });
      }
    }
    if (db.prepare('SELECT 1 FROM payment_instructions WHERE id != ? AND channel = ? AND provider_ref = ? COLLATE NOCASE AND status = ?').get(payId, pi.channel, providerRef, 'SUCCESS')) {
      res.status(409).json({ error: 'That settlement reference is already recorded on another instruction.' });
      return;
    }
    // A payout is confirmed only against the bank's or M-Pesa's own record of it, not a typed reference.
    const evidence = findOutboundEvidence(db, providerRef, pi.channel === 'MPESA_B2C' ? 'MPESA' : pi.channel, Number(pi.amount_cents),
      String(pi.counterparty_name), String(pi.account_ref), req.auth!.userId);
    if (!evidence) {
      res.status(409).json({ error: selfImportedEvidence(db, providerRef, req.auth!.userId) ||
        'Import the outbound statement line for this payee, amount and reference before confirming the payout.' });
      return;
    }
    runInTx(db, () => {
      matchOutboundEvidence(db, evidence.id, payId, req.auth!.userId);
      db.prepare("UPDATE payment_instructions SET status = 'SUCCESS', provider_ref = ?, updated_at = ? WHERE id = ?").run(evidence.statement_ref, now, payId);
      logFinanceAudit(db, req, {
        correlationId: providerRef,
        action: 'OUTBOUND_SETTLEMENT_CONFIRMED',
        entityType: 'PAYMENT_INSTRUCTION',
        entityId: payId,
        before: { status: pi.status },
        after: { status: 'SUCCESS', providerRef },
        reason: `Operator confirmed external settlement of ${pi.source_type} instruction ${payId} with reference ${providerRef}`,
      });
    });
    res.json({ instruction: db.prepare(`SELECT * FROM payment_instructions WHERE id = ?`).get(payId) });
  }
);

/**
 * Generate a full itemised invoice:
 * - Supports Facility Billing (Principal, Monthly Interest, Processing, Access & Maintenance Fees)
 * - Supports Custom / Ad-hoc SME, Individual, or Custom Customer Invoices with multi-line items
 * - Automatically generates a cryptographic share_token for Email / WhatsApp / SMS / Direct Link sharing
 */
financeRouter.post(
  '/invoices',
  requireSubmodule('payments:invoices'),
  requireCapability('canAdd'),
  (req, res) => {
  const {
    facilityId,
    obligorType,
    obligorId,
    obligorName,
    productFamily,
    billingPeriod,
    issueDate,
    dueDate,
    principalDueKes,
    interestDueKes,
    processingFeeKes,
    accessFeeKes,
    maintenanceFeeKes,
    lineItems,
    recipientEmail,
    recipientPhone,
    status,
    notes,
  } = req.body as {
    facilityId?: string;
    obligorType?: 'SME' | 'INDIVIDUAL' | 'CUSTOM';
    obligorId?: string;
    obligorName?: string;
    productFamily?: string;
    billingPeriod?: string;
    issueDate?: string;
    dueDate?: string;
    principalDueKes?: number;
    interestDueKes?: number;
    processingFeeKes?: number;
    accessFeeKes?: number;
    maintenanceFeeKes?: number;
    lineItems?: Array<{ description: string; quantity: number; unitPriceKes: number }>;
    recipientEmail?: string;
    recipientPhone?: string;
    status?: 'DRAFT' | 'ISSUED';
    notes?: string;
  };

  const db = getDb();
  let resolvedFacilityId: string | null = null;
  let resolvedObligorType: string = obligorType || 'SME';
  let resolvedObligorId: string = obligorId || 'custom';
  let resolvedObligorName: string = obligorName?.trim() || '';
  let resolvedProductFamily: string = productFamily || 'WORKING_CAPITAL';
  let resolvedEmail: string | null = recipientEmail?.trim() || null;
  let resolvedPhone: string | null = recipientPhone?.trim() || null;
  let defaultDueDate: string | null = null;
  let defaultNotes = 'Itemised MKASH billing statement';

  if (facilityId) {
    const fac = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(facilityId) as any;
    if (!fac) {
      res.status(404).json({ error: 'Facility not found.' });
      return;
    }
    resolvedFacilityId = fac.id;
    resolvedObligorType = fac.obligor_type;
    resolvedObligorId = fac.obligor_id;
    resolvedObligorName = fac.obligor_name;
    resolvedProductFamily = fac.product_family;
    defaultDueDate = fac.next_due_date || null;
    defaultNotes = `Monthly billing statement (${(Number(fac.interest_rate_bps || 0) / 100).toFixed(2)}% p.m.)`;
  }

  // Auto-fill recipient contact details from SME / Individual registry when not explicitly overridden
  if (resolvedObligorType === 'SME' && resolvedObligorId && resolvedObligorId !== 'custom') {
    const sme = db
      .prepare(`SELECT legal_name, trading_name, primary_contact_email, primary_contact_phone FROM smes WHERE id = ?`)
      .get(resolvedObligorId) as
      | { legal_name: string; trading_name: string; primary_contact_email: string; primary_contact_phone: string }
      | undefined;
    if (!sme) return void res.status(400).json({ error: 'Registered SME not found.' });
    resolvedObligorName = sme.trading_name || sme.legal_name;
    resolvedEmail = resolvedEmail || sme.primary_contact_email || null;
    resolvedPhone = resolvedPhone || sme.primary_contact_phone || null;
  } else if (resolvedObligorType === 'INDIVIDUAL' && resolvedObligorId && resolvedObligorId !== 'custom') {
    const ind = db
      .prepare(`SELECT full_name, email, phone FROM individual_customers WHERE id = ?`)
      .get(resolvedObligorId) as { full_name: string; email: string; phone: string } | undefined;
    if (!ind) return void res.status(400).json({ error: 'Registered individual not found.' });
    resolvedObligorName = ind.full_name;
    resolvedEmail = resolvedEmail || ind.email || null;
    resolvedPhone = resolvedPhone || ind.phone || null;
  }

  if (!['INDIVIDUAL', 'SME', 'CUSTOM'].includes(resolvedObligorType) || (resolvedObligorType !== 'CUSTOM' && resolvedObligorId === 'custom') || !resolvedObligorName) {
    res.status(400).json({ error: 'Select a facility, customer, or provide an obligor name.' });
    return;
  }

  const safeKes = (v: unknown) => {
    const n = Number(v ?? 0);
    if (!Number.isFinite(n) || n < 0) throw new Error('Invoice amounts must be finite non-negative numbers.');
    return n;
  };
  let pCents = 0;
  let iCents = 0;
  let fCents = 0;
  let aCents = 0;
  let mCents = 0;
  try {
    pCents = kesToCents(safeKes(principalDueKes));
    iCents = kesToCents(safeKes(interestDueKes));
    fCents = kesToCents(safeKes(processingFeeKes));
    aCents = kesToCents(safeKes(accessFeeKes));
    mCents = kesToCents(safeKes(maintenanceFeeKes));
  } catch (e: unknown) {
    res.status(400).json({ error: e instanceof Error ? e.message : 'Invalid invoice amount.' });
    return;
  }

  const cleanLineItems = Array.isArray(lineItems)
    ? lineItems
        .filter((li) => {
          if (!li || typeof li.description !== 'string') return false;
          const qty = li.quantity === undefined ? 1 : Number(li.quantity);
          const price = Number(li.unitPriceKes);
          return Boolean(li.description?.trim()) && Number.isFinite(qty) && qty > 0 && Number.isFinite(price) && price > 0;
        })
        .map((li) => {
          const qty = li.quantity === undefined ? 1 : Number(li.quantity);
          const unitCents = kesToCents(Number(li.unitPriceKes));
          return {
            description: li.description.trim(),
            quantity: qty,
            unitPriceCents: unitCents,
            amountCents: Math.round(qty * unitCents),
          };
        })
    : [];

  if (lineItems !== undefined && (!Array.isArray(lineItems) || (lineItems.length > 0 && cleanLineItems.length === 0))) {
    res.status(400).json({ error: 'Include at least one valid line item with a description, positive quantity and positive price.' });
    return;
  }
  const customItemsTotalCents = cleanLineItems.reduce((s, li) => s + li.amountCents, 0);
  const totalCents = pCents + iCents + fCents + aCents + mCents + customItemsTotalCents;

  if (!Number.isSafeInteger(totalCents) || totalCents <= 0) {
    res.status(400).json({ error: 'Invoice total amount must be greater than zero.' });
    return;
  }

  const today = todayNairobiISO();
  const now = nowNairobiISO();
  const cnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM invoices`).get() as { cnt: number }).cnt;
  const invId = newId('inv');
  const invNo = `INV-${today.slice(0, 4)}-${String(cnt + 1).padStart(4, '0')}`;
  const shareToken = generateInvoiceShareToken();
  const invStatus = status === 'DRAFT' ? 'DRAFT' : 'ISSUED';
  runInTx(db,()=>{

  db.prepare(
    `INSERT INTO invoices (
      id, invoice_no, facility_id, obligor_type, obligor_id, obligor_name, product_family,
      billing_period, issue_date, due_date, principal_due_cents, interest_due_cents,
      processing_fee_cents, access_fee_cents, maintenance_fee_cents, total_amount_cents,
      paid_amount_cents, status, notes, share_token, recipient_email, recipient_phone,
      line_items_json, share_count, created_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
  ).run(
    invId,
    invNo,
    resolvedFacilityId,
    resolvedObligorType,
    resolvedObligorId,
    resolvedObligorName,
    resolvedProductFamily,
    billingPeriod || today.slice(0, 7),
    issueDate || today,
    dueDate || defaultDueDate || addCalendarDaysISO(today, 30),
    pCents,
    iCents,
    fCents,
    aCents,
    mCents,
    totalCents,
    invStatus,
    notes?.trim() || defaultNotes,
    shareToken,
    resolvedEmail,
    resolvedPhone,
    cleanLineItems.length > 0 ? JSON.stringify(cleanLineItems) : null,
    req.auth!.userId,
    now
  );
  issueCredit(db,invId,req.auth!.userId);
  });

  const created = db
    .prepare(
      `SELECT i.*, f.facility_no FROM invoices i LEFT JOIN facilities f ON f.id = i.facility_id WHERE i.id = ?`
    )
    .get(invId) as any;

  logFinanceAudit(db, req, {
    correlationId: invNo,
    action: 'INVOICE_GENERATED',
    entityType: 'INVOICE',
    entityId: invId,
    smeId: resolvedObligorType === 'SME' && resolvedObligorId !== 'custom' ? resolvedObligorId : null,
    after: { invoiceNo: invNo, status: invStatus, totalCents },
    reason: `Generated ${invStatus} invoice ${invNo} for ${resolvedObligorName}`,
  });

  res.status(201).json({
    invoice: {
      ...created,
      line_items: cleanLineItems,
      share_logs: [],
    },
  });
});

/**
 * Share an Invoice via Email, WhatsApp, SMS Link, or Direct Copy Link
 * - Ensures cryptographic share_token exists
 * - Builds real public URL + ready-to-launch mailto:, wa.me, and sms: dispatch links
 * - Logs immutable share audit entry in invoice_share_logs and audit_events
 */
financeRouter.post(
  '/invoices/:id/share',
  requireSubmodule('payments:invoices'),
  requireCapability('canEdit'),
  (req, res) => {
    const invId = String(req.params.id);
    const { channel, recipient, customMessage, origin } = req.body as {
      channel: 'EMAIL' | 'WHATSAPP' | 'SMS' | 'LINK';
      recipient?: string;
      customMessage?: string;
      origin?: string;
    };
    if (!['EMAIL', 'WHATSAPP', 'SMS', 'LINK'].includes(channel)) {
      res.status(400).json({ error: 'channel must be EMAIL, WHATSAPP, SMS, or LINK.' });
      return;
    }

    const db = getDb();
    const inv = db
      .prepare(`SELECT i.*, f.facility_no FROM invoices i LEFT JOIN facilities f ON f.id = i.facility_id WHERE i.id = ?`)
      .get(invId) as any;
    if (!inv) {
      res.status(404).json({ error: 'Invoice not found.' });
      return;
    }
    if (inv.status === 'VOID') {
      res.status(400).json({ error: `Cannot share a VOID invoice (${inv.invoice_no}).` });
      return;
    }

  if(inv.status==='DRAFT' && inv.product_family==='WORKING_CAPITAL'){
    runInTx(db,()=>{
      db.prepare("UPDATE invoices SET status='ISSUED' WHERE id=? AND status='DRAFT'").run(invId);
      issueCredit(db,invId,req.auth!.userId);
    });
    Object.assign(inv,db.prepare('SELECT * FROM invoices WHERE id=?').get(invId));
  }
  const account=db.prepare('SELECT account_no FROM invoice_payment_accounts WHERE id=?').get(invId)?.account_no;
  let token: string = inv.share_token;
  if (!token) {
    token = generateInvoiceShareToken();
    db.prepare(`UPDATE invoices SET share_token = ? WHERE id = ?`).run(token, invId);
  }

  // Links sent to borrowers always point at MKASH's own site; a caller-supplied origin is honoured only for local demo data.
  const localOrigin = typeof origin === 'string' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(origin) ? origin : '';
  const baseOrigin = allowsDemoData(db) && localOrigin ? localOrigin : 'https://app.mkash.co.ke';
  const originalUrl = baseOrigin+'/invoice/'+token;
  const gatedUrl=()=>invoiceMailUrl(db,invId,token);
  const shareUrl=channel==='EMAIL'?gatedUrl():originalUrl;
  const balanceKes = Math.max(0, (Number(inv.total_amount_cents) - Number(inv.paid_amount_cents || 0)) / 100);
  const displayAmt = balanceKes.toLocaleString('en-KE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  const resolvedRecipient =
    recipient?.trim() ||
    (channel === 'EMAIL'
      ? inv.recipient_email || ''
      : channel === 'WHATSAPP' || channel === 'SMS'
      ? inv.recipient_phone || ''
      : 'Direct Share Link');

  if (channel !== 'LINK' && !resolvedRecipient) {
    res.status(400).json({ error: `Recipient ${channel === 'EMAIL' ? 'email address' : 'phone number'} is required.` });
    return;
  }

  const emailSubject = `MKASH Invoice ${inv.invoice_no} — KES ${displayAmt} (Due ${inv.due_date})`;
  const defaultBody = inv.status === 'PAID' ? `MKASH Invoice ${inv.invoice_no} has been paid in full. View: ${shareUrl}` :
    channel === 'SMS'
      ? `MKASH Invoice ${inv.invoice_no}: KES ${displayAmt} due ${inv.due_date}. Paybill ${resolveDarajaConfig(db).shortcode} Acct ${account}. View: ${shareUrl}`
      : `Hello ${inv.obligor_name},\n\nYour MKASH invoice ${inv.invoice_no} for KES ${displayAmt} (Due: ${inv.due_date}) is ready.\n\nView & download invoice: ${shareUrl}\n\nPayment Details:\n• M-Pesa Paybill: ${resolveDarajaConfig(db).shortcode} | Account: ${account}\n• Bank EFT: KCB Bank A/C 1102998811 (MKASH Settlement)\n\nThank you,\nMKASH Treasury`;

  const originalText=customMessage?.trim() || defaultBody;
  const emailText=originalText.replace(/https?:\/\/[^\s/]+\/invoice\/[\w-]+/gi,()=>channel==='EMAIL'?shareUrl:gatedUrl());
  const messageText=channel==='EMAIL'?emailText:originalText;
  const mailtoUrl = `mailto:${encodeURIComponent(channel === 'EMAIL' ? resolvedRecipient : inv.recipient_email || '')}?subject=${encodeURIComponent(emailSubject)}&body=${encodeURIComponent(emailText)}`;
  const waPhone = normalizeKenyaWhatsAppPhone(channel === 'WHATSAPP' ? resolvedRecipient : inv.recipient_phone || '');
  const whatsappUrl = waPhone
    ? `https://wa.me/${waPhone}?text=${encodeURIComponent(messageText)}`
    : `https://wa.me/?text=${encodeURIComponent(messageText)}`;
  const smsPhone = channel === 'SMS' ? resolvedRecipient : inv.recipient_phone || '';
  const smsUrl = `sms:${encodeURIComponent(smsPhone)}?body=${encodeURIComponent(messageText)}`;

  const now = nowNairobiISO();
  const logId = newId('ish');

  // If invoice was DRAFT, promote to ISSUED upon sharing
  const nextStatus = inv.status === 'DRAFT' ? 'ISSUED' : inv.status;
  db.prepare(
    `UPDATE invoices
     SET status = ?,
         last_shared_at = ?,
         share_count = COALESCE(share_count, 0) + 1,
         recipient_email = CASE WHEN ? = 'EMAIL' AND ? != '' THEN ? ELSE recipient_email END,
         recipient_phone = CASE WHEN ? IN ('WHATSAPP','SMS') AND ? != '' THEN ? ELSE recipient_phone END
     WHERE id = ?`
  ).run(
    nextStatus,
    now,
    channel,
    resolvedRecipient,
    resolvedRecipient,
    channel,
    resolvedRecipient,
    resolvedRecipient,
    invId
  );

  db.prepare(
    `INSERT INTO invoice_share_logs (id, invoice_id, channel, recipient, share_url, message_preview, delivery_status, shared_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'DISPATCHED', ?, ?)`
  ).run(logId, invId, channel, resolvedRecipient, shareUrl, messageText.slice(0, 320), req.auth!.fullName, now);

  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', 'INVOICE_SHARED', 'INVOICE', ?, ?, ?, ?)`
  ).run(
    newId('aud'),
    inv.invoice_no,
    req.auth!.userId,
    req.auth!.role,
    invId,
    JSON.stringify({ channel, recipient: resolvedRecipient, shareUrl }),
    `Shared invoice ${inv.invoice_no} via ${channel}`,
    now
  );

  res.status(201).json({
    shareUrl,
    emailSubject,
    messageText,
    mailtoUrl,
    whatsappUrl,
    smsUrl,
    shareLog: db.prepare(`SELECT * FROM invoice_share_logs WHERE id = ?`).get(logId),
    invoice: db.prepare(`SELECT * FROM invoices WHERE id = ?`).get(invId),
  });
});

/**
 * Record payment directly against an Invoice (creates payment receipt + posts balanced GL + updates invoice status)
 */
financeRouter.post(
  '/invoices/:id/record-payment',
  requireSubmodule('payments:invoices', 'payments:inbound'),
  requireCapability('canPay'),
  manualPayment('INVOICE',(req, res, hold, review) => {
    const invId = String(req.params.id);
    const { channel, externalRef, amountKes } = req.body as {
      channel: 'BANK_TRANSFER' | 'MPESA';
      externalRef: string;
      amountKes: number;
    };
    const parsedAmt = Number(amountKes);
    const ch = channel || 'BANK_TRANSFER';
    if (!externalRef?.trim() || !Number.isFinite(parsedAmt) || parsedAmt <= 0 || !['BANK_TRANSFER', 'MPESA'].includes(ch)) {
      res.status(400).json({ error: 'Valid channel (BANK_TRANSFER/MPESA), externalRef, and finite positive amountKes are required.' });
      return;
    }
    const db = getDb();
    ensureChartOfAccounts(db);
    const inv = db.prepare(`SELECT * FROM invoices WHERE id = ?`).get(invId) as any;
    if (!inv) {
      res.status(404).json({ error: 'Invoice not found.' });
      return;
    }
    if (['DRAFT', 'PAID', 'VOID'].includes(inv.status)) {
      res.status(400).json({ error: `Invoice is already ${inv.status}.` });
      return;
    }

    const amountCents = kesToCents(parsedAmt);
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents / 100 !== parsedAmt) {
      res.status(400).json({ error: 'Enter an amount in whole cents.' });
      return;
    }
    const balanceRemaining = Math.max(0, Number(inv.total_amount_cents || 0) - Number(inv.paid_amount_cents || 0));
    if (amountCents > balanceRemaining) {
      res.status(400).json({
        error: `Payment amount (${parsedAmt} KES) exceeds invoice balance due (${balanceRemaining / 100} KES).`,
      });
      return;
    }

    const today = review ? req.body.collectionDate : todayNairobiISO();
    req.body.collectionDate=today;
    const now = nowNairobiISO();

    return runInTx(db, () => {
      const fac = inv.facility_id
        ? (db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(inv.facility_id) as any)
        : null;
      if (fac && fac.status === 'WRITTEN_OFF') {
        res.status(400).json({ error: `Linked facility ${fac.facility_no} is WRITTEN_OFF.` });
        return;
      }

      const cashAccount = ch === 'MPESA' ? '1020' : '1010';
      const duplicate = db.prepare(
        `SELECT 1 FROM payment_receipts WHERE channel = ? AND UPPER(external_ref) = UPPER(?)
         UNION ALL SELECT 1 FROM journal_lines l JOIN journals j ON j.id = l.journal_id
         WHERE j.status='POSTED' AND l.debit_cents>0 AND l.account_code = ? AND UPPER(TRIM(l.subledger_ref)) = UPPER(?) LIMIT 1`
      ).get(ch, externalRef.trim(), cashAccount, externalRef.trim());
      if (duplicate) {
        res.status(409).json({ error: 'This payment reference has already been posted.' });
        return;
      }
      const paymentAuditId = newId('aud');
      let receiptRow: any = null;
      let journalId: string;
      if (fac) {
        const allocation = receiptAllocation(fac, inv, amountCents); // Invoice principal and fees are allocated together.
        const { principalCents } = allocation;
        if (principalCents > Number(fac.outstanding_principal_cents || 0)) {
          res.status(400).json({
            error: `Payment (${parsedAmt} KES) exceeds linked facility outstanding principal (${Number(fac.outstanding_principal_cents || 0) / 100} KES).`,
          });
          return;
        }
        const openDraws=db.prepare('SELECT id,drawdown_no,outstanding_cents FROM facility_drawdowns WHERE facility_id=? AND outstanding_cents>0').all(fac.id);
        const linkedDraw=db.prepare('SELECT d.id,d.drawdown_no FROM facility_drawdowns d JOIN payroll_batch_terms t ON t.batch_id=d.payroll_batch_id WHERE t.loan_invoice_id=? AND d.facility_id=?').get(inv.id,fac.id);
        const draw=linkedDraw ?? (principalCents>0&&openDraws.length===1&&openDraws[0].outstanding_cents===fac.outstanding_principal_cents?openDraws[0]:undefined);
        const invalidDraw=drawdownPaymentError(db,fac.id,draw?String(draw.id):undefined,principalCents);
        if(invalidDraw)return void res.status(400).json({error:invalidDraw+' Use Facilities to allocate the payment.'});
        if(hold({reference:externalRef.trim(),channel:ch,amount:amountCents,date:today,borrowerId:fac.obligor_id,drawdown:draw?String(draw.drawdown_no):undefined,
          borrower:fac.obligor_name,family:fac.product_family,invoice:inv.invoice_no,
          items:[{ref:fac.facility_no,name:inv.invoice_no,amount:amountCents,balance:balanceRemaining}]}))return;
        const cnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM payment_receipts`).get() as { cnt: number }).cnt;
        const rcpId = newId('rcp');
        const rcpNo = `RCP-${today.slice(0, 4)}-${String(cnt + 1).padStart(4, '0')}`;

        db.prepare(
          `INSERT INTO payment_receipts (
            id, receipt_no, facility_id, drawdown_id, obligor_type, obligor_id, obligor_name,
            channel, external_ref, amount_cents, value_date, clearing_status, allocated_cents,
            proof_notes, recorded_by, cleared_by, created_at
          ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'CLEARED', ?, ?, ?, ?, ?)`
        ).run(
          rcpId,
          rcpNo,
          fac.id,
          fac.obligor_type,
          fac.obligor_id,
          fac.obligor_name,
          ch,
          externalRef.trim(),
          amountCents,
          today,
          amountCents,
          `Settlement against ${inv.invoice_no}`,
          review!,
          req.auth!.userId,
          now
        );

        applyFacilityPayment(db, fac, allocation);
        if(draw)applyDrawdownPayment(db,fac.id,String(draw.id),principalCents);
        db.prepare('UPDATE payment_receipts SET invoice_id = ?,drawdown_id=? WHERE id = ?').run(inv.id,draw?.id??null,rcpId);

        journalId = postJournal(db, {
          sourceModule: 'INVOICE_SETTLEMENT',
          sourceEventId: rcpId,
          description: `Payment ${externalRef.trim()} against ${inv.invoice_no} (${fac.facility_no})`,
          postedBy: req.auth!.userId,
          postingDate: today,
          lines: [
            { accountCode: ch === 'MPESA' ? '1020' : '1010', debitCents: amountCents, subledgerRef: externalRef.trim(), memo: `Invoice ${inv.invoice_no} cash collection` },
            ...allocation.credits,
          ],
        });
        receiptRow = db.prepare(`SELECT * FROM payment_receipts WHERE id = ?`).get(rcpId);
      } else {
        const recoveryInvoice = inv.salary_advance_id;
        if (recoveryInvoice) {
          const advance = db.prepare('SELECT id, sme_id, requested_amount_cents, settlement_ref, status FROM salary_advances WHERE id = ? AND sme_id = ?').get(recoveryInvoice, inv.obligor_id) as { id: string; sme_id: string; requested_amount_cents: number; settlement_ref: string | null; status: string } | undefined;
          if (!advance || advance.settlement_ref || !['DISBURSED','EMPLOYER_OVERDUE'].includes(advance.status) || payrollReservation(db, advance.sme_id, advance.id)) {
            return void res.status(409).json({ error: 'This advance is settled, unavailable, or reserved for payroll.' });
          }
          if (!followsEmployerOrder(db,advance.sme_id,[{id:advance.id,amountCents}])) return void res.status(409).json({error:'Use the employer salary advance account to settle the oldest open advances first.'});
          const due = recoveryBalance(db, advance.id, advance.requested_amount_cents);
          if (amountCents > due) return void res.status(409).json({ error: 'Payment exceeds the outstanding advance.' });
          if(hold({reference:externalRef.trim(),channel:ch,amount:amountCents,date:today,borrowerId:advance.sme_id,
            borrower:inv.obligor_name,family:'SALARY_ADVANCE',invoice:inv.invoice_no,
            items:[{ref:String(db.prepare('SELECT advance_no FROM salary_advances WHERE id=?').get(advance.id)!.advance_no),name:inv.invoice_no,amount:amountCents,balance:due}]}))return;
          if (amountCents === due) {
            db.prepare(`UPDATE salary_advances SET status = 'SETTLED_BY_EMPLOYER_REMITTANCE', settlement_ref = ?, settled_at = ?, employer_followup_flag = 0 WHERE id = ?`)
              .run('INV-' + inv.invoice_no + '-' + externalRef.trim(), now, advance.id);
          }
        }
        journalId = postJournal(db, {
          sourceModule: 'INVOICE_SETTLEMENT',
          sourceEventId: paymentAuditId,
          description: `Direct invoice settlement ${externalRef.trim()} against ${inv.invoice_no}`,
          postedBy: req.auth!.userId,
          postingDate: today,
          lines: [
            { accountCode: ch === 'MPESA' ? '1020' : '1010', debitCents: amountCents, subledgerRef: externalRef.trim(), memo: `Invoice ${inv.invoice_no} cash collection` },
            ...(recoveryInvoice
              ? [{ accountCode: '1210', creditCents: amountCents, subledgerRef: `INV:${inv.invoice_no}`, memo: 'Settle Salary Advance employer recovery invoice' }]
              : chargeCredits(inv, inv.paid_amount_cents, amountCents)),
          ],
        });
      }

      const nextStatus = applyInvoicePayment(db, inv, amountCents);

      logFinanceAudit(db, req, {
        auditId: paymentAuditId,
        correlationId: inv.invoice_no,
        action: 'INVOICE_PAYMENT_RECORDED',
        entityType: 'INVOICE',
        entityId: inv.id,
        smeId: inv.obligor_type === 'SME' ? inv.obligor_id : null,
        after: { amountCents, channel: ch, externalRef: externalRef.trim(), nextStatus, journalId, receiptId: receiptRow?.id || null, salaryAdvanceId: inv.salary_advance_id },
        reason: `Allocated ${ch} payment ${externalRef.trim()} against ${inv.invoice_no}`,
      });

      res.json({
        invoice: db.prepare(`SELECT * FROM invoices WHERE id = ?`).get(inv.id),
        receipt: receiptRow,
      });
    });
  })
);

financeRouter.patch(
  '/invoices/:id/status',
  requireSubmodule('payments:invoices'),
  requireCapability('canEdit'),
  (req, res) => {
    const invId = String(req.params.id);
    const { status } = req.body as { status: 'ISSUED' | 'OVERDUE' | 'VOID' };
    if (!['ISSUED', 'OVERDUE', 'VOID'].includes(status)) {
      res.status(400).json({ error: 'status must be ISSUED, OVERDUE, or VOID.' });
      return;
    }
    const db = getDb();
    const existing = db.prepare(`SELECT * FROM invoices WHERE id = ?`).get(invId) as any;
    if (!existing) {
      res.status(404).json({ error: 'Invoice not found.' });
      return;
    }
    if (existing.status === 'PAID' || existing.status === 'VOID') {
      res.status(400).json({ error: `Cannot change status of a ${existing.status} invoice.` });
      return;
    }
    if (status === 'VOID' && Number(existing.paid_amount_cents || 0) > 0) {
      res.status(400).json({ error: 'Cannot void an invoice that already has recorded payments.' });
      return;
    }
    if (existing.status !== 'DRAFT' && status === 'ISSUED') {
      res.status(400).json({ error: `Cannot transition invoice from ${existing.status} back to ISSUED.` });
      return;
    }

    runInTx(db,()=>{
      db.prepare(`UPDATE invoices SET status = ? WHERE id = ?`).run(status, invId);
      if(status==='ISSUED')issueCredit(db,invId,req.auth!.userId);
    });
    logFinanceAudit(db, req, {
      correlationId: existing.invoice_no,
      action: 'INVOICE_STATUS_UPDATED',
      entityType: 'INVOICE',
      entityId: invId,
      before: { status: existing.status },
      after: { status },
      reason: `Updated invoice ${existing.invoice_no} status from ${existing.status} to ${status}`,
    });
    res.json({ invoice: db.prepare(`SELECT * FROM invoices WHERE id = ?`).get(invId) });
  }
);

/**
 * Bank / M-Pesa Statement Reconciliation Import & Auto-Matcher
 */
financeRouter.post(
  '/reconciliations/import',
  requireSubmodule('payments:reconciliations'),
  requireCapability('canImport'),
  (req, res) => {
    const { statementRef, channel, direction, valueDate, counterparty, amountKes, notes } = req.body as {
      statementRef: string;
      channel: 'BANK_TRANSFER' | 'MPESA' | 'CHEQUE' | 'AIRTEL';
      direction?: 'INBOUND' | 'OUTBOUND';
      valueDate?: string;
      counterparty: string;
      amountKes: number;
      notes?: string;
    };
    const parsedAmt = Number(amountKes);
    const ch = channel || 'BANK_TRANSFER';
    const dir = direction || 'INBOUND';
    if (
      !statementRef?.trim() ||
      !counterparty?.trim() ||
      !Number.isFinite(parsedAmt) ||
      parsedAmt <= 0 ||
      !['BANK_TRANSFER', 'MPESA', 'CHEQUE','AIRTEL'].includes(ch) ||
      (ch==='AIRTEL' && dir!=='OUTBOUND') ||
      !['INBOUND', 'OUTBOUND'].includes(dir)
    ) {
      res.status(400).json({ error: 'Valid statementRef, counterparty, channel, direction, and finite positive amountKes are required.' });
      return;
    }

    const db = getDb();
    const ref = statementRef.trim();
    const dup = db
      .prepare(
        `SELECT id FROM reconciliation_entries WHERE UPPER(statement_ref) = UPPER(?) AND channel = ? AND direction = ?`
      )
      .get(ref, ch, dir) as { id: string } | undefined;
    if (dup && ch === 'BANK_TRANSFER' && dir === 'INBOUND') {
      // The bank's own line for a payment already recorded from its reference confirms that payment.
      const kept = db.prepare('SELECT * FROM reconciliation_entries WHERE id=? AND notes=?').get(dup.id, REFERENCE_ONLY);
      if (kept) {
        const same = kept.amount_cents === kesToCents(parsedAmt) && db.prepare(`SELECT 1 FROM smes s JOIN smes p ON p.id=s.id WHERE lower(trim(s.legal_name))=lower(trim(?))
          AND lower(trim(?)) IN (lower(trim(p.legal_name)),lower(trim(p.trading_name)))`).get(String(kept.counterparty), counterparty.trim());
        if (!same) return void res.status(409).json({ error: `${ref} is already recorded as KES ${Number(kept.amount_cents) / 100} from ${kept.counterparty}. The bank line is different, so review that payment.` });
        runInTx(db, () => {
          db.prepare('UPDATE reconciliation_entries SET notes=?,imported_by=? WHERE id=?').run('Confirmed by the imported bank line dated ' + (valueDate || todayNairobiISO()) + '.', req.auth!.userId, dup.id);
          logFinanceAudit(db, req, { correlationId: ref, action: 'RECONCILIATION_IMPORTED', entityType: 'RECONCILIATION_ENTRY', entityId: dup.id,
            after: { statementRef: ref, matchStatus: 'MATCHED', varianceCents: 0 }, reason: 'Bank line confirms payment ' + ref });
        });
        return void res.status(201).json({ entry: db.prepare('SELECT * FROM reconciliation_entries WHERE id=?').get(dup.id) });
      }
    }
    if (dup) {
      res.status(409).json({ error: `Duplicate statement entry: ${ref} (${ch}/${dir}) was already imported.` });
      return;
    }

    const amountCents = kesToCents(parsedAmt);
    const vDate = valueDate || todayNairobiISO();
    const now = nowNairobiISO();

    let matchedEntityType: string | null = null;
    let matchedEntityId: string | null = null;
    let matchedRef: string | null = null;
    let varianceCents = amountCents;
    let matchStatus: 'MATCHED' | 'VARIANCE' | 'UNMATCHED' = 'UNMATCHED';

    if (dir === 'INBOUND') {
      const candidates = db.prepare(`SELECT p.id,p.receipt_no,p.amount_cents,p.clearing_status,
        (${FACILITY_COUNTERPARTY_SQL}) AS owner_matches,
        CASE WHEN p.channel='CHEQUE' THEN p.value_date<=? ELSE p.value_date=? END AS date_matches
        FROM payment_receipts p JOIN facilities f ON f.id=p.facility_id JOIN (SELECT ? AS counterparty) r
        WHERE upper(trim(p.external_ref))=upper(?) AND p.channel=? LIMIT 2`)
        .all(vDate,vDate,counterparty.trim(),ref,ch);
      const rcp = candidates.length===1 ? candidates[0] : undefined;
      if (rcp?.clearing_status==='CLEARED' && rcp.owner_matches && rcp.date_matches) {
        matchedEntityType = 'PAYMENT_RECEIPT';
        matchedEntityId = String(rcp.id);
        matchedRef = String(rcp.receipt_no);
        varianceCents = amountCents - Number(rcp.amount_cents);
        matchStatus = varianceCents === 0 && rcp.clearing_status === 'CLEARED' ? 'MATCHED' : 'VARIANCE';
      } else if (candidates.length === 0 && ch !== 'CHEQUE') {
        const payments = db.prepare(
          `SELECT j.id, j.journal_no, l.debit_cents, inv.invoice_no
           FROM journals j JOIN journal_lines l ON l.journal_id = j.id
           JOIN journal_lines credit ON credit.journal_id = j.id AND credit.credit_cents > 0
           JOIN invoices inv ON credit.subledger_ref = 'INV:' || inv.invoice_no
           WHERE j.source_module = 'INVOICE_SETTLEMENT' AND j.status = 'POSTED'
             AND l.account_code = ? AND UPPER(l.subledger_ref) = UPPER(?) AND l.debit_cents > 0
             AND (SELECT SUM(debit_cents - credit_cents) FROM journal_lines WHERE journal_id = j.id) = 0
           LIMIT 2`
        ).all(ch === 'MPESA' ? '1020' : '1010', ref) as Array<{ id: string; journal_no: string; debit_cents: number; invoice_no: string }>;
        if (payments.length === 1) {
          const payment = payments[0];
          matchedEntityType = 'JOURNAL';
          matchedEntityId = payment.id;
          matchedRef = payment.journal_no + ' / ' + payment.invoice_no;
          varianceCents = amountCents - payment.debit_cents;
          matchStatus = varianceCents === 0 ? 'MATCHED' : 'VARIANCE';
        }
      }
    } else {
      const pi = db
        .prepare(`SELECT id, source_type, amount_cents, status FROM payment_instructions WHERE UPPER(provider_ref) = UPPER(?) AND direction = 'OUTBOUND' AND channel = ? LIMIT 1`)
        .get(ref, ch === 'MPESA' ? 'MPESA_B2C' : ch) as { id: string; source_type: string; amount_cents: number; status: string } | undefined;
      if (pi) {
        matchedEntityType = 'PAYMENT_INSTRUCTION';
        matchedEntityId = pi.id;
        matchedRef = pi.id;
        // One bank transfer can pay a whole payroll, so compare with every salary on this reference.
        const paid = pi.source_type === 'PAYROLL_LINE' ? Number(db.prepare(`SELECT SUM(amount_cents) n FROM payment_instructions WHERE UPPER(provider_ref)=UPPER(?)
          AND direction='OUTBOUND' AND channel=? AND source_type='PAYROLL_LINE' AND status='SUCCESS'`).get(ref, ch === 'MPESA' ? 'MPESA_B2C' : ch)!.n || pi.amount_cents) : Number(pi.amount_cents);
        varianceCents = amountCents - paid;
        matchStatus = varianceCents === 0 && pi.status === 'SUCCESS' ? 'MATCHED' : 'VARIANCE';
      } else if (ch === 'BANK_TRANSFER') {
        const payout = payoutForBankLine(db, amountCents, counterparty.trim(), vDate);
        if (payout) {
          matchedEntityType = 'PAYMENT_INSTRUCTION';
          matchedEntityId = matchedRef = payout;
          varianceCents = 0;
          matchStatus = 'MATCHED';
        }
      }
    }

    const id = newId('rec');
    db.prepare(
      `INSERT INTO reconciliation_entries (
        id, statement_ref, channel, direction, value_date, counterparty, amount_cents,
        matched_entity_type, matched_entity_id, matched_ref, variance_cents, match_status,
        notes, reconciled_by, imported_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      ref,
      ch,
      dir,
      vDate,
      counterparty.trim(),
      amountCents,
      matchedEntityType,
      matchedEntityId,
      matchedRef,
      varianceCents,
      matchStatus,
      notes || (matchStatus === 'MATCHED' ? `Auto-matched to ${matchedRef}` : 'Imported from statement for treasury review'),
      matchStatus === 'MATCHED' ? req.auth!.userId : null,
      req.auth!.userId,
      now
    );

    logFinanceAudit(db, req, {
      correlationId: ref,
      action: 'RECONCILIATION_IMPORTED',
      entityType: 'RECONCILIATION_ENTRY',
      entityId: id,
      after: { statementRef: ref, matchStatus, varianceCents },
      reason: `Imported statement line ${ref} (${matchStatus})`,
    });

    res.status(201).json({ entry: db.prepare(`SELECT * FROM reconciliation_entries WHERE id = ?`).get(id) });
  }
);

financeRouter.post(
  '/reconciliations/:id/resolve',
  requireSubmodule('payments:reconciliations'),
  requireCapability('canResolve'),
  (req, res) => {
    const recId = String(req.params.id);
    const { notes, matchedEntityType, matchedEntityId, matchedRef } = req.body as {
      notes?: string;
      matchedEntityType?: string;
      matchedEntityId?: string;
      matchedRef?: string;
    };
    const db = getDb();
    const existing = db.prepare(`SELECT * FROM reconciliation_entries WHERE id = ?`).get(recId) as any;
    if (!existing) {
      res.status(404).json({ error: 'Reconciliation entry not found.' });
      return;
    }
    if (!notes?.trim()) {
      res.status(400).json({ error: 'Enter the resolution reason and supporting reference.' });
      return;
    }
    if (!['UNMATCHED', 'VARIANCE'].includes(existing.match_status)) {
      res.status(400).json({ error: `Reconciliation entry is already ${existing.match_status}.` });
      return;
    }
    if (matchedEntityType !== undefined && matchedEntityType !== 'PAYMENT_RECEIPT') {
      return void res.status(400).json({ error: 'Only a payment receipt can be linked when resolving a statement line.' });
    }
    const resolveError = reconResolveError(existing, req.auth!.userId, notes, matchedRef);
    if (resolveError) return void res.status(resolveError.startsWith('You imported') ? 403 : 400).json({ error: resolveError });

    if ((matchedEntityType || existing.matched_entity_type) === 'PAYMENT_RECEIPT') {
      const target = db.prepare(`SELECT p.id FROM payment_receipts p JOIN facilities f ON f.id=p.facility_id
        JOIN reconciliation_entries r ON r.id=?
        WHERE p.id=? AND r.direction='INBOUND' AND r.channel=p.channel
          AND upper(trim(r.statement_ref))=upper(trim(p.external_ref))
          AND r.amount_cents=p.amount_cents AND (CASE WHEN p.channel='CHEQUE' THEN r.value_date>=p.value_date ELSE r.value_date=p.value_date END)
          AND ${FACILITY_COUNTERPARTY_SQL}`).get(recId,matchedEntityId || existing.matched_entity_id);
      if (!target) return void res.status(409).json({error:'Receipt allocation requires matching owner, amount, date, channel and reference.'});
    }
    db.prepare(
      `UPDATE reconciliation_entries
       SET match_status = 'RESOLVED',
           matched_entity_type = COALESCE(?, matched_entity_type),
           matched_entity_id = COALESCE(?, matched_entity_id),
           matched_ref = COALESCE(?, matched_ref),
           variance_cents = 0,
           notes = ?,
           reconciled_by = ?
       WHERE id = ?`
    ).run(
      matchedEntityType || null,
      matchedEntityId || null,
      matchedRef || null,
      notes?.trim() || 'Resolved & verified by Treasury',
      req.auth!.userId,
      recId
    );

    logFinanceAudit(db, req, {
      correlationId: existing.statement_ref,
      action: 'RECONCILIATION_RESOLVED',
      entityType: 'RECONCILIATION_ENTRY',
      entityId: recId,
      before: { matchStatus: existing.match_status, varianceCents: existing.variance_cents },
      after: { matchStatus: 'RESOLVED', varianceCents: 0 },
      reason: notes?.trim() || `Resolved statement line ${existing.statement_ref}`,
    });

    res.json({ entry: db.prepare(`SELECT * FROM reconciliation_entries WHERE id = ?`).get(recId) });
  }
);

/**
 * Clear or Return an Uncleared Cheque (PF-06):
 * Moves funds from 1030 Cheques Pending Clearing + 2200 Suspense into 1010 Bank and reduces facility balance.
 */
financeRouter.post(
  '/receipts/:id/clear-cheque',
  approvalAccess('cheque', 'canApprove', 'payments:reconciliations', 'payments:inbound'),
  (req, res) => {
    const { action, invoiceId } = req.body as { action: 'CLEAR' | 'RETURN'; invoiceId?: string };
    if (action !== 'CLEAR' && action !== 'RETURN') {
      res.status(400).json({ error: "action must be explicitly 'CLEAR' or 'RETURN'." });
      return;
    }
    const db = getDb();
    const receipt = db.prepare(`SELECT * FROM payment_receipts WHERE id = ?`).get(String(req.params.id)) as
      | {
          id: string;
          receipt_no: string;
          invoice_id: string | null;
          facility_id: string | null;
          drawdown_id: string | null;
          value_date: string;
          channel: string;
          amount_cents: number;
          clearing_status: string;
          external_ref: string;
          proof_notes: string | null;
        }
      | undefined;

    if (!receipt) {
      res.status(404).json({ error: 'Receipt not found' });
      return;
    }
    if (receipt.channel !== 'CHEQUE') {
      res.status(400).json({ error: `Receipt ${receipt.receipt_no} is ${receipt.channel}, not a CHEQUE.` });
      return;
    }
    if (receipt.clearing_status !== 'PENDING_CLEARING') {
      res.status(400).json({ error: `Receipt is already ${receipt.clearing_status}` });
      return;
    }

    return runInTx(db, () => {
      const pending = db.prepare(`SELECT debit.subledger_ref AS asset_ref, credit.subledger_ref AS suspense_ref
        FROM journals j JOIN journal_lines debit ON debit.journal_id=j.id AND debit.account_code='1030' AND debit.debit_cents=?
        JOIN journal_lines credit ON credit.journal_id=j.id AND credit.account_code='2200' AND credit.credit_cents=?
        WHERE j.source_module='PAYMENTS' AND j.source_event_id=? AND j.status='POSTED'`)
        .get(receipt.amount_cents,receipt.amount_cents,receipt.id) as { asset_ref:string; suspense_ref:string } | undefined;
      if (!pending) return void res.status(409).json({error:'Original pending cheque journal is required before clearing or return.'});
      if (action === 'RETURN') {
        db.prepare(`UPDATE payment_receipts SET clearing_status = 'RETURNED', cleared_by = ? WHERE id = ?`).run(
          req.auth!.userId,
          receipt.id
        );
        db.prepare(
          `UPDATE reconciliation_entries SET match_status = 'RESOLVED', variance_cents = 0, notes = 'Cheque returned unpaid', reconciled_by = ? WHERE matched_entity_type='PAYMENT_RECEIPT' AND matched_entity_id = ?`
        ).run(req.auth!.userId, receipt.id);
        postJournal(db, {
          sourceModule: 'PAYMENTS',
          sourceEventId: `RET-${receipt.id}`,
          description: `Returned Cheque ${receipt.external_ref} (${receipt.receipt_no})`,
          postedBy: req.auth!.userId,
          lines: [
            { accountCode: '2200', debitCents: receipt.amount_cents, subledgerRef: pending.suspense_ref, memo: 'Reverse uncleared cheque suspense' },
            { accountCode: '1030', creditCents: receipt.amount_cents, subledgerRef: pending.asset_ref, memo: 'Cheque returned unpaid' },
          ],
        });
        logFinanceAudit(db, req, {
          correlationId: receipt.receipt_no,
          action: 'CHEQUE_RETURNED',
          entityType: 'PAYMENT_RECEIPT',
          entityId: receipt.id,
          before: { clearingStatus: 'PENDING_CLEARING' },
          after: { clearingStatus: 'RETURNED' },
          reason: `Returned unpaid cheque ${receipt.external_ref}`,
        });
        res.json({ receipt: db.prepare(`SELECT * FROM payment_receipts WHERE id = ?`).get(receipt.id) });
        return;
      }

      const fac = receipt.facility_id
        ? (db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(receipt.facility_id) as
            | {
                id: string;
                facility_no: string;
                product_family: string;
                obligor_type: string;
                status: string;
                outstanding_principal_cents: number;
              }
            | undefined)
        : undefined;

      if (!fac) {
        res.status(404).json({ error: `Target facility ${receipt.facility_id} not found for cheque clearance.` });
        return;
      }
      if (fac.status === 'WRITTEN_OFF') {
        res.status(400).json({ error: `Facility ${fac.facility_no} is WRITTEN_OFF and cannot clear a standard repayment.` });
        return;
      }
      const evidence = facilityStatement(db,fac.id,'INBOUND','CHEQUE',receipt.external_ref,receipt.amount_cents,receipt.value_date,
        { id:receipt.id, latestDate:todayNairobiISO() }, req.auth!.userId);
      if (!evidence) return void res.status(409).json({error:selfImportedEvidence(db,receipt.external_ref,req.auth!.userId) || 'Import a matching inbound cheque statement for the borrower and amount before clearing.'});
      if (receipt.invoice_id && invoiceId && receipt.invoice_id !== invoiceId) return void res.status(400).json({ error: 'Invoice differs from the recorded cheque.' });
      const taggedInvId = receipt.invoice_id || invoiceId;
      const invoice = taggedInvId ? db.prepare('SELECT * FROM invoices WHERE id = ?').get(taggedInvId) : null;
      const error = taggedInvId && invoicePaymentError(invoice, fac.id, receipt.amount_cents);
      if (error) return void res.status(400).json({ error });
      const allocation = allocateReceipt(db, fac, invoice, receipt.amount_cents, receipt.value_date);
      {
        const error = drawdownPaymentError(db, fac.id, receipt.drawdown_id, allocation.principalCents);
        if (error) return void res.status(400).json({ error });
      }
      if (allocation.principalCents > Number(fac.outstanding_principal_cents || 0)) {
        res.status(400).json({
          error: `Cheque amount (${Number(receipt.amount_cents) / 100} KES) exceeds the ${allocation.plan ? 'full loan balance' : 'remaining facility principal'} (${Number(allocation.plan?.payoffCents ?? fac.outstanding_principal_cents ?? 0) / 100} KES).`,
        });
        return;
      }

      db.prepare(
        `UPDATE payment_receipts SET clearing_status = 'CLEARED', allocated_cents = ?, cleared_by = ? WHERE id = ?`
      ).run(receipt.amount_cents, req.auth!.userId, receipt.id);

      db.prepare(
        `UPDATE reconciliation_entries SET match_status = CASE WHEN amount_cents = ? THEN 'MATCHED' ELSE 'VARIANCE' END,
          variance_cents = amount_cents - ?, notes = 'Cheque cleared & allocated', reconciled_by = ?, matched_ref=?, matched_entity_type='PAYMENT_RECEIPT', matched_entity_id=?
          WHERE id = ?`
      ).run(receipt.amount_cents, receipt.amount_cents, req.auth!.userId, receipt.receipt_no,receipt.id,evidence.id);

      applyFacilityPayment(db, fac, allocation);
      recordInstalmentReceipt(db, fac.id, receipt.id, allocation, receipt.amount_cents, receipt.value_date);

      if (receipt.drawdown_id && allocation.principalCents) {
        applyDrawdownPayment(db, fac.id, receipt.drawdown_id, allocation.principalCents);
      }

      if (invoice && taggedInvId) {
        applyInvoicePayment(db, invoice, receipt.amount_cents);
        db.prepare('UPDATE payment_receipts SET invoice_id = ? WHERE id = ?').run(taggedInvId, receipt.id);
      }

      postJournal(db, {
        sourceModule: 'PAYMENTS',
        sourceEventId: `CLR-${receipt.id}`,
        postingDate: String(evidence.value_date),
        description: `Cleared Cheque ${receipt.external_ref} (${receipt.receipt_no}) allocated to ${fac.facility_no}`,
        postedBy: req.auth!.userId,
        lines: [
          { accountCode: '1010', debitCents: receipt.amount_cents, subledgerRef: receipt.external_ref, memo: 'Cheque cleared to Bank account' },
          { accountCode: '1030', creditCents: receipt.amount_cents, subledgerRef: pending.asset_ref, memo: 'Clear pending cheque asset' },
          { accountCode: '2200', debitCents: receipt.amount_cents, subledgerRef: pending.suspense_ref, memo: 'Release cheque suspense' },
          ...allocation.credits,
        ],
      });

      logFinanceAudit(db, req, {
        correlationId: receipt.receipt_no,
        action: 'CHEQUE_CLEARED',
        entityType: 'PAYMENT_RECEIPT',
        entityId: receipt.id,
        before: { clearingStatus: 'PENDING_CLEARING', outstandingCents: fac.outstanding_principal_cents },
        after: { clearingStatus: 'CLEARED', outstandingCents: fac.outstanding_principal_cents - allocation.principalCents, invoiceId: taggedInvId || null },
        reason: `Cleared cheque ${receipt.external_ref} against ${fac.facility_no}`,
      });

      res.json({
        receipt: db.prepare(`SELECT * FROM payment_receipts WHERE id = ?`).get(receipt.id),
        facility: db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(fac.id),
      });
    });
  }
);

/**
 * Employer Salary Advance Remittance Allocation with Duplicate-Recovery Guard (SA-07)
 */
financeRouter.post(
  '/salary-advance-remittance',
  requireSubmodule('payments:inbound', 'collections:employer-followups','loans:salary-advance'),
  requireCapability('canPay'),
  manualPayment('ADVANCES',(req, res, hold, review) => {
    const { smeId, advanceIds, channel, externalRef } = req.body as {
      smeId: string;
      advanceIds: string[];
      channel: 'BANK_TRANSFER' | 'MPESA' | 'CHEQUE';
      externalRef: string;
    };
    if (typeof smeId !== 'string' || !smeId.trim() || !Array.isArray(advanceIds) || !advanceIds.length || !advanceIds.every(id => typeof id === 'string' && id.trim()) || typeof externalRef !== 'string' || !externalRef.trim() || (channel !== undefined && !['BANK_TRANSFER','MPESA','CHEQUE'].includes(channel))) {
      res.status(400).json({ error: 'smeId, advanceIds, and externalRef are required.' });
      return;
    }
    if(req.auth!.isPreview)return void res.status(403).json({error:'Preview cannot record payments.'});
    const {allocations,statementId}=req.body;
    const slip=bankSlip(req.body.bankSlip)?.meta;
    if(req.body.bankSlip!==undefined && (!slip || channel!=='BANK_TRANSFER'))
      return void res.status(400).json({error:`Use a valid PDF, JPG or PNG bank slip up to ${MAX_SLIP_MB} MB.`});
    if(channel==='CHEQUE' && (!statementId||!allocations||req.body.cleared!==true))
      return void res.status(400).json({error:'Confirm the cheque has cleared against a bank statement before crediting advances.'});
    const byReference=allocations!==undefined&&!statementId&&channel==='BANK_TRANSFER';
    if(byReference){
      const issue=pastDateError(req.body.valueDate,'payment date')||closedPeriodError(getDb(),req.body.valueDate);
      if(issue)return void res.status(400).json({error:issue});
    }
    const ids=advanceIds.map(id=>id.trim());
    const amounts=new Map<string,{amountCents:number;balanceCents:number}>();
    if(allocations!==undefined){
      if(!Array.isArray(allocations)||allocations.length!==ids.length||new Set(ids).size!==ids.length||
          !byReference&&(typeof statementId!=='string'||!statementId.trim())||!channel)
        return void res.status(400).json({error:'Select one statement and one allocation per advance.'});
      for(const row of allocations){
        if(!row||!ids.includes(row.advanceId)||amounts.has(row.advanceId)||!Number.isSafeInteger(row.amountCents)||
            row.amountCents<1||!Number.isSafeInteger(row.balanceCents)||row.amountCents>row.balanceCents)
          return void res.status(400).json({error:'Each amount must be positive and within its advance balance.'});
        amounts.set(row.advanceId,row);
      }
    }
    const results = processEmployerSalaryAdvanceRemittance(getDb(), {
      ...(allocations!==undefined?{allocations:amounts,statementId}:{}),
      ...(byReference?{bankPayment:{date:req.body.valueDate,recordedBy:review||req.auth!.userId}}:{}),
      reviseDraft:!!allocations && req.body.reviseDraft===true,
      hold:(statement,items,revisions)=>{
        if(revisions&&!canRevise(req.auth!.access,review?'canApprove':'canEdit','payroll:batches')){
          res.status(403).json({error:'Payroll batch permissions required to revise deductions.'});return true;
        }
        if(statement.value_date>todayNairobiISO()){
          res.status(400).json({error:'The payment must have cleared already.'});return true;
        }
        const db=getDb();
        if(!review && revisions?.some(c=>db.prepare(`SELECT 1 FROM manual_repayments p JOIN json_each(p.summary_json,'$.revisions') j
            WHERE p.borrower_id=? AND p.status='PENDING' AND json_extract(j.value,'$.batch')=?`).get(smeId,c.batch))){
          res.status(409).json({error:'Review the existing payment for this payroll before adding another.'});return true;
        }
        const company=String(db.prepare('SELECT legal_name FROM smes WHERE id=?').get(smeId)!.legal_name);
        if(review&&!byReference&&db.prepare('SELECT 1 FROM reconciliation_entries WHERE id=? AND imported_by=?').get(statement.id,req.auth!.userId)){
          res.status(403).json({error:'Someone other than the statement importer must approve.'});return true;
        }
        return hold({...(slip?{slip}:{}),...(revisions?{revisions}:{}),reference:externalRef.trim(),channel:channel||'BANK_TRANSFER',amount:statement.amount_cents,date:statement.value_date,
          borrowerId:smeId,borrower:company,family:'SALARY_ADVANCE',statement:statement.id||undefined,
          items:items.map(row=>({ref:row.advance_no,name:String(db.prepare('SELECT employee_name FROM salary_advances WHERE id=?').get(row.id)!.employee_name),
            amount:row.amountCents,balance:row.remaining+row.amountCents}))});
      },
      smeId,
      advanceIds: advanceIds.map(id => id.trim()),
      channel: channel || 'BANK_TRANSFER',
      externalRef: externalRef.trim(),
      actorUserId: req.auth!.userId,
    });
    if(res.writableEnded)return;
    if(allocations!==undefined||review){
      const failed=results.find(r=>r.status!=='ALLOCATED');
      if(failed)return void res.status(409).json({error:failed.reason});
    }
    res.json({ results });
  })
);



financeRouter.get(
  '/collections',
  requireSubmodule('collections:arrears', 'collections:ptp', 'collections:employer-followups', 'collections:legal'),
  (_req, res) => {
    const db = getDb();
  ensureChartOfAccounts(db);

  const allFacilities = db.prepare(`SELECT * FROM facilities ORDER BY days_past_due DESC, created_at DESC`).all() as any[];
  const smesMap = new Map(
    (
      db
        .prepare(`SELECT id, trading_name, legal_name, primary_contact_name, primary_contact_email, primary_contact_phone, county FROM smes`)
        .all() as any[]
    ).map((s) => [s.id, s])
  );
  const indMap = new Map(
    (db.prepare(`SELECT id, full_name, email, phone FROM individual_customers`).all() as any[]).map((i) => [i.id, i])
  );
  const casesMap = new Map(
    (db.prepare(`SELECT * FROM collection_cases`).all() as any[]).map((c) => [c.facility_id, c])
  );
  const openInvoicesByFac = new Map<string, any>();
  const rawOpenInvs = db
    .prepare(`SELECT id, invoice_no, facility_id, share_token, total_amount_cents, paid_amount_cents, due_date, status FROM invoices WHERE status IN ('ISSUED','PARTIALLY_PAID','OVERDUE') ORDER BY created_at DESC`)
    .all() as any[];
  for (const inv of rawOpenInvs) {
    if (inv.facility_id && !openInvoicesByFac.has(inv.facility_id)) {
      openInvoicesByFac.set(inv.facility_id, inv);
    }
  }

  const invoicesByNumber = new Map(rawOpenInvs.map(inv => [inv.invoice_no, inv]));
  const ageFacility = facilityAgeing(db);
  const enrichFacility = (f: any) => {
    const sme = f.obligor_type === 'SME' ? smesMap.get(f.obligor_id) : null;
    const ind = f.obligor_type === 'INDIVIDUAL' ? indMap.get(f.obligor_id) : null;
    const { due, daysPastDue, bucket, recommendedProvisionCents, plan } = ageFacility(f);
    const colCase = casesMap.get(f.id) || null;
    const openInv = openInvoicesByFac.get(f.id) || null;
    const collateralCount = (
      db.prepare(`SELECT COUNT(*) AS cnt FROM assets_collateral WHERE facility_id = ? AND status = 'ACTIVE'`).get(f.id) as { cnt: number }
    ).cnt;
    return {
      ...f,
      contact_name: sme?.primary_contact_name || ind?.full_name || f.obligor_name,
      contact_email: sme?.primary_contact_email || ind?.email || '',
      contact_phone: sme?.primary_contact_phone || ind?.phone || '',
      days_past_due: daysPastDue,
      instalment_arrears_cents: plan?.arrearsCents ?? null,
      monthly_instalment_cents: plan?.monthlyInstalmentCents ?? null,
      instalment_ageing: plan?.ageing ?? null,
      in_default: plan?.inDefault ?? false,
      ageing_due_date: due?.due_date,
      ageing_source_ref: due?.source_ref,
      ageing_invoice: due ? invoicesByNumber.get(due.source_ref) ?? null : null,
      par_bucket: bucket.key,
      par_label: bucket.label,
      cbk_provision_rate_pct: bucket.provisionRatePct,
      recommended_provision_cents: recommendedProvisionCents,
      escalation_case: colCase,
      latest_open_invoice: openInv,
      collateral_count: collateralCount,
    };
  };

  const enrichedAll = allFacilities.map(enrichFacility);
  const activeFacilities = enrichedAll.filter((f) => ['ACTIVE', 'OVERDUE', 'RESTRUCTURED'].includes(f.status));

  const overdueFacilities = activeFacilities.filter((f) => Number(f.days_past_due) > 0 || f.status === 'OVERDUE');

  // PAR & CBK/IFRS-9 Provisioning Summary
  const totalBookCents = activeFacilities.reduce((s, f) => s + Number(f.outstanding_principal_cents || 0), 0);
  const parFacilities = overdueFacilities.filter((f) => Number(f.days_past_due) > 0);
  const totalParCents = parFacilities.reduce((s, f) => s + Number(f.outstanding_principal_cents || 0), 0);
  const par30PlusCents = parFacilities
    .filter((f) => Number(f.days_past_due || 0) > 30)
    .reduce((s, f) => s + Number(f.outstanding_principal_cents || 0), 0);

  const buildBucket = (key: string, label: string, ratePct: number) => {
    const items = parFacilities.filter((f) => f.par_bucket === key);
    const exposureCents = items.reduce((s, f) => s + Number(f.outstanding_principal_cents || 0), 0);
    return {
      key,
      label,
      provisionRatePct: ratePct,
      count: items.length,
      exposureCents,
      recommendedProvisionCents: items.reduce((sum, f) => sum + f.recommended_provision_cents, 0),
    };
  };

  const buckets = [
    buildBucket('WATCH_1_30', '1–30 DPD (Watch)', 1),
    buildBucket('SUBSTANDARD_31_60', '31–60 DPD (Substandard)', 20),
    buildBucket('DOUBTFUL_61_90', '61–89 DPD (Doubtful)', 50),
    buildBucket('LOSS_90_PLUS', '90+ DPD (Loss)', 100),
  ];

  // Employer Follow-ups (SA-04 / SA-05 — Employer is sole contractual obligor!)
  const employerFollowups = db
    .prepare(
      `SELECT sa.*, ri.share_token AS recovery_token, ri.invoice_no AS recovery_invoice_no, MAX(0, sa.requested_amount_cents - COALESCE(ri.paid_amount_cents, 0)) AS recovery_balance_cents, s.trading_name AS sme_name, s.legal_name AS sme_legal_name,
              s.primary_contact_name AS sme_contact_name, s.primary_contact_email AS sme_contact_email,
              s.primary_contact_phone AS sme_contact_phone, e.status AS employee_status, e.employee_code
       FROM salary_advances sa
       LEFT JOIN invoices ri ON ri.id = (SELECT i.id FROM invoices i WHERE i.salary_advance_id = sa.id AND i.status <> 'VOID' ORDER BY i.created_at DESC, i.id DESC LIMIT 1)
       JOIN smes s ON s.id = sa.sme_id
       JOIN sme_employees e ON e.id = sa.employee_id
       WHERE (sa.employer_followup_flag = 1 OR sa.status = 'EMPLOYER_OVERDUE')
         AND sa.status IN ('DISBURSED','EMPLOYER_OVERDUE')
       ORDER BY sa.requested_at DESC`
    )
    .all() as any[];

  // Also include all open Salary Advances for proactive employer visibility
  const allOpenEmployerAdvances = db
    .prepare(
      `SELECT sa.*, ri.share_token AS recovery_token, ri.invoice_no AS recovery_invoice_no, MAX(0, sa.requested_amount_cents - COALESCE(ri.paid_amount_cents, 0)) AS recovery_balance_cents, s.trading_name AS sme_name, s.primary_contact_name AS sme_contact_name,
              s.primary_contact_email AS sme_contact_email, s.primary_contact_phone AS sme_contact_phone,
              e.status AS employee_status, e.employee_code
       FROM salary_advances sa
       LEFT JOIN invoices ri ON ri.id = (SELECT i.id FROM invoices i WHERE i.salary_advance_id = sa.id AND i.status <> 'VOID' ORDER BY i.created_at DESC, i.id DESC LIMIT 1)
       JOIN smes s ON s.id = sa.sme_id
       JOIN sme_employees e ON e.id = sa.employee_id
       WHERE sa.status IN ('DISBURSED','EMPLOYER_OVERDUE')
       ORDER BY sa.employer_followup_flag DESC, sa.requested_at DESC`
    )
    .all() as any[];

  const ptps = db
    .prepare(
      `SELECT p.*, f.facility_no, f.product_family, f.days_past_due, f.outstanding_principal_cents
       FROM collection_ptps p
       JOIN facilities f ON f.id = p.facility_id
       ORDER BY CASE p.status WHEN 'OPEN' THEN 0 WHEN 'BROKEN' THEN 1 ELSE 2 END, p.promised_date ASC`
    )
    .all() as any[];

  const enrichedPtps = ptps.map((p) => {
    const fac = enrichedAll.find((f) => f.id === p.facility_id);
    return {
      ...p,
      days_past_due: fac?.days_past_due ?? p.days_past_due,
      contact_phone: fac?.contact_phone || '',
      contact_email: fac?.contact_email || '',
    };
  });

  const openPtps = enrichedPtps.filter((p) => ['OPEN', 'PARTIALLY_KEPT'].includes(p.status));
  const closedPtps = enrichedPtps.filter((p) => ['KEPT', 'BROKEN'].includes(p.status));
  const keptPtps = closedPtps.filter((p) => p.status === 'KEPT');
  const openPtpValueCents = openPtps.reduce((s, p) => s + Math.max(0, p.promised_amount_cents - p.paid_amount_cents), 0);
  const ptpKeptRatePct = closedPtps.length > 0 ? Math.round((keptPtps.length / closedPtps.length) * 100) : null;

  const actions = db
    .prepare(
      `SELECT a.*, f.facility_no, f.obligor_name
       FROM collection_actions a
       LEFT JOIN facilities f ON f.id = a.facility_id
       ORDER BY a.created_at DESC, a.id DESC`
    )
    .all();

  const cases = db
    .prepare(
      `SELECT c.*, f.facility_no, f.obligor_name, f.product_family, f.days_past_due,
              f.outstanding_principal_cents, f.status AS facility_status, f.repayment_mode
       FROM collection_cases c
       JOIN facilities f ON f.id = c.facility_id
       ORDER BY c.updated_at DESC`
    )
    .all() as any[];

  const enrichedCases = cases.map((c) => {
    const fac = enrichedAll.find((f) => f.id === c.facility_id);
    return {
      ...c,
      days_past_due: fac?.days_past_due ?? c.days_past_due,
      contact_name: fac?.contact_name || c.obligor_name,
      contact_email: fac?.contact_email || '',
      contact_phone: fac?.contact_phone || '',
      par_label: fac?.par_label || 'Current',
      recommended_provision_cents: fac?.recommended_provision_cents || 0,
    };
  });

  const tb = getTrialBalance(db);
  const allowanceCents = tb.accounts.find((a) => a.code === '1290')?.net_balance_cents ?? 0;

  res.json({
    openDrawdowns: openDrawdowns(db),
    overdueFacilities,
    activeFacilities,
    employerFollowups,
    allOpenEmployerAdvances,
    ptps: enrichedPtps,
    actions,
    cases: enrichedCases,
    portfolioSummary: {
      totalBookCents,
      totalParCents,
      par30PlusCents,
      parRatioPct: totalBookCents > 0 ? Math.round((totalParCents / totalBookCents) * 1000) / 10 : 0,
      par30RatioPct: totalBookCents > 0 ? Math.round((par30PlusCents / totalBookCents) * 1000) / 10 : 0,
      buckets,
      recommendedProvisionCents: buckets.reduce((s, b) => s + b.recommendedProvisionCents, 0),
      bookedAllowanceCents: allowanceCents,
      openPtpValueCents,
      openPtpCount: openPtps.length,
      ptpKeptRatePct,
    },
  });
});

/**
 * Log a collection action / reminder (Call, WhatsApp, Email, SMS, Site Visit, Demand Notice, Employer Indemnity)
 * Returns ready-to-launch WhatsApp / Email / SMS dispatch URLs when sending reminders.
 */
financeRouter.post(
  '/collections/actions',
  requireSubmodule('collections:arrears', 'collections:ptp', 'collections:employer-followups', 'collections:legal'),
  requireCapability('canAdd'),
  (req, res) => {
  const {
    facilityId,
    smeId,
    salaryAdvanceId,
    actionType,
    channel,
    recipient,
    outcome,
    notes,
    nextFollowupDate,
    messageText,
  } = req.body as {
    facilityId?: string;
    smeId?: string;
    salaryAdvanceId?: string;
    actionType: string;
    channel: string;
    recipient?: string;
    outcome: string;
    notes: string;
    nextFollowupDate?: string;
    messageText?: string;
  };
  if (!actionType || !channel || !outcome || !notes?.trim()) {
    res.status(400).json({ error: 'actionType, channel, outcome, and notes are required.' });
    return;
  }

  const db = getDb();
  if (facilityId && !db.prepare('SELECT 1 FROM facilities WHERE id = ?').get(facilityId)) {
    return void res.status(400).json({ error: 'Select an existing facility for this activity.' });
  }
  if (messageText && ['WHATSAPP', 'SMS', 'EMAIL'].includes(channel)) {
    const contact = recipient?.trim() || '';
    const validContact = channel === 'EMAIL' ? /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact) : /^(?:\+?254|0)[17]\d{8}$/.test(contact);
    if (!validContact) return void res.status(400).json({ error: 'Enter a valid recipient for this reminder channel.' });
    if (notes.startsWith('[CRB_30DAY]') && !db.prepare(`SELECT 1 FROM collection_cases c JOIN facilities f ON f.id = c.facility_id WHERE c.facility_id = ? AND c.stage = 'CRB_30DAY_NOTICE' AND c.crb_dispute_hold = 0 AND c.notice_issued_date IS NOT NULL AND c.crb_notice_expiry_date IS NOT NULL AND f.status NOT IN ('SETTLED','WRITTEN_OFF')`).get(facilityId || '')) {
      return void res.status(409).json({ error: 'An issued notice on an open facility without a dispute hold is required.' });
    }
  }
  const id = newId('cact');
  const now = nowNairobiISO();
  db.prepare(
    `INSERT INTO collection_actions (
      id, facility_id, sme_id, salary_advance_id, action_type, channel, recipient,
      outcome, notes, next_followup_date, logged_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    facilityId || null,
    smeId || null,
    salaryAdvanceId || null,
    actionType,
    channel,
    recipient?.trim() || null,
    outcome,
    notes.trim(),
    nextFollowupDate || null,
    req.auth!.fullName,
    now
  );

  const text = messageText?.trim() || notes.trim();
  const waPhone = recipient ? normalizeKenyaWhatsAppPhone(recipient) : '';
  const whatsappUrl = waPhone ? `https://wa.me/${waPhone}?text=${encodeURIComponent(text)}` : null;
  const emailCopy=()=>text.replace(/https?:\/\/[^\s/]+\/invoice\/([\w-]+)/gi,(_,token:string)=>{
    const invoice=db.prepare('SELECT id FROM invoices WHERE share_token=? AND facility_id=?').get(token,facilityId||'');
    return invoice?invoiceMailUrl(db,String(invoice.id),token):'Contact MKASH for the current invoice.';
  });
  const mailtoUrl =
    recipient && recipient.includes('@')
      ? `mailto:${encodeURIComponent(recipient)}?subject=${encodeURIComponent('MKASH — Account Payment Notice')}&body=${encodeURIComponent(emailCopy())}`
      : null;
  const smsUrl = recipient ? `sms:${encodeURIComponent(recipient)}?body=${encodeURIComponent(text)}` : null;

  res.status(201).json({
    action: db.prepare(`SELECT * FROM collection_actions WHERE id = ?`).get(id),
    dispatch: { whatsappUrl, mailtoUrl, smsUrl },
  });
});

/**
 * Create a Promise to Pay (PTP) commitment on a facility
 */
financeRouter.post(
  '/collections/ptps',
  requireSubmodule('collections:arrears', 'collections:ptp'),
  requireCapability('canAdd'),
  (req, res) => {
    const { facilityId, promisedAmountKes, promisedDate, expectedChannel, notes, assignedTo } = req.body as {
      facilityId: string;
      promisedAmountKes: number;
      promisedDate: string;
      expectedChannel?: 'BANK_TRANSFER' | 'MPESA' | 'CHEQUE';
      notes?: string;
      assignedTo?: string;
    };
    const parsedPromised = Number(promisedAmountKes);
    const date = typeof promisedDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(promisedDate) ? new Date(promisedDate + 'T00:00:00Z') : null;
    if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== promisedDate ||
        (expectedChannel && !['BANK_TRANSFER', 'MPESA', 'CHEQUE'].includes(expectedChannel))) {
      res.status(400).json({ error: 'Enter a valid promise date and payment channel.' });
      return;
    }
    if (!facilityId || !Number.isFinite(parsedPromised) || parsedPromised <= 0 || !promisedDate) {
      res.status(400).json({ error: 'facilityId, positive finite promisedAmountKes, and promisedDate are required.' });
      return;
    }

    const db = getDb();
    const fac = db
      .prepare(`SELECT id, facility_no, obligor_name, obligor_id, obligor_type, status, outstanding_principal_cents FROM facilities WHERE id = ?`)
      .get(facilityId) as any;
    if (!fac) {
      res.status(404).json({ error: 'Facility not found.' });
      return;
    }
    if (fac.status === 'WRITTEN_OFF' || fac.status === 'SETTLED') {
      res.status(400).json({ error: `Cannot log a PTP for ${fac.status} facility ${fac.facility_no}.` });
      return;
    }

    const now = nowNairobiISO();
    const today = todayNairobiISO();
    const amountCents = kesToCents(parsedPromised);
    if (!Number.isSafeInteger(amountCents) || parsedPromised !== amountCents / 100 || amountCents > fac.outstanding_principal_cents) {
      res.status(400).json({ error: 'Promise must be in whole cents within the outstanding principal.' });
      return;
    }
  const cnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM collection_ptps`).get() as { cnt: number }).cnt;
  const id = newId('ptp');
  const ptpNo = `PTP-${today.slice(0, 4)}-${String(cnt + 1).padStart(4, '0')}`;

  return runInTx(db, () => {
    db.prepare(
      `INSERT INTO collection_ptps (
        id, ptp_no, facility_id, obligor_name, promised_amount_cents, paid_amount_cents,
        promised_date, expected_channel, status, notes, assigned_to, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'OPEN', ?, ?, ?, ?)`
    ).run(
      id,
      ptpNo,
      fac.id,
      fac.obligor_name,
      amountCents,
      promisedDate,
      expectedChannel || 'BANK_TRANSFER',
      notes?.trim() || `Promise to pay KES ${promisedAmountKes.toLocaleString()} by ${promisedDate}`,
      assignedTo || req.auth!.fullName,
      req.auth!.userId,
      now
    );

    db.prepare(
      `INSERT INTO collection_actions (
        id, facility_id, sme_id, action_type, channel, recipient, outcome, notes, next_followup_date, logged_by, created_at
      ) VALUES (?, ?, ?, 'PTP_FOLLOWUP', 'PHONE', ?, 'PTP_CREATED', ?, ?, ?, ?)`
    ).run(
      newId('cact'),
      fac.id,
      fac.obligor_type === 'SME' ? fac.obligor_id : null,
      fac.obligor_name,
      `Logged ${ptpNo}: KES ${promisedAmountKes.toLocaleString()} via ${expectedChannel || 'BANK_TRANSFER'} due ${promisedDate}.`,
      promisedDate,
      req.auth!.fullName,
      now
    );

    logFinanceAudit(db, req, { correlationId: ptpNo, action: 'PTP_CREATED', entityType: 'COLLECTION_PTP', entityId: id, after: { facilityId, amountCents, promisedDate }, reason: notes?.trim() || 'Borrower payment commitment recorded' });
    res.status(201).json({ ptp: db.prepare(`SELECT * FROM collection_ptps WHERE id = ?`).get(id) });
  });
});

/**
 * Update Promise to Pay status (KEPT / PARTIALLY_KEPT with optional immediate receipt & balanced GL, or BROKEN / CANCELLED)
 */
financeRouter.patch(
  '/collections/ptps/:id/status',
  requireSubmodule('collections:arrears', 'collections:ptp'),
  manualPayment('PROMISE',(req, res, hold, review) => {
    const ptpId = String(req.params.id);
    const { status, recordPayment, paidAmountKes, channel, externalRef, notes } = req.body as {
      status: 'KEPT' | 'PARTIALLY_KEPT' | 'BROKEN' | 'CANCELLED';
      recordPayment?: boolean;
      paidAmountKes?: number;
      channel?: 'BANK_TRANSFER' | 'MPESA';
      externalRef?: string;
      notes?: string;
    };
    if (!['KEPT', 'PARTIALLY_KEPT', 'BROKEN', 'CANCELLED'].includes(status)) {
      res.status(400).json({ error: 'Invalid PTP status.' });
      return;
    }
    const wantsPayment = (status === 'KEPT' || status === 'PARTIALLY_KEPT') && Boolean(recordPayment);
    let ptpValueDate = '';
    let ptpChannel = '';
    let ptpStatement: Record<string, unknown> | undefined;
    const requiredCap = wantsPayment ? 'canPay' : 'canEdit';
    if (review===undefined && req.auth!.portal === 'ADMIN' && !hasCapability(req.auth!.access, requiredCap)) {
      res.status(403).json({
        error: `Role capability denied: ${req.auth!.role} does not have '${requiredCap}' permission.`,
      });
      return;
    }

    const db = getDb();
    const ptp = db.prepare(`SELECT * FROM collection_ptps WHERE id = ?`).get(ptpId) as any;
    if (!ptp) {
      res.status(404).json({ error: 'Promise to Pay not found.' });
      return;
    }
    if (status === 'BROKEN' && ptp.promised_date >= todayNairobiISO()) {
      return void res.status(400).json({ error: 'A promise may be marked broken after its agreed payment date.' });
    }
    if (!['OPEN', 'PARTIALLY_KEPT'].includes(ptp.status)) {
      res.status(400).json({ error: `Promise to Pay ${ptp.ptp_no} is already ${ptp.status} and cannot be re-settled.` });
      return;
    }

    if (['KEPT', 'PARTIALLY_KEPT'].includes(status) && !wantsPayment) {
      res.status(400).json({ error: 'A posted receipt is required to settle a promise.' });
      return;
    }
    if (wantsPayment) {
      const remaining = ptp.promised_amount_cents - ptp.paid_amount_cents;
      const amount = paidAmountKes == null ? remaining / 100 : Number(paidAmountKes);
      const cents = kesToCents(amount);
      if (!externalRef?.trim() || (channel && !['BANK_TRANSFER', 'MPESA'].includes(channel)) ||
          !Number.isSafeInteger(cents) || amount !== cents / 100 || cents > remaining ||
          status !== (cents === remaining ? 'KEPT' : 'PARTIALLY_KEPT')) {
        res.status(400).json({ error: 'Provide a settlement reference, a valid channel, and an amount consistent with the remaining promise and status.' });
        return;
      }
      if (paidAmountKes !== undefined && (!Number.isFinite(Number(paidAmountKes)) || Number(paidAmountKes) <= 0)) {
        res.status(400).json({ error: 'paidAmountKes must be a positive finite number when recording payment.' });
        return;
      }
      const payAmtCents = paidAmountKes !== undefined ? kesToCents(Number(paidAmountKes)) : Number(ptp.promised_amount_cents - ptp.paid_amount_cents);
      if (payAmtCents <= 0) {
        res.status(400).json({ error: 'Settlement payment amount must be greater than zero.' });
        return;
      }
      const facCheck = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(ptp.facility_id) as any;
      if (!facCheck || facCheck.status === 'WRITTEN_OFF' || facCheck.status === 'SETTLED') {
        res.status(400).json({ error: `Facility is ${facCheck?.status || 'unavailable'} and cannot record PTP payment.` });
        return;
      }
      const paidOn = (req.body as { valueDate?: unknown }).valueDate;
      const ptpSplit = allocateReceipt(db, facCheck, null, payAmtCents, typeof paidOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(paidOn) ? paidOn : undefined);
      if (ptpSplit.principalCents > Number(facCheck.outstanding_principal_cents || 0)) {
        res.status(400).json({
          error: `PTP settlement (${payAmtCents / 100} KES) exceeds the ${ptpSplit.plan ? 'full loan balance' : 'remaining facility principal'} (${Number(ptpSplit.plan?.payoffCents ?? facCheck.outstanding_principal_cents ?? 0) / 100} KES).`,
        });
        return;
      }
      // Same rule as any repayment: the bank or M-Pesa line must already be imported, and not by the person settling.
      const requestedDate = (req.body as { valueDate?: unknown }).valueDate;
      if (requestedDate !== undefined && (typeof requestedDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(requestedDate) || requestedDate > todayNairobiISO())) {
        res.status(400).json({ error: 'valueDate must be a past or current date (YYYY-MM-DD).' });
        return;
      }
      ptpValueDate = typeof requestedDate === 'string' ? requestedDate : todayNairobiISO();
      const dateIssue = beforeLoanError(facCheck as any, ptpValueDate) || closedPeriodError(db, ptpValueDate);
      if (dateIssue) return void res.status(400).json({ error: dateIssue });
      ptpChannel = channel || (ptp.expected_channel === 'MPESA' ? 'MPESA' : 'BANK_TRANSFER');
      ptpStatement = facilityStatement(db, String(ptp.facility_id), 'INBOUND', ptpChannel, externalRef!.trim(), payAmtCents, ptpValueDate, undefined, req.auth!.userId);
      if (!ptpStatement) {
        res.status(409).json({ error: selfImportedEvidence(db, externalRef!, req.auth!.userId) ||
          'Import the inbound bank or M-Pesa line for this borrower, amount, reference and value date before settling the promise.' });
        return;
      }
      req.body.valueDate=ptpValueDate;
      const owner=db.prepare('SELECT * FROM facilities WHERE id=?').get(ptp.facility_id)!;
      if(hold({reference:externalRef!.trim(),channel:ptpChannel,amount:payAmtCents,date:ptpValueDate,borrowerId:String(owner.obligor_id),
        borrower:String(owner.obligor_name),family:String(owner.product_family),promise:ptp.ptp_no,statement:String(ptpStatement.id),
        items:[{ref:String(owner.facility_no),name:ptp.ptp_no,amount:payAmtCents,balance:Number(owner.outstanding_principal_cents)}]}))return;
    }

    const now = nowNairobiISO();
    const today = todayNairobiISO();

    return runInTx(db, () => {
      const current = db.prepare('SELECT status, paid_amount_cents FROM collection_ptps WHERE id = ?').get(ptp.id);
      if (!current || current.status !== ptp.status || current.paid_amount_cents !== ptp.paid_amount_cents) {
        return void res.status(409).json({ error: 'The promise changed. Refresh its remaining balance.' });
      }
      let paidCents = Number(ptp.paid_amount_cents || 0);
      let receipt: any = null;

      if (wantsPayment) {
        const payAmtCents = paidAmountKes !== undefined ? kesToCents(Number(paidAmountKes)) : Number(ptp.promised_amount_cents - ptp.paid_amount_cents);
        const fac = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(ptp.facility_id) as any;
        if (fac && payAmtCents > 0) {
          const ch = ptpChannel;
          const extRef = externalRef!.trim();
          if (db.prepare("SELECT 1 FROM payment_receipts WHERE channel = ? AND external_ref = ? COLLATE NOCASE").get(ch, extRef)) {
            res.status(409).json({ error: 'This external payment reference already has a receipt.' });
            return;
          }
          const rCnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM payment_receipts`).get() as { cnt: number }).cnt;
          const rcpId = newId('rcp');
          const rcpNo = `RCP-${today.slice(0, 4)}-${String(rCnt + 1).padStart(4, '0')}`;

          db.prepare(
            `INSERT INTO payment_receipts (
              id, receipt_no, facility_id, ptp_id, drawdown_id, obligor_type, obligor_id, obligor_name,
              channel, external_ref, amount_cents, value_date, clearing_status, allocated_cents,
              proof_notes, recorded_by, cleared_by, created_at
            ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'CLEARED', ?, ?, ?, ?, ?)`
          ).run(
            rcpId,
            rcpNo,
            fac.id,
            ptp.id,
            fac.obligor_type,
            fac.obligor_id,
            fac.obligor_name,
            ch,
            extRef,
            payAmtCents,
            ptpValueDate,
            payAmtCents,
            `Settlement of ${ptp.ptp_no}`,
            req.auth!.userId,
            req.auth!.userId,
            now
          );

          matchFacilityStatement(db, String(ptpStatement!.id), 'PAYMENT_RECEIPT', rcpId, rcpNo, req.auth!.userId);
          const allocation = allocateReceipt(db, fac, null, payAmtCents, ptpValueDate);
          applyFacilityPayment(db, fac, allocation);
          recordInstalmentReceipt(db, fac.id, rcpId, allocation, payAmtCents, ptpValueDate);

          postJournal(db, {
            sourceModule: 'COLLECTIONS_RECOVERY',
            sourceEventId: rcpId,
            description: `PTP ${ptp.ptp_no} recovery (${extRef}) allocated to ${fac.facility_no}`,
            postedBy: req.auth!.userId,
            postingDate: ptpValueDate,
            lines: [
              { accountCode: ch === 'MPESA' ? '1020' : '1010', debitCents: payAmtCents, subledgerRef: extRef, memo: `PTP ${ptp.ptp_no} recovery cash` },
              ...allocation.credits,
            ],
          });

          paidCents += payAmtCents;
          receipt = db.prepare(`SELECT * FROM payment_receipts WHERE id = ?`).get(rcpId);
        }
      }

      db.prepare(
        `UPDATE collection_ptps SET status = ?, paid_amount_cents = ?, resolved_at = ? WHERE id = ?`
      ).run(status, paidCents, status === 'PARTIALLY_KEPT' ? null : now, ptpId);

      db.prepare(
        `INSERT INTO collection_actions (
          id, facility_id, action_type, channel, recipient, outcome, notes, logged_by, created_at
        ) VALUES (?, ?, 'PTP_FOLLOWUP', 'INTERNAL', ?, ?, ?, ?, ?)`
      ).run(
        newId('cact'),
        ptp.facility_id,
        ptp.obligor_name,
        `PTP_${status}`,
        `${ptp.ptp_no} marked ${status}${notes ? `: ${notes}` : ''}.`,
        req.auth!.fullName,
        now
      );

      logFinanceAudit(db, req, {
        correlationId: ptp.ptp_no,
        action: `PTP_${status}`,
        entityType: 'COLLECTION_PTP',
        entityId: ptpId,
        before: { status: ptp.status },
        after: { status, paidCents, receiptId: receipt?.id || null, facilityId: ptp.facility_id },
        reason: notes?.trim() || `${ptp.ptp_no} settled as ${status}`,
      });

      res.json({
        ptp: db.prepare(`SELECT * FROM collection_ptps WHERE id = ?`).get(ptpId),
        receipt,
      });
    });
  })
);

/**
 * Open or Advance an Escalation / Legal / Kenya CBK 30-Day CRB Notice Case
 */
financeRouter.post(
  '/collections/cases',
  requireSubmodule('collections:legal', 'collections:arrears'),
  requireCapability('canEdit'),
  (req, res) => {
    const { facilityId, stage, crbDisputeHold, externalCounsel, notes } = req.body as {
      facilityId: string;
      stage: 'EARLY_ARREARS' | 'DEMAND_LETTER' | 'CRB_30DAY_NOTICE' | 'LEGAL_RECOVERY' | 'RESTRUCTURED';
      crbDisputeHold?: boolean;
      externalCounsel?: string;
      notes?: string;
    };
    const allowedStages = new Set(['EARLY_ARREARS', 'DEMAND_LETTER', 'CRB_30DAY_NOTICE', 'LEGAL_RECOVERY', 'RESTRUCTURED']);
    if (!facilityId || !stage || !allowedStages.has(stage)) {
      res.status(400).json({ error: 'facilityId and valid collection stage are required.' });
      return;
    }

    const db = getDb();
    const fac = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(facilityId) as any;
    if (!fac) {
      res.status(404).json({ error: 'Facility not found.' });
      return;
    }

    const today = todayNairobiISO();
    const now = nowNairobiISO();
    const existing = db.prepare(`SELECT * FROM collection_cases WHERE facility_id = ?`).get(facilityId) as any;
    if (['SETTLED', 'WRITTEN_OFF'].includes(fac.status)) {
      res.status(400).json({ error: 'Closed facilities cannot be escalated.' });
      return;
    }
    // Demand letters, CRB notices and legal recovery are only for loans actually in arrears.
    if (['DEMAND_LETTER', 'CRB_30DAY_NOTICE', 'LEGAL_RECOVERY'].includes(stage) && stage !== existing?.stage && Number(fac.days_past_due || 0) <= 0) {
      res.status(409).json({ error: `${fac.facility_no} is not past due, so it cannot be escalated to ${stage.replace(/_/g, ' ').toLowerCase()}.` });
      return;
    }
    if ((externalCounsel !== undefined && externalCounsel !== null && (typeof externalCounsel !== 'string' || externalCounsel.length > 200)) ||
        (notes !== undefined && notes !== null && (typeof notes !== 'string' || notes.length > 2000))) {
      res.status(400).json({ error: 'External counsel is limited to 200 characters and notes to 2,000.' });
      return;
    }
    const noticeDays = getConfigNumber(db, 'CBK_CRB_NOTICE_DAYS', 30);
    const disputeVal = crbDisputeHold !== undefined ? (crbDisputeHold ? 1 : 0) : Number(existing?.crb_dispute_hold || 0);

    if (stage === 'LEGAL_RECOVERY' && stage !== existing?.stage) {
      if (disputeVal === 1 || existing?.crb_dispute_hold === 1) {
        res.status(400).json({
          error: 'Active CRB Dispute Hold (Kenya CBK CRB Reg 40) blocks escalation to Legal / Adverse CRB listing.',
        });
        return;
      }
      if (!existing?.crb_notice_expiry_date || today < existing.crb_notice_expiry_date) {
        res.status(400).json({
          error: `CBK statutory ${noticeDays}-day CRB pre-listing wait has not elapsed (${existing?.crb_notice_expiry_date ? `cure expires ${existing.crb_notice_expiry_date}` : 'issue CRB_30DAY_NOTICE first'}).`,
        });
        return;
      }
    }

    const isCrbStage = stage === 'CRB_30DAY_NOTICE';
    const noticeDate =
      isCrbStage && existing?.stage !== stage ? today
        : existing?.notice_issued_date || (stage === 'DEMAND_LETTER' || isCrbStage ? today : null);
    const crbExpiry = isCrbStage
      ? (existing?.stage === 'CRB_30DAY_NOTICE' && existing?.crb_notice_expiry_date
          ? existing.crb_notice_expiry_date
          : addCalendarDaysISO(today, noticeDays))
      : stage === 'LEGAL_RECOVERY' ? existing?.crb_notice_expiry_date || null : null;

    if (existing) {
      db.prepare(
        `UPDATE collection_cases
         SET stage = ?, notice_issued_date = ?, crb_notice_expiry_date = ?,
             crb_dispute_hold = ?, external_counsel = COALESCE(?, external_counsel),
             notes = COALESCE(?, notes), updated_by = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        stage,
        noticeDate,
        crbExpiry,
        disputeVal,
        externalCounsel !== undefined ? externalCounsel : null,
        notes?.trim() || null,
        req.auth!.fullName,
        now,
        existing.id
      );
    } else {
      const cnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM collection_cases`).get() as { cnt: number }).cnt;
      const caseNo = `COL-${today.slice(0, 4)}-${String(cnt + 1).padStart(4, '0')}`;
      db.prepare(
        `INSERT INTO collection_cases (
          id, case_no, facility_id, stage, notice_issued_date, crb_notice_expiry_date,
          crb_dispute_hold, external_counsel, provision_cents, notes, updated_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
      ).run(
        newId('ccas'),
        caseNo,
        facilityId,
        stage,
        noticeDate,
        crbExpiry,
        disputeVal,
        externalCounsel || null,
        notes?.trim() || `Escalated to ${stage}`,
        req.auth!.fullName,
        now,
        now
      );
    }

    db.prepare(
      `INSERT INTO collection_actions (
        id, facility_id, action_type, channel, recipient, outcome, notes, logged_by, created_at
      ) VALUES (?, ?, 'ESCALATION', 'LEGAL', ?, ?, ?, ?, ?)`
    ).run(
      newId('cact'),
      facilityId,
      fac.obligor_name,
      stage,
      notes?.trim() || `Escalation stage set to ${stage}${isCrbStage ? ` (${noticeDays}-day CBK CRB statutory expiry: ${crbExpiry})` : ''}`,
      req.auth!.fullName,
      now
    );

    const caseItem = db.prepare(`SELECT * FROM collection_cases WHERE facility_id = ?`).get(facilityId) as any;
    logFinanceAudit(db, req, {
      correlationId: caseItem?.case_no || fac.facility_no,
      action: 'COLLECTION_CASE_UPDATED',
      entityType: 'COLLECTION_CASE',
      entityId: caseItem?.id || facilityId,
      before: existing ? { stage: existing.stage, crbDisputeHold: existing.crb_dispute_hold } : undefined,
      after: { stage, crbDisputeHold: disputeVal, crbNoticeExpiry: crbExpiry },
      reason: notes?.trim() || `Updated collection case stage to ${stage}`,
    });

    res.status(201).json({ caseItem });
  }
);

/**
 * Post IFRS-9 / CBK Credit Loss Provision Journal (DR 5030 Impairment Expense / CR 1290 Allowance)
 */
financeRouter.post(
  '/collections/cases/:facilityId/provision',
  requireSubmodule('collections:legal'),
  requireCapability('canApprove'),
  (req, res) => {
    const facilityId = String(req.params.facilityId);
    const { amountKes, reason } = req.body as { amountKes: number; reason?: string };
    const parsedAmt = Number(amountKes);
    if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
      res.status(400).json({ error: 'Positive finite provision amountKes is required.' });
      return;
    }

    const db = getDb();
    ensureChartOfAccounts(db);
    const fac = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(facilityId) as any;
    if (!fac) {
      res.status(404).json({ error: 'Facility not found.' });
      return;
    }
    if (fac.status === 'WRITTEN_OFF' || fac.status === 'SETTLED') {
      res.status(400).json({ error: `Cannot book credit loss provision on a ${fac.status} facility.` });
      return;
    }

    const provCents = kesToCents(parsedAmt);
    const requestId = req.body.requestId;
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(requestId))) {
      res.status(400).json({ error: 'Invalid provision request ID.' });
      return;
    }
    const provisionRef = requestId ? `PROV-${facilityId}-${requestId}` : newId('prov');
    const prior = db.prepare(`SELECT j.id, l.debit_cents FROM journals j JOIN journal_lines l ON l.journal_id = j.id
      WHERE j.source_module = 'COLLECTIONS_PROVISION' AND j.source_event_id = ? AND l.account_code = '5030'`).get(provisionRef);
    if (prior) {
      if (Number(prior.debit_cents) !== provCents) {
        res.status(409).json({ error: 'This request already booked a different provision.' });
        return;
      }
      res.json({ caseItem: db.prepare('SELECT * FROM collection_cases WHERE facility_id = ?').get(facilityId), trialBalance: getTrialBalance(db) });
      return;
    }
    const existingAllowance = db.prepare('SELECT provision_cents FROM collection_cases WHERE facility_id=?').get(facilityId);
    if (provCents <= 0 || provCents + Number(existingAllowance?.provision_cents || 0) > Number(fac.outstanding_principal_cents)) {
      res.status(400).json({ error: 'Provision must be at least one cent and total allowance cannot exceed outstanding principal.' });
      return;
    }
    const now = nowNairobiISO();
    const today = todayNairobiISO();

    return runInTx(db, () => {
      const existing = db.prepare(`SELECT id FROM collection_cases WHERE facility_id = ?`).get(facilityId) as { id: string } | undefined;
      if (existing) {
        db.prepare(`UPDATE collection_cases SET provision_cents = provision_cents + ?, updated_by = ?, updated_at = ? WHERE id = ?`).run(
          provCents,
          req.auth!.fullName,
          now,
          existing.id
        );
      } else {
        const cnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM collection_cases`).get() as { cnt: number }).cnt;
        db.prepare(
          `INSERT INTO collection_cases (
            id, case_no, facility_id, stage, crb_dispute_hold, provision_cents, notes, updated_by, created_at, updated_at
          ) VALUES (?, ?, ?, 'EARLY_ARREARS', 0, ?, ?, ?, ?, ?)`
        ).run(
          newId('ccas'),
          `COL-${today.slice(0, 4)}-${String(cnt + 1).padStart(4, '0')}`,
          facilityId,
          provCents,
          reason?.trim() || 'CBK/IFRS-9 impairment provision booked',
          req.auth!.fullName,
          now,
          now
        );
      }

      postJournal(db, {
        sourceModule: 'COLLECTIONS_PROVISION',
        sourceEventId: provisionRef,
        description: `IFRS-9 / CBK Credit Loss Provision for ${fac.facility_no} (${fac.obligor_name})`,
        postedBy: req.auth!.userId,
        postingDate: today,
        lines: [
          { accountCode: '5030', debitCents: provCents, subledgerRef: `FAC:${fac.id}`, memo: reason?.trim() || 'Impairment provision expense' },
          { accountCode: '1290', creditCents: provCents, subledgerRef: `FAC:${fac.id}`, memo: 'Allowance for credit losses (IFRS 9)' },
        ],
      });

      logFinanceAudit(db, req, {
        correlationId: fac.facility_no,
        action: 'IFRS9_PROVISION_BOOKED',
        entityType: 'FACILITY',
        entityId: facilityId,
        after: { provCents },
        reason: reason?.trim() || `Booked IFRS-9 provision of ${parsedAmt} KES for ${fac.facility_no}`,
      });

      res.status(201).json({
        caseItem: db.prepare(`SELECT * FROM collection_cases WHERE facility_id = ?`).get(facilityId),
        trialBalance: getTrialBalance(db),
      });
    });
  }
);

/**
 * Controlled Write-Off (Requires rationale; blocked if CRB Dispute Hold is active; consumes GL 1290 allowance first + GL 5030 remainder)
 */
financeRouter.post(
  '/collections/cases/:facilityId/write-off',
  requireSubmodule('collections:legal'),
  requireCapability('canApprove'),
  recordFacilityWriteOff
);

/**
 * Generate an Employer Obligor Recovery Invoice for a departed employee's Salary Advance (SA-04 / SA-05)
 */
financeRouter.post(
  '/collections/employer-followup/invoice',
  requireSubmodule('collections:employer-followups', 'payments:invoices'),
  requireCapability('canAdd'),
  (req, res) => {
    const { salaryAdvanceId } = req.body as { salaryAdvanceId: string };
    if (!salaryAdvanceId) {
      res.status(400).json({ error: 'salaryAdvanceId is required.' });
      return;
    }
    const db = getDb();
    return runInTx(db, () => {
    const sa = db
      .prepare(
        `SELECT sa.*, s.trading_name, s.legal_name, s.primary_contact_email, s.primary_contact_phone, e.status AS employee_status
         FROM salary_advances sa
         JOIN smes s ON s.id = sa.sme_id
         JOIN sme_employees e ON e.id = sa.employee_id
         WHERE sa.id = ?`
      )
      .get(salaryAdvanceId) as any;
    if (!sa) {
      res.status(404).json({ error: 'Salary Advance record not found.' });
      return;
    }
    if (sa.settlement_ref || !['DISBURSED','EMPLOYER_OVERDUE'].includes(sa.status)) {
      res.status(400).json({ error: `Salary advance ${sa.advance_no} is already ${sa.status}.` });
      return;
    }

    const dupInv = db
      .prepare(
        `SELECT id, invoice_no FROM invoices WHERE salary_advance_id = ? AND status <> 'VOID' LIMIT 1`
      )
      .get(sa.id) as { id: string; invoice_no: string } | undefined;
    if (dupInv) {
      res.status(409).json({
        error: `An open Employer Recovery Invoice (${dupInv.invoice_no}) already exists for ${sa.advance_no}.`,
      });
      return;
    }

    const today = todayNairobiISO();
    const now = nowNairobiISO();
    const cnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM invoices`).get() as { cnt: number }).cnt;
    const invId = newId('inv');
    const invNo = `INV-${today.slice(0, 4)}-${String(cnt + 1).padStart(4, '0')}`;
    const shareToken = generateInvoiceShareToken();
    const lineItems = [
      {
        description: `Employer Obligor Indemnity Recovery — ${sa.advance_no} (Beneficiary: ${sa.employee_name}, Status: ${sa.employee_status})`,
        quantity: 1,
        unitPriceCents: Number(sa.requested_amount_cents),
        amountCents: Number(sa.requested_amount_cents),
      },
    ];

    db.prepare(
      `INSERT INTO invoices (
        id, invoice_no, facility_id, obligor_type, obligor_id, obligor_name, product_family,
        billing_period, issue_date, due_date, principal_due_cents, interest_due_cents,
        processing_fee_cents, access_fee_cents, maintenance_fee_cents, total_amount_cents,
        paid_amount_cents, status, notes, share_token, recipient_email, recipient_phone,
        line_items_json, share_count, created_by, created_at
      ) VALUES (?, ?, NULL, 'SME', ?, ?, 'SALARY_ADVANCE', ?, ?, ?, 0, 0, 0, 0, 0, ?, 0, 'ISSUED', ?, ?, ?, ?, ?, 0, ?, ?)`
    ).run(
      invId,
      invNo,
      sa.sme_id,
      sa.trading_name || sa.legal_name,
      today.slice(0, 7),
      today,
      addCalendarDaysISO(today, 7),
      Number(sa.requested_amount_cents),
      `Employer Obligor Settlement Demand per signed Salary Advance Undertaking (Beneficiary ${sa.employee_name} marked ${sa.employee_status}).`,
      shareToken,
      sa.primary_contact_email || null,
      sa.primary_contact_phone || null,
      JSON.stringify(lineItems),
      req.auth!.userId,
      now
    );

    db.prepare('UPDATE invoices SET salary_advance_id = ? WHERE id = ?').run(sa.id, invId);
    logFinanceAudit(db, req, {
      correlationId: invNo,
      action: 'EMPLOYER_RECOVERY_INVOICE_ISSUED',
      entityType: 'INVOICE',
      entityId: invId,
      smeId: sa.sme_id,
      after: { invoiceNo: invNo, salaryAdvanceId: sa.id, advanceNo: sa.advance_no, amountCents: sa.requested_amount_cents },
      reason: `Issued Employer Obligor recovery invoice ${invNo} for ${sa.advance_no}`,
    });

    res.status(201).json({ invoice: db.prepare(`SELECT * FROM invoices WHERE id = ?`).get(invId) });
    });
  }
);

financeRouter.get(
  '/accounting',
  requireSubmodule('accounting:trial-balance', 'accounting:journals', 'accounting:statements', 'accounting:periods'),
  (req, res) => {
    const db = getDb();
    ensureChartOfAccounts(db);
    const rawAsOf = typeof req.query.asOf === 'string' && req.query.asOf.trim() ? req.query.asOf.trim() : undefined;
    if (rawAsOf && (!/^\d{4}-\d{2}-\d{2}$/.test(rawAsOf) ||
        !Number.isFinite(Date.parse(rawAsOf)) || new Date(rawAsOf).toISOString().slice(0, 10) !== rawAsOf)) {
      res.status(400).json({ error: 'asOf must be a valid calendar date in YYYY-MM-DD format.' });
      return;
    }
    const asOf = rawAsOf;
    const trialBalance = getTrialBalance(db, asOf);
    const financialStatements = getFinancialStatements(db, asOf);
    const showJournals = isSubmoduleAllowed(req.auth!.access, 'accounting:journals');
    const showPeriods = isSubmoduleAllowed(req.auth!.access, 'accounting:periods');
    const cutoff = asOf ?? null;
    const rawJournals = showJournals ? db.prepare(
      `SELECT * FROM journals WHERE (? IS NULL OR posting_date <= ?)
       ORDER BY posting_date DESC, created_at DESC, journal_no DESC`
    ).all(cutoff, cutoff) as any[] : [];
    const journalLines = showJournals ? db.prepare(
      `SELECT jl.*, la.name AS account_name, la.account_type, j.journal_no, j.posting_date, j.source_module
       FROM journal_lines jl
       JOIN ledger_accounts la ON la.code = jl.account_code
       JOIN journals j ON j.id = jl.journal_id
       WHERE (? IS NULL OR j.posting_date <= ?)
       ORDER BY j.posting_date DESC, j.created_at DESC, j.journal_no DESC, jl.id ASC`
    ).all(cutoff, cutoff) as any[] : [];

    const linesByJournal = new Map<string, any[]>();
    for (const l of journalLines) {
      const arr = linesByJournal.get(l.journal_id) || [];
      arr.push(l);
      linesByJournal.set(l.journal_id, arr);
    }

    const journals = rawJournals.map((j) => {
      const lines = linesByJournal.get(j.id) || [];
      const totalCents = lines.reduce((s, l) => s + Number(l.debit_cents || 0), 0);
      return { ...j, lines, total_cents: totalCents };
    });

    // Collect all known periods from accounting_periods + journal posting months
    const knownPeriodRows = db.prepare(`SELECT * FROM accounting_periods ORDER BY period_key DESC`).all() as any[];
    const periodMap = new Map(knownPeriodRows.map((p) => [p.period_key, p]));
    const journalMonths = db
      .prepare(`SELECT DISTINCT substr(posting_date, 1, 7) AS pk, COUNT(*) AS jrn_count FROM journals GROUP BY pk ORDER BY pk DESC`)
      .all() as Array<{ pk: string; jrn_count: number }>;
    for (const m of journalMonths) {
      if (m.pk && !periodMap.has(m.pk)) {
        periodMap.set(m.pk, {
          period_key: m.pk,
          status: 'OPEN',
          total_debits_cents: 0,
          total_credits_cents: 0,
          net_income_cents: 0,
          closed_by: null,
          closed_at: null,
          notes: 'Active posting month',
          jrn_count: m.jrn_count,
        });
      } else if (m.pk && periodMap.has(m.pk)) {
        periodMap.get(m.pk).jrn_count = m.jrn_count;
      }
    }
    const periods = Array.from(periodMap.values()).sort((a, b) => String(b.period_key).localeCompare(String(a.period_key)));

    const bal = (code: string) => trialBalance.accounts.find((a) => a.code === code)?.net_balance_cents ?? 0;
    const kcbBankCents = bal('1010');
    const mpesaFloatCents = bal('1020');
    const liquidFloatCents = kcbBankCents + mpesaFloatCents;
    const grossPortfolioCents = ['1210', '1220', '1230', '1240', '1250', '1260'].reduce((s, c) => s + bal(c), 0);
    const allowanceCents = bal('1290');
    const netPortfolioCents = grossPortfolioCents - allowanceCents;
    const suspenseAndClearingCents = bal('1030') + bal('2200');

    const aggRow = db
      .prepare(
        asOf
          ? `SELECT
               SUM(CASE WHEN source_module LIKE 'MANUAL%' THEN 1 ELSE 0 END) AS manual_cnt,
               SUM(CASE WHEN source_module = 'REVERSAL' THEN 1 ELSE 0 END) AS rev_cnt
             FROM journals WHERE posting_date <= ?`
          : `SELECT
               SUM(CASE WHEN source_module LIKE 'MANUAL%' THEN 1 ELSE 0 END) AS manual_cnt,
               SUM(CASE WHEN source_module = 'REVERSAL' THEN 1 ELSE 0 END) AS rev_cnt
             FROM journals`
      )
      .get(...(asOf ? [asOf] : [])) as { manual_cnt: number | null; rev_cnt: number | null };

    const manualJournalsCount = Number(aggRow?.manual_cnt || 0);
    const reversalJournalsCount = Number(aggRow?.rev_cnt || 0);
    const totalJournalVolumeCents = Number(trialBalance.totalDebitsCents || 0);

    res.json({
      manualJournalRequests: showJournals
        ? db.prepare("SELECT * FROM manual_journal_requests ORDER BY CASE status WHEN 'PENDING' THEN 0 ELSE 1 END, requested_at DESC LIMIT 50").all()
        : [],
      qaStatements: showJournals ? qaAdvanceStatements(db,null,cutoff) : [],
      trialBalance,
      financialStatements,
      journals,
      journalLines,
      periods: showPeriods ? periods : [],
      summary: {
        kcbBankCents,
        mpesaFloatCents,
        liquidFloatCents,
        grossPortfolioCents,
        allowanceCents,
        netPortfolioCents,
        suspenseAndClearingCents,
        unclearedChequesCents: bal('1030'),
        unallocatedSuspenseCents: bal('2200'),
        statutoryPayrollLiabilityCents: bal('2130'),
        manualJournalsCount,
        reversalJournalsCount,
        totalJournalVolumeCents,
        netIncomeCents: financialStatements.incomeStatement.netIncomeCents,
        totalAssetsCents: financialStatements.balanceSheet.totalAssetsCents,
        totalLiabilitiesCents: financialStatements.balanceSheet.totalLiabilitiesCents,
        openPeriodsCount: periods.filter((p) => p.status === 'OPEN').length,
        closedPeriodsCount: periods.filter((p) => p.status === 'CLOSED').length,
      },
    });
  }
);

/**
 * Account Ledger Drill-Down (T-Account Statement with chronological running balance)
 */
financeRouter.get(
  '/accounting/accounts/:code/ledger',
  requireSubmodule('accounting:trial-balance', 'accounting:journals', 'accounting:statements', 'accounting:periods'),
  (req, res) => {
  const code = String(req.params.code);
  const cutoff = req.query.asOf;
  if (cutoff !== undefined && (typeof cutoff !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(cutoff)
      || !Number.isFinite(Date.parse(cutoff)) || new Date(cutoff).toISOString().slice(0, 10) !== cutoff)) {
    return void res.status(400).json({ error: 'Enter a valid as-of date (YYYY-MM-DD).' });
  }
  const db = getDb();
  const account = db.prepare(`SELECT * FROM ledger_accounts WHERE code = ?`).get(code) as
    | { code: string; name: string; account_type: string; normal_balance: string }
    | undefined;
  if (!account) {
    res.status(404).json({ error: `GL account ${code} not found` });
    return;
  }

  const rows = db
    .prepare(
      `SELECT jl.*, j.journal_no, j.source_module, j.source_event_id, j.description AS journal_description,
              j.posting_date, j.posted_by, j.status AS journal_status, j.created_at
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id
       WHERE jl.account_code = ? AND (? IS NULL OR j.posting_date <= ?)
       ORDER BY j.posting_date ASC, j.created_at ASC, jl.id ASC`
    )
    .all(code, cutoff ?? null, cutoff ?? null) as any[];

  let running = 0;
  const entries = rows.map((r) => {
    const delta =
      account.normal_balance === 'DEBIT'
        ? Number(r.debit_cents || 0) - Number(r.credit_cents || 0)
        : Number(r.credit_cents || 0) - Number(r.debit_cents || 0);
    running += delta;
    return {
      ...r,
      running_balance_cents: running,
    };
  });

  res.json({
    account,
    asOfDate: cutoff ?? null,
    closingBalanceCents: running,
    totalDebitsCents: entries.reduce((s, e) => s + Number(e.debit_cents || 0), 0),
    totalCreditsCents: entries.reduce((s, e) => s + Number(e.credit_cents || 0), 0),
    entries: entries.reverse(),
  });
});

/**
 * Add a Custom GL Account to the Chart of Accounts
 */
financeRouter.post(
  '/accounting/accounts',
  requireSubmodule('accounting:trial-balance'),
  requireCapability('canAdd'),
  (req, res) => {
    const { code, name, accountType, normalBalance } = req.body as {
      code: string;
      name: string;
      accountType: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
      normalBalance?: 'DEBIT' | 'CREDIT';
    };
    const allowedTypes = new Set(['ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE']);
    if (typeof code !== 'string' || typeof name !== 'string' || !code.trim() || !name.trim() || !accountType || !allowedTypes.has(accountType)) {
      res.status(400).json({ error: 'Valid code, name, and accountType (ASSET|LIABILITY|EQUITY|INCOME|EXPENSE) are required' });
      return;
    }
    const cleanCode = code.trim();
    if (!/^[A-Za-z0-9_-]{2,20}$/.test(cleanCode)) {
      res.status(400).json({ error: 'GL account code must be 2–20 letters, digits, underscores, or hyphens.' });
      return;
    }
    if (normalBalance !== undefined && !['DEBIT', 'CREDIT'].includes(normalBalance)) {
      res.status(400).json({ error: 'normalBalance must be DEBIT or CREDIT.' });
      return;
    }
    const db = getDb();
    const exists = db.prepare(`SELECT code FROM ledger_accounts WHERE code = ?`).get(cleanCode);
    if (exists) {
      res.status(409).json({ error: `GL account code ${cleanCode} already exists.` });
      return;
    }
    const resolvedNormal =
      normalBalance || (accountType === 'ASSET' || accountType === 'EXPENSE' ? 'DEBIT' : 'CREDIT');
    runInTx(db, () => {
      db.prepare(
        `INSERT INTO ledger_accounts (code, name, account_type, normal_balance) VALUES (?, ?, ?, ?)`
      ).run(cleanCode, name.trim(), accountType, resolvedNormal);

      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', 'GL_ACCOUNT_CREATED', 'LEDGER_ACCOUNT', ?, ?, ?, ?)`
      ).run(
        newId('aud'),
        cleanCode,
        req.auth!.userId,
        req.auth!.role,
        cleanCode,
        JSON.stringify({ code: cleanCode, name: name.trim(), accountType, normalBalance: resolvedNormal }),
        'Added custom GL account to Chart of Accounts',
        nowNairobiISO()
      );
    });

    res.status(201).json({ account: db.prepare(`SELECT * FROM ledger_accounts WHERE code = ?`).get(cleanCode) });
  }
);

/**
 * Post Balanced Manual Journal (supports both legacy 2-line and multi-line entries)
 */
financeRouter.post(
  '/accounting/manual-journal',
  requireSubmodule('accounting:journals', 'accounting:periods'),
  requireCapability('canAdd'),
  (req, res) => {
    const body = req.body as {
      description: string;
      postingDate?: string;
      sourceModule?: string;
      sourceReference?: string;
      debitAccountCode?: string;
      creditAccountCode?: string;
      amountKes?: number;
      lines?: Array<{
        accountCode: string;
        debitKes?: number;
        creditKes?: number;
        subledgerRef?: string;
        memo?: string;
      }>;
    };
    const exactKes = (n: number) => Number.isFinite(n) && Number.isSafeInteger(kesToCents(n)) && n === kesToCents(n) / 100;
    if (body.sourceReference !== undefined && (typeof body.sourceReference !== 'string' || !body.sourceReference.trim())) {
      res.status(400).json({ error: 'Enter a source document reference.' });
      return;
    }
    if (!body.description?.trim()) {
      res.status(400).json({ error: 'description is required' });
      return;
    }
    const postingDate = body.postingDate?.trim() || todayNairobiISO();
    const parsedDate = new Date(postingDate + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(postingDate) || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== postingDate) {
      res.status(400).json({ error: 'postingDate must be in YYYY-MM-DD format.' });
      return;
    }
    const allowedManualModules = new Set(['MANUAL_ADJUSTMENT', 'MANUAL_ACCRUAL', 'MANUAL_CLOSING']);
    const resolvedModule = body.sourceModule && allowedManualModules.has(body.sourceModule)
      ? body.sourceModule
      : 'MANUAL_ADJUSTMENT';

    let journalLines: Array<{
      accountCode: string;
      debitCents?: number;
      creditCents?: number;
      subledgerRef?: string;
      memo?: string;
    }> = [];

    if (Array.isArray(body.lines) && body.lines.length >= 2) {
      for (const l of body.lines) {
        const d = Number(l.debitKes ?? 0);
        const c = Number(l.creditKes ?? 0);
        if (!exactKes(d) || d < 0 || !exactKes(c) || c < 0) {
          res.status(400).json({ error: 'All debitKes and creditKes values must be non-negative amounts in whole cents.' });
          return;
        }
        if (d > 0 && c > 0) {
          res.status(400).json({ error: `Account ${l.accountCode} cannot have both debitKes and creditKes on the same line.` });
          return;
        }
        if (d === 0 && c === 0) continue;
        if (!l.accountCode?.trim()) {
          res.status(400).json({ error: 'Choose a GL account for each non-zero journal line.' });
          return;
        }
        journalLines.push({
          accountCode: l.accountCode.trim(),
          debitCents: kesToCents(d),
          creditCents: kesToCents(c),
          subledgerRef: l.subledgerRef?.trim() || undefined,
          memo: l.memo?.trim() || body.description.trim(),
        });
      }
      if (journalLines.length < 2) {
        res.status(400).json({ error: 'Multi-line manual journal requires at least 2 active non-zero lines.' });
        return;
      }
    } else if (body.debitAccountCode?.trim() && body.creditAccountCode?.trim()) {
      const parsedAmt = Number(body.amountKes);
      if (!exactKes(parsedAmt) || parsedAmt <= 0) {
        res.status(400).json({ error: 'Positive finite amountKes is required.' });
        return;
      }
      if (body.debitAccountCode.trim() === body.creditAccountCode.trim()) {
        res.status(400).json({ error: 'Debit and credit accounts must differ.' });
        return;
      }
      const amountCents = kesToCents(parsedAmt);
      journalLines = [
        { accountCode: body.debitAccountCode.trim(), debitCents: amountCents, memo: body.description.trim() },
        { accountCode: body.creditAccountCode.trim(), creditCents: amountCents, memo: body.description.trim() },
      ];
    } else {
      res.status(400).json({
        error: 'Provide either multi-line lines[] (2+ balanced lines) or debitAccountCode, creditAccountCode, and positive amountKes.',
      });
      return;
    }

    if (body.description.length > 500 || (body.sourceReference?.length ?? 0) > 120 || journalLines.length > 50 ||
        journalLines.some((l) => (l.memo?.length ?? 0) > 500 || (l.subledgerRef?.length ?? 0) > 120)) {
      return void res.status(400).json({ error: 'Keep the description and memos under 500 characters, references under 120, and at most 50 lines.' });
    }
    if (postingDate > todayNairobiISO()) {
      return void res.status(400).json({ error: 'A manual journal cannot be dated in the future.' });
    }
    const db = getDb();
    ensureChartOfAccounts(db);
    const debits = journalLines.reduce((s, l) => s + (l.debitCents || 0), 0);
    const credits = journalLines.reduce((s, l) => s + (l.creditCents || 0), 0);
    if (debits <= 0 || debits !== credits) {
      return void res.status(400).json({ error: `Unbalanced journal entry: debit=${debits} cents, credit=${credits} cents` });
    }
    const missing = journalLines.find((l) => !db.prepare('SELECT 1 FROM ledger_accounts WHERE code = ?').get(l.accountCode));
    if (missing) return void res.status(400).json({ error: `GL account code '${missing.accountCode}' does not exist in Chart of Accounts.` });
    const closed = db.prepare("SELECT period_key FROM accounting_periods WHERE status='CLOSED' AND period_key >= ? ORDER BY period_key LIMIT 1").get(postingDate.slice(0, 7)) as { period_key: string } | undefined;
    if (closed) {
      return void res.status(400).json({ error: `Accounting period ${closed.period_key} is CLOSED and locked. Reopen the period with an audit reason before posting backdated entries.` });
    }
    const requestId = newId('mjr');
    const now = nowNairobiISO();
    runInTx(db, () => {
      db.prepare(`INSERT INTO manual_journal_requests (id, source_module, source_reference, description, posting_date, lines_json, total_cents,
        status, requested_by, requested_by_name, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`)
        .run(requestId, resolvedModule, body.sourceReference?.trim() || null, body.description.trim(), postingDate, JSON.stringify(journalLines),
          debits, req.auth!.userId, req.auth!.fullName, now);
      logFinanceAudit(db, req, {
        correlationId: requestId, action: 'MANUAL_JOURNAL_REQUESTED', entityType: 'MANUAL_JOURNAL_REQUEST', entityId: requestId,
        after: { sourceModule: resolvedModule, postingDate, lineCount: journalLines.length, totalCents: debits }, reason: body.description.trim(),
      });
    });
    res.status(202).json({
      pendingApproval: true,
      request: db.prepare('SELECT * FROM manual_journal_requests WHERE id = ?').get(requestId),
      message: 'Journal submitted. A different approver must post it.',
    });
  }
);

/** A second person posts or rejects a prepared manual journal. */
financeRouter.post(
  '/accounting/manual-journal/requests/:id/decide',
  requireSubmodule('accounting:journals', 'accounting:periods'),
  requireCapability('canApprove'),
  (req, res) => {
    const { decision, notes } = (req.body || {}) as { decision?: string; notes?: string };
    if (decision !== 'APPROVE' && decision !== 'REJECT') return void res.status(400).json({ error: 'Choose APPROVE or REJECT.' });
    if (notes !== undefined && (typeof notes !== 'string' || notes.length > 1000)) return void res.status(400).json({ error: 'Notes are limited to 1,000 characters.' });
    if (decision === 'REJECT' && !notes?.trim()) return void res.status(400).json({ error: 'Give the reason for rejecting this journal.' });
    const db = getDb();
    const request = db.prepare('SELECT * FROM manual_journal_requests WHERE id = ?').get(String(req.params.id)) as any;
    if (!request) return void res.status(404).json({ error: 'Journal request not found.' });
    if (request.status !== 'PENDING') return void res.status(409).json({ error: `This journal request is already ${request.status}.` });
    const gate = runInTx(db, () => gateDecision(db, 'MANUAL_JOURNAL', request.id, req.auth!, request.requested_by, decision, { lines: request.lines_json, postingDate: request.posting_date }));
    if ('respond' in gate) return void res.status(gate.respond.status).json(gate.respond.body);
    const now = nowNairobiISO();
    try {
      const result = runInTx(db, () => {
        gate.proceed();
        const claimed = db.prepare("UPDATE manual_journal_requests SET status = ?, decided_by = ?, decided_by_name = ?, decided_at = ?, decision_notes = ? WHERE id = ? AND status = 'PENDING'")
          .run(decision === 'APPROVE' ? 'POSTED' : 'REJECTED', req.auth!.userId, req.auth!.fullName, now, notes?.trim() || null, request.id);
        if (claimed.changes !== 1) throw new Error('This journal request was decided by someone else.');
        if (decision === 'REJECT') {
          logFinanceAudit(db, req, { correlationId: request.id, action: 'MANUAL_JOURNAL_REJECTED', entityType: 'MANUAL_JOURNAL_REQUEST',
            entityId: request.id, before: { status: 'PENDING' }, after: { status: 'REJECTED' }, reason: notes!.trim() });
          return { request: db.prepare('SELECT * FROM manual_journal_requests WHERE id = ?').get(request.id) };
        }
        const sourceReference = request.source_reference || request.id;
        const journalId = postJournal(db, {
          sourceModule: request.source_module,
          sourceEventId: sourceReference,
          description: request.description,
          postedBy: req.auth!.userId,
          postingDate: request.posting_date,
          lines: JSON.parse(request.lines_json),
        });
        db.prepare('UPDATE manual_journal_requests SET journal_id = ? WHERE id = ?').run(journalId, request.id);
        logFinanceAudit(db, req, {
          correlationId: journalId, action: 'MANUAL_JOURNAL_POSTED', entityType: 'JOURNAL', entityId: journalId,
          after: { sourceModule: request.source_module, sourceReference, postingDate: request.posting_date, requestId: request.id,
            preparedBy: request.requested_by, approvedBy: req.auth!.userId, earlierApprovers: gate.signers },
          reason: notes?.trim() || request.description,
        });
        return {
          journalId,
          journal: db.prepare('SELECT * FROM journals WHERE id = ?').get(journalId),
          request: db.prepare('SELECT * FROM manual_journal_requests WHERE id = ?').get(request.id),
          trialBalance: getTrialBalance(db),
        };
      });
      res.status(decision === 'APPROVE' ? 201 : 200).json(result);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to post journal' });
    }
  }
);

/**
 * Reversal / compensating transaction (Rule 9.1 & 14.1: never delete a posted journal)
 */
financeRouter.post(
  '/accounting/journals/:id/reverse',
  requireSubmodule('accounting:journals'),
  requireCapability('canApprove'),
  (req, res) => {
    const journalId = String(req.params.id);
    const { reason } = (req.body || {}) as { reason?: string };
    if (typeof reason !== 'string' || !reason.trim()) {
      res.status(400).json({ error: 'An audit reason is required for reversal.' });
      return;
    }
    const db = getDb();
    const jrn = db.prepare(`SELECT * FROM journals WHERE id = ?`).get(journalId) as
      | { id: string; journal_no: string; description: string; status: string; source_module: string }
      | undefined;
    if (!jrn) {
      res.status(404).json({ error: 'Journal not found' });
      return;
    }
    if (jrn.status === 'REVERSED') {
      res.status(400).json({ error: 'Journal has already been reversed' });
      return;
    }
    if (jrn.source_module !== 'REVERSAL' && !['MANUAL_ADJUSTMENT', 'MANUAL_ACCRUAL', 'MANUAL_CLOSING'].includes(jrn.source_module)) {
      res.status(409).json({ error: 'This journal was posted by a source transaction. Correct it through its originating workflow.' });
      return;
    }
    if (jrn.source_module === 'REVERSAL') {
      res.status(400).json({ error: 'Cannot reverse a compensating REVERSAL journal.' });
      return;
    }
    const lines = db.prepare(`SELECT * FROM journal_lines WHERE journal_id = ?`).all(journalId) as Array<{
      account_code: string;
      debit_cents: number;
      credit_cents: number;
      subledger_ref: string | null;
    }>;

    try {
      return runInTx(db, () => {
        const upd = db.prepare(`UPDATE journals SET status = 'REVERSED' WHERE id = ? AND status = 'POSTED'`).run(journalId);
        if (upd.changes !== 1) {
          throw new Error('Journal has already been reversed.');
        }
        const revId = postJournal(db, {
          sourceModule: 'REVERSAL',
          sourceEventId: jrn.id,
          description: `Reversal of ${jrn.journal_no}: ${reason?.trim() || jrn.description}`,
          postedBy: req.auth!.userId,
          lines: lines.map((l) => ({
            accountCode: l.account_code,
            debitCents: l.credit_cents,
            creditCents: l.debit_cents,
            subledgerRef: l.subledger_ref || undefined,
            memo: `Compensating reversal of ${jrn.journal_no}`,
          })),
        });
        logFinanceAudit(db, req, {
          correlationId: jrn.journal_no,
          action: 'JOURNAL_REVERSED',
          entityType: 'JOURNAL',
          entityId: journalId,
          before: { status: 'POSTED' },
          after: { status: 'REVERSED', reversalJournalId: revId },
          reason: reason?.trim() || `Compensating reversal of ${jrn.journal_no}`,
        });
        res.status(201).json({ reversalJournalId: revId, trialBalance: getTrialBalance(db) });
      });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Reversal failed' });
    }
  }
);

/**
 * Close/Lock or Reopen an Accounting Period (YYYY-MM)
 */
financeRouter.post(
  '/accounting/periods/:periodKey/close',
  requireSubmodule('accounting:periods'),
  requireCapability('canApprove'),
  (req, res) => {
    const periodKey = String(req.params.periodKey);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodKey)) {
      res.status(400).json({ error: 'periodKey must be in valid YYYY-MM format' });
      return;
    }
    const { action, notes } = (req.body || {}) as { action?: 'CLOSE' | 'REOPEN'; notes?: string };
    if (action !== 'CLOSE' && action !== 'REOPEN') {
      res.status(400).json({ error: 'Choose CLOSE or REOPEN.' });
      return;
    }
    const reason = typeof notes === 'string' ? notes.trim() : '';
    if (!reason) {
      res.status(400).json({ error: 'Enter the audit remarks for this period decision.' });
      return;
    }

    const db = getDb();
    const targetStatus = action === 'REOPEN' ? 'OPEN' : 'CLOSED';
    let reopenGate: ReturnType<typeof gateDecision> | null = null;
    if (action === 'REOPEN') {
      const closed = db.prepare("SELECT status, closed_by, closed_at FROM accounting_periods WHERE period_key=?").get(periodKey) as { status?: string; closed_by?: string; closed_at?: string } | undefined;
      if (closed?.status === 'CLOSED') {
        reopenGate = runInTx(db, () => gateDecision(db, 'PERIOD_REOPEN', periodKey + '@' + (closed.closed_at || ''), req.auth!, closed.closed_by, 'APPROVE', { periodKey }));
        if ('respond' in reopenGate) {
          const body = reopenGate.respond.status === 403 ? { error: 'You closed this period. A different approver must reopen it.' } : reopenGate.respond.body;
          return void res.status(reopenGate.respond.status).json(body);
        }
      }
    }
    try {
      const period = runInTx(db, () => {
        if (reopenGate && 'proceed' in reopenGate) reopenGate.proceed();
        const before = db.prepare('SELECT * FROM accounting_periods WHERE period_key=?').get(periodKey);
        if ((before?.status ?? 'OPEN') === targetStatus) throw new Error('Accounting period '+periodKey+' is already '+targetStatus+'.');
        const [year, month] = periodKey.split('-').map(Number);
        const cutoff = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
        const tb = getTrialBalance(db, cutoff);
        if (action === 'CLOSE' && !tb.isBalanced) throw new Error('Cannot close accounting period while Trial Balance is out of balance.');
        const netIncome = getFinancialStatements(db, cutoff).incomeStatement.netIncomeCents;
        const now = nowNairobiISO();
        db.prepare(`INSERT INTO accounting_periods (period_key,status,total_debits_cents,total_credits_cents,net_income_cents,closed_by,closed_at,notes,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(period_key) DO UPDATE SET status=excluded.status,
          total_debits_cents=excluded.total_debits_cents,total_credits_cents=excluded.total_credits_cents,
          net_income_cents=excluded.net_income_cents,closed_by=excluded.closed_by,closed_at=excluded.closed_at,
          notes=excluded.notes,updated_at=excluded.updated_at`).run(periodKey,targetStatus,tb.totalDebitsCents,tb.totalCreditsCents,netIncome,
            action==='CLOSE' ? req.auth!.fullName : null,action==='CLOSE' ? now : null,reason,now);
        const after = db.prepare('SELECT * FROM accounting_periods WHERE period_key=?').get(periodKey);
        db.prepare(`INSERT INTO audit_events (id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,before_json,after_json,reason,created_at)
          VALUES (?,?,?,?,'ADMIN',?,'ACCOUNTING_PERIOD',?,?,?,?,?)`).run(newId('aud'),periodKey,req.auth!.userId,req.auth!.role,
            action==='CLOSE' ? 'ACCOUNTING_PERIOD_CLOSED' : 'ACCOUNTING_PERIOD_REOPENED',periodKey,
            JSON.stringify(before ?? {period_key:periodKey,status:'OPEN'}),JSON.stringify({...after,cutoff}),reason,now);
        return after;
      });
      res.json({period});
    } catch (error) {
      res.status(400).json({error:error instanceof Error ? error.message : 'Accounting period update failed.'});
    }
  }
);
