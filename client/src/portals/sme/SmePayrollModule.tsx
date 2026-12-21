import { BatchPay,salaryMethod } from '../../components/PayrollDestination';
import { PayrollBreakdown } from '../../components/PayrollQuote';
import { grossPayroll } from '../../components/PayrollQuote';
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BadgeCheck,
  Building2,
  CalendarClock,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Layers,
  Lock,
  Printer,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Users,
  Wallet,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';

interface SmePayrollModuleProps {
  user: AuthUser;
  activeNav: string;
  data: any;
  onReload: () => void;
  onNavigate?: (navId: string) => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

type ChannelFilter = 'ALL' | 'MPESA' | 'BANK' | 'AIRTEL' | 'WITH_SA';
type BatchFilter = 'ALL' | 'PREPARED' | 'SME_APPROVED' | 'DISBURSED';

const SA_OPEN_STATUSES = ['DISBURSED', 'EMPLOYER_OVERDUE'];
const APPROVER_ROLES = ['PRIMARY_OWNER', 'PAYROLL_APPROVER', 'DIRECTOR'];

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

function defaultPeriodLabel(nextPayrollDate?: string): string {
  if (typeof nextPayrollDate === 'string' && /^\d{4}-\d{2}/.test(nextPayrollDate)) {
    return nextPayrollDate.slice(0, 7);
  }
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit' }).format(new Date());
}

function lifecycleStepIndex(status: string): number {
  const s = (status || '').toUpperCase();
  if (['DISBURSED','PARTIALLY_DISBURSED','SETTLED'].includes(s)) return 3;
  if (s === 'SME_APPROVED' || s === 'RELEASE_PENDING') return 2;
  return 1;
}

export const SmePayrollModule: React.FC<SmePayrollModuleProps> = ({
  user,
  activeNav,
  data,
  onReload,
  onNavigate,
  onNotify,
  onError,
}) => {
  const sme = data?.sme || {};
  const employees: any[] = data?.employees || [];
  const facilities: any[] = data?.facilities || [];
  const salaryAdvances: any[] = data?.salaryAdvances || [];
  const payrollBatches: any[] = data?.payrollBatches || [];

  const activeEmployees = useMemo(
    () => employees.filter((e) => e.status === 'ACTIVE'),
    [employees]
  );

  const activeFacilities = facilities.filter(f => f.product_family === 'PAYROLL_FINANCING' && f.status === 'ACTIVE')
    .sort((a,b)=>Number(b.payroll_kind==='LOAN'&&b.available_limit_cents>0)-Number(a.payroll_kind==='LOAN'&&a.available_limit_cents>0));
  const [facilityId, setFacilityId] = useState('');
  const pfFacility = activeFacilities.find(f => f.id === facilityId) || activeFacilities[0];

  // Composer state (sme:payroll-prepare)
  const [periodLabel, setPeriodLabel] = useState<string>(() =>
    defaultPeriodLabel(sme?.next_payroll_date)
  );
  const [selectedEmpIds, setSelectedEmpIds] = useState<Record<string, boolean>>({});
  const [salaryOverridesKes, setSalaryOverridesKes] = useState<Record<string, string>>({});
  const [composerSearch, setComposerSearch] = useState<string>('');
  const [channelFilter, setChannelFilter] = useState<ChannelFilter>('ALL');
  const [submittingBatch, setSubmittingBatch] = useState<boolean>(false);

  // Batches queue & split-pane dossier state (sme:payroll)
  const [batchFilter, setBatchFilter] = useState<BatchFilter>('ALL');
  const [batchSearch, setBatchSearch] = useState<string>('');
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null);
  const [batchDetail, setBatchDetail] = useState<{ batch: any; lines: any[] } | null>(null);
  const [loadingDetail, setLoadingDetail] = useState<boolean>(false);
  const [approvingBatchId, setApprovingBatchId] = useState<string | null>(null);

  // Sync newly added active employees into selection map without wiping manual toggles
  useEffect(() => {
    setSelectedEmpIds((prev) => {
      const next: Record<string, boolean> = {};
      for (const e of activeEmployees) {
        next[e.id] = prev[e.id] !== undefined ? prev[e.id] : true;
      }
      return next;
    });
  }, [activeEmployees]);

  // Open salary advances indexed by employee
  const openSaByEmployee = useMemo(() => {
    const map: Record<string, { totalCents: number; count: number; reservedBy: string }> = {};
    for (const sa of salaryAdvances) {
      if (!SA_OPEN_STATUSES.includes(sa.status) || sa.settlement_ref) continue;
      if (!map[sa.employee_id]) {
        map[sa.employee_id] = { totalCents: 0, count: 0, reservedBy: '' };
      }
      map[sa.employee_id].totalCents += Number(sa.remaining_recovery_cents ?? sa.requested_amount_cents);
      if (sa.reserved_batch_no) map[sa.employee_id].reservedBy = sa.reserved_batch_no;
      map[sa.employee_id].count += 1;
    }
    return map;
  }, [salaryAdvances]);

  const payrollSalarySources = data?.payrollSalarySources;
  const sourceByEmployee = useMemo(() => {
    const sources = new Map<string,{id:string;period_label:string;employee_status:string;net_salary_cents:number}>();
    for (const source of payrollSalarySources || []) {
      if (source.period_label <= periodLabel && !sources.has(source.employee_id)) sources.set(source.employee_id, source);
    }
    return sources;
  }, [payrollSalarySources, periodLabel]);

