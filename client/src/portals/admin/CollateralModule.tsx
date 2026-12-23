import { NumberField } from '../../components/common/NumberField';
import { downloadCollateralEvidence } from '../../api/collateralEvidence';
import React, { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Building2,
  CheckCircle2,
  ClipboardCheck,
  Download,
  FilePlus2,
  FileText,
  LockOpen,
  MapPin,
  Plus,
  RefreshCw,
  Scale,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  TrendingUp,
  X,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { useInitiatorMayApprove } from '../../hooks/useApprovalControls';

export interface CollateralPayload {
  assets: any[];
  revaluationRequests?: Array<{ id: string; summary_json: string; reason: string | null; requested_by: string; requested_by_name: string; requested_at: string }>;
  facilityCoverage: any[];
  summary: {
    totalAssets: number;
    activeAssets: number;
    releasedAssets: number;
    totalAppraisedOmvCents: number;
    perfectedOmvCents: number;
    perfectedFsvCents: number;
    pendingPerfectionCount: number;
    nonAssignableCount: number;
    mpsrPerfectedCount?: number;
    missingMpsrCount: number;
    insuranceAlertCount: number;
    expiringSoonCount: number;
    pendingInspectionCount: number;
    verifiedInspectionCount?: number;
    deficientInspectionCount?: number;
    totalExposureCents: number;
    netSecurityBufferCents?: number;
    portfolioLtvPct: number | null;
    underSecuredFacilitiesCount: number;
  };
  smes: Array<{ id: string; trading_name: string }>;
  facilities: Array<{
    id: string;
    facility_no: string;
    obligor_type: string;
    obligor_id: string;
    obligor_name: string;
    product_family: string;
    status: string;
    outstanding_principal_cents: number;
  }>;
}

interface CollateralModuleProps {
  activeNav?: string;
  user?: AuthUser;
  colData: CollateralPayload;
  onReload: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

const ASSET_CATEGORIES = [
  { value: 'DATA_CENTRE_RACK', label: 'Data Centre Rack', shortLabel: 'DC Racks', defaultHaircut: 20, assignable: true },
  { value: 'NETWORK_EQUIPMENT', label: 'Network Equipment', shortLabel: 'Network Gear', defaultHaircut: 25, assignable: true },
  { value: 'CROSS_CONNECT', label: 'Cross-Connect', shortLabel: 'Cross-Connects', defaultHaircut: 25, assignable: true },
  { value: 'REAL_PROPERTY', label: 'Real Property / Land', shortLabel: 'Real Property', defaultHaircut: 20, assignable: true },
  { value: 'CORPORATE_GUARANTEE', label: 'Corporate Guarantee', shortLabel: 'Corp Guarantee', defaultHaircut: 10, assignable: true },
  { value: 'EMPLOYER_UNDERTAKING', label: 'Employer Undertaking', shortLabel: 'Employer Und.', defaultHaircut: 0, assignable: true },
  { value: 'ISP_LICENCE', label: 'ISP Licence (CAK)', shortLabel: 'ISP Licence', defaultHaircut: 100, assignable: false },
  { value: 'ASN_NUMBER', label: 'ASN Number (AFRINIC)', shortLabel: 'AFRINIC ASN', defaultHaircut: 100, assignable: false },
];

const STRESS_PRESETS = [
  { label: 'Baseline (0%)', shock: 0 },
  { label: 'Mild Shock (-10%)', shock: 10 },
  { label: 'Severe Shock (-20%)', shock: 20 },
  { label: 'Crisis (-30%)', shock: 30 },
];

function downloadCsv(filename: string, headers: string[], rows: Array<Array<string | number>>) {
  const esc = (value: string | number) => {
    const text = String(value ?? '');
    const cell = typeof value === 'string' && /^[=+@\-\t\r]/.test(text) ? "'" + text : text;
    return '"' + cell.replace(/"/g, '""') + '"';
  };
  const csv = [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))].join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export const CollateralModule: React.FC<CollateralModuleProps> = ({
  activeNav,
  user,
  colData,
  onReload,
  onNotify,
  onError,
}) => {
  const caps = user?.access?.capabilities;
  const canAdd = caps ? caps.canAdd : true;
  const canEdit = caps ? caps.canEdit : true;
  const canApprove = caps ? caps.canApprove : true;
  const revalSelfOk = useInitiatorMayApprove('COLLATERAL_REVALUATION');
  const revaluationRequests = colData.revaluationRequests || [];
  const decideRevaluation = async (id: string, decision: 'APPROVE' | 'REJECT') => {
    const notes = decision === 'REJECT' ? window.prompt('Reason for rejecting this revaluation') : '';
    if (decision === 'REJECT' && !notes?.trim()) return;
    if (decision === 'APPROVE' && !window.confirm('Apply this revaluation to the asset now?')) return;
    await runAction('reval-' + id, async () => {
      const res = await apiFetch<{ pendingApproval?: boolean; message?: string }>(`/credit/assets/revaluation-requests/${id}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision, notes: notes || undefined }),
      });
      onNotify(res?.pendingApproval ? (res.message || 'Approval recorded.') : decision === 'APPROVE' ? 'Revaluation applied.' : 'Revaluation rejected.');
      onReload();
    });
  };
  // Derive isolated submodule strictly from sidebar activeNav
  const rawSub = activeNav?.startsWith('assets:') ? activeNav.split(':')[1] : 'registry';
  const sub: 'registry' | 'coverage' | 'compliance' =
    rawSub === 'coverage' || rawSub === 'compliance' ? rawSub : 'registry';

  // Register submodule filters & selection
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [legalFilter, setLegalFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ACTIVE');
  const [selectedId, setSelectedId] = useState('');

  // Facility Coverage & LTV stress simulator state
  const [stressShockPct, setStressShockPct] = useState<number>(0);
  const [coverageFilter, setCoverageFilter] = useState<'ALL' | 'UNDER_SECURED' | 'UNSECURED' | 'ADEQUATE'>('ALL');
  const [coverageSearch, setCoverageSearch] = useState('');

  // Perfection, MPSR & Insurance queue filters
  const [complianceQueue, setComplianceQueue] = useState<'ALL' | 'MPSR' | 'INSURANCE' | 'INSPECTIONS'>('ALL');
  const [complianceSearch, setComplianceSearch] = useState('');

  const [busyId, setBusyId] = useState<string | null>(null);

  const assets = colData.assets || [];
  const facilityCoverage = colData.facilityCoverage || [];
  const summary = colData.summary;
  const smes = colData.smes || [];
  const facilities = colData.facilities || [];

  // Shared workflow modals state
  const [registerOpen, setRegisterOpen] = useState(false);
  const [regForm, setRegForm] = useState({
    smeId: '',
    facilityId: '',
    assetCategory: 'NETWORK_EQUIPMENT',
    title: '',
    identifierOrSerial: '',
    counterpartyOrIssuer: '',
    valuationKes: '',
    haircutPct: 25,
    pledgeableLegalStatus: 'LEGAL_REVIEW_PENDING',
    mpsrRegNo: '',
    expiryDate: '',
    insurancePolicy: '',
    insuranceExpiryDate: '',
    location: '',
    notes: '',
  });

  const [perfectModal, setPerfectModal] = useState<any | null>(null);
  const [perfectForm, setPerfectForm] = useState({
    pledgeableLegalStatus: 'PLEDGEABLE_PERFECTED' as
      | 'PLEDGEABLE_PERFECTED'
      | 'LEGAL_REVIEW_PENDING'
      | 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT',
    mpsrRegNo: '',
    notes: '',
  });

  const [revalueModal, setRevalueModal] = useState<any | null>(null);
  const [revalueForm, setRevalueForm] = useState({
    valuationKes: 0,
    haircutPct: 25,
    valuerName: '',
    notes: '',
  });

  const [inspectModal, setInspectModal] = useState<any | null>(null);
  const [inspectForm, setInspectForm] = useState({
    inspectionStatus: 'VERIFIED' as 'VERIFIED' | 'DEFICIENT',
    location: '',
    notes: '',
  });

  const [insuranceModal, setInsuranceModal] = useState<any | null>(null);
  const [insuranceForm, setInsuranceForm] = useState({
    insurancePolicy: '',
    insuranceExpiryDate: '',
    expiryDate: '',
    notes: '',
  });

  const [docModal, setDocModal] = useState<any | null>(null);
  const [docForm, setDocForm] = useState({
    docType: 'MPSR_CERTIFICATE',
    title: '',
    fileName: '',
    expiryDate: '',
  });

  const [releaseModal, setReleaseModal] = useState<any | null>(null);
  const [releaseForm, setReleaseForm] = useState({
    reason: '',
    forceOverride: false,
  });

  // Top-level computed datasets (strictly declared above return for React Rules of Hooks)
  const categoryStats = useMemo(() => {
    const active = assets.filter((a) => a.status === 'ACTIVE');
    return ASSET_CATEGORIES.map((cat) => {
      const items = active.filter((a) => a.asset_category === cat.value);
      const omvCents = items.reduce((s, a) => s + Number(a.valuation_cents || 0), 0);
      const fsvCents = items.reduce((s, a) => s + Number(a.fsv_cents || 0), 0);
      return {
        ...cat,
        count: items.length,
        omvCents,
        fsvCents,
      };
    });
  }, [assets]);

  const filteredAssets = useMemo(() => {
    const q = search.trim().toLowerCase();
    return assets.filter((a) => {
      if (categoryFilter !== 'ALL' && a.asset_category !== categoryFilter) return false;
      if (legalFilter !== 'ALL' && a.pledgeable_legal_status !== legalFilter) return false;
      if (statusFilter !== 'ALL' && a.status !== statusFilter) return false;
      if (q) {
        const hay = `${a.title} ${a.identifier_or_serial} ${a.sme_name || ''} ${a.facility_no || ''} ${a.mpsr_reg_no || ''} ${a.location || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [assets, search, categoryFilter, legalFilter, statusFilter]);

  const selectedAsset = useMemo(() => {
    return filteredAssets.find((a) => a.id === selectedId) || filteredAssets[0] || null;
  }, [filteredAssets, selectedId]);

  const stressedCoverage = useMemo(() => {
    const shockFactor = Math.max(0, 100 - stressShockPct) / 100;
    const q = coverageSearch.trim().toLowerCase();

    const rows = facilityCoverage.map((f) => {
      const linkedAssets = assets.filter((a) => f.linkedAssetIds.includes(a.id));
      const exposure = Number(f.outstanding_principal_cents || 0);
      const baseFsv = Number(f.perfectedFsvCents || 0);
      const stressedFsv = Math.round(baseFsv * shockFactor);
      const stressedLtvPct = stressedFsv > 0 ? Math.round((exposure / stressedFsv) * 1000) / 10 : null;
      const stressedRatio = exposure > 0 ? Math.round((stressedFsv / exposure) * 100) / 100 : null;
      const stressedBufferCents = stressedFsv - exposure;
      const stressedShortfallCents = Math.max(0, exposure - stressedFsv);
      const stressedStatus =
        exposure === 0
          ? 'SETTLED'
          : stressedFsv === 0
            ? 'UNSECURED'
            : stressedFsv >= exposure
              ? 'ADEQUATE'
              : 'UNDER_SECURED';
      const covenantTopUpCents = Math.max(0, Math.ceil(exposure * 5 / 4) - stressedFsv);
      const isCovenantBreach = exposure > 0 && exposure * 5 > stressedFsv * 4;

      return {
        ...f,
        linkedAssets,
        stressedFsvCents: stressedFsv,
        stressedLtvPct,
        stressedRatio,
        stressedBufferCents,
        stressedShortfallCents,
        stressedStatus,
        covenantTopUpCents,
        isCovenantBreach,
      };
    });

    const totalExposureCents = rows.reduce((s, r) => s + Number(r.outstanding_principal_cents || 0), 0);
    const totalStressedFsvCents = rows.reduce((s, r) => s + Number(r.stressedFsvCents || 0), 0);
    const portfolioStressedLtv =
      totalStressedFsvCents > 0 ? Math.round((totalExposureCents / totalStressedFsvCents) * 1000) / 10 : null;
    const netBufferCents = totalStressedFsvCents - totalExposureCents;
    const totalTopUpRequiredCents = rows.reduce((s, r) => s + Number(r.stressedShortfallCents || 0), 0);
    const underSecuredCount = rows.filter(
      (r) => r.stressedStatus === 'UNDER_SECURED' || r.stressedStatus === 'UNSECURED'
    ).length;
    const covenantBreachCount = rows.filter((r) => r.isCovenantBreach).length;

    const filteredRows = rows.filter((r) => {
      if (coverageFilter !== 'ALL' && r.stressedStatus !== coverageFilter) return false;
      if (q) {
        const hay = `${r.facility_no} ${r.obligor_name} ${r.product_family}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return {
      rows: filteredRows,
      allRowsCount: rows.length,
      totalExposureCents,
      totalStressedFsvCents,
      portfolioStressedLtv,
      netBufferCents,
      totalTopUpRequiredCents,
      underSecuredCount,
      covenantTopUpCents: rows.reduce((sum, f) => sum + f.covenantTopUpCents, 0),
      covenantBreachCount,
    };
  }, [facilityCoverage, assets, stressShockPct, coverageFilter, coverageSearch]);

  const complianceItems = useMemo(() => {
    const q = complianceSearch.trim().toLowerCase();
    const matchesQ = (a: any) => {
      if (!q) return true;
      return `${a.title} ${a.sme_name || ''} ${a.identifier_or_serial || ''} ${a.mpsr_reg_no || ''} ${a.insurance_policy || ''} ${a.location || ''}`
        .toLowerCase()
        .includes(q);
    };
    const active = assets.filter((a) => a.status === 'ACTIVE' && matchesQ(a));
    return {
      pendingPerfection: active.filter(
        (a) => a.pledgeable_legal_status === 'LEGAL_REVIEW_PENDING' || a.mpsr_missing
      ),
      insuranceAlerts: active.filter((a) => ['MISSING', 'EXPIRED', 'EXPIRING_SOON'].includes(a.insurance_state)),
      inspectionsAndRights: active.filter(
        (a) =>
          a.inspection_status !== 'VERIFIED' || a.pledgeable_legal_status === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT'
      ),
      mpsrPerfected: active.filter((a) => Boolean(String(a.mpsr_reg_no || '').trim())),
    };
  }, [assets, complianceSearch]);

  const regFsvPreview =
    regForm.pledgeableLegalStatus === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT'
      ? 0
      : Math.round(Math.round(Number(regForm.valuationKes) * 100) * (100 - regForm.haircutPct) / 100) / 100;

  const smeFacilitiesForReg = facilities.filter((f) => f.obligor_id === regForm.smeId);

  const runAction = async (id: string, fn: () => Promise<void>) => {
    setBusyId(id);
    try {
      await fn();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Action failed');
    } finally {
      setBusyId(null);
    }
  };

  const openRegisterForFacility = (smeId?: string, facilityId?: string) => {
    const initialFacility = sub === 'coverage' ? facilities.find((f) => f.obligor_type === 'SME' && (!facilityId || f.id === facilityId)) : undefined;
    setRegForm({
      smeId: smeId || initialFacility?.obligor_id || '',
      facilityId: facilityId || initialFacility?.id || '',
      assetCategory: 'NETWORK_EQUIPMENT',
      title: '',
      identifierOrSerial: '',
      counterpartyOrIssuer: '',
      valuationKes: '',
      haircutPct: 25,
      pledgeableLegalStatus: 'LEGAL_REVIEW_PENDING',
      mpsrRegNo: '',
      expiryDate: '',
      insurancePolicy: '',
      insuranceExpiryDate: '',
      location: '',
      notes: '',
    });
    setRegisterOpen(true);
  };

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!regForm.smeId) {
      onError('Please select a valid SME obligor before registering collateral.');
      return;
    }
    if (!(Number(regForm.valuationKes) > 0)) {
      onError('Valuation amount must be a valid non-negative number.');
      return;
    }
    await runAction('register', async () => {
      const res = await apiFetch<{ asset: any }>('/credit/assets', {
        method: 'POST',
        body: JSON.stringify({ ...regForm, valuationKes: Number(regForm.valuationKes) }),
      });
      setRegisterOpen(false);
      if (sub === 'registry') {
        setCategoryFilter('ALL');
        setLegalFilter('ALL');
        setStatusFilter('ACTIVE');
        setSearch('');
      }
      if (res.asset?.id) setSelectedId(res.asset.id);
      onNotify(`Collateral "${regForm.title}" registered & audited.`);
      onReload();
    });
  };

  const handlePerfectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!perfectModal) return;
    await runAction(perfectModal.id, async () => {
      await apiFetch(`/credit/assets/${perfectModal.id}`, {
        method: 'PATCH',
        body: JSON.stringify(perfectForm),
      });
      setPerfectModal(null);
      onNotify(`Legal perfection & MPSR updated for "${perfectModal.title}".`);
      onReload();
    });
  };

  const handleRevalueSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!revalueModal) return;
    await runAction(revalueModal.id, async () => {
      const res = await apiFetch<{ pendingApproval?: boolean; message?: string }>(`/credit/assets/${revalueModal.id}/revalue`, {
        method: 'POST',
        body: JSON.stringify(revalueForm),
      });
      setRevalueModal(null);
      onNotify(res?.pendingApproval ? (res.message || 'Revaluation sent for approval.') : `Revaluation recorded for "${revalueModal.title}".`);
      onReload();
    });
  };

  const handleInspectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inspectModal) return;
    await runAction(inspectModal.id, async () => {
      await apiFetch(`/credit/assets/${inspectModal.id}/inspect`, {
        method: 'POST',
        body: JSON.stringify(inspectForm),
      });
      setInspectModal(null);
      onNotify(`Physical site inspection logged (${inspectForm.inspectionStatus}).`);
      onReload();
    });
  };

  const handleInsuranceSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!insuranceModal) return;
    await runAction(insuranceModal.id, async () => {
      await apiFetch(`/credit/assets/${insuranceModal.id}`, {
        method: 'PATCH',
        body: JSON.stringify(insuranceForm),
      });
      setInsuranceModal(null);
      onNotify(`Insurance & renewal dates updated for "${insuranceModal.title}".`);
      onReload();
    });
  };

  const openEvidence = (asset: any, docType: string) => {
    setDocForm({ docType, title: '', fileName: '', expiryDate: '' });
    setDocModal(asset);
  };

  const documentFiles = (asset: any) => (asset.documents || []).map((doc: any) => (
    <div key={doc.id} className="rounded-lg border border-[#DCE4F2] bg-white px-3 py-2 text-[11px]">
      <strong>{doc.title}</strong> · {doc.status}
      <div>{doc.file_name} · {doc.sha256 ? doc.file_bytes + ' bytes' : 'Filename record only'}</div>
      {doc.sha256 && <button type="button" className="font-semibold text-[#17803A]"
        onClick={() => runAction(doc.id, async () => {
          await downloadCollateralEvidence(asset.id, doc.id);
        })}>Download evidence</button>}
    </div>
  ));

  const handleDocSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!docModal) return;
    const file = new FormData(e.currentTarget as HTMLFormElement).get('evidence');
    if (!(file instanceof File) || file.size === 0 || file.size > 12 * 1024 * 1024) {
      onError('Select a non-empty evidence file up to 12 MB.');
      return;
    }
    await runAction(docModal.id, async () => {
      const fileBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(new Error('Unable to read the selected file.'));
        reader.readAsDataURL(file);
      });
      await apiFetch(`/credit/assets/${docModal.id}/documents`, {
        method: 'POST',
        body: JSON.stringify({ ...docForm, fileName: file.name, fileBase64 }),
      });
      setDocModal(null);
      setDocForm({ docType: 'MPSR_CERTIFICATE', title: '', fileName: '', expiryDate: '' });
      onNotify(`Document attached to collateral dossier.`);
      onReload();
    });
  };

  const handleReleaseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!releaseModal) return;
    await runAction(releaseModal.id, async () => {
      const result = await apiFetch<{ pendingSecondApproval?: boolean; message?: string }>(`/credit/assets/${releaseModal.id}/release`, {
        method: 'POST',
        body: JSON.stringify(releaseForm),
      });
      setReleaseModal(null);
      setReleaseForm({ reason: '', forceOverride: false });
      onNotify(result?.pendingSecondApproval
        ? `Early release of "${releaseModal.title}" requested. A different approver must confirm it.`
        : `Collateral "${releaseModal.title}" discharged & released.`);
      onReload();
    });
  };

  const exportRegisterCsv = () => {
    downloadCsv(
      'ritch-capital-collateral-register.csv',
      ['ID', 'Title', 'Category', 'SME', 'Facility', 'Serial/ID', 'OMV (KES)', 'Haircut %', 'FSV (KES)', 'Legal Status', 'MPSR Reg', 'Inspection', 'Status'],
      filteredAssets.map((a) => [
        a.id,
        a.title,
        a.asset_category,
        a.sme_name || '',
        a.facility_no || 'Unlinked',
        a.identifier_or_serial,
        (Number(a.valuation_cents || 0) / 100).toFixed(2),
        a.haircut_pct ?? 25,
        (Number(a.fsv_cents || 0) / 100).toFixed(2),
        a.pledgeable_legal_status,
        a.mpsr_reg_no || '',
        a.inspection_status || 'PENDING',
        a.status,
      ])
    );
  };

  const exportCoverageCsv = () => {
    downloadCsv(
      `ritch-capital-ltv-coverage-shock-${stressShockPct}pct.csv`,
      ['Facility No', 'Obligor', 'Product', 'Exposure (KES)', 'Perfected FSV (KES)', `Stressed FSV -${stressShockPct}% (KES)`, 'Stressed LTV %', 'Coverage Status', 'Shortfall (KES)'],
      stressedCoverage.rows.map((f) => [
        f.facility_no,
        f.obligor_name,
        f.product_family,
        (Number(f.outstanding_principal_cents || 0) / 100).toFixed(2),
        (Number(f.perfectedFsvCents || 0) / 100).toFixed(2),
        (Number(f.stressedFsvCents || 0) / 100).toFixed(2),
        f.stressedLtvPct !== null ? `${f.stressedLtvPct}%` : f.outstanding_principal_cents > 0 ? 'UNSECURED' : 'N/A',
        f.stressedStatus,
        (Number(f.stressedShortfallCents || 0) / 100).toFixed(2),
      ])
    );
  };

  const exportComplianceCsv = () => {
    const groups = complianceQueue === 'MPSR' ? complianceItems.pendingPerfection
      : complianceQueue === 'INSURANCE' ? complianceItems.insuranceAlerts
      : complianceQueue === 'INSPECTIONS' ? complianceItems.inspectionsAndRights
      : [...complianceItems.pendingPerfection, ...complianceItems.insuranceAlerts, ...complianceItems.inspectionsAndRights];
    const exceptionRows = [...new Map(groups.map((a) => [a.id, a])).values()]
      .map((a) => [
        a.id,
        a.title,
        a.sme_name || '',
        a.pledgeable_legal_status,
        a.mpsr_reg_no || 'MISSING',
        a.insurance_state,
        a.insurance_policy || 'NONE',
        a.insurance_expiry_date || '',
        a.inspection_status || 'PENDING',
        a.location || '',
      ]);
    downloadCsv(
      'ritch-capital-collateral-compliance-exceptions.csv',
      ['ID', 'Title', 'SME', 'Legal Status', 'MPSR Ref', 'Insurance State', 'Insurance Policy', 'Insurance Expiry', 'Inspection', 'Location'],
      exceptionRows
    );
  };

  const mpsrPerfectedCount =
    summary?.mpsrPerfectedCount ??
    assets.filter((a) => a.status === 'ACTIVE' && Boolean(String(a.mpsr_reg_no || '').trim())).length;

  return (
    <div className="space-y-6">
      {/* ===================================================================== */}
      {/* SUBMODULE 1: COLLATERAL REGISTER (assets:registry)                    */}
      {/* ===================================================================== */}
      {sub === 'registry' && (
        <div className="space-y-5">
          {revaluationRequests.length > 0 && (
            <section className="rounded-2xl border border-amber-200 bg-amber-50 p-4 shadow-sm" aria-label="Collateral revaluations awaiting approval">
              <h2 className="text-sm font-bold text-[#162E6E]">Collateral revaluations awaiting approval</h2>
              <p className="mt-0.5 text-xs text-slate-600">The asset keeps its current value until an approver applies the revaluation.</p>
              <div className="mt-3 space-y-3">
                {revaluationRequests.map((r) => {
                  let v: { title?: string; fromKes?: number; toKes?: number; fromHaircut?: number; toHaircut?: number; valuer?: string } = {};
                  try { v = JSON.parse(r.summary_json); } catch { v = {}; }
                  const mine = r.requested_by === user?.userId && !revalSelfOk;
                  return (
                    <div key={r.id} className="rounded-xl border border-amber-200 bg-white p-3">
                      <div className="font-semibold text-[#0F1B3D]">{v.title}</div>
                      <div className="text-xs text-slate-500">Requested by <span className="font-semibold text-slate-700">{r.requested_by_name}</span> · {String(r.requested_at).slice(0, 16).replace('T', ' ')} · Valuer: {v.valuer}{r.reason ? ` · ${r.reason}` : ''}</div>
                      <div className="mt-1 text-sm">Value: KES {Number(v.fromKes ?? 0).toLocaleString()} → <span className="font-semibold text-[#0B35A9]">KES {Number(v.toKes ?? 0).toLocaleString()}</span> · Haircut: {v.fromHaircut}% → {v.toHaircut}%</div>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {mine ? (
                          <span className="text-xs font-semibold text-amber-700">Waiting for another approver</span>
                        ) : canApprove ? (
                          <>
                            <button type="button" disabled={busyId === 'reval-' + r.id} onClick={() => decideRevaluation(r.id, 'APPROVE')} className="rounded-lg bg-[#162E6E] px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">Approve</button>
                            <button type="button" disabled={busyId === 'reval-' + r.id} onClick={() => decideRevaluation(r.id, 'REJECT')} className="rounded-lg border border-rose-300 px-3 py-1.5 text-xs font-bold text-rose-700 disabled:opacity-50">Reject</button>
                          </>
                        ) : (
                          <span className="text-xs text-slate-500">Waiting for an approver</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
          {/* Register Dedicated Header */}
          <div className="rounded-2xl bg-gradient-to-r from-[#162E6E] via-[#1E3F96] to-[#0149C5] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#7BE495]">
                  <Server className="h-3.5 w-3.5" />
                  Collateral Register &amp; Valuation Workbench
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Master Security Dossier, Haircuts &amp; Digital Infrastructure Rights
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Manage appraised OMV, Forced Sale Value (FSV) haircuts, legal assignability, attached instruments &amp; discharge guardrails.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canAdd && (
                  <button
                    type="button"
                    onClick={() => openRegisterForFacility()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#17803A] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#126430]"
                  >
                    <Plus className="h-3.5 w-3.5" /> Register Collateral / Right
                  </button>
                )}
                <button
                  type="button"
                  onClick={exportRegisterCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> Export Register CSV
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

          {/* Register-Only 4-Card KPI Strip */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Appraised OMV (Active)</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#162E6E]">
                {formatKes(summary?.totalAppraisedOmvCents || 0)}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">{summary?.activeAssets || 0} active pledged items</div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Eligible Liquidation FSV</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#17803A]">
                {formatKes(summary?.perfectedFsvCents || 0)}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">
                {summary?.totalAppraisedOmvCents
                  ? `${Math.round(((summary?.perfectedFsvCents || 0) / summary.totalAppraisedOmvCents) * 100)}% weighted realization`
                  : 'Haircutted perfected security'}
              </div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Assignability &amp; Covenants</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono-num text-xl font-extrabold text-[#0149C5]">
                  {(summary?.activeAssets || 0) - (summary?.nonAssignableCount || 0)}
                </span>
                <span className="text-xs font-semibold text-[#4A5878]">pledgeable</span>
              </div>
              <div className="mt-1 text-[11px] text-[#B42318] font-medium">
                {summary?.nonAssignableCount || 0} non-assignable rights (0% FSV)
              </div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Released &amp; Discharged</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#4A5878]">
                {summary?.releasedAssets || 0}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Settled &amp; formally discharged</div>
            </div>
          </div>

          {/* Interactive 8-Category Haircut & Valuation Tiles */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-xs font-extrabold uppercase tracking-wide text-[#162E6E]">
                  Asset Class Mix &amp; Standard FSV Haircut Policies
                </h2>
                <p className="text-[11px] text-[#4A5878]">
                  Click any asset class tile to filter the register below. Regulatory licences &amp; ASNs carry 100% haircut (0% FSV).
                </p>
              </div>
              {categoryFilter !== 'ALL' && (
                <button
                  type="button"
                  onClick={() => setCategoryFilter('ALL')}
                  className="rounded-lg border border-[#DCE4F2] px-2.5 py-1 text-[11px] font-semibold text-[#162E6E] hover:border-[#0149C5]"
                >
                  Clear Class Filter
                </button>
              )}
            </div>
            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
              {categoryStats.map((cat) => {
                const isSelected = categoryFilter === cat.value;
                return (
                  <button
                    key={cat.value}
                    type="button"
                    onClick={() => setCategoryFilter(isSelected ? 'ALL' : cat.value)}
                    className={`rounded-xl border p-3 text-left transition ${
                      isSelected
                        ? 'border-[#0149C5] bg-[#F1F6FF] ring-1 ring-[#0149C5]/30'
                        : 'border-[#DCE4F2] bg-[#F7F9FE] hover:border-[#0149C5]/60'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-xs font-bold text-[#162E6E]">{cat.shortLabel}</span>
                      <Badge tone={cat.assignable ? 'purple' : 'magenta'}>{cat.defaultHaircut}% HC</Badge>
                    </div>
                    <div className="mt-1.5 flex items-baseline justify-between font-mono-num text-[11px]">
                      <span className="font-bold text-[#0F1B3D]">{formatKes(cat.fsvCents)}</span>
                      <span className="text-[#4A5878]">{cat.count} item(s)</span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Search & Status Filters */}
          <div className="flex flex-wrap items-center gap-2.5 rounded-2xl border border-[#DCE4F2] bg-white p-3.5 text-xs">
            <div className="relative flex-1 min-w-[220px]">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#4A5878]" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search title, serial, MPSR no, SME, facility, location..."
                className="w-full rounded-xl border border-[#DCE4F2] py-2 pl-8 pr-3 text-xs focus:border-[#0149C5] focus:outline-none"
              />
            </div>
            <select
              value={legalFilter}
              onChange={(e) => setLegalFilter(e.target.value)}
              className="rounded-xl border border-[#DCE4F2] px-3 py-2 text-xs"
            >
              <option value="ALL">All Legal Statuses</option>
              <option value="PLEDGEABLE_PERFECTED">Perfected Pledgeable</option>
              <option value="LEGAL_REVIEW_PENDING">Legal Review Pending</option>
              <option value="NON_ASSIGNABLE_CONTRACTUAL_RIGHT">Non-Assignable Right</option>
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="rounded-xl border border-[#DCE4F2] px-3 py-2 text-xs"
            >
              <option value="ACTIVE">Active Security</option>
              <option value="RELEASED">Released / Discharged</option>
              <option value="ENFORCEMENT">In Enforcement</option>
              <option value="ALL">All Lifecycle States</option>
            </select>
          </div>

          {/* Split-Pane Master Register & 360° Security Dossier Inspector */}
          <div className="grid gap-5 lg:grid-cols-12">
            {/* Left 7 Cols */}
            <div className="lg:col-span-7 space-y-2.5">
              {filteredAssets.length === 0 ? (
                <div className="rounded-2xl border border-[#DCE4F2] bg-white p-10 text-center text-xs text-[#4A5878]">
                  No collateral items match your filters. Click <strong>+ Register Collateral / Right</strong> to add one.
                </div>
              ) : (
                filteredAssets.map((a) => {
                  const isSel = selectedAsset?.id === a.id;
                  const isNonAssignable = a.pledgeable_legal_status === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT';
                  return (
                    <button type="button" aria-pressed={isSel}
                      key={a.id}
                      onClick={() => setSelectedId(a.id)}
                      className={`w-full text-left cursor-pointer rounded-2xl border p-4 text-xs transition ${
                        isSel
                          ? 'border-[#0149C5] bg-[#F1F6FF] shadow-xs ring-1 ring-[#0149C5]/30'
                          : 'border-[#DCE4F2] bg-white hover:border-[#0149C5]/50'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone="purple">{a.asset_category.replace(/_/g, ' ')}</Badge>
                          <Badge
                            tone={
                              a.pledgeable_legal_status === 'PLEDGEABLE_PERFECTED'
                                ? 'teal'
                                : a.pledgeable_legal_status === 'LEGAL_REVIEW_PENDING'
                                  ? 'orange'
                                  : 'magenta'
                            }
                          >
                            {a.pledgeable_legal_status.replace(/_/g, ' ')}
                          </Badge>
                          {a.mpsr_missing && <Badge tone="red">MPSR Missing</Badge>}
                          {a.status === 'RELEASED' && <Badge tone="slate">RELEASED</Badge>}
                        </div>
                        {a.facility_no ? (
                          <span className="font-mono-num text-[11px] font-bold text-[#162E6E]">{a.facility_no}</span>
                        ) : (
                          <span className="text-[11px] text-[#4A5878]">Unlinked Pool</span>
                        )}
                      </div>

                      <div className="mt-2 text-sm font-bold text-[#0F1B3D]">{a.title}</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-3 text-[11px] text-[#4A5878]">
                        <span className="inline-flex items-center gap-1">
                          <Building2 className="h-3 w-3" /> <strong className="text-[#162E6E]">{a.sme_name}</strong>
                        </span>
                        <span className="font-mono-num">Serial/ID: {a.identifier_or_serial}</span>
                        {a.mpsr_reg_no && <span className="font-mono-num font-semibold text-[#17803A]">MPSR: {a.mpsr_reg_no}</span>}
                      </div>

                      <div className="mt-3 grid grid-cols-3 gap-2 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-2.5 text-[11px]">
                        <div>
                          <div className="text-[10px] text-[#4A5878]">Appraised OMV</div>
                          <div className="font-mono-num font-bold text-[#162E6E]">{formatKes(a.valuation_cents)}</div>
                        </div>
                        <div>
                          <div className="text-[10px] text-[#4A5878]">
                            {isNonAssignable ? 'Liquidation Value' : `FSV (${a.haircut_pct ?? 25}% haircut)`}
                          </div>
                          <div className={`font-mono-num font-bold ${isNonAssignable ? 'text-[#B42318]' : 'text-[#17803A]'}`}>
                            {isNonAssignable ? 'KES 0 (Covenant)' : formatKes(a.fsv_cents)}
                          </div>
                        </div>
                        <div className="text-right">
                          <div className="text-[10px] text-[#4A5878]">Insurance / Inspection</div>
                          <div className="mt-0.5 flex justify-end gap-1">
                            {a.insurance_state !== 'N/A' && (
                              <Badge tone={a.insurance_state === 'VALID' ? 'teal' : a.insurance_state === 'EXPIRING_SOON' ? 'gold' : 'red'}>
                                Ins: {a.insurance_state.replace('_', ' ')}
                              </Badge>
                            )}
                            <Badge tone={a.inspection_status === 'VERIFIED' ? 'teal' : a.inspection_status === 'DEFICIENT' ? 'red' : 'gold'}>
                              {a.inspection_status}
                            </Badge>
                          </div>
                        </div>
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            {/* Right 5 Cols: Sticky 360° Security Dossier Inspector */}
            <div className="lg:col-span-5">
              {selectedAsset ? (
                <div className="sticky top-4 space-y-4 rounded-2xl border border-[#DCE4F2] bg-white p-5 text-xs shadow-xs">
                  <div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone="purple">{selectedAsset.asset_category.replace(/_/g, ' ')}</Badge>
                      <Badge tone={selectedAsset.status === 'ACTIVE' ? 'green' : 'slate'}>{selectedAsset.status}</Badge>
                    </div>
                    <h2 className="mt-1.5 text-sm font-extrabold text-[#162E6E]">{selectedAsset.title}</h2>
                    <div className="text-[11px] text-[#4A5878]">
                      {selectedAsset.sme_name} ({selectedAsset.sme_id}) · <span className="font-mono-num">{selectedAsset.identifier_or_serial}</span>
                      {selectedAsset.facility_no && <span className="block">Linked facility {selectedAsset.facility_no}</span>}
                      {selectedAsset.registered_by_user_id && <span className="block">Registered by {selectedAsset.registered_by_user_id}</span>}
                    </div>
                  </div>

                  {/* OMV -> Haircut -> FSV Realization Bar */}
                  <div className="rounded-xl border border-[#17803A]/25 bg-[#F3FDF4] p-3">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-semibold text-[#126430]">FSV Realization vs. Appraised OMV</span>
                      <span className="font-mono-num font-bold text-[#17803A]">
                        {selectedAsset.pledgeable_legal_status === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT'
                          ? '0% (Non-Assignable)'
                          : `${Math.max(0, 100 - Number(selectedAsset.haircut_pct ?? 25))}% (${selectedAsset.haircut_pct ?? 25}% haircut)`}
                      </span>
                    </div>
                    <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-white/80">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-[#126430] to-[#0149C5]"
                        style={{
                          width: `${
                            selectedAsset.pledgeable_legal_status === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT'
                              ? 0
                              : Math.max(0, 100 - Number(selectedAsset.haircut_pct ?? 25))
                          }%`,
                        }}
                      />
                    </div>
                    <div className="mt-2 flex items-center justify-between font-mono-num text-[11px]">
                      <span className="text-[#4A5878]">OMV: {formatKes(selectedAsset.valuation_cents)}</span>
                      <span className="font-bold text-[#17803A]">FSV: {formatKes(selectedAsset.fsv_cents)}</span>
                    </div>
                  </div>

                  {/* Metadata Grid */}
                  <div className="grid grid-cols-2 gap-2.5 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3 text-[11px]">
                    <div>
                      <div className="text-[10px] uppercase text-[#4A5878]">MPSR / Lien Ref</div>
                      <div className="font-mono-num font-bold text-[#162E6E]">{selectedAsset.mpsr_reg_no || 'Not Registered'}</div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase text-[#4A5878]">Issuer / Counterparty</div>
                      <div className="font-semibold text-[#0F1B3D]">{selectedAsset.counterparty_or_issuer || 'N/A'}</div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase text-[#4A5878]">Insurance Policy</div>
                      <div className="font-mono-num font-semibold text-[#0F1B3D]">
                        {selectedAsset.insurance_policy || 'None'} {selectedAsset.insurance_expiry_date ? `(Exp ${selectedAsset.insurance_expiry_date})` : ''}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase text-[#4A5878]">Asset / Licence Expiry</div>
                      <div className="font-mono-num font-semibold text-[#0F1B3D]">{selectedAsset.expiry_date || 'Perpetual / N/A'}</div>
                    </div>
                    <div className="col-span-2">
                      <div className="inline-flex items-center gap-1 text-[10px] uppercase text-[#4A5878]">
                        <MapPin className="h-3 w-3" /> Location &amp; Last Inspection
                      </div>
                      <div className="font-medium text-[#0F1B3D]">
                        {selectedAsset.location || 'Not captured'} · Last inspected: {selectedAsset.last_inspected_at || 'Never'} ({selectedAsset.inspection_status})
                      </div>
                    </div>
                  </div>

                  {/* Linked Facility Selector */}
                  <div>
                    <label className="mb-1 block text-[10px] font-bold uppercase text-[#4A5878]">Linked Secured Facility</label>
                    <select
                      aria-label="Linked secured facility"
                      value={selectedAsset.facility_id || ''}
                      disabled={!canEdit || selectedAsset.status === 'RELEASED' || busyId === selectedAsset.id}
                      onChange={(e) =>
                        runAction(selectedAsset.id, async () => {
                          await apiFetch(`/credit/assets/${selectedAsset.id}`, {
                            method: 'PATCH',
                            body: JSON.stringify({ facilityId: e.target.value || null }),
                          });
                          onNotify('Updated collateral facility security link.');
                          onReload();
                        })
                      }
                      className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 text-xs"
                    >
                      <option value="">Unlinked (General SME Pool)</option>
                      {facilities
                        .filter((f) => f.obligor_id === selectedAsset.sme_id)
                        .map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.facility_no} — {f.product_family.replace(/_/g, ' ')} (Out: {formatKes(f.outstanding_principal_cents)})
                          </option>
                        ))}
                    </select>
                  </div>

                  {/* Action Buttons */}
                  {canEdit && selectedAsset.status !== 'RELEASED' && (
                    <div className="grid grid-cols-2 gap-2 border-y border-[#DCE4F2] py-3">
                      <button
                        type="button"
                        onClick={() => {
                          setRevalueModal(selectedAsset);
                          setRevalueForm({
                            valuationKes: Number(selectedAsset.valuation_cents || 0) / 100,
                            haircutPct: Number(selectedAsset.haircut_pct ?? 25),
                            valuerName: '',
                            notes: '',
                          });
                        }}
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#0149C5] px-3 py-2 font-semibold text-white hover:bg-[#013A9E]"
                      >
                        <TrendingUp className="h-3.5 w-3.5" /> Revalue (OMV/FSV)
                      </button>
                      <button
                        type="button"
                        onClick={() => openEvidence(selectedAsset, 'VALUATION_REPORT')}
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#162E6E] px-3 py-2 font-semibold text-white hover:bg-[#1E3F96]"
                      >
                        <FilePlus2 className="h-3.5 w-3.5" /> Attach Document
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setPerfectModal(selectedAsset);
                          setPerfectForm({
                            pledgeableLegalStatus:
                              selectedAsset.pledgeable_legal_status === 'LEGAL_REVIEW_PENDING'
                                ? 'PLEDGEABLE_PERFECTED'
                                : selectedAsset.pledgeable_legal_status,
                            mpsrRegNo: selectedAsset.mpsr_reg_no || '',
                            notes: '',
                          });
                        }}
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-semibold text-[#162E6E] hover:border-[#0149C5]"
                      >
                        <ShieldCheck className="h-3.5 w-3.5" /> MPSR / Legal
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setReleaseModal(selectedAsset);
                          setReleaseForm({ reason: '', forceOverride: false });
                        }}
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 font-semibold text-rose-700 hover:bg-rose-100"
                      >
                        <LockOpen className="h-3.5 w-3.5" /> Discharge Asset
                      </button>
                    </div>
                  )}

                  {/* Attached Documents */}
                  <div className="space-y-1.5">
                    <div className="font-bold text-[#162E6E]">Security Documents ({(selectedAsset.documents || []).length})</div>
                    {(selectedAsset.documents || []).length === 0 ? (
                      <p className="text-[11px] text-[#4A5878]">No valuation, MPSR, or insurance certificates attached yet.</p>
                    ) : (
                      <div className="space-y-1.5">
                        {documentFiles(selectedAsset)}
                      </div>
                    )}
                  </div>

                  {/* Lifecycle Audit Timeline */}
                  <div className="space-y-1.5">
                    <div className="font-bold text-[#162E6E]">Audited Lifecycle History ({(selectedAsset.events || []).length})</div>
                    <div className="max-h-48 space-y-2 overflow-y-auto pr-1">
                      {(selectedAsset.events || []).length === 0 ? (
                        <p className="text-[11px] text-[#4A5878]">No lifecycle events recorded yet.</p>
                      ) : (
                        selectedAsset.events.map((ev: any) => (
                          <div key={ev.id} className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-2.5">
                            <div className="flex items-center justify-between gap-2 text-[10px]">
                              <Badge tone={ev.event_type === 'RELEASED' ? 'magenta' : ev.event_type === 'LEGAL_PERFECTION' ? 'teal' : 'purple'}>
                                {ev.event_type.replace(/_/g, ' ')}
                              </Badge>
                              <span className="font-mono-num text-[#4A5878]">{String(ev.created_at || '').replace('T', ' ').slice(0, 16)}</span>
                            </div>
                            {ev.new_value && (
                              <div className="mt-1 font-mono-num text-[11px] font-bold text-[#162E6E]">{ev.new_value}</div>
                            )}
                            <p className="mt-0.5 text-[11px] text-[#0F1B3D]">{ev.notes}</p>
                            <div className="mt-0.5 text-[10px] text-[#4A5878]">By {ev.actor_name}</div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="rounded-2xl border border-[#DCE4F2] bg-white p-8 text-center text-xs text-[#4A5878]">
                  Select a collateral item on the left to inspect valuations, attached instruments, and lifecycle history.
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SUBMODULE 2: FACILITY COVERAGE & LTV (assets:coverage)                */}
      {/* ===================================================================== */}
      {sub === 'coverage' && (
        <div className="space-y-5">
          {/* Coverage Dedicated Header */}
          <div className="rounded-2xl bg-gradient-to-r from-[#126430] via-[#126430] to-[#162E6E] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#7BE495]">
                  <Activity className="h-3.5 w-3.5" />
                  Facility Security Coverage &amp; LTV Stress Workbench
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Loan-to-Value (FSV) Coverage Matrix &amp; Market Shock Simulator
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Simulate liquidation stress haircuts across perfected FSV collateral, spot &gt;80% LTV covenant breaches, and pledge shortfall cover.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canAdd && (
                  <button
                    type="button"
                    onClick={() => openRegisterForFacility()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#17803A] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#126430]"
                  >
                    <Plus className="h-3.5 w-3.5" /> Pledge Collateral to Facility
                  </button>
                )}
                <button
                  type="button"
                  onClick={exportCoverageCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> Export LTV Matrix CSV
                </button>
              </div>
            </div>
          </div>

          {/* Coverage-Only 4-Card KPI Strip (updates live with Stress Simulator) */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">
                {stressShockPct > 0 ? `Stressed LTV (-${stressShockPct}% Shock)` : 'Portfolio Weighted LTV (vs FSV)'}
              </div>
              <div
                className={`mt-1 font-mono-num text-xl font-extrabold ${
                  (stressedCoverage.portfolioStressedLtv || 0) > 80 ? 'text-[#B42318]' : 'text-[#17803A]'
                }`}
              >
                {stressedCoverage.portfolioStressedLtv !== null ? `${stressedCoverage.portfolioStressedLtv}%` : 'N/A'}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Covenant target threshold &lt;= 80.0% LTV</div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Total Secured Facility Book</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#162E6E]">
                {formatKes(stressedCoverage.totalExposureCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">{stressedCoverage.allRowsCount} active / overdue facilities</div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Net FSV Security Buffer</div>
              <div
                className={`mt-1 font-mono-num text-xl font-extrabold ${
                  stressedCoverage.netBufferCents >= 0 ? 'text-[#17803A]' : 'text-[#B42318]'
                }`}
              >
                {stressedCoverage.netBufferCents >= 0 ? '+' : '-'}
                {formatKes(Math.abs(stressedCoverage.netBufferCents))}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">
                Perfected FSV: {formatKes(stressedCoverage.totalStressedFsvCents)}
              </div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Under-Secured / Top-Up Needed</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono-num text-xl font-extrabold text-[#0149C5]">
                  {stressedCoverage.underSecuredCount}
                </span>
                <Badge tone={stressedCoverage.covenantBreachCount > 0 ? 'red' : 'teal'}>
                  {stressedCoverage.covenantBreachCount} &gt;80% LTV
                </Badge>
              </div>
              <div className="mt-1 font-mono-num text-[11px] font-semibold text-[#B42318]">
                Shortfall: {formatKes(stressedCoverage.totalTopUpRequiredCents)}
              </div>
            </div>
          </div>

          {/* Interactive Haircut & Valuation Stress Simulator */}
          <div className="rounded-2xl border border-[#17803A]/30 bg-gradient-to-br from-[#F3FDF4] to-white p-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-xs font-extrabold text-[#162E6E]">
                  <Sliders className="h-4 w-4 text-[#17803A]" />
                  Interactive Market Valuation &amp; Liquidation Stress Simulator
                </div>
                <p className="mt-0.5 text-[11px] text-[#4A5878]">
                  Apply a portfolio-wide valuation shock on top of existing asset haircuts to preview LTV migration without mutating saved valuations.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {STRESS_PRESETS.map((p) => (
                  <button
                    key={p.shock}
                    type="button"
                    onClick={() => setStressShockPct(p.shock)}
                    className={`rounded-xl border px-3 py-1.5 text-xs font-semibold transition ${
                      stressShockPct === p.shock
                        ? 'border-[#17803A] bg-[#17803A] text-white'
                        : 'border-[#DCE4F2] bg-white text-[#162E6E] hover:border-[#17803A]'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-4">
              <div className="flex-1 min-w-[240px]">
                <div className="mb-1 flex items-center justify-between text-[11px] font-bold text-[#162E6E]">
                  <span>Custom FSV Stress Haircut Shock</span>
                  <span className="font-mono-num text-[#B42318]">-{stressShockPct}% Additional FSV Drop</span>
                </div>
                <input
                  type="range"
                  aria-label="Custom FSV stress shock"
                  min={0}
                  max={50}
                  step={5}
                  value={stressShockPct}
                  onChange={(e) => setStressShockPct(Number(e.target.value))}
                  className="w-full accent-[#17803A]"
                />
              </div>
              <div className="flex flex-wrap gap-3 text-[11px]">
                <div className="rounded-xl border border-[#DCE4F2] bg-white px-3 py-2">
                  <div className="text-[#4A5878]">Covenant Breaches (&gt;80%)</div>
                  <div className="font-mono-num text-sm font-extrabold text-[#B42318]">{stressedCoverage.covenantBreachCount} facilities</div>
                </div>
                <div className="rounded-xl border border-[#DCE4F2] bg-white px-3 py-2">
                  <div className="text-[#4A5878]">FSV top-up for 80% LTV</div>
                  <div className="font-mono-num text-sm font-extrabold text-[#0149C5]">
                    {formatKes(stressedCoverage.covenantTopUpCents)}
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Filter & Search Bar for Facility Matrix */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {(['ALL', 'UNDER_SECURED', 'UNSECURED', 'ADEQUATE'] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setCoverageFilter(st)}
                    className={`rounded-full border px-3 py-1 text-xs font-semibold transition ${
                      coverageFilter === st
                        ? 'border-[#162E6E] bg-[#162E6E] text-white'
                        : 'border-[#DCE4F2] bg-[#F7F9FE] text-[#4A5878] hover:border-[#0149C5]'
                    }`}
                  >
                    {st === 'ALL' ? 'All Facilities' : st.replace('_', ' ')}
                  </button>
                ))}
              </div>
              <div className="relative min-w-[230px]">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#4A5878]" />
                <input
                  value={coverageSearch}
                  onChange={(e) => setCoverageSearch(e.target.value)}
                  placeholder="Search facility no, obligor, product..."
                  className="w-full rounded-xl border border-[#DCE4F2] py-1.5 pl-8 pr-3 text-xs focus:border-[#17803A] focus:outline-none"
                />
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[10px] uppercase text-[#4A5878]">
                    <th className="px-3 py-2.5">Facility / Obligor</th>
                    <th className="px-3 py-2.5">Pledged Security</th>
                    <th className="px-3 py-2.5 text-right">Exposure</th>
                    <th className="px-3 py-2.5 text-right">
                      {stressShockPct > 0 ? `Stressed FSV (-${stressShockPct}%)` : 'Perfected FSV'}
                    </th>
                    <th className="px-3 py-2.5">LTV Gauge &amp; Buffer</th>
                    <th className="px-3 py-2.5">Adequacy</th>
                    <th className="px-3 py-2.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#DCE4F2]">
                  {stressedCoverage.rows.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-xs text-[#4A5878]">
                        No facilities match this coverage filter.
                      </td>
                    </tr>
                  ) : (
                    stressedCoverage.rows.map((f) => {
                      const gaugePct = Math.min(100, Math.round(f.stressedLtvPct ?? (f.outstanding_principal_cents > 0 ? 100 : 0)));
                      const barColor =
                        f.isCovenantBreach
                          ? 'bg-[#B42318]'
                          : Number(f.stressedLtvPct) > 60
                            ? 'bg-[#F59E0B]'
                            : 'bg-[#17803A]';
                      return (
                        <tr key={f.id} className="hover:bg-[#F7F9FE]/60">
                          <td className="px-3 py-3">
                            <div className="font-mono-num font-bold text-[#162E6E]">{f.facility_no}</div>
                            <div className="text-[11px] text-[#4A5878]">{f.obligor_name}</div>
                            <div className="mt-1">
                              <Badge tone="purple">{f.product_family.replace(/_/g, ' ')}</Badge>
                            </div>
                          </td>
                          <td className="px-3 py-3">
                            <div className="flex flex-wrap gap-1 max-w-[220px]">
                              {f.linkedAssets.length === 0 ? (
                                <span className="text-[11px] text-[#4A5878]">No pledged assets</span>
                              ) : (
                                f.linkedAssets.map((a: any) => (
                                  <span
                                    key={a.id}
                                    className="rounded-lg border border-[#DCE4F2] bg-[#F7F9FE] px-2 py-0.5 text-[10px] font-semibold text-[#162E6E]"
                                    title={`${a.title} · ${a.identifier_or_serial} (${a.pledgeable_legal_status.replace(/_/g, ' ')})`}
                                  >
                                    {a.asset_category.replace(/_/g, ' ')}
                                  </span>
                                ))
                              )}
                            </div>
                            {f.pendingPerfectionCount > 0 && (
                              <div className="mt-1 text-[10px] font-medium text-[#0149C5]">
                                +{f.pendingPerfectionCount} awaiting perfection ({formatKes(f.pendingFsvCents)})
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-3 text-right font-mono-num font-bold text-[#0F1B3D]">
                            {formatKes(f.outstanding_principal_cents)}
                          </td>
                          <td className="px-3 py-3 text-right font-mono-num">
                            <div className="font-bold text-[#17803A]">{formatKes(f.stressedFsvCents)}</div>
                            {stressShockPct > 0 && (
                              <div className="text-[10px] text-[#4A5878]">Base: {formatKes(f.perfectedFsvCents)}</div>
                            )}
                          </td>
                          <td className="px-3 py-3 min-w-[160px]">
                            <div className="flex items-center justify-between font-mono-num text-[11px]">
                              <span className="font-bold text-[#162E6E]">
                                {f.stressedLtvPct !== null ? `${f.stressedLtvPct}% LTV` : f.outstanding_principal_cents > 0 ? 'UNSECURED' : 'N/A'}
                              </span>
                              <span className="text-[10px] text-[#4A5878]">
                                {f.stressedRatio !== null ? `${f.stressedRatio.toFixed(2)}×` : 'N/A'}
                              </span>
                            </div>
                            <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-[#DCE4F2]">
                              <div className={`h-full rounded-full transition-all ${barColor}`} style={{ width: `${gaugePct}%` }} />
                            </div>
                            {f.stressedShortfallCents > 0 ? (
                              <div className="mt-1 font-mono-num text-[10px] font-semibold text-[#B42318]">
                                Shortfall: {formatKes(f.stressedShortfallCents)}
                              </div>
                            ) : (
                              <div className="mt-1 font-mono-num text-[10px] text-[#17803A]">
                                Buffer: +{formatKes(f.stressedBufferCents)}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-3">
                            <Badge
                              tone={
                                f.stressedStatus === 'ADEQUATE' || f.stressedStatus === 'SETTLED'
                                  ? 'teal'
                                  : f.stressedStatus === 'UNDER_SECURED'
                                    ? 'orange'
                                    : 'red'
                              }
                            >
                              {f.stressedStatus.replace('_', ' ')}
                            </Badge>
                          </td>
                          <td className="px-3 py-3 text-right">
                            {f.obligor_type === 'SME' ? canAdd && (
                              <button
                                type="button"
                                onClick={() => openRegisterForFacility(f.obligor_id, f.id)}
                                className="rounded-lg bg-[#0149C5] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#013A9E]"
                              >
                                + Pledge Collateral
                              </button>
                            ) : (
                              <span className="text-[10px] text-[#4A5878]">Individual PG</span>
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
        </div>
      )}

      {/* ===================================================================== */}
      {/* SUBMODULE 3: PERFECTION, MPSR & INSURANCE (assets:compliance)         */}
      {/* ===================================================================== */}
      {sub === 'compliance' && (
        <div className="space-y-5">
          {/* Perfection & Compliance Dedicated Header */}
          <div className="rounded-2xl bg-gradient-to-r from-[#162E6E] via-[#0B3FA8] to-[#0149C5] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#7BE495]">
                  <Scale className="h-3.5 w-3.5" />
                  Legal Perfection, Kenya eCitizen MPSR &amp; Physical Safeguards
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Perfection Queue, Insurance Expiry Radar &amp; Site Inspections
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Record MPSR filing references, insurance renewals and site inspections against each collateral record.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={exportComplianceCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#17803A] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#126430]"
                >
                  <Download className="h-3.5 w-3.5" /> Export Exceptions CSV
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

          {/* Compliance-Only 4-Card KPI Strip */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">eCitizen MPSR Perfected Liens</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#17803A]">{mpsrPerfectedCount}</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Active liens registered under MPSR Act</div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Pending Perfection / Missing MPSR</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono-num text-xl font-extrabold text-[#0149C5]">
                  {complianceItems.pendingPerfection.length}
                </span>
                <Badge tone={(summary?.missingMpsrCount || 0) > 0 ? 'red' : 'teal'}>
                  {summary?.missingMpsrCount || 0} No MPSR
                </Badge>
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Requires legal notice filing</div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Insurance Cover Alerts</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#B42318]">
                {summary?.insuranceAlertCount || 0}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Missing, expired, or expiring &le;60 days</div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Site Inspections Pending / Deficient</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono-num text-xl font-extrabold text-[#162E6E]">
                  {summary?.pendingInspectionCount || 0}
                </span>
                {(summary?.deficientInspectionCount || 0) > 0 && (
                  <Badge tone="red">{summary?.deficientInspectionCount} Deficient</Badge>
                )}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">
                {summary?.verifiedInspectionCount ?? 0} verified site serials
              </div>
            </div>
          </div>

          {/* Focused Compliance Filter & Search */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#DCE4F2] bg-white p-3.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {[
                { id: 'ALL', label: 'All Exceptions' },
                { id: 'MPSR', label: `MPSR & Perfection (${complianceItems.pendingPerfection.length})` },
                { id: 'INSURANCE', label: `Insurance Cover (${complianceItems.insuranceAlerts.length})` },
                { id: 'INSPECTIONS', label: `Inspections & Covenants (${complianceItems.inspectionsAndRights.length})` },
              ].map((q) => (
                <button
                  key={q.id}
                  type="button"
                  onClick={() => setComplianceQueue(q.id as any)}
                  className={`rounded-full border px-3 py-1 text-xs font-semibold transition ${
                    complianceQueue === q.id
                      ? 'border-[#B42318] bg-[#B42318] text-white'
                      : 'border-[#DCE4F2] bg-[#F7F9FE] text-[#4A5878] hover:border-[#B42318]'
                  }`}
                >
                  {q.label}
                </button>
              ))}
            </div>
            <div className="relative min-w-[230px]">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#4A5878]" />
              <input
                value={complianceSearch}
                onChange={(e) => setComplianceSearch(e.target.value)}
                placeholder="Filter alerts by SME, MPSR, policy, site..."
                className="w-full rounded-xl border border-[#DCE4F2] py-1.5 pl-8 pr-3 text-xs focus:border-[#B42318] focus:outline-none"
              />
            </div>
          </div>

          {/* Queue 1: Legal Perfection & Missing MPSR */}
          {(complianceQueue === 'ALL' || complianceQueue === 'MPSR') && (
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Scale className="h-4 w-4 text-[#0149C5]" />
                  <h2 className="text-sm font-extrabold text-[#162E6E]">
                    Pending Legal Perfection &amp; Kenya eCitizen MPSR Filings ({complianceItems.pendingPerfection.length})
                  </h2>
                </div>
                <Badge tone="orange">Movable Property Security Rights Act</Badge>
              </div>
              {complianceItems.pendingPerfection.length === 0 ? (
                <p className="rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-xs text-emerald-800">
                  All pledgeable collateral items are legally perfected with active MPSR notices recorded.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {complianceItems.pendingPerfection.map((a) => (
                    <div key={a.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#F59E0B]/40 bg-[#FFF7ED] p-4 text-xs">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone="orange">{a.pledgeable_legal_status.replace(/_/g, ' ')}</Badge>
                          {a.mpsr_missing && <Badge tone="red">MPSR Number Missing</Badge>}
                          {a.facility_no && <Badge tone="purple">{a.facility_no}</Badge>}
                        </div>
                        <div className="mt-1 font-bold text-[#0F1B3D]">{a.title} ({a.sme_name})</div>
                        <div className="text-[11px] text-[#4A5878]">
                          Serial: <span className="font-mono-num">{a.identifier_or_serial}</span> · OMV {formatKes(a.valuation_cents)} · Potential FSV {formatKes(a.fsv_cents)}
                        </div>
                        {a.documents?.length > 0 && <details className="mt-2"><summary className="cursor-pointer font-semibold">Security documents ({a.documents.length})</summary>{documentFiles(a)}</details>}
                      </div>
                      {canEdit && (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => openEvidence(a, 'MPSR_CERTIFICATE')}
                            className="rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-semibold text-[#162E6E] hover:border-[#0149C5]"
                          >
                            Attach Cert
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setPerfectModal(a);
                              setPerfectForm({
                                pledgeableLegalStatus: 'PLEDGEABLE_PERFECTED',
                                mpsrRegNo: a.mpsr_reg_no || '',
                                notes: '',
                              });
                            }}
                            className="rounded-xl bg-[#162E6E] px-3.5 py-2 font-bold text-white hover:bg-[#1E3F96]"
                          >
                            Perfect &amp; Record MPSR
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Queue 2: Insurance Gaps & Expiring Cover */}
          {(complianceQueue === 'ALL' || complianceQueue === 'INSURANCE') && (
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 text-[#B42318]" />
                  <h2 className="text-sm font-extrabold text-[#162E6E]">
                    Insurance Cover Gaps &amp; Upcoming Renewals ({complianceItems.insuranceAlerts.length})
                  </h2>
                </div>
                <Badge tone="magenta">Loss-Payee Endorsement</Badge>
              </div>
              {complianceItems.insuranceAlerts.length === 0 ? (
                <p className="rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-xs text-emerald-800">
                  All insurable physical collateral carries active all-risks cover assigned to MKASH.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {complianceItems.insuranceAlerts.map((a) => (
                    <div key={a.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50/70 p-4 text-xs">
                      <div>
                        <div className="flex items-center gap-1.5">
                          <Badge tone={a.insurance_state === 'EXPIRING_SOON' ? 'gold' : 'red'}>
                            INSURANCE {a.insurance_state.replace('_', ' ')}
                          </Badge>
                          <span className="font-mono-num font-bold text-[#162E6E]">{a.insurance_policy || 'No Policy On File'}</span>
                        </div>
                        <div className="mt-1 font-bold text-[#0F1B3D]">{a.title} ({a.sme_name})</div>
                        <div className="text-[11px] text-[#4A5878]">
                          Policy Expiry: {a.insurance_expiry_date || 'N/A'} · Insured Asset OMV: {formatKes(a.valuation_cents)}
                        </div>
                        {a.documents?.length > 0 && <details className="mt-2"><summary className="cursor-pointer font-semibold">Security documents ({a.documents.length})</summary>{documentFiles(a)}</details>}
                      </div>
                      {canEdit && (
                        <div className="flex gap-2"><button type="button" className="rounded-xl border px-3 py-2" onClick={() => openEvidence(a, 'INSURANCE_POLICY')}>Attach Policy</button>
                        <button
                          type="button"
                          onClick={() => {
                            setInsuranceModal(a);
                            setInsuranceForm({
                              insurancePolicy: a.insurance_policy || '',
                              insuranceExpiryDate: a.insurance_expiry_date || '',
                              expiryDate: a.expiry_date || '',
                              notes: '',
                            });
                          }}
                          className="rounded-xl bg-[#0149C5] px-3.5 py-2 font-bold text-white hover:bg-[#013A9E]"
                        >
                          Update Insurance Cover
                        </button></div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Queue 3: Physical Site Inspections & Regulatory Covenants */}
          {(complianceQueue === 'ALL' || complianceQueue === 'INSPECTIONS') && (
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <ClipboardCheck className="h-4 w-4 text-[#17803A]" />
                  <h2 className="text-sm font-extrabold text-[#162E6E]">
                    Physical Site Inspections &amp; Non-Assignable Regulatory Covenants ({complianceItems.inspectionsAndRights.length})
                  </h2>
                </div>
                <Badge tone="teal">Field Verification</Badge>
              </div>
              {complianceItems.inspectionsAndRights.length === 0 ? (
                <p className="rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-xs text-emerald-800">
                  All physical security sites have verified serial inspections on record.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {complianceItems.inspectionsAndRights.map((a) => (
                    <div key={a.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 text-xs">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone="purple">{a.asset_category.replace(/_/g, ' ')}</Badge>
                          <Badge tone={a.pledgeable_legal_status === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT' ? 'magenta' : 'gold'}>
                            {a.pledgeable_legal_status.replace(/_/g, ' ')}
                          </Badge>
                          <Badge tone={a.inspection_status === 'VERIFIED' ? 'teal' : a.inspection_status === 'DEFICIENT' ? 'red' : 'orange'}>
                            Inspection: {a.inspection_status}
                          </Badge>
                        </div>
                        <div className="mt-1 font-bold text-[#0F1B3D]">{a.title} ({a.sme_name})</div>
                        <div className="text-[11px] text-[#4A5878]">
                          Expiry: {a.expiry_date || 'N/A'} · Location: {a.location || 'Not captured'}
                        </div>
                        {a.documents?.length > 0 && <details className="mt-2"><summary className="cursor-pointer font-semibold">Security documents ({a.documents.length})</summary>{documentFiles(a)}</details>}
                      </div>
                      {canEdit && (
                        <button
                          type="button"
                          onClick={() => {
                            setInspectModal(a);
                            setInspectForm({
                              inspectionStatus: 'VERIFIED',
                              location: a.location || '',
                              notes: '',
                            });
                          }}
                          className="rounded-xl bg-[#17803A] px-3.5 py-2 font-semibold text-white hover:bg-[#126430]"
                        >
                          Log Inspection
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL 1: REGISTER COLLATERAL                                          */}
      {/* ===================================================================== */}
      {registerOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
          <div className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#162E6E]">Register Collateral / Infrastructure Right</h3>
              <button type="button" aria-label="Close modal" onClick={() => setRegisterOpen(false)} className="text-[#4A5878] hover:text-[#162E6E]">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleRegisterSubmit} className="mt-4 space-y-3 text-xs">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">SME / Borrower</label>
                  <select
                    required
                    aria-label="SME borrower"
                    value={regForm.smeId}
                    onChange={(e) => setRegForm({ ...regForm, smeId: e.target.value, facilityId: '' })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  >
                    <option value="">Select borrower</option>
                    {smes.map((s) => (
                      <option key={s.id} value={s.id}>{s.trading_name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">{sub === 'coverage' ? 'Linked Facility' : 'Linked Facility (Optional)'}</label>
                  <select
                    required={sub === 'coverage'}
                    value={regForm.facilityId}
                    onChange={(e) => setRegForm({ ...regForm, facilityId: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  >
                    <option value="">{sub === 'coverage' ? 'Select a facility' : 'General SME Security Pool (Unlinked)'}</option>
                    {smeFacilitiesForReg.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.facility_no} — {f.product_family.replace(/_/g, ' ')}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Asset Category</label>
                  <select
                    value={regForm.assetCategory}
                    onChange={(e) => {
                      const cat = ASSET_CATEGORIES.find((c) => c.value === e.target.value);
                      const isReg = ['ISP_LICENCE', 'ASN_NUMBER'].includes(e.target.value);
                      setRegForm({
                        ...regForm,
                        assetCategory: e.target.value,
                        haircutPct: cat?.defaultHaircut ?? 25,
                        pledgeableLegalStatus: isReg ? 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT' : 'LEGAL_REVIEW_PENDING',
                      });
                    }}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  >
                    {ASSET_CATEGORIES.map((c) => (
                      <option key={c.value} value={c.value}>{c.label}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Legal Perfection Status</label>
                  <select
                    disabled={regForm.assetCategory === 'ISP_LICENCE' || regForm.assetCategory === 'ASN_NUMBER'}
                    value={regForm.pledgeableLegalStatus}
                    onChange={(e) => setRegForm({ ...regForm, pledgeableLegalStatus: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  >
                    <option value="PLEDGEABLE_PERFECTED">Pledgeable — Perfected</option>
                    <option value="LEGAL_REVIEW_PENDING">Legal Review / MPSR Pending</option>
                    <option value="NON_ASSIGNABLE_CONTRACTUAL_RIGHT">Non-Assignable Regulatory Right (0% FSV)</option>
                  </select>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Asset / Right Title</label>
                  <input
                    required
                    value={regForm.title}
                    onChange={(e) => setRegForm({ ...regForm, title: e.target.value })}
                    placeholder="e.g., 8x Huawei Core DWDM Optical Switches"
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Serial / Title / Licence No.</label>
                  <input
                    required
                    value={regForm.identifierOrSerial}
                    onChange={(e) => setRegForm({ ...regForm, identifierOrSerial: e.target.value })}
                    placeholder="e.g., HW-DWDM-99012"
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Appraised OMV (KES)</label>
                  <input
                    type="number"
                    min="0.01" step="0.01"
                    required
                    value={regForm.valuationKes}
                    onChange={(e) => setRegForm({ ...regForm, valuationKes: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">FSV Haircut (%)</label>
                  <NumberField
                    type="number"
                    min={0}
                    max={100} step="any" required
                    value={regForm.haircutPct}
                    onChange={(e) => setRegForm({ ...regForm, haircutPct: Number(e.target.value) })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
                <div className="rounded-xl border border-[#17803A]/30 bg-[#F3FDF4] px-3 py-2">
                  <div className="text-[10px] font-bold uppercase text-[#126430]">Computed FSV</div>
                  <div className="mt-0.5 font-mono-num text-sm font-extrabold text-[#17803A]">
                    KES {regFsvPreview.toLocaleString()}
                  </div>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">eCitizen MPSR Reg No.</label>
                  <input
                    value={regForm.mpsrRegNo}
                    onChange={(e) => setRegForm({ ...regForm, mpsrRegNo: e.target.value })}
                    placeholder="MPSR-KE-2026-..."
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Insurance Policy No.</label>
                  <input
                    value={regForm.insurancePolicy}
                    onChange={(e) => setRegForm({ ...regForm, insurancePolicy: e.target.value })}
                    placeholder="e.g., JUB-ALLRISK-8821"
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Insurance Expiry</label>
                  <input
                    type="date"
                    value={regForm.insuranceExpiryDate}
                    onChange={(e) => setRegForm({ ...regForm, insuranceExpiryDate: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Issuer / Custodian</label>
                  <input
                    value={regForm.counterpartyOrIssuer}
                    onChange={(e) => setRegForm({ ...regForm, counterpartyOrIssuer: e.target.value })}
                    placeholder="e.g., iColo / CAK"
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Physical Location</label>
                  <input
                    value={regForm.location}
                    onChange={(e) => setRegForm({ ...regForm, location: e.target.value })}
                    placeholder="Nairobi / Mombasa Rd"
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Asset / Licence Expiry</label>
                  <input
                    type="date"
                    value={regForm.expiryDate}
                    onChange={(e) => setRegForm({ ...regForm, expiryDate: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Legal / Technical Notes</label>
                <textarea
                  rows={2}
                  value={regForm.notes}
                  onChange={(e) => setRegForm({ ...regForm, notes: e.target.value })}
                  placeholder="Chattel mortgage conditions, custodian confirmation, or valuation basis..."
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setRegisterOpen(false)} className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]">
                  Cancel
                </button>
                <button type="submit" disabled={busyId === 'register'} className="rc-btn-primary rounded-xl px-4 py-2 font-bold">
                  Register Collateral
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 2: PERFECT LIEN & RECORD MPSR */}
      {perfectModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#162E6E]">Legal Perfection &amp; MPSR Filing</h3>
              <button type="button" aria-label="Close perfect dialog" onClick={() => setPerfectModal(null)} className="text-[#4A5878]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handlePerfectSubmit} className="mt-4 space-y-3 text-xs">
              <div className="rounded-xl bg-[#F7F9FE] p-3 font-bold text-[#162E6E]">{perfectModal.title}</div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Legal Perfection Status</label>
                <select
                  value={perfectForm.pledgeableLegalStatus}
                  onChange={(e) => setPerfectForm({ ...perfectForm, pledgeableLegalStatus: e.target.value as any })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                >
                  <option value="PLEDGEABLE_PERFECTED">PLEDGEABLE PERFECTED (Counts in FSV/LTV)</option>
                  <option value="LEGAL_REVIEW_PENDING">LEGAL REVIEW PENDING</option>
                  <option value="NON_ASSIGNABLE_CONTRACTUAL_RIGHT">NON-ASSIGNABLE RIGHT (0% FSV)</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Kenya eCitizen MPSR / Charge Registration No.</label>
                <input
                  value={perfectForm.mpsrRegNo}
                  onChange={(e) => setPerfectForm({ ...perfectForm, mpsrRegNo: e.target.value })}
                  placeholder="e.g., MPSR-KE-2026-10942"
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Legal Counsel Verification Notes</label>
                <textarea
                  rows={2}
                  value={perfectForm.notes}
                  onChange={(e) => setPerfectForm({ ...perfectForm, notes: e.target.value })}
                  placeholder="e.g., MPSR initial notice registered; priority search confirmed no competing liens."
                  className="w-full rounded-xl border border-[#DCE4F2] p-2.5"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setPerfectModal(null)} className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]">Cancel</button>
                <button type="submit" disabled={busyId === perfectModal.id} className="rounded-xl bg-[#162E6E] px-4 py-2 font-bold text-white hover:bg-[#1E3F96]">
                  Save Perfection
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 3: REVALUATION (OMV & FSV HAIRCUT) */}
      {revalueModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#162E6E]">Log Collateral Revaluation</h3>
              <button type="button" aria-label="Close modal" onClick={() => setRevalueModal(null)} className="text-[#4A5878]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handleRevalueSubmit} className="mt-4 space-y-3 text-xs">
              <div className="rounded-xl bg-[#F7F9FE] p-3 font-bold text-[#162E6E]">{revalueModal.title}</div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">New Appraised OMV (KES)</label>
                  <NumberField
                    type="number"
                    min="0.01" step="0.01"
                    required
                    value={revalueForm.valuationKes}
                    onChange={(e) => setRevalueForm({ ...revalueForm, valuationKes: Number(e.target.value) })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Haircut (%)</label>
                  <NumberField
                    type="number"
                    min={0}
                    max={100} step="any" required
                    value={revalueForm.haircutPct}
                    onChange={(e) => setRevalueForm({ ...revalueForm, haircutPct: Number(e.target.value) })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
              </div>
              <div className="rounded-xl border border-[#17803A]/30 bg-[#F3FDF4] p-2.5 font-mono-num text-[#126430]">
                New Computed FSV:{' '}
                <strong>
                  KES{' '}
                  {(revalueModal.pledgeable_legal_status === 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT'
                    ? 0
                    : Math.round(Math.round(revalueForm.valuationKes * 100) * (100 - revalueForm.haircutPct) / 100) / 100
                  ).toLocaleString()}
                </strong>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Accredited Valuer Firm</label>
                <input
                  required
                  value={revalueForm.valuerName}
                  onChange={(e) => setRevalueForm({ ...revalueForm, valuerName: e.target.value })}
                  placeholder="e.g., Knight Frank Kenya / Regent Valuers"
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Valuation Notes</label>
                <textarea
                  rows={2}
                  value={revalueForm.notes}
                  onChange={(e) => setRevalueForm({ ...revalueForm, notes: e.target.value })}
                  placeholder="Report ref & depreciation commentary..."
                  className="w-full rounded-xl border border-[#DCE4F2] p-2.5"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setRevalueModal(null)} className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]">Cancel</button>
                <button type="submit" disabled={busyId === revalueModal.id} className="rounded-xl bg-[#0149C5] px-4 py-2 font-bold text-white hover:bg-[#013A9E]">
                  Update Valuation
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 4: PHYSICAL SITE INSPECTION */}
      {inspectModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#162E6E]">Log Physical Site Inspection</h3>
              <button type="button" aria-label="Close inspect dialog" onClick={() => setInspectModal(null)} className="text-[#4A5878]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handleInspectSubmit} className="mt-4 space-y-3 text-xs">
              <div className="rounded-xl bg-[#F7F9FE] p-3 font-bold text-[#162E6E]">{inspectModal.title}</div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Inspection Outcome</label>
                <select
                  value={inspectForm.inspectionStatus}
                  onChange={(e) => setInspectForm({ ...inspectForm, inspectionStatus: e.target.value as any })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                >
                  <option value="VERIFIED">VERIFIED (Intact, Serial Confirmed, Good Condition)</option>
                  <option value="DEFICIENT">DEFICIENT (Damaged, Missing Serial, or Relocated)</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Confirmed Site Location</label>
                <input
                  value={inspectForm.location}
                  onChange={(e) => setInspectForm({ ...inspectForm, location: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Inspection Observations</label>
                <textarea
                  required
                  rows={3}
                  value={inspectForm.notes}
                  onChange={(e) => setInspectForm({ ...inspectForm, notes: e.target.value })}
                  placeholder="Confirm serial plates sighted, operational condition, custodian sign-off..."
                  className="w-full rounded-xl border border-[#DCE4F2] p-2.5"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setInspectModal(null)} className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]">Cancel</button>
                <button type="submit" disabled={busyId === inspectModal.id} className="rounded-xl bg-[#17803A] px-4 py-2 font-bold text-white hover:bg-[#126430]">
                  Save Inspection
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 5: UPDATE INSURANCE & EXPIRY */}
      {insuranceModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#162E6E]">Update Insurance &amp; Expiry</h3>
              <button type="button" aria-label="Close insurance dialog" onClick={() => setInsuranceModal(null)} className="text-[#4A5878]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handleInsuranceSubmit} className="mt-4 space-y-3 text-xs">
              <div className="rounded-xl bg-[#F7F9FE] p-3 font-bold text-[#162E6E]">{insuranceModal.title}</div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Insurance Policy No. (MKASH Loss Payee)</label>
                <input
                  value={insuranceForm.insurancePolicy}
                  onChange={(e) => setInsuranceForm({ ...insuranceForm, insurancePolicy: e.target.value })}
                  placeholder="e.g., JUB-DC-99281"
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Insurance Expiry</label>
                  <input
                    type="date"
                    value={insuranceForm.insuranceExpiryDate}
                    onChange={(e) => setInsuranceForm({ ...insuranceForm, insuranceExpiryDate: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Asset / Licence Expiry</label>
                  <input
                    type="date"
                    value={insuranceForm.expiryDate}
                    onChange={(e) => setInsuranceForm({ ...insuranceForm, expiryDate: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Renewal Notes</label>
                <input
                  value={insuranceForm.notes}
                  onChange={(e) => setInsuranceForm({ ...insuranceForm, notes: e.target.value })}
                  placeholder="Insurer endorsement confirmed..."
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setInsuranceModal(null)} className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]">Cancel</button>
                <button type="submit" disabled={busyId === insuranceModal.id} className="rounded-xl bg-[#0149C5] px-4 py-2 font-bold text-white hover:bg-[#013A9E]">
                  Save Insurance
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 6: ATTACH COLLATERAL DOCUMENT */}
      {docModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#162E6E]">Attach Security Evidence Document</h3>
              <button type="button" aria-label="Close doc dialog" onClick={() => setDocModal(null)} className="text-[#4A5878]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handleDocSubmit} className="mt-4 space-y-3 text-xs">
              <div className="rounded-xl bg-[#F7F9FE] p-3 font-bold text-[#162E6E]">{docModal.title}</div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Document Type</label>
                <select
                  value={docForm.docType}
                  onChange={(e) => setDocForm({ ...docForm, docType: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                >
                  <option value="MPSR_CERTIFICATE">eCitizen MPSR Registration Certificate</option>
                  <option value="VALUATION_REPORT">Independent Valuation Report</option>
                  <option value="INSURANCE_POLICY">All-Risks Insurance Policy &amp; Endorsement</option>
                  <option value="CHATTEL_MORTGAGE">Executed Chattel Mortgage / Debenture</option>
                  <option value="EMPLOYER_INDEMNITY">Signed Employer Indemnity Deed</option>
                  <option value="CAK_LICENCE">CAK / Regulatory Licence Copy</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Document Title</label>
                <input
                  required
                  value={docForm.title}
                  onChange={(e) => setDocForm({ ...docForm, title: e.target.value })}
                  placeholder="e.g., MPSR Registration Certificate 2026"
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Evidence file</label>
                  <input required type="file" name="evidence" aria-label="Evidence file"
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Expiry Date</label>
                  <input
                    type="date"
                    value={docForm.expiryDate}
                    onChange={(e) => setDocForm({ ...docForm, expiryDate: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setDocModal(null)} className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]">Cancel</button>
                <button type="submit" disabled={busyId === docModal.id} className="rc-btn-primary rounded-xl px-4 py-2 font-bold">
                  Attach Document
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 7: RELEASE / DISCHARGE COLLATERAL */}
      {releaseModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#B42318]">Release &amp; Discharge Collateral</h3>
              <button type="button" aria-label="Close modal" onClick={() => setReleaseModal(null)} className="text-[#4A5878]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handleReleaseSubmit} className="mt-4 space-y-3 text-xs">
              <div className="rounded-xl bg-[#F7F9FE] p-3">
                <div className="font-bold text-[#162E6E]">{releaseModal.title}</div>
                {releaseModal.facility_no && (
                  <div className="mt-0.5 text-[11px] text-[#4A5878]">
                    Linked Facility: <strong>{releaseModal.facility_no}</strong> · Outstanding:{' '}
                    <strong className="font-mono-num text-[#B42318]">{formatKes(releaseModal.facility_outstanding_cents || 0)}</strong>
                  </div>
                )}
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Discharge / MPSR Cancellation Reason</label>
                <textarea
                  required
                  rows={2}
                  value={releaseForm.reason}
                  onChange={(e) => setReleaseForm({ ...releaseForm, reason: e.target.value })}
                  placeholder="e.g., Facility fully settled / collateral substitution approved by Credit Committee"
                  className="w-full rounded-xl border border-[#DCE4F2] p-2.5"
                />
              </div>
              {canApprove && Number(releaseModal.facility_outstanding_cents || 0) > 0 && (
                <label className="flex cursor-pointer items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-rose-800">
                  <input
                    type="checkbox"
                    checked={releaseForm.forceOverride}
                    onChange={(e) => setReleaseForm({ ...releaseForm, forceOverride: e.target.checked })}
                    className="mt-0.5 h-4 w-4 accent-[#B42318]"
                  />
                  <span>
                    <strong>Credit Committee Early-Discharge Override:</strong> Linked facility still carries an outstanding balance. The first approver requests the release; a different approver must confirm it here before the collateral is released.
                  </span>
                </label>
              )}
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setReleaseModal(null)} className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]">Cancel</button>
                <button type="submit" disabled={busyId === releaseModal.id} className="rounded-xl bg-[#B42318] px-4 py-2 font-bold text-white hover:bg-[#8F1A12]">
                  <CheckCircle2 className="mr-1 inline h-3.5 w-3.5" /> Confirm Discharge
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};