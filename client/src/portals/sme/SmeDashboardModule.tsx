import { BatchStatus } from '../../components/BatchStatus';
import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BarChart3,
  CheckCircle2,
  Clock,
  Download,
  FileSpreadsheet,
  Landmark,
  Printer,
  Search,
  Sliders,
  Users,
} from 'lucide-react';
import { dueRuleLabel } from '../../utils/loanLabels';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { PayrollBalances } from './PayrollBalances';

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
    const outstanding = activeAdvances.filter((a:any)=>Number(a.remaining_recovery_cents ?? a.requested_amount_cents)>0);
    const saLiability = outstanding.reduce((s:number,a:any)=>s+Number(a.remaining_recovery_cents ?? a.requested_amount_cents),0);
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

    // Active SA per employee for advance limit utilization bars
    const saByEmployee = new Map<string, number>();
    for (const a of activeAdvances) {
      saByEmployee.set(a.employee_id, (saByEmployee.get(a.employee_id) || 0) + Number(a.remaining_recovery_cents ?? a.requested_amount_cents ?? 0));
    }
    const departedObligorCount = employees.filter(
      (e: any) => e.status !== 'ACTIVE' && (saByEmployee.get(e.id) || 0) > 0
    ).length;

    const theoreticalSaCapCents = activeEmployees.reduce(
      (s: number, e: any) => s + Number(e.advance_limit_cents ?? 0),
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
      saLiability, outstandingCount:outstanding.length,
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
    const payoutMix = [
      ['MPESA', 'M-Pesa', '#377344'],
      ['BANK', 'Bank transfer', '#022080'],
      ['AIRTEL', 'Airtel Money', '#B42318'],
    ].map(([channel, label, color]) => {
      const count = core.activeEmployees.filter((e: any) => e.payout_channel === channel).length;
      const share = core.activeEmployees.length ? 100 * count / core.activeEmployees.length : 0;
      return { channel, label, count, share, color };
    });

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
      payoutMix,
      bands: [
        { label: 'Up to KES 40,000', count: bandLow.length, tone: 'bg-[#17803A]' },
        { label: 'KES 40,001 – 80,000', count: bandMid.length, tone: 'bg-[#0149C5]' },
        { label: 'Above KES 80,000', count: bandHigh.length, tone: 'bg-[#162E6E]' },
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
        ['Employer SA Obligor (KES)', (core.saLiability / 100).toFixed(2), (core.theoreticalSaCapCents / 100).toFixed(2), `${analyticsCalc.saAdoptionPct}% of advance limit`],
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
          <PayrollBalances
            company={sme.legal_name || user.fullName} verified={sme.kyb_status || 'Unknown'}
            date={sme.next_payroll_date} days={core.daysToPayroll}
            window={sme.status !== 'ACTIVE' || !data.saConfig?.enabled ? 'Programme inactive' : !data.saConfig?.feeBps ? 'Employer rate missing' : core.saWindowOpen ? 'Window open' : 'Window closed'}
            available={core.pfFacility?core.pfAvailable:null} staff={core.activeEmployees.length}
            monthly={core.monthlyNetPayroll} advances={core.saLiability} outstandingCount={core.outstandingCount}
            approved={core.totalLimit} exposure={core.totalExposure} cleared={core.clearedReceipts}
            pending={core.pendingCheques} navigate={onNavigate} refresh={onReload}
          />
          <section className="pay-attention">
          <h2 className="font-bold text-[#162E6E]">Priority Actions</h2>
          {!core.pendingBatches.length && !core.pendingChequesCount && !core.departedObligorCount && (
            <p className="rounded-xl border border-[#DCE4F2] bg-white p-4 text-sm text-[#3D4B67]">No payroll approvals, uncleared cheques or staff recoveries need attention.</p>
          )}
          {(core.pendingBatches.length > 0 || core.pendingChequesCount > 0 || core.departedObligorCount > 0) && (
            <div className="grid gap-2.5 sm:grid-cols-3">
              {core.pendingBatches.length > 0 && (
                <button
                  type="button"
                  onClick={() => onNavigate?.('sme:payroll')}
                  className="flex items-center justify-between gap-2 rounded-xl border border-[#F59E0B]/40 bg-[#FFF7ED] px-3.5 py-2.5 text-left text-xs transition hover:border-[#F59E0B]"
                >
                  <div className="flex items-center gap-2 text-[#B54708]">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>
                      <strong>{core.pendingBatches.length} payroll {core.pendingBatches.length === 1 ? 'batch' : 'batches'}</strong> awaiting employer approval
                    </span>
                  </div>
                  <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[#B54708]" />
                </button>
              )}
              {core.pendingChequesCount > 0 && (
                <button
                  type="button"
                  onClick={() => onNavigate?.('sme:repayments')}
                  className="flex items-center justify-between gap-2 rounded-xl border border-[#0149C5]/30 bg-[#F1F6FF] px-3.5 py-2.5 text-left text-xs transition hover:border-[#0149C5]"
                >
                  <div className="flex items-center gap-2 text-[#162E6E]">
                    <Clock className="h-4 w-4 shrink-0 text-[#0149C5]" />
                    <span>
                      <strong>{core.pendingChequesCount} uncleared {core.pendingChequesCount === 1 ? 'cheque' : 'cheques'}</strong> ({formatKes(core.pendingCheques)})
                    </span>
                  </div>
                  <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[#0149C5]" />
                </button>
              )}
              {core.departedObligorCount > 0 && (
                <button
                  type="button"
                  onClick={() => onNavigate?.('sme:sa-ledger')}
                  className="flex items-center justify-between gap-2 rounded-xl border border-[#B42318]/35 bg-rose-50 px-3.5 py-2.5 text-left text-xs transition hover:border-[#B42318]"
                >
                  <div className="flex items-center gap-2 text-[#B42318]">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>
                      <strong>{core.departedObligorCount} Departed Staff</strong> with active SA obligor recovery
                    </span>
                  </div>
                  <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[#B42318]" />
                </button>
              )}
            </div>
          )}

          </section>

          <details className="pay-identity">
            <summary>Employer and account details</summary>
            <p>{sme.legal_name} · Registration {sme.registration_number || 'Unavailable'} · KRA PIN {sme.kra_pin || 'Unavailable'}</p>
            <p>Signed in as {user.fullName} · {user.role.replaceAll('_',' ')}</p>
          </details>
          <div className="grid gap-5 lg:grid-cols-12">
            {/* Payroll Drawdowns & 3-Constraint Maturity Engine */}
            <div className="lg:col-span-7 rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-extrabold text-[#162E6E]">
                    Payroll loans
                  </h2>
                  <p className="text-[11px] text-[#4A5878]">
                    New payroll loans are due 30 days after release. Earlier batches keep their agreed due dates.
                  </p>
                </div>
                <Badge tone="magenta">No automatic deductions</Badge>
              </div>
              {drawdowns.length === 0 ? (
                <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-6 text-center text-xs text-[#4A5878]">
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
                    const ctrl = dueRuleLabel(d.controlling_constraint);
                    return (
                      <div key={d.id} className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3.5 text-xs space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono-num font-extrabold text-[#162E6E]">{d.drawdown_no}</span>
                            {outstanding > 0 ? <Badge tone="orange">{ctrl}</Badge> : <Badge tone="green">Paid off</Badge>}
                            {outstanding > 0 && daysLeft !== null && (
                              <Badge tone={daysLeft < 0 ? 'red' : daysLeft <= 5 ? 'gold' : 'teal'}>
                                {daysLeft >= 0 ? `Due in ${daysLeft}d` : `${Math.abs(daysLeft)}d overdue`}
                              </Badge>
                            )}
                          </div>
                          {onNavigate && outstanding > 0 && (
                            <button
                              type="button"
                              onClick={() => onNavigate('sme:repayments')}
                              className="rounded-lg bg-[#162E6E] px-2.5 py-1 text-[11px] font-bold text-white hover:bg-[#1E3F96]"
                            >
                              Pay Drawdown
                            </button>
                          )}
                        </div>

                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 text-[11px]">
                          <div className="rounded-lg bg-white px-2.5 py-1.5 border border-[#DCE4F2]">
                            <div className="text-[10px] text-[#4A5878]">Outstanding</div>
                            <strong className="font-mono-num text-[#0F1B3D]">{formatKes(outstanding)}</strong>
                          </div>
                          <div className={`rounded-lg px-2.5 py-1.5 border ${d.effective_due_date === d.maturity_30d_date ? 'border-[#0149C5] bg-[#F1F6FF]' : 'border-[#DCE4F2] bg-white'}`}>
                            <div className="text-[10px] text-[#4A5878]">30-Day Cap</div>
                            <strong className="font-mono-num text-[#162E6E]">{d.maturity_30d_date || '—'}</strong>
                          </div>
                          <div className={`rounded-lg px-2.5 py-1.5 border ${d.effective_due_date === d.maturity_24th_date ? 'border-[#0149C5] bg-[#F1F6FF]' : 'border-[#DCE4F2] bg-white'}`}>
                            <div className="text-[10px] text-[#4A5878]">Before 25th</div>
                            <strong className="font-mono-num text-[#162E6E]">{d.maturity_24th_date || '—'}</strong>
                          </div>
                          <div className={`rounded-lg px-2.5 py-1.5 border ${d.effective_due_date === d.maturity_next_payroll_date ? 'border-[#0149C5] bg-[#F1F6FF]' : 'border-[#DCE4F2] bg-white'}`}>
                            <div className="text-[10px] text-[#4A5878]">Before Payroll</div>
                            <strong className="font-mono-num text-[#162E6E]">{d.maturity_next_payroll_date || '—'}</strong>
                          </div>
                        </div>

                        <div className="space-y-1">
                          <div className="flex justify-between text-[10px] text-[#4A5878]">
                            <span>Controlling Maturity: <strong className="text-[#162E6E]">{d.effective_due_date}</strong></span>
                            <span className="font-mono-num">{repaidPct}% settled</span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#DCE4F2]">
                            <div className="h-full rounded-full bg-[#17803A]" style={{ width: `${repaidPct}%` }} />
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Workforce Net Salary & Advance Limit Snapshot */}
            <div className="lg:col-span-5 rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-extrabold text-[#162E6E]">
                    Staff pay and advance limits
                  </h2>
                  <p className="text-[11px] text-[#4A5878]">
                    Based on active staff net pay bands and approved manual limits
                  </p>
                </div>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate('sme:roster')}
                    className="text-[11px] font-bold text-[#0149C5] hover:underline"
                  >
                    Full Roster →
                  </button>
                )}
              </div>

              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[#4A5878]" />
                <input
                  value={empSearch}
                  onChange={(e) => setEmpSearch(e.target.value)}
                  placeholder="Quick search staff name, code, account..."
                  className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] py-1.5 pl-8 pr-3 text-xs focus:border-[#0149C5] focus:outline-none"
                />
              </div>

              <div className="space-y-2.5 text-xs max-h-[340px] overflow-y-auto pr-1">
                {filteredRoster.length === 0 ? (
                  <div className="rounded-xl bg-[#F7F9FE] p-6 text-center text-[#4A5878]">
                    No active employees match your filter.
                  </div>
                ) : (
                  filteredRoster.slice(0, 6).map((e: any) => {
                    const cap = Number(e.advance_limit_cents ?? 0);
                    const used = core.saByEmployee.get(e.id) || 0;
                    const utilPct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0;
                    return (
                      <div key={e.id} className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="font-bold text-[#162E6E]">
                            {e.full_name} <span className="font-mono-num text-[10px] font-semibold text-[#4A5878]">({e.employee_code})</span>
                          </div>
                          <Badge tone={e.payout_channel === 'MPESA' ? 'teal' : 'purple'}>{e.payout_channel}</Badge>
                        </div>
                        <div className="flex justify-between font-mono-num text-[11px] text-[#4A5878]">
                          <span>Net: <strong className="text-[#0F1B3D]">{formatKes(e.net_salary_cents)}</strong></span>
                          <span>Advance limit: <strong className="text-[#0149C5]">{formatKes(cap)}</strong></span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#DCE4F2]">
                          <div
                            className={`h-full rounded-full ${utilPct >= 90 ? 'bg-[#B42318]' : utilPct > 0 ? 'bg-[#F59E0B]' : 'bg-[#17803A]'}`}
                            style={{ width: `${Math.min(100, Math.max(0, utilPct))}%` }}
                          />
                        </div>
                        <div className="flex justify-between text-[10px] text-[#4A5878]">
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
          <div className="pay-section">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#7BE495]">
                  <BarChart3 className="h-3.5 w-3.5" />
                  Employer Credit, Payroll &amp; Workforce Intelligence
                </div>
                <h1 className="font-display font-bold">Payroll analytics</h1>
                <p className="pay-subtitle">Explore credit use, pay methods and estimated deductions.</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={exportAnalyticsCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#17803A] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#126430]"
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
          <div className="pay-metrics">
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Credit Line Utilization</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#162E6E]">{analyticsCalc.utilizationPct}%</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">
                {formatKes(core.totalExposure)} of {formatKes(core.totalLimit)} used
              </div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Payroll cycles covered</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#17803A]">{analyticsCalc.payrollRunway}× Cycles</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">
                {formatKes(core.pfAvailable)} available headroom
              </div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Advance capacity used</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#0149C5]">{analyticsCalc.saAdoptionPct}%</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">
                Cap: {formatKes(core.theoreticalSaCapCents)} across {core.activeEmployees.length} staff
              </div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Repayments cleared</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-emerald-700">{analyticsCalc.clearanceRatePct === null ? '—' : analyticsCalc.clearanceRatePct + '%'}</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">
                {core.pendingChequesCount} uncleared cheque(s)
              </div>
            </div>
          </div>

          {/* Interactive Upcoming Payroll & SA Uptake Simulator */}
          <div className="rounded-2xl border border-[#17803A]/30 bg-gradient-to-br from-[#F3FDF4] to-white p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2 text-xs font-extrabold text-[#162E6E]">
                  <Sliders className="h-4 w-4 text-[#17803A]" />
                  Interactive Upcoming Payroll &amp; Salary Advance Cashflow Simulator
                </div>
                <p className="mt-0.5 text-[11px] text-[#4A5878]">
                  Simulate workforce Salary Advance uptake on the 15th–20th window and inspect net Payroll Financing drawdown impact.
                </p>
              </div>
              <Badge tone="teal">Simulated Uptake: {simUptakePct}% of Advance limit</Badge>
            </div>

            <div className="grid gap-4 lg:grid-cols-12 items-center">
              <div className="lg:col-span-5 space-y-2">
                <div className="flex justify-between text-xs font-bold text-[#162E6E]">
                  <span>Projected Employee Advance Uptake</span>
                  <span className="font-mono-num text-[#17803A]">{simUptakePct}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  value={simUptakePct}
                  onChange={(e) => setSimUptakePct(Number(e.target.value))}
                  className="w-full accent-[#17803A]"
                />
                <div className="flex justify-between text-[10px] text-[#4A5878]">
                  <span>0% (No Advances)</span>
                  <span>50% Moderate</span>
                  <span>100% Max Advance limit</span>
                </div>
              </div>

              <div className="lg:col-span-7 grid gap-2.5 sm:grid-cols-4 text-xs">
                <div className="rounded-xl border border-[#DCE4F2] bg-white p-3">
                  <div className="text-[10px] text-[#4A5878]">Total Net Payroll</div>
                  <div className="mt-0.5 font-mono-num font-bold text-[#162E6E]">{formatKes(core.monthlyNetPayroll)}</div>
                </div>
                <div className="rounded-xl border border-[#DCE4F2] bg-white p-3">
                  <div className="text-[10px] text-[#4A5878]">SA Auto-Netted</div>
                  <div className="mt-0.5 font-mono-num font-bold text-[#0149C5]">−{formatKes(analyticsCalc.projectedSaDeductionCents)}</div>
                </div>
                <div className="rounded-xl border border-[#17803A]/30 bg-white p-3">
                  <div className="text-[10px] text-[#126430]">Net Batch Drawdown</div>
                  <div className="mt-0.5 font-mono-num font-extrabold text-[#17803A]">{formatKes(analyticsCalc.projectedNetBatchPayoutCents)}</div>
                </div>
                <div className="rounded-xl border border-[#DCE4F2] bg-white p-3">
                  <div className="text-[10px] text-[#4A5878]">Post-Run PF Usage</div>
                  <div className="mt-0.5 font-mono-num font-extrabold text-[#0149C5]">{analyticsCalc.projectedPfUtilPct}%</div>
                </div>
              </div>
            </div>
          </div>

          {/* Analytics Visual Charts Row */}
          <div className="grid gap-5 lg:grid-cols-12">
            {/* Facility Utilization & Headroom Bars */}
            <div className="lg:col-span-6 rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#162E6E]">
                  <Landmark className="h-4 w-4 text-[#0149C5]" /> Facility Utilization vs. Remaining Headroom
                </h2>
                {onNavigate && (
                  <button type="button" onClick={() => onNavigate('sme:facilities')} className="text-[11px] font-bold text-[#0149C5] hover:underline">
                    Facilities →
                  </button>
                )}
              </div>
              <div className="space-y-3">
                {!facilities.length && <p className="text-sm">No credit lines to show yet.</p>}
                {facilities.map((f: any) => {
                  const lim = Number(f.approved_limit_cents || 0);
                  const out = Number(f.outstanding_principal_cents || 0);
                  const avail = Math.max(0, lim - out);
                  const pct = lim > 0 ? Math.min(100, Math.round((out / lim) * 100)) : 0;
                  return (
                    <div key={f.id} className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3.5 text-xs space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <span className="font-mono-num font-bold text-[#162E6E]">{f.facility_no}</span> ·{' '}
                          <span className="font-semibold text-[#4A5878]">{String(f.product_family).replace(/_/g, ' ')}</span>
                        </div>
                        <Badge tone={pct > 85 ? 'orange' : 'teal'}>{pct}% Used</Badge>
                      </div>
                      <div className="h-2.5 w-full overflow-hidden rounded-full bg-[#DCE4F2]">
                        <div
                          className={`h-full rounded-full ${pct > 85 ? 'bg-[#F59E0B]' : 'bg-gradient-to-r from-[#162E6E] to-[#0149C5]'}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <div className="flex justify-between font-mono-num text-[11px] text-[#4A5878]">
                        <span>Used: <strong className="text-[#0F1B3D]">{formatKes(out)}</strong></span>
                        <span>Available: <strong className="text-[#17803A]">{formatKes(avail)}</strong></span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Workforce Salary Bands & Payout Channel Donut */}
            <div className="lg:col-span-6 rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#162E6E]">
                  <Users className="h-4 w-4 text-[#17803A]" /> Workforce Payout Channels &amp; Salary Bands
                </h2>
                <Badge tone="purple">{core.activeEmployees.length} Active Staff</Badge>
              </div>

              {core.activeEmployees.length === 0 ? <p className="text-sm">No active employees to show yet.</p> :
                <ul className="space-y-3 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4">
                  {analyticsCalc.payoutMix.map(item => (
                    <li key={item.channel}>
                      <div className="mb-1 flex flex-wrap justify-between gap-2 text-sm">
                        <span>{item.label}</span>
                        <strong className="tabular-nums">{item.count} staff · {Number(item.share.toFixed(1))}%</strong>
                      </div>
                      <div className="h-2 overflow-hidden rounded-full bg-[#DCE4F2]" aria-hidden="true">
                        <div className="h-full" style={{width: item.share + '%', backgroundColor: item.color}}/>
                      </div>
                    </li>
                  ))}
                </ul>}

              {/* Net Salary Band Distribution */}
              <div className="space-y-2.5">
                <div className="text-[11px] font-bold uppercase tracking-wide text-[#4A5878]">Net Salary Tier Distribution</div>
                {analyticsCalc.bands.map((b) => {
                  const share = core.activeEmployees.length > 0 ? Math.round((b.count / core.activeEmployees.length) * 100) : 0;
                  return (
                    <div key={b.label} className="space-y-1 text-xs">
                      <div className="flex justify-between">
                        <span className="font-semibold text-[#0F1B3D]">{b.label}</span>
                        <span className="font-mono-num text-[#4A5878]">{b.count} staff ({share}%)</span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-[#DCE4F2]">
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
            <div className="lg:col-span-7 rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#162E6E]">
                  <FileSpreadsheet className="h-4 w-4 text-[#0149C5]" /> Recent Payroll Batch Execution History
                </h2>
                {onNavigate && (
                  <button type="button" onClick={() => onNavigate('sme:payroll')} className="text-[11px] font-bold text-[#0149C5] hover:underline">
                    All Batches →
                  </button>
                )}
              </div>
              {payrollBatches.length === 0 ? (
                <div className="rounded-xl bg-[#F7F9FE] p-5 text-center text-xs text-[#4A5878]">
                  No payroll batches submitted yet.
                </div>
              ) : (
                <div className="overflow-x-auto" role="region" aria-label="Payroll batch history" tabIndex={0}>
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[10px] uppercase text-[#4A5878]">
                        <th className="px-2.5 py-2">Batch No</th>
                        <th className="px-2.5 py-2">Period</th>
                        <th className="px-2.5 py-2 text-right">Total Net</th>
                        <th className="px-2.5 py-2 text-right">SA Netted</th>
                        <th className="px-2.5 py-2 text-right">Net Payout</th>
                        <th className="min-w-56 px-2.5 py-2">Status and next step</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#DCE4F2]">
                      {payrollBatches.slice(0, 5).map((b: any) => (
                        <tr key={b.id}>
                          <td className="px-2.5 py-2 font-mono-num font-bold text-[#162E6E]">{b.batch_no}</td>
                          <td className="px-2.5 py-2 font-mono-num">{b.period_label}</td>
                          <td className="px-2.5 py-2 text-right font-mono-num">{formatKes(b.total_net_salary_cents)}</td>
                          <td className="px-2.5 py-2 text-right font-mono-num text-[#0149C5]">{formatKes(b.total_sa_deduction_cents)}</td>
                          <td className="px-2.5 py-2 text-right font-mono-num font-bold text-[#17803A]">{formatKes(b.total_payout_cents)}</td>
                          <td className="px-2.5 py-2"><BatchStatus batch={b} user={user}/></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="lg:col-span-5 rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#162E6E]">
                  <CheckCircle2 className="h-4 w-4 text-[#17803A]" /> Manual Repayment Channel Mix
                </h2>
                {onNavigate && (
                  <button type="button" onClick={() => onNavigate('sme:receipts')} className="text-[11px] font-bold text-[#17803A] hover:underline">
                    Receipts →
                  </button>
                )}
              </div>
              <div className="space-y-2.5">
                {analyticsCalc.channels.map((ch) => (
                  <div key={ch.channel} className="flex items-center justify-between rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3.5 py-2.5 text-xs">
                    <div>
                      <div className="font-bold text-[#162E6E]">{ch.channel.replace(/_/g, ' ')}</div>
                      <div className="text-[10px] text-[#4A5878]">{ch.count} transaction(s)</div>
                    </div>
                    <div className="font-mono-num font-extrabold text-[#17803A]">{formatKes(ch.amountCents)}</div>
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
