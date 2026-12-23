import { NumberField } from '../../components/common/NumberField';
import { DocumentReview } from '../../components/common/DocumentReview';
import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  Landmark,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { apiFetch, getStoredToken } from '../../api/client';
import { Badge } from '../../components/common/Badge';
import { Modal } from '../../components/common/Modal';

export interface RiskEvidencePanelProps {
  applicationId: string;
  borrowerName: string;
  documents: any[];
  kycDocuments: any[];
  canEdit?: boolean;
  canDelete?: boolean;
  onReload: () => void;
  onApplyExtractedStatement: (summary: any, docTitle: string) => void;
  onFlagIntegrityOnScorecard: (docTitle: string) => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

const DOC_CATEGORIES = [
  { value: 'BANK_STATEMENT', label: 'Bank Statement (6–12m PDF / CSV)', pillar: 'CAT1_STATEMENTS', isStatement: true },
  { value: 'MPESA_STATEMENT', label: 'M-Pesa Paybill / Till Statement (6–12m PDF / CSV)', pillar: 'CAT1_STATEMENTS', isStatement: true },
  { value: 'COMPANY_CR12', label: 'BRS CR12 / Beneficial Ownership', pillar: 'CAT3_COMPANY', isStatement: false },
  { value: 'CERT_INCORPORATION', label: 'Certificate of Incorporation / Business Reg', pillar: 'CAT3_COMPANY', isStatement: false },
  { value: 'KRA_PIN_TCC', label: 'KRA PIN & Tax Compliance Certificate (TCC)', pillar: 'CAT3_COMPANY', isStatement: false },
  { value: 'ISP_CAK_LICENCE', label: 'CAK ISP Licence / Regulatory Permit', pillar: 'CAT3_COMPANY', isStatement: false },
  { value: 'MANAGEMENT_ACCOUNTS', label: 'Management Accounts / P&L & Cash Flow', pillar: 'CAT2_FINANCIALS', isStatement: false },
  { value: 'AUDITED_FINANCIALS', label: 'Audited Financial Statements', pillar: 'CAT2_FINANCIALS', isStatement: false },
  { value: 'MRR_CONTRACTS', label: 'Recurring Customer Contracts / MRR Billing Schedule', pillar: 'CAT2_FINANCIALS', isStatement: false },
  { value: 'CRB_REPORT', label: 'CRB Credit Bureau Report (Company / Directors)', pillar: 'CAT4_CRB', isStatement: false },
  { value: 'COLLATERAL_DOC', label: 'Collateral Valuation / Chattel / Insurance Policy', pillar: 'COLLATERAL', isStatement: false },
  { value: 'OTHER', label: 'Other Underwriting Supporting Evidence', pillar: 'COLLATERAL', isStatement: false },
];

const PROVENANCE_OPTIONS = [
  { value: 'OFFICIAL_DIGITAL_EXPORT', label: 'Official Bank / M-Pesa Digital PDF or CSV' },
  { value: 'DIRECT_API_OPEN_BANKING', label: 'Direct API / Open Banking Feed' },
  { value: 'CERTIFIED_REGISTRY_COPY', label: 'Certified Registry / CPA / Advocate Copy' },
  { value: 'SCANNED_PHYSICAL_COPY', label: 'Scanned Physical Document (Lower Confidence)' },
];

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function reviewTone(status: string): 'teal' | 'orange' | 'magenta' | 'purple' {
  if (status === 'VERIFIED') return 'teal';
  if (status === 'PENDING_REVIEW') return 'orange';
  if (status === 'FLAGGED_INTEGRITY' || status === 'REJECTED') return 'magenta';
  return 'purple';
}

function guessCategoryFromName(name: string): string {
  const n = name.toLowerCase();
  if (n.includes('mpesa') || n.includes('m-pesa') || n.includes('paybill') || n.includes('till')) return 'MPESA_STATEMENT';
  if (n.includes('bank') || n.includes('kcb') || n.includes('equity') || n.includes('ncba') || n.includes('coop') || n.includes('statement')) return 'BANK_STATEMENT';
  if (n.includes('cr12')) return 'COMPANY_CR12';
  if (n.includes('incorp') || n.includes('cert')) return 'CERT_INCORPORATION';
  if (n.includes('kra') || n.includes('tcc') || n.includes('tax')) return 'KRA_PIN_TCC';
  if (n.includes('cak') || n.includes('licence') || n.includes('license') || n.includes('isp')) return 'ISP_CAK_LICENCE';
  if (n.includes('crb') || n.includes('metropole') || n.includes('transunion')) return 'CRB_REPORT';
  if (n.includes('audit')) return 'AUDITED_FINANCIALS';
  if (n.includes('mrr') || n.includes('contract')) return 'MRR_CONTRACTS';
  if (n.includes('account') || n.includes('pnl') || n.includes('balance')) return 'MANAGEMENT_ACCOUNTS';
  return 'BANK_STATEMENT';
}

function downloadSampleStatementCsv() {
  const rows = [
    'Date,Description,Credit,Debit,Balance',
    '2026-05-03,M-Pesa Paybill Customer Subscriptions Batch,820000,0,1420000',
    '2026-05-08,Corporate Fiber Invoice Settlement,490000,0,1910000',
    '2026-05-14,Bandwidth Upstream Provider Payment,0,640000,1270000',
    '2026-05-19,SMB Internet Subscriptions,340000,0,1610000',
    '2026-05-24,Staff Payroll & Office Rent,0,890000,720000',
    '2026-05-28,Month-End Corporate Retainers,690000,0,1410000',
    '2026-06-02,M-Pesa Paybill Customer Subscriptions Batch,860000,0,2270000',
    '2026-06-09,Inter-Account Sweep Own Account,180000,0,2450000',
    '2026-06-12,Corporate Fiber Settlement,510000,0,2960000',
    '2026-06-15,Upstream Transit & Power,0,670000,2290000',
    '2026-06-22,SME Broadband Collections,390000,0,2680000',
    '2026-06-25,Payroll & Operating Costs,0,910000,1770000',
    '2026-06-29,Month-End Enterprise Billing,720000,0,2490000',
    '2026-07-04,M-Pesa Paybill Customer Subscriptions Batch,910000,0,3400000',
    '2026-07-10,Corporate SLA Renewals,520000,0,3920000',
    '2026-07-16,Upstream Fibre Transit & Rack Rent,0,690000,3230000',
    '2026-07-23,SME Recurring Receipts,410000,0,3640000',
    '2026-07-26,Payroll & Operations,0,930000,2710000',
    '2026-07-30,Month-End Enterprise Billing,740000,0,3450000',
    '2026-08-03,M-Pesa Paybill Customer Subscriptions Batch,950000,0,4400000',
    '2026-08-08,Corporate Fiber Billing,540000,0,4940000',
    '2026-08-14,Upstream Provider Settlement,0,700000,4240000',
    '2026-08-21,SME Collections,430000,0,4670000',
    '2026-08-25,Payroll & Operating Costs,0,940000,3730000',
    '2026-08-29,Month-End Corporate Retainers,760000,0,4490000',
    '2026-09-02,M-Pesa Paybill Customer Subscriptions Batch,980000,0,5470000',
    '2026-09-09,Corporate SLA Receipts,560000,0,6030000',
    '2026-09-15,Bandwidth & Infrastructure OpEx,0,710000,5320000',
    '2026-09-22,SME Recurring Receipts,440000,0,5760000',
    '2026-09-25,Payroll & Field Operations,0,950000,4810000',
    '2026-09-29,Month-End Enterprise Billing,790000,0,5600000',
    '2026-10-04,M-Pesa Paybill Customer Subscriptions Batch,1040000,0,6640000',
    '2026-10-08,Corporate Fiber Billing,580000,0,7220000',
    '2026-10-15,Bandwidth & Data Centre OpEx,0,720000,6500000',
    '2026-10-21,SME Broadband Receipts,460000,0,6960000',
    '2026-10-25,Payroll & Overhead,0,960000,6000000',
    '2026-10-29,Month-End Enterprise Billing,820000,0,6820000',
  ].join('\n');
  const blob = new Blob([rows], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'sample_mpesa_bank_statement_6m.csv';
  a.click();
  URL.revokeObjectURL(url);
}

export const RiskEvidencePanel: React.FC<RiskEvidencePanelProps> = ({
  applicationId,
  borrowerName,
  documents,
  kycDocuments,
  canEdit = true,
  canDelete = true,
  onReload,
  onApplyExtractedStatement,
  onFlagIntegrityOnScorecard,
  onNotify,
  onError,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [form, setForm] = useState({
    docCategory: 'BANK_STATEMENT',
    title: '',
    coverageMonths: 6,
    sourceProvenance: 'OFFICIAL_DIGITAL_EXPORT',
    notes: '',
  });

  // Preview Modal state
  const [previewDoc, setPreviewDoc] = useState<{ doc: any; blobUrl: string; textContent?: string } | null>(null);
  const [loadingPreviewId, setLoadingPreviewId] = useState<string | null>(null);

  // Pillar Readiness Summary
  const pillars = useMemo(() => {
    const checkPillar = (pillar: string, kycFallbackTypes: string[] = []) => {
      const docs = documents.filter((d) => d.policy_pillar === pillar);
      const flagged = docs.some((d) => d.review_status === 'FLAGGED_INTEGRITY');
      const verifiedCount =
        docs.filter((d) => d.review_status === 'VERIFIED').length +
        kycDocuments.filter((k) => k.status === 'VERIFIED' && kycFallbackTypes.includes(k.doc_type)).length;
      const totalCount =
        docs.length + kycDocuments.filter((k) => kycFallbackTypes.includes(k.doc_type)).length;
      return { docs, flagged, verifiedCount, totalCount };
    };

    return [
      {
        id: 'CAT1_STATEMENTS',
        label: 'Bank & M-Pesa Statements',
        sub: 'Cat 1 (40 pts) • 6–12m statements',
        icon: Landmark,
        ...checkPillar('CAT1_STATEMENTS'),
      },
      {
        id: 'CAT2_FINANCIALS',
        label: 'Financials & MRR Proof',
        sub: 'Cat 2 (25 pts) • P&L, contracts',
        icon: FileSpreadsheet,
        ...checkPillar('CAT2_FINANCIALS'),
      },
      {
        id: 'CAT3_COMPANY',
        label: 'Company & Governance Docs',
        sub: 'Cat 3 & 5 (25 pts) • CR12, KRA, CAK',
        icon: Building2,
        ...checkPillar('CAT3_COMPANY', ['CR12_OWNERSHIP', 'KRA_PIN', 'NATIONAL_ID']),
      },
      {
        id: 'CAT4_CRB',
        label: 'CRB Credit Reports',
        sub: 'Cat 4 (10 pts) • Company & directors',
        icon: ShieldCheck,
        ...checkPillar('CAT4_CRB'),
      },
    ];
  }, [documents, kycDocuments]);

  const handleFilePicked = (file: File | null) => {
    if (!file) return;
    if (file.size > 12 * 1024 * 1024) {
      onError('File exceeds maximum allowed size of 12 MB.');
      return;
    }
    setSelectedFile(file);
    const guessedCat = guessCategoryFromName(file.name);
    const cleanTitle = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
    setForm((prev) => ({
      ...prev,
      docCategory: guessedCat,
      title: prev.title.trim() ? prev.title : cleanTitle,
    }));
  };

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile) {
      onError('Please choose or drag-and-drop a file to upload.');
      return;
    }
    setUploading(true);
    try {
      const contentBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Failed to read selected file'));
        reader.readAsDataURL(selectedFile);
      });

      const res = await apiFetch<{ document: any; extractedMetrics: any }>(
        `/credit/applications/${applicationId}/documents`,
        {
          method: 'POST',
          body: JSON.stringify({
            docCategory: form.docCategory,
            title: form.title.trim() || selectedFile.name,
            fileName: selectedFile.name,
            mimeType: selectedFile.type || 'application/octet-stream',
            contentBase64,
            coverageMonths: form.coverageMonths,
            sourceProvenance: form.sourceProvenance,
            notes: form.notes,
          }),
        }
      );

      setSelectedFile(null);
      setForm((prev) => ({ ...prev, title: '', notes: '' }));
      if (fileInputRef.current) fileInputRef.current.value = '';

      if (res.extractedMetrics) {
        onNotify(
          `Uploaded ${res.document.file_name} & auto-extracted ${res.extractedMetrics.monthsCovered} month(s) (${res.extractedMetrics.rowCount} txns) for 6-window timing!`
        );
      } else {
        onNotify(`Uploaded ${res.document.file_name} (SHA-256 verified) to Risk Review Evidence Room.`);
      }
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Document upload failed');
    } finally {
      setUploading(false);
    }
  };

  const handleReviewStatus = async (
    doc: any,
    reviewStatus: 'VERIFIED' | 'FLAGGED_INTEGRITY' | 'REJECTED',
    reviewNotes?: string
  ) => {
    try {
      await apiFetch(`/credit/applications/${applicationId}/documents/${doc.id}/review`, {
        method: 'PATCH',
        body: JSON.stringify({ reviewStatus, reviewNotes }),
      });
      if (reviewStatus === 'FLAGGED_INTEGRITY') {
        onFlagIntegrityOnScorecard(doc.title);
      } else {
        onNotify(`Marked "${doc.title}" as ${reviewStatus}.`);
      }
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Document review update failed');
    }
  };

  const handleDelete = async (doc: any) => {
    try {
      await apiFetch(`/credit/applications/${applicationId}/documents/${doc.id}`, {
        method: 'DELETE',
      });
      onNotify(`Removed "${doc.title}" from evidence pack.`);
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Delete failed');
    }
  };

  const openDocumentFile = async (doc: any, downloadOnly = false) => {
    setLoadingPreviewId(doc.id);
    try {
      const token = getStoredToken();
      const res = await fetch(
        `/api/credit/applications/${applicationId}/documents/${doc.id}/file${downloadOnly ? '?download=1' : ''}`,
        {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        }
      );
      if (!res.ok) {
        const j = await res.json().catch(() => ({ error: 'File unavailable' }));
        throw new Error(j.error || `Failed to load file (${res.status})`);
      }
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);

      if (downloadOnly) {
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = doc.file_name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);
        return;
      }

      let textContent: string | undefined;
      if ((doc.mime_type || '').includes('csv') || (doc.mime_type || '').includes('text') || doc.file_name?.toLowerCase().endsWith('.csv')) {
        textContent = await blob.text();
      }
      setPreviewDoc({ doc, blobUrl, textContent });
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Could not open document');
    } finally {
      setLoadingPreviewId(null);
    }
  };

  const closePreview = () => {
    if (previewDoc?.blobUrl) {
      URL.revokeObjectURL(previewDoc.blobUrl);
    }
    setPreviewDoc(null);
  };

  const selectedCategoryMeta = DOC_CATEGORIES.find((c) => c.value === form.docCategory);

  return (
    <div className="space-y-4 text-xs">
      {/* 4-Pillar Evidence Readiness Checklist */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {pillars.map((p) => {
          const Icon = p.icon;
          const borderClass = p.flagged
            ? 'border-l-[#B42318]'
            : p.verifiedCount > 0
            ? 'border-l-[#17803A]'
            : p.totalCount > 0
            ? 'border-l-[#1F9D45]'
            : 'border-l-[#DCE4F2]';
          return (
            <div
              key={p.id}
              className={`rounded-2xl border border-[#DCE4F2] border-l-4 ${borderClass} bg-white p-3.5 shadow-xs`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-bold text-[#162E6E]">
                  <Icon className="h-3.5 w-3.5 text-[#0149C5]" /> {p.label}
                </span>
                <Badge tone={p.flagged ? 'magenta' : p.verifiedCount > 0 ? 'teal' : p.totalCount > 0 ? 'orange' : 'purple'}>
                  {p.flagged ? 'FLAGGED' : p.verifiedCount > 0 ? `${p.verifiedCount} VERIFIED` : p.totalCount > 0 ? 'PENDING' : 'MISSING'}
                </Badge>
              </div>
              <div className="mt-1 text-[10px] text-[#4A5878]">{p.sub}</div>
            </div>
          );
        })}
      </div>

      <div className="grid gap-5 lg:grid-cols-12">
        {/* Left: Drag-and-Drop Document Upload Studio (5 cols) */}
        <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 lg:col-span-5 space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#162E6E]">
                <Upload className="h-4 w-4 text-[#0149C5]" /> Upload Underwriting Documents
              </h2>
              <p className="text-[11px] text-[#4A5878]">
                Upload Bank/M-Pesa statements, CR12, KRA TCC, CAK licences, P&amp;L &amp; CRB reports for {borrowerName}. Uploaded content is sent to Groq for extraction and integrity review.
              </p>
            </div>
          </div>

          <form onSubmit={handleUpload} className="space-y-3">
            {/* Drag & Drop Zone */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                handleFilePicked(e.dataTransfer.files?.[0] || null);
              }}
              onClick={() => fileInputRef.current?.click()}
              className={`cursor-pointer rounded-2xl border-2 border-dashed p-5 text-center transition ${
                dragOver
                  ? 'border-[#0149C5] bg-[#F1F6FF]'
                  : selectedFile
                  ? 'border-[#17803A] bg-[#F2FAF3]'
                  : 'border-[#C4D1EB] bg-[#F7F9FE] hover:border-[#0149C5]'
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,.csv,.xlsx,.xls,.png,.jpg,.jpeg,.webp,.doc,.docx,.txt"
                onChange={(e) => handleFilePicked(e.target.files?.[0] || null)}
                className="hidden"
              />
              {selectedFile ? (
                <div className="space-y-1">
                  <CheckCircle2 className="mx-auto h-6 w-6 text-[#17803A]" />
                  <div className="font-bold text-[#162E6E]">{selectedFile.name}</div>
                  <div className="text-[11px] text-[#17803A]">
                    {formatBytes(selectedFile.size)} • Ready to upload &amp; SHA-256 hash
                  </div>
                </div>
              ) : (
                <div className="space-y-1">
                  <Upload className="mx-auto h-6 w-6 text-[#0149C5]" />
                  <div className="font-bold text-[#162E6E]">Drop file here or click to browse</div>
                  <div className="text-[10px] text-[#4A5878]">
                    Supports PDF, CSV (auto-parses 6-window cash flows), Excel, PNG/JPG, Word • Max 12 MB
                  </div>
                </div>
              )}
            </div>

            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Document Type</label>
              <select
                value={form.docCategory}
                onChange={(e) => setForm({ ...form, docCategory: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-medium text-[#162E6E]"
              >
                {DOC_CATEGORIES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Document Title</label>
              <input
                required
                placeholder="e.g. KCB Corporate 12-Month Bank Statement (Nov 2025 – Oct 2026)"
                value={form.title}
                onChange={(e) => setForm({ ...form, title: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Source Provenance</label>
                <select
                  value={form.sourceProvenance}
                  onChange={(e) => setForm({ ...form, sourceProvenance: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-2.5 py-2 text-[11px]"
                >
                  {PROVENANCE_OPTIONS.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>
              {selectedCategoryMeta?.isStatement ? (
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Coverage Months</label>
                  <NumberField
                    type="number"
                    min={0}
                    max={36}
                    value={form.coverageMonths}
                    onChange={(e) => setForm({ ...form, coverageMonths: Number(e.target.value) })}
                    className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-mono-num"
                  />
                </div>
              ) : (
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Review Note</label>
                  <input
                    placeholder="Optional reference..."
                    value={form.notes}
                    onChange={(e) => setForm({ ...form, notes: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
              )}
            </div>

            <button
              type="submit"
              disabled={!canEdit || uploading || !selectedFile}
              className="rc-btn-primary w-full inline-flex items-center justify-center gap-1.5 rounded-xl py-2.5 font-semibold disabled:opacity-50"
            >
              <Upload className="h-3.5 w-3.5" />
              {!canEdit ? 'Read-Only Access' : uploading ? 'Uploading & Hashing...' : 'Upload to Risk Evidence Vault'}
            </button>
          </form>

          {/* Sample Statement CSV Helper */}
          <div className="flex items-center justify-between gap-2 rounded-xl border border-[#17803A]/30 bg-[#F2FAF3] p-3 text-[11px]">
            <div className="text-[#126430]">
              <strong>CSV Auto-Analysis:</strong> Upload a Bank or M-Pesa CSV to auto-extract 6-window timing &amp; cash flows.
            </div>
            <button
              type="button"
              onClick={downloadSampleStatementCsv}
              className="shrink-0 rounded-lg bg-[#17803A] px-2.5 py-1.5 font-semibold text-white hover:bg-[#126430]"
            >
              Sample CSV
            </button>
          </div>
        </div>

        {/* Right: Uploaded Risk Documents + KYC Vault (7 cols) */}
        <div className="space-y-4 lg:col-span-7">
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h2 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#162E6E]">
                <FileText className="h-4 w-4 text-[#0149C5]" /> Application Risk Evidence Pack ({documents.length})
              </h2>
              <span className="text-[11px] text-[#4A5878]">
                SHA-256 integrity hashed • Verify or flag documents directly
              </span>
            </div>

            {documents.length === 0 ? (
              <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-6 text-center text-[#4A5878]">
                No risk review documents uploaded for this application yet. Upload Bank/M-Pesa statements, CR12, Financials, or CRB reports on the left.
              </div>
            ) : (
              <div className="space-y-3">
                {documents.map((doc) => {
                  const ext = doc.extracted_summary;
                  return (
                    <div
                      key={doc.id}
                      className={`rounded-xl border p-3.5 transition ${
                        doc.review_status === 'FLAGGED_INTEGRITY'
                          ? 'border-[#B42318]/50 bg-[#FEF3F2]'
                          : 'border-[#DCE4F2] bg-[#F7F9FE]'
                      }`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge tone="purple">{doc.doc_category.replace(/_/g, ' ')}</Badge>
                            <Badge tone={reviewTone(doc.review_status)}>{doc.review_status.replace(/_/g, ' ')}</Badge>
                            {doc.coverage_months > 0 && (
                              <span className="rounded-full bg-white px-2 py-0.5 text-[10px] font-bold text-[#17803A] border border-[#17803A]/30">
                                {doc.coverage_months}m coverage
                              </span>
                            )}
                          </div>
                          <div className="mt-1.5 text-sm font-bold text-[#162E6E]">{doc.title}</div>
                          <div className="mt-0.5 text-[11px] text-[#4A5878]">
                            <span className="font-mono-num">{doc.file_name}</span> • {formatBytes(doc.file_size_bytes)} • SHA-256:{' '}
                            <span className="font-mono-num">{String(doc.sha256_hash || '').slice(0, 12)}…</span>
                          </div>
                          <div className="mt-0.5 text-[10px] text-[#4A5878]">
                            Uploaded by {doc.uploaded_by} • Provenance: {String(doc.source_provenance || '').replace(/_/g, ' ')}
                            {doc.review_notes && <> • <em>{doc.review_notes}</em></>}
                          </div>
                        </div>

                        {/* Actions */}
                        <div className="flex flex-wrap items-center gap-1.5">
                          {doc.has_file === 1 && (
                            <>
                              <button
                                type="button"
                                disabled={loadingPreviewId === doc.id}
                                onClick={() => openDocumentFile(doc, false)}
                                className="inline-flex items-center gap-1 rounded-lg border border-[#162E6E]/25 bg-white px-2.5 py-1 text-[10px] font-semibold text-[#162E6E] hover:bg-[#F1F6FF]"
                              >
                                <Eye className="h-3 w-3" /> View
                              </button>
                              <button
                                type="button"
                                onClick={() => openDocumentFile(doc, true)}
                                className="inline-flex items-center gap-1 rounded-lg border border-[#DCE4F2] bg-white px-2 py-1 text-[10px] font-semibold text-[#4A5878] hover:bg-[#F1F6FF]"
                                title="Download file"
                              >
                                <Download className="h-3 w-3" />
                              </button>
                            </>
                          )}
                          {canEdit && doc.review_status !== 'VERIFIED' && (
                            <button
                              type="button"
                              onClick={() => handleReviewStatus(doc, 'VERIFIED', 'Verified authentic by Credit Underwriting')}
                              className="inline-flex items-center gap-1 rounded-lg bg-[#17803A] px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-[#126430]"
                            >
                              <CheckCircle2 className="h-3 w-3" /> Verify
                            </button>
                          )}
                          {canEdit && doc.review_status !== 'FLAGGED_INTEGRITY' && (
                            <button
                              type="button"
                              onClick={() =>
                                handleReviewStatus(
                                  doc,
                                  'FLAGGED_INTEGRITY',
                                  'Flagged for suspected alteration / reconciliation discrepancy'
                                )
                              }
                              className="inline-flex items-center gap-1 rounded-lg border border-[#B42318]/40 bg-white px-2.5 py-1 text-[10px] font-semibold text-[#B42318] hover:bg-[#B42318] hover:text-white transition"
                            >
                              <ShieldAlert className="h-3 w-3" /> Flag
                            </button>
                          )}
                          {canDelete && (
                            <button
                              type="button"
                              onClick={() => handleDelete(doc)}
                              className="rounded-lg border border-[#DCE4F2] bg-white p-1 text-[#4A5878] hover:text-[#B42318]"
                              title="Remove document"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Auto-Extracted CSV Statement Metrics + One-Click Apply to Policy v1.0 Scorecard */}
                      <DocumentReview key={doc.id} summary={ext} reviewPath={`/credit/applications/${applicationId}/documents/${doc.id}/page-review`} pdfPath={`/credit/applications/${applicationId}/documents/${doc.id}/file`} />
                      {ext?.rowCount > 0 && (
                        <div className="mt-3 rounded-xl border border-[#17803A]/35 bg-white p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-1 font-bold text-[#17803A]">
                              <Sparkles className="h-3.5 w-3.5" /> Auto-Extracted Statement Analytics ({ext.rowCount} transactions • {ext.monthsCovered} months)
                            </span>
                            <button
                              type="button"
                              onClick={() => onApplyExtractedStatement(ext, doc.title)}
                              className="rounded-lg bg-[#162E6E] px-3 py-1 text-[10px] font-semibold text-white hover:bg-[#042A9C]"
                            >
                              Apply Extracted Data to Scorecard →
                            </button>
                          </div>
                          <div className="mt-2 grid grid-cols-2 gap-2 font-mono-num text-[11px] sm:grid-cols-4">
                            <div>
                              <span className="text-[#4A5878]">Avg Mo Inflow:</span>{' '}
                              <strong className="text-[#162E6E]">KES {Number(ext.avgMonthlyRevenueKes || 0).toLocaleString()}</strong>
                            </div>
                            <div>
                              <span className="text-[#4A5878]">Avg Mo Outflow:</span>{' '}
                              <strong className="text-[#162E6E]">KES {Number(ext.avgMonthlyExpenseKes || 0).toLocaleString()}</strong>
                            </div>
                            <div>
                              <span className="text-[#4A5878]">Excl. Sweeps:</span>{' '}
                              <strong className="text-[#0149C5]">KES {Number(ext.excludedTransfersKes || 0).toLocaleString()}</strong>
                            </div>
                            <div>
                              <span className="text-[#4A5878]">CV / Trend:</span>{' '}
                              <strong className="text-[#17803A]">
                                {ext.monthlyReceiptCvPct ?? 'N/A'}% / {ext.recentRevenueTrendPct !== null ? `${ext.recentRevenueTrendPct >= 0 ? '+' : ''}${ext.recentRevenueTrendPct}%` : 'N/A'}
                              </strong>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Linked Borrower KYB / KYC Vault (Read-only mirror so CR12 / KRA PIN aren't duplicated) */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5">
            <div className="mb-2.5 flex items-center justify-between">
              <h3 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#162E6E]">
                <ShieldCheck className="h-4 w-4 text-[#17803A]" /> Borrower KYB / KYC Documents on File ({kycDocuments.length})
              </h3>
              <span className="text-[10px] text-[#4A5878]">Pulled automatically from Registration → Verification → Documents</span>
            </div>
            {kycDocuments.length === 0 ? (
              <p className="text-[#4A5878]">No prior KYB/KYC documents linked to this borrower.</p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {kycDocuments.map((k) => (
                  <div key={k.id} className="flex items-center justify-between rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                    <div>
                      <div className="font-bold text-[#162E6E]">{k.title}</div>
                      <div className="font-mono-num text-[10px] text-[#4A5878]">{k.file_name} • {k.doc_type}</div>
                    </div>
                    <Badge tone={k.status === 'VERIFIED' ? 'teal' : 'orange'}>{k.status}</Badge>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Document Inline Preview Modal */}
      <Modal
        open={!!previewDoc}
        onClose={closePreview}
        title={previewDoc ? `${previewDoc.doc.title} — ${previewDoc.doc.file_name}` : ''}
      >
        {previewDoc && (
          <div className="space-y-3 text-xs">
            <div className="flex items-center justify-between rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 text-[11px]">
              <span>SHA-256: <strong className="font-mono-num">{previewDoc.doc.sha256_hash.slice(0, 24)}…</strong></span>
              <button
                type="button"
                onClick={() => openDocumentFile(previewDoc.doc, true)}
                className="inline-flex items-center gap-1 font-bold text-[#0149C5] hover:underline"
              >
                <Download className="h-3.5 w-3.5" /> Download Original
              </button>
            </div>
            {previewDoc.textContent !== undefined ? (
              <pre className="max-h-96 overflow-auto rounded-xl border border-[#DCE4F2] bg-[#0F1B3D] p-3 font-mono-num text-[11px] text-white/90">
                {previewDoc.textContent}
              </pre>
            ) : (previewDoc.doc.mime_type || '').startsWith('image/') ? (
              <img
                src={previewDoc.blobUrl}
                alt={previewDoc.doc.title}
                className="max-h-96 w-full rounded-xl border border-[#DCE4F2] object-contain"
              />
            ) : (previewDoc.doc.mime_type || '') === 'application/pdf' ? (
              <iframe
                src={previewDoc.blobUrl}
                title={previewDoc.doc.title}
                className="h-96 w-full rounded-xl border border-[#DCE4F2]"
              />
            ) : (
              <div className="flex items-center gap-2 rounded-xl border border-[#F59E0B]/50 bg-[#FFFBEB] p-4 text-[#9C5C00]">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>Inline browser preview is unavailable for this file format. Click <strong>Download Original</strong> above to inspect locally.</span>
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
};
