import { TenorField } from '../../components/common/TenorField';
import { tenorLabel } from '../../utils/loanTerms';
import { ceiling, PayrollQuote } from '../../components/PayrollQuote';
import {StatementButton} from '../../components/LoanStatement';
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BadgeCheck,
  Building2,
  CalendarClock,
  CheckCircle2,
  CreditCard,
  FileSpreadsheet,
  Landmark,
  Layers,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Send,
  Server,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';

interface SmeFacilitiesModuleProps {
  user: AuthUser;
  activeNav: string;
  data: any;
  onReload: () => void;
  onNavigate?: (navId: string, facilityId?: string) => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

type ProductFamilyKey = 'DIGITAL_INFRASTRUCTURE' | 'WORKING_CAPITAL' | 'PAYROLL_FINANCING';
type FamilyFilter = 'ALL' | ProductFamilyKey;
type AppFilter = 'ALL' | 'IN_REVIEW' | 'APPROVED' | 'DECLINED';

const PRODUCT_META: Record<
  ProductFamilyKey,
  {
    label: string;
    shortLabel: string;
    tagline: string;
    defaultSubtype: string;
    defaultStructure: 'TERM' | 'REVOLVING';
    defaultTenor: number;
    subtypes: Array<{ value: string; label: string }>;
  }
> = {
  DIGITAL_INFRASTRUCTURE: {
    label: 'Digital Infrastructure Financing',
    shortLabel: 'Digital Infra',
    tagline: 'Capex for colocation racks, metro fiber, optical core & backup power.',
    defaultSubtype: 'DATA_CENTRE_RACK',
    defaultStructure: 'TERM',
    defaultTenor: 360,
    subtypes: [
      { value: 'DATA_CENTRE_RACK', label: 'Data Centre Rack & Colocation' },
      { value: 'FIBER_BACKBONE', label: 'Metro & Last-Mile Fiber Backbone' },
      { value: 'CORE_ROUTERS_OPTICAL', label: 'Core Routers & Optical Transport' },
      { value: 'TOWER_POWER_BACKUP', label: 'Tower & Hybrid Power Backup' },
    ],
  },
  WORKING_CAPITAL: {
    label: 'Working Capital (ISP / SME)',
    shortLabel: 'Working Capital',
    tagline: 'Revolving liquidity for bandwidth bills, CPE stock & receivable bridges.',
    defaultSubtype: 'ISP_WORKING_CAPITAL',
    defaultStructure: 'REVOLVING',
    defaultTenor: 180,
    subtypes: [
      { value: 'ISP_WORKING_CAPITAL', label: 'ISP Revolving Working Capital' },
      { value: 'INVOICE_BRIDGE', label: 'Enterprise Invoice Receivables Bridge' },
      { value: 'EQUIPMENT_STOCK_BRIDGE', label: 'Network CPE Inventory Stock' },
    ],
  },
  PAYROLL_FINANCING: {
    label: 'Payroll Financing / Overdraft',
    shortLabel: 'Payroll Financing',
    tagline: 'Funded monthly payroll batches backed by 3-constraint cycle maturity.',
    defaultSubtype: 'PAYROLL_OVERDRAFT',
    defaultStructure: 'REVOLVING',
    defaultTenor: 30,
    subtypes: [
      { value: 'PAYROLL_OVERDRAFT', label: 'Monthly Financed Payroll Overdraft' },
      { value: 'SEASONAL_PAYROLL_LINE', label: 'Seasonal Staff Expansion Line' },
    ],
  },
};

function drawdownHeadroom(facility: any): number {
  if (facility.status !== 'ACTIVE' || (facility.structure !== 'REVOLVING' && facility.product_family!=='PAYROLL_FINANCING')) return 0;
  return (facility.available_limit_cents ?? Math.max(0, Number(facility.approved_limit_cents || 0) - Number(facility.outstanding_principal_cents || 0)));
}

function productLabel(family: string): string {
  if (family === 'DIGITAL_INFRASTRUCTURE') return 'Digital Infrastructure';
  if (family === 'WORKING_CAPITAL') return 'Working Capital';
  if (family === 'PAYROLL_FINANCING') return 'Payroll Financing';
  return family || 'Credit Line';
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

function applicationStageIndex(status: string): number {
  const s = (status || '').toUpperCase();
  if (s === 'DISBURSED') return 4;
  if (s === 'APPROVED' || s === 'CONDITIONALLY_APPROVED') return 3;
  if (s === 'UNDERWRITING') return 2;
  if (s === 'DECLINED') return -1;
  return 1;
}

export const SmeFacilitiesModule: React.FC<SmeFacilitiesModuleProps> = ({
  user,
  activeNav,
  data,
  onReload,
  onNavigate,
  onNotify,
  onError,
}) => {
  const canApply = !user.isPreview && Boolean(user.access?.capabilities.canAdd) && ['PRIMARY_OWNER', 'DIRECTOR', 'FINANCE_MANAGER'].includes(String(user.role));
  const sme = data?.sme || {};
  const facilities: any[] = data?.facilities || [];
  const [payrollLimit,setPayrollLimit] = useState('');
  const drawdowns: any[] = data?.drawdowns || [];
  const receipts: any[] = data?.receipts || [];
  const applications: any[] = data?.applications || [];
  const assets: any[] = data?.assets || [];

  // Credit Lines view state (sme:facilities)
  const [familyFilter, setFamilyFilter] = useState<FamilyFilter>('ALL');
  const [facilitySearch, setFacilitySearch] = useState<string>('');
  const [selectedFacilityId, setSelectedFacilityId] = useState<string | null>(null);

  // Apply Credit view state (sme:apply)
  const [appFilter, setAppFilter] = useState<AppFilter>('ALL');
  const [submittingApp, setSubmittingApp] = useState<boolean>(false);
  const [appForm, setAppForm] = useState({
    productFamily: 'DIGITAL_INFRASTRUCTURE' as ProductFamilyKey,
    productSubtype: 'DATA_CENTRE_RACK',
    structure: 'TERM' as 'TERM' | 'REVOLVING',
    requestedAmountKes: '',
    tenorDays: 360,
    tenorMonths: undefined as number | undefined,
    repaymentDay: undefined as number | undefined,
    purpose: '',
    mrrKes: '',
    monthlyRevenueKes: '',
    monthlyExpenseKes: '',
    collateralSummary: '',
    technicalNotes: '',
  });

  // Portfolio metrics across Credit Lines
  const portfolioMetrics = useMemo(() => {
    const activeLines = facilities.filter((f) => f.status === 'ACTIVE');
    const totalApprovedCents = facilities.filter(f=>f.payroll_kind!=='LOAN').reduce(
      (sum, f) => sum + Number(f.approved_limit_cents || 0),
      0
    );
    const totalOutstandingCents = facilities.reduce(
      (sum, f) => sum + Number(f.outstanding_principal_cents || 0),
      0
    );
    const totalAccruedCents = facilities.reduce(
      (sum, f) => sum + Number(f.accrued_interest_fees_cents || 0),
      0
    );
    const totalHeadroomCents = activeLines.filter(f=>f.payroll_kind!=='LOAN').reduce(
      (sum, f) =>
        sum +
        drawdownHeadroom(f),
      0
    );
    const utilizationPct =
      totalApprovedCents > 0
        ? Math.min(100, Math.round((totalOutstandingCents / totalApprovedCents) * 1000) / 10)
        : 0;
    const maxDpd = facilities.reduce((m, f) => Math.max(m, Number(f.days_past_due || 0)), 0);

    const openDrawdownDates = drawdowns
      .filter((d) => ['ACTIVE', 'PARTIALLY_PAID', 'OVERDUE'].includes(d.status) && d.effective_due_date)
      .map((d) => String(d.effective_due_date))
      .sort();
    const facilityDueDates = facilities
      .filter((f) => f.status === 'ACTIVE' && (f.next_due_date || f.maturity_date))
      .map((f) => String(f.next_due_date || f.maturity_date))
      .sort();
    const nextMaturityDate = [...openDrawdownDates, ...facilityDueDates].sort()[0] || null;

    return {
      activeCount: activeLines.length,
      totalApprovedCents,
      totalOutstandingCents,
      totalAccruedCents,
      totalHeadroomCents,
      utilizationPct,
      maxDpd,
      nextMaturityDate,
      openDrawdownsCount: openDrawdownDates.length,
    };
  }, [facilities, drawdowns]);

  const filteredFacilities = useMemo(() => {
    const q = facilitySearch.trim().toLowerCase();
    return facilities.filter((f) => {
      if (familyFilter !== 'ALL' && f.product_family !== familyFilter) return false;
      if (!q) return true;
      return (
        String(f.facility_no || '').toLowerCase().includes(q) ||
        String(f.agreement_ref || '').toLowerCase().includes(q) ||
        String(f.product_subtype || '').toLowerCase().includes(q) ||
        String(f.product_family || '').toLowerCase().includes(q)
      );
    });
  }, [facilities, familyFilter, facilitySearch]);

  // Auto-select valid facility in Credit Lines
  useEffect(() => {
    if (filteredFacilities.length === 0) {
      setSelectedFacilityId(null);
      return;
    }
    if (!selectedFacilityId || !filteredFacilities.some((f) => f.id === selectedFacilityId)) {
      setSelectedFacilityId(filteredFacilities[0].id);
    }
  }, [filteredFacilities, selectedFacilityId]);

  const selectedFacility = useMemo(() => {
    if (!selectedFacilityId) return null;
    return filteredFacilities.find((f) => f.id === selectedFacilityId) || null;
  }, [filteredFacilities, selectedFacilityId]);

  const selectedFacilityDrawdowns = useMemo(() => {
    if (!selectedFacility) return [];
    return drawdowns.filter((d) => d.facility_id === selectedFacility.id);
  }, [drawdowns, selectedFacility]);

  const selectedFacilityReceipts = useMemo(() => {
    if (!selectedFacility) return [];
    return receipts.filter((r) => r.facility_id === selectedFacility.id).slice(0, 5);
  }, [receipts, selectedFacility]);

  // Origination & Policy v1.0 Live Sizing (sme:apply)
  const originationMetrics = useMemo(() => {
    const inReview = applications.filter((a) =>
      ['DRAFT', 'SUBMITTED', 'UNDERWRITING', 'CONDITIONALLY_APPROVED'].includes(a.status)
    );
    const approved = applications.filter((a) => ['APPROVED', 'DISBURSED'].includes(a.status));
    const collateralTotalCents = assets.reduce(
      (sum, a) => sum + Number(a.valuation_cents || 0),
      0
    );
    return {
      inReviewCount: inReview.length,
      requestedPipelineCents: inReview.reduce(
        (sum, a) => sum + Number(a.requested_amount_cents || 0),
        0
      ),
      approvedCount: approved.length,
      approvedVolumeCents: approved.reduce(
        (sum, a) => sum + Number(a.requested_amount_cents || 0),
        0
      ),
      collateralCount: assets.length,
      collateralTotalCents,
    };
  }, [applications, assets]);

  const filteredApplications = useMemo(() => {
    return applications.filter((a) => {
      if (
        appFilter === 'IN_REVIEW' &&
        !['DRAFT', 'SUBMITTED', 'UNDERWRITING', 'CONDITIONALLY_APPROVED'].includes(a.status)
      ) {
        return false;
      }
      if (appFilter === 'APPROVED' && !['APPROVED', 'DISBURSED'].includes(a.status)) {
        return false;
      }
      if (appFilter === 'DECLINED' && a.status !== 'DECLINED') {
        return false;
      }
      return true;
    });
  }, [applications, appFilter]);

  const policyPreview = useMemo(() => {
    const mrrKes = Math.max(0, Number(appForm.mrrKes || 0));
    const arrKes = mrrKes * 12;
    const drrKes = Math.round(mrrKes / 30.4);
    const arrCap70 = Math.round(arrKes * 0.7);
    const reqKes = Math.max(0, Number(appForm.requestedAmountKes || 0));
    const revKes = Number(appForm.monthlyRevenueKes || 0);
    const expKes = Number(appForm.monthlyExpenseKes || 0);
    const netMarginKes = revKes - expKes;
    const scoreable =
      appForm.productFamily === 'WORKING_CAPITAL' ||
      appForm.productFamily === 'DIGITAL_INFRASTRUCTURE';

    let affordabilityStatus: 'FULLY_SECURED' | 'REVIEW_70PCT_ARR_CAP' | 'FAIL' | 'PASS' = 'PASS';
    if (!scoreable) {
      affordabilityStatus = 'FULLY_SECURED';
    } else if (arrKes > 0 && reqKes > arrCap70) {
      affordabilityStatus = 'REVIEW_70PCT_ARR_CAP';
    } else if (netMarginKes < 0) {
      affordabilityStatus = 'FAIL';
    }

    const capRatioPct =
      arrCap70 > 0 ? Math.round((reqKes / arrCap70) * 100) : 0;

    return {
      arrKes,
      drrKes,
      arrCap70,
      netMarginKes,
      scoreable,
      affordabilityStatus,
      capRatioPct,
    };
  }, [appForm]);

  const handleSelectProductFamily = (family: ProductFamilyKey) => {
    const meta = PRODUCT_META[family];
    const line=family==='PAYROLL_FINANCING'?facilities.find(f=>f.product_family===family&&f.status==='ACTIVE'&&f.payroll_kind!=='LOAN'):null;
    setPayrollLimit(line?.id||'');
    setAppForm((prev) => ({
      ...prev,
      productFamily: family,
      requestedAmountKes:family==='PAYROLL_FINANCING'?String(ceiling(data?.confirmedPayrollCents,line?.fee_bps??data?.payrollFeeBps,line?.available_limit_cents)/100):'',
      productSubtype: meta.defaultSubtype,
      structure: meta.defaultStructure,
      tenorDays: family==='PAYROLL_FINANCING'?30:meta.defaultTenor,
      tenorMonths: undefined,
      repaymentDay: undefined,
    }));
  };

  useEffect(()=>{
    if(activeNav==='sme:apply'&&sessionStorage.getItem('mkash:wc')==='1'){
      sessionStorage.removeItem('mkash:wc');
      handleSelectProductFamily('WORKING_CAPITAL');
    }
  },[activeNav]);

  const handlePrefillCollateral = () => {
    if (assets.length === 0) return;
    const summary = assets
      .slice(0, 3)
      .map(
        (a) =>
          `${a.title} (${a.asset_category.replace(/_/g, ' ')}, ${formatKes(a.valuation_cents)})`
      )
      .join('; ');
    setAppForm((prev) => ({
      ...prev,
      collateralSummary:
        assets.length > 3 ? `${summary}; +${assets.length - 3} more asset(s)` : summary,
    }));
  };

  const handleSubmitApplication = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canApply || submittingApp) return;
    if (!(Number(appForm.requestedAmountKes) > 0)) {
      onError('Requested amount must be greater than KES 0.');
      return;
    }
    if (!appForm.purpose.trim()) {
      onError('Enter the financing purpose before submitting.');
      return;
    }
    setSubmittingApp(true);
    try {
      const res = await apiFetch<{ application: any }>('/credit/applications', {
        method: 'POST',
        body: JSON.stringify({
          productFamily: appForm.productFamily,
          productSubtype: appForm.productSubtype,
          ...(appForm.productFamily==='PAYROLL_FINANCING'?{payrollPurpose:payrollLimit?'LOAN':'LIMIT',payrollLimitId:payrollLimit||undefined}:{}),
          structure: appForm.structure,
          requestedAmountKes: appForm.requestedAmountKes === '' ? undefined : Number(appForm.requestedAmountKes),
          tenorDays: appForm.tenorDays,
          tenorMonths: appForm.tenorMonths,
          repaymentDay: appForm.repaymentDay,
          purpose: appForm.purpose.trim(),
          drrKes: policyPreview.drrKes,
          mrrKes: appForm.mrrKes === '' ? undefined : Number(appForm.mrrKes),
          arrKes: policyPreview.arrKes,
          monthlyRevenueKes: appForm.monthlyRevenueKes === '' ? undefined : Number(appForm.monthlyRevenueKes),
          monthlyExpenseKes: appForm.monthlyExpenseKes === '' ? undefined : Number(appForm.monthlyExpenseKes),
          collateralSummary: appForm.collateralSummary.trim() || undefined,
          technicalNotes: appForm.technicalNotes.trim() || undefined,
        }),
      });
      onNotify(
        `Application ${res.application.application_no} submitted (${res.application.affordability_status}) for Credit Underwriting.`
      );
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Financing application failed');
    } finally {
      setSubmittingApp(false);
    }
  };

