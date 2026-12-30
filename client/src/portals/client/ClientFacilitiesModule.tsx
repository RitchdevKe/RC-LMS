import { InstalmentTable, PlanSummary, type PlanTotals } from '../../components/InstalmentPlan';
import { StatementButton } from '../../components/LoanStatement';
import {LoanStatement} from '../../components/LoanStatement';
import { NumberField } from '../../components/common/NumberField';
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Calculator,
  Calendar,
  CalendarPlus,
  CheckCircle2,
  Clock,
  Download,
  FileText,
  Filter,
  Landmark,
  RefreshCw,
  Search,
  ShieldCheck,
  Sliders,
  Sparkles,
  Wallet,
  X,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { FacilityRequest, PayTo, PayToDetails, RequestFunds, RequestList } from './FacilityRequests';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { MpesaStkPushModal, StkPushSession } from '../../components/common/MpesaStkPushModal';

interface FacilityRow {
  id: string;
  facility_no: string;
  application_id?: string | null;
  product_family: string;
  product_subtype?: string | null;
  structure: string;
  obligor_type: string;
  obligor_id: string;
  obligor_name: string;
  approved_limit_cents: number;
  disbursed_principal_cents: number;
  outstanding_principal_cents: number;
  accrued_interest_fees_cents: number;
  interest_rate_bps: number;
  fee_bps: number;
  repayment_mode: string;
  next_due_date?: string | null;
  maturity_date?: string | null;
  days_past_due: number;
  status: string;
  agreement_ref?: string | null;
  created_at: string;
  start_date?: string | null;
}

interface ReceiptRow {
  id: string;
  receipt_no: string;
  facility_id: string;
  channel: string;
  external_ref: string;
  amount_cents: number;
  value_date: string;
  clearing_status: string;
  proof_notes?: string | null;
  created_at: string;
  start_date?: string | null;
}

interface ScheduleInstalment {
  instalmentNo: number;
  dueDate: string;
  openingBalanceCents: number;
  principalCents: number;
  interestCents: number;
  totalDueCents: number;
  closingBalanceCents: number;
  paidCents: number;
  shortfallCents?: number;
  daysLate?: number;
  status: 'PAID' | 'PART_PAID' | 'OVERDUE' | 'DUE_SOON' | 'UPCOMING';
}

interface SchedulePayload {
  facility: FacilityRow;
  plan?: PlanTotals;
  summary: {
    totalInstalments: number;
    paidInstalments: number;
    remainingInstalments: number;
    disbursedPrincipalCents: number;
    repaidPrincipalCents: number;
    outstandingPrincipalCents: number;
    accruedInterestFeesCents: number;
    repaymentProgressPct: number;
  };
  payoffQuote: {
    asOfDate: string;
    outstandingPrincipalCents: number;
    accruedInterestFeesCents: number;
    earlySettlementTotalCents: number;
    remainingScheduledInterestCents: number;
    estimatedInterestSavingsCents: number;
  };
  dailySplit: {
    nextMonthlyInstalmentCents: number;
    dailyTargetCents: number;
    estimatedMpesaFeeCents: number;
  };
  instalments: ScheduleInstalment[];
  receipts: ReceiptRow[];
}

interface StatementPayload {
  statement?:any;
  facility: FacilityRow;
  drawdowns: Array<{
    id: string;
    drawdown_no: string;
    principal_cents: number;
    journal_no?: string;
    outbound_statement_refs?: string;
    disbursement_date: string;
    maturity_date?: string | null;
    status: string;
  }>;
  receipts: ReceiptRow[];
}

