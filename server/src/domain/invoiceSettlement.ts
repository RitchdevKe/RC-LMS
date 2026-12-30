import type { DatabaseSync } from 'node:sqlite';

export function receivableAccountFor(fac: { product_family: string; obligor_type: string }): string {
  if (fac.product_family === 'PAYROLL_FINANCING') return '1220';
  if (fac.product_family === 'DIGITAL_INFRASTRUCTURE') return '1240';
  if (fac.obligor_type === 'INDIVIDUAL') return '1250';
  return '1230';
}

/** Splits money paid towards an invoice's charges by type, so each kind of income has its own account. */
export function chargeCredits(invoice: any, alreadyPaid: number, cents: number) {
  const out: Array<{ accountCode: string; creditCents: number; subledgerRef: string; memo: string }> = [];
  let skip = alreadyPaid, left = cents;
  for (const [accountCode, due, memo] of [
    ['4020', invoice.interest_due_cents, 'Invoice interest'],
    ['4030', invoice.processing_fee_cents, 'Invoice processing fee'],
    ['4040', invoice.access_fee_cents, 'Invoice access fee'],
    ['4050', invoice.maintenance_fee_cents, 'Invoice maintenance fee'],
    ['4020', Infinity, 'Other invoice charges'],
  ] as Array<[string, number, string]>) {
    const used = Math.min(skip, due || 0), take = Math.min(left, (due || 0) - used);
    skip -= used; left -= take;
    if (take > 0) out.push({ accountCode, creditCents: take, subledgerRef: 'INV:' + invoice.invoice_no, memo });
  }
  return out;
}

export function receiptAllocation(fac: any, invoice: any, amountCents: number) {
  // Apply payments to the invoice's principal instalment first, then to its charges.
  const principalCents = invoice
    ? Math.min(amountCents, Math.max(0, invoice.principal_due_cents - invoice.paid_amount_cents))
    : amountCents;
  const chargesCents = amountCents - principalCents;
  const billedCharges = invoice
    ? invoice.interest_due_cents + invoice.processing_fee_cents + invoice.access_fee_cents + invoice.maintenance_fee_cents
    : 0;
  const chargesPreviouslyPaid = invoice ? Math.max(0, invoice.paid_amount_cents - invoice.principal_due_cents) : 0;
  const accruedReduction = Math.min(chargesCents, Math.max(0, billedCharges - chargesPreviouslyPaid), fac.accrued_interest_fees_cents);
  const credits: Array<{ accountCode: string; creditCents: number; subledgerRef: string; memo: string }> = [];
  if (principalCents) credits.push({ accountCode: receivableAccountFor(fac), creditCents: principalCents, subledgerRef: 'FAC:' + fac.id, memo: 'Facility principal repayment' });
  if (chargesCents) credits.push(...chargeCredits(invoice, chargesPreviouslyPaid, chargesCents));
  return { principalCents, accruedReduction, credits };
}

export function applyFacilityPayment(db: DatabaseSync, fac: any, allocation: ReturnType<typeof receiptAllocation>) {
  const nextPrincipal = fac.outstanding_principal_cents - allocation.principalCents;
  const nextAccrued = fac.accrued_interest_fees_cents - allocation.accruedReduction;
  db.prepare(`UPDATE facilities SET outstanding_principal_cents = ?, accrued_interest_fees_cents = ?,
    status = CASE WHEN ? = 0 AND ? = 0 AND NOT EXISTS(
      SELECT 1 FROM payroll_batches b WHERE b.facility_id=facilities.id AND b.status IN ('PREPARED','SME_APPROVED','PARTIALLY_DISBURSED','RELEASE_PENDING'))
      AND (product_family<>'PAYROLL_FINANCING' OR EXISTS(SELECT 1 FROM payroll_application_intents i WHERE i.application_id=facilities.application_id AND i.kind='LOAN')
      OR NOT EXISTS(SELECT 1 FROM payroll_batches b JOIN payroll_batch_terms t ON t.batch_id=b.id WHERE b.facility_id=facilities.id))
      THEN 'SETTLED' ELSE status END WHERE id = ?`)
    .run(nextPrincipal, nextAccrued, nextPrincipal, nextAccrued, fac.id);
}

export function invoicePaymentError(invoice: any, facilityId: string, amountCents: number) {
  if (!invoice || invoice.facility_id !== facilityId) return 'Select an invoice belonging to this facility.';
  if (!['ISSUED', 'OVERDUE', 'PARTIALLY_PAID'].includes(invoice.status)) return 'Select an issued invoice with a remaining balance.';
  if (amountCents > invoice.total_amount_cents - invoice.paid_amount_cents) return 'Payment exceeds the remaining invoice balance.';
  return null;
}

export function applyInvoicePayment(db: DatabaseSync, inv: any, amountCents: number) {
  const paid = inv.paid_amount_cents + amountCents;
  const status = paid === inv.total_amount_cents ? 'PAID' : 'PARTIALLY_PAID';
  db.prepare('UPDATE invoices SET paid_amount_cents = ?, status = ? WHERE id = ?').run(paid, status, inv.id);
  if(status==='PAID'&&inv.product_family==='PAYROLL_FINANCING'){
    db.prepare(`UPDATE payroll_batches SET status='SETTLED' WHERE status='DISBURSED'
      AND id IN (SELECT batch_id FROM payroll_batch_terms WHERE loan_invoice_id=?)
      AND NOT EXISTS(SELECT 1 FROM facility_drawdowns d WHERE d.payroll_batch_id=payroll_batches.id AND d.outstanding_cents>0)`).run(inv.id);
  }
  return status;
}

