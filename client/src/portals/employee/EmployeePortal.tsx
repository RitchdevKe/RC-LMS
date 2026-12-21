import {StatementButton} from '../../components/LoanStatement';
import { CustomerCare } from '../../components/common/CustomerCare';
import { QaAdvanceLedger, type QaStatement } from '../../components/QaAdvanceLedger';
import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Calculator,
  CheckCircle2,
  Download,
  PhoneCall,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { useVisibleRefresh } from '../../api/useVisibleRefresh';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes, maskId } from '../../types';
import { Badge } from '../../components/common/Badge';
import { ClientHelpDesk } from '../client/ClientHelpDesk';
import { MetricCard } from '../../components/common/MetricCard';

function downloadStatement(filename: string, statement: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(statement, null, 2)], {type: 'application/json'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const EmployeePortal: React.FC<{ user: AuthUser; activeNav: string; onNavigate: (id: string) => void }> = ({
  user,
  activeNav, onNavigate,
}) => {
  const unavailable=useRef<HTMLDialogElement>(null);
  const [elig, setElig] = useState<any | null>(null);
  const [signIns, setSignIns] = useState<Array<{ id: string; audit_id: string | null; device: string; action: string; status: string; created_at: string }>>([]);
  const [qaStatements,setQaStatements] = useState<QaStatement[]>([]);
  const [historyReady, setHistoryReady] = useState(false);
  const [history, setHistory] = useState<any[]>([]);
  const [profile, setProfile] = useState<any | null>(null);
  const [snapshots, setSnapshots] = useState<any[]>([]);
  const [requestNationalId, setRequestNationalId] = useState('');
  const [amountKes, setAmountKes] = useState(0);
  const [calcSalaryKes, setCalcSalaryKes] = useState<number | null>(null);
  const [windowSimulatorEnabled, setWindowSimulatorEnabled] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const pendingKey = useRef<{amount: number; key: string} | null>(null);
  const latestLoad = useRef(0);
  const [simDay, setSimDay] = useState<string>('LIVE');
  const [masked, setMasked] = useState(true);
  const [review, setReview] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [requestError, setRequestError] = useState('');
  useEffect(() => {
    setRequestNationalId('');
    setReview(null);
    setReceipt(null);
    setRequestError('');
  }, [activeNav, user.userId]);
  const [err, setErr] = useState<string | null>(null);

  // USSD *658*3# interactive session state
  const [identityPrompt, setIdentityPrompt] = useState(false);
  const [ussdSession, setUssdSession] = useState<string | null>(null);
  const [ussdBusy, setUssdBusy] = useState(false);
  const [ussdQuote, setUssdQuote] = useState<string | null>(null);
  const [ussdSeq, setUssdSeq] = useState('');
  const [ussdInput, setUssdInput] = useState('');
  const [ussdScreen, setUssdScreen] = useState<string | null>(null);
  const [ussdType, setUssdType] = useState<'CON' | 'END'>('CON');

  useEffect(() => {
    setUssdScreen(null);
    setUssdInput('');
    setUssdSeq('');
    setUssdQuote(null);
    setUssdSession(null);
    setIdentityPrompt(false);
  }, [activeNav, user.userId]);

  const loadData = async (dayOverride?: string, background = false) => {
    const version = ++latestLoad.current;
    if (!background) setHistoryReady(false);
    const activeSim = dayOverride ?? simDay;
    const qs = activeSim !== 'LIVE' ? `?dayOfMonth=${activeSim}` : '';
    try {
      const res = await apiFetch<{
        signIns: typeof signIns;
        windowSimulatorEnabled: boolean;
        eligibility: any;
        qaStatements: QaStatement[];
        history: any[];
        employeeProfile: any;
        snapshots: any[];
      }>(`/employee/me${qs}`);
      if (version !== latestLoad.current) return;
      setErr(null);
      setElig(res.eligibility);
      setSignIns(res.signIns);
      setWindowSimulatorEnabled(res.windowSimulatorEnabled);
      setQaStatements(res.qaStatements || []);
      setHistory(res.history || []);
      setHistoryReady(true);
      setProfile(res.employeeProfile || null);
      setSnapshots(res.snapshots || []);
    } catch (e: unknown) {
      if (version === latestLoad.current) setErr(e instanceof Error ? e.message : 'Failed to load eligibility');
    }
  };

  useVisibleRefresh(() => loadData(undefined, true));
  useEffect(() => { setMasked(true); }, [activeNav, user.userId]);
  const historyView = activeNav === 'employee:eligibility' || activeNav === 'employee:history' || activeNav === 'employee:statements' || activeNav === 'employee:profile' || activeNav === 'employee:snapshots' || activeNav === 'employee:security' ? activeNav : '';
  useEffect(() => {
    loadData();
  }, [user.userId, historyView]);

  const submitAdvance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (requestDisabled || !review || review !== terms) return;
    setSubmitting(true);
    if (pendingKey.current?.amount !== amountKes) pendingKey.current = {amount: amountKes, key: crypto.randomUUID()};
    setRequestError('');
    setErr(null);
    try {
      const res = await apiFetch<{ advance: any; eligibility: any }>(
        '/employee/salary-advance/request',
        {
          method: 'POST',
          body: JSON.stringify({
            amountKes,
            quote,
            idempotencyKey: pendingKey.current.key,
            nationalId: requestNationalId.trim(),
            channel: 'EMPLOYEE_PORTAL',
            overrideDayOfMonth: simDay !== 'LIVE' ? Number(simDay) : undefined,
          }),
        }
      );
      setReceipt(res.advance.advance_no);
      setReview(null);
      pendingKey.current = null;
      setRequestNationalId('');
      setAmountKes(0);
      setElig(res.eligibility);
      await loadData();
    } catch (e: unknown) {
      setReview(null);
      setRequestNationalId('');
      setRequestError(e instanceof Error ? e.message : 'Check My Advances before retrying.');
      await loadData(undefined, true);
    } finally { setSubmitting(false); }
  };

  const startUssd = async () => {
    if (ussdBusy) return;
    setUssdBusy(true);
    setUssdQuote(null);
    setUssdSession(null);
    setIdentityPrompt(false);
    setUssdScreen(null);
    setUssdSeq('');
    setUssdInput('');
    setErr(null);
    try {
      const res = await apiFetch<{ type: 'CON' | 'END'; screen: string; stage?: string; sessionId?: string; quoteId?: string }>('/employee/ussd', {
        method: 'POST',
        body: JSON.stringify({
          inputSequence: '',
          overrideDayOfMonth: simDay !== 'LIVE' ? Number(simDay) : undefined,
        }),
      });
      setIdentityPrompt(res.stage === 'IDENTITY');
      setUssdType(res.type);
      setUssdScreen(res.screen);
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Failed to start USSD session');
    } finally { setUssdBusy(false); }
  };

  const sendUssdStep = async (e: React.FormEvent) => {
    e.preventDefault();
    if (ussdBusy || !ussdInput.trim()) return;
    if (ussdInput.includes('*')) {setErr('Enter one menu option or amount at a time.'); return;}
    setUssdBusy(true);
    const nextSeq = ussdSeq ? `${ussdSeq}*${ussdInput.trim()}` : ussdInput.trim();

    setErr(null);
    try {
      const res = await apiFetch<{ type: 'CON' | 'END'; screen: string; stage?: string; sessionId?: string; quoteId?: string }>('/employee/ussd', {
        method: 'POST',
        body: JSON.stringify({
          inputSequence: identityPrompt ? '' : nextSeq,
          nationalId: identityPrompt ? ussdInput.trim() : undefined,
          sessionId: ussdSession,
          quoteId: ussdQuote,
          overrideDayOfMonth: simDay !== 'LIVE' ? Number(simDay) : undefined,
        }),
      });
      setUssdType(res.type);
      setUssdScreen(res.screen);
      if (res.sessionId) setUssdSession(res.sessionId);
      setIdentityPrompt(false);
      setUssdSeq(identityPrompt ? '' : nextSeq);
      setUssdInput('');
      setUssdQuote(res.quoteId ?? null);
      if (res.type === 'END') {
        loadData();
      }
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'USSD step failed');
    } finally { setUssdBusy(false); }
  };

  if (!elig) {
    return (
      <div className="rounded-2xl border border-[#E6E0F0] bg-white p-10 text-center text-xs text-[#5B4D72]">
        {err ? <div role="alert">{err}<button type="button" className="mx-auto mt-3 block rounded-lg border p-2" onClick={() => loadData()}>Retry</button></div> : 'Loading employee workspace…'}
      </div>
    );
  }

  const tiers:number[]=(elig.tierCents ?? []).map((v:number)=>v/100);
  const minimumKes = elig.minimumRequestCents / 100;
  const maximumKes = elig.maximumRequestCents / 100;
  const cents = Math.round(amountKes * 100);
  const fee = Math.round(cents * elig.feeBps / 10000);
  const validAmount = tiers.includes(amountKes) && cents / 100 === amountKes && amountKes >= minimumKes && amountKes <= maximumKes;
  const requestDisabled = submitting || !historyReady || !!err || !elig.eligible || !validAmount || !/^[0-9]{1,20}$/.test(requestNationalId);
  const quote = {
    snapshotId: elig.snapshotId,
    feeBps: elig.feeBps,
    payoutDestination: profile?.payout_channel + ':' + profile?.payout_account,
  };
  const terms = JSON.stringify({quote, cents});
  const reviewing = review === terms && elig.eligible;
  const sourceLabel = (s: any) => {
    if (s.id === elig.snapshotId) return 'Used for your advance limit';
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(s.period_label)) return 'Non-calendar period · excluded from limit';
    return s.period_label > elig.currentPeriod ? 'Future payroll · excluded from limit' : 'Previous payroll';
  };
  const unavailableReason=elig.reasons[0] || 'We could not confirm your eligibility. Refresh your dashboard to try again.';
  const requestPanel = (
    <section className="min-w-0 space-y-3 break-words text-sm text-[#310264]">
      <h2 className="text-lg font-bold">{receipt ? 'Request received' : reviewing ? 'Review your advance' : 'Request salary advance'}</h2>
      {receipt ? (
        <div role="status" className="space-y-3 rounded-xl bg-emerald-50 p-4 text-emerald-900">
          <p><CheckCircle2 className="inline h-4 w-4" /> Reference <strong>{receipt}</strong></p>
          <p>Check the payout status in My Advances. A request receipt does not confirm payment.</p>
          <button type="button" className="w-full rounded-xl border border-current font-semibold" onClick={() => onNavigate('employee:history')}>Track in My Advances</button>
        </div>
      ) : !elig.eligible ? (
        <div role="status" className="space-y-2 rounded-xl bg-amber-50 p-4 text-amber-950">
          <h3 className="font-bold">Salary advance unavailable</h3>
          <p>{unavailableReason}</p>
          <CustomerCare/>
        </div>
      ) : (
        <>
          <p>{elig.smeName} · Payroll {elig.periodLabel || 'unavailable'}</p>
          {requestError && <p role="alert" className="text-rose-800">{requestError}</p>}
          {review && !reviewing && <p role="alert">Eligibility or payout details changed. Please review again.</p>}
          {!reviewing && (
            <div className="space-y-3">
              <label className="block font-semibold">Choose an advance amount
                <select required aria-label="Requested advance in KES" disabled={!elig.eligible || !tiers.length}
                  className="mt-1 w-full rounded-xl border bg-white px-3 py-3 text-base" value={validAmount ? amountKes : ''}
                  onChange={e=>{setAmountKes(Number(e.target.value)); setReview(null);}}>
                  <option value="">Select amount</option>
                  {tiers.map(tier=><option key={tier} value={tier}>{formatKes(tier*100)}</option>)}
                </select>
              </label>
              {!tiers.length && <p role="status">No available tier fits your current limit.</p>}
              <label className="block font-semibold">National ID number
                <input className="mt-1 w-full rounded-xl border px-3 py-3 text-base" type="password" inputMode="numeric" autoComplete="off"
                  disabled={!elig.eligible} required maxLength={20} value={requestNationalId}
                  onChange={e => setRequestNationalId(e.target.value.replace(/[^0-9]/g, ''))} />
              </label>
            </div>
          )}
          {validAmount && <dl className="space-y-2 rounded-xl bg-[#FAF5FD] p-3">
            {[
              ['Advance to repay', formatKes(cents)],
              ['Processing fee (' + elig.feeBps / 100 + '%)', formatKes(fee)],
              ['You receive', formatKes(cents - fee)],
              ['Payout to', quote.payoutDestination],
            ].map(([label,value]) => <div key={label} className="flex flex-wrap justify-between gap-1"><dt>{label}</dt><dd className="min-w-0 font-bold">{value}</dd></div>)}
          </dl>}
          {reviewing ? <form onSubmit={submitAdvance} className="space-y-3">
            <p>By confirming, you accept the fee and recovery of {formatKes(cents)} through your employer. Payout is subject to settlement.</p>
            <button type="submit" disabled={requestDisabled} className="rc-btn-orange w-full rounded-xl py-3 font-semibold disabled:opacity-50">{submitting ? 'Submitting…' : 'Confirm and request advance'}</button>
            <button type="button" disabled={submitting} className="w-full rounded-xl border" onClick={() => setReview(null)}>Edit request</button>
          </form> : <button type="button" disabled={requestDisabled} className="rc-btn-orange w-full rounded-xl py-3 font-semibold disabled:opacity-50"
            onClick={() => {setRequestError(''); setReview(terms);}}>Review request</button>}
        </>
      )}
    </section>
  );
  const salaryKes = Math.max(0, calcSalaryKes ?? elig.netSalaryCents / 100);
  const capKes = Math.floor(salaryKes / 3);
  const transferKes = tiers.filter(tier=>tier<=capKes).at(-1) ?? 0;
  const calculatorFeeKes = Math.round(capKes * 100 * elig.feeBps / 10000) / 100;
  const totalReceivedCents = history.filter(h => ['DISBURSED','EMPLOYER_OVERDUE','SETTLED_BY_PAYROLL_NETTING','SETTLED_BY_EMPLOYER_REMITTANCE'].includes(h.status)).reduce((s, h) => s + (h.net_payout_cents || 0), 0);

  return (
    <div className="staff-workspace space-y-5">
      {/* Top Employee Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-xl font-extrabold text-[#310264]">
            Salary advance · {elig.employeeName}
          </h1>
          <p className="text-xs text-[#5B4D72]">
            <strong>{elig.smeName}</strong> · {elig.snapshotId ? 'Payroll ' + elig.periodLabel : 'Awaiting confirmed payroll'}
            {profile?.payout_account && <> · {profile.payout_channel} ending in {String(profile.payout_account).slice(-4)}</>}

          </p>
        </div>

        {/* QA Date Window Toggle to demonstrate SA-02 (15th-20th) vs SA-03 (Outside window) */}
        {windowSimulatorEnabled && <div className="flex items-center gap-2 rounded-xl border border-[#E6E0F0] bg-white px-3 py-1.5 text-xs">
          <span className="font-semibold text-[#5B4D72]">Window Simulator:</span>
          {['LIVE', '16', '10'].map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => {
                setSimDay(d);
                loadData(d);
              }}
              className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold ${
                simDay === d ? 'bg-[#310264] text-white' : 'bg-[#F6F4FA] text-[#310264]'
              }`}
            >
              {d === 'LIVE' ? `Live (Day ${elig.currentDayOfMonth})` : `Day ${d}`}
            </button>
          ))}
        </div>}
      </div>

      {/* Product Boundary Banner (Section 6.3) */}
      <div className="rounded-xl border border-[#310264]/20 bg-[#FAF5FD] p-3.5 text-xs text-[#310264]">
        <ShieldCheck className="mr-1.5 inline h-4 w-4 text-[#9403AC]" />
        Your employer handles repayment through payroll. Requests open from the 15th to the 20th, Nairobi time.
      </div>

      {err && (
        <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-medium text-rose-800">
          <AlertCircle className="h-4 w-4 shrink-0" /> {err}
          <button type="button" className="ml-auto underline" onClick={() => loadData()}>Retry</button>
        </div>
      )}

      {/* 1. DASHBOARD > OVERVIEW */}
      {activeNav === 'employee:dashboard' && (
        <div className="space-y-5">
          <section className="space-y-3 rounded-2xl bg-[#310264] p-4 text-white">
            <p className="text-xs font-semibold text-purple-100">{elig.eligible ? 'Available to request' : 'Requests unavailable'}</p>
            {elig.eligible
              ? <p className="text-2xl font-bold">{formatKes(elig.maximumRequestCents)}</p>
              : <p className="text-sm">{unavailableReason}</p>}
            <dialog ref={unavailable} aria-labelledby="unavailable-title" aria-describedby="unavailable-detail"
              className="m-auto w-[calc(100%-2rem)] max-w-sm rounded-3xl bg-white p-6 text-[#310264] shadow-xl backdrop:bg-black/50">
              <div className="flex items-center gap-3">
                <AlertCircle aria-hidden="true" className="h-7 w-7 shrink-0 text-red-600"/>
                <h2 id="unavailable-title" className="text-lg font-bold">Salary advance unavailable</h2>
              </div>
              <p className="my-4 break-words text-sm leading-relaxed text-[#514561]" id="unavailable-detail">{unavailableReason}</p>
              <div className="text-sm"><CustomerCare/></div>
              <button type="button" className="mt-5 w-full rounded-xl bg-[#310264] py-3 font-semibold text-white"
                onClick={()=>unavailable.current?.close()}>Dismiss</button>
            </dialog>
            <div className="grid gap-2 sm:grid-cols-2">
              <button type="button" className="rounded-xl bg-white px-3 py-3 font-bold text-[#310264]" onClick={() => elig.eligible ? onNavigate('employee:eligibility') : unavailable.current?.showModal()}>Request salary advance</button>
              <button type="button" className="rounded-xl border border-white/60 px-3 py-3 font-semibold" onClick={() => onNavigate('employee:snapshots')}>View salary source</button>
            </div>
          </section>
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
            <MetricCard
              label="Confirmed Net Salary"
              value={elig.snapshotId ? formatKes(elig.netSalaryCents) : 'Awaiting payroll'}
              tone="purple"
            />
            <MetricCard
              label="One-Third (1/3) Cap"
              value={formatKes(elig.oneThirdLimitCents)}
              tone="magenta"
            />
            <MetricCard
              label="Remaining limit"
              value={formatKes(elig.availableLimitCents)}
              tone="teal"
            />
            <MetricCard
              label="Access Window (15th–20th)"
              value={elig.withinWindow ? 'OPEN' : 'CLOSED'}
              tone={elig.withinWindow ? 'teal' : 'orange'}
            />
            <MetricCard
              label="Processing Fee Rate"
              value={`${(elig.feeBps / 100).toFixed(2)}%`}
              tone="orange"
            />
            <MetricCard
              label="Cumulative Net Received"
              value={formatKes(totalReceivedCents)}
              tone="purple"
            />
          </div>

          <div className="grid gap-5 lg:grid-cols-12">
            {/* Live Rule Checklist */}
            <div className="lg:col-span-6 rounded-2xl border border-[#E6E0F0] bg-white p-5">
              <h2 className="mb-3 text-sm font-bold text-[#310264]">
                Eligibility checks
              </h2>
              <div className="space-y-2.5 text-xs">
                {[
                  {
                    rule: 'Employer Programme Active',
                    pass: elig.employerActive,
                    detail: elig.employerActive ? 'Enrolled and active' : unavailableReason,
                  },
                  {
                    rule: 'Salary advance product',
                    pass: elig.productActive,
                    detail: elig.productActive ? 'Active' : 'Currently unavailable',
                  },
                  {
                    rule: 'Payout details',
                    pass: elig.payoutReady,
                    detail: elig.payoutReady ? 'Recorded by Payroll' : 'Ask Payroll to update your payout details.',
                  },
                  {
                    rule: 'Employee Roster Status',
                    pass: elig.employeeStatus === 'ACTIVE' && elig.rosterApproved,
                    detail: elig.rosterApproved ? 'Confirmed for advances' : 'No confirmed roster authorising advances',
                  },
                  {
                    rule: 'Monthly Net Salary Snapshot Confirmed',
                    pass: !!elig.snapshotId,
                    detail: elig.snapshotId ? formatKes(elig.netSalaryCents) + ' · ' + elig.periodLabel : 'No applicable confirmed payroll',
                  },
                  {
                    rule: '15th–20th Monthly Request Window',
                    pass: elig.withinWindow,
                    detail: `Nairobi Day ${elig.currentDayOfMonth} (Window: ${elig.windowStartDay}th–${elig.windowEndDay}th)`,
                  },
                  {
                    rule: 'Available 1/3 Net Salary Limit',
                    pass: maximumKes > 0 && maximumKes >= minimumKes,
                    detail: `${formatKes(elig.availableLimitCents)} remaining of ${formatKes(
                      elig.oneThirdLimitCents
                    )}`,
                  },
                ].map((r) => (
                  <div
                    key={r.rule}
                    className="flex items-center justify-between rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3"
                  >
                    <div>
                      <div className="font-bold text-[#310264]">{r.rule}</div>
                      <div className="text-[#5B4D72]">{r.detail}</div>
                    </div>
                    <Badge tone={r.pass ? 'teal' : 'red'}>{r.pass ? 'PASS' : 'BLOCKED'}</Badge>
                  </div>
                ))}
              </div>
            </div>

            {/* Quick Request Card on Dashboard */}
            <div className="lg:col-span-6 rounded-2xl border border-[#E6E0F0] bg-white p-5">
              {requestPanel}
            </div>
          </div>
        </div>
      )}

      {/* 2. ADVANCES > REQUEST NOW & 1/3 CALCULATOR */}
      {(activeNav === 'employee:eligibility' || activeNav === 'employee:calculator') && (
        <div className="grid gap-5 lg:grid-cols-12">
          {activeNav === 'employee:eligibility' && <div className="lg:col-span-12 rounded-2xl border border-[#E6E0F0] bg-white p-5">
            {requestPanel}
            <button type="button" className="mt-3 rounded-lg border px-3 py-2" onClick={() => onNavigate('employee:calculator')}>Open calculator</button>
          </div>}

          {activeNav === 'employee:calculator' && <div className="lg:col-span-12 rounded-2xl border border-[#E6E0F0] bg-white p-5">
            <h2 className="mb-2 flex items-center gap-2 text-sm font-bold text-[#310264]">
              <Calculator className="h-4 w-4 text-[#9403AC]" /> 1/3 Net Salary Eligibility
              Simulator
            </h2>
            <p className="mb-3 text-xs text-[#5B4D72]">
              Test how the confirmed 1/3 net salary rule and processing fee work across different
              monthly net salary amounts.
            </p>
            <div className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-semibold text-[#310264]">
                  Simulated Monthly Net Salary (KES)
                </label>
                <input
                  type="number"
                  aria-label="Simulated monthly net salary in KES" inputMode="decimal" step="0.01" min={0}
                  value={salaryKes || ''}
                  onChange={(e) => setCalcSalaryKes(Number(e.target.value))}
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num font-bold"
                />
              </div>
              <div className="rounded-xl bg-[#FAF8FD] p-3.5 border border-[#E6E0F0] space-y-2">
                <div className="flex justify-between">
                  <span>One-Third (1/3) Ceiling:</span>
                  <strong className="font-mono-num text-[#310264]">
                    KES {capKes.toLocaleString()}
                  </strong>
                </div>
                <div className="flex justify-between">
                  <span>Fee at Full Ceiling ({elig.feeBps / 100}%):</span>
                  <strong className="font-mono-num text-[#A30653]">
                    KES{' '}
                    {calculatorFeeKes.toLocaleString()}
                  </strong>
                </div>
                <div className="flex justify-between border-t border-[#E6E0F0] pt-2">
                  <span>Net Cash Payout:</span>
                  <strong className="font-mono-num text-[#087F8C]">
                    KES{' '}
                    {(
                      capKes -
                      calculatorFeeKes
                    ).toLocaleString()}
                  </strong>
                </div>
              </div>
            </div>
            <p aria-live="polite" className="mt-3 text-sm font-semibold">
              {transferKes > 0 && transferKes >= minimumKes
                ? 'Amount to carry into the request after applying your limit: ' + formatKes(Math.round(transferKes * 100))
                : 'No amount within your permitted request range.'}
            </p>
            <button type="button" disabled={!transferKes || transferKes < minimumKes} className="mt-3 rounded-lg border px-3 py-2 disabled:opacity-50" onClick={() => {setAmountKes(transferKes); onNavigate('employee:eligibility');}}>Use amount in request</button>
          </div>}
        </div>
      )}

      {/* 3. USSD CHANNEL (*658*3#) */}
      {activeNav === 'employee:ussd' && (
        <div className="grid gap-5 lg:grid-cols-12">
          <div className="lg:col-span-6 rounded-2xl border-2 border-[#FE9A02] bg-[#310264] p-6 text-white shadow-xl">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <PhoneCall className="h-5 w-5 text-[#FE9A02]" />
                <span className="text-base font-bold">USSD · *658*3#</span>
              </div>
              <button
                type="button"
                disabled={ussdBusy} onClick={startUssd}
                className="rounded-xl bg-[#FE9A02] px-4 py-1.5 text-xs font-extrabold text-[#310264]"
              >
                Dial *658*3#
              </button>
            </div>

            <div role="status" aria-live="polite" className="min-h-48 break-words rounded-2xl border border-white/15 bg-[#1A0D2E] p-4 font-mono-num text-xs text-emerald-300 whitespace-pre-wrap">
              {ussdScreen ||
                'Press "Dial *658*3#" to start with your signed-in Staff profile.'}
            </div>

            {ussdScreen && ussdType === 'CON' && (
              <form onSubmit={sendUssdStep} className="mt-4 flex flex-wrap gap-2">
                <input
                  aria-label={identityPrompt ? 'National ID number' : 'USSD reply'} type={identityPrompt ? 'password' : 'text'} autoComplete="off" inputMode={identityPrompt ? 'numeric' : 'decimal'} maxLength={identityPrompt ? 20 : 18} disabled={ussdBusy} value={ussdInput}
                  onChange={(e) => setUssdInput(e.target.value)}
                  placeholder={identityPrompt ? 'National ID number' : 'Enter option or amount'}
                  className="flex-1 rounded-xl border border-white/25 bg-white/10 px-3.5 py-2.5 text-xs text-white placeholder-white/50 focus:outline-none"
                />
                <button
                  type="submit" disabled={ussdBusy || !ussdInput.trim()}
                  className="rounded-xl bg-[#F86805] px-5 py-2.5 text-xs font-bold text-white"
                >
                  Send
                </button>
                <button type="button" disabled={ussdBusy} className="rounded-xl border border-white/30 px-3" onClick={async () => {
                  setUssdBusy(true);
                  try {
                    await apiFetch('/employee/ussd', {method:'POST', body:JSON.stringify({cancelSession:true, sessionId:ussdSession})});
                    setUssdInput(''); setUssdSeq(''); setUssdSession(null); setUssdQuote(null); setIdentityPrompt(false); setUssdType('END'); setUssdScreen('Session cancelled.');
                  } catch {setErr('Could not cancel the session. Please retry.');} finally {setUssdBusy(false);}
                }}>Cancel</button>
              </form>
            )}
          </div>

          <div className="lg:col-span-6 rounded-2xl border border-[#E6E0F0] bg-white p-5 text-xs space-y-3">
            <h2 className="flex items-center gap-2 text-sm font-bold text-[#310264]">
              <Smartphone className="h-4 w-4 text-[#087F8C]" /> How USSD *658*3# Works
            </h2>
            <div className="rounded-xl bg-[#FAF8FD] p-3.5 border border-[#E6E0F0] space-y-2">
              <p>When dialing from your phone, use your confirmed payroll roster number and enter your National ID. This portal uses your signed-in Staff profile.</p>
              <p><strong>1. Access salary advance</strong> to check your limit, request an advance or view recent advances. Requests are open from the 15th to the 20th.</p>
              <p>On your phone, dial *658*3# and choose <strong>2. Working Capital</strong> to apply or repay, or <strong>3. Payroll financing</strong> for registration. Use the authorised account holder's registered phone and ID.</p>
              <p>In this portal, select <strong>2. Repay Working Capital</strong> or <strong>3. Request payroll overdraft</strong> to send an amount for manual review. Keep the case reference for follow-up in Support.</p>
              <p className="font-bold">Review the amount before confirming. A salary advance requested here can create a payment instruction.</p>
            </div>
          </div>
        </div>
      )}

      {/* 4. HISTORY & STATEMENTS */}
      {(activeNav === 'employee:history' || activeNav === 'employee:statements') && (
        <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h2 className="text-sm font-bold text-[#310264]">
                {activeNav === 'employee:statements' ? 'Advance statements' : 'My salary advances'}
              </h2>
              <p className="text-[11px] text-[#5B4D72]">
                Repayment is managed under your employer&apos;s ({elig.smeName}) arrangement. You
                are the beneficiary, not the primary obligor.
              </p>
            </div>
          </div>
          <button type="button" className="mb-3 mr-2 rounded-lg border px-3 py-2" onClick={() => loadData()}>Refresh history</button>
          {activeNav === 'employee:statements' && historyReady && history.length > 0 && <button type="button" className="mb-3 rounded-lg border px-3 py-2"
            onClick={() => downloadStatement('my-advance-statements.json', history)}>Download all statements</button>}
          {historyReady && <QaAdvanceLedger records={qaStatements} download={record=>downloadStatement(record.advance_no+'_statement.json',record)} />}
          {!historyReady ? <p role="status">{err ? 'History unavailable. Refresh to retry.' : 'Loading advance history…'}</p> : history.length === 0 ? (
            <p className="text-xs text-[#5B4D72]">{qaStatements.length ? 'No production salary advances.' : 'No Salary Advances requested yet.'}</p>
          ) : (
            <div className="overflow-x-auto">
              <table data-staff-history="true" className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[11px] uppercase text-[#5B4D72]">
                    <th className="px-3 py-2">Advance No</th>
                    <th className="px-3 py-2">Channel</th>
                    <th className="px-3 py-2">Salary Snapshot</th>
                    <th className="px-3 py-2">Requested</th>
                    <th className="px-3 py-2">Fee</th>
                    <th className="px-3 py-2">Net payout</th>
                    <th className="px-3 py-2">Provider Ref</th>
                    <th className="px-3 py-2">Payout journal</th>
                    <th className="px-3 py-2">Repayment</th>
                    <th className="px-3 py-2">Status</th>
                    <th className="px-3 py-2 text-right">Receipt</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E6E0F0]">
                  {history.map((h) => (
                    <tr key={h.id}>
                      <td data-label="Advance No" className="px-3 py-2.5 font-mono-num font-bold text-[#310264]">
                        {h.advance_no}
                      </td>
                      <td data-label="Channel" className="px-3 py-2.5">{h.channel}</td>
                      <td data-label="Salary Snapshot" className="px-3 py-2.5 font-mono-num">
                        {formatKes(h.net_salary_snapshot_cents)}
                        <div>{h.salary_period}</div>
                      </td>
                      <td data-label="Requested" className="px-3 py-2.5 font-mono-num">
                        {formatKes(h.requested_amount_cents)}
                      </td>
                      <td data-label="Fee" className="px-3 py-2.5 font-mono-num">
                        {formatKes(h.processing_fee_cents)}
                      </td>
                      <td data-label="Net payout" className="px-3 py-2.5 font-mono-num font-bold text-[#F86805]">
                        {formatKes(h.net_payout_cents)}
                      </td>
                      <td data-label="Provider Ref" className="px-3 py-2.5 font-mono-num">{h.provider_ref || '—'}</td>
                      <td data-label="Payout journal" className="px-3 py-2.5 font-mono-num">
                        {h.disbursement_journal_no || (h.status === 'REQUESTED' ? 'Awaiting settlement' : 'No linked journal')}
                        {h.disbursement_journal_status === 'REVERSED' && <div>Reversed</div>}
                      </td>
                      <td data-label="Repayment" className="px-3 py-2.5 [overflow-wrap:anywhere]">
                        {h.remaining_recovery_cents>0&&<div>Outstanding {formatKes(h.remaining_recovery_cents)}</div>}
                        {h.recovery_statement_ref && <div>{h.recovery_statement_ref}</div>}
                        {h.recovery_amount_cents != null && <div>{formatKes(h.recovery_amount_cents)}</div>}
                        {h.recovery_batch_no && <div>{h.recovery_batch_no}</div>}
                        {h.recovery_journal_no || h.payroll_netting_journal_no || (h.settlement_ref ? 'Journal unverified' : '—')}
                      </td>
                      <td data-label="Status" className="px-3 py-2.5">
                        <Badge>{h.status}</Badge>
                      </td>
                      <td data-label="Receipt" className="px-3 py-2.5 text-right">
                        <StatementButton id={h.id} advance account={(h as any).account_no}/>
                        <button
                          type="button"
                          aria-label={`Download statement for ${h.advance_no}`}
                          onClick={() => downloadStatement(`${h.advance_no}_statement.json`, h)}
                          className="inline-flex items-center gap-1 rounded-lg border border-[#E6E0F0] px-2.5 py-1 text-[11px] font-semibold text-[#310264]"
                        >
                          <Download className="h-3 w-3" /> JSON
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* 5 & 6. PROFILE, SALARY SNAPSHOTS & SECURITY */}
      {(activeNav === 'employee:profile' ||
        activeNav === 'employee:snapshots') && (
        <div className="grid gap-5 text-xs">
          <button type="button" className="justify-self-start rounded-lg border px-3 py-2" onClick={() => loadData()}>Refresh profile</button>
          {activeNav === 'employee:profile' && <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-[#310264]">
                Employment & Beneficiary Profile
              </h2>
              <button
                type="button"
                onClick={() => setMasked((m) => !m)}
                className="rounded-lg border border-[#E6E0F0] px-2.5 py-1 text-[11px] font-semibold text-[#310264]"
              >
                {masked ? 'Unmask ID' : 'Mask ID'}
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-xl bg-[#FAF8FD] p-4 border border-[#E6E0F0]">
              <div>
                <div className="text-[#5B4D72]">Full Name</div>
                <div className="font-bold text-[#310264]">{profile?.full_name}</div>
              </div>
              <div>
                <div className="text-[#5B4D72]">Employee Code</div>
                <div className="font-mono-num font-bold">{profile?.employee_code}</div>
              </div>
              <div>
                <div className="text-[#5B4D72]">National ID</div>
                <div className="font-mono-num font-bold">
                  {maskId(profile?.national_id, masked)}
                </div>
              </div>
              <div>
                <div className="text-[#5B4D72]">Mobile Number</div>
                <div className="font-mono-num font-bold">{profile?.phone}</div>
              </div>
              <div>
                <div className="text-[#5B4D72]">Employment status</div><div className="font-bold">{profile?.status}</div>
              </div>
              <div>
                <div className="text-[#5B4D72]">Payout Channel</div>
                <div className="font-bold text-[#087F8C]">{elig.payoutReady ? profile?.payout_channel : 'Not set'}</div>
              </div>
              <div>
                <div className="text-[#5B4D72]">Payout Destination</div>
                <div className="font-mono-num font-bold">{profile?.payout_account || 'Not set'}</div>
              </div>
            </div>
          </div>}

          {activeNav === 'employee:snapshots' && <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-2.5">
            <h2 className="text-sm font-bold text-[#310264]">
              Confirmed salary history
            </h2>
            {snapshots.length === 0 && <p>No confirmed salary snapshots yet.</p>}
            {snapshots.map((s) => (
              <div
                key={s.id}
                className="grid min-w-0 gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3 sm:grid-cols-[1fr_auto]"
              >
                <div className="min-w-0">
                  <p className={s.id === elig.snapshotId ? 'font-bold text-teal-800' : 'text-[#5B4D72]'}>{sourceLabel(s)}</p>
                  <div className="font-bold text-[#310264]">Period {s.period_label}</div>
                  <div className="text-[#5B4D72]">Effective: {s.effective_date}</div>
                  <details className="mt-2"><summary className="cursor-pointer py-2 font-semibold">Confirmed roster source</summary>
                    <div>Snapshot: {s.id}</div><div>Roster: {s.roster_period_id}</div>
                    <div>Confirmed by: {s.approved_by || 'Unrecorded'}</div><div>Confirmed at: {s.confirmed_at || 'Unrecorded'}</div>
                  </details>
                </div>
                <div className="flex items-center justify-between gap-2 sm:block sm:text-right">
                  <div className="font-mono-num font-bold text-[#310264]">
                    {formatKes(s.net_salary_cents)}
                  </div>
                  <Badge>{s.employee_status}</Badge>
                </div>
              </div>
            ))}
          </div>}
        </div>
      )}

      {activeNav === 'employee:security' && (
        <section className="rounded-2xl border border-[#E6E0F0] bg-white p-5 text-xs">
          <h2 className="font-display text-sm font-bold">Recent sign-in activity</h2>
          <p className="my-2">Enter your password, then verify your sign-in with a six-digit code. Never share your code.</p>
          <button type="button" className="rounded-lg border px-3 py-2" onClick={() => loadData()}>Refresh sign-in activity</button>
          {!historyReady ? <p role="status">{err ? 'Unable to load sign-ins. Refresh to retry.' : 'Loading sign-ins…'}</p> :
            signIns.length === 0 ? <p>No sign-ins recorded.</p> : signIns.map(event => (
              <article key={event.id} className="space-y-1 border-t py-3">
                <div className="flex items-center justify-between gap-2"><strong>{event.action}</strong><Badge>{event.status}</Badge></div>
                <time dateTime={event.created_at}>{new Date(event.created_at).toLocaleString('en-KE', {timeZone:'Africa/Nairobi'})} EAT</time>
                <details><summary className="cursor-pointer py-2">Sign-in details</summary>
                  <p>Device: {event.device || 'Unknown'}</p>
                  <p>Activity reference: {event.id}</p>
                  {event.audit_id && <p>Main audit reference: {event.audit_id}</p>}
                </details>
              </article>
            ))}
        </section>
      )}

      {/* 7. SUPPORT & FAQs */}
      {activeNav === 'employee:support' && (
        <div className="grid gap-5 lg:grid-cols-12 text-xs">
          <div className="lg:col-span-6 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3">
            <p className="text-sm text-[#310264]"><CustomerCare/></p>
            <h2 className="text-sm font-bold text-[#310264]">Salary Advance FAQs</h2>
            <div className="rounded-xl bg-[#FAF8FD] p-3 border border-[#E6E0F0]">
              <div className="font-bold text-[#310264]">How is my 1/3 limit calculated?</div>
              <p className="mt-1 text-[#5B4D72]">
                Strictly as 1/3 of the monthly net salary uploaded and confirmed by your employer (
                {elig.smeName}). Gross salary is never used.
              </p>
            </div>
            <div className="rounded-xl bg-[#FAF8FD] p-3 border border-[#E6E0F0]">
              <div className="font-bold text-[#310264]">When can I request an advance?</div>
              <p className="mt-1 text-[#5B4D72]">
                Between the 15th and 20th of each month via this portal or by dialing *658*3#.
              </p>
            </div>
            <div className="rounded-xl bg-[#FAF8FD] p-3 border border-[#E6E0F0]">
              <div className="font-bold text-[#310264]">How is repayment handled?</div>
              <p className="mt-1 text-[#5B4D72]">
                Your employer is the contractual obligor and deducts the advance from month-end net
                pay.
              </p>
            </div>
          </div>

          <div className="min-w-0 lg:col-span-6">
            <ClientHelpDesk key={user.userId} category="SALARY_ADVANCE" />
          </div>
        </div>
      )}
    </div>
  );
};
