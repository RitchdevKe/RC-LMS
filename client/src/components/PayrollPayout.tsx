import { useEffect, useState, type FormEvent } from 'react';
import { ApprovalPending, apiFetch } from '../api/client';
import { AuthUser, formatKes } from '../types';
import { useInitiatorMayApprove } from '../hooks/useApprovalControls';
import { Modal } from './common/Modal';

export type BatchDetail = { batch: any; lines: any[]; employerApprovers?: string[]; senders?: string[] };
type Method = 'MPESA' | 'BANK' | 'CHEQUE';

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi' }).format(new Date());
const field = 'mt-1 w-full min-h-11 rounded-xl border border-[#B9C6DD] bg-white px-3 py-2 font-normal';
const sum = (lines: any[]) => lines.reduce((n, l) => n + Number(l.net_payout_cents), 0);
export const unpaidLines = (d?: BatchDetail | null) => d?.lines.filter((l) => l.payout_status !== 'PAID') || [];
export const superAdmin = (user?: AuthUser) => user?.role === 'SUPER_ADMIN' && !user.isPreview;

/** Why this person cannot pay these salaries now, or ''. */
export function payoutBlock(d: BatchDetail | null, user: AuthUser | undefined, preparerOk: boolean): string {
  const b = d?.batch;
  if (!b) return '';
  if (b.status === 'PREPARED') {
    const who = d.employerApprovers || [];
    return (who.length ? who.join(' or ') : 'The employer') + ' must approve this payroll first. This is done in the Payroll portal with their Payroll login, not in Main: open Payroll → Batches, then click Approve & Lock Batch.'
      + (who.length ? '' : ' No one at this company can approve yet. Add an owner, director or payroll approver login.');
  }
  if (!user || user.isPreview) return 'Preview is view only. Sign in directly to pay.';
  if (!user.access?.capabilities.canApprove || !user.access?.capabilities.canPay) return 'Your role needs approve and pay permissions to send salaries.';
  if (user.userId === b.approved_by_sme) return 'You approved this payroll for the employer. Another Main approver must send it.';
  if (user.userId === b.prepared_by && !preparerOk) return 'You prepared this payroll, so someone else must send it. '
    + (d.senders?.length ? d.senders.join(' or ') + ' can do it now: sign in to Main, open this batch and click Approve & disburse salaries. ' : 'No one else in Main can send it yet. ')
    + 'To send it yourself, a Super Admin can allow this in Settings → Approval Rules → Employer payroll batch release.';
  if (Number(b.pending_payment_reviews) > 0) return 'Review the pending employer receipt first.';
  if (unpaidLines(d).some((l) => ['PENDING', 'TIMEOUT'].includes(l.b2c_status))) return 'M-Pesa has not confirmed the last payouts yet. Wait for the result before paying again.';
  return '';
}

