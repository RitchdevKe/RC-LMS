import {useEffect,useState} from 'react';
import {apiFetch} from '../../api/client';
import {ShieldCheck,Plus,Trash2} from 'lucide-react';

const labels={MONTHLY:'Monthly payroll',LATE:'Late payroll',QUEUE:'Operations (4-Eyes)'};
type Scope=keyof typeof labels;
const scopes=Object.keys(labels) as Scope[];
type Config={people:{id:string;name:string;department:string;queue:boolean;payroll:boolean}[];
  rules:Record<Scope,{id:string;steps:string[];changedAt?:string}>;
  controls?:Control[];maxApprovers?:number};
type Control={key:string;label:string;module:string;approvers:number;allowInitiator:boolean;changedBy:string|null;changedAt:string|null};
const endpoint='/approval-rules';
const field='w-full min-w-0 rounded-xl border border-purple-200 bg-white p-3 text-sm text-purple-950';

export function ApprovalRules(){
  const [config,set]=useState<Config>();
  const [scope,choose]=useState<Scope>('MONTHLY');
  const [steps,update]=useState<string[]>([]);
  const [error,fail]=useState(''),[message,notify]=useState(''),[busy,wait]=useState(false);
  const [all,applyAll]=useState(false);
  function load(){
    fail('');wait(true);
    apiFetch<Config>(endpoint).then(data=>{set(data);update(data.rules[scope].steps);})
      .catch(e=>fail(e.message)).finally(()=>wait(false));
  }
  useEffect(load,[]);
  if(!config)return <p role="status">{error||'Loading approval rules...'} {error&&<button className="rc-btn-soft" onClick={load}>Reload</button>}</p>;
  const eligible=config.people.filter(p=>all?p.queue&&p.payroll:scope==='QUEUE'?p.queue:p.payroll);
  const departments=[...new Set(eligible.map(p=>p.department).filter(Boolean))];
  const change=(next:string[])=>{update(next);fail('');notify('');};
  async function save(){
    if(!config||!confirm('Save rules for '+(all?'all three workflows':labels[scope])+'? Any unfinished approvals in these workflows must start again.'))return;
    wait(true);fail('');notify('');
    try{
      const rules=(all?scopes:[scope]).map(s=>({scope:s,id:config.rules[s].id,steps}));
      const next=await apiFetch<Config>(endpoint,{method:'PUT',body:JSON.stringify({rules})});
      set(next);notify(all?'Saved all three approval rules.':'Saved '+labels[scope]+' approval rule.');applyAll(false);
    }catch(e){fail((e as Error).message);}
    finally{wait(false);}
  }
  return <fieldset disabled={busy} className="min-w-0 space-y-4 text-sm text-[#29143f]">
    <header className="rounded-2xl bg-gradient-to-r from-[#300458] to-[#790775] p-5 text-white">
      <h1 className="flex items-center gap-2 text-xl font-bold"><ShieldCheck/> Approval Rules</h1>
      <p className="mt-2 max-w-3xl">Choose who signs and in what order for payroll and the Operations inbox, and set how many approvers every other action needs.</p>
    </header>
    <div className="grid gap-2 sm:grid-cols-3">
      {scopes.map(s=><button type="button" key={s} aria-pressed={s===scope}
        className={'min-w-0 rounded-xl border p-4 text-left '+(scope===s?'border-purple-700 bg-purple-50':'bg-white')}
        onClick={()=>{
          if(scope===s)return;
          if(JSON.stringify(steps)!==JSON.stringify(config.rules[scope].steps)&&!confirm('Discard your unsaved changes?'))return;
          choose(s);change(config.rules[s].steps);applyAll(false);
        }}>
        <strong className="block">{labels[s]}</strong>
        <span>{config.rules[s].steps.length} required &middot; {config.rules[s].id==='default'?'Existing permissions':'Custom rule'}</span>
      </button>)}
    </div>
    <section className="space-y-4 rounded-2xl border bg-white p-4 sm:p-6">
      <h2 className="text-base font-bold">{labels[scope]} &middot; {steps.length} {steps.length===1?'approver':'approvers'}</h2>
      <p>{scope==='LATE'?'One late approval per employer from the 15th through the 20th. Each approver must explain the exception.':
        scope==='MONTHLY'?'HR submits the roll call. Main reviews it on the 1st through the 14th.':
        'Applies to payroll releases, cheque clearance, credit approvals, referral and commission approvals, KYB and risk evidence verification.'}</p>
      {steps.map((value,i)=><div key={i} className="grid min-w-0 gap-2 rounded-xl bg-[#faf8fc] p-3 sm:grid-cols-[6rem_1fr_auto] sm:items-center">
        <label className="font-bold" htmlFor={'step-'+i}>Step {i+1}</label>
        <select id={'step-'+i} className={field} value={value} onChange={e=>change(steps.map((s,j)=>i===j?e.target.value:s))}>
          <option value="any">Any eligible approver</option>
          {value!=='any'&&!eligible.some(p=>value==='user:'+p.id||value==='dept:'+p.department)&&<option disabled value={value}>Unavailable selection</option>}
          <optgroup label="Department">{departments.map(d=><option key={d} value={'dept:'+d}>{d} department</option>)}</optgroup>
          <optgroup label="Specific employee">{eligible.map(p=><option key={p.id} value={'user:'+p.id}>{p.name} &middot; {p.department||'Main'} &middot; {p.id.slice(-6)}</option>)}</optgroup>
        </select>
        <button className="rc-btn-soft inline-flex items-center gap-1" disabled={steps.length===1} onClick={()=>change(steps.filter((_,j)=>i!==j))}><Trash2 size={15}/> Remove</button>
      </div>)}
      <button type="button" className="rc-btn-soft inline-flex items-center gap-1" disabled={steps.length>=eligible.length} onClick={()=>change([...steps,'any'])}><Plus size={16}/> Add approval step</button>
      <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" checked={all} onChange={e=>{applyAll(e.target.checked);notify('');}}/>Apply these steps to all three workflows</label>
      <p className="text-xs text-slate-600">For one approver across all workflows, choose one named employee and tick the box above. Eligible users need approval permission and access to the relevant module. Changes restart unfinished approvals.</p>
      {error&&<p role="alert" className="text-red-700">{error}</p>}
      {message&&<p role="status" className="font-semibold text-teal-800">{message}</p>}
      <div className="flex flex-wrap gap-2"><button className="rc-btn-primary" onClick={save}>Save approval rules</button>
      <button className="rc-btn-soft" onClick={()=>{applyAll(false);change(config.rules[scope].steps);}}>Discard changes</button></div>
    </section>
    <ApprovalControls controls={config.controls||[]} max={config.maxApprovers||3} onSaved={set}/>
  </fieldset>;
}

