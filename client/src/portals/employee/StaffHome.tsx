import { SalaryEye, useSalaryPrivacy } from './SalaryPrivacy';
import { useState } from 'react';
import {
  ArrowDownToLine, ArrowUpRight, BadgeCheck, Banknote, CalendarDays, ChevronRight, CircleHelp,
  CreditCard, Eye, EyeOff, FileClock, Landmark, PhoneCall, UserRound, Wallet
} from 'lucide-react';
import { formatKes } from '../../types';
import { STATEMENT_STATUSES } from '../../components/SalaryStatement';
import { monthLabel, statusLabel, type Eligibility, type RequestState } from './advanceState';

type Props = {
  elig: Eligibility;
  state: RequestState;
  history: { status:string; net_payout_cents:number; remaining_recovery_cents:number }[];
  navigate: (id:string)=>void;
};

export function StaffHome({elig:e,state,history,navigate}:Props) {
  const [hidden, hide] = useState(false);
  const privacy = useSalaryPrivacy(e.snapshotId || 'pending');
  const balance = (cents:number) => hidden ? '••••••' : formatKes(cents);
  const salary = (cents:number) => e.snapshotId ? balance(cents) : 'Awaiting payroll';
  const received = history.filter(h=>STATEMENT_STATUSES.includes(h.status)).reduce((s,h)=>s+h.net_payout_cents,0);
  const due = history.reduce((sum,h)=>sum + (h.remaining_recovery_cents ?? 0),0);
  const last = history[0];
  const links = [
    {id:'eligibility', label:state.open ? 'Request' : 'Check eligibility', Icon:ArrowDownToLine},
    {id:'ussd', label:'USSD', Icon:PhoneCall},
    {id:'history', label:'History & statements', Icon:FileClock},
    {id:'profile', label:'Profile', Icon:UserRound},
    {id:'support', label:'Help', Icon:CircleHelp},
  ];
  const checks = [
    ['Employer enrolment', e.employerActive],
    ['Salary advance programme', e.productActive],
    ['Payout details', e.payoutReady],
    ['Active and approved roster', e.employeeStatus === 'ACTIVE' && e.rosterApproved],
    ['Confirmed net salary', !!e.snapshotId],
    ['Request window', e.withinWindow],
    ['Limit covers an advance tier', !!e.tierCents.length],
    ['App requests', state.open],
  ] as const;
  return <div className="staff-home">
    <div className="staff-wallet">
      <section className="staff-card staff-limit">
        <div className="staff-card-top">
          <span className="staff-card-icon"><Wallet size={19}/></span>
          <h2>Remaining advance limit</h2>
          <button type="button" className="staff-eye" aria-label={hidden?'Show balances':'Hide balances'} onClick={()=>{privacy.show(false);hide(!hidden);}}>
            {hidden?<EyeOff size={19}/>:<Eye size={19}/>}
          </button>
        </div>
        <strong className="staff-sum">{salary(e.availableLimitCents)}</strong>
        <div className="staff-card-meta"><span className="staff-tag">{state.title}</span>
          <span>{e.feeBps/100}% processing fee</span></div>
        <div className="staff-card-meta"><CalendarDays size={16}/> {e.windowStartDay}th–{e.windowEndDay}th each month · Nairobi</div>
      </section>
      <section className="staff-card staff-salary">
        <div className="staff-card-top"><span className="staff-card-icon"><Landmark size={19}/></span><h2>Net salary</h2>
          {e.snapshotId && <SalaryEye visible={privacy.visible && !hidden} show={on=>{hide(false);privacy.show(on);}}/>}
        </div>
        <strong className="staff-sum">{!e.snapshotId || privacy.visible ? salary(e.netSalaryCents) : '••••••'}</strong>
        <div className="staff-card-meta"><BadgeCheck size={16}/>{e.snapshotId?monthLabel(e.periodLabel):'Confirmation pending'}</div>
        <div>One-third cap <b>{!e.snapshotId ? 'Pending' : privacy.visible ? balance(e.oneThirdLimitCents) : '••••••'}</b></div>
      </section>
      <section className="staff-card staff-recovery">
        <div className="staff-card-top"><span className="staff-card-icon"><CreditCard size={19}/></span><h2>Outstanding</h2></div>
        <strong className="staff-sum">{balance(due)}</strong>
        <div className="staff-card-meta"><span className="staff-tag">{last?statusLabel(last.status):'No advances yet'}</span></div>
        <div>Repayment through payroll</div>
      </section>
    </div>
    <section className="staff-actions" aria-label="Quick actions">
      {links.map(({id,label,Icon})=><button key={id} type="button" onClick={()=>navigate('employee:'+id)}>
        <span><Icon size={21}/></span>{label}</button>)}
    </section>
    <section className="staff-panel staff-next">
      <div><h2>{state.open ? 'Ready to request' : state.title}</h2><p>{state.detail}</p></div>
      {state.action && <button className="staff-primary" type="button" onClick={()=>navigate(state.route)}>{state.action}<ArrowUpRight size={17}/></button>}
    </section>
    <details className="staff-panel staff-checks">
      <summary>How my limit works</summary>
      <p>Your ceiling is one third of confirmed net pay, rounded down to whole shillings. Outstanding advances and approved limits can reduce the amount you can request.</p>
      <div className="staff-check-grid">
        {checks.map(([name,pass])=><div key={name}><span>{name}</span><b data-pass={pass}>{pass?'Passed':'Unavailable'}</b></div>)}
      </div>
      <p>Total received across all paid advances <b>{balance(received)}</b></p>
      <button type="button" className="staff-link" onClick={()=>navigate('employee:profile')}>View salary source <ChevronRight size={16}/></button>
    </details>
    {last && <button className="staff-panel staff-latest" type="button" onClick={()=>navigate('employee:history')}>
      <Banknote size={22}/> Latest advance · {statusLabel(last.status)} <ChevronRight size={18}/>
    </button>}
  </div>;
}
