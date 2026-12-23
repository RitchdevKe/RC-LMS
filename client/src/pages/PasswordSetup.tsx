import React, { useState } from 'react';
import { CustomerCare } from '../components/common/CustomerCare';
import { SetupPassword } from './StaffSetup';

// Opened from an emailed one-time link: the owner enters and confirms a new password.
export function PasswordSetup({ token }: { token: string }) {
  const valid = /^[0-9a-f]{64}$/.test(token);
  const [account, setAccount] = useState<{ email: string; portal: string } | null>(null);
  const [invalid, setInvalid] = useState(!valid);
  const [busy, setBusy] = useState(valid);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');

  const post = async (step: 'check' | 'complete', body: object) => {
    const response = await fetch('/api/password-setup/' + step, { method: 'POST', credentials: 'omit', redirect: 'error',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, ...body }) });
    return { response, data: await response.json().catch(() => ({})) };
  };

  React.useEffect(() => {
    if (!valid) return;
    post('check', {}).then(({ response, data }) => {
      if (response.ok) setAccount(data);
      else { setInvalid(true); setError(data.error || ''); }
    }).catch(() => setError('Could not connect. Check your connection and reload this page.'))
      .finally(() => setBusy(false));
  }, []);

  async function save() {
    if (busy) return;
    setError('');
    if (password !== confirm) return setError('The passwords do not match. Re-enter the confirmation.');
    setBusy(true);
    try {
      const { response, data } = await post('complete', { password, confirm });
      if (response.status === 410) { setInvalid(true); setError(data.error); return; }
      if (!response.ok) { setError(data.error || 'Please try again.'); return; }
      setDone(true); setPassword(''); setConfirm('');
    } catch { setError('Could not connect. Check your connection and try again.'); }
    finally { setBusy(false); }
  }

  const button = 'w-full rounded-xl bg-gradient-to-r from-[#1C4ED2] to-[#126430] px-3 py-3 font-bold text-white disabled:opacity-60';
  const portal = account?.portal || 'MKASH';
  return <main className="flex min-h-screen items-center justify-center bg-[#0E1F4D] px-4 py-6 text-white"
    style={{ backgroundImage: 'linear-gradient(#020F3977,#020F3988),url(/images/mkash-login-bg-blue.jpg)', backgroundSize: 'cover', backgroundPosition: 'center' }}>
    <section className="w-full max-w-[360px] rounded-[28px] bg-gradient-to-br from-[#1F9D45] to-[#0B6FE0] p-[3px] shadow-2xl">
      <div className="space-y-4 rounded-[25px] bg-[#0A2054] p-5 text-sm">
        <img alt="MKASH" src="/images/mkash-logo.png" className="mx-auto h-12 w-48 object-contain" />
        <h1 className="text-center text-xl font-extrabold">{done ? 'Password set' : invalid ? 'Link unavailable' : 'Set your ' + portal + ' password'}</h1>
        {done ? <p role="status">Your password is saved. Sign in with <strong className="break-all">{account?.email}</strong>, your new password and the verification code we send you.</p>
          : invalid ? <p role="alert">{error || 'This setup link is incomplete. Open the latest MKASH setup email again.'}</p>
          : !account ? <p role="status">{busy ? 'Checking your link…' : error}</p>
          : <form className="space-y-3" onSubmit={e => { e.preventDefault(); void save(); }}>
            <p>Choose the password for <strong className="break-all">{account.email}</strong>.</p>
            <SetupPassword label="New password" value={password} onChange={setPassword} />
            <p className="text-xs text-white/80">Use 12 to 128 characters with at least five different characters, and no spaces at the start or end.</p>
            <SetupPassword label="Confirm password" value={confirm} onChange={setConfirm} />
            {confirm && password !== confirm && <p className="text-xs text-amber-200">The passwords do not match yet.</p>}
            <button className={button} disabled={busy || !password || password !== confirm} type="submit">{busy ? 'Saving…' : 'Verify and set password'}</button>
          </form>}
        {!invalid && account && error && <p className="text-amber-200" role="alert">{error}</p>}
        {(done || invalid) && <a className={button + ' block text-center'} href="/">Go to sign in</a>}
        {(invalid || error) && <p className="text-center text-xs text-amber-200"><CustomerCare /></p>}
      </div>
    </section>
  </main>;
}
