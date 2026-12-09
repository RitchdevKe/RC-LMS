import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Building2,
  CalendarClock,
  CheckCircle2,
  FileCheck2,
  FileSpreadsheet,
  History,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { Modal } from '../../components/common/Modal';

interface SmeCollateralModuleProps {
  user: AuthUser;
  data: any;
  onReload: () => void;
  onNavigate?: (navId: string) => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

type LegalFilter = 'ALL' | 'PERFECTED' | 'PENDING' | 'NON_ASSIGNABLE' | 'ALERTS';
type CategoryGroupFilter = 'ALL' | 'INFRA' | 'GUARANTEES' | 'LICENCES' | 'PROPERTY';

const CATEGORY_OPTIONS: Array<{ value: string; label: string; defaultHaircut: number }> = [
  { value: 'DATA_CENTRE_RACK', label: 'Data Centre Rack & Colocation', defaultHaircut: 20 },
  { value: 'CROSS_CONNECT', label: 'Cross-Connect / Optical IRU', defaultHaircut: 25 },
  { value: 'NETWORK_EQUIPMENT', label: 'Network / Core Router Equipment', defaultHaircut: 25 },
  { value: 'REAL_PROPERTY', label: 'Real Property / Land Charge', defaultHaircut: 20 },
  { value: 'CORPORATE_GUARANTEE', label: 'Corporate Guarantee', defaultHaircut: 10 },
  { value: 'EMPLOYER_UNDERTAKING', label: 'Employer Undertaking', defaultHaircut: 0 },
  { value: 'ISP_LICENCE', label: 'CAK / ISP Licence (Memorandum Right)', defaultHaircut: 100 },
  { value: 'ASN_NUMBER', label: 'AFRINIC ASN Number (Memorandum Right)', defaultHaircut: 100 },
];

function effectiveHaircutPct(asset: any): number {
  if (asset.pledgeable_legal_status === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT') return 100;
  if (asset.haircut_pct !== null && asset.haircut_pct !== undefined) {
    return Number(asset.haircut_pct);
  }
  const found = CATEGORY_OPTIONS.find((c) => c.value === asset.asset_category);
  return found ? found.defaultHaircut : 25;
}

function effectiveFsvCents(asset: any): number {
  if (asset.pledgeable_legal_status === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT') return 0;
  const fsv = Number(asset.fsv_cents || 0);
  if (fsv > 0) return fsv;
  const val = Number(asset.valuation_cents || 0);
  if (val <= 0) return 0;
  const hc = effectiveHaircutPct(asset);
  return Math.round((val * (100 - hc)) / 100);
}

function isWithin60DaysOrPast(dateStr?: string | null): boolean {
  if (!dateStr) return false;
  const target = new Date(`${dateStr.slice(0, 10)}T00:00:00Z`).getTime();
  if (!Number.isFinite(target)) return false;
  const in60Days = Date.now() + 60 * 86400_000;
  return target <= in60Days;
}

function hasAssetAlert(asset: any): boolean {
  if (asset.status !== 'ACTIVE') return false;
  const isNonAssignable = asset.pledgeable_legal_status === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT';
  const missingInsurance =
    !isNonAssignable &&
    ['DATA_CENTRE_RACK', 'CROSS_CONNECT', 'NETWORK_EQUIPMENT', 'REAL_PROPERTY'].includes(
      asset.asset_category
    ) &&
    !asset.insurance_policy;
  const expiringInsurance = isWithin60DaysOrPast(asset.insurance_expiry_date);
  const expiringAsset = isWithin60DaysOrPast(asset.expiry_date);
  const deficientInspection = asset.inspection_status === 'DEFICIENT';
  return missingInsurance || expiringInsurance || expiringAsset || deficientInspection;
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

export const SmeCollateralModule: React.FC<SmeCollateralModuleProps> = ({
  user,
  data,
  onReload,
  onNavigate,
  onNotify,
  onError,
}) => {
  const canDeclare = !user.isPreview && !!user.access?.capabilities.canAdd;
  const canEdit = !user.isPreview && !!user.access?.capabilities.canEdit;
  const sme = data?.sme || {};
  const assets: any[] = data?.assets || [];
  const facilities: any[] = data?.facilities || [];
  const collateralEvents: any[] = data?.collateralEvents || [];

  // Vault state
  const [search, setSearch] = useState<string>('');
  const [legalFilter, setLegalFilter] = useState<LegalFilter>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<CategoryGroupFilter>('ALL');
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);

  // Inline insurance form state
  const [insurancePolicy, setInsurancePolicy] = useState<string>('');
  const [insuranceExpiryDate, setInsuranceExpiryDate] = useState<string>('');
  const [savingInsurance, setSavingInsurance] = useState<boolean>(false);

  // Declare asset modal state
  const [declareOpen, setDeclareOpen] = useState<boolean>(false);
  const [submittingDeclare, setSubmittingDeclare] = useState<boolean>(false);
  const [declareForm, setDeclareForm] = useState({
    assetCategory: 'NETWORK_EQUIPMENT',
    title: '',
    identifierOrSerial: '',
    counterpartyOrIssuer: '',
    valuationKes: '',
    facilityId: '',
    location: '',
    expiryDate: '',
    insurancePolicy: '',
    insuranceExpiryDate: '',
    notes: '',
  });

  const facilityMap = useMemo(() => {
    const map = new Map<string, any>();
    for (const f of facilities) map.set(f.id, f);
    return map;
  }, [facilities]);

  const securedFacilities = useMemo(() => facilities.filter(f => f.obligor_type === 'SME' && f.obligor_id === sme.id && ['ACTIVE', 'OVERDUE', 'RESTRUCTURED'].includes(f.status)), [facilities, sme.id]);

  const metrics = useMemo(() => {
    const activeAssets = assets.filter((a) => a.status === 'ACTIVE');
    const totalOmvCents = activeAssets.reduce((s, a) => s + Number(a.valuation_cents || 0), 0);
    const totalEligibleFsvCents = activeAssets.reduce((s, a) => s + effectiveFsvCents(a), 0);
    const weightedHaircutPct =
      totalOmvCents > 0
        ? Math.round(((totalOmvCents - totalEligibleFsvCents) / totalOmvCents) * 1000) / 10
        : 0;

    const securedFsvCents = activeAssets.filter(a => a.pledgeable_legal_status === 'PLEDGEABLE_PERFECTED' && securedFacilities.some(f => f.id === a.facility_id && f.obligor_id === a.sme_id)).reduce((sum, a) => sum + effectiveFsvCents(a), 0);
    const totalDebtCents = securedFacilities.reduce(
      (s, f) => s + Number(f.outstanding_principal_cents || 0),
      0
    );
    const coverageRatioPct =
      totalDebtCents > 0 ? Math.round((securedFsvCents / totalDebtCents) * 1000) / 10 : 0;

    const perfectedCount = activeAssets.filter(
      (a) => a.pledgeable_legal_status === 'PLEDGEABLE_PERFECTED'
    ).length;
    const pendingReviewCount = activeAssets.filter(
      (a) => a.pledgeable_legal_status === 'LEGAL_REVIEW_PENDING'
    ).length;
    const nonAssignableCount = activeAssets.filter(
      (a) => a.pledgeable_legal_status === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT'
    ).length;
    const alertCount = activeAssets.filter(hasAssetAlert).length;

    return {
      activeCount: activeAssets.length,
      totalOmvCents,
      totalEligibleFsvCents,
      weightedHaircutPct,
      totalDebtCents,
      coverageRatioPct,
      perfectedCount,
      pendingReviewCount,
      nonAssignableCount,
      alertCount,
    };
  }, [assets, securedFacilities]);

  const facilityCoverageRows = useMemo(() => {
    return securedFacilities
      .map((f) => {
        const linked = assets.filter((a) => a.facility_id === f.id && a.sme_id === f.obligor_id && a.status === 'ACTIVE');
        const linkedFsvCents = linked.filter(a => a.pledgeable_legal_status === 'PLEDGEABLE_PERFECTED').reduce((s, a) => s + effectiveFsvCents(a), 0);
        const outstanding = Number(f.outstanding_principal_cents || 0);
        const status = outstanding === 0 ? 'SETTLED' : linkedFsvCents === 0 ? 'UNSECURED' : linkedFsvCents >= outstanding ? 'ADEQUATE' : 'UNDER_SECURED';

        return {
          facility: f,
          linkedCount: linked.length,
          linkedFsvCents,
          outstandingCents: outstanding,
          status,
        };
      });
  }, [securedFacilities, assets]);

  const filteredAssets = useMemo(() => {
    const q = search.trim().toLowerCase();
    return assets.filter((a) => {
      if (legalFilter === 'PERFECTED' && a.pledgeable_legal_status !== 'PLEDGEABLE_PERFECTED') {
        return false;
      }
      if (legalFilter === 'PENDING' && a.pledgeable_legal_status !== 'LEGAL_REVIEW_PENDING') {
        return false;
      }
      if (
        legalFilter === 'NON_ASSIGNABLE' &&
        a.pledgeable_legal_status !== 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT'
      ) {
        return false;
      }
      if (legalFilter === 'ALERTS' && !hasAssetAlert(a)) return false;

      if (
        categoryFilter === 'INFRA' &&
        !['DATA_CENTRE_RACK', 'CROSS_CONNECT', 'NETWORK_EQUIPMENT'].includes(a.asset_category)
      ) {
        return false;
      }
      if (
        categoryFilter === 'GUARANTEES' &&
        !['CORPORATE_GUARANTEE', 'EMPLOYER_UNDERTAKING'].includes(a.asset_category)
      ) {
        return false;
      }
      if (
        categoryFilter === 'LICENCES' &&
        !['ISP_LICENCE', 'ASN_NUMBER'].includes(a.asset_category)
      ) {
        return false;
      }
      if (categoryFilter === 'PROPERTY' && a.asset_category !== 'REAL_PROPERTY') {
        return false;
      }

      if (!q) return true;
      return (
        String(a.title || '').toLowerCase().includes(q) ||
        String(a.identifier_or_serial || '').toLowerCase().includes(q) ||
        String(a.counterparty_or_issuer || '').toLowerCase().includes(q) ||
        String(a.mpsr_reg_no || '').toLowerCase().includes(q) ||
        [a.location, a.id, a.sme_id, a.sme_name, a.registered_by_user_id, a.facility_no, facilityMap.get(a.facility_id)?.facility_no].some(value => String(value || '').toLowerCase().includes(q))
      );
    });
  }, [assets, search, legalFilter, categoryFilter, facilityMap]);

  const selectedAsset = filteredAssets.find((asset) => asset.id === selectedAssetId) || filteredAssets[0] || null;

  useEffect(() => {
    if (!selectedAsset) {
      setInsurancePolicy('');
      setInsuranceExpiryDate('');
      return;
    }
    setInsurancePolicy(selectedAsset.insurance_policy || '');
    setInsuranceExpiryDate(selectedAsset.insurance_expiry_date || '');
  }, [selectedAsset?.id, selectedAsset?.insurance_policy, selectedAsset?.insurance_expiry_date]);

  const selectedAssetEvents = useMemo(() => {
    if (!selectedAsset) return [];
    return collateralEvents.filter((ev) => ev.asset_id === selectedAsset.id);
  }, [collateralEvents, selectedAsset]);

  const declarePreview = useMemo(() => {
    const isNonAssignable = ['ISP_LICENCE', 'ASN_NUMBER'].includes(declareForm.assetCategory);
    const legalStatus = isNonAssignable
      ? 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT'
      : 'LEGAL_REVIEW_PENDING';
    const opt = CATEGORY_OPTIONS.find((c) => c.value === declareForm.assetCategory);
    const haircutPct = isNonAssignable ? 100 : opt?.defaultHaircut ?? 25;
    const omvKes = Math.max(0, Number(declareForm.valuationKes || 0));
    const fsvKes = isNonAssignable ? 0 : Math.round(Math.round(omvKes * 100) * (100 - haircutPct) / 100) / 100;
    return { isNonAssignable, legalStatus, haircutPct, omvKes, fsvKes };
  }, [declareForm.assetCategory, declareForm.valuationKes]);

  const handleUpdateInsurance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedAsset || !canEdit || selectedAsset.status !== 'ACTIVE' || savingInsurance) return;
    if (!insurancePolicy.trim()) {
      onError('Enter an insurance policy reference before saving.');
      return;
    }
    setSavingInsurance(true);
    try {
      const res = await apiFetch<{ asset: any }>(
        `/sme/assets/${selectedAsset.id}/insurance`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            insurancePolicy: insurancePolicy.trim(),
            insuranceExpiryDate: insuranceExpiryDate.trim() || null,
          }),
        }
      );
      onNotify(
        `Updated insurance policy ${res.asset.insurance_policy} on ${res.asset.title}.`
      );
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Failed to update insurance policy');
    } finally {
      setSavingInsurance(false);
    }
  };

  const handleDeclareAsset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canDeclare || submittingDeclare) return;
    if (!declareForm.title.trim() || !declareForm.identifierOrSerial.trim()) {
      onError('Asset title and identifier/serial number are required.');
      return;
    }
    setSubmittingDeclare(true);
    try {
      const res = await apiFetch<{ asset: any }>('/sme/assets', {
        method: 'POST',
        body: JSON.stringify({
          assetCategory: declareForm.assetCategory,
          title: declareForm.title.trim(),
          identifierOrSerial: declareForm.identifierOrSerial.trim(),
          counterpartyOrIssuer: declareForm.counterpartyOrIssuer.trim() || undefined,
          valuationKes: Number(declareForm.valuationKes || 0),
          facilityId: declareForm.facilityId || undefined,
          location: declareForm.location.trim() || undefined,
          expiryDate: declareForm.expiryDate || undefined,
          insurancePolicy: declareForm.insurancePolicy.trim() || undefined,
          insuranceExpiryDate: declareForm.insuranceExpiryDate || undefined,
          notes: declareForm.notes.trim() || undefined,
        }),
      });
      onNotify(
        `Registered collateral "${res.asset.title}" (${res.asset.pledgeable_legal_status}).`
      );
      setSearch('');
      setCategoryFilter('ALL');
      setLegalFilter('ALL');
      setSelectedAssetId(res.asset.id);
      setDeclareOpen(false);
      setDeclareForm({
        assetCategory: 'NETWORK_EQUIPMENT',
        title: '',
        identifierOrSerial: '',
        counterpartyOrIssuer: '',
        valuationKes: '',
        facilityId: '',
        location: '',
        expiryDate: '',
        insurancePolicy: '',
        insuranceExpiryDate: '',
        notes: '',
      });
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Collateral registration failed');
    } finally {
      setSubmittingDeclare(false);
    }
  };

  const handleExportCsv = () => {
    downloadCsv(
      `collateral-register-${sme?.registration_number || 'sme'}.csv`,
      [
        'Asset ID', 'Owner ID', 'Owner Name', 'Registered By', 'Facility ID', 'Facility No',
        'Title',
        'Category',
        'Identifier / Serial',
        'Counterparty / Issuer',
        'Legal Status',
        'MPSR Reg No',
        'OMV (KES)',
        'Haircut %',
        'Eligible FSV (KES)',
        'Inspection Status',
        'Insurance Policy',
        'Insurance Expiry',
        'Asset Expiry',
        'Status',
      ],
      filteredAssets.map((a) => [
        a.id, a.sme_id, a.sme_name || sme.legal_name, a.registered_by_user_id, a.facility_id, a.facility_no || facilityMap.get(a.facility_id)?.facility_no,
        a.title,
        a.asset_category,
        a.identifier_or_serial,
        a.counterparty_or_issuer || '',
        a.pledgeable_legal_status,
        a.mpsr_reg_no || '',
        (Number(a.valuation_cents || 0) / 100).toFixed(2),
        effectiveHaircutPct(a),
        (effectiveFsvCents(a) / 100).toFixed(2),
        a.inspection_status || 'PENDING',
        a.insurance_policy || '',
        a.insurance_expiry_date || '',
        a.expiry_date || '',
        a.status,
      ])
    );
  };

  return (
    <div className="space-y-6">
      {/* 1. ROYAL PURPLE HERO BANNER */}
      <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#310264] via-[#45078A] to-[#5B06B8] p-6 text-white shadow-lg">
        <div className="pointer-events-none absolute -right-12 -top-12 h-48 w-48 rounded-full bg-white/10 blur-2xl" />
        <div className="pointer-events-none absolute -bottom-16 left-1/3 h-40 w-40 rounded-full bg-[#F86805]/20 blur-2xl" />
        <div className="relative flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-purple-100">
                <Server className="h-3.5 w-3.5 text-amber-300" />
                AST-01 FSV &amp; MPSR Collateral Vault
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold text-purple-100">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-300" />
                {metrics.perfectedCount} MPSR Perfected
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300/30 bg-emerald-400/20 px-3 py-1 text-[11px] font-bold text-emerald-200">
                Coverage: {metrics.totalDebtCents ? metrics.coverageRatioPct + '% FSV/Debt' : 'No outstanding debt'}
              </span>
            </div>
            <h1 className="font-display text-2xl font-extrabold tracking-tight">
              Pledged Collateral &amp; Infrastructure Rights — {sme?.legal_name || 'SME Employer'}
            </h1>
            <p className="max-w-2xl text-xs text-purple-100/90">
              Monitor Forced Sale Value (FSV) after policy haircuts, verify MPSR perfection and
              facility security coverage, declare new pledgeable assets, and renew insurance cover.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!canDeclare}
              title={canDeclare ? undefined : 'Asset declaration requires add access.'}
              onClick={() => setDeclareOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-bold text-[#310264] shadow-sm transition hover:bg-purple-50"
            >
              <Plus className="h-3.5 w-3.5" /> Declare New Asset / Right
            </button>
            {onNavigate && (
              <button
                type="button"
                onClick={() => onNavigate('sme:apply')}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
              >
                Apply for Secured Credit <ArrowRight className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={filteredAssets.length === 0}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20 disabled:opacity-50"
            >
              <FileSpreadsheet className="h-3.5 w-3.5" /> Export Register CSV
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

      {/* 2. 4-CARD COLLATERAL PORTFOLIO KPI STRIP */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
            <span>Portfolio FSV</span>
            <ShieldCheck className="h-4 w-4 text-[#5B06B8]" />
          </div>
          <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
            {formatKes(metrics.totalEligibleFsvCents)}
          </div>
          <div className="mt-1 text-[11px] tabular-nums text-[#5B4D72]">
            OMV: {formatKes(metrics.totalOmvCents)} &bull; Avg Haircut {metrics.weightedHaircutPct}%
          </div>
        </div>

        <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
            <span>FSV / Debt Coverage</span>
            <Sparkles className="h-4 w-4 text-emerald-600" />
          </div>
          <div className="mt-2 flex items-baseline justify-between">
            <span
              className={`font-display text-2xl font-extrabold tabular-nums ${
                metrics.coverageRatioPct >= 120
                  ? 'text-emerald-700'
                  : metrics.coverageRatioPct >= 100
                  ? 'text-[#0B5C5F]'
                  : 'text-amber-700'
              }`}
            >
              {metrics.totalDebtCents > 0 ? `${metrics.coverageRatioPct}%` : 'Unencumbered'}
            </span>
            <span className="text-[11px] tabular-nums text-[#5B4D72]">
              Debt {formatKes(metrics.totalDebtCents)}
            </span>
          </div>
          <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
            <div
              className={`h-full rounded-full ${
                metrics.coverageRatioPct >= 120
                  ? 'bg-emerald-600'
                  : metrics.coverageRatioPct >= 100
                  ? 'bg-[#0B5C5F]'
                  : 'bg-amber-500'
              }`}
              style={{ width: `${Math.min(100, metrics.coverageRatioPct)}%` }}
            />
          </div>
        </div>

        <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
            <span>Legal &amp; MPSR Perfection</span>
            <FileCheck2 className="h-4 w-4 text-[#5B06B8]" />
          </div>
          <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
            {metrics.perfectedCount}{' '}
            <span className="text-sm font-semibold text-[#5B4D72]">
              / {metrics.activeCount} active
            </span>
          </div>
          <div className="mt-1 text-[11px] text-[#5B4D72]">
            {metrics.pendingReviewCount} Legal Review &bull; {metrics.nonAssignableCount} Non-Assignable
          </div>
        </div>

        <button
          type="button"
          onClick={() => setLegalFilter((prev) => (prev === 'ALERTS' ? 'ALL' : 'ALERTS'))}
          className={`rounded-2xl border p-4 text-left shadow-sm transition ${
            metrics.alertCount > 0
              ? 'border-amber-200 bg-amber-50/50 hover:border-amber-300'
              : 'border-[#E6E0F0] bg-white hover:border-[#5B06B8]/40'
          } ${legalFilter === 'ALERTS' ? 'ring-2 ring-amber-400/30' : ''}`}
        >
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-amber-800">
            <span>Insurance &amp; Expiry Watch</span>
            <ShieldAlert className="h-4 w-4 text-amber-600" />
          </div>
          <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-amber-700">
            {metrics.alertCount}{' '}
            <span className="text-xs font-semibold">
              alert{metrics.alertCount === 1 ? '' : 's'}
            </span>
          </div>
          <div className="mt-1 text-[11px] text-amber-800/90">
            Expiring policy/licence or missing cover &bull; click to filter
          </div>
        </button>
      </div>

      {/* 3. FACILITY SECURITY COVERAGE STRIP */}
      {facilityCoverageRows.length > 0 && (
        <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-bold uppercase tracking-wider text-[#310264]">
              Per-Facility Linked Security Coverage
            </div>
            <div className="text-[11px] text-[#5B4D72]">
              Coverage uses the forced sale value of perfected, active assets linked to each facility.
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            {facilityCoverageRows.map((row) => (
              <div
                key={row.facility.id}
                className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-3 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono-num font-bold text-[#310264]">
                    {row.facility.facility_no}
                  </span>
                  <Badge
                    tone={
                      row.status === 'SETTLED'
                        ? 'green'
                        : row.status === 'ADEQUATE'
                        ? 'teal'
                        : row.status === 'UNDER_SECURED'
                        ? 'gold'
                        : 'red'
                    }
                  >
                    {row.status.replace(/_/g, ' ')}
                  </Badge>
                </div>
                <div className="mt-1.5 grid grid-cols-2 gap-2 text-[11px]">
                  <div>
                    <div className="text-[#5B4D72]">Outstanding</div>
                    <div className="font-bold tabular-nums text-[#F86805]">
                      {formatKes(row.outstandingCents)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[#5B4D72]">Linked FSV ({row.linkedCount})</div>
                    <div className="font-bold tabular-nums text-emerald-700">
                      {formatKes(row.linkedFsvCents)}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 4. SPLIT-PANE MASTER-DETAIL COLLATERAL VAULT */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Left Pane: Searchable & Filterable Assets & Rights Register */}
        <div className="space-y-3 lg:col-span-7">
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm space-y-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search title, serial, issuer, MPSR reg no or location..."
                className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] py-2 pl-9 pr-3 text-xs text-[#310264] placeholder:text-[#5B4D72]/70 focus:border-[#5B06B8] focus:bg-white focus:outline-none"
              />
            </div>

            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  ['ALL', 'All Statuses'],
                  ['PERFECTED', 'Perfected (MPSR)'],
                  ['PENDING', 'Legal Review Pending'],
                  ['NON_ASSIGNABLE', 'Non-Assignable Rights'],
                  ['ALERTS', 'Expiry / Insurance Alert'],
                ] as [LegalFilter, string][]
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setLegalFilter(key)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                    legalFilter === key
                      ? 'bg-[#310264] text-white'
                      : 'border border-[#E6E0F0] bg-[#FAF8FC] text-[#5B4D72] hover:bg-[#EDE4F8]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  ['ALL', 'All Categories'],
                  ['INFRA', 'Infrastructure & Network'],
                  ['GUARANTEES', 'Guarantees & Undertakings'],
                  ['LICENCES', 'Licences & ASNs'],
                  ['PROPERTY', 'Real Property'],
                ] as [CategoryGroupFilter, string][]
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setCategoryFilter(key)}
                  className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition ${
                    categoryFilter === key
                      ? 'bg-[#5B06B8] text-white'
                      : 'border border-[#E6E0F0] bg-white text-[#5B4D72] hover:bg-[#F6F2FB]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {filteredAssets.length === 0 ? (
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-10 text-center text-xs text-[#5B4D72]">
              No collateral assets or infrastructure rights match your current filters.
            </div>
          ) : (
            <div className="space-y-3">
              {filteredAssets.map((a) => {
                const isSelected = a.id === selectedAsset?.id;
                const isNonAssignable =
                  a.pledgeable_legal_status === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT';
                const fsv = effectiveFsvCents(a);
                const hc = effectiveHaircutPct(a);
                const linkedFac = a.facility_id ? facilityMap.get(a.facility_id) : null;
                const alertFlag = hasAssetAlert(a);

                return (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => setSelectedAssetId(a.id)}
                    className={`w-full rounded-2xl border p-4 text-left transition ${
                      isSelected
                        ? 'border-[#5B06B8] bg-[#F6F2FB]/60 ring-2 ring-[#5B06B8]/15'
                        : 'border-[#E6E0F0] bg-white hover:border-[#5B06B8]/40'
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge tone="purple">{a.asset_category.replace(/_/g, ' ')}</Badge>
                        <Badge>{a.pledgeable_legal_status}</Badge>
                        {alertFlag && <Badge tone="gold">Attention</Badge>}
                      </div>
                      <Badge>{a.status}</Badge>
                    </div>

                    <div className="mt-2 font-display text-sm font-extrabold text-[#310264]">
                      {a.title}
                    </div>
                    <div className="mt-0.5 text-[11px] text-[#5B4D72]">
                      ID/Serial: <strong>{a.identifier_or_serial}</strong> &bull; Issuer:{' '}
                      {a.counterparty_or_issuer || '—'}
                      {a.location ? ` • ${a.location}` : ''}
                    </div>

                    <div className="mt-3 grid grid-cols-3 gap-2 rounded-xl bg-[#FAF8FC] p-2.5 text-[11px]">
                      <div>
                        <div className="text-[#5B4D72]">OMV</div>
                        <div className="font-bold tabular-nums text-[#310264]">
                          {formatKes(a.valuation_cents)}
                        </div>
                      </div>
                      <div>
                        <div className="text-[#5B4D72]">Haircut</div>
                        <div className="font-bold tabular-nums text-[#310264]">{hc}%</div>
                      </div>
                      <div>
                        <div className="text-[#5B4D72]">Eligible FSV</div>
                        {isNonAssignable ? (
                          <div className="font-bold text-[#A30653]">KES 0 (Excluded)</div>
                        ) : (
                          <div className="font-bold tabular-nums text-emerald-700">
                            {formatKes(fsv)}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[10px] text-[#5B4D72]">
                      <div className="flex flex-wrap items-center gap-2">
                        <span>MPSR: {a.mpsr_reg_no || 'Pending'}</span>
                        {linkedFac && (
                          <span className="rounded bg-purple-50 px-1.5 py-0.5 font-semibold text-[#310264]">
                            Facility: {linkedFac.facility_no}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <span>Inspect: {a.inspection_status || 'PENDING'}</span>
                        <span>
                          Ins Exp: {a.insurance_expiry_date || a.expiry_date || 'N/A'}
                        </span>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Right Sticky Pane: Asset Security & Perfection Dossier */}
        <div className="lg:col-span-5">
          <div className="sticky top-4 rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm">
            {!selectedAsset ? (
              <div className="py-12 text-center text-xs text-[#5B4D72]">
                Select a collateral asset or infrastructure right to inspect its perfection,
                insurance policy, and audit timeline.
              </div>
            ) : (
              (() => {
                const isNonAssignable =
                  selectedAsset.pledgeable_legal_status === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT';
                const fsv = effectiveFsvCents(selectedAsset);
                const hc = effectiveHaircutPct(selectedAsset);
                const linkedFac = selectedAsset.facility_id
                  ? facilityMap.get(selectedAsset.facility_id)
                  : null;
                const fsvRatioPct =
                  Number(selectedAsset.valuation_cents || 0) > 0
                    ? Math.min(
                        100,
                        Math.round((fsv / Number(selectedAsset.valuation_cents || 1)) * 100)
                      )
                    : 0;

                return (
                  <div className="space-y-4">
                    {/* Header */}
                    <div className="border-b border-[#E6E0F0] pb-3">
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <Badge tone="purple">
                          {selectedAsset.asset_category.replace(/_/g, ' ')}
                        </Badge>
                        <div className="flex items-center gap-1.5">
                          <Badge>{selectedAsset.pledgeable_legal_status}</Badge>
                          <Badge>{selectedAsset.status}</Badge>
                        </div>
                      </div>
                      <h2 className="mt-2 font-display text-base font-extrabold text-[#310264]">
                        {selectedAsset.title}
                      </h2>
                      <p className="text-[11px] text-[#5B4D72]">
                        Serial / ID: <code>{selectedAsset.identifier_or_serial}</code>
                      </p>
                      <p className="text-[11px] text-[#5B4D72]">Owner: {selectedAsset.sme_name || sme.legal_name} · {selectedAsset.sme_id}</p>
                      <p className="text-[11px] text-[#5B4D72]">
                        Asset: {selectedAsset.id}{selectedAsset.registered_by_user_id && (' · Registered by ' + selectedAsset.registered_by_user_id)}
                      </p>
                    </div>

                    {/* AST-01 Non-Assignable Exclusion Banner */}
                    {isNonAssignable && (
                      <div className="rounded-xl border border-[#A30653]/30 bg-[#A30653]/10 p-3 text-xs text-[#7D043F]">
                        <div className="flex items-center gap-1.5 font-bold">
                          <Lock className="h-3.5 w-3.5 shrink-0" />
                          Non-Assignable Contractual Right (AST-01)
                        </div>
                        <p className="mt-1 text-[11px]">
                          Recorded for operational visibility only — excluded from collateral FSV
                          coverage (100% haircut, KES 0 eligible value).
                        </p>
                      </div>
                    )}

                    {/* OMV -> Haircut -> FSV Valuation Breakdown */}
                    <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-3.5 text-xs space-y-2">
                      <div className="flex items-center justify-between font-bold text-[#310264]">
                        <span>OMV &rarr; Haircut &rarr; FSV Breakdown</span>
                        <span className="tabular-nums">{100 - hc}% Advance Ratio</span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
                        <div
                          className={`h-full rounded-full ${
                            isNonAssignable ? 'bg-[#A30653]' : 'bg-emerald-600'
                          }`}
                          style={{ width: `${fsvRatioPct}%` }}
                        />
                      </div>
                      <div className="grid grid-cols-3 gap-2 pt-1 text-[11px]">
                        <div>
                          <div className="text-[#5B4D72]">Open Market (OMV)</div>
                          <div className="font-bold tabular-nums text-[#310264]">
                            {formatKes(selectedAsset.valuation_cents)}
                          </div>
                        </div>
                        <div>
                          <div className="text-[#5B4D72]">Policy Haircut</div>
                          <div className="font-bold tabular-nums text-amber-700">&minus;{hc}%</div>
                        </div>
                        <div>
                          <div className="text-[#5B4D72]">Eligible FSV</div>
                          <div
                            className={`font-bold tabular-nums ${
                              isNonAssignable ? 'text-[#A30653]' : 'text-emerald-700'
                            }`}
                          >
                            {formatKes(fsv)}
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* MPSR Perfection, Inspection & Metadata */}
                    <div className="grid grid-cols-2 gap-2.5 text-[11px]">
                      <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                        <div className="text-[#5B4D72]">MPSR Reg No</div>
                        <div className="mt-0.5 font-mono-num font-bold text-[#310264]">
                          {selectedAsset.mpsr_reg_no || 'Pending Perfection'}
                        </div>
                      </div>
                      <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                        <div className="text-[#5B4D72]">Linked Facility</div>
                        <div className="mt-0.5 font-mono-num font-bold text-[#310264]">
                          {linkedFac?.facility_no || selectedAsset.facility_no || selectedAsset.facility_id || 'Unlinked / Pool'}
                        </div>
                      </div>
                      <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                        <div className="text-[#5B4D72]">Physical Inspection</div>
                        <div className="mt-0.5 flex items-center gap-1.5">
                          <Badge>{selectedAsset.inspection_status || 'PENDING'}</Badge>
                        </div>
                      </div>
                      <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                        <div className="text-[#5B4D72]">Location / Issuer</div>
                        <div className="mt-0.5 font-semibold text-[#310264]">
                          {selectedAsset.location || selectedAsset.counterparty_or_issuer || '—'}
                        </div>
                      </div>
                      <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                        <div className="text-[#5B4D72]">Asset / Licence Expiry</div>
                        <div className="mt-0.5 font-semibold tabular-nums text-[#310264]">
                          {selectedAsset.expiry_date || 'N/A'}
                        </div>
                      </div>
                      <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                        <div className="text-[#5B4D72]">Last Inspected</div>
                        <div className="mt-0.5 font-semibold tabular-nums text-[#310264]">
                          {formatDateShort(selectedAsset.last_inspected_at)}
                        </div>
                      </div>
                    </div>

                    {selectedAsset.notes && (
                      <div className="rounded-xl bg-[#FAF8FC] p-3 text-[11px] text-[#5B4D72]">
                        <strong className="text-[#310264]">Registry Notes:</strong>{' '}
                        {selectedAsset.notes}
                      </div>
                    )}

                    {/* Inline Insurance Policy Renewal Form */}
                    {selectedAsset.status === 'ACTIVE' && (
                      <form
                        onSubmit={handleUpdateInsurance}
                        className="rounded-xl border border-teal-200 bg-teal-50/40 p-3.5 text-xs space-y-2.5"
                      >
                        <div className="flex items-center justify-between">
                          <span className="flex items-center gap-1.5 font-bold text-[#0B5C5F]">
                            <CalendarClock className="h-3.5 w-3.5" />
                            Insurance Policy Update
                          </span>
                          <span className="text-[10px] text-[#0B5C5F]">
                            By {user.fullName}
                          </span>
                        </div>
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <input
                            type="text"
                            required
                            disabled={!canEdit || savingInsurance}
                            aria-label="Insurance policy reference"
                            value={insurancePolicy}
                            onChange={(e) => setInsurancePolicy(e.target.value)}
                            placeholder="Policy No (e.g. APA-DC-2027-01)"
                            className="rounded-lg border border-[#E6E0F0] bg-white px-2.5 py-1.5 text-xs text-[#310264] focus:border-[#0B5C5F] focus:outline-none"
                          />
                          <input
                            type="date"
                            disabled={!canEdit || savingInsurance}
                            aria-label="Insurance policy expiry"
                            value={insuranceExpiryDate}
                            onChange={(e) => setInsuranceExpiryDate(e.target.value)}
                            className="rounded-lg border border-[#E6E0F0] bg-white px-2.5 py-1.5 text-xs text-[#310264] focus:border-[#0B5C5F] focus:outline-none"
                          />
                        </div>
                        <button
                          type="submit"
                          disabled={!canEdit || savingInsurance || !insurancePolicy.trim()}
                          className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#0B5C5F] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#0F766E] disabled:opacity-50"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          {savingInsurance ? 'Saving Insurance...' : 'Update Insurance Cover'}
                        </button>
                      </form>
                    )}

                    {/* Collateral Audit Trail Timeline */}
                    <div className="border-t border-[#E6E0F0] pt-3">
                      <div className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[#310264]">
                        <History className="h-3.5 w-3.5 text-[#5B06B8]" />
                        Collateral Audit Trail ({selectedAssetEvents.length})
                      </div>
                      {selectedAssetEvents.length === 0 ? (
                        <div className="rounded-xl bg-[#FAF8FC] p-3 text-center text-[11px] text-[#5B4D72]">
                          No collateral lifecycle events recorded for this asset yet.
                        </div>
                      ) : (
                        <div className="max-h-56 space-y-2 overflow-y-auto pr-1">
                          {selectedAssetEvents.map((ev) => (
                            <div
                              key={ev.id}
                              className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-2.5 text-[11px]"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <Badge tone="purple">{ev.event_type}</Badge>
                                <span className="tabular-nums text-[10px] text-[#5B4D72]">
                                  {formatDateShort(ev.created_at)}
                                </span>
                              </div>
                              {ev.new_value && (
                                <div className="mt-1 font-semibold text-[#310264]">
                                  {ev.new_value}
                                </div>
                              )}
                              <div className="mt-0.5 text-[#5B4D72]">
                                {ev.notes} &bull; <em>{ev.actor_name}</em>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()
            )}
          </div>
        </div>
      </div>

      {/* 5. DECLARE NEW COLLATERAL ASSET / RIGHT MODAL */}
      <Modal
        open={declareOpen}
        onClose={() => { if (!submittingDeclare) setDeclareOpen(false); }}
        title="Declare Collateral Asset or Infrastructure Right"
      >
        <form onSubmit={handleDeclareAsset} className="space-y-3.5 text-xs">
          <div className="flex items-center justify-between rounded-xl bg-[#FAF8FC] px-3 py-2 text-[11px] text-[#5B4D72]">
            <span>
              Submitting as <strong>{user.fullName}</strong> ({user.role})
            </span>
            <span>SME: {sme?.legal_name}</span>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="declare-assetCategory" className="mb-1 block font-bold text-[#310264]">Asset Category</label>
              <select id="declare-assetCategory"
                value={declareForm.assetCategory}
                onChange={(e) =>
                  setDeclareForm((prev) => ({ ...prev, assetCategory: e.target.value }))
                }
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-semibold text-[#310264]"
              >
                {CATEGORY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="declare-facilityId" className="mb-1 block font-bold text-[#310264]">
                Link to Credit Facility (Optional)
              </label>
              <select id="declare-facilityId"
                value={declareForm.facilityId}
                onChange={(e) =>
                  setDeclareForm((prev) => ({ ...prev, facilityId: e.target.value }))
                }
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 text-[#310264]"
              >
                <option value="">General SME Security Pool</option>
                {facilities.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.facility_no} ({f.product_family})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label htmlFor="declare-title" className="mb-1 block font-bold text-[#310264]">Asset / Right Title</label>
            <input id="declare-title"
              type="text"
              required
              value={declareForm.title}
              onChange={(e) => setDeclareForm((prev) => ({ ...prev, title: e.target.value }))}
              placeholder="e.g. Cisco NCS 5500 Core Router or iColo Rack #A14"
              className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 text-[#310264]"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="declare-identifierOrSerial" className="mb-1 block font-bold text-[#310264]">
                Identifier / Serial / Licence No
              </label>
              <input id="declare-identifierOrSerial"
                type="text"
                required
                value={declareForm.identifierOrSerial}
                onChange={(e) =>
                  setDeclareForm((prev) => ({ ...prev, identifierOrSerial: e.target.value }))
                }
                placeholder="e.g. SN-FOC2419X90 or CAK/NFP/041"
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 text-[#310264]"
              />
            </div>

            <div>
              <label htmlFor="declare-counterpartyOrIssuer" className="mb-1 block font-bold text-[#310264]">
                Counterparty / Issuer
              </label>
              <input id="declare-counterpartyOrIssuer"
                type="text"
                value={declareForm.counterpartyOrIssuer}
                onChange={(e) =>
                  setDeclareForm((prev) => ({ ...prev, counterpartyOrIssuer: e.target.value }))
                }
                placeholder="e.g. iColo, CAK Kenya, Jubilee"
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 text-[#310264]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="declare-valuationKes" className="mb-1 block font-bold text-[#310264]">
                Estimated Valuation — OMV (KES)
              </label>
              <input id="declare-valuationKes"
                type="number"
                min={0}
                step="0.01"
                required
                value={declareForm.valuationKes}
                onChange={(e) =>
                  setDeclareForm((prev) => ({
                    ...prev,
                    valuationKes: e.target.value,
                  }))
                }
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-bold tabular-nums text-[#310264]"
              />
            </div>

            <div>
              <label htmlFor="declare-location" className="mb-1 block font-bold text-[#310264]">Physical Location</label>
              <input id="declare-location"
                type="text"
                value={declareForm.location}
                onChange={(e) => setDeclareForm((prev) => ({ ...prev, location: e.target.value }))}
                placeholder="e.g. Mombasa Rd DC Suite 3"
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 text-[#310264]"
              />
            </div>
          </div>

          {/* Live AST-01 Haircut & FSV Preview */}
          <div
            className={`rounded-xl border p-3 ${
              declarePreview.isNonAssignable
                ? 'border-[#A30653]/30 bg-[#A30653]/10 text-[#7D043F]'
                : 'border-emerald-200 bg-emerald-50/70 text-emerald-900'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 font-bold">
              <span>AST-01 Pre-Registration Classification</span>
              <Badge tone={declarePreview.isNonAssignable ? 'magenta' : 'gold'}>
                {declarePreview.legalStatus}
              </Badge>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span>
                Policy Haircut: <strong>{declarePreview.haircutPct}%</strong>
              </span>
              <span>
                Projected FSV:{' '}
                <strong>KES {declarePreview.fsvKes.toLocaleString()}</strong>
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label htmlFor="declare-expiryDate" className="mb-1 block font-bold text-[#310264]">Asset Expiry Date</label>
              <input id="declare-expiryDate"
                type="date"
                value={declareForm.expiryDate}
                onChange={(e) =>
                  setDeclareForm((prev) => ({ ...prev, expiryDate: e.target.value }))
                }
                className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2 text-[#310264]"
              />
            </div>
            <div>
              <label htmlFor="declare-insurancePolicy" className="mb-1 block font-bold text-[#310264]">Insurance Policy</label>
              <input id="declare-insurancePolicy"
                type="text"
                value={declareForm.insurancePolicy}
                onChange={(e) =>
                  setDeclareForm((prev) => ({ ...prev, insurancePolicy: e.target.value }))
                }
                placeholder="Policy ref"
                className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2 text-[#310264]"
              />
            </div>
            <div>
              <label htmlFor="declare-insuranceExpiryDate" className="mb-1 block font-bold text-[#310264]">Insurance Expiry</label>
              <input id="declare-insuranceExpiryDate"
                type="date"
                value={declareForm.insuranceExpiryDate}
                onChange={(e) =>
                  setDeclareForm((prev) => ({
                    ...prev,
                    insuranceExpiryDate: e.target.value,
                  }))
                }
                className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2 text-[#310264]"
              />
            </div>
          </div>

          <div>
            <label htmlFor="declare-notes" className="mb-1 block font-bold text-[#310264]">Notes (Optional)</label>
            <input id="declare-notes"
              type="text"
              value={declareForm.notes}
              onChange={(e) => setDeclareForm((prev) => ({ ...prev, notes: e.target.value }))}
              placeholder="Custody arrangement, valuation basis, or supporting evidence..."
              className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 text-[#310264]"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              disabled={submittingDeclare}
              onClick={() => setDeclareOpen(false)}
              className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72] hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!canDeclare || submittingDeclare}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#310264] px-4 py-2 font-bold text-white hover:bg-[#45078A] disabled:opacity-50"
            >
              <Building2 className="h-3.5 w-3.5" />
              {submittingDeclare ? 'Registering...' : 'Register Asset in Collateral Vault'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
