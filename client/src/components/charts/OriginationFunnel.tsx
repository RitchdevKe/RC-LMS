import React from 'react';
import { formatKes } from '../../types';

export const OriginationFunnel: React.FC<{
  stages: Array<{ stage: string; count: number; pct: number }>;
}> = ({ stages }) => {
  if (!stages.some(s => s.count > 0)) return <p className="py-4 text-sm text-[#3A4B6D]">No originations recorded yet.</p>;
  const colors = ['#162E6E', '#0149C5', '#0B8BE8', '#5BC07A', '#1F9D45'];
  return (
    <div className="space-y-2.5">
      {stages.map((s, idx) => (
        <div key={s.stage}>
          <div className="mb-1 flex items-center justify-between text-xs">
            <span className="font-medium text-[#0F1B3D]">{s.stage}</span>
            <span className="font-mono-num font-semibold text-[#162E6E]">
              {s.count} <span className="text-[#4A5878]">({s.pct}%)</span>
            </span>
          </div>
          <div className="h-2.5 w-full overflow-hidden rounded-full bg-[#E9EFFA]">
            <div
              className="h-full rounded-full transition-all duration-500"
              style={{ width: `${Math.min(100, Math.max(0, s.pct))}%`, backgroundColor: colors[idx % colors.length] }}
            />
          </div>
        </div>
      ))}
    </div>
  );
};

export const ParAgeingChart: React.FC<{
  buckets: Array<{ bucket: string; amountCents: number; color: string }>;
}> = ({ buckets }) => {
  const total = buckets.reduce((s, b) => s + b.amountCents, 0);
  if (!total) return <p className="py-4 text-sm text-[#3A4B6D]">No outstanding amounts in these ageing bands.</p>;
  return (
    <div className="space-y-2.5">
      {buckets.map((b) => {
        const pct = (b.amountCents / total) * 100;
        return (
          <div key={b.bucket}>
            <div className="mb-1 flex items-center justify-between text-xs">
              <span className="font-medium text-[#0F1B3D]">{b.bucket}</span>
              <span className="font-mono-num font-semibold text-[#0F1B3D]">
                {formatKes(b.amountCents)} <span className="text-[#4A5878]">({pct.toFixed(1)}%)</span>
              </span>
            </div>
            <div className="h-2.5 w-full overflow-hidden rounded-full bg-[#E9EFFA]">
              <div
                className="h-full rounded-full transition-all duration-500"
                style={{ width: `${pct}%`, backgroundColor: b.color }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
};
