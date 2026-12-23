import React,{useState,useEffect} from 'react';
import {apiFetch} from '../../api/client';

type Docs={terms:string;policy:string;version:string};
export function useConsent(){
  const [docs,setDocs]=useState<Docs|null>();
  const [terms,setTerms]=useState(false);
  const [policy,setPolicy]=useState(false);
  useEffect(()=>{
    let active=true;
    fetch('/api/public/policies',{credentials:'omit',cache:'no-store'})
      .then(r=>r.json()).then(data=>{if(active)setDocs(data.documents||null);})
      .catch(()=>{if(active)setDocs(null);});
    return ()=>{active=false;};
  },[]);
  const controls=<fieldset className="space-y-2 rounded-xl border border-white/25 p-3 text-sm">
    <legend className="px-1 font-semibold">Review both policies</legend>
    {docs===undefined?<p role="status">Loading policies...</p>:!docs?<p role="alert">The policy documents are unavailable. Please try later or call MKASH on 0722 592 592.</p>:<>
      <label className="flex min-h-10 items-center gap-3">
        <input type="checkbox" required className="h-5 w-5 shrink-0" checked={terms} onChange={e=>setTerms(e.target.checked)}/>
        <span>I accept the <a className="text-amber-300 underline" href={docs.terms} target="_blank" rel="noopener noreferrer">Terms and Conditions</a></span>
      </label>
      <label className="flex min-h-10 items-center gap-3">
        <input type="checkbox" required className="h-5 w-5 shrink-0" checked={policy} onChange={e=>setPolicy(e.target.checked)}/>
        <span>I accept the <a className="text-amber-300 underline" href={docs.policy} target="_blank" rel="noopener noreferrer">Data Policy</a></span>
      </label>
    </>}
  </fieldset>;
  return {controls,ready:!!docs&&terms&&policy,values:{terms,policy,version:docs?.version}};
}

export function EmailLanding({path,token,proceed,cancel}:{path:string;token:string;proceed?:(nav:string)=>void;cancel?:()=>void}){
  const consent=useConsent(), [busy,setBusy]=useState(false),[error,setError]=useState('');
  const invoice=path==='/email-invoice',reminder=path==='/payroll-reminder';
  async function accept(){
    if(!consent.ready||busy)return;
    setBusy(true);setError('');
    try{
      const r=await apiFetch<{nav:string;invoice:string}>(invoice?'/public/email-invoice':'/email-links/accept',
        {method:'POST',body:JSON.stringify({...consent.values,token,reminder})});
      if(invoice){location.replace('/invoice/'+encodeURIComponent(r.invoice));return;}
      if(r.nav==='sme:apply')sessionStorage.setItem('mkash:wc','1');
      history.replaceState(null,'','/');
      proceed?.(r.nav);
    }catch(e){setError(e instanceof Error?e.message:'Please try again.');}
    finally{setBusy(false);}
  }
  return <main className="grid min-h-screen place-items-center bg-[#0E1F4D] px-4 py-6 text-white">
    <form className="w-full max-w-sm space-y-4 rounded-3xl border-2 border-emerald-400 bg-[#0A2054] p-5 shadow-xl" onSubmit={e=>{e.preventDefault();void accept();}}>
      <img alt="MKASH" src="/images/mkash-logo.png" className="mx-auto h-12 w-48 object-contain"/>
      <h1 className="text-center text-xl font-bold">{invoice?'View your invoice':reminder?'Monthly payroll review':'Continue to financing'}</h1>
      {consent.controls}
      {error&&<p role="alert" className="text-sm text-amber-200">{error}</p>}
      <button disabled={!consent.ready||busy} className="w-full rounded-xl bg-gradient-to-r from-[#1C4ED2] to-[#126430] p-3 font-bold disabled:opacity-50">{busy?'Checking...':'Continue'}</button>
      {cancel&&<button type="button" className="w-full p-2 text-sm underline" onClick={cancel}>Use another account</button>}
    </form>
  </main>;
}

export function FinanceRegistration({token}:{token:string}){
  const consent=useConsent();
  const [purpose,setPurpose]=useState<'PAYROLL'|'WORKING_CAPITAL'>();
  const [error,setError]=useState(''),[busy,setBusy]=useState(false),[done,setDone]=useState(false);
  const payroll=purpose==='PAYROLL';
  const path='/public/finance-registration';
  useEffect(()=>{
    let active=true;
    apiFetch<{purpose:'PAYROLL'|'WORKING_CAPITAL'}>(path,{method:'POST',body:JSON.stringify({token,check:true})})
      .then(r=>{if(active)setPurpose(r.purpose);})
      .catch(e=>{if(active)setError(e.message||'Reopen the link in your email.');});
    return ()=>{active=false;};
  },[token]);
  async function submit(e:React.FormEvent<HTMLFormElement>){
    e.preventDefault();
    if(!consent.ready||busy||!purpose)return;
    const form=new FormData(e.currentTarget);
    setBusy(true);setError('');
    try{
      await apiFetch(path,{method:'POST',body:JSON.stringify({token,name:form.get('name'),business:form.get('business'),...consent.values})});
      setDone(true);
    }catch(e){setError(e instanceof Error?e.message:'Please try again.');}
    finally{setBusy(false);}
  }
  return <main className="grid min-h-screen place-items-center bg-[#0E1F4D] px-4 py-6 text-white">
    <section className="w-full min-w-0 max-w-sm space-y-4 rounded-3xl border-2 border-emerald-400 bg-[#0A2054] p-5 shadow-xl">
      <img alt="MKASH" src="/images/mkash-logo.png" className="mx-auto h-12 w-48 object-contain"/>
      <h1 className="text-center text-xl font-bold">{done?'Registration received':!purpose?'Financing registration':payroll?'Payroll Financing':'Working Capital'}</h1>
      {done?<div role="status" className="space-y-4 text-center">
        <p>MKASH will review your details and contact you about completing your {payroll?'Payroll Financing':'Working Capital'} application.</p>
        <a className="block text-amber-300 underline" href="/">Go to sign in</a>
      </div>:purpose?<form className="space-y-4" onSubmit={submit}>
        <p className="text-sm">{payroll?'Register your interest for the employer linked to your USSD profile.':'Register your business for Working Capital through the SME portal.'} MKASH will verify your details before granting access.</p>
        <label className="block text-sm font-semibold">Your full name
          <input required name="name" autoComplete="name" minLength={2} maxLength={160} className="mt-1 w-full rounded-xl bg-white p-3 text-base text-slate-900"/>
        </label>
        {!payroll&&<label className="block text-sm font-semibold">Business name
          <input required name="business" autoComplete="organization" minLength={2} maxLength={160} className="mt-1 w-full rounded-xl bg-white p-3 text-base text-slate-900"/>
        </label>}
        {consent.controls}
        <button disabled={!consent.ready||busy} className="w-full rounded-xl bg-gradient-to-r from-[#1C4ED2] to-[#126430] p-3 font-bold disabled:opacity-50">{busy?'Sending...':'Submit registration'}</button>
      </form>:!error&&<p role="status">Checking your activation link...</p>}
      {error&&<p role="alert" className="text-sm text-amber-200">{error}</p>}
      <p className="text-center text-sm">Need help? <a href="tel:+254722592592" className="text-amber-300 underline">0722 592 592</a></p>
    </section>
  </main>;
}
