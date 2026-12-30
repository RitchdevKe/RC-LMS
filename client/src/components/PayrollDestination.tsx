import {useState} from 'react';
import {createPortal} from 'react-dom';
import {Banknote, Landmark, Smartphone} from 'lucide-react';
import {apiFetch} from '../api/client';
import {Modal} from './common/Modal';

const channels=[['MPESA','M-Pesa'],['BANK','Bank transfer'],['AIRTEL','Airtel Money']];
export const salaryMethod=(channel:string)=>channels.find(([key])=>key===channel)?.[1]||channel;
type Destination={channel:string;bank:string;account:string;revision:string};
type Props={
  employeeId:string;name:string;smeId:string;current:Destination;
  batch?:{id:string;batch_no:string;version:number};onSaved:(message:string)=>void
};
const field='mt-1 min-h-11 w-full rounded-xl border border-[#C8D5EF] bg-white px-3 text-base font-normal text-[#112143]';
export function EditPay({employeeId,name,smeId,current,batch,onSaved}:Props){
  const [open,show]=useState(false),[busy,wait]=useState(false),[error,fail]=useState('');
  const [source,setSource]=useState(current);
  const [channel,select]=useState(current.channel),[account,setAccount]=useState(''),[bank,setBank]=useState('');
  const [confirmed,check]=useState(false);
  const begin=()=>{
    setSource(current);select(current.channel);setBank(current.bank||'');setAccount(current.account);
    check(false);fail('');show(true);
  };
  const change=(next:string)=>{
    if(next===channel)return;
    select(next);setAccount(next===source.channel?source.account:'');setBank(next===source.channel?source.bank:'');check(false);fail('');
  };
  async function save(){
    wait(true);fail('');
    try{
      const res=await apiFetch<{message:string}>('/sme/payroll-destinations/'+encodeURIComponent(employeeId),{
        method:'PUT',body:JSON.stringify({smeId,channel,bank,account,confirmed,previousChannel:source.channel,
          previousAccount:source.account,previousBank:source.bank,revision:source.revision,batchId:batch?.id,version:batch?.version})
      });
      show(false);onSaved(res.message);
    }catch(e){fail(e instanceof Error?e.message:'Payment details could not be saved.')}
    finally{wait(false)}
  }
  return <>
    <button type="button" className="my-1 inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-blue-200 bg-blue-50 px-3 text-xs font-bold text-[#052585] hover:bg-blue-100" onClick={begin}>
      <Banknote size={16}/>{batch?'Edit batch payout':'Edit payment details'}
    </button>
    {open&&createPortal(<Modal open onClose={()=>!busy&&show(false)} title="Salary payment details" subtitle={name} maxWidthClass="max-w-md">
      <form className="space-y-4 text-sm text-[#14254B]" onSubmit={e=>{e.preventDefault();if(confirmed&&!busy)void save()}}>
        <fieldset disabled={busy} className="min-w-0 space-y-3">
          <legend className="font-bold">Pay salary via</legend>
          <div className="grid grid-cols-3 gap-2">{channels.map(([key,label])=>
            <button key={key} type="button" aria-pressed={channel===key} onClick={()=>change(key)}
              className={'flex flex-col items-center justify-center gap-1 rounded-xl border p-2 text-center text-xs font-semibold '+(channel===key?'border-[#082C8F] bg-[#082C8F] text-white':'border-[#D7E1F4] bg-white')}>
              {key==='BANK'?<Landmark size={18}/>:<Smartphone size={18}/>}{label}
            </button>)}</div>
          {channel==='BANK'&&<label className="block font-semibold">Bank name
            <input className={field} required maxLength={100} value={bank} onChange={e=>{setBank(e.target.value);check(false)}}/>
          </label>}
          <label className="block font-semibold">{channel==='BANK'?'Bank account number':salaryMethod(channel)+' number'}
            <input className={field} required autoComplete="off" type={channel==='BANK'?'text':'tel'} inputMode={channel==='BANK'?'numeric':'tel'}
              maxLength={channel==='BANK'?34:20} value={account} onChange={e=>{setAccount(e.target.value);check(false)}}/>
          </label>
          <p className="rounded-xl bg-[#F2F6FD] p-3 text-xs leading-relaxed">
            {batch?'Updates '+batch.batch_no+' and future batches. The revised batch will need review before approval.':'Applies to future batches. Only the preparer can edit a batch awaiting approval.'}
            {' '}Sign-in, USSD and salary advances keep their current details.
          </p>
          <label className="flex items-start gap-2 text-xs leading-relaxed">
            <input required type="checkbox" className="mt-0.5 h-4 w-4 shrink-0 accent-blue-800" checked={confirmed} onChange={e=>check(e.target.checked)}/>
            I verified these payment details with {name}.
          </label>
        </fieldset>
        {error&&<p role="alert" className="text-sm text-rose-800">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" disabled={busy} onClick={()=>show(false)} className="min-h-11 rounded-xl border px-4">Cancel</button>
          <button disabled={!confirmed||busy} className="rc-btn-primary min-h-11 rounded-xl px-4 font-bold disabled:opacity-50">{busy?'Saving…':batch?'Update batch payout':'Save payment details'}</button>
        </div>
      </form>
    </Modal>,document.body)}
  </>;
}
export function BatchPay({line:l,batch,editable,onSaved}:{line:any;batch:any;editable:boolean;onSaved:(message:string)=>void}){
  const changed=l.destination&&(l.destination.account!==l.payout_account||l.destination.channel!==l.payout_channel||
    l.destination.bank!==(l.payout_bank_name||''));
  return <div className="min-w-32 max-w-52 whitespace-normal break-words">
    <strong>{salaryMethod(l.payout_channel)} {l.payout_bank_name}</strong>
    <div className="break-all">{l.payout_account}</div>
    {['BANK_TRANSFER','CHEQUE'].includes(l.paid_via)&&l.payout_channel!=='BANK'&&<strong className="block">Paid by {l.paid_via==='CHEQUE'?'cheque':'bank transfer'}</strong>}
    {l.paid_via==='CHEQUE'&&l.payout_channel==='BANK'&&<strong className="block">Paid by cheque</strong>}
    {changed&&<p className="mt-1 text-xs text-amber-800">Workforce differs. Check the batch destination before approval.</p>}
    {editable&&l.destination&&batch.status==='PREPARED'&&<EditPay key={batch.version} current={l.destination} employeeId={l.employee_id}
      name={l.employee_name} smeId={batch.sme_id} batch={batch} onSaved={onSaved}/>}
  </div>
}
