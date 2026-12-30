import '../sme/payroll.css';
import { useState } from 'react';
import {
  ArrowUpRight, Banknote, Bot, CalendarClock, CircleDollarSign, CreditCard, Eye, EyeOff, FileText, FolderUp,
  Landmark, ReceiptText, RefreshCw, Send, ShieldCheck, Wallet,
} from 'lucide-react';
import { formatKes } from '../../types';
import { nairobiToday } from '../admin/companyDocuments';

export const longDate = (iso: string) => new Date(iso.slice(0, 10) + 'T00:00:00Z')
  .toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

const isOpen = (f: any) => Number(f.outstanding_principal_cents) > 0 && !['SETTLED', 'WRITTEN_OFF'].includes(f.status);
const dueDate = (f: any) => String(f.next_due_date || f.maturity_date || '').slice(0, 10);
/** An open loan is late once its due date has passed. */
export const isLate = (f: any) => f.status === 'OVERDUE' || Number(f.days_past_due || 0) > 0 || (isOpen(f) && dueDate(f) !== '' && dueDate(f) < nairobiToday());

/** The payment that falls due first across the borrower's open loans. */
export function nextPayment(facilities: any[]) {
  const loan = facilities
    .filter(f => isOpen(f) && dueDate(f))
    .map(f => ({ no: String(f.facility_no), date: dueDate(f), cents: Number(f.instalment?.nextDueCents || 0) }))
    .sort((a, b) => a.date.localeCompare(b.date))[0];
  return loan && { ...loan, late: loan.date < nairobiToday() };
}

type Props = {
  name: string; kyc: string; risk: string; facilities: any[]; openApplications: number;
  limit: number; disbursed: number; balance: number; repaid: number;
  navigate?: (id: string) => void; refresh: () => void;
};

export function ClientBalances(p: Props) {
  const [hidden, setHidden] = useState(false);
  const money = (v: number) => hidden ? '••••••' : formatKes(v);
  const next = nextPayment(p.facilities);
  const go = (id: string) => () => p.navigate?.(id);
  const actions = [
    { label: 'Apply', Icon: Send, id: 'client:apply' },
    { label: 'Pay', Icon: CreditCard, id: 'client:pay' },
    { label: 'Statements', Icon: FileText, id: 'client:facilities' },
    { label: 'Documents', Icon: FolderUp, id: 'client:documents' },
    { label: 'Credit score', Icon: Bot, id: 'client:ai-scoring' },
  ];
  const secondary = [
    { name: 'Disbursed principal', value: money(p.disbursed), Icon: Banknote, id: 'client:facilities' },
    { name: 'Principal repaid', value: money(p.repaid), Icon: ReceiptText, id: 'client:receipts' },
    { name: 'Open applications', value: p.openApplications, Icon: FileText, id: 'client:applications' },
    { name: 'Risk rating', value: p.risk, Icon: ShieldCheck, id: 'client:ai-scoring' },
  ];
  return <div className="pay-workspace pay-block"><div className="pay-overview">
    <h1 className="sr-only">Account overview</h1>
    <div className="pay-wallet">
      <section className="pay-card pay-limit">
        <div className="pay-card-head"><i><Wallet /></i><h2>Loan balance</h2>
          <button type="button" className="pay-eye" aria-label={hidden ? 'Show card balances' : 'Hide card balances'} onClick={() => setHidden(!hidden)}>
            {hidden ? <EyeOff size={18} /> : <Eye size={18} />}
          </button>
        </div>
        <strong>{money(p.balance)}</strong>
        <div className="pay-card-meta"><span className="pay-chip">KYC {p.kyc.toLowerCase().replace(/_/g, ' ')}</span>{p.name}</div>
        <button type="button" onClick={go('client:facilities')}>View loans <ArrowUpRight size={16} /></button>
      </section>
      <section className="pay-card pay-net" data-late={next?.late || undefined}>
        <div className="pay-card-head"><i><CalendarClock /></i><h2>{!next?.late ? 'Next payment' : next.cents ? 'Payment overdue' : 'Overdue since'}</h2></div>
        <strong>{!next ? 'Nothing due' : next.cents ? money(next.cents) : longDate(next.date)}</strong>
        <div className="pay-card-meta">{next ? <>{next.cents > 0 && <span className="pay-chip">{next.late ? 'Was due' : 'Due'} {longDate(next.date)}</span>}{next.no}</> : 'You have no payments due'}</div>
        <button type="button" onClick={go('client:pay')}>Make a payment <ArrowUpRight size={16} /></button>
      </section>
      <section className="pay-card pay-recovery">
        <div className="pay-card-head"><i><CircleDollarSign /></i><h2>Approved credit limit</h2></div>
        <strong>{money(p.limit)}</strong>
        <div className="pay-card-meta"><Landmark size={15} />{p.facilities.length} {p.facilities.length === 1 ? 'loan' : 'loans'}</div>
        <button type="button" onClick={go('client:products')}>See loan products <ArrowUpRight size={16} /></button>
      </section>
    </div>
    <nav className="pay-quick" aria-label="Quick actions">
      {p.navigate && actions.map(({ label, Icon, id }) => <button type="button" key={id} onClick={go(id)}><i><Icon /></i>{label}</button>)}
      <button type="button" onClick={p.refresh}><i><RefreshCw /></i>Refresh</button>
    </nav>
    <div className="pay-secondary">
      {secondary.map(({ name, value, Icon, id }) => <button type="button" key={name} onClick={go(id)}>
        <span><Icon size={16} />{name}</span><strong>{value}</strong><ArrowUpRight size={16} />
      </button>)}
    </div>
  </div></div>;
}
