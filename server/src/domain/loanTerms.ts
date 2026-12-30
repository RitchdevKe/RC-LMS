import type { DatabaseSync } from 'node:sqlite';
import { companyFeePct } from './advanceFee.js';
import { applicationProduct, familyProduct } from './products.js';
import { loanPlan } from './instalments.js';
import { feesTaken } from './loanFees.js';

type Row = Record<string, any>;

/** Interest and fees a company can agree for its own loans. Each is a percentage in Settings > Rates & Rules. */
export const LOAN_TERMS = [
  { field: 'interestRateBps', column: 'interest_rate_bps', rule: 'CUSTOM_MONTHLY_RATE_PCT', prefix: 'COMPANY_LOAN_RATE:', label: 'Loan interest' },
  { field: 'feeBps', column: 'fee_bps', rule: 'CUSTOM_PROCESSING_FEE_PCT', prefix: 'COMPANY_LOAN_FEE:', label: 'Loan processing fee' },
  { field: 'accessFeeBps', column: 'access_fee_bps', rule: 'CUSTOM_ACCESS_FEE_PCT', prefix: 'COMPANY_LOAN_ACCESS:', label: 'Loan access fee' },
  { field: 'maintenanceFeeBps', column: 'maintenance_fee_bps', rule: 'CUSTOM_MAINTENANCE_FEE_PCT', prefix: 'COMPANY_LOAN_MAINTENANCE:', label: 'Loan maintenance fee' },
] as const;
export type LoanTermRow = Record<(typeof LOAN_TERMS)[number]['column'], number>;

export const loanTermForKey = (key: string) => LOAN_TERMS.find((t) => key.startsWith(t.prefix));
export const isCompanyLoan = (a: { product_family: string; borrower_type: string }) =>
  a.borrower_type === 'SME' && ['WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE'].includes(a.product_family);

export const LOAN_TERM_RULE = 'Enter interest and fees from 0% to 100%, with at most two decimal places.';
export const loanTermError = (value: string) => (value === '' || (/^\d{1,3}(\.\d{1,2})?$/.test(value) && Number(value) <= 100) ? null : LOAN_TERM_RULE);

const own = (db: DatabaseSync, smeId: string, rule: string) => {
  const pct = companyFeePct(db, smeId, rule);
  return pct === null || pct === '' ? null : Math.round(Number(pct) * 100);
};

/** What a company pays: its own rate where Settings has one, otherwise the product's. */
export function companyLoanTerms(db: DatabaseSync, smeId: string, product: Row | undefined): LoanTermRow {
  const standard: Row = product ?? { interest_rate_bps: 300, fee_bps: 200 };
  return Object.fromEntries(LOAN_TERMS.map((t) => [t.column, own(db, smeId, t.rule) ?? Number(standard[t.column] ?? 0)])) as LoanTermRow;
}

/** Terms of an application: the loan's once booked, else what staff entered, else what the company pays. */
export function applicationTerms(db: DatabaseSync, app: Row): LoanTermRow {
  const loan = db.prepare('SELECT * FROM facilities WHERE application_id=? LIMIT 1').get(app.id) as Row | undefined;
  const base = companyLoanTerms(db, app.borrower_id, applicationProduct(db, app as { product_family: string }));
  return Object.fromEntries(LOAN_TERMS.map((t) => [t.column, Number(loan?.[t.column] ?? app[t.column] ?? base[t.column])])) as LoanTermRow;
}

/** Interest and fees in a request body, by column. An error message when one is not valid. */
export function readLoanTerms(body: Row): Partial<LoanTermRow> | string {
  const out: Partial<LoanTermRow> = {};
  for (const t of LOAN_TERMS) {
    const v = body?.[t.field];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 10000) return LOAN_TERM_RULE;
    out[t.column] = v;
  }
  return out;
}

/** After a company's rates change in Settings, its open loans follow, as long as no payment has been recorded on them. */
export function repriceOpenLoans(db: DatabaseSync, smeId: string, columns: string[]) {
  const changed: Array<{ id: string; facilityNo: string; before: Row; after: Row }> = [];
  const loans = db.prepare(`SELECT f.*, a.product_id AS app_product FROM facilities f LEFT JOIN credit_applications a ON a.id=f.application_id
    WHERE f.obligor_type='SME' AND f.obligor_id=? AND f.product_family IN ('WORKING_CAPITAL','DIGITAL_INFRASTRUCTURE') AND f.status IN ('ACTIVE','OVERDUE')
      AND NOT EXISTS (SELECT 1 FROM payment_receipts r WHERE r.facility_id=f.id AND r.clearing_status<>'RETURNED')`).all(smeId) as Row[];
  for (const f of loans) {
    if (!loanPlan(db, f.id)) continue;
    const terms: Row = companyLoanTerms(db, smeId, f.app_product ? applicationProduct(db, { product_id: f.app_product, product_family: f.product_family }) : familyProduct(db, f.product_family));
    // Fees already deducted from the payout stay as they were charged.
    const taken = feesTaken(db, f.id) > 0;
    const moved = columns.filter((c) => Number(f[c] ?? 0) !== terms[c] && !(taken && ['fee_bps', 'access_fee_bps'].includes(c)));
    if (!moved.length) continue;
    for (const c of moved) if (LOAN_TERMS.some((t) => t.column === c)) db.prepare(`UPDATE facilities SET ${c}=? WHERE id=?`).run(terms[c], f.id);
    const pick = (row: Row) => Object.fromEntries(moved.map((c) => [c, row[c]]));
    changed.push({ id: f.id, facilityNo: f.facility_no, before: pick(f), after: pick(terms) });
  }
  return changed;
}
