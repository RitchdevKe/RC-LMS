import { PASSWORD_HINT, PASSWORD_INPUT } from '../utils/password';
import React, {useEffect, useState} from 'react';
import {ArrowLeft, Eye, EyeOff} from 'lucide-react';
import {apiFetch} from '../api/client';

const field = 'block w-full min-w-0 rounded-xl bg-[#e8f0fe] p-3 text-base text-[#132a47] focus:outline-2 focus:outline-[#7BE495]';
const link = 'inline-flex min-h-11 items-center gap-1 font-semibold text-[#7BE495] disabled:text-white/65';
const primary = 'w-full rounded-xl bg-gradient-to-r from-[#0149C5] via-[#0149C5] to-[#126430] py-3 font-bold text-white disabled:opacity-60';

function PasswordField({label,value,set}:{label:string;value:string;set:(v:string)=>void}) {
  const [visible,toggle]=useState(false);
  const id=React.useId();
  return <div>
    <label htmlFor={id} className="mb-1 block">{label}</label>
    <div className="relative">
      <input id={id} className={field+' pr-12'} type={visible?'text':'password'} value={value}
        onChange={e=>set(e.target.value)} required {...PASSWORD_INPUT} autoComplete="new-password"/>
      <button type="button" className="absolute inset-y-0 right-0 px-3 text-slate-600"
        aria-label={(visible?'Hide ':'Show ')+label.toLowerCase()} onClick={()=>toggle(!visible)}>
        {visible?<EyeOff size={18}/>:<Eye size={18}/>}
      </button>
    </div>
  </div>;
}

