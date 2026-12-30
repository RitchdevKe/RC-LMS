import { useCallback, useEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { apiFetch } from '../../api/client';
import { formatKes } from '../../types';
import { Modal } from '../../components/common/Modal';
import { PaybillNotifications } from './PaybillNotifications';

export type WaitingPayment = { id: string; receipt: string; amountCents: number; sender: string; accountRef: string; phone: string | null; paidAt: string; awaitingApproval: boolean };
type Advance = { batch?:string; id: string; ref: string; name: string; owesCents: number };
type Target = { key: string; facilityId?: string; smeId?: string; family: string; name: string; ref: string; account: string; owesCents: number; advances?: Advance[] };
type Check = { outcome: 'WAITING' | 'MATCHED' | 'ON_STATEMENT' | 'PAID_OUT' | 'ASKED' | 'NOT_FOUND'; message: string };
type Handlers = { onNotify: (m: string) => void; onReload: () => void };

const PRODUCTS: Record<string, string> = { SALARY_ADVANCE: 'Salary Advance', PAYROLL_FINANCING: 'Payroll Credit', WORKING_CAPITAL: 'Working Capital', DIGITAL_INFRASTRUCTURE: 'Digital Infra', INDIVIDUAL_LOAN: 'Individual Loan' };
const field = 'min-h-11 min-w-0 rounded-xl border border-[#DCE4F2] bg-white px-3 text-sm text-[#0F1B3D]';
const when = (iso: string) => new Date(iso).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Nairobi' });
const same = (a: string, b: string) => !!a.trim() && a.trim().toLowerCase() === b.trim().toLowerCase();
const text = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

/** Spread a payment over the oldest advances first. */
function spread(advances: Advance[], cents: number) {
  let left = cents;
  return advances.map((a) => {
    const amountCents = Math.min(left, a.owesCents);
    left -= amountCents;
    return { advanceId: a.id, amountCents, balanceCents: a.owesCents, name: a.name, ref: a.ref, batch:a.batch };
  }).filter((r) => r.amountCents > 0);
}

export function MatchPaymentDialog({ payment, onClose, onNotify, onReload }: Handlers & { payment: WaitingPayment | null; onClose: () => void }) {
  const [targets, setTargets] = useState<Target[] | null>(null);
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<Target | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const id = payment?.id;

  useEffect(() => {
    if (!id) return;
    setTargets(null); setQuery(''); setChosen(null); setError('');
    apiFetch<{ targets: Target[] }>('/mpesa/c2b/match-targets').then((r) => setTargets(r.targets)).catch((e) => { setTargets([]); setError(text(e, 'Unable to load customers.')); });
  }, [id]);
  if (!payment) return null;

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const suggested = (t: Target) => same(t.account, payment.accountRef) || same(t.name, payment.accountRef);
  const list = (targets || []).filter((t) => { const all = [t.name, t.ref, t.account, PRODUCTS[t.family]].join(' ').toLowerCase(); return words.every((w) => all.includes(w)); })
    .sort((a, b) => Number(suggested(b)) - Number(suggested(a)));
  const parts = chosen?.advances ? spread(chosen.advances, payment.amountCents) : [];
  const tooMuch = !!chosen?.advances && payment.amountCents > chosen.owesCents;

  async function submit() {
    if (!chosen || busy || tooMuch) return;
    setBusy(true); setError('');
    try {
      const body = chosen.facilityId ? { facilityId: chosen.facilityId }
        : { smeId: chosen.smeId, allocations: parts.map(({ advanceId, amountCents, balanceCents }) => ({ advanceId, amountCents, balanceCents })) };
      const res = await apiFetch<{ message?: string }>(`/mpesa/c2b/${payment!.id}/allocate`, { method: 'POST', body: JSON.stringify(body) });
      onNotify(res.message || `${payment!.receipt} matched to ${chosen.name}.`);
      onClose(); onReload();
    } catch (e) { setError(text(e, 'Unable to match this payment.')); } finally { setBusy(false); }
  }

  return (
    <Modal open onClose={() => { if (!busy) onClose(); }} title="Match payment to customer" maxWidthClass="max-w-xl">
      <div className="space-y-4 text-sm">
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 rounded-xl bg-[#F7F9FE] p-4 text-[#0F1B3D]">
          <dt className="text-[#4A5878]">M-Pesa code</dt><dd className="font-mono-num font-bold">{payment.receipt}</dd>
          <dt className="text-[#4A5878]">Amount</dt><dd className="font-bold text-[#17803A]">{formatKes(payment.amountCents)}</dd>
          <dt className="text-[#4A5878]">Date</dt><dd>{when(payment.paidAt)}</dd>
          <dt className="text-[#4A5878]">Account entered</dt><dd className="break-words">{payment.accountRef || 'None'}</dd>
          <dt className="text-[#4A5878]">Sender</dt><dd className="break-words">{payment.sender}{payment.phone && ' · ' + payment.phone}</dd>
        </dl>
        <div>
          <label htmlFor="match-search" className="mb-1 block font-bold text-[#162E6E]">Find the customer</label>
          <input id="match-search" type="search" autoFocus autoComplete="off" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name, account number or loan number" className={field + ' w-full'} />
          <div role="listbox" aria-label="Customers with a balance" className="mt-2 max-h-56 overflow-y-auto rounded-xl border border-[#DCE4F2]">
            {!targets && <p className="p-4 text-[#4A5878]">Loading customers…</p>}
            {targets && !list.length && <p className="p-4 text-[#4A5878]">{targets.length ? 'No customer matches this search.' : 'No loan or salary advance has a balance to pay.'}</p>}
            {list.map((t) => (
              <button type="button" role="option" aria-selected={chosen?.key === t.key} key={t.key} onClick={() => { setChosen(t); setError(''); }}
                className={'flex w-full items-center justify-between gap-3 border-b border-[#E8EEF9] px-3 py-2.5 text-left last:border-0 ' + (chosen?.key === t.key ? 'bg-[#E4EDFF] shadow-[inset_3px_0_0_#0149C5]' : 'hover:bg-[#F7F9FE]')}>
                <span className="min-w-0">
                  <span className="block break-words font-bold text-[#0F1B3D]">{t.name}{suggested(t) && <span className="ml-2 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] text-emerald-800">Same as account entered</span>}</span>
                  <span className="block break-words text-xs text-[#4A5878]">{[PRODUCTS[t.family], t.ref, t.account && 'Account ' + t.account].filter(Boolean).join(' · ')}</span>
                </span>
                <span className="shrink-0 text-xs text-[#4A5878] sm:text-right">Owes<b className="block text-sm text-[#162E6E]">{formatKes(t.owesCents)}</b></span>
              </button>
            ))}
          </div>
        </div>
        {parts.length > 1 && !tooMuch && (
          <ul className="rounded-xl bg-[#F7F9FE] p-3 text-xs">{parts.map((p) => <li key={p.advanceId} className="flex justify-between gap-3 py-0.5"><span>{p.name} · {p.ref}</span><b>{formatKes(p.amountCents)}</b></li>)}</ul>
        )}
        {!tooMuch&&parts.some(p=>p.batch)&&<p className="rounded-xl bg-amber-50 p-3 text-amber-950">
          Approval will reduce the advance deductions in {Array.from(new Set(parts.map(p=>p.batch).filter(Boolean))).join(', ')}.
          Employee payouts will rise by {formatKes(parts.reduce((n,p)=>n+(p.batch?p.amountCents:0),0))}. Employer approval will still be required.
        </p>}
        {tooMuch && <p role="alert" className="rounded-xl bg-amber-50 p-3 text-amber-900">This payment is {formatKes(payment.amountCents - chosen!.owesCents)} more than {chosen!.name} owes. It must be used in full, so choose the company or another customer.</p>}
        {error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-red-800">{error}</p>}
        <p className="text-xs text-[#4A5878]">A different staff member must approve before any balance changes.</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" disabled={busy} onClick={onClose} className="min-h-11 rounded-xl border border-[#DCE4F2] px-5 font-bold text-[#162E6E]">Cancel</button>
          <button type="button" disabled={!chosen || busy || tooMuch} onClick={submit} className="rc-btn-primary min-h-11 rounded-xl px-5 font-bold disabled:opacity-50">{busy ? 'Sending…' : 'Confirm match'}</button>
        </div>
      </div>
    </Modal>
  );
}

function CodeCheck({ live, onFound, onChanged }: { live: boolean | null; onFound: (code: string) => void; onChanged: () => void }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Check | null>(null);
  const run = useRef(0);
  useEffect(() => () => { run.current++; }, []);
  const clean = code.replace(/\s/g, '').toUpperCase();

  async function verify(e: React.FormEvent) {
    e.preventDefault();
    if (!clean || busy) return;
    const mine = ++run.current;
    setBusy(true); setResult(null);
    try {
      let r = await apiFetch<Check & { log: { id: string } }>('/mpesa/tx-status/query', { method: 'POST', body: JSON.stringify({ receiptCode: clean }) });
      if (mine !== run.current) return;
      setResult(r);
      const log = r.log?.id;
      // Safaricom answers in the background, usually within seconds.
      for (let i = 0; r.outcome === 'ASKED' && i < 20; i++) {
        await new Promise((ok) => setTimeout(ok, 3000));
        if (mine !== run.current) return;
        const next = await apiFetch<Check>('/mpesa/tx-status/' + log);
        if (mine !== run.current) return;
        if (next.outcome !== 'ASKED') { r = { ...r, ...next }; setResult(r); onChanged(); }
      }
      if (r.outcome === 'ASKED') setResult({ outcome: 'ASKED', message: `Safaricom has not answered about ${clean} yet. If they confirm it, it will appear in the list below.` });
    } catch (err) {
      if (mine === run.current) setResult({ outcome: 'NOT_FOUND', message: text(err, 'Unable to check this code.') });
    } finally { if (mine === run.current) setBusy(false); }
  }

  const good = result && ['WAITING', 'MATCHED'].includes(result.outcome);
  return (
    <form onSubmit={verify} className="rounded-2xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 sm:p-5">
      <h2 className="font-extrabold text-[#162E6E]"><label htmlFor="mpesa-code">Verify an M-Pesa code</label></h2>
      <p className="mt-0.5 text-xs text-[#4A5878]">
        For a payment made to the paybill that is not showing here. {live === false ? 'Codes are checked against our own records only. Checking with Safaricom is not switched on.'
          : 'We check our records first, then ask Safaricom. A confirmed payment is added to the list so you can match it.'}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <input id="mpesa-code" value={code} onChange={(e) => { setCode(e.target.value); }} maxLength={20} autoComplete="off" spellCheck={false} placeholder="e.g. SGH4XYZ12A" className={field + ' basis-60 grow font-mono-num uppercase placeholder:normal-case'} />
        <button type="submit" disabled={busy || clean.length < 6} className="rc-btn-primary min-h-11 rounded-xl px-5 text-sm font-bold disabled:opacity-50">{busy ? 'Checking…' : 'Verify code'}</button>
      </div>
      <div aria-live="polite">
        {result && (
          <div className={'mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl p-3 text-sm ' + (good ? 'bg-emerald-50 text-emerald-900' : 'bg-amber-50 text-amber-900')}>
            <span>{result.message}</span>
            {result.outcome === 'WAITING' && <button type="button" onClick={() => onFound(clean)} className="min-h-10 rounded-lg bg-white px-3 font-bold text-[#162E6E]">Show it</button>}
          </div>
        )}
      </div>
    </form>
  );
}

export function PaybillMatching({ canVerify, canMatch, version, onNotify, onReload }: Handlers & { canVerify: boolean; canMatch: boolean; version: unknown }) {
  const [payments, setPayments] = useState<WaitingPayment[] | null>(null);
  const [error, setError] = useState('');
  const [live, setLive] = useState<boolean | null>(null);
  const [query, setQuery] = useState('');
  const [size, setSize] = useState(20);
  const [page, setPage] = useState(0);
  const [current, setCurrent] = useState<WaitingPayment | null>(null);
  type Notice={receipt:string;account:string;status:string;reason:string|null;created:string};
  const [notices,showNotices]=useState<Notice[]>([]);

  const load = useCallback(async () => {
    try { const res=await apiFetch<{payments:WaitingPayment[];notices:Notice[]}>('/mpesa/c2b/unmatched');
      setPayments(res.payments);showNotices(res.notices||[]); setError(''); }
    catch (e) { setError(text(e, 'Unable to load payments.')); }
  }, []);
  useEffect(() => { load(); }, [load, version]);
  useEffect(() => { apiFetch<{ isCodeCheckLive: boolean; simulationEnabled: boolean }>('/mpesa/status').then((s) => setLive(s.isCodeCheckLive)).catch(() => setLive(null)); }, []);

  const q = query.trim().toLowerCase();
  const list = (payments || []).filter((p) => [p.receipt, p.accountRef, p.sender, p.phone].join(' ').toLowerCase().includes(q));
  const start = Math.min(page, Math.max(0, Math.ceil(list.length / size) - 1)) * size;
  const th = 'px-4 py-3 font-bold uppercase';
  const button = 'min-h-10 rounded-lg border border-[#DCE4F2] px-3 font-bold text-[#162E6E] disabled:opacity-40';

  return (
    <section className="space-y-4">
      <PaybillNotifications version={payments} />
      {notices.length>0&&<details className="rounded-2xl border border-blue-100 bg-white p-4">
        <summary className="cursor-pointer font-bold text-[#162E6E]">Paybill acknowledgement emails {notices.some(n=>n.status==='REVIEW')?'· Review needed':''}</summary>
        <p className="my-2 text-sm">Latest 30 notices, with exceptions first. Accepted means the email provider accepted the message.</p>
        <button type="button" className={button} onClick={()=>void load()}>Refresh status</button>
        {notices.map(n=><p key={n.receipt+n.account} className="mt-2 flex flex-wrap gap-2 border-t py-2 text-sm">
          <b>{n.receipt}</b><span>Account {n.account}</span>
          <span>{n.status==='SENT'?'Accepted':n.status==='QUEUED'?'Queued':'Review needed · '+n.reason}</span>
        </p>)}
      </details>}
      {canVerify && <CodeCheck live={live} onFound={async (code) => { setQuery(code); setPage(0); await load(); }} onChanged={load} />}
      <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-sm sm:p-5">
        <h1 className="text-lg font-extrabold text-[#162E6E]">Payments to match</h1>
        <p className="text-xs text-[#4A5878]">Payments with the right loan account number are credited automatically. These had none, or one we could not match.</p>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
          <label className="relative min-w-0 basis-64 grow">
            <span className="sr-only">Search payments to match</span>
            <Search aria-hidden className="absolute left-3 top-3.5 h-4 w-4 text-[#4A5878]" />
            <input type="search" value={query} onChange={(e) => { setQuery(e.target.value); setPage(0); }} placeholder="M-Pesa code, account, sender or phone" className={field + ' w-full pl-9'} />
          </label>
          <label className="flex items-center gap-2 text-[#4A5878]">Rows
            <select value={size} onChange={(e) => { setSize(Number(e.target.value)); setPage(0); }} className={field}>{[10, 20, 50, 100].map((n) => <option key={n}>{n}</option>)}</select>
          </label>
          {payments && <span className="text-[#4A5878]">{q ? `${list.length} of ${payments.length}` : `${payments.length} total`}</span>}
        </div>
        {error && <p role="alert" className="mt-3 rounded-xl bg-red-50 p-3 text-sm text-red-800">{error} <button type="button" onClick={load} className="font-bold underline">Try again</button></p>}
        {!payments && !error && <p className="mt-3 p-4 text-sm text-[#4A5878]">Loading payments…</p>}
        {payments && !list.length && <p className="mt-3 rounded-xl bg-[#F7F9FE] p-5 text-center text-sm text-[#4A5878]">{payments.length ? 'No payment matches this search.' : 'Every paybill payment is matched to a customer.'}</p>}
        {!!list.length && (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[640px] text-left text-sm">
              <thead className="bg-[#F7F9FE] text-[11px] text-[#4A5878]"><tr>
                <th className={th}>Date</th><th className={th}>M-Pesa code</th><th className={th}>Account entered</th><th className={th}>Sender</th><th className={th + ' text-right'}>Amount</th><th className={th + ' text-right'}>Action</th>
              </tr></thead>
              <tbody className="divide-y divide-[#E8EEF9]">
                {list.slice(start, start + size).map((p) => (
                  <tr key={p.id} className="hover:bg-[#F7F9FE]">
                    <td className="whitespace-nowrap px-4 py-3">{when(p.paidAt)}</td>
                    <td className="whitespace-nowrap px-4 py-3 font-mono-num font-bold text-[#162E6E]">{p.receipt}</td>
                    <td className="break-words px-4 py-3">{p.accountRef || '—'}</td>
                    <td className="px-4 py-3"><b className="block text-[#0F1B3D]">{p.sender}</b><span className="text-xs text-[#4A5878]">{p.phone || 'Number hidden by Safaricom'}</span></td>
                    <td className="whitespace-nowrap px-4 py-3 text-right font-bold text-[#17803A]">{formatKes(p.amountCents)}</td>
                    <td className="whitespace-nowrap px-4 py-3 text-right">
                      {p.awaitingApproval ? <span className="rounded-full bg-amber-50 px-2.5 py-1 text-xs font-bold text-amber-900">Awaiting approval</span>
                        : canMatch ? <button type="button" onClick={() => setCurrent(p)} aria-label={'Match ' + p.receipt} className="min-h-10 rounded-lg bg-[#E4EDFF] px-4 font-bold text-[#0B38B6] hover:bg-[#D5DFF4]">Match</button>
                        : <span className="text-xs text-[#4A5878]">Waiting</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {list.length > size && (
          <div className="mt-3 flex items-center justify-end gap-2 text-sm text-[#4A5878]">
            <button type="button" className={button} disabled={!start} onClick={() => setPage(start / size - 1)}>Previous</button>
            {start + 1}–{Math.min(start + size, list.length)} of {list.length}
            <button type="button" className={button} disabled={start + size >= list.length} onClick={() => setPage(start / size + 1)}>Next</button>
          </div>
        )}
      </div>
      <MatchPaymentDialog payment={current} onClose={() => setCurrent(null)} onNotify={onNotify} onReload={() => { load(); onReload(); }} />
    </section>
  );
}
