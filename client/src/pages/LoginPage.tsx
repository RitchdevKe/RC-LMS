import { QRCodeSVG } from 'qrcode.react';
import React, { useState, useEffect } from 'react';
import { Eye, EyeOff, KeyRound, Lock, Mail } from 'lucide-react';
import { AuthUser } from '../types';
import { apiFetch } from '../api/client';
import { getPortalMode, isUserAllowedInMode, portalTitleForMode } from '../portalMode';

export const LoginPage: React.FC<{
  onAuthenticated: (token: string, user: AuthUser) => void;
}> = ({ onAuthenticated }) => {
  const portalMode = getPortalMode();
  const [sales,setSales]=useState(false);
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  type Challenge = { challenge:string; account:string; phone:string|null; appEnabled:boolean; enrolled:boolean; expires:number; portal:AuthUser['portal'] };
  const [challenge,setChallenge] = useState<Challenge|null>(null);
  const [step,setStep] = useState<'choose'|'sms'|'app'|'scan'>('choose');
  const [secret,setSecret] = useState('');
  const [code,setCode] = useState('');
  const [cooldown,setCooldown] = useState(0);
  const [remaining,setRemaining] = useState(300);
  const startOver = () => {
    setChallenge(null); setStep('choose'); setCode(''); setSecret(''); setPassword('');
    setShowPassword(false); setError(null); setInfoMsg(null); setCooldown(0);
  };
  useEffect(() => {
    if (!challenge) return;
    const timer=window.setInterval(()=>{
      const seconds=Math.max(0,Math.ceil((challenge.expires-Date.now())/1000));
      setRemaining(seconds);
      setCooldown(n=>Math.max(0,n-1));
      if (!seconds) { startOver(); setError('This sign-in expired. Sign in again.'); }
    },1000);
    return ()=>window.clearInterval(timer);
  },[challenge]);

  const openAuthenticator = async () => {
    if (!challenge || busy) return;
    setError(null); setCode('');
    if (challenge.enrolled) { setStep('app'); return; }
    setBusy(true);
    try {
      const {setupSecret}=await apiFetch<{setupSecret:string}>('/auth/mfa/qr',{
        method:'POST',body:JSON.stringify({challenge:challenge.challenge,portal:challenge.portal})
      });
      setSecret(setupSecret); setStep('scan');
    } catch(e) { setError(e instanceof Error?e.message:'Unable to start setup.'); }
    finally { setBusy(false); }
  };

  const send = async () => {
    if (busy || !challenge) return;
    setBusy(true); setError(null); setCode('');
    try {
      await apiFetch('/auth/mfa/send',{method:'POST',body:JSON.stringify({challenge:challenge.challenge,portal:challenge.portal})});
      setSecret('');setStep('sms');setCooldown(60);
    } catch (e) { setError(e instanceof Error?e.message:'Unable to send code.'); }
    finally { setBusy(false); }
  };

  const verify = async (event:React.FormEvent) => {
    event.preventDefault();
    if (busy || !challenge) return;
    if(code.length!==6)return;
    setBusy(true);setError(null);
    try {
      const result=await apiFetch<{token:string;user:AuthUser}>('/auth/mfa/verify',{
        method:'POST',body:JSON.stringify({challenge:challenge.challenge,portal:challenge.portal,method:step==='sms'?'sms':'app',code})
      });
      if(isUserAllowedInMode(result.user.portal,portalMode))onAuthenticated(result.token,result.user);
      else setError('Please use the portal assigned to this account.');
    }catch(e){setError(e instanceof Error?e.message:'Unable to verify code.');}
    finally{setBusy(false);setCode('');}
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setInfoMsg(null);
    try {
      const res = await apiFetch<Challenge>('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ identifier, password, portal:sales?'AFFILIATE':window.location.hostname==='app.mkash.co.ke'?'ADMIN':portalMode }),
      });
      if (!isUserAllowedInMode(res.portal, portalMode)) {
        setError(`Access restricted: this URL serves the ${portalMode} Portal only.`);
        return;
      }
      setPassword(''); setShowPassword(false); setRemaining(300); setStep(res.appEnabled && res.enrolled?'app':'choose'); setChallenge({...res,expires:Date.now()+300000});
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Invalid email/phone or password');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-portal={portalMode === 'ALL' ? 'ADMIN' : portalMode} className="relative flex min-h-screen w-full flex-col items-center justify-center overflow-hidden bg-[#1A0436] px-4 py-6">
      {/* Crisp MKASH background image in natural orientation */}
      <img
        src="/images/mkash-login-bg.jpg"
        alt=""
        aria-hidden="true"
        decoding="async"
        className="pointer-events-none absolute inset-0 h-full w-full object-cover object-center"
      />

      {/* Balanced subtle scrim so centered card stays crisp over sharp photo */}
      <div className="pointer-events-none absolute inset-0 bg-[#16022E]/35" />

      {/* Compact Minimalistic Login Card Column — centered */}
      <div className="relative z-10 flex w-full max-w-[340px] flex-col items-center">
        <div className="w-full rounded-[28px] bg-gradient-to-br from-[#FE9A02] via-[#F86805] to-[#A30653] p-[2.5px] shadow-[0_24px_60px_rgba(12,1,28,0.65)]">
          <div className="w-full rounded-[25.5px] bg-[#230249]/95 px-5 py-6 text-white">
            {/* Top Transparent White-Text MKASH Logo */}
            <div className="mx-auto flex h-16 w-56 items-center justify-center rounded-2xl bg-[#16022E]/75 px-3.5 py-2 shadow-xl ring-2 ring-[#FE9A02]/60">
              <img
                src="/images/mkash-logo.png"
                alt="MKASH Logo"
                fetchPriority="high"
                className="h-full w-full object-contain"
              />
            </div>

            {/* App Name */}
            <h1 className="mt-3 text-center font-display text-xl font-extrabold tracking-tight text-white">
              {portalTitleForMode(portalMode)}
            </h1>

            {/* Inner Welcome Banner Card */}
            <div className="mt-3 rounded-2xl border border-white/12 bg-gradient-to-r from-[#3D0478] via-[#7A039E] to-[#A30653] px-4 py-3 text-center shadow-inner">
              <div className="font-display text-lg font-extrabold text-white">{step==='app'?'Two-step verification':challenge?'Verify your sign-in':'Welcome Back'}</div>
              <p className="mt-0.5 text-[11px] font-medium text-white/85">
                {step==='app'?'Enter the 6-digit code from your authenticator app.':challenge ? 'Step 2 of 2 · '+Math.floor(remaining/60)+':'+String(remaining%60).padStart(2,'0')+' left' : portalMode === 'ALL'
                  ? 'Sign in to your account'
                  : `Sign in to your ${portalMode} account`}
              </p>
            </div>

            {error && step!=='scan' && (
              <div role="alert" className="mt-4 rounded-xl border border-[#F86805]/50 bg-[#A30653]/30 px-3 py-2 text-center text-xs text-white">
                {error}
              </div>
            )}
            {infoMsg && (
              <div className="mt-4 rounded-xl border border-[#FE9A02]/50 bg-[#310264]/70 px-3 py-2 text-center text-xs text-[#FE9A02]">
                {infoMsg}
              </div>
            )}

            {/* Form */}
            {challenge ? (
              <section className="mt-4 space-y-3 text-sm">
                {step==='choose' ? <>
                  <p>{challenge.appEnabled?'Choose how to verify your identity.':'Verify your sign-in with a six-digit SMS code.'}</p>
                  <button type="button" disabled={busy||!challenge.phone} onClick={()=>cooldown?setStep('sms'):send()}
                    className="w-full rounded-xl border border-white/30 bg-white/10 p-3 text-left disabled:opacity-60">
                    <strong className="block">SMS code</strong>
                    {challenge.phone ? 'Send to '+challenge.phone+(cooldown?' · enter sent code':'') : 'Contact support to register a mobile number.'}
                  </button>
                  {challenge.appEnabled && <button type="button" disabled={busy} onClick={openAuthenticator}
                    className="w-full rounded-xl border border-white/30 bg-white/10 p-3 text-left disabled:opacity-60">
                    <strong className="block">Google Authenticator</strong>
                    {challenge.enrolled?'Use your six-digit app code.':<span className="inline-block pt-1 text-sm font-medium text-teal-200 underline underline-offset-4">Activate Authenticator here</span>}
                  </button>}
                  {busy && <p role="status">Please wait…</p>}
                </> : (
                  <form onSubmit={verify} className="space-y-3">
                    {step==='scan' && <>
                      <h2 className="font-bold text-center">Set up Google Authenticator</h2>
                      <p>In Google Authenticator, tap + and scan this QR code.</p>
                      <div className="mx-auto w-fit rounded-lg bg-white p-2">
                        <QRCodeSVG size={194} title="Google Authenticator setup QR code" marginSize={4} value={'otpauth://totp/MKASH:'+encodeURIComponent(challenge.account)+'?secret='+secret+'&issuer=MKASH&algorithm=SHA1&digits=6&period=30'} />
                      </div>
                    </>}
                    {step==='scan' && <>
                      <label className="block text-xs font-bold uppercase tracking-wider">6-digit Authenticator code
                        <input required inputMode="numeric" autoComplete="one-time-code" aria-label="Authenticator code" placeholder="000000"
                          className="mt-2 w-full rounded-xl bg-[#ebf4ff] px-4 py-3 text-center text-xl tracking-[0.25em] text-[#132a47]"
                          value={code} onChange={e=>setCode(e.target.value.replace(/[^0-9]/g,'').slice(0,6))}/>
                      </label>
                      {error&&<p role="alert" className="text-orange-200">{error}</p>}
                      <button type="submit" disabled={busy||code.length!==6}
                        className="w-full rounded-xl bg-[#29d6ae] py-3 font-bold text-[#102443] disabled:opacity-60">{busy?'Verifying…':'Link and sign in'}</button>
                      <details><summary className="cursor-pointer py-1">Show setup key</summary>
                        <code className="block select-all break-all rounded-lg bg-black/30 p-2">{secret}</code>
                      </details>
                      <p className="text-xs text-orange-100">Keep the QR code and setup key private.</p>
                    </>}
                    {(step==='sms'||step==='app') && <>
                    {step==='sms' && <p role="status">Enter the SMS code sent to {challenge.phone}.</p>}
                    <label className="block text-xs font-bold uppercase tracking-wider text-white/90">6-digit code
                      <span className="relative mt-2 block">
                      <KeyRound aria-hidden="true" size={18} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#537598]"/>
                    <input key={step} autoFocus required inputMode="numeric" autoComplete="one-time-code" aria-label="Six-digit code"
                      className="w-full rounded-xl border border-white/30 bg-[#ebf4ff] text-[#132a47] px-9 py-3 text-center text-xl tracking-[0.25em] focus:ring-2 focus:ring-teal-300"
                      value={code} onChange={e=>setCode(e.target.value.replace(/[^0-9]/g,'').slice(0,6))}/>
                      </span>
                    </label>
                    <button type="submit" disabled={busy||code.length!==6} className="w-full rounded-xl bg-[#29d6ae] py-3 font-bold text-[#230249] disabled:opacity-60">
                      {busy?'Please wait…':step==='app'?'Verify':'Verify and sign in'}
                    </button>
                    {step==='sms' && <button type="button" disabled={busy||cooldown>0} onClick={()=>send()} className="min-h-11 w-full font-bold text-orange-200 disabled:opacity-60">
                      {cooldown?'Resend in '+cooldown+'s':'Resend SMS'}</button>}
                    </>}
                    {step==='app' && challenge.phone && <button type="button" disabled={busy} className="min-h-11 w-full font-semibold text-teal-200" onClick={()=>{setError(null);setCode('');if(cooldown)setStep('sms');else void send()}}>Use SMS instead</button>}
                    {step==='sms' && challenge.appEnabled && challenge.enrolled && <button type="button" disabled={busy} className="min-h-11 w-full underline" onClick={openAuthenticator}>Use Google Authenticator</button>}
                    {challenge.appEnabled && !challenge.enrolled && <button type="button" disabled={busy} className="min-h-11 w-full underline" onClick={()=>{setStep('choose');setCode('');setSecret('');setError(null);}}>Choose another method</button>}
                  </form>
                )}
                <button type="button" disabled={busy} onClick={()=>{startOver();setIdentifier('')}} className="min-h-11 w-full text-white/80 underline">{challenge.enrolled?'Use a different account':'Back to sign in'}</button>
              </section>
            ) : <form onSubmit={handleLogin} autoComplete="off" className="mt-5 space-y-4">
              {portalMode==='ALL'&&<div className="flex rounded-xl bg-black/20 p-1 text-sm">{['Main','Sales portal'].map((name,i)=><button type="button" key={name} aria-pressed={sales===!!i} className={'min-h-10 flex-1 rounded-lg '+(sales===!!i?'bg-white text-[#230249] font-bold':'text-white')} disabled={busy} onClick={()=>{setSales(!!i);setPassword('');setError(null)}}>{name}</button>)}</div>}
              <div>
                <label className="mb-1.5 block text-[11px] font-bold uppercase tracking-wider text-white/90">
                  Email or Phone Number
                </label>
                <div className="relative">
                  <Mail className="pointer-events-none absolute left-3.5 top-3.5 h-4 w-4 text-white/60" />
                  <input
                    type="text" aria-label="Email or phone number" autoCapitalize="none" spellCheck={false}
                    required
                    value={identifier}
                    onChange={(e) => setIdentifier(e.target.value)}
                    placeholder="Enter email or phone"
                    autoComplete="username"
                    className="w-full rounded-xl border border-white/20 bg-white/8 py-3 pl-10 pr-3.5 text-sm text-white placeholder-white/45 focus:border-[#FE9A02] focus:bg-white/12 focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label className="text-[11px] font-bold uppercase tracking-wider text-white/90">
                    Password
                  </label>
                  <button
                    type="button"
                    onClick={() =>
                      setInfoMsg('Contact your administrator or MKASH Support for account recovery. Never share a login code.')
                    }
                    className="text-xs font-semibold text-[#FE9A02] hover:underline"
                  >
                    Forgot?
                  </button>
                </div>
                <div className="relative">
                  <Lock className="pointer-events-none absolute left-3.5 top-3.5 h-4 w-4 text-white/60" />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter your password"
                    autoComplete="current-password"
                    className="w-full rounded-xl border border-white/20 bg-white/8 py-3 pl-10 pr-10 text-sm text-white placeholder-white/45 focus:border-[#FE9A02] focus:bg-white/12 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-3 top-3 rounded-md p-0.5 text-white/60 hover:text-white"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={busy}
                className="mt-1 w-full rounded-xl bg-gradient-to-r from-[#9403AC] via-[#A30653] to-[#F86805] py-3 text-sm font-bold text-white shadow-lg transition hover:brightness-110 disabled:opacity-60"
              >
                {busy ? 'Signing In...' : 'Sign In'}
              </button>
            </form>}

            {/* Clean Production Help Text */}
            <div className="mt-5 text-center text-xs text-white/80">
              Need access?{' '}
              <span className="font-semibold text-[#FE9A02]">Contact your MKASH Administrator.</span>
            </div>
          </div>
        </div>

        {/* Footer Outside Card */}
        <footer className="mt-5 text-center text-xs text-white/85 drop-shadow">
          &copy; 2026 MKASH. Serving the Underserved. All rights reserved.
        </footer>
      </div>
    </div>
  );
};
