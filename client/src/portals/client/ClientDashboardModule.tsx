import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Banknote,
  Building2,
  CalendarClock,
  CheckCircle2,
  CreditCard,
  FileSpreadsheet,
  Landmark,
  Percent,
  Printer,
  Receipt,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sparkles,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { MetricCard } from '../../components/common/MetricCard';
interface ClientDashboardModuleProps {
  user: AuthUser;
  activeNav: string;
  facilities: any[];
  receipts: any[];
  apps: any[];
  kyc: { profile: any; documents: any[]; checks: any[] };
  cases: any[];
  onReload: () => void;
  repayment: React.ReactNode;
  onPay?: (id: string) => void;
}

type PayChannel = 'MPESA' | 'BANK_TRANSFER' | 'CHEQUE';

function formatBpsPct(bps: unknown): string {
  return `${(Number(bps || 0) / 100).toFixed(2)}%`;
}

function formatDateShort(iso?: string | null): string {
  if (!iso) return '—';
  return iso.slice(0, 10);
}

function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value);
  return `"${s.replace(/"/g, '""')}"`;
}

function downloadCsv(filename: string, headers: string[], rows: unknown[][]): void {
  const csv = [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join(
    '\n'
  );
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export const ClientDashboardModule: React.FC<ClientDashboardModuleProps> = ({
  user,
  activeNav,
  facilities,
  receipts,
  apps,
  kyc,
  cases,
  onReload,
  repayment,
  onPay,
}) => {
  // Early-Payoff Simulator state (Analytics)
  const [monthlyPlanKes, setMonthlyPlanKes] = useState<number>(50000);
  const [lumpSumKes, setLumpSumKes] = useState<number>(0);

  const metrics = useMemo(() => {
    const totalLimit = facilities.reduce(
      (s, f) => s + Number(f.approved_limit_cents || 0),
      0
    );
    const totalDisbursed = facilities.reduce(
      (s, f) => s + Number(f.disbursed_principal_cents || 0),
      0
    );
    const totalOut = facilities.reduce(
      (s, f) => s + Number(f.outstanding_principal_cents || 0),
      0
    );
    const totalAccrued = facilities.reduce(
      (s, f) => s + Number(f.accrued_interest_fees_cents || 0),
      0
    );
    const totalPaid = Math.max(0, totalDisbursed - totalOut);
    const repaidPct = totalDisbursed > 0 ? (totalPaid / totalDisbursed) * 100 : 0;
    const utilizationPct = totalLimit > 0 ? (totalOut / totalLimit) * 100 : 0;
    const maxDpd = facilities.reduce((m, f) => Math.max(m, Number(f.days_past_due || 0)), 0);

    const earliestDueDate =
      facilities
        .filter((f) => f.status === 'ACTIVE' && (f.next_due_date || f.maturity_date))
        .map((f) => String(f.next_due_date || f.maturity_date))
        .sort()[0] || null;

    const clearedReceipts = receipts.filter((r) => r.clearing_status === 'CLEARED');
    const pendingCheques = receipts.filter((r) => r.clearing_status === 'PENDING_CLEARING');
    const clearedReceiptsCents = clearedReceipts.reduce(
      (s, r) => s + Number(r.amount_cents || 0),
      0
    );
    const pendingChequesCents = pendingCheques.reduce(
      (s, r) => s + Number(r.amount_cents || 0),
      0
    );

    const inReviewAppsCount = apps.filter((a) =>
      ['DRAFT', 'SUBMITTED', 'UNDERWRITING', 'CONDITIONALLY_APPROVED'].includes(a.status)
    ).length;
    const approvedAppsCount = apps.filter((a) =>
      ['APPROVED', 'DISBURSED'].includes(a.status)
    ).length;

    const checks = kyc.checks || [];
    const matchedChecksCount = checks.filter((c) => c.result_status === 'MATCHED').length;
    const docs = kyc.documents || [];
    const pendingDocsCount = docs.filter((d) => d.status === 'PENDING').length;
    const verifiedDocsCount = docs.filter((d) => d.status === 'VERIFIED').length;
    const openCasesCount = cases.filter(
      (c) => !['RESOLVED', 'CLOSED'].includes(c.status)
    ).length;

    // Weighted interest rate across active facilities
    const rateWeightDenom = facilities.reduce(
      (s, f) => s + Number(f.approved_limit_cents || 0),
      0
    );
    const weightedRateBps =
      rateWeightDenom > 0
        ? Math.round(
            facilities.reduce(
              (s, f) =>
                s + Number(f.interest_rate_bps || 0) * Number(f.approved_limit_cents || 0),
              0
            ) / rateWeightDenom
          )
        : Number(facilities[0]?.interest_rate_bps || 0);

    return {
      totalLimit,
      totalDisbursed,
      totalOut,
      totalAccrued,
      totalPaid,
      repaidPct,
      utilizationPct,
      maxDpd,
      earliestDueDate,
      clearedReceiptsCount: clearedReceipts.length,
      clearedReceiptsCents,
      pendingChequesCount: pendingCheques.length,
      pendingChequesCents,
      inReviewAppsCount,
      approvedAppsCount,
      checks,
      matchedChecksCount,
      docs,
      pendingDocsCount,
      verifiedDocsCount,
      openCasesCount,
      weightedRateBps,
    };
  }, [facilities, receipts, apps, kyc, cases]);

  const recentActivity = useMemo(() => {
    const recItems = receipts.map((r) => ({
      id: `rcp_${r.id}`,
      kind: 'RECEIPT' as const,
      title: `${r.receipt_no} • ${r.channel}`,
      subtitle: `${r.external_ref} (${r.value_date})`,
      amountCents: Number(r.amount_cents || 0),
      status: r.clearing_status,
      sortDate: r.created_at || r.value_date || '',
    }));
    const appItems = apps.map((a) => ({
      id: `app_${a.id}`,
      kind: 'APPLICATION' as const,
      title: `${a.application_no} • ${String(a.product_family || '').replace(/_/g, ' ')}`,
      subtitle: a.purpose || 'Credit application',
      amountCents: Number(a.requested_amount_cents || 0),
      status: a.status,
      sortDate: a.created_at || '',
    }));
    return [...recItems, ...appItems]
      .sort((a, b) => new Date(b.sortDate || 0).getTime() - new Date(a.sortDate || 0).getTime())
      .slice(0, 6);
  }, [receipts, apps]);

  // Analytics datasets
  const analyticsData = useMemo(() => {
    const sortedReceiptsAsc = [...receipts]
      .sort(
        (a, b) =>
          new Date(a.value_date || a.created_at || 0).getTime() -
          new Date(b.value_date || b.created_at || 0).getTime()
      )
      .slice(-8);
    const maxBarCents = sortedReceiptsAsc.reduce(
      (m, r) => Math.max(m, Number(r.amount_cents || 0)),
      1
    );

    const totalReceiptCents = receipts.reduce((s, r) => s + Number(r.amount_cents || 0), 0);
    const channels = (['MPESA', 'BANK_TRANSFER', 'CHEQUE'] as PayChannel[]).map((ch) => {
      const items = receipts.filter((r) => r.channel === ch);
      const sumCents = items.reduce((s, r) => s + Number(r.amount_cents || 0), 0);
      const sharePct =
        totalReceiptCents > 0 ? Math.round((sumCents / totalReceiptCents) * 1000) / 10 : 0;
      return {
        channel: ch,
        label:
          ch === 'MPESA' ? 'M-Pesa PayBill' : ch === 'BANK_TRANSFER' ? 'Bank Transfer' : 'Cheque',
        count: items.length,
        sumCents,
        sharePct,
      };
    });

    const outKes = Math.round(metrics.totalOut / 100);
    const lumpCents = Math.max(0, Math.round((Number(lumpSumKes) || 0) * 100));
    const remainingAfterLumpCents = Math.max(0, metrics.totalOut - lumpCents);
    const projectedPayoffPct =
      metrics.totalDisbursed > 0
        ? Math.min(
            100,
            Math.round(((metrics.totalPaid + Math.min(metrics.totalOut, lumpCents)) / metrics.totalDisbursed) * 1000) /
              10
          )
        : 100;
    const planKes = Math.max(1000, Number(monthlyPlanKes) || 1000);
    const baselineMonths = outKes > 0 ? Math.ceil(outKes / planKes) : 0;
    const accelOutKes = Math.round(remainingAfterLumpCents / 100);
    const acceleratedMonths = accelOutKes > 0 ? Math.ceil(accelOutKes / planKes) : 0;
    const monthsSaved = Math.max(0, baselineMonths - acceleratedMonths);

    return {
      trendReceipts: sortedReceiptsAsc,
      maxBarCents,
      channels,
      remainingAfterLumpCents,
      projectedPayoffPct,
      baselineMonths,
      acceleratedMonths,
      monthsSaved,
    };
  }, [receipts, metrics.totalOut, metrics.totalDisbursed, metrics.totalPaid, lumpSumKes, monthlyPlanKes]);

  const handleExportAnalyticsCsv = () => {
    downloadCsv(
      `client-credit-analytics-${user.userId}.csv`,
      [
        'Metric',
        'Value',
      ],
      [
        ['Borrower', user.smeId ? kyc.profile?.full_name : user.fullName],
        ['KYC Status', kyc.profile?.kyc_status || 'Not verified'],
        ['Risk Rating', kyc.profile?.risk_rating || 'Not assessed'],
        ['Approved Credit Limit', formatKes(metrics.totalLimit)],
        ['Disbursed Principal', formatKes(metrics.totalDisbursed)],
        ['Outstanding Principal', formatKes(metrics.totalOut)],
        ['Principal Repaid', formatKes(metrics.totalPaid)],
        ['Repayment Completion %', `${metrics.repaidPct.toFixed(1)}%`],
        ['Limit Utilization %', `${metrics.utilizationPct.toFixed(1)}%`],
        ['Cleared Receipts Total', formatKes(metrics.clearedReceiptsCents)],
        ['Pending Cheque Clearing', formatKes(metrics.pendingChequesCents)],
      ]
    );
  };

  const isOverview = activeNav === 'client:dashboard';

  return (
    <div className="space-y-6">
      {isOverview ? (
        <>
          {/* 1A. BORROWER HERO BANNER */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#162E6E] via-[#032695] to-[#0B3FA8] p-6 text-white shadow-lg">
            <div className="pointer-events-none absolute -right-12 -top-12 h-48 w-48 rounded-full bg-white/10 blur-2xl" />
            <div className="pointer-events-none absolute -bottom-16 left-1/3 h-40 w-40 rounded-full bg-[#F59E0B]/20 blur-2xl" />
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-blue-100">
                    <Sparkles className="h-3.5 w-3.5 text-amber-300" />
                    {user.smeId ? 'SME workspace' : 'Individual & sole-proprietor workspace'}
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300/30 bg-emerald-400/20 px-3 py-1 text-[11px] font-bold text-emerald-200">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    KYC: {kyc.profile?.kyc_status || 'Not verified'}
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold text-blue-100">
                    KRA: {kyc.profile?.kra_pin || '—'}
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold text-blue-100">
                    RM: {kyc.profile?.relationship_manager || 'Client Desk'}
                  </span>
                </div>

                <h1 className="font-display text-2xl font-extrabold tracking-tight">
                  Welcome back, {user.fullName}
                </h1>
                <p className="max-w-2xl text-xs text-blue-100/90">
                  {user.smeId ? kyc.profile?.full_name : (kyc.profile?.business_activity || 'Individual Credit Portfolio')} &bull;{' '}
                  {metrics.earliestDueDate
                    ? `Earliest upcoming instalment due ${metrics.earliestDueDate}`
                    : 'All facilities in good standing'}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={onReload}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <RefreshCw className="h-3.5 w-3.5" /> Refresh
                </button>
              </div>
            </div>
          </div>

          {/* 1B. ALL 6 DASHBOARD METRIC CARDS PRESERVED */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
            <MetricCard
              label="Approved Credit Limit"
              value={formatKes(metrics.totalLimit)}
              tone="purple"
            />
            <MetricCard
              label="Disbursed Principal"
              value={formatKes(metrics.totalDisbursed)}
              tone="magenta"
            />
            <MetricCard
              label="Outstanding Principal"
              value={formatKes(metrics.totalOut)}
              tone="orange"
            />
            <MetricCard
              label="Principal Repaid"
              value={formatKes(metrics.totalPaid)}
              tone="teal"
            />
            <MetricCard
              label="Open Applications"
              value={String(apps.length)}
              tone="purple"
            />
            <MetricCard
              label="Risk Rating"
              value={kyc.profile?.risk_rating || 'Not assessed'}
              tone="teal"
            />
          </div>

          {/* 1C. SMART ACTION & COMPLIANCE STRIP */}
          <h2 className="font-bold text-[#162E6E]">Priority Actions</h2>
          <div className="flex flex-wrap items-center gap-2.5">
            {!metrics.earliestDueDate && !metrics.pendingChequesCount && !metrics.pendingDocsCount && !metrics.openCasesCount &&
              <p className="text-sm text-[#3D4B67]">No upcoming payments or pending actions.</p>}
            {metrics.earliestDueDate && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-blue-200 bg-[#EEF3FD] px-3 py-1.5 text-xs font-semibold text-[#162E6E]">
                <CalendarClock className="h-3.5 w-3.5 text-[#0B3FA8]" />
                Next instalment due {metrics.earliestDueDate}
              </span>
            )}
            {metrics.pendingChequesCount > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800">
                <ShieldAlert className="h-3.5 w-3.5 text-amber-600" />
                {metrics.pendingChequesCount} cheque(s) pending clearing (
                {formatKes(metrics.pendingChequesCents)})
              </span>
            )}
            {metrics.pendingDocsCount > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-[#14692F]">
                <CheckCircle2 className="h-3.5 w-3.5" />
                {metrics.pendingDocsCount} KYC document(s) pending compliance review
              </span>
            )}
            {metrics.openCasesCount > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#DCE4F2] bg-white px-3 py-1.5 text-xs font-semibold text-[#162E6E]">
                <AlertTriangle className="h-3.5 w-3.5 text-[#0149C5]" />
                {metrics.openCasesCount} open support case(s)
              </span>
            )}
          </div>

          {/* 1D. TWO-COLUMN COMMAND WORKBENCH */}
          <div className="grid gap-5 lg:grid-cols-12">
            {/* Left Pane: My Active Facilities + Recent Activity Feed */}
            <div className="space-y-5 lg:col-span-7">
              <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-sm space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-base font-extrabold text-[#162E6E]">
                      My Active Facilities
                    </h2>
                    <p className="text-xs text-[#4A5878]">
                      Principal progress, pricing terms, and quick repayment selection.
                    </p>
                  </div>
                </div>

                {facilities.length === 0 ? (
                  <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-6 text-center text-xs text-[#4A5878]">
                    No active credit facilities yet. Use the Products section in the
                    sidebar to apply.
                  </div>
                ) : (
                  <div className="space-y-3">
                    {facilities.map((f) => {
                      const repaidPct = Math.min(
                        100,
                        Math.round(
                          ((Number(f.disbursed_principal_cents || 0) -
                            Number(f.outstanding_principal_cents || 0)) /
                            Math.max(1, Number(f.disbursed_principal_cents || 0))) *
                            100
                        )
                      );
                      return (
                        <div
                          key={f.id}
                          className="rounded-2xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <span className="font-mono-num text-sm font-extrabold text-[#162E6E]">
                                {f.facility_no}
                              </span>{' '}
                              <span className="text-[#4A5878]">
                                ({String(f.product_subtype || f.product_family).replace(/_/g, ' ')})
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <span className="rounded-md bg-white border border-[#DCE4F2] px-2 py-0.5 text-[10px] font-bold text-[#162E6E]">
                                {formatBpsPct(f.interest_rate_bps)} /{' '}
                                {f.interest_period || 'MONTHLY'}
                              </span>
                              <Badge>{f.status}</Badge>
                            </div>
                          </div>

                          <div className="mt-2.5 grid grid-cols-3 gap-2">
                            <div>
                              Limit: <strong>{formatKes(f.approved_limit_cents)}</strong>
                            </div>
                            <div>
                              Outstanding:{' '}
                              <strong className="text-[#0149C5]">
                                {formatKes(f.outstanding_principal_cents)}
                              </strong>
                            </div>
                            <div>
                              Next Due: <strong>{f.next_due_date || f.maturity_date || '—'}</strong>
                            </div>
                          </div>

                          <div className="mt-3">
                            <div className="mb-1 flex justify-between text-[11px] text-[#4A5878]">
                              <span>Repayment Progress</span>
                              <span className="font-bold text-[#17803A]">{repaidPct}%</span>
                            </div>
                            <div className="h-2 w-full overflow-hidden rounded-full bg-[#DCE4F2]">
                              <div
                                className="h-full rounded-full bg-[#17803A]"
                                style={{ width: `${Math.min(100, Math.max(0, repaidPct))}%` }}
                              />
                            </div>
                          </div>

                          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#DCE4F2] pt-2.5 text-[11px]">
                            <span className="text-[#4A5878]">
                              Mode: <strong>{f.repayment_mode}</strong>
                            </span>
                            <div className="flex items-center gap-2">
                              {onPay && f.outstanding_principal_cents > 0 && !['SETTLED','WRITTEN_OFF'].includes(f.status) &&
                                <button type="button" className="rounded-lg bg-[#162E6E] px-3 py-3 font-bold text-white" onClick={() => onPay(f.id)}>Select for Quick Pay</button>}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Recent Account Activity Feed */}
              <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-sm space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="font-display text-base font-extrabold text-[#162E6E]">
                    Recent Activity Feed
                  </h2>
                </div>

                {recentActivity.length === 0 ? (
                  <div className="rounded-xl bg-[#F7F9FE] p-5 text-center text-xs text-[#4A5878]">
                    No recent repayments or applications recorded yet.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {recentActivity.map((item) => (
                      <div
                        key={item.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3.5 py-2.5 text-xs"
                      >
                        <div className="flex items-center gap-2.5">
                          <div className="rounded-lg bg-white p-1.5 text-[#0B3FA8] border border-[#DCE4F2]">
                            {item.kind === 'RECEIPT' ? (
                              <Receipt className="h-3.5 w-3.5" />
                            ) : (
                              <Landmark className="h-3.5 w-3.5" />
                            )}
                          </div>
                          <div>
                            <div className="font-bold text-[#162E6E]">{item.title}</div>
                            <div className="text-[11px] text-[#4A5878]">{item.subtitle}</div>
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono-num font-bold text-[#162E6E]">
                            {formatKes(item.amountCents)}
                          </span>
                          <Badge>{item.status}</Badge>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {repayment}
          </div>
        </>
      ) : (
        <>
          {/* 2A. CLIENT ANALYTICS HERO BANNER */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#126430] via-[#126430] to-[#2E5E38] p-6 text-white shadow-lg">
            <div className="pointer-events-none absolute -right-10 -top-12 h-48 w-48 rounded-full bg-white/10 blur-2xl" />
            <div className="pointer-events-none absolute -bottom-14 left-1/4 h-40 w-40 rounded-full bg-emerald-300/15 blur-2xl" />
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2">
                <div className="inline-flex items-center gap-2 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-emerald-100">
                  <TrendingUp className="h-3.5 w-3.5 text-emerald-300" />
                  Credit and repayments
                </div>
                <h1 className="font-display text-2xl font-extrabold tracking-tight">
                  Credit &amp; Payoff Analytics — {user.smeId ? kyc.profile?.full_name : user.fullName}
                </h1>
                <p className="max-w-2xl text-xs text-emerald-50/90">
                  Review repayments, payment channels, estimated early repayment savings and verification status.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleExportAnalyticsCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-bold text-[#14692F] shadow-sm transition hover:bg-emerald-50"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" /> Export Credit Analytics CSV
                </button>
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Printer className="h-3.5 w-3.5" /> Print Credit Report
                </button>
                <button
                  type="button"
                  onClick={onReload}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <RefreshCw className="h-3.5 w-3.5" /> Refresh
                </button>
              </div>
            </div>
          </div>

          {/* 2B. ANALYTICS 4-CARD KPI STRIP */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-800">
                <span>Repayment Completion</span>
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-emerald-700">
                {metrics.repaidPct.toFixed(1)}%
              </div>
              <div className="mt-1 text-[11px] tabular-nums text-emerald-800/90">
                {formatKes(metrics.totalPaid)} of {formatKes(metrics.totalDisbursed)}
              </div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#4A5878]">
                <span>Credit Limit Utilization</span>
                <CreditCard className="h-4 w-4 text-[#0B3FA8]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#162E6E]">
                {metrics.utilizationPct.toFixed(1)}%
              </div>
              <div className="mt-1 text-[11px] tabular-nums text-[#4A5878]">
                Headroom: {formatKes(Math.max(0, metrics.totalLimit - metrics.totalOut))}
              </div>
            </div>

            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-800">
                <span>Cleared vs. Pending</span>
                <Wallet className="h-4 w-4 text-[#14692F]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#14692F]">
                {formatKes(metrics.clearedReceiptsCents)}
              </div>
              <div className="mt-1 text-[11px] tabular-nums text-emerald-800/90">
                Pending cheques: {formatKes(metrics.pendingChequesCents)}
              </div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#4A5878]">
                <span>Weighted Facility Rate</span>
                <Percent className="h-4 w-4 text-[#0149C5]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#162E6E]">
                {formatBpsPct(metrics.weightedRateBps)}
              </div>
              <div className="mt-1 text-[11px] tabular-nums text-[#4A5878]">
                Accrued fees/interest: {formatKes(metrics.totalAccrued)}
              </div>
            </div>
          </div>

          {/* 2C. VISUAL ANALYTICS GRID */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Card 1: Principal Paydown & Receipt Velocity Chart */}
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-sm space-y-4 lg:col-span-7">
              <div>
                <h2 className="font-display text-base font-extrabold text-[#162E6E]">
                  Principal and recent payments
                </h2>
                <p className="text-xs text-[#4A5878]">
                  Compare the balance with recent receipts and their clearing status.
                </p>
              </div>

              {/* Stacked Horizontal Breakdown */}
              <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3.5 text-xs space-y-2">
                <div className="flex flex-wrap justify-between gap-2 text-[11px]">
                  <span className="font-bold text-emerald-700">
                    Repaid: {formatKes(metrics.totalPaid)}
                  </span>
                  <span className="font-bold text-[#0149C5]">
                    Remaining: {formatKes(metrics.totalOut)}
                  </span>
                  <span className="text-[#4A5878]">
                    Undrawn: {formatKes(Math.max(0, metrics.totalLimit - metrics.totalOut))}
                  </span>
                </div>
                <div className="flex h-3 w-full overflow-hidden rounded-full bg-[#DCE4F2]">
                  <div
                    className="h-full bg-emerald-600"
                    style={{
                      width: `${
                        metrics.totalDisbursed > 0
                          ? Math.min(100, (metrics.totalPaid / metrics.totalDisbursed) * 100)
                          : 0
                      }%`,
                    }}
                  />
                  <div
                    className="h-full bg-[#F59E0B]"
                    style={{
                      width: `${
                        metrics.totalDisbursed > 0
                          ? Math.min(100, (metrics.totalOut / metrics.totalDisbursed) * 100)
                          : 0
                      }%`,
                    }}
                  />
                </div>
              </div>

              {/* Recent receipts relative to the largest payment */}
              {analyticsData.trendReceipts.length === 0 ? (
                <div className="rounded-xl bg-[#F7F9FE] p-8 text-center text-xs text-[#4A5878]">
                  No payment receipts recorded yet.
                </div>
              ) : (
                <ul className="space-y-3 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4">
                  {analyticsData.trendReceipts.map((r) => {
                    const amount = Number(r.amount_cents || 0);
                    const pending = r.clearing_status === 'PENDING_CLEARING';
                    return (
                      <li key={r.id} className="space-y-1.5">
                        <div className="flex flex-wrap justify-between gap-2 text-sm">
                          <span>{formatDateShort(r.value_date || r.created_at)} · {r.clearing_status?.replaceAll('_', ' ').toLowerCase() || 'Status unavailable'}</span>
                          <strong className="tabular-nums text-[#162E6E]">{formatKes(amount)}</strong>
                        </div>
                        <div className="h-2 overflow-hidden rounded-full bg-[#DCE4F2]" aria-hidden="true">
                          <div className={pending ? 'h-full bg-amber-700' : 'h-full bg-[#14692F]'}
                            style={{ width: (100 * amount / analyticsData.maxBarCents) + '%' }} />
                        </div>
                        <span className="text-xs text-[#3D4B67]">{r.receipt_no}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {/* Card 2: Payment Channel & Clearing Mix */}
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-sm space-y-4 lg:col-span-5">
              <div>
                <h2 className="font-display text-base font-extrabold text-[#162E6E]">
                  Payment Channel &amp; Clearing Mix
                </h2>
                <p className="text-xs text-[#4A5878]">
                  Settlement distribution across M-Pesa PayBill, Bank EFT, and Cheque.
                </p>
              </div>

              <div className="space-y-3 text-xs">
                {!analyticsData.channels.some(ch => ch.sumCents > 0) ? <p>No payments recorded by channel yet.</p> : analyticsData.channels.map((ch) => (
                  <div
                    key={ch.channel}
                    className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3 space-y-1.5"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-[#162E6E]">{ch.label}</span>
                      <span className="font-bold tabular-nums text-[#14692F]">
                        {formatKes(ch.sumCents)}
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-[#DCE4F2]">
                      <div
                        className={`h-full rounded-full ${
                          ch.channel === 'MPESA'
                            ? 'bg-emerald-600'
                            : ch.channel === 'BANK_TRANSFER'
                            ? 'bg-[#0B3FA8]'
                            : 'bg-amber-500'
                        }`}
                        style={{ width: `${ch.sharePct}%` }}
                      />
                    </div>
                    <div className="flex justify-between text-[11px] text-[#4A5878]">
                      <span>{ch.count} receipt(s)</span>
                      <span className="tabular-nums">{ch.sharePct}% share</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Card 3: Interactive Early-Payoff Simulator */}
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-sm space-y-4 lg:col-span-6">
              <div>
                <h2 className="font-display text-base font-extrabold text-[#162E6E]">
                  Interactive Early-Payoff Simulator
                </h2>
                <p className="text-xs text-[#4A5878]">
                  Model how a monthly instalment plan or one-time lump sum accelerates zero-debt
                  payoff.
                </p>
              </div>

              <div className="space-y-3 text-xs">
                <div>
                  <div className="mb-1 flex justify-between font-bold text-[#162E6E]">
                    <span>Planned Monthly Payment</span>
                    <span className="tabular-nums text-[#14692F]">
                      KES {monthlyPlanKes.toLocaleString()} / mo
                    </span>
                  </div>
                  <input
                    type="range"
                    min={10000}
                    max={250000}
                    step={5000}
                    value={monthlyPlanKes}
                    onChange={(e) => setMonthlyPlanKes(Number(e.target.value))}
                    className="w-full accent-[#14692F]"
                  />
                </div>

                <div>
                  <div className="mb-1.5 font-bold text-[#162E6E]">One-Time Extra Lump Sum</div>
                  <div className="flex flex-wrap gap-1.5">
                    {[0, 50000, 100000, 200000].map((amt) => (
                      <button
                        key={amt}
                        type="button"
                        onClick={() => setLumpSumKes(amt)}
                        className={`rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                          lumpSumKes === amt
                            ? 'bg-[#14692F] text-white'
                            : 'border border-[#DCE4F2] bg-[#F7F9FE] text-[#162E6E] hover:bg-emerald-50'
                        }`}
                      >
                        KES {(amt / 1000).toLocaleString()}k
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 text-[11px]">
                  <div className="rounded-xl bg-[#F7F9FE] p-2.5">
                    <div className="text-[#4A5878]">After Lump Sum</div>
                    <div className="mt-0.5 font-bold tabular-nums text-[#162E6E]">
                      {formatKes(analyticsData.remainingAfterLumpCents)}
                    </div>
                  </div>
                  <div className="rounded-xl bg-[#F7F9FE] p-2.5">
                    <div className="text-[#4A5878]">Projected Paid %</div>
                    <div className="mt-0.5 font-bold tabular-nums text-emerald-700">
                      {analyticsData.projectedPayoffPct}%
                    </div>
                  </div>
                  <div className="rounded-xl bg-[#F7F9FE] p-2.5">
                    <div className="text-[#4A5878]">Est. Payoff Time</div>
                    <div className="mt-0.5 font-bold tabular-nums text-[#162E6E]">
                      {analyticsData.acceleratedMonths} mo
                    </div>
                  </div>
                  <div className="rounded-xl bg-emerald-50/70 p-2.5">
                    <div className="text-emerald-800">Time Saved</div>
                    <div className="mt-0.5 font-bold tabular-nums text-emerald-700">
                      {analyticsData.monthsSaved} month(s)
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Card 4: Credit Standing & KYC Verification Scorecard */}
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-sm space-y-4 lg:col-span-6">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="font-display text-base font-extrabold text-[#162E6E]">
                    Credit Standing &amp; Registry Checks
                  </h2>
                  <p className="text-xs text-[#4A5878]">
                    IPRS, KRA PIN, CRB Metropole &amp; document compliance summary.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2 text-[11px]">
                <div className="rounded-xl bg-[#F7F9FE] p-2.5">
                  <div className="text-[#4A5878]">Risk Rating</div>
                  <div className="mt-0.5 font-bold text-[#162E6E]">
                    {kyc.profile?.risk_rating || 'Not assessed'}
                  </div>
                </div>
                <div className="rounded-xl bg-[#F7F9FE] p-2.5">
                  <div className="text-[#4A5878]">Verified Docs</div>
                  <div className="mt-0.5 font-bold text-[#14692F]">
                    {metrics.verifiedDocsCount} / {metrics.docs.length}
                  </div>
                </div>
                <div className="rounded-xl bg-[#F7F9FE] p-2.5">
                  <div className="text-[#4A5878]">Approved Apps</div>
                  <div className="mt-0.5 font-bold text-[#162E6E]">
                    {metrics.approvedAppsCount} / {apps.length}
                  </div>
                </div>
              </div>

              {metrics.checks.length === 0 ? (
                <div className="rounded-xl bg-[#F7F9FE] p-4 text-center text-xs text-[#4A5878]">
                  No external registry verification checks recorded yet.
                </div>
              ) : (
                <div className="space-y-2">
                  {metrics.checks.map((c) => (
                    <div
                      key={c.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 text-[11px]"
                    >
                      <div>
                        <div className="font-bold text-[#162E6E]">
                          {String(c.provider || '').replace(/_/g, ' ')} &bull;{' '}
                          <code>{c.reference_no}</code>
                        </div>
                        <div className="text-[#4A5878]">{c.summary}</div>
                      </div>
                      <Badge>{c.result_status}</Badge>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </>
      )}

    </div>
  );
};
