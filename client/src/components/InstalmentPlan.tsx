import { useEffect, useState } from 'react';
import { apiFetch } from '../api/client';
import { formatKes } from '../types';
import { ordinal, RepaymentDaySelect } from './common/TenorField';

export type InstalmentRow = { instalmentNo: number; dueDate: string; openingBalanceCents: number; principalCents: number; interestCents: number; /** Part of interestCents that is maintenance fee. */ maintenanceCents?: number; totalDueCents: number;
  closingBalanceCents: number; paidCents: number; shortfallCents?: number; daysLate?: number; status: string };
export type PlanTotals = { rateBps: number; monthly: boolean; repaymentDay: number | null; advanceCents: number; principalCents: number; outstandingPrincipalCents: number; monthlyInterestCents: number; monthlyInstalmentCents: number;
  totalExpectedCents: number; totalPaidCents: number; remainingCents: number; nextDueDate: string | null; nextDueCents: number; arrearsCents: number; daysLate: number;
  maintenanceCents?: number; maintenanceLeftCents?: number; payoutFees?: { takenCents: number; notTaken: { processing: number; access: number; total: number } | null };
  expectedNowCents: number; payoffCents: number; ageing: { d1to30: number; d31to60: number; d61to89: number; over90: number };
  inDefault: boolean; defaultMark: { reason: string; markedAt: string; markedBy: string } | null };
type Schedule = { plan?: PlanTotals; instalments: InstalmentRow[] };

const day = (iso: string) => iso.slice(0, 10).split('-').reverse().join('/');
const plain = (cents: number) => formatKes(cents).slice(4);
const box = 'rounded-xl border border-[#DCE4F2] p-3 min-w-0';

export function instalmentStatus(r: InstalmentRow): { text: string; look: string } {
  if (r.status === 'PAID') return { text: 'Paid', look: 'bg-emerald-50 text-emerald-800' };
  if (r.status === 'OVERDUE') return { text: `${r.paidCents ? 'Underpaid' : 'Missed'} · ${r.daysLate ?? 0} days late`, look: 'bg-red-50 text-red-800' };
  if (r.status === 'PART_PAID') return { text: 'Part paid', look: 'bg-amber-50 text-amber-900' };
  return r.status === 'DUE_SOON' ? { text: 'Due soon', look: 'bg-amber-50 text-amber-900' } : { text: 'Upcoming', look: 'bg-slate-100 text-slate-700' };
}

