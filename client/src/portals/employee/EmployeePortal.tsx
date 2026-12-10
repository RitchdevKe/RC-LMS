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
  const [elig, setElig] = useState<any | null>(null);
  const [signIns, setSignIns] = useState<Array<{ id: string; audit_id: string | null; device: string; action: string; status: string; created_at: string }>>([]);
  const [historyReady, setHistoryReady] = useState(false);
  const [history, setHistory] = useState<any[]>([]);
  const [profile, setProfile] = useState<any | null>(null);
  const [snapshots, setSnapshots] = useState<any[]>([]);
  const [supportCases, setSupportCases] = useState<any[]>([]);
  const [requestNationalId, setRequestNationalId] = useState('');
  const [amountKes, setAmountKes] = useState(0);
  const [calcSalaryKes, setCalcSalaryKes] = useState<number | null>(null);
  const [windowSimulatorEnabled, setWindowSimulatorEnabled] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const pendingKey = useRef<{amount: number; key: string} | null>(null);
  const latestLoad = useRef(0);
  const [simDay, setSimDay] = useState<string>('LIVE');
  const [masked, setMasked] = useState(true);
  const [msg, setMsg] = useState<string | null>(null);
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
  const [supportSubject, setSupportSubject] = useState('');
  const [supportDesc, setSupportDesc] = useState('');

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
        history: any[];
        employeeProfile: any;
        snapshots: any[];
        supportCases: any[];
      }>(`/employee/me${qs}`);
      if (version !== latestLoad.current) return;
      setErr(null);
      setElig(res.eligibility);
      setSignIns(res.signIns);
      setWindowSimulatorEnabled(res.windowSimulatorEnabled);
      setHistory(res.history || []);
      setHistoryReady(true);
      setProfile(res.employeeProfile || null);
      setSnapshots(res.snapshots || []);
      setSupportCases(res.supportCases || []);
    } catch (e: unknown) {
      if (version === latestLoad.current) setErr(e instanceof Error ? e.message : 'Failed to load eligibility');
    }
  };

  useVisibleRefresh(() => loadData(undefined, true));
  useEffect(() => { setMasked(true); }, [activeNav, user.userId]);
  const historyView = activeNav === 'employee:history' || activeNav === 'employee:statements' || activeNav === 'employee:profile' || activeNav === 'employee:snapshots' || activeNav === 'employee:security' ? activeNav : '';
  useEffect(() => {
    loadData();
  }, [user.userId, historyView]);

  const submitAdvance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    if (pendingKey.current?.amount !== amountKes) pendingKey.current = {amount: amountKes, key: crypto.randomUUID()};
    setMsg(null);
    setErr(null);
    try {
      const res = await apiFetch<{ advance: any; eligibility: any }>(
        '/employee/salary-advance/request',
        {
          method: 'POST',
          body: JSON.stringify({
            amountKes,
            idempotencyKey: pendingKey.current.key,
            nationalId: requestNationalId.trim(),
            channel: 'EMPLOYEE_PORTAL',
            overrideDayOfMonth: simDay !== 'LIVE' ? Number(simDay) : undefined,
          }),
        }
      );
      setMsg(
        `Request ${res.advance.advance_no} received. Net payout of ${formatKes(res.advance.net_payout_cents)} to ${res.advance.payout_destination} is pending settlement.`
      );
      pendingKey.current = null;
      setRequestNationalId('');
      setAmountKes(0);
      setElig(res.eligibility);
      await loadData();
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Request declined');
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

  const minimumKes = elig.minimumRequestCents / 100;
  const maximumKes = elig.maximumRequestCents / 100;
  const requestDisabled = submitting || !elig.eligible || amountKes < minimumKes || amountKes > maximumKes;
  const identityField = <label className="block font-semibold text-[#310264]">National ID number
    <input className="mt-1 w-full rounded-xl border px-3 py-2" type="password" inputMode="numeric" autoComplete="off"
      pattern="[0-9]{1,20}" required maxLength={20} value={requestNationalId} onChange={e=>setRequestNationalId(e.target.value)} />
  </label>;
  const estFeeKes = Math.round(amountKes * 100 * elig.feeBps / 10000) / 100;
  const salaryKes = Math.max(0, calcSalaryKes ?? elig.netSalaryCents / 100);
  const capKes = Math.floor(salaryKes / 3);
  const calculatorFeeKes = Math.round(capKes * 100 * elig.feeBps / 10000) / 100;
  const estNetKes = Math.max(0, amountKes - estFeeKes);
  const totalReceivedCents = history.filter(h => ['DISBURSED','EMPLOYER_OVERDUE','SETTLED_BY_PAYROLL_NETTING','SETTLED_BY_EMPLOYER_REMITTANCE'].includes(h.status)).reduce((s, h) => s + (h.net_payout_cents || 0), 0);

  return (
    <div className="staff-workspace space-y-5">
      {/* Top Employee Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-xl font-extrabold text-[#310264]">
            Employee Salary Advance — {elig.employeeName}
          </h1>
          <p className="text-xs text-[#5B4D72]">
            Employer Programme: <strong>{elig.smeName}</strong> • Roster Period:{' '}
            <strong>{elig.periodLabel}</strong> • Payout:{' '}
            <strong>
              {profile?.payout_channel}: {profile?.payout_account}
            </strong>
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
        <strong>Employer-Backed Salary Advance (Product Boundary):</strong>{' '}
        {elig.employerObligorNotice}
      </div>

      {msg && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs font-medium text-emerald-800">
          <CheckCircle2 className="h-4 w-4 shrink-0" /> {msg}
        </div>
      )}
      {err && (
        <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-medium text-rose-800">
          <AlertCircle className="h-4 w-4 shrink-0" /> {err}
        </div>
      )}

      {/* 1. DASHBOARD > OVERVIEW */}
      {activeNav === 'employee:dashboard' && (
        <div className="space-y-5">
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
            <MetricCard
              label="Confirmed Net Salary"
              value={formatKes(elig.netSalaryCents)}
              tone="purple"
            />
            <MetricCard
              label="One-Third (1/3) Cap"
              value={formatKes(elig.oneThirdLimitCents)}
              tone="magenta"
            />
            <MetricCard
              label="Available Now"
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
                Automated Eligibility Rule Verification
              </h2>
              <div className="space-y-2.5 text-xs">
                {[
                  {
                    rule: 'Employer Programme Active',
                    pass: true,
                    detail: `${elig.smeName} is active & enrolled`,
                  },
                  {
                    rule: 'Employee Roster Status',
                    pass: elig.employeeStatus === 'ACTIVE',
                    detail: `Current status: ${elig.employeeStatus}`,
                  },
                  {
                    rule: 'Monthly Net Salary Snapshot Confirmed',
                    pass: !!elig.snapshotId,
                    detail: `${formatKes(elig.netSalaryCents)} (${elig.periodLabel})`,
                  },
                  {
                    rule: '15th–20th Monthly Request Window',
                    pass: elig.withinWindow,
                    detail: `Nairobi Day ${elig.currentDayOfMonth} (Window: ${elig.windowStartDay}th–${elig.windowEndDay}th)`,
                  },
                  {
                    rule: 'Available 1/3 Net Salary Limit',
                    pass: elig.availableLimitCents > 0,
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
              <h2 className="mb-1 text-sm font-bold text-[#310264]">
                Quick Salary Advance Request (Auto-Approved)
              </h2>
              <p className="mb-3 text-[11px] text-[#5B4D72]">
                Pre-approved by {elig.smeName}. A confirmed request is sent for settlement.
              </p>
              <form onSubmit={submitAdvance} className="space-y-3 text-xs">
                {identityField}
                <p>Request range: {formatKes(elig.minimumRequestCents)} to {formatKes(elig.maximumRequestCents)}.</p>
                <input
                  type="number"
                  min={minimumKes}
                  max={maximumKes}
                  step="0.01" required aria-label="Requested advance in KES" value={amountKes || ''}
                  onChange={(e) => setAmountKes(Number(e.target.value))}
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2.5 font-mono-num text-base font-bold text-[#310264]"
                />
                <div className="grid grid-cols-3 gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3">
                  <div>
                    <div className="text-[#5B4D72]">Requested</div>
                    <div className="font-mono-num font-bold text-[#310264]">
                      KES {amountKes.toLocaleString()}
                    </div>
                  </div>
                  <div>
                    <div className="text-[#5B4D72]">Fee ({elig.feeBps / 100}%)</div>
                    <div className="font-mono-num font-bold text-[#A30653]">
                      KES {estFeeKes.toLocaleString()}
                    </div>
                  </div>
                  <div>
                    <div className="text-[#5B4D72]">Net Payout</div>
                    <div className="font-mono-num font-bold text-[#087F8C]">
                      KES {estNetKes.toLocaleString()}
                    </div>
                  </div>
                </div>
                <button
                  type="submit" disabled={requestDisabled || !requestNationalId.trim()}
                  className="rc-btn-orange disabled:opacity-50 w-full rounded-xl py-2.5 font-semibold"
                >
                  Confirm fee and request advance
                </button>
              </form>
            </div>
          </div>
        </div>
      )}

      {/* 2. ADVANCES > REQUEST NOW & 1/3 CALCULATOR */}
      {(activeNav === 'employee:eligibility' || activeNav === 'employee:calculator') && (
        <div className="grid gap-5 lg:grid-cols-12">
          {activeNav === 'employee:eligibility' && <div className="lg:col-span-12 rounded-2xl border border-[#E6E0F0] bg-white p-5">
            <h2 className="mb-1 text-sm font-bold text-[#310264]">
              Request Salary Advance (Auto-Approved Within Rules)
            </h2>
            <p className="mb-4 text-[11px] text-[#5B4D72]">
              Pre-approved by {elig.smeName}. Eligible requests within the 15th–20th window are processed
              through the employer programme after settlement confirmation.
            </p>

            {!elig.eligible && (
              <div className="mb-4 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
                <strong>Currently Ineligible:</strong> {elig.reasons.join(' ')}
              </div>
            )}

            <form onSubmit={submitAdvance} className="space-y-4 text-xs">
              {identityField}
              <div>
                <label className="mb-1 block font-bold text-[#310264]">
                  Requested Advance Amount (KES)
                </label>
                <input
                  type="number"
                  min={minimumKes}
                  max={maximumKes}
                  value={amountKes || ''} required step="0.01"
                  onChange={(e) => setAmountKes(Number(e.target.value))}
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2.5 font-mono-num text-sm font-bold text-[#310264]"
                />
              </div>

              <div className="grid grid-cols-3 gap-3 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3.5">
                <div>
                  <div className="text-[#5B4D72]">Requested</div>
                  <div className="font-mono-num font-bold text-[#310264]">
                    KES {amountKes.toLocaleString()}
                  </div>
                </div>
                <div>
                  <div className="text-[#5B4D72]">Processing Fee ({elig.feeBps / 100}%)</div>
                  <div className="font-mono-num font-bold text-[#A30653]">
                    KES {estFeeKes.toLocaleString()}
                  </div>
                </div>
                <div>
                  <div className="text-[#5B4D72]">Net Payout to {profile?.payout_channel}</div>
                  <div className="font-mono-num font-bold text-[#F86805]">
                    KES {estNetKes.toLocaleString()}
                  </div>
                </div>
              </div>

              <button
                type="submit" disabled={requestDisabled || !requestNationalId.trim()}
                className="rc-btn-orange disabled:opacity-50 w-full rounded-xl py-2.5 font-semibold"
              >
                Confirm Fee Disclosure & Request Advance
              </button>
            </form>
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
                  min={3000}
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
            <button type="button" className="mt-3 rounded-lg border px-3 py-2" onClick={() => {setAmountKes(Math.min(capKes, maximumKes)); onNavigate('employee:eligibility');}}>Use amount in request</button>
          </div>}
        </div>
      )}

      {/* 3. USSD CHANNEL (*658*3#) */}
      {activeNav === 'employee:ussd' && (
        <div className="grid gap-5 lg:grid-cols-12">
          <div className="lg:col-span-6 rounded-2xl border-2 border-[#FE9A02] bg-[#310264] p-6 text-white shadow-xl">
            <div className="mb-4 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <PhoneCall className="h-5 w-5 text-[#FE9A02]" />
                <span className="text-base font-bold">USSD Channel Simulator (*658*3#)</span>
              </div>
              <button
                type="button"
                disabled={ussdBusy} onClick={startUssd}
                className="rounded-xl bg-[#FE9A02] px-4 py-1.5 text-xs font-extrabold text-[#310264]"
              >
                Dial *658*3#
              </button>
            </div>

            <div className="min-h-48 rounded-2xl border border-white/15 bg-[#1A0D2E] p-4 font-mono-num text-xs text-emerald-300 whitespace-pre-wrap">
              {ussdScreen ||
                'Press "Dial *658*3#" to launch an interactive USSD session bound to your mobile number...'}
            </div>

            {ussdScreen && ussdType === 'CON' && (
              <form onSubmit={sendUssdStep} className="mt-4 flex gap-2">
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
              <div>
                <strong>1. Identity Binding:</strong> This portal uses the employee profile for your signed-in account (
                {profile?.phone}) at {elig.smeName}.
              </div>
              <div>
                <strong>2. Real-Time Rule Check:</strong> Checks the 15th–20th window, active
                status, and 1/3 net salary limit from the same canonical backend engine as the web
                portal.
              </div>
              <div>
                <strong>3. Transparent Disclosure:</strong> Displays the exact processing fee and
                net payout before you press <code>1</code> to accept.
              </div>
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
          {!historyReady ? <p role="status">{err ? 'History unavailable. Refresh to retry.' : 'Loading advance history…'}</p> : history.length === 0 ? (
            <p className="text-xs text-[#5B4D72]">No Salary Advances requested yet.</p>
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
                      <td data-label="Status" className="px-3 py-2.5">
                        <Badge>{h.status}</Badge>
                      </td>
                      <td data-label="Receipt" className="px-3 py-2.5 text-right">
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
            <div className="grid grid-cols-2 gap-3 rounded-xl bg-[#FAF8FD] p-4 border border-[#E6E0F0]">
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
                <div className="font-bold text-[#087F8C]">{profile?.payout_channel}</div>
              </div>
              <div>
                <div className="text-[#5B4D72]">Payout Destination</div>
                <div className="font-mono-num font-bold">{profile?.payout_account}</div>
              </div>
            </div>
          </div>}

          {activeNav === 'employee:snapshots' && <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-2.5">
            <h2 className="text-sm font-bold text-[#310264]">
              Immutable Monthly Net Salary Snapshots
            </h2>
            {snapshots.length === 0 && <p>No confirmed salary snapshots yet.</p>}
            {snapshots.map((s) => (
              <div
                key={s.id}
                className="flex items-center justify-between rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3"
              >
                <div>
                  <div className="font-bold text-[#310264]">Period {s.period_label}</div>
                  <div className="text-[#5B4D72]">Effective: {s.effective_date}</div>
                  <details className="mt-2"><summary className="cursor-pointer py-2 font-semibold">Confirmed roster source</summary>
                    <div>Snapshot: {s.id}</div><div>Roster: {s.roster_period_id}</div>
                    <div>Confirmed by: {s.approved_by || 'Unrecorded'}</div><div>Confirmed at: {s.confirmed_at || 'Unrecorded'}</div>
                  </details>
                </div>
                <div className="text-right">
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
          <p className="my-2">Sign-in method: account password. One-time passwords are not enabled.</p>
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

          <div className="lg:col-span-6 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3">
            <h2 className="text-sm font-bold text-[#310264]">Submit Support Enquiry</h2>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                await apiFetch('/operations/support-cases', {
                  method: 'POST',
                  body: JSON.stringify({
                    category: 'SALARY_ADVANCE',
                    subject: supportSubject,
                    description: supportDesc,
                  }),
                });
                setSupportSubject('');
                setSupportDesc('');
                setMsg('Support enquiry submitted to MKASH Support Desk.');
                loadData();
              }}
              className="space-y-3"
            >
              <input
                required
                placeholder="Subject"
                value={supportSubject}
                onChange={(e) => setSupportSubject(e.target.value)}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
              />
              <textarea
                required
                rows={3}
                placeholder="Describe your question or issue"
                value={supportDesc}
                onChange={(e) => setSupportDesc(e.target.value)}
                className="w-full rounded-xl border border-[#E6E0F0] p-3"
              />
              <button
                type="submit"
                className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold"
              >
                Send to Support Desk
              </button>
            </form>
            {supportCases.map((c) => (
              <div key={c.id} className="rounded-xl border border-[#E6E0F0] p-3">
                <div className="flex justify-between font-bold text-[#310264]">
                  <span>
                    {c.case_no} — {c.subject}
                  </span>
                  <Badge>{c.status}</Badge>
                </div>
                <p className="mt-1 text-[#5B4D72]">{c.description}</p>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
