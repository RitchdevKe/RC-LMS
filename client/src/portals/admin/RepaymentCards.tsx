import { nairobiToday } from './companyDocuments';
import { SalaryStatement } from '../../components/SalaryStatement';
import { mayDo } from '../../utils/access';
import {StatementButton} from '../../components/LoanStatement';
import {LoanInstalments} from '../../components/InstalmentPlan';
import { BorrowerRequests } from './BorrowerRequests';
import { useEffect, useState } from 'react';
import { apiFetch, getStoredToken } from '../../api/client';
import { formatKes, type AuthUser } from '../../types';
import { DrawdownAllocation } from './DrawdownAllocation';
import { readUpload } from '../../utils/uploads';
import { Modal } from '../../components/common/Modal';
import { CheckCircle2, Download, ChevronDown } from 'lucide-react';

const MAX_SLIP_MB=10;
const field='block min-h-11 min-w-0 w-full rounded-xl border border-[#CED9EF] bg-white px-3 py-2 text-sm font-normal text-[#152549]';
const secondary='min-h-10 rounded-xl border border-[#CED9EF] bg-white px-3 py-2 font-semibold text-[#052585] hover:bg-blue-50';
const primary='rc-btn-primary min-h-11 rounded-xl px-5 py-2 text-sm font-bold disabled:opacity-50';
const normalize=(s:string)=>s?.trim().toLowerCase();
const money=(s:string)=>/^\d+(\.\d{1,2})?$/.test(s)?Math.round(Number(s)*100):s===''?0:NaN;
const amount=(cents:number)=>(cents/100).toFixed(2);
type Advance={employee_id:string;status:string;requested_amount_cents:number;id:string;employee_name:string;advance_no:string;requested_at:string;remaining_recovery_cents:number;reserved_batch?:string;revision_batch?:string};
type Paid={advance_no:string;employee_name:string;amount_cents:number;remaining_cents:number};
type Receipt={company:string;reference:string;number:string;date:string;channel:string;rows:Paid[]};


export function suggestOldest(advances:Advance[],total:number){
  const result:Record<string,string>={};
  for(const a of advances){
    if(!total)break;
    if(a.reserved_batch)continue;
    const used=Math.min(total,a.remaining_recovery_cents);
    result[a.id]=amount(used);
    total-=used;
  }
  return result;
}

function ReceiptView({receipt,close}:{receipt:Receipt;close:()=>void}){
  const total=receipt.rows.reduce((sum,r)=>sum+r.amount_cents,0);
  const save=()=>{
    const lines=['MKASH | Payment receipt',receipt.number,receipt.company,receipt.date+' | '+receipt.channel+' | '+receipt.reference,
      ...receipt.rows.map(r=>r.advance_no+' | '+r.employee_name+' | Paid '+formatKes(r.amount_cents)+' | Balance '+formatKes(r.remaining_cents)),
      'Total received '+formatKes(total)];
    const url=URL.createObjectURL(new Blob([lines.join('\r\n')],{type:'text/plain;charset=utf-8'}));
    const a=document.createElement('a');a.href=url;a.download='MKASH-'+receipt.number.replace(/[^A-Za-z0-9_-]/g,'')+'.txt';a.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  };
  return <Modal open title="Payment receipt" onClose={close}>
    <section className="space-y-4 break-words text-sm">
      <div className="rounded-xl bg-emerald-50 p-4 text-emerald-900">
        <CheckCircle2 className="mb-1"/><strong>{receipt.company}</strong>
        <p className="text-xl font-bold">{formatKes(total)}</p>
        <p>{receipt.date} &middot; {receipt.channel.replace('_',' ')} &middot; {receipt.reference}</p>
        <p>{receipt.number}</p>
      </div>
      {receipt.rows.map(row=><div key={row.advance_no} className="flex flex-wrap justify-between gap-2 border-b pb-2">
        <div>{row.employee_name}<p>{row.advance_no}</p></div>
        <div>Paid {formatKes(row.amount_cents)}<p>Balance {formatKes(row.remaining_cents)}</p></div>
      </div>)}
      <div className="flex flex-wrap justify-end gap-2"><button className={secondary} onClick={close}>Done</button>
        <button className={primary} onClick={save}><Download className="mr-2 inline h-4 w-4"/>Download receipt</button></div>
    </section>
  </Modal>
}


type Row=Record<string,any>;
type Context={revisable?:string[];companies:Row[];statements:Row[];invoices:Row[];requests:Row[]};
const labels:Record<string,string>={SALARY_ADVANCE:'Salary Advance',PAYROLL_FINANCING:'Payroll Credit',WORKING_CAPITAL:'Working Capital',DIGITAL_INFRASTRUCTURE:'Digital Infra',INDIVIDUAL_LOAN:'Individual Loan'};
const endpoint='/finance/repayments';
const due=(r:Row)=>Number(r.remaining_recovery_cents??r.outstanding_principal_cents??0)+(r.product_family==='PAYROLL_FINANCING'?Number(r.accrued_interest_fees_cents||0):0);
const sum=(rows:Row[])=>rows.reduce((n,r)=>n+due(r),0);
const issued=(a:Row)=>['DISBURSED','EMPLOYER_OVERDUE','SETTLED_BY_PAYROLL_NETTING','SETTLED_BY_EMPLOYER_REMITTANCE'].includes(a.status);
const ordered=(a:Row,b:Row)=>a.requested_at.localeCompare(b.requested_at)||a.advance_no.localeCompare(b.advance_no);