/** Month by month: what was owed, what was expected, what was paid and what is left. */
export function InstalmentTable({ rows, onPay }: { rows: InstalmentRow[]; onPay?: (r: InstalmentRow) => void }) {
  const pill = (r: InstalmentRow) => { const s = instalmentStatus(r); return <span className={'inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-bold ' + s.look}>{s.text}</span>; };
  const pay = (r: InstalmentRow) => onPay && r.status !== 'PAID' && <button type="button" onClick={() => onPay(r)} className="min-h-9 rounded-lg bg-[#17803A] px-3 text-xs font-bold text-white hover:bg-[#126430]">Pay</button>;
  const expected = rows.reduce((n, r) => n + r.totalDueCents, 0), paid = rows.reduce((n, r) => n + r.paidCents, 0), left = rows.reduce((n, r) => n + (r.shortfallCents ?? 0), 0);
  const fee = rows.some((r) => r.maintenanceCents), interest = (r: InstalmentRow) => r.interestCents - (r.maintenanceCents ?? 0);
  const cell = 'px-2.5 py-2', num = cell + ' whitespace-nowrap text-right tabular-nums';
  return <>
    <div className="space-y-2 md:hidden">
      {rows.map((r) => <div key={r.instalmentNo} className={box + ' space-y-1 bg-white'}>
        <div className="flex flex-wrap items-center justify-between gap-2"><b>{r.instalmentNo}. {day(r.dueDate)}</b>{pill(r)}</div>
        {([['Loan balance', r.openingBalanceCents], ['Principal', r.principalCents], ['Interest', interest(r)], ...(fee ? [['Maintenance fee', r.maintenanceCents ?? 0] as [string, number]] : []), ['Expected', r.totalDueCents], ['Paid', r.paidCents], ['Still due', r.shortfallCents ?? 0], ['Balance after', r.closingBalanceCents]] as Array<[string, number]>)
          .map(([k, v]) => <p key={k} className={'flex justify-between gap-3 ' + (k === 'Expected' ? 'font-bold' : '')}><span>{k}</span><span className="tabular-nums">{plain(v)}</span></p>)}
        <div className="text-right">{pay(r)}</div>
      </div>)}
    </div>
    <div className="hidden overflow-x-auto rounded-xl border border-[#DCE4F2] md:block">
      <table className="w-full min-w-[720px] text-left text-xs">
        <thead className="bg-[#F7F9FE] text-[#4A5878]"><tr>{['#', 'Due date', 'Loan balance', 'Principal', 'Interest', ...(fee ? ['Maintenance'] : []), 'Expected', 'Paid', 'Still due', 'Balance after', 'Status', ...(onPay ? [''] : [])]
          .map((h, i) => <th key={h || 'pay'} scope="col" className={cell + ' whitespace-nowrap break-normal font-semibold' + (i > 1 && i < (fee ? 10 : 9) ? ' text-right' : '')}>{h}</th>)}</tr></thead>
        <tbody>
          {rows.map((r) => <tr key={r.instalmentNo} className="border-t border-[#E8EEF9]">
            <td className={cell + ' font-bold'}>{r.instalmentNo}</td><td className={cell + ' whitespace-nowrap'}>{day(r.dueDate)}</td>
            <td className={num}>{plain(r.openingBalanceCents)}</td><td className={num}>{plain(r.principalCents)}</td><td className={num}>{plain(interest(r))}</td>{fee && <td className={num}>{plain(r.maintenanceCents ?? 0)}</td>}
            <td className={num + ' font-bold'}>{plain(r.totalDueCents)}</td><td className={num + ' text-[#126430]'}>{plain(r.paidCents)}</td>
            <td className={num + (r.daysLate ? ' font-bold text-red-800' : '')}>{plain(r.shortfallCents ?? 0)}</td><td className={num}>{plain(r.closingBalanceCents)}</td>
            <td className={cell}>{pill(r)}</td>{onPay && <td className={cell}>{pay(r)}</td>}
          </tr>)}
          <tr className="border-t border-[#DCE4F2] bg-[#F7F9FE] font-bold"><td colSpan={fee ? 6 : 5} className={cell}>Total</td><td className={num}>{plain(expected)}</td><td className={num}>{plain(paid)}</td><td className={num}>{plain(left)}</td><td colSpan={onPay ? 3 : 2} /></tr>
        </tbody>
      </table>
    </div>
    <p className="text-[11px] text-[#4A5878]">Amounts in KES. Loan balance is the principal left if every instalment is paid on time. Instalments are rounded up to a whole shilling, and the extra comes off the last one.{fee && ' The maintenance fee is charged once and spread over the instalments. Clearing the loan early includes what is left of it.'}</p>
  </>;
}

