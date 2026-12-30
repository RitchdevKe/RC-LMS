import { PASSWORD_HINT, PASSWORD_INPUT } from '../utils/password';
import {useConsent} from '../components/common/EmailConsent';
import { CustomerCare } from '../components/common/CustomerCare';
import React, { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';

const field='mt-1 block w-full min-w-0 rounded-xl bg-[#e8f0fe] px-3 py-3 text-base text-[#132a47]';

export function SetupPassword({label,value,onChange}:{label:string;value:string;onChange:(value:string)=>void}) {
  const id=React.useId();
  const [visible,setVisible]=useState(false);
  const Icon=visible ? EyeOff : Eye;
  return <div>
    <label htmlFor={id} className="block">{label}</label>
    <div className="relative">
      <input id={id} className={field+' pr-12 [&::-ms-reveal]:hidden'} type={visible?'text':'password'}
        required {...PASSWORD_INPUT} autoComplete="new-password" autoCapitalize="none"
        spellCheck={false} value={value} onChange={e=>onChange(e.target.value)}/>
      <button type="button" aria-controls={id} aria-label={(visible?'Hide ':'Show ')+label.toLowerCase()}
        className="absolute inset-y-0 right-0 flex w-12 items-center justify-center rounded-xl text-[#415675] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-700"
        onMouseDown={e=>e.preventDefault()} onClick={()=>setVisible(v=>!v)}>
        <Icon aria-hidden="true" className="h-5 w-5"/>
      </button>
    </div>
  </div>;
}

export function StaffSetup({token}:{token:string}) {
  const consent=useConsent();
  const [prior,setPrior]=useState(false);
  const [busy,setBusy]=useState(false);
  const [last4,setLast4]=useState('');
  const [done,setDone]=useState(false);
  const [error,setError]=useState('');
  const [invalid,setInvalid]=useState(!/^[0-9a-f]{64}$/.test(token));
  const [code,setCode]=useState('');
  const [password,setPassword]=useState('');
  const [confirm,setConfirm]=useState('');
  const [cooldown,setCooldown]=useState(0);
  React.useEffect(()=>{
    if(!cooldown)return;
    const timer=setTimeout(()=>setCooldown(cooldown-1),1000);
    return ()=>clearTimeout(timer);
  },[cooldown]);

  async function send(step:'code'|'complete') {
    if(busy)return;
    setError('');
    if(step==='complete' && password!==confirm) return setError('The passwords do not match.');
    setBusy(true);
    try {
      const response=await fetch('/api/staff-setup/'+step,{method:'POST',credentials:'omit',redirect:'error',
        headers:{'Content-Type':'application/json'},body:JSON.stringify(step==='code'?{token}:{token,code,password,confirm,...consent.values})});
      if(response.status===404){setError('Open your invitation on staff.mkash.co.ke.');setInvalid(true);return;}
      const data=await response.json();
      if(response.status===410){setInvalid(true);setError(data.error);return;}
      if(!response.ok){setError(data.error||'Please try again.');return;}
      if(step==='code'){setPrior(data.prior===true);setLast4(data.last4);setCode('');setCooldown(60);}
      else if(data.status!=='ACTIVE'){setError('Your password was received. Try signing in or call Customer Care if you cannot continue.');}
      else {setDone(true);setCode('');setPassword('');setConfirm('');}
    } catch {setError('Could not connect. Check your connection and try again.');}
    finally {setBusy(false);}
  }

  const button='w-full rounded-xl bg-gradient-to-r from-[#1C4ED2] to-[#126430] px-3 py-3 font-bold text-white disabled:opacity-60';
  return <main className="flex min-h-screen items-center justify-center bg-[#0E1F4D] px-4 py-6 text-white"
    style={{backgroundImage:'linear-gradient(#020F3977,#020F3988),url(/images/mkash-login-bg-blue.jpg)',backgroundSize:'cover',backgroundPosition:'center'}}>
    <section className="w-full max-w-[360px] rounded-[28px] bg-gradient-to-br from-[#1F9D45] to-[#0B6FE0] p-[3px] shadow-2xl">
      <div className="space-y-4 rounded-[25px] bg-[#0A2054] p-5 text-sm">
        <img alt="MKASH" src="/images/mkash-logo.png" className="mx-auto h-12 w-48 object-contain"/>
        <h1 className="text-center text-xl font-extrabold">{done?'Password set':invalid?'Open your invitation':'Set up Staff access'}</h1>
        {done?<p role="status">Your Staff account is active. Sign in with your email or mobile number and the password you just set.</p>
          :invalid?<p role="alert">{error || 'The setup link is missing. Reopen the invitation from your email. If you have set your password, sign in below.'}</p>
          :!last4?<><p>Verify your mobile number before setting your first password. We’ll send a six-digit code to your registered mobile number.</p>
            <button type="button" className={button} disabled={busy} onClick={()=>send('code')}>{busy?'Sending…':'Send SMS code'}</button>
            <p className="text-xs text-white/80">This invitation is for a new Staff profile. Other MKASH accounts will stay unchanged.</p></>
          :<form className="space-y-3" onSubmit={e=>{e.preventDefault();void send('complete');}}>
            <label className="block">SMS code sent to ••• {last4}
              <input required className={field} inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} value={code} onChange={e=>setCode(e.target.value)}/></label>
            <button type="button" className="text-xs font-semibold text-amber-300 disabled:text-white/70" disabled={busy||cooldown>0} onClick={()=>send('code')}>
              {cooldown?'Resend code in '+cooldown+'s':'Resend code'}</button>
            <SetupPassword label="New password" value={password} onChange={setPassword}/>
            <p className="text-xs text-white/80">{PASSWORD_HINT}</p>
            <SetupPassword label="Confirm password" value={confirm} onChange={setConfirm}/>
            {!prior&&consent.controls}
            <button className={button} disabled={busy||(!prior&&!consent.ready)} type="submit">{busy?'Verifying…':'Verify and set password'}</button>
          </form>}
        {!invalid && error && <p className="text-amber-200" role="alert">{error}</p>}
        {(done || invalid) && <a className={button+' block text-center'} href="/">Sign in to Staff</a>}
        {(invalid || error) && <p className="text-center text-xs text-amber-200"><CustomerCare/></p>}
      </div>
    </section>
  </main>;
}
