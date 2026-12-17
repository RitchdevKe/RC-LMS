import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BadgeCheck,
  Building2,
  CalendarClock,
  CheckCircle2,
  FileCheck2,
  FileSpreadsheet,
  FileText,
  Landmark,
  Printer,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Upload,
  UserCheck,
} from 'lucide-react';
import { apiFetch, downloadKycOriginal } from '../../api/client';
import { AuthUser } from '../../types';
import { Badge } from '../../components/common/Badge';

interface SmeDocumentsModuleProps {
  user: AuthUser;
  data: any;
  onReload: () => void;
  onNavigate?: (navId: string) => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

type DocStatusFilter = 'ALL' | 'VERIFIED' | 'PENDING' | 'REJECTED_EXPIRED' | 'ATTENTION';

const DOC_TYPE_OPTIONS: Array<{ value: string; label: string; suggestedTitle: string }> = [
  {
    value: 'BANK_STATEMENT',
    label: 'Bank / M-Pesa Statements (6 Months)',
    suggestedTitle: 'Bank or M-Pesa statement',
  },
  {
    value:'BUSINESS_CERTIFICATE',label:'Company registration certificate',suggestedTitle:'Company registration certificate'
  },
  { value:'OWNER_ID',label:'Owner ID',suggestedTitle:'Owner identity document' },
  {
    value: 'CR12_OWNERSHIP',
    label: 'CR12 & Beneficial Ownership',
    suggestedTitle: 'Official BRS CR12 & Beneficial Ownership Register',
  },
  {
    value: 'KRA_PIN',
    label: 'KRA PIN & Tax Compliance Certificate',
    suggestedTitle: 'KRA PIN Certificate & Valid TCC',
  },
  {
    value: 'EMPLOYER_MANDATE',
    label: 'Executed Employer Obligor Mandate',
    suggestedTitle: 'Executed Section 2.2.2 Employer Salary Deduction Mandate',
  },
  {
    value: 'ISP_LICENCE',
    label: 'CAK / Sector Infrastructure Licence',
    suggestedTitle: 'CAK Network Facilities & ISP Operating Licence',
  },
  {
    value: 'BOARD_RESOLUTION',
    label: 'Board Resolution & Director IDs',
    suggestedTitle: 'Board Borrowing Resolution & Certified Signatory IDs',
  },
  {
    value: 'AUDITED_FINANCIALS',
    label: 'Audited Financial Statements',
    suggestedTitle: 'Audited Annual Financial Statements',
  },
  {
    value: 'INSURANCE_CERTIFICATE',
    label: 'Infrastructure / Asset Insurance Cover',
    suggestedTitle: 'Active Asset & Cyber Insurance Certificate',
  },
];

const KYB_PILLARS: Array<{
  docType: string;
  label: string;
  aliases: string[];
}> = [
  {
    docType:'BUSINESS_CERTIFICATE',label:'Company certificate',aliases:['INCORPORATION']
  },
  { docType:'OWNER_ID',label:'Owner ID',aliases:[] },
  {
    docType: 'CR12_OWNERSHIP',
    label: 'CR12 & Ownership',
    aliases: ['CR12', 'OWNERSHIP'],
  },
  {
    docType: 'KRA_PIN',
    label: 'KRA PIN & TCC',
    aliases: ['KRA', 'TCC', 'TAX'],
  },
  {
    docType: 'BANK_STATEMENT',
    label: '6-Mo Bank / M-Pesa',
    aliases: ['BANK', 'MPESA', 'STATEMENT'],
  },
  {
    docType: 'EMPLOYER_MANDATE',
    label: 'Employer Mandate',
    aliases: ['MANDATE', 'AGREEMENT', 'PAYROLL_CONTRACT'],
  },
  {
    docType: 'ISP_LICENCE',
    label: 'CAK / Sector Licence',
    aliases: ['LICENCE', 'LICENSE', 'CAK'],
  },
  {
    docType: 'BOARD_RESOLUTION',
    label: 'Board Resolution & IDs',
    aliases: ['BOARD', 'DIRECTOR', 'RESOLUTION'],
  },
];

function docTypeLabel(docType?: string): string {
  const found = DOC_TYPE_OPTIONS.find((o) => o.value === docType);
  if (found) return found.label;
  return (docType || 'OTHER').replace(/_/g, ' ');
}

function isExpiringSoonOrExpired(expiryDate?: string | null): boolean {
  if (!expiryDate) return false;
  const target = new Date(`${expiryDate.slice(0, 10)}T00:00:00Z`).getTime();
  if (!Number.isFinite(target)) return false;
  return target <= Date.now() + 60 * 86400_000;
}

function isCurrentOriginal(doc: any): boolean {
  const today = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Africa/Nairobi'}).format(new Date());
  return !!doc.sha256 && doc.status === 'VERIFIED' && (!doc.expiry_date || doc.expiry_date.slice(0, 10) >= today);
}

function isDocAttention(doc: any): boolean {
  if (!doc.sha256 || ['PENDING', 'REJECTED', 'EXPIRED'].includes(doc.status)) return true;
  return isExpiringSoonOrExpired(doc.expiry_date);
}

function matchesPillar(doc: any, aliases: string[]): boolean {
  const hay = String(doc.doc_type || '').toUpperCase();
  return aliases.some((a) => hay.includes(a));
}

function formatDateShort(iso?: string | null): string {
  if (!iso) return '—';
  return iso.slice(0, 10);
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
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

export const SmeDocumentsModule: React.FC<SmeDocumentsModuleProps> = ({
  user,
  data,
  onReload,
  onNavigate,
  onNotify,
  onError,
}) => {
  const sme = data?.sme || {};
  const documents: any[] = data?.documents || [];
  const facilities: any[] = data?.facilities || [];
  const directors: any[] = data?.directors || [];
  const verificationChecks: any[] = data?.verificationChecks || [];

  const titleInputRef = useRef<HTMLInputElement | null>(null);

  // Vault filter & dossier selection
  const [search, setSearch] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<DocStatusFilter>('ALL');
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);

  // Uploader state
  const [docType, setDocType] = useState<string>('BANK_STATEMENT');
  const [title, setTitle] = useState<string>(DOC_TYPE_OPTIONS[0].suggestedTitle);
  const [original, setOriginal] = useState<File | null>(null);
  const canUpload = !user.isPreview && !!user.access?.capabilities.canAdd;
  const fileName = original?.name || '';
  const [expiryDate, setExpiryDate] = useState<string>('');
  const [dragOver, setDragOver] = useState<boolean>(false);
  const [uploading, setUploading] = useState<boolean>(false);

  // Match canonical document types before legacy aliases.
  const pillarStatuses = useMemo(() => {
    return KYB_PILLARS.map((pillar) => {
      const matching = documents.filter((d) => d.doc_type===pillar.docType ||
        (!['BUSINESS_CERTIFICATE','OWNER_ID','CR12_OWNERSHIP'].includes(pillar.docType) && matchesPillar(d, pillar.aliases)));

      const latest = matching[0] || null;
      let state: 'VERIFIED' | 'PENDING' | 'MISSING' = 'MISSING';
      if (latest && isCurrentOriginal(latest) && (pillar.docType!=='CR12_OWNERSHIP'||latest.expiry_date)) state = 'VERIFIED';
      else if (latest?.status === 'PENDING' && latest.sha256) state = 'PENDING';

      const maxVersion = matching.filter(d => d.doc_type === pillar.docType).reduce((m, d) => Math.max(m, Number(d.version || 1)), 0);

      return {
        ...pillar,
        state,
        latestDoc: latest,
        maxVersion,
      };
    });
  }, [documents]);

  const metrics = useMemo(() => {
    const coveredPillars = pillarStatuses.filter((p) => p.state === 'VERIFIED').length;
    const readinessPct = Math.round((coveredPillars / KYB_PILLARS.length) * 100);
    const verifiedCount = documents.filter(isCurrentOriginal).length;
    const attentionCount = documents.filter(isDocAttention).length;
    const matchedChecksCount = verificationChecks.filter(
      (c) => c.result_status === 'MATCHED'
    ).length;

    return {
      coveredPillars,
      readinessPct,
      verifiedCount,
      attentionCount,
      matchedChecksCount,
      totalChecksCount: verificationChecks.length,
    };
  }, [pillarStatuses, documents, verificationChecks]);

  const filteredDocuments = useMemo(() => {
    const q = search.trim().toLowerCase();
    return documents.filter((d) => {
      if (statusFilter === 'VERIFIED' && !isCurrentOriginal(d)) return false;
      if (statusFilter === 'PENDING' && d.status !== 'PENDING') return false;
      if (
        statusFilter === 'REJECTED_EXPIRED' &&
        !['REJECTED', 'EXPIRED'].includes(d.status)
      ) {
        return false;
      }
      if (statusFilter === 'ATTENTION' && !isDocAttention(d)) return false;

      if (!q) return true;
      return (
        String(d.title || '').toLowerCase().includes(q) ||
        String(d.file_name || '').toLowerCase().includes(q) ||
        String(d.doc_type || '').toLowerCase().includes(q)
      );
    });
  }, [documents, search, statusFilter]);

  useEffect(() => {
    if (filteredDocuments.length === 0) {
      setSelectedDocId(null);
      return;
    }
    if (!selectedDocId || !filteredDocuments.some((d) => d.id === selectedDocId)) {
      setSelectedDocId(filteredDocuments[0].id);
    }
  }, [filteredDocuments, selectedDocId]);

  const selectedDoc = useMemo(() => {
    if (!selectedDocId) return null;
    return filteredDocuments.find((d) => d.id === selectedDocId) || null;
  }, [filteredDocuments, selectedDocId]);

  const nextVersionForSelectedDocType = useMemo(() => {
    const maxV = documents
      .filter((d) => d.doc_type === docType)
      .reduce((m, d) => Math.max(m, Number(d.version || 1)), 0);
    return maxV + 1;
  }, [documents, docType]);

  const handlePrefillUploader = (targetDocType: string, suggestedTitle?: string) => {
    setDocType(targetDocType);
    if (suggestedTitle) {
      setTitle(suggestedTitle);
    } else {
      const opt = DOC_TYPE_OPTIONS.find((o) => o.value === targetDocType);
      if (opt) setTitle(opt.suggestedTitle);
    }
    setOriginal(null);
    setExpiryDate('');
    titleInputRef.current?.focus();
  };

  const applyLocalFile = (file: File | undefined) => {
    if (!file || !canUpload || uploading) return;
    if (!file.size || file.size > 8 * 1024 * 1024 || !/\.(pdf|csv|png|jpe?g)$/i.test(file.name)) {
      setOriginal(null);
      onError('Choose a non-empty PDF, CSV, PNG or JPEG up to 8 MiB.');
      return;
    }
    setOriginal(file);
    if (!title.trim()) {
      const stripped = file.name.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ');
      setTitle(stripped);
    }
  };

  const handleUploadDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canUpload || uploading) return;
    if (!original || !title.trim() || !fileName.trim()) {
      onError('Enter a title and select the original file.');
      return;
    }
    setUploading(true);
    try {
      const contentBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Cannot read this file. Choose it again.'));
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.readAsDataURL(original);
      });
      const res = await apiFetch<{ document: any }>('/crm/kyc/documents', {
        method: 'POST',
        body: JSON.stringify({
          docType,
          title: title.trim(),
          fileName: fileName.trim(),
          contentBase64,
          expiryDate: expiryDate.trim() || undefined,
        }),
      });
      onNotify(
        `Document "${res.document.title}" uploaded to KYB repository as v${res.document.version} (PENDING review).`
      );
      await onReload();
      setSelectedDocId(res.document.id);
      setOriginal(null);
      setSearch('');
      setStatusFilter('ALL');
      setExpiryDate('');
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Document upload failed');
    } finally {
      setUploading(false);
    }
  };

  const handleExportCsv = () => {
    downloadCsv(
      `kyb-compliance-pack-${sme?.registration_number || 'sme'}.csv`,
      [
        'Title',
        'Document Type',
        'File Name',
        'Version',
        'Status',
        'Expiry Date',
        'Uploaded By',
        'Verified By',
        'Created At',
      ],
      filteredDocuments.map((d) => [
        d.title,
        d.doc_type,
        d.file_name,
        `v${d.version || 1}`,
        d.status,
        d.expiry_date || '',
        d.uploaded_by || '',
        d.verified_by || '',
        formatDateShort(d.created_at),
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
                <ShieldCheck className="h-3.5 w-3.5 text-amber-300" />
                KYB &amp; Compliance Vault
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300/30 bg-emerald-400/20 px-3 py-1 text-[11px] font-bold text-emerald-200">
                KYB: {sme?.kyb_status || 'UNKNOWN'}
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold text-purple-100">
                Reg: {sme?.registration_number || '—'} &bull; KRA: {sme?.kra_pin || '—'}
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold text-purple-100">
                Readiness: {metrics.readinessPct}%
              </span>
            </div>
            <h1 className="font-display text-2xl font-extrabold tracking-tight">
              KYB Documents, Mandates &amp; Registry Checks — {sme?.legal_name || 'SME Employer'}
            </h1>
            <p className="max-w-2xl text-xs text-purple-100/90">
              For payroll financing, upload your company registration certificate, CR12 with expiry date, and owner ID.
              After MKASH approves these originals, we will contact you to arrange physical due diligence.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={filteredDocuments.length === 0}
              className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-bold text-[#310264] shadow-sm transition hover:bg-purple-50 disabled:opacity-50"
            >
              <FileSpreadsheet className="h-3.5 w-3.5" /> Export Compliance Pack CSV
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
            >
              <Printer className="h-3.5 w-3.5" /> Print KYB Summary
            </button>
            {onNavigate && (
              <button
                type="button"
                onClick={() => onNavigate('sme:assets')}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
              >
                View Collateral <ArrowRight className="h-3.5 w-3.5" />
              </button>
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

      {/* 2. 4-CARD KYB & DOCUMENT READINESS KPI STRIP */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
            <span>Verified KYB categories</span>
            <ShieldCheck className="h-4 w-4 text-[#5B06B8]" />
          </div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="font-display text-2xl font-extrabold tabular-nums text-[#310264]">
              {metrics.coveredPillars}{' '}
              <span className="text-sm font-semibold text-[#5B4D72]">
                / {KYB_PILLARS.length}
              </span>
            </span>
            <span className="text-xs font-bold text-[#5B06B8]">{metrics.readinessPct}%</span>
          </div>
          <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
            <div
              className="h-full rounded-full bg-[#5B06B8]"
              style={{ width: `${metrics.readinessPct}%` }}
            />
          </div>
        </div>

        <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-800">
            <span>Verified Documents</span>
            <FileCheck2 className="h-4 w-4 text-emerald-600" />
          </div>
          <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-emerald-700">
            {metrics.verifiedCount}{' '}
            <span className="text-xs font-semibold">
              of {documents.length} total versions
            </span>
          </div>
          <div className="mt-1 text-[11px] text-emerald-800/90">
            Verified originals within their validity period
          </div>
        </div>

        <button
          type="button"
          onClick={() =>
            setStatusFilter((prev) => (prev === 'ATTENTION' ? 'ALL' : 'ATTENTION'))
          }
          className={`rounded-2xl border p-4 text-left shadow-sm transition ${
            metrics.attentionCount > 0
              ? 'border-amber-200 bg-amber-50/50 hover:border-amber-300'
              : 'border-[#E6E0F0] bg-white hover:border-[#5B06B8]/40'
          } ${statusFilter === 'ATTENTION' ? 'ring-2 ring-amber-400/30' : ''}`}
        >
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-amber-800">
            <span>Pending / Attention Needed</span>
            <ShieldAlert className="h-4 w-4 text-amber-600" />
          </div>
          <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-amber-700">
            {metrics.attentionCount}{' '}
            <span className="text-xs font-semibold">
              file{metrics.attentionCount === 1 ? '' : 's'}
            </span>
          </div>
          <div className="mt-1 text-[11px] text-amber-800/90">
            Pending, rejected or expiring &le;60d &bull; click to filter
          </div>
        </button>

        <div className="rounded-2xl border border-teal-200 bg-teal-50/40 p-4 shadow-sm">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-teal-800">
            <span>External Registry Checks</span>
            <BadgeCheck className="h-4 w-4 text-[#0B5C5F]" />
          </div>
          <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#0B5C5F]">
            {metrics.matchedChecksCount}{' '}
            <span className="text-xs font-semibold">
              / {metrics.totalChecksCount} matched
            </span>
          </div>
          <div className="mt-1 text-[11px] text-teal-800/90">
            BRS CR12, KRA PIN, Metropole CRB &amp; Sanctions
          </div>
        </div>
      </div>

      {/* 3. INTERACTIVE 6-PILLAR MANDATORY KYB CHECKLIST STRIP */}
      <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-bold uppercase tracking-wider text-[#310264]">
            Mandatory 6-Pillar SME KYB Checklist
          </div>
          <div className="text-[11px] text-[#5B4D72]">
            Choose a category to upload an original. Only the latest version counts. It must be verified and current.
          </div>
        </div>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {pillarStatuses.map((p) => (
            <div
              key={p.docType}
              className="flex items-center justify-between gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-3 text-xs"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <Badge
                    tone={
                      p.state === 'VERIFIED'
                        ? 'green'
                        : p.state === 'PENDING'
                        ? 'gold'
                        : 'red'
                    }
                  >
                    {p.state}
                  </Badge>
                  {p.maxVersion > 0 && (
                    <span className="rounded bg-purple-50 px-1.5 py-0.5 text-[10px] font-bold text-[#310264]">
                      v{p.latestDoc?.version}
                    </span>
                  )}
                </div>
                <div className="mt-1 break-words font-bold text-[#310264]">{p.label}</div>
              </div>
              <button
                type="button"
                disabled={!canUpload || uploading}
                onClick={() => handlePrefillUploader(p.docType)}
                className="shrink-0 rounded-lg border border-[#E6E0F0] bg-white px-2.5 py-1.5 text-[11px] font-bold text-[#310264] hover:border-[#5B06B8] hover:bg-[#F6F2FB]"
              >
                {p.maxVersion > 0 ? `Upload v${p.maxVersion + 1}` : 'Upload'}
              </button>
            </div>
          ))}
        </div>
      </div>

      {/* 4. SPLIT-PANE DOCUMENT VAULT & COMPLIANCE DOSSIER */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Left Pane: Searchable Document Vault + Facility Agreements & Signatories */}
        <div className="space-y-5 lg:col-span-7">
          {/* Card 1: Document Repository */}
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="font-display text-base font-extrabold text-[#310264]">
                  Versioned KYB &amp; Financial Evidence Repository
                </h2>
                <p className="text-xs text-[#5B4D72]">
                  Select any document to inspect verification audit metadata or upload a newer
                  version.
                </p>
              </div>
              <span className="rounded-full bg-[#F6F2FB] px-3 py-1 text-xs font-bold text-[#310264]">
                {filteredDocuments.length} of {documents.length}
              </span>
            </div>

            <div className="space-y-2.5">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search title, file name or document type..."
                  className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] py-2 pl-9 pr-3 text-xs text-[#310264] placeholder:text-[#5B4D72]/70 focus:border-[#5B06B8] focus:bg-white focus:outline-none"
                />
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    ['ALL', 'All Documents'],
                    ['VERIFIED', 'Verified'],
                    ['PENDING', 'Pending Review'],
                    ['REJECTED_EXPIRED', 'Rejected / Expired'],
                    ['ATTENTION', 'Expiring ≤60d / Attention'],
                  ] as [DocStatusFilter, string][]
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setStatusFilter(key)}
                    className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                      statusFilter === key
                        ? 'bg-[#310264] text-white'
                        : 'border border-[#E6E0F0] bg-[#FAF8FC] text-[#5B4D72] hover:bg-[#EDE4F8]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {filteredDocuments.length === 0 ? (
              <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-8 text-center text-xs text-[#5B4D72]">
                No documents match your search or status filter.
              </div>
            ) : (
              <div className="space-y-2.5">
                {filteredDocuments.map((d) => {
                  const isSelected = d.id === selectedDocId;
                  const expiring = isExpiringSoonOrExpired(d.expiry_date);
                  return (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => setSelectedDocId(d.id)}
                      className={`flex w-full flex-wrap items-center justify-between gap-3 rounded-2xl border p-3.5 text-left text-xs transition ${
                        isSelected
                          ? 'border-[#5B06B8] bg-[#F6F2FB]/60 ring-2 ring-[#5B06B8]/15'
                          : 'border-[#E6E0F0] bg-white hover:border-[#5B06B8]/40'
                      }`}
                    >
                      <div className="flex min-w-0 items-start gap-3">
                        <div className="rounded-xl bg-[#F6F2FB] p-2 text-[#5B06B8]">
                          <FileText className="h-4 w-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-bold text-[#310264]">{d.title}</span>
                            <span className="rounded bg-purple-100 px-1.5 py-0.5 text-[10px] font-bold text-[#310264]">
                              v{d.version || 1}
                            </span>
                            {expiring && <Badge tone="gold">Expiring / Expired</Badge>}
                          </div>
                          <div className="mt-0.5 text-[11px] text-[#5B4D72]">
                            <code className="break-all">{d.file_name}</code> &bull; {docTypeLabel(d.doc_type)}
                          </div>
                          <div className="mt-0.5 text-[10px] text-[#5B4D72]">
                            Uploaded {formatDateShort(d.created_at)}
                            {d.expiry_date ? ` • Expires ${d.expiry_date}` : ''}
                          </div>
                        </div>
                      </div>
                      <Badge>{d.status}</Badge>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Card 2: Executed Credit Facility Agreements & Authorised Signatories */}
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4">
            <h2 className="font-display text-base font-extrabold text-[#310264]">
              Executed Facility Agreements &amp; Authorised Signatories
            </h2>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 text-xs">
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#5B4D72]">
                  <Landmark className="h-3.5 w-3.5 text-[#5B06B8]" />
                  Executed Facility Contracts ({facilities.length})
                </div>
                {facilities.length === 0 ? (
                  <div className="rounded-xl bg-[#FAF8FC] p-3 text-[11px] text-[#5B4D72]">
                    No executed facilities yet.
                  </div>
                ) : (
                  facilities.map((f) => (
                    <div
                      key={f.id}
                      className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono-num font-bold text-[#310264]">
                          {f.facility_no}
                        </span>
                        <Badge>{f.status}</Badge>
                      </div>
                      <div className="mt-1 text-[11px] text-[#5B4D72]">
                        Agreement: <code className="break-all">{f.agreement_ref || 'Pending'}</code>
                      </div>
                      <div className="text-[10px] text-[#5B4D72]">
                        {f.product_family} &bull; {f.repayment_mode}
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#5B4D72]">
                  <UserCheck className="h-3.5 w-3.5 text-[#0B5C5F]" />
                  Directors &amp; Signatories ({directors.length})
                </div>
                {directors.length === 0 ? (
                  <div className="rounded-xl bg-[#FAF8FC] p-3 text-[11px] text-[#5B4D72]">
                    No signatories recorded.
                  </div>
                ) : (
                  directors.map((dir) => (
                    <div
                      key={dir.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-3"
                    >
                      <div>
                        <div className="font-bold text-[#310264]">{dir.full_name}</div>
                        <div className="text-[11px] text-[#5B4D72]">
                          {dir.capacity} &bull; {dir.ownership_pct}% stake
                        </div>
                      </div>
                      <Badge tone={dir.verified === 1 ? 'teal' : 'orange'}>{dir.verified === 1 ? 'VERIFIED' : 'UNVERIFIED'}</Badge>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Right Sticky Pane: Document Dossier + Drag-and-Drop Uploader + Verification Checks */}
        <div className="space-y-4 lg:col-span-5">
          <div className="sticky top-4 space-y-4">
            {/* Card 1: Selected Document Audit Dossier */}
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm">
              {!selectedDoc ? (
                <div className="py-6 text-center text-xs text-[#5B4D72]">
                  Select a document from the repository to inspect its version history and
                  verification audit metadata.
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[#E6E0F0] pb-3">
                    <div>
                      <div className="text-[10px] font-bold uppercase tracking-wider text-[#5B06B8]">
                        Document Audit Dossier
                      </div>
                      <h3 className="mt-0.5 font-display text-sm font-extrabold text-[#310264]">
                        {selectedDoc.title}
                      </h3>
                      <div className="text-[11px] text-[#5B4D72]">
                        <code className="break-all">{selectedDoc.file_name}</code>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Badge tone="purple">v{selectedDoc.version || 1}</Badge>
                      <Badge>{selectedDoc.status}</Badge>
                    </div>
                  </div>

                  {selectedDoc.sha256 ? (
                    <div className="rounded-xl bg-teal-50 p-3 text-xs text-teal-900">
                      <button type="button" className="min-h-11 font-bold underline" onClick={() =>
                        downloadKycOriginal(selectedDoc.id, selectedDoc.file_name).catch(error => onError(error.message))
                      }>Download original</button>
                      <p className="break-all">SHA-256 · {selectedDoc.sha256}</p>
                    </div>
                  ) : <p className="text-xs text-amber-800">Original unavailable. Upload a new version for review.</p>}
                  {selectedDoc.status === 'REJECTED' && (
                    <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-2.5 text-[11px] text-rose-800">
                      <AlertTriangle className="h-4 w-4 shrink-0" />
                      <span>
                        This document was marked REJECTED. Upload a corrected version below.
                      </span>
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-2 text-[11px]">
                    <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                      <div className="text-[#5B4D72]">Category</div>
                      <div className="mt-0.5 font-semibold text-[#310264]">
                        {docTypeLabel(selectedDoc.doc_type)}
                      </div>
                    </div>
                    <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                      <div className="text-[#5B4D72]">Expiry Date</div>
                      <div className="mt-0.5 font-semibold tabular-nums text-[#310264]">
                        {selectedDoc.expiry_date || 'No Expiry'}
                      </div>
                    </div>
                    <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                      <div className="text-[#5B4D72]">Uploaded By / Date</div>
                      <div className="mt-0.5 font-semibold text-[#310264]">
                        {selectedDoc.uploaded_by} &bull; {formatDateShort(selectedDoc.created_at)}
                      </div>
                    </div>
                    <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                      <div className="text-[#5B4D72]">Verified By</div>
                      <div className="mt-0.5 font-semibold text-[#310264]">
                        {selectedDoc.verified_by || 'Awaiting Compliance'}
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={!canUpload || uploading}
                    onClick={() =>
                      handlePrefillUploader(selectedDoc.doc_type, selectedDoc.title)
                    }
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-xs font-bold text-[#310264] hover:border-[#5B06B8] hover:bg-[#F6F2FB]"
                  >
                    <Upload className="h-3.5 w-3.5" /> Upload New Version (v
                    {Number(selectedDoc.version || 1) + 1})
                  </button>
                </div>
              )}
            </div>

            {/* Card 2: Drag-and-Drop Evidence Uploader */}
            <form
              onSubmit={handleUploadDocument}
              className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-3.5 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="font-display text-sm font-extrabold text-[#310264]">
                    Upload KYB / Financial Evidence
                  </h3>
                  <p className="text-[11px] text-[#5B4D72]">
                    Uploader: <strong>{user.fullName}</strong> ({user.role})
                  </p>
                </div>
                <Badge tone="teal">Will upload as v{nextVersionForSelectedDocType}</Badge>
              </div>

              {!canUpload && <p>Read only. An authorised team member can upload evidence.</p>}
              <fieldset disabled={!canUpload || uploading} className="min-w-0 space-y-3 disabled:opacity-60">
              {/* Interactive Dropzone */}
              <label
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  applyLocalFile(e.dataTransfer.files?.[0]);
                }}
                className={`flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed p-4 text-center transition ${
                  dragOver
                    ? 'border-[#5B06B8] bg-[#F6F2FB]'
                    : 'border-[#E6E0F0] bg-[#FAF8FC] hover:border-[#5B06B8]/50'
                }`}
              >
                <Upload className="h-5 w-5 text-[#5B06B8]" />
                <div className="mt-1.5 font-bold text-[#310264]">
                  Drop PDF / CSV / Image here or click to browse
                </div>
                <div className="mt-0.5 text-[11px] text-[#5B4D72]">
                  {original
                    ? `Selected ${fileName} (${formatBytes(original.size)})`
                    : 'Up to 8 MiB · Original saved for Main review'}
                </div>
                <input
                  type="file"
                  accept=".pdf,.csv,.png,.jpg,.jpeg"
                  className="sr-only"
                  onChange={(e) => { applyLocalFile(e.target.files?.[0]); e.target.value = ''; }}
                />
              </label>

              <div>
                <label className="mb-1 block font-bold text-[#310264]">Document Type</label>
                <select
                  value={docType}
                  onChange={(e) => {
                    const nextType = e.target.value;
                    setDocType(nextType);
                    const opt = DOC_TYPE_OPTIONS.find((o) => o.value === nextType);
                    if (opt) setTitle(opt.suggestedTitle);
                  }}
                  className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 font-semibold text-[#310264]"
                >
                  {DOC_TYPE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="mb-1 block font-bold text-[#310264]">Document Title</label>
                <input
                  ref={titleInputRef}
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Document Title"
                  className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-[#310264]"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">File Name</label>
                  <input
                    type="text"
                    required
                    value={fileName}
                    readOnly
                    placeholder="document.pdf"
                    className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-[#310264]"
                  />
                </div>
                <div>
                  <label className="mb-1 flex items-center gap-1 font-bold text-[#310264]">
                    <CalendarClock className="h-3 w-3 text-[#5B06B8]" />
                    Expiry date {docType==='CR12_OWNERSHIP'?'(required)':'(optional)'}
                  </label>
                  <input
                    type="date"
                    required={docType==='CR12_OWNERSHIP'} value={expiryDate}
                    onChange={(e) => setExpiryDate(e.target.value)}
                    className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-[#310264]"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={uploading || !original}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#310264] px-4 py-3 text-xs font-bold text-white shadow-sm transition hover:bg-[#45078A] disabled:opacity-50"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                {uploading ? 'Uploading Evidence...' : 'Upload Evidence to KYB Repository'}
              </button>
              </fieldset>
            </form>

            {/* Card 3: External Verification Checks */}
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 font-display text-sm font-extrabold text-[#310264]">
                  <Building2 className="h-4 w-4 text-[#0B5C5F]" />
                  External Registry Verification Checks
                </div>
                <span className="text-[11px] font-semibold text-[#5B4D72]">
                  {verificationChecks.length} check{verificationChecks.length === 1 ? '' : 's'}
                </span>
              </div>

              {verificationChecks.length === 0 ? (
                <div className="rounded-xl bg-[#FAF8FC] p-4 text-center text-[11px] text-[#5B4D72]">
                  No external BRS / KRA / CRB registry checks recorded yet.
                </div>
              ) : (
                <div className="space-y-2">
                  {verificationChecks.map((chk) => (
                    <div
                      key={chk.id}
                      className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-3 text-[11px]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-[#310264]">
                          {chk.provider.replace(/_/g, ' ')}
                        </span>
                        <Badge>{chk.result_status}</Badge>
                      </div>
                      <div className="mt-1 text-[#310264]">
                        Ref: <code className="break-all">{chk.reference_no}</code> &bull;{' '}
                        {formatDateShort(chk.checked_at)}
                      </div>
                      <div className="mt-0.5 text-[#5B4D72]">{chk.summary}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
