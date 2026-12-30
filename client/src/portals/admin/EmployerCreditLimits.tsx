import { SalaryBands } from '../../components/SalaryBands';
import { useEffect, useState } from 'react';
import { apiFetch } from '../../api/client';
import { formatKes } from '../../types';

type Limit={rosterPending?:boolean;manual?:boolean;policy?:number;kind:string;target:string;label:string;cap:number|null;used:number;reserved?:number;free:number;min?:number;max?:number;expiry?:string;review?:string;enabled:boolean};
type RequestRow={id:string;kind:string;target_id:string;amount_cents:number;previous_cents:number|null;maker:string;checker?:string;created_at:string;review_on:string;expires_on:string;status:string;reason:string;decision_note?:string;employee?:string;facility_no?:string;decide:boolean;withdraw:boolean;signed:number};
type Data={rows:Limit[];requests:RequestRow[];today:string;required:number;verified:boolean;canRequest:boolean};
const input='mt-1 block min-h-10 w-full min-w-0 rounded-lg border border-[#B7C8EB] bg-white p-2 text-sm font-normal text-[#12234A]';
const btn='rounded-lg border border-[#B7C8EB] bg-white px-3 py-2 font-bold text-[#052A95] hover:bg-[#EFF4FF] disabled:opacity-60';
const primary='rc-btn-primary rounded-lg px-4 py-2 font-bold disabled:opacity-60';
export function EmployerCreditLimits({employerId,changed}:{employerId:string;changed?:()=>void}){
  const [data,setData]=useState<Data>(),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState('');
  const [editing,setEditing]=useState<Limit>(),[action,setAction]=useState<{row:RequestRow;decision:string}>();
  const [revision,reload]=useState(0);
  const path='/employer-limits/'+encodeURIComponent(employerId);
  useEffect(()=>{
    let alive=true;
    setData(undefined);
    apiFetch<Data>(path).then(d=>{if(alive)setData(d)}).catch(e=>{if(alive)setError(e.message)});
    return ()=>{alive=false};
  },[path,revision]);
  const reset=()=>{setEditing(undefined);setAction(undefined);setMessage('');setError('')};
  async function send(form:FormData){
    if(busy)return;
    const reason=form.get('reason');
    const raw=String(form.get('amount')??'').trim();
    if(editing&&!/^\d+(\.\d{1,2})?$/.test(raw))return setError('Enter a KES amount with up to two decimals.');
    const body=editing?{kind:editing.kind,target:editing.target,reason,amountCents:Math.round(Number(raw)*100),review:form.get('review'),expiry:form.get('expiry')}:{decision:action?.decision,reason};
    setBusy(true);setError('');
    try{
      const result=await apiFetch<{message:string}>(path+(action?'/'+action.row.id:''),{method:'POST',body:JSON.stringify(body)});
      reset();setMessage(result.message);reload(x=>x+1);changed?.();
    }catch(e:any){setError(e.message)}finally{setBusy(false)}
  }
  const editor=(row?:Limit)=> <form className="mt-3 space-y-3 rounded-xl bg-[#F2F6FD] p-3" onSubmit={e=>{e.preventDefault();void send(new FormData(e.currentTarget))}}>
    {row&&<>
      {row.target==='NEW'&&<p>Approval creates a revolving payroll facility with zero drawn.</p>}
      {row.rosterPending&&<p className="font-semibold text-[#8A5300]">This employer has no approved staff list yet, so check the amount yourself. Salaries can only be paid after its list is approved.</p>}
      {row.kind==='PAYROLL'&&row.max===0&&<p role="alert" className="font-semibold text-red-800">No active employees on the approved staff list. Update the monthly roll call first.</p>}
      <div className="grid min-w-0 gap-2 sm:grid-cols-3">
        <label className="min-w-0">New limit (KES)<input autoFocus className={input} name="amount" type="number" inputMode="decimal" required step="0.01" min={(row.min??0)/100} defaultValue={row.kind==='PAYROLL'&&row.max&&!row.rosterPending?row.max/100:undefined} max={!row.max?undefined:row.max/100}/></label>
        <label className="min-w-0">Review date<input className={input} type="date" required min={data?.today} name="review"/></label>
        <label className="min-w-0">Expiry date<input className={input} type="date" required min={data?.today} name="expiry"/></label>
      </div>
      {!!row.max&&<p>Range {formatKes(row.min??0)} to {formatKes(row.max)}</p>}
    </>}
    <label className="block">Reason<textarea className={input} required maxLength={1000} name="reason" /></label>
    {error&&<p role="alert" className="text-red-800">{error}</p>}
    <div className="flex flex-wrap gap-2"><button className={primary} disabled={busy}>{row?'Submit limit request':'Confirm '+action?.decision.toLowerCase()}</button>
    <button type="button" className={btn} disabled={busy} onClick={reset}>Cancel</button></div>
  </form>;
  return <section className="min-w-0 space-y-3 text-left text-xs text-[#162E6E]" aria-label="Credit Limits">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-base font-bold">Credit Limits</h3>
      <button type="button" disabled={busy} className={btn} onClick={()=>{reset();reload(x=>x+1)}}>Refresh limits</button></div>
    {message&&<p role="status" className="text-emerald-800">{message}</p>}
    {error&&!editing&&!action&&<p role="alert" className="text-red-800">{error}</p>}
    {!data&&!error&&<p>Loading limits...</p>}
    {data&&<>
    {!data.verified&&<p>Activate this employer and verify KYB before requesting limits.</p>}
    <SalaryBands/>
    <p>Salary advances share the employer balance. Each employee is also limited by confirmed net pay and payroll eligibility. Expiry stops new use.</p>
    {data.rows.map(row=>{
      const pending=data.requests.some(r=>r.status==='PENDING'&&r.target_id===row.target&&r.kind===row.kind);
      return <article key={row.kind+row.target} className="min-w-0 rounded-xl border border-[#D5DFF2] bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong className="break-words text-sm">{row.label}</strong>
          {!row.enabled?'Programme unavailable':pending?'Pending approval':data.canRequest&&data.verified&&
          <button type="button" className={btn} disabled={busy} onClick={()=>{reset();setEditing(row)}}>{row.target==='NEW'?'Add payroll limit':row.cap===null?'Set limit':'Change or renew'}</button>}
        </div>
        <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {Object.entries({'Limit':row.cap===null?(row.kind==='PAYROLL'?'No facility':row.manual?'Manual approval needed':row.policy!=null?formatKes(row.policy):'Policy only'):formatKes(row.cap),'Utilised':formatKes(row.used),
            ...(row.reserved!=null?{Reserved:formatKes(row.reserved)}:{}),'Available':formatKes(row.enabled?row.free:0),
            'Review':row.review?(row.review<=data.today?'Due ':'')+row.review:'Unset','Expiry':row.expiry?(row.expiry<data.today?'Expired ':'')+row.expiry:'Unset'}).map(([k,v])=>
             <div key={k}><dt className="text-[#4C5E83]">{k}</dt><dd className="mt-1 break-words font-semibold">{v}</dd></div>)}
        </dl>
        {editing===row&&editor(row)}
      </article>
    })}
    <h4 className="font-bold">Requests and decisions ({data.requests.length})</h4>
    {data.requests.map(r=><article key={r.id} className="space-y-2 break-words rounded-xl border border-[#D5DFF2] bg-white p-3">
      <strong>{r.employee||r.facility_no||(r.kind==='AGGREGATE'?'All employees':'Payroll financing')} &middot; {r.status}</strong>
      <p>{r.previous_cents===null?'New':formatKes(r.previous_cents)} &rarr; {formatKes(r.amount_cents)} &middot; Review {r.review_on} &middot; Expires {r.expires_on}</p>
      <p>{r.created_at.slice(0,10)} &middot; {r.maker} &middot; {r.reason}</p>
      {r.checker&&<p>{r.checker} &middot; {r.decision_note}</p>}
      {r.status==='PENDING'&&<div className="flex flex-wrap items-center gap-2">{r.signed} of {data.required} approvals
        {[...(r.decide?['APPROVE','REJECT']:[]),...(r.withdraw?['WITHDRAW']:[])].map(decision=>
          <button type="button" className={decision==='APPROVE'?primary:btn} disabled={busy} key={decision} onClick={()=>{reset();setAction({row:r,decision})}}>{decision[0]+decision.slice(1).toLowerCase()}</button>)}</div>}
      {action?.row===r&&editor()}
    </article>)}
    </>}
  </section>
}