  const handleExportFacilitiesCsv = () => {
    downloadCsv(
      `credit-facilities-${sme?.registration_number || 'sme'}.csv`,
      [
        'Facility No',
        'Product Family',
        'Subtype',
        'Structure',
        'Status',
        'Approved Limit (KES)',
        'Disbursed Principal (KES)',
        'Outstanding Principal (KES)',
        'Accrued Interest/Fees (KES)',
        'Available Headroom (KES)',
        'Days Past Due',
        'Next Due / Maturity',
        'Repayment Mode',
        'Agreement Ref',
      ],
      filteredFacilities.map((f) => [
        f.facility_no,
        f.product_family,
        f.product_subtype || '',
        f.structure,
        f.status,
        (Number(f.approved_limit_cents || 0) / 100).toFixed(2),
        (Number(f.disbursed_principal_cents || 0) / 100).toFixed(2),
        (Number(f.outstanding_principal_cents || 0) / 100).toFixed(2),
        (Number(f.accrued_interest_fees_cents || 0) / 100).toFixed(2),
        (
          drawdownHeadroom(f) /
          100
        ).toFixed(2),
        f.days_past_due || 0,
        f.next_due_date || f.maturity_date || '',
        f.repayment_mode,
        f.agreement_ref || '',
      ])
    );
  };

