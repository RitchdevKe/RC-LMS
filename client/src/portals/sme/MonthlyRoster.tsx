import {useEffect,useRef,useState} from 'react';
import {Check, Download, Plus, RefreshCw, Save, Send, Undo2, Upload} from 'lucide-react';
import {apiFetch} from '../../api/client';
import {downloadRollCall,importRollCall,type Member} from './rollCallFile';

type Review={
  assisted?:boolean;
  advanceFeeBps?:number;automaticUssd:boolean;canSignTerms:boolean;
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
const input='mt-1 block min-h-11 w-full min-w-0 rounded-lg border border-[#C6D2EA] bg-white p-2 text-base font-normal text-[#13254F] disabled:bg-slate-50';
const endpoint='/sme/roster/monthly';
const limit=20;
const button='flex w-full min-w-0 min-h-12 items-center justify-center gap-2 rounded-xl border px-4 py-3 text-sm font-bold shadow-sm transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:cursor-wait disabled:opacity-70';
const secondary=button+' border-[#9BB2DF] bg-white text-[#052A95] hover:bg-[#EFF4FF]';
const primary=button+' rc-btn-primary border-transparent text-white';
type Action='DRAFT'|'SUBMITTED'|'RETURNED'|'APPROVED';

export function MonthlyRoster({scope,focus,onReload,initialReview}:{scope?:string;focus:string;onReload:()=>void;initialReview?:{period:string;revision:number;late:boolean}}){
  // MKASH staff may add entries to HR's draft. The server decides who, and when.
  const assist=!!scope;
  const picker=useRef<HTMLInputElement>(null);
  const [fileNotice,setFileNotice]=useState<{error:boolean;text:string}>();
  const reason=useRef<HTMLTextAreaElement>(null);
  const [pending,setPending]=useState<Action>();
  const [reasonError,setReasonError]=useState(false);
  const [late,setLate]=useState(initialReview?.late??false);
  const [stale,setStale]=useState(false);
  const [review,setReview]=useState<Review>();
  const [rows,setRows]=useState<Member[]>([]);
  const [query,search]=useState(''),[page,go]=useState(0),[note,setNote]=useState('');
  const [busy,wait]=useState(false),[error,fail]=useState(''),[message,notify]=useState('');
  const [reload,refresh]=useState(0),[dirty,edit]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    wait(true);fail('');setFileNotice(undefined);
    apiFetch<Review>(endpoint+'?assist='+(assist?'1':'0')+'&late='+(late?'1':'0')+(scope?'&smeId='+encodeURIComponent(scope):''),{signal:controller.signal})
      .then(data=>{
        if(controller.signal.aborted)return;
        if(initialReview && !reload && (data.period!==initialReview.period || data.revision!==initialReview.revision || data.state!=='SUBMITTED')){
          setStale(true);return;
        }
        const add=!reload&&focus==='new'&&data.canEdit&&data.canAdd;
        const index=add?data.rows.length:!reload&&focus?data.rows.findIndex(r=>r.id===focus):0;
        setReview(data);setRows(add?[...data.rows,blank()]:data.rows);
        setNote(data.canEdit && data.state==='DRAFT' ? data.timeline[0]?.note ?? '' : '');
        setReasonError(false);edit(add);search('');go(Math.max(0,Math.floor(index/limit)));
        if(index>=0&&!reload&&focus)requestAnimationFrame(()=>document.getElementById('entry-'+index)?.scrollIntoView({block:'center'}));
      }).catch(e=>{if(!controller.signal.aborted)fail(e.message);})
      .finally(()=>{if(!controller.signal.aborted)wait(false);});
    return ()=>controller.abort();
  },[scope,reload,focus,late,initialReview]);
  if(stale)return <p role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-900">This submission changed or the approval window closed. Go back to employers and check the latest payroll status.</p>;
  useEffect(()=>{
    if(!busy && !reload && review && (focus==='upload'||focus==='new'&&!review.canEdit))
      document.getElementById('roll-file-panel')?.scrollIntoView({block:'center'});
  },[review,reload,focus,busy]);
  if(!review)return <div role="status">{error||'Loading roll call...'} {error&&<button className="rc-btn-soft" onClick={()=>refresh(n=>n+1)}>Retry</button>}</div>;
  const {period,state,revision,canAdd,canEdit,canReview,canDecide,timeline}=review;
  const base=new Map(review.base.map(r=>[r.id,r]));
  const active=rows.filter(r=>r.status==='ACTIVE');
  const unmarked=rows.filter(r=>!r.status).length;
  const total=active.reduce((sum,r)=>sum+(Number(r.salary)||0),0);
  const visible=rows.map((r,i)=>({r,i})).filter(({r})=>[r.name,r.idNo,r.phone,r.status||'unmarked'].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const current=Math.min(page,Math.max(0,Math.ceil(visible.length/limit)-1));
  function change(next:Member[]){setFileNotice(undefined);setRows(next);edit(true);notify('');fail('');}
  function patch(i:number,values:Partial<Member>){change(rows.map((r,n)=>i===n?{...r,...values}:r));}
  function download(){
    try{
      downloadRollCall(period,rows);
      setFileNotice({error:false,text:'Download requested for '+period+' · '+rows.length+' staff. Check your browser downloads.'});
    }catch{setFileNotice({error:true,text:'Excel download failed. Reload the roll call and try again.'});}
  }
  async function upload(file:File){
    wait(true);fail('');setFileNotice(undefined);
    try{
      const {rows:next,added,updated,ownRefs,warning,salaryHeading}=await importRollCall(file,rows,canAdd);
      if(review?.assisted&&!added)throw Error('No new employees found. Existing employees can only be updated by HR.');
      change(review?.assisted?[...rows,...next.slice(rows.length)]:next);search('');go(review?.assisted?Math.floor(rows.length/limit):0);
      setFileNotice({error:false,text:'Nothing is saved yet. '+added+' new'+(review?.assisted?'':' and '+updated+' existing')+' staff read from '+file.name+', with net salary from the “'+salaryHeading+'” column.'+(ownRefs?' Your own staff numbers were not needed, so staff are matched by National ID.':'')+warning+' Check the entries below, then save the draft.'});
    }catch(e){setFileNotice({error:true,text:(e as Error).message});}
    finally{wait(false);}
  }
  const needsReason=review.late && note.trim().length<10;
  const reasonHelp=review.late
    ? 'Enter at least 10 characters to '+(canEdit?'submit. You can save a draft without a reason.':'approve or return this payroll.')
    : canReview?'Enter a reason to return payroll to HR.':'Optional';
  async function send(action:Action){
    if(busy||pending)return;
    fail('');notify('');setReasonError(false);
    if(canEdit&&!rows.length){fail('Add at least one employee before saving or submitting.');return;}
    if(action==='SUBMITTED'&&unmarked){
      fail('Choose a status for '+unmarked+' unmarked '+(unmarked===1?'employee.':'employees.'));return;
    }
    if(action!=='DRAFT'&&(needsReason||(action==='RETURNED'&&!note.trim()))){
      setReasonError(true);reason.current?.focus();return;
    }
    if(action==='APPROVED'&&!window.confirm('Approve '+period+' for '+active.length+' active employees with total net salary KES '+total.toLocaleString('en-KE')+'?'+(review?.automaticUssd?' Final approval enables automatic M-Pesa payouts when employees confirm their USSD requests.':'')))return;
    setPending(action);wait(true);
    try{
      const result=await apiFetch<{state:string}>(endpoint,{method:'POST',body:JSON.stringify({smeId:scope,period,late:review?.late,revision,action,note,...(review?.assisted?{assist:true,additions:rows.slice(review.rows.length)}:{rows:canEdit?rows:undefined})})});
      edit(false);notify(review?.assisted?'Employee draft saved. Employer HR must verify and submit it. Another MKASH user must approve.':result.state==='PARTIAL'?'Signature saved. Waiting for the next approver.':action==='DRAFT'?'Draft saved. You can keep editing or submit when ready.':action==='SUBMITTED'?'Sent to MKASH for approval. This payroll is now read only.':action==='RETURNED'?'Returned to employer HR.':review?.automaticUssd?'Payroll approved. Employees can now confirm advances by USSD.':'Payroll approved. Salary snapshots saved.');
      refresh(n=>n+1);onReload();
    }catch(e){fail((e as Error).message);wait(false);}
    finally{setPending(undefined);}
  }
  return <fieldset disabled={busy} className="min-w-0 space-y-4 text-sm text-[#13254F]">
    <header className="pay-card pay-roll">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-bold">Monthly roll call &middot; {period}</h2>
        <span className="rounded-full bg-white/15 px-3 py-1 text-xs font-bold">{state} {dirty?' / UNSAVED':''}</span>
      </div>
      {review.lateAvailable&&<button type="button" className="mt-3 min-h-11 rounded-xl bg-white px-4 py-2 font-semibold text-blue-950" onClick={()=>{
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
    <div id="roll-file-panel" className="space-y-3 rounded-2xl border bg-white p-4">
      {review.assisted&&<p className="rounded-xl bg-blue-50 p-3 font-semibold">You can add new staff here. Existing staff are protected. The employer’s HR must review and submit this draft, then a different MKASH user approves it.</p>}
      <div className="flex flex-wrap gap-3 font-semibold">
        <span>{rows.length} staff</span><span className="text-emerald-800">{active.length} active</span>
        <span>{rows.length-active.length-unmarked} inactive</span><span className="text-amber-800">{unmarked} unmarked</span>
        <span>Net KES {total.toLocaleString('en-KE',{maximumFractionDigits:2})}</span>
      </div>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2 2xl:grid-cols-4">
        <button type="button" className={secondary} onClick={download}>
          <Download aria-hidden="true" size={18}/>{rows.length?'Download prefilled Excel':'Download blank Excel template'}
        </button>
        {canEdit&&<>
          <button type="button" className={primary} onClick={()=>picker.current?.click()}>
            <Upload aria-hidden="true" size={18}/>Upload Excel or CSV
          </button>
          <input ref={picker} id="roll-file" type="file" hidden accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" onChange={e=>{const file=e.target.files?.[0];e.target.value='';if(file)void upload(file);}}/>
          {canAdd&&<button type="button" className={secondary} onClick={()=>{search('');go(Math.floor(rows.length/limit));change([...rows,blank()]);requestAnimationFrame(()=>document.getElementById('entry-'+rows.length)?.scrollIntoView({block:'center'}));}}>
            <Plus aria-hidden="true" size={18}/>Add employee
          </button>}
        </>}
        <button type="button" className={secondary} onClick={()=>{if(!dirty||window.confirm('Discard unsaved changes?')){notify('');refresh(n=>n+1);}}}>
          <RefreshCw aria-hidden="true" size={17}/>Reload
        </button>
      </div>
      {!canEdit&&!canReview&&<p className="rounded-lg bg-amber-50 p-3 font-semibold text-amber-900">{review.closed||state==='APPROVED'?period+' is already approved, so staff cannot be uploaded for it.':state==='SUBMITTED'?'Upload is locked while '+period+' waits for MKASH approval. MKASH can return it for changes.':'Your role can view this roll call but cannot upload staff.'}</p>}
      {fileNotice&&<p role={fileNotice.error?'alert':'status'} className={'whitespace-pre-line break-words rounded-lg p-3 text-sm font-semibold '+(fileNotice.error?'bg-red-50 text-red-800':'bg-emerald-50 text-emerald-900')}>{fileNotice.text}</p>}
      {!rows.length&&review.lateAvailable&&!review.late&&<p className="text-amber-800">This month has no entries. For {review.current}, select “Late payroll for {review.current}” above before downloading.</p>}
      {canEdit&&<p className="text-xs leading-5 text-slate-600">Upload the template or your own staff list (.xlsx or .csv, up to 5 MB). It needs columns for full name, National ID, phone number and net salary. Email, status, payment method, bank name and account number are optional. Employees missing from the file stay on the list.</p>}
      {canEdit&&!review.assisted&&unmarked>0&&<button type="button" className={secondary+' sm:w-auto'} onClick={()=>change(rows.map(r=>r.status?r:{...r,status:'ACTIVE'}))}>
        <Check aria-hidden="true" size={18}/>Mark all {unmarked} unmarked as active
      </button>}
      {timeline[0]?.note&&state!=='DRAFT'&&<p className="break-words rounded-lg bg-amber-50 p-3">{timeline[0].actor} &middot; {timeline[0].note}</p>}
      <input type="search" className={input} aria-label="Find employees" placeholder="Search name, ID, phone or unmarked" value={query} onChange={e=>{search(e.target.value);go(0);}}/>
    </div>
    {visible.slice(current*limit,(current+1)*limit).map(({r,i})=>{
      const old=base.get(r.id);
      const canEdit=review.canEdit&&(!review.assisted||i>=review.rows.length);
      return <section key={i} id={'entry-'+i} className="space-y-3 rounded-xl border bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong className="break-all">#{i+1} {old?.name||r.name||'New employee'}</strong>
          <div className="flex flex-wrap items-center gap-2">
            {canEdit&&<label className="flex min-h-11 items-center gap-2"><input type="checkbox" className="h-5 w-5" checked={r.status==='ACTIVE'} onChange={e=>patch(i,{status:e.target.checked?'ACTIVE':'LEFT'})}/>Active</label>}
            <select disabled={!canEdit} aria-label={'Status for row '+(i+1)} className="min-h-11 rounded-lg border px-2" value={r.status} onChange={e=>patch(i,{status:e.target.value})}>
              <option value="">Unmarked</option>{['ACTIVE','LEFT','SUSPENDED','DEACTIVATED','FIRED'].map(s=><option key={s}>{s}</option>)}
            </select>
            {!old&&canEdit&&<button type="button" className="min-h-11 rounded-lg border border-rose-200 px-3 font-semibold text-rose-800 hover:bg-rose-50" onClick={()=>change(rows.filter((_,n)=>n!==i))}>Remove</button>}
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
            <select disabled={!canEdit} className={input} value={r.channel} onChange={e=>patch(i,{channel:e.target.value,bank:'',account:''})}>
              <option value="MPESA">M-Pesa</option><option value="BANK">Bank</option><option value="AIRTEL">Airtel Money</option>
            </select>
            {old&&old.channel!==r.channel&&<span className="text-amber-800">Was {old.channel}</span>}
          </label>
          {r.channel==='BANK'?(['bank','account'] as const).map(k=><label className="min-w-0 text-xs font-semibold" key={k}>{k==='bank'?'Bank name':'Account number'}
            <input disabled={!canEdit} className={input} value={r[k]} onChange={e=>patch(i,{[k]:e.target.value})}/>
            {old&&old[k]!==r[k]&&<span className="break-all text-amber-800">Was {old[k]||'blank'}</span>}
          </label>):r.channel==='AIRTEL'?<label className="text-xs font-semibold">Airtel Money number<input type="tel" className={input} disabled={!canEdit} value={r.account} onChange={e=>patch(i,{account:e.target.value})}/>{old?.channel==='AIRTEL'&&old.account!==r.account&&<span>Was {old.account}</span>}</label>:<p className="self-center break-all text-xs">Payout to {old?.channel==='MPESA'&&(old.revision||old.phone===r.phone)?old.account:r.phone||'the M-Pesa number above'}</p>}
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
      <p>Paybill 4201785 · KES 1,000 steps up to the employee’s available limit per request. Each employee can confirm multiple payouts to their verified M-Pesa number up to KES 7,500 total, including pending requests, through {period}-20. {review.advanceFeeBps?'A '+review.advanceFeeBps/100+'% fee is deducted.':'Employer rate missing. New advances are blocked.'} The employer repays the gross amount.</p>
      {canReview&&!review.canSignTerms&&(!review.progress||review.progress.votes.length+1===review.progress.steps.length)&&
        <p className="mt-2 font-bold">A MKASH approver with payment authority must sign the final step.</p>}
    </div>}
    {(canReview||canEdit)&&<div className="space-y-1.5">
      <label htmlFor="roster-note" className="block font-semibold">{review.late?'Reason for late payroll':'Review note'}</label>
      <textarea id="roster-note" ref={reason} className={input+(reasonError?' border-red-600':'')} rows={2}
        aria-invalid={reasonError} aria-describedby="roster-note-help" maxLength={500} value={note}
        onChange={e=>{setNote(e.target.value);edit(true);setReasonError(false);notify('');fail('');}}/>
      <p id="roster-note-help" role={reasonError?'alert':undefined}
        className={'text-xs '+(reasonError?'font-semibold text-red-800':'text-slate-600')}>
        {review.late ? needsReason ? reasonHelp+' ('+note.trim().length+'/10)' : 'Reason ready.' : reasonHelp}
      </p>
    </div>}
    {message&&<p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 font-semibold text-emerald-900">{message}</p>}
    {error&&<p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 font-semibold text-red-800">{error}</p>}
    {canEdit&&!!unmarked&&<p className="text-amber-900">{unmarked} unmarked. Choose a status for everyone before submitting.</p>}
    {(canEdit||canReview)?<div role="group" aria-label="Payroll actions" aria-busy={busy}
      className="grid min-w-0 gap-3 sm:grid-cols-2 lg:max-w-xl">
      {canEdit&&<>
        <button type="button" disabled={review.assisted&&rows.length===review.rows.length} className={secondary} onClick={()=>send('DRAFT')}>
          <Save aria-hidden="true" size={18}/>{pending==='DRAFT'?'Saving…':'Save draft'}
        </button>
        {canDecide&&!review.assisted&&<button type="button" className={primary} aria-describedby="roster-note-help" onClick={()=>send('SUBMITTED')}>
          <Send aria-hidden="true" size={18}/>{pending==='SUBMITTED'?'Submitting…':review.late?'Submit late payroll':'Submit to MKASH'}
        </button>}
      </>}
      {canReview&&<>
        <button type="button" className={secondary} onClick={()=>send('RETURNED')}>
          <Undo2 aria-hidden="true" size={18}/>{pending==='RETURNED'?'Returning…':'Return to HR'}
        </button>
        <button type="button" className={primary} onClick={()=>send('APPROVED')}>
          <Check aria-hidden="true" size={18}/>{pending==='APPROVED'?'Signing…':review.progress&&review.progress.steps.length>review.progress.votes.length+1?'Sign this step':review.late?'Approve late payroll':'Approve payroll'}
        </button>
      </>}
    </div>:<p className="font-semibold text-slate-600">{state==='SUBMITTED'?'Awaiting MKASH approval.':'Read only · '+state}</p>}
    {!!timeline.length&&<details className="rounded-xl border bg-white p-4"><summary className="cursor-pointer font-bold">Review history</summary>
      {timeline.map(t=><p key={t.revision} className="mt-2 break-words">#{t.revision} {t.state} &middot; {t.actor} &middot; {t.created_at.slice(0,16).replace('T',' ')} EAT {t.note}</p>)}
    </details>}
  </fieldset>;
}