export function PlanSummary({ plan }: { plan: PlanTotals }) {
  const late = plan.arrearsCents > 0;
  return <div className="space-y-3">
    <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
      {([['Monthly instalment', formatKes(plan.monthlyInstalmentCents), `${plan.rateBps / 100}% a month, ${formatKes(plan.monthlyInterestCents)} interest${plan.repaymentDay ? `. Due on the ${ordinal(plan.repaymentDay)}` : ''}`],
        ['Loan balance left', formatKes(plan.outstandingPrincipalCents), `of ${formatKes(plan.principalCents)}`],
        ['Paid so far', formatKes(plan.totalPaidCents), `of ${formatKes(plan.totalExpectedCents)} expected`],
        [late ? 'Overdue now' : 'Next payment', formatKes(late ? plan.arrearsCents : plan.nextDueCents), late ? `${plan.daysLate} days late` : plan.nextDueDate ? 'due ' + day(plan.nextDueDate) : 'Nothing due']])
        .map(([k, v, note], i) => <div key={k} className={box + ' break-words ' + (i === 3 && late ? 'border-red-200 bg-red-50 text-red-900' : 'bg-white')}><p className="text-[11px] font-semibold">{k}</p><strong className="text-sm tabular-nums">{v}</strong><p className="text-[11px]">{note}</p></div>)}
    </div>
    {plan.advanceCents > 0 && <p className="rounded-xl bg-emerald-50 p-3 text-emerald-900"><b>{formatKes(plan.advanceCents)}</b> paid in advance and carried forward to the next instalments.</p>}
    {!!plan.payoutFees?.takenCents && <p className="rounded-xl bg-[#F1F6FF] p-3">Fees of <b>{formatKes(plan.payoutFees.takenCents)}</b> were deducted from the payout.</p>}
    {late && <div className={box + ' bg-white'}>
      <p className="mb-1 font-bold">Overdue by age</p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">{([['1–30 days', plan.ageing.d1to30], ['31–60 days', plan.ageing.d31to60], ['61–89 days', plan.ageing.d61to89], ['90+ days', plan.ageing.over90]] as Array<[string, number]>)
        .map(([k, v]) => <p key={k}>{k}<b className="block tabular-nums">{formatKes(v)}</b></p>)}</div>
    </div>}
    {plan.inDefault && <p className="rounded-xl bg-red-50 p-3 font-semibold text-red-900">In default. {plan.defaultMark ? `Recorded ${day(plan.defaultMark.markedAt)}${plan.defaultMark.markedBy ? ' by ' + plan.defaultMark.markedBy : ''}: ${plan.defaultMark.reason}` : 'The oldest missed instalment is 90 days late or more.'}</p>}
  </div>;
}

