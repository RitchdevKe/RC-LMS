import React, { useState } from 'react';
import { formatKes } from '../../types';

export interface MonthlyPerfPoint {
  month: string;
  targetKes: number;
  disbursedKes: number;
  expectedKes: number;
  collectedKes: number;
}

const series = [
  ['disbursedKes', 'Disbursed', '#390777'],
  ['expectedKes', 'Expected', '#a30653'],
  ['collectedKes', 'Collected', '#08717c'],
  ['targetKes', 'Target', '#934800'],
] as const;
const kes = (value: number) => formatKes(Math.round(value * 100));
const compact = new Intl.NumberFormat('en-GB', { notation: 'compact', maximumSignificantDigits: 3 });

export const DisbursementCollectionChart: React.FC<{ data: MonthlyPerfPoint[] }> = ({ data }) => {
  const [selected, select] = useState<number | null>(null);
  const peak = Math.max(0, ...data.flatMap(d => series.map(([key]) => d[key])));
  if (!peak) return <p className="py-6 text-sm text-[#514367]">No lending or collection activity in this period.</p>;

  // Round up to four equal, readable intervals in the actual range of the data.
  const power = 10 ** Math.floor(Math.log10(peak / 4));
  const step = Math.ceil(peak / (4 * power)) * power;
  const height = 156;
  const y = (value: number) => height * (1 - value / (4 * step));
  const width = 492;
  const group = width / data.length;
  const bar = group * 0.2;
  const current = data[selected ?? -1] ?? data[data.length - 1];

  return <div className="space-y-3">
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-semibold">
      {series.map(([key, label, color], i) => <span key={key} className="inline-flex items-center gap-1.5" style={{ color }}>
        <span aria-hidden="true" style={{ borderColor: color, backgroundColor: i === 3 ? 'transparent' : color }}
          className={i === 3 ? 'w-5 border-t-2 border-dashed' : 'h-2.5 w-2.5 rounded-sm'} />
        {label}
      </span>)}
    </div>
    <div className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 pt-2 text-xs text-[#514367]">
      <div className="flex flex-col justify-between text-right tabular-nums" style={{height: height + 20, marginTop: -10}}>
        {[4,3,2,1,0].map(i => <span key={i} className="leading-5">{compact.format(i * step)}</span>)}
      </div>
      <div className="relative min-w-0">
        <svg aria-hidden="true" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="w-full overflow-visible" height={height}>
          {[4,3,2,1,0].map(i => <line key={i} x2={width} y1={y(step*i)} y2={y(step*i)} stroke="#ded7e9" strokeDasharray={i ? '4 3' : undefined}/>)}
          {data.map((d,i) => <g key={d.month}>
            {series.slice(0,3).map(([key,,color], j) =>
              <rect key={key} x={group*(i+0.5)+bar*(1.2*j-1.7)} y={y(d[key])} width={bar}
                height={height-y(d[key])} rx="2" fill={color}/>)}
          </g>)}
          <polyline points={data.map((d,i) => group*(i+0.5)+','+y(d.targetKes)).join(' ')}
            stroke={series[3][2]} strokeWidth="2" strokeDasharray="5 4" fill="none"/>
        </svg>
        <div className="absolute inset-x-0 top-0 flex" style={{height}}>
          {data.map((d,i) => <button key={d.month} type="button" aria-pressed={current===d}
            className="flex-1 rounded-sm hover:bg-purple-900/5 focus-visible:outline-2 focus-visible:outline-purple-700"
            aria-label={d.month+' · '+series.map(([key,label]) => label+' '+kes(d[key])).join(', ')}
            onMouseEnter={()=>select(i)} onFocus={()=>select(i)} onClick={()=>select(i)}/>)}
        </div>
      </div>
      <strong>KES</strong>
      <div className="flex">{data.map(d => <span key={d.month} className={'flex-1 text-center '+(current===d?'font-bold underline underline-offset-4':'')}>{d.month}</span>)}</div>
    </div>
    <div className="rounded-xl bg-[#f7f5fb] p-3">
      <strong className="text-sm text-[#310264]">{current.month} · Amounts in KES</strong>
      <dl className="mt-1 grid grid-cols-2 gap-2">
        {series.map(([key,label]) => <div key={key} className="flex flex-wrap justify-between gap-x-2">
          <dt className="text-xs text-[#514367]">{label}</dt>
          <dd className="font-mono-num text-sm font-semibold">{kes(current[key])}</dd>
        </div>)}
      </dl>
    </div>
  </div>;
};
