import { nairobiToday } from './companyDocuments';
import { RepaymentDaySelect } from '../../components/common/TenorField';

/** Company loans can start on a past date. Payroll limits and individual loans follow their own calendars. */
export const canBackdate = (app: { borrower_type?: string; product_family: string }) =>
  ['WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE'].includes(app.product_family) && app.borrower_type !== 'INDIVIDUAL';

export function LoanDateField({ value, onChange }: { value: string; onChange: (date: string) => void }) {
  return (
    <label className="block font-bold text-[#162E6E]">
      Loan start date (optional)
      <input type="date" max={nairobiToday()} value={value} onChange={(e) => onChange(e.target.value)}
        className="mt-1 w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-normal" />
      <span className="mt-1 block text-[11px] font-normal text-[#4A5878]">
        Leave empty to start today, or pick a past date to backdate the loan. Due dates count from this date.
      </span>
    </label>
  );
}

/** SME term loans in months fall due on one agreed day of each month. */
export const hasRepaymentDay = (app: { borrower_type?: string; product_family: string; structure?: string; tenor_months?: number | null }) =>
  canBackdate(app) && app.structure === 'TERM' && !!app.tenor_months;

export function LoanRepaymentDay({ value, onChange }: { value?: number | null; onChange: (day?: number) => void }) {
  return (
    <label className="block font-bold text-[#162E6E]">
      Repayment date
      <RepaymentDaySelect className="mt-1 rounded-xl border border-[#DCE4F2] px-3 py-2 font-normal" value={value} onChange={onChange} />
      <span className="mt-1 block text-[11px] font-normal text-[#4A5878]">Every instalment falls due on this date. The first is the one closest to a month after the loan starts.</span>
    </label>
  );
}

export type LoanTerms = Partial<Record<'interest' | 'fee' | 'access' | 'maintenance', string>>;
type TermRow = Record<'interest_rate_bps' | 'fee_bps' | 'access_fee_bps' | 'maintenance_fee_bps', number>;
export const LOAN_TERM_FIELDS = [
  { key: 'interest', label: 'Interest a month (%)', field: 'interestRateBps', column: 'interest_rate_bps', rule: 'CUSTOM_MONTHLY_RATE_PCT', prefix: 'COMPANY_LOAN_RATE:' },
  { key: 'fee', label: 'Processing fee (%)', field: 'feeBps', column: 'fee_bps', rule: 'CUSTOM_PROCESSING_FEE_PCT', prefix: 'COMPANY_LOAN_FEE:' },
  { key: 'access', label: 'Access fee (%)', field: 'accessFeeBps', column: 'access_fee_bps', rule: 'CUSTOM_ACCESS_FEE_PCT', prefix: 'COMPANY_LOAN_ACCESS:' },
  { key: 'maintenance', label: 'Maintenance fee (%)', field: 'maintenanceFeeBps', column: 'maintenance_fee_bps', rule: 'CUSTOM_MAINTENANCE_FEE_PCT', prefix: 'COMPANY_LOAN_MAINTENANCE:' },
] as const;

/** Stored terms (hundredths of a percent) as the text shown in the boxes. */
export const termsText = (row?: Partial<TermRow> | null): LoanTerms => Object.fromEntries(LOAN_TERM_FIELDS.flatMap((f) => (row?.[f.column] == null ? [] : [[f.key, String(row[f.column]! / 100)]])));
/** The boxes as request fields. Empty boxes, and those equal to `same`, are left out. */
export const termsBody = (terms: LoanTerms, same?: Partial<TermRow> | null) => Object.fromEntries(LOAN_TERM_FIELDS.flatMap((f) => {
  const text = (terms[f.key] ?? '').trim(), bps = Math.round(Number(text) * 100);
  return text === '' || bps === same?.[f.column] ? [] : [[f.field, bps]];
}));
export const validTerms = (terms: LoanTerms) => LOAN_TERM_FIELDS.every((f) => /^(\d{1,3}(\.\d{1,2})?)?$/.test((terms[f.key] ?? '').trim()) && Number(terms[f.key] || 0) <= 100);

export function LoanTermsFields({ value, onChange, standard, note }: { value: LoanTerms; onChange: (terms: LoanTerms) => void; standard?: Partial<TermRow> | null; note?: string }) {
  return (
    <fieldset>
      <div className="grid grid-cols-2 gap-2">
        {LOAN_TERM_FIELDS.map((f) => (
          <label key={f.key} className="block text-xs font-bold text-[#162E6E]">
            {f.label}
            <input type="number" min="0" max="100" step="0.01" value={value[f.key] ?? ''} placeholder={standard?.[f.column] == null ? '' : String(standard[f.column]! / 100)}
              onChange={(e) => onChange({ ...value, [f.key]: e.target.value })} className="mt-1 w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-normal" />
          </label>
        ))}
      </div>
      {note && <p className="mt-1 text-[11px] text-[#4A5878]">{note}</p>}
    </fieldset>
  );
}
export const TERMS_NOTE = "If you change these, they become this company's rates in Settings > Rates & Rules once the loan is approved.";

/** Shown when a loan is paid out on approval. */
export const PayoutNote = () => (
  <p className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-2.5 text-xs font-normal text-[#4A5878]">
    The app creates the payout reference. This records the payout in the books but does not send money, so make the bank transfer yourself.
  </p>
);
