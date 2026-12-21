import React from 'react';
import { formatKes } from '../../types';

export interface DiversitySlice {
  name: string;
  valueCents: number;
  color: string;
}

export const ProductDiversityChart: React.FC<{ slices: DiversitySlice[] }> = ({ slices }) => {
  const total = slices.reduce((s, x) => s + x.valueCents, 0);
  if (!total) return <p className="py-6 text-sm text-[#514367]">No outstanding exposure across these products.</p>;
  const r = 56;
  const c = 2 * Math.PI * r;
  let offset = 0;

  return (
    <div className="flex flex-wrap items-center justify-center gap-4">
      <div title={formatKes(total)} className="relative h-44 w-44 shrink-0">
        <svg aria-hidden="true" viewBox="0 0 150 150" className="h-full w-full -rotate-90">
          <circle cx="75" cy="75" r={r} fill="none" stroke="#F1ECF8" strokeWidth="20" />
          {slices.map((slice) => {
            const pct = slice.valueCents / total;
            const dash = pct * c;
            const el = (
              <circle
                key={slice.name}
                cx="75"
                cy="75"
                r={r}
                fill="none"
                stroke={slice.color}
                strokeWidth="20"
                strokeDasharray={`${dash} ${c - dash}`}
                strokeDashoffset={-offset}
              />
            );
            offset += dash;
            return el;
          })}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-[#5B4D72]">
            Exposure
          </span>
          <span className="max-w-28 break-words font-mono-num text-sm font-bold text-[#310264]">
            {total < 100000000 ? formatKes(total) : 'KES ' + new Intl.NumberFormat('en-GB', { notation: 'compact', maximumSignificantDigits: 4 }).format(total / 100)}
          </span>
        </div>
      </div>

      <div className="min-w-0 basis-72 grow space-y-2.5">
        {slices.map((s) => {
          const pct = ((s.valueCents / total) * 100).toFixed(1);
          return (
            <div key={s.name} className="flex flex-wrap items-center justify-between gap-1 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: s.color }} />
                <span className="break-words font-medium text-[#1A0D2E]">{s.name}</span>
              </div>
              <div className="ml-auto min-w-0 break-words text-right">
                <span className="font-mono-num font-semibold text-[#310264]">{formatKes(s.valueCents)}</span>
                <span className="ml-1.5 text-[11px] text-[#5B4D72]">({pct}%)</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
