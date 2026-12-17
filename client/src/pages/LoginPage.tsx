import { QRCodeSVG } from 'qrcode.react';
import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Eye, EyeOff } from 'lucide-react';
import { AuthUser } from '../types';
import { apiFetch } from '../api/client';
import { getPortalMode, isUserAllowedInMode } from '../portalMode';
import './LoginPage.css';

type Method = 'sms' | 'app';
type Challenge = {
  challenge: string;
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
  const [sales, setSales] = useState(false);
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [help, setHelp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [appEnabled, setAppEnabled] = useState(false);
  const [method, setMethod] = useState<Method>('sms');
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [enteringCode, setEnteringCode] = useState(false);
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
    apiFetch<{ app: boolean }>('/auth/mfa/methods')
      .then(m => { if (active) setAppEnabled(m.app === true); })
      .catch(() => { /* Keep SMS available when the capabilities request fails. */ });
    return () => { active = false; };
  }, []);

  const reset = () => {
    setChallenge(null);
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

  const sendSms = async (c: Challenge) => {
    if (!c.phone) throw new Error('Contact your administrator to register a mobile number.');
    await post('mfa/send', { ...reference(c), method: 'sms' });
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
        await sendSms(c);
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
    if (!challenge || busy || cooldown || method !== 'sms') return;
    setBusy(true);
    setError('');
    setCode('');
    try {
      await sendSms(challenge);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to send code.');
    } finally {
      setBusy(false);
      codeField.current?.focus();
    }
  };

  const verify = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !challenge || code.length !== 6) return;
    setBusy(true);
    setError('');
    try {
      const result = await post<{token: string; user: AuthUser}>('mfa/verify', {
        ...reference(challenge), method, code,
      });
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

  return (
    <div className="mk-login" data-portal={portalMode === 'ALL' ? 'ADMIN' : portalMode}>
      <section className="mk-login-card" aria-label={account + ' sign-in'} data-verify={!!verifying}>
        <img className="mk-brand" src="/images/mkash-logo.png" alt="MKASH" fetchPriority="high" />
        {verifying ? (
          <form key="verify" onSubmit={verify}>
            {secret && (
              <div className="mk-setup">
                <strong>Set up Google Authenticator</strong>
                <p>Tap + in the app and scan this QR code.</p>
                <QRCodeSVG size={192} title="Google Authenticator setup QR code" marginSize={4}
                  value={'otpauth://totp/MKASH:' + encodeURIComponent(verifying.account) + '?secret=' + secret + '&issuer=MKASH&algorithm=SHA1&digits=6&period=30'} />
                <details><summary>Show setup key</summary><code>{secret}</code></details>
              </div>
            )}
            <label className="mk-label" htmlFor="login-code">
              {method === 'sms' ? 'Enter the 6-digit code sent to ' + verifying.phone : 'Enter the 6-digit code from Google Authenticator'}
            </label>
            <input id="login-code" className="mk-input mk-code" ref={codeField} autoFocus required
              inputMode="numeric" autoComplete="one-time-code" aria-label="Six-digit code"
              aria-invalid={!!error} readOnly={busy} value={code}
              onChange={e => setCode(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))} />
            {error && <p className="mk-error" role="alert">{error}</p>}
            <button className="mk-primary" disabled={busy || code.length !== 6} type="submit">
              {busy ? 'Please wait…' : secret ? 'Link and sign in' : 'Verify and sign in'}
            </button>
            <div className="mk-actions">
              <button type="button" className="mk-link" disabled={busy} onClick={() => {
                setError(''); setCode(''); setEnteringCode(false);
                if (method === 'app') reset();
              }}><ArrowLeft size={16} aria-hidden="true" />Back</button>
              {method === 'sms' && <button type="button" className="mk-link" disabled={busy || cooldown > 0}
                onClick={resend}>{cooldown ? 'Resend code in ' + cooldown + 's' : 'Resend code'}</button>}
            </div>
          </form>
        ) : (
          <form key="credentials" onSubmit={handleLogin}>
            <h1>Welcome back</h1>
            <div className="mk-intro">
              <p>Sign in to the {account} portal.</p>
              {portalMode === 'ALL' && <button type="button" className="mk-link" disabled={busy}
                onClick={() => { reset(); setSales(!sales); setIdentifier(''); setPassword(''); setShowPassword(false); }}>
                {sales ? 'Main' : 'Sales portal'}
              </button>}
            </div>
            <label className="mk-label" htmlFor="login-id">Work email or phone</label>
            <input id="login-id" className="mk-input" type="text" autoCapitalize="none" spellCheck={false}
              required autoComplete="username" placeholder="Enter email or phone" value={identifier} disabled={busy}
              onChange={e => { if (challenge) reset(); setIdentifier(e.target.value); }} />
            <div className="mk-password-row">
              <label className="mk-label" htmlFor="login-password">Password</label>
              <button type="button" className="mk-link" aria-expanded={help} onClick={() => setHelp(!help)}>Forgot password?</button>
            </div>
            <div className="mk-password">
              <input id="login-password" className="mk-input" type={showPassword ? 'text' : 'password'}
                required autoComplete="current-password" placeholder="Enter your password" value={password}
                disabled={busy} onChange={e => setPassword(e.target.value)} />
              <button type="button" aria-label={showPassword ? 'Hide password' : 'Show password'}
                disabled={busy} onClick={() => setShowPassword(!showPassword)}>
                {showPassword ? <EyeOff size={19} /> : <Eye size={19} />}
              </button>
            </div>
            {help && <p className="mk-notice" role="status">Contact your administrator or MKASH Support to recover your account. Never share a login code.</p>}
            <fieldset className="mk-methods" disabled={busy}>
              <legend>Verification method</legend>
              <div className="mk-options">
                <label><input type="radio" name="method" value="email" disabled />Email<small>Coming soon</small></label>
                <label><input type="radio" name="method" value="sms" checked={method === 'sms'}
                  onChange={() => { reset(); setMethod('sms'); }} />SMS</label>
                <label title="Google Authenticator"><input type="radio" name="method" value="app" checked={method === 'app'}
                  disabled={!appEnabled} onChange={() => { reset(); setMethod('app'); }} />AUTH
                  <small>{appEnabled ? 'Authenticator' : 'Paused'}</small>
                </label>
              </div>
            </fieldset>
            {error && <p className="mk-error" role="alert">{error}</p>}
            {challenge && <button type="button" className="mk-link mk-return" onClick={() => {
              setPassword(''); setShowPassword(false); setError(''); setEnteringCode(true);
            }}>Enter the code already sent to {challenge.phone}</button>}
            <button type="submit" className="mk-primary" disabled={busy || !!challenge && cooldown > 0}>
              {busy ? 'Please wait…' : challenge && cooldown ? 'New code in ' + cooldown + 's' : 'Continue'}
            </button>
          </form>
        )}
      </section>
    </div>
  );
};