/** Everything that needs approval: how many different approvers each needs, and whether a lone approver may be the initiator. */
function ApprovalControls({controls,max,onSaved}:{controls:Control[];max:number;onSaved:(c:Config)=>void}){
  const [draft,setDraft]=useState<Record<string,{approvers:number;allowInitiator:boolean}>>({});
  const [error,fail]=useState(''),[message,notify]=useState(''),[busy,wait]=useState(false);
  const value=(c:Control)=>draft[c.key]??{approvers:c.approvers,allowInitiator:c.allowInitiator};
  const changed=controls.filter(c=>{const v=value(c);return v.approvers!==c.approvers||v.allowInitiator!==c.allowInitiator;});
  const edit=(c:Control,next:{approvers:number;allowInitiator:boolean})=>{
    setDraft({...draft,[c.key]:{approvers:next.approvers,allowInitiator:next.approvers===1&&next.allowInitiator}});fail('');notify('');
  };
  async function save(){
    if(!changed.length)return;
    if(!confirm('Save '+changed.length+' approval rule change(s)? Partly approved items keep their existing signatures.'))return;
    wait(true);fail('');notify('');
    try{
      const next=await apiFetch<Config>(endpoint+'/controls',{method:'PUT',body:JSON.stringify({controls:changed.map(c=>({key:c.key,...value(c)}))})});
      onSaved(next);setDraft({});notify('Saved '+changed.length+' approval rule change(s).');
    }catch(e){fail((e as Error).message);}
    finally{wait(false);}
  }
  return <section className="space-y-3 rounded-2xl border bg-white p-4 sm:p-6">
    <h2 className="text-base font-bold">What needs approval</h2>
    <p>Set how many different people must approve each action. When only one approver is needed, you can let the person who started it approve it themselves.</p>
    <div className="overflow-x-auto">
      <table className="w-full min-w-[560px] text-left text-sm">
        <thead><tr className="border-b text-xs uppercase text-slate-500"><th className="py-2 pr-3">Action</th><th className="py-2 pr-3">Module</th><th className="py-2 pr-3">Approvers needed</th><th className="py-2">Initiator may approve</th></tr></thead>
        <tbody>{controls.map(c=>{const v=value(c);return <tr key={c.key} className="border-b last:border-0">
          <td className="py-2 pr-3"><div className="font-semibold">{c.label}</div>{c.changedBy&&<div className="text-[11px] text-slate-500">Changed by {c.changedBy}</div>}</td>
          <td className="py-2 pr-3 text-slate-600">{c.module}</td>
          <td className="py-2 pr-3"><select aria-label={'Approvers needed for '+c.label} className="rounded-lg border border-purple-200 p-1.5" value={v.approvers}
            onChange={e=>edit(c,{approvers:Number(e.target.value),allowInitiator:v.allowInitiator})}>
            {Array.from({length:max},(_,i)=>i+1).map(n=><option key={n} value={n}>{n}</option>)}</select></td>
          <td className="py-2"><label className="inline-flex items-center gap-2"><input type="checkbox" aria-label={'Initiator may approve '+c.label} disabled={v.approvers!==1}
            checked={v.approvers===1&&v.allowInitiator} onChange={e=>edit(c,{approvers:v.approvers,allowInitiator:e.target.checked})}/>
            <span className="text-xs text-slate-600">{v.approvers!==1?'Not with '+v.approvers+' approvers':v.allowInitiator?'Yes':'No, someone else'}</span></label></td>
        </tr>;})}</tbody>
      </table>
    </div>
    {error&&<p role="alert" className="text-red-700">{error}</p>}
    {message&&<p role="status" className="font-semibold text-teal-800">{message}</p>}
    <div className="flex flex-wrap gap-2"><button type="button" className="rc-btn-primary" disabled={busy||!changed.length} onClick={save}>Save what needs approval</button>
      <button type="button" className="rc-btn-soft" disabled={busy||!changed.length} onClick={()=>{setDraft({});fail('');notify('');}}>Discard changes</button></div>
  </section>;
}
