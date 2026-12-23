import React, { useEffect, useState } from 'react';
import { ArrowLeft, CheckCircle2 } from 'lucide-react';
import { apiFetch } from '../api/client';
import { CompanyFields, EMPTY_COMPANY } from '../components/common/CompanyFields';
import { PolicyButtons, type PolicyKey } from '../components/common/Policies';

const primary = 'min-h-12 w-full rounded-xl bg-gradient-to-r from-[#0149C5] via-[#0149C5] to-[#126430] px-4 text-sm font-bold text-white shadow-lg transition hover:brightness-110 disabled:opacity-60';

/** Self-registration on the SME and Payroll sites: accept the policies, send the company details, then wait for approval. */
export function RegisterPage({ portal, onBack }: { portal: 'SME' | 'CLIENT'; onBack: () => void }) {
  const payroll = portal === 'SME';
  const name = payroll ? 'Payroll' : 'SME';
  const [step, setStep] = useState<'policies' | 'details' | 'done'>('policies');
  const [accepted, setAccepted] = useState<Record<PolicyKey, boolean>>({ terms: false, privacy: false, dataPolicy: false });
  const [version, setVersion] = useState('');
  const [form, setForm] = useState(EMPTY_COMPANY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const allAccepted = accepted.terms && accepted.privacy && accepted.dataPolicy;

  const loadVersion = () => {
    setError('');
    apiFetch<{ version: string }>('/public/register').then((r) => setVersion(r.version)).catch(() => setError('Could not connect. Check your connection and try again.'));
  };
  useEffect(loadVersion, []);
  useEffect(() => { window.scrollTo(0, 0); }, [step]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await apiFetch('/public/register', { method: 'POST', body: JSON.stringify({ ...form, portal, ...accepted, version }) });
      setStep('done');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send your registration. Please try again.');
    } finally { setBusy(false); }
  };

  return (
    <main className="relative flex min-h-screen w-full flex-col items-center justify-center bg-[#051544] px-4 py-6">
      <img src="/images/mkash-login-bg-blue.jpg" alt="" aria-hidden="true" className="pointer-events-none fixed inset-0 h-full w-full object-cover object-center" />
      <div className="pointer-events-none fixed inset-0 bg-[#0A1738]/45" />
      <div className={'relative z-10 w-full rounded-[28px] bg-gradient-to-br from-[#126430] via-[#126430] to-[#0149C5] p-[2.5px] shadow-[0_24px_60px_rgba(5,14,38,0.65)] ' + (step === 'details' ? 'max-w-xl' : 'max-w-[400px]')}>
        <div className="space-y-4 rounded-[25.5px] bg-[#0E1F4D] px-5 py-5 text-white">
          <div className="mx-auto flex h-14 w-52 items-center justify-center rounded-2xl bg-[#0A1738]/75 px-3 py-2 ring-2 ring-[#7BE495]/60">
            <img src="/images/mkash-logo.png" alt="MKASH" className="h-full w-full object-contain" />
          </div>
          {step === 'done' ? (
            <div role="status" className="space-y-3 text-center">
              <CheckCircle2 aria-hidden="true" className="mx-auto h-12 w-12 text-emerald-300" />
              <h1 className="text-xl font-extrabold">Registration received</h1>
              <p className="text-sm text-white/90">MKASH will review the details for {form.companyName}. You can't sign in yet.</p>
              <p className="text-sm text-white/90">Once you are approved, we will email <strong className="break-all">{form.email}</strong> a link to set your password. You can then sign in and upload your company documents.</p>
              <button type="button" className={primary} onClick={onBack}>Back to sign in</button>
            </div>
          ) : (
            <>
              <div className="text-center">
                <h1 className="text-xl font-extrabold">Register for the {name} portal</h1>
                <p className="mt-1 text-xs text-white/85">{step === 'policies' ? 'Step 1 of 2 · Read and accept each document to continue' : 'Step 2 of 2 · Your company details'}</p>
              </div>
              {step === 'policies' ? (
                <>
                  <PolicyButtons accepted={accepted} onAccept={(key) => setAccepted((a) => ({ ...a, [key]: true }))} />
                  {error && <p role="alert" className="text-sm text-[#ffc5d7]">{error} <button type="button" className="underline" onClick={loadVersion}>Try again</button></p>}
                  <button type="button" className={primary} disabled={!allAccepted || !version} onClick={() => setStep('details')}>{allAccepted ? 'Continue' : 'Accept all three to continue'}</button>
                </>
              ) : (
                <form onSubmit={submit} className="space-y-4">
                  <CompanyFields dark form={form} set={setForm} payroll={payroll} disabled={busy} />
                  {error && <p role="alert" className="text-sm text-[#ffc5d7]">{error}</p>}
                  <button type="submit" className={primary} disabled={busy}>{busy ? 'Sending...' : 'Send registration'}</button>
                </form>
              )}
              <button type="button" disabled={busy} className="inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-[#7BE495]"
                onClick={() => (step === 'details' ? (setError(''), setStep('policies')) : onBack())}>
                <ArrowLeft aria-hidden="true" size={16} />{step === 'details' ? 'Back to policies' : 'Back to sign in'}
              </button>
            </>
          )}
          <p className="text-center text-xs text-white/80">Need help? <a className="font-semibold text-[#7BE495] underline" href="tel:+254722592592">0722 592 592</a></p>
        </div>
      </div>
    </main>
  );
}
