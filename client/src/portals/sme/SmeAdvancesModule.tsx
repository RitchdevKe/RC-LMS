import { QaAdvanceLedger } from '../../components/QaAdvanceLedger';
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BadgeCheck,
  Banknote,
  Building2,
  CalendarClock,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  HandCoins,
  Layers,
  Printer,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sparkles,
  UserX,
  Wallet,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { SalaryStatement, STATEMENT_STATUSES } from '../../components/SalaryStatement';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { MpesaStkPushModal, StkPushSession } from '../../components/common/MpesaStkPushModal';

interface SmeAdvancesModuleProps {
  user: AuthUser;
  activeNav: string;
  data: any;
  onReload: () => void;
  onNavigate?: (navId: string) => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

type LedgerStatusFilter =
  | 'ALL'
  | 'OPEN'
  | 'DEPARTED_FOLLOWUP'
  | 'SETTLED_PAYROLL'
  | 'SETTLED_EMPLOYER'
  | 'OVERDUE';

type LedgerChannelFilter = 'ALL' | 'EMPLOYEE_PORTAL' | 'USSD';

const OPEN_SA_STATUSES = ['DISBURSED', 'EMPLOYER_OVERDUE'];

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

function formatDateShort(iso?: string | null): string {
  if (!iso) return '—';
  return iso.slice(0, 10);
}

export const SmeAdvancesModule: React.FC<SmeAdvancesModuleProps> = ({
  user,
  activeNav,
  data,
  onReload,
  onNavigate,
  onNotify,
  onError,
}) => {
  const canRemit = !user.isPreview && Boolean(user.access?.capabilities.canPay);
  const sme = data?.sme || {};
  const employees: any[] = data?.employees || [];
  const salaryAdvances: any[] = data?.salaryAdvances || [];
  const analytics = data?.analytics || {};
  const saConfig = data?.saConfig || {
    enabled: Boolean(sme?.salary_advance_enabled ?? 1),
    windowStartDay: 15,
    windowEndDay: 20,
    feeBps: 1000,
  };

  // Ledger state (sme:sa-ledger)
  const [ledgerSearch, setLedgerSearch] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<LedgerStatusFilter>('ALL');
  const [channelFilter, setChannelFilter] = useState<LedgerChannelFilter>('ALL');
  const [selectedAdvanceId, setSelectedAdvanceId] = useState<string | null>(null);

  // Remittances workbench state (sme:sa-remit)
  const [selectedRemitIds, setSelectedRemitIds] = useState<Record<string, boolean>>({});
  const [remitChannel, setRemitChannel] = useState<'BANK_TRANSFER' | 'MPESA'>('BANK_TRANSFER');
  const [externalRef, setExternalRef] = useState('');
  const [mpesaPhone, setMpesaPhone] = useState<string>(() => sme?.primary_contact_phone || '');
  const [stkSession, setStkSession] = useState<StkPushSession | null>(null);
  const [submittingRemit, setSubmittingRemit] = useState<boolean>(false);

  useEffect(() => {
    if (sme?.primary_contact_phone) {
      setMpesaPhone((prev) =>
        prev || sme.primary_contact_phone
      );
    }
  }, [sme?.primary_contact_phone]);
  const [lastRemitResult, setLastRemitResult] = useState<{
    externalRef: string;
    channel: 'BANK_TRANSFER' | 'MPESA';
    allocatedCount: number;
    rejectedCount: number;
    totalSettledCents: number;
    results: Array<{
      advanceId: string;
      status: 'ALLOCATED' | 'DUPLICATE_REJECTED';
      reason: string;
      amountCents?: number;
    }>;
  } | null>(null);

  const employeeMap = useMemo(() => {
    const map = new Map<string, any>();
    for (const emp of employees) {
      map.set(emp.id, emp);
    }
    return map;
  }, [employees]);

  const enrichedAdvances = useMemo(() => {
    return salaryAdvances.map((sa) => {
      const emp = employeeMap.get(sa.employee_id) || null;
      const isUnsettled = OPEN_SA_STATUSES.includes(sa.status);
      const rosterStatus: string = emp?.status || 'UNKNOWN';
      const isDepartedFollowUp =
        sa.employer_followup_flag === 1 ||
        (isUnsettled && !!emp && emp.status !== 'ACTIVE');
      const oneThirdCap = Number(sa.one_third_limit_cents || 0);
      const principalCents = Number(sa.requested_amount_cents || 0);
      const remainingCents = isUnsettled ? Number(sa.remaining_recovery_cents ?? principalCents) : 0;
      const canSelect = remainingCents > 0 && !sa.reserved_batch_no;
      const capUsagePct =
        oneThirdCap > 0 ? Math.min(100, Math.round((principalCents / oneThirdCap) * 100)) : 0;

      return {
        ...sa,
        employee: emp,
        rosterStatus,
        isUnsettled,
        isDepartedFollowUp,
        capUsagePct,
        remainingCents,
        canSelect,
      };
    });
  }, [salaryAdvances, employeeMap]);

  const advanceById = useMemo(() => {
    const map = new Map<string, any>();
    for (const item of enrichedAdvances) {
      map.set(item.id, item);
    }
    return map;
  }, [enrichedAdvances]);

  const metrics = useMemo(() => {
    const open = enrichedAdvances.filter((a) => a.isUnsettled);
    const departedOpen = open.filter(
      (a) => a.isDepartedFollowUp || a.status === 'EMPLOYER_OVERDUE'
    );
    const activeNettableOpen = open.filter(
      (a) => !a.isDepartedFollowUp && a.status !== 'EMPLOYER_OVERDUE'
    );
    const payrollSettled = enrichedAdvances.filter(
      (a) => a.status === 'SETTLED_BY_PAYROLL_NETTING'
    );
    const employerSettled = enrichedAdvances.filter(
      (a) => a.status === 'SETTLED_BY_EMPLOYER_REMITTANCE'
    );

    const openExposureCents = open.reduce(
      (sum, a) => sum + a.remainingCents,
      0
    );
    const departedExposureCents = departedOpen.reduce(
      (sum, a) => sum + a.remainingCents,
      0
    );
    const activeNettableCents = activeNettableOpen.reduce(
      (sum, a) => sum + a.remainingCents,
      0
    );
    const payrollSettledCents = payrollSettled.reduce(
      (sum, a) => sum + Number(a.requested_amount_cents || 0),
      0
    );
    const employerSettledCents = employerSettled.reduce(
      (sum, a) => sum + Number(a.recovery_amount_cents ?? a.requested_amount_cents ?? 0),
      0
    );

    const fallbackCapCents = employees
      .filter((e) => e.status === 'ACTIVE')
      .reduce((sum, e) => sum + Math.floor(Number(e.net_salary_cents || 0) / 3), 0);
    const theoreticalCapCents = Number(
      analytics.totalTheoreticalSaCapCents ?? fallbackCapCents
    );
    const activeSaCents = openExposureCents;
    const capUtilizationPct =
      theoreticalCapCents > 0
        ? Math.min(100, Math.round((activeSaCents / theoreticalCapCents) * 1000) / 10)
        : 0;

    return {
      openAdvances: open,
      selectableAdvances: open.filter((a) => a.canSelect),
      openCount: open.length,
      openExposureCents,
      departedOpen,
      departedOpenCount: departedOpen.length,
      departedExposureCents,
      activeNettableOpen,
      activeNettableCount: activeNettableOpen.length,
      activeNettableCents,
      payrollSettledCount: payrollSettled.length,
      payrollSettledCents,
      employerSettledCount: employerSettled.length,
      employerSettledCents,
      totalSettledCents: payrollSettledCents + employerSettledCents,
      settledHistory: [...employerSettled, ...payrollSettled].sort((a, b) => {
        const ta = new Date(a.settled_at || a.requested_at || 0).getTime();
        const tb = new Date(b.settled_at || b.requested_at || 0).getTime();
        return tb - ta;
      }),
      theoreticalCapCents,
      activeSaCents,
      capUtilizationPct,
    };
  }, [enrichedAdvances, employees, analytics]);

  const filteredLedgerAdvances = useMemo(() => {
    const q = ledgerSearch.trim().toLowerCase();
    return enrichedAdvances.filter((sa) => {
      if (statusFilter === 'OPEN' && !sa.isUnsettled) return false;
      if (statusFilter === 'DEPARTED_FOLLOWUP' && !(sa.isUnsettled && sa.isDepartedFollowUp)) return false;
      if (statusFilter === 'SETTLED_PAYROLL' && sa.status !== 'SETTLED_BY_PAYROLL_NETTING') {
        return false;
      }
      if (statusFilter === 'SETTLED_EMPLOYER' && sa.status !== 'SETTLED_BY_EMPLOYER_REMITTANCE') {
        return false;
      }
      if (statusFilter === 'OVERDUE' && sa.status !== 'EMPLOYER_OVERDUE') return false;

      if (channelFilter !== 'ALL' && sa.channel !== channelFilter) return false;

      if (!q) return true;
      return (
        String(sa.advance_no || '').toLowerCase().includes(q) ||
        String(sa.employee_name || '').toLowerCase().includes(q) ||
        String(sa.payout_destination || '').toLowerCase().includes(q) ||
        String(sa.settlement_ref || '').toLowerCase().includes(q) ||
        String(sa.provider_ref || '').toLowerCase().includes(q)
      );
    });
  }, [enrichedAdvances, ledgerSearch, statusFilter, channelFilter]);

  // Keep a valid ledger row selected for the right-hand Obligor Dossier
  useEffect(() => {
    if (filteredLedgerAdvances.length === 0) {
      setSelectedAdvanceId(null);
      return;
    }
    if (!selectedAdvanceId || !filteredLedgerAdvances.some((a) => a.id === selectedAdvanceId)) {
      setSelectedAdvanceId(filteredLedgerAdvances[0].id);
    }
  }, [filteredLedgerAdvances, selectedAdvanceId]);

  // Prune remit selections for any advance that was settled after reload
  useEffect(() => {
    const openIdSet = new Set(metrics.selectableAdvances.map((a) => a.id));
    setSelectedRemitIds((prev) => {
      const next: Record<string, boolean> = {};
      let changed = false;
      for (const [id, checked] of Object.entries(prev)) {
        if (checked && openIdSet.has(id)) {
          next[id] = true;
        } else if (checked) {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [metrics.selectableAdvances]);

  const selectedAdvance = useMemo(() => {
    if (!selectedAdvanceId) return null;
    return filteredLedgerAdvances.find((a) => a.id === selectedAdvanceId) || null;
  }, [filteredLedgerAdvances, selectedAdvanceId]);

  const selectedRemitList = useMemo(
    () => metrics.selectableAdvances.filter((a) => selectedRemitIds[a.id]),
    [metrics.selectableAdvances, selectedRemitIds]
  );

  const selectedRemitTotalCents = useMemo(
    () => selectedRemitList.reduce((sum, a) => sum + a.remainingCents, 0),
    [selectedRemitList]
  );

  const selectRemitPreset = (mode: 'ALL' | 'DEPARTED' | 'CLEAR') => {
    if (mode === 'CLEAR') {
      setSelectedRemitIds({});
      return;
    }
    const next: Record<string, boolean> = {};
    const source = mode === 'DEPARTED' ? metrics.departedOpen.filter((a) => a.canSelect) : metrics.selectableAdvances;
    for (const a of source) {
      next[a.id] = true;
    }
    setSelectedRemitIds(next);
  };

  const handleJumpToRemitForAdvance = (advanceId: string) => {
    setSelectedRemitIds({ [advanceId]: true });
    onNavigate?.('sme:sa-remit');
  };

  const handleExportLedgerCsv = () => {
    downloadCsv(
      `sa-ledger-${sme?.registration_number || 'sme'}.csv`,
      [
        'Advance No',
        'Employee Name',
        'Roster Status',
        'Requested Date',
        'Net Salary Basis (KES)',
        '1/3 Cap (KES)',
        'Principal (KES)',
        'Fee Withheld (KES)',
        'Net Disbursed (KES)',
        'Channel',
        'Destination',
        'Status',
        'Departed Follow-Up',
        'Settlement Ref',
        'Outstanding (KES)',
        'Payroll Reservation',
      ],
      filteredLedgerAdvances.map((a) => [
        a.advance_no,
        a.employee_name,
        a.rosterStatus,
        formatDateShort(a.requested_at),
        (Number(a.net_salary_snapshot_cents || 0) / 100).toFixed(2),
        (Number(a.one_third_limit_cents || 0) / 100).toFixed(2),
        (Number(a.requested_amount_cents || 0) / 100).toFixed(2),
        (Number(a.processing_fee_cents || 0) / 100).toFixed(2),
        (Number(a.net_payout_cents || 0) / 100).toFixed(2),
        a.channel,
        a.payout_destination,
        a.status,
        a.isDepartedFollowUp ? 'YES' : 'NO',
        a.settlement_ref || '',
        (a.remainingCents / 100).toFixed(2),
        a.reserved_batch_no || '',
      ])
    );
  };

  const handleExportDeductionScheduleCsv = () => {
    downloadCsv(
      `sa-month-end-deduction-schedule-${sme?.registration_number || 'sme'}.csv`,
      [
        'Advance No',
        'Employee Name',
        'Roster Status',
        'Recommended Recovery Path',
        'Requested Date',
        'Principal Due (KES)',
        'Channel',
        'Status',
      ],
      metrics.openAdvances.map((a) => [
        a.advance_no,
        a.employee_name,
        a.rosterStatus,
        a.reserved_batch_no ? `RESERVED: ${a.reserved_batch_no}` : a.isDepartedFollowUp || a.status === 'EMPLOYER_OVERDUE'
          ? 'DIRECT_EMPLOYER_REMITTANCE'
          : 'PAYROLL_NETTING_OR_DIRECT',
        formatDateShort(a.requested_at),
        (a.remainingCents / 100).toFixed(2),
        a.channel,
        a.status,
      ])
    );
  };

  const handleChannelChange = (ch: 'BANK_TRANSFER' | 'MPESA') => {
    setRemitChannel(ch);
  };

  const handleSubmitRemittance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canRemit || submittingRemit || stkSession) return;
    if (selectedRemitList.length === 0) {
      onError('Select at least one open Salary Advance to settle.');
      return;
    }
    if (remitChannel === 'MPESA') {
      if (!mpesaPhone.trim()) {
        onError('Enter an M-Pesa phone number to receive the STK Push prompt.');
        return;
      }
      setSubmittingRemit(true);
      try {
        const res = await apiFetch<{ stkRequest: StkPushSession }>('/mpesa/stk/initiate', {
          method: 'POST',
          body: JSON.stringify({
            paymentPurpose: 'SA_REMITTANCE',
            advanceIds: selectedRemitList.map((a) => a.id),
            phone: mpesaPhone.trim(),
          }),
        });
        setStkSession(res.stkRequest);
        onNotify(`M-Pesa STK Push sent to ${mpesaPhone.trim()}. Enter your M-Pesa PIN to remit.`);
      } catch (err: unknown) {
        onError(err instanceof Error ? err.message : 'M-Pesa STK Push remittance failed');
      } finally {
        setSubmittingRemit(false);
      }
      return;
    }
    const refTrimmed = externalRef.trim();
    if (!refTrimmed) {
      onError('Enter your Bank EFT payment reference.');
      return;
    }
    setSubmittingRemit(true);
    try {
      const res = await apiFetch<{
        results: Array<{
          advanceId: string;
          status: 'ALLOCATED' | 'DUPLICATE_REJECTED';
          reason: string;
        }>;
        allocatedCount: number;
        rejectedCount: number;
        totalSettledCents: number;
      }>('/sme/salary-advances/remit', {
        method: 'POST',
        body: JSON.stringify({
          advanceIds: selectedRemitList.map((a) => a.id),
          channel: remitChannel,
          externalRef: refTrimmed,
        }),
      });

      setLastRemitResult({
        externalRef: refTrimmed,
        channel: remitChannel,
        ...res,
      });

      if (res.allocatedCount > 0) {
        onNotify(
          `Settled ${res.allocatedCount} Salary Advance(s) totalling ${formatKes(
            res.totalSettledCents
          )} via Bank EFT (${refTrimmed}).${
            res.rejectedCount > 0
              ? ` ${res.rejectedCount} item(s) rejected. See allocation details.`
              : ''
          }`
        );
      } else {
        onError(
          `No advances allocated — ${res.rejectedCount} advance(s) rejected. See allocation details.`
        );
      }

      setSelectedRemitIds({});
      setExternalRef('');
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Employer remittance submission failed');
    } finally {
      setSubmittingRemit(false);
    }
  };

  const isLedgerView = activeNav === 'sme:sa-ledger';
  const feePctText = `${Number(saConfig.feeBps ?? 1000) / 100}% Fee`;

  return (
    <div className="space-y-6">
      {isLedgerView ? (
        <>
          {/* 1A. SA LEDGER HERO BANNER */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#310264] via-[#45078A] to-[#5B06B8] p-6 text-white shadow-lg">
            <div className="pointer-events-none absolute -right-12 -top-12 h-48 w-48 rounded-full bg-white/10 blur-2xl" />
            <div className="pointer-events-none absolute -bottom-16 left-1/3 h-40 w-40 rounded-full bg-[#F86805]/20 blur-2xl" />
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-purple-100">
                    <ShieldCheck className="h-3.5 w-3.5 text-amber-300" />
                    Section 2.2.2 Employer Obligor
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold text-purple-100">
                    <CalendarClock className="h-3.5 w-3.5 text-emerald-300" />
                    Window: Day {saConfig.windowStartDay}–{saConfig.windowEndDay}
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold text-purple-100">
                    1/3 Net Salary Cap &bull; {feePctText}
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-bold ${
                      saConfig.enabled
                        ? 'bg-emerald-400/20 text-emerald-200 border border-emerald-300/30'
                        : 'bg-rose-400/20 text-rose-200 border border-rose-300/30'
                    }`}
                  >
                    {saConfig.enabled ? 'SA Facility Active' : 'SA Facility Paused'}
                  </span>
                </div>

                <h1 className="font-display text-2xl font-extrabold tracking-tight">
                  Salary Advance Obligor Ledger — {sme?.legal_name || 'SME Employer'}
                </h1>
                <p className="max-w-2xl text-xs text-purple-100/90">
                  Track employee salary advances where your organisation is the contractual primary
                  obligor, monitor departed-staff exposure requiring direct settlement, and audit 1/3
                  net-salary cap compliance.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {salaryAdvances.some((a) => STATEMENT_STATUSES.includes(a.status)) && user.portal === 'SME' && <SalaryStatement own="employer" />}
                {onNavigate && (
                  <>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:sa-remit')}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-bold text-[#310264] shadow-sm transition hover:bg-purple-50"
                    >
                      Go to Remittances <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:payroll-prepare')}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                    >
                      <Layers className="h-3.5 w-3.5" /> Prepare Payroll Batch
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={handleExportLedgerCsv}
                  disabled={filteredLedgerAdvances.length === 0}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20 disabled:opacity-50"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" /> Export Ledger CSV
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

          {/* 1B. SA LEDGER 4-CARD KPI STRIP */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>Open Obligor Exposure</span>
                <HandCoins className="h-4 w-4 text-[#5B06B8]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                {formatKes(metrics.openExposureCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                {metrics.openCount} unsettled advance{metrics.openCount === 1 ? '' : 's'}
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>1/3 Workforce SA Cap</span>
                <Sparkles className="h-4 w-4 text-[#5B06B8]" />
              </div>
              <div className="mt-2 flex items-baseline justify-between">
                <span className="font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                  {metrics.capUtilizationPct}%
                </span>
                <span className="text-[11px] tabular-nums text-[#5B4D72]">
                  of {formatKes(metrics.theoreticalCapCents)}
                </span>
              </div>
              <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
                <div
                  className="h-full rounded-full bg-[#5B06B8]"
                  style={{ width: `${metrics.capUtilizationPct}%` }}
                />
              </div>
            </div>

            <button
              type="button"
              onClick={() =>
                setStatusFilter((prev) =>
                  prev === 'DEPARTED_FOLLOWUP' ? 'ALL' : 'DEPARTED_FOLLOWUP'
                )
              }
              className={`rounded-2xl border p-4 text-left shadow-sm transition ${
                metrics.departedOpenCount > 0
                  ? 'border-rose-200 bg-rose-50/50 hover:border-rose-300'
                  : 'border-[#E6E0F0] bg-white hover:border-[#5B06B8]/40'
              } ${statusFilter === 'DEPARTED_FOLLOWUP' ? 'ring-2 ring-rose-500/30' : ''}`}
            >
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-rose-800">
                <span>Departed Staff Follow-Up</span>
                <UserX className="h-4 w-4 text-rose-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-rose-700">
                {formatKes(metrics.departedExposureCents)}
              </div>
              <div className="mt-1 text-[11px] text-rose-800/90">
                {metrics.departedOpenCount} departed/flagged &bull; click to filter
              </div>
            </button>

            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-800">
                <span>Total Settled Volume</span>
                <BadgeCheck className="h-4 w-4 text-emerald-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-emerald-700">
                {formatKes(metrics.totalSettledCents)}
              </div>
              <div className="mt-1 text-[11px] tabular-nums text-emerald-800/90">
                {metrics.payrollSettledCount} Payroll Netted &bull; {metrics.employerSettledCount}{' '}
                Employer Remitted
              </div>
            </div>
          </div>

          <QaAdvanceLedger records={data.qaStatements || []} />

          {/* 1C. SPLIT-PANE MASTER-DETAIL WORKSPACE */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Left Pane: Search, Filters & Interactive Ledger */}
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm lg:col-span-8">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-base font-extrabold text-[#310264]">
                    Employee Beneficiary Salary Advance Ledger
                  </h2>
                  <p className="text-xs text-[#5B4D72]">
                    Select any row to audit 1/3 salary cap compliance, fee breakdown, and settlement
                    trail.
                  </p>
                </div>
                <span className="rounded-full bg-[#F6F2FB] px-3 py-1 text-xs font-bold text-[#310264]">
                  {filteredLedgerAdvances.length} of {enrichedAdvances.length} advances
                </span>
              </div>

              {/* Search & Filter Toolbar */}
              <div className="mt-4 space-y-3">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="relative min-w-[220px] flex-1">
                    <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
                    <input
                      type="text"
                      value={ledgerSearch}
                      onChange={(e) => setLedgerSearch(e.target.value)}
                      placeholder="Search advance no, employee, destination or ref..."
                      className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] py-2 pl-9 pr-3 text-xs text-[#310264] placeholder:text-[#5B4D72]/70 focus:border-[#5B06B8] focus:bg-white focus:outline-none"
                    />
                  </div>
                  <div className="flex items-center gap-1.5">
                    {(
                      [
                        ['ALL', 'All Channels'],
                        ['EMPLOYEE_PORTAL', 'Portal'],
                        ['USSD', 'USSD'],
                      ] as [LedgerChannelFilter, string][]
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setChannelFilter(key)}
                        className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold transition ${
                          channelFilter === key
                            ? 'bg-[#310264] text-white'
                            : 'border border-[#E6E0F0] bg-white text-[#5B4D72] hover:bg-[#F6F2FB]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      ['ALL', 'All'],
                      ['OPEN', 'Open Due'],
                      ['DEPARTED_FOLLOWUP', 'Departed Follow-Up'],
                      ['SETTLED_PAYROLL', 'Payroll Netted'],
                      ['SETTLED_EMPLOYER', 'Employer Remitted'],
                      ['OVERDUE', 'Overdue'],
                    ] as [LedgerStatusFilter, string][]
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setStatusFilter(key)}
                      className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                        statusFilter === key
                          ? 'bg-[#5B06B8] text-white'
                          : 'border border-[#E6E0F0] bg-[#FAF8FC] text-[#5B4D72] hover:bg-[#EDE4F8]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Interactive Table */}
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#E6E0F0] text-[10px] font-bold uppercase tracking-wider text-[#5B4D72]">
                      <th className="py-2.5 pr-3">Advance</th>
                      <th className="py-2.5 pr-3">Employee &amp; Roster</th>
                      <th className="py-2.5 pr-3">1/3 Cap Usage</th>
                      <th className="py-2.5 pr-3 text-right">Principal</th>
                      <th className="py-2.5 pr-3 text-right">Fee / Net Paid</th>
                      <th className="py-2.5 pr-3">Channel</th>
                      <th className="py-2.5">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredLedgerAdvances.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="py-10 text-center text-xs text-[#5B4D72]">
                          No Salary Advances match your current filters.
                        </td>
                      </tr>
                    ) : (
                      filteredLedgerAdvances.map((sa) => {
                        const isSelected = sa.id === selectedAdvanceId;
                        return (
                          <tr
                            key={sa.id}
                            tabIndex={0}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                setSelectedAdvanceId(sa.id);
                              }
                            }}
                            onClick={() => setSelectedAdvanceId(sa.id)}
                            className={`cursor-pointer border-b border-[#E6E0F0]/70 transition ${
                              isSelected
                                ? 'bg-[#F6F2FB] ring-1 ring-inset ring-[#5B06B8]/30'
                                : 'hover:bg-[#FAF8FC]'
                            }`}
                          >
                            <td className="py-2.5 pr-3">
                              <div className="font-mono-num font-bold text-[#310264]">
                                {sa.advance_no}
                              </div>
                              <div className="text-[10px] text-[#5B4D72]">
                                {formatDateShort(sa.requested_at)}
                              </div>
                            </td>
                            <td className="py-2.5 pr-3">
                              <div className="font-semibold text-[#310264]">
                                {sa.employee_name}
                              </div>
                              <div className="mt-0.5 flex items-center gap-1">
                                <Badge>{sa.rosterStatus}</Badge>
                              </div>
                            </td>
                            <td className="py-2.5 pr-3">
                              <div className="flex items-center justify-between text-[10px] tabular-nums text-[#5B4D72]">
                                <span>{sa.capUsagePct}%</span>
                                <span>{formatKes(sa.one_third_limit_cents)}</span>
                              </div>
                              <div className="mt-1 h-1.5 w-24 overflow-hidden rounded-full bg-[#E6E0F0]">
                                <div
                                  className={`h-full rounded-full ${
                                    sa.capUsagePct >= 95 ? 'bg-amber-500' : 'bg-[#5B06B8]'
                                  }`}
                                  style={{ width: `${sa.capUsagePct}%` }}
                                />
                              </div>
                            </td>
                            <td className="py-2.5 pr-3 text-right font-bold tabular-nums text-[#310264]">
                              {formatKes(sa.requested_amount_cents)}
                            </td>
                            <td className="py-2.5 pr-3 text-right tabular-nums">
                              <div className="text-[11px] text-[#5B4D72]">
                                Fee: {formatKes(sa.processing_fee_cents)}
                              </div>
                              <div className="font-semibold text-emerald-700">
                                Net: {formatKes(sa.net_payout_cents)}
                              </div>
                            </td>
                            <td className="py-2.5 pr-3">
                              <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-700">
                                <Smartphone className="h-3 w-3" />
                                {sa.channel === 'EMPLOYEE_PORTAL' ? 'Portal' : 'USSD'}
                              </span>
                            </td>
                            <td className="py-2.5">
                              <div className="flex flex-wrap items-center gap-1">
                                <Badge>{sa.status}</Badge>
                                {sa.isDepartedFollowUp && <Badge tone="red">Follow-up</Badge>}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Right Sticky Pane: Advance Obligor Dossier */}
            <div className="lg:col-span-4">
              <div className="sticky top-4 rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm">
                {!selectedAdvance ? (
                  <div className="py-12 text-center text-xs text-[#5B4D72]">
                    Select a Salary Advance from the ledger to inspect its Obligor Dossier.
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div className="flex items-start justify-between gap-2 border-b border-[#E6E0F0] pb-3">
                      <div>
                        <div className="font-mono-num text-sm font-extrabold text-[#310264]">
                          {selectedAdvance.advance_no}
                        </div>
                        <div className="text-xs font-semibold text-[#5B4D72]">
                          {selectedAdvance.employee_name}
                          {selectedAdvance.employee?.employee_code
                            ? ` • ${selectedAdvance.employee.employee_code}`
                            : ''}
                        </div>
                      </div>
                      <Badge>{selectedAdvance.rosterStatus}</Badge>
                    </div>

                    {/* Section 2.2.2 Departed Staff Alert */}
                    {selectedAdvance.isDepartedFollowUp && selectedAdvance.isUnsettled && (
                      <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-900">
                        <div className="flex items-center gap-1.5 font-bold text-rose-800">
                          <AlertTriangle className="h-4 w-4 shrink-0" />
                          Section 2.2.2 Departed Staff Obligor Alert
                        </div>
                        <p className="mt-1 text-[11px] text-rose-800">
                          Employee roster status is <strong>{selectedAdvance.rosterStatus}</strong>.
                          This balance cannot be netted via an active payroll batch and remains{' '}
                          {sme?.legal_name || 'the employer'}&apos;s direct obligation.
                        </p>
                        {onNavigate && selectedAdvance.canSelect && (
                          <button
                            type="button"
                            onClick={() => handleJumpToRemitForAdvance(selectedAdvance.id)}
                            className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-rose-700 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-rose-800"
                          >
                            Settle in Remittances <ArrowRight className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    )}

                    {/* 1/3 Net Salary Cap Gauge */}
                    <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-3 text-xs">
                      <div className="flex items-center justify-between font-bold text-[#310264]">
                        <span>1/3 Net Salary Cap Gauge</span>
                        <span className="tabular-nums">{selectedAdvance.capUsagePct}% used</span>
                      </div>
                      <div className="mt-2 h-2.5 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
                        <div
                          className={`h-full rounded-full ${
                            selectedAdvance.capUsagePct >= 95 ? 'bg-amber-500' : 'bg-[#5B06B8]'
                          }`}
                          style={{ width: `${selectedAdvance.capUsagePct}%` }}
                        />
                      </div>
                      <div className="mt-2 space-y-1 text-[11px]">
                        <div className="flex justify-between">
                          <span className="text-[#5B4D72]">Net Salary Snapshot</span>
                          <span className="font-semibold tabular-nums text-[#310264]">
                            {formatKes(selectedAdvance.net_salary_snapshot_cents)}
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-[#5B4D72]">1/3 Statutory Limit</span>
                          <span className="font-semibold tabular-nums text-[#310264]">
                            {formatKes(selectedAdvance.one_third_limit_cents)}
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Disbursement Waterfall */}
                    <div className="space-y-2 text-xs">
                      <div className="text-[11px] font-bold uppercase tracking-wider text-[#5B4D72]">
                        Disbursement Waterfall
                      </div>
                      <div className="flex justify-between rounded-lg bg-[#FAF8FC] px-3 py-2">
                        <span className="text-[#5B4D72]">Requested Principal</span>
                        <span className="font-bold tabular-nums text-[#310264]">
                          {formatKes(selectedAdvance.requested_amount_cents)}
                        </span>
                      </div>
                      <div className="flex justify-between rounded-lg bg-amber-50/70 px-3 py-2">
                        <span className="text-amber-800">Fee Withheld</span>
                        <span className="font-semibold tabular-nums text-amber-700">
                          &minus;{formatKes(selectedAdvance.processing_fee_cents)}
                        </span>
                      </div>
                      <div className="flex justify-between rounded-lg border border-emerald-200 bg-emerald-50/60 px-3 py-2">
                        <span className="font-bold text-emerald-900">Net Disbursed to Staff</span>
                        <span className="font-bold tabular-nums text-emerald-700">
                          {formatKes(selectedAdvance.net_payout_cents)}
                        </span>
                      </div>
                    </div>

                    <p className="text-xs">Outstanding recovery: <strong>{formatKes(selectedAdvance.remainingCents)}</strong></p>
                    <details className="border-t border-[#E6E0F0] pt-3 text-xs">
                      <summary className="cursor-pointer font-semibold">Employer payroll source</summary>
                      <p>Roster: {selectedAdvance.roster_period_id || 'Unavailable'} · {selectedAdvance.snapshot_period || 'Period unavailable'}</p>
                      <p>Salary snapshot: {selectedAdvance.snapshot_id}</p>
                      {selectedAdvance.reserved_batch_no && <p>Reserved payroll batch: {selectedAdvance.reserved_batch_no}</p>}
                      {selectedAdvance.recovery_statement_ref && <p>Recovery statement: {selectedAdvance.recovery_statement_ref}</p>}
                      {selectedAdvance.recovery_journal_no && <p>Recovery journal: {selectedAdvance.recovery_journal_no}</p>}
                      {selectedAdvance.recovery_amount_cents != null && <p>Remittance allocated: {formatKes(selectedAdvance.recovery_amount_cents)}</p>}
                      {selectedAdvance.settlement_batch_no && <p>Settlement batch: {selectedAdvance.settlement_batch_no}</p>}
                    </details>
                    {/* Metadata & Settlement Trail */}
                    <div className="space-y-2 border-t border-[#E6E0F0] pt-3 text-[11px]">
                      <div className="flex justify-between">
                        <span className="text-[#5B4D72]">Channel &amp; Destination</span>
                        <span className="font-semibold text-[#310264]">
                          {selectedAdvance.channel} &bull; {selectedAdvance.payout_destination}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#5B4D72]">Provider Ref</span>
                        <span className="font-mono-num font-semibold text-[#310264]">
                          {selectedAdvance.provider_ref || '—'}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#5B4D72]">Settlement Status</span>
                        <Badge>{selectedAdvance.status}</Badge>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#5B4D72]">Settlement Ref</span>
                        <span className="font-mono-num font-semibold text-[#310264]">
                          {selectedAdvance.settlement_ref || 'Due at Month-End'}
                        </span>
                      </div>
                      {selectedAdvance.settled_via_batch_id && (
                        <div className="flex justify-between">
                          <span className="text-[#5B4D72]">Settled Batch ID</span>
                          <span className="font-mono-num font-semibold text-[#310264]">
                            {selectedAdvance.settled_via_batch_id}
                          </span>
                        </div>
                      )}
                      <div className="flex justify-between">
                        <span className="text-[#5B4D72]">Requested / Settled</span>
                        <span className="tabular-nums text-[#310264]">
                          {formatDateShort(selectedAdvance.requested_at)} /{' '}
                          {formatDateShort(selectedAdvance.settled_at)}
                        </span>
                      </div>
                      {selectedAdvance.approval_reason && (
                        <div className="rounded-lg bg-[#FAF8FC] p-2.5 text-[11px] text-[#5B4D72]">
                          <strong className="text-[#310264]">Decision Note:</strong>{' '}
                          {selectedAdvance.approval_reason}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </>
      ) : (
        <>
          {/* 2A. REMITTANCES HERO BANNER */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#0B5C5F] via-[#0F766E] to-[#115E59] p-6 text-white shadow-lg">
            <div className="pointer-events-none absolute -right-10 -top-12 h-48 w-48 rounded-full bg-white/10 blur-2xl" />
            <div className="pointer-events-none absolute -bottom-14 left-1/4 h-40 w-40 rounded-full bg-emerald-300/15 blur-2xl" />
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2">
                <div className="inline-flex items-center gap-2 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-teal-100">
                  <Banknote className="h-3.5 w-3.5 text-emerald-300" />
                  Month-End Deduction Schedule &amp; Direct Settlement Desk
                </div>
                <h1 className="font-display text-2xl font-extrabold tracking-tight">
                  Employer SA Remittances — {sme?.legal_name || 'SME Employer'}
                </h1>
                <p className="max-w-2xl text-xs text-teal-50/90">
                  Settle Salary Advances via dual recovery paths: active staff are auto-netted when
                  submitting a Financed Payroll Batch, while departed or non-financed obligations
                  are settled directly via KCB Bank EFT or M-Pesa Paybill.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleExportDeductionScheduleCsv}
                  disabled={metrics.openAdvances.length === 0}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20 disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" /> Download Deduction Schedule CSV
                </button>
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Printer className="h-3.5 w-3.5" /> Print Schedule
                </button>
                {onNavigate && (
                  <>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:sa-ledger')}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                    >
                      View SA Ledger
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:payroll-prepare')}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-bold text-[#0B5C5F] shadow-sm transition hover:bg-teal-50"
                    >
                      Open Payroll Composer <ArrowRight className="h-3.5 w-3.5" />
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
          </div>

          {/* 2B. REMITTANCES 4-CARD KPI STRIP */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>Total Month-End Due</span>
                <Wallet className="h-4 w-4 text-[#0B5C5F]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                {formatKes(metrics.openExposureCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                {metrics.openCount} unsettled obligation{metrics.openCount === 1 ? '' : 's'}
              </div>
            </div>

            <div className="rounded-2xl border border-rose-200 bg-rose-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-rose-800">
                <span>Direct Remittance Required</span>
                <ShieldAlert className="h-4 w-4 text-rose-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-rose-700">
                {formatKes(metrics.departedExposureCents)}
              </div>
              <div className="mt-1 text-[11px] text-rose-800/90">
                {metrics.departedOpenCount} departed / overdue staff
              </div>
            </div>

            <div className="rounded-2xl border border-teal-200 bg-teal-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-teal-800">
                <span>Nettable via Payroll Batch</span>
                <Layers className="h-4 w-4 text-[#0B5C5F]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#0B5C5F]">
                {formatKes(metrics.activeNettableCents)}
              </div>
              <div className="mt-1 text-[11px] text-teal-800/90">
                {metrics.activeNettableCount} active staff advance
                {metrics.activeNettableCount === 1 ? '' : 's'}
              </div>
            </div>

            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-800">
                <span>Settled by Direct Remit</span>
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-emerald-700">
                {formatKes(metrics.employerSettledCents)}
              </div>
              <div className="mt-1 text-[11px] text-emerald-800/90">
                {metrics.employerSettledCount} direct remittance settlement
                {metrics.employerSettledCount === 1 ? '' : 's'}
              </div>
            </div>
          </div>

          {/* 2C. TWO-COLUMN SETTLEMENT WORKBENCH */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Left Pane: Unsettled Month-End Deduction Checklist + Settlement Log */}
            <div className="space-y-5 lg:col-span-7">
              <div className="print-document rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="font-display text-base font-extrabold text-[#310264]">
                      Unsettled Month-End Deduction Checklist
                    </h2>
                    <p className="text-xs text-[#5B4D72]">
                      Check advances included in your direct remittance transfer, or leave active
                      staff balances to auto-net in Payroll.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => selectRemitPreset('ALL')}
                      className="rounded-lg border border-[#E6E0F0] bg-[#FAF8FC] px-2.5 py-1 text-xs font-semibold text-[#310264] hover:bg-[#F6F2FB]"
                    >
                      Select All Open ({metrics.selectableAdvances.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => selectRemitPreset('DEPARTED')}
                      className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-700 hover:bg-rose-100"
                    >
                      Departed Only ({metrics.departedOpen.filter((a) => a.canSelect).length})
                    </button>
                    <button
                      type="button"
                      onClick={() => selectRemitPreset('CLEAR')}
                      className="rounded-lg border border-[#E6E0F0] bg-white px-2.5 py-1 text-xs font-semibold text-[#5B4D72] hover:bg-slate-50"
                    >
                      Clear
                    </button>
                  </div>
                </div>

                <div className="mt-4 overflow-x-auto">
                  {metrics.openAdvances.length === 0 ? (
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-6 text-center text-xs font-medium text-emerald-800">
                      All employee Salary Advances are fully settled! Zero open employer
                      obligations remaining.
                    </div>
                  ) : (
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-[#E6E0F0] text-[10px] font-bold uppercase tracking-wider text-[#5B4D72]">
                          <th className="py-2 pr-2">Pick</th>
                          <th className="py-2 pr-3">Advance &amp; Staff</th>
                          <th className="py-2 pr-3">Recommended Path</th>
                          <th className="py-2 pr-3">Requested</th>
                          <th className="py-2 text-right">Principal Due</th>
                        </tr>
                      </thead>
                      <tbody>
                        {metrics.openAdvances.map((sa) => {
                          const requiresDirect =
                            sa.isDepartedFollowUp || sa.status === 'EMPLOYER_OVERDUE';
                          const checked = sa.canSelect && !!selectedRemitIds[sa.id];
                          return (
                            <tr
                              key={sa.id}
                              onClick={() => sa.canSelect &&
                                setSelectedRemitIds((prev) => ({
                                  ...prev,
                                  [sa.id]: !prev[sa.id],
                                }))
                              }
                              className={`cursor-pointer border-b border-[#E6E0F0]/70 transition ${
                                checked ? 'bg-teal-50/50' : 'hover:bg-[#FAF8FC]'
                              }`}
                            >
                              <td className="py-2.5 pr-2">
                                <input
                                  type="checkbox"
                                  aria-label={`Select ${sa.advance_no} for remittance`}
                                  disabled={!sa.canSelect}
                                  checked={checked}
                                  onClick={(ev) => ev.stopPropagation()}
                                  onChange={(ev) => {
                                    const checked = ev.currentTarget.checked;
                                    setSelectedRemitIds((prev) => ({
                                      ...prev,
                                      [sa.id]: checked,
                                    }));
                                  }}
                                  className="h-4 w-4 rounded border-[#0B5C5F]/40 accent-[#0B5C5F]"
                                />
                              </td>
                              <td className="py-2.5 pr-3">
                                <div className="font-mono-num font-bold text-[#310264]">
                                  {sa.advance_no}{' '}
                                  <span className="font-sans font-semibold">
                                    &bull; {sa.employee_name}
                                  </span>
                                </div>
                                <div className="mt-0.5 flex items-center gap-1.5">
                                  <Badge>{sa.rosterStatus}</Badge>
                                  <Badge>{sa.status}</Badge>
                                </div>
                              </td>
                              <td className="py-2.5 pr-3">
                                {sa.reserved_batch_no ? (
                                  <span>Reserved for payroll batch {sa.reserved_batch_no}</span>
                                ) : requiresDirect ? (
                                  <span className="inline-flex items-center gap-1 rounded-full border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-[10px] font-bold text-rose-700">
                                    Direct Remit Required
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 rounded-full border border-teal-200 bg-teal-50 px-2.5 py-0.5 text-[10px] font-semibold text-[#0B5C5F]">
                                    Payroll Netting or Direct
                                  </span>
                                )}
                              </td>
                              <td className="py-2.5 pr-3 tabular-nums text-[#5B4D72]">
                                {formatDateShort(sa.requested_at)}
                              </td>
                              <td className="py-2.5 text-right font-bold tabular-nums text-[#310264]">
                                {formatKes(sa.remainingCents)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>

              {/* Completed Settlement & Remittance Audit Log */}
              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm">
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="font-display text-base font-extrabold text-[#310264]">
                      Completed Settlement &amp; Remittance Log
                    </h2>
                    <p className="text-xs text-[#5B4D72]">
                      Historical advances cleared by Direct Employer Remittance or Payroll Netting.
                    </p>
                  </div>
                  <span className="rounded-full bg-emerald-50 px-3 py-1 text-xs font-bold text-emerald-700">
                    {metrics.settledHistory.length} settled
                  </span>
                </div>

                <div className="mt-4 space-y-2">
                  {metrics.settledHistory.length === 0 ? (
                    <div className="py-6 text-center text-xs text-[#5B4D72]">
                      No settled Salary Advances recorded yet.
                    </div>
                  ) : (
                    metrics.settledHistory.map((sa) => (
                      <div
                        key={sa.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3.5 py-2.5 text-xs"
                      >
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono-num font-bold text-[#310264]">
                              {sa.advance_no}
                            </span>
                            <span className="font-semibold text-[#310264]">{sa.employee_name}</span>
                            <Badge>
                              {sa.status === 'SETTLED_BY_EMPLOYER_REMITTANCE'
                                ? 'Employer Remittance'
                                : 'Payroll Netting'}
                            </Badge>
                          </div>
                          <div className="mt-0.5 text-[11px] text-[#5B4D72]">
                            Ref: <code>{sa.settlement_ref || '—'}</code> &bull; Settled{' '}
                            {formatDateShort(sa.settled_at || sa.requested_at)}
                          </div>
                        </div>
                        <div className="font-display text-sm font-extrabold tabular-nums text-emerald-700">
                          {formatKes(sa.recovery_amount_cents ?? sa.requested_amount_cents)}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>

            {/* Right Sticky Pane: Direct Remittance Capture Desk */}
            <div className="lg:col-span-5">
              <div className="sticky top-4 space-y-4">
                {/* Direct Remittance Submission Form */}
                <form
                  onSubmit={handleSubmitRemittance}
                  className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4"
                >
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="font-display text-sm font-extrabold text-[#310264]">
                        Direct Employer SA Remittance Desk
                      </h3>
                      <p className="text-[11px] text-[#5B4D72]">
                        Submit by <strong>{user.fullName}</strong> ({user.role})
                      </p>
                    </div>
                    <Badge tone="teal">{selectedRemitList.length} selected</Badge>
                  </div>

                  <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-3">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                      Selected Remittance Total
                    </div>
                    <div className="mt-1 font-display text-2xl font-extrabold tabular-nums text-[#0B5C5F]">
                      {formatKes(selectedRemitTotalCents)}
                    </div>
                  </div>

                  {/* Channel Toggle */}
                  <div>
                    <div className="mb-1.5 text-xs font-bold text-[#310264]">Payment Channel</div>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => handleChannelChange('BANK_TRANSFER')}
                        className={`flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-bold transition ${
                          remitChannel === 'BANK_TRANSFER'
                            ? 'border-[#0B5C5F] bg-[#0B5C5F] text-white'
                            : 'border-[#E6E0F0] bg-white text-[#5B4D72] hover:bg-teal-50'
                        }`}
                      >
                        <Building2 className="h-3.5 w-3.5" /> Bank EFT
                      </button>
                      <button
                        type="button"
                        onClick={() => handleChannelChange('MPESA')}
                        className={`flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-bold transition ${
                          remitChannel === 'MPESA'
                            ? 'border-[#047857] bg-[#047857] text-white'
                            : 'border-[#E6E0F0] bg-white text-[#5B4D72] hover:bg-emerald-50'
                        }`}
                      >
                        <Smartphone className="h-3.5 w-3.5" /> M-Pesa STK Push
                      </button>
                    </div>
                  </div>

                  {/* External Reference or M-Pesa Phone */}
                  {remitChannel === 'MPESA' ? (
                    <div>
                      <label className="mb-1.5 block text-xs font-bold text-[#310264]">
                        M-Pesa Phone Number (STK Push)
                      </label>
                      <input
                        type="tel"
                        required
                        value={mpesaPhone}
                        onChange={(e) => setMpesaPhone(e.target.value)}
                        placeholder="0712345678 or +254712345678"
                        className="w-full rounded-xl border border-emerald-300 bg-emerald-50/40 px-3 py-2 font-mono text-xs font-semibold text-[#065f46] focus:border-[#047857] focus:bg-white focus:outline-none"
                      />
                    </div>
                  ) : (
                    <div>
                      <label className="mb-1.5 block text-xs font-bold text-[#310264]">
                        External Payment Reference
                      </label>
                      <input
                        type="text"
                        required
                        value={externalRef}
                        onChange={(e) => setExternalRef(e.target.value)}
                        aria-describedby="bank-evidence-help"
                        placeholder="e.g. EFT-992811"
                        className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-xs font-semibold text-[#310264] focus:border-[#0B5C5F] focus:bg-white focus:outline-none"
                      />
                      <p id="bank-evidence-help" className="mt-1 text-xs text-[#5B4D72]">Use the inbound bank statement reference imported in Main Payments → Reconciliation for this employer and the selected total.</p>
                    </div>
                  )}

                  {/* SA-07 Duplicate-Recovery Guard Callout */}
                  <div className="rounded-xl border border-purple-200 bg-[#F6F2FB] p-3 text-[11px] text-[#310264]">
                    <div className="flex items-center gap-1.5 font-bold">
                      <ShieldCheck className="h-3.5 w-3.5 text-[#5B06B8]" />
                      SA-07 Duplicate-Recovery Guard Active
                    </div>
                    <p className="mt-1 text-[#5B4D72]">
                      Advances already settled via Payroll Netting or prior Remittance are
                      automatically blocked from double collection and flagged for reconciliation.
                    </p>
                  </div>

                  <button
                    type="submit"
                    title={canRemit ? undefined : 'Remittance submission requires payment access outside preview.'}
                    disabled={!canRemit || submittingRemit || Boolean(stkSession) || selectedRemitList.length === 0}
                    className={`inline-flex w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-xs font-bold text-white shadow-sm transition disabled:cursor-not-allowed disabled:opacity-50 ${
                      remitChannel === 'MPESA'
                        ? 'bg-[#047857] hover:bg-[#065f46]'
                        : 'bg-[#0B5C5F] hover:bg-[#0F766E]'
                    }`}
                  >
                    <Send className="h-3.5 w-3.5" />
                    {remitChannel === 'MPESA'
                      ? submittingRemit
                        ? 'Sending M-Pesa STK Push...'
                        : 'Push M-Pesa STK Prompt'
                      : submittingRemit
                      ? 'Posting Remittance Allocation...'
                      : 'Submit Employer SA Remittance'}
                  </button>

                  {lastRemitResult && (
                    <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-3 text-[11px]">
                      <div className="font-bold text-[#310264]">
                        Last Allocation Result ({lastRemitResult.externalRef}):
                      </div>
                      <ul className="mt-1.5 space-y-1">
                        {lastRemitResult.results.map((r) => {
                          const adv = advanceById.get(r.advanceId);
                          return (
                            <li
                              key={r.advanceId}
                              className="flex items-center justify-between gap-2"
                            >
                              <span className="font-mono-num text-[#310264]">
                                {adv?.advance_no || r.advanceId}
                              </span>
                              <span>{r.status === 'ALLOCATED' && r.amountCents != null ? formatKes(r.amountCents) : r.reason}</span>
                              <Badge tone={r.status === 'ALLOCATED' ? 'green' : 'red'}>
                                {r.status}
                              </Badge>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}
                </form>

                {/* Payroll Netting Shortcut Card */}
                {metrics.activeNettableCount > 0 && onNavigate && (
                  <div className="rounded-2xl border border-purple-200 bg-[#FAF5FD] p-4 text-xs">
                    <div className="font-display text-sm font-extrabold text-[#310264]">
                      Auto-Net Active Staff via Payroll?
                    </div>
                    <p className="mt-1 text-[11px] text-[#5B4D72]">
                      You have {metrics.activeNettableCount} active employee advance(s) totalling{' '}
                      <strong>{formatKes(metrics.activeNettableCents)}</strong> that will settle
                      automatically when you submit your next Payroll Batch.
                    </p>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:payroll-prepare')}
                      className="mt-3 inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-[#310264] px-3 py-2 text-xs font-bold text-white hover:bg-[#45078A]"
                    >
                      Auto-Net Active Staff in Payroll &gt; New Batch{' '}
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </>
      )}

      <MpesaStkPushModal
        session={stkSession}
        onClose={() => setStkSession(null)}
        onCompleted={(completed) => {
          if (completed.settlement_summary) {
            setLastRemitResult({
              externalRef: completed.mpesa_receipt_no || completed.checkout_request_id,
              channel: 'MPESA',
              ...completed.settlement_summary,
            });
          }
          setSelectedRemitIds({});
          const summary = completed.settlement_summary;
          onNotify(`M-Pesa receipt ${completed.mpesa_receipt_no || completed.checkout_request_id}. ${summary
            ? `${summary.allocatedCount} allocated, ${summary.rejectedCount} rejected.`
            : 'Refresh the ledger to verify allocation.'}`);

          onReload();
        }}
      />
    </div>
  );
};
