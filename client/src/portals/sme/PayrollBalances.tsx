import { useState } from 'react';
import {
  ArrowUpRight, Banknote, CalendarDays, CircleDollarSign, ClipboardCheck, CreditCard, Eye,
  EyeOff, FileText, Landmark, ReceiptText, RefreshCw, Send, Users, Wallet
} from 'lucide-react';
import { formatKes } from '../../types';

type Props = {
  company:string; verified:string; date?:string; days:number|null; window:string;
  available:number|null; monthly:number; advances:number; staff:number; outstandingCount:number;
  approved:number; exposure:number; cleared:number; pending:number;
  navigate?:(id:string)=>void; refresh:()=>void;
};

export function PayrollBalances(p:Props) {
  const [hidden,setHidden]=useState(false);
  const money=(v:number)=>hidden?'••••••':formatKes(v);
  const actions=[
    {label:'New batch',Icon:Send,id:'sme:payroll-prepare'},
    {label:'Roll call',Icon:ClipboardCheck,id:'sme:roster-upload'},
    {label:'Batches',Icon:Wallet,id:'sme:payroll'},
    {label:'Repay',Icon:CreditCard,id:'sme:repayments'},
    {label:'SA ledger',Icon:FileText,id:'sme:sa-ledger'},
  ];
  const secondary=[
    {name:'Approved credit limits',value:p.approved,Icon:Landmark,id:'sme:facilities'},
    {name:'Outstanding principal',value:p.exposure,Icon:CircleDollarSign,id:'sme:facilities'},
    {name:'Cleared repayments',value:p.cleared,Icon:ReceiptText,id:'sme:receipts'},
    {name:'Uncleared cheques',value:p.pending,Icon:CreditCard,id:'sme:receipts'},
  ];
  const payday=p.date && p.days!==null
    ? new Date(p.date.slice(0,10)+'T00:00:00Z').toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric',timeZone:'UTC'})
    : null;
  return <div className="pay-overview">
    <h1 className="sr-only">Payroll overview</h1>
    <div className="pay-wallet">
      <section className="pay-card pay-limit">
        <div className="pay-card-head"><i><Wallet/></i><h2>Available payroll limit</h2>
          <button type="button" className="pay-eye" aria-label={hidden?'Show card balances':'Hide card balances'} onClick={()=>setHidden(!hidden)}>
            {hidden?<EyeOff size={18}/>:<Eye size={18}/>}
          </button>
        </div>
        <strong>{p.available===null?'No credit line':money(p.available)}</strong>
        <div className="pay-card-meta"><span className="pay-chip">KYB {p.verified.toLowerCase()}</span>{p.company}</div>
        <button type="button" onClick={()=>p.navigate?.('sme:facilities')}>View credit lines <ArrowUpRight size={16}/></button>
      </section>
      <section className="pay-card pay-net">
        <div className="pay-card-head"><i><Banknote/></i><h2>Monthly net payroll</h2></div>
        <strong>{money(p.monthly)}</strong>
        <div className="pay-card-meta"><CalendarDays size={15}/>{payday ?
          (p.days!<0?'Last scheduled · ':p.days===0?'Today · ':'Next · ')+payday:'Payday not set'}</div>
        <button type="button" onClick={()=>p.navigate?.('sme:roster')}><Users size={16}/>{p.staff} active staff <ArrowUpRight size={16}/></button>
      </section>
      <section className="pay-card pay-recovery">
        <div className="pay-card-head"><i><CircleDollarSign/></i><h2>Salary advances due</h2></div>
        <strong>{money(p.advances)}</strong>
        <div className="pay-card-meta"><span className="pay-chip">{p.window}</span>15th–20th</div>
        <button type="button" onClick={()=>p.navigate?.('sme:sa-ledger')}>{p.outstandingCount} open {p.outstandingCount===1?'advance':'advances'} <ArrowUpRight size={16}/></button>
      </section>
    </div>
    <nav className="pay-quick" aria-label="Payroll quick actions">
      {p.navigate && actions.map(({label,Icon,id})=><button type="button" key={id} onClick={()=>p.navigate?.(id)}>
        <i><Icon/></i>{label}
      </button>)}
      <button type="button" onClick={p.refresh}><i><RefreshCw/></i>Refresh</button>
    </nav>
    <div className="pay-secondary">
      {secondary.map(({name,value,Icon,id})=><button type="button" key={name} onClick={()=>p.navigate?.(id)}>
        <span><Icon size={16}/>{name}</span><strong>{money(value)}</strong><ArrowUpRight size={16}/>
      </button>)}
    </div>
  </div>;
}