  // Computed line rows with live salary overrides and SA auto-netting
  const computedRows = useMemo(() => {
    return activeEmployees.map((emp) => {
      const source = sourceByEmployee.get(emp.id);
      const defaultCents = Math.min(Number(source?.net_salary_cents ?? emp.net_salary_cents),Number(emp.net_salary_cents));
      const defaultKes = defaultCents / 100;
      const overrideRaw = salaryOverridesKes[emp.id];
      const parsedKes =
        overrideRaw !== undefined
          ? Number(overrideRaw)
          : defaultKes;
      const salaryCents = Math.round(parsedKes * 100);
      const saInfo = openSaByEmployee[emp.id] || { totalCents: 0, count: 0, reservedBy: '' };
      const invalidSalary = !Number.isSafeInteger(salaryCents) || salaryCents <= 0 ||
        (overrideRaw !== undefined && !/^\d+(?:\.\d{1,2})?$/.test(overrideRaw));
      const lineIssue = !source || source.employee_status !== 'ACTIVE' ? 'Confirm an active roster for this period.' :
        invalidSalary ? 'Enter a positive salary with up to two decimal places.' :
        salaryCents > defaultCents ? 'Above the approved roster salary. Update the monthly roll call first.' :
        saInfo.reservedBy ? 'Advance reserved by '+saInfo.reservedBy :
        saInfo.totalCents > salaryCents ? 'Advance recovery exceeds salary.' : '';
      const saDeductionCents = saInfo.totalCents;
      const netPayoutCents = Math.max(0, salaryCents - saDeductionCents);
      const isOverridden =
        overrideRaw !== undefined &&
        (invalidSalary || salaryCents !== defaultCents);

      return {
        emp,
        selected: !!selectedEmpIds[emp.id],
        defaultKes,
        source,
        effectiveKes: parsedKes,
        salaryCents,
        openSaCents: saInfo.totalCents,
        openSaCount: saInfo.count,
        saDeductionCents,
        netPayoutCents,
        isOverridden,
        lineIssue,
      };
    });
  }, [activeEmployees, salaryOverridesKes, openSaByEmployee, selectedEmpIds, sourceByEmployee]);

  const filteredComposerRows = useMemo(() => {
    const q = composerSearch.trim().toLowerCase();
    return computedRows.filter((r) => {
      if (channelFilter === 'MPESA' && r.emp.payout_channel !== 'MPESA') return false;
      if(channelFilter==='AIRTEL'&&r.emp.payout_channel!=='AIRTEL')return false;
      if (channelFilter === 'BANK' && r.emp.payout_channel !== 'BANK') return false;
      if (channelFilter === 'WITH_SA' && r.openSaCents <= 0) return false;
      if (!q) return true;
      return (
        String(r.emp.full_name || '').toLowerCase().includes(q) ||
        String(r.emp.employee_code || '').toLowerCase().includes(q) ||
        String(r.emp.department || '').toLowerCase().includes(q) ||
        String(r.emp.payout_account || '').toLowerCase().includes(q)
      );
    });
  }, [computedRows, composerSearch, channelFilter]);

  const composerSummary = useMemo(() => {
    const selected = computedRows.filter((r) => r.selected);
    const grossSalaryCents = selected.reduce((sum, r) => sum + r.salaryCents, 0);
    const saDeductionTotalCents = selected.reduce((sum, r) => sum + r.saDeductionCents, 0);
    const netPayoutTotalCents = selected.reduce((sum, r) => sum + r.netPayoutCents, 0);
    const withSaCount = selected.filter((r) => r.saDeductionCents > 0).length;
    const mpesaCount = selected.filter((r) => r.emp.payout_channel === 'MPESA').length;
    const bankCount = selected.filter((r) => r.emp.payout_channel === 'BANK').length;
    const overrideCount = selected.filter((r) => r.isOverridden).length;
    const approvedLimitCents = Number(pfFacility?.approved_limit_cents || 0);
    const availableLimitCents = pfFacility
      ? Number(
          pfFacility.available_limit_cents ??
            Math.max(0, approvedLimitCents - Number(pfFacility.outstanding_principal_cents || 0))
        )
      : 0;
    const exceedsHeadroom = pfFacility ? grossPayroll(grossSalaryCents,pfFacility.fee_bps) > availableLimitCents : true;
    const headroomUtilPct =
      availableLimitCents > 0
        ? Math.min(100, Math.round((grossPayroll(grossSalaryCents,pfFacility?.fee_bps??0) / availableLimitCents) * 100))
        : 0;

    return {
      selectedRows: selected,
      selectedCount: selected.length,
      grossSalaryCents,
      saDeductionTotalCents,
      netPayoutTotalCents,
      withSaCount,
      airtelCount:selected.filter(r=>r.emp.payout_channel==='AIRTEL').length,
      mpesaCount,
      bankCount,
      overrideCount,
      availableLimitCents,
      approvedLimitCents,
      exceedsHeadroom,
      headroomUtilPct,
    };
  }, [computedRows, pfFacility]);

  // Sorted & filtered batches (sme:payroll)
  const sortedBatches = useMemo(() => {
    return [...payrollBatches].sort((a, b) => {
      const ta = new Date(a.created_at || 0).getTime();
      const tb = new Date(b.created_at || 0).getTime();
      return tb - ta;
    });
  }, [payrollBatches]);

  const batchMetrics = useMemo(() => {
    const prepared = sortedBatches.filter((b) => b.status === 'PREPARED');
    const smeApproved = sortedBatches.filter((b) => b.status === 'SME_APPROVED');
    const disbursed = sortedBatches.filter(
      (b) => ['DISBURSED','PARTIALLY_DISBURSED','SETTLED'].includes(b.status)
    );
    const totalSaRecoveredCents = sortedBatches.reduce(
      (sum, b) => sum + Number(b.paid_sa_cents || 0),
      0
    );
    return {
      preparedCount: prepared.length,
      preparedPayoutCents: prepared.reduce((s, b) => s + Number(b.total_payout_cents || 0), 0),
      smeApprovedCount: smeApproved.length,
      smeApprovedPayoutCents: smeApproved.reduce(
        (s, b) => s + Number(b.total_payout_cents || 0),
        0
      ),
      disbursedCount: disbursed.length,
      disbursedPayoutCents: sortedBatches.reduce((s, b) => s + Number(b.paid_payout_cents || 0), 0),
      totalSaRecoveredCents,
    };
  }, [sortedBatches]);

  const filteredBatches = useMemo(() => {
    const q = batchSearch.trim().toLowerCase();
    return sortedBatches.filter((b) => {
      if (batchFilter === 'PREPARED' && b.status !== 'PREPARED') return false;
      if (batchFilter === 'SME_APPROVED' && b.status !== 'SME_APPROVED') return false;
      if (
        batchFilter === 'DISBURSED' &&
        b.status !== 'DISBURSED' &&
        b.status !== 'PARTIALLY_DISBURSED' && b.status !== 'SETTLED'
      ) {
        return false;
      }
      if (!q) return true;
      return (
        String(b.batch_no || '').toLowerCase().includes(q) ||
        String(b.period_label || '').toLowerCase().includes(q) ||
        String(b.facility_id || '').toLowerCase().includes(q)
      );
    });
  }, [sortedBatches, batchFilter, batchSearch]);

