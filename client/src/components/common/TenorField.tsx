import { NumberField } from './NumberField';

export type Tenor = { tenorDays: number; tenorMonths?: number };

/** Loan length in days or months. Months are also kept as 30-day blocks for the estimates; the server sets the exact end date. */
export function TenorField({ value, onChange, className = 'rounded-xl border border-[#DCE4F2] px-3 py-2' }: {
  value: Tenor;
  onChange: (next: Tenor) => void;
  className?: string;
}) {
  const inMonths = value.tenorMonths !== undefined;
  const months = (n: number): Tenor => ({ tenorDays: n * 30, tenorMonths: n });
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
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
  );
}
