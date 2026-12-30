import { NumberField } from './NumberField';

export type Tenor = { tenorDays: number; tenorMonths?: number; repaymentDay?: number };

export const ordinal = (n: number) => n + (n % 100 > 10 && n % 100 < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');

/** Day of the month every instalment falls due. */
export function RepaymentDaySelect({ value, onChange, className = 'rounded-xl border border-[#DCE4F2] px-3 py-2', empty = 'Same day the loan starts' }: { value?: number | null; onChange: (day?: number) => void; className?: string; empty?: string }) {
  return <select aria-label="Repayment date each month" value={value ?? ''} className={className + ' w-full'} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : undefined)}>
    <option value="">{empty}</option>
    {Array.from({ length: 31 }, (_, i) => <option key={i} value={i + 1}>{ordinal(i + 1)} of each month</option>)}
  </select>;
}

/** Loan length in days or months. Months are also kept as 30-day blocks for the estimates; the server sets the exact end date. */
export function TenorField({ value, onChange, instalments = false, className = 'rounded-xl border border-[#DCE4F2] px-3 py-2' }: {
  value: Tenor;
  onChange: (next: Tenor) => void;
  /** Term loans of companies can also set the date instalments fall due. */
  instalments?: boolean;
  className?: string;
}) {
  const inMonths = value.tenorMonths !== undefined;
  const months = (n: number): Tenor => ({ tenorDays: n * 30, tenorMonths: n });
  return (
    <div className="space-y-2"><div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
      <NumberField aria-label="Loan tenure" required min={1} max={inMonths ? 120 : 3650} step={1}
        value={inMonths ? value.tenorMonths : value.tenorDays}
        onChange={(e) => onChange(inMonths ? months(Number(e.target.value)) : { tenorDays: Number(e.target.value), tenorMonths: undefined })}
        className={className + ' w-full min-w-0'} />
      <select aria-label="Tenure in days or months" value={inMonths ? 'MONTHS' : 'DAYS'} className={className}
        onChange={(e) => onChange(e.target.value === 'MONTHS' ? months(Math.max(1, Math.round(value.tenorDays / 30))) : { tenorDays: value.tenorDays || 30, tenorMonths: undefined })}>
        <option value="DAYS">Days</option>
        <option value="MONTHS">Months</option>
      </select>
    </div>
    {instalments && (inMonths
      ? <label className="block font-semibold">Repayment date<RepaymentDaySelect className={className + ' mt-1 font-normal'} value={value.repaymentDay} onChange={(repaymentDay) => onChange({ tenorDays: value.tenorDays, tenorMonths: value.tenorMonths, repaymentDay })} />
          <span className="mt-1 block text-[11px] font-normal text-[#4A5878]">Every instalment falls due on this date. Shorter months use their last day.</span></label>
      : <p className="text-[11px] text-[#4A5878]">Choose months to set a monthly repayment date.</p>)}
    </div>
  );
}
