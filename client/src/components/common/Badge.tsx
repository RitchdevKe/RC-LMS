import React from 'react';

type Tone = 'purple' | 'magenta' | 'orange' | 'gold' | 'teal' | 'green' | 'red' | 'slate';

const TONE_MAP: Record<Tone, string> = {
  purple: 'bg-[#310264]/10 text-[#310264] border-[#310264]/20',
  magenta: 'bg-[#A30653]/10 text-[#A30653] border-[#A30653]/25',
  orange: 'bg-[#F86805]/12 text-[#C84E00] border-[#F86805]/25',
  gold: 'bg-[#FE9A02]/15 text-[#9C5C00] border-[#FE9A02]/35',
  teal: 'bg-[#087F8C]/12 text-[#06636D] border-[#087F8C]/30',
  green: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  red: 'bg-rose-50 text-rose-700 border-rose-200',
  slate: 'bg-slate-100 text-slate-700 border-slate-200',
};

export function statusTone(status: string): Tone {
  const s = (status || '').toUpperCase();
  if (['VERIFIED', 'CLEARED', 'MATCHED', 'CONFIRMED', 'PASS'].includes(s)) {
    return 'teal';
  }
  if (['ACTIVE', 'DISBURSED', 'PAID', 'APPROVED', 'SUCCESS', 'SETTLED', 'SETTLED_BY_PAYROLL_NETTING', 'SETTLED_BY_EMPLOYER_REMITTANCE'].includes(s)) {
    return 'green';
  }
  if (['PENDING', 'PENDING_CLEARING', 'UNDERWRITING', 'SUBMITTED', 'PREPARED', 'CONDITIONALLY_APPROVED', 'SME_APPROVED', 'ACCRUED', 'IN_PROGRESS', 'PARTIALLY_DISBURSED', 'LEGAL_REVIEW_PENDING'].includes(s)) {
    return 'gold';
  }
  if (['OVERDUE', 'FAILED', 'REJECTED', 'DECLINED', 'FIRED', 'LEFT', 'RETURNED', 'CRITICAL', 'HIGH'].includes(s)) {
    return 'red';
  }
  if (['NON_ASSIGNABLE_CONTRACTUAL_RIGHT', 'SUSPENDED', 'DEACTIVATED', 'HELD'].includes(s)) {
    return 'magenta';
  }
  return 'purple';
}

export const Badge: React.FC<{
  children: React.ReactNode;
  tone?: Tone;
  className?: string;
}> = ({ children, tone, className = '' }) => {
  const resolved = tone || (typeof children === 'string' ? statusTone(children) : 'purple');
  return (
    <span
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11px] font-semibold tracking-wide ${TONE_MAP[resolved]} ${className}`}
    >
      {children}
    </span>
  );
};
