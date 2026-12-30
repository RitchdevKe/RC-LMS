import { MAX_UPLOAD_BYTES, MAX_UPLOAD_MB, readUpload } from '../../utils/uploads';
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  Clock,
  Eye,
  FileCheck2,
  FileUp,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  XCircle,
} from 'lucide-react';
import { apiFetch, downloadKycOriginal } from '../../api/client';
import { Badge } from '../../components/common/Badge';
import { AuthUser } from '../../types';
import { MetricCard } from '../../components/common/MetricCard';
import { Modal } from '../../components/common/Modal';

interface KycModuleProps {
  activeNav: string;
  user?: AuthUser;
  kycData: { documents: any[]; checks: any[]; smes?: any[]; individuals?: any[] };
  onReload: () => void;
  onNavigate?: (nav: string) => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

type ProviderCode = 'IPRS_ID' | 'KRA_PIN' | 'BRS_CR12' | 'CRB_METROPOLE' | 'SANCTIONS';

const PROVIDERS: { code: ProviderCode; label: string; scope: 'BOTH' | 'SME' | 'INDIVIDUAL' }[] = [
  { code: 'IPRS_ID', label: 'IPRS National ID', scope: 'BOTH' },
  { code: 'KRA_PIN', label: 'KRA iTax PIN', scope: 'BOTH' },
  { code: 'BRS_CR12', label: 'BRS CR12 Registry', scope: 'SME' },
  { code: 'CRB_METROPOLE', label: 'CRB Metropole', scope: 'BOTH' },
  { code: 'SANCTIONS', label: 'AML / PEP & Sanctions', scope: 'BOTH' },
];

function statusTone(status: string): 'teal' | 'orange' | 'magenta' | 'purple' {
  if (status === 'VERIFIED' || status === 'MATCHED') return 'teal';
  if (status === 'PENDING' || status === 'EXPIRED') return 'orange';
  if (status === 'REJECTED' || status === 'MISMATCH' || status === 'EXCEPTION' || status === 'UNAVAILABLE')
    return 'magenta';
  return 'purple';
}

function daysUntil(dateStr?: string | null): number | null {
  if (!dateStr) return null;
  const dt = new Date(dateStr);
  if (Number.isNaN(dt.getTime())) return null;
  const now = new Date();
  return Math.ceil((dt.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
}

export const KycModule: React.FC<KycModuleProps> = ({
  activeNav,
  user,
  kycData,
  onReload,
  onNotify,
  onError,
}) => {
  const caps = user?.access?.capabilities;
  const canAdd = caps ? caps.canAdd : true;
  const canApprove = caps ? caps.canApprove : true;
  const sub = activeNav.split(':')[1] || 'verification';
  const smes = kycData.smes || [];
  const individuals = kycData.individuals || [];
  const documents = kycData.documents || [];
  const checks = kycData.checks || [];

  // 1. Verification Workbench state
  const [entityTab, setEntityTab] = useState<'SME' | 'INDIVIDUAL'>('SME');
  const [selectedEntityId, setSelectedEntityId] = useState<string>('');
  const [runningProvider, setRunningProvider] = useState<string | null>(null);

  // 2. Document Vault state
  const [docSearch, setDocSearch] = useState('');
  const [docStatusFilter, setDocStatusFilter] = useState('ALL');
  const [docSubjectFilter, setDocSubjectFilter] = useState('ALL');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadForm, setUploadForm] = useState({
    subjectType: 'SME' as 'SME' | 'INDIVIDUAL',
    subjectId: '',
    docType: 'CR12_OWNERSHIP',
    title: '',
    fileName: '',
    expiryDate: '',
    contentBase64: '',
  });
  const [inspectDoc, setInspectDoc] = useState<any | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  // 3. Compliance & Screening state
  const [checkSearch, setCheckSearch] = useState('');
  const [providerFilter, setProviderFilter] = useState('ALL');

  // Auto-select first entity when switching between Business KYB and Individual KYC
  useEffect(() => {
    if (entityTab === 'SME') {
      if (!smes.some((s) => s.id === selectedEntityId) && smes[0]) {
        setSelectedEntityId(smes[0].id);
      }
    } else {
      if (!individuals.some((i) => i.id === selectedEntityId) && individuals[0]) {
        setSelectedEntityId(individuals[0].id);
      }
    }
  }, [entityTab, smes, individuals, selectedEntityId]);

  useEffect(() => {
    if (!uploadForm.subjectId) {
      const defaultId = uploadForm.subjectType === 'SME' ? smes[0]?.id || '' : individuals[0]?.id || '';
      if (defaultId) setUploadForm((prev) => ({ ...prev, subjectId: defaultId }));
    }
  }, [uploadForm.subjectType, smes, individuals, uploadForm.subjectId]);

  const selectedEntity = useMemo(() => {
    if (entityTab === 'SME') return smes.find((s) => s.id === selectedEntityId) || smes[0] || null;
    return individuals.find((i) => i.id === selectedEntityId) || individuals[0] || null;
  }, [entityTab, selectedEntityId, smes, individuals]);

  const entityDocs = useMemo(
    () =>
      selectedEntity
        ? documents.filter((d) => d.subject_type === entityTab && d.subject_id === selectedEntity.id)
        : [],
    [documents, entityTab, selectedEntity]
  );

  const entityChecks = useMemo(
    () =>
      selectedEntity
        ? checks.filter((c) => c.subject_type === entityTab && c.subject_id === selectedEntity.id)
        : [],
    [checks, entityTab, selectedEntity]
  );

  // Tailored Checklist per Section 5.5 Boundary (SME vs ISP vs Individual)
  const checklistForEntity = (type: 'SME' | 'INDIVIDUAL', entity: any) => {
    if (!entity) return [];
    const eDocs = documents.filter((d) => d.subject_type === type && d.subject_id === entity.id);
    const eChecks = checks.filter((c) => c.subject_type === type && c.subject_id === entity.id);

    const hasDoc = (keywords: string[]) =>
      eDocs.some(
        (d) =>
          d.status === 'VERIFIED' &&
          keywords.some(
            (k) =>
              d.doc_type?.toUpperCase().includes(k) || d.title?.toUpperCase().includes(k)
          )
      );
    const hasCheck = (provider: ProviderCode) =>
      eChecks.some((c) => c.provider === provider && c.result_status === 'MATCHED');

    if (type === 'SME') {
      const items = [
        { key: 'incorp', label: 'Certificate of Incorporation / CR12', done: hasDoc(['CR12', 'INCORP', 'CERT']) || hasCheck('BRS_CR12') },
        { key: 'kra', label: 'KRA PIN & Tax Compliance', done: hasCheck('KRA_PIN') || hasDoc(['KRA', 'TAX']) },
        { key: 'crb', label: 'CRB Metropole Bureau Check', done: hasCheck('CRB_METROPOLE') },
        { key: 'sanctions', label: 'AML / PEP & Sanctions Clearance', done: hasCheck('SANCTIONS') },
      ];
      if (entity.is_isp_telecom) {
        items.push({
          key: 'ca_licence',
          label: 'CA Kenya ISP / Telecom Licence',
          done: hasDoc(['ISP', 'LICENCE', 'CA_']),
        });
      }
      return items;
    }

    return [
      { key: 'id_doc', label: 'National ID / Passport Evidence', done: hasDoc(['ID', 'PASSPORT', 'NATIONAL']) || hasCheck('IPRS_ID') },
      { key: 'iprs', label: 'IPRS Identity Registry Match', done: hasCheck('IPRS_ID') },
      { key: 'kra', label: 'KRA PIN Verification', done: hasCheck('KRA_PIN') || hasDoc(['KRA']) },
      { key: 'sanctions', label: 'AML / Sanctions Screening', done: hasCheck('SANCTIONS') },
    ];
  };

  const runExternalCheck = async (subjectType: 'SME' | 'INDIVIDUAL', subjectId: string, provider: ProviderCode) => {
    setRunningProvider(provider);
    try {
      await apiFetch('/crm/kyc/verify-external', {
        method: 'POST',
        body: JSON.stringify({ subjectType, subjectId, provider }),
      });
      onNotify(`${provider} check recorded as pending external evidence.`);
      onReload();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'External check failed');
    } finally {
      setRunningProvider(null);
    }
  };

  const updateEntityKycStatus = async (type: 'SME' | 'INDIVIDUAL', id: string, status: string, name: string) => {
    try {
      if (type === 'SME') {
        await apiFetch(`/crm/smes/${id}`, { method: 'PATCH', body: JSON.stringify({ kybStatus: status }) });
      } else {
        await apiFetch(`/crm/individuals/${id}`, { method: 'PATCH', body: JSON.stringify({ kycStatus: status }) });
      }
      onNotify(`Updated ${name} compliance status to ${status}.`);
      onReload();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Status update failed');
    }
  };

  // Document Vault metrics & filtering
  const docMetrics = useMemo(() => {
    const total = documents.length;
    const pending = documents.filter((d) => d.status === 'PENDING').length;
    const rejected = documents.filter((d) => d.status === 'REJECTED').length;
    const expiring = documents.filter((d) => {
      if (d.status === 'EXPIRED') return true;
      const days = daysUntil(d.expiry_date);
      return days !== null && days <= 30;
    }).length;
    return { total, pending, rejected, expiring };
  }, [documents]);

  const filteredDocs = useMemo(() => {
    const q = docSearch.trim().toLowerCase();
    return documents.filter((d) => {
      const matchQ =
        !q ||
        d.title?.toLowerCase().includes(q) ||
        d.file_name?.toLowerCase().includes(q) ||
        d.doc_type?.toLowerCase().includes(q) ||
        d.subject_name?.toLowerCase().includes(q);
      const matchStatus = docStatusFilter === 'ALL' || d.status === docStatusFilter;
      const matchSubj = docSubjectFilter === 'ALL' || d.subject_type === docSubjectFilter;
      return matchQ && matchStatus && matchSubj;
    });
  }, [documents, docSearch, docStatusFilter, docSubjectFilter]);

  // Compliance Exceptions & Checks filtering
  const exceptionEntities = useMemo(() => {
    const smeEx = smes
      .filter((s) => s.kyb_status !== 'VERIFIED')
      .map((s) => ({ type: 'SME' as const, id: s.id, name: s.legal_name, status: s.kyb_status, detail: s.registration_number }));
    const indEx = individuals
      .filter((i) => i.kyc_status !== 'VERIFIED')
      .map((i) => ({ type: 'INDIVIDUAL' as const, id: i.id, name: i.full_name, status: i.kyc_status, detail: i.national_id }));
    return [...smeEx, ...indEx];
  }, [smes, individuals]);

  const expiringDocs = useMemo(
    () =>
      documents.filter((d) => {
        if (d.status === 'EXPIRED' || d.status === 'REJECTED') return true;
        const days = daysUntil(d.expiry_date);
        return days !== null && days <= 45;
      }),
    [documents]
  );

  const filteredChecks = useMemo(() => {
    const q = checkSearch.trim().toLowerCase();
    return checks.filter((c) => {
      const matchQ =
        !q ||
        c.provider?.toLowerCase().includes(q) ||
        c.reference_no?.toLowerCase().includes(q) ||
        c.subject_name?.toLowerCase().includes(q) ||
        c.summary?.toLowerCase().includes(q);
      const matchProv = providerFilter === 'ALL' || c.provider === providerFilter;
      return matchQ && matchProv;
    });
  }, [checks, checkSearch, providerFilter]);

  return (
    <div className="space-y-5">
      {/* ==================== 1. VERIFICATION WORKBENCH (SPLIT-PANE) ==================== */}
      {sub === 'verification' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#162E6E]">
                KYB & KYC Verification Workbench
              </h1>
              <p className="text-xs text-[#4A5878]">
                Tailored entity checklists, live external registry checks (IPRS, KRA, BRS CR12, CRB, Sanctions) & sign-off
              </p>
            </div>
            <div className="flex rounded-xl border border-[#DCE4F2] bg-white p-1 text-xs font-semibold">
              <button
                type="button"
                onClick={() => setEntityTab('SME')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 transition ${
                  entityTab === 'SME' ? 'bg-[#162E6E] text-white' : 'text-[#4A5878] hover:text-[#162E6E]'
                }`}
              >
                <Building2 className="h-3.5 w-3.5" /> Business KYB ({smes.length})
              </button>
              <button
                type="button"
                onClick={() => setEntityTab('INDIVIDUAL')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 transition ${
                  entityTab === 'INDIVIDUAL' ? 'bg-[#17803A] text-white' : 'text-[#4A5878] hover:text-[#162E6E]'
                }`}
              >
                <UserCheck className="h-3.5 w-3.5" /> Individual KYC ({individuals.length})
              </button>
            </div>
          </div>

          <div className="grid gap-5 lg:grid-cols-12">
            {/* Left Readiness Queue (4 cols) */}
            <div className="space-y-2.5 lg:col-span-4">
              <div className="text-[11px] font-bold uppercase tracking-wider text-[#4A5878]">
                {entityTab === 'SME' ? 'Corporate / Employer Queue' : 'Individual Borrower Queue'}
              </div>
              {(entityTab === 'SME' ? smes : individuals).map((ent) => {
                const list = checklistForEntity(entityTab, ent);
                const doneCount = list.filter((i) => i.done).length;
                const pct = list.length > 0 ? Math.round((doneCount / list.length) * 100) : 0;
                const status = entityTab === 'SME' ? ent.kyb_status : ent.kyc_status;
                const active = selectedEntity?.id === ent.id;
                return (
                  <button
                    key={ent.id}
                    type="button"
                    onClick={() => setSelectedEntityId(ent.id)}
                    className={`w-full rounded-2xl border p-4 text-left transition ${
                      active
                        ? 'border-[#162E6E] bg-[#F1F6FF] shadow-sm'
                        : 'border-[#DCE4F2] bg-white hover:border-[#0149C5]/40'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="text-xs font-extrabold text-[#162E6E]">
                          {entityTab === 'SME' ? ent.legal_name : ent.full_name}
                        </div>
                        <div className="mt-0.5 text-[11px] text-[#4A5878]">
                          {entityTab === 'SME'
                            ? `${ent.registration_number} • ${ent.sector}`
                            : `ID: ${ent.national_id} • ${ent.business_activity || 'Activity not recorded'}`}
                        </div>
                      </div>
                      <Badge tone={statusTone(status)}>{status}</Badge>
                    </div>
                    <div className="mt-3 flex items-center gap-2">
                      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#DCE4F2]">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-[#162E6E] to-[#126430]"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <span className="font-mono-num text-[10px] font-bold text-[#162E6E]">
                        {doneCount}/{list.length}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Right Inspector & Provider Runner (8 cols) */}
            <div className="lg:col-span-8">
              {selectedEntity ? (
                <div className="overflow-hidden rounded-2xl border border-[#DCE4F2] bg-white shadow-xs">
                  {/* Selected Entity Header */}
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#DCE4F2] bg-gradient-to-r from-[#162E6E] to-[#042A9C] p-5 text-white">
                    <div>
                      <div className="flex items-center gap-2">
                        <h2 className="font-display text-base font-extrabold">
                          {entityTab === 'SME' ? selectedEntity.legal_name : selectedEntity.full_name}
                        </h2>
                        <span className="rounded-full bg-[#7BE495] px-2 py-0.5 text-[10px] font-extrabold text-[#162E6E]">
                          {entityTab === 'SME'
                            ? selectedEntity.is_isp_telecom
                              ? 'ISP / TELECOM KYB'
                              : 'CORPORATE KYB'
                            : 'INDIVIDUAL KYC'}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-white/80">
                        {entityTab === 'SME'
                          ? `Reg: ${selectedEntity.registration_number} • KRA: ${selectedEntity.kra_pin || 'Pending'} • RM: ${selectedEntity.relationship_manager || 'Unassigned'}`
                          : `National ID: ${selectedEntity.national_id} • Phone: ${selectedEntity.phone} • KRA: ${selectedEntity.kra_pin || 'Pending'}`}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {canApprove && (entityTab === 'SME' ? selectedEntity.kyb_status : selectedEntity.kyc_status) !== 'VERIFIED' && (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              updateEntityKycStatus(
                                entityTab,
                                selectedEntity.id,
                                'VERIFIED',
                                entityTab === 'SME' ? selectedEntity.legal_name : selectedEntity.full_name
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-xl bg-[#17803A] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#126430]"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" /> Approve {entityTab === 'SME' ? 'KYB' : 'KYC'}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              updateEntityKycStatus(
                                entityTab,
                                selectedEntity.id,
                                entityTab === 'SME' ? 'EXCEPTION' : 'REJECTED',
                                entityTab === 'SME' ? selectedEntity.legal_name : selectedEntity.full_name
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-xl bg-[#B42318] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#8F1A12]"
                          >
                            <ShieldAlert className="h-3.5 w-3.5" /> Flag Exception
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="space-y-5 p-5">
                    {/* Tailored Checklist */}
                    <div>
                      <h3 className="mb-2.5 text-xs font-extrabold uppercase tracking-wider text-[#162E6E]">
                        Mandatory {entityTab === 'SME' ? 'Business KYB' : 'Individual KYC'} Checklist
                      </h3>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {checklistForEntity(entityTab, selectedEntity).map((item) => (
                          <div
                            key={item.key}
                            className={`flex items-center justify-between rounded-xl border p-3 text-xs ${
                              item.done
                                ? 'border-[#17803A]/30 bg-[#F2FAF3]'
                                : 'border-[#F59E0B]/40 bg-[#FFFBEB]'
                            }`}
                          >
                            <span className="font-semibold text-[#162E6E]">{item.label}</span>
                            {item.done ? (
                              <CheckCircle2 className="h-4 w-4 shrink-0 text-[#17803A]" />
                            ) : (
                              <Clock className="h-4 w-4 shrink-0 text-[#0149C5]" />
                            )}
                          </div>
                        ))}
                      </div>
                    </div>

                    {/* Interactive External Registry Runner */}
                    <div>
                      <h3 className="mb-2.5 text-xs font-extrabold uppercase tracking-wider text-[#162E6E]">
                        Request External Registry & Bureau Checks
                      </h3>
                      <div className="flex flex-wrap gap-2">
                        {canApprove ? (
                          PROVIDERS.filter(
                            (p) => p.scope === 'BOTH' || p.scope === entityTab
                          ).map((p) => (
                            <button
                              key={p.code}
                              type="button"
                              disabled={runningProvider === p.code}
                              onClick={() => runExternalCheck(entityTab, selectedEntity.id, p.code)}
                              className="inline-flex items-center gap-1.5 rounded-xl border border-[#162E6E]/20 bg-[#F7F9FE] px-3 py-2 text-xs font-semibold text-[#162E6E] transition hover:border-[#162E6E] hover:bg-[#162E6E] hover:text-white disabled:opacity-50"
                            >
                              <Play className="h-3 w-3" />
                              {runningProvider === p.code ? `Running ${p.label}...` : p.label}
                            </button>
                          ))
                        ) : (
                          <span className="text-xs text-[#4A5878]">Approve capability required to run registry checks.</span>
                        )}
                      </div>
                    </div>

                    {canApprove && (
                      <details key={entityTab + selectedEntity.id} className="rounded-xl border p-3">
                        <summary className="cursor-pointer font-semibold">Record verified CRB findings</summary>
                        <form className="mt-3 grid gap-3 text-xs sm:grid-cols-2" onSubmit={async event => {
                          event.preventDefault();
                          const form = event.currentTarget;
                          const data = new FormData(form);
                          const findings = Object.fromEntries(Array.from(data.entries())
                            .filter(([key]) => key.startsWith('crb'))
                            .map(([key, v]) => [key, v === 'yes' ? true : v === 'no' ? false : v]));
                          setRunningProvider('CRB_METROPOLE');
                          try {
                            await apiFetch('/crm/kyc/verify-external', { method: 'POST', body: JSON.stringify({
                              subjectType: entityTab, subjectId: selectedEntity.id, provider: 'CRB_METROPOLE',
                              resultStatus: 'MATCHED', referenceNo: data.get('reference'), summary: data.get('summary'), crbFindings: findings,
                            }) });
                            form.reset();
                            onNotify('Verified bureau findings recorded.');
                            onReload();
                          } catch (err) { onError(err instanceof Error ? err.message : 'Unable to save bureau findings'); }
                          finally { setRunningProvider(null); }
                        }}>
                          <label>Bureau report reference<input className="block w-full border p-2" name="reference" required /></label>
                          <label>Evidence summary<input className="block w-full border p-2" name="summary" required /></label>
                          {[
                            ['crbHistoryBand','Repayment history',['CLEAN_24M','CLEAN_LIMITED_OR_MINOR','THIN_OR_CURED_30_59','RESOLVED_60_89_OR_REPEATED','CURRENT_90_PLUS_DEFAULT']],
                            ['crbCurrentArrearsBand','Current arrears',['NONE','MINOR_1_29_OR_RECENT_CURED','ACTIVE_30_PLUS_OR_DEFAULT']],
                            ['crbDirectorsBand','Director or guarantor status',['CLEAN','THIN_OR_OLD_RESOLVED','ACTIVE_ADVERSE']],
                            ['crbObligationsConsistent','Obligations reconcile',['yes','no']],
                            ['crbNoRecentUnresolved24m','No unresolved adverse event in 24 months',['yes','no']],
                            ['crbUnderActiveDispute','Active dispute',['yes','no']],
                          ].map(([key,label,values]) => (
                            <label key={String(key)}>{label}<select required name={String(key)} defaultValue="" className="block w-full border p-2">
                              <option value="">Select finding</option>
                              {(values as string[]).map(v => <option key={v} value={v}>{v.replace(/_/g,' ')}</option>)}
                            </select></label>
                          ))}
                          <button disabled={runningProvider !== null} className="rounded bg-[#162E6E] p-2 text-white">Save verified findings</button>
                        </form>
                      </details>
                    )}
                    {/* Recent Checks & Evidence for this Entity */}
                    <div className="grid gap-4 md:grid-cols-2">
                      <div>
                        <h4 className="mb-2 text-xs font-bold text-[#162E6E]">
                          Registry Results ({entityChecks.length})
                        </h4>
                        <div className="space-y-2">
                          {entityChecks.length === 0 && (
                            <p className="rounded-xl border border-dashed border-[#DCE4F2] p-3 text-xs text-[#4A5878]">
                              No registry checks run yet. Use the buttons above to verify.
                            </p>
                          )}
                          {entityChecks.map((c) => (
                            <div key={c.id} className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3 text-xs">
                              <div className="flex items-center justify-between">
                                <span className="font-bold text-[#162E6E]">{c.provider}</span>
                                <Badge tone={statusTone(c.result_status)}>{c.result_status}</Badge>
                              </div>
                              <div className="mt-1 font-mono-num text-[10px] text-[#4A5878]">
                                Ref: {c.reference_no}
                              </div>
                              <p className="mt-1 text-[11px] text-[#4A5878]">{c.summary}</p>
                            </div>
                          ))}
                        </div>
                      </div>

                      <div>
                        <h4 className="mb-2 text-xs font-bold text-[#162E6E]">
                          Linked Evidence Files ({entityDocs.length})
                        </h4>
                        <div className="space-y-2">
                          {entityDocs.length === 0 && (
                            <p className="rounded-xl border border-dashed border-[#DCE4F2] p-3 text-xs text-[#4A5878]">
                              No documents uploaded for this entity yet.
                            </p>
                          )}
                          {entityDocs.map((d) => (
                            <div
                              key={d.id}
                              className="flex items-center justify-between gap-2 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3 text-xs"
                            >
                              <div>
                                <div className="font-bold text-[#162E6E]">{d.title}</div>
                                <div className="text-[10px] text-[#4A5878]">
                                  {d.doc_type} • v{d.version || 1}
                                </div>
                              </div>
                              <Badge tone={statusTone(d.status)}>{d.status}</Badge>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="rounded-2xl border border-[#DCE4F2] bg-white p-8 text-center text-xs text-[#4A5878]">
                  Select an entity from the queue to inspect compliance readiness.
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* ==================== 2. DOCUMENT VAULT & EXPIRY RADAR ==================== */}
      {sub === 'documents' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#162E6E]">
                Document Vault & Expiry Radar
              </h1>
              <p className="text-xs text-[#4A5878]">
                Versioned evidence repository, pending verification queue & expiring permit/TCC tracking
              </p>
            </div>
            {canAdd && (
              <button
                type="button"
                onClick={() => setUploadOpen(true)}
                className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold"
              >
                <FileUp className="h-4 w-4" /> Upload Document
              </button>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Total Vault Files"
              value={String(docMetrics.total)}
              tone="purple"
            />
            <MetricCard
              label="Pending Review"
              value={String(docMetrics.pending)}
              tone="orange"
            />
            <MetricCard
              label="Expiring ≤ 30 Days"
              value={String(docMetrics.expiring)}
              tone="magenta"
            />
            <MetricCard
              label="Rejected / Re-upload"
              value={String(docMetrics.rejected)}
              tone="teal"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#DCE4F2] bg-white px-4 py-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#4A5878]" />
              <input
                value={docSearch}
                onChange={(e) => setDocSearch(e.target.value)}
                placeholder="Search customer, title, doc type, filename..."
                className="w-72 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] py-1.5 pl-8 pr-3 text-xs text-[#162E6E] focus:border-[#0149C5] focus:outline-none"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <select
                value={docSubjectFilter}
                onChange={(e) => setDocSubjectFilter(e.target.value)}
                className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-2.5 py-1.5 text-xs font-medium text-[#162E6E]"
              >
                <option value="ALL">All Entities</option>
                <option value="SME">SME / Corporate</option>
                <option value="INDIVIDUAL">Individual</option>
                <option value="FACILITY">Facility</option>
                <option value="COLLATERAL">Collateral</option>
              </select>
              <select
                value={docStatusFilter}
                onChange={(e) => setDocStatusFilter(e.target.value)}
                className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-2.5 py-1.5 text-xs font-medium text-[#162E6E]"
              >
                <option value="ALL">All Statuses</option>
                <option value="PENDING">Pending</option>
                <option value="VERIFIED">Verified</option>
                <option value="REJECTED">Rejected</option>
                <option value="EXPIRED">Expired</option>
              </select>
            </div>
          </div>

          <div className="overflow-x-auto rounded-2xl border border-[#DCE4F2] bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[11px] font-bold uppercase text-[#4A5878]">
                <tr>
                  <th className="px-4 py-3">Document & File</th>
                  <th className="px-4 py-3">Customer / Subject</th>
                  <th className="px-4 py-3">Category & Ver</th>
                  <th className="px-4 py-3">Expiry Radar</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DCE4F2]">
                {filteredDocs.map((doc) => {
                  const days = daysUntil(doc.expiry_date);
                  return (
                    <tr key={doc.id} className="hover:bg-[#F7F9FE]">
                      <td className="px-4 py-3">
                        <div className="font-bold text-[#162E6E]">{doc.title}</div>
                        <div className="font-mono-num text-[10px] text-[#4A5878]">{doc.file_name}</div>
                        {doc.sha256 && <button type="button" className="text-xs underline" onClick={() =>
                          downloadKycOriginal(doc.id, doc.file_name).catch(e => onError(e.message))
                        }>Download original</button>}
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-semibold text-[#162E6E]">{doc.subject_name || doc.subject_id}</div>
                        <div className="text-[10px] text-[#0149C5]">{doc.subject_type}</div>
                      </td>
                      <td className="px-4 py-3">
                        <span className="rounded-md bg-[#F1F6FF] px-2 py-0.5 font-mono-num text-[10px] font-bold text-[#162E6E]">
                          {doc.doc_type}
                        </span>
                        <span className="ml-1.5 text-[10px] font-bold text-[#4A5878]">v{doc.version || 1}</span>
                      </td>
                      <td className="px-4 py-3 font-mono-num text-[11px]">
                        {doc.expiry_date ? (
                          <span
                            className={`font-semibold ${
                              days !== null && days <= 30 ? 'text-[#B42318]' : 'text-[#4A5878]'
                            }`}
                          >
                            {doc.expiry_date}
                            {days !== null && days <= 30 ? ` (${days <= 0 ? 'Expired' : `${days}d`})` : ''}
                          </span>
                        ) : (
                          <span className="text-[#4A5878]/60">No expiry</span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <Badge tone={statusTone(doc.status)}>{doc.status}</Badge>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              setInspectDoc(doc);
                              setRejectReason('');
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-[#DCE4F2] px-2.5 py-1 text-[11px] font-semibold text-[#162E6E] hover:bg-[#F1F6FF]"
                          >
                            <Eye className="h-3 w-3" /> Inspect
                          </button>
                          {canApprove && doc.status === 'PENDING' && (
                            <button
                              type="button"
                              onClick={async () => {
                                try {
                                  await apiFetch(`/crm/kyc/documents/${doc.id}/verify`, {
                                    method: 'POST',
                                    body: JSON.stringify({ status: 'VERIFIED' }),
                                  });
                                  onNotify(`Verified ${doc.title}.`);
                                  onReload();
                                } catch (ex: unknown) {
                                  onError(ex instanceof Error ? ex.message : 'Verification failed');
                                }
                              }}
                              className="rounded-lg bg-[#17803A] px-2.5 py-1 text-[11px] font-semibold text-white"
                            >
                              Verify
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* ==================== 3. AML / CRB SCREENING & EXCEPTIONS LOG ==================== */}
      {sub === 'compliance' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#162E6E]">
                AML / CRB Screening & Exceptions Log
              </h1>
              <p className="text-xs text-[#4A5878]">
                Regulatory audit feed of all external checks, compliance exceptions & expiring evidence
              </p>
            </div>
              <button
                type="button"
                onClick={onReload}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE4F2] bg-white px-3.5 py-2 text-xs font-semibold text-[#162E6E] hover:bg-[#F7F9FE]"
              >
                <RefreshCw className="h-3.5 w-3.5" /> Refresh Registry
              </button>
            </div>

          {/* Two-Column Action Board */}
          <div className="grid gap-4 lg:grid-cols-2">
            <div className="rounded-2xl border border-[#B42318]/30 bg-white p-5">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#162E6E]">
                  <AlertTriangle className="h-4 w-4 text-[#B42318]" /> Pending & Exception Entities ({exceptionEntities.length})
                </h2>
                <Badge tone="magenta">Action Required</Badge>
              </div>
              <div className="space-y-2 text-xs">
                {exceptionEntities.length === 0 && (
                  <p className="text-[#17803A] font-semibold">All registered entities are KYB/KYC verified.</p>
                )}
                {exceptionEntities.map((ex) => (
                  <div
                    key={`${ex.type}:${ex.id}`}
                    className="flex items-center justify-between rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3"
                  >
                    <div>
                      <div className="font-bold text-[#162E6E]">{ex.name}</div>
                      <div className="text-[11px] text-[#4A5878]">
                        {ex.type} • {ex.detail}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge tone={statusTone(ex.status)}>{ex.status}</Badge>
                      {canApprove && (
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              const referenceNo = window.prompt('Provider report reference');
                              if (!referenceNo?.trim()) return;
                              const summary = window.prompt('Record the evidence supporting this sanctions clearance');
                              if (!summary?.trim()) return;
                              await apiFetch('/crm/kyc/verify-external', {
                                method: 'POST',
                                body: JSON.stringify({
                                  subjectType: ex.type,
                                  subjectId: ex.id,
                                  provider: 'SANCTIONS',
                                  resultStatus: 'MATCHED', referenceNo, summary,
                                }),
                              });
                              await apiFetch(
                                ex.type === 'SME'
                                  ? `/crm/smes/${ex.id}`
                                  : `/crm/individuals/${ex.id}`,
                                {
                                  method: 'PATCH',
                                  body: JSON.stringify(
                                    ex.type === 'SME'
                                      ? { kybStatus: 'VERIFIED' }
                                      : { kycStatus: 'VERIFIED' }
                                  ),
                                }
                              );
                              onNotify(`Cleared compliance exception and verified ${ex.name} in place.`);
                              onReload();
                            } catch (e: unknown) {
                              onError(e instanceof Error ? e.message : 'Verification failed');
                            }
                          }}
                          className="rounded-lg bg-[#162E6E] px-2.5 py-1 text-[11px] font-semibold text-white"
                        >
                          Record Clearance &amp; Verify
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-2xl border border-[#7BE495]/50 bg-white p-5">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#162E6E]">
                  <Clock className="h-4 w-4 text-[#0149C5]" /> Expiring, Expired & Rejected Evidence ({expiringDocs.length})
                </h2>
                <Badge tone="orange">Expiry Radar</Badge>
              </div>
              <div className="space-y-2 text-xs">
                {expiringDocs.length === 0 && (
                  <p className="text-[#17803A] font-semibold">No expired or rejected evidence items.</p>
                )}
                {expiringDocs.map((d) => (
                  <div
                    key={d.id}
                    className="flex items-center justify-between rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3"
                  >
                    <div>
                      <div className="font-bold text-[#162E6E]">{d.title}</div>
                      <div className="text-[11px] text-[#4A5878]">
                        {d.subject_name || d.subject_id} • {d.expiry_date || 'Rejected'}
                      </div>
                    </div>
                    <Badge tone={statusTone(d.status)}>{d.status}</Badge>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Full External Registry Audit Feed */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-sm font-extrabold text-[#162E6E]">
                External Provider Audit Log ({filteredChecks.length})
              </h2>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#4A5878]" />
                  <input
                    value={checkSearch}
                    onChange={(e) => setCheckSearch(e.target.value)}
                    placeholder="Search entity, reference, provider..."
                    className="w-60 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] py-1.5 pl-8 pr-3 text-xs text-[#162E6E]"
                  />
                </div>
                <select
                  value={providerFilter}
                  onChange={(e) => setProviderFilter(e.target.value)}
                  className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-2.5 py-1.5 text-xs font-medium text-[#162E6E]"
                >
                  <option value="ALL">All Providers</option>
                  {PROVIDERS.map((p) => (
                    <option key={p.code} value={p.code}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[11px] font-bold uppercase text-[#4A5878]">
                  <tr>
                    <th className="px-3 py-2.5">Provider</th>
                    <th className="px-3 py-2.5">Entity</th>
                    <th className="px-3 py-2.5">Reference</th>
                    <th className="px-3 py-2.5">Outcome</th>
                    <th className="px-3 py-2.5">Summary</th>
                    <th className="px-3 py-2.5 text-right">Re-run</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#DCE4F2]">
                  {filteredChecks.map((c) => (
                    <tr key={c.id} className="hover:bg-[#F7F9FE]">
                      <td className="px-3 py-2.5 font-bold text-[#162E6E]">{c.provider}</td>
                      <td className="px-3 py-2.5">
                        <div className="font-semibold text-[#162E6E]">{c.subject_name || c.subject_id}</div>
                        <div className="text-[10px] text-[#0149C5]">{c.subject_type}</div>
                      </td>
                      <td className="px-3 py-2.5 font-mono-num text-[#4A5878]">{c.reference_no}</td>
                      <td className="px-3 py-2.5">
                        <Badge tone={statusTone(c.result_status)}>{c.result_status}</Badge>
                      </td>
                      <td className="px-3 py-2.5 text-[#4A5878]">{c.summary}</td>
                      <td className="px-3 py-2.5 text-right">
                        {canApprove && (
                          <button
                            type="button"
                            onClick={() => runExternalCheck(c.subject_type, c.subject_id, c.provider)}
                            className="inline-flex items-center gap-1 rounded-lg border border-[#DCE4F2] px-2 py-1 text-[11px] font-semibold text-[#162E6E] hover:bg-[#F1F6FF]"
                          >
                            <RefreshCw className="h-3 w-3" /> Retry
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* ==================== MODALS ==================== */}
      {/* Upload Document Modal */}
      <Modal open={uploadOpen} onClose={() => setUploadOpen(false)} title="Upload Versioned KYC / KYB Document">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await apiFetch('/crm/kyc/documents', {
                method: 'POST',
                body: JSON.stringify(uploadForm),
              });
              setUploadOpen(false);
              setUploadForm((prev) => ({ ...prev, title: '', fileName: '', expiryDate: '', contentBase64: '' }));
              onNotify('Document uploaded and queued for verification.');
              onReload();
            } catch (err: unknown) {
              onError(err instanceof Error ? err.message : 'Upload failed');
            }
          }}
          className="space-y-3 text-xs"
        >
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Entity Type</label>
              <select
                value={uploadForm.subjectType}
                onChange={(e) => {
                  const nextType = e.target.value as 'SME' | 'INDIVIDUAL';
                  setUploadForm({
                    ...uploadForm,
                    subjectType: nextType,
                    docType: nextType === 'SME' ? 'CR12_OWNERSHIP' : 'NATIONAL_ID',
                    subjectId: nextType === 'SME' ? smes[0]?.id || '' : individuals[0]?.id || '',
                  });
                }}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
              >
                <option value="SME">SME / Employer</option>
                <option value="INDIVIDUAL">Individual Borrower</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Select Customer</label>
              <select
                required
                value={uploadForm.subjectId}
                onChange={(e) => setUploadForm({ ...uploadForm, subjectId: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
              >
                {(uploadForm.subjectType === 'SME' ? smes : individuals).map((ent) => (
                  <option key={ent.id} value={ent.id}>
                    {uploadForm.subjectType === 'SME' ? ent.legal_name : ent.full_name}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Document Category</label>
              <select
                value={uploadForm.docType}
                onChange={(e) => setUploadForm({ ...uploadForm, docType: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
              >
                {uploadForm.subjectType === 'SME' && <>
                  <option value="CR12_OWNERSHIP">CR12 and ownership</option>
                  <option value="BUSINESS_CERTIFICATE">Company registration certificate</option>
                  <option value="OWNER_ID">Owner ID</option>
                </>}
                <option value="KRA_TCC">KRA Tax Compliance Certificate</option>
                <option value="CA_ISP_LICENCE">CA Kenya ISP Licence</option>
                <option value="NATIONAL_ID">National ID / Passport</option>
                <option value="BANK_STATEMENT">6-Month Bank Statement</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Expiry Date {uploadForm.docType === 'CR12_OWNERSHIP' ? '(required)' : '(optional)'}</label>
              <input
                type="date"
                required={uploadForm.docType === 'CR12_OWNERSHIP'}
                value={uploadForm.expiryDate}
                onChange={(e) => setUploadForm({ ...uploadForm, expiryDate: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
              />
            </div>
          </div>
          <input
            required
            placeholder="Document Title (e.g. 2026 KRA Tax Compliance Certificate)"
            value={uploadForm.title}
            onChange={(e) => setUploadForm({ ...uploadForm, title: e.target.value })}
            className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
          />
          {/* The original file is required: a document nobody can open cannot be verified. */}
          <label className="block font-bold text-[#162E6E]">
            Original file (up to {MAX_UPLOAD_MB} MB)
            <input
              required
              type="file"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return setUploadForm({ ...uploadForm, fileName: '', contentBase64: '' });
                if (file.size > MAX_UPLOAD_BYTES) {
                  e.target.value = '';
                  onError(`Choose a file of up to ${MAX_UPLOAD_MB} MB.`);
                  return;
                }
                setUploadForm((prev) => ({ ...prev, fileName: '', contentBase64: '' }));
                readUpload(file)
                  .then((sent) => setUploadForm((prev) => ({ ...prev, fileName: sent.fileName, contentBase64: sent.contentBase64 })))
                  .catch((err) => onError(err.message));
              }}
              className="mt-1 w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-normal"
            />
          </label>
          <button type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">
            Upload & Auto-Version Document
          </button>
        </form>
      </Modal>

      {/* Inspect / Verify / Reject Document Modal */}
      <Modal
        open={!!inspectDoc}
        onClose={() => setInspectDoc(null)}
        title={inspectDoc ? `Document Audit — ${inspectDoc.title}` : ''}
      >
        {inspectDoc && (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-2 gap-2.5 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3.5">
              <div>Customer: <strong>{inspectDoc.subject_name || inspectDoc.subject_id}</strong></div>
              <div>Category: <strong>{inspectDoc.doc_type} (v{inspectDoc.version || 1})</strong></div>
              <div>
                File Name: <strong className="font-mono-num">{inspectDoc.file_name}</strong>{' '}
                {inspectDoc.sha256 ? (
                  <button
                    type="button"
                    onClick={() => downloadKycOriginal(inspectDoc.id, inspectDoc.file_name || 'document').catch((err) => onError(err.message))}
                    className="ml-1 font-bold text-[#0149C5] underline"
                  >
                    Open original
                  </button>
                ) : (
                  <span className="ml-1 font-bold text-[#B42318]">No file on record: cannot be verified</span>
                )}
              </div>
              <div>Expiry: <strong>{inspectDoc.expiry_date || 'Non-expiring'}</strong></div>
              <div>Status: <Badge tone={statusTone(inspectDoc.status)}>{inspectDoc.status}</Badge></div>
              <div>Uploaded: <strong>{String(inspectDoc.created_at || '').slice(0, 10)}</strong></div>
              {inspectDoc.notes && (
                <div className="col-span-2 rounded-lg border border-[#DCE4F2] bg-white px-2.5 py-1.5 text-[11px] text-[#162E6E]">
                  <strong>Saved Review Note:</strong> {inspectDoc.notes}
                </div>
              )}
            </div>

            {canApprove && (
              <>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">
                    Compliance Review / Rejection Note (required if rejecting)
                  </label>
                  <textarea
                    rows={2}
                    value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)}
                    placeholder="e.g. Document is legible and matches BRS CR12 registry / Expired TCC requires renewal..."
                    className="w-full rounded-xl border border-[#DCE4F2] p-2.5"
                  />
                </div>

                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await apiFetch(`/crm/kyc/documents/${inspectDoc.id}/verify`, {
                          method: 'POST',
                          body: JSON.stringify({ status: 'VERIFIED', notes: rejectReason.trim() || undefined }),
                        });
                        setInspectDoc(null);
                        onNotify(`Document ${inspectDoc.title} verified.`);
                        onReload();
                      } catch (ex: unknown) {
                        onError(ex instanceof Error ? ex.message : 'Verification failed');
                      }
                    }}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#17803A] py-2.5 font-semibold text-white"
                  >
                    <FileCheck2 className="h-4 w-4" /> Verify Document
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      if (!rejectReason.trim()) {
                        onError('Please enter a rejection reason before rejecting a document.');
                        return;
                      }
                      try {
                        await apiFetch(`/crm/kyc/documents/${inspectDoc.id}/verify`, {
                          method: 'POST',
                          body: JSON.stringify({ status: 'REJECTED', notes: rejectReason.trim() }),
                        });
                        setInspectDoc(null);
                        onNotify(`Document ${inspectDoc.title} rejected (${rejectReason}).`);
                        onReload();
                      } catch (ex: unknown) {
                        onError(ex instanceof Error ? ex.message : 'Rejection failed');
                      }
                    }}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#B42318] py-2.5 font-semibold text-white"
                  >
                    <XCircle className="h-4 w-4" /> Reject
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
};
