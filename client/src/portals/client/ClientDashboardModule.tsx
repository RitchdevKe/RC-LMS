import React, { useEffect, useMemo, useState } from 'react';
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
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { MetricCard } from '../../components/common/MetricCard';
import { MpesaStkPushModal, StkPushSession } from '../../components/common/MpesaStkPushModal';

interface ClientDashboardModuleProps {
  user: AuthUser;
  activeNav: string;
  facilities: any[];
  receipts: any[];
  apps: any[];
  kyc: { profile: any; documents: any[]; checks: any[] };
  cases: any[];
  onReload: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

type PayChannel = 'MPESA' | 'BANK_TRANSFER' | 'CHEQUE';

function makeClientPayRef(channel: PayChannel): string {
  const prefix = channel === 'MPESA' ? 'MP' : channel === 'CHEQUE' ? 'CHQ' : 'EFT';
  return `${prefix}-${Date.now().toString().slice(-6)}`;
}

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
  onNotify,
  onError,
}) => {
  // Quick Repayment Desk state (Overview)
  const [facilityId, setFacilityId] = useState<string>(() => facilities[0]?.id || '');
  const [channel, setChannel] = useState<PayChannel>('MPESA');
  const [externalRef, setExternalRef] = useState<string>(() => makeClientPayRef('MPESA'));
  const [amountKes, setAmountKes] = useState<number>(50000);
  const [mpesaPhone, setMpesaPhone] = useState<string>(kyc.profile?.phone || '+254712345678');
  const [stkSession, setStkSession] = useState<StkPushSession | null>(null);
  const [submittingPay, setSubmittingPay] = useState<boolean>(false);

  useEffect(() => {
    if (kyc.profile?.phone) {
      setMpesaPhone((prev) => (prev === '+254712345678' || !prev ? kyc.profile.phone : prev));
    }
  }, [kyc.profile?.phone]);

  // Early-Payoff Simulator state (Analytics)
  const [monthlyPlanKes, setMonthlyPlanKes] = useState<number>(50000);
  const [lumpSumKes, setLumpSumKes] = useState<number>(0);

  useEffect(() => {
    if (facilities.length === 0) {
      if (facilityId) setFacilityId('');
      return;
    }
    if (!facilityId || !facilities.some((f) => f.id === facilityId)) {
      setFacilityId(facilities[0].id);
    }
  }, [facilities, facilityId]);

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

  const selectedFacility = useMemo(
    () => facilities.find((f) => f.id === facilityId) || null,
    [facilities, facilityId]
  );

  const paymentPreview = useMemo(() => {
    const payCents = Math.max(0, Math.round((Number(amountKes) || 0) * 100));
    const currentCents = Number(selectedFacility?.outstanding_principal_cents || 0);
    const isCheque = channel === 'CHEQUE';
    return {
      payCents,
      currentCents,
      projectedCents: isCheque ? currentCents : Math.max(0, currentCents - payCents),
      isCheque,
    };
  }, [amountKes, channel, selectedFacility]);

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

  const handleChannelChange = (ch: PayChannel) => {
    setChannel(ch);
    setExternalRef(makeClientPayRef(ch));
  };

  const handleQuickPaySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!facilityId) {
      onError('Select a facility before submitting repayment.');
      return;
    }
    if (!amountKes || amountKes <= 0) {
      onError('Enter a positive payment amount in KES.');
      return;
    }
    if (channel === 'MPESA') {
      setSubmittingPay(true);
      try {
        const res = await apiFetch<{ stkRequest: StkPushSession }>('/mpesa/stk/initiate', {
          method: 'POST',
          body: JSON.stringify({
            paymentPurpose: 'FACILITY_REPAYMENT',
            facilityId,
            amountKes,
            phone: mpesaPhone,
          }),
        });
        setStkSession(res.stkRequest);
        onNotify(`M-Pesa STK Push sent to ${mpesaPhone}. Enter your M-Pesa PIN to confirm.`);
      } catch (err: unknown) {
        onError(err instanceof Error ? err.message : 'M-Pesa STK Push failed');
      } finally {
        setSubmittingPay(false);
      }
      return;
    }
    if (!externalRef.trim()) {
      onError('Enter a Bank Transfer or Cheque reference.');
      return;
    }
    setSubmittingPay(true);
    try {
      const res = await apiFetch<{ receipt: any }>('/sme/repayments/manual', {
        method: 'POST',
        body: JSON.stringify({
          facilityId,
          channel,
          externalRef: externalRef.trim(),
          amountKes,
          proofNotes: 'Quick repayment from Client Dashboard',
        }),
      });
      onNotify(
        `Repayment ${res.receipt.receipt_no} recorded (${res.receipt.clearing_status}).`
      );
      setExternalRef(makeClientPayRef(channel));
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Payment failed');
    } finally {
      setSubmittingPay(false);
    }
  };

  const handleExportAnalyticsCsv = () => {
    downloadCsv(
      `client-credit-analytics-${user.userId}.csv`,
      [
        'Metric',
        'Value',
      ],
      [
        ['Borrower', user.fullName],
        ['KYC Status', kyc.profile?.kyc_status || 'VERIFIED'],
        ['Risk Rating', kyc.profile?.risk_rating || 'LOW'],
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
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#310264] via-[#45078A] to-[#5B06B8] p-6 text-white shadow-lg">
            <div className="pointer-events-none absolute -right-12 -top-12 h-48 w-48 rounded-full bg-white/10 blur-2xl" />
            <div className="pointer-events-none absolute -bottom-16 left-1/3 h-40 w-40 rounded-full bg-[#F86805]/20 blur-2xl" />
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-purple-100">
                    <Sparkles className="h-3.5 w-3.5 text-amber-300" />
                    Individual &amp; Sole-Proprietor Workspace
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300/30 bg-emerald-400/20 px-3 py-1 text-[11px] font-bold text-emerald-200">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    KYC: {kyc.profile?.kyc_status || 'VERIFIED'}
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold text-purple-100">
                    KRA: {kyc.profile?.kra_pin || '—'}
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold text-purple-100">
                    RM: {kyc.profile?.relationship_manager || 'Client Desk'}
                  </span>
                </div>

                <h1 className="font-display text-2xl font-extrabold tracking-tight">
                  Welcome back, {user.fullName}
                </h1>
                <p className="max-w-2xl text-xs text-purple-100/90">
                  {kyc.profile?.business_activity || 'Individual Credit Portfolio'} &bull;{' '}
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
              value={kyc.profile?.risk_rating || 'LOW'}
              tone="teal"
            />
          </div>

          {/* 1C. SMART ACTION & COMPLIANCE STRIP */}
          <div className="flex flex-wrap items-center gap-2.5">
            {metrics.earliestDueDate && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-purple-200 bg-[#F6F2FB] px-3 py-1.5 text-xs font-semibold text-[#310264]">
                <CalendarClock className="h-3.5 w-3.5 text-[#5B06B8]" />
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
              <span className="inline-flex items-center gap-1.5 rounded-full border border-teal-200 bg-teal-50 px-3 py-1.5 text-xs font-semibold text-[#0B5C5F]">
                <CheckCircle2 className="h-3.5 w-3.5" />
                {metrics.pendingDocsCount} KYC document(s) pending compliance review
              </span>
            )}
            {metrics.openCasesCount > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#E6E0F0] bg-white px-3 py-1.5 text-xs font-semibold text-[#310264]">
                <AlertTriangle className="h-3.5 w-3.5 text-[#F86805]" />
                {metrics.openCasesCount} open support case(s)
              </span>
            )}
          </div>

          {/* 1D. TWO-COLUMN COMMAND WORKBENCH */}
          <div className="grid gap-5 lg:grid-cols-12">
            {/* Left Pane: My Active Facilities + Recent Activity Feed */}
            <div className="space-y-5 lg:col-span-7">
              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-base font-extrabold text-[#310264]">
                      My Active Facilities
                    </h2>
                    <p className="text-xs text-[#5B4D72]">
                      Principal progress, pricing terms, and quick repayment selection.
                    </p>
                  </div>
                </div>

                {facilities.length === 0 ? (
                  <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-6 text-center text-xs text-[#5B4D72]">
                    No active individual credit facilities yet. Use the Products section in the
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
                      const isPicked = f.id === facilityId;
                      return (
                        <div
                          key={f.id}
                          className={`rounded-2xl border p-4 text-xs transition ${
                            isPicked
                              ? 'border-[#5B06B8] bg-[#F6F2FB]/50 ring-1 ring-[#5B06B8]/20'
                              : 'border-[#E6E0F0] bg-[#FAF8FD]'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <span className="font-mono-num text-sm font-extrabold text-[#310264]">
                                {f.facility_no}
                              </span>{' '}
                              <span className="text-[#5B4D72]">
                                ({String(f.product_subtype || f.product_family).replace(/_/g, ' ')})
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <span className="rounded-md bg-white border border-[#E6E0F0] px-2 py-0.5 text-[10px] font-bold text-[#310264]">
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
                              <strong className="text-[#F86805]">
                                {formatKes(f.outstanding_principal_cents)}
                              </strong>
                            </div>
                            <div>
                              Next Due: <strong>{f.next_due_date || f.maturity_date || '—'}</strong>
                            </div>
                          </div>

                          <div className="mt-3">
                            <div className="mb-1 flex justify-between text-[11px] text-[#5B4D72]">
                              <span>Repayment Progress</span>
                              <span className="font-bold text-[#087F8C]">{repaidPct}%</span>
                            </div>
                            <div className="h-2 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
                              <div
                                className="h-full rounded-full bg-[#087F8C]"
                                style={{ width: `${Math.max(4, repaidPct)}%` }}
                              />
                            </div>
                          </div>

                          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#E6E0F0] pt-2.5 text-[11px]">
                            <span className="text-[#5B4D72]">
                              Mode: <strong>{f.repayment_mode}</strong>
                            </span>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setFacilityId(f.id);
                                  const outKes = Math.round(
                                    Number(f.outstanding_principal_cents || 0) / 100
                                  );
                                  if (outKes > 0) setAmountKes(Math.min(50000, outKes));
                                }}
                                className="rounded-lg bg-[#310264] px-2.5 py-1 font-bold text-white hover:bg-[#45078A]"
                              >
                                Select for Quick Pay
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Recent Account Activity Feed */}
              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="font-display text-base font-extrabold text-[#310264]">
                    Recent Activity Feed
                  </h2>
                </div>

                {recentActivity.length === 0 ? (
                  <div className="rounded-xl bg-[#FAF8FC] p-5 text-center text-xs text-[#5B4D72]">
                    No recent repayments or applications recorded yet.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {recentActivity.map((item) => (
                      <div
                        key={item.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3.5 py-2.5 text-xs"
                      >
                        <div className="flex items-center gap-2.5">
                          <div className="rounded-lg bg-white p-1.5 text-[#5B06B8] border border-[#E6E0F0]">
                            {item.kind === 'RECEIPT' ? (
                              <Receipt className="h-3.5 w-3.5" />
                            ) : (
                              <Landmark className="h-3.5 w-3.5" />
                            )}
                          </div>
                          <div>
                            <div className="font-bold text-[#310264]">{item.title}</div>
                            <div className="text-[11px] text-[#5B4D72]">{item.subtitle}</div>
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono-num font-bold text-[#310264]">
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

            {/* Right Sticky Pane: Quick Facility Repayment Desk */}
            <div className="lg:col-span-5">
              <form
                onSubmit={handleQuickPaySubmit}
                className="sticky top-4 rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4 text-xs"
              >
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="font-display text-base font-extrabold text-[#310264]">
                      Quick Facility Repayment
                    </h2>
                    <p className="text-[11px] text-[#5B4D72]">
                      Instant balance update for M-Pesa &amp; Bank EFT
                    </p>
                  </div>
                  <Badge tone={channel === 'CHEQUE' ? 'gold' : 'green'}>
                    {channel === 'CHEQUE' ? 'PF-06 Pending' : 'Instant Clear'}
                  </Badge>
                </div>

                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Target Facility</label>
                  <select
                    value={facilityId}
                    onChange={(e) => setFacilityId(e.target.value)}
                    className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 font-semibold text-[#310264]"
                  >
                    {facilities.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.facility_no} ({formatKes(f.outstanding_principal_cents)} due)
                      </option>
                    ))}
                  </select>
                </div>

                {/* 3-Channel Tiles */}
                <div>
                  <div className="mb-1.5 font-bold text-[#310264]">Payment Channel</div>
                  <div className="grid grid-cols-3 gap-2">
                    {(
                      [
                        ['MPESA', 'M-Pesa STK Push', Smartphone],
                        ['BANK_TRANSFER', 'Bank Transfer', Building2],
                        ['CHEQUE', 'Cheque', Banknote],
                      ] as [PayChannel, string, React.FC<{ className?: string }>][]
                    ).map(([key, label, Icon]) => {
                      const active = channel === key;
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => handleChannelChange(key)}
                          className={`rounded-xl border p-2.5 text-left transition ${
                            active
                              ? 'border-[#310264] bg-[#F6F2FB] ring-2 ring-[#5B06B8]/15'
                              : 'border-[#E6E0F0] bg-white hover:bg-[#FAF8FC]'
                          }`}
                        >
                          <div className="flex items-center gap-1 font-bold text-[#310264]">
                            <Icon className="h-3.5 w-3.5" />
                            <span className="truncate text-[11px]">{label}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Amount + Quick-Fill Chips */}
                <div>
                  <div className="mb-1 flex flex-wrap items-center justify-between gap-1.5">
                    <label className="font-bold text-[#310264]">Amount (KES)</label>
                    <div className="flex flex-wrap gap-1">
                      {selectedFacility &&
                        Number(selectedFacility.outstanding_principal_cents || 0) > 0 && (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                setAmountKes(
                                  Math.max(
                                    100,
                                    Math.round(
                                      Number(selectedFacility.outstanding_principal_cents || 0) /
                                        400
                                    )
                                  )
                                )
                              }
                              className="rounded bg-[#F6F2FB] px-2 py-0.5 text-[10px] font-bold text-[#310264]"
                            >
                              25%
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setAmountKes(
                                  Math.max(
                                    100,
                                    Math.round(
                                      Number(selectedFacility.outstanding_principal_cents || 0) /
                                        200
                                    )
                                  )
                                )
                              }
                              className="rounded bg-[#F6F2FB] px-2 py-0.5 text-[10px] font-bold text-[#310264]"
                            >
                              50%
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setAmountKes(
                                  Math.round(
                                    Number(selectedFacility.outstanding_principal_cents || 0) / 100
                                  )
                                )
                              }
                              className="rounded bg-[#310264] px-2 py-0.5 text-[10px] font-bold text-white"
                            >
                              Full Balance
                            </button>
                          </>
                        )}
                      <button
                        type="button"
                        onClick={() => setAmountKes(50000)}
                        className="rounded border border-[#E6E0F0] bg-[#FAF8FC] px-2 py-0.5 text-[10px] font-semibold text-[#5B4D72]"
                      >
                        KES 50k
                      </button>
                    </div>
                  </div>
                  <input
                    type="number"
                    min={100}
                    step={100}
                    required
                    value={amountKes}
                    onChange={(e) => setAmountKes(Number(e.target.value))}
                    className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 font-bold tabular-nums text-[#310264]"
                  />
                </div>

                {channel === 'MPESA' ? (
                  <div>
                    <label className="mb-1 block font-bold text-[#310264]">
                      M-Pesa Phone Number (STK Push)
                    </label>
                    <input
                      required
                      value={mpesaPhone}
                      onChange={(e) => setMpesaPhone(e.target.value)}
                      placeholder="0712345678 or +254712345678"
                      className="w-full rounded-xl border border-emerald-300 bg-emerald-50/40 px-3 py-2 font-mono font-semibold text-[#065f46]"
                    />
                  </div>
                ) : (
                  <div>
                    <label className="mb-1 block font-bold text-[#310264]">
                      Bank / Cheque Reference
                    </label>
                    <input
                      required
                      value={externalRef}
                      onChange={(e) => setExternalRef(e.target.value)}
                      placeholder="Bank / Cheque Reference"
                      className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 font-semibold text-[#310264]"
                    />
                  </div>
                )}

                {/* Live Impact Preview */}
                {paymentPreview.isCheque ? (
                  <div className="rounded-xl border border-amber-300 bg-amber-50/70 p-3 text-[11px] text-amber-900">
                    <strong>PF-06 Cheque Clearing Control:</strong> Balance stays at{' '}
                    <strong>{formatKes(paymentPreview.currentCents)}</strong> until Finance clears
                    the cheque.
                  </div>
                ) : (
                  <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-3 text-[11px] text-emerald-900">
                    <div className="flex justify-between font-bold">
                      <span>Projected Balance After Payment:</span>
                      <span className="tabular-nums">
                        {formatKes(paymentPreview.currentCents)} &rarr;{' '}
                        {formatKes(paymentPreview.projectedCents)}
                      </span>
                    </div>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={submittingPay || !facilityId}
                  className={`inline-flex w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-xs font-bold text-white shadow-sm transition disabled:opacity-50 ${
                    channel === 'MPESA'
                      ? 'bg-[#047857] hover:bg-[#065f46]'
                      : 'bg-[#310264] hover:bg-[#45078A]'
                  }`}
                >
                  <Send className="h-3.5 w-3.5" />
                  {channel === 'MPESA'
                    ? submittingPay
                      ? 'Sending STK Push...'
                      : 'Push M-Pesa STK Prompt'
                    : submittingPay
                    ? 'Submitting Repayment...'
                    : 'Submit Repayment'}
                </button>
              </form>
            </div>
          </div>
        </>
      ) : (
        <>
          {/* 2A. CLIENT ANALYTICS HERO BANNER */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#0B5C5F] via-[#0F766E] to-[#115E59] p-6 text-white shadow-lg">
            <div className="pointer-events-none absolute -right-10 -top-12 h-48 w-48 rounded-full bg-white/10 blur-2xl" />
            <div className="pointer-events-none absolute -bottom-14 left-1/4 h-40 w-40 rounded-full bg-emerald-300/15 blur-2xl" />
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2">
                <div className="inline-flex items-center gap-2 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-teal-100">
                  <TrendingUp className="h-3.5 w-3.5 text-emerald-300" />
                  Personal Credit &amp; Repayment Intelligence
                </div>
                <h1 className="font-display text-2xl font-extrabold tracking-tight">
                  Credit &amp; Payoff Analytics — {user.fullName}
                </h1>
                <p className="max-w-2xl text-xs text-teal-50/90">
                  Track principal paydown velocity, payment channel distribution, early-payoff
                  interest/month savings, and verified IPRS/KRA/CRB credit standing.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleExportAnalyticsCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-bold text-[#0B5C5F] shadow-sm transition hover:bg-teal-50"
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

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>Credit Limit Utilization</span>
                <CreditCard className="h-4 w-4 text-[#5B06B8]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                {metrics.utilizationPct.toFixed(1)}%
              </div>
              <div className="mt-1 text-[11px] tabular-nums text-[#5B4D72]">
                Headroom: {formatKes(Math.max(0, metrics.totalLimit - metrics.totalOut))}
              </div>
            </div>

            <div className="rounded-2xl border border-teal-200 bg-teal-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-teal-800">
                <span>Cleared vs. Pending</span>
                <Wallet className="h-4 w-4 text-[#0B5C5F]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#0B5C5F]">
                {formatKes(metrics.clearedReceiptsCents)}
              </div>
              <div className="mt-1 text-[11px] tabular-nums text-teal-800/90">
                Pending cheques: {formatKes(metrics.pendingChequesCents)}
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>Weighted Facility Rate</span>
                <Percent className="h-4 w-4 text-[#F86805]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                {formatBpsPct(metrics.weightedRateBps)}
              </div>
              <div className="mt-1 text-[11px] tabular-nums text-[#5B4D72]">
                Accrued fees/interest: {formatKes(metrics.totalAccrued)}
              </div>
            </div>
          </div>

          {/* 2C. VISUAL ANALYTICS GRID */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Card 1: Principal Paydown & Receipt Velocity Chart */}
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4 lg:col-span-7">
              <div>
                <h2 className="font-display text-base font-extrabold text-[#310264]">
                  Principal Paydown &amp; Receipt Velocity
                </h2>
                <p className="text-xs text-[#5B4D72]">
                  Repaid vs. remaining principal breakdown and recent payment volume trajectory.
                </p>
              </div>

              {/* Stacked Horizontal Breakdown */}
              <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-3.5 text-xs space-y-2">
                <div className="flex flex-wrap justify-between gap-2 text-[11px]">
                  <span className="font-bold text-emerald-700">
                    Repaid: {formatKes(metrics.totalPaid)}
                  </span>
                  <span className="font-bold text-[#F86805]">
                    Remaining: {formatKes(metrics.totalOut)}
                  </span>
                  <span className="text-[#5B4D72]">
                    Undrawn: {formatKes(Math.max(0, metrics.totalLimit - metrics.totalOut))}
                  </span>
                </div>
                <div className="flex h-3 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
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
                    className="h-full bg-[#F86805]"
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

              {/* Vertical Bar Chart of Recent Receipts */}
              {analyticsData.trendReceipts.length === 0 ? (
                <div className="rounded-xl bg-[#FAF8FC] p-8 text-center text-xs text-[#5B4D72]">
                  No payment receipts recorded yet to chart velocity.
                </div>
              ) : (
                <div className="flex h-44 items-end gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-4 pb-3 pt-6">
                  {analyticsData.trendReceipts.map((r) => {
                    const heightPct = Math.max(
                      12,
                      Math.round((Number(r.amount_cents || 0) / analyticsData.maxBarCents) * 100)
                    );
                    const isPending = r.clearing_status === 'PENDING_CLEARING';
                    return (
                      <div key={r.id} className="flex flex-1 flex-col items-center gap-1.5 h-full justify-end">
                        <div className="text-[10px] font-bold tabular-nums text-[#310264]">
                          {Math.round(Number(r.amount_cents || 0) / 100000)}k
                        </div>
                        <div
                          title={`${r.receipt_no}: ${formatKes(r.amount_cents)} (${r.clearing_status})`}
                          className={`w-full max-w-[36px] rounded-t-lg transition-all ${
                            isPending ? 'bg-amber-500' : 'bg-[#0B5C5F]'
                          }`}
                          style={{ height: `${heightPct}%` }}
                        />
                        <div className="truncate text-[9px] tabular-nums text-[#5B4D72]">
                          {formatDateShort(r.value_date || r.created_at).slice(5)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Card 2: Payment Channel & Clearing Mix */}
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4 lg:col-span-5">
              <div>
                <h2 className="font-display text-base font-extrabold text-[#310264]">
                  Payment Channel &amp; Clearing Mix
                </h2>
                <p className="text-xs text-[#5B4D72]">
                  Settlement distribution across M-Pesa PayBill, Bank EFT, and Cheque.
                </p>
              </div>

              <div className="space-y-3 text-xs">
                {analyticsData.channels.map((ch) => (
                  <div
                    key={ch.channel}
                    className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-3 space-y-1.5"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-[#310264]">{ch.label}</span>
                      <span className="font-bold tabular-nums text-[#0B5C5F]">
                        {formatKes(ch.sumCents)}
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
                      <div
                        className={`h-full rounded-full ${
                          ch.channel === 'MPESA'
                            ? 'bg-emerald-600'
                            : ch.channel === 'BANK_TRANSFER'
                            ? 'bg-[#5B06B8]'
                            : 'bg-amber-500'
                        }`}
                        style={{ width: `${ch.sharePct}%` }}
                      />
                    </div>
                    <div className="flex justify-between text-[11px] text-[#5B4D72]">
                      <span>{ch.count} receipt(s)</span>
                      <span className="tabular-nums">{ch.sharePct}% share</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Card 3: Interactive Early-Payoff Simulator */}
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4 lg:col-span-6">
              <div>
                <h2 className="font-display text-base font-extrabold text-[#310264]">
                  Interactive Early-Payoff Simulator
                </h2>
                <p className="text-xs text-[#5B4D72]">
                  Model how a monthly instalment plan or one-time lump sum accelerates zero-debt
                  payoff.
                </p>
              </div>

              <div className="space-y-3 text-xs">
                <div>
                  <div className="mb-1 flex justify-between font-bold text-[#310264]">
                    <span>Planned Monthly Payment</span>
                    <span className="tabular-nums text-[#0B5C5F]">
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
                    className="w-full accent-[#0B5C5F]"
                  />
                </div>

                <div>
                  <div className="mb-1.5 font-bold text-[#310264]">One-Time Extra Lump Sum</div>
                  <div className="flex flex-wrap gap-1.5">
                    {[0, 50000, 100000, 200000].map((amt) => (
                      <button
                        key={amt}
                        type="button"
                        onClick={() => setLumpSumKes(amt)}
                        className={`rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                          lumpSumKes === amt
                            ? 'bg-[#0B5C5F] text-white'
                            : 'border border-[#E6E0F0] bg-[#FAF8FC] text-[#310264] hover:bg-teal-50'
                        }`}
                      >
                        KES {(amt / 1000).toLocaleString()}k
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 text-[11px]">
                  <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                    <div className="text-[#5B4D72]">After Lump Sum</div>
                    <div className="mt-0.5 font-bold tabular-nums text-[#310264]">
                      {formatKes(analyticsData.remainingAfterLumpCents)}
                    </div>
                  </div>
                  <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                    <div className="text-[#5B4D72]">Projected Paid %</div>
                    <div className="mt-0.5 font-bold tabular-nums text-emerald-700">
                      {analyticsData.projectedPayoffPct}%
                    </div>
                  </div>
                  <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                    <div className="text-[#5B4D72]">Est. Payoff Time</div>
                    <div className="mt-0.5 font-bold tabular-nums text-[#310264]">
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
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4 lg:col-span-6">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="font-display text-base font-extrabold text-[#310264]">
                    Credit Standing &amp; Registry Checks
                  </h2>
                  <p className="text-xs text-[#5B4D72]">
                    IPRS, KRA PIN, CRB Metropole &amp; document compliance summary.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2 text-[11px]">
                <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                  <div className="text-[#5B4D72]">Risk Rating</div>
                  <div className="mt-0.5 font-bold text-[#310264]">
                    {kyc.profile?.risk_rating || 'LOW'}
                  </div>
                </div>
                <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                  <div className="text-[#5B4D72]">Verified Docs</div>
                  <div className="mt-0.5 font-bold text-[#0B5C5F]">
                    {metrics.verifiedDocsCount} / {metrics.docs.length}
                  </div>
                </div>
                <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                  <div className="text-[#5B4D72]">Approved Apps</div>
                  <div className="mt-0.5 font-bold text-[#310264]">
                    {metrics.approvedAppsCount} / {apps.length}
                  </div>
                </div>
              </div>

              {metrics.checks.length === 0 ? (
                <div className="rounded-xl bg-[#FAF8FC] p-4 text-center text-xs text-[#5B4D72]">
                  No external registry verification checks recorded yet.
                </div>
              ) : (
                <div className="space-y-2">
                  {metrics.checks.map((c) => (
                    <div
                      key={c.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-[11px]"
                    >
                      <div>
                        <div className="font-bold text-[#310264]">
                          {String(c.provider || '').replace(/_/g, ' ')} &bull;{' '}
                          <code>{c.reference_no}</code>
                        </div>
                        <div className="text-[#5B4D72]">{c.summary}</div>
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

      <MpesaStkPushModal
        session={stkSession}
        onClose={() => setStkSession(null)}
        onCompleted={(completed) => {
          onNotify(
            `M-Pesa payment confirmed (${completed.mpesa_receipt_no}) — facility balance updated.`
          );
          onReload();
        }}
      />
    </div>
  );
};
