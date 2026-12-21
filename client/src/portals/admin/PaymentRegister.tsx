import {useState} from 'react';
import {formatKes} from '../../types';
export type Movement={id:string;direction:string;date:string;reference:string;channel:string;party:string;amount:number;account:string;source:string;match:string;journal?:string;posted:boolean};

export function PaymentRegister({items,view}:{items:Movement[];view:string}){
 const recon=view==='reconciliations',out=view==='outbound';
 const [q,search]=useState(''),[status,filter]=useState('All'),[page,move]=useState(0);
 const list=items.filter(m=>m.direction===(out?'OUTBOUND':'INBOUND'));
 const matches=list.filter(m=>(status==='All'||m.match===status)&&[m.reference,m.account,m.source,m.journal,m.party,m.channel,m.date].join(' ').toLowerCase().includes(q.trim().toLowerCase()));
 const total=matches.reduce((n,m)=>n+(m.posted?m.amount:0),0);
 const start=Math.min(page,Math.max(0,Math.floor((matches.length-1)/10)))*10;
 const chip='min-h-10 rounded-lg border px-3 py-2 text-xs font-bold disabled:opacity-40';
 return <section className="min-w-0 space-y-4 rounded-2xl border border-[#e6def2] bg-white p-4 text-xs text-[#310264] shadow-sm">
  <div className="flex flex-wrap items-start justify-between gap-3">
   <div><h1 className="text-lg font-extrabold">{recon?'Incoming payment reconciliation':out?'Outbound payments':'Inbound payments'}</h1>
    <p className="text-[#685979]">{out?'Payments made by MKASH, including loan disbursements.':'Payments received by MKASH. Select a row to see its source.'}</p></div>
   <div className="rounded-xl bg-[#f8f5fc] px-4 py-2"><p>{out?'Paid out':'Received'} · Filtered total</p><strong className="text-lg">{formatKes(total)}</strong></div>
  </div>
  <div className="flex flex-wrap items-center gap-2">
   <input type="search" aria-label="Search payment register" placeholder="Account, name, reference or journal" className="min-h-10 min-w-0 basis-64 grow rounded-lg border px-3" value={q} onChange={e=>{search(e.target.value);move(0)}}/>
   {!out&&['All','Matched','Pending matching'].map(x=><button type="button" key={x} aria-pressed={status===x} className={chip+(status===x?' bg-[#310264] text-white':'')} onClick={()=>{filter(x);move(0)}}>{x} · {x==='All'?list.length:list.filter(r=>r.match===x).length}</button>)}
  </div>
  {!matches.length&&<p className="rounded-xl bg-slate-50 p-4">No {out?'outgoing':'incoming'} payments match this view.</p>}
  <div>{matches.slice(start,start+10).map(m=><details key={m.id} className="border-t border-[#ebe5f1] py-3">
   <summary className="grid cursor-pointer grid-cols-2 items-center gap-2 break-words md:grid-cols-[1fr_1.4fr_1fr_1fr_1fr]">
    <div><b>{m.reference}</b><p>{m.date}</p></div>
    <div>{m.party||m.source}<p className="text-[#685979]">{m.channel.replaceAll('_',' ')}</p></div>
    <span>{m.account?'Account '+m.account:'—'}</span>
    <span className={'w-fit rounded-full px-2 py-1 font-bold '+(out||m.match==='Matched'?'bg-teal-50 text-teal-800':'bg-amber-50 text-amber-900')}>{out?m.posted?'Paid':'Statement only':m.match}</span>
    <strong className="text-sm md:text-right">{formatKes(m.amount)}</strong>
   </summary>
   <div className="mt-2 break-words rounded-lg bg-[#f8f5fc] p-3">{m.source} · {m.journal||'No linked journal'} · {m.posted?'Recorded':'Statement only · excluded from recorded total'}</div>
  </details>)}</div>
  {matches.length>10&&<div className="flex items-center justify-end gap-2"><button className={chip} disabled={!start} onClick={()=>move(start/10-1)}>Previous</button>
    {start+1}–{Math.min(start+10,matches.length)} of {matches.length}
    <button className={chip} disabled={start+10>=matches.length} onClick={()=>move(start/10+1)}>Next</button></div>}
  <p className="text-[#685979]">Statement-only entries are excluded from the total. {out?'Pending and failed instructions appear in the payout queue below.':'Pending matches need an account allocation or supporting evidence.'}</p>
 </section>
}
