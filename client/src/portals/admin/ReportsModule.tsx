import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Award,
  BarChart3,
  Building2,
  CalendarClock,
  CheckCircle2,
  Download,
  Eye,
  FileCheck2,
  FileSpreadsheet,
  Landmark,
  Pause,
  Play,
  Plus,
  Printer,
  RefreshCw,
  Scale,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser } from '../../types';
import { Badge } from '../../components/common/Badge';

export interface ReportsHubPayload {
  asOfDate: string;
  productFamily: string;
  generatedAtEat: string;
  companyProfile: {
    companyName: string;
    address: string;
    phone: string;
    email: string;
    kraPin: string;
    cbkLicense: string;
    settlementBank: string;
    logoDataUrl: string;
  };
  portfolio: {
    summary: {
      disbursedPrincipalCents: number;
      outstandingPrincipalCents: number;
      accruedInterestFeesCents: number;
      approvedLimitsCents: number;
      demandPipelineCents: number;
      pendingApplicationsCount: number;
      activeAccountCount: number;
      weightedYieldPct: number;
    };
    productMix: Array<{
      family: string;
      label: string;
      color: string;
      count: number;
      disbursedCents: number;
      outstandingCents: number;
      revenueCents: number;
      avgRatePct: number;
      sharePct: number;
    }>;
    facilityBook: Array<{
      id: string;
      ref_no: string;
      obligor_name: string;
      obligor_type: string;
      product_family: string;
      structure: string;
      approved_limit_cents: number;
      disbursed_principal_cents: number;
      outstanding_principal_cents: number;
      accrued_interest_fees_cents: number;
      rate_pct: number;
      days_past_due: number;
      maturity_date: string;
      status: string;
    }>;
  };
  riskPayroll: {
    par30Pct: number;
    par30ExposureCents: number;
    totalRequiredProvisionCents: number;
    bookedProvisionCents: number;
    parBuckets: Array<{
      key: string;
      label: string;
      cbkRatePct: number;
      color: string;
      facilityCount: number;
      exposureCents: number;
      requiredProvisionCents: number;
    }>;
    scorecardGrades: Array<{
      score_band: string;
      assessments_count: number;
      avg_score: number;
      avg_confidence: number;
      provisional_count: number;
    }>;
    collateralSummary: {
      totalAssetsCount: number;
      perfectedCount: number;
      pendingPerfectionCount: number;
      nonAssignableExcludedCount: number;
      totalOmvCents: number;
      eligibleFsvCents: number;
      fsvCoverageRatioPct: number;
    };
    maturitySchedule: Array<{
      id: string;
      drawdown_no: string;
      facility_no: string;
      obligor_name: string;
      principal_cents: number;
      outstanding_cents: number;
      disbursement_date: string;
      maturity_30d_date: string;
      maturity_24th_date: string;
      maturity_next_payroll_date: string;
      effective_due_date: string;
      controlling_constraint: string;
      status: string;
    }>;
    employerLedger: Array<{
      sme_id: string;
      trading_name: string;
      sector: string;
      next_payroll_date: string;
      active_employees: number;
      departed_employees: number;
      sa_disbursed_cents: number;
      sa_netted_cents: number;
      sa_open_obligor_cents: number;
      departed_followup_count: number;
      departed_followup_cents: number;
      payroll_batches_count: number;
    }>;
  };
  treasuryCompliance: {
    cashflow: {
      clearedReceiptsCents: number;
      clearedCount: number;
      pendingChequesCents: number;
      pendingChequesCount: number;
      totalInvoicedCents: number;
      totalCollectedInvoicedCents: number;
      invoiceCount: number;
      collectionRealizationPct: number;
      trialBalance: {
        isBalanced: boolean;
        totalDebitsCents: number;
        totalCreditsCents: number;
        accountCount: number;
      };
    };
    affiliateSummary: {
      totalAccruedCents: number;
      totalPaidCents: number;
      accrualCount: number;
      eligibleOnlyVerified: boolean;
    };
    affiliateCommissions: Array<{
      referral_id: string;
      source_ref: string | null;
      id: string;
      affiliate_name: string;
      affiliate_code: string;
      sme_name: string;
      product_family: string;
      disbursement_date: string;
      activation_year: number;
      rate_bps: number;
      commission_base_cents: number;
      commission_amount_cents: number;
      status: string;
    }>;
    statutoryHr: {
      summary: {
        runsCount: number;
        staffCount: number;
        latestPeriod: string;
        totalGrossCents: number;
        totalPayeCents: number;
        totalNssfCents: number;
        totalShifCents: number;
        totalAhlCents: number;
        totalStatutoryCents: number;
        totalAdvanceRecoveryCents: number;
        totalNetPayoutCents: number;
      };
      remittances: Array<{
        run_no: string;
        id: string;
        period_label: string;
        authority: string;
        due_date: string;
        amount_cents: number;
        status: string;
        reference_no: string | null;
      }>;
    };
    cbkReadiness: Array<{
      code: string;
      control: string;
      benchmark: string;
      status: string;
      evidence: string;
    }>;
  };
  generatedReports: Array<{
    id: string;
    report_no: string;
    report_key: string;
    title: string;
    as_of_date: string;
    row_count: number;
    control_total_cents: number;
    generated_by: string;
    created_at: string;
    filters: Record<string, any>;
    columns: string[];
    summary: Record<string, any>;
    rowsSnapshot: any[];
    verification?: string;
    sha256?: string;
    signingEventId?: string;
    signerId?: string;
  }>;
  schedules: Array<{
    id: string;
    schedule_no: string;
    report_key: string;
    title: string;
    cadence: 'DAILY_EOD' | 'WEEKLY_MON' | 'MONTHLY_1ST' | 'MONTHLY_9TH_STATUTORY';
    format: 'PDF_PACK' | 'CSV' | 'JSON';
    recipients: string;
    status: 'ACTIVE' | 'PAUSED';
    last_run_at: string | null;
    next_due_at: string | null;
    created_by: string;
    created_at: string;
  }>;
}

