import {useEffect,useState} from 'react';
import {apiFetch} from '../../api/client';
import {downloadRollCall,importRollCall,type Member} from './rollCallFile';

type Review={
  automaticUssd:boolean;canSignTerms:boolean;
  prefilled:boolean;late:boolean;lateAvailable:boolean;current:string;closed:boolean;
  progress?:{steps:string[];votes:{actor:string;name:string}[];next:string};
  period:string;revision:number;state:string;rows:Member[];base:Member[];
  canEdit:boolean;canAdd:boolean;canDecide:boolean;canReview:boolean;
  timeline:{revision:number;state:string;actor:string;created_at:string;note:string}[];
};
const fields=[
  ['name','Full name'],['idNo','National ID'],['phone','M-Pesa number'],['salary','Net salary (KES)'],['email','Email (optional)']
] as const;
const blank=():Member=>({id:'',name:'',idNo:'',phone:'',salary:'',email:'',status:'',channel:'MPESA',account:'',bank:''});
const input='mt-1 block min-h-11 w-full min-w-0 rounded-lg border border-[#d8cce4] bg-white p-2 text-base font-normal text-[#29143f] disabled:bg-slate-50';
const endpoint='/sme/roster/monthly';
const limit=20;

export function MonthlyRoster({scope,focus,onReload}:{scope?:string;focus:string;onReload:()=>void}){
  const [late,setLate]=useState(false);
  const [review,setReview]=useState<Review>();
  const [rows,setRows]=useState<Member[]>([]);
  const [query,search]=useState(''),[page,go]=useState(0),[note,setNote]=useState('');
  const [busy,wait]=useState(false),[error,fail]=useState(''),[message,notify]=useState('');
  const [reload,refresh]=useState(0),[dirty,edit]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    wait(true);fail('');
    apiFetch<Review>(endpoint+'?late='+(late?'1':'0')+(scope?'&smeId='+encodeURIComponent(scope):''),{signal:controller.signal})
      .then(data=>{
        if(controller.signal.aborted)return;
        const add=!reload&&focus==='new'&&data.canEdit&&data.canAdd;
        const index=add?data.rows.length:!reload&&focus?data.rows.findIndex(r=>r.id===focus):0;
        setReview(data);setRows(add?[...data.rows,blank()]:data.rows);
        setNote('');edit(add);search('');go(Math.max(0,Math.floor(index/limit)));
        if(index>=0&&!reload&&focus)requestAnimationFrame(()=>document.getElementById('entry-'+index)?.scrollIntoView({block:'center'}));
      }).catch(e=>{if(!controller.signal.aborted)fail(e.message);})
      .finally(()=>{if(!controller.signal.aborted)wait(false);});
    return ()=>controller.abort();
  },[scope,reload,focus,late]);
  if(!review)return <div role="status">{error||'Loading roll call...'} {error&&<button className="rc-btn-soft" onClick={()=>refresh(n=>n+1)}>Retry</button>}</div>;
  const {period,state,revision,canAdd,canEdit,canReview,canDecide,timeline}=review;
  const base=new Map(review.base.map(r=>[r.id,r]));
  const active=rows.filter(r=>r.status==='ACTIVE');
  const unmarked=rows.filter(r=>!r.status).length;
  const total=active.reduce((sum,r)=>sum+(Number(r.salary)||0),0);
  const visible=rows.map((r,i)=>({r,i})).filter(({r})=>[r.name,r.idNo,r.phone,r.status||'unmarked'].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const current=Math.min(page,Math.max(0,Math.ceil(visible.length/limit)-1));
  function change(next:Member[]){setRows(next);edit(true);notify('');fail('');}
  function patch(i:number,values:Partial<Member>){change(rows.map((r,n)=>i===n?{...r,...values}:r));}
  async function upload(file:File){
    wait(true);fail('');
    try{change(await importRollCall(file,rows,canAdd));search('');go(0);notify('Imported for review. Check each row before saving.');}
    catch(e){fail((e as Error).message);}
    finally{wait(false);}
  }
  async function send(action:string){
    if(action==='APPROVED'&&!window.confirm('Approve '+period+' for '+active.length+' active employees with total net salary KES '+total.toLocaleString('en-KE')+'?'+(review?.automaticUssd?' Final approval enables automatic M-Pesa payouts when employees confirm their USSD requests.':'')))return;
    wait(true);fail('');notify('');
    try{
      const result=await apiFetch<{state:string}>(endpoint,{method:'POST',body:JSON.stringify({smeId:scope,period,late:review?.late,revision,action,note,rows:canEdit?rows:undefined})});
      edit(false);setReview(undefined);notify(result.state==='PARTIAL'?'Signature saved. Waiting for the next approver.':action==='DRAFT'?'Draft saved.':action==='SUBMITTED'?'Sent to MKASH for approval.':action==='RETURNED'?'Returned to employer HR.':review?.automaticUssd?'Payroll approved. Employees can now confirm advances by USSD.':'Payroll approved. Salary snapshots saved.');
      refresh(n=>n+1);onReload();
    }catch(e){fail((e as Error).message);wait(false);}
  }
  return <fieldset disabled={busy} className="min-w-0 space-y-4 text-sm text-[#29143f]">
    <header className="rounded-2xl bg-gradient-to-r from-[#300458] to-[#940555] p-5 text-white">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-bold">Monthly roll call &middot; {period}</h2>
        <span className="rounded-full bg-white/15 px-3 py-1 text-xs font-bold">{state} {dirty?' / UNSAVED':''}</span>
      </div>
      {review.lateAvailable&&<button type="button" className="mt-3 min-h-11 rounded-xl bg-white px-4 py-2 font-semibold text-purple-950" onClick={()=>{
        if(dirty&&!confirm('Discard unsaved changes before switching months?'))return;
        setReview(undefined);setLate(!review.late);notify('');refresh(n=>n+1);
      }}>{review.late?'Prepare next month':'Late payroll for '+review.current}</button>}
      <p className="mt-2">{review.late?(review.closed?'Payroll already approved for this month.': 'Late payroll closes on the 20th, Nairobi time. Only one approval per employer and month is allowed. Give a reason for each decision.'):!canDecide?'The 14th has passed. Prepare next month now and submit from the 1st.':canReview?'Check each change, then approve or return to HR before the 15th.':state==='SUBMITTED'?'Awaiting MKASH approval. Contact MKASH to return it for changes.':'HR submission and MKASH approval are due by the 14th, Nairobi time.'}</p>
      <p className="mt-2 text-xs">Eligible employees can dial *658*3# from their registered M-Pesa number on the 15th to 20th. No email or Staff account is required.</p>
    </header>
    {review.prefilled&&<p role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-3">
      Imported draft. HR must verify each entry and submit this payroll. A separate MKASH approver must confirm it before salary advances are available.
    </p>}
    {review.progress&&<section className="rounded-xl border bg-white p-4">
      <h3 className="font-bold">Approval progress &middot; {review.progress.votes.length} of {review.progress.steps.length}</h3>
      <ol className="mt-2 space-y-1">{review.progress.steps.map((s,i)=><li key={i}>{i+1}. {s} &middot; {review.progress!.votes[i]?.name|| (i===review.progress!.votes.length?'Next':'Waiting')}</li>)}</ol>
      <p className="mt-2 break-words">Submission note &middot; {timeline[0]?.note||'None'}</p>
    </section>}
    <div className="space-y-3 rounded-2xl border bg-white p-4">
      <div className="flex flex-wrap gap-3 font-semibold">
        <span>{rows.length} staff</span><span className="text-teal-800">{active.length} active</span>
        <span>{rows.length-active.length-unmarked} inactive</span><span className="text-amber-800">{unmarked} unmarked</span>
        <span>Net KES {total.toLocaleString('en-KE',{maximumFractionDigits:2})}</span>
      </div>
      <div className="flex flex-wrap gap-2">
        <button className="rc-btn-soft" onClick={()=>downloadRollCall(period,rows)}>Download prefilled Excel</button>
        {canEdit&&<>
          <button className="rc-btn-soft" onClick={()=>document.getElementById('roll-file')?.click()}>Upload Excel or CSV</button>
          <input id="roll-file" type="file" hidden accept=".xlsx,.csv" onChange={e=>{const file=e.target.files?.[0];if(file)void upload(file);e.target.value='';}}/>
          {canAdd&&<button className="rc-btn-primary" onClick={()=>{search('');go(Math.floor(rows.length/limit));change([...rows,blank()]);requestAnimationFrame(()=>document.getElementById('entry-'+rows.length)?.scrollIntoView({block:'center'}));}}>Add employee</button>}
        </>}
        <button className="rc-btn-soft" onClick={()=>{if(!dirty||window.confirm('Discard unsaved changes?')){notify('');refresh(n=>n+1);}}}>Reload</button>
      </div>
      {canEdit&&<p>Mark each employee Active or Left. In Excel, keep employee references unchanged and leave them empty for new staff. Use ACTIVE or LEFT in Status. Uploading preserves omitted employees.</p>}
      {timeline[0]?.note&&<p className="break-words rounded-lg bg-amber-50 p-3">{timeline[0].actor} &middot; {timeline[0].note}</p>}
      <input type="search" className={input} aria-label="Find employees" placeholder="Search name, ID, phone or unmarked" value={query} onChange={e=>{search(e.target.value);go(0);}}/>
    </div>
    {visible.slice(current*limit,(current+1)*limit).map(({r,i})=>{
      const old=base.get(r.id);
      return <section key={i} id={'entry-'+i} className="space-y-3 rounded-xl border bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong className="break-all">#{i+1} {old?.name||'New employee'}</strong>
          <div className="flex flex-wrap items-center gap-2">
            {canEdit&&<label className="flex min-h-11 items-center gap-2"><input type="checkbox" className="h-5 w-5" checked={r.status==='ACTIVE'} onChange={e=>patch(i,{status:e.target.checked?'ACTIVE':'LEFT'})}/>Active</label>}
            <select disabled={!canEdit} aria-label={'Status for row '+(i+1)} className="min-h-11 rounded-lg border px-2" value={r.status} onChange={e=>patch(i,{status:e.target.value})}>
              <option value="">Unmarked</option>{['ACTIVE','LEFT','SUSPENDED','DEACTIVATED','FIRED'].map(s=><option key={s}>{s}</option>)}
            </select>
            {!old&&canEdit&&<button className="rc-btn-soft" onClick={()=>change(rows.filter((_,n)=>n!==i))}>Remove</button>}
          </div>
        </div>
        {old&&old.status!==r.status&&r.status&&<p className="text-amber-800">Previous status &middot; {old.status}</p>}
        <div className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-5">
          {fields.map(([key,label])=><label className="min-w-0 text-xs font-semibold" key={key}>{label}
            <input className={input} disabled={!canEdit} value={r[key]} inputMode={key==='salary'?'decimal':key==='idNo'?'numeric':key==='phone'?'tel':key==='email'?'email':'text'} onChange={e=>patch(i,{[key]:e.target.value})}/>
            {old&&old[key]!==r[key]&&<span className="break-all text-amber-800">Was {old[key]||'blank'}</span>}
          </label>)}
        </div>
        <div className="grid min-w-0 gap-3 sm:grid-cols-3">
          <label className="min-w-0 text-xs font-semibold">Payroll channel
            <select disabled={!canEdit} className={input} value={r.channel} onChange={e=>patch(i,{channel:e.target.value})}>
              <option value="MPESA">M-Pesa</option><option value="BANK">Bank</option>
            </select>
            {old&&old.channel!==r.channel&&<span className="text-amber-800">Was {old.channel}</span>}
          </label>
          {r.channel==='BANK'?(['bank','account'] as const).map(k=><label className="min-w-0 text-xs font-semibold" key={k}>{k==='bank'?'Bank name':'Account number'}
            <input disabled={!canEdit} className={input} value={r[k]} onChange={e=>patch(i,{[k]:e.target.value})}/>
            {old&&old[k]!==r[k]&&<span className="break-all text-amber-800">Was {old[k]||'blank'}</span>}
          </label>):<p className="self-center break-all text-xs">Payout to {old?.channel==='MPESA'&&old.phone===r.phone?old.account:r.phone||'the M-Pesa number above'}</p>}
        </div>
      </section>;
    })}
    {!visible.length&&<p>{query?'No matching staff.':'No staff listed yet.'}</p>}
    {visible.length>limit&&<div className="flex flex-wrap items-center gap-3">
      <button className="rc-btn-soft" disabled={!current} onClick={()=>go(current-1)}>Previous</button>
      {current+1} / {Math.ceil(visible.length/limit)}
      <button className="rc-btn-soft" disabled={(current+1)*limit>=visible.length} onClick={()=>go(current+1)}>Next</button>
    </div>}
    {review.automaticUssd&&<div className="rounded-xl border border-amber-300 bg-amber-50 p-4">
      <h3 className="font-bold">Automatic USSD salary advances</h3>
      <p>Once MKASH approves payroll, employees can dial *658*3# and confirm an advance. This sends the payout request directly to M-Pesa. Approving payroll alone sends no money.</p>
      <p>Paybill 4201785 · KES 20, 3,000, 5,000 or 7,500 per request. Each employee can confirm multiple payouts to their verified M-Pesa number up to KES 7,500 total, including pending requests, through {period}-20. A 10% fee is deducted. The employer repays the gross amount.</p>
      {canReview&&!review.canSignTerms&&(!review.progress||review.progress.votes.length+1===review.progress.steps.length)&&
        <p className="mt-2 font-bold">A MKASH approver with payment authority must sign the final step.</p>}
    </div>}
    {(canReview||canEdit)&&<label className="block font-semibold">{review.late?'Reason for late payroll (at least 10 characters)':'Review note'} {review.late?'':canReview?'(required to return)':'(optional)'}
      <textarea className={input} maxLength={500} value={note} onChange={e=>setNote(e.target.value)}/>
    </label>}
    <div className="sticky bottom-0 z-10 space-y-2 rounded-xl border bg-white p-3 shadow-md">
      {message&&<p role="status" className="text-teal-800">{message}</p>}
      {error&&<p role="alert" className="text-red-800">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {canEdit&&<>
          <button className="rc-btn-soft" disabled={!rows.length} onClick={()=>send('DRAFT')}>Save draft</button>
          {canDecide&&<button className="rc-btn-primary" disabled={!rows.length||!!unmarked||(review.late&&note.trim().length<10)} onClick={()=>send('SUBMITTED')}>{review.late?'Submit late payroll':'Submit to MKASH'}</button>}
          {!!unmarked&&<span>Mark {unmarked} remaining</span>}
        </>}
        {canReview&&<>
          <button className="rc-btn-soft" disabled={review.late?note.trim().length<10:!note.trim()} onClick={()=>send('RETURNED')}>Return to HR</button>
          <button className="rc-btn-primary" disabled={review.late&&note.trim().length<10} onClick={()=>send('APPROVED')}>{review.progress&&review.progress.steps.length>review.progress.votes.length+1?'Sign this step':review.late?'Approve late payroll':'Approve payroll'}</button>
        </>}
        {!canReview&&!canEdit&&<span>Read only &middot; {state}</span>}
      </div>
    </div>
    {!!timeline.length&&<details className="rounded-xl border bg-white p-4"><summary className="cursor-pointer font-bold">Review history</summary>
      {timeline.map(t=><p key={t.revision} className="mt-2 break-words">#{t.revision} {t.state} &middot; {t.actor} &middot; {t.created_at.slice(0,16).replace('T',' ')} EAT {t.note}</p>)}
    </details>}
  </fieldset>;
}
