import { PASSWORD_HINT, PASSWORD_INPUT } from '../utils/password';
import { CustomerCare } from '../components/common/CustomerCare';
import { QRCodeSVG } from 'qrcode.react';
import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Eye, EyeOff, Lock, Mail, QrCode } from 'lucide-react';
import { AuthUser } from '../types';
import { apiFetch } from '../api/client';
import { getPortalMode, isUserAllowedInMode, portalTitleForMode } from '../portalMode';
import { PasswordRecovery } from './PasswordRecovery';
import { RegisterPage } from './RegisterPage';
import './LoginPage.css';

type Method = 'sms' | 'app' | 'email';
type Challenge = {
  challenge: string;
  passwordRequired?: boolean;
  firstPassword?: boolean;
  account: string;
  phone: string | null;
  appEnabled: boolean;
  enrolled: boolean;
  expires: number;
  portal: AuthUser['portal'];
};

const portalNames = { ALL: 'Main', CLIENT: 'SME', SME: 'Payroll', EMPLOYEE: 'Staff' };
const post = <T,>(path: string, data: object) =>
  apiFetch<T>('/auth/' + path, { method: 'POST', body: JSON.stringify(data) });
const reference = (c: Challenge) => ({ challenge: c.challenge, portal: c.portal });

export const LoginPage: React.FC<{
  onAuthenticated: (token: string, user: AuthUser) => void;
}> = ({ onAuthenticated }) => {
  const portalMode = getPortalMode();
  // Companies can register themselves on the SME and Payroll sites only.
  const canRegister = portalMode === 'SME' || portalMode === 'CLIENT';
  const [registering, setRegistering] = useState(() => canRegister && window.location.pathname === '/register');
  const resetLink = location.pathname === '/' ? new URLSearchParams(location.search).get('reset') : null;
  const [sales, setSales] = useState(portalMode === 'ALL' && (resetLink === 'sales' || resetLink === 'request-sales'));
  const [rescan,setRescan]=useState<'choose'|'email'|'sms'|null>(null);
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState(() => sessionStorage.getItem('mkash:sign-out') ?? '');
  const [help, setHelp] = useState(resetLink === 'code' || resetLink === 'request' || sales);
  const [busy, setBusy] = useState(false);
  const [emailEnabled,setEmailEnabled] = useState(false);
  const [appEnabled, setAppEnabled] = useState(false);
  const [method, setMethod] = useState<Method>('sms');
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [enteringCode, setEnteringCode] = useState(false);
  const [changing,setChanging] = useState(false);
  const [nextPassword,setNextPassword] = useState('');
  const [repeat,setRepeat] = useState('');
  const [showNext,setShowNext] = useState(false);
  const [showRepeat,setShowRepeat] = useState(false);
  const [secret, setSecret] = useState('');
  const [code, setCode] = useState('');
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(Date.now);
  const codeField = useRef<HTMLInputElement>(null);
  const cooldown = Math.max(0, Math.ceil((retryAt - now) / 1000));
  const account = sales ? 'Sales' : portalNames[portalMode];
  const verifying = enteringCode && challenge;

  useEffect(() => {
    let active = true;
    apiFetch<{ app: boolean; email:boolean }>('/auth/mfa/methods')
      .then(m => { if (active) { setAppEnabled(m.app === true); setEmailEnabled(m.email===true); } })
      .catch(() => { /* Keep SMS available when the capabilities request fails. */ });
    return () => { active = false; };
  }, []);

  const reset = () => {
    setRescan(null);
    setChallenge(null);
    setChanging(false);
    setNextPassword('');
    setRepeat('');
    setShowNext(false);
    setShowRepeat(false);
    setEnteringCode(false);
    setSecret('');
    setCode('');
    setError('');
    setHelp(false);
    setRetryAt(0);
  };

  useEffect(() => {
    if (!challenge) return;
    const tick = () => {
      const time = Date.now();
      setNow(time);
      if (time >= challenge.expires) {
        reset();
        setError('This sign-in expired. Please sign in again.');
      }
    };
    const timer = window.setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [challenge]);

  const sendOtp = async (c: Challenge) => {
    if (method==='sms' && !c.phone) throw new Error('Contact your administrator to register a mobile number.');
    await post('mfa/send', { ...reference(c), method });
    setNow(Date.now());
    setRetryAt(Date.now() + 60000);
  };

  const handleLogin = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setHelp(false);
    setShowPassword(false);
    const started = Date.now();
    try {
      const c = await post<Challenge>('login', {
        identifier: identifier.trim(), password,
        portal: sales ? 'AFFILIATE' : window.location.hostname === 'app.mkash.co.ke' ? 'ADMIN' : portalMode,
      });
      if (!isUserAllowedInMode(c.portal, portalMode)) throw new Error('Please use the portal assigned to this account.');
      if(c.firstPassword && method!=='sms') {
        setMethod('sms');
        throw new Error('Your first SME sign-in requires SMS verification. Choose Continue to send the code to your registered phone.');
      }
      setPassword('');
      if (method === 'app') {
        if (!c.appEnabled) {
          setAppEnabled(false);
          setMethod('sms');
          throw new Error('Authenticator is paused. Please choose SMS.');
        }
        if (!c.enrolled) {
          const { setupSecret } = await post<{setupSecret: string}>('mfa/qr', reference(c));
          setSecret(setupSecret);
        }
      } else {
        await sendOtp(c);
      }
      setChallenge({ ...c, expires: started + 300000 });
      setEnteringCode(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to sign in. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const resend = async () => {
    if (!challenge || busy || cooldown || method === 'app') return;
    setBusy(true);
    setError('');
    setCode('');
    try {
      await sendOtp(challenge);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to send code.');
    } finally {
      setBusy(false);
      codeField.current?.focus();
    }
  };

  const sendReplacement = async (via:'email'|'sms') => {
    if(!challenge || busy || cooldown) return;
    setBusy(true);setError('');setCode('');
    try {
      await post('mfa/send',{...reference(challenge),method:via,rescan:true});
      setNow(Date.now());setRetryAt(Date.now()+60000);setRescan(via);
    } catch(e) {
      setError(e instanceof Error?e.message:'Unable to send a replacement code.');
    } finally {setBusy(false);}
  };

  const verify = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !challenge || code.length !== 6) return;
    setBusy(true);
    setError('');
    try {
      if (rescan) {
        if(rescan==='choose')return;
        const replacement=await post<{challenge:string;setupSecret:string}>('mfa/verify',{
          ...reference(challenge),method:rescan,code,rescan:true
        });
        setChallenge({...challenge,challenge:replacement.challenge,expires:Date.now()+300000});
        setSecret(replacement.setupSecret);setRescan(null);setRetryAt(0);
        return;
      }
      const result = await post<{token: string; user: AuthUser} | {challenge:string;passwordRequired:true}>('mfa/verify', {
        ...reference(challenge), method, code,
      });
      if ('challenge' in result) {
        setSecret('');
        setChallenge({...challenge,challenge:result.challenge,expires:Date.now()+300000});
        setChanging(true);
        return;
      }
      if (isUserAllowedInMode(result.user.portal, portalMode)) onAuthenticated(result.token, result.user);
      else setError('Please use the portal assigned to this account.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to verify code.');
      codeField.current?.focus();
    } finally {
      setBusy(false);
      setCode('');
    }
  };

  const changePassword = async (event:React.FormEvent) => {
    event.preventDefault();
    if (!challenge || !changing || busy) return;
    if (nextPassword!==repeat) return setError('The passwords do not match.');
    setBusy(true);
    setError('');
    try {
      const result=await post<{token:string;user:AuthUser}>('mfa/password',{
        ...reference(challenge),newPassword:nextPassword
      });
      if (isUserAllowedInMode(result.user.portal,portalMode)) onAuthenticated(result.token,result.user);
      else setError('Please use the portal assigned to this account.');
    } catch(e) {
      setError(e instanceof Error?e.message:'Unable to set password.');
    } finally { setBusy(false); }
  };

  if (registering && canRegister) return <RegisterPage portal={portalMode as 'SME' | 'CLIENT'} onBack={() => {
    if (window.location.pathname === '/register') window.history.replaceState(null, '', '/');
    setRegistering(false);
  }} />;

  return (
    <div data-portal={portalMode === 'ALL' ? 'ADMIN' : portalMode} className="relative flex min-h-screen w-full flex-col items-center justify-center overflow-hidden bg-[#051544] px-4 py-6">
      {/* Crisp MKASH background image in natural orientation */}
      <img
        src="/images/mkash-login-bg-blue.jpg"
        alt=""
        aria-hidden="true"
        decoding="async"
        className="pointer-events-none absolute inset-0 h-full w-full object-cover object-center"
      />

      {/* Balanced subtle scrim so centered card stays crisp over sharp photo */}
      <div className="pointer-events-none absolute inset-0 bg-[#0A1738]/35" />

      {/* Compact Minimalistic Login Card Column — centered */}
      <div className="relative z-10 flex w-full max-w-[340px] flex-col items-center">
        <div className="mk-login-card w-full rounded-[28px] bg-gradient-to-br from-[#126430] via-[#126430] to-[#0149C5] p-[2.5px] shadow-[0_24px_60px_rgba(5,14,38,0.65)]">
          <div className="w-full rounded-[25.5px] bg-[#0E1F4D]/95 px-5 pt-5 pb-4 text-white">
            {/* Top Transparent White-Text MKASH Logo */}
            <div className="mx-auto flex h-16 w-56 max-w-full items-center justify-center rounded-2xl px-3.5 py-2 ring-2 ring-[#7BE495]/60">
              <img
                src="/images/mkash-logo.png"
                alt="MKASH Logo"
                fetchPriority="high"
                className="h-full w-full object-contain"
              />
            </div>

            {/* App Name */}
            <h1 className="mt-2 text-center font-display text-xl font-extrabold tracking-tight text-white">
              {portalTitleForMode(portalMode)}
            </h1>

            {/* Inner Welcome Banner Card */}
            <div className="mt-2 rounded-2xl border border-white/12 bg-gradient-to-r from-[#022082] via-[#0F3EC2] to-[#0149C5] px-4 py-3 text-center shadow-inner">
              <div className="font-display text-lg font-extrabold text-white">{help?'Reset password':rescan||secret&&verifying&&verifying.enrolled?'Replace Authenticator':changing?'Set your private password':verifying?'Verify your sign-in':'Welcome Back'}</div>
              <p className="mt-0.5 text-[11px] font-medium text-white/85">
                {help || rescan || secret&&verifying&&verifying.enrolled ? account+' portal' : changing ? 'Code verified. One last step.' : verifying ? (verifying.passwordRequired?'Step 2 of 3 · ':'Step 2 of 2 · ') + account + ' portal' : portalMode === 'ALL'
                  ? 'Sign in to your account'
                  : `Sign in to your ${portalMode} account`}
              </p>
            </div>

            {help ? (
              <PasswordRecovery resume={resetLink==='code'||resetLink==='sales'} initial={identifier} portal={sales ? 'AFFILIATE' : portalMode==='ALL' ? 'ADMIN' : portalMode}
                onBack={email=>{if(resetLink) history.replaceState(null,'','/'); reset(); setIdentifier(email);}} />
            ) : changing ? (
              <form key="new-password" onSubmit={changePassword} className="mt-5 space-y-4 text-sm">
                <p>{PASSWORD_HINT} Choose a new password you only use for MKASH.</p>
                <div>
                  <label htmlFor="new-password" className="block font-semibold">New password</label>
                  <div className="relative mt-1">
                    <input id="new-password" type={showNext ? 'text' : 'password'} {...PASSWORD_INPUT} required autoFocus autoComplete="new-password"
                      className="w-full rounded-xl bg-[#e8f0fe] p-3 pr-11 text-base text-[#132a47]" value={nextPassword} readOnly={busy}
                      onChange={e=>setNextPassword(e.target.value)}/>
                    <button type="button" onClick={()=>setShowNext(v=>!v)} aria-controls="new-password"
                      aria-label={showNext ? 'Hide new password' : 'Show new password'} aria-pressed={showNext}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-slate-500 hover:text-[#162E6E]">
                      {showNext ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>
                <div>
                  <label htmlFor="confirm-password" className="block font-semibold">Confirm new password</label>
                  <div className="relative mt-1">
                    <input id="confirm-password" type={showRepeat ? 'text' : 'password'} {...PASSWORD_INPUT} required autoComplete="new-password"
                      className="w-full rounded-xl bg-[#e8f0fe] p-3 pr-11 text-base text-[#132a47]" value={repeat} readOnly={busy}
                      onChange={e=>setRepeat(e.target.value)}/>
                    <button type="button" onClick={()=>setShowRepeat(v=>!v)} aria-controls="confirm-password"
                      aria-label={showRepeat ? 'Hide confirmation password' : 'Show confirmation password'} aria-pressed={showRepeat}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-slate-500 hover:text-[#162E6E]">
                      {showRepeat ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>
                {error && <p className="mk-error" role="alert">{error}</p>}
                <button type="submit" disabled={busy} className="w-full rounded-xl bg-gradient-to-r from-[#0149C5] via-[#0149C5] to-[#126430] py-3 font-bold text-white">
                  {busy?'Saving...':'Save password and sign in'}
                </button>
                <button type="button" disabled={busy} className="min-h-11 font-semibold text-[#7BE495]" onClick={reset}>Cancel and start over</button>
              </form>
            ) : verifying && rescan==='choose' ? (
              <div className="mt-5 space-y-3 text-sm">
                <p>Verify your identity to get a new QR code. Your current Authenticator will work until you confirm the new one.</p>
                {emailEnabled&&verifying.account.includes('@')&&<button type="button" disabled={busy}
                  className="w-full break-all rounded-xl bg-white/10 p-3 font-semibold disabled:opacity-60"
                  onClick={()=>sendReplacement('email')}>Email code to {verifying.account.replace(/^(.).*@/,'$1•••@')}</button>}
                {verifying.phone&&<button type="button" disabled={busy}
                  className="w-full rounded-xl bg-white/10 p-3 font-semibold disabled:opacity-60"
                  onClick={()=>sendReplacement('sms')}>Text code to {verifying.phone}</button>}
                {error&&<p role="alert" className="mk-error">{error}</p>}
                <button type="button" className="min-h-11 font-semibold text-[#7BE495]" disabled={busy}
                  onClick={()=>{setRescan(null);setError('');}}>Back to Authenticator</button>
              </div>
            ) : verifying ? (
              <form key={rescan||secret&&'scan'||'verify'} onSubmit={verify} className="mt-5 space-y-4 text-sm">
                {secret && (
                  <div className="mk-setup">
                    <strong>{verifying.enrolled?'Scan with your new device':'Set up Google Authenticator'}</strong>
                    {verifying.enrolled && <p>Confirm the new code below to disconnect the previous Authenticator.</p>}
                    <p>Tap + in the app and scan this QR code. Keep the QR code and setup key private.</p>
                    <QRCodeSVG size={192} title="Google Authenticator setup QR code" marginSize={4}
                      value={'otpauth://totp/MKASH:' + encodeURIComponent(account+' '+verifying.account) + '?secret=' + secret + '&issuer=MKASH&algorithm=SHA1&digits=6&period=30'} />
                    <details><summary>Show setup key</summary><code>{secret}</code></details>
                  </div>
                )}
                <label className="block font-semibold" htmlFor="login-code">
                  {rescan ? 'Enter the 6-digit replacement code sent to '+(rescan==='email'?verifying.account.replace(/^(.).*@/,'$1•••@'):verifying.phone) : method !== 'app' ? 'Enter the 6-digit code sent to ' + (method==='email' ? verifying.account.replace(/^(.).*@/,'$1•••@') : verifying.phone) : 'Enter the 6-digit code from Google Authenticator'}
                </label>
                <input id="login-code" className="w-full rounded-xl bg-[#e8f0fe] px-3 py-3 text-center text-xl tracking-[0.25em] text-[#132a47] focus:outline-2 focus:outline-[#7BE495]" ref={codeField} autoFocus required
                  inputMode="numeric" autoComplete="one-time-code" aria-label="Six-digit code"
                  aria-invalid={!!error} readOnly={busy} value={code}
                  onChange={e => setCode(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))} />
                {error && <p className="mk-error" role="alert">{error}</p>}
                <button className="w-full rounded-xl bg-gradient-to-r from-[#0149C5] via-[#0149C5] to-[#126430] py-3 text-sm font-bold text-white shadow-lg transition hover:brightness-110 disabled:opacity-60" disabled={busy || code.length !== 6} type="submit">
                  {busy ? 'Please wait…' : rescan ? 'Verify and show QR code' : secret && verifying.enrolled ? 'Replace and sign in' : verifying.passwordRequired ? 'Verify and continue' : secret ? 'Link and sign in' : 'Verify and sign in'}
                </button>
                <div className="flex flex-wrap items-center justify-between gap-x-2">
                  <button type="button" className="inline-flex min-h-11 items-center gap-1 font-semibold text-[#7BE495] disabled:text-white/65" disabled={busy} onClick={() => {
                    setError(''); setCode(''); setEnteringCode(false);
                    if (method === 'app') reset();
                  }}><ArrowLeft size={16} aria-hidden="true" />Back</button>
                  {method==='app' && verifying.enrolled && !secret && !rescan && !verifying.passwordRequired &&
                    <button type="button" disabled={busy} className="inline-flex min-h-11 items-center gap-1.5 font-semibold text-[#7BE495]"
                      onClick={()=>{setCode('');setError('');setRescan('choose');}}><QrCode size={17} aria-hidden="true"/>Rescan QR code</button>}
                  {(method !== 'app'||rescan) && <button type="button" className="inline-flex min-h-11 items-center gap-1 font-semibold text-[#7BE495] disabled:text-white/65" disabled={busy || cooldown > 0}
                    onClick={()=>rescan && rescan!=='choose'?sendReplacement(rescan):resend()}>{cooldown ? 'Resend code in ' + cooldown + 's' : 'Resend code'}</button>}
                </div>
              </form>
            ) : (
              <form onSubmit={handleLogin} key="credentials" className="mt-3 space-y-3">
                {portalMode==='ALL'&&<div className="flex rounded-xl bg-black/20 p-1 text-sm">{['Main','Sales portal'].map((name,i)=><button type="button" key={name} aria-pressed={sales===!!i} className={'min-h-10 flex-1 rounded-lg '+(sales===!!i?'bg-white text-[#0E1F4D] font-bold':'text-white')} disabled={busy} onClick={()=>{reset(); setSales(!!i); setIdentifier(''); setPassword(''); setShowPassword(false)}}>{name}</button>)}</div>}
                <div>
                  <label htmlFor="login-id" className="mb-1.5 block text-[11px] font-bold uppercase tracking-wider text-white/90">
                    Email or Phone Number
                  </label>
                  <div className="relative">
                    <Mail className="pointer-events-none absolute left-3.5 top-3.5 h-4 w-4 text-slate-500" />
                    <input
                      id="login-id" type="text" aria-label="Email or phone number" autoCapitalize="none" spellCheck={false}
                      required
                      value={identifier}
                      disabled={busy} onChange={e => { if (challenge) reset(); setIdentifier(e.target.value); }}
                      placeholder="Enter email or phone"
                      autoComplete="username"
                      className="w-full rounded-xl border border-white/20 bg-[#e8f0fe] py-3 pl-10 pr-3.5 text-sm text-[#132a47] placeholder-slate-500 focus:border-[#7BE495] focus:bg-white focus:outline-none"
                    />
                  </div>
                </div>

                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <label htmlFor="login-password" className="text-[11px] font-bold uppercase tracking-wider text-white/90">
                      Password
                    </label>
                    <button
                      type="button"
                      disabled={busy} onClick={() => {reset(); setPassword(''); setShowPassword(false); setHelp(true);}}
                      className="text-xs font-semibold text-[#7BE495] hover:underline"
                    >
                      Forgot password?
                    </button>
                  </div>
                  <div className="relative">
                    <Lock className="pointer-events-none absolute left-3.5 top-3.5 h-4 w-4 text-slate-500" />
                    <input
                      id="login-password" disabled={busy} type={showPassword ? 'text' : 'password'}
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Enter your password"
                      autoComplete="current-password"
                      className="w-full rounded-xl border border-white/20 bg-[#e8f0fe] py-3 pl-10 pr-10 text-sm text-[#132a47] placeholder-slate-500 focus:border-[#7BE495] focus:bg-white focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-3 top-3 rounded-md p-0.5 text-slate-500 hover:text-[#162E6E]"
                    >
                      {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>
                <fieldset className="min-w-0" disabled={busy}>
                  <legend className="sr-only">Verification method</legend>
                  <div className="mk-options">
                    <label><input type="radio" name="method" value="email" checked={method==='email'} disabled={!emailEnabled}
                      onChange={()=>{reset();setMethod('email');}} />Email{!emailEnabled && <small>Unavailable</small>}</label>
                    <label><input type="radio" name="method" value="sms" checked={method === 'sms'}
                      onChange={() => { reset(); setMethod('sms'); }} />SMS</label>
                    <label title="Google Authenticator"><input type="radio" name="method" value="app" checked={method === 'app'}
                      disabled={!appEnabled} onChange={() => { reset(); setMethod('app'); }} />AUTH
                      <small>{appEnabled ? 'Authenticator' : 'Paused'}</small>
                    </label>
                  </div>
                </fieldset>
                {error && <p className="mk-error" role="alert">{error}</p>}
                {challenge && <button type="button" className="text-xs font-medium text-[#7BE495] underline" onClick={() => {
                  setPassword(''); setShowPassword(false); setError(''); setEnteringCode(true);
                }}>Enter the code already sent to {challenge.phone}</button>}
                <button type="submit" className="w-full rounded-xl bg-gradient-to-r from-[#0149C5] via-[#0149C5] to-[#126430] py-3 text-sm font-bold text-white shadow-lg transition hover:brightness-110 disabled:opacity-60" disabled={busy || !!challenge && cooldown > 0}>
                  {busy ? 'Please wait…' : challenge && cooldown ? 'New code in ' + cooldown + 's' : 'Continue'}
                </button>
              </form>
            )}

            {canRegister && !help && !changing && !verifying && (
              <div className="mt-3 border-t border-white/15 pt-3">
                <p className="mb-2 text-center text-xs text-white/85">New to MKASH?</p>
                <button type="button" disabled={busy} onClick={() => { reset(); setPassword(''); setRegistering(true); }}
                  className="min-h-11 w-full rounded-xl border border-[#7BE495] text-sm font-bold text-[#BDF1C5] transition hover:bg-white/10 disabled:opacity-60">
                  Register your company
                </button>
              </div>
            )}

            {/* Clean Production Help Text */}
            <div className="mt-3 text-center text-xs text-white/80">
              {canRegister ? 'Need help?' : 'Need access?'}{' '}
              <span className="font-semibold text-[#7BE495]">{portalMode==='EMPLOYEE'||canRegister?<CustomerCare/>:'Contact your MKASH Administrator.'}</span>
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