export function PasswordRecovery({initial,portal,resume,onBack}:{resume:boolean;initial:string;portal:string;onBack:(email:string)=>void}) {
  const portalName=({ADMIN:'Main',AFFILIATE:'Sales',CLIENT:'SME',SME:'Payroll',EMPLOYEE:'Staff'} as Record<string,string>)[portal];
  const [email,setEmail]=useState(initial.includes('@')?initial.trim():'');
  const [step,show]=useState<'request'|'verify'|'complete'|'done'>(resume?'verify':'request');
  const [code,setCode]=useState('');
  const [proof,setProof]=useState('');
  const [password,setPassword]=useState('');
  const [confirmation,setConfirmation]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [seconds,count]=useState(0);
  const [sentAt,sent]=useState(0);
  const [resent,setResent]=useState(false);
  const enteringEmail=step==='request'||(step==='verify'&&!sentAt);
  const switchWithCode=step==='verify' && (!sentAt || !!error);
  const switchMode=switchWithCode?{app:'code',sales:'sales'}:{app:'request',sales:'request-sales'};
  const editAddress=()=>{ setCode(''); setError(''); show('request'); };

  useEffect(()=>{
    if(!sentAt || step!=='verify') return;
    const timer=window.setInterval(()=>count(Math.max(0,60-Math.floor((Date.now()-sentAt)/1000))),1000);
    return ()=>clearInterval(timer);
  },[sentAt,step]);

  const submit=async(action:typeof step)=>{
    if (busy || action==='done') return;
    setError('');
    if(action==='complete' && password!==confirmation) return setError('The passwords do not match.');
    setBusy(true);
    try {
      const extra=action==='complete'?{proof,newPassword:password}:action==='verify'?{code}:{};
      const result=await apiFetch<{proof:string}>('/auth/recovery/'+action,{
        method:'POST',body:JSON.stringify({email:email.trim(),portal,...extra})
      });
      if(action==='request') {
        setResent(step==='verify');
        setCode('');count(60);sent(Date.now());show('verify');
      } else if(action==='verify'){
        setCode('');setProof(result.proof);show('complete');
      } else {
        setProof('');setPassword('');setConfirmation('');show('done');
      }
    } catch(e) {
      setError(e instanceof Error?e.message:'Could not reach MKASH. Please try again.');
    } finally {setBusy(false);}
  };

  if(step==='done') return <div className="mt-5 space-y-4 text-sm">
    <p role="status">Password updated. Sign in again with your new password and your preferred verification method.</p>
    <button type="button" className={primary} onClick={()=>onBack(email.trim())}>Back to sign in</button>
  </div>;

  return <form key={step} onSubmit={e=>{e.preventDefault();void submit(step);}} className="mt-5 space-y-3 text-sm">
    <fieldset disabled={busy} className="min-w-0 space-y-3">
      {enteringEmail && <>
        <p>Enter your <strong>{portalName} portal</strong> sign-in email. {step==='request'?'Only a login registered here can receive a reset code.':'Use the email address that received the code.'}</p>
        <label htmlFor="recovery-email" className="block font-semibold">Email address</label>
        <input id="recovery-email" type="email" className={field} required autoFocus={step==='request'||!email} maxLength={254} autoComplete="username"
          autoCapitalize="none" spellCheck={false} value={email} onChange={e=>{setEmail(e.target.value);setError('');}}/>
      </>}
      {step==='verify' && <>
        <p role="status" className="break-words">{!!sentAt && <>{resent?'Another request received':'Request received'} for <strong>{email.trim()}</strong>. If this email isn’t registered for the {portalName} portal, no code will be sent. Check your inbox for guidance or switch portals below. </>}Use the latest code from <strong>Reset your MKASH {portalName} password</strong>. Codes expire after 10 minutes.</p>
        <button type="button" className={link} onClick={editAddress}>{sentAt?"Change email address":"Request a new code"}</button>
        <label htmlFor="recovery-code" className="block font-semibold">Email reset code</label>
        <input id="recovery-code" className={field+' text-center tracking-[.25em]'} inputMode="numeric"
          autoComplete="one-time-code" required autoFocus={!enteringEmail||!!email} value={code} onChange={e=>setCode(e.target.value.replace(/\D/g,'').slice(0,6))}/>
      </>}
      {step==='complete' && <>
        <p>{PASSWORD_HINT} Changing your password signs you out on all devices.</p>
        <PasswordField label="New password" value={password} set={setPassword}/>
        <PasswordField label="Confirm password" value={confirmation} set={setConfirmation}/>
      </>}
      {error && <p className="mk-error" role="alert">{error}</p>}
      <button type="submit" className={primary} disabled={busy || step==='verify' && code.length!==6}>
        {busy?'Please wait…':step==='request'?'Email reset code':step==='verify'?'Verify code':'Save new password'}
      </button>
      <div className="flex flex-wrap justify-between gap-x-2">
        <button type="button" className={link} onClick={()=>onBack(email.trim()||initial)}><ArrowLeft size={16}/>Back to sign in</button>
        {step==='request' && <button type="button" className={link} onClick={e=>{
          if(!e.currentTarget.form?.reportValidity()) return;
          setError('');setCode('');sent(0);count(0);setResent(false);show('verify');
        }}>I already have a code</button>}
        {step==='verify' && !!sentAt && <button type="button" className={link} disabled={!!seconds}
          onClick={()=>void submit('request')}>{seconds?'Resend in '+seconds+'s':'Resend code'}</button>}
      </div>
    </fieldset>
    {step==='verify' && !!sentAt && <p className="text-sm">Check spam before resending. After several requests, wait 15 minutes.</p>}
    {step!=='complete' && <details key={error?'error':'normal'} open={!!error||!!sentAt}>
      <summary className="cursor-pointer py-2 font-semibold text-[#7BE495]">Need a different portal?</summary>
      <p>{switchWithCode?'Choose the portal named in your email.':'Choose the portal where you registered.'}</p>
      <div className="flex flex-wrap gap-x-4">
        {Object.entries({Main:'app',SME:'sme',Payroll:'payroll',Staff:'staff',Sales:'app'}).map(([name,host])=>
          name!==portalName && <a key={name} className={link} href={'https://'+host+'.mkash.co.ke/?reset='+(name==='Sales'?switchMode.sales:switchMode.app)}>{name}</a>)}
      </div>
    </details>}
    <p className="text-xs text-white/85">No email access? Call <a className="font-semibold text-[#7BE495]" href="tel:+254722592592">0722 592 592</a>.</p>
  </form>;
}