  const handleExportApplicationsCsv = () => {
    downloadCsv(
      `credit-applications-${sme?.registration_number || 'sme'}.csv`,
      [
        'Application No',
        'Product Family',
        'Subtype',
        'Structure',
        'Requested (KES)',
        'Tenor (Days)',
        'Status',
        'Risk Score',
        'Risk Grade',
        'Affordability',
        'Purpose',
        'Created At',
      ],
      filteredApplications.map((a) => [
        a.application_no,
        a.product_family,
        a.product_subtype || '',
        a.structure,
        (Number(a.requested_amount_cents || 0) / 100).toFixed(2),
        tenorLabel(a.tenor_days, a.tenor_months),
        a.status,
        a.risk_score ?? '',
        a.risk_grade ?? '',
        a.affordability_status ?? '',
        a.purpose,
        formatDateShort(a.created_at),
      ])
    );
  };

  const isCreditLinesView = activeNav === 'sme:facilities';
  const currentMeta = PRODUCT_META[appForm.productFamily];

  return (
    <div className="space-y-6">
      {isCreditLinesView ? (
        <>
          {/* 1A. CREDIT LINES HERO BANNER */}
          <div className="pay-section">
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-blue-100">
                    <Landmark className="h-3.5 w-3.5 text-amber-300" />
                    Credit Lines &amp; Drawdown Maturity Dossier
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold text-blue-100">
                    KYB: {sme?.kyb_status || 'UNKNOWN'}
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300/30 bg-emerald-400/20 px-3 py-1 text-[11px] font-bold text-emerald-200">
                    {portfolioMetrics.activeCount} Active Credit Line
                    {portfolioMetrics.activeCount === 1 ? '' : 's'}
                  </span>
                </div>
                <h1 className="font-display font-bold">Credit lines</h1>
                <p className="pay-subtitle">Select a facility to view its statement, pricing and repayment dates.</p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {onNavigate && (
                  <>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:apply')}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-bold text-[#162E6E] shadow-sm transition hover:bg-blue-50"
                    >
                      <Plus className="h-3.5 w-3.5" /> Apply for New Credit
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:repayments', selectedFacility?.id)}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                    >
                      <Wallet className="h-3.5 w-3.5" /> Make a Repayment
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={handleExportFacilitiesCsv}
                  disabled={filteredFacilities.length === 0}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20 disabled:opacity-50"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" /> Export Facilities CSV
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

          {/* 1B. PORTFOLIO KPI STRIP */}
          <div className="pay-metrics">
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#4A5878]">
                <span>Total Approved Limits</span>
                <CreditCard className="h-4 w-4 text-[#0B3FA8]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#162E6E]">
                {formatKes(portfolioMetrics.totalApprovedCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">
                Across {facilities.length} facility line{facilities.length === 1 ? '' : 's'} (
                {portfolioMetrics.activeCount} active)
              </div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#4A5878]">
                <span>Outstanding &amp; Accrued</span>
                <TrendingUp className="h-4 w-4 text-[#0149C5]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#162E6E]">
                {formatKes(
                  portfolioMetrics.totalOutstandingCents + portfolioMetrics.totalAccruedCents
                )}
              </div>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#DCE4F2]">
                <div
                  className={`h-full rounded-full ${
                    portfolioMetrics.utilizationPct >= 85 ? 'bg-[#F59E0B]' : 'bg-[#0B3FA8]'
                  }`}
                  style={{ width: `${portfolioMetrics.utilizationPct}%` }}
                />
              </div>
              <div className="mt-1 text-[11px] tabular-nums text-[#4A5878]">
                {portfolioMetrics.utilizationPct}% principal utilization &bull; Accrued:{' '}
                {formatKes(portfolioMetrics.totalAccruedCents)}
              </div>
            </div>

            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-800">
                <span>Available Credit Headroom</span>
                <ShieldCheck className="h-4 w-4 text-emerald-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-emerald-700">
                {formatKes(portfolioMetrics.totalHeadroomCents)}
              </div>
              <div className="mt-1 text-[11px] text-emerald-800/90">
                Undrawn revolving &amp; term capacity
              </div>
            </div>

            <div
              className={`rounded-2xl border p-4 shadow-sm ${
                portfolioMetrics.maxDpd > 0
                  ? 'border-rose-200 bg-rose-50/50'
                  : 'border-[#DCE4F2] bg-white'
              }`}
            >
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#4A5878]">
                <span>Next Maturity &amp; PAR</span>
                <CalendarClock className="h-4 w-4 text-[#0B3FA8]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#162E6E]">
                {portfolioMetrics.nextMaturityDate || 'No Open Cycle'}
              </div>
              <div className="mt-1 flex items-center gap-2 text-[11px]">
                <Badge tone={portfolioMetrics.maxDpd > 0 ? 'red' : 'green'}>
                  {portfolioMetrics.maxDpd > 0
                    ? `${portfolioMetrics.maxDpd} DPD`
                    : 'Current (0 DPD)'}
                </Badge>
                <span className="text-[#4A5878]">
                  {portfolioMetrics.openDrawdownsCount} active drawdown
                  {portfolioMetrics.openDrawdownsCount === 1 ? '' : 's'}
                </span>
              </div>
            </div>
          </div>

          {/* 1C. SPLIT-PANE MASTER-DETAIL WORKSPACE */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Left Pane: Filterable Credit Line Cards */}
            <div className="space-y-3 lg:col-span-5">
              <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-sm">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#4A5878]" />
                  <input
                    type="text"
                    value={facilitySearch}
                    onChange={(e) => setFacilitySearch(e.target.value)}
                    placeholder="Search facility no, agreement ref or subtype..."
                    className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] py-2 pl-9 pr-3 text-xs text-[#162E6E] placeholder:text-[#4A5878]/70 focus:border-[#0B3FA8] focus:bg-white focus:outline-none"
                  />
                </div>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {(
                    [
                      ['ALL', 'All'],
                      ['PAYROLL_FINANCING', 'Payroll Financing'],
                      ['WORKING_CAPITAL', 'Working Capital'],
                      ['DIGITAL_INFRASTRUCTURE', 'Digital Infra'],
                    ] as [FamilyFilter, string][]
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setFamilyFilter(key)}
                      className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold transition ${
                        familyFilter === key
                          ? 'bg-[#162E6E] text-white'
                          : 'border border-[#DCE4F2] bg-white text-[#4A5878] hover:bg-[#EEF3FD]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {filteredFacilities.length === 0 ? (
                <div className="rounded-2xl border border-[#DCE4F2] bg-white p-8 text-center text-xs text-[#4A5878]">
                  No credit facilities match your filter.
                </div>
              ) : (
                <div className="space-y-3">
                  {filteredFacilities.map((f) => {
                    const isSelected = f.id === selectedFacilityId;
                    const approved = Number(f.approved_limit_cents || 0);
                    const outstanding = Number(f.outstanding_principal_cents || 0);
                    const headroom = drawdownHeadroom(f);
                    const utilPct =
                      approved > 0 ? Math.min(100, Math.round((outstanding / approved) * 100)) : 0;

                    return (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setSelectedFacilityId(f.id)}
                        className={`w-full rounded-2xl border p-4 text-left transition ${
                          isSelected
                            ? 'border-[#0B3FA8] bg-[#EEF3FD]/60 ring-2 ring-[#0B3FA8]/15'
                            : 'border-[#DCE4F2] bg-white hover:border-[#0B3FA8]/40'
                        }`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div>
                            <div className="font-mono-num text-sm font-extrabold text-[#162E6E]">
                              {f.facility_no} {(f as any).account_no&&' · Loan account '+(f as any).account_no}
                            </div>
                            <div className="mt-0.5 text-[11px] text-[#4A5878]">
                              <strong>{productLabel(f.product_family)}</strong> &bull; {f.structure}
                              {f.product_subtype ? ` • ${f.product_subtype.replace(/_/g, ' ')}` : ''}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5">
                            {Number(f.days_past_due || 0) > 0 && (
                              <Badge tone="red">{f.days_past_due} DPD</Badge>
                            )}
                            <Badge>{f.status}</Badge>
                          </div>
                        </div>

                        <div className="mt-3">
                          <div className="flex items-center justify-between text-[11px] text-[#4A5878]">
                            <span>Utilization</span>
                            <span className="font-bold tabular-nums text-[#162E6E]">
                              {utilPct}%
                            </span>
                          </div>
                          <div className="mt-1 h-2 w-full overflow-hidden rounded-full bg-[#DCE4F2]">
                            <div
                              className={`h-full rounded-full ${
                                utilPct >= 85
                                  ? 'bg-[#F59E0B]'
                                  : utilPct >= 60
                                  ? 'bg-amber-500'
                                  : 'bg-[#0B3FA8]'
                              }`}
                              style={{ width: `${utilPct}%` }}
                            />
                          </div>
                        </div>

                        <div className="mt-3 grid grid-cols-3 gap-2 rounded-xl bg-[#F7F9FE] p-2.5 text-[11px]">
                          <div>
                            <div className="text-[#4A5878]">Limit</div>
                            <div className="font-bold tabular-nums text-[#162E6E]">
                              {formatKes(approved)}
                            </div>
                          </div>
                          <div>
                            <div className="text-[#4A5878]">Outstanding</div>
                            <div className="font-bold tabular-nums text-[#0149C5]">
                              {formatKes(outstanding)}
                            </div>
                          </div>
                          <div>
                            <div className="text-[#4A5878]">Headroom</div>
                            <div className="font-bold tabular-nums text-emerald-700">
                              {formatKes(headroom)}
                            </div>
                          </div>
                        </div>

                        <div className="mt-2 flex items-center justify-between text-[10px] text-[#4A5878]">
                          <span>Due: {f.next_due_date || f.maturity_date || 'Revolving'}</span>
                          <span>Agreement: {f.agreement_ref || '—'}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Right Sticky Pane: Facility Terms, Drawdowns & Receipts Dossier */}
            <div className="lg:col-span-7">
              <div className="sticky top-4 rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-sm">
                {!selectedFacility ? (
                  <div className="py-12 text-center text-xs text-[#4A5878]">
                    Select a credit facility to inspect contractual pricing, drawdowns, and recent
                    receipts.
                  </div>
                ) : (
                  <div className="space-y-5">
                    <StatementButton id={selectedFacility.id} account={(selectedFacility as any).account_no}/>
                    {/* Dossier Header */}
                    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#DCE4F2] pb-4">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="font-mono-num text-lg font-extrabold text-[#162E6E]">
                            {selectedFacility.facility_no}
                          </h2>
                          <Badge>{selectedFacility.status}</Badge>
                          <Badge tone="purple">{selectedFacility.structure}</Badge>
                        </div>
                        <p className="mt-1 text-xs text-[#4A5878]">
                          <strong>{productLabel(selectedFacility.product_family)}</strong>
                          {selectedFacility.product_subtype
                            ? ` (${selectedFacility.product_subtype.replace(/_/g, ' ')})`
                            : ''}{' '}
                          {selectedFacility.application_id && <span> · Application: {applications.find(a => a.id === selectedFacility.application_id)?.application_no || selectedFacility.application_id} </span>}
                          &bull; Agreement: <code>{selectedFacility.agreement_ref || '—'}</code>
                        </p>
                      </div>

                      {onNavigate && (
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => onNavigate('sme:assets')}
                            className="inline-flex items-center gap-1 rounded-lg border border-[#DCE4F2] bg-[#F7F9FE] px-2.5 py-1.5 text-xs font-semibold text-[#162E6E] hover:bg-[#EEF3FD]"
                          >
                            View Collateral <ArrowRight className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onNavigate('sme:repayments', selectedFacility?.id)}
                            className="inline-flex items-center gap-1 rounded-lg bg-[#162E6E] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#032695]"
                          >
                            Make Payment <ArrowRight className="h-3 w-3" />
                          </button>
                        </div>
                      )}
                    </div>

                    {/* Pricing & Governance Grid */}
                    <div>
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] font-bold uppercase tracking-wider text-[#4A5878]">
                          Contractual Pricing &amp; Mandate Governance
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10px] font-bold ${
                            selectedFacility.auto_debit_allowed
                              ? 'border-amber-200 bg-amber-50 text-amber-800'
                              : 'border-emerald-200 bg-emerald-50 text-[#14692F]'
                          }`}
                        >
                          <Lock className="h-3 w-3" />
                          {selectedFacility.auto_debit_allowed
                            ? 'Auto-Debit Authorized'
                            : 'Manual Remittance Only (No Auto-Debit)'}
                        </span>
                      </div>

                      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 text-xs">
                        <div className="rounded-xl bg-[#F7F9FE] p-3">
                          <div className="text-[10px] font-semibold uppercase text-[#4A5878]">
                            Interest Rate
                          </div>
                          <div className="mt-1 font-bold text-[#162E6E]">
                            {formatBpsPct((selectedFacility as any).batch_rate_bps ?? selectedFacility.interest_rate_bps)} /{' '}
                            {selectedFacility.interest_period || 'MONTHLY'}
                          </div>
                        </div>
                        <div className="rounded-xl bg-[#F7F9FE] p-3">
                          <div className="text-[10px] font-semibold uppercase text-[#4A5878]">
                            Access / Maint. Fees
                          </div>
                          <div className="mt-1 font-bold text-[#162E6E]">
                            {formatBpsPct(selectedFacility.access_fee_bps)} /{' '}
                            {formatBpsPct(selectedFacility.maintenance_fee_bps)}
                          </div>
                        </div>
                        <div className="rounded-xl bg-[#F7F9FE] p-3">
                          <div className="text-[10px] font-semibold uppercase text-[#4A5878]">
                            Repayment Mode
                          </div>
                          <div className="mt-1 font-bold text-[#162E6E]">
                            {selectedFacility.repayment_mode}
                          </div>
                        </div>
                        <div className="rounded-xl bg-[#F7F9FE] p-3">
                          <div className="text-[10px] font-semibold uppercase text-[#4A5878]">
                            Cumulative Disbursed
                          </div>
                          <div className="mt-1 font-bold tabular-nums text-[#162E6E]">
                            {formatKes(selectedFacility.disbursed_principal_cents)}
                          </div>
                        </div>
                        <div className="rounded-xl bg-[#F7F9FE] p-3">
                          <div className="text-[10px] font-semibold uppercase text-[#4A5878]">
                            Accrued Interest &amp; Fees
                          </div>
                          <div className="mt-1 font-bold tabular-nums text-[#0149C5]">
                            {formatKes(selectedFacility.accrued_interest_fees_cents)}
                          </div>
                        </div>
                        <div className="rounded-xl bg-[#F7F9FE] p-3">
                          <div className="text-[10px] font-semibold uppercase text-[#4A5878]">
                            Next Due / Maturity
                          </div>
                          <div className="mt-1 font-bold tabular-nums text-[#162E6E]">
                            {selectedFacility.next_due_date ||
                              selectedFacility.maturity_date ||
                              'Open Revolving'}
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Active Drawdowns & 3-Constraint Maturity Schedule */}
                    <div className="border-t border-[#DCE4F2] pt-4">
                      <div className="mb-2 flex items-center justify-between">
                        <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[#162E6E]">
                          <Layers className="h-3.5 w-3.5 text-[#0B3FA8]" />
                          Drawdowns &amp; 3-Constraint Maturity Schedule
                        </h3>
                        <span className="text-[11px] text-[#4A5878]">
                          {selectedFacilityDrawdowns.length} drawdown
                          {selectedFacilityDrawdowns.length === 1 ? '' : 's'}
                        </span>
                      </div>

                      {selectedFacilityDrawdowns.length === 0 ? (
                        <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 text-center text-xs text-[#4A5878]">
                          No individual tranche drawdowns recorded for this facility yet.
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          {selectedFacilityDrawdowns.map((d) => {
                            const has3Constraints =
                              d.maturity_30d_date ||
                              d.maturity_24th_date ||
                              d.maturity_next_payroll_date;
                            return (
                              <div
                                key={d.id}
                                className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3 text-xs"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex items-center gap-2">
                                    <span className="font-mono-num font-bold text-[#162E6E]">
                                      {d.drawdown_no}
                                    </span>
                                    <Badge>{d.status}</Badge>
                                    {d.controlling_constraint && (
                                      <Badge tone="purple">
                                        Gate: {d.controlling_constraint}
                                      </Badge>
                                    )}
                                  </div>
                                  <span className="text-[11px] font-semibold text-[#162E6E]">
                                    Due: <strong>{d.effective_due_date}</strong>
                                  </span>
                                </div>

                                <div className="mt-2 grid grid-cols-3 gap-2 text-[11px]">
                                  <div>
                                    Disbursed:{' '}
                                    <strong className="tabular-nums text-[#162E6E]">
                                      {formatKes(d.principal_cents)}
                                    </strong>
                                  </div>
                                  <div>
                                    Outstanding:{' '}
                                    <strong className="tabular-nums text-[#0149C5]">
                                      {formatKes(d.outstanding_cents)}
                                    </strong>
                                  </div>
                                  <div>
                                    Date: <strong className="tabular-nums">{d.disbursement_date}</strong>
                                  </div>
                                </div>

                                {has3Constraints && (
                                  <div className="mt-2 grid grid-cols-3 gap-2 rounded-lg border border-[#DCE4F2] bg-white p-2 text-[10px]">
                                    <div
                                      className={
                                        d.effective_due_date === d.maturity_30d_date
                                          ? 'font-bold text-[#162E6E]'
                                          : 'text-[#4A5878]'
                                      }
                                    >
                                      30-Day Cap: {d.maturity_30d_date || '—'}
                                    </div>
                                    <div
                                      className={
                                        d.effective_due_date === d.maturity_24th_date
                                          ? 'font-bold text-[#162E6E]'
                                          : 'text-[#4A5878]'
                                      }
                                    >
                                      24th Next Month: {d.maturity_24th_date || '—'}
                                    </div>
                                    <div
                                      className={
                                        d.effective_due_date === d.maturity_next_payroll_date
                                          ? 'font-bold text-[#162E6E]'
                                          : 'text-[#4A5878]'
                                      }
                                    >
                                      Day Pre-Payroll: {d.maturity_next_payroll_date || '—'}
                                    </div>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {/* Recent Facility Receipts Mini-Log */}
                    <div className="border-t border-[#DCE4F2] pt-4">
                      <div className="mb-2 flex items-center justify-between">
                        <h3 className="text-xs font-bold uppercase tracking-wider text-[#162E6E]">
                          Recent Facility Receipts
                        </h3>
                        {onNavigate && (
                          <button
                            type="button"
                            onClick={() => onNavigate('sme:receipts', selectedFacility.id)}
                            className="text-[11px] font-semibold text-[#0B3FA8] hover:underline"
                          >
                            View All Receipts &rarr;
                          </button>
                        )}
                      </div>

                      {selectedFacilityReceipts.length === 0 ? (
                        <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3 text-center text-[11px] text-[#4A5878]">
                          No repayments recorded against {selectedFacility.facility_no} yet.
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {selectedFacilityReceipts.map((r) => (
                            <div
                              key={r.id}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 text-xs"
                            >
                              <div>
                                <span className="font-mono-num font-bold text-[#162E6E]">
                                  {r.receipt_no}
                                </span>{' '}
                                &bull; {r.channel} ({r.external_ref})
                                <div className="text-[10px] text-[#4A5878]">
                                  Value date: {r.value_date}
                                </div>
                              </div>
                              <div className="flex items-center gap-2">
                                <span className="font-bold tabular-nums text-[#162E6E]">
                                  {formatKes(r.amount_cents)}
                                </span>
                                <Badge>{r.clearing_status}</Badge>
                              </div>
                            </div>
                          ))}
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
          {/* 2A. APPLY CREDIT HERO BANNER */}
          <div className="pay-section">
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2">
                <div className="inline-flex items-center gap-2 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-emerald-100">
                  <Sparkles className="h-3.5 w-3.5 text-emerald-300" />
                  Guided Credit Origination &amp; Policy v1.0 Sizing
                </div>
                <h1 className="font-display font-bold">Apply for credit</h1>
                <p className="pay-subtitle">Choose a product, review eligibility and track the application.</p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {onNavigate && (
                  <>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:facilities')}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-bold text-[#14692F] shadow-sm transition hover:bg-emerald-50"
                    >
                      View Active Credit Lines <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:assets')}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                    >
                      <Server className="h-3.5 w-3.5" /> View Pledged Collateral
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={handleExportApplicationsCsv}
                  disabled={filteredApplications.length === 0}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20 disabled:opacity-50"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" /> Export Applications CSV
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

          {/* 2B. ORIGINATION KPI STRIP */}
          <div className="pay-metrics">
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#4A5878]">
                <span>In-Review Applications</span>
                <Building2 className="h-4 w-4 text-[#14692F]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#162E6E]">
                {originationMetrics.inReviewCount}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">
                Submitted, Underwriting or Conditional
              </div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#4A5878]">
                <span>Requested Pipeline</span>
                <Wallet className="h-4 w-4 text-[#14692F]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#162E6E]">
                {formatKes(originationMetrics.requestedPipelineCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">
                Active underwriting queue value
              </div>
            </div>

            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-800">
                <span>Approved &amp; Disbursed</span>
                <BadgeCheck className="h-4 w-4 text-emerald-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-emerald-700">
                {formatKes(originationMetrics.approvedVolumeCents)}
              </div>
              <div className="mt-1 text-[11px] text-emerald-800/90">
                {originationMetrics.approvedCount} approved deal
                {originationMetrics.approvedCount === 1 ? '' : 's'}
              </div>
            </div>

            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-800">
                <span>Pledged Collateral Base</span>
                <Server className="h-4 w-4 text-[#14692F]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#14692F]">
                {formatKes(originationMetrics.collateralTotalCents)}
              </div>
              <div className="mt-1 text-[11px] text-emerald-800/90">
                {originationMetrics.collateralCount} registered collateral asset
                {originationMetrics.collateralCount === 1 ? '' : 's'}
              </div>
            </div>
          </div>

          {/* 2C. TWO-COLUMN ORIGINATION WORKBENCH */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Left Pane: Guided Application Composer */}
            <form
              onSubmit={handleSubmitApplication}
              className="rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-sm space-y-5 lg:col-span-7"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-base font-extrabold text-[#162E6E]">
                    Guided Financing Application Composer
                  </h2>
                  <p className="text-xs text-[#4A5878]">
                    Applicant: <strong>{user.fullName}</strong> ({user.role})
                  </p>
                </div>
                <Badge tone="teal">{policyPreview.affordabilityStatus}</Badge>
              </div>

              {/* Interactive Product Family Selector Cards */}
              <div>
                <div className="mb-2 text-xs font-bold text-[#162E6E]">
                  1. Select Financing Product
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  {(Object.keys(PRODUCT_META) as ProductFamilyKey[]).map((key) => {
                    const meta = PRODUCT_META[key];
                    const active = appForm.productFamily === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => handleSelectProductFamily(key)}
                        className={`rounded-xl border p-3 text-left transition ${
                          active
                            ? 'border-[#14692F] bg-emerald-50/60 ring-2 ring-[#14692F]/15'
                            : 'border-[#DCE4F2] bg-[#F7F9FE] hover:border-[#14692F]/40'
                        }`}
                      >
                        <div className="font-display text-xs font-extrabold text-[#162E6E]">
                          {meta.shortLabel}
                        </div>
                        <p className="mt-1 text-[10px] leading-relaxed text-[#4A5878]">
                          {meta.tagline}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>

              {appForm.productFamily==='PAYROLL_FINANCING' && <label className="block text-xs font-bold text-[#162E6E]">Payroll request type
                <select className="mt-1 w-full min-w-0 rounded-xl border px-3 py-2" value={payrollLimit} onChange={e=>{
                  const value=e.target.value;
                  const limit=facilities.find(f=>f.id===value);
                  setPayrollLimit(value);
                  setAppForm(prev=>({...prev,requestedAmountKes:String(ceiling(data.confirmedPayrollCents,limit?.fee_bps??data.payrollFeeBps,limit?.available_limit_cents)/100),tenorDays:30}));
                }}>
                  <option value="">Payroll limit only</option>
                  {facilities.filter(f=>f.product_family==='PAYROLL_FINANCING'&&f.payroll_kind!=='LOAN'&&f.status==='ACTIVE').map(f=>
                    <option key={f.id} value={f.id}>Loan against {f.facility_no}</option>)}
                </select>
                {payrollLimit&&<span className="mt-1 block font-normal">Confirmed net payroll: {formatKes(data.confirmedPayrollCents||0)}. You can request less.</span>}
              </label>}
              {/* Subtype, Structure & Tenor Controls */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-xs font-bold text-[#162E6E]">
                    Product Subtype
                  </label>
                  <select
                    aria-label="Product Subtype"
                    value={appForm.productSubtype}
                    onChange={(e) =>
                      setAppForm((prev) => ({ ...prev, productSubtype: e.target.value }))
                    }
                    className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 text-xs font-semibold text-[#162E6E] focus:border-[#14692F] focus:bg-white focus:outline-none"
                  >
                    {currentMeta.subtypes.map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-xs font-bold text-[#162E6E]">Structure</label>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(['TERM', 'REVOLVING'] as const).map((st) => (
                      <button
                        key={st}
                        type="button"
                        onClick={() => setAppForm((prev) => ({ ...prev, structure: st }))}
                        className={`rounded-xl border py-2 text-xs font-bold transition ${
                          appForm.structure === st
                            ? 'border-[#14692F] bg-[#14692F] text-white'
                            : 'border-[#DCE4F2] bg-white text-[#4A5878] hover:bg-emerald-50'
                        }`}
                      >
                        {st}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="mb-1 block text-xs font-bold text-[#162E6E]">
                    {appForm.productFamily === 'PAYROLL_FINANCING' ? 'Tenure (days)' : 'Loan tenure'}
                  </label>
                  {appForm.productFamily !== 'PAYROLL_FINANCING' ? (
                    <TenorField instalments={appForm.structure === 'TERM'} value={appForm} onChange={(next) => setAppForm((prev) => ({ ...prev, ...next }))}
                      className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 text-xs font-bold text-[#162E6E]" />
                  ) : <><div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min={1}
                      max={3650}
                      aria-label="Tenor (Days)"
                      disabled={!!payrollLimit} value={appForm.tenorDays}
                      onChange={(e) =>
                        setAppForm((prev) => ({ ...prev, tenorDays: Number(e.target.value) || 30 }))
                      }
                      className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 text-xs font-bold tabular-nums text-[#162E6E] focus:border-[#14692F] focus:bg-white focus:outline-none"
                    />
                  </div>
                  <div className="mt-1.5 flex gap-1">
                    {(payrollLimit?[30]:[30, 90, 180, 360]).map((d) => (
                      <button
                        key={d}
                        type="button"
                        onClick={() => setAppForm((prev) => ({ ...prev, tenorDays: d }))}
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                          appForm.tenorDays === d
                            ? 'bg-[#14692F] text-white'
                            : 'bg-[#F7F9FE] text-[#4A5878] hover:bg-emerald-50'
                        }`}
                      >
                        {d}d
                      </button>
                    ))}
                  </div></>}
                </div>
              </div>

              {payrollLimit&&<PayrollQuote amount={Number(appForm.requestedAmountKes)} net={data.confirmedPayrollCents} line={facilities.find(f=>f.id===payrollLimit)} choose={n=>setAppForm(prev=>({...prev,requestedAmountKes:String(n)}))}/>}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-bold text-[#162E6E]">
                    Requested Limit / Principal (KES)
                  </label>
                  <input
                    type="number"
                    min={0.01}
                    step={0.01}
                    required
                    max={appForm.productFamily==='PAYROLL_FINANCING'?ceiling(data.confirmedPayrollCents,facilities.find(f=>f.id===payrollLimit)?.fee_bps??data.payrollFeeBps,facilities.find(f=>f.id===payrollLimit)?.available_limit_cents)/100:undefined}
                    aria-label="Requested Limit / Principal (KES)"
                    value={appForm.requestedAmountKes}
                    onChange={(e) =>
                      setAppForm((prev) => ({
                        ...prev,
                        requestedAmountKes: e.target.value,
                      }))
                    }
                    className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 text-xs font-bold tabular-nums text-[#162E6E] focus:border-[#14692F] focus:bg-white focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-bold text-[#162E6E]">
                    Monthly Recurring Revenue — MRR (KES)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={0.01}
                    aria-label="Monthly Recurring Revenue (KES)"
                    value={appForm.mrrKes}
                    onChange={(e) =>
                      setAppForm((prev) => ({ ...prev, mrrKes: e.target.value }))
                    }
                    className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 text-xs font-bold tabular-nums text-[#162E6E] focus:border-[#14692F] focus:bg-white focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-bold text-[#162E6E]">
                    Monthly Gross Revenue (KES)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={0.01}
                    aria-label="Monthly Revenue (KES)"
                    value={appForm.monthlyRevenueKes}
                    onChange={(e) =>
                      setAppForm((prev) => ({
                        ...prev,
                        monthlyRevenueKes: e.target.value,
                      }))
                    }
                    className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 text-xs font-bold tabular-nums text-[#162E6E] focus:border-[#14692F] focus:bg-white focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-bold text-[#162E6E]">
                    Monthly Operating Expenses (KES)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={0.01}
                    aria-label="Monthly Operating Expenses (KES)"
                    value={appForm.monthlyExpenseKes}
                    onChange={(e) =>
                      setAppForm((prev) => ({
                        ...prev,
                        monthlyExpenseKes: e.target.value,
                      }))
                    }
                    className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 text-xs font-bold tabular-nums text-[#162E6E] focus:border-[#14692F] focus:bg-white focus:outline-none"
                  />
                </div>
              </div>

              {/* Live Policy v1.0 Pre-Qualification & 70% ARR Sizing Guard */}
              <div className="rounded-2xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 text-xs space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-bold text-[#162E6E]">
                    <ShieldCheck className="h-4 w-4 text-[#14692F]" />
                    Live Policy v1.0 Pre-Qualification &amp; 70% ARR Sizing Guard
                  </div>
                  <Badge
                    tone={
                      policyPreview.affordabilityStatus === 'FAIL'
                        ? 'red'
                        : policyPreview.affordabilityStatus === 'REVIEW_70PCT_ARR_CAP'
                        ? 'gold'
                        : 'green'
                    }
                  >
                    {appForm.requestedAmountKes ? policyPreview.affordabilityStatus : 'Awaiting requested amount'}
                  </Badge>
                </div>

                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 text-[11px]">
                  <div className="rounded-xl bg-white p-2.5 border border-[#DCE4F2]">
                    <div className="text-[#4A5878]">Computed ARR</div>
                    <div className="font-bold tabular-nums text-[#162E6E]">
                      KES {policyPreview.arrKes.toLocaleString()}
                    </div>
                  </div>
                  <div className="rounded-xl bg-white p-2.5 border border-[#DCE4F2]">
                    <div className="text-[#4A5878]">DRR (MRR / 30.4)</div>
                    <div className="font-bold tabular-nums text-[#162E6E]">
                      KES {policyPreview.drrKes.toLocaleString()}
                    </div>
                  </div>
                  <div className="rounded-xl bg-white p-2.5 border border-[#DCE4F2]">
                    <div className="text-[#4A5878]">70% ARR Ceiling</div>
                    <div className="font-bold tabular-nums text-[#14692F]">
                      KES {policyPreview.arrCap70.toLocaleString()}
                    </div>
                  </div>
                  <div className="rounded-xl bg-white p-2.5 border border-[#DCE4F2]">
                    <div className="text-[#4A5878]">Net Monthly Margin</div>
                    <div
                      className={`font-bold tabular-nums ${
                        policyPreview.netMarginKes < 0 ? 'text-rose-700' : 'text-emerald-700'
                      }`}
                    >
                      KES {policyPreview.netMarginKes.toLocaleString()}
                    </div>
                  </div>
                </div>

                {policyPreview.scoreable && policyPreview.arrCap70 > 0 && (
                  <div>
                    <div className="flex justify-between text-[10px] text-[#4A5878]">
                      <span>Requested vs 70% ARR Sizing Ceiling</span>
                      <span className="font-bold tabular-nums text-[#162E6E]">
                        {policyPreview.capRatioPct}% of ceiling
                      </span>
                    </div>
                    <div className="mt-1 h-2 w-full overflow-hidden rounded-full bg-[#DCE4F2]">
                      <div
                        className={`h-full rounded-full ${
                          policyPreview.affordabilityStatus === 'REVIEW_70PCT_ARR_CAP'
                            ? 'bg-amber-500'
                            : 'bg-[#14692F]'
                        }`}
                        style={{ width: `${Math.min(100, policyPreview.capRatioPct)}%` }}
                      />
                    </div>
                  </div>
                )}

                {policyPreview.affordabilityStatus === 'REVIEW_70PCT_ARR_CAP' && (
                  <div className="flex items-start gap-1.5 text-[11px] text-amber-800">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      Requested limit exceeds 70% ARR ceiling; underwriters will review collateral
                      coverage.
                    </span>
                  </div>
                )}
                {policyPreview.affordabilityStatus === 'FAIL' && (
                  <div className="flex items-start gap-1.5 text-[11px] text-rose-700">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      Monthly expenses exceed gross revenue — adjust figures or explain expansion
                      drivers.
                    </span>
                  </div>
                )}
              </div>

              {/* Purpose, Collateral Summary & Technical Notes */}
              <div className="space-y-3">
                <div>
                  <label className="mb-1 block text-xs font-bold text-[#162E6E]">
                    Financing Purpose &amp; Deployment Use of Proceeds
                  </label>
                  <textarea
                    rows={2}
                    required
                    aria-label="Financing Purpose"
                    value={appForm.purpose}
                    onChange={(e) => setAppForm((prev) => ({ ...prev, purpose: e.target.value }))}
                    className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3 text-xs text-[#162E6E] focus:border-[#14692F] focus:bg-white focus:outline-none"
                  />
                </div>

                <div>
                  <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-bold text-[#162E6E]">
                      Collateral / Security Summary (Optional)
                    </label>
                    {assets.length > 0 && (
                      <button
                        type="button"
                        onClick={handlePrefillCollateral}
                        className="text-[11px] font-semibold text-[#14692F] hover:underline"
                      >
                        Prefill from {assets.length} Pledged Assets
                      </button>
                    )}
                  </div>
                  <input
                    type="text"
                    aria-label="Collateral Summary"
                    value={appForm.collateralSummary}
                    onChange={(e) =>
                      setAppForm((prev) => ({ ...prev, collateralSummary: e.target.value }))
                    }
                    placeholder="e.g. Colocation racks, optical switches, IRU lease rights..."
                    className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 text-xs text-[#162E6E] focus:border-[#14692F] focus:bg-white focus:outline-none"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-xs font-bold text-[#162E6E]">
                    Technical / Network Deployment Notes (Optional)
                  </label>
                  <input
                    type="text"
                    aria-label="Technical Notes"
                    value={appForm.technicalNotes}
                    onChange={(e) =>
                      setAppForm((prev) => ({ ...prev, technicalNotes: e.target.value }))
                    }
                    placeholder="Vendor quotes, rack capacity, expected churn / revenue uplift..."
                    className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 text-xs text-[#162E6E] focus:border-[#14692F] focus:bg-white focus:outline-none"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={submittingApp || !canApply}
                title={canApply ? undefined : 'Only the Primary Owner, a Director or the Finance Manager can apply for company credit.'}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#14692F] px-4 py-3 text-xs font-bold text-white shadow-sm transition hover:bg-[#387646] disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                {submittingApp
                  ? 'Submitting Financing Application...'
                  : 'Submit SME Financing Application'}
              </button>
            </form>

            {/* Right Sticky Pane: Application Pipeline & Decision Tracker */}
            <div className="lg:col-span-5">
              <div className="sticky top-4 rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-sm space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-base font-extrabold text-[#162E6E]">
                      Application Pipeline &amp; Decisions
                    </h2>
                    <p className="text-xs text-[#4A5878]">
                      Track underwriting scores, affordability checks, and committee outcomes.
                    </p>
                  </div>
                  <span className="rounded-full bg-[#EEF3FD] px-2.5 py-1 text-xs font-bold text-[#162E6E]">
                    {filteredApplications.length} total
                  </span>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      ['ALL', 'All'],
                      ['IN_REVIEW', 'In Review'],
                      ['APPROVED', 'Approved'],
                      ['DECLINED', 'Declined'],
                    ] as [AppFilter, string][]
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setAppFilter(key)}
                      className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold transition ${
                        appFilter === key
                          ? 'bg-[#14692F] text-white'
                          : 'border border-[#DCE4F2] bg-[#F7F9FE] text-[#4A5878] hover:bg-emerald-50'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {filteredApplications.length === 0 ? (
                  <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-8 text-center text-xs text-[#4A5878]">
                    No financing applications in this status filter.
                  </div>
                ) : (
                  <div className="space-y-3">
                    {filteredApplications.map((a) => {
                      const stageIdx = applicationStageIndex(a.status);
                      return (
                        <div
                          key={a.id}
                          className="rounded-2xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 text-xs space-y-2.5"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div>
                              <div className="font-mono-num font-extrabold text-[#162E6E]">
                                {a.application_no}
                              </div>
                              <div className="text-[11px] text-[#4A5878]">
                                <strong>{productLabel(a.product_family)}</strong> &bull;{' '}
                                {a.structure} &bull; {tenorLabel(a.tenor_days, a.tenor_months)}
                              </div>
                            </div>
                            <Badge>{a.status}</Badge>
                          </div>

                          <div className="flex flex-wrap items-baseline justify-between gap-2">
                            <span className="font-display text-base font-extrabold tabular-nums text-[#162E6E]">
                              {formatKes(a.requested_amount_cents)}
                            </span>
                            <span className="text-[10px] text-[#4A5878]">
                              Submitted {formatDateShort(a.created_at)}
                            </span>
                          </div>

                          {/* 4-Stage Stepper */}
                          {stageIdx === -1 ? (
                            <div className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] font-semibold text-rose-700">
                              Application Declined
                            </div>
                          ) : (
                            <div className="flex items-center gap-1 text-[10px] font-semibold">
                              {[
                                [1, 'Submitted'],
                                [2, 'Underwriting'],
                                [3, 'Approved'],
                                [4, 'Disbursed'],
                              ].map(([idx, lbl]) => {
                                const reached = stageIdx >= Number(idx);
                                return (
                                  <div key={String(idx)} className="flex-1">
                                    <div
                                      className={`h-1.5 rounded-full ${
                                        reached ? 'bg-[#14692F]' : 'bg-[#DCE4F2]'
                                      }`}
                                    />
                                    <div
                                      className={`mt-1 truncate ${
                                        reached ? 'text-[#14692F]' : 'text-[#4A5878]/70'
                                      }`}
                                    >
                                      {lbl}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {/* Underwriting Pills */}
                          <div className="flex flex-wrap items-center gap-1.5">
                            {a.risk_score !== null && a.risk_score !== undefined && (
                              <span className="rounded-md bg-white border border-[#DCE4F2] px-2 py-0.5 text-[10px] font-bold text-[#162E6E]">
                                Score: {a.risk_score} ({a.risk_grade || '—'})
                              </span>
                            )}
                            {a.affordability_status && (
                              <Badge
                                tone={
                                  a.affordability_status === 'FAIL'
                                    ? 'red'
                                    : a.affordability_status === 'REVIEW_70PCT_ARR_CAP'
                                    ? 'gold'
                                    : 'teal'
                                }
                              >
                                {a.affordability_status}
                              </Badge>
                            )}
                          </div>

                          <p className="text-[11px] text-[#4A5878]">{a.purpose}</p>

                          {a.decision_rationale && (
                            <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-2.5 text-[11px] text-emerald-900">
                              <div className="flex items-center gap-1 font-bold">
                                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                                Underwriting Rationale
                                {a.decided_at ? ` (${formatDateShort(a.decided_at)})` : ''}
                              </div>
                              <p className="mt-0.5">{a.decision_rationale}</p>
                            </div>
                          )}
                        </div>
                      );
                    })}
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