interface ReportsModuleProps {
  activeNav: string;
  reportData: ReportsHubPayload;
  user?: AuthUser | null;
  onReload: (asOf?: string, productFamily?: string) => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

type BuilderDomain =
  | 'PORTFOLIO'
  | 'RISK_PAR'
  | 'PAYROLL_NETTING'
  | 'TREASURY_REVENUE'
  | 'STATUTORY_HR'
  | 'CBK_COMPLIANCE';

const DOMAIN_DEFS: Record<
  BuilderDomain,
  {
    label: string;
    columns: Array<{ key: string; label: string; isKes?: boolean }>;
  }
> = {
  PORTFOLIO: {
    label: 'Executive Portfolio & Facility Book',
    columns: [
      { key: 'ref_no', label: 'Ref No' },
      { key: 'obligor_name', label: 'Obligor' },
      { key: 'product_family', label: 'Product Family' },
      { key: 'approved_limit_cents', label: 'Approved Limit', isKes: true },
      { key: 'disbursed_principal_cents', label: 'Disbursed Principal', isKes: true },
      { key: 'outstanding_principal_cents', label: 'Outstanding', isKes: true },
      { key: 'accrued_interest_fees_cents', label: 'Accrued facility charges & advance fees', isKes: true },
      { key: 'status', label: 'Status' },
    ],
  },
  RISK_PAR: {
    label: 'PAR Ageing & CBK Provisioning Buckets',
    columns: [
      { key: 'label', label: 'Ageing Bucket' },
      { key: 'facilityCount', label: 'Facilities' },
      { key: 'exposureCents', label: 'Exposure', isKes: true },
      { key: 'cbkRatePct', label: 'CBK Prov %' },
      { key: 'requiredProvisionCents', label: 'Required Provision', isKes: true },
    ],
  },
  PAYROLL_NETTING: {
    label: 'Employer Payroll & Salary Advance Netting',
    columns: [
      { key: 'trading_name', label: 'Employer (SME)' },
      { key: 'active_employees', label: 'Active Staff' },
      { key: 'sa_disbursed_cents', label: 'SA Disbursed', isKes: true },
      { key: 'sa_netted_cents', label: 'SA Netted', isKes: true },
      { key: 'sa_open_obligor_cents', label: 'Open Obligor Bal', isKes: true },
      { key: 'departed_followup_cents', label: 'Departed Follow-Up', isKes: true },
    ],
  },
  TREASURY_REVENUE: {
    label: 'Year-1 Affiliate Commission Register',
    columns: [
      { key: 'id', label: 'Commission ID' },
      { key: 'referral_id', label: 'Referral ID' },
      { key: 'source_ref', label: 'Source reference' },
      { key: 'affiliate_name', label: 'Partner' },
      { key: 'sme_name', label: 'Referred SME' },
      { key: 'product_family', label: 'Product' },
      { key: 'disbursement_date', label: 'Disb. Date' },
      { key: 'commission_base_cents', label: 'Base Volume', isKes: true },
      { key: 'commission_amount_cents', label: 'Commission', isKes: true },
      { key: 'status', label: 'Status' },
    ],
  },
  STATUTORY_HR: {
    label: 'Kenya Internal Payroll Statutory Remittances',
    columns: [
      { key: 'id', label: 'Remittance ID' },
      { key: 'run_no', label: 'Payroll run' },
      { key: 'period_label', label: 'Period' },
      { key: 'authority', label: 'Statutory Authority' },
      { key: 'due_date', label: '9th Due Date' },
      { key: 'amount_cents', label: 'Amount Due', isKes: true },
      { key: 'status', label: 'Status' },
      { key: 'reference_no', label: 'Receipt / Ref' },
    ],
  },
  CBK_COMPLIANCE: {
    label: 'Internal Compliance Evidence Checklist',
    columns: [
      { key: 'code', label: 'Control Code' },
      { key: 'control', label: 'Internal control' },
      { key: 'benchmark', label: 'Review procedure' },
      { key: 'status', label: 'Status' },
      { key: 'evidence', label: 'Dated evidence' },
    ],
  },
};

function fmtKes(cents: number | undefined | null): string {
  const v = Number(cents || 0) / 100;
  return `KES ${v.toLocaleString('en-KE', { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function fmtCell(val: unknown, isKes?: boolean): string {
  if (val === null || val === undefined || val === '') return '—';
  if (isKes) return fmtKes(Number(val));
  return String(val);
}

function downloadCsv(filename: string, headers: string[], rows: (string | number)[][]) {
  const esc = (value: string | number) => {
    let text = String(value ?? '');
    if (typeof value === 'string' && /^[\s]*[=+@-]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  };
  const csv = [headers.map(esc).join(','), ...rows.map(row => row.map(esc).join(','))].join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function downloadJson(filename: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function fmtStamp(ts?: string | null): string {
  if (!ts) return 'Never';
  return String(ts).replace('T', ' ').slice(0, 16);
}

export const ReportsModule: React.FC<ReportsModuleProps> = ({
  activeNav,
  reportData,
  user,
  onReload,
  onNotify,
  onError,
}) => {
  const isSuper = !user?.access || user.access.roleCode === 'SUPER_ADMIN';
  const canAdd = isSuper || Boolean(user?.access?.capabilities?.canAdd);
  const canEdit = isSuper || Boolean(user?.access?.capabilities?.canEdit);

  const navSub = activeNav.split(':')[1] || 'portfolio';
  const sub: 'portfolio' | 'risk-payroll' | 'treasury-compliance' | 'archive' =
    navSub === 'risk-payroll'
      ? 'risk-payroll'
      : navSub === 'treasury-compliance'
        ? 'treasury-compliance'
        : navSub === 'archive'
          ? 'archive'
          : 'portfolio';

  // ==================== ALL HOOKS STRICTLY AT TOP ====================
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [asOfDate, setAsOfDate] = useState(reportData.asOfDate || new Date().toISOString().slice(0, 10));
  const [productFilter, setProductFilter] = useState(reportData.productFamily || 'ALL');
  const [portfolioSearch, setPortfolioSearch] = useState('');
  const [riskSearch, setRiskSearch] = useState('');

  const [builderDomain, setBuilderDomain] = useState<BuilderDomain>('PORTFOLIO');
  const [builderTitle, setBuilderTitle] = useState('');
  const [builderCols, setBuilderCols] = useState<string[]>(DOMAIN_DEFS.PORTFOLIO.columns.map((c) => c.key));

  const [scheduleModalOpen, setScheduleModalOpen] = useState(false);
  const [scheduleForm, setScheduleForm] = useState({
    reportKey: 'PORTFOLIO' as BuilderDomain,
    title: '',
    cadence: 'WEEKLY_MON' as 'DAILY_EOD' | 'WEEKLY_MON' | 'MONTHLY_1ST' | 'MONTHLY_9TH_STATUTORY',
    format: 'PDF_PACK' as 'PDF_PACK' | 'CSV' | 'JSON',
    recipients: '',
  });

  const [inspectedSnapshot, setInspectedSnapshot] = useState<ReportsHubPayload['generatedReports'][number] | null>(null);
  const [printPack, setPrintPack] = useState<{
    title: string;
    subtitle: string;
    reportNo?: string;
    asOf: string;
    kpis: Array<{ label: string; value: string }>;
    headers: string[];
    rows: string[][];
  } | null>(null);

  useEffect(() => {
    setAsOfDate(reportData.asOfDate || new Date().toISOString().slice(0, 10));
    setProductFilter(reportData.productFamily || 'ALL');
  }, [reportData.asOfDate, reportData.productFamily]);

  useEffect(() => {
    setBuilderCols(DOMAIN_DEFS[builderDomain].columns.map((c) => c.key));
  }, [builderDomain]);

  const filteredFacilityBook = useMemo(() => {
    const q = portfolioSearch.trim().toLowerCase();
    return (reportData.portfolio?.facilityBook || []).filter((r) => {
      if (!q) return true;
      return `${r.ref_no} ${r.obligor_name} ${r.product_family} ${r.status}`.toLowerCase().includes(q);
    });
  }, [reportData.portfolio?.facilityBook, portfolioSearch]);

  const filteredEmployerLedger = useMemo(() => {
    const q = riskSearch.trim().toLowerCase();
    return (reportData.riskPayroll?.employerLedger || []).filter((e) => {
      if (!q) return true;
      return `${e.trading_name} ${e.sector}`.toLowerCase().includes(q);
    });
  }, [reportData.riskPayroll?.employerLedger, riskSearch]);

  const builderRows = useMemo(() => {
    if (builderDomain === 'PORTFOLIO') return reportData.portfolio?.facilityBook || [];
    if (builderDomain === 'RISK_PAR') return reportData.riskPayroll?.parBuckets || [];
    if (builderDomain === 'PAYROLL_NETTING') return reportData.riskPayroll?.employerLedger || [];
    if (builderDomain === 'TREASURY_REVENUE') return reportData.treasuryCompliance?.affiliateCommissions || [];
    if (builderDomain === 'STATUTORY_HR') return reportData.treasuryCompliance?.statutoryHr?.remittances || [];
    return reportData.treasuryCompliance?.cbkReadiness || [];
  }, [builderDomain, reportData]);

  // ==================== SHARED ACTION HELPERS ====================
  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyKey(key);
    try {
      await fn();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Report action failed');
    } finally {
      setBusyKey(null);
    }
  };

  const signReportSnapshot = (reportKey: BuilderDomain, customTitle?: string, cols?: string[]) => {
    runAction(`sign-${reportKey}`, async () => {
      const res = await apiFetch<{ report: { report_no: string; title: string } }>('/operations/reports/generate', {
        method: 'POST',
        body: JSON.stringify({
          reportKey,
          title: customTitle || undefined,
          asOfDate,
          productFamily: productFilter,
          columns: cols,
        }),
      });
      if (customTitle) setBuilderTitle('');
      onNotify(`Signed & archived official report snapshot ${res.report.report_no} — ${res.report.title}.`);
      onReload(asOfDate, productFilter);
    });
  };

  const openArchived = (id: string, download = false) => runAction('archive-' + id, async () => {
    const { report } = await apiFetch<{ report: ReportsHubPayload['generatedReports'][number] }>(`/operations/reports/archive/${id}`);
    if (download) downloadJson(report.report_no.toLowerCase() + '.json', report);
    else setInspectedSnapshot(report);
  });

  const archiveCells = (snapshot: ReportsHubPayload['generatedReports'][number]) => {
    const defs = DOMAIN_DEFS[snapshot.report_key as BuilderDomain]?.columns || [];
    const headers = snapshot.columns.map(k => defs.find(c => c.key === k)?.label || k);
    const rows = snapshot.rowsSnapshot.map(row => snapshot.columns.map(k => fmtCell(row[k], defs.find(c => c.key === k)?.isKes)));
    return { headers, rows };
  };

  const createSchedule = (e: React.FormEvent) => {
    e.preventDefault();
    runAction('new-schedule', async () => {
      const res = await apiFetch<{ schedule: { schedule_no: string } }>('/operations/reports/schedules', {
        method: 'POST',
        body: JSON.stringify(scheduleForm),
      });
      setScheduleModalOpen(false);
      setScheduleForm({ ...scheduleForm, title: '' });
      onNotify(`Configured recurring report schedule ${res.schedule.schedule_no}.`);
      onReload(asOfDate, productFilter);
    });
  };

  const toggleScheduleStatus = (sch: ReportsHubPayload['schedules'][number]) => {
    const nextStatus = sch.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE';
    runAction(`sch-toggle-${sch.id}`, async () => {
      await apiFetch(`/operations/reports/schedules/${sch.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: nextStatus }),
      });
      onNotify(`Schedule ${sch.schedule_no} set to ${nextStatus}.`);
      onReload(asOfDate, productFilter);
    });
  };

  const runScheduleNow = (sch: ReportsHubPayload['schedules'][number]) => {
    runAction(`sch-run-${sch.id}`, async () => {
      const res = await apiFetch<{ report: { report_no: string } }>(`/operations/reports/schedules/${sch.id}/run-now`, {
        method: 'POST',
      });
      onNotify(`Executed ${sch.schedule_no} — signed snapshot ${res.report.report_no} archived.`);
      onReload(asOfDate, productFilter);
    });
  };

  // ==================== COMPUTED CHART VALUES ====================
  const pfSum = reportData.portfolio?.summary;
  const prodMix = reportData.portfolio?.productMix || [];
  const totalMixOutstanding = Math.max(1, prodMix.reduce((a, p) => a + p.outstandingCents, 0));
  const maxProdDisbursed = Math.max(1, ...prodMix.map((p) => Math.max(p.disbursedCents, p.outstandingCents)));
  const rDonut = 44;
  const circ = 2 * Math.PI * rDonut;

  const rp = reportData.riskPayroll;
  const maxParExposure = Math.max(1, ...(rp?.parBuckets || []).map((b) => b.exposureCents));
  const totalDepartedExposureCents = (rp?.employerLedger || []).reduce((a, e) => a + e.departed_followup_cents, 0);
  const totalDepartedCount = (rp?.employerLedger || []).reduce((a, e) => a + e.departed_followup_count, 0);

  const tc = reportData.treasuryCompliance;
  const manualReviewCount = (tc?.cbkReadiness || []).filter(c => c.status === 'REVIEW_REQUIRED').length;

  const activeBuilderColDefs = DOMAIN_DEFS[builderDomain].columns.filter((c) => builderCols.includes(c.key));

  return (
    <div className="space-y-5">
      {/* ================================================================= */}
      {/* SUBMODULE 1: EXECUTIVE & PORTFOLIO (reports:portfolio)            */}
      {/* ================================================================= */}
      {sub === 'portfolio' && pfSum && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-gradient-to-r from-[#310264] via-[#4A0580] to-[#9403AC] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                  <BarChart3 className="h-3.5 w-3.5" /> Reports &rsaquo; Executive &amp; Portfolio
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Executive Portfolio &amp; Product Yield Analytics
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Records opened through {reportData.asOfDate}. Balances and application status reflect the current registers.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="date" aria-label="Report cutoff"
                  value={asOfDate}
                  onChange={(e) => {
                    setAsOfDate(e.target.value);
                    onReload(e.target.value, productFilter);
                  }}
                  className="rounded-xl border border-white/25 bg-white/10 px-2.5 py-2 font-mono-num text-xs font-semibold text-white"
                />
                {canAdd && (
                  <button
                    type="button"
                    disabled={busyKey === 'sign-PORTFOLIO'}
                    onClick={() => signReportSnapshot('PORTFOLIO')}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#E05C00] disabled:opacity-50"
                  >
                    <FileCheck2 className="h-3.5 w-3.5" /> Sign Snapshot
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    setPrintPack({
                      title: 'Executive Portfolio & Product Mix Pack',
                      subtitle: `Records opened through ${reportData.asOfDate} · Current balances · ${reportData.productFamily}`,
                      asOf: reportData.asOfDate,
                      kpis: [
                        { label: 'Disbursed Principal', value: fmtKes(pfSum.disbursedPrincipalCents) },
                        { label: 'Outstanding Book', value: fmtKes(pfSum.outstandingPrincipalCents) },
                        { label: 'Accrued facility charges & advance fees', value: fmtKes(pfSum.accruedInterestFeesCents) },
                        { label: 'Demand Pipeline', value: fmtKes(pfSum.demandPipelineCents) },
                      ],
                      headers: ['Ref No', 'Obligor', 'Product', 'Disbursed', 'Outstanding', 'Revenue', 'Status'],
                      rows: filteredFacilityBook.map((r) => [
                        r.ref_no,
                        r.obligor_name,
                        r.product_family,
                        fmtKes(r.disbursed_principal_cents),
                        fmtKes(r.outstanding_principal_cents),
                        fmtKes(r.accrued_interest_fees_cents),
                        r.status,
                      ]),
                    })
                  }
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Printer className="h-3.5 w-3.5" /> Print Board Pack
                </button>
                <button
                  type="button"
                  onClick={() =>
                    downloadCsv(
                      `ritch-portfolio-${reportData.asOfDate}.csv`,
                      ['Ref No', 'Obligor', 'Product Family', 'Approved Limit (KES)', 'Disbursed (KES)', 'Outstanding (KES)', 'Accrued facility charges & advance fees (KES)', 'Rate %', 'DPD', 'Status'],
                      filteredFacilityBook.map((r) => [
                        r.ref_no,
                        r.obligor_name,
                        r.product_family,
                        (r.approved_limit_cents / 100).toFixed(2),
                        (r.disbursed_principal_cents / 100).toFixed(2),
                        (r.outstanding_principal_cents / 100).toFixed(2),
                        (r.accrued_interest_fees_cents / 100).toFixed(2),
                        r.rate_pct,
                        r.days_past_due,
                        r.status,
                      ])
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> CSV
                </button>
                <button
                  type="button"
                  aria-label="Refresh report data"
                  title="Refresh report data"
                  onClick={() => onReload(asOfDate, productFilter)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>

          {/* 4 Separated Executive KPI Cards */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#5B4D72]">Disbursed Principal</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#310264]">
                {fmtKes(pfSum.disbursedPrincipalCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                Approved limits: <span className="font-mono-num font-semibold">{fmtKes(pfSum.approvedLimitsCents)}</span>
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#5B4D72]">Outstanding Book</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#9403AC]">
                {fmtKes(pfSum.outstandingPrincipalCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">{pfSum.activeAccountCount} active facility/advance account(s)</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#5B4D72]">Accrued Interest &amp; Fees</div>
              <div className="mt-1 flex items-baseline justify-between">
                <span className="font-mono-num text-xl font-extrabold text-[#087F8C]">
                  {fmtKes(pfSum.accruedInterestFeesCents)}
                </span>
                <Badge tone="teal">{pfSum.weightedYieldPct}% weighted rate</Badge>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Separated from principal receivable</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#5B4D72]">Demand Pipeline</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#F86805]">
                {fmtKes(pfSum.demandPipelineCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                {pfSum.pendingApplicationsCount} application(s) in underwriting/committee
              </div>
            </div>
          </div>

          {/* 2 Visual Charts: Product Exposure Donut + Product Yield Comparison */}
          <div className="grid gap-5 lg:grid-cols-12">
            <div className="lg:col-span-5 rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-xs">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-sm font-extrabold text-[#310264]">Product Exposure Mix</h2>
                {productFilter !== 'ALL' && (
                  <button
                    type="button"
                    onClick={() => {
                      setProductFilter('ALL');
                      onReload(asOfDate, 'ALL');
                    }}
                    className="text-[11px] font-bold text-[#9403AC] hover:underline"
                  >
                    Show All Products
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-center justify-center gap-5 py-2">
                <svg viewBox="0 0 120 120" className="h-36 w-36 -rotate-90">
                  <circle cx="60" cy="60" r={rDonut} fill="transparent" stroke="#F0ECF7" strokeWidth="18" />
                  {(() => {
                    let offsetAccum = 0;
                    return prodMix.map((seg) => {
                      const len = (seg.outstandingCents / totalMixOutstanding) * circ;
                      const dash = `${len} ${circ - len}`;
                      const off = -offsetAccum;
                      offsetAccum += len;
                      if (seg.outstandingCents <= 0) return null;
                      return (
                        <circle
                          key={seg.family}
                          cx="60"
                          cy="60"
                          r={rDonut}
                          fill="transparent"
                          stroke={seg.color}
                          strokeWidth="18"
                          strokeDasharray={dash}
                          strokeDashoffset={off}
                        />
                      );
                    });
                  })()}
                </svg>
                <div className="space-y-2 text-xs flex-1 min-w-[180px]">
                  {prodMix.map((p) => {
                    const active = productFilter === p.family;
                    return (
                      <button
                        key={p.family}
                        type="button"
                        onClick={() => {
                          const next = active ? 'ALL' : p.family;
                          setProductFilter(next);
                          onReload(asOfDate, next);
                        }}
                        className={`flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left transition ${
                          active ? 'bg-[#FAF5FF] ring-1 ring-[#9403AC]' : 'hover:bg-[#FAF8FD]'
                        }`}
                      >
                        <span className="inline-flex min-w-0 items-center gap-2 font-semibold text-[#1A0D2E]">
                          <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ backgroundColor: p.color }} />
                          <span className="truncate">{p.label}</span>
                        </span>
                        <span className="font-mono-num font-bold text-[#310264]">{p.sharePct}%</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="lg:col-span-7 rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-xs space-y-3.5 text-xs">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-extrabold text-[#310264]">Disbursed vs. Outstanding &amp; Yield by Product</h2>
                <span className="text-[11px] text-[#5B4D72]">Click product in donut to filter book</span>
              </div>
              <div className="space-y-3">
                {prodMix.map((p) => {
                  const disbW = Math.round((p.disbursedCents / maxProdDisbursed) * 100);
                  const outW = Math.round((p.outstandingCents / maxProdDisbursed) * 100);
                  return (
                    <div key={p.family} className="space-y-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-[#1A0D2E]">
                          {p.label} <span className="font-normal text-[#5B4D72]">({p.count})</span>
                        </span>
                        <div className="flex items-center gap-2 font-mono-num text-[11px]">
                          <span className="text-[#5B4D72]">Out: <strong className="text-[#310264]">{fmtKes(p.outstandingCents)}</strong></span>
                          <Badge tone="gold">{Number(p.avgRatePct.toFixed(2))}%</Badge>
                        </div>
                      </div>
                      <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-[#F0ECF7]">
                        <div className="h-full rounded-full opacity-30" style={{ width: `${disbW}%`, backgroundColor: p.color }} />
                        <div className="absolute inset-y-0 left-0 h-full rounded-full" style={{ width: `${outW}%`, backgroundColor: p.color }} />
                      </div>
                      <div className="flex justify-between font-mono-num text-[10px] text-[#5B4D72]">
                        <span>Disbursed: {fmtKes(p.disbursedCents)}</span>
                        <span>Accrued facility charges & advance fees: {fmtKes(p.revenueCents)}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Filterable Facility & Advance Exposure Register */}
          <div className="overflow-hidden rounded-2xl border border-[#E6E0F0] bg-white shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E6E0F0] bg-[#FAF8FD] px-5 py-3.5 text-xs">
              <span className="text-sm font-extrabold text-[#310264]">
                Live Portfolio Book ({filteredFacilityBook.length} account{filteredFacilityBook.length === 1 ? '' : 's'})
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative w-60">
                  <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
                  <input
                    value={portfolioSearch}
                    onChange={(e) => setPortfolioSearch(e.target.value)}
                    placeholder="Search ref, obligor, status..."
                    className="w-full rounded-xl border border-[#E6E0F0] bg-white py-2 pl-8 pr-3 text-xs focus:border-[#9403AC] focus:outline-none"
                  />
                </div>
                <select
                  aria-label="Product family" value={productFilter}
                  onChange={(e) => {
                    setProductFilter(e.target.value);
                    onReload(asOfDate, e.target.value);
                  }}
                  className="rounded-xl border border-[#E6E0F0] bg-white px-3 py-2 text-xs font-semibold text-[#310264]"
                >
                  <option value="ALL">All 4 Product Families</option>
                  <option value="PAYROLL_FINANCING">Payroll Financing</option>
                  <option value="SALARY_ADVANCE">Salary Advances</option>
                  <option value="WORKING_CAPITAL">Working Capital</option>
                  <option value="DIGITAL_INFRASTRUCTURE">Digital Infrastructure</option>
                </select>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] font-bold uppercase tracking-wider text-[#5B4D72]">
                  <tr>
                    <th className="px-4 py-2.5">Ref &amp; Product</th>
                    <th className="px-3 py-2.5">Obligor</th>
                    <th className="px-3 py-2.5 text-right">Disbursed</th>
                    <th className="px-3 py-2.5 text-right">Outstanding</th>
                    <th className="px-3 py-2.5 text-right">Revenue</th>
                    <th className="px-3 py-2.5 text-right">Rate</th>
                    <th className="px-3 py-2.5">Maturity</th>
                    <th className="px-4 py-2.5 text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E6E0F0]">
                  {filteredFacilityBook.map((r) => (
                    <tr key={`${r.product_family}-${r.id}`} className="hover:bg-[#FAF8FD]">
                      <td className="px-4 py-3">
                        <div className="font-mono-num font-bold text-[#310264]">{r.ref_no}</div>
                        <div className="mt-0.5">
                          <Badge tone={r.product_family === 'SALARY_ADVANCE' ? 'magenta' : r.product_family === 'PAYROLL_FINANCING' ? 'purple' : r.product_family === 'WORKING_CAPITAL' ? 'orange' : 'teal'}>
                            {r.product_family.replace(/_/g, ' ')}
                          </Badge>
                        </div>
                      </td>
                      <td className="px-3 py-3 font-semibold text-[#1A0D2E]">{r.obligor_name}</td>
                      <td className="px-3 py-3 text-right font-mono-num">{fmtKes(r.disbursed_principal_cents)}</td>
                      <td className="px-3 py-3 text-right font-mono-num font-bold text-[#310264]">{fmtKes(r.outstanding_principal_cents)}</td>
                      <td className="px-3 py-3 text-right font-mono-num text-[#087F8C]">{fmtKes(r.accrued_interest_fees_cents)}</td>
                      <td className="px-3 py-3 text-right font-mono-num">{r.rate_pct}%</td>
                      <td className="px-3 py-3 font-mono-num text-[11px] text-[#5B4D72]">{r.maturity_date}</td>
                      <td className="px-4 py-3 text-right">
                        <Badge tone={r.status === 'OVERDUE' || r.status === 'EMPLOYER_OVERDUE' ? 'red' : r.status.startsWith('SETTLED') ? 'slate' : 'teal'}>
                          {r.status}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* SUBMODULE 2: PAYROLL & CREDIT RISK (reports:risk-payroll)         */}
      {/* ================================================================= */}
      {sub === 'risk-payroll' && rp && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-gradient-to-r from-[#240649] via-[#7A0468] to-[#F86805] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                  <AlertTriangle className="h-3.5 w-3.5" /> Reports &rsaquo; Payroll &amp; Credit Risk
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Credit Risk, PAR Ageing &amp; Employer Payroll Netting
                </h1>
                <p className="mt-0.5 text-xs text-white/85">
                  Records opened through {reportData.asOfDate}. Facility ageing, security and employer exposure reflect the current registers. Payroll netting uses paid lines dated through the cutoff.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="date" aria-label="Report cutoff"
                  value={asOfDate}
                  onChange={(e) => {
                    setAsOfDate(e.target.value);
                    onReload(e.target.value, productFilter);
                  }}
                  className="rounded-xl border border-white/25 bg-white/10 px-2.5 py-2 font-mono-num text-xs font-semibold text-white"
                />
                <select aria-label="Risk product family" className="rounded-xl border px-2 py-2 text-xs text-[#310264]" value={productFilter}
                  onChange={(event) => { setProductFilter(event.target.value); onReload(asOfDate, event.target.value); }}>
                  <option value="ALL">All 4 Product Families</option>
                  <option value="PAYROLL_FINANCING">Payroll Financing</option>
                  <option value="SALARY_ADVANCE">Salary Advances</option>
                  <option value="WORKING_CAPITAL">Working Capital</option>
                  <option value="DIGITAL_INFRASTRUCTURE">Digital Infrastructure</option>
                </select>
                {canAdd && (
                  <button
                    type="button"
                    disabled={busyKey === 'sign-RISK_PAR'}
                    onClick={() => signReportSnapshot('RISK_PAR')}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#310264] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#1E083E] disabled:opacity-50"
                  >
                    <FileCheck2 className="h-3.5 w-3.5" /> Sign Risk Pack
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    setPrintPack({
                      title: 'Credit Risk, PAR Ageing & Provisioning Pack',
                      subtitle: `Records opened through ${reportData.asOfDate} · Current facility ageing and provision · ${reportData.productFamily}`,
                      asOf: reportData.asOfDate,
                      kpis: [
                        { label: 'PAR 30+ Ratio', value: `${rp.par30Pct}%` },
                        { label: 'Recommended Provision', value: fmtKes(rp.totalRequiredProvisionCents) },
                        { label: 'Eligible Collateral FSV', value: fmtKes(rp.collateralSummary.eligibleFsvCents) },
                        { label: 'Departed Staff Follow-Up', value: fmtKes(totalDepartedExposureCents) },
                      ],
                      headers: ['PAR Bucket', 'Facilities', 'Exposure', 'Review procedure %', 'Required Provision'],
                      rows: rp.parBuckets.map((b) => [
                        b.label,
                        String(b.facilityCount),
                        fmtKes(b.exposureCents),
                        `${b.cbkRatePct}%`,
                        fmtKes(b.requiredProvisionCents),
                      ]),
                    })
                  }
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Printer className="h-3.5 w-3.5" /> Print Risk Pack
                </button>
                <button
                  type="button"
                  onClick={() =>
                    downloadCsv(
                      `ritch-risk-employer-netting-${reportData.asOfDate}.csv`,
                      ['Employer ID', 'Employer', 'Active Staff', 'Departed Staff', 'SA Disbursed (KES)', 'SA Netted (KES)', 'Open Obligor Bal (KES)', 'Departed Follow-Up (KES)', 'Next Payroll'],
                      filteredEmployerLedger.map((e) => [
                        e.sme_id,
                        e.trading_name,
                        e.active_employees,
                        e.departed_employees,
                        (e.sa_disbursed_cents / 100).toFixed(2),
                        (e.sa_netted_cents / 100).toFixed(2),
                        (e.sa_open_obligor_cents / 100).toFixed(2),
                        (e.departed_followup_cents / 100).toFixed(2),
                        e.next_payroll_date,
                      ])
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> Export CSV
                </button>
                <button
                  type="button"
                  aria-label="Refresh report data"
                  title="Refresh report data"
                  onClick={() => onReload(asOfDate, productFilter)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>

          {/* 4 Risk KPI Cards */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#5B4D72]">PAR 30+ Ratio</div>
              <div className="mt-1 flex items-baseline justify-between">
                <span className={`font-mono-num text-2xl font-extrabold ${rp.par30Pct > 5 ? 'text-[#A30653]' : 'text-[#087F8C]'}`}>
                  {rp.par30Pct}%
                </span>
                <Badge tone={rp.par30Pct > 5 ? 'red' : 'teal'}>{fmtKes(rp.par30ExposureCents)}</Badge>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Substandard, Doubtful &amp; Loss (&gt;30 DPD)</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#5B4D72]">Recommended Provision</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#F86805]">
                {fmtKes(rp.totalRequiredProvisionCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                Booked collection-case provision: <strong className="font-mono-num">{fmtKes(rp.bookedProvisionCents)}</strong>
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#5B4D72]">Collateral FSV Coverage</div>
              <div className="mt-1 flex items-baseline justify-between">
                <span className="font-mono-num text-2xl font-extrabold text-[#310264]">
                  {rp.collateralSummary.fsvCoverageRatioPct}%
                </span>
                <Badge tone="purple">{rp.collateralSummary.perfectedCount} Perfected</Badge>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                FSV {fmtKes(rp.collateralSummary.eligibleFsvCents)} ({rp.collateralSummary.nonAssignableExcludedCount} non-assignable excl.)
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#5B4D72]">Departed Staff Follow-Up</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#A30653]">
                {fmtKes(totalDepartedExposureCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                {totalDepartedCount} fired/left employee advance(s) owed by Employer (SA-04/05)
              </div>
            </div>
          </div>

          {/* PAR Ageing Waterfall + Scorecard Grades */}
          <div className="grid gap-5 lg:grid-cols-12">
            <div className="lg:col-span-7 rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-xs space-y-3 text-xs">
              <h2 className="text-sm font-extrabold text-[#310264]">Facility PAR Ageing &amp; Recommended Provision</h2>
              <div className="space-y-3">
                {rp.parBuckets.map((b) => {
                  const widthPct = b.exposureCents > 0 ? Math.max(6, Math.round((b.exposureCents / maxParExposure) * 100)) : 0;
                  return (
                    <div key={b.key} className="space-y-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-[#1A0D2E]">
                          {b.label} <span className="font-normal text-[#5B4D72]">({b.facilityCount} fac)</span>
                        </span>
                        <div className="flex items-center gap-2 font-mono-num text-[11px]">
                          <strong className="text-[#310264]">{fmtKes(b.exposureCents)}</strong>
                          <Badge tone={b.cbkRatePct >= 20 ? 'red' : b.cbkRatePct >= 5 ? 'gold' : 'teal'}>
                            {b.cbkRatePct}% · {fmtKes(b.requiredProvisionCents)}
                          </Badge>
                        </div>
                      </div>
                      <div className="h-3 w-full overflow-hidden rounded-full bg-[#F0ECF7]">
                        <div className="h-full rounded-full" style={{ width: `${widthPct}%`, backgroundColor: b.color }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="lg:col-span-5 rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-xs space-y-4 text-xs">
              <h2 className="text-sm font-extrabold text-[#310264]">Policy v1.0 Risk Grades &amp; Security Buffer</h2>
              {rp.scorecardGrades.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[#E6E0F0] p-5 text-center text-[#5B4D72]">
                  No Policy v1.0 credit scorecards saved yet.
                </div>
              ) : (
                <div className="space-y-2">
                  {rp.scorecardGrades.map((g) => (
                    <div key={g.score_band} className="flex items-center justify-between rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3.5 py-2.5">
                      <div>
                        <span className="font-extrabold text-[#310264]">Band {g.score_band}</span>
                        <span className="ml-2 text-[11px] text-[#5B4D72]">
                          Scored records · Avg Score: <strong className="font-mono-num">{g.avg_score == null ? 'Unscored' : `${g.avg_score}/100`}</strong> · Conf {g.avg_confidence}%
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {g.provisional_count > 0 && <Badge tone="orange">{g.provisional_count} Prov</Badge>}
                        <Badge tone="purple">{g.assessments_count} scored</Badge>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF5FF] p-3.5 space-y-1.5">
                <div className="font-bold text-[#310264]">Collateral Security Summary</div>
                <div className="flex justify-between font-mono-num">
                  <span className="text-[#5B4D72]">Linked collateral market value (OMV)</span>
                  <strong>{fmtKes(rp.collateralSummary.totalOmvCents)}</strong>
                </div>
                <div className="flex justify-between font-mono-num">
                  <span className="text-[#5B4D72]">Perfected collateral FSV</span>
                  <strong className="text-[#087F8C]">{fmtKes(rp.collateralSummary.eligibleFsvCents)}</strong>
                </div>
                <div className="flex justify-between text-[11px] text-[#5B4D72]">
                  <span>Perfected / Pending Legal</span>
                  <strong>
                    {rp.collateralSummary.perfectedCount} perfected · {rp.collateralSummary.pendingPerfectionCount} pending
                  </strong>
                </div>
              </div>
            </div>
          </div>

          {/* 3-Rule Controlling Maturity Schedule (PF-04) */}
          <div className="overflow-hidden rounded-2xl border border-[#E6E0F0] bg-white shadow-xs">
            <div className="flex items-center justify-between border-b border-[#E6E0F0] bg-[#FAF8FD] px-5 py-3.5 text-xs">
              <span className="text-sm font-extrabold text-[#310264]">
                Payroll Financing 3-Rule Controlling Maturity Schedule ({rp.maturitySchedule.length})
              </span>
              <Badge tone="purple">Earliest of +30d · 24th · Pre-Payroll (Manual Settlement)</Badge>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] font-bold uppercase tracking-wider text-[#5B4D72]">
                  <tr>
                    <th className="px-4 py-2.5">Drawdown &amp; Obligor</th>
                    <th className="px-3 py-2.5 text-right">Outstanding</th>
                    <th className="px-3 py-2.5">+30 Days</th>
                    <th className="px-3 py-2.5">24th Rule</th>
                    <th className="px-3 py-2.5">Pre-Payroll</th>
                    <th className="px-3 py-2.5">Controlling Due</th>
                    <th className="px-4 py-2.5 text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E6E0F0]">
                  {rp.maturitySchedule.map((m) => (
                    <tr key={m.id} className="hover:bg-[#FAF8FD]">
                      <td className="px-4 py-3">
                        <div className="font-mono-num font-bold text-[#310264]">{m.drawdown_no}</div>
                        <div className="text-[11px] text-[#5B4D72]">{m.obligor_name}</div>
                      </td>
                      <td className="px-3 py-3 text-right font-mono-num font-bold text-[#310264]">
                        {fmtKes(m.outstanding_cents)}
                      </td>
                      <td className="px-3 py-3 font-mono-num text-[11px] text-[#5B4D72]">{m.maturity_30d_date || '—'}</td>
                      <td className="px-3 py-3 font-mono-num text-[11px] text-[#5B4D72]">{m.maturity_24th_date || '—'}</td>
                      <td className="px-3 py-3 font-mono-num text-[11px] text-[#5B4D72]">{m.maturity_next_payroll_date || '—'}</td>
                      <td className="px-3 py-3">
                        <div className="font-mono-num font-bold text-[#A30653]">{m.effective_due_date}</div>
                        <div className="text-[10px] text-[#5B4D72]">{m.controlling_constraint || 'EARLIEST_RULE'}</div>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <Badge tone={m.status === 'OVERDUE' ? 'red' : m.status === 'SETTLED' ? 'slate' : 'teal'}>{m.status}</Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Employer Payroll Netting & Departed-Employee Obligor Ledger */}
          <div className="overflow-hidden rounded-2xl border border-[#E6E0F0] bg-white shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E6E0F0] bg-[#FAF8FD] px-5 py-3.5 text-xs">
              <span className="text-sm font-extrabold text-[#310264]">
                Employer Salary Advance Netting &amp; Obligor Ledger ({filteredEmployerLedger.length})
              </span>
              <div className="relative w-64">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
                <input
                  value={riskSearch}
                  onChange={(e) => setRiskSearch(e.target.value)}
                  placeholder="Filter SME employer..."
                  className="w-full rounded-xl border border-[#E6E0F0] bg-white py-2 pl-8 pr-3 text-xs focus:border-[#9403AC] focus:outline-none"
                />
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] font-bold uppercase tracking-wider text-[#5B4D72]">
                  <tr>
                    <th className="px-4 py-2.5">Employer (SME Obligor)</th>
                    <th className="px-3 py-2.5 text-center">Staff (Act / Dep)</th>
                    <th className="px-3 py-2.5 text-right">SA Disbursed</th>
                    <th className="px-3 py-2.5 text-right">Netted via Payroll</th>
                    <th className="px-3 py-2.5 text-right">Open SA Obligor Bal</th>
                    <th className="px-3 py-2.5 text-right">Departed Recovery</th>
                    <th className="px-4 py-2.5 text-right">Next Payroll</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E6E0F0]">
                  {filteredEmployerLedger.map((e) => (
                    <tr key={e.sme_id} className="hover:bg-[#FAF8FD]">
                      <td className="px-4 py-3">
                        <div className="font-bold text-[#1A0D2E]">{e.trading_name}</div>
                        <div className="text-[10px] text-[#5B4D72]">{e.sector} · {e.payroll_batches_count} batch(es)</div>
                      </td>
                      <td className="px-3 py-3 text-center font-mono-num">
                        <span className="font-bold text-[#087F8C]">{e.active_employees}</span>
                        <span className="mx-1 text-[#5B4D72]">/</span>
                        <span className={e.departed_employees > 0 ? 'font-bold text-[#A30653]' : 'text-[#5B4D72]'}>
                          {e.departed_employees}
                        </span>
                      </td>
                      <td className="px-3 py-3 text-right font-mono-num">{fmtKes(e.sa_disbursed_cents)}</td>
                      <td className="px-3 py-3 text-right font-mono-num text-[#087F8C]">{fmtKes(e.sa_netted_cents)}</td>
                      <td className="px-3 py-3 text-right font-mono-num font-bold text-[#310264]">{fmtKes(e.sa_open_obligor_cents)}</td>
                      <td className="px-3 py-3 text-right">
                        {e.departed_followup_cents > 0 ? (
                          <Badge tone="red">{fmtKes(e.departed_followup_cents)} ({e.departed_followup_count})</Badge>
                        ) : (
                          <span className="font-mono-num text-[#5B4D72]">KES 0</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right font-mono-num text-[#5B4D72]">{e.next_payroll_date}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* SUBMODULE 3: TREASURY, TAX & COMPLIANCE                           */}
      {/* ================================================================= */}
      {sub === 'treasury-compliance' && tc && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-gradient-to-r from-[#1E083E] via-[#310264] to-[#087F8C] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                  <Landmark className="h-3.5 w-3.5" /> Reports &rsaquo; Treasury, Tax &amp; Compliance
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Treasury Cashflow, Statutory Tax &amp; CBK 2026 Compliance Pack
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Receipts, ledger balances and payroll obligations through {reportData.asOfDate}. The product filter applies to affiliate commissions. Historical clearing decisions without a date are marked for review.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canAdd && (
                  <button
                    type="button"
                    disabled={busyKey === 'sign-CBK_COMPLIANCE'}
                    onClick={() => signReportSnapshot('CBK_COMPLIANCE')}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#E05C00] disabled:opacity-50"
                  >
                    <FileCheck2 className="h-3.5 w-3.5" /> Sign Evidence Checklist
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    setPrintPack({
                      title: 'Treasury and Compliance Evidence Checklist',
                      subtitle: `Internal evidence for review · As-Of ${reportData.asOfDate}`,
                      asOf: reportData.asOfDate,
                      kpis: [
                        { label: 'Cleared Receipts', value: fmtKes(tc.cashflow.clearedReceiptsCents) },
                        { label: 'GL Control (DR = CR)', value: tc.cashflow.trialBalance.isBalanced ? 'BALANCED' : 'VARIANCE' },
                        { label: 'Year-1 Commissions', value: fmtKes(tc.affiliateSummary.totalAccruedCents) },
                        { label: 'Manual reviews', value: String(manualReviewCount) },
                      ],
                      headers: ['Control Code', 'Internal control', 'Benchmark', 'Status', 'Dated evidence'],
                      rows: tc.cbkReadiness.map((c) => [c.code, c.control, c.benchmark, c.status, c.evidence]),
                    })
                  }
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Printer className="h-3.5 w-3.5" /> Print Evidence Checklist
                </button>
                <button
                  type="button"
                  onClick={() =>
                    downloadCsv(
                      `ritch-cbk-compliance-${reportData.asOfDate}.csv`,
                      ['Control Code', 'Control', 'Benchmark', 'Status', 'Evidence'],
                      tc.cbkReadiness.map((c) => [c.code, c.control, c.benchmark, c.status, c.evidence])
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> CSV
                </button>
                <button
                  type="button"
                  aria-label="Refresh report data"
                  title="Refresh report data"
                  onClick={() => onReload(asOfDate, productFilter)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>

          {/* 4 CFO & Compliance KPI Cards */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#5B4D72]">Cleared Receipts</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#087F8C]">
                {fmtKes(tc.cashflow.clearedReceiptsCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                Suspense cheques: <strong className="text-[#F86805]">{fmtKes(tc.cashflow.pendingChequesCents)}</strong> ({tc.cashflow.pendingChequesCount})
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#5B4D72]">GL Trial Balance</div>
              <div className="mt-1 flex items-baseline justify-between">
                <span className="font-mono-num text-xl font-extrabold text-[#310264]">
                  {fmtKes(tc.cashflow.trialBalance.totalDebitsCents)}
                </span>
                <Badge tone={tc.cashflow.trialBalance.isBalanced ? 'teal' : 'red'}>
                  {tc.cashflow.trialBalance.isBalanced ? 'BALANCED' : 'OUT OF BAL'}
                </Badge>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                {tc.cashflow.trialBalance.accountCount} GL accounts · Dated invoice collections {tc.cashflow.collectionRealizationPct}%
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#5B4D72]">Year-1 Affiliate Accruals</div>
              <div className="mt-1 flex items-baseline justify-between">
                <span className="font-mono-num text-xl font-extrabold text-[#9403AC]">
                  {fmtKes(tc.affiliateSummary.totalAccruedCents)}
                </span>
                <Badge tone={tc.affiliateSummary.eligibleOnlyVerified ? 'teal' : 'red'}>
                  {tc.affiliateSummary.eligibleOnlyVerified ? 'PF & SA Only' : 'Check Scope'}
                </Badge>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                Settled: <strong className="font-mono-num">{fmtKes(tc.affiliateSummary.totalPaidCents)}</strong> ({tc.affiliateSummary.accrualCount} lines)
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#5B4D72]">Latest posted payroll obligations</div>
              <div className="mt-1 flex items-baseline justify-between">
                <span className="font-mono-num text-xl font-extrabold text-[#A30653]">
                  {fmtKes(tc.statutoryHr.summary.totalStatutoryCents)}
                </span>
                <Badge tone="teal">
                  {manualReviewCount} review items
                </Badge>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                PAYE + NSSF + SHIF + AHL ({tc.statutoryHr.summary.latestPeriod})
              </div>
            </div>
          </div>

          {/* CBK 2026 Legal Notice 191 Compliance Matrix */}
          <div className="overflow-hidden rounded-2xl border border-[#E6E0F0] bg-white shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E6E0F0] bg-[#FAF8FD] px-5 py-3.5 text-xs">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-[#087F8C]" />
                <span className="text-sm font-extrabold text-[#310264]">
                  Internal compliance evidence checklist
                </span>
              </div>
              <Badge tone="teal">{manualReviewCount} controls require review</Badge>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] font-bold uppercase tracking-wider text-[#5B4D72]">
                  <tr>
                    <th className="px-4 py-2.5">Code</th>
                    <th className="px-3 py-2.5">Internal control</th>
                    <th className="px-3 py-2.5">Benchmark</th>
                    <th className="px-3 py-2.5">Live System Evidence</th>
                    <th className="px-4 py-2.5 text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E6E0F0]">
                  {tc.cbkReadiness.map((c) => (
                    <tr key={c.code} className="hover:bg-[#FAF8FD]">
                      <td className="px-4 py-3 font-mono-num font-bold text-[#9403AC]">{c.code}</td>
                      <td className="px-3 py-3 font-bold text-[#1A0D2E]">{c.control}</td>
                      <td className="px-3 py-3 text-[11px] text-[#5B4D72]">{c.benchmark}</td>
                      <td className="px-3 py-3 text-[11px] font-medium text-[#310264]">{c.evidence}</td>
                      <td className="px-4 py-3 text-right">
                        <Badge tone={c.status === 'BALANCED' ? 'teal' : c.status === 'ACTION_REQUIRED' ? 'red' : 'gold'}>{c.status}</Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Bottom Split: Affiliate Year-1 Commissions + Kenya Internal Payroll Statutory */}
          <div className="grid gap-5 lg:grid-cols-12">
            <div className="lg:col-span-6 overflow-hidden rounded-2xl border border-[#E6E0F0] bg-white shadow-xs">
              <div className="flex items-center justify-between border-b border-[#E6E0F0] bg-[#FAF8FD] px-5 py-3 text-xs">
                <div className="flex items-center gap-2">
                  <Award className="h-4 w-4 text-[#F86805]" />
                  <span className="font-extrabold text-[#310264]">Year-1 Affiliate Commission Register (0.25%–1.00%)</span>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    downloadCsv(
                      `ritch-affiliate-commissions-${reportData.asOfDate}.csv`,
                      ['Partner', 'Code', 'Referred SME', 'Product', 'Year', 'Rate %', 'Base (KES)', 'Commission (KES)', 'Status', 'Commission ID', 'Referral ID', 'Disbursement source'],
                      tc.affiliateCommissions.map((a) => [
                        a.affiliate_name,
                        a.affiliate_code,
                        a.sme_name,
                        a.product_family,
                        a.activation_year,
                        (a.rate_bps / 100).toFixed(2),
                        (a.commission_base_cents / 100).toFixed(2),
                        (a.commission_amount_cents / 100).toFixed(2),
                        a.status, a.id, a.referral_id, a.source_ref || '',
                      ])
                    )
                  }
                  className="font-bold text-[#9403AC] hover:underline"
                >
                  CSV
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] font-bold uppercase text-[#5B4D72]">
                    <tr>
                      <th className="px-4 py-2.5">Partner &amp; SME</th>
                      <th className="px-3 py-2.5">Product / Rate</th>
                      <th className="px-3 py-2.5 text-right">Commission</th>
                      <th className="px-4 py-2.5 text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E6E0F0]">
                    {tc.affiliateCommissions.map((a) => (
                      <tr key={a.id} className="hover:bg-[#FAF8FD]">
                        <td className="px-4 py-2.5">
                          <div className="font-bold text-[#1A0D2E]">{a.affiliate_name}</div>
                          <div className="text-[10px] text-[#5B4D72]">{a.sme_name} · {a.disbursement_date}</div>
                        </td>
                        <td className="px-3 py-2.5">
                          <Badge tone="purple">{a.product_family.replace(/_/g, ' ')}</Badge>
                          <div className="mt-0.5 font-mono-num text-[10px] text-[#5B4D72]">
                            Yr {a.activation_year} · {(a.rate_bps / 100).toFixed(2)}%
                          </div>
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono-num font-bold text-[#310264]">
                          {fmtKes(a.commission_amount_cents)}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <Badge tone={a.status === 'PAID' ? 'teal' : 'gold'}>{a.status}</Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="lg:col-span-6 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-4 shadow-xs text-xs">
              <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-2.5">
                <div className="flex items-center gap-2">
                  <Scale className="h-4 w-4 text-[#310264]" />
                  <h2 className="text-sm font-extrabold text-[#310264]">
                    Posted payroll obligations ({tc.statutoryHr.summary.latestPeriod})
                  </h2>
                </div>
                <Badge tone="purple">{tc.statutoryHr.summary.staffCount} Staff</Badge>
              </div>

              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                {[
                  { label: 'KRA PAYE', val: tc.statutoryHr.summary.totalPayeCents, color: 'text-[#310264]' },
                  { label: 'NSSF I & II', val: tc.statutoryHr.summary.totalNssfCents, color: 'text-[#9403AC]' },
                  { label: 'SHIF (2.75%)', val: tc.statutoryHr.summary.totalShifCents, color: 'text-[#087F8C]' },
                  { label: 'AHL (1.5%+1.5%)', val: tc.statutoryHr.summary.totalAhlCents, color: 'text-[#F86805]' },
                ].map((box) => (
                  <div key={box.label} className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-2.5">
                    <div className="text-[10px] font-bold uppercase text-[#5B4D72]">{box.label}</div>
                    <div className={`mt-1 font-mono-num text-xs font-extrabold ${box.color}`}>{fmtKes(box.val)}</div>
                  </div>
                ))}
              </div>

              <div className="space-y-1.5">
                <div className="font-bold text-[#310264]">Statutory remittance register · GL 2130</div>
                {tc.statutoryHr.remittances.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-[#E6E0F0] p-4 text-center text-[11px] text-[#5B4D72]">
                    Run monthly payroll in <strong>Internal Payroll</strong> to generate itemized KRA/NSSF/SHIF/AHL remittances.
                  </div>
                ) : (
                  <div className="max-h-52 space-y-1.5 overflow-y-auto pr-1">
                    {tc.statutoryHr.remittances.map((rm) => (
                      <div key={rm.id} className="flex items-center justify-between rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3 py-2">
                        <div>
                          <span className="font-bold text-[#1A0D2E]">{rm.authority}</span>
                          <span className="ml-2 font-mono-num text-[10px] text-[#5B4D72]">
                            {rm.run_no} · Target {rm.due_date}{rm.reference_no ? ' · '+rm.reference_no : ''}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono-num font-bold text-[#310264]">{fmtKes(rm.amount_cents)}</span>
                          <Badge tone={rm.status === 'PAID' ? 'teal' : 'gold'}>{rm.status}</Badge>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* SUBMODULE 4: CUSTOM BUILDER & ARCHIVE (reports:archive)           */}
      {/* ================================================================= */}
      {sub === 'archive' && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-gradient-to-r from-[#310264] via-[#6B0488] to-[#A30653] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                  <SlidersHorizontal className="h-3.5 w-3.5" /> Reports &rsaquo; Custom Builder &amp; Archive
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Custom Report Builder, Archive &amp; Schedules
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Choose report columns, archive the captured records, and schedule future snapshots.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canAdd && (
                  <button
                    type="button"
                    onClick={() => setScheduleModalOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#E05C00]"
                  >
                    <Plus className="h-3.5 w-3.5" /> New Archive Schedule
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onReload(asOfDate, productFilter)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <RefreshCw className="h-3.5 w-3.5" /> Refresh
                </button>
              </div>
            </div>
          </div>

          {/* Interactive Custom Report Builder */}
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-4 shadow-xs text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E6E0F0] pb-3">
              <div className="flex items-center gap-2">
                <FileSpreadsheet className="h-4 w-4 text-[#9403AC]" />
                <h2 className="text-sm font-extrabold text-[#310264]">Custom Multi-Domain Report Builder</h2>
              </div>
              <Badge tone="purple">{builderRows.length} live row(s) ready</Badge>
            </div>

            <div className="grid gap-3 sm:grid-cols-4">
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Data Domain</label>
                <select
                  value={builderDomain}
                  onChange={(e) => setBuilderDomain(e.target.value as BuilderDomain)}
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-semibold text-[#310264]"
                >
                  {(Object.keys(DOMAIN_DEFS) as BuilderDomain[]).map((k) => (
                    <option key={k} value={k}>
                      {DOMAIN_DEFS[k].label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#310264]">As-Of Cut-Off Date</label>
                <input
                  type="date"
                  value={asOfDate}
                  onChange={(e) => {
                    setAsOfDate(e.target.value);
                    onReload(e.target.value, productFilter);
                  }}
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="mb-1 block font-bold text-[#310264]">Custom Report Title (Optional)</label>
                <input
                  value={builderTitle}
                  onChange={(e) => setBuilderTitle(e.target.value)}
                  placeholder={`e.g., ${DOMAIN_DEFS[builderDomain].label} — Board Pack`}
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                />
              </div>
            </div>

            {/* Column Picker Chips */}
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3">
              <span className="text-[10px] font-bold uppercase text-[#5B4D72]">Visible Columns:</span>
              {DOMAIN_DEFS[builderDomain].columns.map((c) => {
                const checked = builderCols.includes(c.key);
                return (
                  <label
                    key={c.key}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-semibold transition ${
                      checked ? 'border-[#9403AC] bg-[#FAF5FF] text-[#310264]' : 'border-[#E6E0F0] bg-white text-[#5B4D72]'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        if (e.target.checked) setBuilderCols((prev) => [...prev, c.key]);
                        else if (builderCols.length > 1) setBuilderCols((prev) => prev.filter((k) => k !== c.key));
                      }}
                      className="h-3 w-3 accent-[#9403AC]"
                    />
                    {c.label}
                  </label>
                );
              })}
            </div>

            {/* Live Table Preview */}
            <div className="max-h-56 overflow-auto rounded-xl border border-[#E6E0F0]">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] font-bold uppercase text-[#5B4D72]">
                  <tr>
                    {activeBuilderColDefs.map((c) => (
                      <th key={c.key} className="px-3.5 py-2.5">
                        {c.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E6E0F0]">
                  {builderRows.slice(0, 10).map((row: any, idx: number) => (
                    <tr key={row.id || row.code || row.key || idx} className="hover:bg-[#FAF8FD]">
                      {activeBuilderColDefs.map((c) => (
                        <td key={c.key} className={`px-3.5 py-2 ${c.isKes ? 'font-mono-num font-semibold text-[#310264]' : 'text-[#1A0D2E]'}`}>
                          {fmtCell(row[c.key], c.isKes)}
                        </td>
                      ))}
                    </tr>
                  ))}
                  {builderRows.length === 0 && (
                    <tr>
                      <td colSpan={activeBuilderColDefs.length} className="px-4 py-6 text-center text-[#5B4D72]">
                        No records available in this domain yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* Builder Actions */}
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() =>
                  downloadCsv(
                    `ritch-custom-${builderDomain.toLowerCase()}-${asOfDate}.csv`,
                    activeBuilderColDefs.map((c) => c.label),
                    builderRows.map((row: any) => activeBuilderColDefs.map((c) => fmtCell(row[c.key], c.isKes)))
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3.5 py-2 font-bold text-[#310264] hover:border-[#9403AC]"
              >
                <Download className="h-3.5 w-3.5" /> Export Preview CSV
              </button>
              <button
                type="button"
                onClick={() =>
                  setPrintPack({
                    title: builderTitle.trim() || DOMAIN_DEFS[builderDomain].label,
                    subtitle: `Custom Governed Extraction · Domain: ${builderDomain} · As-Of ${asOfDate}`,
                    asOf: asOfDate,
                    kpis: [
                      { label: 'Domain', value: builderDomain.replace(/_/g, ' ') },
                      { label: 'Extracted Rows', value: String(builderRows.length) },
                      { label: 'Visible Columns', value: String(activeBuilderColDefs.length) },
                      { label: 'Cut-Off Date', value: asOfDate },
                    ],
                    headers: activeBuilderColDefs.map((c) => c.label),
                    rows: builderRows.map((row: any) => activeBuilderColDefs.map((c) => fmtCell(row[c.key], c.isKes))),
                  })
                }
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3.5 py-2 font-bold text-[#310264] hover:border-[#9403AC]"
              >
                <Printer className="h-3.5 w-3.5" /> Print Preview Pack
              </button>
              {canAdd && (
                <button
                  type="button"
                  disabled={busyKey === `sign-${builderDomain}`}
                  onClick={() => {
                    signReportSnapshot(builderDomain, builderTitle.trim() || undefined, activeBuilderColDefs.map(c => c.key));
                  }}
                  className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 font-bold disabled:opacity-50"
                >
                  <FileCheck2 className="h-3.5 w-3.5" /> Sign &amp; Archive Official Snapshot
                </button>
              )}
            </div>
          </div>

          {/* Archive Register + Recurring Schedules */}
          <div className="grid gap-5 lg:grid-cols-12">
            {/* Left 7 Cols: Immutable Signed Report Archive */}
            <div className="lg:col-span-7 overflow-hidden rounded-2xl border border-[#E6E0F0] bg-white shadow-xs">
              <div className="flex items-center justify-between border-b border-[#E6E0F0] bg-[#FAF8FD] px-5 py-3.5 text-xs">
                <span className="text-sm font-extrabold text-[#310264]">
                  Immutable Signed Report Archive ({reportData.generatedReports.length})
                </span>
                <Badge tone="teal">Audit-Logged</Badge>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] font-bold uppercase text-[#5B4D72]">
                    <tr>
                      <th className="px-4 py-2.5">Report No &amp; Title</th>
                      <th className="px-3 py-2.5">As-Of / Signed By</th>
                      <th className="px-3 py-2.5 text-right">Control Total</th>
                      <th className="px-4 py-2.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E6E0F0]">
                    {reportData.generatedReports.map((rpt) => (
                      <tr key={rpt.id} className="hover:bg-[#FAF8FD]">
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-1.5">
                            <span className="whitespace-nowrap font-mono-num font-bold text-[#9403AC]">{rpt.report_no}</span>
                            <Badge tone="purple">{rpt.report_key}</Badge>
                          </div>
                          <div className="mt-0.5 font-bold text-[#1A0D2E]">{rpt.title}</div>
                        </td>
                        <td className="px-3 py-3 text-[11px] text-[#5B4D72]">
                          <div className="whitespace-nowrap font-mono-num font-semibold text-[#310264]">{rpt.as_of_date}</div>
                          <div>{rpt.generated_by} · {rpt.row_count} row(s)</div>
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 text-right font-mono-num font-bold text-[#310264]">
                          {fmtKes(rpt.control_total_cents)}
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => openArchived(rpt.id)}
                              className="inline-flex items-center gap-1 rounded-lg border border-[#E6E0F0] bg-[#FAF5FF] px-2.5 py-1 text-[11px] font-semibold text-[#310264] hover:border-[#9403AC]"
                            >
                              <Eye className="h-3 w-3" /> Inspect
                            </button>
                            <button
                              type="button"
                              onClick={() => openArchived(rpt.id, true)}
                              className="rounded-lg border border-[#E6E0F0] px-2 py-1 text-[11px] font-semibold text-[#5B4D72] hover:border-[#9403AC]"
                            >
                              JSON
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Right 5 Cols: Automated Schedules */}
            <div className="lg:col-span-5 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3.5 shadow-xs text-xs">
              <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-2.5">
                <div className="flex items-center gap-2">
                  <CalendarClock className="h-4 w-4 text-[#F86805]" />
                  <h2 className="text-sm font-extrabold text-[#310264]">
                    Recurring Board &amp; CBK Schedules ({reportData.schedules.length})
                  </h2>
                </div>
              </div>

              <div className="space-y-2.5">
                {reportData.schedules.map((sch) => (
                  <div key={sch.id} className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3.5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono-num font-bold text-[#310264]">{sch.schedule_no}</span>
                        <Badge tone="purple">{sch.cadence.replace(/_/g, ' ')}</Badge>
                        <Badge tone="slate">{sch.format}</Badge>
                      </div>
                      <Badge tone={sch.status === 'ACTIVE' ? 'teal' : 'gold'}>{sch.status}</Badge>
                    </div>
                    <div className="font-bold text-[#1A0D2E]">{sch.title}</div>
                    <div className="text-[11px] text-[#5B4D72]">Intended recipients: {sch.recipients}</div>
                    <div className="flex items-center justify-between border-t border-[#E6E0F0] pt-2 text-[10px] text-[#5B4D72]">
                      <span className="font-mono-num">Last run: {fmtStamp(sch.last_run_at)}{sch.next_due_at && <> · Next: {fmtStamp(sch.next_due_at)}</>}</span>
                      <div className="flex items-center gap-1.5">
                        {canEdit && (
                          <>
                            <button
                              type="button"
                              disabled={busyKey === `sch-run-${sch.id}`}
                              onClick={() => runScheduleNow(sch)}
                              className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg bg-[#087F8C] px-2.5 py-1 font-bold text-white hover:bg-[#06636D] disabled:opacity-50"
                            >
                              <Play className="h-2.5 w-2.5" /> Run Now
                            </button>
                            <button
                              type="button"
                              disabled={busyKey === `sch-toggle-${sch.id}`}
                              onClick={() => toggleScheduleStatus(sch)}
                              className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg border border-[#E6E0F0] bg-white px-2.5 py-1 font-semibold text-[#310264] disabled:opacity-50"
                            >
                              {sch.status === 'ACTIVE' ? <Pause className="h-2.5 w-2.5" /> : <CheckCircle2 className="h-2.5 w-2.5" />}
                              {sch.status === 'ACTIVE' ? 'Pause' : 'Resume'}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODAL 1: BRANDED PRINTABLE BOARD / REGULATOR PACK                 */}
      {/* ================================================================= */}
      {printPack && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/60 p-4 backdrop-blur-xs">
          <div className="print-document report-print w-full max-w-4xl max-h-[90vh] overflow-y-auto rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl space-y-5 text-xs">
            {/* Branded Letterhead pulled live from Settings > Profile */}
            <div className="flex flex-wrap items-start justify-between gap-4 border-b-2 border-[#310264] pb-4">
              <div className="flex items-center gap-3.5">
                <img
                  src={reportData.companyProfile.logoDataUrl || '/images/mkash-logo.png'}
                  alt={reportData.companyProfile.companyName}
                  className="h-12 w-12 rounded-xl border border-[#E6E0F0] bg-[#310264] object-contain p-1"
                />
                <div>
                  <div className="font-display text-base font-extrabold text-[#310264]">
                    {reportData.companyProfile.companyName}
                  </div>
                  <div className="text-[11px] text-[#5B4D72]">
                    {reportData.companyProfile.address} · {reportData.companyProfile.phone} · {reportData.companyProfile.email}
                  </div>
                  <div className="font-mono-num text-[10px] text-[#9403AC]">
                    KRA PIN: {reportData.companyProfile.kraPin} · {reportData.companyProfile.cbkLicense}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2 print:hidden">
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 font-bold"
                >
                  <Printer className="h-3.5 w-3.5" /> Print / Save PDF
                </button>
                <button
                  type="button"
                  aria-label="Close modal"
                  onClick={() => setPrintPack(null)}
                  className="rounded-xl border border-[#E6E0F0] p-2 text-[#5B4D72]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div>
              <h2 className="font-display text-lg font-extrabold text-[#1A0D2E]">{printPack.title}</h2>
              <p className="text-[11px] text-[#5B4D72]">{printPack.subtitle}</p>
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {printPack.kpis.map((k) => (
                <div key={k.label} className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3">
                  <div className="text-[10px] font-bold uppercase text-[#5B4D72]">{k.label}</div>
                  <div className="mt-1 font-mono-num text-sm font-extrabold text-[#310264]">{k.value}</div>
                </div>
              ))}
            </div>

            <div className="overflow-x-auto rounded-xl border border-[#E6E0F0]">
              <table className="w-full text-left text-[11px]">
                <thead className="border-b border-[#E6E0F0] bg-[#310264] text-white">
                  <tr>
                    {printPack.headers.map((h) => (
                      <th key={h} className="px-3 py-2 font-bold">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E6E0F0]">
                  {printPack.rows.map((r, i) => (
                    <tr key={i}>
                      {r.map((cell, j) => (
                        <td key={j} className="px-3 py-2 text-[#1A0D2E]">
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Governance Sign-Off Footer */}
            <div className="grid gap-4 border-t border-[#E6E0F0] pt-4 text-[11px] text-[#5B4D72] sm:grid-cols-3">
              <div>
                <div className="font-bold text-[#310264]">Prepared By (Maker)</div>
                <div className="mt-4 border-t border-dashed border-[#E6E0F0] pt-1">Signature &amp; Date (EAT)</div>
              </div>
              <div>
                <div className="font-bold text-[#310264]">Verified By (Credit / Finance Checker)</div>
                <div className="mt-4 border-t border-dashed border-[#E6E0F0] pt-1">Signature &amp; Date (EAT)</div>
              </div>
              <div className="text-right font-mono-num">
                <div className="font-bold text-[#310264]">Generated (Africa/Nairobi)</div>
                <div>{fmtStamp(reportData.generatedAtEat)}</div>
                <div className="text-[10px]">KES · Governed Ledger Snapshot</div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODAL 2: INSPECT ARCHIVED SIGNED SNAPSHOT                         */}
      {/* ================================================================= */}
      {inspectedSnapshot && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl space-y-4 text-xs">
            <div className="flex items-start justify-between border-b border-[#E6E0F0] pb-3">
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-mono-num font-bold text-[#9403AC]">{inspectedSnapshot.report_no}</span>
                  <Badge tone="purple">{inspectedSnapshot.report_key}</Badge>
                  <Badge tone="teal">Signed</Badge>
                </div>
                <h3 className="mt-1 font-display text-base font-extrabold text-[#310264]">{inspectedSnapshot.title}</h3>
                <div className="text-[11px] text-[#5B4D72]">
                  As-Of {inspectedSnapshot.as_of_date} · Signed by {inspectedSnapshot.generated_by} · {fmtStamp(inspectedSnapshot.created_at)}
                </div>
              </div>
              <button type="button" aria-label="Close modal" onClick={() => setInspectedSnapshot(null)} className="text-[#5B4D72]">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3">
                <div className="text-[10px] font-bold uppercase text-[#5B4D72]">Captured Rows</div>
                <div className="mt-1 font-mono-num text-lg font-extrabold text-[#310264]">{inspectedSnapshot.row_count}</div>
              </div>
              <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3 col-span-2">
                <div className="text-[10px] font-bold uppercase text-[#5B4D72]">Signed Control Total</div>
                <div className="mt-1 font-mono-num text-lg font-extrabold text-[#087F8C]">
                  {fmtKes(inspectedSnapshot.control_total_cents)}
                </div>
              </div>
            </div>

            <div>
              <div className="mb-2 break-all"><strong>{inspectedSnapshot.verification}</strong> · SHA-256 {inspectedSnapshot.sha256}
                {inspectedSnapshot.signingEventId && <div>Audit event {inspectedSnapshot.signingEventId} · Actor {inspectedSnapshot.signerId}</div>}
                {inspectedSnapshot.filters?.schedule && <div>Schedule {inspectedSnapshot.filters.schedule.scheduleNo} · Preferred export {inspectedSnapshot.filters.schedule.format} · Intended recipients {inspectedSnapshot.filters.schedule.recipients}</div>}
              </div>
              <div className="mb-1.5 font-bold text-[#310264]">Captured rows ({inspectedSnapshot.rowsSnapshot.length} stored)</div>
              <div className="mb-3 max-h-52 overflow-auto"><table><thead><tr>{archiveCells(inspectedSnapshot).headers.map(h => <th key={h} className="p-1 text-left">{h}</th>)}</tr></thead>
                <tbody>{archiveCells(inspectedSnapshot).rows.slice(0, 20).map((row, i) => <tr key={i}>{row.map((v,j) => <td key={j} className="p-1">{v}</td>)}</tr>)}</tbody></table>
                {inspectedSnapshot.rowsSnapshot.length > 20 && <p>Showing the first 20 rows. Exports include all stored rows.</p>}
              </div>
              <div className="mb-1.5 font-bold text-[#310264]">Captured control summary</div>
              <pre className="max-h-52 overflow-auto rounded-xl border border-[#E6E0F0] bg-[#1A0D2E] p-3 font-mono-num text-[11px] text-emerald-300">
                {JSON.stringify(inspectedSnapshot.summary, null, 2)}
              </pre>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => { const { headers, rows } = archiveCells(inspectedSnapshot); downloadCsv(inspectedSnapshot.report_no.toLowerCase() + '.csv', headers, rows); }}
                className="rounded-xl border px-4 py-2 font-bold">Download archived CSV</button>
              <button type="button" onClick={() => { const snapshot = inspectedSnapshot; setInspectedSnapshot(null);
                setPrintPack({ title: snapshot.title, subtitle: snapshot.verification || 'Captured snapshot', reportNo: snapshot.report_no,
                  asOf: snapshot.as_of_date, kpis: [{label:'Captured rows',value:String(snapshot.rowsSnapshot.length)},{label:'Control total',value:fmtKes(snapshot.control_total_cents)}],
                  ...archiveCells(snapshot) }); }} className="rounded-xl border px-4 py-2 font-bold">Print archived pack</button>
              <button type="button"
                onClick={() => downloadJson(`${inspectedSnapshot.report_no.toLowerCase()}.json`, inspectedSnapshot)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#E6E0F0] px-4 py-2 font-bold text-[#310264]"
              >
                <Download className="h-3.5 w-3.5" /> Download Full JSON
              </button>
              <button
                type="button"
                onClick={() => setInspectedSnapshot(null)}
                className="rc-btn-primary rounded-xl px-4 py-2 font-bold"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODAL 3: NEW RECURRING DELIVERY SCHEDULE                          */}
      {/* ================================================================= */}
      {scheduleModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-lg rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#310264]">
                <Building2 className="mr-1.5 inline h-4 w-4 text-[#9403AC]" />
                Configure Automated Board / CBK Report Schedule
              </h3>
              <button type="button" aria-label="Close modal" onClick={() => setScheduleModalOpen(false)} className="text-[#5B4D72]">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={createSchedule} className="mt-4 space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Report Pack Title</label>
                <input
                  required
                  value={scheduleForm.title}
                  onChange={(e) => setScheduleForm({ ...scheduleForm, title: e.target.value })}
                  placeholder="e.g., Monthly CBK Non-Deposit Taking Credit Return"
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Report Domain</label>
                  <select
                    value={scheduleForm.reportKey}
                    onChange={(e) => setScheduleForm({ ...scheduleForm, reportKey: e.target.value as BuilderDomain })}
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                  >
                    {(Object.keys(DOMAIN_DEFS) as BuilderDomain[]).map((k) => (
                      <option key={k} value={k}>
                        {DOMAIN_DEFS[k].label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Archive Cadence</label>
                  <select
                    value={scheduleForm.cadence}
                    onChange={(e) => setScheduleForm({ ...scheduleForm, cadence: e.target.value as any })}
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                  >
                    <option value="DAILY_EOD">Daily EOD (16:00 EAT)</option>
                    <option value="WEEKLY_MON">Weekly Monday</option>
                    <option value="MONTHLY_1ST">Monthly 1st (Board Pack)</option>
                    <option value="MONTHLY_9TH_STATUTORY">Monthly 9th (Kenya Statutory)</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Preferred export format</label>
                  <select
                    value={scheduleForm.format}
                    onChange={(e) => setScheduleForm({ ...scheduleForm, format: e.target.value as any })}
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                  >
                    <option value="PDF_PACK">Branded PDF Pack</option>
                    <option value="CSV">Spreadsheet CSV</option>
                    <option value="JSON">Governed JSON</option>
                  </select>
                </div>
                <div className="col-span-2">
                  <label className="mb-1 block font-bold text-[#310264]">Intended recipients for manual distribution</label>
                  <input
                    required
                    type="email" multiple aria-label="Intended recipients" value={scheduleForm.recipients}
                    onChange={(e) => setScheduleForm({ ...scheduleForm, recipients: e.target.value })}
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setScheduleModalOpen(false)}
                  className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]"
                >
                  Cancel
                </button>
                <button type="submit" disabled={busyKey === 'new-schedule'} className="rc-btn-primary rounded-xl px-4 py-2 font-bold disabled:opacity-50">
                  Save Schedule
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
