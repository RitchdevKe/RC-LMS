import { QRCodeSVG } from 'qrcode.react';
import React, { useState, useEffect } from 'react';
import { Eye, EyeOff, Lock, Mail } from 'lucide-react';
import { AuthUser } from '../types';
import { apiFetch } from '../api/client';
import { getPortalMode, isUserAllowedInMode, portalTitleForMode } from '../portalMode';

export const LoginPage: React.FC<{
  onAuthenticated: (token: string, user: AuthUser) => void;
}> = ({ onAuthenticated }) => {
  const portalMode = getPortalMode();
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  type Challenge = { challenge:string; account:string; phone:string|null; enrolled:boolean; expires:number; portal:AuthUser['portal'] };
  const [challenge,setChallenge] = useState<Challenge|null>(null);
  const [step,setStep] = useState<'choose'|'sms'|'app'|'setup'|'scan'>('choose');
  const [secret,setSecret] = useState('');
  const [code,setCode] = useState('');
  const [settingUp,setSettingUp] = useState(false);
  const [cooldown,setCooldown] = useState(0);
  const [remaining,setRemaining] = useState(300);
  const startOver = () => {
    setChallenge(null); setStep('choose'); setCode(''); setSecret(''); setPassword('');
    setShowPassword(false); setError(null); setInfoMsg(null); setSettingUp(false); setCooldown(0);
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

  const send = async (setup:boolean) => {
    if (busy || !challenge) return;
    setBusy(true); setError(null); setCode('');
    try {
      await apiFetch('/auth/mfa/send',{method:'POST',body:JSON.stringify({challenge:challenge.challenge,setup,portal:challenge.portal})});
      if(!setup)setSecret(''); setSettingUp(setup); setStep('sms'); setCooldown(60);
    } catch (e) { setError(e instanceof Error?e.message:'Unable to send code.'); }
    finally { setBusy(false); }
  };

  const verify = async (event:React.FormEvent) => {
    event.preventDefault();
    if (busy || !challenge || code.length!==6) return;
    setBusy(true); setError(null);
    try {
      const result=await apiFetch<{setupSecret:string}|{token:string;user:AuthUser}>('/auth/mfa/verify',{
        method:'POST',body:JSON.stringify({challenge:challenge.challenge,portal:challenge.portal,method:step==='sms'?'sms':'app',code})
      });
      if ('setupSecret' in result) { setSecret(result.setupSecret); setStep('setup'); }
      else if (isUserAllowedInMode(result.user.portal,portalMode)) onAuthenticated(result.token,result.user);
      else setError('Please use the portal assigned to this account.');
    } catch (e) {setError(e instanceof Error?e.message:'Unable to verify code.');}
    finally {setBusy(false);setCode('');}
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setInfoMsg(null);
    try {
      const res = await apiFetch<Challenge>('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ identifier, password, portal:window.location.hostname==='app.mkash.co.ke'?'ADMIN':portalMode }),
      });
      if (!isUserAllowedInMode(res.portal, portalMode)) {
        setError(`Access restricted: this URL serves the ${portalMode} Portal only.`);
        return;
      }
      setPassword(''); setShowPassword(false); setRemaining(300); setChallenge({...res,expires:Date.now()+300000});
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Invalid email/phone or password');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative flex min-h-screen w-full flex-col items-center justify-center overflow-hidden bg-[#1A0436] px-4 py-6">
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
              <div className="font-display text-lg font-extrabold text-white">{challenge?'Verify your sign-in':'Welcome Back'}</div>
              <p className="mt-0.5 text-[11px] font-medium text-white/85">
                {challenge ? 'Step 2 of 2 · '+Math.floor(remaining/60)+':'+String(remaining%60).padStart(2,'0')+' left' : portalMode === 'ALL'
                  ? 'Sign in to your account'
                  : `Sign in to your ${portalMode} account`}
              </p>
            </div>

            {error && (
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
                  <p>Choose how to verify your identity.</p>
                  <button type="button" disabled={busy||!challenge.phone||(settingUp&&cooldown>0)} onClick={()=>cooldown?setStep('sms'):send(false)}
                    className="w-full rounded-xl border border-white/30 bg-white/10 p-3 text-left disabled:opacity-60">
                    <strong className="block">SMS code</strong>
                    {challenge.phone ? 'Send to '+challenge.phone+(cooldown?(settingUp?' · wait '+cooldown+'s':' · enter sent code'):'') : 'Contact support to register a mobile number.'}
                  </button>
                  <button type="button" disabled={busy||(!challenge.enrolled&&!challenge.phone)} onClick={openAuthenticator}
                    className="w-full rounded-xl border border-white/30 bg-white/10 p-3 text-left disabled:opacity-60">
                    <strong className="block">Google Authenticator</strong>
                    {challenge.enrolled?'Use your six-digit app code.':'Scan a QR code to set up. Confirm once by SMS.'}
                  </button>
                  {busy && <p role="status">Please wait…</p>}
                </> : (
                  <form onSubmit={step==='scan'?e=>e.preventDefault():verify} className="space-y-3">
                    {step==='scan' && <>
                      <h2 className="font-bold text-center">Set up Google Authenticator</h2>
                      <p>In Google Authenticator, tap + and scan this QR code or enter the setup key on this phone. Choose time based.</p>
                      <div className="mx-auto w-fit rounded-lg bg-white p-2">
                        <QRCodeSVG size={194} title="Google Authenticator setup QR code" marginSize={4} value={'otpauth://totp/MKASH:'+encodeURIComponent(challenge.account)+'?secret='+secret+'&issuer=MKASH&algorithm=SHA1&digits=6&period=30'} />
                      </div>
                      <details><summary className="cursor-pointer py-2">Show setup key</summary>
                        <code className="block select-all break-all rounded-lg bg-black/30 p-2">{secret}</code>
                      </details>
                      <p className="text-xs text-orange-200">Keep the QR code and setup key private.</p>
                      <p>After scanning, confirm your phone once to activate this device. Future app sign-ins work without SMS.</p>
                      <button type="button" disabled={busy||(!settingUp&&cooldown>0)}
                        className="w-full rounded-xl bg-[#FE9A02] py-3 font-bold text-[#230249] disabled:opacity-60"
                        onClick={()=>settingUp&&cooldown?setStep('sms'):send(true)}>
                        {busy?'Sending…':cooldown?(settingUp?'Enter sent code':'Wait '+cooldown+'s to send'):'Send setup SMS to '+challenge.phone}
                      </button>
                    </>}
                    {step!=='scan' && <>
                    <p role="status">{step==='sms'?'Enter the SMS code sent to '+challenge.phone+(settingUp?' to link Google Authenticator.':'.'):'Enter the current code from Google Authenticator.'}</p>
                    <input key={step} autoFocus required inputMode="numeric" autoComplete="one-time-code" aria-label="Six-digit code"
                      className="w-full rounded-xl border border-white/30 bg-white/10 px-2 py-3 text-center text-xl tracking-[0.25em]"
                      value={code} onChange={e=>setCode(e.target.value.replace(/[^0-9]/g,'').slice(0,6))}/>
                    <button type="submit" disabled={busy||code.length!==6} className="w-full rounded-xl bg-[#FE9A02] py-3 font-bold text-[#230249] disabled:opacity-60">
                      {busy?'Please wait…':step==='sms'&&settingUp?'Continue setup':step==='setup'?'Link and sign in':'Verify and sign in'}
                    </button>
                    {step==='sms' && <button type="button" disabled={busy||cooldown>0} onClick={()=>send(settingUp)} className="min-h-11 w-full font-bold text-orange-200 disabled:opacity-60">
                      {cooldown?'Resend in '+cooldown+'s':'Resend SMS'}</button>}
                    </>}
                    {step==='sms' && settingUp && secret && <button type="button" disabled={busy} className="min-h-11 w-full underline" onClick={()=>{setStep('scan');setCode('');}}>Show QR code again</button>}
                    {step!=='setup' && <button type="button" disabled={busy} className="min-h-11 w-full underline" onClick={()=>{setStep('choose');setCode('');setError(null);}}>Choose another method</button>}
                  </form>
                )}
                <button type="button" disabled={busy} onClick={startOver} className="min-h-11 w-full text-white/80 underline">Back to sign in</button>
              </section>
            ) : <form onSubmit={handleLogin} autoComplete="off" className="mt-5 space-y-4">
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