/** Loads one loan's instalments. Staff who may approve can also correct the rate and record a default. */
export function LoanInstalments({ id, manage = false, version, onChanged }: { id: string; manage?: boolean; version?: unknown; onChanged?: () => void }) {
  const [data, setData] = useState<Schedule>(), [error, setError] = useState(''), [form, open] = useState<'' | 'rate' | 'default' | 'repayment-day' | 'payout-fees'>('');
  const [day_, setDay] = useState<number>(), [all, setAll] = useState(false);
  const [rate, setRate] = useState(''), [reason, setReason] = useState(''), [busy, wait] = useState(false), [turn, again] = useState(0);
  useEffect(() => {
    let alive = true;
    apiFetch<Schedule>(`/credit/facilities/${id}/schedule`).then((d) => { if (alive) { setData(d); setError(''); } }).catch((e) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [id, version, turn]);
  if (!data) return <p role="status">{error || 'Loading instalments…'}</p>;
  const plan = data.plan;
  if (!plan) return null;
  const fees = plan.payoutFees?.notTaken;
  const save = async () => {
    wait(true); setError('');
    try {
      await apiFetch(`/credit/facilities/${id}/${form}`, { method: 'POST', body: JSON.stringify(form === 'repayment-day' ? { repaymentDay: day_, all, reason } : form === 'payout-fees' ? { expectedCents: fees?.total, reason } : form === 'rate' ? { interestRateBps: Math.round(Number(rate) * 100), reason } : { clear: !!plan.defaultMark, reason }) });
      open(''); setReason(''); again((n) => n + 1); onChanged?.();
    } catch (e: any) { setError(e.message); } finally { wait(false); }
  };
  const quiet = 'min-h-10 rounded-xl border border-[#CED9EF] bg-white px-3 py-2 font-semibold text-[#052585] hover:bg-blue-50';
  const field = 'mt-1 block min-h-11 w-full rounded-xl border border-[#CED9EF] bg-white px-3 py-2 font-normal';
  return <section aria-label="Monthly instalments" className="space-y-3">
    <PlanSummary plan={plan} />
    {manage && plan.outstandingPrincipalCents > 0 && <div className="flex flex-wrap gap-2">
      {plan.totalPaidCents === 0 && <button type="button" className={quiet} onClick={() => { open(form === 'rate' ? '' : 'rate'); setRate(String(plan.rateBps / 100)); setReason(''); setError(''); }}>Change interest rate</button>}
      {plan.monthly && <button type="button" className={quiet} onClick={() => { open(form === 'repayment-day' ? '' : 'repayment-day'); setDay(plan.repaymentDay ?? undefined); setAll(false); setReason(''); setError(''); }}>Change repayment date</button>}
      {fees && <button type="button" className={quiet} onClick={() => { open(form === 'payout-fees' ? '' : 'payout-fees'); setReason(''); setError(''); }}>Record fees deducted from payout</button>}
      {(plan.defaultMark || plan.arrearsCents > 0) && <button type="button" className={quiet} onClick={() => { open(form === 'default' ? '' : 'default'); setReason(''); setError(''); }}>{plan.defaultMark ? 'Remove default' : 'Record default'}</button>}
    </div>}
    {form && <div className="grid gap-3 rounded-xl border border-[#CED9EF] bg-[#F7F9FE] p-3 sm:grid-cols-2">
      {form === 'rate' && <label className="font-semibold">Interest a month (%)<input type="number" min="0" max="100" step="0.01" className={field} value={rate} onChange={(e) => setRate(e.target.value)} /></label>}
      {form === 'repayment-day' && <label className="font-semibold">Repayment date<RepaymentDaySelect empty="Choose a date" className={field} value={day_} onChange={setDay} /></label>}
      {form === 'repayment-day' && plan.totalPaidCents === 0 && <label className="font-semibold">Which instalments<select className={field} value={all ? 'all' : ''} onChange={(e) => setAll(!!e.target.value)}><option value="">Those not due yet</option><option value="all">All, from the start of the loan</option></select></label>}
      <label className="font-semibold">Reason<input className={field} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      {form === 'payout-fees' && fees && <p className="sm:col-span-2">Use this only if the customer was sent <b>{formatKes(plan.principalCents - fees.total)}</b>, not {formatKes(plan.principalCents)}. It records the {[fees.processing && `processing fee of ${formatKes(fees.processing)}`, fees.access && `access fee of ${formatKes(fees.access)}`].filter(Boolean).join(' and ')} as income on the payout date. The customer still repays the full loan.</p>}
      {form === 'rate' && <p className="sm:col-span-2">Every instalment is recalculated from the loan start date. This is only possible before the first payment.</p>}
      {form === 'repayment-day' && <p className="sm:col-span-2">{all ? 'Every instalment moves, including those already due, so days late are counted again.' : 'Instalments already due keep their dates.'} The amounts do not change.</p>}
      <div className="flex gap-2 sm:col-span-2"><button type="button" className="rc-btn-primary min-h-11 rounded-xl px-4 font-bold disabled:opacity-50" disabled={busy || !reason.trim() || (form === 'repayment-day' && !day_) || (form === 'rate' && (rate === '' || !(Number(rate) >= 0)))} onClick={save}>Save</button>
        <button type="button" className={quiet} onClick={() => open('')}>Cancel</button></div>
    </div>}
    {error && <p role="alert" className="text-red-800">{error}</p>}
    <InstalmentTable rows={data.instalments} />
  </section>;
}

/** Repayment date on an application. It can change until the application is decided. */
export function ApplicationRepaymentDay({ app, canEdit, onSaved }: { app: { id: string; status: string; repayment_day?: number | null }; canEdit: boolean; onSaved: () => unknown }) {
  const [value, set] = useState(app.repayment_day ?? undefined), [saved, keep] = useState(app.repayment_day ?? undefined), [note, tell] = useState(''), [busy, wait] = useState(false);
  const open = canEdit && ['SUBMITTED', 'UNDERWRITING', 'CONDITIONALLY_APPROVED'].includes(app.status);
  const save = async () => {
    wait(true);
    try { await apiFetch(`/credit/applications/${app.id}/repayment-day`, { method: 'POST', body: JSON.stringify({ repaymentDay: value ?? null }) }); keep(value); tell('Repayment date saved.'); await onSaved(); }
    catch (e: any) { tell(e.message); } finally { wait(false); }
  };
  return <div className="rounded-xl border border-[#DCE4F2] p-3"><b>Repayment date</b>
    {open ? <div className="mt-1 flex flex-wrap gap-2"><div className="min-w-0 flex-1"><RepaymentDaySelect value={value} onChange={(d) => { set(d); tell(''); }} /></div>
      {value !== saved && <button type="button" disabled={busy} onClick={save} className="rc-btn-primary rounded-xl px-4 py-2 font-bold disabled:opacity-50">Save</button>}</div>
      : <p>{saved ? ordinal(saved) + ' of each month' : 'Same day the loan starts'}</p>}
    {note && <p role="status" className="mt-1">{note}</p>}
  </div>;
}