/** The final approval: pay by M-Pesa, or record a bank transfer or cheque. */
export function PayrollPayout({ batchId, user, onClose, onDone }: { batchId: string; user?: AuthUser; onClose: () => void; onDone: (message: string, detail?: BatchDetail) => void }) {
  const [detail, setDetail] = useState<BatchDetail | null>(null);
  const [failed, setFailed] = useState('');
  const [method, setMethod] = useState<Method>('MPESA');
  const [each, setEach] = useState(false);
  const [reference, setReference] = useState('');
  const [references, setReferences] = useState<Record<string, string>>({});
  const [datePaid, setDatePaid] = useState(today);
  const [busy, setBusy] = useState(false);
  const preparerOk = useInitiatorMayApprove('PAYROLL_BATCH_RELEASE');
  useEffect(() => {
    let live = true;
    apiFetch<BatchDetail>('/sme/payroll-batches/' + batchId).then((d) => { if (live) setDetail(d); })
      .catch((e) => { if (live) setFailed(e instanceof Error ? e.message : 'Could not open this payroll.'); });
    return () => { live = false; };
  }, [batchId]);

  const lines = unpaidLines(detail), total = sum(lines), blocked = payoutBlock(detail, user, preparerOk);
  const due = lines.filter((l) => l.net_payout_cents > 0);
  const others = superAdmin(user);
  const mpesaIssue = lines.every((l) => l.payout_channel === 'MPESA' && l.net_payout_cents >= 1000 && l.net_payout_cents % 100 === 0) ? ''
    : 'M-Pesa can only pay whole-shilling amounts of KES 10 or more to M-Pesa numbers.' + (others ? ' Choose bank transfer or cheque.' : ' A Super Admin can pay by bank or cheque.');
  const refName = method === 'BANK' ? 'Bank reference code' : 'Cheque number';

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!detail || busy) return;
    const { batch } = detail;
    setBusy(true); setFailed('');
    try {
      const base = { confirm: true, amount: total, version: batch.version };
      const result = method === 'MPESA'
        ? await apiFetch<BatchDetail>(`/sme/payroll-batches/${batch.id}/disburse-mpesa`, { method: 'POST', body: JSON.stringify({ ...base, attempts: lines.map((l) => l.b2c_attempt || null) }) })
        : await apiFetch<BatchDetail>(`/sme/payroll-batches/${batch.id}/record-payout`, { method: 'POST', body: JSON.stringify({ ...base, method, datePaid,
          ...(each ? { references: Object.fromEntries(due.map((l) => [l.id, references[l.id] || ''])) } : { reference }) }) });
      onDone(method === 'MPESA' ? batch.batch_no + ' sent to M-Pesa. Only confirmed M-Pesa receipts count as paid.'
        : `${batch.batch_no} recorded as paid by ${method === 'BANK' ? 'bank transfer' : 'cheque'}.`, result);
    } catch (err) {
      if (err instanceof ApprovalPending) return onDone(err.message);
      setFailed(err instanceof Error ? err.message : 'Refresh and check the payout status before trying again.');
    } finally { setBusy(false); }
  }

  return <Modal open title="Approve and pay salaries" subtitle={detail ? `${detail.batch.batch_no} · ${detail.batch.period_label}` : undefined} onClose={() => { if (!busy) onClose(); }}>
    {!detail ? <p role="status" className="text-sm">{failed || 'Opening payroll…'}</p>
      : blocked ? <p className="rounded-xl bg-amber-50 p-4 text-sm font-medium text-amber-950">{blocked}</p>
        : <form onSubmit={submit} className="space-y-4 text-sm text-[#162E6E]">
          <fieldset disabled={busy} className="space-y-4">
            <div>
              <strong id="pay-method">How are you paying?</strong>
              <div role="radiogroup" aria-labelledby="pay-method" className="mt-2 grid gap-2 sm:grid-cols-3">
                {([['MPESA', 'M-Pesa'], ['BANK', 'Bank transfer'], ['CHEQUE', 'Cheque']] as const).map(([key, label]) =>
                  <label key={key} className={'flex flex-nowrap min-h-11 items-center gap-2 rounded-xl border px-3 py-2 font-semibold ' + (method === key ? 'border-[#0149C5] bg-[#EBF1FC]' : 'border-[#CFDAEF] bg-white') + (key !== 'MPESA' && !others ? ' opacity-60' : '')}>
                    <input type="radio" name="pay-method" className="accent-[#0149C5]" disabled={key !== 'MPESA' && !others} checked={method === key} onChange={() => { setMethod(key); setFailed(''); }} />{label}
                  </label>)}
              </div>
              {!others && <p className="mt-1 text-xs text-[#4A5878]">Only a Super Admin can pay by bank transfer or cheque.</p>}
            </div>
            {method !== 'MPESA' && <>
              <p className="rounded-xl bg-amber-50 p-3 text-amber-950">MKASH does not send this money. {method === 'BANK' ? 'Make the bank transfer' : 'Issue the cheque'} yourself, then record it here.</p>
              <div className="grid gap-2 sm:grid-cols-2">
                {[[false, `One ${refName.toLowerCase()} for everyone`], [true, `A different ${refName.toLowerCase()} for each employee`]].map(([value, label]) =>
                  <label key={String(value)} className="flex flex-nowrap items-start gap-2 rounded-xl border border-[#CFDAEF] p-3">
                    <input type="radio" name="pay-split" className="mt-0.5 accent-[#0149C5]" checked={each === value} onChange={() => setEach(Boolean(value))} />{label}
                  </label>)}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {!each && <label className="font-semibold">{refName}<input required minLength={3} maxLength={40} autoComplete="off" value={reference} onChange={(e) => setReference(e.target.value)} className={field} /></label>}
                <label className="font-semibold">Date paid<input required type="date" min={String(detail.batch.created_at).slice(0, 10)} max={today()} value={datePaid} onChange={(e) => setDatePaid(e.target.value)} className={field} /></label>
              </div>
            </>}
            <div className="divide-y divide-[#DCE4F2] rounded-xl border border-[#DCE4F2] px-3">
              {lines.map((l) => <div key={l.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                <span className="min-w-0"><strong className="block">{l.employee_name}</strong>{method === 'MPESA' ? l.payout_account : null}</span>
                <strong className="font-mono-num">{formatKes(l.net_payout_cents)}</strong>
                {method !== 'MPESA' && each && l.net_payout_cents > 0 && <label className="w-full text-xs font-semibold">{refName} for {l.employee_name}
                  <input required minLength={3} maxLength={40} autoComplete="off" value={references[l.id] || ''} onChange={(e) => setReferences((r) => ({ ...r, [l.id]: e.target.value }))} className={field + ' text-sm'} /></label>}
              </div>)}
            </div>
            <p>{method === 'MPESA' ? 'Check that these employees have not already been paid. Confirming sends real money from Paybill 4201785.'
              : 'Confirming marks these salaries as paid and starts the employer’s repayment.'}</p>
          </fieldset>
          {method === 'MPESA' && mpesaIssue && <p className="rounded-xl bg-amber-50 p-3 text-amber-950">{mpesaIssue}</p>}
          {failed && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-rose-900">{failed}</p>}
          <div className="flex flex-wrap justify-end gap-3">
            <button type="button" disabled={busy} onClick={onClose} className="min-h-11 rounded-xl border border-[#CFDAEF] px-4">Cancel</button>
            <button disabled={busy || !lines.length || (method === 'MPESA' && !!mpesaIssue)} className="rc-btn-primary min-h-11 rounded-xl px-4 font-bold disabled:opacity-50">
              {busy ? 'Submitting…' : method === 'MPESA' ? 'Confirm and send ' + formatKes(total) : 'Confirm ' + formatKes(total) + ' paid'}</button>
          </div>
        </form>}
  </Modal>;
}

/** Lowers the payouts of an approved payroll before anyone is paid, for example for a small M-Pesa test. */
export function PayrollAmounts({ detail, onClose, onDone }: { detail: BatchDetail; onClose: () => void; onDone: (message: string, detail: BatchDetail) => void }) {
  const approved = (l: any) => Number(l.approved_payout_cents ?? l.net_payout_cents);
  const [amounts, setAmounts] = useState<Record<string, string>>(() => Object.fromEntries(detail.lines.map((l) => [l.id, String(l.net_payout_cents / 100)])));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const { batch } = detail;
  const total = Object.values(amounts).reduce((n, v) => n + Math.round((Number(v) || 0) * 100), 0);
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setFailed('');
    try {
      const result = await apiFetch<BatchDetail>(`/sme/payroll-batches/${batch.id}/amounts`, { method: 'PUT', body: JSON.stringify({ version: batch.version,
        amounts: Object.fromEntries(Object.entries(amounts).map(([id, v]) => [id, Math.round(Number(v) * 100)])) }) });
      onDone(`${batch.batch_no} now pays ${formatKes(result.batch.total_payout_cents)}.`, result);
    } catch (err) { setFailed(err instanceof Error ? err.message : 'Could not change the amounts.'); setBusy(false); }
  }
  return <Modal open title="Change payout amounts" subtitle={`${batch.batch_no} · ${batch.period_label}`} onClose={() => { if (!busy) onClose(); }}>
    <form onSubmit={save} className="space-y-4 text-sm text-[#162E6E]">
      <p>You can lower an amount, but not go above what the employer approved. Pay the rest of a salary from a new payroll.</p>
      <fieldset disabled={busy} className="space-y-3">
        {detail.lines.map((l) => <label key={l.id} className="block font-semibold">{l.employee_name} (KES)
          <input required type="number" min={10} max={approved(l) / 100} step="0.01" inputMode="decimal" value={amounts[l.id]} onChange={(e) => setAmounts((a) => ({ ...a, [l.id]: e.target.value }))} className={field} />
          <small className="font-normal text-[#4A5878]">Employer approved {formatKes(approved(l))}</small></label>)}
      </fieldset>
      {failed && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-rose-900">{failed}</p>}
      <div className="flex flex-wrap justify-end gap-3">
        <button type="button" disabled={busy} onClick={onClose} className="min-h-11 rounded-xl border border-[#CFDAEF] px-4">Cancel</button>
        <button disabled={busy} className="rc-btn-primary min-h-11 rounded-xl px-4 font-bold disabled:opacity-50">{busy ? 'Saving…' : 'Save total ' + formatKes(total)}</button>
      </div>
    </form>
  </Modal>;
}
