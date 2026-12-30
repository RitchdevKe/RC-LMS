import { batchLabel, BatchStatus, canReleaseBatch, releaseStage } from '../../components/BatchStatus';
import { BatchPay } from '../../components/PayrollDestination';
import { PayrollBreakdown } from '../../components/PayrollQuote';
import { NumberField } from '../../components/common/NumberField';
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Users,
  CalendarClock,
  CheckCircle2,
  CreditCard,
  Play,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { useInitiatorMayApprove } from '../../hooks/useApprovalControls';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { MetricCard } from '../../components/common/MetricCard';
import { EmployerWorkforce } from './EmployerWorkforce';
import { Modal } from '../../components/common/Modal';

interface PayrollOpsModuleProps {
  activeNav: string;
  user?: AuthUser;
  payrollData: {
    batches: any[];
    drawdowns: any[];
    employerProfiles: any[];
    rosterPeriods: any[];
    statusHistory: any[];
  };
  onReload: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

function payTone(status: string): 'teal' | 'orange' | 'magenta' | 'purple' {
  if (['DISBURSED', 'SETTLED', 'PAID', 'CONFIRMED', 'ACTIVE'].includes(status)) return 'teal';
  if (['PREPARED', 'SME_APPROVED', 'RELEASE_PENDING', 'PARTIALLY_DISBURSED', 'PARTIALLY_PAID', 'PENDING', 'DRAFT'].includes(status))
    return 'orange';
  if (['FAILED', 'REJECTED', 'OVERDUE', 'RETURNED', 'FIRED', 'LEFT', 'SUSPENDED'].includes(status))
    return 'magenta';
  return 'purple';
}

function addDaysISO(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function nairobiTodayISO(): string {
  return new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function compute3ConstraintPreview(disbDateISO: string, nextPayrollISO: string) {
  if (!disbDateISO || !nextPayrollISO || nextPayrollISO <= disbDateISO) return null;
  const m30 = addDaysISO(disbDateISO, 30);
  const d = new Date(`${disbDateISO}T00:00:00Z`);
  const nextMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 24));
  const m24 = Number.isNaN(nextMonth.getTime()) ? disbDateISO : nextMonth.toISOString().slice(0, 10);
  const mBeforeNext = addDaysISO(nextPayrollISO, -1);

  const candidates = [
    { key: 'BEFORE_NEXT_PAYROLL', label: 'Day Before Next Payroll', date: mBeforeNext },
    { key: 'BEFORE_25TH_NEXT_MONTH', label: 'Before 25th Next Month', date: m24 },
    { key: 'WITHIN_30_DAYS', label: 'Within 30 Days', date: m30 },
  ].sort((a, b) => a.date.localeCompare(b.date));

  return {
    m30,
    m24,
    mBeforeNext,
    effectiveDate: candidates[0].date,
    controlling: candidates[0].label,
    controllingKey: candidates[0].key,
  };
}

function daysUntil(iso?: string | null): number | null {
  if (!iso) return null;
  const target = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(target.getTime())) return null;
  const todayISO = nairobiTodayISO();
  const [ty, tm, td] = todayISO.split('-').map(Number);
  const todayUTC = Date.UTC(ty, (tm || 1) - 1, td || 1);
  return Math.ceil((target.getTime() - todayUTC) / (1000 * 60 * 60 * 24));
}

