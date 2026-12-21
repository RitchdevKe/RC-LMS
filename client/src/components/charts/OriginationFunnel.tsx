import React from 'react';
import { formatKes } from '../../types';

export const OriginationFunnel: React.FC<{
  stages: Array<{ stage: string; count: number; pct: number }>;
}> = ({ stages }) => {
  if (!stages.some(s => s.count > 0)) return <p className="py-4 text-sm text-[#514367]">No originations recorded yet.</p>;
  const colors = ['#310264', '#9403AC', '#A30653', '#F86805', '#087F8C'];
  return (
    <div className="space-y-2.5">
      {stages.map((s, idx) => (
        <div key={s.stage}>
          <div className="mb-1 flex items-center justify-between text-xs">
            <span className="font-medium text-[#1A0D2E]">{s.stage}</span>
            <span className="font-mono-num font-semibold text-[#310264]">
              {s.count} <span className="text-[#5B4D72]">({s.pct}%)</span>
            </span>
          </div>
          <div className="h-2.5 w-full overflow-hidden rounded-full bg-[#F1ECF8]">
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
  if (!total) return <p className="py-4 text-sm text-[#514367]">No outstanding amounts in these ageing bands.</p>;
  return (
    <div className="space-y-2.5">
      {buckets.map((b) => {
        const pct = (b.amountCents / total) * 100;
        return (
          <div key={b.bucket}>
            <div className="mb-1 flex items-center justify-between text-xs">
              <span className="font-medium text-[#1A0D2E]">{b.bucket}</span>
              <span className="font-mono-num font-semibold text-[#1A0D2E]">
                {formatKes(b.amountCents)} <span className="text-[#5B4D72]">({pct.toFixed(1)}%)</span>
              </span>
            </div>
            <div className="h-2.5 w-full overflow-hidden rounded-full bg-[#F1ECF8]">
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
