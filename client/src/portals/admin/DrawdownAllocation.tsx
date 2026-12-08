import { formatKes } from '../../types';

export interface OpenDrawdown {
  id: string;
  facility_id: string;
  drawdown_no: string;
  outstanding_cents: number;
}

export function DrawdownAllocation({ rows, facilityId, value, onChange }: {
  rows?: OpenDrawdown[]; facilityId: string; value: string; onChange: (id: string) => void;
}) {
  const choices = rows?.filter(row => row.facility_id === facilityId);
  if (!choices?.length) return null;
  return (
    <label className="block font-bold text-[#310264]">Allocate principal to
      <select value={value} onChange={e => onChange(e.target.value)} className="mt-1 w-full rounded-xl border border-[#E6E0F0] px-3 py-2">
        <option value="">Principal outside drawdowns</option>
        {choices.map(row => <option key={row.id} value={row.id}>{row.drawdown_no} · {formatKes(row.outstanding_cents)} outstanding</option>)}
      </select>
    </label>
  );
}
