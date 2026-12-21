import {useState} from 'react';
import {createPortal} from 'react-dom';
import {FileText,Printer} from 'lucide-react';
import {formatKes} from '../types';
import {apiFetch} from '../api/client';
import {Modal} from './common/Modal';

export function LoanStatement({data:s}:{data:any}){
 if(!s)return null;
 const c=s.company;
 const money=(value:number)=>value?formatKes(value):'—';
 const last=s.entries.at(-1)?.balance||0;
 const content=<section className="min-w-0 space-y-4 break-words bg-white p-2 text-xs text-[#261439]">
   <header className="flex flex-wrap items-center justify-between gap-3 border-b-2 border-[#490574] pb-4">
    <img src={c.logoDataUrl} alt={c.companyName} className="max-h-16 w-40 rounded-lg bg-[#310264] p-2 object-contain"/>
    <div className="min-w-0"><strong className="text-base">{c.companyName}</strong>
      <p>{[c.address,c.phone,c.email].filter(Boolean).join(' · ')}</p>
      <p>{[c.kraPin&&'KRA PIN '+c.kraPin,c.cbkLicense&&'CBK licence '+c.cbkLicense].filter(Boolean).join(' · ')}</p>
      {c.settlementBank&&<p>{c.settlementBank}</p>}</div>
   </header>
   <div><strong className="text-lg">Loan statement</strong><p>{s.owner} · {s.family.replaceAll('_',' ')}</p>
    <p>{s.loan} · {s.status.replaceAll('_',' ')} · As at {s.asOf}</p></div>
   <div className="grid grid-cols-2 gap-3 rounded-xl bg-[#f7f4fc] p-3 sm:grid-cols-4">
    <div>Loan account<p className="text-sm font-bold">{s.account}</p></div>
    <div>Principal due<p className="font-bold">{formatKes(s.principal)}</p></div>
    <div>Customer credit<p className="font-bold text-teal-800">{formatKes(s.creditHeld)}</p></div>
    <div>Statement balance<p className="font-bold">{formatKes(last)}</p></div>
   </div>
   {s.fee!=null&&<p>Fee {formatKes(s.fee)} · Net payout {formatKes(s.net)}</p>}
   <div className="overflow-x-auto"><table className="w-full text-left text-[11px] tabular-nums">
    <thead><tr className="border-b text-[#58416e]"><th>Date</th><th>Transaction</th><th className="text-right">Debit</th><th className="text-right">Credit</th><th className="text-right">Balance</th></tr></thead>
    <tbody>{s.entries.map((e:any,i:number)=><tr key={i} className="break-inside-avoid border-b align-top">
     <td className="py-2 pr-2">{e.date}</td><td className="py-2 pr-2">{e.detail}<p className="text-[#625476]">{e.ref}</p></td>
     <td className="py-2 pl-2 text-right">{money(e.debit)}</td><td className="py-2 pl-2 text-right text-teal-800">{money(e.credit)}</td>
     <td className="py-2 pl-2 text-right font-semibold">{formatKes(e.balance)}</td></tr>)}</tbody></table></div>
   {!s.entries.length&&<p>No posted activity on this loan.</p>}
   {s.uses.map((u:any)=><p key={u.invoice_no+u.external_ref}>{u.posting_date} · {formatKes(u.amount_cents)} from {u.external_ref} applied to {u.invoice_no} from customer credit.</p>)}
   {s.family==='WORKING_CAPITAL'&&c.paybill&&<p className="border-t pt-2">M-Pesa Paybill <b>{c.paybill}</b> · Enter loan account <b>{s.account}</b></p>}
   <p>Amounts in KES. The balance includes billed charges and all payments received. Unbilled prepayments are shown as customer credit.</p>
 </section>;
 return <><div className="mb-2 print:hidden">{content}
  <button type="button" className="rc-btn-primary inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-bold" onClick={()=>window.print()}><Printer size={16}/>Print or save PDF</button></div>
  {createPortal(<div className="mkash-sheet hidden">{content}<style>{'@media print{body:has(>.mkash-sheet)>:not(.mkash-sheet){display:none!important}body>.mkash-sheet{display:block!important}body:has(>.mkash-sheet){overflow:visible!important;height:auto!important}.mkash-sheet .overflow-x-auto{overflow:visible!important}}'}</style></div>,document.body)}
 </>;
}

export function StatementButton({id,advance=false,account}:{id:string;advance?:boolean;account?:string}){
 const [data,show]=useState<any>(),[busy,wait]=useState(false),[error,fail]=useState('');
 async function load(){
   wait(true);fail('');
   try{
     const result=await apiFetch<{statement:any}>((advance?'/employee/advances/':'/credit/facilities/')+encodeURIComponent(id)+'/statement');
     if(!result.statement)throw Error('This loan account is unavailable.');
     show(result.statement);
   }catch(e:any){fail(e.message)}finally{wait(false)}
 }
 return <>
  <button type="button" className="inline-flex min-h-10 max-w-full flex-wrap items-center gap-1 rounded-lg border border-[#dcd4eb] bg-white px-3 py-2 text-xs font-semibold text-[#490574]" disabled={busy} onClick={load}><FileText size={15}/>{busy?'Opening…':'Statement'}{account&&' · '+account}</button>
  {error&&<span role="alert" className="text-xs text-red-800">{error}</span>}
  {data&&<Modal open title={'Loan account '+data.account} onClose={()=>show(undefined)}><LoanStatement data={data}/></Modal>}
 </>
}
