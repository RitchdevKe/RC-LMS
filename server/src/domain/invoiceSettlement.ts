import type { DatabaseSync } from 'node:sqlite';

export function receivableAccountFor(fac: { product_family: string; obligor_type: string }): string {
  if (fac.product_family === 'PAYROLL_FINANCING') return '1220';
  if (fac.product_family === 'DIGITAL_INFRASTRUCTURE') return '1240';
  if (fac.obligor_type === 'INDIVIDUAL') return '1250';
  return '1230';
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
  const credits = [];
  if (principalCents) credits.push({ accountCode: receivableAccountFor(fac), creditCents: principalCents, subledgerRef: 'FAC:' + fac.id, memo: 'Facility principal repayment' });
  if (chargesCents) credits.push({ accountCode: '4020', creditCents: chargesCents, subledgerRef: 'INV:' + invoice.invoice_no, memo: 'Invoice interest and service fees' });
  return { principalCents, accruedReduction, credits };
}

export function applyFacilityPayment(db: DatabaseSync, fac: any, allocation: ReturnType<typeof receiptAllocation>) {
  const nextPrincipal = fac.outstanding_principal_cents - allocation.principalCents;
  const nextAccrued = fac.accrued_interest_fees_cents - allocation.accruedReduction;
  db.prepare(`UPDATE facilities SET outstanding_principal_cents = ?, accrued_interest_fees_cents = ?,
    status = CASE WHEN ? = 0 AND ? = 0 THEN 'SETTLED' ELSE status END WHERE id = ?`)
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
  return status;
}

