import React from 'react';
import { ArrowUpRight } from 'lucide-react';
import { Sparkline } from '../charts/Sparkline';

const TONE_ACCENTS: Record<
  string,
  { borderClasses: string; spark: string; dot: string; pill: string; subtext: string }
> = {
  purple: {
    borderClasses:
      'border-t-[#310264] border-b-[#9403AC]/85 border-x-[#9403AC]/35',
    spark: '#9403AC',
    dot: 'bg-[#310264]',
    pill: 'bg-[#9403AC]/10 text-[#310264]',
    subtext: 'text-[#5B4D72]',
  },
  magenta: {
    borderClasses:
      'border-t-[#A30653] border-b-[#A30653]/80 border-x-[#A30653]/35',
    spark: '#A30653',
    dot: 'bg-[#A30653]',
    pill: 'bg-[#A30653]/10 text-[#A30653]',
    subtext: 'text-[#5B4D72]',
  },
  orange: {
    borderClasses:
      'border-t-[#F86805] border-b-[#FE9A02]/90 border-x-[#F86805]/35',
    spark: '#F86805',
    dot: 'bg-[#F86805]',
    pill: 'bg-[#F86805]/12 text-[#C84E00]',
    subtext: 'text-[#5B4D72]',
  },
  teal: {
    borderClasses:
      'border-t-[#087F8C] border-b-[#087F8C]/80 border-x-[#087F8C]/35',
    spark: '#087F8C',
    dot: 'bg-[#087F8C]',
    pill: 'bg-[#087F8C]/12 text-[#06636D]',
    subtext: 'text-[#5B4D72]',
  },
};

export const MetricCard: React.FC<{
  label: string;
  value: string;
  context?: string;
  tone?: string;
  sparkline?: number[];
  onClick?: () => void;
}> = ({ label, value, context, tone = 'purple', sparkline = [], onClick }) => {
  const accent = TONE_ACCENTS[tone] || TONE_ACCENTS.purple;
  const hasSparkline = sparkline.length > 1;

  let trendLabel: string | null = null;
  if (hasSparkline) {
    const first = sparkline[0];
    const last = sparkline[sparkline.length - 1];
    if (first > 0) {
      const pct = ((last - first) / first) * 100;
      trendLabel = `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
    }
  }

  return (
    <div
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={onClick ? event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onClick();
        }
      } : undefined}
      onClick={onClick}
      className={`group relative overflow-hidden rounded-2xl border-t-[5px] border-b-[2.5px] border-x bg-white px-4 pt-3 ${
        hasSparkline ? 'pb-1' : 'pb-2'
      } shadow-xs transition-all duration-200 hover:shadow-md ${
        accent.borderClasses
      } ${onClick ? 'cursor-pointer focus-visible:ring-2 focus-visible:ring-purple-700 hover:-translate-y-0.5' : ''}`}
    >
      {/* Full-bleed background performance area chart */}
      {hasSparkline && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-14 opacity-90 transition-opacity group-hover:opacity-100">
          <Sparkline data={sparkline} color={accent.spark} backgroundMode />
        </div>
      )}

      {/* Foreground Card Content */}
      <div className="relative z-10 flex min-h-[88px] flex-col justify-between">
        <div className="metric-title flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={`h-2 w-2 shrink-0 rounded-full ${accent.dot}`} />
            <span className="truncate text-[10.5px] font-bold uppercase tracking-wider text-[#5B4D72]">
              {label}
            </span>
          </div>
          {trendLabel && (
            <span
              className={`shrink-0 rounded-full px-1.5 py-0.5 font-mono-num text-[10px] font-bold ${accent.pill}`}
            >
              {trendLabel}
            </span>
          )}
        </div>

        <div className="mt-2.5 flex items-end justify-between gap-2">
          <div className="min-w-0">
            <div className="font-mono-num text-lg font-extrabold leading-none tracking-tight text-[#1A0D2E]">
              {value}
            </div>
            {!hasSparkline && context && (
              <div className={`mt-0.5 truncate text-[11px] font-medium ${accent.subtext}`}>
                {context}
              </div>
            )}
          </div>
          {onClick && (
            <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-lg bg-white/90 text-[#310264] shadow-2xs ring-1 ring-[#E6E0F0] transition group-hover:bg-[#310264] group-hover:text-white">
              <ArrowUpRight className="h-3 w-3" />
            </span>
          )}
        </div>
      </div>
    </div>
  );
};
