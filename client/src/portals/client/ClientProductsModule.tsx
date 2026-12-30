import { ApplicationRepaymentDay } from '../../components/InstalmentPlan';
import { TenorField, type Tenor } from '../../components/common/TenorField';
import { amountRange, tenorLabel } from '../../utils/loanTerms';
import {IndividualProduct} from './IndividualProduct';
import { NumberField } from '../../components/common/NumberField';
import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  BadgeCheck,
  Bot,
  Calculator,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  Eye,
  FileSpreadsheet,
  Filter,
  GitBranch,
  Kanban,
  Layers,
  LayoutGrid,
  List,
  Printer,
  RotateCcw,
  Search,
  Server,
  ShieldCheck,
  Sliders,
  Sparkles,
  TrendingUp,
  Wallet,
  X,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';

export interface ClientApplyFormState {
  productFamily: 'WORKING_CAPITAL' | 'DIGITAL_INFRASTRUCTURE';
  /** Product chosen from those MKASH offers; empty means the standard one. */
  productId?: string;
  structure: 'TERM' | 'REVOLVING';
  requestedAmountKes: number;
  tenorDays: number;
  tenorMonths?: number;
  repaymentDay?: number;
  purpose: string;
  monthlyRevenueKes: number;
  monthlyExpenseKes: number;
  mrrKes: number;
  collateralSummary: string;
  technicalNotes: string;
}

interface ProductRow {
  id: string;
  code: string;
  family: string;
  name: string;
  audience: string;
  structure: string;
  min_amount_cents: number;
  max_amount_cents: number;
  fee_bps: number;
  access_fee_bps: number;
  maintenance_fee_bps: number;
  interest_rate_bps: number;
  interest_period?: string;
  rules_json?: string;
  status: string;
  active_facility_count?: number;
}

type Structure = 'TERM' | 'REVOLVING';
/** Repayment structures a product offers, for example TERM_OR_REVOLVING. */
const structuresOf = (p?: { structure: string }) => (p?.structure || 'TERM').split('_OR_') as Structure[];
const fitStructure = (p: { structure: string }, wanted: Structure) => structuresOf(p).includes(wanted) ? wanted : structuresOf(p)[0];

interface ApplicationRow {
  id: string;
  product_id?: string | null;
  application_no: string;
  product_family: string;
  product_subtype?: string | null;
  structure: string;
  requested_amount_cents: number;
  tenor_days: number;
  tenor_months?: number | null;
  repayment_day?: number | null;
  purpose: string;
  drr_cents?: number;
  mrr_cents?: number;
  arr_cents?: number;
  monthly_revenue_cents?: number;
  monthly_expense_cents?: number;
  collateral_summary?: string | null;
  technical_notes?: string | null;
  risk_score?: number | null;
  risk_grade?: string | null;
  affordability_status?: string | null;
  assigned_officer?: string | null;
  status: string;
  decision_rationale?: string | null;
  decided_by?: string | null;
  decided_at?: string | null;
  created_at: string;
}

interface ScoringRunLite {
  id: string;
  assessment_no: string;
  policy_score: number | null;
  assessed_points: number;
  assessed_max: number;
  risk_grade: string;
  data_confidence: number;
  qualifying_limit_cents: number;
  recommended_tenor_days: number;
  estimated_monthly_cents: number;
  estimated_daily_split_cents: number;
  created_at: string;
}

interface ChecklistCoverage {
  statements: boolean;
  financials: boolean;
  companyCompliance: boolean;
  crb: boolean;
}

interface ClientProductsModuleProps {
  user: AuthUser;
  activeNav: string;
  products: ProductRow[];
  apps: ApplicationRow[];
  kyc: { profile: any; documents: any[]; checks: any[] };
  applyForm: ClientApplyFormState;
  setApplyForm: React.Dispatch<React.SetStateAction<ClientApplyFormState>>;
  onReload: () => Promise<void> | void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

function estimateMpesaB2bFeeKes(amountKes: number): number {
  if (amountKes <= 0) return 0;
  if (amountKes <= 500) return 15;
  if (amountKes <= 2500) return 35;
  if (amountKes <= 10000) return 75;
  if (amountKes <= 35000) return 105;
  return 110;
}

function parseRulesJson(raw?: string): Record<string, any> {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, any>;
  } catch {
    return {};
  }
}

function isWithdrawnApp(app: ApplicationRow): boolean {
  return app.status === 'DECLINED' && Boolean(app.decision_rationale?.startsWith('Withdrawn by borrower:'));
}

function appBadgeInfo(app: ApplicationRow): {
  label: string;
  tone: 'purple' | 'magenta' | 'orange' | 'gold' | 'teal' | 'green' | 'red' | 'slate';
} {
  if (isWithdrawnApp(app)) return { label: 'WITHDRAWN', tone: 'slate' };
  switch (app.status) {
    case 'DISBURSED':
      return { label: 'DISBURSED', tone: 'green' };
    case 'APPROVED':
      return { label: 'APPROVED', tone: 'teal' };
    case 'CONDITIONALLY_APPROVED':
      return { label: 'CONDITIONAL OFFER', tone: 'gold' };
    case 'UNDERWRITING':
      return { label: 'UNDERWRITING', tone: 'purple' };
    case 'SUBMITTED':
      return { label: 'SUBMITTED', tone: 'purple' };
    case 'DECLINED':
      return { label: 'DECLINED', tone: 'red' };
    default:
      return { label: app.status.replace(/_/g, ' '), tone: 'slate' };
  }
}

function pipelineStageIndex(app: ApplicationRow): number {
  switch (app.status) {
    case 'SUBMITTED':
      return 1;
    case 'UNDERWRITING':
      return 2;
    case 'CONDITIONALLY_APPROVED':
      return 3;
    case 'APPROVED':
      return 4;
    case 'DISBURSED':
      return 5;
    default:
      return 0;
  }
}

function appNextActionHint(app: ApplicationRow): string {
  if (isWithdrawnApp(app)) return 'Withdrawn by borrower — clone terms anytime to submit a fresh application.';
  switch (app.status) {
    case 'SUBMITTED':
      return 'In initial intake queue — underwriting credit officer SLA ~24h.';
    case 'UNDERWRITING':
      return 'Active underwriting review — ensure 4-pillar documents are uploaded in Credit Scoring.';
    case 'CONDITIONALLY_APPROVED':
      return 'Offer conditions issued — review terms with your Ritch Credit Officer.';
    case 'APPROVED':
      return 'Facility approved — configure Automated Split Paybill for seamless daily settlement.';
    case 'DISBURSED':
      return 'Funds disbursed — track active balances in Facilities or configure Daily Split Paybill.';
    case 'DECLINED':
      return 'Closed — clone and lower requested amount or upload extra cashflow proof.';
    default:
      return 'Pending update.';
  }
}


const PURPOSE_TEMPLATES = [
  'Inventory & Working Capital Stock Expansion',
  'Last-Mile Fibre / Digital Infrastructure Capex',
  'Confirmed Purchase Order / Contract Bridging',
  'Retail POS & Working Capital Float Buffer',
];

const USE_CASE_MATCHES: Array<{
  id: 'ALL' | 'INVENTORY' | 'INFRA' | 'INVOICE' | 'FLOAT';
  label: string;
  family: 'WORKING_CAPITAL' | 'DIGITAL_INFRASTRUCTURE';
  structure: 'TERM' | 'REVOLVING';
  tenor: number;
}> = [
  { id: 'INVENTORY', label: 'Restock Inventory', family: 'WORKING_CAPITAL', structure: 'TERM', tenor: 180 },
  { id: 'INFRA', label: 'Fibre & Network Capex', family: 'DIGITAL_INFRASTRUCTURE', structure: 'TERM', tenor: 270 },
  { id: 'INVOICE', label: 'Bridge Customer Invoices', family: 'WORKING_CAPITAL', structure: 'REVOLVING', tenor: 90 },
  { id: 'FLOAT', label: 'Revolving Working Float', family: 'WORKING_CAPITAL', structure: 'REVOLVING', tenor: 180 },
];