function Review({rows,refresh,current,setCurrent}:{
 rows:Row[];refresh:()=>void;current?:Row;setCurrent:(request?:Row)=>void
}){
 const [note,setNote]=useState(''),[error,setError]=useState(''),[saving,wait]=useState(false);
 const [receipt,setReceipt]=useState<Receipt>();
 const pending=rows.filter(r=>r.status==='PENDING');
 const s=current?.summary;
 async function downloadSlip(request:Row){
   try{
     setError('');
     const response=await fetch('/api'+endpoint+'/'+request.id+'/slip',{headers:{Authorization:'Bearer '+getStoredToken()}});
     if(!response.ok)throw Error('The bank slip is unavailable to this login.');
     const url=URL.createObjectURL(await response.blob());
     const a=document.createElement('a');a.href=url;a.download='bank-slip.'+request.summary.slip.ext;a.click();
     setTimeout(()=>URL.revokeObjectURL(url),3000);
   }catch(e:any){setError(e.message)}
 }
 async function decide(decision:string){
   if(!current||!note.trim()||saving)return;
   wait(true);setError('');
   try{
     await apiFetch(endpoint+'/'+current.id,{method:'POST',body:JSON.stringify({decision,note})});
     setCurrent(undefined);refresh();
   }catch(e:any){setError(e.message)}finally{wait(false)}
 }
 if(!rows.length)return null;
 return <section className={'space-y-2 rounded-2xl border p-4 text-xs '+(pending.length?'border-[#1F9D45] bg-[#E6F6EB] shadow-sm':'border-[#D9E3F6] bg-white')}>
  <h3 className={'text-sm font-bold '+(pending.length?'text-[#0D4F25]':'text-[#162E6E]')}>Payment approvals &middot; {pending.length?<span className="ml-1 inline-block rounded-full bg-[#17803A] px-2.5 py-0.5 text-xs text-white">{pending.length} pending</span>:'0 pending'}</h3>
  {rows.map(r=>{
    const x=r.summary;
    if(r.status!=='PENDING')return null;
    return <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-[#A9DDB8] py-2">
      <div className="min-w-0 break-words text-[#0D4F25]"><strong>{x.borrower} &middot; {formatKes(x.amount)}</strong>
        <p>{labels[x.family]} &middot; {x.reference} &middot; Submitted by {r.submitted_by}</p>
      </div>
      <button className={r.canReview?'rc-btn-orange min-h-11 rounded-xl px-4 py-2 font-bold':secondary} onClick={()=>{setCurrent(r);setError('');setNote('')}}>{r.canReview?'Review payment':r.mine?'Awaiting another staff member':'View request'}</button>
    </div>
  })}
  <details><summary className="cursor-pointer font-semibold">Payment history ({rows.length-pending.length})</summary>
   {rows.filter(r=>r.status!=='PENDING').map(r=>{
     const x=r.summary;
     return <div className="flex flex-wrap items-center justify-between gap-2 border-t py-2" key={r.id}>
       <div className="min-w-0 break-words"><b>{x.borrower} &middot; {formatKes(x.amount)}</b>
         <p>{x.reference} &middot; {r.status} &middot; {r.decided_by} &middot; {r.decided_at?.slice(0,10)}</p>
         <p>{r.note}</p></div>
       {x.slip&&<button className={secondary} onClick={()=>downloadSlip(r)}>Bank slip</button>}
       {r.status==='APPROVED'&&x.family==='SALARY_ADVANCE'&&<button className={secondary} onClick={()=>setReceipt({
         company:x.borrower,reference:x.reference,number:r.id,date:x.date,channel:x.channel,rows:x.items.map((i:Row)=>({
           advance_no:i.ref,employee_name:i.name,amount_cents:i.amount,remaining_cents:i.balance-i.amount
         }))})}>View receipt</button>}
     </div>
   })}
  </details>
  {error&&!current&&<p role="alert" className="text-red-800">{error}</p>}
  {receipt&&<ReceiptView receipt={receipt} close={()=>setReceipt(undefined)}/>}
  <Modal open={!!current} title="Review payment" onClose={()=>{if(!saving)setCurrent(undefined)}}>
    {current&&<div className="space-y-3 break-words text-sm">
     {current.mine&&<p className="rounded-xl bg-blue-50 p-3">You submitted this payment. Another authorised staff member must approve it before the balance changes.</p>}
     {s.slip&&<button className={secondary} onClick={()=>downloadSlip(current)}>Download bank slip ({s.slip.ext.toUpperCase()})</button>}
     {s.channel==='BANK_TRANSFER'&&!s.statement&&current.canReview&&<p className="rounded-xl bg-amber-50 p-3 text-amber-950">Check that this money is in the bank account before you approve. {s.slip?'':'No bank slip was attached.'}</p>}
     <strong>{s.borrower} &middot; {labels[s.family]}</strong>
     <div className="rounded-xl bg-[#F1F5FC] p-3"><b>{formatKes(s.amount)}</b> &middot; {s.channel} &middot; {s.reference}
       <p>{s.invoice&&!s.statement?'Invoice':'Value date'} {s.invoice&&!s.statement?s.invoice:s.date} &middot; {s.statement?'Statement linked':s.channel==='CHEQUE'?'Subject to clearing':s.channel==='BANK_TRANSFER'?'Recorded by bank reference':'Manual entry'}</p>
       <p>Submitted by {current.submitted_by}</p>{s.drawdown&&<p>Drawdown {s.drawdown}</p>}{s.promise&&<p>Promise {s.promise}</p>}{s.instalment&&<><p>Interest {formatKes(s.instalment.interest)} &middot; {s.instalment.maintenance&&<>Maintenance fee {formatKes(s.instalment.maintenance)} &middot; </>}Principal {formatKes(s.instalment.principal)}</p>
         {s.instalment.expected>s.amount&&<p className="font-semibold text-amber-900">Underpayment: {formatKes(s.instalment.expected-s.amount)} short of the {formatKes(s.instalment.expected)} due.</p>}
         {s.amount>s.instalment.expected&&!s.instalment.clears&&<p className="font-semibold text-[#126430]">Overpayment: {formatKes(s.amount-s.instalment.expected)} is carried forward to the next instalment.</p>}</>}{s.invoice&&<p>{s.invoice}</p>}
     </div>
     {s.revisions?.map((c:Row)=><div key={c.line} className="rounded-xl bg-amber-50 p-3 text-amber-950">
       <strong>{c.batch} · Prepared payroll adjustment</strong>
       <p>Advance deduction {formatKes(c.before)} → {formatKes(c.after)}</p>
       <p>Employee payout {formatKes(c.payout-c.delta)} → {formatKes(c.payout)}</p>
       <p>Employer approval is still required. No money will be sent.</p>
     </div>)}
     {s.items.map((i:Row)=><div key={i.ref} className="flex flex-wrap justify-between gap-2 border-b pb-2">
       <span>{i.name} &middot; {i.ref}</span><strong>{formatKes(i.amount)}</strong></div>)}
     {(current.canReview||current.mine)&&<label className="block">Review note<textarea className={field} value={note} maxLength={500} onChange={e=>setNote(e.target.value)}/></label>}
     {error&&<p role="alert" className="text-red-800">{error}</p>}
     <div className="flex flex-wrap justify-end gap-2">
       {current.mine&&<button className={secondary} disabled={saving||!note.trim()} onClick={()=>decide('WITHDRAW')}>Withdraw request</button>}
       {current.canReview&&<><button className={secondary} disabled={saving||!note.trim()} onClick={()=>decide('REJECT')}>Reject</button>
         <button className={primary} disabled={saving||!note.trim()} onClick={()=>decide('APPROVE')}>Approve payment</button></>}
     </div>
    </div>}
  </Modal>
 </section>
}

type Target={owner:Row;advances?:Advance[];loan?:Row;title:string};
type PaymentOption={id:string;title:string;rows:Row[]};

function ReservedPayment({batch,outstanding,request,review,refresh,preview}:{
 batch:string;outstanding:number;request?:Row;review:(request:Row)=>void;refresh:()=>void;preview:boolean
}){
 const [details,show]=useState(false);
 const pendingAmount=Number(request?.summary.amount);
 return <section aria-label="Facility payment" className="flex min-w-0 flex-wrap items-center gap-3 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
   <div className="min-w-0 flex-1 basis-56 space-y-1 break-words">
     <strong>{formatKes(outstanding)} outstanding · Payroll batch {batch}</strong>
     {request?<><p>{formatKes(pendingAmount)} is awaiting approval and is still included in the balance.
       {pendingAmount>0&&pendingAmount<=outstanding&&<> Balance if approved: <b>{formatKes(outstanding-pendingAmount)}</b>.</>}</p>
       <p>{request.canReview?'Review this payment before recording another.':'Another authorised staff member must approve this payment.'} Select Pay facility to view the request.</p>
     </>:<p>The oldest advance is reserved for payroll. Select Pay facility to check the next step.</p>}
   </div>
   <button type="button" className={primary+' w-full sm:w-auto'} disabled={preview}
     onClick={()=>request?review(request):show(true)}>Pay facility</button>
   {preview&&<p>Payments are unavailable in preview.</p>}
   <Modal open={details} title="Payroll reservation" onClose={()=>show(false)}>
     <div className="space-y-3 text-sm text-[#162E6E]">
       <strong>{formatKes(outstanding)} outstanding</strong>
       <p>Batch {batch} includes a deduction for the oldest unpaid advance. Recording another payment now could recover it twice.</p>
       <p>Ask an authorised payroll reviewer to check {batch}. If the batch is locked, wait for payroll to settle or the reservation to be released. Refresh to check the balance again.</p>
       <button type="button" className={primary} onClick={()=>{show(false);refresh()}}>Refresh balance</button>
     </div>
   </Modal>
 </section>
}

function FacilityPayment({salary,rows,canPay,preview,start}:{
 salary:boolean;rows:Row[];canPay:boolean;preview:boolean;start:(rows:Row[],title:string)=>void
}){
 const [choice,select]=useState('');
 const options:PaymentOption[]=[];
 if(salary&&rows.length){
   options.push({id:'all',title:'Employer salary advance account',rows});
 }else{
   for(const f of rows)options.push({id:f.id,title:f.facility_no,rows:[f]});
 }
 // Never silently switch a selected facility when its balance changes.
 const selected=choice?options.find(o=>o.id===choice):salary||options.length===1?options[0]:undefined;
 const reason=preview?'Payments are unavailable in preview.':!canPay?'Your role cannot record payments.':
   !rows.length?'No outstanding balance is available for payment.':'';
 return <section aria-label="Facility payment" className="flex min-w-0 flex-wrap items-end gap-3 rounded-xl border border-[#D9E3F6] bg-[#F7F9FE] p-3">
   <div className="min-w-0 flex-1 basis-56">
    {reason?<p className="py-2 text-sm text-[#4A5878]">{reason}</p>:
      options.length===1&&selected?<div><b>{selected.title}</b><p className="text-base font-bold">{formatKes(sum(selected.rows))}</p></div>:
      <label className="block font-bold">Apply payment to
       <select className={field+' mt-1 truncate'} value={selected?.id||''} onChange={e=>select(e.target.value)}>
        <option value="" disabled>Select a facility</option>
        {options.map(o=><option key={o.id} value={o.id}>{o.title} · {formatKes(sum(o.rows))}</option>)}
       </select>
      </label>}
   </div>
   <button type="button" className={primary+' w-full sm:w-auto'} disabled={!!reason||!selected}
     onClick={()=>selected&&start(selected.rows,selected.title)}>Pay facility</button>
 </section>
}

function Pay({target,context,drawdowns,close,done,user}:{target:Target;context:Context;drawdowns:any[];close:()=>void;done:(m:string)=>void;user?:AuthUser}){
 const [channel,method]=useState('BANK_TRANSFER'),[reference,ref]=useState(''),[value,change]=useState(target.loan?.instalment?.nextDueCents?amount(target.loan.instalment.nextDueCents):''),[date,setDate]=useState('');
 const draws=drawdowns.filter(d=>d.facility_id===target.loan?.id);
 const outside=target.loan?Math.max(0,target.loan.outstanding_principal_cents-draws.reduce((n,d)=>n+d.outstanding_cents,0)):0;
 const [values,setValues]=useState<Record<string,string>>({}),[invoice,setInvoice]=useState('');
 const [drawdown,setDrawdown]=useState(draws.length===1&&!outside?draws[0].id:'');
 const currentDraw=draws.find(d=>d.id===drawdown);
 // The month's instalment is filled in to start with. Staff may clear it and type what was actually paid.
 const plan=target.loan?.instalment;
 const monthly=plan?.nextDueCents?amount(plan.nextDueCents):'';
 const [error,setError]=useState(''),[busy,setBusy]=useState(false),[review,setReview]=useState(false);
 const [imported,setImported]=useState<Row>();
 const {owner,loan}=target;
 const advances=(target.advances||[]).filter(a=>due(a)>0).sort(ordered);
 const salary=!!target.advances;
 const available=sum(advances.filter(a=>!a.reserved_batch));
 const bills=context.invoices.filter(i=>i.facility_id===loan?.id);
 const bill=bills.find(i=>i.id===(currentDraw?.loan_invoice_id||invoice));
 const max=salary?available:bill?bill.total_amount_cents-bill.paid_amount_cents:plan&&!bills.length?plan.payoffCents:currentDraw?.outstanding_cents??outside;
 const total=money(value);
 const names=[owner.legal_name,owner.trading_name,loan?.obligor_name].filter(Boolean).map(normalize);
 const lines=[...(imported?[imported]:[]),...context.statements].filter(r=>r.channel===channel&&names.includes(normalize(r.counterparty)));
 const statement=lines.find(r=>normalize(r.statement_ref)===normalize(reference));
 const cheque=channel==='CHEQUE'&&!salary;
 const [cleared,setCleared]=useState(false);
 const [slip,setSlip]=useState<{name:string;data:string}>();
 const [slipInput,resetSlip]=useState(0);
 const needsClearance=salary&&channel==='CHEQUE';
 const bank=channel==='BANK_TRANSFER';
 async function chooseSlip(file?:File){
   setSlip(undefined);setError('');
   if(!file)return;
   setBusy(true);
   try{
     if(!/\.(pdf|jpe?g|png)$/i.test(file.name))throw Error('Choose a PDF, JPG or PNG bank slip.');
     const {fileName,mimeType,contentBase64}=await readUpload(file);
     if(!contentBase64||contentBase64.length*0.75>MAX_SLIP_MB*1024*1024)throw Error('Choose a bank slip of up to '+MAX_SLIP_MB+' MB.');
     setSlip({name:fileName,data:'data:'+mimeType+';base64,'+contentBase64});
   }catch(e:any){setError(e.message);resetSlip(n=>n+1)}finally{setBusy(false)}
 }
 const selected=advances.filter(a=>money(values[a.id]||'')>0);
 const allocated=selected.reduce((n,a)=>n+money(values[a.id]),0);
 const balanced=!salary||(total===allocated&&advances.every(a=>{
   const n=money(values[a.id]||'');return Number.isSafeInteger(n)&&n>=0&&n<=due(a)&&(!a.reserved_batch||!n)
 }));
 const valid=(!needsClearance||cleared)&&Number.isSafeInteger(total)&&total>0&&total<=max&&balanced&&reference.trim()&&date&&
   (cheque||(statement?statement.amount_cents===total&&statement.value_date===date:bank));
 const canImport=mayDo(user,'canImport','payments:reconciliations');
 function enter(s:string){
   change(s);setError('');
   if(salary)setValues(suggestOldest(advances,Math.max(0,money(s)||0)));
 }
 function selectRef(r:string){
   ref(r);setError('');
   const l=lines.find(x=>normalize(x.statement_ref)===normalize(r));
   if(l){enter(amount(l.amount_cents));setDate(l.value_date)}
 }
 async function addLine(){
   setBusy(true);setError('');
   try{
     const {entry}=await apiFetch<{entry:Row}>('/finance/reconciliations/import',{method:'POST',body:JSON.stringify({
       direction:'INBOUND',channel,counterparty:owner.legal_name,statementRef:reference.trim(),valueDate:date,amountKes:total/100,notes:'Statement imported from Facilities'
     })});
     if(entry.match_status!=='UNMATCHED')setError('This line already matched a payment. Review it in Reconciliations.');
     else setImported(entry);
   }catch(e:any){setError(e.message)}finally{setBusy(false)}
 }
 async function post(){
   if(!valid||busy)return;
   setBusy(true);setError('');
   try{
     const base={channel,externalRef:reference.trim(),statementId:statement?.id,valueDate:date,bankSlip:bank?slip?.data:undefined};
     const body=salary?{...base,reviseDraft:true,cleared:needsClearance&&cleared,smeId:owner.id,advanceIds:selected.map(a=>a.id),allocations:selected.map(a=>({
       advanceId:a.id,balanceCents:due(a),amountCents:money(values[a.id])
     }))}:{...base,facilityId:loan!.id,amountKes:total/100,invoiceId:bill?.id||undefined,drawdownId:drawdown||undefined};
     const response=await apiFetch<{message:string;pendingApproval:boolean}>(salary?'/finance/salary-advance-remittance':'/finance/payments/inbound',
       {method:'POST',body:JSON.stringify(body)});
     done(response.message||'Check payment status in Payments.');
   }catch(e:any){setError(e.message);setReview(false)}finally{setBusy(false)}
 }
 return <Modal open title={review?'Review repayment':'Record payment'} onClose={()=>{if(!busy)close()}}>
  <fieldset disabled={busy} className="min-w-0 space-y-4 text-sm text-[#162E6E]">
   <div className="rounded-xl bg-[#F2F6FD] p-3"><strong>{owner.legal_name}</strong><p>{target.title}</p>
    <p>Available to repay <b>{formatKes(max)}</b></p></div>
   {!review?<><div className="grid gap-3 sm:grid-cols-2">
     <label>Payment method<select className={field} value={channel} onChange={e=>{setSlip(undefined);setError('');setCleared(false);method(e.target.value);ref('');setDate('');enter(monthly)}}>
       <option value="BANK_TRANSFER">Bank transfer</option><option value="MPESA">M-Pesa</option><option value="CHEQUE">{salary?'Cleared cheque':'Cheque'}</option>
     </select></label>
     <label>Amount (KES)<input className={field} type="number" inputMode="decimal" min="0.01" step="0.01" max={max/100} value={value} onChange={e=>enter(e.target.value)}/></label>
    </div>
    {needsClearance&&<label className="block rounded-xl bg-amber-50 p-3"><input type="checkbox" checked={cleared} onChange={e=>setCleared(e.target.checked)}/> I verified this cheque has cleared on the bank statement. Use the clearing date below.</label>}
    {salary&&channel==='MPESA'&&<p>Use employer account <strong>{owner.salary_account}</strong>. For an existing paybill receipt, match it in Payments → Reconciliations instead of recording it twice.</p>}
    <div className="flex flex-wrap gap-2">
     {plan&&plan.nextDueCents>0&&<button className={secondary} onClick={()=>enter(monthly)}>Instalment {formatKes(plan.nextDueCents)}</button>}
     {plan&&plan.arrearsCents>plan.nextDueCents&&<button className={secondary} onClick={()=>enter(amount(plan.arrearsCents))}>All overdue {formatKes(plan.arrearsCents)}</button>}
     <button className={secondary} onClick={()=>enter(amount(max))}>Pay full balance{plan?' '+formatKes(max):''}</button>
    </div>
    {plan&&<div className="rounded-xl border border-[#D9E3F6] p-3 text-xs">
      <p>Monthly instalment <b>{formatKes(plan.monthlyInstalmentCents)}</b>{plan.nextDueDate&&<> · {plan.arrearsCents>0?'oldest unpaid was due':'next due'} {plan.nextDueDate}</>}</p>
      {plan.arrearsCents>0&&<p className="text-red-800">Overdue <b>{formatKes(plan.arrearsCents)}</b> · {plan.daysLate} days late</p>}
      {total>0&&total<plan.expectedNowCents&&<p className="font-semibold text-amber-900">{formatKes(plan.expectedNowCents-total)} will still be due after this payment.</p>}
      {total>plan.expectedNowCents&&total<plan.payoffCents&&<p className="font-semibold text-[#126430]">Overpayment: {formatKes(total-plan.expectedNowCents)} is carried forward to the next instalment.</p>}
    </div>}
    {!!bills.length&&<label className="block">Apply to<select className={field} value={bill?.id||''} onChange={e=>{setInvoice(e.target.value);const d=draws.find(d=>d.loan_invoice_id===e.target.value);if(d)setDrawdown(d.id)}}>
      <option value="" disabled={!!currentDraw?.loan_invoice_id}>Facility principal</option>{bills.map(i=><option key={i.id} value={i.id}>{i.invoice_no} &middot; {formatKes(i.total_amount_cents-i.paid_amount_cents)}</option>)}</select></label>}
    {loan&&<DrawdownAllocation rows={drawdowns} facilityId={loan.id} value={drawdown} onChange={setDrawdown}/>}
    {loan&&draws.length>0&&!drawdown&&!outside&&<p className="text-amber-800">Select a drawdown to allocate principal.</p>}
    {lines.length>0&&<label className="block">Unmatched payment<select className={field} value={statement?.statement_ref||''} onChange={e=>selectRef(e.target.value)}>
      <option value="">Choose a statement line</option>{lines.map(r=><option key={r.id} value={r.statement_ref}>{r.statement_ref} &middot; {formatKes(r.amount_cents)} &middot; {r.value_date}</option>)}</select></label>}
    <div className="grid gap-3 sm:grid-cols-2">
      <label>{bank?'Bank reference code (required)':'Payment reference'}<input required className={field} value={reference} maxLength={80} onChange={e=>selectRef(e.target.value)}/></label>
      <label className="min-w-0">Date paid (past dates allowed)<input type="date" className={field} min={loan?.start_date||undefined} max={nairobiToday()} value={date} onChange={e=>setDate(e.target.value)}/></label>
    </div>
    {bank&&<label className="block">Bank slip (optional)
      <input key={slipInput} className={field} type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" onChange={e=>void chooseSlip(e.target.files?.[0])}/>
      <span className="block break-all text-xs text-[#4B5B7C]">{slip?'Attached: '+slip.name:'PDF, JPG or PNG, up to '+MAX_SLIP_MB+' MB.'}</span></label>}
    {!cheque&&!bank&&!statement&&<div className="space-y-2 rounded-xl bg-amber-50 p-3 text-xs text-amber-950">
      Use an unmatched statement for this borrower. Only import a line you have verified on the actual statement.
      {canImport&&<button disabled={!reference.trim()||!date||!(total>0&&total<=max)} className={'block '+secondary} onClick={addLine}>Import statement line</button>}
    </div>}
    {statement&&<p className="text-xs">Statement {statement.statement_ref} &middot; {formatKes(statement.amount_cents)} &middot; {statement.value_date}
      {statement.amount_cents!==total||statement.value_date!==date?' — amount and date must match.':''}</p>}
    {total>max&&<p role="alert" className="text-red-800">Amount exceeds the outstanding balance.</p>}
   </>:<p>{channel.replace('_',' ')} &middot; {reference} &middot; {date} {currentDraw&&' · '+currentDraw.drawdown_no} {bill&&' · '+bill.invoice_no} &middot; <strong>{formatKes(total)}</strong></p>}
   {review&&bank&&<p className="break-all">Bank slip: {slip?.name||'none attached'}</p>}
   {salary&&<>
    {advances.some(a=>a.revision_batch)&&<p>Approval revises the prepared payroll deductions and employee payouts. Review the updated batch before locking.</p>}
    {!review&&<div className="flex flex-wrap items-center justify-between gap-2"><b>Oldest advances first</b>
      <span>Allocated automatically</span></div>}
    {(review?selected:advances).map(a=><div key={a.id} className="grid items-center gap-2 border-t py-2 sm:grid-cols-[1fr_10rem]">
     <div><b>{a.employee_name}</b><p className="text-xs">{a.advance_no} &middot; {a.requested_at.slice(0,10)} &middot; Due {formatKes(due(a))}</p></div>
     {a.reserved_batch?<span>Reserved for {a.reserved_batch}</span>:<div>Pay {formatKes(money(values[a.id]||"0"))}<p>Left {formatKes(due(a)-money(values[a.id]||"0"))}</p></div>}
    </div>)}
    <p className={balanced?'text-emerald-800':'text-red-800'}>Allocated {formatKes(allocated)} &middot; {allocated>total?'Over by':'Unallocated'} {formatKes(Math.abs((total||0)-allocated))}
     {!balanced&&' — check each amount.'}</p>
   </>}
   {error&&<p role="alert" className="text-red-800">{error}</p>}
   <p className="text-xs text-[#4B5B7C]">Another staff member must approve this payment before balances change.{cheque?' Cheques also require clearing.':''}</p>
   <div className="flex flex-wrap justify-end gap-2">
     <button className={secondary} onClick={()=>review?setReview(false):close()}>{review?'Edit':'Cancel'}</button>
     <button className={primary} disabled={!valid} onClick={()=>review?post():setReview(true)}>{review?'Submit for approval':'Review payment'}</button>
   </div>
  </fieldset>
 </Modal>
}

const emptyRows:any[]=[];
export function RepaymentCards({family,user,facilities=emptyRows,advances=emptyRows,drawdowns=emptyRows,refresh,queueOnly=false,version}:{
  family?:string;user?:AuthUser;facilities?:any[];advances?:any[];drawdowns?:any[];refresh:()=>void;queueOnly?:boolean;version?:unknown
}){
 const [ctx,setCtx]=useState<Context>(),[selected,open]=useState(''),[pay,setPay]=useState<Target>();
 const [search,filter]=useState(''),[notice,message]=useState(''),[error,fail]=useState('');
 const [revision,update]=useState(0);
 const [reviewId,selectReview]=useState<string>();
 const review=(request?:Row)=>selectReview(request?.id);
 useEffect(()=>{let alive=true;apiFetch<Context>(endpoint).then(d=>{if(alive){setCtx(d);fail('')}}).catch(e=>{if(alive)fail(e.message)});
   return ()=>{alive=false}
 },[revision,facilities,advances,version]);
 function reload(){update(v=>v+1);refresh()}
 useEffect(()=>{
   if(!notice)return;
   const timer=window.setTimeout(()=>message(''),8000);
   return ()=>window.clearTimeout(timer);
 },[notice]);
 if(!ctx)return <p role="status">{error||'Loading repayments...'}{error&&<button onClick={reload}>Retry</button>}</p>;
 const salary=family==='SALARY_ADVANCE', canPay=user?.access?.capabilities.canPay&&!user?.isPreview;
 const pending=ctx.requests.filter(r=>(!family||r.family===family)&&(!selected||r.summary.borrowerId===selected));
 const portfolio=salary?advances:facilities.filter(f=>f.product_family===family);
 const companies=new Map(ctx.companies.map(c=>[c.id,c]));
 for(const f of portfolio)if(!salary&&!companies.has(f.obligor_id))companies.set(f.obligor_id,{id:f.obligor_id,legal_name:f.obligor_name,individual:true});
 const groups=Array.from(companies.values()).map(c=>({company:c,rows:portfolio.filter(f=>(salary?f.sme_id:f.obligor_id)===c.id)}))
   .filter(({company:c,rows})=>rows.length||(salary&&c.salary_advance_enabled))
   .filter(({company:c})=>selected?c.id===selected:[c.legal_name,c.trading_name,c.registration_number,salary?c.salary_account:family==='PAYROLL_FINANCING'?c.payroll_account:null,...portfolio.filter(r=>(salary?r.sme_id:r.obligor_id)===c.id).map(r=>r.account_no)].join(' ').toLowerCase().includes(search.trim().toLowerCase()));
 return <div className="space-y-3 text-xs text-[#162E6E]">
  {notice&&<p className="rounded-xl bg-emerald-50 p-3 font-semibold text-emerald-900" role="status">{notice}</p>}
  {error&&<p role="alert">{error}</p>}
  {!selected&&<BorrowerRequests family={family} version={ctx}/>}
  <Review key={reviewId} rows={pending} current={pending.find(r=>r.id===reviewId&&r.status==='PENDING')} setCurrent={review} refresh={()=>{message('Payment request updated.');reload()}}/>
  {!queueOnly&&<>
    <div className="flex flex-wrap items-center justify-between gap-2">
      {salary&&!selected&&advances.some(issued)&&<SalaryStatement/>}
      {selected?<button className={secondary} onClick={()=>open('')}>&larr; All companies</button>:
      <input aria-label="Search companies" type="search" className={field+' max-w-sm'} value={search} onChange={e=>filter(e.target.value)} placeholder="Search company, registration or loan account"/>}
      <button className={secondary} onClick={reload}>Refresh</button>
    </div>
    {!groups.length&&<p className="rounded-xl bg-white p-4">No matching {labels[family!]} accounts.</p>}
    <div className={'grid min-w-0 gap-4 '+(selected?'':'xl:grid-cols-2')}>
     {groups.map(({company:c,rows})=>{
       const expanded=selected===c.id;
       const openRows=rows.filter(r=>due(r)>0);
       const active=salary?rows.filter(issued):rows;
       const staff=new Map<string,any[]>();
       if(salary)for(const row of rows)staff.set(row.employee_id,[...(staff.get(row.employee_id)||[]),row]);
       const start=(list:any[],title:string)=>setPay({owner:c,title,...(salary?{advances:list}:{loan:list[0]})});
       const eligible=salary?[...openRows].sort(ordered).map(r=>r.reserved_batch&&ctx.revisable?.includes(r.reserved_batch)?
         {...r,revision_batch:r.reserved_batch,reserved_batch:undefined}:r):openRows;
       const reserved=salary?eligible.findIndex(r=>r.reserved_batch):-1;
       const payable=(reserved<0?eligible:eligible.slice(0,reserved)).filter(r=>!r.reserved_batch&&!['WRITTEN_OFF','SETTLED'].includes(r.status));
       const batch=reserved>=0?eligible[reserved].reserved_batch:undefined;
       const held=!!batch&&!payable.length;
       const request=held?pending.find(r=>r.status==='PENDING'&&r.family==='SALARY_ADVANCE'&&
         r.summary.borrowerId===c.id&&r.summary.revisions?.some((change:Row)=>change.batch===batch)):undefined;
       return <article key={c.id} className="min-w-0 space-y-4 rounded-2xl border border-[#8FB4FF] bg-white p-4 shadow-sm sm:p-5">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-3">
           <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-[#162E6E] font-bold text-white">{c.legal_name.split(/\s+/).slice(0,2).map((n:string)=>n[0]).join('')}</span>
           <div className="min-w-0 break-words"><h3 className="text-sm font-extrabold">{c.legal_name}</h3><p className="text-[#4D5E81]">{c.individual?'Individual borrower':c.county+' · '+c.registration_number}</p></div>
          </div>
          {!c.individual&&<div className="text-right"><span className="inline-block rounded-full bg-[#E7F4E9] px-2 py-1 font-bold text-[#2E653A]">{c.kyb_status}</span><p>Grade {c.risk_grade}</p></div>}
        </div>
        {(salary||family==='PAYROLL_FINANCING')&&<div className="rounded-xl bg-blue-50 p-3 text-sm">
          <p>{salary?'Employer salary advance':'Payroll financing'} account <strong className="font-mono text-lg">{(salary?c.salary_account:c.payroll_account)||'Unavailable'}</strong></p>
          {salary&&<p>Pay this account only. Payments cover the oldest advances first across all employees.</p>}
          {batch&&!held&&<p className="font-semibold">Available to pay now: {formatKes(sum(payable))}. Further payments depend on payroll batch {batch}.</p>}
        </div>}
        <div className="grid grid-cols-2 gap-3 rounded-xl border border-[#D9E3F6] bg-[#F7F9FE] p-3 sm:grid-cols-4">
          {Object.entries({'Outstanding':formatKes(sum(rows)),[salary?'Advances':'Facilities']:openRows.length+' open',
            [salary?'Employees':'Total drawn']:salary?staff.size+' borrowing':formatKes(rows.reduce((n,r)=>n+Number(r.disbursed_principal_cents),0)),
            [salary?'Total advanced':'Credit limit']:formatKes(active.reduce((n,r)=>n+Number(salary?r.requested_amount_cents:r.approved_limit_cents),0))}).map(([label,value])=>
            <div key={label} className="min-w-0 break-words"><p className="text-[#4D5E81]">{label}</p><strong className="text-sm">{value}</strong></div>)}
        </div>
        {!salary&&openRows.filter(f=>f.instalment).map(f=><p key={f.id} className="flex flex-wrap gap-x-3 rounded-xl bg-[#F1F6FF] p-3 text-sm">
          <span>Monthly instalment <b>{formatKes(f.instalment.monthlyInstalmentCents)}</b></span>
          {f.instalment.arrearsCents>0?<span className="text-red-800">Overdue <b>{formatKes(f.instalment.arrearsCents)}</b>, {f.instalment.daysLate} days late</span>:f.instalment.nextDueDate&&<span>Next due {f.instalment.nextDueDate}</span>}
        </p>)}
        {!c.individual&&<div className="flex flex-wrap gap-2 text-[#4E5D7C]">
          <b className="rounded-full bg-emerald-50 px-2 text-emerald-800">{c.staff} staff</b>
          {c.next_payroll_date&&<span>Next payroll {c.next_payroll_date}</span>}
          {c.relationship_manager&&<span className="ml-auto">RM {c.relationship_manager}</span>}
        </div>}
        {salary&&active.length>0&&<SalaryStatement smeId={c.id}/>}
        {held&&<ReservedPayment batch={batch} outstanding={sum(rows)} request={request} review={review} refresh={reload} preview={!!user?.isPreview}/>}
        {expanded&&!held&&<FacilityPayment salary={salary} rows={payable} canPay={!!canPay} preview={!!user?.isPreview} start={start}/>}
        {!expanded&&
        <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
          {canPay&&payable.length>0&&(salary||payable.length===1)&&<button className={secondary} onClick={()=>start(payable,salary?'Company salary advances':payable[0].facility_no)}>{salary?'Pay salary advances':'Pay facility'}</button>}
          <button className={primary} onClick={()=>open(c.id)}>Open 360° &rarr;</button>
        </div>}
        {expanded&&<>
         {!rows.length&&<p>No facilities recorded for this company.</p>}
         {salary?Array.from(staff.entries()).map(([id,list])=>{
           const sorted=list.sort(ordered);
           return <details className="group min-w-0 rounded-xl border border-[#D7E1F5]" key={id}>
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 p-3">
             <ChevronDown className="h-4 w-4 transition-transform group-open:rotate-180"/>
             <div><b className="text-sm">{list[0].employee_name}</b><p>Employee subaccount <b>{list[0].account_no}</b></p><p>{list.length} advances &middot; Issued {formatKes(list.filter(issued).reduce((n,a)=>n+a.requested_amount_cents,0))}</p></div>
             <strong className="ml-auto">Due {formatKes(sum(list))}</strong>
            </summary>
            <div className="space-y-2 px-3 pb-3">
             {list.some(issued)&&<SalaryStatement smeId={c.id} employeeId={id}/>}
             {sorted.map(a=><div key={a.id} className="flex flex-wrap items-center justify-between gap-2 border-t py-3">
              <div className="min-w-0 break-words"><strong>{a.advance_no} &middot; {a.requested_at.slice(0,10)}</strong>
               <p>{a.status.replaceAll('_',' ')} &middot; {a.channel} &middot; Roster {a.roster_period||'unavailable'}</p>
               <StatementButton id={a.id} advance/>
               <p>Principal {formatKes(a.requested_amount_cents)} &middot; Fee {formatKes(a.processing_fee_cents)} &middot; Net {formatKes(a.net_payout_cents)}</p>
               <p>Outstanding <b>{formatKes(due(a))}</b></p>
               <p>{[a.provider_ref,a.recovery_statement_ref,a.recovery_journal_no,a.settlement_batch_no].filter(Boolean).join(' · ')}</p></div>
              {a.reserved_batch?<span>Reserved for {a.reserved_batch}</span>:null}
             </div>)}
            </div>
           </details>
         }):rows.map(f=><details className="group rounded-xl border p-3" key={f.id} open={rows.length===1&&!!f.instalment||undefined}>
           <summary className="flex cursor-pointer flex-wrap items-center gap-2"><ChevronDown className="h-4 w-4 group-open:rotate-180"/><strong>{f.facility_no}</strong> · Loan account {f.account_no} · {f.status}{f.instalment?.inDefault&&<b className="rounded-full bg-red-50 px-2 text-red-800">In default</b>}{f.instalment?.arrearsCents>0&&<span className="text-red-800">Overdue {formatKes(f.instalment.arrearsCents)}</span>}<b className="ml-auto">Due {formatKes(due(f))}</b></summary>
           <div className="mt-3 space-y-2 border-t pt-3"><StatementButton id={f.id}/><p>Limit {formatKes(f.approved_limit_cents)} &middot; Drawn {formatKes(f.disbursed_principal_cents)} &middot; Maturity {f.maturity_date||'Unset'}</p>
           {f.instalment&&<LoanInstalments id={f.id} version={facilities} manage={!!user?.access?.capabilities.canApprove&&!user?.isPreview} onChanged={reload}/>}
           {drawdowns.filter(d=>d.facility_id===f.id).map(d=><p key={d.id}>{d.drawdown_no} &middot; {formatKes(d.loan_due??d.outstanding_cents)} outstanding{d.loan_invoice_id&&' including interest'}</p>)}
           {canPay&&payable.length>1&&payable.includes(f)&&<button className={secondary} onClick={()=>start([f],f.facility_no)}>Pay this facility</button>}</div>
         </details>)}
        </>}
       </article>
     })}
    </div>
    {pay&&<Pay user={user} target={pay} context={ctx} drawdowns={drawdowns.filter(d=>d.outstanding_cents>0||d.loan_due>0)} close={()=>setPay(undefined)} done={m=>{message(m);setPay(undefined);update(v=>v+1)}}/>}
  </>}
 </div>
}
