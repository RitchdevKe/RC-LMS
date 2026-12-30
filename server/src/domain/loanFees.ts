import type { DatabaseSync } from 'node:sqlite';

type Row = Record<string, any>;

/** Processing and access fees come off the money sent when a company loan is paid out. The borrower still repays the full amount. */
export function payoutFees(amountCents: number, terms: Row) {
  const of = (bps: unknown) => Math.round((amountCents * Number(bps ?? 0)) / 10000);
  const processing = of(terms.fee_bps), access = of(terms.access_fee_bps);
  return { processing, access, total: processing + access };
}
export type PayoutFees = ReturnType<typeof payoutFees>;

export const payoutFeeCredits = (facilityId: string, fees: PayoutFees) => [
  ...(fees.processing ? [{ accountCode: '4030', creditCents: fees.processing, subledgerRef: 'FAC:' + facilityId, memo: 'Processing fee deducted from payout' }] : []),
  ...(fees.access ? [{ accountCode: '4040', creditCents: fees.access, subledgerRef: 'FAC:' + facilityId, memo: 'Access fee deducted from payout' }] : []),
];

export const hasPayoutFees = (f: Row) => f.obligor_type === 'SME' && ['WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE'].includes(f.product_family);

/** Fees already taken from this loan's payouts, from the books. */
export function feesTaken(db: DatabaseSync, facilityId: string): number {
  return Number(db.prepare(`SELECT COALESCE(SUM(l.credit_cents-l.debit_cents),0) n FROM journal_lines l
    WHERE l.subledger_ref=? AND l.account_code IN ('4030','4040')`).get('FAC:' + facilityId)!.n);
}

/** A loan recorded as paid out in full although it has fees. Null when there is nothing to record. */
export function feesNotTaken(db: DatabaseSync, f: Row): PayoutFees | null {
  if (!hasPayoutFees(f) || f.structure !== 'TERM' || !(f.disbursed_principal_cents > 0) || ['SETTLED', 'WRITTEN_OFF'].includes(f.status) || feesTaken(db, f.id)) return null;
  const fees = payoutFees(Number(f.disbursed_principal_cents), f);
  return fees.total > 0 && fees.total < Number(f.disbursed_principal_cents)
    && db.prepare("SELECT 1 FROM journals WHERE source_module='CREDIT_DISBURSEMENT' AND source_event_id=?").get(f.id) ? fees : null;
}

export const INCOME_TYPES = [
  { id: 'interest', label: 'Loan interest' }, { id: 'processing', label: 'Processing fees' }, { id: 'access', label: 'Access fees' },
  { id: 'maintenance', label: 'Maintenance fees' }, { id: 'other', label: 'Other income' },
] as const;
const TYPE_OF: Record<string, (typeof INCOME_TYPES)[number]['id']> = { '4010': 'processing', '4020': 'interest', '4030': 'processing', '4040': 'access', '4050': 'maintenance' };

/** Income in the books, by type and month. Fees post when money is paid out; interest and maintenance post when they are repaid. */
export function incomeByMonth(db: DatabaseSync) {
  return (db.prepare(`SELECT substr(j.posting_date,1,7) ym, l.account_code code, SUM(l.credit_cents-l.debit_cents) cents
    FROM journal_lines l JOIN journals j ON j.id=l.journal_id JOIN ledger_accounts a ON a.code=l.account_code
    WHERE a.account_type='INCOME' GROUP BY 1,2`).all() as Array<{ ym: string; code: string; cents: number }>)
    .map((r) => ({ ym: r.ym, type: TYPE_OF[r.code] ?? 'other', cents: Number(r.cents) }));
}