export const ClientProductsModule: React.FC<ClientProductsModuleProps> = ({
  user,
  activeNav,
  products,
  apps,
  kyc,
  applyForm,
  setApplyForm,
  onReload,
  onNotify,
  onError,
}) => {
  const lastDraftForm = React.useRef(applyForm);
  // Applying for or withdrawing credit is limited to the account owner, client admins and the Finance Manager.
  const readOnly = user.isPreview || !['INDIVIDUAL_BORROWER', 'PRIMARY_OWNER', 'CLIENT_ADMIN', 'DIRECTOR', 'FINANCE_MANAGER'].includes(String(user.role));
  const draftStorageKey = `ritch_client_apply_draft_${user.userId}`;

  const [aiRun, setAiRun] = useState<ScoringRunLite | null>(null);
  const [docCoverage, setDocCoverage] = useState<ChecklistCoverage>({
    statements: false,
    financials: false,
    companyCompliance: false,
    crb: false,
  });

  // Catalogue Smart Matchmaker & Simulator state
  const [selectedUseCase, setSelectedUseCase] = useState<'ALL' | 'INVENTORY' | 'INFRA' | 'INVOICE' | 'FLOAT'>('ALL');
  const [showCompareMatrix, setShowCompareMatrix] = useState(false);
  const [showSmeProducts, setShowSmeProducts] = useState(false);
  const [simProductId, setSimProductId] = useState('');
  const [simStructure, setSimStructure] = useState<'TERM' | 'REVOLVING'>('TERM');
  const [simAmountKes, setSimAmountKes] = useState<number>(350000);
  const [simTenor, setSimTenor] = useState<Tenor>({ tenorDays: 180, tenorMonths: 6 });
  const simTenorDays = simTenor.tenorDays;
  const [showSimSchedule, setShowSimSchedule] = useState(false);
  const [showIndicativeModal, setShowIndicativeModal] = useState(false);

  // 3-step Wizard & Auto-Saved Draft state
  const [wizardStep, setWizardStep] = useState<1 | 2 | 3>(1);
  const [includeMrr, setIncludeMrr] = useState<boolean>(applyForm.mrrKes > 0);
  const [preferSplitRepay, setPreferSplitRepay] = useState<boolean>(false);
  const [declaredTruth, setDeclaredTruth] = useState<boolean>(false);
  // A second tap arrives before the button is redrawn as disabled.
  const sending = React.useRef(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [draftSavedAt, setDraftSavedAt] = useState<string | null>(null);
  const [storedDraftAvailable, setStoredDraftAvailable] = useState<ClientApplyFormState | null>(null);

  // Applications view state (Cards / Kanban / Table + Drawer)
  const [appsViewMode, setAppsViewMode] = useState<'CARDS' | 'KANBAN' | 'TABLE'>('CARDS');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'IN_REVIEW' | 'APPROVED' | 'DISBURSED' | 'CLOSED'>('ALL');
  const [selectedApp, setSelectedApp] = useState<ApplicationRow | null>(null);
  const [confirmWithdrawId, setConfirmWithdrawId] = useState<string | null>(null);
  const [withdrawReason, setWithdrawReason] = useState<string>('');
  const [withdrawing, setWithdrawing] = useState<boolean>(false);

  // In-place Quick Apply Modal (Catalogue), Submission Banner (Apply Now), & Clone Modal (Applications)
  const [quickApplyModal, setQuickApplyModal] = useState<{
    productId: string;
    structure: 'TERM' | 'REVOLVING';
    amountKes: number;
    tenorDays: number;
  tenorMonths?: number;
  repaymentDay?: number;
    purpose: string;
    monthlyRevenueKes: number;
    monthlyExpenseKes: number;
  } | null>(null);
  const [quickApplySubmitting, setQuickApplySubmitting] = useState(false);
  const [submittedApp, setSubmittedApp] = useState<ApplicationRow | null>(null);
  const [cloneModal, setCloneModal] = useState<{
    sourceAppNo: string;
    productId: string;
    structure: 'TERM' | 'REVOLVING';
    amountKes: number;
    tenorDays: number;
  tenorMonths?: number;
  repaymentDay?: number;
    purpose: string;
    monthlyRevenueKes: number;
    monthlyExpenseKes: number;
    collateralSummary: string;
  } | null>(null);
  const [cloneSubmitting, setCloneSubmitting] = useState(false);

  useEffect(() => {
    let mounted = true;
    apiFetch<{ runs?: ScoringRunLite[]; checklistCoverage?: ChecklistCoverage }>('/client-smart/scoring')
      .then((res) => {
        if (!mounted) return;
        setAiRun(res?.runs?.[0] || null);
        if (res?.checklistCoverage) {
          setDocCoverage(res.checklistCoverage);
        }
      })
      .catch(() => {
        // Optional enrichment
      });
    return () => {
      mounted = false;
    };
  }, [user.userId]);

  // Check if a saved draft exists on mount
  useEffect(() => {
    try {
      const raw = localStorage.getItem(draftStorageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as ClientApplyFormState;
        if (parsed && typeof parsed.purpose === 'string' && typeof parsed.requestedAmountKes === 'number') {
          setStoredDraftAvailable(parsed);
        }
      }
    } catch {
      // Ignore storage error
    }
  }, [draftStorageKey]);

  // Auto-save applyForm while inside Apply Now wizard
  useEffect(() => {
    if (activeNav !== 'client:apply' || storedDraftAvailable || lastDraftForm.current === applyForm) return;
    lastDraftForm.current = applyForm;
    try {
      localStorage.setItem(draftStorageKey, JSON.stringify(applyForm));
      setDraftSavedAt(new Date().toTimeString().slice(0, 5));
    } catch {
      // Ignore storage quota errors
    }
  }, [activeNav, applyForm, draftStorageKey, storedDraftAvailable]);

  const docReadinessCount = useMemo(
    () => [docCoverage.statements, docCoverage.financials, docCoverage.companyCompliance, docCoverage.crb].filter(Boolean).length,
    [docCoverage]
  );

  const clientProducts = useMemo(
    () => products.filter((p) => p.status === 'ACTIVE' && p.interest_rate_bps != null && p.fee_bps != null && ['WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE'].includes(p.family)),
    [products]
  );

  const smePayrollProducts = useMemo(
    () => products.filter((p) => !['WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE'].includes(p.family)),
    [products]
  );

  const aiLimitKes = useMemo(
    () => (aiRun ? Math.round(Number(aiRun.qualifying_limit_cents || 0) / 100) : 0),
    [aiRun]
  );

  const recommendedFamily = useMemo(() => {
    const found = USE_CASE_MATCHES.find((u) => u.id === selectedUseCase);
    return found ? found.family : null;
  }, [selectedUseCase]);

  const simProduct = useMemo(
    () => clientProducts.find((p) => p.id === simProductId) || clientProducts[0],
    [clientProducts, simProductId]
  );
  const pickSimProduct = (p: ProductRow) => {
    setSimProductId(p.id);
    setSimStructure((current) => fitStructure(p, current));
  };

  const simMetrics = useMemo(() => {
    const rateBps = simProduct?.interest_rate_bps ?? 0;
    const feeBps = (simProduct?.fee_bps ?? 0) + (simProduct?.access_fee_bps ?? 0);
    const months = Math.max(1, Math.round(simTenorDays / 30));
    const feeKes = Math.round((simAmountKes * feeBps) / 10000);
    // The maintenance fee is charged once and spread over the instalments.
    const totalInterestKes = Math.round(simAmountKes * (rateBps / 10000) * months) + Math.round((simAmountKes * (simProduct?.maintenance_fee_bps ?? 0)) / 10000);
    const totalRepayableKes = simAmountKes + totalInterestKes;
    const netDisbursementKes = Math.max(0, simAmountKes - feeKes);
    // Rounded up to a whole shilling; the extra comes off the last instalment.
    const monthlyInstalmentKes = Math.ceil(totalRepayableKes / months);
    const dailySplitKes = Math.ceil(monthlyInstalmentKes / 30);
    const dailyMpesaFeeKes = estimateMpesaB2bFeeKes(dailySplitKes);
    const withinAiLimit = aiLimitKes > 0 ? simAmountKes <= aiLimitKes : null;
    const denom = Math.max(1, totalRepayableKes + feeKes);

    // Build month-by-month preview
    const monthlySliceInt = Math.round(totalInterestKes / months);
    const monthlySlicePrincipal = monthlyInstalmentKes - monthlySliceInt;
    const schedulePreview: Array<{ m: number; principal: number; interest: number; total: number; endingBal: number }> = [];
    let bal = simAmountKes;
    for (let m = 1; m <= months; m++) {
      const pAmt = m === months ? bal : Math.min(bal, monthlySlicePrincipal);
      const interest = m === months ? totalInterestKes - monthlySliceInt * (months - 1) : monthlySliceInt;
      bal = Math.max(0, bal - pAmt);
      schedulePreview.push({
        m,
        principal: pAmt,
        interest,
        total: pAmt + interest,
        endingBal: bal,
      });
    }

    return {
      months,
      ratePct: (rateBps / 100).toFixed(2),
      feePct: (feeBps / 100).toFixed(2),
      feeKes,
      totalInterestKes,
      totalRepayableKes,
      netDisbursementKes,
      monthlyInstalmentKes,
      dailySplitKes,
      dailyMpesaFeeKes,
      withinAiLimit,
      principalPct: Math.round((simAmountKes / denom) * 100),
      interestPct: Math.round((totalInterestKes / denom) * 100),
      feeSharePct: Math.max(0, 100 - Math.round((simAmountKes / denom) * 100) - Math.round((totalInterestKes / denom) * 100)),
      schedulePreview,
    };
  }, [simProduct, simAmountKes, simTenorDays, aiLimitKes]);

  const applyProduct = useMemo(
    () => clientProducts.find((p) => applyForm.productId ? p.id === applyForm.productId : p.family === applyForm.productFamily),
    [clientProducts, applyForm.productFamily, applyForm.productId]
  );

  const applyMetrics = useMemo(() => {
    const rateBps = applyProduct?.interest_rate_bps ?? 0;
    const feeBps = (applyProduct?.fee_bps ?? 0) + (applyProduct?.access_fee_bps ?? 0);
    const maxKes = applyProduct ? Math.round(applyProduct.max_amount_cents / 100) : 50000000;
    const months = Math.max(1, Math.round((applyForm.tenorDays || 180) / 30));
    const amt = Math.max(0, applyForm.requestedAmountKes || 0);
    const feeKes = Math.round((amt * feeBps) / 10000);
    const totalInterestKes = Math.round(amt * (rateBps / 10000) * months) + Math.round((amt * (applyProduct?.maintenance_fee_bps ?? 0)) / 10000);
    const totalRepayableKes = amt + totalInterestKes;
    // Rounded up to a whole shilling; the extra comes off the last instalment.
    const monthlyInstalmentKes = Math.ceil(totalRepayableKes / months);
    const dailySplitKes = Math.ceil(monthlyInstalmentKes / 30);
    const netSurplusKes = (applyForm.monthlyRevenueKes || 0) - (applyForm.monthlyExpenseKes || 0);
    const dscr = monthlyInstalmentKes > 0 ? Number((netSurplusKes / monthlyInstalmentKes).toFixed(2)) : 0;
    const outOfRange = amt <= 0 || amt > maxKes;

    const readinessChecks = [
      { label: 'KYC Identity Verified', ok: kyc.profile?.kyc_status === 'VERIFIED' },
      { label: 'Within Maximum Amount', ok: !outOfRange && amt > 0 },
      { label: 'Healthy DSCR (>= 1.25x)', ok: dscr >= 1.25 },
      { label: 'AI Credit Score Linked', ok: Boolean(aiRun) },
      { label: 'Purpose & Cashflow Provided', ok: Boolean(applyForm.purpose.trim()) && applyForm.monthlyRevenueKes > 0 },
    ];
    const readinessPct = Math.round(
      (readinessChecks.filter((c) => c.ok).length / readinessChecks.length) * 100
    );

    const previewInstalments = [1, 2, 3]
      .filter((m) => m <= months)
      .map((m) => ({
        m,
        principal: monthlyInstalmentKes - Math.round(totalInterestKes / months),
        interest: Math.round(totalInterestKes / months),
        total: monthlyInstalmentKes,
      }));

    return {
      months,
      ratePct: (rateBps / 100).toFixed(2),
      feePct: (feeBps / 100).toFixed(2),
      maintenancePct: (applyProduct?.maintenance_fee_bps ?? 0) / 100,
      netKes: Math.max(0, amt - feeKes),
      maxKes,
      feeKes,
      totalInterestKes,
      totalRepayableKes,
      monthlyInstalmentKes,
      dailySplitKes,
      netSurplusKes,
      dscr,
      outOfRange,
      readinessChecks,
      readinessPct,
      previewInstalments,
    };
  }, [applyProduct, applyForm, kyc.profile?.kyc_status, aiRun]);

  const appStats = useMemo(() => {
    const total = apps.length;
    const inReview = apps.filter((a) =>
      ['DRAFT', 'SUBMITTED', 'UNDERWRITING', 'CONDITIONALLY_APPROVED'].includes(a.status)
    ).length;
    const approvedOrFunded = apps.filter((a) => ['APPROVED', 'DISBURSED'].includes(a.status)).length;
    const totalRequestedCents = apps.reduce((s, a) => s + Number(a.requested_amount_cents || 0), 0);
    return { total, inReview, approvedOrFunded, totalRequestedCents };
  }, [apps]);

  const filteredApps = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return apps.filter((a) => {
      if (
        statusFilter === 'IN_REVIEW' &&
        !['DRAFT', 'SUBMITTED', 'UNDERWRITING', 'CONDITIONALLY_APPROVED'].includes(a.status)
      ) {
        return false;
      }
      if (statusFilter === 'APPROVED' && a.status !== 'APPROVED') return false;
      if (statusFilter === 'DISBURSED' && a.status !== 'DISBURSED') return false;
      if (statusFilter === 'CLOSED' && a.status !== 'DECLINED') return false;
      if (!q) return true;
      return (
        a.application_no.toLowerCase().includes(q) ||
        (a.purpose || '').toLowerCase().includes(q) ||
        (a.product_family || '').toLowerCase().includes(q)
      );
    });
  }, [apps, searchQuery, statusFilter]);

  const kanbanColumns = useMemo(
    () => [
      {
        title: 'Submitted',
        tone: 'purple' as const,
        items: filteredApps.filter((a) => a.status === 'SUBMITTED' || a.status === 'DRAFT'),
      },
      {
        title: 'Underwriting & Offer',
        tone: 'gold' as const,
        items: filteredApps.filter((a) => a.status === 'UNDERWRITING' || a.status === 'CONDITIONALLY_APPROVED'),
      },
      {
        title: 'Approved & Disbursed',
        tone: 'green' as const,
        items: filteredApps.filter((a) => a.status === 'APPROVED' || a.status === 'DISBURSED'),
      },
      {
        title: 'Closed / Withdrawn',
        tone: 'slate' as const,
        items: filteredApps.filter((a) => a.status === 'DECLINED'),
      },
    ],
    [filteredApps]
  );

  const selectUseCaseGoal = (goalId: 'ALL' | 'INVENTORY' | 'INFRA' | 'INVOICE' | 'FLOAT') => {
    setSelectedUseCase(goalId);
    const match = USE_CASE_MATCHES.find((u) => u.id === goalId);
    if (match) {
      const suited = clientProducts.filter((p) => p.family === match.family);
      const pick = suited.find((p) => structuresOf(p).includes(match.structure)) || suited[0];
      if (pick) {
        setSimProductId(pick.id);
        setSimStructure(fitStructure(pick, match.structure));
      }
      setSimTenor({ tenorDays: match.tenor, tenorMonths: match.tenor / 30 });
    }
  };

  const startApplicationWith = (opts: {
    product?: ProductRow;
    structure: 'TERM' | 'REVOLVING';
    amountKes?: number;
    tenor?: Tenor;
  }) => {
    const prod = opts.product;
    if (!prod) return onError('This product is not currently available. Refresh the catalogue.');
    const maxKes = prod.max_amount_cents / 100;
    const fallbackAmt = aiLimitKes > 0 ? Math.min(maxKes, aiLimitKes) : Math.min(maxKes, 350000);
    const nextAmt = opts.amountKes !== undefined ? Math.min(maxKes, opts.amountKes) : fallbackAmt;
    setQuickApplyModal({
      productId: prod.id,
      structure: fitStructure(prod, opts.structure),
      amountKes: nextAmt,
      tenorDays: (opts.tenor || applyForm).tenorDays,
      tenorMonths: (opts.tenor || applyForm).tenorMonths,
      repaymentDay: applyForm.repaymentDay,
      purpose: applyForm.purpose,
      monthlyRevenueKes: applyForm.monthlyRevenueKes,
      monthlyExpenseKes: applyForm.monthlyExpenseKes,
    });
  };

  const handleSubmitQuickApply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quickApplyModal) return;
    if (!quickApplyModal.purpose.trim()) {
      onError('Please enter a financing purpose.');
      return;
    }
    const chosen = clientProducts.find((p) => p.id === quickApplyModal.productId);
    if (!chosen) return onError('This product is not currently available. Refresh the catalogue.');
    if (sending.current) return;
    sending.current = true;
    setQuickApplySubmitting(true);
    try {
      const res = await apiFetch<{ application: ApplicationRow }>('/credit/applications', {
        method: 'POST',
        body: JSON.stringify({
          productFamily: chosen.family,
          productId: chosen.id,
          structure: quickApplyModal.structure,
          requestedAmountKes: quickApplyModal.amountKes,
          tenorDays: quickApplyModal.tenorDays,
          tenorMonths: quickApplyModal.tenorMonths,
          repaymentDay: quickApplyModal.repaymentDay,
          purpose: quickApplyModal.purpose.trim(),
          monthlyRevenueKes: quickApplyModal.monthlyRevenueKes,
          monthlyExpenseKes: quickApplyModal.monthlyExpenseKes,
        }),
      });
      onNotify(`Application ${res.application.application_no} submitted directly from Catalogue.`);
      setQuickApplyModal(null);
      await onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Quick application submission failed');
    } finally {
      sending.current = false;
      setQuickApplySubmitting(false);
    }
  };

  const handleApplyFromAiSuggestion = () => {
    if (!aiRun) return;
    setApplyForm((prev) => ({
      ...prev,
      requestedAmountKes: aiLimitKes > 0 ? aiLimitKes : prev.requestedAmountKes,
      tenorDays: aiRun.recommended_tenor_days || prev.tenorDays,
      tenorMonths: aiRun.recommended_tenor_days ? undefined : prev.tenorMonths,
    }));
    onNotify(`Applied recommended limit and tenor from AI Assessment ${aiRun.assessment_no}.`);
  };

  const handleResetDraft = () => {
    try {
      localStorage.removeItem(draftStorageKey);
    } catch {
      // Ignore storage error
    }
    setStoredDraftAvailable(null);
    setDraftSavedAt(null);
    const emptyForm: ClientApplyFormState = {
      productFamily: 'WORKING_CAPITAL',
      structure: 'TERM',
      requestedAmountKes: 350000,
      tenorDays: 180,
      tenorMonths: 6,
      purpose: '',
      monthlyRevenueKes: 0,
      monthlyExpenseKes: 0,
      mrrKes: 0,
      collateralSummary: '',
      technicalNotes: '',
    };
    lastDraftForm.current = emptyForm;
    setApplyForm(emptyForm);
    setDeclaredTruth(false);
    setIncludeMrr(false);
    setPreferSplitRepay(false);
    setWizardStep(1);
    onNotify('Application draft reset to clean defaults.');
  };

  const handleSubmitWizard = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!applyProduct || applyMetrics.outOfRange || !Number.isFinite(applyForm.requestedAmountKes) || !Number.isInteger(applyForm.tenorDays) || applyForm.tenorDays < 1) {
      setWizardStep(1);
      onError('Choose an available product and enter an amount and a loan tenure.');
      return;
    }
    if (!applyForm.purpose.trim()) {
      onError('Please provide the financing purpose before submitting.');
      return;
    }
    if (!declaredTruth) {
      onError('Confirm the borrower accuracy declaration to submit.');
      return;
    }
    if (sending.current) return;
    sending.current = true;
    setSubmitting(true);
    try {
      const notesMerged = [
        applyForm.technicalNotes?.trim(),
        preferSplitRepay ? 'Borrower opted for Automated Paybill Split daily settlement.' : '',
      ]
        .filter(Boolean)
        .join(' | ');

      const res = await apiFetch<{ application: ApplicationRow }>('/credit/applications', {
        method: 'POST',
        body: JSON.stringify({
          productFamily: applyProduct.family,
          productId: applyProduct.id,
          structure: fitStructure(applyProduct, applyForm.structure),
          requestedAmountKes: applyForm.requestedAmountKes,
          tenorDays: applyForm.tenorDays,
          tenorMonths: applyForm.tenorMonths,
          repaymentDay: applyForm.repaymentDay,
          purpose: applyForm.purpose.trim(),
          monthlyRevenueKes: applyForm.monthlyRevenueKes,
          monthlyExpenseKes: applyForm.monthlyExpenseKes,
          mrrKes: includeMrr && applyForm.mrrKes > 0 ? applyForm.mrrKes : undefined,
          arrKes: includeMrr && applyForm.mrrKes > 0 ? applyForm.mrrKes * 12 : undefined,
          collateralSummary: applyForm.collateralSummary.trim() || undefined,
          technicalNotes: notesMerged || undefined,
        }),
      });
      try {
        localStorage.removeItem(draftStorageKey);
      } catch {
        // Ignore
      }
      setStoredDraftAvailable(null);
      setDraftSavedAt(null);
      onNotify(`Application ${res.application.application_no} submitted to MKASH underwriting.`);
      setDeclaredTruth(false);
      setSubmittedApp(res.application);
      setWizardStep(1);
      await onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Application submission failed');
    } finally {
      sending.current = false;
      setSubmitting(false);
    }
  };

  const handleWithdrawApp = async (appId: string) => {
    setWithdrawing(true);
    try {
      const res = await apiFetch<{ application: ApplicationRow }>(`/credit/applications/${appId}/withdraw`, {
        method: 'PATCH',
        body: JSON.stringify({ reason: withdrawReason.trim() || 'Cancelled by borrower in Client Portal' }),
      });
      onNotify(`Application ${res.application.application_no} has been withdrawn.`);
      setConfirmWithdrawId(null);
      setWithdrawReason('');
      if (selectedApp?.id === appId) {
        setSelectedApp(res.application);
      }
      await onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Failed to withdraw application');
    } finally {
      setWithdrawing(false);
    }
  };

  const handleCloneApp = (app: ApplicationRow) => {
    const product = clientProducts.find((p) => p.id === app.product_id)
      || clientProducts.find((p) => p.family === app.product_family);
    if (!product) return onError('This product is not currently available. Choose another from the catalogue.');
    const structure = fitStructure(product, app.structure === 'REVOLVING' ? 'REVOLVING' : 'TERM');
    setSelectedApp(null);
    setCloneModal({
      sourceAppNo: app.application_no,
      productId: product.id,
      structure,
      amountKes: Math.round(Number(app.requested_amount_cents || 0) / 100),
      tenorDays: app.tenor_days || 180,
      tenorMonths: app.tenor_months || undefined,
      repaymentDay: app.repayment_day || undefined,
      purpose: app.purpose || '',
      monthlyRevenueKes: Math.round(Number(app.monthly_revenue_cents || 0) / 100),
      monthlyExpenseKes: Math.round(Number(app.monthly_expense_cents || 0) / 100),
      collateralSummary: app.collateral_summary || '',
    });
  };

  const handleSubmitClone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cloneModal) return;
    if (!cloneModal.purpose.trim()) {
      onError('Please enter the financing purpose.');
      return;
    }
    const chosen = clientProducts.find((p) => p.id === cloneModal.productId);
    if (!chosen) return onError('This product is not currently available. Refresh the catalogue.');
    if (sending.current) return;
    sending.current = true;
    setCloneSubmitting(true);
    try {
      const res = await apiFetch<{ application: ApplicationRow }>('/credit/applications', {
        method: 'POST',
        body: JSON.stringify({
          productFamily: chosen.family,
          productId: chosen.id,
          structure: cloneModal.structure,
          requestedAmountKes: cloneModal.amountKes,
          tenorDays: cloneModal.tenorDays,
          tenorMonths: cloneModal.tenorMonths,
          repaymentDay: cloneModal.repaymentDay,
          purpose: cloneModal.purpose.trim(),
          monthlyRevenueKes: cloneModal.monthlyRevenueKes,
          monthlyExpenseKes: cloneModal.monthlyExpenseKes,
          collateralSummary: cloneModal.collateralSummary.trim() || undefined,
        }),
      });
      onNotify(`Cloned ${cloneModal.sourceAppNo} and submitted ${res.application.application_no}.`);
      setCloneModal(null);
      await onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Failed to submit cloned application');
    } finally {
      sending.current = false;
      setCloneSubmitting(false);
    }
  };

  const exportAppsCsv = () => {
    if (filteredApps.length === 0) return;
    const headers = [
      'Application No',
      'Product Family',
      'Structure',
      'Status',
      'Requested KES',
      'Tenor Days',
      'Monthly Revenue KES',
      'Monthly Expense KES',
      'Affordability',
      'Risk Grade',
      'Created At',
      'Purpose',
    ];
    const rows = filteredApps.map((a) => [
      a.application_no,
      a.product_family,
      a.structure,
      isWithdrawnApp(a) ? 'WITHDRAWN' : a.status,
      (Number(a.requested_amount_cents || 0) / 100).toFixed(2),
      tenorLabel(a.tenor_days, a.tenor_months),
      (Number(a.monthly_revenue_cents || 0) / 100).toFixed(2),
      (Number(a.monthly_expense_cents || 0) / 100).toFixed(2),
      a.affordability_status || 'Pending',
      a.risk_grade || 'Pending',
      a.created_at.slice(0, 10),
      `"${(a.purpose || '').replace(/"/g, '""')}"`,
    ]);
    const csv = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ritch_client_applications_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const isCatalogueView = activeNav === 'client:products';
  const isApplyView = activeNav === 'client:apply';
  if(!user.smeId&&(isCatalogueView||isApplyView))return <IndividualProduct products={products.filter(p=>p.family==='INDIVIDUAL_LOAN'&&p.status==='ACTIVE')} reload={onReload} />;
  if ((isCatalogueView || isApplyView) && !clientProducts.length) return (
    <section className="space-y-3 rounded-2xl bg-white p-5 text-sm">
      <h2 className="font-bold">No active financing products</h2>
      <p>Rates and applications will appear when a product is published. Existing applications remain available under Applications.</p>
      <button type="button" onClick={onReload} className="rounded-xl border px-4 py-3">Refresh catalogue</button>
    </section>
  );
  if (isApplyView && !applyProduct) return (
    <section className="space-y-3 rounded-2xl bg-white p-5 text-sm">
      <p>The selected product is unavailable. Select an active product to review its terms.</p>
      {clientProducts.map(p=><button key={p.id} className="rounded-xl border px-4 py-3" type="button"
        onClick={()=>{setDeclaredTruth(false);setApplyForm(prev=>({...prev,productFamily:p.family as ClientApplyFormState['productFamily'],productId:p.id,structure:fitStructure(p,prev.structure)}));}}>{p.name}</button>)}
    </section>
  );

  return (
    <div className="space-y-6">
      {isCatalogueView ? (
        <>
          {/* CATALOGUE HERO WITH AI PRE-QUALIFICATION */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#051A57] via-[#162E6E] to-[#0B3093] p-6 sm:p-7 text-white shadow-xl">
            <div className="absolute -right-10 -top-12 h-56 w-56 rounded-full bg-[#7BE495]/20 blur-3xl pointer-events-none" />
            <div className="relative flex flex-col lg:flex-row lg:items-center lg:justify-between gap-5">
              <div className="space-y-2 max-w-2xl">
                <div className="inline-flex items-center gap-2 rounded-full bg-white/10 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-amber-200">
                  <Layers className="w-3.5 h-3.5" />
                  MKASH Product Catalogue &bull; Smart Deal Desk
                </div>
                <h2 className="text-2xl sm:text-3xl font-bold tracking-tight">
                  Match the Right Credit Facility to Your Cashflow
                </h2>
                <p className="text-sm text-blue-100/90 leading-relaxed">
                  Filter by your business goal, preview itemized amortization and daily Paybill split instalments with an
                  interactive SVG cost ring, and launch fast-track financing calibrated to your AI Credit Score.
                </p>
              </div>
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 shrink-0">
                <div className="rounded-2xl bg-white/10 border border-white/15 px-4 py-3">
                  <p className="text-[11px] uppercase tracking-wider text-blue-200 font-semibold flex items-center gap-1.5">
                    <Bot className="w-3.5 h-3.5 text-amber-300" />
                    AI Pre-Qualified Limit
                  </p>
                  {aiRun && aiLimitKes > 0 ? (
                    <div className="mt-1">
                      <p className="text-xl font-bold font-mono text-white">{formatKes(aiRun.qualifying_limit_cents)}</p>
                      <p className="text-[11px] text-emerald-300 font-medium">
                        {aiRun.assessment_no} &bull; Grade {aiRun.risk_grade} &bull; {docReadinessCount}/4 Pillars
                      </p>
                    </div>
                  ) : (
                    <div className="mt-1">
                      <p className="text-sm font-semibold text-amber-200">Not Yet Scored ({docReadinessCount}/4 Docs)</p>
                      <p className="mt-1 text-[11px] text-blue-200">
                        Upload docs in AI Credit Scoring anytime for pre-qualification.
                      </p>
                    </div>
                  )}
                </div>
                <div className="flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      startApplicationWith({
                        product: simProduct,
                        structure: simStructure,
                        amountKes: simAmountKes,
                        tenor: simTenor,
                      })
                    }
                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#17803A] hover:bg-[#126430] px-4 py-2.5 text-xs font-bold text-white shadow-sm"
                  >
                    Quick Apply Now <ArrowRight className="w-4 h-4" />
                  </button>
                  <div className="rounded-xl bg-white/10 border border-white/20 px-4 py-2 text-center text-xs font-semibold text-white">
                    {apps.length} Application{apps.length === 1 ? '' : 's'} on Record
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* SMART USE-CASE MATCHMAKER PILLS */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-bold text-[#162E6E] mr-1">What are you financing?</span>
              <button
                type="button"
                onClick={() => selectUseCaseGoal('ALL')}
                className={`rounded-full px-3 py-1.5 font-semibold transition-colors ${
                  selectedUseCase === 'ALL'
                    ? 'bg-[#162E6E] text-white'
                    : 'bg-[#F7F9FE] text-[#4A5878] hover:bg-blue-50'
                }`}
              >
                Show All
              </button>
              {USE_CASE_MATCHES.map((u) => (
                <button
                  key={u.id}
                  type="button"
                  onClick={() => selectUseCaseGoal(u.id)}
                  className={`rounded-full px-3 py-1.5 font-semibold transition-colors ${
                    selectedUseCase === u.id
                      ? 'bg-[#17803A] text-white'
                      : 'bg-[#F7F9FE] text-[#4A5878] hover:bg-emerald-50'
                  }`}
                >
                  {u.label}
                </button>
              ))}
            </div>
            <span className="text-[11px] font-medium text-[#4A5878]">
              {docReadinessCount === 4
                ? '4/4 AI Docs Ready — Eligible for Fast-Track Underwriting'
                : `${docReadinessCount}/4 Core Docs Uploaded`}
            </span>
          </div>

          {/* UPGRADED PRODUCT SHOWCASE CARDS WITH BEST MATCH & DOC READINESS */}
          <div className="grid gap-5 lg:grid-cols-2">
            {clientProducts.map((p) => {
              const isInfra = p.family === 'DIGITAL_INFRASTRUCTURE';
              const isPreQual = aiLimitKes > 0;
              const isBestMatch = recommendedFamily === p.family;
              const rules = parseRulesJson(p.rules_json);

              return (
                <div
                  key={p.id}
                  className={`flex flex-col justify-between rounded-2xl border bg-white shadow-sm transition-all overflow-hidden ${
                    isBestMatch
                      ? 'border-[#17803A] ring-2 ring-[#17803A]/20 shadow-md'
                      : 'border-[#DCE4F2] hover:shadow-md'
                  }`}
                >
                  <div>
                    <div
                      className={`h-2 w-full ${
                        isInfra
                          ? 'bg-gradient-to-r from-[#126430] to-emerald-500'
                          : 'bg-gradient-to-r from-[#162E6E] to-[#0149C5]'
                      }`}
                    />
                    <div className="p-6 space-y-4">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="flex items-center gap-2.5">
                          <div
                            className={`flex h-10 w-10 items-center justify-center rounded-xl ${
                              isInfra ? 'bg-[#17803A]/10 text-[#126430]' : 'bg-[#162E6E]/10 text-[#162E6E]'
                            }`}
                          >
                            {isInfra ? <Server className="w-5 h-5" /> : <Wallet className="w-5 h-5" />}
                          </div>
                          <div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge tone="purple">{p.code}</Badge>
                              <Badge tone="teal">{p.structure.replace(/_/g, ' ')}</Badge>
                              {isBestMatch && <Badge tone="orange">Best Match</Badge>}
                            </div>
                            <h3 className="mt-1 text-base font-bold text-[#0F1B3D]">{p.name}</h3>
                          </div>
                        </div>
                        <div className="flex flex-col items-end gap-1">
                          {isPreQual ? (
                            <Badge tone="green">Pre-Qualified ({formatKes(aiLimitKes * 100)})</Badge>
                          ) : (
                            <Badge tone="slate">{p.status}</Badge>
                          )}
                          <Badge tone={docReadinessCount === 4 ? 'teal' : 'gold'}>
                            {docReadinessCount === 4 ? '4/4 Docs Fast-Track' : `${docReadinessCount}/4 Docs Ready`}
                          </Badge>
                        </div>
                      </div>

                      <p className="text-xs text-[#4A5878] leading-relaxed">
                        {isInfra
                          ? 'Built for ISPs, fibre operators, towers & digital equipment capex. Uses recurring subscriber MRR/ARR sizing caps with flexible 60–360 day repayment.'
                          : 'Revolving float or term expansion capital for stock, inventory, and supplier settlement backed by M-Pesa / Bank cashflow conduct and Paybill auto-split.'}
                      </p>

                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
                        <div className="rounded-xl bg-[#F7F9FE] border border-[#DCE4F2]/70 p-3">
                          <p className="text-[11px] text-[#4A5878]">Interest Rate</p>
                          <p className="mt-0.5 font-mono font-bold text-[#162E6E]">
                            {(p.interest_rate_bps / 100).toFixed(2)}% / mo
                          </p>
                        </div>
                        <div className="rounded-xl bg-[#F7F9FE] border border-[#DCE4F2]/70 p-3">
                          <p className="text-[11px] text-[#4A5878]">Processing Fee</p>
                          <p className="mt-0.5 font-mono font-bold text-[#0F1B3D]">
                            {(p.fee_bps / 100).toFixed(2)}%
                          </p>
                        </div>
                        <div className="rounded-xl bg-[#F7F9FE] border border-[#DCE4F2]/70 p-3">
                          <p className="text-[11px] text-[#4A5878]">Access / Maint.</p>
                          <p className="mt-0.5 font-mono font-bold text-emerald-700">
                            {p.access_fee_bps === 0 && p.maintenance_fee_bps === 0
                              ? '0.00% (Waived)'
                              : `${((p.access_fee_bps + p.maintenance_fee_bps) / 100).toFixed(2)}%`}
                          </p>
                        </div>
                        <div className="rounded-xl bg-[#F7F9FE] border border-[#DCE4F2]/70 p-3">
                          <p className="text-[11px] text-[#4A5878]">Loan amount</p>
                          <p className="mt-0.5 font-mono font-bold text-[#0F1B3D] truncate">
                            {amountRange(p)}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-2 text-[11px]">
                        <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-1 font-medium text-slate-700">
                          <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                          Audience: {p.audience}
                        </span>
                        {rules.arrCoverageCeilingPct && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2.5 py-1 font-medium text-blue-800">
                            Up to {rules.arrCoverageCeilingPct}% ARR Sizing Cap
                          </span>
                        )}
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-1 font-medium text-emerald-800">
                          <GitBranch className="w-3 h-3" />
                          Split Paybill Compatible
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="border-t border-[#DCE4F2] bg-[#F7F9FE]/70 px-6 py-3.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => {
                          pickSimProduct(p);
                          onNotify(`Loaded ${p.name} into the deal simulator.`);
                        }}
                        className="text-xs font-semibold text-[#4A5878] hover:text-[#162E6E] inline-flex items-center gap-1.5"
                      >
                        <Calculator className="w-3.5 h-3.5" />
                        Simulate
                      </button>
                      {docReadinessCount < 4 && (
                        <span className="text-[11px] font-medium text-[#17803A]">
                          {docReadinessCount}/4 Pillars Ready
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        startApplicationWith({
                          product: p,
                          structure: 'TERM',
                        })
                      }
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[#162E6E] hover:bg-[#032798] px-4 py-2 text-xs font-semibold text-white"
                    >
                      Configure &amp; Apply <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* UPGRADED INTERACTIVE DEAL SIMULATOR WITH SVG DONUT & SCHEDULE PREVIEW */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-sm space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h3 className="text-lg font-bold text-[#0F1B3D] flex items-center gap-2">
                  <Sliders className="w-5 h-5 text-[#0149C5]" />
                  Interactive Deal &amp; Daily Split Simulator
                </h3>
                <p className="text-xs text-[#4A5878] mt-0.5">
                  Visualize Principal vs. Interest vs. Fee cost, inspect monthly schedules, or print an indicative offer.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {simMetrics.withinAiLimit !== null && (
                  <Badge tone={simMetrics.withinAiLimit ? 'green' : 'gold'}>
                    {simMetrics.withinAiLimit
                      ? `Within AI Limit (${formatKes(aiLimitKes * 100)})`
                      : `Above AI Limit (${formatKes(aiLimitKes * 100)})`}
                  </Badge>
                )}
                <button
                  type="button"
                  onClick={() => setShowIndicativeModal(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] hover:bg-blue-50 px-3 py-1.5 text-xs font-semibold text-[#162E6E]"
                >
                  <Printer className="w-3.5 h-3.5" /> Indicative Term Sheet
                </button>
              </div>
            </div>

            <div className="grid gap-6 lg:grid-cols-12 items-center">
              <div className="lg:col-span-6 space-y-4 text-xs">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-semibold text-slate-600 mb-1.5">Product</label>
                    <select
                      aria-label="Product"
                      value={simProduct?.id || ''}
                      onChange={(e) => {
                        const p = clientProducts.find((x) => x.id === e.target.value);
                        if (p) pickSimProduct(p);
                      }}
                      className="w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2.5 font-medium text-[#0F1B3D]"
                    >
                      {clientProducts.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-600 mb-1.5">Facility Structure</label>
                    <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-slate-100 p-1">
                      {(['TERM', 'REVOLVING'] as const).map((st) => (
                        <button
                          key={st}
                          type="button"
                          onClick={() => setSimStructure(st)}
                          className={`rounded-lg py-1.5 font-semibold transition-colors ${
                            simStructure === st ? 'bg-white text-[#162E6E] shadow-xs' : 'text-slate-600'
                          }`}
                        >
                          {st === 'TERM' ? 'Term Loan' : 'Revolving'}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="font-semibold text-slate-600">Requested Amount (KES)</label>
                    <span className="font-mono font-bold text-sm text-[#162E6E]">
                      {formatKes(simAmountKes * 100)}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={5000}
                    max={5000000}
                    step={5000}
                    value={Math.min(5000000, simAmountKes)}
                    onChange={(e) => setSimAmountKes(Number(e.target.value))}
                    className="w-full accent-[#162E6E]"
                  />
                  <div className="mt-2 flex flex-wrap gap-2">
                    {[50000, 250000, 1000000, 2500000].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setSimAmountKes(preset)}
                        className={`rounded-lg border px-2.5 py-1 font-mono font-semibold ${
                          simAmountKes === preset
                            ? 'border-[#162E6E] bg-[#162E6E] text-white'
                            : 'border-[#DCE4F2] bg-[#F7F9FE] text-[#162E6E]'
                        }`}
                      >
                        KES {(preset / 1000).toLocaleString()}k
                      </button>
                    ))}
                    {aiLimitKes > 0 && (
                      <button
                        type="button"
                        onClick={() => setSimAmountKes(aiLimitKes)}
                        className="rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-1 font-semibold text-emerald-800"
                      >
                        Use AI Limit ({formatKes(aiLimitKes * 100)})
                      </button>
                    )}
                  </div>
                </div>

                <div>
                  <label className="block font-semibold text-slate-600 mb-1.5">Loan tenure</label>
                  <TenorField value={simTenor} onChange={setSimTenor} />
                </div>
              </div>

              <div className="lg:col-span-6 rounded-2xl border border-[#DCE4F2] bg-[#F7F9FE] p-5 space-y-4">
                {/* SVG Cost Composition Donut + Core Readouts */}
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-4 items-center">
                  <div className="sm:col-span-5 flex flex-col items-center">
                    <svg viewBox="0 0 92 92" className="w-28 h-28">
                      <circle cx="46" cy="46" r="34" fill="none" stroke="#DCE4F2" strokeWidth="10" />
                      {/* Principal arc */}
                      <circle
                        cx="46"
                        cy="46"
                        r="34"
                        fill="none"
                        stroke="#162E6E"
                        strokeWidth="10"
                        strokeDasharray={`${(simMetrics.principalPct / 100) * 213.6} 213.6`}
                        transform="rotate(-90 46 46)"
                      />
                      {/* Interest arc */}
                      <circle
                        cx="46"
                        cy="46"
                        r="34"
                        fill="none"
                        stroke="#17803A"
                        strokeWidth="10"
                        strokeDasharray={`${(simMetrics.interestPct / 100) * 213.6} 213.6`}
                        strokeDashoffset={-((simMetrics.principalPct / 100) * 213.6)}
                        transform="rotate(-90 46 46)"
                      />
                      <text x="46" y="43" textAnchor="middle" className="fill-[#162E6E] font-bold text-[10px] font-mono">
                        {simMetrics.months}m
                      </text>
                      <text x="46" y="55" textAnchor="middle" className="fill-[#4A5878] text-[8px] font-semibold">
                        {simMetrics.principalPct}% Prin.
                      </text>
                    </svg>
                    <div className="flex flex-wrap justify-center gap-2 text-[10px] text-[#4A5878]">
                      <span className="inline-flex items-center gap-1">
                        <span className="w-2 h-2 rounded-full bg-[#162E6E]" /> Principal
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <span className="w-2 h-2 rounded-full bg-[#17803A]" /> Interest &amp; maintenance ({simMetrics.interestPct}%)
                      </span>
                    </div>
                  </div>

                  <div className="sm:col-span-7 grid grid-cols-2 gap-2.5 text-xs">
                    <div className="rounded-xl bg-white p-3 border border-[#DCE4F2]">
                      <p className="text-[10px] text-[#4A5878]">Net Disbursement</p>
                      <p className="mt-0.5 font-mono font-bold text-[#0F1B3D]">
                        {formatKes(simMetrics.netDisbursementKes * 100)}
                      </p>
                    </div>
                    <div className="rounded-xl bg-white p-3 border border-[#DCE4F2]">
                      <p className="text-[10px] text-[#4A5878]">Monthly Instalment</p>
                      <p className="mt-0.5 font-mono font-bold text-[#162E6E]">
                        {formatKes(simMetrics.monthlyInstalmentKes * 100)}
                      </p>
                    </div>
                    <div className="rounded-xl bg-emerald-50 p-3 border border-emerald-200">
                      <p className="text-[10px] text-emerald-800 font-semibold">Daily Paybill Split</p>
                      <p className="mt-0.5 font-mono font-bold text-emerald-950">
                        {formatKes(simMetrics.dailySplitKes * 100)}
                      </p>
                    </div>
                    <div className="rounded-xl bg-white p-3 border border-[#DCE4F2]">
                      <p className="text-[10px] text-[#4A5878]">Total Repayable</p>
                      <p className="mt-0.5 font-mono font-bold text-[#0F1B3D]">
                        {formatKes(simMetrics.totalRepayableKes * 100)}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setShowSimSchedule((v) => !v)}
                    className="inline-flex items-center gap-1 text-xs font-bold text-[#162E6E] hover:underline"
                  >
                    {showSimSchedule ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                    {showSimSchedule ? 'Hide' : 'Preview'} {simMetrics.months}-Month Instalment Table
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      startApplicationWith({
                        product: simProduct,
                        structure: simStructure,
                        amountKes: simAmountKes,
                        tenor: simTenor,
                      })
                    }
                    className="inline-flex items-center gap-2 rounded-xl bg-[#17803A] hover:bg-[#126430] px-4 py-2.5 text-xs font-bold text-white shadow-xs"
                  >
                    Apply with These Terms <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>

            {/* EXPANDABLE MONTH-BY-MONTH SCHEDULE PREVIEW */}
            {showSimSchedule && (
              <div className="rounded-xl border border-[#DCE4F2] overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-[#F7F9FE] border-b border-[#DCE4F2] text-[#4A5878] uppercase tracking-wider">
                      <th className="py-2.5 px-4 font-semibold">Month</th>
                      <th className="py-2.5 px-4 font-semibold text-right">Principal</th>
                      <th className="py-2.5 px-4 font-semibold text-right">Interest and fees</th>
                      <th className="py-2.5 px-4 font-semibold text-right">Monthly Instalment</th>
                      <th className="py-2.5 px-4 font-semibold text-right">Ending Balance</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#DCE4F2]/70">
                    {simMetrics.schedulePreview.map((row) => (
                      <tr key={row.m} className="hover:bg-slate-50/70">
                        <td className="py-2 px-4 font-mono font-bold text-[#162E6E]">Month {row.m}</td>
                        <td className="py-2 px-4 text-right font-mono">{formatKes(row.principal * 100)}</td>
                        <td className="py-2 px-4 text-right font-mono text-[#4A5878]">
                          {formatKes(row.interest * 100)}
                        </td>
                        <td className="py-2 px-4 text-right font-mono font-bold text-[#0F1B3D]">
                          {formatKes(row.total * 100)}
                        </td>
                        <td className="py-2 px-4 text-right font-mono text-slate-600">
                          {formatKes(row.endingBal * 100)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* COLLAPSIBLE COMPARISON MATRIX */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white shadow-sm overflow-hidden">
            <div
              onClick={() => setShowCompareMatrix((v) => !v)}
              className="cursor-pointer px-6 py-4 flex flex-wrap items-center justify-between gap-2 hover:bg-[#F7F9FE]/60"
            >
              <div className="flex items-center gap-2">
                {showCompareMatrix ? (
                  <ChevronDown className="w-4 h-4 text-[#162E6E]" />
                ) : (
                  <ChevronRight className="w-4 h-4 text-[#162E6E]" />
                )}
                <h3 className="text-sm font-bold text-[#0F1B3D]">Side-by-Side Product Comparison Matrix</h3>
              </div>
              <span className="text-xs text-[#4A5878]">
                {showCompareMatrix ? 'Click to collapse' : 'Expand to compare rates, amounts & Paybill split rules'}
              </span>
            </div>

            {showCompareMatrix && (
              <div className="border-t border-[#DCE4F2]">
                {smePayrollProducts.length > 0 && (
                  <div className="px-6 py-2.5 bg-[#F7F9FE] border-b border-[#DCE4F2] flex justify-end">
                    <button
                      type="button"
                      onClick={() => setShowSmeProducts((v) => !v)}
                      className="text-xs font-semibold text-[#162E6E] hover:underline"
                    >
                      {showSmeProducts ? 'Hide' : 'Include'} Employer Payroll Products ({smePayrollProducts.length})
                    </button>
                  </div>
                )}
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-[#F7F9FE] border-b border-[#DCE4F2] text-[#4A5878] uppercase tracking-wider">
                        <th className="py-3 px-4 font-semibold">Product</th>
                        <th className="py-3 px-4 font-semibold">Structure</th>
                        <th className="py-3 px-4 font-semibold">Loan amount</th>
                        <th className="py-3 px-4 font-semibold">Monthly Rate</th>
                        <th className="py-3 px-4 font-semibold">Upfront Fee</th>
                        <th className="py-3 px-4 font-semibold">Split Paybill</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#DCE4F2]/70">
                      {[...clientProducts, ...(showSmeProducts ? smePayrollProducts : [])].map((p) => (
                        <tr key={p.id} className="hover:bg-slate-50/70">
                          <td className="py-3 px-4 font-semibold text-[#0F1B3D]">
                            {p.name}
                            <span className="block text-[11px] font-normal text-[#4A5878]">{p.code}</span>
                          </td>
                          <td className="py-3 px-4">
                            <Badge tone="teal">{p.structure.replace(/_/g, ' ')}</Badge>
                          </td>
                          <td className="py-3 px-4 font-mono">
                            {amountRange(p)}
                          </td>
                          <td className="py-3 px-4 font-mono font-semibold text-[#162E6E]">
                            {(p.interest_rate_bps / 100).toFixed(2)}% / mo
                          </td>
                          <td className="py-3 px-4 font-mono">{(p.fee_bps / 100).toFixed(2)}%</td>
                          <td className="py-3 px-4">
                            {['WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE'].includes(p.family) ? (
                              <Badge tone="green">Supported</Badge>
                            ) : (
                              <Badge tone="slate">Payroll Roster Only</Badge>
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
        </>
      ) : isApplyView ? (
        <>
          {/* APPLY NOW — 3-STEP WIZARD HERO WITH DRAFT AUTO-SAVE */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#254F2E] via-[#126430] to-[#126430] p-6 sm:p-7 text-white shadow-xl">
            <div className="relative flex flex-col lg:flex-row lg:items-center lg:justify-between gap-5">
              <div className="space-y-2 max-w-2xl">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-2 rounded-full bg-white/15 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-emerald-50">
                    <Sparkles className="w-3.5 h-3.5" />
                    3-Step Guided Wizard &bull; Real-Time Approval Readiness
                  </span>
                  {draftSavedAt && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-400/20 border border-emerald-200/30 px-2.5 py-1 text-[11px] font-semibold text-emerald-100">
                      Draft Auto-Saved {draftSavedAt}
                    </span>
                  )}
                </div>
                <h2 className="text-2xl sm:text-3xl font-bold tracking-tight">
                  Apply for Business Credit
                </h2>
                <p className="text-sm text-emerald-50/90">
                  Progress saves automatically as you complete product terms, cashflow metrics, and final review.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {[
                  { step: 1 as const, label: '1. Terms' },
                  { step: 2 as const, label: '2. Cashflow' },
                  { step: 3 as const, label: '3. Submit' },
                ].map((item) => (
                  <button
                    key={item.step}
                    type="button"
                    onClick={() => setWizardStep(item.step)}
                    className={`rounded-xl px-3.5 py-2 text-xs font-bold transition-all ${
                      wizardStep === item.step
                        ? 'bg-white text-[#17803A] shadow-sm'
                        : wizardStep > item.step
                        ? 'bg-emerald-400/25 text-white border border-emerald-200/40'
                        : 'bg-white/10 text-emerald-100 hover:bg-white/20'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={handleResetDraft}
                  className="inline-flex items-center gap-1 rounded-xl border border-white/25 bg-white/10 hover:bg-white/20 px-3 py-2 text-xs font-semibold text-white"
                  title="Reset Application Draft"
                >
                  <RotateCcw className="w-3.5 h-3.5" /> Reset
                </button>
              </div>
            </div>
          </div>

          {submittedApp && (
            <div className="rounded-2xl border-2 border-emerald-300 bg-emerald-50 p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 text-xs shadow-sm">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-bold text-emerald-950">
                    Application {submittedApp.application_no} Submitted Successfully
                  </p>
                  <p className="text-emerald-800 mt-0.5">
                    {submittedApp.product_family.replace(/_/g, ' ')} • Requested{' '}
                    <strong>{formatKes(submittedApp.requested_amount_cents)}</strong> ({tenorLabel(submittedApp.tenor_days, submittedApp.tenor_months)}) • Status:{' '}
                    <strong>{submittedApp.status}</strong>. Track progress anytime under Products, in the Applications tab.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSubmittedApp(null);
                  handleResetDraft();
                }}
                className="rounded-xl bg-emerald-700 hover:bg-emerald-800 px-4 py-2 font-bold text-white shrink-0"
              >
                Start Another Application
              </button>
            </div>
          )}

          {storedDraftAvailable && (
            <div className="rounded-2xl border border-blue-200 bg-blue-50/70 p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
              <span className="text-[#162E6E] font-medium">
                Previous draft found ({formatKes(storedDraftAvailable.requestedAmountKes * 100)} —{' '}
                {storedDraftAvailable.productFamily.replace(/_/g, ' ')}).
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setApplyForm(storedDraftAvailable);
                    setIncludeMrr((storedDraftAvailable.mrrKes || 0) > 0);
                    setStoredDraftAvailable(null);
                    onNotify('Restored saved application draft.');
                  }}
                  className="rounded-lg bg-[#162E6E] px-3 py-1.5 font-bold text-white"
                >
                  Restore Saved Draft
                </button>
                <button
                  type="button"
                  onClick={() => { localStorage.removeItem(draftStorageKey); setStoredDraftAvailable(null); }}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-semibold text-slate-700"
                >
                  Keep Current
                </button>
              </div>
            </div>
          )}

          {aiRun && (
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="flex items-center gap-3">
                <Bot className="w-5 h-5 text-emerald-700 shrink-0" />
                <div className="text-xs">
                  <p className="font-bold text-emerald-950">
                    Latest AI Assessment ({aiRun.assessment_no}): Pre-Qualified for{' '}
                    {formatKes(aiRun.qualifying_limit_cents)} over {aiRun.recommended_tenor_days} days
                  </p>
                  <p className="text-emerald-800">
                    Grade {aiRun.risk_grade} &bull; Confidence {aiRun.data_confidence}% &bull; Est. Daily Split{' '}
                    {formatKes(aiRun.estimated_daily_split_cents)}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleApplyFromAiSuggestion}
                className="rounded-xl bg-emerald-700 hover:bg-emerald-800 px-3.5 py-2 text-xs font-semibold text-white shrink-0"
              >
                Apply recommended limit and tenor
              </button>
            </div>
          )}

          <div className="grid gap-6 lg:grid-cols-12 items-start">
            <form
              onSubmit={handleSubmitWizard}
              className="lg:col-span-8 rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-sm space-y-5 text-xs"
            >
              {wizardStep === 1 && (
                <div className="space-y-5">
                  <div>
                    <h3 className="text-base font-bold text-[#0F1B3D]">Step 1 — Product Family &amp; Facility Terms</h3>
                    <p className="text-xs text-[#4A5878] mt-0.5">Select the credit line tailored to your objective.</p>
                  </div>

                  <div className="grid sm:grid-cols-2 gap-3">
                    {clientProducts.map((p) => {
                      const active = applyProduct?.id === p.id;
                      const Icon = p.family === 'DIGITAL_INFRASTRUCTURE' ? Server : Wallet;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => setApplyForm((prev) => ({ ...prev, productFamily: p.family as ClientApplyFormState['productFamily'], productId: p.id, structure: fitStructure(p, prev.structure) }))}
                          className={`text-left rounded-2xl border p-4 transition-all ${
                            active
                              ? 'border-[#17803A] bg-[#17803A]/5 ring-2 ring-[#17803A]/20'
                              : 'border-[#DCE4F2] hover:border-[#17803A]/40'
                          }`}
                        >
                          <div className="flex items-center justify-between">
                            <Icon className={`w-5 h-5 ${active ? 'text-[#17803A]' : 'text-slate-400'}`} />
                            {active && <Badge tone="teal">Selected</Badge>}
                          </div>
                          <p className="mt-2 font-bold text-sm text-[#0F1B3D]">{p.name}</p>
                          <p className="mt-0.5 text-[11px] text-[#4A5878]">{(p.interest_rate_bps / 100).toFixed(2)}% a month &bull; {amountRange(p)}</p>
                        </button>
                      );
                    })}
                  </div>

                  <div className="grid sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1.5">Facility Structure</label>
                      <div className="grid grid-cols-2 gap-2 rounded-xl bg-slate-100 p-1">
                        {structuresOf(applyProduct).map((st) => (
                          <button
                            key={st}
                            type="button"
                            onClick={() => setApplyForm((prev) => ({ ...prev, structure: st }))}
                            className={`rounded-lg py-2 font-semibold transition-colors ${
                              applyForm.structure === st ? 'bg-white text-[#162E6E] shadow-xs' : 'text-slate-600'
                            }`}
                          >
                            {st === 'TERM' ? 'Term Loan' : 'Revolving Credit'}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1.5">Requested Amount (KES)</label>
                      <NumberField
                        type="number"
                        min={0.01}
                        step={0.01}
                        value={applyForm.requestedAmountKes}
                        onChange={(e) =>
                          setApplyForm((prev) => ({ ...prev, requestedAmountKes: Number(e.target.value) }))
                        }
                        className="w-full rounded-xl border border-[#DCE4F2] px-3.5 py-2.5 font-mono font-bold text-[#0F1B3D]"
                      />
                    </div>
                  </div>

                  <div>
                    <input
                      type="range"
                      aria-label="Requested amount slider"
                      min={0}
                      max={Math.min(5000000, applyMetrics.maxKes)}
                      step={5000}
                      value={Math.min(5000000, applyForm.requestedAmountKes)}
                      onChange={(e) =>
                        setApplyForm((prev) => ({ ...prev, requestedAmountKes: Number(e.target.value) }))
                      }
                      className="w-full accent-[#17803A]"
                    />
                    <div className="mt-2 flex flex-wrap gap-2">
                      {[50000, 250000, 1000000, 2000000].map((amt) => (
                        <button
                          key={amt}
                          type="button"
                          onClick={() => setApplyForm((prev) => ({ ...prev, requestedAmountKes: amt }))}
                          className="rounded-lg border border-[#DCE4F2] bg-[#F7F9FE] hover:bg-blue-50 px-2.5 py-1 font-mono font-semibold text-[#162E6E]"
                        >
                          KES {(amt / 1000).toLocaleString()}k
                        </button>
                      ))}
                      {aiLimitKes > 0 && (
                        <button
                          type="button"
                          onClick={() => setApplyForm((prev) => ({ ...prev, requestedAmountKes: aiLimitKes }))}
                          className="rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-1 font-semibold text-emerald-800"
                        >
                          Match AI Limit ({formatKes(aiLimitKes * 100)})
                        </button>
                      )}
                    </div>
                    {applyMetrics.outOfRange && (
                      <p className="mt-2 text-[11px] font-semibold text-amber-700">
                        Enter an amount above zero, up to {formatKes(applyMetrics.maxKes * 100)}.
                      </p>
                    )}
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-600 mb-1.5">Loan tenure</label>
                    <TenorField instalments={applyForm.structure === 'TERM'} value={applyForm} onChange={(next) => setApplyForm((prev) => ({ ...prev, ...next }))} />
                  </div>

                  <div className="flex justify-end pt-2 border-t border-slate-100">
                    <button
                      type="button"
                      onClick={() => setWizardStep(2)}
                      className="inline-flex items-center gap-2 rounded-xl bg-[#162E6E] hover:bg-[#032798] px-5 py-2.5 font-semibold text-white"
                    >
                      Continue to Cashflow &amp; Collateral <ArrowRight className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              )}

              {wizardStep === 2 && (
                <div className="space-y-5">
                  <div>
                    <h3 className="text-base font-bold text-[#0F1B3D]">
                      Step 2 — Business Cashflow, Purpose &amp; Security
                    </h3>
                    <p className="text-xs text-[#4A5878] mt-0.5">
                      Used to validate pro-forma DSCR and automated Split-Paybill sizing.
                    </p>
                  </div>

                  <div className="grid sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1.5">Monthly Revenue (KES)</label>
                      <NumberField
                        type="number"
                        min={0}
                        value={applyForm.monthlyRevenueKes}
                        onChange={(e) =>
                          setApplyForm((prev) => ({ ...prev, monthlyRevenueKes: Number(e.target.value) }))
                        }
                        className="w-full rounded-xl border border-[#DCE4F2] px-3.5 py-2.5 font-mono"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1.5">Monthly Expenses (KES)</label>
                      <NumberField
                        type="number"
                        min={0}
                        value={applyForm.monthlyExpenseKes}
                        onChange={(e) =>
                          setApplyForm((prev) => ({ ...prev, monthlyExpenseKes: Number(e.target.value) }))
                        }
                        className="w-full rounded-xl border border-[#DCE4F2] px-3.5 py-2.5 font-mono"
                      />
                    </div>
                  </div>

                  <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-3">
                    <label className="inline-flex items-center gap-2 font-semibold text-[#0F1B3D] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={includeMrr}
                        onChange={(e) => setIncludeMrr(e.target.checked)}
                        className="rounded border-slate-300 text-[#17803A]"
                      />
                      My business has recurring subscriber / contract revenue (MRR / ARR)
                    </label>
                    {includeMrr && (
                      <div className="grid sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                            Monthly Recurring Revenue (MRR KES)
                          </label>
                          <NumberField
                            type="number"
                            min={0}
                            value={applyForm.mrrKes}
                            onChange={(e) => setApplyForm((prev) => ({ ...prev, mrrKes: Number(e.target.value) }))}
                            className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 font-mono"
                          />
                        </div>
                        <div className="flex items-end">
                          <div className="w-full rounded-xl bg-white border border-slate-200 px-3 py-2">
                            <span className="text-[10px] text-slate-400 block">70% ARR Policy Cap</span>
                            <span className="font-mono font-bold text-[#162E6E]">
                              {formatKes(Math.round(applyForm.mrrKes * 12 * 0.7) * 100)}
                            </span>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-600 mb-1.5">Financing Purpose</label>
                    <div className="flex flex-wrap gap-1.5 mb-2">
                      {PURPOSE_TEMPLATES.map((tpl) => (
                        <button
                          key={tpl}
                          type="button"
                          onClick={() => setApplyForm((prev) => ({ ...prev, purpose: tpl }))}
                          className="rounded-full border border-[#DCE4F2] bg-[#F7F9FE] hover:bg-blue-50 px-2.5 py-1 text-[11px] font-medium text-[#162E6E]"
                        >
                          + {tpl}
                        </button>
                      ))}
                    </div>
                    <textarea
                      rows={3}
                      required
                      value={applyForm.purpose}
                      onChange={(e) => setApplyForm((prev) => ({ ...prev, purpose: e.target.value }))}
                      placeholder="Describe how the funds will grow revenue or fulfil contracts..."
                      className="w-full rounded-xl border border-[#DCE4F2] p-3"
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-600 mb-1.5">
                      Collateral / Security Summary (Optional)
                    </label>
                    <input
                      type="text"
                      value={applyForm.collateralSummary}
                      onChange={(e) => setApplyForm((prev) => ({ ...prev, collateralSummary: e.target.value }))}
                      placeholder="e.g. Paybill receivables assignment, network hardware, or stock chattel"
                      className="w-full rounded-xl border border-[#DCE4F2] px-3.5 py-2.5"
                    />
                  </div>

                  <label className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50/50 p-3 text-emerald-950 font-medium cursor-pointer">
                    <input
                      type="checkbox"
                      checked={preferSplitRepay}
                      onChange={(e) => setPreferSplitRepay(e.target.checked)}
                      className="rounded border-emerald-300 text-emerald-700"
                    />
                    Opt-in for Automated Daily Paybill Split Repayment ({formatKes(applyMetrics.dailySplitKes * 100)}/day)
                  </label>

                  <div className="flex items-center justify-between pt-2 border-t border-slate-100">
                    <button
                      type="button"
                      onClick={() => setWizardStep(1)}
                      className="rounded-xl border border-slate-300 px-4 py-2 font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      &larr; Back to Terms
                    </button>
                    <button
                      type="button"
                      onClick={() => setWizardStep(3)}
                      className="inline-flex items-center gap-2 rounded-xl bg-[#162E6E] hover:bg-[#032798] px-5 py-2.5 font-semibold text-white"
                    >
                      Review &amp; Confirm <ArrowRight className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              )}

              {wizardStep === 3 && (
                <div className="space-y-5">
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-base font-bold text-[#0F1B3D]">Step 3 — Term-Sheet Review &amp; Submit</h3>
                      <p className="text-xs text-[#4A5878] mt-0.5">Verify terms and first 3 scheduled instalments.</p>
                    </div>
                    <Badge tone="teal">KYC {kyc.profile?.kyc_status || 'Unverified'}</Badge>
                  </div>

                  <div className="rounded-2xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 grid sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <span className="text-[#4A5878]">Product &amp; Structure</span>
                      <p className="font-bold text-[#0F1B3D] mt-0.5">
                        {applyForm.productFamily.replace(/_/g, ' ')} ({applyForm.structure})
                      </p>
                    </div>
                    <div>
                      <span className="text-[#4A5878]">Requested Principal</span>
                      <p className="font-mono font-bold text-[#162E6E] mt-0.5">
                        {formatKes(applyForm.requestedAmountKes * 100)} ({tenorLabel(applyForm.tenorDays, applyForm.tenorMonths)})
                      </p>
                    </div>
                    <div>
                      <span className="text-[#4A5878]">Declared Monthly Cashflow</span>
                      <p className="font-mono font-semibold text-[#0F1B3D] mt-0.5">
                        Rev {formatKes(applyForm.monthlyRevenueKes * 100)} / Exp {formatKes(applyForm.monthlyExpenseKes * 100)}
                      </p>
                    </div>
                    <div>
                      <span className="text-[#4A5878]">Est. DSCR &amp; Paybill Split</span>
                      <p className="font-mono font-semibold text-emerald-800 mt-0.5">
                        {applyMetrics.dscr.toFixed(2)}x &bull; {formatKes(applyMetrics.dailySplitKes * 100)} / day
                      </p>
                    </div>
                    <div className="sm:col-span-2">
                      <span className="text-[#4A5878]">Purpose &amp; Security</span>
                      <p className="font-medium text-[#0F1B3D] mt-0.5">
                        {applyForm.purpose}
                        {applyForm.collateralSummary ? ` — Security: ${applyForm.collateralSummary}` : ''}
                      </p>
                    </div>
                  </div>

                  {/* Step 3 Repayment Snapshot */}
                  <div className="rounded-xl border border-[#DCE4F2] overflow-hidden">
                    <div className="bg-slate-50 px-4 py-2 font-bold text-[#162E6E] border-b border-[#DCE4F2]">
                      First 3 Projected Monthly Instalments
                    </div>
                    <div className="divide-y divide-slate-100">
                      {applyMetrics.previewInstalments.map((inst) => (
                        <div key={inst.m} className="px-4 py-2 flex justify-between font-mono text-[11px]">
                          <span className="font-bold text-[#162E6E]">Month {inst.m}</span>
                          <span className="text-[#4A5878]">
                            Principal {formatKes(inst.principal * 100)} + interest and fees {formatKes(inst.interest * 100)}
                          </span>
                          <span className="font-bold text-[#0F1B3D]">{formatKes(inst.total * 100)}</span>
                        </div>
                      ))}
                    </div>
                  </div>

                  <label className="flex items-start gap-2.5 rounded-xl border border-slate-200 p-3.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={declaredTruth}
                      onChange={(e) => setDeclaredTruth(e.target.checked)}
                      className="mt-0.5 rounded border-slate-300 text-[#17803A]"
                    />
                    <span className="text-slate-600 leading-relaxed">
                      I confirm that the financial disclosures above reflect true business operations for{' '}
                      <strong>{kyc?.profile?.full_name || user.fullName}</strong> and authorize MKASH underwriting verification.
                    </span>
                  </label>

                  <div className="flex items-center justify-between pt-2 border-t border-slate-100">
                    <button
                      type="button"
                      onClick={() => setWizardStep(2)}
                      className="rounded-xl border border-slate-300 px-4 py-2 font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      &larr; Edit Cashflow
                    </button>
                    <button
                      type="submit"
                      disabled={readOnly || submitting || !declaredTruth} title={readOnly ? 'Only the account owner, a client admin or the Finance Manager can apply for credit.' : undefined}
                      className="inline-flex items-center gap-2 rounded-xl bg-[#17803A] hover:bg-[#126430] px-6 py-2.5 font-bold text-white shadow-sm disabled:opacity-50"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      {submitting ? 'Submitting...' : 'Submit Financing Application'}
                    </button>
                  </div>
                </div>
              )}
            </form>

            {/* STICKY LIVE TERM SHEET + 5-POINT APPROVAL READINESS METER */}
            <div className="lg:col-span-4 rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-sm space-y-4 lg:sticky lg:top-4 text-xs">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold text-[#162E6E] flex items-center gap-2">
                  <TrendingUp className="w-4 h-4 text-[#17803A]" />
                  Live Term Sheet &amp; Readiness
                </h3>
                <Badge tone={applyMetrics.dscr >= 1.25 ? 'green' : applyMetrics.dscr >= 1.0 ? 'gold' : 'red'}>
                  DSCR {applyMetrics.dscr.toFixed(2)}x
                </Badge>
              </div>

              <div className="space-y-2 divide-y divide-slate-100">
                <div className="flex justify-between pt-1">
                  <span className="text-[#4A5878]">Requested Principal</span>
                  <span className="font-mono font-bold text-[#0F1B3D]">
                    {formatKes(applyForm.requestedAmountKes * 100)}
                  </span>
                </div>
                <div className="flex justify-between pt-2">
                  <span className="text-[#4A5878]">Interest a month</span>
                  <span className="font-mono font-semibold">{applyMetrics.ratePct}%</span>
                </div>
                <div className="flex justify-between gap-3 pt-2">
                  <span className="text-[#4A5878]">Processing and access fees ({applyMetrics.feePct}%), off the payout</span>
                  <span className="font-mono font-semibold">{formatKes(applyMetrics.feeKes * 100)}</span>
                </div>
                {applyMetrics.maintenancePct > 0 && <div className="flex justify-between gap-3 pt-2">
                  <span className="text-[#4A5878]">Maintenance fee, once, in the instalments</span>
                  <span className="font-mono font-semibold">{applyMetrics.maintenancePct}%</span>
                </div>}
                <div className="flex justify-between pt-2">
                  <span className="text-[#4A5878]">You receive</span>
                  <span className="font-mono font-bold text-[#0F1B3D]">{formatKes(applyMetrics.netKes * 100)}</span>
                </div>
                <div className="flex justify-between pt-2">
                  <span className="text-[#4A5878]">Est. Monthly Instalment</span>
                  <span className="font-mono font-bold text-[#162E6E]">
                    {formatKes(applyMetrics.monthlyInstalmentKes * 100)}
                  </span>
                </div>
                <div className="flex justify-between pt-2">
                  <span className="text-[#4A5878]">Daily Split Paybill Slice</span>
                  <span className="font-mono font-bold text-[#17803A]">
                    {formatKes(applyMetrics.dailySplitKes * 100)} / day
                  </span>
                </div>
                <div className="flex justify-between pt-2">
                  <span className="text-[#4A5878]">Net Monthly Surplus</span>
                  <span
                    className={`font-mono font-bold ${
                      applyMetrics.netSurplusKes > 0 ? 'text-emerald-700' : 'text-rose-700'
                    }`}
                  >
                    {formatKes(applyMetrics.netSurplusKes * 100)}
                  </span>
                </div>
              </div>

              {/* 5-Point Approval Readiness Score */}
              <div className="rounded-xl bg-[#F7F9FE] border border-[#DCE4F2] p-3.5 space-y-2.5">
                <div className="flex justify-between font-bold text-[#162E6E]">
                  <span>Approval Readiness Score</span>
                  <span className="font-mono">{applyMetrics.readinessPct}%</span>
                </div>
                <div className="h-2 w-full rounded-full bg-slate-200 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all ${
                      applyMetrics.readinessPct >= 80
                        ? 'bg-emerald-500'
                        : applyMetrics.readinessPct >= 60
                        ? 'bg-[#17803A]'
                        : 'bg-amber-500'
                    }`}
                    style={{ width: `${applyMetrics.readinessPct}%` }}
                  />
                </div>
                <div className="space-y-1">
                  {applyMetrics.readinessChecks.map((c) => (
                    <div key={c.label} className="flex items-center gap-1.5 text-[11px]">
                      <CheckCircle2
                        className={`w-3.5 h-3.5 shrink-0 ${c.ok ? 'text-emerald-600' : 'text-slate-300'}`}
                      />
                      <span className={c.ok ? 'text-[#0F1B3D] font-medium' : 'text-slate-400'}>{c.label}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </>
      ) : (
        <>
          {/* APPLICATIONS PIPELINE HERO */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#0A1C48] via-[#162E6E] to-[#092B8B] p-6 sm:p-7 text-white shadow-xl">
            <div className="relative flex flex-col lg:flex-row lg:items-center lg:justify-between gap-5">
              <div className="space-y-1.5">
                <div className="inline-flex items-center gap-2 rounded-full bg-white/10 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-blue-200">
                  <ShieldCheck className="w-3.5 h-3.5" />
                  Live Underwriting Pipeline &amp; Decision Audit
                </div>
                <h2 className="text-2xl sm:text-3xl font-bold tracking-tight">My Financing Applications</h2>
                <p className="text-sm text-blue-100/90">
                  Switch between Cards, Kanban Board, or Table view to monitor underwriting milestones and export dossiers.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3 shrink-0">
                <button
                  type="button"
                  onClick={exportAppsCsv}
                  disabled={filteredApps.length === 0}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-white/10 hover:bg-white/20 border border-white/20 px-4 py-2.5 text-xs font-semibold text-white disabled:opacity-40"
                >
                  <Download className="w-4 h-4" />
                  Export CSV
                </button>
              </div>
            </div>
          </div>

          {/* 4-CARD KPI STRIP */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <p className="text-xs font-semibold text-[#4A5878]">Total Applications</p>
              <p className="mt-1.5 text-2xl font-bold font-mono text-[#0F1B3D]">{appStats.total}</p>
            </div>
            <div className="rounded-2xl border border-blue-200 bg-blue-50/40 p-4 shadow-xs">
              <p className="text-xs font-semibold text-blue-800">In Underwriting</p>
              <p className="mt-1.5 text-2xl font-bold font-mono text-blue-950">{appStats.inReview}</p>
            </div>
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-xs">
              <p className="text-xs font-semibold text-emerald-800">Approved / Disbursed</p>
              <p className="mt-1.5 text-2xl font-bold font-mono text-emerald-950">{appStats.approvedOrFunded}</p>
            </div>
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-xs">
              <p className="text-xs font-semibold text-emerald-800">Total Requested Volume</p>
              <p className="mt-1.5 text-2xl font-bold font-mono text-emerald-950">
                {formatKes(appStats.totalRequestedCents)}
              </p>
            </div>
          </div>

          {/* SEARCH, STATUS FILTER PILLS & 3-MODE VIEW SWITCHER */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 text-xs">
            <div className="relative flex-1 max-w-md">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search by Application No., product, or purpose..."
                className="w-full rounded-xl border border-[#DCE4F2] pl-9 pr-3 py-2 focus:outline-none focus:ring-2 focus:ring-[#162E6E]"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <Filter className="w-3.5 h-3.5 text-slate-400 mr-1" />
                {(
                  [
                    { id: 'ALL', label: 'All' },
                    { id: 'IN_REVIEW', label: 'In Review' },
                    { id: 'APPROVED', label: 'Approved' },
                    { id: 'DISBURSED', label: 'Disbursed' },
                    { id: 'CLOSED', label: 'Closed' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setStatusFilter(tab.id)}
                    className={`rounded-xl px-3 py-1.5 font-semibold transition-colors ${
                      statusFilter === tab.id
                        ? 'bg-[#162E6E] text-white'
                        : 'bg-[#F7F9FE] text-[#4A5878] hover:bg-blue-50'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div className="inline-flex rounded-xl bg-slate-100 p-1">
                {[
                  { id: 'CARDS' as const, icon: LayoutGrid, label: 'Cards' },
                  { id: 'KANBAN' as const, icon: Kanban, label: 'Kanban' },
                  { id: 'TABLE' as const, icon: List, label: 'Table' },
                ].map((v) => {
                  const Icon = v.icon;
                  return (
                    <button
                      key={v.id}
                      type="button"
                      onClick={() => setAppsViewMode(v.id)}
                      className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-semibold ${
                        appsViewMode === v.id ? 'bg-white text-[#162E6E] shadow-xs' : 'text-slate-600'
                      }`}
                    >
                      <Icon className="w-3.5 h-3.5" /> {v.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {filteredApps.length === 0 ? (
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-10 text-center space-y-3">
              <FileSpreadsheet className="w-8 h-8 text-slate-300 mx-auto" />
              <p className="text-sm font-semibold text-[#0F1B3D]">No matching applications found</p>
              <p className="text-xs text-[#4A5878]">
                Adjust your filters or start a new financing application in the guided wizard.
              </p>
            </div>
          ) : appsViewMode === 'CARDS' ? (
            <div className="space-y-4">
              {filteredApps.map((app) => {
                const badge = appBadgeInfo(app);
                const stage = pipelineStageIndex(app);
                const canWithdraw = ['DRAFT', 'SUBMITTED', 'UNDERWRITING'].includes(app.status);
                const isReadyForSplit = ['APPROVED', 'DISBURSED'].includes(app.status);
                const stages = ['Submitted', 'Underwriting', 'Conditional Offer', 'Approved', 'Disbursed'];

                return (
                  <div
                    key={app.id}
                    className="rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-xs space-y-4 text-xs"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono font-bold text-sm text-[#162E6E]">{app.application_no}</span>
                          <Badge tone="purple">{app.product_family.replace(/_/g, ' ')}</Badge>
                          <Badge tone="slate">{app.structure}</Badge>
                          <Badge tone={badge.tone}>{badge.label}</Badge>
                        </div>
                        <p className="text-[#4A5878]">{app.purpose}</p>
                      </div>
                      <div className="text-left sm:text-right shrink-0">
                        <p className="font-mono font-bold text-lg text-[#0F1B3D]">
                          {formatKes(app.requested_amount_cents)}
                        </p>
                        <p className="text-[11px] text-[#4A5878]">
                          {tenorLabel(app.tenor_days, app.tenor_months)} &bull; Applied {app.created_at.slice(0, 10)}
                        </p>
                      </div>
                    </div>

                    {app.status !== 'DECLINED' ? (
                      <div className="grid grid-cols-5 gap-1.5 pt-1">
                        {stages.map((label, idx) => {
                          const stepNum = idx + 1;
                          const done = stage >= stepNum;
                          return (
                            <div key={label} className="space-y-1">
                              <div
                                className={`h-2 rounded-full ${
                                  done ? 'bg-gradient-to-r from-[#162E6E] to-[#126430]' : 'bg-slate-200'
                                }`}
                              />
                              <p className={`text-[10px] font-semibold truncate ${done ? 'text-[#162E6E]' : 'text-slate-400'}`}>
                                {label}
                              </p>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2 text-[11px] text-slate-600 flex items-center gap-2">
                        <XCircle className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                        <span>{app.decision_rationale || 'Application closed.'}</span>
                      </div>
                    )}

                    <div className="rounded-xl bg-[#F7F9FE] border border-[#DCE4F2] px-3.5 py-2 text-[11px] text-[#162E6E]">
                      <strong>Next Step:</strong> {appNextActionHint(app)}
                    </div>

                    {confirmWithdrawId === app.id && (
                      <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 flex flex-col sm:flex-row sm:items-center gap-2">
                        <input
                          type="text"
                          value={withdrawReason}
                          onChange={(e) => setWithdrawReason(e.target.value)}
                          placeholder="Optional reason for withdrawal..."
                          className="flex-1 rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs"
                        />
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={readOnly || withdrawing}
                            onClick={() => handleWithdrawApp(app.id)}
                            className="rounded-lg bg-rose-700 hover:bg-rose-800 px-3 py-1.5 font-semibold text-white"
                          >
                            {withdrawing ? 'Withdrawing...' : 'Confirm Withdraw'}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmWithdrawId(null);
                              setWithdrawReason('');
                            }}
                            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-semibold text-slate-700"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
                      <div className="flex items-center gap-3 text-[11px] text-[#4A5878]">
                        <span>Affordability: <strong>{(app.affordability_status || 'Pending').replace(/_/g, ' ')}</strong></span>
                        <span>Risk Grade: <strong>{app.risk_grade || 'Pending'}</strong></span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setSelectedApp(app)}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] hover:bg-blue-50 px-3 py-1.5 font-semibold text-[#162E6E]"
                        >
                          <Eye className="w-3.5 h-3.5" /> Inspect Details
                        </button>
                        <button
                          type="button"
                          onClick={() => handleCloneApp(app)}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE4F2] bg-white hover:bg-slate-50 px-3 py-1.5 font-semibold text-slate-700"
                        >
                          <Copy className="w-3.5 h-3.5" /> Clone
                        </button>
                        {canWithdraw && confirmWithdrawId !== app.id && (
                          <button
                            type="button"
                            onClick={() => setConfirmWithdrawId(app.id)}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 px-3 py-1.5 font-semibold text-rose-700"
                          >
                            <Clock className="w-3.5 h-3.5" /> Withdraw
                          </button>
                        )}
                        {isReadyForSplit && (
                          <Badge tone="teal">Eligible for Split Paybill</Badge>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : appsViewMode === 'KANBAN' ? (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
              {kanbanColumns.map((col) => (
                <div key={col.title} className="rounded-2xl border border-[#DCE4F2] bg-[#F7F9FE] p-3.5 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-[#162E6E]">{col.title}</span>
                    <Badge tone={col.tone}>{col.items.length}</Badge>
                  </div>
                  <div className="space-y-2.5">
                    {col.items.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-slate-300 bg-white/60 p-4 text-center text-[11px] text-slate-400">
                        Empty stage
                      </div>
                    ) : (
                      col.items.map((a) => (
                        <button
                          key={a.id}
                          type="button"
                          onClick={() => setSelectedApp(a)}
                          className="w-full text-left rounded-xl border border-[#DCE4F2] bg-white p-3 shadow-xs hover:border-[#162E6E] transition-colors space-y-1.5"
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className="font-mono font-bold text-[#162E6E]">{a.application_no}</span>
                            <Badge tone={appBadgeInfo(a).tone}>{appBadgeInfo(a).label}</Badge>
                          </div>
                          <p className="font-mono font-bold text-sm text-[#0F1B3D]">
                            {formatKes(a.requested_amount_cents)}
                          </p>
                          <p className="text-[11px] text-[#4A5878] truncate">{a.purpose}</p>
                        </button>
                      ))
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="rounded-2xl border border-[#DCE4F2] bg-white shadow-sm overflow-x-auto text-xs">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-[#F7F9FE] border-b border-[#DCE4F2] text-[#4A5878] uppercase tracking-wider">
                    <th className="py-3 px-4 font-semibold">Application No</th>
                    <th className="py-3 px-4 font-semibold">Product</th>
                    <th className="py-3 px-4 font-semibold text-right">Amount</th>
                    <th className="py-3 px-4 font-semibold text-right">Tenor</th>
                    <th className="py-3 px-4 font-semibold">Status</th>
                    <th className="py-3 px-4 font-semibold">Date</th>
                    <th className="py-3 px-4 font-semibold text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#DCE4F2]/70">
                  {filteredApps.map((a) => (
                    <tr key={a.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4 font-mono font-bold text-[#162E6E]">{a.application_no}</td>
                      <td className="py-3 px-4">
                        {a.product_family.replace(/_/g, ' ')} ({a.structure})
                      </td>
                      <td className="py-3 px-4 text-right font-mono font-bold">
                        {formatKes(a.requested_amount_cents)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono">{tenorLabel(a.tenor_days, a.tenor_months)}</td>
                      <td className="py-3 px-4">
                        <Badge tone={appBadgeInfo(a).tone}>{appBadgeInfo(a).label}</Badge>
                      </td>
                      <td className="py-3 px-4 font-mono text-[#4A5878]">{a.created_at.slice(0, 10)}</td>
                      <td className="py-3 px-4 text-right space-x-1.5">
                        <button
                          type="button"
                          onClick={() => setSelectedApp(a)}
                          className="rounded-lg border border-[#DCE4F2] px-2.5 py-1 font-semibold text-[#162E6E] hover:bg-blue-50"
                        >
                          Inspect
                        </button>
                        <button
                          type="button"
                          onClick={() => handleCloneApp(a)}
                          className="rounded-lg border border-[#DCE4F2] px-2.5 py-1 font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          Clone
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {/* INDICATIVE TERM SHEET PRINTABLE MODAL */}
      {showIndicativeModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-xl rounded-3xl bg-white border-2 border-[#162E6E]/20 p-6 sm:p-8 shadow-2xl space-y-5 text-xs">
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 pb-4">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-widest text-[#17803A]">
                  MKASH Limited &bull; Indicative Credit Term Sheet
                </p>
                <h3 className="font-display text-lg font-extrabold text-[#162E6E] mt-1">
                  {simProduct?.name || 'Loan'} ({simStructure})
                </h3>
                <p className="text-[#4A5878]">Prepared for {user.fullName}</p>
              </div>
              <button
                type="button"
                onClick={() => setShowIndicativeModal(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="rounded-2xl bg-[#F7F9FE] border border-[#DCE4F2] p-4 grid grid-cols-2 gap-3">
              <div>
                <span className="text-[#4A5878]">Facility Principal</span>
                <p className="font-mono font-bold text-base text-[#162E6E]">{formatKes(simAmountKes * 100)}</p>
              </div>
              <div>
                <span className="text-[#4A5878]">Tenor &amp; Rate</span>
                <p className="font-mono font-bold text-[#0F1B3D]">
                  {tenorLabel(simTenor.tenorDays, simTenor.tenorMonths)} &bull; {simMetrics.ratePct}% / mo
                </p>
              </div>
              <div>
                <span className="text-[#4A5878]">Net Disbursement</span>
                <p className="font-mono font-bold text-emerald-700">
                  {formatKes(simMetrics.netDisbursementKes * 100)}
                </p>
              </div>
              <div>
                <span className="text-[#4A5878]">Monthly / Daily Split</span>
                <p className="font-mono font-bold text-[#17803A]">
                  {formatKes(simMetrics.monthlyInstalmentKes * 100)} / {formatKes(simMetrics.dailySplitKes * 100)}d
                </p>
              </div>
            </div>

            <p className="text-[11px] text-[#4A5878]">
              Indicative terms only — final pricing &amp; limit subject to underwriting and Policy v1.0 verification.
            </p>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#162E6E] hover:bg-[#032798] px-4 py-2 font-bold text-white"
              >
                <Printer className="w-3.5 h-3.5" /> Print Term Sheet
              </button>
              <button
                type="button"
                onClick={() => setShowIndicativeModal(false)}
                className="rounded-xl border border-slate-300 px-4 py-2 font-semibold text-slate-700"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SLIDE-OVER APPLICATION DETAIL DRAWER WITH PRINT DOSSIER */}
      {selectedApp && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/45">
          <div className="w-full max-w-lg bg-white h-full shadow-2xl border-l border-[#DCE4F2] p-6 overflow-y-auto flex flex-col justify-between space-y-6 text-xs">
            <div className="space-y-5">
              <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-4">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono font-bold text-base text-[#162E6E]">{selectedApp.application_no}</span>
                    <Badge tone={appBadgeInfo(selectedApp).tone}>{appBadgeInfo(selectedApp).label}</Badge>
                  </div>
                  <p className="text-[#4A5878] mt-1">
                    {selectedApp.product_family.replace(/_/g, ' ')} &bull; {selectedApp.structure}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedApp(null)}
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {selectedApp.structure === 'TERM' && !!selectedApp.tenor_months && !!user.smeId && <ApplicationRepaymentDay key={selectedApp.id} app={selectedApp} canEdit={!user.isPreview} onSaved={onReload} />}
              <div className="rounded-2xl bg-[#F7F9FE] border border-[#DCE4F2] p-4 grid grid-cols-2 gap-3">
                <div>
                  <span className="text-[#4A5878]">Requested Amount</span>
                  <p className="font-mono font-bold text-base text-[#0F1B3D] mt-0.5">
                    {formatKes(selectedApp.requested_amount_cents)}
                  </p>
                </div>
                <div>
                  <span className="text-[#4A5878]">Tenor &amp; Submission Date</span>
                  <p className="font-mono font-bold text-[#0F1B3D] mt-0.5">
                    {tenorLabel(selectedApp.tenor_days, selectedApp.tenor_months)} &bull; {selectedApp.created_at.slice(0, 10)}
                  </p>
                </div>
                <div>
                  <span className="text-[#4A5878]">Monthly Revenue</span>
                  <p className="font-mono font-semibold mt-0.5">
                    {formatKes(Number(selectedApp.monthly_revenue_cents || 0))}
                  </p>
                </div>
                <div>
                  <span className="text-[#4A5878]">Monthly Expense</span>
                  <p className="font-mono font-semibold mt-0.5">
                    {formatKes(Number(selectedApp.monthly_expense_cents || 0))}
                  </p>
                </div>
                {Number(selectedApp.mrr_cents || 0) > 0 && (
                  <>
                    <div>
                      <span className="text-[#4A5878]">Declared MRR</span>
                      <p className="font-mono font-semibold mt-0.5">
                        {formatKes(Number(selectedApp.mrr_cents || 0))}
                      </p>
                    </div>
                    <div>
                      <span className="text-[#4A5878]">Implied ARR</span>
                      <p className="font-mono font-semibold mt-0.5">
                        {formatKes(Number(selectedApp.arr_cents || 0))}
                      </p>
                    </div>
                  </>
                )}
                <div>
                  <span className="text-[#4A5878]">Underwriting Grade</span>
                  <p className="font-bold text-[#162E6E] mt-0.5">
                    {selectedApp.risk_grade || 'Pending'} ({selectedApp.risk_score ?? '—'}/100)
                  </p>
                </div>
                <div>
                  <span className="text-[#4A5878]">Affordability Check</span>
                  <p className="font-bold text-emerald-800 mt-0.5">{(selectedApp.affordability_status || 'Pending').replace(/_/g, ' ')}</p>
                </div>
              </div>

              <div className="space-y-3">
                <div>
                  <p className="font-semibold text-slate-600 mb-1">Financing Purpose</p>
                  <p className="rounded-xl border border-slate-200 p-3 text-[#0F1B3D] leading-relaxed">
                    {selectedApp.purpose}
                  </p>
                </div>
                {selectedApp.collateral_summary && (
                  <div>
                    <p className="font-semibold text-slate-600 mb-1">Collateral &amp; Security</p>
                    <p className="rounded-xl border border-slate-200 p-3 text-[#0F1B3D]">
                      {selectedApp.collateral_summary}
                    </p>
                  </div>
                )}
                {selectedApp.technical_notes && (
                  <div>
                    <p className="font-semibold text-slate-600 mb-1">Repayment &amp; Technical Notes</p>
                    <p className="rounded-xl border border-slate-200 p-3 text-[#0F1B3D]">
                      {selectedApp.technical_notes}
                    </p>
                  </div>
                )}
                {selectedApp.decision_rationale && (
                  <div>
                    <p className="font-semibold text-slate-600 mb-1 flex items-center gap-1.5">
                      <BadgeCheck className="w-3.5 h-3.5 text-[#162E6E]" />
                      Decision / Audit Rationale
                    </p>
                    <p className="rounded-xl border border-blue-200 bg-blue-50/40 p-3 text-[#162E6E]">
                      {selectedApp.decision_rationale}
                    </p>
                  </div>
                )}
              </div>
            </div>

            <div className="border-t border-slate-100 pt-4 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleCloneApp(selectedApp)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#162E6E] hover:bg-[#032798] px-4 py-2.5 font-semibold text-white"
                >
                  <Copy className="w-3.5 h-3.5" /> Clone
                </button>
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3.5 py-2.5 font-semibold text-[#162E6E]"
                >
                  <Printer className="w-3.5 h-3.5" /> Print Dossier
                </button>
              </div>
              <button
                type="button"
                onClick={() => setSelectedApp(null)}
                className="rounded-xl border border-slate-300 px-4 py-2.5 font-semibold text-slate-700 hover:bg-slate-50"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* IN-PLACE QUICK APPLICATION MODAL (CATALOGUE) */}
      {quickApplyModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleSubmitQuickApply}
            className="w-full max-w-lg rounded-2xl bg-white shadow-2xl border border-[#DCE4F2] p-6 space-y-4 text-xs"
          >
            <div className="flex items-start justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-base font-bold text-[#162E6E]">Quick Application — Submit In Place</h3>
                <p className="text-[#4A5878]">Complete and submit without leaving the Product Catalogue.</p>
              </div>
              <button
                type="button"
                onClick={() => setQuickApplyModal(null)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block font-semibold text-slate-600 mb-1">Product</label>
                <select
                  aria-label="Product"
                  value={quickApplyModal.productId}
                  onChange={(e) => {
                    const p = clientProducts.find((x) => x.id === e.target.value);
                    if (p) setQuickApplyModal({ ...quickApplyModal, productId: p.id, structure: fitStructure(p, quickApplyModal.structure) });
                  }}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-semibold"
                >
                  {clientProducts.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-600 mb-1">Structure</label>
                <select
                  value={quickApplyModal.structure}
                  onChange={(e) =>
                    setQuickApplyModal({
                      ...quickApplyModal,
                      structure: e.target.value as 'TERM' | 'REVOLVING',
                    })
                  }
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-semibold"
                >
                  {structuresOf(clientProducts.find((p) => p.id === quickApplyModal.productId)).map((st) => (
                    <option key={st} value={st}>{st === 'TERM' ? 'Term Loan' : 'Revolving Line'}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-600 mb-1">Requested Amount (KES)</label>
                <NumberField
                  type="number"
                  min={0.01}
                  step={0.01}
                  required
                  value={quickApplyModal.amountKes}
                  onChange={(e) => setQuickApplyModal({ ...quickApplyModal, amountKes: Number(e.target.value) })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono font-bold"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-600 mb-1">Loan tenure</label>
                <TenorField instalments={quickApplyModal.structure === 'TERM'} value={quickApplyModal} onChange={(next) => setQuickApplyModal({ ...quickApplyModal, ...next })} />
              </div>
              <div>
                <label className="block font-semibold text-slate-600 mb-1">Monthly Revenue (KES)</label>
                <NumberField
                  type="number"
                  min={0}
                  required
                  value={quickApplyModal.monthlyRevenueKes}
                  onChange={(e) =>
                    setQuickApplyModal({ ...quickApplyModal, monthlyRevenueKes: Number(e.target.value) })
                  }
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-600 mb-1">Monthly Expense (KES)</label>
                <NumberField
                  type="number"
                  min={0}
                  required
                  value={quickApplyModal.monthlyExpenseKes}
                  onChange={(e) =>
                    setQuickApplyModal({ ...quickApplyModal, monthlyExpenseKes: Number(e.target.value) })
                  }
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono"
                />
              </div>
            </div>
            <div>
              <label className="block font-semibold text-slate-600 mb-1">Financing Purpose</label>
              <textarea
                rows={2}
                required
                value={quickApplyModal.purpose}
                onChange={(e) => setQuickApplyModal({ ...quickApplyModal, purpose: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setQuickApplyModal(null)}
                className="rounded-xl border border-slate-300 px-4 py-2 font-semibold text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={readOnly || quickApplySubmitting} title={readOnly ? 'Only the account owner, a client admin or the Finance Manager can apply for credit.' : undefined}
                className="rounded-xl bg-[#17803A] hover:bg-[#126430] px-5 py-2 font-bold text-white disabled:opacity-50"
              >
                {quickApplySubmitting ? 'Submitting...' : 'Submit Application'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* IN-PLACE CLONE & RE-SUBMIT MODAL (APPLICATIONS) */}
      {cloneModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleSubmitClone}
            className="w-full max-w-lg rounded-2xl bg-white shadow-2xl border border-[#DCE4F2] p-6 space-y-4 text-xs"
          >
            <div className="flex items-start justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-base font-bold text-[#162E6E]">
                  Clone &amp; Re-Submit ({cloneModal.sourceAppNo})
                </h3>
                <p className="text-[#4A5878]">Adjust terms and submit directly inside Applications.</p>
              </div>
              <button
                type="button"
                onClick={() => setCloneModal(null)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block font-semibold text-slate-600 mb-1">Product</label>
                <select
                  aria-label="Product"
                  value={cloneModal.productId}
                  onChange={(e) => {
                    const p = clientProducts.find((x) => x.id === e.target.value);
                    if (p) setCloneModal({ ...cloneModal, productId: p.id, structure: fitStructure(p, cloneModal.structure) });
                  }}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-semibold"
                >
                  {clientProducts.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-600 mb-1">Structure</label>
                <select
                  value={cloneModal.structure}
                  onChange={(e) =>
                    setCloneModal({
                      ...cloneModal,
                      structure: e.target.value as 'TERM' | 'REVOLVING',
                    })
                  }
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-semibold"
                >
                  {structuresOf(clientProducts.find((p) => p.id === cloneModal.productId)).map((st) => (
                    <option key={st} value={st}>{st === 'TERM' ? 'Term Loan' : 'Revolving Line'}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-600 mb-1">Requested Amount (KES)</label>
                <NumberField
                  type="number"
                  min={0.01}
                  step={0.01}
                  required
                  value={cloneModal.amountKes}
                  onChange={(e) => setCloneModal({ ...cloneModal, amountKes: Number(e.target.value) })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono font-bold"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-600 mb-1">Loan tenure</label>
                <TenorField instalments={cloneModal.structure === 'TERM'} value={cloneModal} onChange={(next) => setCloneModal({ ...cloneModal, ...next })} />
              </div>
              <div>
                <label className="block font-semibold text-slate-600 mb-1">Monthly Revenue (KES)</label>
                <NumberField
                  type="number"
                  min={0}
                  required
                  value={cloneModal.monthlyRevenueKes}
                  onChange={(e) =>
                    setCloneModal({ ...cloneModal, monthlyRevenueKes: Number(e.target.value) })
                  }
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-600 mb-1">Monthly Expense (KES)</label>
                <NumberField
                  type="number"
                  min={0}
                  required
                  value={cloneModal.monthlyExpenseKes}
                  onChange={(e) =>
                    setCloneModal({ ...cloneModal, monthlyExpenseKes: Number(e.target.value) })
                  }
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono"
                />
              </div>
            </div>
            <div>
              <label className="block font-semibold text-slate-600 mb-1">Financing Purpose</label>
              <textarea
                rows={2}
                required
                value={cloneModal.purpose}
                onChange={(e) => setCloneModal({ ...cloneModal, purpose: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setCloneModal(null)}
                className="rounded-xl border border-slate-300 px-4 py-2 font-semibold text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={readOnly || cloneSubmitting}
                className="rounded-xl bg-[#162E6E] hover:bg-[#032798] px-5 py-2 font-bold text-white disabled:opacity-50"
              >
                {cloneSubmitting ? 'Submitting...' : 'Submit Cloned Application'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
