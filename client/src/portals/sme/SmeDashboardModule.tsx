import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BarChart3,
  Building2,
  Calendar,
  CheckCircle2,
  Clock,
  CreditCard,
  Download,
  FileSpreadsheet,
  Landmark,
  Printer,
  RefreshCw,
  Search,
  Sliders,
  Upload,
  Users,
  Wallet,
} from 'lucide-react';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { MetricCard } from '../../components/common/MetricCard';

interface SmeDashboardModuleProps {
  user: AuthUser;
  activeNav: string;
  data: any;
  onReload: () => void;
  onNavigate?: (navId: string) => void;
}

function downloadCsv(filename: string, headers: string[], rows: (string | number)[][]) {
  const esc = (v: string | number) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function daysBetween(fromIso: string, toIso?: string | null): number | null {
  if (!toIso) return null;
  const a = new Date(`${fromIso.slice(0, 10)}T00:00:00Z`).getTime();
  const b = new Date(`${String(toIso).slice(0, 10)}T00:00:00Z`).getTime();
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / 86400000);
}

export const SmeDashboardModule: React.FC<SmeDashboardModuleProps> = ({
  user,
  activeNav,
  data,
  onReload,
  onNavigate,
}) => {
  const isAnalytics = activeNav === 'sme:analytics';

  // Overview search & Analytics simulator state (strictly top-level hooks)
  const [empSearch, setEmpSearch] = useState('');
  const [simUptakePct, setSimUptakePct] = useState<number>(45);

  const facilities = data.facilities || [];
  const drawdowns = data.drawdowns || [];
  const employees = data.employees || [];
  const salaryAdvances = data.salaryAdvances || [];
  const payrollBatches = data.payrollBatches || [];
  const receipts = data.receipts || [];
  const sme = data.sme || {};

  const core = useMemo(() => {
    const totalLimit = facilities.filter((f:any)=>f.payroll_kind!=='LOAN').reduce((s: number, f: any) => s + Number(f.approved_limit_cents || 0), 0);
    const totalExposure = facilities.reduce((s: number, f: any) => s + Number(f.outstanding_principal_cents || 0), 0);
    const pfFacility = facilities.find((f: any) => f.product_family === 'PAYROLL_FINANCING' && f.payroll_kind!=='LOAN');
    const pfAvailable = pfFacility
      ? (pfFacility.available_limit_cents ?? Math.max(0, Number(pfFacility.approved_limit_cents || 0) - Number(pfFacility.outstanding_principal_cents || 0)))
      : 0;
    const activeAdvances = salaryAdvances.filter((a: any) =>
      ['DISBURSED', 'EMPLOYER_OVERDUE'].includes(a.status)
    );
    const saLiability = activeAdvances.reduce((s: number, a: any) => s + Number(a.requested_amount_cents || 0), 0);
    const activeEmployees = employees.filter((e: any) => e.status === 'ACTIVE');
    const monthlyNetPayroll = activeEmployees.reduce((s: number, e: any) => s + Number(e.net_salary_cents || 0), 0);
    const clearedReceipts = receipts
      .filter((r: any) => r.clearing_status === 'CLEARED')
      .reduce((s: number, r: any) => s + Number(r.amount_cents || 0), 0);
    const pendingCheques = receipts
      .filter((r: any) => r.clearing_status === 'PENDING_CLEARING')
      .reduce((s: number, r: any) => s + Number(r.amount_cents || 0), 0);
    const pendingChequesCount = receipts.filter((r: any) => r.clearing_status === 'PENDING_CLEARING').length;
    const pendingBatches = payrollBatches.filter((b: any) => b.status === 'PREPARED');

    // Active SA per employee for 1/3 cap utilization bars
    const saByEmployee = new Map<string, number>();
    for (const a of activeAdvances) {
      saByEmployee.set(a.employee_id, (saByEmployee.get(a.employee_id) || 0) + Number(a.requested_amount_cents || 0));
    }
    const departedObligorCount = employees.filter(
      (e: any) => e.status !== 'ACTIVE' && (saByEmployee.get(e.id) || 0) > 0
    ).length;

    const theoreticalSaCapCents = activeEmployees.reduce(
      (s: number, e: any) => s + Math.floor(Number(e.net_salary_cents || 0) / 100 / 3) * 100,
      0
    );

    const todayIso = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Africa/Nairobi'}).format(new Date());
    const dayOfMonth = Number(todayIso.slice(-2));
    const saWindowOpen = dayOfMonth >= 15 && dayOfMonth <= 20;
    const daysToPayroll = daysBetween(todayIso, sme.next_payroll_date);

    return {
      totalLimit,
      totalExposure,
      pfFacility,
      pfAvailable,
      saLiability,
      activeEmployees,
      monthlyNetPayroll,
      clearedReceipts,
      pendingCheques,
      pendingChequesCount,
      pendingBatches,
      saByEmployee,
      departedObligorCount,
      theoreticalSaCapCents,
      todayIso,
      saWindowOpen,
      daysToPayroll,
    };
  }, [facilities, salaryAdvances, employees, receipts, payrollBatches, sme]);

  const filteredRoster = useMemo(() => {
    const q = empSearch.trim().toLowerCase();
    return core.activeEmployees.filter((e: any) => {
      if (!q) return true;
      return `${e.full_name} ${e.employee_code} ${e.payout_channel} ${e.payout_account || ''}`.toLowerCase().includes(q);
    });
  }, [core.activeEmployees, empSearch]);

  const analyticsCalc = useMemo(() => {
    const utilizationPct =
      core.totalLimit > 0 ? Math.round((core.totalExposure / core.totalLimit) * 1000) / 10 : 0;
    const payrollRunway =
      core.monthlyNetPayroll > 0 ? Math.round((core.pfAvailable / core.monthlyNetPayroll) * 10) / 10 : 0;
    const saAdoptionPct =
      core.theoreticalSaCapCents > 0
        ? Math.round((core.saLiability / core.theoreticalSaCapCents) * 1000) / 10
        : 0;
    const totalSubmittedReceipts = core.clearedReceipts + core.pendingCheques;
    const clearanceRatePct =
      totalSubmittedReceipts > 0 ? Math.round((core.clearedReceipts / totalSubmittedReceipts) * 1000) / 10 : null;

    // Payout channels
    const mpesaStaff = core.activeEmployees.filter((e: any) => e.payout_channel === 'MPESA');
    const bankStaff = core.activeEmployees.filter((e: any) => e.payout_channel === 'BANK');
    const mpesaPct =
      core.activeEmployees.length > 0 ? Math.round((mpesaStaff.length / core.activeEmployees.length) * 100) : 0;

    // Salary bands
    const bandLow = core.activeEmployees.filter((e: any) => Number(e.net_salary_cents || 0) <= 40000 * 100);
    const bandMid = core.activeEmployees.filter(
      (e: any) => Number(e.net_salary_cents || 0) > 40000 * 100 && Number(e.net_salary_cents || 0) <= 80000 * 100
    );
    const bandHigh = core.activeEmployees.filter((e: any) => Number(e.net_salary_cents || 0) > 80000 * 100);

    // Repayment channel breakdown
    const channels = ['BANK_TRANSFER', 'MPESA', 'CHEQUE'].map((ch) => {
      const items = receipts.filter((r: any) => r.channel === ch);
      const amountCents = items.reduce((s: number, r: any) => s + Number(r.amount_cents || 0), 0);
      return { channel: ch, count: items.length, amountCents };
    });

    // Simulator
    const projectedSaDeductionCents = Math.round((core.theoreticalSaCapCents * simUptakePct) / 100);
    const projectedNetBatchPayoutCents = Math.max(0, core.monthlyNetPayroll - projectedSaDeductionCents);
    const projectedPfHeadroomAfterCents = Math.max(0, core.pfAvailable - projectedNetBatchPayoutCents);
    const pfLimitCents = Number(core.pfFacility?.approved_limit_cents || 0);
    const projectedPfUtilPct =
      pfLimitCents > 0
        ? Math.min(
            100,
            Math.round(
              (((Number(core.pfFacility?.outstanding_principal_cents || 0) + projectedNetBatchPayoutCents) / pfLimitCents) *
                1000)
            ) / 10
          )
        : 0;

    return {
      utilizationPct,
      payrollRunway,
      saAdoptionPct,
      clearanceRatePct,
      mpesaCount: mpesaStaff.length,
      bankCount: bankStaff.length,
      mpesaPct,
      bankPct: core.activeEmployees.length ? Math.round(100 * bankStaff.length / core.activeEmployees.length) : 0,
      bands: [
        { label: 'Up to KES 40,000', count: bandLow.length, tone: 'bg-[#087F8C]' },
        { label: 'KES 40,001 – 80,000', count: bandMid.length, tone: 'bg-[#9403AC]' },
        { label: 'Above KES 80,000', count: bandHigh.length, tone: 'bg-[#310264]' },
      ],
      channels,
      projectedSaDeductionCents,
      projectedNetBatchPayoutCents,
      projectedPfHeadroomAfterCents,
      projectedPfUtilPct,
    };
  }, [core, receipts, simUptakePct]);

  const exportAnalyticsCsv = () => {
    downloadCsv(
      `ritch-capital-employer-analytics-${sme.id || 'sme'}.csv`,
      ['Metric / Facility', 'Value / Outstanding', 'Limit / Benchmark', 'Ratio / Notes'],
      [
        ['Approved Credit Limits (KES)', (core.totalLimit / 100).toFixed(2), '', `${facilities.length} facilities`],
        ['Outstanding Exposure (KES)', (core.totalExposure / 100).toFixed(2), (core.totalLimit / 100).toFixed(2), `${analyticsCalc.utilizationPct}% utilized`],
        ['Monthly Net Payroll (KES)', (core.monthlyNetPayroll / 100).toFixed(2), (core.pfAvailable / 100).toFixed(2), `${analyticsCalc.payrollRunway}x PF cycles`],
        ['Employer SA Obligor (KES)', (core.saLiability / 100).toFixed(2), (core.theoreticalSaCapCents / 100).toFixed(2), `${analyticsCalc.saAdoptionPct}% of 1/3 cap`],
        ...facilities.map((f: any) => [
          `${f.facility_no} (${f.product_family})`,
          (Number(f.outstanding_principal_cents || 0) / 100).toFixed(2),
          (Number(f.approved_limit_cents || 0) / 100).toFixed(2),
          f.status,
        ]),
      ]
    );
  };

  return (
    <div className="space-y-6">
      {/* ===================================================================== */}
      {/* SUBMODULE 1: DASHBOARD > OVERVIEW (sme:dashboard)                     */}
      {/* ===================================================================== */}
      {!isAnalytics && (
        <div className="space-y-5">
          {/* Employer Command Hero Banner */}
          <div className="rounded-2xl bg-gradient-to-r from-[#310264] via-[#4A0580] to-[#9403AC] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex flex-wrap items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                  <Building2 className="h-3.5 w-3.5" />
                  Employer Portal · {sme.legal_name || user.fullName}
                  <span className="rounded-full bg-white/15 px-2 py-0.5 text-[10px] font-bold text-white">
                    KYB {sme.kyb_status || 'UNKNOWN'}
                  </span>
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Payroll Financing, Credit Limits &amp; Workforce Overview
                </h1>
                <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-white/85">
                  <span>Signed in as <strong>{user.fullName}</strong> ({user.role})</span>
                  <span>• Reg: <strong>{sme.registration_number || '—'}</strong></span>
                  <span>• KRA: <strong>{sme.kra_pin || '—'}</strong></span>
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {onNavigate && (
                  <>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:payroll-prepare')}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#E05C00]"
                    >
                      <Wallet className="h-3.5 w-3.5" /> Prepare Payroll Batch
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:roster-upload')}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                    >
                      <Upload className="h-3.5 w-3.5" /> Monthly roll call
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:repayments')}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                    >
                      <CreditCard className="h-3.5 w-3.5" /> Record Repayment
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={onReload}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <RefreshCw className="h-3.5 w-3.5" /> Refresh
                </button>
              </div>
            </div>

            {/* Live Cycle Status Strip */}
            <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-white/15 pt-3 text-xs">
              <div className="inline-flex items-center gap-1.5 rounded-xl bg-white/10 px-3 py-1.5">
                <Calendar className="h-3.5 w-3.5 text-[#FE9A02]" />
                <span className="text-white/80">Next Payroll:</span>
                <strong className="font-mono-num">{sme.next_payroll_date || 'Monthly 25th'}</strong>
                {core.daysToPayroll !== null && (
                  <span className="rounded-full bg-[#FE9A02] px-2 py-0.5 font-mono-num text-[10px] font-extrabold text-[#310264]">
                    {core.daysToPayroll >= 0 ? `in ${core.daysToPayroll}d` : `${Math.abs(core.daysToPayroll)}d ago`}
                  </span>
                )}
              </div>
              <div className="inline-flex items-center gap-1.5 rounded-xl bg-white/10 px-3 py-1.5">
                <Clock className="h-3.5 w-3.5 text-[#FE9A02]" />
                <span className="text-white/80">15th–20th Employee SA Window:</span>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-extrabold ${
                    core.saWindowOpen && sme.status === 'ACTIVE' && data.saConfig?.enabled ? 'bg-emerald-400 text-[#1A0D2E]' : 'bg-white/20 text-white'
                  }`}
                >
                  {sme.status !== 'ACTIVE' || !data.saConfig?.enabled ? 'EMPLOYER INACTIVE' : core.saWindowOpen ? 'OPEN NOW' : 'OUTSIDE WINDOW'}
                </span>
              </div>
            </div>
          </div>

          {/* Conditional Action Alerts Strip */}
          {(core.pendingBatches.length > 0 || core.pendingChequesCount > 0 || core.departedObligorCount > 0) && (
            <div className="grid gap-2.5 sm:grid-cols-3">
              {core.pendingBatches.length > 0 && (
                <button
                  type="button"
                  onClick={() => onNavigate?.('sme:payroll')}
                  className="flex items-center justify-between gap-2 rounded-xl border border-[#F86805]/40 bg-[#FFF7ED] px-3.5 py-2.5 text-left text-xs transition hover:border-[#F86805]"
                >
                  <div className="flex items-center gap-2 text-[#C84E00]">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>
                      <strong>{core.pendingBatches.length} Payroll Batch</strong> awaiting SME Approver sign-off
                    </span>
                  </div>
                  <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[#C84E00]" />
                </button>
              )}
              {core.pendingChequesCount > 0 && (
                <button
                  type="button"
                  onClick={() => onNavigate?.('sme:repayments')}
                  className="flex items-center justify-between gap-2 rounded-xl border border-[#9403AC]/30 bg-[#FAF5FF] px-3.5 py-2.5 text-left text-xs transition hover:border-[#9403AC]"
                >
                  <div className="flex items-center gap-2 text-[#310264]">
                    <Clock className="h-4 w-4 shrink-0 text-[#9403AC]" />
                    <span>
                      <strong>{core.pendingChequesCount} Uncleared Cheque(s)</strong> ({formatKes(core.pendingCheques)})
                    </span>
                  </div>
                  <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[#9403AC]" />
                </button>
              )}
              {core.departedObligorCount > 0 && (
                <button
                  type="button"
                  onClick={() => onNavigate?.('sme:sa-ledger')}
                  className="flex items-center justify-between gap-2 rounded-xl border border-[#A30653]/35 bg-rose-50 px-3.5 py-2.5 text-left text-xs transition hover:border-[#A30653]"
                >
                  <div className="flex items-center gap-2 text-[#A30653]">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>
                      <strong>{core.departedObligorCount} Departed Staff</strong> with active SA obligor recovery
                    </span>
                  </div>
                  <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[#A30653]" />
                </button>
              )}
            </div>
          )}

          {/* ALL 8 OVERVIEW KPI CARDS PRESERVED WITH CLEAN LOWERED AMOUNTS & DRILL-DOWN */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Approved Credit Limits"
              value={formatKes(core.totalLimit)}
              tone="purple"
              onClick={onNavigate ? () => onNavigate('sme:facilities') : undefined}
            />
            <MetricCard
              label="Outstanding Exposure"
              value={formatKes(core.totalExposure)}
              tone="magenta"
              onClick={onNavigate ? () => onNavigate('sme:facilities') : undefined}
            />
            <MetricCard
              label="Available Payroll Limit"
              value={formatKes(core.pfAvailable)}
              tone="teal"
              onClick={onNavigate ? () => onNavigate('sme:payroll-prepare') : undefined}
            />
            <MetricCard
              label="Employer SA Obligor"
              value={formatKes(core.saLiability)}
              tone="orange"
              onClick={onNavigate ? () => onNavigate('sme:sa-ledger') : undefined}
            />
            <MetricCard
              label="Active Roster Staff"
              value={String(core.activeEmployees.length)}
              tone="purple"
              onClick={onNavigate ? () => onNavigate('sme:roster') : undefined}
            />
            <MetricCard
              label="Monthly Net Payroll"
              value={formatKes(core.monthlyNetPayroll)}
              tone="magenta"
              onClick={onNavigate ? () => onNavigate('sme:roster-upload') : undefined}
            />
            <MetricCard
              label="Cleared Repayments"
              value={formatKes(core.clearedReceipts)}
              tone="teal"
              onClick={onNavigate ? () => onNavigate('sme:receipts') : undefined}
            />
            <MetricCard
              label="Uncleared Cheques"
              value={formatKes(core.pendingCheques)}
              tone="orange"
              onClick={onNavigate ? () => onNavigate('sme:repayments') : undefined}
            />
          </div>

          {/* Upgraded Two-Column Operational Panels */}
          <div className="grid gap-5 lg:grid-cols-12">
            {/* Payroll Drawdowns & 3-Constraint Maturity Engine */}
            <div className="lg:col-span-7 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-extrabold text-[#310264]">
                    Payroll Financing Drawdowns &amp; 3-Constraint Maturity Engine
                  </h2>
                  <p className="text-[11px] text-[#5B4D72]">
                    New payroll loans are due 30 days after release. Earlier batches keep their agreed due dates.
                  </p>
                </div>
                <Badge tone="magenta">No Auto-Debit</Badge>
              </div>
              {drawdowns.length === 0 ? (
                <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-6 text-center text-xs text-[#5B4D72]">
                  No active payroll drawdowns recorded yet. Prepare a payroll batch to draw against your Payroll Financing facility.
                </div>
              ) : (
                <div className="space-y-2.5">
                  {drawdowns.map((d: any) => {
                    const daysLeft = daysBetween(core.todayIso, d.effective_due_date);
                    const totalDrawn = Number(d.principal_cents || d.amount_cents || d.outstanding_cents || 0);
                    const outstanding = Number(d.outstanding_cents || 0);
                    const repaidPct =
                      totalDrawn > 0 ? Math.min(100, Math.max(0, Math.round(((totalDrawn - outstanding) / totalDrawn) * 100))) : 0;
                    const ctrl = d.controlling_constraint || 'STANDARD';
                    return (
                      <div key={d.id} className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3.5 text-xs space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono-num font-extrabold text-[#310264]">{d.drawdown_no}</span>
                            <Badge tone="orange">{ctrl}</Badge>
                            {daysLeft !== null && (
                              <Badge tone={daysLeft < 0 ? 'red' : daysLeft <= 5 ? 'gold' : 'teal'}>
                                {daysLeft >= 0 ? `Due in ${daysLeft}d` : `${Math.abs(daysLeft)}d overdue`}
                              </Badge>
                            )}
                          </div>
                          {onNavigate && outstanding > 0 && (
                            <button
                              type="button"
                              onClick={() => onNavigate('sme:repayments')}
                              className="rounded-lg bg-[#310264] px-2.5 py-1 text-[11px] font-bold text-white hover:bg-[#4A0580]"
                            >
                              Pay Drawdown
                            </button>
                          )}
                        </div>

                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 text-[11px]">
                          <div className="rounded-lg bg-white px-2.5 py-1.5 border border-[#E6E0F0]">
                            <div className="text-[10px] text-[#5B4D72]">Outstanding</div>
                            <strong className="font-mono-num text-[#1A0D2E]">{formatKes(outstanding)}</strong>
                          </div>
                          <div className={`rounded-lg px-2.5 py-1.5 border ${d.effective_due_date === d.maturity_30d_date ? 'border-[#9403AC] bg-[#FAF5FF]' : 'border-[#E6E0F0] bg-white'}`}>
                            <div className="text-[10px] text-[#5B4D72]">30-Day Cap</div>
                            <strong className="font-mono-num text-[#310264]">{d.maturity_30d_date || '—'}</strong>
                          </div>
                          <div className={`rounded-lg px-2.5 py-1.5 border ${d.effective_due_date === d.maturity_24th_date ? 'border-[#9403AC] bg-[#FAF5FF]' : 'border-[#E6E0F0] bg-white'}`}>
                            <div className="text-[10px] text-[#5B4D72]">Before 25th</div>
                            <strong className="font-mono-num text-[#310264]">{d.maturity_24th_date || '—'}</strong>
                          </div>
                          <div className={`rounded-lg px-2.5 py-1.5 border ${d.effective_due_date === d.maturity_next_payroll_date ? 'border-[#9403AC] bg-[#FAF5FF]' : 'border-[#E6E0F0] bg-white'}`}>
                            <div className="text-[10px] text-[#5B4D72]">Before Payroll</div>
                            <strong className="font-mono-num text-[#310264]">{d.maturity_next_payroll_date || '—'}</strong>
                          </div>
                        </div>

                        <div className="space-y-1">
                          <div className="flex justify-between text-[10px] text-[#5B4D72]">
                            <span>Controlling Maturity: <strong className="text-[#310264]">{d.effective_due_date}</strong></span>
                            <span className="font-mono-num">{repaidPct}% settled</span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
                            <div className="h-full rounded-full bg-[#087F8C]" style={{ width: `${repaidPct}%` }} />
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Workforce Net Salary & 1/3 Advance Cap Snapshot */}
            <div className="lg:col-span-5 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-extrabold text-[#310264]">
                    Workforce Net Salary &amp; 1/3 Advance Cap
                  </h2>
                  <p className="text-[11px] text-[#5B4D72]">
                    Active staff pre-approved up to 1/3 confirmed net salary
                  </p>
                </div>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate('sme:roster')}
                    className="text-[11px] font-bold text-[#9403AC] hover:underline"
                  >
                    Full Roster →
                  </button>
                )}
              </div>

              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
                <input
                  value={empSearch}
                  onChange={(e) => setEmpSearch(e.target.value)}
                  placeholder="Quick search staff name, code, account..."
                  className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] py-1.5 pl-8 pr-3 text-xs focus:border-[#9403AC] focus:outline-none"
                />
              </div>

              <div className="space-y-2.5 text-xs max-h-[340px] overflow-y-auto pr-1">
                {filteredRoster.length === 0 ? (
                  <div className="rounded-xl bg-[#FAF8FD] p-6 text-center text-[#5B4D72]">
                    No active employees match your filter.
                  </div>
                ) : (
                  filteredRoster.slice(0, 6).map((e: any) => {
                    const cap = Math.floor(Number(e.net_salary_cents || 0) / 100 / 3) * 100;
                    const used = core.saByEmployee.get(e.id) || 0;
                    const utilPct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0;
                    return (
                      <div key={e.id} className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="font-bold text-[#310264]">
                            {e.full_name} <span className="font-mono-num text-[10px] font-semibold text-[#5B4D72]">({e.employee_code})</span>
                          </div>
                          <Badge tone={e.payout_channel === 'MPESA' ? 'teal' : 'purple'}>{e.payout_channel}</Badge>
                        </div>
                        <div className="flex justify-between font-mono-num text-[11px] text-[#5B4D72]">
                          <span>Net: <strong className="text-[#1A0D2E]">{formatKes(e.net_salary_cents)}</strong></span>
                          <span>1/3 Cap: <strong className="text-[#9403AC]">{formatKes(cap)}</strong></span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
                          <div
                            className={`h-full rounded-full ${utilPct >= 90 ? 'bg-[#A30653]' : utilPct > 0 ? 'bg-[#F86805]' : 'bg-[#087F8C]'}`}
                            style={{ width: `${Math.max(4, utilPct)}%` }}
                          />
                        </div>
                        <div className="flex justify-between text-[10px] text-[#5B4D72]">
                          <span>SA Drawn: {formatKes(used)} ({utilPct}%)</span>
                          <span className="font-mono-num">{e.payout_account || '—'}</span>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SUBMODULE 2: DASHBOARD > ANALYTICS (sme:analytics)                    */}
      {/* ===================================================================== */}
      {isAnalytics && (
        <div className="space-y-5">
          {/* Dedicated Analytics Banner */}
          <div className="rounded-2xl bg-gradient-to-r from-[#087F8C] via-[#06636e] to-[#310264] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                  <BarChart3 className="h-3.5 w-3.5" />
                  Employer Credit, Payroll &amp; Workforce Intelligence
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Facility Utilization, Workforce Mix &amp; Upcoming Payroll Simulator
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Deep-dive treasury ratios, credit facility headroom, M-Pesa vs Bank distribution &amp; projected advance netting scenarios.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={exportAnalyticsCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#E05C00]"
                >
                  <Download className="h-3.5 w-3.5" /> Export Analytics CSV
                </button>
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Printer className="h-3.5 w-3.5" /> Print Executive Pack
                </button>
              </div>
            </div>
          </div>

          {/* 4 Analytical Efficiency & Risk Ratio Cards */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Credit Line Utilization</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#310264]">{analyticsCalc.utilizationPct}%</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                {formatKes(core.totalExposure)} of {formatKes(core.totalLimit)} used
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Payroll Limit Runway</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#087F8C]">{analyticsCalc.payrollRunway}× Cycles</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                {formatKes(core.pfAvailable)} available headroom
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Workforce 1/3 SA Adoption</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#F86805]">{analyticsCalc.saAdoptionPct}%</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                Cap: {formatKes(core.theoreticalSaCapCents)} across {core.activeEmployees.length} staff
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Repayment Clearance Rate</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-emerald-700">{analyticsCalc.clearanceRatePct === null ? '—' : analyticsCalc.clearanceRatePct + '%'}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                {core.pendingChequesCount} uncleared cheque(s)
              </div>
            </div>
          </div>

          {/* Interactive Upcoming Payroll & SA Uptake Simulator */}
          <div className="rounded-2xl border border-[#087F8C]/30 bg-gradient-to-br from-[#F0FDFA] to-white p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2 text-xs font-extrabold text-[#310264]">
                  <Sliders className="h-4 w-4 text-[#087F8C]" />
                  Interactive Upcoming Payroll &amp; Salary Advance Cashflow Simulator
                </div>
                <p className="mt-0.5 text-[11px] text-[#5B4D72]">
                  Simulate workforce Salary Advance uptake on the 15th–20th window and inspect net Payroll Financing drawdown impact.
                </p>
              </div>
              <Badge tone="teal">Simulated Uptake: {simUptakePct}% of 1/3 Cap</Badge>
            </div>

            <div className="grid gap-4 lg:grid-cols-12 items-center">
              <div className="lg:col-span-5 space-y-2">
                <div className="flex justify-between text-xs font-bold text-[#310264]">
                  <span>Projected Employee Advance Uptake</span>
                  <span className="font-mono-num text-[#087F8C]">{simUptakePct}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  value={simUptakePct}
                  onChange={(e) => setSimUptakePct(Number(e.target.value))}
                  className="w-full accent-[#087F8C]"
                />
                <div className="flex justify-between text-[10px] text-[#5B4D72]">
                  <span>0% (No Advances)</span>
                  <span>50% Moderate</span>
                  <span>100% Max 1/3 Cap</span>
                </div>
              </div>

              <div className="lg:col-span-7 grid gap-2.5 sm:grid-cols-4 text-xs">
                <div className="rounded-xl border border-[#E6E0F0] bg-white p-3">
                  <div className="text-[10px] text-[#5B4D72]">Total Net Payroll</div>
                  <div className="mt-0.5 font-mono-num font-bold text-[#310264]">{formatKes(core.monthlyNetPayroll)}</div>
                </div>
                <div className="rounded-xl border border-[#E6E0F0] bg-white p-3">
                  <div className="text-[10px] text-[#5B4D72]">SA Auto-Netted</div>
                  <div className="mt-0.5 font-mono-num font-bold text-[#F86805]">−{formatKes(analyticsCalc.projectedSaDeductionCents)}</div>
                </div>
                <div className="rounded-xl border border-[#087F8C]/30 bg-white p-3">
                  <div className="text-[10px] text-[#06636D]">Net Batch Drawdown</div>
                  <div className="mt-0.5 font-mono-num font-extrabold text-[#087F8C]">{formatKes(analyticsCalc.projectedNetBatchPayoutCents)}</div>
                </div>
                <div className="rounded-xl border border-[#E6E0F0] bg-white p-3">
                  <div className="text-[10px] text-[#5B4D72]">Post-Run PF Usage</div>
                  <div className="mt-0.5 font-mono-num font-extrabold text-[#9403AC]">{analyticsCalc.projectedPfUtilPct}%</div>
                </div>
              </div>
            </div>
          </div>

          {/* Analytics Visual Charts Row */}
          <div className="grid gap-5 lg:grid-cols-12">
            {/* Facility Utilization & Headroom Bars */}
            <div className="lg:col-span-6 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#310264]">
                  <Landmark className="h-4 w-4 text-[#9403AC]" /> Facility Utilization vs. Remaining Headroom
                </h2>
                {onNavigate && (
                  <button type="button" onClick={() => onNavigate('sme:facilities')} className="text-[11px] font-bold text-[#9403AC] hover:underline">
                    Facilities →
                  </button>
                )}
              </div>
              <div className="space-y-3">
                {facilities.map((f: any) => {
                  const lim = Number(f.approved_limit_cents || 0);
                  const out = Number(f.outstanding_principal_cents || 0);
                  const avail = Math.max(0, lim - out);
                  const pct = lim > 0 ? Math.min(100, Math.round((out / lim) * 100)) : 0;
                  return (
                    <div key={f.id} className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3.5 text-xs space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <span className="font-mono-num font-bold text-[#310264]">{f.facility_no}</span> ·{' '}
                          <span className="font-semibold text-[#5B4D72]">{String(f.product_family).replace(/_/g, ' ')}</span>
                        </div>
                        <Badge tone={pct > 85 ? 'orange' : 'teal'}>{pct}% Used</Badge>
                      </div>
                      <div className="h-2.5 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
                        <div
                          className={`h-full rounded-full ${pct > 85 ? 'bg-[#F86805]' : 'bg-gradient-to-r from-[#310264] to-[#9403AC]'}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <div className="flex justify-between font-mono-num text-[11px] text-[#5B4D72]">
                        <span>Used: <strong className="text-[#1A0D2E]">{formatKes(out)}</strong></span>
                        <span>Available: <strong className="text-[#087F8C]">{formatKes(avail)}</strong></span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Workforce Salary Bands & Payout Channel Donut */}
            <div className="lg:col-span-6 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#310264]">
                  <Users className="h-4 w-4 text-[#087F8C]" /> Workforce Payout Channels &amp; Salary Bands
                </h2>
                <Badge tone="purple">{core.activeEmployees.length} Active Staff</Badge>
              </div>

              {/* SVG Payout Channel Donut */}
              <div className="flex flex-wrap items-center gap-6 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-4">
                <svg viewBox="0 0 120 120" className="h-24 w-24 shrink-0">
                  <circle cx="60" cy="60" r="44" fill="none" stroke="#E6E0F0" strokeWidth="14" />
                  <circle
                    cx="60"
                    cy="60"
                    r="44"
                    fill="none"
                    stroke="#087F8C"
                    strokeWidth="14"
                    strokeDasharray={`${(analyticsCalc.mpesaPct / 100) * 276.46} 276.46`}
                    transform="rotate(-90 60 60)"
                  />
                  <text x="60" y="58" textAnchor="middle" className="fill-[#310264] text-[15px] font-extrabold font-mono-num">
                    {analyticsCalc.mpesaPct}%
                  </text>
                  <text x="60" y="72" textAnchor="middle" className="fill-[#5B4D72] text-[8px] font-bold">
                    M-PESA
                  </text>
                </svg>
                <div className="flex-1 space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-2 font-semibold text-[#1A0D2E]">
                      <span className="h-2.5 w-2.5 rounded-full bg-[#087F8C]" /> M-Pesa Wallet Payouts
                    </span>
                    <strong className="font-mono-num text-[#087F8C]">{analyticsCalc.mpesaCount} staff ({analyticsCalc.mpesaPct}%)</strong>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-2 font-semibold text-[#1A0D2E]">
                      <span className="h-2.5 w-2.5 rounded-full bg-[#310264]" /> Direct Bank EFT Payouts
                    </span>
                    <strong className="font-mono-num text-[#310264]">{analyticsCalc.bankCount} staff ({analyticsCalc.bankPct}%)</strong>
                  </div>
                </div>
              </div>

              {/* Net Salary Band Distribution */}
              <div className="space-y-2.5">
                <div className="text-[11px] font-bold uppercase tracking-wide text-[#5B4D72]">Net Salary Tier Distribution</div>
                {analyticsCalc.bands.map((b) => {
                  const share = core.activeEmployees.length > 0 ? Math.round((b.count / core.activeEmployees.length) * 100) : 0;
                  return (
                    <div key={b.label} className="space-y-1 text-xs">
                      <div className="flex justify-between">
                        <span className="font-semibold text-[#1A0D2E]">{b.label}</span>
                        <span className="font-mono-num text-[#5B4D72]">{b.count} staff ({share}%)</span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
                        <div className={`h-full rounded-full ${b.tone}`} style={{ width: `${share}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Payroll Batch History & Repayment Channel Mix */}
          <div className="grid gap-5 lg:grid-cols-12">
            <div className="lg:col-span-7 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#310264]">
                  <FileSpreadsheet className="h-4 w-4 text-[#9403AC]" /> Recent Payroll Batch Execution History
                </h2>
                {onNavigate && (
                  <button type="button" onClick={() => onNavigate('sme:payroll')} className="text-[11px] font-bold text-[#9403AC] hover:underline">
                    All Batches →
                  </button>
                )}
              </div>
              {payrollBatches.length === 0 ? (
                <div className="rounded-xl bg-[#FAF8FD] p-5 text-center text-xs text-[#5B4D72]">
                  No payroll batches submitted yet.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] uppercase text-[#5B4D72]">
                        <th className="px-2.5 py-2">Batch No</th>
                        <th className="px-2.5 py-2">Period</th>
                        <th className="px-2.5 py-2 text-right">Total Net</th>
                        <th className="px-2.5 py-2 text-right">SA Netted</th>
                        <th className="px-2.5 py-2 text-right">Net Payout</th>
                        <th className="px-2.5 py-2">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E6E0F0]">
                      {payrollBatches.slice(0, 5).map((b: any) => (
                        <tr key={b.id}>
                          <td className="px-2.5 py-2 font-mono-num font-bold text-[#310264]">{b.batch_no}</td>
                          <td className="px-2.5 py-2 font-mono-num">{b.period_label}</td>
                          <td className="px-2.5 py-2 text-right font-mono-num">{formatKes(b.total_net_salary_cents)}</td>
                          <td className="px-2.5 py-2 text-right font-mono-num text-[#F86805]">{formatKes(b.total_sa_deduction_cents)}</td>
                          <td className="px-2.5 py-2 text-right font-mono-num font-bold text-[#087F8C]">{formatKes(b.total_payout_cents)}</td>
                          <td className="px-2.5 py-2"><Badge tone={b.status === 'RELEASED' ? 'teal' : 'orange'}>{b.status}</Badge></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="lg:col-span-5 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#310264]">
                  <CheckCircle2 className="h-4 w-4 text-[#087F8C]" /> Manual Repayment Channel Mix
                </h2>
                {onNavigate && (
                  <button type="button" onClick={() => onNavigate('sme:receipts')} className="text-[11px] font-bold text-[#087F8C] hover:underline">
                    Receipts →
                  </button>
                )}
              </div>
              <div className="space-y-2.5">
                {analyticsCalc.channels.map((ch) => (
                  <div key={ch.channel} className="flex items-center justify-between rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3.5 py-2.5 text-xs">
                    <div>
                      <div className="font-bold text-[#310264]">{ch.channel.replace(/_/g, ' ')}</div>
                      <div className="text-[10px] text-[#5B4D72]">{ch.count} transaction(s)</div>
                    </div>
                    <div className="font-mono-num font-extrabold text-[#087F8C]">{formatKes(ch.amountCents)}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