export const PayrollOpsModule: React.FC<PayrollOpsModuleProps> = ({
  activeNav,
  user,
  payrollData,
  onReload,
  onNotify,
  onError,
}) => {
  const [workspace,setWorkspace] = useState<{id:string;review?:{period:string;revision:number;late:boolean}}>();
  const caps = user?.access?.capabilities;
  const canApprove = caps ? caps.canApprove : true;
  const canPay = caps ? caps.canPay : true;
  const sub = activeNav.split(':')[1] || 'batches';
  const batches = payrollData.batches || [];
  const drawdowns = payrollData.drawdowns || [];
  const employerProfiles = payrollData.employerProfiles || [];
  const rosterPeriods = payrollData.rosterPeriods || [];
  const statusHistory = payrollData.statusHistory || [];

  // 1. Batches Workbench State
  const [batchStatusFilter, setBatchStatusFilter] = useState('ALL');
  const [selectedBatchId, setSelectedBatchId] = useState<string>('');
  const [batchDetail, setBatchDetail] = useState<{ batch: any; lines: any[]; employerApprovers?: string[]; senders?: string[] } | null>(null);
  const [loadingLines, setLoadingLines] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const [refreshingBatches, setRefreshingBatches] = useState(false);

  // 2. Maturity Simulator & Manual Repayment Modal
  const [simDisbDate, setSimDisbDate] = useState(() => nairobiTodayISO());
  const [simNextPayroll, setSimNextPayroll] = useState(() => addDaysISO(nairobiTodayISO(), 28));
  const [repayModal, setRepayModal] = useState<any | null>(null);
  const [posting, setPosting] = useState(false);
  const [repayForm, setRepayForm] = useState({
    channel: 'BANK_TRANSFER' as 'BANK_TRANSFER' | 'MPESA' | 'CHEQUE',
    externalRef: '',
    amountKes: 0,
    valueDate: nairobiTodayISO(),
    proofNotes: '',
  });

  const filteredBatches = useMemo(() => {
    if (batchStatusFilter === 'ALL') return batches;
    return batches.filter((b) => b.status === batchStatusFilter);
  }, [batches, batchStatusFilter]);

  useEffect(() => {
    if (filteredBatches.length === 0) {
      setSelectedBatchId('');
      setBatchDetail(null);
      return;
    }
    if (!selectedBatchId || !filteredBatches.some((b) => b.id === selectedBatchId)) {
      setSelectedBatchId(filteredBatches[0].id);
    }
  }, [filteredBatches, selectedBatchId]);

  const selectedStatus = batches.find((b) => b.id === selectedBatchId)?.status;
  useEffect(() => {
    let current = true;
    setBatchDetail(null);
    if (sub !== 'batches' || !selectedBatchId) {
      setLoadingLines(false);
      return;
    }
    setLoadingLines(true);
    apiFetch<{ batch: any; lines: any[] }>(`/sme/payroll-batches/${selectedBatchId}`)
      .then((result) => { if (current) setBatchDetail(result); })
      .catch((error) => { if (current) onError(error instanceof Error ? error.message : 'Failed to load batch lines'); })
      .finally(() => { if (current) setLoadingLines(false); });
    return () => { current = false; };
  }, [sub, selectedBatchId, selectedStatus, payrollData]);

  // Metrics for Batches
  const batchMetrics = useMemo(() => {
    const totalFunded = batches.reduce((s, b) => s + Number(b.paid_payout_cents || 0), 0);
    const totalSaNetting = batches.reduce((s, b) => s + Number(b.paid_sa_cents || 0), 0);
    const actionable = batches.filter(releaseStage).length;
    const totalStaff = batches.reduce((s, b) => s + Number(b.paid_employee_count || 0), 0);
    return { totalFunded, totalSaNetting, actionable, totalStaff };
  }, [batches]);

  const simPreview = useMemo(
    () => compute3ConstraintPreview(simDisbDate, simNextPayroll),
    [simDisbDate, simNextPayroll]
  );

  const [confirmation,confirmPayouts]=useState<{batch:any;lines:any[]}|null>(null);
  const unpaid=batchDetail?.lines.filter(l=>l.payout_status!=='PAID')||[];
  const mobileOnly=unpaid.length>0&&unpaid.every(l=>l.payout_channel==='MPESA'&&l.net_payout_cents>=1000&&l.net_payout_cents%100===0);
  const preparerOk=useInitiatorMayApprove('PAYROLL_BATCH_RELEASE');
  const payBlocked=(()=>{
    const b=batchDetail?.batch;
    if(!b)return '';
    if(b.status==='PREPARED'){
      const who=batchDetail?.employerApprovers||[];
      return (who.length?who.join(' or '):'The employer')+' must approve this payroll first. This is done in the Payroll portal with their Payroll login, not in Main: open Payroll → Batches, then click Approve & Lock Batch.'
        +(who.length?'':' No one at this company can approve yet. Add an owner, director or payroll approver login.');
    }
    if(!user||user.isPreview)return 'Preview is view only. Sign in directly to pay.';
    if(!user.access?.capabilities.canApprove||!user.access?.capabilities.canPay)return 'Your role needs approve and pay permissions to send salaries.';
    if(user.userId===b.approved_by_sme)return 'You approved this payroll for the employer. Another Main approver must send it.';
    if(user.userId===b.prepared_by&&!preparerOk)return 'You prepared this payroll, so someone else must send it. '+(batchDetail?.senders?.length?batchDetail.senders.join(' or ')+' can do it now: sign in to Main, open this batch and click Approve & disburse salaries. ':'No one else in Main can send it yet. ')+'To send it yourself, a Super Admin can allow this in Settings → Approval Rules → Employer payroll batch release.';
    if(Number(b.pending_payment_reviews)>0)return 'Review the pending employer receipt first.';
    if(!mobileOnly)return 'M-Pesa can only pay whole-shilling amounts of KES 10 or more to M-Pesa numbers. Pay the others outside MKASH and record them below.';
    return '';
  })();
  const inFlight=unpaid.some(l=>['PENDING','TIMEOUT'].includes(l.b2c_status));
  useEffect(()=>{
    if(!inFlight||!selectedBatchId||releasing)return;
    let active=true;
    const timer=setInterval(async()=>{
      try{
        const result=await apiFetch<{batch:any;lines:any[]}>('/sme/payroll-batches/'+selectedBatchId);
        if(!active)return;
        setBatchDetail(result);
        if(!result.lines.some(l=>l.b2c_status==='PENDING'||l.b2c_status==='TIMEOUT'))void onReload();
      }catch{clearInterval(timer)}
    },8000);
    return ()=>{active=false;clearInterval(timer)};
  },[inFlight,selectedBatchId,releasing]);
  // A batch waiting on someone else moves on by itself: no need to reload the page.
  const waiting=!inFlight&&!releasing&&!confirmation&&['PREPARED','SME_APPROVED','RELEASE_PENDING'].includes(batchDetail?.batch.status);
  useEffect(()=>{
    if(!waiting||!selectedBatchId)return;
    let active=true;
    const refresh=async()=>{
      if(document.hidden)return;
      try{
        const result=await apiFetch<{batch:any;lines:any[]}>('/sme/payroll-batches/'+selectedBatchId);
        if(!active)return;
        const changed=result.batch.status!==batchDetail?.batch.status;
        setBatchDetail(result);
        if(changed)void onReload();
      }catch{/* The next check tries again. */}
    };
    const timer=setInterval(refresh,15000);
    window.addEventListener('focus',refresh);document.addEventListener('visibilitychange',refresh);
    return ()=>{active=false;clearInterval(timer);window.removeEventListener('focus',refresh);document.removeEventListener('visibilitychange',refresh)};
  },[waiting,selectedBatchId,batchDetail?.batch.status]);
  async function disburse(){
    if(!confirmation||releasing)return;
    const {batch,lines}=confirmation;
    setReleasing(true);
    try{
      const result=await apiFetch<{batch:any;lines:any[]}>('/sme/payroll-batches/'+batch.id+'/disburse-mpesa',{
        method:'POST',body:JSON.stringify({confirm:true,amount:lines.reduce((n,l)=>n+l.net_payout_cents,0),
          attempts:lines.map(l=>l.b2c_attempt||null),version:batch.version})
      });
      setBatchDetail(result);
      onNotify(batch.batch_no+' submitted. Only confirmed M-Pesa receipts count as paid.');
      await onReload();
    }catch(e){onError(e instanceof Error?e.message:'Refresh and check payout status before retrying.')}
    finally{confirmPayouts(null);setReleasing(false)}
  }
  const handleRelease = async (batchId: string) => {
    setReleasing(true);
    try {
      const res = await apiFetch<{ batch: any; lines: any[] }>(`/sme/payroll-batches/${batchId}/release`, {
        method: 'POST',
        body: JSON.stringify({}),
      });

      setBatchDetail(res);
      onNotify(`Batch ${res.batch.batch_no} processed — Status: ${batchLabel(res.batch.status)}`);
      await onReload();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Batch release failed');
    } finally {
      setReleasing(false);
    }
  };

  const openRepay = (drw: any) => {
    setRepayForm({
      channel: 'BANK_TRANSFER',
      externalRef: '',
      amountKes: Number(drw.loan_due ?? drw.outstanding_cents ?? 0) / 100,
      valueDate: nairobiTodayISO(),
      proofNotes: `Manual settlement for ${drw.drawdown_no}`,
    });
    setRepayModal(drw);
  };

  const employer = employerProfiles.find(item => item.id === workspace?.id);
  if (sub === 'rosters' && employer && user) return <EmployerWorkforce key={employer.id} employer={employer} user={user}
    initialReview={workspace?.review} close={() => setWorkspace(undefined)} reload={onReload} notify={onNotify} error={onError}/>;
  return (
    <div className="space-y-5">
      {/* ==================== 1. BATCHES — DISBURSEMENT & NETTING COMMAND CENTER ==================== */}
      {sub === 'batches' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#162E6E]">
                External SME Payroll — Batch Disbursement & Netting
              </h1>
              <p className="text-xs text-[#4A5878]">
                Review employer approvals, salary advance deductions and employee payouts.
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5 text-xs">
              <button type="button" disabled={refreshingBatches || releasing} onClick={async () => {
                setRefreshingBatches(true);
                try { await onReload(); } finally { setRefreshingBatches(false); }
              }} className="inline-flex items-center gap-1 rounded-xl border px-3 py-1.5 font-semibold">
                <RefreshCw className="h-3.5 w-3.5" /> Refresh batches
              </button>
              {['ALL', 'PREPARED', 'SME_APPROVED', 'RELEASE_PENDING', 'PARTIALLY_DISBURSED', 'DISBURSED', 'SETTLED', 'REJECTED'].map((st) => (
                <button
                  key={batchLabel(st)}
                  type="button"
                  aria-pressed={batchStatusFilter === st}
                  onClick={() => setBatchStatusFilter(st)}
                  className={`rounded-xl px-2.5 py-1.5 font-semibold transition ${
                    batchStatusFilter === st
                      ? 'bg-[#162E6E] text-white'
                      : 'border border-[#DCE4F2] bg-white text-[#4A5878] hover:text-[#162E6E]'
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Net Payroll Funded"
              value={formatKes(batchMetrics.totalFunded)}
              tone="purple"
            />
            <MetricCard
              label="SA Netting"
              value={formatKes(batchMetrics.totalSaNetting)}
              tone="magenta"
            />
            <MetricCard
              label="Pending Release"
              value={`${batchMetrics.actionable} batches`}
              tone="orange"
            />
            <MetricCard
              label="Paid Beneficiaries"
              value={`${batchMetrics.totalStaff} lines`}
              tone="teal"
            />
          </div>

          <div className="grid gap-5 xl:grid-cols-12">
            {/* Left Batch Queue (4 cols) */}
            <div className="min-w-0 space-y-2.5 xl:col-span-4">
              {!filteredBatches.length && <p className="rounded-xl bg-white p-4 text-sm">{batches.length ? 'No batches match this status.' : 'No payroll batches have been prepared yet.'}</p>}
              {filteredBatches.map((b) => {
                const active = selectedBatchId === b.id;
                return (
                  <button
                    key={b.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSelectedBatchId(b.id)}
                    className={`w-full rounded-2xl border p-4 text-left text-xs transition ${
                      active
                        ? 'border-[#162E6E] bg-[#F1F6FF] shadow-sm'
                        : 'border-[#DCE4F2] bg-white hover:border-[#0149C5]/40'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <span className="font-mono-num font-extrabold text-[#162E6E]">{b.batch_no}</span>
                        <span className="ml-1.5 rounded bg-[#EBF1FC] px-1.5 py-0.5 text-[10px] font-bold text-[#0149C5]">
                          v{b.version || 1}
                        </span>
                        <div className="mt-0.5 font-bold text-[#0F1B3D]">{b.sme_name}</div>
                        <div className="text-[11px] text-[#4A5878]">
                          Period {b.period_label} • {b.total_employees} staff
                        </div>
                      </div>
                    </div>
                    <div className="mt-3"><BatchStatus batch={b} user={user}/></div>
                    <div className="mt-3 flex items-center justify-between border-t border-[#DCE4F2] pt-2 font-mono-num">
                      <span className="text-[#4A5878]">Net Payout:</span>
                      <strong className="text-[#162E6E]">{formatKes(b.total_payout_cents)}</strong>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Right Beneficiary Lines & Release Console (8 cols) */}
            <div className="min-w-0 xl:col-span-8">
              {loadingLines ? (
                <div role="status" className="rounded-2xl border border-[#DCE4F2] bg-white p-8 text-center text-xs text-[#4A5878]">
                  Loading employee payouts…
                </div>
              ) : batchDetail?.batch && batchDetail.batch.id === selectedBatchId ? (
                <div className="overflow-hidden rounded-2xl border border-[#DCE4F2] bg-white shadow-xs">
                  <div className="bg-gradient-to-r from-[#162E6E] to-[#042A9C] p-5 text-white">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono-num text-xs font-bold text-[#7BE495]">
                            {batchDetail.batch.batch_no} · v{batchDetail.batch.version}
                          </span>

                        </div>
                        <h2 className="mt-1 font-display text-base font-extrabold">
                          Period {batchDetail.batch.period_label} · {batchDetail.batch.total_employees} employee {batchDetail.batch.total_employees === 1 ? 'payout' : 'payouts'}
                        </h2>
                      </div>
                      <div className="text-right text-xs">
                        <div className="text-[10px] text-white/75">Effective Maturity</div>
                        <div className="font-mono-num text-sm font-extrabold text-[#7BE495]">
                          {batchDetail.batch.effective_maturity_date || 'Computed on Release'}
                        </div>
                      </div>
                    </div>

                    {/* Visual Netting Waterfall */}
                    <div className="payout-summary mt-4 grid gap-3 rounded-xl bg-white/10 p-3 text-xs backdrop-blur-sm">
                      <div>
                        <div className="text-[10px] text-white/75">Net salaries before deductions</div>
                        <div className="font-mono-num font-extrabold">
                          {formatKes(batchDetail.batch.total_net_salary_cents)}
                        </div>
                      </div>
                      <div>
                        <div className="text-[10px] text-[#7BE495]">− Salary advances</div>
                        <div className="font-mono-num font-extrabold text-[#7BE495]">
                          {formatKes(batchDetail.batch.total_sa_deduction_cents)}
                        </div>
                      </div>
                      <div>
                        <div className="text-[10px] text-white/75">= Employee payouts</div>
                        <div className="font-mono-num font-extrabold text-emerald-300">
                          {formatKes(batchDetail.batch.total_payout_cents)}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="p-4 pb-0"><BatchStatus batch={batchDetail.batch} user={user}/></div>
                  <div className="px-4"><PayrollBreakdown batch={batchDetail.batch}/></div>
                  {Number(batchDetail.batch.pending_payment_reviews)>0&&<p className="m-4 rounded-xl bg-amber-50 p-4 font-semibold text-amber-950">Approval paused. Review the pending employer receipt under Payments → Inbound → Payment approvals, then refresh.</p>}
                  {inFlight&&<p role="status" className="m-4 rounded-xl bg-blue-50 p-3 text-blue-950">Waiting for M-Pesa results. Check any timeouts with Safaricom before retrying. Paid employees will not be paid again.</p>}
                  {['PREPARED','SME_APPROVED','RELEASE_PENDING','PARTIALLY_DISBURSED'].includes(batchDetail.batch.status)&&!inFlight&&<>
                    <section aria-label="Pay employees" className="m-4 rounded-xl border border-[#CFDAEF] bg-[#F7F9FE] p-4 text-sm text-[#162E6E]">
                      <ol className="grid gap-2 sm:grid-cols-3">
                        {[['Prepared',true],['Employer approves',!!batchDetail.batch.approved_by_sme],['MKASH approves and pays',false]].map(([step,done],i)=>
                          <li key={String(step)} className={'flex items-center gap-2 rounded-lg px-3 py-2 font-semibold '+(done?'bg-green-50 text-green-900':'bg-white')}>
                            {done?<CheckCircle2 size={17} aria-label="Done"/>:<span aria-hidden="true" className="shrink-0">{i+1}.</span>}{step}</li>)}
                      </ol>
                      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0 flex-1 basis-60"><strong>{unpaid.length} unpaid · {formatKes(unpaid.reduce((n,l)=>n+l.net_payout_cents,0))}</strong>
                          <p id="pay-reason" className={payBlocked?'mt-1 font-medium text-amber-900':'mt-1'}>{payBlocked||'Sends the salaries to M-Pesa from 4201785. You confirm each name first.'}</p></div>
                        {batchDetail.batch.status==='PREPARED'?<a href="https://payroll.mkash.co.ke" target="_blank" rel="noopener noreferrer" aria-describedby="pay-reason"
                          className="inline-flex min-h-11 items-center rounded-xl bg-[#0149C5] px-4 py-2 font-bold text-white">Open Payroll portal</a>
                        :<button type="button" aria-describedby="pay-reason" className="min-h-11 rounded-xl bg-[#14692F] px-4 py-2 font-bold text-white disabled:opacity-50"
                          disabled={!!payBlocked||releasing||refreshingBatches}
                          onClick={()=>confirmPayouts({batch:batchDetail.batch,lines:unpaid})}>Approve &amp; disburse salaries</button>}
                      </div>
                    </section>
                    <Modal open={!!confirmation} title="Confirm M-Pesa payroll" onClose={()=>!releasing&&confirmPayouts(null)}>
                      {confirmation&&<div className="space-y-4 text-sm">
                        <p>{confirmation.batch.batch_no} · {confirmation.batch.period_label} · Paybill 4201785</p>
                        {confirmation.lines.map(l=><div key={l.id} className="flex flex-wrap justify-between gap-2 border-b py-2"><span>{l.employee_name} · {l.payout_account}</span><strong>{formatKes(l.net_payout_cents)}</strong></div>)}
                        <p>Confirm these employees have not already been paid. Final approval sends real money. Each successful callback posts the payout and recovers that employee’s advances.</p>
                        <div className="flex flex-wrap gap-3"><button disabled={releasing} type="button" onClick={()=>confirmPayouts(null)}>Cancel</button>
                        <button className="rc-btn-primary rounded-xl p-3" type="button" disabled={releasing} onClick={disburse}>{releasing?'Submitting…':'Confirm and send '+formatKes(confirmation.lines.reduce((n,l)=>n+l.net_payout_cents,0))}</button></div>
                      </div>}
                    </Modal>
                  </>}
                  {canReleaseBatch(batchDetail.batch, user, preparerOk) && !inFlight && (
                    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#DCE4F2] bg-[#FFFBEB] px-5 py-3 text-xs">
                      <span>Already paid outside MKASH? Import an outbound statement for each employee with payout account as counterparty and batch number as notes.</span>
                      <button
                        type="button"
                        disabled={releasing || refreshingBatches || user?.isPreview}
                        onClick={() => handleRelease(batchDetail.batch.id)}
                        className="rc-btn-orange inline-flex items-center gap-1.5 rounded-xl px-4 py-2 font-bold disabled:opacity-50"
                      >
                        {batchDetail.batch.status === 'PARTIALLY_DISBURSED' ? (
                          <>
                            <RefreshCw className="h-3.5 w-3.5" /> Record external payments
                          </>
                        ) : (
                          <>
                            <Play className="h-3.5 w-3.5" /> Release Payroll Batch (external payments)
                          </>
                        )}
                      </button>
                    </div>
                  )}

                  {/* Line-by-Line Beneficiary Table */}
                  <div role="region" aria-label="Employee payouts" tabIndex={0} className="employee-lines overflow-x-auto p-4">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[10px] font-bold uppercase text-[#4A5878]">
                        <tr>
                          <th className="px-3 py-2">Employee Beneficiary</th>
                          <th className="px-3 py-2">Channel & Account</th>
                          <th className="px-3 py-2">Net Salary</th>
                          <th className="px-3 py-2">SA Netting</th>
                          <th className="px-3 py-2">Net Payout</th>
                          <th className="px-3 py-2">Status & Ref</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#DCE4F2]">
                        {batchDetail.lines.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="px-3 py-6 text-center text-xs text-[#4A5878]">
                              Summary-level historical batch ({batchDetail.batch.batch_no}) — no individual beneficiary lines stored on this snapshot.
                            </td>
                          </tr>
                        ) : (
                          batchDetail.lines.map((l) => (
                            <tr key={l.id} className="hover:bg-[#F7F9FE]">
                              <td data-label="Employee" className="px-3 py-2.5">
                                <div className="font-bold text-[#162E6E]">{l.employee_name}</div>
                                <div className="font-mono-num text-[10px] text-[#4A5878]">ID: {l.national_id}</div>
                                <div className="text-[10px]">{l.roster_period ? `Confirmed roster ${l.roster_period} · ${formatKes(l.roster_salary_cents)}` : 'Historical roster source unavailable'}</div>
                              </td>
                              <td data-label="Payment account" className="px-3 py-2.5 font-mono-num text-[11px] text-[#4A5878]">
                                <BatchPay line={l} batch={batchDetail.batch} editable={!!user?.access?.capabilities.canEdit&&!user.isPreview&&batchDetail.batch.prepared_by===user.userId}
                                  onSaved={m=>{onNotify(m);onReload()}}/>
                              </td>
                              <td data-label="Net salary" className="px-3 py-2.5 font-mono-num">{formatKes(l.net_salary_cents)}</td>
                              <td data-label="Advance deduction" className="px-3 py-2.5 font-mono-num font-semibold text-[#B42318]">
                                {formatKes(l.sa_deduction_cents)}{l.advance_refs&&<small className="block max-w-44 whitespace-normal break-words">{l.advance_refs}</small>}
                              </td>
                              <td data-label="Net payout" className="px-3 py-2.5 font-mono-num font-bold text-[#162E6E]">
                                {formatKes(l.net_payout_cents)}
                              </td>
                              <td data-label="Payment status" className="px-3 py-2.5">
                                <Badge tone={payTone(l.payout_status)}>{l.b2c_status==='PENDING'?'Awaiting M-Pesa':l.b2c_status==='TIMEOUT'?'Timeout · review':l.payout_status}</Badge>
                                {l.provider_ref && (
                                  <div className="mt-0.5 font-mono-num text-[10px] text-[#4A5878]">{l.provider_ref}</div>
                                )}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : (
                <div className="rounded-2xl border border-[#DCE4F2] bg-white p-8 text-center text-xs text-[#4A5878]">
                  {filteredBatches.length ? 'Select a batch to review employee payouts and deductions.' : 'No employee payouts to display.'}
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* ==================== 2. MATURITIES — 3-CONSTRAINT BOARD & MANUAL SETTLEMENT ==================== */}
      {sub === 'maturity' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#162E6E]">
                Payroll maturities and repayments
              </h1>
              <p className="text-xs text-[#4A5878]">
                Principal and interest are due 30 days after release. Existing batches retain their agreed due dates.
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <Badge tone="magenta">Manual Settlement Only • Zero Auto-Debit</Badge>
              <Badge tone="purple">Net-Salary Only (No Tax Engine)</Badge>
            </div>
          </div>

          {/* Interactive 3-Constraint Maturity Simulator */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h2 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#162E6E]">
                <CalendarClock className="h-4 w-4 text-[#0149C5]" /> Historical maturity simulator · legacy batches only
              </h2>
              <span className="rounded-full bg-[#F1F6FF] px-3 py-1 text-[11px] font-bold text-[#0149C5]">
                {simPreview ? `Controlling: ${simPreview.controlling} → ${simPreview.effectiveDate}` : 'Choose a next payroll date after disbursement.'}
              </span>
            </div>
            <div className="grid gap-3 md:grid-cols-5 text-xs">
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Disbursement Date</label>
                <input
                  type="date"
                  aria-label="Disbursement date" value={simDisbDate}
                  onChange={(e) => setSimDisbDate(e.target.value)}
                  className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-mono-num"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Next Employer Payroll</label>
                <input
                  type="date"
                  aria-label="Next employer payroll date" value={simNextPayroll}
                  onChange={(e) => setSimNextPayroll(e.target.value)}
                  className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-mono-num"
                />
              </div>
              <div
                className={`rounded-xl border p-3 ${
                  simPreview?.controllingKey === 'WITHIN_30_DAYS'
                    ? 'border-[#F59E0B] bg-[#FFF7ED]'
                    : 'border-[#DCE4F2] bg-[#F7F9FE]'
                }`}
              >
                <div className="text-[10px] font-bold uppercase text-[#4A5878]">1. +30 Calendar Days</div>
                <div className="mt-1 font-mono-num text-sm font-extrabold text-[#162E6E]">{simPreview?.m30}</div>
              </div>
              <div
                className={`rounded-xl border p-3 ${
                  simPreview?.controllingKey === 'BEFORE_25TH_NEXT_MONTH'
                    ? 'border-[#F59E0B] bg-[#FFF7ED]'
                    : 'border-[#DCE4F2] bg-[#F7F9FE]'
                }`}
              >
                <div className="text-[10px] font-bold uppercase text-[#4A5878]">2. Before 25th Next Mo</div>
                <div className="mt-1 font-mono-num text-sm font-extrabold text-[#162E6E]">{simPreview?.m24}</div>
              </div>
              <div
                className={`rounded-xl border p-3 ${
                  simPreview?.controllingKey === 'BEFORE_NEXT_PAYROLL'
                    ? 'border-[#F59E0B] bg-[#FFF7ED]'
                    : 'border-[#DCE4F2] bg-[#F7F9FE]'
                }`}
              >
                <div className="text-[10px] font-bold uppercase text-[#4A5878]">3. Day Before Payroll</div>
                <div className="mt-1 font-mono-num text-sm font-extrabold text-[#162E6E]">{simPreview?.mBeforeNext}</div>
              </div>
            </div>
          </div>

          {/* Urgency-Sorted Active Payroll Drawdowns Table */}
          <div className="overflow-x-auto rounded-2xl border border-[#DCE4F2] bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[11px] font-bold uppercase text-[#4A5878]">
                <tr>
                  <th className="px-4 py-3">Drawdown & Employer</th>
                  <th className="px-4 py-3">Disbursed</th>
                  <th className="px-4 py-3">3-Constraint Dates</th>
                  <th className="px-4 py-3">Effective Due & Countdown</th>
                  <th className="px-4 py-3">Outstanding</th>
                  <th className="px-4 py-3 text-right">Manual Settlement</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DCE4F2]">
                {drawdowns.map((d) => {
                  const days = daysUntil(d.effective_due_date);
                  return (
                    <tr key={d.id} className="hover:bg-[#F7F9FE]">
                      <td className="px-4 py-3">
                        <div className="font-mono-num font-bold text-[#162E6E]">{d.drawdown_no}</div>
                        <div className="font-semibold text-[#0F1B3D]">{d.obligor_name}</div>
                        <div className="text-[10px] text-[#0149C5]">
                          {d.facility_no} {d.batch_no ? `• ${d.batch_no}` : ''}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono-num whitespace-nowrap text-[#4A5878]">{d.disbursement_date}</td>
                      <td className="px-4 py-3 font-mono-num text-[10px] text-[#4A5878]">
                        <div>30d: {d.maturity_30d_date || '-'}</div>
                        <div>24th: {d.maturity_24th_date || '-'}</div>
                        <div>Pre-Pay: {d.maturity_next_payroll_date || '-'}</div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-mono-num font-extrabold text-[#0149C5]">{d.effective_due_date}</div>
                        <div className="mt-1 flex flex-wrap gap-1">
                          {d.controlling_constraint && <Badge tone="purple">{d.controlling_constraint}</Badge>}
                          {days !== null && d.status !== 'SETTLED' && (
                            <Badge tone={days < 0 ? 'magenta' : days <= 7 ? 'orange' : 'teal'}>
                              {days < 0 ? `${Math.abs(days)}d Overdue` : `${days}d left`}
                            </Badge>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono-num">
                        <div className="font-bold text-[#162E6E]">{formatKes(d.loan_due??d.outstanding_cents)}</div>
                        <div className="text-[10px] text-[#4A5878]">Principal {formatKes(d.principal_cents)}{d.loan_invoice_id&&<> + interest {formatKes(d.interest_cents)}</>}</div>
                      </td>
                      <td className="px-4 py-3 text-right">
                        {d.status !== 'SETTLED'||d.loan_due>0 ? (
                          canPay ? (
                            <button
                              type="button"
                              onClick={() => openRepay(d)}
                              className="rc-btn-primary inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-[11px] font-semibold"
                            >
                              <CreditCard className="h-3 w-3" /> Record Repayment
                            </button>
                          ) : (
                            <span className="text-[11px] text-[#4A5878]">Repay Restricted</span>
                          )
                        ) : (
                          <Badge tone="teal">SETTLED</Badge>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* ==================== 3. ROSTERS — EMPLOYER PAYROLL CALENDAR & COMPLIANCE ==================== */}
      {sub === 'rosters' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#162E6E]">
                Employer Payroll Calendars & Confirmed Rosters
              </h1>
              <p className="text-xs text-[#4A5878]">
                Monitor monthly roster confirmation readiness, payroll limits & workforce departure flags
              </p>
            </div>
            <Badge tone="purple">{employerProfiles.length} Enrolled Employers</Badge>
          </div>

          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {employerProfiles.map((emp) => {
              const headroom = (emp.pf_available_cents ?? Math.max(0, Number(emp.pf_limit_cents || 0) - Number(emp.pf_outstanding_cents || 0)));
              return (
                <div key={emp.id} className="min-w-0 rounded-2xl border border-[#DCE4F2] border-t-4 border-t-[#162E6E] bg-white p-4 text-xs sm:p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="min-w-0 break-words text-base font-extrabold text-[#162E6E]">{emp.trading_name}</h3>
                    {!emp.pendingReview && <Badge tone={payTone(emp.latest_roster_status || 'DRAFT')} className="shrink-0 whitespace-nowrap">
                      {emp.latest_roster_status || 'NO ROSTER'}
                    </Badge>}
                  </div>
                  {emp.monthly_review && (
                    <span className={`mt-2 inline-flex rounded-lg border px-2.5 py-1.5 text-xs font-bold ${emp.pendingReview
                      ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-emerald-200 bg-emerald-50 text-emerald-900'}`}>
                      {emp.monthly_review}
                    </span>
                  )}
                  {user && <div className="mt-3 flex flex-wrap gap-2">
                    {canApprove && !user.isPreview && emp.pendingReview?.canApprove && (
                      <button type="button" className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-[#377645] px-4 py-2 text-sm font-bold text-white shadow-sm hover:bg-[#2B5E36] focus-visible:outline-offset-2"
                        title={'Review '+emp.pendingReview.period+' payroll for '+emp.trading_name}
                        onClick={()=>setWorkspace({id:emp.id,review:emp.pendingReview})}>
                        <CheckCircle2 size={17} aria-hidden="true"/>Approve
                      </button>
                    )}
                    <button type="button" className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-[#9BB2DF] bg-[#F4F8FF] px-4 py-2 text-sm font-bold text-[#062B98] shadow-sm hover:bg-[#E0EAFF] focus-visible:outline-offset-2"
                      onClick={()=>setWorkspace({id:emp.id})}>
                      <Users size={17} aria-hidden="true"/>Open workforce
                    </button>
                  </div>}
                  <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-xs text-[#4A5878]">
                    <span>Payroll day <strong>Day {emp.payroll_day_of_month}</strong></span>
                    <span>Next <strong className="text-[#a84106]">{emp.next_payroll_date}</strong></span>
                  </div>

                  <div className="mt-3 grid grid-cols-2 gap-2 rounded-xl bg-[#F7F9FE] p-3">
                    <div>
                      <div className="text-[10px] text-[#4A5878]">{emp.pendingReview?'Submitted staff':'Active Roster'}</div>
                      <div className="font-bold text-[#162E6E]">{emp.pendingReview?.activeCount ?? emp.active_employees ?? 0} staff</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[#4A5878]">{emp.pendingReview?'Submitted net pay':'Monthly Net Payroll'}</div>
                      <div className="font-mono-num font-bold text-[#162E6E]">
                        {formatKes(emp.pendingReview?.netCents ?? emp.monthly_net_payroll_cents ?? 0)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[#4A5878]">PF Limit</div>
                      <div className="font-mono-num font-bold text-[#0149C5]">
                        {formatKes(emp.pf_limit_cents || 0)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[#4A5878]">Available Headroom</div>
                      <div className="font-mono-num font-bold text-[#17803A]">{formatKes(headroom)}</div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="grid gap-5 lg:grid-cols-2">
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5">
              <h2 className="mb-3 inline-flex items-center gap-1.5 text-sm font-extrabold text-[#162E6E]">
                <ShieldCheck className="h-4 w-4 text-[#17803A]" /> Monthly Roster Period Snapshots ({rosterPeriods.length})
              </h2>
              <div className="space-y-2 text-xs">
                {rosterPeriods.map((rp) => (
                  <div key={rp.id} className="flex items-center justify-between rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                    <div>
                      <div className="font-bold text-[#162E6E]">
                        {rp.sme_name} — Period {rp.period_label}
                      </div>
                      <div className="text-[11px] text-[#4A5878]">
                        {rp.total_employees} staff • Net Total: <strong className="font-mono-num">{formatKes(rp.total_net_salary_cents)}</strong>
                      </div>
                    </div>
                    <Badge tone={payTone(rp.status)}>{rp.status}</Badge>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5">
              <h2 className="mb-3 inline-flex items-center gap-1.5 text-sm font-extrabold text-[#162E6E]">
                <AlertTriangle className="h-4 w-4 text-[#B42318]" /> Workforce Status & Departure Watchlist ({statusHistory.length})
              </h2>
              <div className="space-y-2 text-xs">
                {statusHistory.length === 0 ? (
                  <p className="text-[#4A5878]">No recent employee status or salary amendments logged.</p>
                ) : (
                  statusHistory.map((h) => (
                    <div key={h.id} className="flex items-center justify-between rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                      <div>
                        <div className="font-bold text-[#162E6E]">
                          {h.employee_name || h.employee_id} ({h.sme_name})
                        </div>
                        <div className="text-[11px] text-[#4A5878]">
                          {h.previous_status} → <strong>{h.new_status}</strong> {h.reason ? `• ${h.reason}` : ''}
                        </div>
                      </div>
                      <Badge tone={payTone(h.new_status)}>{h.new_status}</Badge>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </>
      )}

      {/* ==================== MANUAL REPAYMENT MODAL (PF-05 / PF-06) ==================== */}
      <Modal
        open={!!repayModal}
        onClose={() => setRepayModal(null)}
        title={repayModal ? `Record Manual Payroll Repayment — ${repayModal.drawdown_no}` : ''}
      >
        {repayModal && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (posting) return;
              setPosting(true);
              try {
                const res = await apiFetch<{message:string}>('/finance/payments/inbound', {
                  method: 'POST',
                  body: JSON.stringify({
                    facilityId: repayModal.facility_id,
                    drawdownId: repayModal.id,invoiceId:repayModal.loan_invoice_id||undefined,
                    ...repayForm,
                  }),
                });
                setRepayModal(null);
                onNotify(res.message);
                onReload();
              } catch (err: unknown) {
                onError(err instanceof Error ? err.message : 'Failed to record manual repayment');
              } finally {
                setPosting(false);
              }
            }}
            className="space-y-3 text-xs"
          >
            <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
              <div><strong>Obligor:</strong> {repayModal.obligor_name} ({repayModal.facility_no})</div>
              <div><strong>Outstanding Balance:</strong> <span className="font-mono-num font-bold text-[#0149C5]">{formatKes((repayModal.loan_due??repayModal.outstanding_cents))}</span></div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Manual Channel</label>
                <select
                  value={repayForm.channel}
                  onChange={(e) => setRepayForm({ ...repayForm, channel: e.target.value as any })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                >
                  <option value="BANK_TRANSFER">Bank Transfer / EFT / RTGS</option>
                  <option value="MPESA">M-Pesa PayBill</option>
                  <option value="CHEQUE">Cheque (Held Pending Clearing)</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Amount (KES)</label>
                <NumberField
                  type="number"
                  required
                  aria-label="Amount (KES)" min={0.01} step={0.01} max={(repayModal.loan_due??repayModal.outstanding_cents) / 100}
                  value={repayForm.amountKes}
                  onChange={(e) => setRepayForm({ ...repayForm, amountKes: Number(e.target.value) })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                />
              </div>
            </div>

            {repayForm.channel === 'CHEQUE' && (
              <div className="rounded-xl border border-[#F59E0B]/50 bg-[#FFFBEB] p-2.5 text-[11px] text-[#9C5C00]">
                <strong>PF-06 Cheque Control:</strong> Cheque receipts are posted as <strong>PENDING_CLEARING</strong> and do not reduce the facility balance until cleared by Finance.
              </div>
            )}

            <div className="grid grid-cols-2 gap-2">
              <input
                required
                placeholder="External Bank / M-Pesa / Cheque Ref"
                value={repayForm.externalRef}
                onChange={(e) => setRepayForm({ ...repayForm, externalRef: e.target.value })}
                className="rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
              />
              <input
                type="date"
                required
                value={repayForm.valueDate}
                onChange={(e) => setRepayForm({ ...repayForm, valueDate: e.target.value })}
                className="rounded-xl border border-[#DCE4F2] px-3 py-2"
              />
            </div>

            <input
              placeholder="Proof / Allocation Notes"
              value={repayForm.proofNotes}
              onChange={(e) => setRepayForm({ ...repayForm, proofNotes: e.target.value })}
              className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
            />

            <button disabled={posting} type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">
              <CheckCircle2 className="mr-1.5 inline h-4 w-4" /> Submit repayment for approval
            </button>
          </form>
        )}
      </Modal>
    </div>
  );
};
