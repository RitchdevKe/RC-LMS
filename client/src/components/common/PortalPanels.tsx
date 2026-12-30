import '../../portals/sme/payroll.css';
import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

/** The white title panel at the top of a page. Give a button `pay-plain` to keep it outlined when it comes first. */
export function PageHead({ title, status, tone = 'info', actions, note, children }: {
  title: ReactNode; status?: ReactNode; tone?: 'info' | 'good' | 'warn' | 'bad'; actions?: ReactNode; note?: ReactNode; children?: ReactNode;
}) {
  return <div className="pay-workspace pay-block">
    <header className="pay-section">
      <div className="flex flex-wrap justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="font-display text-xl font-extrabold text-[#102B6E]">{title}</h1>
            {status && <span className="pay-status" data-tone={tone}>{status}</span>}
          </div>
          {note && <p className="pay-subtitle">{note}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center">{actions}</div>}
      </div>
      {children}
    </header>
  </div>;
}

export type SummaryCard = { label: string; value: ReactNode; note: ReactNode; Icon: LucideIcon; progress?: number };

/** A row of coloured summary cards, as used across the Payroll portal. */
export function SummaryCards({ cards }: { cards: SummaryCard[] }) {
  return <div className="pay-workspace pay-block">
    <div className="pay-metrics">
      {cards.map(({ label, value, note, Icon, progress }) => <div key={label}>
        <div className="flex items-center justify-between font-semibold"><span>{label}</span><Icon aria-hidden="true" /></div>
        <div className="font-display text-2xl font-extrabold tabular-nums">{value}</div>
        <div className="text-[13px]">{note}</div>
        {progress !== undefined && <div className="mt-2 h-2 w-full overflow-hidden rounded-full">
          <div className="h-full rounded-full" style={{ width: `${Math.min(100, Math.max(0, progress))}%` }} />
        </div>}
      </div>)}
    </div>
  </div>;
}
