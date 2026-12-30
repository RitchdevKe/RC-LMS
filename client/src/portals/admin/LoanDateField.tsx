import { nairobiToday } from './companyDocuments';

/** Company loans can start on a past date. Payroll limits and individual loans follow their own calendars. */
export const canBackdate = (app: { borrower_type?: string; product_family: string }) =>
  ['WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE'].includes(app.product_family) && app.borrower_type !== 'INDIVIDUAL';

export function LoanDateField({ value, onChange, disbursing }: { value: string; onChange: (date: string) => void; disbursing: boolean }) {
  return (
    <label className="block font-bold text-[#162E6E]">
      Loan start date (optional)
      <input type="date" max={nairobiToday()} value={value} onChange={(e) => onChange(e.target.value)}
        className="mt-1 w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-normal" />
      <span className="mt-1 block text-[11px] font-normal text-[#4A5878]">
        {disbursing
          ? 'Leave empty to use the date on the bank line. A past date must match that line.'
          : 'Leave empty to start today, or pick a past date to backdate the loan.'} Due dates count from this date.
      </span>
    </label>
  );
}
