import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Award,
  BadgeCheck,
  Bot,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  FileCheck2,
  FileSpreadsheet,
  FileText,
  GitCompare,
  History,
  Layers,
  PackagePlus,
  Printer,
  RefreshCw,
  Scale,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  TrendingUp,
  Upload,
  X,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';

interface ClientCreditScoringModuleProps {
  user: AuthUser;
  activeNav: string;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

interface QueuedUploadFile {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  base64: string;
  category: string;
  title: string;
}

const DOC_CATEGORIES: Array<{ value: string; label: string; pillar: string }> = [
  { value: 'MPESA_STATEMENT', label: 'M-Pesa Paybill / Till Statement (CSV / PDF)', pillar: 'Statements (40 pts)' },
  { value: 'BANK_STATEMENT', label: 'Bank Account Statement (CSV / PDF)', pillar: 'Statements (40 pts)' },
  { value: 'MANAGEMENT_ACCOUNTS', label: 'Management Accounts', pillar: 'Financials (25 pts)' },
  { value: 'AUDITED_FINANCIALS', label: 'Audited Financial Statements', pillar: 'Financials (25 pts)' },
  { value: 'MRR_CONTRACTS', label: 'MRR / Recurring Customer Contracts', pillar: 'Financials (25 pts)' },
  { value: 'COMPANY_CR12', label: 'BRS CR12 & Shareholding', pillar: 'Compliance (20 pts)' },
  { value: 'CERT_INCORPORATION', label: 'Certificate of Incorporation', pillar: 'Compliance (20 pts)' },
  { value: 'KRA_PIN_TCC', label: 'KRA PIN & Tax Compliance Certificate (TCC)', pillar: 'Compliance (20 pts)' },
  { value: 'ISP_CAK_LICENCE', label: 'CAK / Sector Operating Licence', pillar: 'Compliance (20 pts)' },
  { value: 'CRB_REPORT', label: 'Metropole / TransUnion CRB Report', pillar: 'CRB Bureau (10 pts)' },
  { value: 'COLLATERAL_DOC', label: 'Collateral Valuation / Title / Asset Schedule', pillar: 'Collateral' },
  { value: 'OTHER', label: 'Other Supporting Evidence', pillar: 'Supporting' },
];

const PIPELINE_STAGES = [
  '1. Verifying SHA-256 & Cashflow Windows',
  '2. Scoring 5 Policy v1.0 Pillars',
  '3. Computing 70% ARR & 1.25x DSCR Limits',
  '4. Drafting Executive Credit Memo',
];

function docCategoryLabel(cat: string): string {
  return DOC_CATEGORIES.find((c) => c.value === cat)?.label || cat.replace(/_/g, ' ');
}

function formatDateShort(iso?: string | null): string {
  if (!iso) return '—';
  return iso.slice(0, 10);
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value);
  return `"${s.replace(/"/g, '""')}"`;
}