  const visibleBatchId = filteredBatches.find(b => b.id === selectedBatchId)?.id || filteredBatches[0]?.id || null;

  // Load split-pane dossier whenever selectedBatchId changes or batches reload
  useEffect(() => {
    setBatchDetail(null);
    if (activeNav !== 'sme:payroll' || !visibleBatchId) { setLoadingDetail(false); return; }
    let cancelled = false;
    setLoadingDetail(true);
    apiFetch<{ batch: any; lines: any[] }>(`/sme/payroll-batches/${visibleBatchId}`)
      .then((res) => {
        if (!cancelled) setBatchDetail(res);
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          onError(e instanceof Error ? e.message : 'Failed to load batch dossier');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeNav, visibleBatchId, payrollBatches]);

  // Handlers
  const selectAllFiltered = (checked: boolean) => {
    setSelectedEmpIds((prev) => {
      const next = { ...prev };
      for (const row of filteredComposerRows) {
        next[row.emp.id] = checked;
      }
      return next;
    });
  };

  const resetSalaryOverride = (employeeId: string) => {
    setSalaryOverridesKes((prev) => {
      const next = { ...prev };
      delete next[employeeId];
      return next;
    });
  };

  const handlePrepareBatch = async () => {
    if (!pfFacility) {
      onError('No active Payroll Financing facility found.');
      return;
    }
    if (composerSummary.selectedRows.length === 0) {
      onError('Select at least one active employee before preparing a batch.');
      return;
    }
    setSubmittingBatch(true);
    try {
      const lines = composerSummary.selectedRows.map((r) => ({
        employeeId: r.emp.id,
        netSalaryKes: r.effectiveKes,
        payoutChannel: r.emp.payout_channel,
        payoutAccount: r.emp.payout_account,payoutBank:r.emp.bank_name,destinationId:r.emp.preference_id||undefined,
      }));
      const res = await apiFetch<{ batch: any }>('/sme/payroll-batches', {
        method: 'POST',
        body: JSON.stringify({
          facilityId: pfFacility.id,
          periodLabel: periodLabel || defaultPeriodLabel(sme?.next_payroll_date),
          lines,
        }),
      });
      onNotify(
        `Payroll batch ${res.batch.batch_no} prepared (${res.batch.period_label})! Net Salary: ${formatKes(
          res.batch.total_net_salary_cents
        )}, SA Deductions: ${formatKes(res.batch.total_sa_deduction_cents)}, Net Payout: ${formatKes(
          res.batch.total_payout_cents
        )}. Awaiting separate Authorised Approver.`
      );
      setBatchFilter('ALL');
      setBatchSearch('');
      setSelectedBatchId(res.batch.id);
      setSalaryOverridesKes({});
      onReload();
      onNavigate?.('sme:payroll');
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Batch preparation failed');
    } finally {
      setSubmittingBatch(false);
    }
  };

  const handleApproveBatch = async (batchId: string) => {
    setApprovingBatchId(batchId);
    try {
      const res = await apiFetch<{ batch: any }>(`/sme/payroll-batches/${batchId}/sme-approve`, {
        method: 'POST',
        body: JSON.stringify({version:batchDetail?.batch.version}),
      });
      setBatchDetail(current => current?.batch.id === batchId ? {...current,batch:res.batch} : current);
      onNotify(
        `Batch ${res.batch.batch_no} approved and locked by ${user.fullName}. Ready for MKASH release.`
      );
      onReload();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Batch approval failed');
    } finally {
      setApprovingBatchId(null);
    }
  };

  const handleExportBatchesCsv = () => {
    downloadCsv(
      `payroll-batches-${sme?.registration_number || 'sme'}.csv`,
      [
        'Batch No',
        'Period',
        'Status',
        'Employees',
        'Net Salaries (KES)',
        'SA Deductions (KES)',
        'Net Payout (KES)',
        'Effective Maturity',
        'Created At',
      ],
      filteredBatches.map((b) => [
        b.batch_no,
        b.period_label,
        b.status,
        b.total_employees,
        (Number(b.total_net_salary_cents || 0) / 100).toFixed(2),
        (Number(b.total_sa_deduction_cents || 0) / 100).toFixed(2),
        (Number(b.total_payout_cents || 0) / 100).toFixed(2),
        b.effective_maturity_date || '',
        b.created_at || '',
      ])
    );
  };

  const handleExportLineOutcomesCsv = () => {
    if (!batchDetail) return;
    downloadCsv(
      `${batchDetail.batch.batch_no}-payout-lines.csv`,
      [
        'Batch No',
        'Employee Name',
        'Employee ID',
        'Roster Snapshot ID',
        'Roster Period',
        'Channel',
        'Bank',
        'Account',
        'Net Salary (KES)',
        'SA Deduction (KES)',
        'Net Payout (KES)',
        'Payout Status',
        'Provider Ref',
        'Failure Reason',
      ],
      batchDetail.lines.map((l) => [
        batchDetail.batch.batch_no,
        l.employee_name,
        l.employee_id,
        l.salary_snapshot_id || '',
        l.roster_period || '',
        l.payout_channel,
        l.payout_bank_name||'',
        l.payout_account,
        (Number(l.net_salary_cents || 0) / 100).toFixed(2),
        (Number(l.sa_deduction_cents || 0) / 100).toFixed(2),
        (Number(l.net_payout_cents || 0) / 100).toFixed(2),
        l.payout_status,
        l.provider_ref || '',
        l.failure_reason || '',
      ])
    );
  };

  const isPrepareView = activeNav === 'sme:payroll-prepare';
  const activeBatch = batchDetail?.batch?.id === visibleBatchId ? batchDetail?.batch : null;
  const activeLines = batchDetail?.lines || [];
  const canApproveRole = APPROVER_ROLES.includes(user.role) && !!user.access?.capabilities.canApprove;
  const isMakerSameAsChecker = activeBatch ? activeBatch.prepared_by === user.userId : false;
  const isBlockedAccountOfficer = user.role === 'ACCOUNTS_OFFICER';

  return (
    <div className="space-y-6">
      {isPrepareView ? (
        <>
          {/* 1A. NEW BATCH HERO BANNER */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#310264] via-[#45078A] to-[#5B06B8] p-6 text-white shadow-lg">
            <div className="pointer-events-none absolute -right-12 -top-12 h-48 w-48 rounded-full bg-white/10 blur-2xl" />
            <div className="pointer-events-none absolute -bottom-16 left-1/3 h-40 w-40 rounded-full bg-[#F86805]/20 blur-2xl" />
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2">
                <div className="inline-flex items-center gap-2 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-purple-100">
                  <Sparkles className="h-3.5 w-3.5 text-amber-300" />
                  Payroll Composer &bull; Auto Salary Advance Netting
                </div>
                <h1 className="font-display text-2xl font-extrabold tracking-tight">
                  New Payroll Batch — {sme?.legal_name || 'SME Employer'}
                </h1>
                <p className="max-w-2xl text-xs text-purple-100/90">
                  Compose your payroll cycle, adjust individual employee net salaries if needed,
                  preview live Salary Advance recovery deductions, and check PF facility headroom
                  before submitting for 4-eyes approval.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <label className="flex items-center gap-2 rounded-xl border border-white/25 bg-white/10 px-3 py-1.5 text-xs backdrop-blur-sm">
                  <CalendarClock className="h-3.5 w-3.5 text-amber-300" />
                  <span className="text-[11px] font-medium text-purple-100">Period</span>
                  <input
                    type="month"
                    value={periodLabel}
                    onChange={(e) => { setPeriodLabel(e.target.value); setSalaryOverridesKes({}); }}
                    className="rounded-md bg-white px-2 py-0.5 text-xs font-bold text-[#310264] focus:outline-none"
                  />
                </label>

                <div className="rounded-xl border border-white/20 bg-white/10 px-3 py-2 text-xs">
                  <span className="text-[10px] uppercase tracking-wider text-purple-200">PF Facility</span>
                  <div className="font-bold text-white">
                    {activeFacilities.length > 1 ? (
                      <select aria-label="Payroll financing facility" value={pfFacility.id} className="rounded bg-white px-2 py-1 text-[#310264]" onChange={event => setFacilityId(event.target.value)}>
                        {activeFacilities.map(f => <option key={f.id} value={f.id}>{f.facility_no} · {f.payroll_kind==='LOAN'?'Loan request':'Limit'} · {formatKes(f.available_limit_cents ?? 0)}</option>)}
                      </select>
                    ) : pfFacility?.facility_no || 'Not Provisioned'}
                  </div>
                </div>

                {onNavigate && (
                  <>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:roster')}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                    >
                      <Users className="h-3.5 w-3.5" /> Manage Roster
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:payroll')}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-bold text-[#310264] shadow-sm transition hover:bg-purple-50"
                    >
                      View Batches <ArrowRight className="h-3.5 w-3.5" />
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

          {/* 1B. NEW BATCH KPI STRIP */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>Selected Staff</span>
                <Users className="h-4 w-4 text-[#5B06B8]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                {composerSummary.selectedCount}{' '}
                <span className="text-sm font-semibold text-[#5B4D72]">
                  / {activeEmployees.length}
                </span>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                {composerSummary.mpesaCount} M-Pesa &bull; {composerSummary.bankCount} Bank · {composerSummary.airtelCount} Airtel Money
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>Gross Net Salaries</span>
                <Wallet className="h-4 w-4 text-[#310264]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                {formatKes(composerSummary.grossSalaryCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                {composerSummary.overrideCount > 0
                  ? `${composerSummary.overrideCount} manual salary override(s)`
                  : 'Using verified roster net salaries'}
              </div>
            </div>

            <div className="rounded-2xl border border-amber-200 bg-amber-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-amber-800">
                <span>SA Auto-Netting</span>
                <Sparkles className="h-4 w-4 text-amber-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-amber-700">
                {formatKes(composerSummary.saDeductionTotalCents)}
              </div>
              <div className="mt-1 text-[11px] text-amber-800/90">
                Scheduled across {composerSummary.withSaCount} staff with open SA
              </div>
            </div>

            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-800">
                <span>Net Employee Payout</span>
                <ShieldCheck className="h-4 w-4 text-emerald-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-emerald-700">
                {formatKes(composerSummary.netPayoutTotalCents)}
              </div>
              <div className="mt-1 text-[11px] text-emerald-800/90">
                {pfFacility
                  ? composerSummary.exceedsHeadroom
                    ? 'Exceeds available PF facility headroom'
                    : `Fits within ${formatKes(composerSummary.availableLimitCents)} headroom`
                  : 'No PF facility active'}
              </div>
            </div>
          </div>

          {pfFacility&&<PayrollBreakdown batch={{total_net_salary_cents:composerSummary.grossSalaryCents,rate_bps:pfFacility.batch_rate_bps,fee_bps:pfFacility.fee_bps}}/>}
          {/* 1C. COMPOSER WORKBENCH (EMPLOYEE MATRIX + STICKY WATERFALL) */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Employee Inclusion Matrix */}
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm lg:col-span-8">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-base font-extrabold text-[#310264]">
                    Active Workforce Inclusion Matrix
                  </h2>
                  <p className="text-xs text-[#5B4D72]">
                    Toggle staff in this run or adjust net pay overrides; SA deductions recalculate
                    automatically.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => selectAllFiltered(true)}
                    className="rounded-lg border border-[#E6E0F0] bg-[#F6F2FB] px-3 py-1.5 text-xs font-semibold text-[#310264] hover:bg-[#EDE4F8]"
                  >
                    Select All ({filteredComposerRows.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => selectAllFiltered(false)}
                    className="rounded-lg border border-[#E6E0F0] bg-white px-3 py-1.5 text-xs font-semibold text-[#5B4D72] hover:bg-slate-50"
                  >
                    Clear
                  </button>
                </div>
              </div>

              {/* Filter & Search Toolbar */}
              <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                <div className="relative min-w-[220px] flex-1">
                  <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
                  <input
                    type="text"
                    value={composerSearch}
                    onChange={(e) => setComposerSearch(e.target.value)}
                    placeholder="Search name, code, department or payout account..."
                    className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] py-2 pl-9 pr-3 text-xs text-[#310264] placeholder:text-[#5B4D72]/70 focus:border-[#5B06B8] focus:bg-white focus:outline-none"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      ['ALL', 'All Active'],
                      ['MPESA', 'M-Pesa'],
                      ['BANK', 'Bank'],['AIRTEL','Airtel Money'],
                      ['WITH_SA', 'With Open SA'],
                    ] as [ChannelFilter, string][]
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

              {/* Table */}
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#E6E0F0] text-[10px] font-bold uppercase tracking-wider text-[#5B4D72]">
                      <th className="py-2.5 pr-2">Run</th>
                      <th className="py-2.5 pr-3">Employee</th>
                      <th className="py-2.5 pr-3">Channel &amp; Account</th>
                      <th className="py-2.5 pr-3 text-right">Net Salary (KES)</th>
                      <th className="py-2.5 pr-3 text-right">SA Auto-Net</th>
                      <th className="py-2.5 text-right">Take-Home Payout</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredComposerRows.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="py-8 text-center text-xs text-[#5B4D72]">
                          No active employees match your search or filter.
                        </td>
                      </tr>
                    ) : (
                      filteredComposerRows.map((row) => (
                        <tr
                          key={row.emp.id}
                          className={`border-b border-[#E6E0F0]/70 transition ${
                            row.selected ? 'bg-white' : 'bg-slate-50/70 opacity-60'
                          }`}
                        >
                          <td className="py-2.5 pr-2">
                            <input
                              type="checkbox"
                              checked={row.selected}
                              aria-label={`Include ${row.emp.full_name}`}
                              onChange={(ev) =>
                                setSelectedEmpIds((prev) => ({
                                  ...prev,
                                  [row.emp.id]: ev.target.checked,
                                }))
                              }
                              className="h-4 w-4 rounded border-[#310264]/30 accent-[#5B06B8]"
                            />
                          </td>
                          <td className="py-2.5 pr-3">
                            <div className="font-semibold text-[#310264]">{row.emp.full_name}</div>
                            <div className="text-[11px] text-[#5B4D72]">
                              {row.emp.employee_code}
                              {row.source && <div>Roster {row.source.period_label}</div>}
                              {row.emp.department ? ` • ${row.emp.department}` : ''}
                            </div>
                          </td>
                          <td className="py-2.5 pr-3">
                            <div className="inline-flex items-center gap-1 font-medium text-[#310264]">
                              {row.emp.payout_channel !== 'BANK' ? (
                                <Smartphone className="h-3.5 w-3.5 text-emerald-600" />
                              ) : (
                                <Building2 className="h-3.5 w-3.5 text-[#5B06B8]" />
                              )}
                              {salaryMethod(row.emp.payout_channel)} {row.emp.bank_name}
                            </div>
                            <div className="text-[11px] tabular-nums text-[#5B4D72]">
                              {row.emp.payout_account}
                            </div>
                          </td>
                          <td className="py-2.5 pr-3 text-right">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              <input
                                type="number"
                                aria-label={`Salary for ${row.emp.full_name}`}
                                min={0.01}
                                step={0.01}
                                value={
                                  salaryOverridesKes[row.emp.id] !== undefined
                                    ? salaryOverridesKes[row.emp.id]
                                    : String(row.defaultKes)
                                }
                                onChange={(e) =>
                                  setSalaryOverridesKes((prev) => ({
                                    ...prev,
                                    [row.emp.id]: e.target.value,
                                  }))
                                }
                                className={`w-28 rounded-lg border px-2 py-1 text-right text-xs font-semibold tabular-nums focus:outline-none ${
                                  row.isOverridden
                                    ? 'border-[#5B06B8] bg-purple-50 text-[#310264]'
                                    : 'border-[#E6E0F0] bg-white text-[#310264]'
                                }`}
                              />
                              {row.isOverridden && (
                                <button
                                  type="button"
                                  title="Reset to roster salary"
                                  onClick={() => resetSalaryOverride(row.emp.id)}
                                  className="text-[10px] font-semibold text-[#5B06B8] hover:underline"
                                >
                                  Reset
                                </button>
                              )}
                            </div>
                          </td>
                          <td className="py-2.5 pr-3 text-right tabular-nums">
                            {row.selected && row.lineIssue && <p className="text-rose-700">{row.lineIssue}</p>}
                            {row.saDeductionCents > 0 ? (
                              <div>
                                <div className="font-semibold text-amber-700">
                                  &minus;{formatKes(row.saDeductionCents)}
                                </div>
                                <div className="text-[10px] text-amber-700/80">
                                  {row.openSaCount} open SA
                                  <span className="block max-w-40 whitespace-normal break-words">{salaryAdvances.filter(a=>a.employee_id===row.emp.id&&SA_OPEN_STATUSES.includes(a.status)&&!a.settlement_ref).map(a=>a.advance_no).join(', ')}</span>
                                </div>
                              </div>
                            ) : (
                              <span className="text-[#5B4D72]">KES 0</span>
                            )}
                          </td>
                          <td className="py-2.5 text-right font-bold tabular-nums text-emerald-700">
                            {formatKes(row.netPayoutCents)}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Sticky Right Panel: Waterfall, Headroom Guard, Maturity Preview & Submit */}
            <div className="space-y-4 lg:col-span-4">
              <div className="sticky top-4 space-y-4">
                {/* Funding Waterfall */}
                <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm">
                  <div className="flex items-center justify-between">
                    <h3 className="font-display text-sm font-extrabold text-[#310264]">
                      Payroll Funding Waterfall
                    </h3>
                    <Badge tone="purple">{periodLabel}</Badge>
                  </div>

                  <div className="mt-4 space-y-2.5 text-xs">
                    <div className="flex items-center justify-between rounded-xl bg-[#FAF8FC] px-3 py-2">
                      <span className="text-[#5B4D72]">
                        1. Gross Net Salaries ({composerSummary.selectedCount} staff)
                      </span>
                      <span className="font-bold tabular-nums text-[#310264]">
                        {formatKes(composerSummary.grossSalaryCents)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between rounded-xl bg-amber-50/70 px-3 py-2">
                      <span className="text-amber-800">2. Less SA Auto-Netting</span>
                      <span className="font-bold tabular-nums text-amber-700">
                        &minus;{formatKes(composerSummary.saDeductionTotalCents)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50/70 px-3 py-2.5">
                      <span className="font-bold text-emerald-900">
                        3. Net Facility Drawdown Required
                      </span>
                      <span className="font-display text-base font-extrabold tabular-nums text-emerald-700">
                        {formatKes(composerSummary.netPayoutTotalCents)}
                      </span>
                    </div>
                  </div>

                  {/* PF Headroom Guard */}
                  <div className="mt-5 border-t border-[#E6E0F0] pt-4">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-bold text-[#310264]">PF Headroom Guard</span>
                      <span className="tabular-nums text-[#5B4D72]">
                        {pfFacility
                          ? `${formatKes(composerSummary.availableLimitCents)} free`
                          : 'No PF facility'}
                      </span>
                    </div>
                    {pfFacility && (
                      <>
                        <div className="mt-2 h-2.5 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
                          <div
                            className={`h-full rounded-full transition-all ${
                              composerSummary.exceedsHeadroom ? 'bg-rose-600' : 'bg-[#5B06B8]'
                            }`}
                            style={{ width: `${composerSummary.headroomUtilPct}%` }}
                          />
                        </div>
                        <div className="mt-1.5 flex items-center justify-between text-[11px] text-[#5B4D72]">
                          <span>Facility: {pfFacility.facility_no}</span>
                          <span className="tabular-nums">
                            {composerSummary.headroomUtilPct}% of available limit
                          </span>
                        </div>
                      </>
                    )}
                    {composerSummary.exceedsHeadroom && (
                      <div className="mt-2 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-2.5 text-[11px] text-rose-800">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                          Batch salary funding exceeds available PF limit. Reduce selected lines or submit a
                          manual repayment first.
                        </span>
                      </div>
                    )}
                  </div>

                  {/* 3-Constraint Maturity Preview */}
                  <div className="mt-5 border-t border-[#E6E0F0] pt-4">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-[#310264]">
                      <Layers className="h-3.5 w-3.5 text-[#5B06B8]" />
                      Payroll repayment</div>
                    <p className="mt-1 text-xs text-[#5B4D72]">The processing fee is withheld on release. The employer repays principal and interest after 30 days.</p>
                  </div>

                  {/* Maker-Checker Policy Notice */}
                  <div className="mt-4 rounded-xl border border-purple-200 bg-[#F6F2FB] p-3 text-[11px] text-[#310264]">
                    <div className="flex items-center gap-1.5 font-bold">
                      <ShieldCheck className="h-3.5 w-3.5 text-[#5B06B8]" />
                      Maker-Checker Governance
                    </div>
                    <p className="mt-1 text-[#5B4D72]">
                      {isBlockedAccountOfficer
                        ? 'Your role (ACCOUNTS_OFFICER) is view-only for batch preparation. Ask HR Manager or Payroll Preparer.'
                        : 'Preparing this batch assigns you as Maker. A separate SME Approver must approve & lock before MKASH release.'}
                    </p>
                  </div>

                  {/* Submit Action */}
                  <button
                    type="button"
                    disabled={
                      submittingBatch || user.isPreview || !user.access?.capabilities.canAdd ||
                      !/^\d{4}-(0[1-9]|1[0-2])$/.test(periodLabel) ||
                      composerSummary.exceedsHeadroom || composerSummary.selectedRows.some(row => row.lineIssue) ||
                      !pfFacility ||
                      composerSummary.selectedCount === 0 ||
                      isBlockedAccountOfficer
                    }
                    onClick={handlePrepareBatch}
                    className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#310264] px-4 py-3 text-xs font-bold text-white shadow-sm transition hover:bg-[#45078A] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Send className="h-3.5 w-3.5" />
                    {submittingBatch
                      ? 'Submitting Payroll Batch...'
                      : 'Submit Payroll Batch for Approval'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </>
      ) : (
        <>
          {/* 2A. BATCHES HERO BANNER */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#0B5C5F] via-[#0F766E] to-[#115E59] p-6 text-white shadow-lg">
            <div className="pointer-events-none absolute -right-10 -top-12 h-48 w-48 rounded-full bg-white/10 blur-2xl" />
            <div className="pointer-events-none absolute -bottom-14 left-1/4 h-40 w-40 rounded-full bg-emerald-300/15 blur-2xl" />
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2">
                <div className="inline-flex items-center gap-2 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-teal-100">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-300" />
                  4-Eyes Approval Queue &amp; Payout Dossiers
                </div>
                <h1 className="font-display text-2xl font-extrabold tracking-tight">
                  Payroll Batches &amp; Approvals — {sme?.legal_name || 'SME Employer'}
                </h1>
                <p className="max-w-2xl text-xs text-teal-50/90">
                  Review submitted batches, enforce independent SME Maker-Checker lock-in, inspect
                  per-employee payout outcomes, and export audit-ready schedules.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate('sme:payroll-prepare')}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-bold text-[#0B5C5F] shadow-sm transition hover:bg-teal-50"
                  >
                    + Prepare New Batch
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleExportBatchesCsv}
                  disabled={filteredBatches.length === 0}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20 disabled:opacity-50"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" /> Export Batches CSV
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

          {/* 2B. BATCHES KPI STRIP */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-amber-200 bg-amber-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-amber-800">
                <span>Awaiting SME Approval</span>
                <ShieldAlert className="h-4 w-4 text-amber-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-amber-700">
                {batchMetrics.preparedCount}{' '}
                <span className="text-xs font-semibold">
                  batch{batchMetrics.preparedCount === 1 ? '' : 'es'}
                </span>
              </div>
              <div className="mt-1 text-[11px] tabular-nums text-amber-800/90">
                {formatKes(batchMetrics.preparedPayoutCents)} pending 4-eyes lock
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>SME Approved (Locked)</span>
                <Lock className="h-4 w-4 text-[#5B06B8]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                {batchMetrics.smeApprovedCount}{' '}
                <span className="text-xs font-semibold text-[#5B4D72]">ready</span>
              </div>
              <div className="mt-1 text-[11px] tabular-nums text-[#5B4D72]">
                {formatKes(batchMetrics.smeApprovedPayoutCents)} queued for Ritch release
              </div>
            </div>

            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-800">
                <span>Disbursed / Partial</span>
                <BadgeCheck className="h-4 w-4 text-emerald-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-emerald-700">
                {batchMetrics.disbursedCount}{' '}
                <span className="text-xs font-semibold">settled runs</span>
              </div>
              <div className="mt-1 text-[11px] tabular-nums text-emerald-800/90">
                {formatKes(batchMetrics.disbursedPayoutCents)} paid out
              </div>
            </div>

            <div className="rounded-2xl border border-teal-200 bg-teal-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-teal-800">
                <span>SA Recovered via Payroll</span>
                <Sparkles className="h-4 w-4 text-teal-700" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#0B5C5F]">
                {formatKes(batchMetrics.totalSaRecoveredCents)}
              </div>
              <div className="mt-1 text-[11px] text-teal-800/90">
                Recovery from paid employee lines
              </div>
            </div>
          </div>

          {/* 2C. SPLIT-PANE QUEUE & BATCH LINE DOSSIER */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Left Pane: Batch Filter Pills, Search & Cards */}
            <div className="space-y-3 lg:col-span-5">
              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
                  <input
                    type="text"
                    value={batchSearch}
                    onChange={(e) => setBatchSearch(e.target.value)}
                    placeholder="Filter by batch number or YYYY-MM period..."
                    className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] py-2 pl-9 pr-3 text-xs text-[#310264] placeholder:text-[#5B4D72]/70 focus:border-[#0B5C5F] focus:bg-white focus:outline-none"
                  />
                </div>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {(
                    [
                      ['ALL', 'All'],
                      ['PREPARED', 'Prepared'],
                      ['SME_APPROVED', 'SME Approved'],
                      ['DISBURSED', 'Disbursed'],
                    ] as [BatchFilter, string][]
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setBatchFilter(key)}
                      className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold transition ${
                        batchFilter === key
                          ? 'bg-[#0B5C5F] text-white'
                          : 'border border-[#E6E0F0] bg-white text-[#5B4D72] hover:bg-teal-50'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {filteredBatches.length === 0 ? (
                <div className="rounded-2xl border border-[#E6E0F0] bg-white p-8 text-center text-xs text-[#5B4D72]">
                  No payroll batches match the selected filter.
                </div>
              ) : (
                <div className="space-y-3">
                  {filteredBatches.map((b) => {
                    const isSelected = b.id === visibleBatchId;
                    const stepIdx = lifecycleStepIndex(b.status);
                    return (
                      <button
                        key={b.id}
                        type="button"
                        onClick={() => setSelectedBatchId(b.id)}
                        className={`w-full rounded-2xl border p-4 text-left transition ${
                          isSelected
                            ? 'border-[#0B5C5F] bg-teal-50/40 ring-2 ring-[#0B5C5F]/15'
                            : 'border-[#E6E0F0] bg-white hover:border-[#0B5C5F]/40'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <div className="font-display text-sm font-extrabold text-[#310264]">
                              {b.batch_no}
                            </div>
                            <div className="text-[11px] text-[#5B4D72]">
                              Period: <strong>{b.period_label}</strong> &bull; {b.total_employees}{' '}
                              staff
                            </div>
                          </div>
                          <Badge>{b.status}</Badge>
                        </div>

                        <div className="mt-3 grid grid-cols-3 gap-2 rounded-xl bg-[#FAF8FC] p-2.5 text-[11px]">
                          <div>
                            <div className="text-[#5B4D72]">Net Payout</div>
                            <div className="font-bold tabular-nums text-[#310264]">
                              {formatKes(b.total_payout_cents)}
                            </div>
                          </div>
                          <div>
                            <div className="text-[#5B4D72]">SA Netted</div>
                            <div className="font-bold tabular-nums text-amber-700">
                              {formatKes(b.total_sa_deduction_cents)}
                            </div>
                          </div>
                          <div>
                            <div className="text-[#5B4D72]">Maturity</div>
                            <div className="font-semibold tabular-nums text-[#310264]">
                              {b.effective_maturity_date || 'TBD'}
                            </div>
                          </div>
                        </div>

                        {/* 3-Step Lifecycle Progress */}
                        <div className="mt-3 flex items-center gap-1.5 text-[10px] font-semibold">
                          {[
                            [1, '1. Prepared'],
                            [2, '2. SME Approved'],
                            [3, '3. Released'],
                          ].map(([idx, lbl]) => {
                            const reached = stepIdx >= Number(idx);
                            return (
                              <div key={String(idx)} className="flex-1">
                                <div
                                  className={`h-1.5 rounded-full ${
                                    reached ? 'bg-[#0B5C5F]' : 'bg-[#E6E0F0]'
                                  }`}
                                />
                                <div
                                  className={`mt-1 ${
                                    reached ? 'text-[#0B5C5F]' : 'text-[#5B4D72]/70'
                                  }`}
                                >
                                  {lbl}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Right Sticky Pane: Batch Line Dossier */}
            <div className="lg:col-span-7">
              <div className="sticky top-4 rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm">
                {loadingDetail && !activeBatch ? (
                  <div className="py-12 text-center text-xs text-[#5B4D72]">
                    Loading payroll batch dossier...
                  </div>
                ) : !activeBatch ? (
                  <div className="py-12 text-center text-xs text-[#5B4D72]">
                    Select a payroll batch from the queue to inspect approval governance and
                    employee payout outcomes.
                  </div>
                ) : (
                  <div className="print-document space-y-4">
                    {/* Dossier Header */}
                    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#E6E0F0] pb-4">
                      <div>
                        <div className="flex items-center gap-2">
                          <h2 className="font-display text-lg font-extrabold text-[#310264]">
                            {activeBatch.batch_no} · v{activeBatch.version}
                          </h2>
                          <Badge>{activeBatch.status}</Badge>
                          {loadingDetail && (
                            <span className="text-[11px] text-[#5B4D72]">Syncing...</span>
                          )}
                        </div>
                        <p className="mt-1 text-xs text-[#5B4D72]">
                          Period <strong>{activeBatch.period_label}</strong> &bull; Facility{' '}
                          <strong>{activeBatch.facility_id}</strong> &bull; Effective Maturity{' '}
                          <strong>{activeBatch.effective_maturity_date || 'N/A'}</strong>
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={handleExportLineOutcomesCsv}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-1.5 text-xs font-semibold text-[#310264] hover:bg-[#F6F2FB]"
                        >
                          <Download className="h-3.5 w-3.5" /> Export Lines CSV
                        </button>
                        <button
                          type="button"
                          onClick={() => window.print()}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-[#E6E0F0] bg-white px-3 py-1.5 text-xs font-semibold text-[#5B4D72] hover:bg-slate-50"
                        >
                          <Printer className="h-3.5 w-3.5" /> Print Schedule
                        </button>
                      </div>
                    </div>

                    {/* Totals Summary */}
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                      <div className="rounded-xl bg-[#FAF8FC] p-3">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                          Staff Lines
                        </div>
                        <div className="mt-1 font-display text-base font-extrabold tabular-nums text-[#310264]">
                          {activeBatch.total_employees}
                        </div>
                      </div>
                      <div className="rounded-xl bg-[#FAF8FC] p-3">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                          Net Salaries
                        </div>
                        <div className="mt-1 font-display text-base font-extrabold tabular-nums text-[#310264]">
                          {formatKes(activeBatch.total_net_salary_cents)}
                        </div>
                      </div>
                      <div className="rounded-xl bg-amber-50/70 p-3">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-amber-800">
                          SA Deductions
                        </div>
                        <div className="mt-1 font-display text-base font-extrabold tabular-nums text-amber-700">
                          {formatKes(activeBatch.total_sa_deduction_cents)}
                        </div>
                      </div>
                      <div className="rounded-xl bg-emerald-50/70 p-3">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-800">
                          Net Payout
                        </div>
                        <div className="mt-1 font-display text-base font-extrabold tabular-nums text-emerald-700">
                          {formatKes(activeBatch.total_payout_cents)}
                        </div>
                      </div>
                    </div>

                    {/* Maker-Checker 4-Eyes Approval Governance Box */}
                    <PayrollBreakdown batch={activeBatch}/>
                    {activeBatch.status === 'PREPARED' ? (
                      <div className="rounded-2xl border border-amber-300 bg-amber-50/70 p-4">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="space-y-1">
                            <div className="flex items-center gap-1.5 text-xs font-bold text-amber-900">
                              <ShieldAlert className="h-4 w-4 text-amber-700" />
                              4-Eyes Maker-Checker Approval Gate
                            </div>
                            <p className="text-[11px] text-amber-900/85">
                              Prepared by User ID <code>{activeBatch.prepared_by}</code>. Signed in
                              as <strong>{user.fullName}</strong> ({user.role}).
                            </p>
                            {isMakerSameAsChecker && (
                              <p className="text-[11px] font-semibold text-rose-700">
                                Blocked: You prepared this batch — a different Authorised SME
                                Approver must lock it.
                              </p>
                            )}
                            {!isMakerSameAsChecker && !canApproveRole && (
                              <p className="text-[11px] font-semibold text-rose-700">
                                Blocked: Role {user.role} cannot approve batches. Requires
                                PRIMARY_OWNER, PAYROLL_APPROVER, or DIRECTOR.
                              </p>
                            )}
                          </div>

                          <button
                            type="button"
                            disabled={
                              user.isPreview || loadingDetail || !canApproveRole ||
                              isMakerSameAsChecker ||
                              approvingBatchId === activeBatch.id
                            }
                            onClick={() => handleApproveBatch(activeBatch.id)}
                            className="inline-flex items-center gap-1.5 rounded-xl bg-[#0B5C5F] px-4 py-2.5 text-xs font-bold text-white shadow-sm transition hover:bg-[#0F766E] disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            {approvingBatchId === activeBatch.id
                              ? 'Locking Batch...'
                              : 'Approve & Lock Batch'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50/60 px-4 py-2.5 text-xs text-emerald-900">
                        <div className="flex items-center gap-2">
                          <Lock className="h-3.5 w-3.5 text-emerald-700" />
                          <span>
                            {activeBatch.approved_by_sme ? 'SME Approved' : activeBatch.status}{activeBatch.locked_at ? ` on ${activeBatch.locked_at}` : ''}
                            {activeBatch.approved_by_sme
                              ? ` (Approver: ${activeBatch.approved_by_sme})`
                              : ''}
                          </span>
                        </div>
                        {activeBatch.disbursement_date && (
                          <span className="font-semibold text-emerald-800">
                            Disbursed: {activeBatch.disbursement_date}
                          </span>
                        )}
                      </div>
                    )}

                    {/* Employee Payout Lines Table */}
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="border-b border-[#E6E0F0] text-[10px] font-bold uppercase tracking-wider text-[#5B4D72]">
                            <th className="py-2 pr-3">Employee</th>
                            <th className="py-2 pr-3">Channel &amp; Account</th>
                            <th className="py-2 pr-3 text-right">Net Salary</th>
                            <th className="py-2 pr-3 text-right">SA Deduction</th>
                            <th className="py-2 pr-3 text-right">Net Payout</th>
                            <th className="py-2">Outcome</th>
                          </tr>
                        </thead>
                        <tbody>
                          {activeLines.map((l) => (
                            <tr key={l.id} className="border-b border-[#E6E0F0]/70">
                              <td className="py-2.5 pr-3">
                                <div className="font-semibold text-[#310264]">{l.employee_name}</div>
                                <div className="text-[10px] text-[#5B4D72]">{l.employee_id}</div>
                                <div className="text-[10px] text-[#5B4D72]">{l.roster_period ? 'Roster '+l.roster_period+' · '+formatKes(l.roster_salary_cents) : 'Historical roster source unavailable'}</div>
                              </td>
                              <td className="py-2.5 pr-3">
                                <BatchPay batch={activeBatch} line={l} editable={isMakerSameAsChecker&&!user.isPreview&&!!user.access?.capabilities.canEdit} onSaved={m=>{onNotify(m);onReload()}}/>
                              </td>
                              <td className="py-2.5 pr-3 text-right tabular-nums text-[#310264]">
                                {formatKes(l.net_salary_cents)}
                              </td>
                              <td className="py-2.5 pr-3 text-right font-semibold tabular-nums text-amber-700">
                                {formatKes(l.sa_deduction_cents)}{l.advance_refs&&<small className="block max-w-44 whitespace-normal break-words">{l.advance_refs}</small>}
                              </td>
                              <td className="py-2.5 pr-3 text-right font-bold tabular-nums text-emerald-700">
                                {formatKes(l.net_payout_cents)}
                              </td>
                              <td className="py-2.5">
                                <Badge>{l.payout_status}</Badge>
                                {l.provider_ref && (
                                  <div className="mt-0.5 text-[10px] text-[#5B4D72]">
                                    Ref: {l.provider_ref}
                                  </div>
                                )}
                                {l.failure_reason && (
                                  <div className="mt-0.5 text-[10px] text-rose-700">
                                    {l.failure_reason}
                                  </div>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
