import { nairobiToday } from './companyDocuments';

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

export const rateBps = (pct: string) => (pct.trim() === '' ? undefined : Math.round(Number(pct) * 100));

export function LoanRateField({ value, onChange }: { value: string; onChange: (pct: string) => void }) {
  return (
    <label className="block font-bold text-[#162E6E]">
      Interest a month, % (optional)
      <input type="number" min="0" max="100" step="0.01" placeholder="Product rate" value={value} onChange={(e) => onChange(e.target.value)}
        className="mt-1 w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-normal" />
      <span className="mt-1 block text-[11px] font-normal text-[#4A5878]">
        Leave empty to use the product's rate, or enter the rate agreed for this loan, for example 2.75.
      </span>
    </label>
  );
}

/** Shown when a loan is paid out on approval. */
export const PayoutNote = () => (
  <p className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-2.5 text-xs font-normal text-[#4A5878]">
    The app creates the payout reference. This records the payout in the books but does not send money, so make the bank transfer yourself.
  </p>
);
