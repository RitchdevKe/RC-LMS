import { salaryLimitCents, manualSalaryLimit } from '../../../../server/src/domain/salaryBands';
import { PrivateSalary, SalaryEye, useSalaryPrivacy } from './SalaryPrivacy';
import {salaryMethod} from '../../components/PayrollDestination';
import { StaffHome } from './StaffHome';
import { AdvanceHistory } from './AdvanceHistory';
import { requestState, type Eligibility } from './advanceState';
import './staff.css';
import {type SalaryReport,STATEMENT_STATUSES} from '../../components/SalaryStatement';
import { CustomerCare } from '../../components/common/CustomerCare';
import { QaAdvanceLedger, type QaStatement } from '../../components/QaAdvanceLedger';
import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Calculator,
  CheckCircle2,
  PhoneCall,
  Smartphone,
} from 'lucide-react';
import { useVisibleRefresh } from '../../api/useVisibleRefresh';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes, maskId } from '../../types';
import { Badge } from '../../components/common/Badge';
import { ClientHelpDesk } from '../client/ClientHelpDesk';

function maskedDestination(value?: string, channel?: string) {
  if (!value) return 'Not set';
  const end = channel === 'BANK' ? value.slice(-4) : value.replace(/\D/g,'').slice(-3);
  return end ? '•••• ' + end : 'Not set';
}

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
  const [elig, setElig] = useState<Eligibility | null>(null);
  const [signIns, setSignIns] = useState<Array<{ id: string; audit_id: string | null; device: string; action: string; status: string; created_at: string }>>([]);
  const [qaStatements,setQaStatements] = useState<QaStatement[]>([]);
  const [salaryReport,setSalaryReport]=useState<SalaryReport | null>(null);
  const [historyReady, setHistoryReady] = useState(false);
  const [history, setHistory] = useState<any[]>([]);
  const [profile, setProfile] = useState<any | null>(null);
  const [snapshots, setSnapshots] = useState<any[]>([]);
  const [requestNationalId, setRequestNationalId] = useState('');
  const [amountKes, setAmountKes] = useState(0);
  const salaryPrivacy = useSalaryPrivacy(activeNav + ':' + (elig?.snapshotId || ''));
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
    setCalcSalaryKes(null);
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
      const needsReport = activeNav==='employee:history' && user.portal==='EMPLOYEE'
        && res.history.some(h=>STATEMENT_STATUSES.includes(h.status));
      const report=needsReport ? await apiFetch<SalaryReport>('/employee/salary-statement').catch(()=>null) : null;
      if (version !== latestLoad.current) return;
      setSalaryReport(report);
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
  const requestCard = useRef<HTMLDivElement>(null);
  useEffect(() => {
    loadData();
  }, [user.userId, activeNav]);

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
      <div className="rounded-2xl border border-[#DCE4F2] bg-white p-10 text-center text-xs text-[#4A5878]">
        {err ? <div role="alert">{err}<button type="button" className="mx-auto mt-3 block rounded-lg border p-2" onClick={() => loadData()}>Retry</button></div> : <span role="status">Loading employee workspace…</span>}
      </div>
    );
  }

  const tiers:number[]=(elig.tierCents ?? []).map((v:number)=>v/100);
  const minimumKes = elig.minimumRequestCents / 100;
  const maximumKes = elig.maximumRequestCents / 100;
  const cents = Math.round(amountKes * 100);
  const fee = Math.round(cents * elig.feeBps / 10000);
  const wholePayout = elig.payoutChannel!=='MPESA' || (cents-fee)%100===0;
  const validAmount = wholePayout && tiers.includes(amountKes) && cents / 100 === amountKes && amountKes >= minimumKes && amountKes <= maximumKes;
  const state = requestState(elig, historyReady, !!err, user.isPreview);
  const next = (id:string) => id === 'retry' ? void loadData() : onNavigate(id);
  const requestDisabled = submitting || !state.open || !validAmount || !/^[0-9]{1,20}$/.test(requestNationalId);
  const quote = {
    snapshotId: elig.snapshotId,
    feeBps: elig.feeBps,
    payoutDestination: profile?.payout_channel + ':' + profile?.payout_account,
  };
  const terms = JSON.stringify({quote, cents});
  const reviewing = review === terms && state.open && validAmount;
  const sourceLabel = (s: any) => {
    if (s.id === elig.snapshotId) return 'Used for your advance limit';
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(s.period_label)) return 'Non-calendar period · excluded from limit';
    return s.period_label > elig.currentPeriod ? 'Future payroll · excluded from limit' : 'Previous payroll';
  };

  const requestPanel = (
    <section className="min-w-0 space-y-3 break-words text-sm text-[#162E6E]">
      <h2 className="text-lg font-bold">{receipt ? 'Request received' : reviewing ? 'Review your advance' : 'Request salary advance'}</h2>
      {elig.snapshotId && !receipt && <p>Limit <strong>{formatKes(elig.salaryLimitCents)}</strong> · Available <strong>{formatKes(elig.availableLimitCents)}</strong></p>}
      {receipt ? (
        <div role="status" className="space-y-3 rounded-xl bg-emerald-50 p-4 text-emerald-900">
          <p><CheckCircle2 className="inline h-4 w-4" /> Reference <strong>{receipt}</strong></p>
          <p>Check the payout status in My Advances. A request receipt does not confirm payment.</p>
          <button type="button" className="w-full rounded-xl border border-current font-semibold" onClick={() => onNavigate('employee:history')}>Track in My Advances</button>
        </div>
      ) : !state.open ? (
        <div role="status" className="space-y-2 rounded-xl bg-amber-50 p-4 text-amber-950">
          <h3 className="font-bold">{state.title}</h3>
          <p>{state.detail}</p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {state.action && <button type="button" className="staff-primary" onClick={()=>next(state.route)}>{state.action}</button>}
          {state.route!=='employee:support' && state.route!=='retry' && state.action && <button type="button" className="staff-link block" onClick={()=>onNavigate('employee:support')}>Get help</button>}
          </div>
        </div>
      ) : (
        <>
          <p>Requests open on the {elig.windowStartDay}th–{elig.windowEndDay}th, Nairobi time. Your employer deducts the advance from your pay.</p>
          <p>{elig.smeName} · Payroll {elig.periodLabel || 'unavailable'}</p>
          {requestError && <div role="alert" className="rounded-xl bg-rose-50 p-3 text-rose-900">
            <p>{requestError}</p>
            {/identity/i.test(requestError)
              ? <button type="button" className="staff-link" onClick={()=>onNavigate('employee:profile')}>Check your payroll ID</button>
              : <button type="button" className="staff-link" onClick={()=>onNavigate('employee:history')}>Check history before retrying</button>}
          </div>}
          {review && !reviewing && <p role="alert">Eligibility or payout details changed. Please review again.</p>}
          {!reviewing && (
            <div className="space-y-3">
              <label className="block font-semibold">Choose an advance amount in KES 1,000 steps
                <select required aria-label="Requested advance in KES" disabled={!elig.eligible || !tiers.length}
                  className="mt-1 w-full rounded-xl border bg-white px-3 py-3 text-base" value={validAmount ? amountKes : ''}
                  onChange={e=>{setAmountKes(Number(e.target.value)); setReview(null);}}>
                  <option value="">Select amount</option>
                  {tiers.map(tier=>{const fractional=elig.payoutChannel==='MPESA' && Math.round(tier*elig.feeBps/100)%100!==0;
                    return <option key={tier} value={tier} disabled={fractional}>{formatKes(tier*100)}{fractional?' · M-Pesa requires whole shillings':''}</option>;})}
                </select>
              </label>
              {!tiers.length && <p role="status">No amount fits your current limit.</p>}
              <label className="block font-semibold">National ID number
                <input className="mt-1 w-full rounded-xl border px-3 py-3 text-base" type="password" inputMode="numeric" autoComplete="off"
                  disabled={!elig.eligible} required maxLength={20} value={requestNationalId}
                  onChange={e => {setRequestError(''); setRequestNationalId(e.target.value.replace(/[^0-9]/g, ''));}} />
              </label>
            </div>
          )}
          {validAmount && <dl className="space-y-2 rounded-xl bg-[#F1F6FF] p-3">
            {[
              ['Advance to repay', formatKes(cents)],
              ['Processing fee (' + elig.feeBps / 100 + '%)', formatKes(fee)],
              ['You receive', formatKes(cents - fee)],
              ['Payout to', profile?.payout_channel + ' ' + maskedDestination(profile?.payout_account,profile?.payout_channel)],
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
  const salaryKes = Math.max(0, calcSalaryKes ?? (salaryPrivacy.visible ? elig.netSalaryCents / 100 : 0));
  const netCents=Math.round(salaryKes*100);
  const needsApproval=manualSalaryLimit(netCents);
  const capKes = salaryLimitCents(netCents,netCents===elig.netSalaryCents?elig.salaryLimitCents:0)/100;
  const transferKes = tiers.filter(tier=>(elig.payoutChannel!=='MPESA'||Math.round(tier*elig.feeBps/100)%100===0) && tier<=capKes && tier>=minimumKes && tier<=maximumKes).at(-1) ?? 0;
  const editable = state.open && !submitting && !reviewing && !receipt && !requestError;
  const canTransfer = editable && transferKes > 0;
  const calculatorFee = Math.round(capKes * 100 * elig.feeBps / 10000);

  return (
    <div className="staff-workspace space-y-4">
      {activeNav === 'employee:dashboard' && <h1 className="sr-only">Staff home</h1>}
      {windowSimulatorEnabled && <div className="flex flex-wrap items-center gap-2 rounded-xl border bg-white p-2 text-xs">
        <strong>Window simulator</strong>
        {['LIVE','16','10'].map(d=><button type="button" key={d} aria-pressed={simDay===d}
          className={simDay===d?'staff-primary':'staff-link'} disabled={submitting||ussdBusy}
          onClick={()=>{setSimDay(d);setReview(null);setRequestNationalId('');loadData(d);}}>
          {d==='LIVE'?'Live':'Day '+d}</button>)}
      </div>}
      {err && <div role="alert" className="flex flex-wrap items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-900">
        <AlertCircle size={18}/> {err}
        <button type="button" className="staff-link" onClick={()=>loadData()}>Retry</button>
      </div>}
      {activeNav === 'employee:dashboard' && <StaffHome elig={elig} state={state} history={history} navigate={next}/>}
      {activeNav === 'employee:eligibility' && (
        <div className="staff-advance">
          <div ref={requestCard} className="staff-panel" tabIndex={-1}>
            {requestPanel}
          </div>
          <section className="staff-panel staff-sim">
            <h2><Calculator size={20}/> Advance simulator</h2>
            <p>Explore how net salary affects your ceiling. Estimates never change your payroll or approved limit.</p>
            {elig.snapshotId && <div className="staff-private">
              <span>Confirmed net salary · {salaryPrivacy.visible ? formatKes(elig.netSalaryCents) : '••••••'}</span>
              <SalaryEye visible={salaryPrivacy.visible} show={on=>{setCalcSalaryKes(null);salaryPrivacy.show(on);}}/>
            </div>}
            <label>Monthly net salary (KES)
              <input type="number" aria-label="Simulated monthly net salary in KES" inputMode="decimal" step="0.01" min={0}
                placeholder="Enter an estimate" value={salaryKes || ''} onChange={e=>setCalcSalaryKes(Number(e.target.value))}/>
            </label>
            {calcSalaryKes!==null && salaryPrivacy.visible && elig.snapshotId && <button type="button" className="staff-link" onClick={()=>setCalcSalaryKes(null)}>Use confirmed salary</button>}
            {salaryKes>0 && !capKes && <p>{needsApproval?'A manually approved limit is required above KES 100,000.':'The minimum monthly net salary is KES 10,000.'}</p>}
            {capKes>0 && !elig.feeBps && <p>Employer rate missing. Fee and payout estimates are unavailable.</p>}
            {capKes > 0 && !!elig.feeBps && <dl>
              <div><dt>Salary limit</dt><dd>{formatKes(capKes*100)}</dd></div>
              <div><dt>Fee at ceiling ({elig.feeBps/100}%)</dt><dd>{formatKes(calculatorFee)}</dd></div>
              <div><dt>Net at ceiling</dt><dd>{formatKes(capKes*100-calculatorFee)}</dd></div>
            </dl>}
            <div aria-live="polite">
              {canTransfer ? <p>Highest permitted amount within this estimate <strong>{formatKes(transferKes*100)}</strong>. Review the actual fee and net payout in your request.</p>
                : <p><strong>Estimate only. </strong>{receipt?'Track the request in History.':requestError?'Check the request message before continuing.':submitting?'Sending your request…':reviewing?'Select Edit request to change the amount.':!state.open?state.detail:!salaryKes?'Enter a salary or reveal your confirmed pay to calculate an amount.':'No permitted amount fits this estimate.'}</p>}
            </div>
            {canTransfer && <button type="button" className="staff-primary" onClick={()=>{
              setAmountKes(transferKes);
              requestCard.current?.querySelector('select')?.focus({preventScroll:true});
              requestCard.current?.scrollIntoView({block:'start'});
            }}>Use amount in request</button>}
          </section>
        </div>
      )}

      {/* 3. USSD CHANNEL (*658*3#) */}
      {activeNav === 'employee:ussd' && (
        <div className="grid gap-5 lg:grid-cols-12">
          <div className="lg:col-span-6 rounded-2xl border-2 border-[#7BE495] bg-[#162E6E] p-6 text-white shadow-xl">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <PhoneCall className="h-5 w-5 text-[#7BE495]" />
                <span className="text-base font-bold">Staff USSD menu</span>
              </div>
              <button
                type="button"
                disabled={ussdBusy || !!user.isPreview || (!!ussdScreen && ussdType==="CON")} onClick={startUssd}
                className="rounded-xl bg-[#7BE495] px-4 py-1.5 text-xs font-extrabold text-[#162E6E]"
              >
                Start portal session
              </button>
            </div>

            <div role="status" aria-live="polite" className="min-h-48 break-words rounded-2xl border border-white/15 bg-[#0F1B3D] p-4 font-mono-num text-xs text-emerald-300 whitespace-pre-wrap">
              {ussdScreen ||
                'Start here with your Staff profile. For handset requests, dial *658*3# from your registered mobile.'}
            </div>

            {ussdScreen && ussdType === 'CON' && (
              <form onSubmit={sendUssdStep} className="mt-4 flex flex-wrap gap-2">
                <input
                  aria-label={identityPrompt ? 'National ID number' : 'USSD reply'} type={identityPrompt ? 'password' : 'text'} autoComplete="off" inputMode={identityPrompt ? 'numeric' : 'decimal'} maxLength={identityPrompt ? 20 : 18} disabled={ussdBusy} value={ussdInput}
                  onChange={(e) => setUssdInput(e.target.value)}
                  placeholder={identityPrompt ? 'National ID number' : 'Enter option or amount'}
                  className="flex-1 rounded-xl border border-white/25 w-full min-w-0 bg-white px-3.5 py-2.5 text-base text-[#162E6E]"
                />
                <button
                  type="submit" disabled={ussdBusy || !ussdInput.trim()}
                  className="rounded-xl bg-[#17803A] px-5 py-2.5 text-xs font-bold text-white"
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

          <div className={'lg:col-span-6 rounded-2xl border border-[#DCE4F2] bg-white p-5 text-xs space-y-3' + (elig.permitUser ? ' order-first' : '')}>
            <h2 className="flex items-center gap-2 text-sm font-bold text-[#162E6E]">
              <Smartphone className="h-4 w-4 text-[#17803A]" /> Dial *658*3# on your phone
            </h2>
            <div className="rounded-xl bg-[#F7F9FE] p-3.5 border border-[#DCE4F2] space-y-2">
              <p>Use your confirmed payroll number and enter your National ID. Handset-only approvals require a call from that number.</p>
              <p><strong>1. Access salary advance</strong> to check your limit, request an advance or view recent advances. Requests are open from the 15th to the 20th.</p>
              <p>On your phone, dial *658*3# and choose <strong>2. Working Capital</strong> to apply or repay, or <strong>3. Payroll financing</strong> for registration. Use the authorised account holder's registered phone and ID.</p>
              <p>In the portal session, select <strong>2. Repay Working Capital</strong> or <strong>3. Request payroll overdraft</strong> to send an amount for manual review. Keep the case reference for follow-up in Support.</p>
              <p className="font-bold">Review the amount before confirming. A salary advance requested here can create a payment instruction.</p>
            </div>
          </div>
        </div>
      )}

      {/* 4. HISTORY & STATEMENTS */}
      {activeNav === 'employee:history' && (
        <>
          {!historyReady ? <p role="status">{err ? 'History unavailable. Refresh to retry.' : 'Loading advance history…'}</p> :
            <AdvanceHistory rows={history} report={salaryReport} download={downloadStatement}
              help={()=>onNavigate('employee:support')} refresh={()=>loadData()} request={()=>onNavigate('employee:eligibility')}/>}
          {historyReady && qaStatements.length>0 && <details className="staff-panel">
            <summary>QA statements</summary>
            <QaAdvanceLedger records={qaStatements} download={record=>downloadStatement(record.advance_no+'_statement.json',record)}/>
          </details>}
        </>
      )}

      {activeNav === 'employee:profile' && (
        <div className="grid gap-5 text-xs">
          <button type="button" className="justify-self-start rounded-lg border px-3 py-2" onClick={() => loadData()}>Refresh profile</button>
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-[#162E6E]">
                Employment &amp; payout
              </h2>
              <button
                type="button"
                onClick={() => setMasked((m) => !m)}
                className="rounded-lg border border-[#DCE4F2] px-2.5 py-1 text-[11px] font-semibold text-[#162E6E]"
              >
                {masked ? 'Show ID' : 'Hide ID'}
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-xl bg-[#F7F9FE] p-4 border border-[#DCE4F2]">
              <div>
                <div className="text-[#4A5878]">Full Name</div>
                <div className="font-bold text-[#162E6E]">{profile?.full_name}</div>
              </div>
              <div>
                <div className="text-[#4A5878]">Employee Code</div>
                <div className="font-mono-num font-bold">{profile?.employee_code}</div>
              </div>
              <div>
                <div className="text-[#4A5878]">National ID</div>
                <div className="font-mono-num font-bold">
                  {maskId(profile?.national_id, masked)}
                </div>
              </div>
              <div>
                <div className="text-[#4A5878]">Mobile Number</div>
                <div className="font-mono-num font-bold">{maskedDestination(profile?.phone)}</div>
              </div>
              <div>
                <div className="text-[#4A5878]">Employment status</div><div className="font-bold">{profile?.status}</div>
              </div>
              <div>
                <div className="text-[#4A5878]">Salary advance channel</div>
                <div className="font-bold text-[#17803A]">{elig.payoutReady ? profile?.payout_channel : 'Not set'}</div>
              </div>
              <div>
                <div className="text-[#4A5878]">Salary advance destination</div>
                <div className="font-mono-num font-bold">{maskedDestination(profile?.payout_account,profile?.payout_channel)}</div>
              </div>
              {profile?.salaryDestination&&<div className="col-span-full break-words">
                <div className="text-[#4A5878]">Salary payment method</div>
                <strong>{salaryMethod(profile.salaryDestination.channel)} {profile.salaryDestination.bank} · {maskedDestination(profile.salaryDestination.account,profile.salaryDestination.channel)}</strong>
              </div>}
            </div>
          </div>

          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-2.5">
            <h2 className="text-sm font-bold text-[#162E6E]">
              Confirmed salary history
            </h2>
            {snapshots.length === 0 && <p>No confirmed salary snapshots yet.</p>}
            {snapshots.map((s) => (
              <div
                key={s.id}
                className="grid min-w-0 gap-2 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3 sm:grid-cols-[1fr_auto]"
              >
                <div className="min-w-0">
                  <p className={s.id === elig.snapshotId ? 'font-bold text-emerald-800' : 'text-[#4A5878]'}>{sourceLabel(s)}</p>
                  <div className="font-bold text-[#162E6E]">Period {s.period_label}</div>
                  <div className="text-[#4A5878]">Effective: {s.effective_date}</div>
                  <details className="mt-2"><summary className="cursor-pointer py-2 font-semibold">Confirmed roster source</summary>
                    <div>Snapshot: {s.id}</div><div>Roster: {s.roster_period_id}</div>
                    <div>Confirmed by: {s.approved_by || 'Unrecorded'}</div><div>Confirmed at: {s.confirmed_at || 'Unrecorded'}</div>
                  </details>
                </div>
                <div className="flex items-center justify-between gap-2 sm:block sm:text-right">
                  <div className="font-mono-num font-bold text-[#162E6E]">
                    <PrivateSalary cents={s.net_salary_cents}/>
                  </div>
                  <Badge>{s.employee_status}</Badge>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {activeNav === 'employee:security' && (
        <section className="rounded-2xl border border-[#DCE4F2] bg-white p-5 text-xs">
          <h2 className="font-display text-sm font-bold">Security &amp; sign-in activity</h2>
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
          <div className="lg:col-span-6 rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
            <p className="text-sm text-[#162E6E]"><CustomerCare/></p>
            <h2 className="text-sm font-bold text-[#162E6E]">Help with salary advances</h2>
            <div className="rounded-xl bg-[#F7F9FE] p-3 border border-[#DCE4F2]">
              <div className="font-bold text-[#162E6E]">How is my advance limit calculated?</div>
              <p className="mt-1 text-[#4A5878]">
                MKASH uses the monthly net pay confirmed by {elig.smeName}. See the bands under How my limit works on Home. Request in KES 1,000 steps.
              </p>
            </div>
            <div className="rounded-xl bg-[#F7F9FE] p-3 border border-[#DCE4F2]">
              <div className="font-bold text-[#162E6E]">When can I request an advance?</div>
              <p className="mt-1 text-[#4A5878]">
                Between the 15th and 20th of each month via this portal or by dialing *658*3#.
              </p>
            </div>
            <div className="rounded-xl bg-[#F7F9FE] p-3 border border-[#DCE4F2]">
              <div className="font-bold text-[#162E6E]">How is repayment handled?</div>
              <p className="mt-1 text-[#4A5878]">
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
