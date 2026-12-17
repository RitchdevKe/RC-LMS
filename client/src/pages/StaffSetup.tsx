import React, { useState } from 'react';

export function StaffSetup({token}:{token:string}) {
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
        headers:{'Content-Type':'application/json'},body:JSON.stringify(step==='code'?{token}:{token,code,password,confirm})});
      if(response.status===410||response.status===404){setInvalid(true);return;}
      const data=await response.json();
      if(!response.ok){setError(data.error||'Please try again.');return;}
      if(step==='code'){setLast4(data.last4);setCode('');setCooldown(60);}
      else {setDone(true);setCode('');setPassword('');setConfirm('');}
    } catch {setError('Could not connect. Check your connection and try again.');}
    finally {setBusy(false);}
  }

  const field='mt-1 block w-full min-w-0 rounded-xl bg-[#e8f0fe] px-3 py-3 text-base text-[#132a47]';
  const button='w-full rounded-xl bg-gradient-to-r from-[#9604a4] to-[#e75010] px-3 py-3 font-bold text-white disabled:opacity-60';
  return <main className="flex min-h-screen items-center justify-center bg-[#230249] px-4 py-6 text-white"
    style={{backgroundImage:'linear-gradient(#17002977,#17002988),url(/images/mkash-login-bg.jpg)',backgroundSize:'cover',backgroundPosition:'center'}}>
    <section className="w-full max-w-[360px] rounded-[28px] bg-gradient-to-br from-[#ffad00] to-[#af0070] p-[3px] shadow-2xl">
      <div className="space-y-4 rounded-[25px] bg-[#2c083f] p-5 text-sm">
        <img alt="MKASH" src="/images/mkash-logo.png" className="mx-auto h-12 w-48 object-contain"/>
        <h1 className="text-center text-xl font-extrabold">{done?'Password set':invalid?'Open your invitation':'Set up Staff access'}</h1>
        {done?<p role="status">Your email and mobile are verified. Your new Staff profile is pending HR approval. Your existing sign-ins are unchanged.</p>
          :invalid?<p role="alert">Please open the original link in your invitation. If it has expired or has already been used, contact HR.</p>
          :!last4?<><p>Verify your mobile number before setting your first password. We’ll send a six-digit code to the number registered by HR.</p>
            <button type="button" className={button} disabled={busy} onClick={()=>send('code')}>{busy?'Sending…':'Send SMS code'}</button>
            <p className="text-xs text-white/80">This invitation is for a new Staff profile. Other MKASH accounts will stay unchanged.</p></>
          :<form className="space-y-3" onSubmit={e=>{e.preventDefault();void send('complete');}}>
            <label className="block">SMS code sent to ••• {last4}
              <input required className={field} inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} value={code} onChange={e=>setCode(e.target.value)}/></label>
            <button type="button" className="text-xs font-semibold text-amber-300 disabled:text-white/70" disabled={busy||cooldown>0} onClick={()=>send('code')}>
              {cooldown?'Resend code in '+cooldown+'s':'Resend code'}</button>
            <label className="block">New password
              <input className={field} type="password" required minLength={12} maxLength={128} autoComplete="new-password" value={password} onChange={e=>setPassword(e.target.value)}/></label>
            <p className="text-xs text-white/80">Use 12 to 128 characters with at least five different characters.</p>
            <label className="block">Confirm password
              <input className={field} type="password" required minLength={12} maxLength={128} autoComplete="new-password" value={confirm} onChange={e=>setConfirm(e.target.value)}/></label>
            <button className={button} disabled={busy} type="submit">{busy?'Verifying…':'Verify and set password'}</button>
          </form>}
        {error && <p className="text-amber-200" role="alert">{error}</p>}
      </div>
    </section>
  </main>;
}