interface ClientFacilitiesModuleProps {
  user: AuthUser;
  activeNav: string;
  facilities: FacilityRow[];
  receipts: ReceiptRow[];
  payTo?: PayTo;
  requests: FacilityRequest[];
  canRequest: boolean;
  drawdowns: Array<{id:string; drawdown_no:string; facility_id:string; outstanding_cents:number}>;
  defaultPhone?: string;
  canPay: boolean;
  stkAvailable: boolean;
  onReload: () => Promise<void> | void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

function facilityBadgeTone(status: string): 'green' | 'red' | 'teal' | 'gold' | 'slate' {
  switch (status) {
    case 'ACTIVE':
      return 'green';
    case 'OVERDUE':
      return 'red';
    case 'SETTLED':
      return 'teal';
    case 'RESTRUCTURED':
      return 'gold';
    default:
      return 'slate';
  }
}

function instalmentTone(status: string): 'green' | 'red' | 'gold' | 'purple' {
  switch (status) {
    case 'PAID':
      return 'green';
    case 'OVERDUE':
      return 'red';
    case 'PART_PAID':
    case 'DUE_SOON':
      return 'gold';
    default:
      return 'purple';
  }
}

function daysBetween(fromIso: string, toIso?: string | null): number | null {
  if (!toIso) return null;
  const start = new Date(fromIso.slice(0, 10) + 'T00:00:00Z').getTime();
  const end = new Date(toIso.slice(0, 10) + 'T00:00:00Z').getTime();
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  return Math.round((end - start) / 86400_000);
}

export const ClientFacilitiesModule: React.FC<ClientFacilitiesModuleProps> = ({
  user,
  activeNav,
  facilities,
  receipts,
  defaultPhone,
  canPay,
  stkAvailable,
  drawdowns,
  payTo,
  requests,
  canRequest,
  onReload,
  onNotify,
  onError,
}) => {
  const [schedulesByFac, setSchedulesByFac] = useState<Record<string, SchedulePayload>>({});
  const [loadingSchedules, setLoadingSchedules] = useState<boolean>(false);
  const [splitMandate, setSplitMandate] = useState<{ facility_id: string | null; status: string; company_paybill_no: string } | null>(
    null
  );

  // Active Loans filters & UI state
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'ACTIVE' | 'OVERDUE' | 'SETTLED'>('ALL');
  const [expandedPayoffId, setExpandedPayoffId] = useState<string | null>(null);

  // In-place Quick Repayment Modal & In-place Schedule Preview Drawer
  const [payModal, setPayModal] = useState<{
    facilityId: string;
    facilityNo: string;
    drawdownId: string;
    amountKes: number;
    channel: 'MPESA' | 'MPESA_CODE' | 'BANK_TRANSFER' | 'CHEQUE';
    externalRef: string;
    phone: string;
    label: string;
  } | null>(null);
  const [stkSession, setStkSession] = useState<StkPushSession | null>(null);
  const [payingInPlace, setPayingInPlace] = useState<boolean>(false);
  const [scheduleDrawerFacId, setScheduleDrawerFacId] = useState<string | null>(null);

  // Statement Drawer state
  const [statementData, setStatementData] = useState<StatementPayload | null>(null);
  const [loadingStatement, setLoadingStatement] = useState<boolean>(false);

  // Schedules view state
  const [selectedFacilityId, setSelectedFacilityId] = useState<string>('ALL');
  const [scheduleMode, setScheduleMode] = useState<'MONTHLY' | 'DAILY_SPLIT'>('MONTHLY');
  const [whatIfPrepayKes, setWhatIfPrepayKes] = useState<number>(100000);

  useEffect(() => {
    let current = true;
    const load = async () => {
      setLoadingSchedules(true);
      try {
        const splitPromise = apiFetch<{ mandate?: { facility_id: string | null; status: string; company_paybill_no: string } | null }>(
          '/client-smart/split-payments'
        ).catch(() => null);

        const schedResults = await Promise.allSettled(
          facilities.map((f) => apiFetch<SchedulePayload>(`/credit/facilities/${f.id}/schedule`))
        );

        const nextMap: Record<string, SchedulePayload> = {};
        for (const res of schedResults) {
          if (res.status === 'fulfilled' && res.value?.facility?.id) {
            nextMap[res.value.facility.id] = res.value;
          }
        }
        const splitRes = await splitPromise;
        if (!current) return;
        setSchedulesByFac(nextMap);
        setSplitMandate(splitRes?.mandate ?? null);
        if (schedResults.some(r => r.status === 'rejected')) onError('Some schedules could not be loaded. Refresh to retry.');
      } catch {
        if (current) onError('Unable to load facility schedules. Refresh to retry.');
      } finally {
        if (current) setLoadingSchedules(false);
      }
    };
    void load();
    return () => { current = false; };
  }, [user.userId, facilities]);

  const [payError, setPayError] = useState('');
  const openInPlacePayModal = (facId: string, amountKes: number, label: string) => {
    const fac = facilities.find((item) => item.id === facId);
    if (!fac || fac.outstanding_principal_cents <= 0) return;
    const open = drawdowns.filter(d => d.facility_id === facId && d.outstanding_cents > 0);
    const unassigned = Math.max(0, fac.outstanding_principal_cents - open.reduce((sum,d)=>sum+d.outstanding_cents,0));
    const target = unassigned === 0 ? open[0] : undefined;
    // Finance confirms bank and M-PESA code payments, so those may include interest.
    const interest = stkAvailable && !schedulesByFac[facId]?.plan ? 0 : fac.accrued_interest_fees_cents;
    setPayError('');
    setPayModal({
      drawdownId: target?.id || '',
      facilityId: facId,
      facilityNo: fac?.facility_no || 'Facility',
      amountKes: Math.min(amountKes,((target?.outstanding_cents ?? unassigned)+interest)/100),
      channel: stkAvailable ? 'MPESA' : 'BANK_TRANSFER',
      externalRef: '',
      phone: defaultPhone || '',
      label,
    });
  };

  const openDrawdowns = drawdowns.filter(d => d.facility_id === payModal?.facilityId && d.outstanding_cents > 0);
  const unassignedBalance = Math.max(0, (facilities.find(f=>f.id===payModal?.facilityId)?.outstanding_principal_cents || 0) - openDrawdowns.reduce((sum,d)=>sum+d.outstanding_cents,0));
  const allocationBalance = (openDrawdowns.find(d=>d.id===payModal?.drawdownId)?.outstanding_cents ?? unassignedBalance)/100;
  const handleSubmitInPlacePayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!payModal) return;
    setPayError('');
    setPayingInPlace(true);
    try {
      if (payModal.channel === 'MPESA') {
        const res = await apiFetch<{ stkRequest: StkPushSession }>('/mpesa/stk/initiate', {
          method: 'POST',
          body: JSON.stringify({
            paymentPurpose: 'FACILITY_REPAYMENT',
            facilityId: payModal.facilityId,
            drawdownId: payModal.drawdownId || undefined,
            amountKes: Number(payModal.amountKes),
            phone: payModal.phone,
          }),
        });
        setPayModal(null);
        setStkSession(res.stkRequest);
        onNotify(
          `M-Pesa STK Push sent to ${payModal.phone} for ${payModal.facilityNo}. Enter PIN to confirm.`
        );
        return;
      }
      const { message } = await apiFetch<{ message?: string }>('/sme/repayments/manual', {
        method: 'POST',
        body: JSON.stringify({
          facilityId: payModal.facilityId,
            drawdownId: payModal.drawdownId || undefined,
          channel: payModal.channel === 'MPESA_CODE' ? 'MPESA' : payModal.channel,
          externalRef: payModal.externalRef.trim(),
          amountKes: Number(payModal.amountKes),
        }),
      });
      onNotify(message ||
        `Repayment of ${formatKes(Number(payModal.amountKes) * 100)} recorded against ${payModal.facilityNo}.`
      );
      setPayModal(null);
      await onReload();

    } catch (err: unknown) {
      setPayError(err instanceof Error ? err.message : 'Repayment submission failed');
    } finally {
      setPayingInPlace(false);
    }
  };

  const todayIso = useMemo(() => new Date().toISOString().slice(0, 10), []);

  const portfolioStats = useMemo(() => {
    const totalApprovedCents = facilities.reduce((s, f) => s + Number(f.approved_limit_cents || 0), 0);
    const totalDisbursedCents = facilities.reduce((s, f) => s + Number(f.disbursed_principal_cents || 0), 0);
    const totalOutstandingPrincipalCents = facilities.reduce(
      (s, f) => s + Number(f.outstanding_principal_cents || 0),
      0
    );
    const totalAccruedCents = facilities.reduce((s, f) => s + Number(f.accrued_interest_fees_cents || 0), 0);
    const totalExposureCents = totalOutstandingPrincipalCents + totalAccruedCents;
    const totalRepaidPrincipalCents = Math.max(0, totalDisbursedCents - totalOutstandingPrincipalCents);
    const repaidPct =
      totalDisbursedCents > 0 ? Math.min(100, Math.round((totalRepaidPrincipalCents / totalDisbursedCents) * 100)) : 0;
    const overdueCount = facilities.filter((f) => f.status === 'OVERDUE' || Number(f.days_past_due || 0) > 0).length;

    const upcomingDueDates = facilities
      .filter((f) => f.status !== 'SETTLED' && f.next_due_date)
      .map((f) => f.next_due_date as string)
      .sort();
    const nearestDueDate = upcomingDueDates[0] || null;
    const daysToNextDue = daysBetween(todayIso, nearestDueDate);

    return {
      totalApprovedCents,
      totalDisbursedCents,
      totalOutstandingPrincipalCents,
      totalAccruedCents,
      totalExposureCents,
      totalRepaidPrincipalCents,
      repaidPct,
      overdueCount,
      nearestDueDate,
      daysToNextDue,
    };
  }, [facilities, todayIso]);

  const filteredFacilities = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return facilities.filter((f) => {
      if (statusFilter === 'OVERDUE' && !(f.status === 'OVERDUE' || f.days_past_due > 0)) return false;
      if (statusFilter !== 'ALL' && statusFilter !== 'OVERDUE' && f.status !== statusFilter) return false;
      if (!q) return true;
      return (
        f.facility_no.toLowerCase().includes(q) ||
        f.product_family.toLowerCase().includes(q) ||
        (f.agreement_ref || '').toLowerCase().includes(q)
      );
    });
  }, [facilities, searchQuery, statusFilter]);

  const activeScheduleTargetFac = useMemo(() => {
    if (selectedFacilityId !== 'ALL') {
      return facilities.find((f) => f.id === selectedFacilityId) || null;
    }
    return facilities.length === 1 ? facilities[0] : null;
  }, [selectedFacilityId, facilities]);

  const scheduleRowsCombined = useMemo(() => {
    const targetIds =
      selectedFacilityId === 'ALL' ? facilities.map((f) => f.id) : [selectedFacilityId];

    const rows: Array<
      ScheduleInstalment & {
        facilityId: string;
        facilityNo: string;
        productFamily: string;
        rateBps: number;
      }
    > = [];

    for (const id of targetIds) {
      const sched = schedulesByFac[id];
      if (!sched) continue;
      for (const inst of sched.instalments) {
        rows.push({
          ...inst,
          facilityId: sched.facility.id,
          facilityNo: sched.facility.facility_no,
          productFamily: sched.facility.product_family,
          rateBps: sched.facility.interest_rate_bps ?? 0,
        });
      }
    }
    rows.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.instalmentNo - b.instalmentNo);
    return rows;
  }, [selectedFacilityId, facilities, schedulesByFac]);

  const scheduleKpis = useMemo(() => {
    const unpaid = scheduleRowsCombined.filter((r) => r.status !== 'PAID');
    const paid = scheduleRowsCombined.filter((r) => r.status === 'PAID');
    const nextRow = unpaid[0] || null;

    const targetIds = selectedFacilityId === 'ALL' ? facilities.map((f) => f.id) : [selectedFacilityId];
    const earlyPayoffTotalCents = targetIds.reduce(
      (s, id) => s + Number(schedulesByFac[id]?.payoffQuote?.earlySettlementTotalCents || 0),
      0
    );
    const totalDailyTargetCents = targetIds.reduce(
      (s, id) => s + Number(schedulesByFac[id]?.dailySplit?.dailyTargetCents || 0),
      0
    );
    const totalDailyFeeCents = targetIds.reduce(
      (s, id) => s + Number(schedulesByFac[id]?.dailySplit?.estimatedMpesaFeeCents || 0),
      0
    );
    const totalRemainingPrincipalCents = targetIds.reduce(
      (s, id) => s + Number(schedulesByFac[id]?.summary?.outstandingPrincipalCents || 0),
      0
    );

    return {
      nextDueAmountCents: nextRow ? nextRow.shortfallCents ?? nextRow.totalDueCents : 0,
      nextDueDate: nextRow ? nextRow.dueDate : null,
      nextDueFacilityId: nextRow ? nextRow.facilityId : activeScheduleTargetFac?.id || '',
      paidCount: paid.length,
      remainingCount: unpaid.length,
      earlyPayoffTotalCents,
      totalDailyTargetCents,
      totalDailyFeeCents,
      totalRemainingPrincipalCents,
    };
  }, [scheduleRowsCombined, selectedFacilityId, facilities, schedulesByFac, activeScheduleTargetFac]);

  // Fixed-interest instalment loans save nothing from a partial early payment, so the estimate does not apply to them.
  const fixedInterest = !!(activeScheduleTargetFac && schedulesByFac[activeScheduleTargetFac.id]?.plan);

  const whatIfImpact = useMemo(() => {
    const outKes = (activeScheduleTargetFac?.outstanding_principal_cents ?? 0) / 100;
    const clampedPrepay = Math.min(outKes, Math.max(0, whatIfPrepayKes));
    const avgMonthlyRate = ((activeScheduleTargetFac?.interest_rate_bps ?? 0) / 10000);
    const remainingCount = Math.max(1, scheduleKpis.remainingCount || 1);
    const monthsFactor = Math.max(1, Math.round(remainingCount / 2));
    const interestSavedKes = Math.round(clampedPrepay * avgMonthlyRate * monthsFactor);
    const newRemainingKes = Math.max(0, outKes - clampedPrepay);
    const monthsSaved =
      outKes > 0 ? Math.min(remainingCount, Math.floor((clampedPrepay / outKes) * remainingCount)) : 0;
    return { outKes, clampedPrepay, interestSavedKes, newRemainingKes, monthsSaved };
  }, [scheduleKpis, whatIfPrepayKes, activeScheduleTargetFac]);

  const openStatementDrawer = async (facId: string) => {
    setLoadingStatement(true);
    try {
      const data = await apiFetch<StatementPayload>(`/credit/facilities/${facId}/statement`);
      setStatementData(data);
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Failed to load facility statement');
    } finally {
      setLoadingStatement(false);
    }
  };

  const exportScheduleCsv = () => {
    if (scheduleRowsCombined.length === 0) return;
    const header = [
      'Facility',
      'Instalment #',
      'Due Date',
      'Status',
      'Opening Balance KES',
      'Principal KES',
      'Interest KES',
      'Total Due KES',
      'Closing Balance KES',
    ];
    const csv = [
      header.join(','),
      ...scheduleRowsCombined.map((r) =>
        [
          r.facilityNo,
          r.instalmentNo,
          r.dueDate,
          r.status,
          (r.openingBalanceCents / 100).toFixed(2),
          (r.principalCents / 100).toFixed(2),
          (r.interestCents / 100).toFixed(2),
          (r.totalDueCents / 100).toFixed(2),
          (r.closingBalanceCents / 100).toFixed(2),
        ].join(',')
      ),
    ].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ritch_repayment_schedule_${todayIso}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const exportCalendarIcs = () => {
    const unpaid = scheduleRowsCombined.filter((r) => r.status !== 'PAID');
    if (unpaid.length === 0) {
      onNotify('All scheduled instalments are already settled.');
      return;
    }
    const stamp = new Date().toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z');
    const calendarMoney = (cents: number) => formatKes(cents).replaceAll(',', '\\,');
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//MKASH//Client Repayment Schedule//EN',
      ...unpaid.flatMap((r) => {
        const dt = r.dueDate.replace(/-/g, '');
        return [
          'BEGIN:VEVENT',
          `DTSTAMP:${stamp}`,
          `UID:${r.facilityNo}-${r.instalmentNo}@ritchcapital.co.ke`,
          `DTSTART;VALUE=DATE:${dt}`,
          `SUMMARY:MKASH Payment Due (${r.facilityNo}) - ${calendarMoney(r.totalDueCents)}`,
          `DESCRIPTION:Instalment #${r.instalmentNo} Principal ${calendarMoney(r.principalCents)} + Interest ${calendarMoney(r.interestCents)}`,
          'END:VEVENT',
        ];
      }),
      'END:VCALENDAR',
    ];
    const blob = new Blob([lines.join('\r\n')], { type: 'text/calendar;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ritch_due_dates_${todayIso}.ics`;
    a.click();
    URL.revokeObjectURL(url);
    onNotify(`Exported ${unpaid.length} upcoming payment reminder(s) to calendar (.ics).`);
  };

  const exportStatementCsv = () => {
    if (!statementData) return;
    const header = ['Type', 'Reference', 'Date', 'Channel / Status', 'Amount KES'];
    const rows = [
      ...statementData.drawdowns.map((d) => [
        'DRAWDOWN',
        d.drawdown_no,
        d.disbursement_date,
        d.status,
        (d.principal_cents / 100).toFixed(2),
      ]),
      ...statementData.receipts.map((r) => [
        'REPAYMENT',
        r.receipt_no,
        r.value_date,
        `${r.channel} (${r.clearing_status})`,
        `-${(r.amount_cents / 100).toFixed(2)}`,
      ]),
    ];
    const csv = [header.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${statementData.facility.facility_no}_statement_${todayIso}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const isFacilitiesView = activeNav === 'client:facilities';

  return (
    <div className="space-y-6">
      {isFacilitiesView ? (
        <>
          {/* ACTIVE LOANS EXECUTIVE HERO */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#051A57] via-[#162E6E] to-[#0B3093] p-6 sm:p-7 text-white shadow-xl">
            <div className="absolute -right-12 -top-12 h-56 w-56 rounded-full bg-[#7BE495]/20 blur-3xl pointer-events-none" />
            <div className="relative flex flex-col lg:flex-row lg:items-center lg:justify-between gap-5">
              <div className="space-y-2 max-w-2xl">
                <div className="inline-flex items-center gap-2 rounded-full bg-white/10 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-amber-200">
                  <Landmark className="w-3.5 h-3.5" />
                  Client Facility Portfolio • {user.fullName}
                </div>
                <h2 className="text-2xl sm:text-3xl font-bold tracking-tight">
                  Active Loans, Payoff Quotes &amp; Facility Statements
                </h2>
                <p className="text-sm text-blue-100/90 leading-relaxed">
                  Monitor principal amortization, inspect full loan ledgers, generate instant early settlement quotes,
                  or trigger manual and Paybill split repayments.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3 shrink-0">
                <div className="rounded-2xl bg-white/10 border border-white/15 px-4 py-3 backdrop-blur-md">
                  <p className="text-[11px] uppercase tracking-wider text-blue-200 font-semibold">
                    Portfolio Health
                  </p>
                  <p className="mt-0.5 text-base font-bold flex items-center gap-1.5">
                    {portfolioStats.overdueCount > 0 ? (
                      <>
                        <AlertTriangle className="w-4 h-4 text-rose-300" />
                        {portfolioStats.overdueCount} Overdue
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="w-4 h-4 text-emerald-300" />
                        Current •{' '}
                        {portfolioStats.nearestDueDate
                          ? `Due ${portfolioStats.nearestDueDate} (${
                              portfolioStats.daysToNextDue !== null && portfolioStats.daysToNextDue >= 0
                                ? `in ${portfolioStats.daysToNextDue}d`
                                : 'due'
                            })`
                          : 'No active due date'}
                      </>
                    )}
                  </p>
                </div>
                <div className="flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={onReload}
                    disabled={loadingSchedules}
                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-white text-[#162E6E] hover:bg-blue-50 px-4 py-2 text-xs font-bold shadow-xs"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${loadingSchedules ? 'animate-spin' : ''}`} />
                    Refresh Portfolio
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* 4-CARD PORTFOLIO KPI STRIP */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-xs">
              <p className="text-xs font-semibold text-[#4A5878]">Total Approved Limits</p>
              <p className="mt-1.5 text-2xl font-bold font-mono text-[#0F1B3D]">
                {formatKes(portfolioStats.totalApprovedCents)}
              </p>
              <p className="mt-1 text-[11px] text-[#4A5878]">{facilities.length} facility line(s)</p>
            </div>
            <div className="rounded-2xl border border-blue-200 bg-blue-50/40 p-5 shadow-xs">
              <p className="text-xs font-semibold text-blue-800">Total Disbursed Principal</p>
              <p className="mt-1.5 text-2xl font-bold font-mono text-blue-950">
                {formatKes(portfolioStats.totalDisbursedCents)}
              </p>
              <p className="mt-1 text-[11px] text-blue-700">
                Principal repaid: {formatKes(portfolioStats.totalRepaidPrincipalCents)}
              </p>
            </div>
            <div className="rounded-2xl border border-amber-200 bg-amber-50/40 p-5 shadow-xs">
              <p className="text-xs font-semibold text-amber-900">Outstanding (Principal + Accrued)</p>
              <p className="mt-1.5 text-2xl font-bold font-mono text-amber-950">
                {formatKes(portfolioStats.totalExposureCents)}
              </p>
              <p className="mt-1 text-[11px] text-amber-800">
                Incl. {formatKes(portfolioStats.totalAccruedCents)} accrued interest/fees
              </p>
            </div>
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/50 p-5 shadow-xs">
              <p className="text-xs font-semibold text-emerald-800">Repaid to Date</p>
              <p className="mt-1.5 text-2xl font-bold font-mono text-emerald-950">{portfolioStats.repaidPct}%</p>
              <div className="mt-2 h-2 w-full rounded-full bg-emerald-200/70 overflow-hidden">
                <div
                  className="h-full rounded-full bg-emerald-600 transition-all"
                  style={{ width: `${portfolioStats.repaidPct}%` }}
                />
              </div>
            </div>
          </div>

          {/* SEARCH & STATUS FILTER BAR */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-xs">
            <div className="relative flex-1 max-w-md">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search by facility no., product family, or agreement ref..."
                className="w-full rounded-xl border border-[#DCE4F2] pl-9 pr-3 py-2 focus:outline-none focus:ring-2 focus:ring-[#162E6E]"
              />
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Filter className="w-3.5 h-3.5 text-slate-400 mr-1" />
              {(['ALL', 'ACTIVE', 'OVERDUE', 'SETTLED'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setStatusFilter(st)}
                  className={`rounded-xl px-3 py-1.5 font-semibold transition-colors ${
                    statusFilter === st
                      ? 'bg-[#162E6E] text-white'
                      : 'bg-[#F7F9FE] text-[#4A5878] hover:bg-blue-50'
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>
          </div>

          <RequestList kind="DRAWDOWN" requests={requests} canChange={canRequest} onReload={onReload} onError={onError} />

          {/* UPGRADED FACILITY CARDS */}
          {filteredFacilities.length === 0 ? (
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-10 text-center space-y-3">
              <Wallet className="w-8 h-8 text-slate-300 mx-auto" />
              <p className="text-sm font-semibold text-[#0F1B3D]">No matching loan facilities found</p>
              <p className="text-xs text-[#4A5878]">
                Adjust your search filters or apply for working capital / digital infrastructure financing in Products.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {filteredFacilities.map((f) => {
                const sched = schedulesByFac[f.id];
                const disbursed = Number(f.disbursed_principal_cents || f.approved_limit_cents || 0);
                const outstanding = Number(f.outstanding_principal_cents || 0);
                const repaid = Math.max(0, disbursed - outstanding);
                const progressPct = disbursed > 0 ? Math.min(100, Math.round((repaid / disbursed) * 100)) : 0;
                const daysToMaturity = daysBetween(todayIso, f.maturity_date);
                const isPayoffOpen = expandedPayoffId === f.id;
                const splitLinked =
                  splitMandate?.status === 'ACTIVE' &&
                  (!splitMandate.facility_id || splitMandate.facility_id === f.id);
                const suggestedPayKes = sched?.dailySplit?.nextMonthlyInstalmentCents
                  ? sched.dailySplit.nextMonthlyInstalmentCents / 100
                  : Math.min(50000, outstanding / 100);

                return (
                  <div
                    key={f.id}
                    className="rounded-2xl border border-[#DCE4F2] bg-white shadow-sm overflow-hidden text-xs"
                  >
                    <div
                      className={`h-1.5 w-full ${
                        f.status === 'OVERDUE'
                          ? 'bg-rose-600'
                          : f.status === 'SETTLED'
                          ? 'bg-[#17803A]'
                          : 'bg-gradient-to-r from-[#162E6E] via-[#0149C5] to-[#126430]'
                      }`}
                    />
                    <div className="p-6 space-y-5">
                      <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-3">
                        <div className="space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono font-bold text-base text-[#162E6E]">{f.facility_no} {(f as any).account_no&&' · Loan account '+(f as any).account_no}</span>
                            <Badge tone="purple">{f.product_family.replace(/_/g, ' ')}</Badge>
                            <Badge tone="slate">{f.structure}</Badge>
                            <Badge tone={facilityBadgeTone(f.status)}>{f.status}</Badge>
                            {f.days_past_due > 0 && <Badge tone="red">{f.days_past_due} DPD</Badge>}
                            {splitLinked && (
                              <Badge tone="teal">Split Paybill Active ({splitMandate?.company_paybill_no})</Badge>
                            )}
                          </div>
                          <p className="text-[#4A5878]">
                            Obligor: <strong>{f.obligor_name}</strong> • Rate:{' '}
                            <strong className="font-mono">{(f.interest_rate_bps / 100).toFixed(2)}% / mo</strong> •
                            Agreement: <span className="font-mono">{f.agreement_ref || 'Standard'}</span>
                          </p>
                        </div>

                        <div className="text-left md:text-right shrink-0">
                          <p className="text-[11px] uppercase tracking-wider text-[#4A5878] font-semibold">
                            Maturity Date
                          </p>
                          <p className="font-mono font-bold text-sm text-[#0F1B3D]">
                            {f.maturity_date || '—'}
                            {daysToMaturity !== null && (
                              <span className="ml-1.5 text-[11px] font-normal text-[#4A5878]">
                                ({daysToMaturity >= 0 ? `${daysToMaturity}d left` : `${Math.abs(daysToMaturity)}d past`})
                              </span>
                            )}
                          </p>
                        </div>
                      </div>

                      {/* Repayment Progress Bar */}
                      <div className="space-y-1.5">
                        <div className="flex justify-between font-semibold text-[#4A5878]">
                          <span>Principal Amortization Progress</span>
                          <span className="font-mono text-[#162E6E]">
                            {formatKes(repaid)} repaid ({progressPct}%)
                          </span>
                        </div>
                        <div className="h-3 w-full rounded-full bg-slate-100 border border-slate-200 overflow-hidden">
                          <div
                            className="h-full rounded-full bg-gradient-to-r from-[#162E6E] to-[#126430] transition-all duration-500"
                            style={{ width: `${progressPct}%` }}
                          />
                        </div>
                      </div>

                      {/* 4-Metric Balance Grid */}
                      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                        <div className="rounded-xl bg-[#F7F9FE] border border-[#DCE4F2] p-3">
                          <p className="text-[11px] text-[#4A5878]">Approved Limit</p>
                          <p className="mt-0.5 font-mono font-bold text-sm text-[#0F1B3D]">
                            {formatKes(f.approved_limit_cents)}
                          </p>
                        </div>
                        <div className="rounded-xl bg-[#F7F9FE] border border-[#DCE4F2] p-3">
                          <p className="text-[11px] text-[#4A5878]">Disbursed Principal</p>
                          <p className="mt-0.5 font-mono font-bold text-sm text-[#0F1B3D]">
                            {formatKes(disbursed)}
                          </p>
                        </div>
                        <div className="rounded-xl bg-amber-50/50 border border-amber-200 p-3">
                          <p className="text-[11px] text-amber-900">Outstanding Principal</p>
                          <p className="mt-0.5 font-mono font-bold text-sm text-[#0149C5]">
                            {formatKes(outstanding)}
                          </p>
                        </div>
                        <div className="rounded-xl bg-emerald-50/50 border border-emerald-200 p-3">
                          <p className="text-[11px] text-emerald-800">Accrued &amp; Next Due</p>
                          <p className="mt-0.5 font-mono font-bold text-sm text-emerald-950">
                            {formatKes(f.accrued_interest_fees_cents)}
                          </p>
                          <p className="text-[10px] text-emerald-700">Due: {f.next_due_date || '—'}</p>
                        </div>
                      </div>

                      {/* Inline Expandable Early Payoff Quote */}
                      {isPayoffOpen && sched && (
                        <div className="rounded-2xl border border-emerald-200 bg-emerald-50/60 p-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 flex-1">
                            <div>
                              <span className="text-[11px] text-emerald-800 font-semibold">Payoff As Of</span>
                              <p className="font-mono font-bold text-emerald-950">{sched.payoffQuote.asOfDate}</p>
                            </div>
                            <div>
                              <span className="text-[11px] text-emerald-800 font-semibold">Early Settlement Total</span>
                              <p className="font-mono font-bold text-sm text-emerald-950">
                                {formatKes(sched.payoffQuote.earlySettlementTotalCents)}
                              </p>
                            </div>
                            <div>
                              <span className="text-[11px] text-emerald-800 font-semibold">Scheduled Future Int.</span>
                              <p className="font-mono font-semibold text-slate-700">
                                {formatKes(sched.payoffQuote.remainingScheduledInterestCents)}
                              </p>
                            </div>
                            <div>
                              <span className="text-[11px] text-emerald-800 font-semibold">Est. Interest Saved</span>
                              <p className="font-mono font-bold text-emerald-700">
                                {formatKes(sched.payoffQuote.estimatedInterestSavingsCents)}
                              </p>
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={!canPay || outstanding <= 0 || f.status === 'WRITTEN_OFF'}
                            onClick={() =>
                              openInPlacePayModal(
                                f.id,
                                f.outstanding_principal_cents / 100,
                                'Principal Repayment'
                              )
                            }
                            className="rounded-xl bg-emerald-700 hover:bg-emerald-800 px-4 py-2.5 font-bold text-white shrink-0"
                          >
                            Pay Outstanding Principal &rarr;
                          </button>
                        </div>
                      )}

                      {canRequest && <RequestFunds facility={f} requests={requests} onReload={onReload} onNotify={onNotify} />}

                      {/* Action Footer */}
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
                        <div className="text-[11px] text-[#4A5878]">
                          Mode: <strong>{f.repayment_mode.replace(/_/g, ' ')}</strong> • Cleared Receipts:{' '}
                          <strong>{receipts.filter((r) => r.facility_id === f.id && r.clearing_status === 'CLEARED').length}</strong>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => openStatementDrawer(f.id)}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] hover:bg-blue-50 px-3 py-1.5 font-semibold text-[#162E6E]"
                          >
                            <FileText className="w-3.5 h-3.5" />
                            Statement &amp; Ledger
                          </button>
                          <button
                            type="button"
                            onClick={() => setExpandedPayoffId(isPayoffOpen ? null : f.id)}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 px-3 py-1.5 font-semibold text-emerald-800"
                          >
                            <Calculator className="w-3.5 h-3.5" />
                            {isPayoffOpen ? 'Hide Payoff Quote' : 'Early Payoff Quote'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setScheduleDrawerFacId(f.id)}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE4F2] bg-white hover:bg-slate-50 px-3 py-1.5 font-semibold text-slate-700"
                          >
                            <Calendar className="w-3.5 h-3.5" />
                            View Schedule
                          </button>
                          {outstanding > 0 && !['SETTLED','WRITTEN_OFF'].includes(f.status) && (
                            <button
                              disabled={!canPay} type="button"
                              onClick={() =>
                                openInPlacePayModal(f.id, suggestedPayKes, 'Instalment Repayment')
                              }
                              className="inline-flex items-center gap-1.5 rounded-xl bg-[#17803A] hover:bg-[#126430] px-3.5 py-1.5 font-bold text-white"
                            >
                              Pay Now
                              <ArrowRight className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      ) : (
        <>
          {/* SCHEDULES — DEEP TEAL HERO */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#254F2E] via-[#126430] to-[#126430] p-6 sm:p-7 text-white shadow-xl">
            <div className="relative flex flex-col lg:flex-row lg:items-center lg:justify-between gap-5">
              <div className="space-y-2 max-w-2xl">
                <div className="inline-flex items-center gap-2 rounded-full bg-white/15 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-emerald-50">
                  <Calendar className="w-3.5 h-3.5" />
                  Amortization Calendar &amp; Prepayment Planner
                </div>
                <h2 className="text-2xl sm:text-3xl font-bold tracking-tight">
                  Repayment Schedules &amp; Daily Split Equivalents
                </h2>
                <p className="text-sm text-emerald-50/90">
                  Inspect itemized principal and interest instalments, test lump-sum prepayments, or export due dates directly to your calendar.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <select
                  value={selectedFacilityId}
                  onChange={(e) => setSelectedFacilityId(e.target.value)}
                  className="rounded-xl bg-white text-[#254F2E] px-3.5 py-2 text-xs font-bold shadow-xs focus:outline-none"
                >
                  <option value="ALL">All Facilities ({facilities.length})</option>
                  {facilities.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.facility_no} — {f.product_family.replace(/_/g, ' ')}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={exportScheduleCsv}
                  disabled={scheduleRowsCombined.length === 0}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-white/15 hover:bg-white/25 border border-white/20 px-3.5 py-2 text-xs font-semibold text-white disabled:opacity-40"
                >
                  <Download className="w-3.5 h-3.5" />
                  CSV
                </button>
                <button
                  type="button"
                  onClick={exportCalendarIcs}
                  disabled={scheduleRowsCombined.length === 0}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-white text-[#254F2E] hover:bg-emerald-50 px-3.5 py-2 text-xs font-bold shadow-xs disabled:opacity-40"
                >
                  <CalendarPlus className="w-3.5 h-3.5" />
                  Add to Calendar (.ics)
                </button>
              </div>
            </div>
          </div>

          {/* 4-CARD SCHEDULE KPI STRIP */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-xs">
              <p className="text-xs font-semibold text-[#4A5878]">Next Instalment Due</p>
              <p className="mt-1.5 text-2xl font-bold font-mono text-[#0F1B3D]">
                {formatKes(scheduleKpis.nextDueAmountCents)}
              </p>
              <p className="mt-1 text-[11px] text-[#4A5878]">
                Due date: <strong>{scheduleKpis.nextDueDate || 'All Settled'}</strong>
              </p>
            </div>
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-5 shadow-xs">
              <p className="text-xs font-semibold text-emerald-800">Instalments Completed</p>
              <p className="mt-1.5 text-2xl font-bold font-mono text-emerald-950">
                {scheduleKpis.paidCount} / {scheduleKpis.paidCount + scheduleKpis.remainingCount}
              </p>
              <p className="mt-1 text-[11px] text-emerald-700">{scheduleKpis.remainingCount} remaining</p>
            </div>
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-5 shadow-xs">
              <p className="text-xs font-semibold text-emerald-800">Early Payoff Today</p>
              <p className="mt-1.5 text-2xl font-bold font-mono text-emerald-950">
                {formatKes(scheduleKpis.earlyPayoffTotalCents)}
              </p>
              <p className="mt-1 text-[11px] text-emerald-700">Principal + accrued to {todayIso}</p>
            </div>
            <div className="rounded-2xl border border-blue-200 bg-blue-50/40 p-5 shadow-xs">
              <p className="text-xs font-semibold text-blue-800">Est. Daily Split Target</p>
              <p className="mt-1.5 text-2xl font-bold font-mono text-blue-950">
                {formatKes(scheduleKpis.totalDailyTargetCents)}
              </p>
              <p className="mt-1 text-[11px] text-blue-700">
                +{formatKes(scheduleKpis.totalDailyFeeCents)} M-Pesa B2B tariff
              </p>
            </div>
          </div>

          {/* INTERACTIVE WHAT-IF PREPAYMENT SIMULATOR + MODE TOGGLE */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-xs space-y-4 text-xs">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h3 className="text-base font-bold text-[#0F1B3D] flex items-center gap-2">
                  <Sliders className="w-4 h-4 text-[#17803A]" />
                  {fixedInterest ? 'Paying early' : <>&ldquo;What-If&rdquo; Extra Prepayment Simulator</>}
                </h3>
                <p className="text-[#4A5878] mt-0.5">
                  {fixedInterest ? 'Interest is a fixed amount each month. An extra payment covers your next instalments early. Clearing the whole loan saves the interest for the months you do not use.' : 'Simulate an extra lump-sum payment today to estimate interest saved and months reduced.'}
                </p>
              </div>
              <div className="inline-flex rounded-xl bg-slate-100 p-1">
                <button
                  type="button"
                  onClick={() => setScheduleMode('MONTHLY')}
                  className={`rounded-lg px-3 py-1.5 font-semibold ${
                    scheduleMode === 'MONTHLY' ? 'bg-white text-[#162E6E] shadow-xs' : 'text-slate-600'
                  }`}
                >
                  Monthly Amortization
                </button>
                <button
                  type="button"
                  onClick={() => setScheduleMode('DAILY_SPLIT')}
                  className={`rounded-lg px-3 py-1.5 font-semibold ${
                    scheduleMode === 'DAILY_SPLIT' ? 'bg-white text-[#17803A] shadow-xs' : 'text-slate-600'
                  }`}
                >
                  Daily Split-Paybill View
                </button>
              </div>
            </div>

            {!fixedInterest && whatIfImpact.outKes > 0 && (
              <div className="grid gap-4 lg:grid-cols-12 items-center rounded-2xl bg-[#F7F9FE] border border-[#DCE4F2] p-4">
                <div className="lg:col-span-5 space-y-2">
                  <div className="flex justify-between font-semibold">
                    <span className="text-slate-600">Extra Lump-Sum Today</span>
                    <span className="font-mono font-bold text-[#162E6E]">
                      {formatKes(whatIfImpact.clampedPrepay * 100)}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={whatIfImpact.outKes}
                    step={0.01}
                    value={whatIfImpact.clampedPrepay}
                    onChange={(e) => setWhatIfPrepayKes(Number(e.target.value))}
                    className="w-full accent-[#17803A]"
                  />
                </div>
                <div className="lg:col-span-5 grid grid-cols-3 gap-2">
                  <div className="rounded-xl bg-white p-2.5 border border-slate-200">
                    <span className="text-[10px] text-slate-500 block">New Balance</span>
                    <span className="font-mono font-bold text-[#0F1B3D]">
                      {formatKes(whatIfImpact.newRemainingKes * 100)}
                    </span>
                  </div>
                  <div className="rounded-xl bg-white p-2.5 border border-emerald-200">
                    <span className="text-[10px] text-emerald-700 block">Est. Int. Saved</span>
                    <span className="font-mono font-bold text-emerald-700">
                      {formatKes(whatIfImpact.interestSavedKes * 100)}
                    </span>
                  </div>
                  <div className="rounded-xl bg-white p-2.5 border border-blue-200">
                    <span className="text-[10px] text-blue-700 block">Tenor Saved</span>
                    <span className="font-mono font-bold text-[#162E6E]">~{whatIfImpact.monthsSaved} mo</span>
                  </div>
                </div>
                <div className="lg:col-span-2 flex justify-end">
                  <button
                    type="button"
                    disabled={!canPay || whatIfImpact.clampedPrepay <= 0 || !activeScheduleTargetFac}
                    onClick={() =>
                      activeScheduleTargetFac &&
                      openInPlacePayModal(
                        activeScheduleTargetFac.id,
                        whatIfImpact.clampedPrepay,
                        'Extra Prepayment'
                      )
                    }
                    className="w-full rounded-xl bg-[#17803A] hover:bg-[#126430] py-2.5 px-3 font-bold text-white disabled:opacity-40"
                  >
                    Make Payment
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* AMORTIZATION OR DAILY SPLIT TABLE */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white shadow-sm overflow-hidden">
            <div className="px-6 py-4 border-b border-[#DCE4F2] flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-[#0F1B3D]">
                  {scheduleMode === 'MONTHLY'
                    ? 'Itemized Principal & Interest Schedule'
                    : 'Daily Split-Paybill Collection Equivalents'}
                </h3>
                <p className="text-xs text-[#4A5878]">
                  {scheduleMode === 'MONTHLY'
                    ? 'Click Pay on any pending instalment to settle directly inside this schedule.'
                    : 'Monthly instalments broken into automated 30-day Paybill slices (11:00 PM EAT sweep cutoff).'}
                </p>
              </div>
              <button
                type="button"
                onClick={onReload}
                disabled={loadingSchedules}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE4F2] px-3 py-1.5 text-xs font-semibold text-[#162E6E] hover:bg-blue-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingSchedules ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>
            <div className="overflow-x-auto">
              <table data-instalments className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-[#F7F9FE] border-b border-[#DCE4F2] text-[#4A5878] uppercase tracking-wider">
                    <th className="py-3 px-4 font-semibold">#</th>
                    <th className="py-3 px-4 font-semibold">Facility</th>
                    <th className="py-3 px-4 font-semibold">Due Date</th>
                    {scheduleMode === 'MONTHLY' ? (
                      <>
                        <th className="py-3 px-4 font-semibold text-right">Principal</th>
                        <th className="py-3 px-4 font-semibold text-right">Interest</th>
                        <th className="py-3 px-4 font-semibold text-right">Total Due</th>
                        <th className="py-3 px-4 font-semibold text-right">Ending Balance</th>
                      </>
                    ) : (
                      <>
                        <th className="py-3 px-4 font-semibold text-right">Monthly Total</th>
                        <th className="py-3 px-4 font-semibold text-right">Daily Target (÷30)</th>
                        <th className="py-3 px-4 font-semibold text-right">Est. M-Pesa Fee</th>
                        <th className="py-3 px-4 font-semibold text-right">Daily Trigger</th>
                      </>
                    )}
                    <th className="py-3 px-4 font-semibold">Status</th>
                    <th className="py-3 px-4 font-semibold text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#DCE4F2]/70">
                  {scheduleRowsCombined.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="py-10 text-center text-[#4A5878]">
                        {loadingSchedules ? 'Loading repayment schedule...' : 'No schedule instalments available.'}
                      </td>
                    </tr>
                  ) : (
                    scheduleRowsCombined.map((r) => {
                      const dailySlice = Math.ceil(r.totalDueCents / 30);
                      const dailyFee = dailySlice <= 50000 ? 1500 : dailySlice <= 250000 ? 3500 : 7500;
                      return (
                        <tr key={`${r.facilityId}-${r.instalmentNo}`} className="hover:bg-slate-50/70">
                          <td data-label="Instalment" className="py-3 px-4 font-mono font-bold text-[#162E6E]">#{r.instalmentNo}</td>
                          <td data-label="Facility" className="py-3 px-4 font-mono font-semibold">{r.facilityNo}</td>
                          <td data-label="Due date" className="py-3 px-4 font-mono">{r.dueDate}</td>
                          {scheduleMode === 'MONTHLY' ? (
                            <>
                              <td data-label="Principal" className="py-3 px-4 text-right font-mono">{formatKes(r.principalCents)}</td>
                              <td data-label="Interest" className="py-3 px-4 text-right font-mono text-[#4A5878]">
                                {formatKes(r.interestCents)}
                              </td>
                              <td data-label="Total due" className="py-3 px-4 text-right font-mono font-bold text-[#0F1B3D]">
                                {formatKes(r.totalDueCents)}
                                {r.paidCents > 0 && r.status !== 'PAID' && <span className="block text-[11px] font-semibold text-amber-800">Paid {formatKes(r.paidCents)}, {formatKes(r.shortfallCents ?? r.totalDueCents - r.paidCents)} left</span>}
                              </td>
                              <td data-label="Ending balance" className="py-3 px-4 text-right font-mono text-slate-600">
                                {formatKes(r.closingBalanceCents)}
                              </td>
                            </>
                          ) : (
                            <>
                              <td data-label="Monthly total" className="py-3 px-4 text-right font-mono">{formatKes(r.totalDueCents)}</td>
                              <td data-label="Daily target (÷30)" className="py-3 px-4 text-right font-mono font-bold text-[#17803A]">
                                {formatKes(dailySlice)}
                              </td>
                              <td data-label="Est. M-Pesa fee" className="py-3 px-4 text-right font-mono text-slate-500">{formatKes(dailyFee)}</td>
                              <td data-label="Daily trigger" className="py-3 px-4 text-right font-mono font-bold text-[#162E6E]">
                                {formatKes(dailySlice + dailyFee)}
                              </td>
                            </>
                          )}
                          <td data-label="Status" className="py-3 px-4">
                            <Badge tone={instalmentTone(r.status)}>{r.status.replace(/_/g, ' ')}</Badge>
                          </td>
                          <td data-label="Action" className="py-3 px-4 text-right">
                            {r.status !== 'PAID' ? (
                              <button
                                disabled={!canPay} type="button"
                                onClick={() =>
                                  openInPlacePayModal(
                                    r.facilityId,
                                    (r.shortfallCents ?? Math.max(0, r.totalDueCents - r.paidCents)) / 100,
                                    `Instalment #${r.instalmentNo}`
                                  )
                                }
                                className="inline-flex items-center gap-1 rounded-lg bg-[#162E6E] hover:bg-[#032798] px-2.5 py-1 text-[11px] font-semibold text-white"
                              >
                                Pay
                                <ArrowRight className="w-3 h-3" />
                              </button>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700">
                                <Sparkles className="w-3 h-3" />
                                Cleared
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="rounded-2xl border border-emerald-200 bg-emerald-50/50 p-4 flex items-center gap-2.5 text-xs text-emerald-950">
            <Clock className="w-4 h-4 text-[#17803A] shrink-0" />
            <span>
              Daily Split auto-collection is supported on all active facilities — manage Paybill settings anytime under{' '}
              <strong>Split Payments</strong> in the sidebar.
            </span>
          </div>
        </>
      )}

      {/* SLIDE-OVER FACILITY STATEMENT DRAWER */}
      {(statementData || loadingStatement) && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/45 backdrop-blur-xs">
          <div className="w-full max-w-4xl bg-white h-full shadow-2xl border-l border-[#DCE4F2] p-4 sm:p-6 overflow-y-auto flex flex-col justify-between space-y-6 text-xs">
            {loadingStatement || !statementData ? (
              <div className="py-20 text-center space-y-2">
                <RefreshCw className="w-6 h-6 animate-spin text-[#162E6E] mx-auto" />
                <p className="font-semibold text-[#162E6E]">Generating Facility Statement...</p>
              </div>
            ) : (
              <>
                <div className="space-y-5">
                  <div className="flex flex-nowrap items-start justify-between gap-3 border-b border-slate-100 pb-4">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-bold text-base text-[#162E6E]">
                          {statementData.facility.facility_no} — Statement
                        </span>
                        <Badge tone={facilityBadgeTone(statementData.facility.status)}>
                          {statementData.facility.status}
                        </Badge>
                      </div>
                      <p className="text-[#4A5878] mt-1">
                        {statementData.facility.obligor_name} • {statementData.facility.product_family.replace(/_/g, ' ')}
                      </p>
                    </div>
                    <button
                      type="button"
                      aria-label="Close statement"
                      onClick={() => setStatementData(null)}
                      className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>

                  <LoanStatement data={statementData.statement}/>

                  <div>
                    <h4 className="font-bold text-[#162E6E] uppercase tracking-wider mb-2">
                      Disbursements &amp; Drawdowns ({statementData.drawdowns.length})
                    </h4>
                    {statementData.drawdowns.length === 0 ? (
                      <p className="rounded-xl border border-slate-200 p-3 text-slate-500">
                        Single term disbursement on origination ({(statementData.facility.start_date || statementData.facility.created_at).slice(0, 10)}):{' '}
                        <strong className="font-mono text-[#0F1B3D]">
                          {formatKes(statementData.facility.disbursed_principal_cents)}
                        </strong>
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {statementData.drawdowns.map((d) => (
                          <div
                            key={d.id}
                            className="flex items-center justify-between rounded-xl border border-slate-200 p-3"
                          >
                            <div>
                              <p className="font-mono font-bold text-[#0F1B3D]">{d.drawdown_no}</p>
                              <p className="text-[11px] text-slate-500">Disbursed {d.disbursement_date}</p>
                              <p className="text-xs">{[d.outbound_statement_refs,d.journal_no].filter(Boolean).join(' · ')}</p>
                            </div>
                            <span className="font-mono font-bold text-[#162E6E]">{formatKes(d.principal_cents)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div>
                    <h4 className="font-bold text-[#162E6E] uppercase tracking-wider mb-2 flex items-center gap-1.5">
                      <ShieldCheck className="w-3.5 h-3.5 text-[#17803A]" />
                      Repayment Receipts ({statementData.receipts.length})
                    </h4>
                    {statementData.receipts.length === 0 ? (
                      <p className="rounded-xl border border-slate-200 p-3 text-slate-500">
                        No receipts posted yet on this facility.
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {statementData.receipts.map((r) => (
                          <div
                            key={r.id}
                            className="flex items-center justify-between rounded-xl border border-slate-200 p-3"
                          >
                            <div>
                              <p className="font-mono font-bold text-[#0F1B3D]">
                                {r.receipt_no} • {r.channel}
                              </p>
                              <p className="text-[11px] text-slate-500">
                                {r.value_date} • Ref: {r.external_ref}
                              </p>
                            </div>
                            <div className="text-right">
                              <p className="font-mono font-bold text-emerald-700">{formatKes(r.amount_cents)}</p>
                              <Badge tone={r.clearing_status === 'CLEARED' ? 'green' : 'gold'}>
                                {r.clearing_status}
                              </Badge>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                <div className="border-t border-slate-100 pt-4 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={exportStatementCsv}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[#162E6E] hover:bg-[#032798] px-3.5 py-2 font-semibold text-white"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Export CSV
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => setStatementData(null)}
                    className="rounded-xl border border-slate-300 px-4 py-2 font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    Close
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* IN-PLACE SCHEDULE PREVIEW DRAWER (ACTIVE LOANS) */}
      {scheduleDrawerFacId && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/45 backdrop-blur-xs">
          <div className="w-full max-w-4xl bg-white h-full shadow-2xl border-l border-[#DCE4F2] p-4 sm:p-6 overflow-y-auto flex flex-col justify-between space-y-5 text-xs">
            {(() => {
              const drawerSched = schedulesByFac[scheduleDrawerFacId];
              const drawerFac = facilities.find((f) => f.id === scheduleDrawerFacId);
              if (!drawerSched) {
                return (
                  <div className="py-20 text-center space-y-3">
                    <p className="font-semibold text-[#162E6E]">
                      Schedule data is loading or unavailable for {drawerFac?.facility_no || 'this facility'}.
                    </p>
                    <button
                      type="button"
                      onClick={() => setScheduleDrawerFacId(null)}
                      className="rounded-xl border border-slate-300 px-4 py-2 font-semibold text-slate-700"
                    >
                      Close
                    </button>
                  </div>
                );
              }
              return (
                <>
                  <div className="space-y-4">
                    <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-4">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-bold text-base text-[#162E6E]">
                            {drawerSched.facility.facility_no} — Repayment Schedule
                          </span>
                          <Badge tone={facilityBadgeTone(drawerSched.facility.status)}>
                            {drawerSched.facility.status}
                          </Badge>
                        </div>
                        <p className="text-[#4A5878] mt-0.5">
                          {drawerSched.summary.paidInstalments} of {drawerSched.summary.totalInstalments} instalments completed
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setScheduleDrawerFacId(null)}
                        className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>

                    <StatementButton id={drawerSched.facility.id} />
                    {drawerSched.plan ? <><PlanSummary plan={drawerSched.plan} /><InstalmentTable rows={drawerSched.instalments} onPay={canPay ? (r) => openInPlacePayModal(drawerSched.facility.id, (r.shortfallCents ?? 0) / 100, `Instalment #${r.instalmentNo}`) : undefined} /></> :
                    <div className="overflow-x-auto rounded-xl border border-[#DCE4F2]">
                      <table data-instalments className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="bg-[#F7F9FE] border-b border-[#DCE4F2] text-[#4A5878] uppercase">
                            <th className="py-2.5 px-3 font-semibold">#</th>
                            <th className="py-2.5 px-3 font-semibold">Due Date</th>
                            <th className="py-2.5 px-3 font-semibold text-right">Principal</th>
                            <th className="py-2.5 px-3 font-semibold text-right">Interest</th>
                            <th className="py-2.5 px-3 font-semibold text-right">Total Due</th>
                            <th className="py-2.5 px-3 font-semibold">Status</th>
                            <th className="py-2.5 px-3 font-semibold text-right">Action</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#DCE4F2]/70">
                          {drawerSched.instalments.map((inst) => (
                            <tr key={inst.instalmentNo} className="hover:bg-slate-50/70">
                              <td data-label="Instalment" className="py-2.5 px-3 font-mono font-bold text-[#162E6E]">#{inst.instalmentNo}</td>
                              <td data-label="Due date" className="py-2.5 px-3 font-mono">{inst.dueDate}</td>
                              <td data-label="Principal" className="py-2.5 px-3 text-right font-mono">{formatKes(inst.principalCents)}</td>
                              <td data-label="Interest" className="py-2.5 px-3 text-right font-mono text-[#4A5878]">
                                {formatKes(inst.interestCents)}
                              </td>
                              <td data-label="Total due" className="py-2.5 px-3 text-right font-mono font-bold">
                                {formatKes(inst.totalDueCents)}
                              </td>
                              <td data-label="Status" className="py-2.5 px-3">
                                <Badge tone={instalmentTone(inst.status)}>{inst.status.replace(/_/g, ' ')}</Badge>
                              </td>
                              <td data-label="Action" className="py-2.5 px-3 text-right">
                                {inst.status !== 'PAID' ? (
                                  <button
                                    disabled={!canPay} type="button"
                                    onClick={() =>
                                      openInPlacePayModal(
                                        drawerSched.facility.id,
                                        Math.max(0, inst.totalDueCents - inst.paidCents) / 100,
                                        `Instalment #${inst.instalmentNo}`
                                      )
                                    }
                                    className="rounded-lg bg-[#17803A] hover:bg-[#126430] px-2.5 py-1 text-[11px] font-bold text-white"
                                  >
                                    Pay
                                  </button>
                                ) : (
                                  <span className="text-[11px] font-semibold text-emerald-700">Paid</span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>}
                  </div>

                  <div className="border-t border-slate-100 pt-4 flex justify-end">
                    <button
                      type="button"
                      onClick={() => setScheduleDrawerFacId(null)}
                      className="rounded-xl border border-slate-300 px-4 py-2 font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      Close Schedule
                    </button>
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      )}

      {/* IN-PLACE QUICK REPAYMENT MODAL (ACTIVE LOANS & SCHEDULES) */}
      {payModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-4">
          <form
            onSubmit={handleSubmitInPlacePayment}
            className="w-full max-w-md rounded-2xl bg-white shadow-2xl border border-[#DCE4F2] p-6 space-y-4 text-xs"
          >
            <div className="flex items-start justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-base font-bold text-[#162E6E]">
                  Pay {payModal.facilityNo} ({payModal.label})
                </h3>
                <p className="text-[#4A5878]">{payModal.channel === 'MPESA' ? 'We send a prompt to your phone.' : payModal.channel === 'CHEQUE' ? 'Your balance changes once the cheque clears.' : 'Pay first, then enter the reference. Finance confirms it and your balance updates.'}</p>
              </div>
              <button
                type="button"
                aria-label="Close payment"
                onClick={() => setPayModal(null)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {openDrawdowns.length > 0 && <label className="block font-semibold">Apply payment to
              <select className="block w-full rounded-xl border p-2" value={payModal.drawdownId} onChange={e=>{
                const selected = openDrawdowns.find(d=>d.id===e.target.value);
                setPayModal({...payModal,drawdownId:e.target.value,amountKes:Math.min(payModal.amountKes,(selected?.outstanding_cents ?? unassignedBalance)/100)});
              }}>
                {unassignedBalance > 0 && <option value="">Facility principal without a drawdown</option>}
                {openDrawdowns.map(d=><option key={d.id} value={d.id}>{d.drawdown_no} · {formatKes(d.outstanding_cents)}</option>)}
              </select>
            </label>}
            <div>
              <label className="block font-semibold text-slate-600 mb-1">Payment Channel</label>
              <select
                value={payModal.channel}
                onChange={(e) =>
                  setPayModal({
                    ...payModal,
                    channel: e.target.value as 'MPESA' | 'MPESA_CODE' | 'BANK_TRANSFER' | 'CHEQUE',
                  })
                }
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-semibold"
              >
                {stkAvailable && <option value="MPESA">M-Pesa STK Push</option>}
                <option value="BANK_TRANSFER">I have paid by bank transfer</option>
                <option value="MPESA_CODE">I have paid by M-PESA</option>
                <option value="CHEQUE">Cheque</option>
              </select>
            </div>
            <div>
              <label className="block font-semibold text-slate-600 mb-1">Amount (KES)</label>
              <NumberField
                type="number"
                min={0.01}
                step={0.01}
                max={allocationBalance + (schedulesByFac[payModal.facilityId]?.plan || ['BANK_TRANSFER', 'MPESA_CODE'].includes(payModal.channel) ? Number(facilities.find(f => f.id === payModal.facilityId)?.accrued_interest_fees_cents || 0) / 100 : 0)}
                required
                value={payModal.amountKes}
                onChange={(e) => setPayModal({ ...payModal, amountKes: Number(e.target.value) })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono font-bold"
              />
            </div>
            {payModal.channel !== 'MPESA' && <PayToDetails payTo={payTo} account={(facilities.find(f => f.id === payModal.facilityId) as any)?.account_no} />}
            {payError && <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 font-semibold text-rose-800">{payError}</p>}
            {payModal.channel === 'MPESA' ? (
              <div>
                <label className="block font-semibold text-slate-600 mb-1">
                  M-Pesa Phone Number (STK Push)
                </label>
                <input
                  required
                  value={payModal.phone}
                  onChange={(e) => setPayModal({ ...payModal, phone: e.target.value })}
                  placeholder="0712345678 or +254712345678"
                  className="w-full rounded-xl border border-emerald-300 bg-emerald-50/40 px-3 py-2 font-mono font-semibold text-[#1F5F30]"
                />
              </div>
            ) : (
              <div>
                <label className="block font-semibold text-slate-600 mb-1">External Reference</label>
                <input
                  required
                  value={payModal.externalRef}
                  onChange={(e) => setPayModal({ ...payModal, externalRef: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono"
                />
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setPayModal(null)}
                className="rounded-xl border border-slate-300 px-4 py-2 font-semibold text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={payingInPlace}
                className={`rounded-xl px-5 py-2 font-bold text-white disabled:opacity-50 ${
                  payModal.channel === 'MPESA'
                    ? 'bg-[#047857] hover:bg-[#1F5F30]'
                    : 'bg-[#17803A] hover:bg-[#126430]'
                }`}
              >
                {payModal.channel === 'MPESA'
                  ? payingInPlace
                    ? 'Sending STK Push...'
                    : 'Push M-Pesa STK Prompt'
                  : payingInPlace
                  ? 'Processing...'
                  : 'Confirm & Submit Payment'}
              </button>
            </div>
          </form>
        </div>
      )}

      <MpesaStkPushModal
        session={stkSession}
        onClose={() => setStkSession(null)}
        onCompleted={async (completed) => {
          onNotify(
            `M-Pesa payment confirmed (${completed.mpesa_receipt_no}) — facility schedule & balance updated.`
          );
          await onReload();
        }}
      />
    </div>
  );
};