function downloadCsv(filename: string, headers: string[], rows: unknown[][]): void {
  const csv = [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\n');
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

function buildSampleMpesaCsvString(): string {
  const rows: string[] = ['Receipt No,Completion Time,Details,Paid In,Withdrawn,Balance'];
  const months = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'];
  const windowDays = ['02', '08', '13', '18', '23', '28'];
  let bal = 240000;
  let seq = 1001;
  for (let m = 0; m < months.length; m++) {
    for (let w = 0; w < windowDays.length; w++) {
      const credit = 68000 + ((m * 7 + w * 13) % 19) * 1500;
      const debit = w % 2 === 0 ? 48000 : 32000;
      bal = bal + credit - debit;
      rows.push(
        `MP${seq++},${months[m]}-${windowDays[w]} 10:15:00,Customer Till Payment Window ${w + 1},${credit},0,${bal + debit}`
      );
      rows.push(
        `MP${seq++},${months[m]}-${windowDays[w]} 16:40:00,Supplier Bandwidth Settlement,0,${debit},${bal}`
      );
    }
  }
  return rows.join('\n');
}

function downloadSampleMpesaCsv(): void {
  const blob = new Blob([buildSampleMpesaCsvString()], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'sample_mpesa_6m_statement.csv';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function toBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function effectiveNumericScore(run: any): number {
  if (!run) return 0;
  if (run.policy_score !== null && run.policy_score !== undefined) {
    return Number(run.policy_score);
  }
  const max = Number(run.assessed_max || 0);
  if (max <= 0) return 0;
  return Math.round((Number(run.assessed_points || 0) / max) * 100);
}

function gradeStrokeColor(grade?: string | null): string {
  const g = (grade || 'B').toUpperCase();
  if (g.startsWith('A')) return '#10b981';
  if (g.startsWith('B')) return '#087F8C';
  if (g.startsWith('C')) return '#F59E0B';
  return '#e11d48';
}

function gradeBadgeTone(grade?: string | null): 'green' | 'teal' | 'gold' | 'red' {
  const g = (grade || 'B').toUpperCase();
  if (g.startsWith('A')) return 'green';
  if (g.startsWith('B')) return 'teal';
  if (g.startsWith('C')) return 'gold';
  return 'red';
}

export const ClientCreditScoringModule: React.FC<ClientCreditScoringModuleProps> = ({
  user,
  activeNav,
  onNotify,
  onError,
}) => {
  const uploadFormRef = useRef<HTMLFormElement | null>(null);

  const [scoringData, setScoringData] = useState<{
    documents: any[];
    runs: any[];
    latestRun: any | null;
    checklistCoverage: {
      statements: boolean;
      financials: boolean;
      companyCompliance: boolean;
      crb: boolean;
      collateral: boolean;
      totalDocs: number;
    };
  }>({
    documents: [],
    runs: [],
    latestRun: null,
    checklistCoverage: {
      statements: false,
      financials: false,
      companyCompliance: false,
      crb: false,
      collateral: false,
      totalDocs: 0,
    },
  });

  const [loading, setLoading] = useState<boolean>(true);
  const [uploadingDoc, setUploadingDoc] = useState<boolean>(false);
  const [loadingSamplePack, setLoadingSamplePack] = useState<boolean>(false);
  const [runningAssess, setRunningAssess] = useState<boolean>(false);
  const [pipelineStageIdx, setPipelineStageIdx] = useState<number>(0);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Drawers & Modals
  const [inspectedDoc, setInspectedDoc] = useState<any | null>(null);
  const [certificateRun, setCertificateRun] = useState<any | null>(null);

  // Upload vault state (supports single or batch queue + pillar slots)
  const [docCategory, setDocCategory] = useState<string>('MPESA_STATEMENT');
  const [title, setTitle] = useState<string>('6-Month M-Pesa Paybill Statement');
  const [coverageMonths, setCoverageMonths] = useState<number>(6);
  const [dragOver, setDragOver] = useState<boolean>(false);
  const [queuedFiles, setQueuedFiles] = useState<QueuedUploadFile[]>([]);

  // Optional context hints for AI
  const [declaredMonthlyRevKes, setDeclaredMonthlyRevKes] = useState<string>('');
  const [declaredMonthlyExpKes, setDeclaredMonthlyExpKes] = useState<string>('');
  const [yearsOperating, setYearsOperating] = useState<string>('4');

  // Score History view state
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [historySearch, setHistorySearch] = useState<string>('');
  const [historyGradeFilter, setHistoryGradeFilter] = useState<'ALL' | 'A' | 'B' | 'CD'>('ALL');
  const [compareMode, setCompareMode] = useState<boolean>(false);
  const [compareRunAId, setCompareRunAId] = useState<string>('');
  const [compareRunBId, setCompareRunBId] = useState<string>('');

  const loadScoring = async () => {
    try {
      const res = await apiFetch<any>('/client-smart/scoring');
      setScoringData({
        documents: res.documents || [],
        runs: res.runs || [],
        latestRun: res.latestRun || null,
        checklistCoverage: res.checklistCoverage || {
          statements: false,
          financials: false,
          companyCompliance: false,
          crb: false,
          collateral: false,
          totalDocs: 0,
        },
      });
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Failed to load AI Credit Scoring workspace');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadScoring();
  }, [user.userId]);

  useEffect(() => {
    if (scoringData.runs.length === 0) {
      setSelectedRunId(null);
      setCompareRunAId('');
      setCompareRunBId('');
      return;
    }
    if (!selectedRunId || !scoringData.runs.some((r) => r.id === selectedRunId)) {
      setSelectedRunId(scoringData.runs[0].id);
    }
    if (scoringData.runs.length >= 2) {
      setCompareRunAId((prev) => prev || scoringData.runs[1].id);
      setCompareRunBId((prev) => prev || scoringData.runs[0].id);
    }
  }, [scoringData.runs, selectedRunId]);

  useEffect(() => {
    if (!runningAssess) {
      setPipelineStageIdx(0);
      return;
    }
    const timer = window.setInterval(() => {
      setPipelineStageIdx((i) => Math.min(PIPELINE_STAGES.length - 1, i + 1));
    }, 450);
    return () => window.clearInterval(timer);
  }, [runningAssess]);

  const selectedHistoryRun = useMemo(() => {
    if (!selectedRunId) return null;
    return scoringData.runs.find((r) => r.id === selectedRunId) || null;
  }, [scoringData.runs, selectedRunId]);

  const pillarProgress = useMemo(() => {
    const c = scoringData.checklistCoverage;
    const count = [c.statements, c.financials, c.companyCompliance, c.crb].filter(Boolean).length;
    return {
      count,
      total: 4,
      pct: Math.round((count / 4) * 100),
    };
  }, [scoringData.checklistCoverage]);

  const missingCoachItems = useMemo(() => {
    const c = scoringData.checklistCoverage;
    const list: Array<{
      key: string;
      pillarLabel: string;
      category: string;
      defaultTitle: string;
      points: string;
      hint: string;
    }> = [];
    if (!c.statements) {
      list.push({
        key: 'stmt',
        pillarLabel: 'Bank / M-Pesa Statements',
        category: 'MPESA_STATEMENT',
        defaultTitle: '6-Month M-Pesa Paybill Statement',
        points: '+40 pts',
        hint: 'Upload 6–12m M-Pesa or Bank CSV so AI verifies operating cashflow & 6 timing windows.',
      });
    }
    if (!c.financials) {
      list.push({
        key: 'fin',
        pillarLabel: 'Financials & MRR Contracts',
        category: 'MANAGEMENT_ACCOUNTS',
        defaultTitle: 'YTD Management Accounts 2026',
        points: '+25 pts',
        hint: 'Evidence operating margins & recurring customer contracts to strengthen DSCR sizing.',
      });
    }
    if (!c.companyCompliance) {
      list.push({
        key: 'comp',
        pillarLabel: 'BRS CR12 & KRA Tax Compliance',
        category: 'COMPANY_CR12',
        defaultTitle: 'BRS CR12 & KRA TCC Certificate',
        points: '+20 pts',
        hint: 'Verify registration, directorship & KRA tax standing to unlock higher tier multipliers.',
      });
    }
    if (!c.crb) {
      list.push({
        key: 'crb',
        pillarLabel: 'CRB Bureau Clearance',
        category: 'CRB_REPORT',
        defaultTitle: 'Metropole / TransUnion CRB Report',
        points: '+10 pts',
        hint: 'Removes missing-CRB provisional cap and validates clean repayment history.',
      });
    }
    return list;
  }, [scoringData.checklistCoverage]);

  const filteredHistoryRuns = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    return scoringData.runs.filter((r) => {
      const g = String(r.risk_grade || '').toUpperCase();
      if (historyGradeFilter === 'A' && !g.startsWith('A')) return false;
      if (historyGradeFilter === 'B' && !g.startsWith('B')) return false;
      if (historyGradeFilter === 'CD' && !g.startsWith('C') && !g.startsWith('D')) return false;
      if (!q) return true;
      return (
        String(r.assessment_no || '').toLowerCase().includes(q) ||
        String(r.ai_narrative || '').toLowerCase().includes(q)
      );
    });
  }, [scoringData.runs, historySearch, historyGradeFilter]);

  const historyKpis = useMemo(() => {
    const runs = scoringData.runs;
    const latestRun = runs[0] || null;
    const prevRun = runs[1] || null;
    const latestScore = effectiveNumericScore(latestRun);
    const prevScore = prevRun ? effectiveNumericScore(prevRun) : null;
    const scoreDelta = prevScore !== null ? latestScore - prevScore : null;
    const peakLimitCents = runs.reduce((m, r) => Math.max(m, Number(r.qualifying_limit_cents || 0)), 0);
    const latestConf = latestRun ? Number(latestRun.data_confidence || 0) : 0;
    const confDelta = prevRun ? latestConf - Number(prevRun.data_confidence || 0) : null;
    return { latestScore, scoreDelta, peakLimitCents, totalRuns: runs.length, latestConf, confDelta };
  }, [scoringData.runs]);

  const chronologicalRuns = useMemo(() => [...scoringData.runs].slice(0, 10).reverse(), [scoringData.runs]);

  const comparePair = useMemo(() => {
    const runA = scoringData.runs.find((r) => r.id === compareRunAId) || scoringData.runs[1] || null;
    const runB = scoringData.runs.find((r) => r.id === compareRunBId) || scoringData.runs[0] || null;
    return { runA, runB };
  }, [scoringData.runs, compareRunAId, compareRunBId]);

  const queueFiles = (fileList: FileList | File[] | undefined | null, overrideCat?: string) => {
    if (!fileList || fileList.length === 0) return;
    const filesArr = Array.from(fileList);
    const cat = overrideCat || docCategory;
    filesArr.forEach((file) => {
      if (file.size > 12 * 1024 * 1024) {
        onError(`${file.name} exceeds 12 MB limit.`);
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const cleanTitle =
          filesArr.length === 1 && title.trim() && !overrideCat
            ? title.trim()
            : file.name.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ');
        setQueuedFiles((prev) => [
          ...prev,
          {
            id: `${file.name}-${file.size}-${Math.random().toString(36).slice(2, 7)}`,
            name: file.name,
            mimeType: file.type || 'application/octet-stream',
            size: file.size,
            base64: result,
            category: cat,
            title: cleanTitle,
          },
        ]);
      };
      reader.readAsDataURL(file);
    });
    if (overrideCat) {
      setDocCategory(overrideCat);
      setTitle(docCategoryLabel(overrideCat));
    }
  };

  const focusUploadForCategory = (cat: string, defaultTitle: string) => {
    setDocCategory(cat);
    setTitle(defaultTitle);
    uploadFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    onNotify(`Selected "${defaultTitle}" — drop or browse your file below to upload.`);
  };

  const handleUploadQueuedDocs = async (e: React.FormEvent) => {
    e.preventDefault();
    if (queuedFiles.length === 0) {
      onError('Select or drop at least one document file (CSV, PDF, PNG, JPG, TXT).');
      return;
    }
    setUploadingDoc(true);
    let uploadedCount = 0;
    try {
      for (const qf of queuedFiles) {
        await apiFetch<{ document: any }>('/client-smart/scoring/documents', {
          method: 'POST',
          body: JSON.stringify({
            docCategory: qf.category || docCategory,
            title: (queuedFiles.length === 1 && title.trim() ? title.trim() : qf.title) || qf.name,
            fileName: qf.name,
            mimeType: qf.mimeType,
            contentBase64: qf.base64,
            coverageMonths,
          }),
        });
        uploadedCount++;
      }
      onNotify(`AI parsed & SHA-256 verified ${uploadedCount} document(s) in your Evidence Vault.`);
      setQueuedFiles([]);
      await loadScoring();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Document upload failed');
    } finally {
      setUploadingDoc(false);
    }
  };

  const handleLoadFourPillarSamplePack = async () => {
    setLoadingSamplePack(true);
    try {
      const mpesaCsv = buildSampleMpesaCsvString();
      const sampleDocs = [
        {
          docCategory: 'MPESA_STATEMENT',
          title: '6-Month M-Pesa Till Statement (Demo)',
          fileName: 'sample_mpesa_6m.csv',
          mimeType: 'text/csv',
          contentBase64: toBase64Utf8(mpesaCsv),
          coverageMonths: 6,
        },
        {
          docCategory: 'MANAGEMENT_ACCOUNTS',
          title: '2026 YTD Management Accounts & Cashflow',
          fileName: 'sample_mgmt_accounts_2026.txt',
          mimeType: 'text/plain',
          contentBase64: toBase64Utf8('Management Accounts 2026 Monthly Revenue KES 445,000 Profitable Recurring Base'),
          coverageMonths: 12,
        },
        {
          docCategory: 'COMPANY_CR12',
          title: 'BRS CR12 & KRA TCC Compliance Pack',
          fileName: 'sample_cr12_kra_tcc.txt',
          mimeType: 'text/plain',
          contentBase64: toBase64Utf8('BRS CR12 Shareholding Verified Registrar of Companies KRA PIN TCC Valid'),
          coverageMonths: 12,
        },
        {
          docCategory: 'CRB_REPORT',
          title: 'Metropole Credit Bureau Clearance',
          fileName: 'sample_metropole_crb.txt',
          mimeType: 'text/plain',
          contentBase64: toBase64Utf8('Metropole CRB Clear Status Zero Arrears 24M Performing'),
          coverageMonths: 12,
        },
      ];
      for (const doc of sampleDocs) {
        await apiFetch('/client-smart/scoring/documents', {
          method: 'POST',
          body: JSON.stringify(doc),
        });
      }
      onNotify('Loaded 4-Pillar Sample Evidence Pack! Click Run Autonomous AI Assessment to score.');
      await loadScoring();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Failed to load sample evidence pack');
    } finally {
      setLoadingSamplePack(false);
    }
  };

  const handleDeleteDoc = async (docId: string) => {
    setDeletingId(docId);
    try {
      await apiFetch(`/client-smart/scoring/documents/${docId}`, { method: 'DELETE' });
      if (inspectedDoc?.id === docId) setInspectedDoc(null);
      onNotify('Document removed from AI Credit Scoring vault.');
      await loadScoring();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Failed to delete document');
    } finally {
      setDeletingId(null);
    }
  };

  const handleRunAutonomousAiAssessment = async () => {
    setRunningAssess(true);
    setPipelineStageIdx(0);
    try {
      const body: Record<string, unknown> = {
        yearsOperating: Number(yearsOperating || 3),
      };
      if (declaredMonthlyRevKes.trim()) {
        body.declaredMonthlyRevenueKes = Number(declaredMonthlyRevKes);
      }
      if (declaredMonthlyExpKes.trim()) {
        body.declaredMonthlyExpenseKes = Number(declaredMonthlyExpKes);
      }
      const res = await apiFetch<{ run: any }>('/client-smart/scoring/assess', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      onNotify(
        `AI Credit Assessment ${res.run.assessment_no} complete! Qualifying Limit: ${formatKes(
          res.run.qualifying_limit_cents
        )} (Grade ${res.run.risk_grade}).`
      );
      setSelectedRunId(res.run.id);
      await loadScoring();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Autonomous AI assessment failed');
    } finally {
      setRunningAssess(false);
    }
  };

  const latest = scoringData.latestRun;
  const latestNumeric = effectiveNumericScore(latest);
  const isAiView = activeNav === 'client:ai-scoring';

  return (
    <div className="space-y-6">
      {isAiView ? (
        <>
          {/* 1A. AI CREDIT STUDIO HERO BANNER */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#230347] via-[#310264] to-[#5B06B8] p-6 sm:p-7 text-white shadow-xl">
            <div className="pointer-events-none absolute -right-12 -top-12 h-52 w-52 rounded-full bg-white/10 blur-3xl" />
            <div className="pointer-events-none absolute -bottom-16 left-1/3 h-44 w-44 rounded-full bg-[#F86805]/20 blur-3xl" />
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2.5 max-w-2xl">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-purple-100">
                    <Bot className="h-3.5 w-3.5 text-amber-300" />
                    Autonomous AI Credit Studio &bull; Policy v1.0
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold text-purple-100">
                    {pillarProgress.count} / 4 Core Pillars ({pillarProgress.pct}%)
                  </span>
                </div>
                <h1 className="font-display text-2xl sm:text-3xl font-extrabold tracking-tight">
                  AI Credit Assessment &amp; Qualifying Limit — {user.fullName}
                </h1>
                <p className="text-xs sm:text-sm text-purple-100/90 leading-relaxed">
                  Drop M-Pesa &amp; Bank CSV statements, CR12, KRA TCC, financials, and CRB reports into the pillar
                  vault. Our autonomous engine extracts cash-flow windows, computes your Policy v1.0 grade, and unlocks
                  your maximum borrowing limit.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={runningAssess || (scoringData.documents.length === 0 && !declaredMonthlyRevKes)}
                  onClick={handleRunAutonomousAiAssessment}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] hover:bg-[#e05b00] px-4 py-2.5 text-xs font-bold text-white shadow-md transition disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Sparkles className="h-4 w-4" />
                  {runningAssess ? 'AI Analyzing...' : 'Run Autonomous AI Assessment'}
                </button>
                <button
                  type="button"
                  disabled={loadingSamplePack}
                  onClick={handleLoadFourPillarSamplePack}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2.5 text-xs font-bold text-[#310264] shadow-xs transition hover:bg-purple-50 disabled:opacity-50"
                >
                  <PackagePlus className="h-3.5 w-3.5 text-[#5B06B8]" />
                  {loadingSamplePack ? 'Loading Pack...' : 'Load 4-Pillar Sample Pack'}
                </button>
                <button
                  type="button"
                  onClick={downloadSampleMpesaCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2.5 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> CSV Sample
                </button>
                <button
                  type="button"
                  onClick={loadScoring}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2.5 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {/* LIVE 4-STAGE PIPELINE STEPPER WHEN RUNNING */}
            {runningAssess && (
              <div className="relative mt-5 rounded-2xl border border-white/20 bg-white/10 p-3.5 backdrop-blur-md">
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2 text-[11px]">
                  {PIPELINE_STAGES.map((lbl, i) => (
                    <div
                      key={lbl}
                      className={`flex items-center gap-2 rounded-xl px-3 py-2 font-semibold transition-all ${
                        i <= pipelineStageIdx ? 'bg-white text-[#310264]' : 'bg-white/10 text-purple-100'
                      }`}
                    >
                      <RefreshCw className={`h-3.5 w-3.5 shrink-0 ${i === pipelineStageIdx ? 'animate-spin' : ''}`} />
                      <span className="truncate">{lbl}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* 1B. VISUAL GAUGE DASHBOARD + QUALIFYING OFFER */}
          {latest ? (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              {/* Left 5 cols: SVG Score Dial + Confidence Ring + Qualified Offer */}
              <div className="rounded-2xl border-2 border-emerald-200 bg-gradient-to-br from-emerald-50/70 via-white to-teal-50/40 p-5 shadow-sm lg:col-span-5 flex flex-col justify-between space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-emerald-800">
                    <BadgeCheck className="h-4 w-4 text-emerald-600" />
                    Qualified Offer ({latest.assessment_no})
                  </span>
                  <div className="flex items-center gap-1.5">
                    {latest.is_provisional ? <Badge tone="gold">Provisional</Badge> : <Badge tone="teal">Full Score</Badge>}
                    <Badge tone={gradeBadgeTone(latest.risk_grade)}>Grade {latest.risk_grade}</Badge>
                  </div>
                </div>

                {/* Semi-Circular Score Dial + Confidence Ring */}
                <div className="grid grid-cols-12 items-center gap-2 rounded-2xl bg-white border border-emerald-200/80 p-3">
                  <div className="col-span-8 flex flex-col items-center">
                    <svg viewBox="0 0 180 104" className="w-40 h-24 overflow-visible">
                      <path
                        d="M 20 90 A 70 70 0 0 1 160 90"
                        fill="none"
                        stroke="#E6E0F0"
                        strokeWidth="12"
                        strokeLinecap="round"
                      />
                      <path
                        d="M 20 90 A 70 70 0 0 1 160 90"
                        fill="none"
                        stroke={gradeStrokeColor(latest.risk_grade)}
                        strokeWidth="12"
                        strokeLinecap="round"
                        strokeDasharray="219.91"
                        strokeDashoffset={219.91 * (1 - Math.min(100, Math.max(0, latestNumeric)) / 100)}
                      />
                      <text x="90" y="72" textAnchor="middle" className="fill-[#310264] font-bold text-2xl font-mono">
                        {latestNumeric}
                      </text>
                      <text x="90" y="90" textAnchor="middle" className="fill-[#5B4D72] text-[10px] font-semibold">
                        Policy Score / 100
                      </text>
                    </svg>
                  </div>
                  <div className="col-span-4 flex flex-col items-center border-l border-slate-100 pl-2">
                    <svg viewBox="0 0 64 64" className="w-14 h-14">
                      <circle cx="32" cy="32" r="24" fill="none" stroke="#E6E0F0" strokeWidth="6" />
                      <circle
                        cx="32"
                        cy="32"
                        r="24"
                        fill="none"
                        stroke="#087F8C"
                        strokeWidth="6"
                        strokeLinecap="round"
                        strokeDasharray="150.8"
                        strokeDashoffset={150.8 * (1 - Math.min(100, Number(latest.data_confidence || 0)) / 100)}
                        transform="rotate(-90 32 32)"
                      />
                      <text x="32" y="36" textAnchor="middle" className="fill-[#087F8C] font-bold text-xs font-mono">
                        {latest.data_confidence}%
                      </text>
                    </svg>
                    <span className="mt-1 text-[10px] font-semibold text-[#5B4D72]">Confidence</span>
                  </div>
                </div>

                <div>
                  <div className="text-xs font-semibold text-[#5B4D72]">Maximum Qualifying Borrowing Limit</div>
                  <div className="mt-0.5 font-display text-3xl font-extrabold tabular-nums text-[#0B5C5F]">
                    {formatKes(latest.qualifying_limit_cents)}
                  </div>

                  {/* ARR vs DSCR vs Final Limit comparison bars */}
                  <div className="mt-3 space-y-1.5 text-[11px]">
                    {[
                      { label: '70% ARR Policy Cap', val: Number(latest.arr_70_cap_cents || 0), color: 'bg-purple-500' },
                      { label: '1.25x DSCR Cashflow Cap', val: Number(latest.dscr_cap_cents || 0), color: 'bg-[#087F8C]' },
                      { label: 'Final Qualified Offer', val: Number(latest.qualifying_limit_cents || 0), color: 'bg-emerald-600' },
                    ].map((row) => {
                      const maxCap = Math.max(
                        1,
                        Number(latest.arr_70_cap_cents || 0),
                        Number(latest.dscr_cap_cents || 0),
                        Number(latest.qualifying_limit_cents || 0)
                      );
                      const pct = Math.min(100, Math.round((row.val / maxCap) * 100));
                      return (
                        <div key={row.label} className="space-y-0.5">
                          <div className="flex justify-between font-medium text-slate-600">
                            <span>{row.label}</span>
                            <span className="font-mono font-bold text-[#0f172a]">{formatKes(row.val)}</span>
                          </div>
                          <div className="h-1.5 w-full rounded-full bg-slate-200/70 overflow-hidden">
                            <div className={`h-full rounded-full ${row.color}`} style={{ width: `${pct}%` }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  <div className="mt-3 grid grid-cols-3 gap-2 text-[11px]">
                    <div className="rounded-xl bg-white p-2 border border-emerald-200/70">
                      <div className="text-[#5B4D72]">Tenor</div>
                      <div className="font-bold text-[#310264]">{latest.recommended_tenor_days} days</div>
                    </div>
                    <div className="rounded-xl bg-white p-2 border border-emerald-200/70">
                      <div className="text-[#5B4D72]">Est. Monthly</div>
                      <div className="font-bold tabular-nums text-[#310264]">
                        {formatKes(latest.estimated_monthly_cents)}
                      </div>
                    </div>
                    <div className="rounded-xl bg-white p-2 border border-emerald-200/70">
                      <div className="text-[#5B4D72]">Daily Split</div>
                      <div className="font-bold tabular-nums text-[#0B5C5F]">
                        {formatKes(latest.estimated_daily_split_cents)}/d
                      </div>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setCertificateRun(latest)}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#0B5C5F] px-3.5 py-2.5 text-xs font-bold text-white hover:bg-[#0F766E]"
                  >
                    <Award className="h-3.5 w-3.5" />
                    Pre-Qualification Certificate
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const summary = `AI Pre-Qualified Limit: ${formatKes(
                        latest.qualifying_limit_cents
                      )} | Recommended Tenor: ${Number(latest.recommended_tenor_days || 180)} days | Assessment: ${
                        latest.assessment_no
                      }`;
                      navigator.clipboard?.writeText(summary).catch(() => undefined);
                      onNotify(`Copied qualified limit summary (${latest.assessment_no}).`);
                    }}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-emerald-300 bg-white px-3 py-2.5 text-xs font-bold text-emerald-800 hover:bg-emerald-50"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    Copy Terms
                  </button>
                </div>
              </div>

              {/* Right 7 cols: AI Executive Narrative + 5-Pillar Progress Breakdown */}
              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm lg:col-span-7 flex flex-col justify-between space-y-4">
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="text-[11px] font-bold uppercase tracking-wider text-[#5B06B8]">
                        Autonomous AI Executive Assessment &bull; v{latest.version}
                      </div>
                      <div className="mt-0.5 text-xs text-[#5B4D72]">
                        Engine: <strong>{latest.ai_engine_mode}</strong> &bull; {latest.documents_used_count}{' '}
                        document(s) inspected &bull; {formatDateShort(latest.created_at)}
                      </div>
                    </div>
                    <Badge tone={gradeBadgeTone(latest.risk_grade)}>{latest.decision_status}</Badge>
                  </div>

                  <div className="rounded-xl border border-purple-200 bg-[#FAF8FC] p-4 text-xs leading-relaxed text-[#310264]">
                    {latest.ai_narrative}
                  </div>

                  {/* 5-Pillar Visual Progress Bars */}
                  <div className="space-y-2.5">
                    <div className="text-[11px] font-bold uppercase tracking-wider text-[#5B4D72]">
                      Policy v1.0 Pillar Breakdown (100 Points)
                    </div>
                    {(latest.pillars || []).map((p: any) => {
                      const pts = Number(p.assessedPoints ?? 0);
                      const max = Math.max(1, Number(p.maxPoints || 1));
                      const pct = Math.min(100, Math.round((pts / max) * 100));
                      return (
                        <div key={p.category} className="space-y-1 text-xs">
                          <div className="flex items-center justify-between">
                            <span className="font-semibold text-[#0f172a]">{p.label}</span>
                            <span className="font-mono font-bold text-[#310264]">
                              {pts} / {p.maxPoints} pts ({pct}%)
                            </span>
                          </div>
                          <div className="h-2.5 w-full rounded-full bg-slate-100 overflow-hidden">
                            <div
                              className={`h-full rounded-full transition-all ${
                                pct >= 75 ? 'bg-emerald-500' : pct >= 50 ? 'bg-[#087F8C]' : 'bg-amber-500'
                              }`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Coach banner inside card if pillars missing */}
                {missingCoachItems.length > 0 && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 text-amber-950">
                      <TrendingUp className="h-4 w-4 text-amber-700 shrink-0" />
                      <span>
                        <strong>Boost Your Limit:</strong> {missingCoachItems.length} core pillar(s) still missing (
                        {missingCoachItems.map((m) => m.points).join(', ')} available).
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        focusUploadForCategory(missingCoachItems[0].category, missingCoachItems[0].defaultTitle)
                      }
                      className="rounded-lg bg-amber-700 hover:bg-amber-800 px-3 py-1.5 text-[11px] font-bold text-white shrink-0"
                    >
                      Unlock {missingCoachItems[0].pillarLabel} &rarr;
                    </button>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="rounded-2xl border-2 border-dashed border-[#5B06B8]/35 bg-[#FAF8FC] p-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 text-xs text-[#310264]">
              <div>
                <p className="text-sm font-bold">Ready for Your Autonomous Credit Score &amp; Limit</p>
                <p className="mt-1 text-[#5B4D72]">
                  Upload your M-Pesa / Bank statement and compliance documents below — or load our 4-Pillar Sample Pack
                  to test the full AI Policy v1.0 scoring workflow in seconds.
                </p>
              </div>
              <button
                type="button"
                onClick={handleLoadFourPillarSamplePack}
                disabled={loadingSamplePack}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#310264] hover:bg-[#45078A] px-4 py-2.5 font-bold text-white shrink-0"
              >
                <PackagePlus className="w-4 h-4" />
                {loadingSamplePack ? 'Loading...' : 'Load 4-Pillar Sample Pack'}
              </button>
            </div>
          )}

          {/* BOOST YOUR SCORE & LIMIT COACH CARDS */}
          {missingCoachItems.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {missingCoachItems.map((item) => (
                <div
                  key={item.key}
                  className="rounded-2xl border border-amber-200/80 bg-white p-4 shadow-xs flex flex-col justify-between gap-3 text-xs"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-[#310264]">{item.pillarLabel}</span>
                      <Badge tone="gold">{item.points}</Badge>
                    </div>
                    <p className="mt-1.5 text-[11px] text-[#5B4D72] leading-relaxed">{item.hint}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => focusUploadForCategory(item.category, item.defaultTitle)}
                    className="inline-flex items-center justify-center gap-1 rounded-xl border border-[#310264]/20 bg-[#FAF8FD] hover:bg-purple-50 py-1.5 font-semibold text-[#310264]"
                  >
                    Upload to Unlock <ArrowRight className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* 1C. WORKBENCH: INTERACTIVE EVIDENCE VAULT + AI CONTEXT & TIMING INTELLIGENCE */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Left 7 cols: Interactive Pillar Drop-Slots + Upload Form + Vault List */}
            <div className="space-y-5 lg:col-span-7">
              <form
                ref={uploadFormRef}
                onSubmit={handleUploadQueuedDocs}
                className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-base font-extrabold text-[#310264]">
                      1. Interactive 4-Pillar Evidence Vault
                    </h2>
                    <p className="text-[11px] text-[#5B4D72]">
                      Click or drop files directly onto any pillar slot, or upload multiple evidence files at once.
                    </p>
                  </div>
                  <Badge tone="purple">{scoringData.documents.length} uploaded</Badge>
                </div>

                {/* Click + Drag-Drop Interactive 4 Pillar Tiles */}
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 text-[11px]">
                  {[
                    {
                      label: 'Statements (40pt)',
                      ok: scoringData.checklistCoverage.statements,
                      cat: 'MPESA_STATEMENT',
                      defTitle: '6-Month M-Pesa Paybill Statement',
                    },
                    {
                      label: 'Financials (25pt)',
                      ok: scoringData.checklistCoverage.financials,
                      cat: 'MANAGEMENT_ACCOUNTS',
                      defTitle: 'Management Accounts YTD',
                    },
                    {
                      label: 'Company Docs (20pt)',
                      ok: scoringData.checklistCoverage.companyCompliance,
                      cat: 'COMPANY_CR12',
                      defTitle: 'BRS CR12 & KRA TCC',
                    },
                    {
                      label: 'CRB Report (10pt)',
                      ok: scoringData.checklistCoverage.crb,
                      cat: 'CRB_REPORT',
                      defTitle: 'Metropole CRB Clearance',
                    },
                  ].map((slot) => {
                    const isSelected =
                      docCategory === slot.cat ||
                      (slot.cat === 'MPESA_STATEMENT' && docCategory === 'BANK_STATEMENT');
                    return (
                      <div
                        key={slot.label}
                        onClick={() => {
                          setDocCategory(slot.cat);
                          setTitle(slot.defTitle);
                        }}
                        onDragOver={(e) => {
                          e.preventDefault();
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          queueFiles(e.dataTransfer.files, slot.cat);
                        }}
                        className={`cursor-pointer flex items-center gap-1.5 rounded-xl border px-2.5 py-2.5 font-semibold transition ${
                          slot.ok
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                            : isSelected
                            ? 'border-[#310264] bg-purple-50 text-[#310264] ring-1 ring-[#310264]/20'
                            : 'border-[#E6E0F0] bg-[#FAF8FC] text-[#5B4D72] hover:border-[#5B06B8]/40'
                        }`}
                      >
                        <CheckCircle2
                          className={`h-3.5 w-3.5 shrink-0 ${slot.ok ? 'text-emerald-600' : 'text-slate-300'}`}
                        />
                        <span className="truncate">{slot.label}</span>
                      </div>
                    );
                  })}
                </div>

                {/* Multi-File Dropzone */}
                <label
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOver(false);
                    queueFiles(e.dataTransfer.files);
                  }}
                  className={`flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed p-5 text-center transition ${
                    dragOver
                      ? 'border-[#5B06B8] bg-[#F6F2FB]'
                      : 'border-[#E6E0F0] bg-[#FAF8FC] hover:border-[#5B06B8]/50'
                  }`}
                >
                  <Upload className="h-6 w-6 text-[#5B06B8]" />
                  <div className="mt-1.5 font-bold text-[#310264]">
                    Drop single or multiple files here (M-Pesa/Bank CSV, PDF, CR12, TCC, CRB)
                  </div>
                  <div className="mt-0.5 text-[11px] text-[#5B4D72]">
                    {queuedFiles.length > 0
                      ? `${queuedFiles.length} file(s) staged for SHA-256 verification & AI extraction`
                      : 'Max 12 MB per file • Supports multi-file batch upload'}
                  </div>
                  <input
                    type="file"
                    multiple
                    accept=".csv,.pdf,.txt,.png,.jpg,.jpeg"
                    className="hidden"
                    onChange={(e) => queueFiles(e.target.files)}
                  />
                </label>

                {queuedFiles.length > 0 && (
                  <div className="space-y-1.5 rounded-xl border border-purple-200 bg-purple-50/40 p-3">
                    <div className="flex items-center justify-between text-[11px] font-bold text-[#310264]">
                      <span>Staged Upload Queue ({queuedFiles.length})</span>
                      <button
                        type="button"
                        onClick={() => setQueuedFiles([])}
                        className="text-rose-600 hover:underline font-semibold"
                      >
                        Clear Queue
                      </button>
                    </div>
                    {queuedFiles.map((qf) => (
                      <div
                        key={qf.id}
                        className="flex items-center justify-between gap-2 rounded-lg bg-white border border-purple-100 px-2.5 py-1.5 text-[11px]"
                      >
                        <span className="truncate font-mono text-[#0f172a]">
                          {qf.name} ({formatBytes(qf.size)}) &rarr; {qf.category}
                        </span>
                        <button
                          type="button"
                          onClick={() => setQueuedFiles((prev) => prev.filter((item) => item.id !== qf.id))}
                          className="text-slate-400 hover:text-rose-600"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="sm:col-span-2">
                    <label className="mb-1 block font-bold text-[#310264]">Document Category</label>
                    <select
                      value={docCategory}
                      onChange={(e) => {
                        const val = e.target.value;
                        setDocCategory(val);
                        setTitle(docCategoryLabel(val));
                      }}
                      className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 font-semibold text-[#310264]"
                    >
                      {DOC_CATEGORIES.map((c) => (
                        <option key={c.value} value={c.value}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#310264]">Coverage (Mo)</label>
                    <input
                      type="number"
                      min={1}
                      max={36}
                      value={coverageMonths}
                      onChange={(e) => setCoverageMonths(Number(e.target.value) || 6)}
                      className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 font-bold tabular-nums text-[#310264]"
                    />
                  </div>
                </div>

                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Document Title</label>
                  <input
                    required={queuedFiles.length <= 1}
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="e.g. 6-Month KCB Bank Statement"
                    className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-[#310264]"
                  />
                </div>

                <button
                  type="submit"
                  disabled={uploadingDoc || queuedFiles.length === 0}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#310264] px-4 py-2.5 text-xs font-bold text-white shadow-sm transition hover:bg-[#45078A] disabled:opacity-50"
                >
                  <FileCheck2 className="h-3.5 w-3.5" />
                  {uploadingDoc
                    ? 'Hashing & Parsing Evidence...'
                    : queuedFiles.length > 1
                    ? `Upload & Parse ${queuedFiles.length} Files`
                    : 'Upload & Parse Evidence'}
                </button>
              </form>

              {/* Uploaded Docs List with AI Extraction X-Ray */}
              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-3">
                <h3 className="font-display text-sm font-extrabold text-[#310264]">
                  Uploaded &amp; Parsed Scoring Documents ({scoringData.documents.length})
                </h3>
                {loading ? (
                  <div className="py-6 text-center text-xs text-[#5B4D72]">
                    Loading uploaded scoring documents...
                  </div>
                ) : scoringData.documents.length === 0 ? (
                  <div className="rounded-xl bg-[#FAF8FC] p-6 text-center text-xs text-[#5B4D72]">
                    No documents uploaded to AI Credit Scoring yet.
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {scoringData.documents.map((d) => (
                      <div
                        key={d.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-3 text-xs"
                      >
                        <div className="flex items-start gap-2.5 min-w-0 flex-1">
                          <FileText className="mt-0.5 h-4 w-4 shrink-0 text-[#5B06B8]" />
                          <div className="min-w-0">
                            <div className="font-bold text-[#310264] truncate">{d.title}</div>
                            <div className="text-[11px] text-[#5B4D72]">
                              <code>{d.file_name}</code> &bull; {d.policy_pillar} &bull; {d.coverage_months || 0} mo
                              &bull; SHA <code>{String(d.sha256_hash).slice(0, 8)}</code>
                            </div>
                            {d.extracted?.type === 'PARSED_STATEMENT_CSV' && (
                              <div className="mt-1 text-[10px] font-semibold text-[#0B5C5F]">
                                Parsed CSV: {d.extracted.rowCount} rows &bull; Avg Monthly Rev KES{' '}
                                {Number(d.extracted.avgMonthlyRevenueKes || 0).toLocaleString()}
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Badge tone="teal">{d.ai_status}</Badge>
                          <button
                            type="button"
                            onClick={() => setInspectedDoc(d)}
                            className="inline-flex items-center gap-1 rounded-lg border border-[#E6E0F0] bg-white px-2.5 py-1.5 text-[11px] font-semibold text-[#310264] hover:bg-purple-50"
                            title="Inspect AI Extraction"
                          >
                            <Eye className="h-3 w-3" />
                            X-Ray
                          </button>
                          <button
                            type="button"
                            disabled={deletingId === d.id}
                            onClick={() => handleDeleteDoc(d.id)}
                            className="rounded-lg border border-rose-200 bg-white p-1.5 text-rose-600 hover:bg-rose-50"
                            title="Delete document"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Right Sticky Pane: AI Run Controls + Six-Window Chart + Reason Codes */}
            <div className="space-y-4 lg:col-span-5">
              <div className="sticky top-4 space-y-4">
                <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-3.5 text-xs">
                  <div className="flex items-center gap-1.5 font-display text-base font-extrabold text-[#310264]">
                    <Scale className="h-4 w-4 text-[#5B06B8]" />
                    2. Run Autonomous AI Assessment
                  </div>
                  <p className="text-[11px] text-[#5B4D72]">
                    If statements are PDFs without CSV rows, optionally enter monthly cashflow averages below so the
                    AI sizes your limit accurately.
                  </p>

                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    <div>
                      <label className="mb-1 block font-bold text-[#310264]">Avg Rev (KES)</label>
                      <input
                        type="number"
                        placeholder="Auto from CSV"
                        value={declaredMonthlyRevKes}
                        onChange={(e) => setDeclaredMonthlyRevKes(e.target.value)}
                        className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-2.5 py-2 text-[#310264]"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block font-bold text-[#310264]">Avg Exp (KES)</label>
                      <input
                        type="number"
                        placeholder="Auto from CSV"
                        value={declaredMonthlyExpKes}
                        onChange={(e) => setDeclaredMonthlyExpKes(e.target.value)}
                        className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-2.5 py-2 text-[#310264]"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block font-bold text-[#310264]">Years Operating</label>
                      <input
                        type="number"
                        min={0}
                        max={50}
                        value={yearsOperating}
                        onChange={(e) => setYearsOperating(e.target.value)}
                        className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-2.5 py-2 text-[#310264]"
                      />
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={runningAssess || (scoringData.documents.length === 0 && !declaredMonthlyRevKes)}
                    onClick={handleRunAutonomousAiAssessment}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#0B5C5F] px-4 py-3 text-xs font-bold text-white shadow-sm transition hover:bg-[#0F766E] disabled:opacity-50"
                  >
                    <Bot className="h-4 w-4" />
                    {runningAssess
                      ? 'Evaluating Policy v1.0 & Qualification...'
                      : 'Assess Documents & Compute Qualifying Limit'}
                  </button>
                </div>

                {/* Six-Window Timing Intelligence with Peak Highlight */}
                {latest && (
                  <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-display text-sm font-extrabold text-[#310264]">
                        Six-Window Payment-Timing Intelligence
                      </span>
                      <Layers className="w-4 h-4 text-[#087F8C]" />
                    </div>
                    {latest.timing?.windows && latest.timing.windows.length > 0 ? (
                      <div className="space-y-2.5">
                        {(() => {
                          const maxShare = Math.max(
                            ...latest.timing.windows.map((x: any) => Number(x.sharePct || 0))
                          );
                          return latest.timing.windows.map((w: any) => {
                            const isPeak = Number(w.sharePct || 0) === maxShare && maxShare > 0;
                            return (
                              <div key={w.windowId} className="space-y-1 text-[11px]">
                                <div className="flex justify-between items-center">
                                  <span className="font-semibold text-[#310264] flex items-center gap-1.5">
                                    {w.label}
                                    {isPeak && <Badge tone="teal">Peak Window</Badge>}
                                  </span>
                                  <span className="tabular-nums text-[#5B4D72]">
                                    KES {Number(w.verifiedReceiptsKes || 0).toLocaleString()} ({w.sharePct ?? 0}%)
                                  </span>
                                </div>
                                <div className="h-2 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
                                  <div
                                    className={`h-full rounded-full ${isPeak ? 'bg-[#087F8C]' : 'bg-[#5B06B8]'}`}
                                    style={{ width: `${Math.min(100, Number(w.sharePct || 0))}%` }}
                                  />
                                </div>
                              </div>
                            );
                          });
                        })()}
                      </div>
                    ) : (
                      <div className="rounded-xl bg-[#FAF8FC] p-3 text-[11px] text-[#5B4D72]">
                        Upload an M-Pesa/Bank CSV to populate 6-window timing shares.
                      </div>
                    )}

                    {(latest.reasonCodes?.positive?.length > 0 || latest.reasonCodes?.negative?.length > 0) && (
                      <div className="space-y-2 border-t border-[#E6E0F0] pt-3 text-[11px]">
                        {latest.reasonCodes.positive?.slice(0, 3).map((r: string, idx: number) => (
                          <div key={`pos_${idx}`} className="flex items-start gap-1.5 text-emerald-800">
                            <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" />
                            <span>{r}</span>
                          </div>
                        ))}
                        {latest.reasonCodes.negative?.slice(0, 3).map((r: string, idx: number) => (
                          <div key={`neg_${idx}`} className="flex items-start gap-1.5 text-amber-800">
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
                            <span>{r}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </>
      ) : (
        <>
          {/* 2A. SCORE HISTORY HERO BANNER */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#064e56] via-[#0B5C5F] to-[#0d9488] p-6 text-white shadow-xl">
            <div className="pointer-events-none absolute -right-10 -top-12 h-48 w-48 rounded-full bg-white/10 blur-2xl" />
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2">
                <div className="inline-flex items-center gap-2 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-teal-100">
                  <History className="h-3.5 w-3.5 text-emerald-300" />
                  Immutable Versioned AI Assessment Ledger
                </div>
                <h1 className="font-display text-2xl font-extrabold tracking-tight">
                  Credit Score Progression &amp; Version Diffs — {user.fullName}
                </h1>
                <p className="max-w-2xl text-xs text-teal-50/90">
                  Track how score bands and borrowing limits evolve as you upload new financial &amp; compliance proof,
                  compare snapshots side-by-side, and export CBK/DPA compliant dossiers.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {scoringData.runs.length >= 2 && (
                  <button
                    type="button"
                    onClick={() => setCompareMode((v) => !v)}
                    className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-bold transition ${
                      compareMode
                        ? 'bg-[#F86805] text-white shadow-sm'
                        : 'border border-white/25 bg-white/15 text-white hover:bg-white/25'
                    }`}
                  >
                    <GitCompare className="h-3.5 w-3.5" />
                    {compareMode ? 'Close Version Diff' : 'Compare Versions'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    downloadCsv(
                      `ai-credit-score-history-${user.userId}.csv`,
                      [
                        'Assessment No',
                        'Version',
                        'Score',
                        'Grade',
                        'Confidence',
                        'Qualifying Limit (KES)',
                        'Daily Split (KES)',
                        'Engine',
                        'Created At',
                      ],
                      scoringData.runs.map((r) => [
                        r.assessment_no,
                        `v${r.version}`,
                        r.policy_score ?? 'PROVISIONAL',
                        r.risk_grade,
                        r.data_confidence,
                        (Number(r.qualifying_limit_cents || 0) / 100).toFixed(2),
                        (Number(r.estimated_daily_split_cents || 0) / 100).toFixed(2),
                        r.ai_engine_mode,
                        formatDateShort(r.created_at),
                      ])
                    )
                  }
                  disabled={scoringData.runs.length === 0}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white hover:bg-white/20 disabled:opacity-50"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" /> Export CSV
                </button>
              </div>
            </div>
          </div>

          {/* 4-CARD PROGRESSION KPI STRIP */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
              <p className="text-xs font-semibold text-[#5B4D72]">Latest Policy Score</p>
              <div className="mt-1.5 flex items-baseline gap-2">
                <span className="text-2xl font-bold font-mono text-[#310264]">{historyKpis.latestScore}/100</span>
                {historyKpis.scoreDelta !== null && (
                  <Badge tone={historyKpis.scoreDelta >= 0 ? 'green' : 'red'}>
                    {historyKpis.scoreDelta >= 0 ? `+${historyKpis.scoreDelta}` : historyKpis.scoreDelta} pts
                  </Badge>
                )}
              </div>
            </div>
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-xs">
              <p className="text-xs font-semibold text-emerald-800">Peak Qualifying Limit</p>
              <p className="mt-1.5 text-2xl font-bold font-mono text-emerald-950">
                {formatKes(historyKpis.peakLimitCents)}
              </p>
            </div>
            <div className="rounded-2xl border border-teal-200 bg-teal-50/40 p-4 shadow-xs">
              <p className="text-xs font-semibold text-teal-800">Data Confidence</p>
              <div className="mt-1.5 flex items-baseline gap-2">
                <span className="text-2xl font-bold font-mono text-teal-950">{historyKpis.latestConf}%</span>
                {historyKpis.confDelta !== null && (
                  <Badge tone={historyKpis.confDelta >= 0 ? 'teal' : 'gold'}>
                    {historyKpis.confDelta >= 0 ? `+${historyKpis.confDelta}` : historyKpis.confDelta}%
                  </Badge>
                )}
              </div>
            </div>
            <div className="rounded-2xl border border-purple-200 bg-purple-50/40 p-4 shadow-xs">
              <p className="text-xs font-semibold text-purple-800">Saved Snapshots</p>
              <p className="mt-1.5 text-2xl font-bold font-mono text-purple-950">{historyKpis.totalRuns}</p>
            </div>
          </div>

          {/* ZERO-DEPENDENCY SVG PROGRESSION TREND CHART */}
          {chronologicalRuns.length > 0 && (
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-xs space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div>
                  <h3 className="font-bold text-[#0f172a]">Score &amp; Qualifying Limit Progression</h3>
                  <p className="text-[11px] text-[#5B4D72]">
                    Bars represent Qualifying Limit (KES); line tracks Policy v1.0 Score (0–100). Click any point to
                    inspect.
                  </p>
                </div>
                <div className="flex items-center gap-3 text-[11px] text-slate-600">
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-2.5 rounded-xs bg-[#087F8C]/30 inline-block" /> Qualifying Limit
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-2.5 rounded-full bg-[#310264] inline-block" /> Policy Score
                  </span>
                </div>
              </div>
              <div className="overflow-x-auto">
                <svg viewBox="0 0 640 160" className="w-full min-w-[440px] h-40">
                  {(() => {
                    const n = chronologicalRuns.length;
                    const maxLim = Math.max(
                      1,
                      ...chronologicalRuns.map((r) => Number(r.qualifying_limit_cents || 0))
                    );
                    const slotW = 580 / Math.max(1, n);
                    const points = chronologicalRuns.map((r, idx) => {
                      const cx = 30 + idx * slotW + slotW / 2;
                      const score = effectiveNumericScore(r);
                      const cy = 125 - (score / 100) * 95;
                      const barH = Math.max(6, (Number(r.qualifying_limit_cents || 0) / maxLim) * 88);
                      return { r, cx, cy, barH, score };
                    });
                    const poly = points.map((p) => `${p.cx},${p.cy}`).join(' ');
                    return (
                      <>
                        <line x1="20" y1="125" x2="620" y2="125" stroke="#E6E0F0" strokeWidth="1" />
                        {points.map((p) => (
                          <rect
                            key={`bar_${p.r.id}`}
                            x={p.cx - Math.min(18, slotW * 0.25)}
                            y={125 - p.barH}
                            width={Math.min(36, slotW * 0.5)}
                            height={p.barH}
                            rx="4"
                            fill="rgba(8, 127, 140, 0.24)"
                          />
                        ))}
                        {n > 1 && (
                          <polyline fill="none" stroke="#310264" strokeWidth="2.5" points={poly} strokeLinejoin="round" />
                        )}
                        {points.map((p) => (
                          <g
                            key={`pt_${p.r.id}`}
                            onClick={() => setSelectedRunId(p.r.id)}
                            className="cursor-pointer"
                          >
                            <title>
                              {`${p.r.assessment_no} (v${p.r.version}): Score ${p.score}/100 | Limit ${formatKes(
                                p.r.qualifying_limit_cents
                              )}`}
                            </title>
                            <circle
                              cx={p.cx}
                              cy={p.cy}
                              r={p.r.id === selectedRunId ? 6 : 4.5}
                              fill={p.r.id === selectedRunId ? '#F86805' : '#310264'}
                              stroke="#ffffff"
                              strokeWidth="2"
                            />
                            <text
                              x={p.cx}
                              y="144"
                              textAnchor="middle"
                              className="fill-[#5B4D72] text-[10px] font-mono font-semibold"
                            >
                              v{p.r.version}
                            </text>
                          </g>
                        ))}
                      </>
                    );
                  })()}
                </svg>
              </div>
            </div>
          )}

          {/* SIDE-BY-SIDE VERSION COMPARISON PANEL */}
          {compareMode && comparePair.runA && comparePair.runB && (
            <div className="rounded-2xl border-2 border-purple-200 bg-purple-50/40 p-5 space-y-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="font-bold text-sm text-[#310264] flex items-center gap-2">
                  <GitCompare className="w-4 h-4 text-[#5B06B8]" />
                  Side-by-Side Assessment Comparison
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={comparePair.runA.id}
                    onChange={(e) => setCompareRunAId(e.target.value)}
                    className="rounded-lg border border-purple-200 bg-white px-2.5 py-1.5 font-mono font-semibold"
                  >
                    {scoringData.runs.map((r) => (
                      <option key={r.id} value={r.id}>
                        Baseline: {r.assessment_no} (v{r.version})
                      </option>
                    ))}
                  </select>
                  <span className="font-bold text-[#5B4D72]">vs.</span>
                  <select
                    value={comparePair.runB.id}
                    onChange={(e) => setCompareRunBId(e.target.value)}
                    className="rounded-lg border border-purple-200 bg-white px-2.5 py-1.5 font-mono font-semibold"
                  >
                    {scoringData.runs.map((r) => (
                      <option key={r.id} value={r.id}>
                        Target: {r.assessment_no} (v{r.version})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {(() => {
                const aScore = effectiveNumericScore(comparePair.runA);
                const bScore = effectiveNumericScore(comparePair.runB);
                const diffScore = bScore - aScore;
                const diffLimitCents =
                  Number(comparePair.runB.qualifying_limit_cents || 0) -
                  Number(comparePair.runA.qualifying_limit_cents || 0);
                const diffConf =
                  Number(comparePair.runB.data_confidence || 0) - Number(comparePair.runA.data_confidence || 0);
                return (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="rounded-xl bg-white p-3 border border-purple-100">
                      <span className="text-[11px] text-[#5B4D72]">Score Change</span>
                      <p className="font-mono font-bold text-base text-[#310264] mt-0.5">
                        {aScore} &rarr; {bScore} ({diffScore >= 0 ? `+${diffScore}` : diffScore} pts)
                      </p>
                    </div>
                    <div className="rounded-xl bg-white p-3 border border-purple-100">
                      <span className="text-[11px] text-[#5B4D72]">Qualifying Limit Delta</span>
                      <p className="font-mono font-bold text-base text-[#0B5C5F] mt-0.5">
                        {diffLimitCents >= 0 ? '+' : ''}
                        {formatKes(diffLimitCents)}
                      </p>
                    </div>
                    <div className="rounded-xl bg-white p-3 border border-purple-100">
                      <span className="text-[11px] text-[#5B4D72]">Data Confidence Delta</span>
                      <p className="font-mono font-bold text-base text-[#310264] mt-0.5">
                        {comparePair.runA.data_confidence}% &rarr; {comparePair.runB.data_confidence}% (
                        {diffConf >= 0 ? `+${diffConf}` : diffConf}%)
                      </p>
                    </div>
                  </div>
                );
              })()}
            </div>
          )}

          {/* SEARCH & GRADE FILTER TOOLBAR */}
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-xs">
            <div className="relative flex-1 max-w-md">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={historySearch}
                onChange={(e) => setHistorySearch(e.target.value)}
                placeholder="Search snapshots by Assessment No. or AI summary..."
                className="w-full rounded-xl border border-[#E6E0F0] pl-9 pr-3 py-2 focus:outline-none focus:ring-2 focus:ring-[#087F8C]"
              />
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'ALL', label: 'All Grades' },
                  { id: 'A', label: 'Grade A' },
                  { id: 'B', label: 'Grade B' },
                  { id: 'CD', label: 'Grade C/D' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setHistoryGradeFilter(tab.id)}
                  className={`rounded-xl px-3 py-1.5 font-semibold ${
                    historyGradeFilter === tab.id
                      ? 'bg-[#087F8C] text-white'
                      : 'bg-[#FAF8FD] text-[#5B4D72] hover:bg-teal-50'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {/* 2B. SPLIT-PANE HISTORY LIST & RICH SNAPSHOT DOSSIER */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            <div className="space-y-3 lg:col-span-5">
              {filteredHistoryRuns.length === 0 ? (
                <div className="rounded-2xl border border-[#E6E0F0] bg-white p-10 text-center text-xs text-[#5B4D72]">
                  No AI assessment snapshots match your filter.
                </div>
              ) : (
                filteredHistoryRuns.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => setSelectedRunId(r.id)}
                    className={`w-full rounded-2xl border p-4 text-left text-xs transition ${
                      r.id === selectedRunId
                        ? 'border-[#0B5C5F] bg-teal-50/40 ring-2 ring-[#0B5C5F]/15'
                        : 'border-[#E6E0F0] bg-white hover:border-[#0B5C5F]/40'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <span className="font-mono-num font-extrabold text-[#310264]">{r.assessment_no}</span>{' '}
                        <span className="text-[#5B4D72]">&bull; v{r.version}</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Badge tone={gradeBadgeTone(r.risk_grade)}>Grade {r.risk_grade}</Badge>
                        <Badge tone="slate">{r.decision_status}</Badge>
                      </div>
                    </div>
                    <div className="mt-2 grid grid-cols-3 gap-2">
                      <div>
                        <div className="text-[#5B4D72]">Qualifies For</div>
                        <div className="font-bold tabular-nums text-[#0B5C5F]">
                          {formatKes(r.qualifying_limit_cents)}
                        </div>
                      </div>
                      <div>
                        <div className="text-[#5B4D72]">Policy Score</div>
                        <div className="font-bold text-[#310264]">
                          {r.policy_score ?? `${r.assessed_points}/${r.assessed_max}`}/100
                        </div>
                      </div>
                      <div>
                        <div className="text-[#5B4D72]">Confidence</div>
                        <div className="font-bold text-[#310264]">{r.data_confidence}/100</div>
                      </div>
                    </div>
                  </button>
                ))
              )}
            </div>

            <div className="lg:col-span-7">
              <div className="sticky top-4 rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm">
                {!selectedHistoryRun ? (
                  <div className="py-12 text-center text-xs text-[#5B4D72]">
                    Select a score assessment snapshot to inspect the full dossier.
                  </div>
                ) : (
                  <div className="space-y-4 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E6E0F0] pb-3">
                      <div>
                        <div className="font-mono-num text-base font-extrabold text-[#310264]">
                          {selectedHistoryRun.assessment_no} (v{selectedHistoryRun.version})
                        </div>
                        <div className="text-[11px] text-[#5B4D72]">
                          {selectedHistoryRun.ai_engine_mode} &bull; {selectedHistoryRun.documents_used_count} doc(s)
                          &bull; {formatDateShort(selectedHistoryRun.created_at)}
                        </div>
                      </div>
                      <Badge tone="green">
                        Qualifies: {formatKes(selectedHistoryRun.qualifying_limit_cents)}
                      </Badge>
                    </div>

                    <div className="rounded-xl bg-[#FAF8FC] p-3.5 text-[#310264] leading-relaxed border border-purple-100">
                      {selectedHistoryRun.ai_narrative}
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-[11px]">
                      <div className="rounded-xl bg-[#FAF8FC] p-2.5 border border-[#E6E0F0]/70">
                        <div className="text-[#5B4D72]">70% ARR Cap</div>
                        <div className="font-bold tabular-nums text-[#310264]">
                          {formatKes(selectedHistoryRun.arr_70_cap_cents)}
                        </div>
                      </div>
                      <div className="rounded-xl bg-[#FAF8FC] p-2.5 border border-[#E6E0F0]/70">
                        <div className="text-[#5B4D72]">1.25x DSCR Cap</div>
                        <div className="font-bold tabular-nums text-[#310264]">
                          {formatKes(selectedHistoryRun.dscr_cap_cents)}
                        </div>
                      </div>
                      <div className="rounded-xl bg-[#FAF8FC] p-2.5 border border-[#E6E0F0]/70">
                        <div className="text-[#5B4D72]">Rec. Monthly</div>
                        <div className="font-bold tabular-nums text-[#310264]">
                          {formatKes(selectedHistoryRun.estimated_monthly_cents)}
                        </div>
                      </div>
                      <div className="rounded-xl bg-[#FAF8FC] p-2.5 border border-[#E6E0F0]/70">
                        <div className="text-[#5B4D72]">Daily Split</div>
                        <div className="font-bold tabular-nums text-[#0B5C5F]">
                          {formatKes(selectedHistoryRun.estimated_daily_split_cents)}/d
                        </div>
                      </div>
                    </div>

                    {/* 5-Pillar Progress in History Dossier */}
                    <div className="space-y-2 pt-1">
                      <div className="text-[11px] font-bold uppercase tracking-wider text-[#5B4D72]">
                        Snapshot Pillar Scores
                      </div>
                      {(selectedHistoryRun.pillars || []).map((p: any) => {
                        const pts = Number(p.assessedPoints ?? 0);
                        const max = Math.max(1, Number(p.maxPoints || 1));
                        const pct = Math.min(100, Math.round((pts / max) * 100));
                        return (
                          <div key={p.category} className="space-y-1 text-[11px]">
                            <div className="flex justify-between">
                              <span className="font-semibold text-[#0f172a]">{p.label}</span>
                              <span className="font-mono font-bold text-[#310264]">
                                {pts}/{p.maxPoints}
                              </span>
                            </div>
                            <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                              <div className="h-full rounded-full bg-[#087F8C]" style={{ width: `${pct}%` }} />
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100">
                      <button
                        type="button"
                        onClick={() => setCertificateRun(selectedHistoryRun)}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] hover:bg-purple-50 px-3.5 py-2 font-semibold text-[#310264]"
                      >
                        <Award className="w-3.5 h-3.5" />
                        Pre-Qualification Certificate
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </>
      )}

      {/* SLIDE-OVER AI DOCUMENT X-RAY DRAWER */}
      {inspectedDoc && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/45 backdrop-blur-xs">
          <div className="w-full max-w-lg bg-white h-full shadow-2xl border-l border-[#E6E0F0] p-6 overflow-y-auto flex flex-col justify-between space-y-6 text-xs">
            <div className="space-y-5">
              <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-4">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-bold text-base text-[#310264]">AI Document Extraction X-Ray</span>
                    <Badge tone="teal">{inspectedDoc.ai_status}</Badge>
                  </div>
                  <p className="text-[#5B4D72] mt-1">{inspectedDoc.title}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setInspectedDoc(null)}
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="rounded-2xl bg-[#FAF8FD] border border-[#E6E0F0] p-4 space-y-2">
                <div className="flex justify-between">
                  <span className="text-[#5B4D72]">File Name</span>
                  <span className="font-mono font-semibold text-[#0f172a]">{inspectedDoc.file_name}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#5B4D72]">Policy v1.0 Pillar</span>
                  <span className="font-semibold text-[#310264]">{inspectedDoc.policy_pillar}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#5B4D72]">Coverage &amp; Size</span>
                  <span className="font-mono">
                    {inspectedDoc.coverage_months} mo &bull; {formatBytes(inspectedDoc.file_size_bytes)}
                  </span>
                </div>
                <div>
                  <span className="text-[#5B4D72] block">SHA-256 Digest</span>
                  <code className="text-[11px] break-all text-slate-700">{inspectedDoc.sha256_hash}</code>
                </div>
              </div>

              {inspectedDoc.extracted?.type === 'PARSED_STATEMENT_CSV' ? (
                <div className="space-y-3">
                  <h4 className="font-bold text-[#310264] uppercase tracking-wider">
                    Parsed Statement Cashflow Summary
                  </h4>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-3">
                      <span className="text-[11px] text-emerald-800">Avg Monthly Inflows</span>
                      <p className="font-mono font-bold text-sm text-emerald-950">
                        KES {Number(inspectedDoc.extracted.avgMonthlyRevenueKes || 0).toLocaleString()}
                      </p>
                    </div>
                    <div className="rounded-xl border border-amber-200 bg-amber-50/50 p-3">
                      <span className="text-[11px] text-amber-800">Avg Monthly Outflows</span>
                      <p className="font-mono font-bold text-sm text-amber-950">
                        KES {Number(inspectedDoc.extracted.avgMonthlyExpenseKes || 0).toLocaleString()}
                      </p>
                    </div>
                    <div className="rounded-xl border border-slate-200 p-3">
                      <span className="text-[11px] text-slate-500">Rows Parsed / Months</span>
                      <p className="font-mono font-bold text-[#0f172a]">
                        {inspectedDoc.extracted.rowCount} rows ({inspectedDoc.extracted.monthsCovered}m)
                      </p>
                    </div>
                    <div className="rounded-xl border border-slate-200 p-3">
                      <span className="text-[11px] text-slate-500">Excluded Internal Transfers</span>
                      <p className="font-mono font-bold text-[#0f172a]">
                        KES {Number(inspectedDoc.extracted.excludedTransfersKes || 0).toLocaleString()}
                      </p>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  <h4 className="font-bold text-[#310264] uppercase tracking-wider">
                    AI Compliance &amp; Document Signals
                  </h4>
                  <p className="rounded-xl border border-slate-200 p-3 text-[#0f172a]">
                    {inspectedDoc.extracted?.summaryNote || 'Document verified and indexed for underwriting.'}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {(inspectedDoc.extracted?.detectedSignals || []).length > 0 ? (
                      inspectedDoc.extracted.detectedSignals.map((sig: string) => (
                        <Badge key={sig} tone="green">
                          {sig.replace(/_/g, ' ')}
                        </Badge>
                      ))
                    ) : (
                      <Badge tone="slate">Indexed as supporting proof</Badge>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="border-t border-slate-100 pt-4 flex justify-end">
              <button
                type="button"
                onClick={() => setInspectedDoc(null)}
                className="rounded-xl border border-slate-300 px-4 py-2 font-semibold text-slate-700 hover:bg-slate-50"
              >
                Close X-Ray
              </button>
            </div>
          </div>
        </div>
      )}

      {/* PRE-QUALIFICATION CERTIFICATE MODAL */}
      {certificateRun && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-2xl rounded-3xl bg-white border-2 border-[#310264]/20 p-6 sm:p-8 shadow-2xl space-y-5 text-xs">
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 pb-4">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-widest text-[#087F8C]">
                  MKASH Limited &bull; Pre-Qualification Certificate
                </p>
                <h3 className="font-display text-xl font-extrabold text-[#310264] mt-1">
                  Autonomous AI Credit Assessment — {certificateRun.assessment_no}
                </h3>
                <p className="text-[#5B4D72] mt-0.5">
                  Issued to <strong>{user.fullName}</strong> on {formatDateShort(certificateRun.created_at)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCertificateRun(null)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="rounded-2xl bg-gradient-to-br from-[#FAF8FD] to-emerald-50/40 border border-[#E6E0F0] p-5 grid grid-cols-2 sm:grid-cols-3 gap-4">
              <div>
                <span className="text-[#5B4D72]">Qualified Limit</span>
                <p className="font-display text-xl font-extrabold text-[#0B5C5F] mt-0.5">
                  {formatKes(certificateRun.qualifying_limit_cents)}
                </p>
              </div>
              <div>
                <span className="text-[#5B4D72]">Policy Score &amp; Grade</span>
                <p className="font-mono font-bold text-base text-[#310264] mt-0.5">
                  {effectiveNumericScore(certificateRun)}/100 (Grade {certificateRun.risk_grade})
                </p>
              </div>
              <div>
                <span className="text-[#5B4D72]">Data Confidence</span>
                <p className="font-mono font-bold text-base text-[#087F8C] mt-0.5">
                  {certificateRun.data_confidence}/100
                </p>
              </div>
              <div>
                <span className="text-[#5B4D72]">Recommended Tenor</span>
                <p className="font-semibold text-[#0f172a] mt-0.5">{certificateRun.recommended_tenor_days} days</p>
              </div>
              <div>
                <span className="text-[#5B4D72]">Est. Monthly Instalment</span>
                <p className="font-mono font-semibold mt-0.5">
                  {formatKes(certificateRun.estimated_monthly_cents)}
                </p>
              </div>
              <div>
                <span className="text-[#5B4D72]">Est. Daily Split Target</span>
                <p className="font-mono font-semibold text-[#0B5C5F] mt-0.5">
                  {formatKes(certificateRun.estimated_daily_split_cents)}/day
                </p>
              </div>
            </div>

            <div className="rounded-xl border border-purple-100 bg-[#FAF8FC] p-4 text-[#310264] leading-relaxed">
              {certificateRun.ai_narrative}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
              <span className="text-[11px] text-[#5B4D72]">
                Verified under MKASH Policy v1.0 &bull; Subject to final KYC &amp; facility execution.
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#310264] hover:bg-[#45078A] px-4 py-2 font-bold text-white"
                >
                  <Printer className="w-3.5 h-3.5" />
                  Print / Save PDF
                </button>
                <button
                  type="button"
                  onClick={() => setCertificateRun(null)}
                  className="rounded-xl border border-slate-300 px-4 py-2 font-semibold text-slate-700 hover:bg-slate-50"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
