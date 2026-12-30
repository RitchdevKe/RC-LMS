import React, { useState } from 'react';
import { Banknote, Info } from 'lucide-react';
import { apiFetch } from '../../api/client';
import { Badge } from '../../components/common/Badge';
import { formatKes } from '../../types';

export interface FacilityRequest {
  id: string; kind: 'PAYMENT' | 'DRAWDOWN'; facility_id: string; facility_no: string; amount_cents: number; channel: string | null; reference: string | null;
  value_date: string | null; note: string | null; status: 'PENDING' | 'DONE' | 'DECLINED' | 'WITHDRAWN'; decision_note: string | null; receipt_no: string | null; created_at: string;
}
export type PayTo = { paybill: string | null; bank: string | null };

const small = 'rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-semibold text-[#162E6E] hover:bg-blue-50 disabled:opacity-50';

/** Where to send the money, so a borrower never has to ask. */
export function PayToDetails({ payTo, account }: { payTo?: PayTo; account?: string }) {
  if (!payTo || (!payTo.paybill && !payTo.bank)) return null;
  return (
    <div className="space-y-1 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-950">
      <p className="flex items-center gap-1.5 font-bold"><Info className="h-3.5 w-3.5 shrink-0" /> Where to pay</p>
      {payTo.paybill && account && <p>M-PESA Paybill <strong className="font-mono">{payTo.paybill}</strong>, account <strong className="font-mono">{account}</strong>. Your balance updates once the payment is matched.</p>}
      {payTo.bank && <p>Bank: <strong>{payTo.bank}</strong>{account && <>. Use <strong className="font-mono">{account}</strong> as the reference.</>}</p>}
    </div>
  );
}

const LABEL = { PENDING: 'With MKASH', DONE: 'Completed', DECLINED: 'Declined', WITHDRAWN: 'Taken back' } as const;

/** What the borrower has asked MKASH to act on, and how each request ended. */
export function RequestList({ kind, requests, canChange, onReload, onError }: {
  kind: FacilityRequest['kind']; requests: FacilityRequest[]; canChange: boolean; onReload: () => unknown; onError: (m: string) => void;
}) {
  const [busy, setBusy] = useState('');
  const rows = requests.filter((r) => r.kind === kind);
  if (!rows.length) return null;
  const takeBack = async (id: string) => {
    setBusy(id);
    try { await apiFetch(`/facility-requests/${id}/close`, { method: 'POST', body: '{}' }); await onReload(); }
    catch (e) { onError(e instanceof Error ? e.message : 'Could not update the request.'); }
    finally { setBusy(''); }
  };
  return (
    <section className="space-y-2 rounded-2xl border border-[#DCE4F2] bg-white p-5 text-xs">
      <h2 className="text-sm font-bold text-[#162E6E]">{kind === 'PAYMENT' ? 'Payments you told us about' : 'Requests for funds'}</h2>
      {rows.slice(0, 10).map((r) => (
        <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#DCE4F2] p-3">
          <div className="min-w-0 break-words">
            <p className="font-bold text-[#162E6E]">{formatKes(r.amount_cents)} · {r.facility_no}</p>
            <p className="text-[#4A5878]">
              {r.kind === 'PAYMENT' ? `${r.channel === 'MPESA' ? 'M-PESA' : 'Bank transfer'} ${r.reference} · paid ${r.value_date}` : `Asked on ${r.created_at.slice(0, 10)}`}
              {r.receipt_no && ` · Receipt ${r.receipt_no}`}
            </p>
            {r.decision_note && <p className="font-semibold text-[#B42318]">MKASH: {r.decision_note}</p>}
          </div>
          <div className="flex items-center gap-2">
            <Badge tone={r.status === 'DONE' ? 'green' : r.status === 'DECLINED' ? 'red' : r.status === 'PENDING' ? 'gold' : 'slate'}>{LABEL[r.status]}</Badge>
            {canChange && r.status === 'PENDING' && <button type="button" className={small} disabled={busy === r.id} onClick={() => takeBack(r.id)}>Take back</button>}
          </div>
        </div>
      ))}
    </section>
  );
}

/** Ask for money from an approved revolving line. */
export function RequestFunds({ facility, requests, onReload, onNotify }: {
  facility: { id: string; facility_no: string; structure: string; product_family: string; status: string; maturity_date?: string | null; approved_limit_cents: number; outstanding_principal_cents: number };
  requests: FacilityRequest[]; onReload: () => unknown; onNotify: (m: string) => void;
}) {
  const [open, setOpen] = useState(false), [amount, setAmount] = useState(''), [note, setNote] = useState(''), [error, setError] = useState(''), [saving, setSaving] = useState(false);
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Nairobi' });
  const asked = requests.filter((r) => r.kind === 'DRAWDOWN' && r.status === 'PENDING' && r.facility_id === facility.id).reduce((n, r) => n + r.amount_cents, 0);
  const left = facility.approved_limit_cents - facility.outstanding_principal_cents - asked;
  if (facility.structure !== 'REVOLVING' || facility.product_family === 'PAYROLL_FINANCING' || facility.status !== 'ACTIVE' || (facility.maturity_date && facility.maturity_date < today) || left <= 0) return null;
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true); setError('');
    try {
      await apiFetch('/facility-requests/drawdown', { method: 'POST', body: JSON.stringify({ facilityId: facility.id, amountKes: Number(amount), note: note.trim() || undefined }) });
      setOpen(false); setAmount(''); setNote('');
      onNotify(`Your request for funds on ${facility.facility_no} is with MKASH.`);
      await onReload();
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not send the request.'); }
    finally { setSaving(false); }
  };
  return (
    <div className="rounded-xl border border-[#8FB4FF] bg-[#F1F6FF] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-semibold text-[#162E6E]">Available to draw: <strong className="font-mono">{formatKes(left)}</strong></p>
        {!open && <button type="button" className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-3 py-2 font-semibold" onClick={() => setOpen(true)}><Banknote className="h-3.5 w-3.5" /> Request funds</button>}
      </div>
      {open && (
        <form onSubmit={submit} className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className="font-semibold">Amount (KES)
            <input required type="number" min={0.01} step={0.01} max={left / 100} value={amount} onChange={(e) => setAmount(e.target.value)} className="mt-1 block w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-mono" />
          </label>
          <label className="font-semibold">What is it for? (optional)
            <input maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} className="mt-1 block w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-normal" />
          </label>
          {error && <p role="alert" className="font-semibold text-[#B42318] sm:col-span-2">{error}</p>}
          <div className="flex gap-2 sm:col-span-2">
            <button disabled={saving} className="rc-btn-primary rounded-xl px-4 py-2 font-semibold disabled:opacity-50">{saving ? 'Sending…' : 'Send request'}</button>
            <button type="button" className={small} onClick={() => { setOpen(false); setError(''); }}>Cancel</button>
          </div>
        </form>
      )}
    </div>
  );
}
