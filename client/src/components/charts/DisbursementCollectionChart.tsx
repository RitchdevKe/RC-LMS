import React, { useState } from 'react';

export interface MonthlyPerfPoint {
  month: string;
  targetKes: number;
  disbursedKes: number;
  expectedKes: number;
  collectedKes: number;
}

export const DisbursementCollectionChart: React.FC<{ data: MonthlyPerfPoint[] }> = ({ data }) => {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const maxVal = Math.max(
    ...data.flatMap((d) => [d.targetKes, d.disbursedKes, d.expectedKes, d.collectedKes]),
    1000000
  );

  const chartH = 190;
  const chartW = 560;
  const padL = 48;
  const padR = 16;
  const padT = 16;
  const padB = 28;
  const innerW = chartW - padL - padR;
  const innerH = chartH - padT - padB;
  const groupW = innerW / Math.max(data.length, 1);

  const yFor = (val: number) => padT + innerH - (val / maxVal) * innerH;

  const targetPoints = data
    .map((d, i) => `${(padL + i * groupW + groupW / 2).toFixed(1)},${yFor(d.targetKes).toFixed(1)}`)
    .join(' ');

  return (
    <div className="flex flex-col">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-4 text-xs">
          <span className="inline-flex items-center gap-1.5 font-medium text-[#310264]">
            <span className="h-2.5 w-2.5 rounded-xs bg-[#310264]" /> Disbursed Principal
          </span>
          <span className="inline-flex items-center gap-1.5 font-medium text-[#A30653]">
            <span className="h-2.5 w-2.5 rounded-xs bg-[#A30653]" /> Expected Repayment
          </span>
          <span className="inline-flex items-center gap-1.5 font-medium text-[#087F8C]">
            <span className="h-2.5 w-2.5 rounded-xs bg-[#087F8C]" /> Collected Cash
          </span>
          <span className="inline-flex items-center gap-1.5 font-medium text-[#FE9A02]">
            <span className="h-0.5 w-4 bg-[#FE9A02]" /> Disbursement Target
          </span>
        </div>
        {hoveredIdx !== null && data[hoveredIdx] && (
          <div className="rounded-lg bg-[#310264] px-3 py-1 text-[11px] font-medium text-white shadow-sm">
            {data[hoveredIdx].month}: Disbursed KES {(data[hoveredIdx].disbursedKes / 1e6).toFixed(2)}M • Collected KES {(data[hoveredIdx].collectedKes / 1e6).toFixed(2)}M
          </div>
        )}
      </div>

      <svg viewBox={`0 0 ${chartW} ${chartH}`} className="w-full h-56 overflow-visible">
        {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
          const y = padT + innerH - frac * innerH;
          const labelVal = ((maxVal * frac) / 1e6).toFixed(1);
          return (
            <g key={frac}>
              <line x1={padL} y1={y} x2={chartW - padR} y2={y} stroke="#E6E0F0" strokeDasharray="3 3" />
              <text x={padL - 8} y={y + 4} textAnchor="end" className="fill-[#5B4D72] text-[10px]">
                {labelVal}M
              </text>
            </g>
          );
        })}

        {data.map((d, i) => {
          const cx = padL + i * groupW + groupW / 2;
          const bw = Math.min(14, groupW * 0.22);
          const hDisb = (d.disbursedKes / maxVal) * innerH;
          const hExp = (d.expectedKes / maxVal) * innerH;
          const hCol = (d.collectedKes / maxVal) * innerH;

          return (
            <g
              key={d.month}
              onMouseEnter={() => setHoveredIdx(i)}
              onMouseLeave={() => setHoveredIdx(null)}
              className="cursor-pointer"
            >
              <rect
                x={cx - bw * 1.65}
                y={padT + innerH - hDisb}
                width={bw}
                height={Math.max(2, hDisb)}
                rx={3}
                fill="#310264"
                opacity={hoveredIdx === null || hoveredIdx === i ? 1 : 0.45}
              />
              <rect
                x={cx - bw * 0.45}
                y={padT + innerH - hExp}
                width={bw}
                height={Math.max(2, hExp)}
                rx={3}
                fill="#A30653"
                opacity={hoveredIdx === null || hoveredIdx === i ? 0.85 : 0.4}
              />
              <rect
                x={cx + bw * 0.75}
                y={padT + innerH - hCol}
                width={bw}
                height={Math.max(2, hCol)}
                rx={3}
                fill="#087F8C"
                opacity={hoveredIdx === null || hoveredIdx === i ? 1 : 0.45}
              />
              <text x={cx} y={chartH - 8} textAnchor="middle" className="fill-[#5B4D72] text-[11px] font-medium">
                {d.month}
              </text>
            </g>
          );
        })}

        <polyline
          fill="none"
          stroke="#FE9A02"
          strokeWidth="2.5"
          strokeDasharray="5 3"
          points={targetPoints}
        />
        {data.map((d, i) => (
          <circle
            key={d.month}
            cx={padL + i * groupW + groupW / 2}
            cy={yFor(d.targetKes)}
            r={3.5}
            fill="#FE9A02"
            stroke="#FFFFFF"
            strokeWidth={1.5}
          />
        ))}
      </svg>
    </div>
  );
};
