import {useState} from 'react';
import {apiFetch} from '../../api/client';
import {formatKes} from '../../types';
import {IndividualQuote} from '../admin/IndividualQuote';

export function IndividualProduct({products,reload}:{products:any[];reload:()=>Promise<void>|void}){
  const [productId,setProductId]=useState('');
  const product=products.find(p=>p.id===productId)||products[0];
  const [amount,setAmount]=useState(''),[months,setMonths]=useState(1),[purpose,setPurpose]=useState(''),
    [busy,setBusy]=useState(false),[error,setError]=useState(''),[sent,setSent]=useState('');
  if(!product)return <p>Individual loans are currently unavailable.</p>;
  const submit=async()=>{
    if(busy||sent)return;
    setError('');setBusy(true);
    try{
      const {application}=await apiFetch<{application:{application_no:string}}>('/credit/applications',{method:'POST',body:JSON.stringify({
        productFamily:'INDIVIDUAL_LOAN',productId:product.id,structure:'TERM',requestedAmountKes:Number(amount),tenorDays:months*30,purpose,expectedVersion:product.version
      })});
      setSent(application.application_no);
      void reload();
    }catch(e:any){setError(e.message)}finally{setBusy(false)}
  };
  const field='mt-1 block w-full rounded-lg border p-3';
  return <form onSubmit={e=>{e.preventDefault();void submit()}} className="mx-auto max-w-xl space-y-4 rounded-xl border bg-white p-5 text-sm text-[#310264]">
    <h2 className="text-xl font-bold">{product.name}</h2>
    {sent?<p role="status">Application {sent} submitted for review. Track it in My Applications.</p>:<>
    {products.length>1&&<label className="block">Product<select className={field} value={product.id} onChange={e=>setProductId(e.target.value)}>{products.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
    <p>{formatKes(product.min_amount_cents)} to {formatKes(product.max_amount_cents)}. We deduct interest from the payout. The full principal is due at maturity.</p>
    <label className="block">Amount (KES)<input required type="number" className={field} min={product.min_amount_cents/100} max={product.max_amount_cents/100} step="0.01" value={amount} onChange={e=>setAmount(e.target.value)}/></label>
    <label className="block">Term<select className={field} value={months} onChange={e=>setMonths(Number(e.target.value))}>{[1,2,3].map(n=><option value={n} key={n}>{n} month{n>1?'s':''}</option>)}</select></label>
    <IndividualQuote amount={Math.round(Number(amount)*100)} days={30*months} rate={product.interest_rate_bps}/>
    <label className="block">Purpose<textarea required maxLength={1000} className={field} value={purpose} onChange={e=>setPurpose(e.target.value)}/></label>
    <label className="flex items-start gap-2"><input type="checkbox" required/>I confirm my details and accept the interest deduction and repayment amount shown.</label>
    {error&&<p role="alert">{error}</p>}
    <button disabled={busy} className="rc-btn-primary rounded-xl p-3">Submit application</button>
    </>}
  </form>
}
