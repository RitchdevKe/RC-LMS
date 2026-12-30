import { tenorLabel } from '../../utils/loanTerms';
import { hasRepaymentDay, LoanRepaymentDay, canBackdate, LoanDateField, LoanTermsFields, PayoutNote, TERMS_NOTE, termsBody, termsText, type LoanTerms } from './LoanDateField';
import {IndividualQuote} from './IndividualQuote';
import { NumberField } from '../../components/common/NumberField';
import { ApprovalPending } from '../../api/client';
import { downloadCollateralEvidence } from '../../api/collateralEvidence';
import React, { useMemo, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Download,
  FileCheck2,
  GitBranch,
  History,
  Kanban,
  List,
  MessageSquarePlus,
  Plus,
  Printer,
  Receipt,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';

export interface OperationsCommandPayload {
  summary: {
    openTasks: number;
    inProgressTasks: number;
    escalatedTasks: number;
    resolvedTasks: number;
    slaBreached: number;
    slaDueSoon: number;
    pendingApprovalsCount: number;
    approvalsValueCents?: number;
    activeExceptionsCount: number;
    exceptionsValueCents?: number;
    controlsPassCount: number;
    controlsTotalCount: number;
    signedOffToday: boolean;
    todayDate: string;
  };
  workItems: any[];
  officerWorkload?: Array<{
    officer: string;
    activeCount: number;
    breachedCount: number;
    escalatedCount: number;
  }>;
  approvalsValueCents?: number;
  exceptionsValueCents?: number;
  recentCheckerDecisions?: Array<{
    id: string;
    correlation_id: string;
    actor_user_id: string;
    actor_role: string;
    action: string;
    entity_type: string;
    entity_id: string;
    reason: string | null;
    created_at: string;
  }>;
  approvalProgress?:Array<{id:string;kind:string;label:string;next:string;proposal:any;votes:{name:string}[];total:number}>;
  approvals: {
    payrollBatches: any[];
    pendingCheques: any[];
    creditApplications: any[];
    affiliateReferrals: any[];
    accruedCommissions: any[];
    pendingDocuments: any[];
  };
  exceptions: {
    failedPayrollLines: any[];
    failedInstructions: any[];
    reconciliationBreaks: any[];
    employerObligorAlerts: any[];
    expiryWatchlist: any[];
  };
  controls: Array<{
    key: string;
    category: string;
    label: string;
    status: 'PASS' | 'WARN' | 'ACTION_REQUIRED';
    metric: string;
    detail: string;
    navTarget: string;
  }>;
  runbookRuns: any[];
  eodChecklist?: string[];
  staffDirectory: Array<{ id: string; full_name: string; role: string; email: string }>;
  smes: Array<{ id: string; trading_name: string }>;
  facilities: Array<{ id: string; facility_no: string; obligor_name: string; product_family: string }>;
}

interface OperationsModuleProps {
  activeNav: string;
  opsData: OperationsCommandPayload;
  user?: {
    access?: {
      allowedSubmodules?: string[];
      capabilities?: {
        canAdd?: boolean;
        canEdit?: boolean;
        canApprove?: boolean;
        canPay?: boolean;
        canResolve?: boolean;
      };
    };
  } | null;
  onReload: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

const QUEUE_TYPES = [
  'CREDIT_APPROVAL',
  'CHEQUE_CLEARING',
  'COLLECTIONS_FOLLOWUP',
  'RECONCILIATION_EXCEPTION',
  'EMPLOYER_COLLECTIONS',
  'KYC_COMPLIANCE',
  'GENERAL_OPS',
];

const ROLES = [
  'OPERATIONS',
  'CREDIT_MANAGER',
  'FINANCE_TREASURY',
  'COLLECTIONS_OFFICER',
  'COMPLIANCE_OFFICER',
  'SUPER_ADMIN',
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

function formatSlaLabel(w: any): { text: string; tone: 'red' | 'orange' | 'teal' | 'slate' } {
  if (w.status === 'RESOLVED') return { text: 'Resolved', tone: 'teal' };
  if (w.sla_state === 'BREACHED') {
    const hrs = Math.abs(Number(w.hours_remaining || 0));
    return { text: `SLA Breached (${hrs}h ago)`, tone: 'red' };
  }
  if (w.sla_state === 'DUE_SOON') {
    return { text: `SLA Due in ${w.hours_remaining}h`, tone: 'orange' };
  }
  if (w.sla_state === 'ON_TRACK') {
    return { text: `SLA ${w.hours_remaining}h left`, tone: 'teal' };
  }
  return { text: 'No SLA Set', tone: 'slate' };
}

function daysUntil(dateStr: string | null | undefined): { label: string; tone: 'red' | 'orange' | 'teal' | 'slate' } {
  if (!dateStr) return { label: 'No Expiry', tone: 'slate' };
  const target = new Date(`${dateStr.slice(0, 10)}T00:00:00Z`).getTime();
  if (Number.isNaN(target)) return { label: dateStr, tone: 'slate' };
  const diffDays = Math.ceil((target - Date.now()) / 86400_000);
  if (diffDays < 0) return { label: `Expired (${Math.abs(diffDays)}d ago)`, tone: 'red' };
  if (diffDays <= 30) return { label: `${diffDays}d left`, tone: 'orange' };
  return { label: `${diffDays}d left`, tone: 'teal' };
}

export const OperationsModule: React.FC<OperationsModuleProps> = ({
  activeNav,
  opsData,
  user,
  onReload,
  onNotify,
  onError,
}) => {
  const caps = user?.access?.capabilities;
  const canAdd = caps ? Boolean(caps.canAdd) : true;
  const canEdit = caps ? Boolean(caps.canEdit) : true;
  const canApprove = caps ? Boolean(caps.canApprove) : true;
  const canResolve = caps ? Boolean(caps.canResolve) : true;
  const hasSourceAccess = (...sources: string[]) => !user?.access?.allowedSubmodules || sources.some((source) => user.access?.allowedSubmodules?.includes(source));
  const navSub = activeNav.split(':')[1] || 'queues';
  const sub: 'queues' | 'approvals' | 'exceptions' | 'controls' =
    navSub === 'approvals' || navSub === 'exceptions' || navSub === 'controls' ? navSub : 'queues';

  const summary = opsData.summary;
  const workItems = opsData.workItems || [];
  const officerWorkload = opsData.officerWorkload || [];
  const recentCheckerDecisions = opsData.recentCheckerDecisions || [];
  const approvals = opsData.approvals || {
    payrollBatches: [],
    pendingCheques: [],
    creditApplications: [],
    affiliateReferrals: [],
    accruedCommissions: [],
    pendingDocuments: [],
  };
  const exceptions = opsData.exceptions || {
    failedPayrollLines: [],
    failedInstructions: [],
    reconciliationBreaks: [],
    employerObligorAlerts: [],
    expiryWatchlist: [],
  };
  const controls = opsData.controls || [];
  const runbookRuns = opsData.runbookRuns || [];
  const staffDirectory = opsData.staffDirectory || [];
  const smesList = opsData.smes || [];
  const facilitiesList = opsData.facilities || [];

  // ==================== STRICT TOP-LEVEL HOOKS ====================
  const [search, setSearch] = useState('');
  const [queueFilter, setQueueFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [priorityFilter, setPriorityFilter] = useState('ALL');
  const [officerFilter, setOfficerFilter] = useState('ALL');
  const [slaAtRiskOnly, setSlaAtRiskOnly] = useState(false);
  const [viewMode, setViewMode] = useState<'LIST' | 'KANBAN'>('LIST');
  const [selectedId, setSelectedId] = useState('');
  const [newComment, setNewComment] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const [referralSmes, setReferralSmes] = useState<Record<string, string>>({});
  const [approvalCat, setApprovalCat] = useState<'ALL' | 'PAYROLL' | 'CHEQUES' | 'CREDIT' | 'AFFILIATES' | 'DOCS'>('ALL');
  const [creditDecisionModal, setCreditDecisionModal] = useState<any | null>(null);
  const [creditDecisionForm, setCreditDecisionForm] = useState({
    decision: 'APPROVE' as 'APPROVE' | 'CONDITIONALLY_APPROVE' | 'DECLINE',
    rationale: '',
    disburseImmediately: false,
    loanDate: '', terms: {} as LoanTerms, repaymentDay: undefined as number | undefined,
  });

  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [taskForm, setTaskForm] = useState({
    queueType: 'GENERAL_OPS',
    title: '',
    description: '',
    entityType: 'GENERAL',
    entityId: 'N/A',
    priority: 'HIGH' as 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL',
    assignedRole: 'OPERATIONS',
    assignedTo: '',
    slaHours: 24,
  });

  const [resolveModal, setResolveModal] = useState<any | null>(null);
  const [resolveNotes, setResolveNotes] = useState('');

  const [reconResolveModal, setReconResolveModal] = useState<any | null>(null);
  const [reconMatchedRef, setReconMatchedRef] = useState('');
  const [reconNotes, setReconNotes] = useState('');

  const [printRunbook, setPrintRunbook] = useState<any | null>(null);

  const [reviewed, setReviewed] = useState<string[]>([]);
  const eodChecks = (opsData.eodChecklist || []).map(label => ({ label, checked: reviewed.includes(label) }));
  const [eodRemarks, setEodRemarks] = useState('');

  const filteredWorkItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return workItems.filter((w) => {
      if (slaAtRiskOnly && w.sla_state !== 'BREACHED' && w.sla_state !== 'DUE_SOON' && w.status !== 'ESCALATED') return false;
      if (queueFilter !== 'ALL' && w.queue_type !== queueFilter) return false;
      if (statusFilter !== 'ALL' && w.status !== statusFilter) return false;
      if (priorityFilter !== 'ALL' && w.priority !== priorityFilter) return false;
      if (officerFilter !== 'ALL' && (w.status === 'RESOLVED' || (w.assigned_to || 'Unassigned') !== officerFilter)) return false;
      if (q) {
        const hay = `${w.title} ${w.description || ''} ${w.queue_type} ${w.assigned_role} ${w.assigned_to || ''} ${w.entity_id}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [workItems, search, queueFilter, statusFilter, priorityFilter, officerFilter, slaAtRiskOnly]);

  const selectedItem = useMemo(() => {
    return filteredWorkItems.find((w) => w.id === selectedId) || filteredWorkItems[0] || null;
  }, [filteredWorkItems, selectedId]);

  React.useEffect(() => { setNewComment(''); }, [selectedItem?.id]);

  const queueCounts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const w of workItems) {
      map[w.queue_type] = (map[w.queue_type] || 0) + 1;
    }
    return map;
  }, [workItems]);

  // Computed KPI totals for Approvals & Exceptions
  const approvalsTotalValueCents = useMemo(() => {
    if (opsData.approvalsValueCents !== undefined) return opsData.approvalsValueCents;
    if (summary?.approvalsValueCents !== undefined) return summary.approvalsValueCents;
    const sum = (rows: any[], f: string) => rows.reduce((a, r) => a + Number(r[f] || 0), 0);
    return (
      sum(approvals.payrollBatches, 'total_payout_cents') +
      sum(approvals.pendingCheques, 'amount_cents') +
      sum(approvals.creditApplications, 'requested_amount_cents') +
      sum(approvals.accruedCommissions, 'commission_amount_cents')
    );
  }, [opsData.approvalsValueCents, summary?.approvalsValueCents, approvals]);

  const reconSuspenseCents = useMemo(
    () => exceptions.reconciliationBreaks.reduce((a, r) => a + Number(r.amount_cents || 0), 0),
    [exceptions.reconciliationBreaks]
  );

  // ==================== ACTION HANDLERS ====================
  const runAction = async (id: string, fn: () => Promise<void>) => {
    setBusyId(id);
    try {
      await fn();
    } catch (e: unknown) {
      if(e instanceof ApprovalPending){onNotify(e.message);setCreditDecisionModal(null);onReload();return;}
      onError(e instanceof Error ? e.message : 'Operation failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    await runAction('new-task', async () => {
      const res = await apiFetch<{ workItem: any }>('/operations/work-items', {
        method: 'POST',
        body: JSON.stringify(taskForm),
      });
      setNewTaskOpen(false);
      setTaskForm({ ...taskForm, title: '', description: '' });
      if (res.workItem?.id) setSelectedId(res.workItem.id);
      onNotify(`Operational task created in ${taskForm.queueType} queue.`);
      onReload();
    });
  };

  const handlePatchTask = async (itemId: string, patch: Record<string, unknown>, successMsg: string) => {
    await runAction(itemId, async () => {
      await apiFetch(`/operations/work-items/${itemId}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      onNotify(successMsg);
      onReload();
    });
  };

  const extendDeadline = (id: string, hours: number) => {
    const reason = window.prompt('Why does this task need a longer deadline?')?.trim();
    if (reason) void handlePatchTask(id, { extendSlaHours: hours, comment: reason }, 'SLA deadline updated.');
  };

  const handleResolveSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resolveModal) return;
    await runAction(resolveModal.id, async () => {
      await apiFetch(`/operations/work-items/${resolveModal.id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ resolutionNotes: resolveNotes }),
      });
      setResolveModal(null);
      setResolveNotes('');
      onNotify(`Task "${resolveModal.title}" marked RESOLVED.`);
      onReload();
    });
  };

  const handleResolveReconSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reconResolveModal) return;
    await runAction(`recon-${reconResolveModal.id}`, async () => {
      await apiFetch('/operations/exceptions/resolve-recon', {
        method: 'POST',
        body: JSON.stringify({
          reconciliationId: reconResolveModal.id,
          matchedRef: reconMatchedRef.trim() || undefined,
          resolutionNotes: reconNotes.trim(),
        }),
      });
      onNotify(`Reconciliation break ${reconResolveModal.statement_ref} resolved in place.`);
      setReconResolveModal(null);
      setReconMatchedRef('');
      setReconNotes('');
      onReload();
    });
  };

  const handleAddNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedItem || !newComment.trim()) return;
    await runAction(`note-${selectedItem.id}`, async () => {
      await apiFetch(`/operations/work-items/${selectedItem.id}/notes`, {
        method: 'POST',
        body: JSON.stringify({ body: newComment.trim(), noteType: 'COMMENT' }),
      });
      setNewComment('');
      onNotify('Activity note logged.');
      onReload();
    });
  };

  const raiseWorkItemFromSource = async (params: {
    queueType: string;
    title: string;
    description: string;
    entityType: string;
    entityId: string;
    priority: 'HIGH' | 'CRITICAL' | 'MEDIUM';
    assignedRole: string;
  }) => {
    const existingOpen = workItems.find(
      (w) =>
        w.status !== 'RESOLVED' &&
        w.queue_type === params.queueType &&
        w.entity_type === params.entityType &&
        w.entity_id === params.entityId &&
        params.entityId !== 'N/A'
    );
    if (existingOpen) {
      setSelectedId(existingOpen.id);
      onError(`An open SLA work item already exists for ${params.entityType}:${params.entityId} ("${existingOpen.title}").`);
      return;
    }
    await runAction(`raise-${params.entityId}`, async () => {
      await apiFetch('/operations/work-items', {
        method: 'POST',
        body: JSON.stringify({ ...params, singleOpenSourceTask: true, slaHours: params.priority === 'CRITICAL' ? 8 : 24 }),
      });
      onNotify(`SLA work item created and queued for ${params.assignedRole}.`);
      onReload();
    });
  };

  const handleEodSignOff = async (e: React.FormEvent) => {
    e.preventDefault();
    await runAction('eod-signoff', async () => {
      const res = await apiFetch<{ runbook: any }>('/operations/runbooks/sign-off', {
        method: 'POST',
        body: JSON.stringify({ manualChecklist: eodChecks, remarks: eodRemarks }),
      });
      setEodRemarks('');
      setReviewed([]);
      onNotify(`Daily EOD Control Pack ${res.runbook.run_no} signed off & audited.`);
      onReload();
    });
  };

  const handleCreditDecision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!creditDecisionModal) return;
    await runAction(`decide-${creditDecisionModal.id}`, async () => {
      const saved = await apiFetch<{ payoutRef?: string }>(`/credit/applications/${creditDecisionModal.id}/decide`, {
        method: 'POST',
        body: JSON.stringify({ ...creditDecisionForm, terms: undefined, interestRateBps: undefined, feeBps: undefined, accessFeeBps: undefined, maintenanceFeeBps: undefined, approvalInbox: true,
          loanDate: creditDecisionForm.decision === 'APPROVE' && canBackdate(creditDecisionModal) && creditDecisionForm.loanDate || undefined,
          ...(creditDecisionForm.decision === 'APPROVE' && canBackdate(creditDecisionModal) ? termsBody(creditDecisionForm.terms) : {}),
          repaymentDay: creditDecisionForm.decision === 'APPROVE' && hasRepaymentDay(creditDecisionModal) ? creditDecisionForm.repaymentDay ?? null : undefined }),
      });
      onNotify(`Credit decision (${creditDecisionForm.decision}) recorded for ${creditDecisionModal.application_no}.${saved.payoutRef ? ` Payout reference: ${saved.payoutRef}.` : ''}`);
      setCreditDecisionModal(null);
      setCreditDecisionForm({ decision: 'APPROVE', rationale: '', disburseImmediately: false, loanDate: '', terms: {} as LoanTerms, repaymentDay: undefined as number | undefined });
      onReload();
    });
  };

  const exportQueuesCsv = () => {
    downloadCsv(
      `ritch-capital-ops-queues-${summary?.todayDate || 'export'}.csv`,
      ['ID', 'Queue', 'Title', 'Priority', 'Status', 'Assigned Role', 'Assigned To', 'SLA Due', 'SLA State', 'Entity'],
      filteredWorkItems.map((w) => [
        w.id,
        w.queue_type,
        w.title,
        w.priority,
        w.status,
        w.assigned_role,
        w.assigned_to || 'Unassigned',
        w.sla_due_at || '',
        w.sla_state || '',
        `${w.entity_type}:${w.entity_id}`,
      ])
    );
  };

  const exportApprovalsCsv = () => {
    const rows: (string | number)[][] = [
      ...approvals.payrollBatches.map((b) => ['PAYROLL_BATCH', b.batch_no, b.sme_name, b.total_payout_cents / 100, b.status]),
      ...approvals.pendingCheques.map((r) => ['PENDING_CHEQUE', r.receipt_no, r.obligor_name, r.amount_cents / 100, r.clearing_status]),
      ...approvals.creditApplications.map((a) => ['CREDIT_APP', a.application_no, a.borrower_name, a.requested_amount_cents / 100, a.status]),
      ...approvals.affiliateReferrals.map((r) => ['AFFILIATE_REFERRAL', r.id, r.business_name, 0, r.attribution_status]),
      ...approvals.accruedCommissions.map((c) => ['COMMISSION', c.id, c.affiliate_name, c.commission_amount_cents / 100, c.status]),
      ...approvals.pendingDocuments.map((d) => ['DOCUMENT', d.id, d.title, 0, d.review_status || d.status]),
    ];
    downloadCsv(`ritch-capital-approvals-${summary?.todayDate || 'export'}.csv`, ['Category', 'Ref', 'Counterparty', 'Amount (KES)', 'Status'], rows);
  };

  const exportExceptionsCsv = () => {
    const rows: (string | number)[][] = [
      ...exceptions.failedPayrollLines.map((pl) => ['FAILED_PAYROLL_LINE', pl.batch_no, pl.employee_name, pl.net_payout_cents / 100, pl.payout_status]),
      ...exceptions.failedInstructions.map((pi) => ['FAILED_INSTRUCTION', pi.id, pi.counterparty_name, pi.amount_cents / 100, pi.status]),
      ...exceptions.reconciliationBreaks.map((r) => ['RECON_BREAK', r.statement_ref, r.counterparty, r.amount_cents / 100, r.match_status]),
      ...exceptions.employerObligorAlerts.map((sa) => ['DEPARTED_SA_OBLIGOR', sa.advance_no, sa.sme_name, sa.recovery_balance_cents / 100, sa.employee_status]),
      ...exceptions.expiryWatchlist.map((w) => ['EXPIRY_WATCHLIST', w.identifier, w.counterparty, w.valuation_cents / 100, w.status]),
    ];
    downloadCsv(`ritch-capital-exceptions-${summary?.todayDate || 'export'}.csv`, ['Type', 'Reference', 'Counterparty', 'Exposure (KES)', 'Status'], rows);
  };

  const exportControlsCsv = () => {
    downloadCsv(
      `ritch-capital-controls-${summary?.todayDate || 'export'}.csv`,
      ['Control Key', 'Category', 'Control Label', 'Status', 'Metric', 'Detail'],
      controls.map((c) => [c.key, c.category, c.label, c.status, c.metric, c.detail])
    );
  };

  const glControl = controls.find((c) => c.key === 'GL_BALANCE');

  return (
    <div className="space-y-5">
      {/* ================================================================= */}
      {/* SUBMODULE 1: WORK QUEUES & SLA (operations:queues)                */}
      {/* ================================================================= */}
      {sub === 'queues' && (
        <div className="space-y-5">
          {/* Queues Header */}
          <div className="rounded-2xl bg-gradient-to-r from-[#162E6E] via-[#1E3F96] to-[#0149C5] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#7BE495]">
                  <GitBranch className="h-3.5 w-3.5" />
                  Operations &rsaquo; Work Queues
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  SLA Work Queues &amp; Officer Dispatch Workbench
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Manage operational SLA timers, balance officer caseloads, extend due windows with audit justification, and resolve tasks end-to-end.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canAdd && (
                  <button
                    type="button"
                    onClick={() => setNewTaskOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#17803A] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#126430]"
                  >
                    <Plus className="h-3.5 w-3.5" /> New Operational Task
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setViewMode((v) => (v === 'LIST' ? 'KANBAN' : 'LIST'))}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  {viewMode === 'LIST' ? <Kanban className="h-3.5 w-3.5" /> : <List className="h-3.5 w-3.5" />}
                  {viewMode === 'LIST' ? '4-Stage Kanban' : 'Workbench View'}
                </button>
                <button
                  type="button"
                  onClick={exportQueuesCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> Export Queue CSV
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

          {/* 4 Queue-Only Clickable KPI Cards */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <button
              type="button"
              onClick={() => {
                setSlaAtRiskOnly(false);
                setStatusFilter((prev) => (prev === 'OPEN' ? 'ALL' : 'OPEN'));
              }}
              className={`rounded-2xl border p-4 text-left transition ${
                statusFilter === 'OPEN' && !slaAtRiskOnly ? 'border-[#162E6E] bg-[#F1F6FF] shadow-xs' : 'border-[#DCE4F2] bg-white hover:border-[#0149C5]/60'
              }`}
            >
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Open Queue Tasks</div>
              <div className="mt-1 font-mono-num text-2xl font-extrabold text-[#162E6E]">{summary?.openTasks || 0}</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Awaiting officer claim</div>
            </button>

            <button
              type="button"
              onClick={() => {
                setSlaAtRiskOnly(false);
                setStatusFilter((prev) => (prev === 'IN_PROGRESS' ? 'ALL' : 'IN_PROGRESS'));
              }}
              className={`rounded-2xl border p-4 text-left transition ${
                statusFilter === 'IN_PROGRESS' && !slaAtRiskOnly ? 'border-[#F59E0B] bg-[#FFFBF2] shadow-xs' : 'border-[#DCE4F2] bg-white hover:border-[#F59E0B]/60'
              }`}
            >
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">In Progress</div>
              <div className="mt-1 font-mono-num text-2xl font-extrabold text-[#0149C5]">{summary?.inProgressTasks || 0}</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Actively under execution</div>
            </button>

            <button
              type="button"
              onClick={() => {
                setStatusFilter('ALL');
                setSlaAtRiskOnly((prev) => !prev);
              }}
              className={`rounded-2xl border p-4 text-left transition ${
                slaAtRiskOnly ? 'border-[#B42318] bg-rose-50/70 shadow-xs' : 'border-[#DCE4F2] bg-white hover:border-[#B42318]/60'
              }`}
            >
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Escalated or At Risk</div>
              <div className="mt-1 flex items-baseline justify-between">
                <span className="font-mono-num text-2xl font-extrabold text-[#B42318]">
                  {workItems.filter((w) => w.status === 'ESCALATED' || w.sla_state === 'BREACHED' || w.sla_state === 'DUE_SOON').length}
                </span>
                <Badge tone={(summary?.slaBreached || 0) > 0 ? 'red' : 'teal'}>
                  {summary?.slaDueSoon || 0} due &lt;24h
                </Badge>
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">{summary?.slaBreached || 0} breached · {summary?.escalatedTasks || 0} escalated</div>
            </button>

            <button
              type="button"
              onClick={() => {
                setSlaAtRiskOnly(false);
                setStatusFilter((prev) => (prev === 'RESOLVED' ? 'ALL' : 'RESOLVED'));
              }}
              className={`rounded-2xl border p-4 text-left transition ${
                statusFilter === 'RESOLVED' && !slaAtRiskOnly ? 'border-[#17803A] bg-[#F3FDF4] shadow-xs' : 'border-[#DCE4F2] bg-white hover:border-[#17803A]/60'
              }`}
            >
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Resolved Closed</div>
              <div className="mt-1 font-mono-num text-2xl font-extrabold text-[#17803A]">{summary?.resolvedTasks || 0}</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Completed with audit evidence</div>
            </button>
          </div>

          {/* Officer Workload Balancing Bar */}
          {officerWorkload.length > 0 && (
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs text-xs space-y-2.5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 font-extrabold text-[#162E6E]">
                  <Users className="h-4 w-4 text-[#0149C5]" />
                  Officer Workload Balancing (Open &amp; Active SLA Caseload)
                </div>
                {officerFilter !== 'ALL' && (
                  <button
                    type="button"
                    onClick={() => setOfficerFilter('ALL')}
                    className="font-bold text-[#0149C5] hover:underline"
                  >
                    Show All Officers
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                {officerWorkload.map((ow) => {
                  const active = officerFilter === ow.officer;
                  return (
                    <button
                      key={ow.officer}
                      type="button"
                      onClick={() => setOfficerFilter((prev) => (prev === ow.officer ? 'ALL' : ow.officer))}
                      className={`inline-flex items-center gap-2 rounded-xl border px-3 py-1.5 transition ${
                        active
                          ? 'border-[#0149C5] bg-[#F1F6FF] ring-1 ring-[#0149C5]/30'
                          : 'border-[#DCE4F2] bg-[#F7F9FE] hover:border-[#0149C5]/50'
                      }`}
                    >
                      <span className="font-bold text-[#0F1B3D]">{ow.officer}</span>
                      <span className="rounded-full bg-[#162E6E] px-2 py-0.5 font-mono-num text-[10px] font-bold text-white">
                        {ow.activeCount} active
                      </span>
                      {ow.breachedCount > 0 && (
                        <span className="rounded-full bg-[#B42318] px-2 py-0.5 font-mono-num text-[10px] font-bold text-white">
                          {ow.breachedCount} breached
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Queue Category Pills */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setQueueFilter('ALL')}
              className={`rounded-full border px-3 py-1 text-xs font-semibold transition ${
                queueFilter === 'ALL'
                  ? 'border-[#162E6E] bg-[#162E6E] text-white'
                  : 'border-[#DCE4F2] bg-white text-[#4A5878] hover:border-[#0149C5]'
              }`}
            >
              All Queues ({workItems.length})
            </button>
            {QUEUE_TYPES.map((qt) => (
              <button
                key={qt}
                type="button"
                onClick={() => setQueueFilter(qt)}
                className={`rounded-full border px-3 py-1 text-xs font-semibold transition ${
                  queueFilter === qt
                    ? 'border-[#0149C5] bg-[#0149C5] text-white'
                    : 'border-[#DCE4F2] bg-white text-[#4A5878] hover:border-[#0149C5]'
                }`}
              >
                {qt.replace(/_/g, ' ')} {queueCounts[qt] ? `(${queueCounts[qt]})` : ''}
              </button>
            ))}
          </div>

          {/* Search & Filters Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#DCE4F2] bg-white p-3.5 text-xs">
            <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#4A5878]" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search tasks, owners, entity IDs..."
                  className="w-full rounded-xl border border-[#DCE4F2] py-2 pl-8 pr-3 text-xs focus:border-[#0149C5] focus:outline-none"
                />
              </div>
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="rounded-xl border border-[#DCE4F2] px-3 py-2 text-xs"
              >
                <option value="ALL">All Statuses</option>
                <option value="OPEN">Open</option>
                <option value="IN_PROGRESS">In Progress</option>
                <option value="ESCALATED">Escalated</option>
                <option value="RESOLVED">Resolved</option>
              </select>
              <select
                value={priorityFilter}
                onChange={(e) => setPriorityFilter(e.target.value)}
                className="rounded-xl border border-[#DCE4F2] px-3 py-2 text-xs"
              >
                <option value="ALL">All Priorities</option>
                <option value="CRITICAL">Critical</option>
                <option value="HIGH">High</option>
                <option value="MEDIUM">Medium</option>
                <option value="LOW">Low</option>
              </select>
            </div>
            <span className="font-mono-num text-[#4A5878]">
              Showing {filteredWorkItems.length} of {workItems.length} item(s)
            </span>
          </div>

          {viewMode === 'LIST' ? (
            <div className="grid gap-5 lg:grid-cols-12">
              <div className="lg:col-span-7 space-y-2.5">
                {filteredWorkItems.length === 0 ? (
                  <div className="rounded-2xl border border-[#DCE4F2] bg-white p-10 text-center text-xs text-[#4A5878]">
                    No work items match your current filter. Click <strong>+ New Operational Task</strong> to create one.
                  </div>
                ) : (
                  filteredWorkItems.map((w) => {
                    const sla = formatSlaLabel(w);
                    const isSel = selectedItem?.id === w.id;
                    return (
                      <button type="button" aria-pressed={isSel}
                        key={w.id}
                        onClick={() => setSelectedId(w.id)}
                        className={`w-full cursor-pointer text-left rounded-2xl border p-4 text-xs transition ${
                          isSel
                            ? 'border-[#0149C5] bg-[#F1F6FF] shadow-xs ring-1 ring-[#0149C5]/30'
                            : 'border-[#DCE4F2] bg-white hover:border-[#0149C5]/50'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge tone={w.priority === 'CRITICAL' ? 'red' : w.priority === 'HIGH' ? 'orange' : w.priority === 'MEDIUM' ? 'gold' : 'slate'}>
                              {w.priority}
                            </Badge>
                            <Badge tone="purple">{w.queue_type.replace(/_/g, ' ')}</Badge>
                            <Badge tone={sla.tone}>
                              <Clock className="h-3 w-3" /> {sla.text}
                            </Badge>
                          </div>
                          <Badge tone={w.status === 'RESOLVED' ? 'teal' : w.status === 'ESCALATED' ? 'magenta' : w.status === 'IN_PROGRESS' ? 'gold' : 'purple'}>
                            {w.status}
                          </Badge>
                        </div>
                        <div className="mt-2 text-sm font-bold text-[#0F1B3D]">{w.title}</div>
                        {w.description && <p className="mt-1 line-clamp-2 text-[11px] text-[#4A5878]">{w.description}</p>}
                        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-[#DCE4F2]/80 pt-2 text-[11px] text-[#4A5878]">
                          <span>
                            Owner: <strong className="text-[#162E6E]">{w.assigned_to || 'Unassigned'}</strong> ({w.assigned_role})
                          </span>
                          <span className="font-mono-num">
                            {w.entity_type}: {w.entity_id} &middot; {(w.notes || []).length} note(s)
                          </span>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>

              <div className="lg:col-span-5">
                {selectedItem ? (
                  <div className="sticky top-4 rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-4 text-xs shadow-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone="purple">{selectedItem.queue_type.replace(/_/g, ' ')}</Badge>
                          <Badge tone={formatSlaLabel(selectedItem).tone}>{formatSlaLabel(selectedItem).text}</Badge>
                        </div>
                        <h2 className="mt-2 text-sm font-extrabold text-[#162E6E]">{selectedItem.title}</h2>
                      </div>
                      <span className="shrink-0 rounded-lg border border-[#DCE4F2] bg-[#F7F9FE] px-2 py-1 font-mono-num text-[10px] font-semibold text-[#4A5878]">
                        {selectedItem.entity_type}:{selectedItem.entity_id}
                      </span>
                    </div>

                    {selectedItem.description && (
                      <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3 text-[#162E6E]">
                        {selectedItem.description}
                      </div>
                    )}

                    {/* Owner & Priority Controls */}
                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <label htmlFor="queue-owner" className="mb-1 block text-[10px] font-bold uppercase text-[#4A5878]">Assigned Owner</label>
                        <select id="queue-owner"
                          value={selectedItem.assigned_to || ''}
                          disabled={!canEdit || selectedItem.status === 'RESOLVED' || busyId === selectedItem.id}
                          onChange={(e) =>
                            handlePatchTask(selectedItem.id, { assignedTo: e.target.value }, `Reassigned task to ${e.target.value || 'Unassigned'}.`)
                          }
                          className="w-full rounded-xl border border-[#DCE4F2] px-2.5 py-1.5 text-xs disabled:opacity-60"
                        >
                          <option value="">Unassigned</option>
                          {selectedItem.assigned_to &&
                            !staffDirectory.some((s) => s.full_name === selectedItem.assigned_to) && (
                              <option value={selectedItem.assigned_to}>{selectedItem.assigned_to}</option>
                            )}
                          {staffDirectory.map((s) => (
                            <option key={s.id} value={s.full_name}>
                              {s.full_name} ({s.role})
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label htmlFor="queue-priority" className="mb-1 block text-[10px] font-bold uppercase text-[#4A5878]">Priority</label>
                        <select id="queue-priority"
                          value={selectedItem.priority}
                          disabled={!canEdit || selectedItem.status === 'RESOLVED' || busyId === selectedItem.id}
                          onChange={(e) =>
                            handlePatchTask(selectedItem.id, { priority: e.target.value }, `Priority changed to ${e.target.value}.`)
                          }
                          className="w-full rounded-xl border border-[#DCE4F2] px-2.5 py-1.5 text-xs disabled:opacity-60"
                        >
                          <option value="LOW">LOW</option>
                          <option value="MEDIUM">MEDIUM</option>
                          <option value="HIGH">HIGH</option>
                          <option value="CRITICAL">CRITICAL</option>
                        </select>
                      </div>
                    </div>

                    {/* Lifecycle & SLA Extension Actions */}
                    <div className="flex flex-wrap gap-2 border-y border-[#DCE4F2] py-3">
                      {canEdit && selectedItem.status === 'OPEN' && (
                        <button
                          type="button"
                          disabled={busyId === selectedItem.id}
                          onClick={() => handlePatchTask(selectedItem.id, { status: 'IN_PROGRESS', claim: true }, 'Task moved to IN PROGRESS.')}
                          className="rounded-xl bg-[#162E6E] px-3 py-1.5 font-semibold text-white hover:bg-[#1E3F96] disabled:opacity-50"
                        >
                          Claim &amp; Start
                        </button>
                      )}
                      {canEdit && selectedItem.status !== 'ESCALATED' && selectedItem.status !== 'RESOLVED' && (
                        <button
                          type="button"
                          disabled={busyId === selectedItem.id}
                          onClick={() =>
                            handlePatchTask(
                              selectedItem.id,
                              { status: 'ESCALATED', priority: 'CRITICAL', comment: 'Escalated to Operations Leadership for immediate action.' },
                              'Task escalated to CRITICAL.'
                            )
                          }
                          className="rounded-xl bg-[#B42318] px-3 py-1.5 font-semibold text-white hover:bg-[#8F1A12] disabled:opacity-50"
                        >
                          Escalate
                        </button>
                      )}
                      {selectedItem.status !== 'RESOLVED' && (
                        <>
                          {canEdit && (
                            <>
                              <button
                                type="button"
                                disabled={busyId === selectedItem.id}
                                onClick={() => extendDeadline(selectedItem.id, 12)}
                                className="inline-flex items-center gap-1 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-2.5 py-1.5 font-bold text-[#162E6E] hover:border-[#0149C5] disabled:opacity-50"
                              >
                                <Clock className="h-3 w-3 text-[#0149C5]" /> +12h SLA
                              </button>
                              <button
                                type="button"
                                disabled={busyId === selectedItem.id}
                                onClick={() => extendDeadline(selectedItem.id, 24)}
                                className="inline-flex items-center gap-1 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-2.5 py-1.5 font-bold text-[#162E6E] hover:border-[#0149C5] disabled:opacity-50"
                              >
                                <Clock className="h-3 w-3 text-[#0149C5]" /> +24h SLA
                              </button>
                            </>
                          )}
                          {canResolve && (
                            <button
                              type="button"
                              disabled={busyId === selectedItem.id}
                              onClick={() => {
                                setResolveModal(selectedItem);
                                setResolveNotes('');
                              }}
                              className="rounded-xl bg-[#17803A] px-3 py-1.5 font-semibold text-white hover:bg-[#126430] disabled:opacity-50"
                            >
                              Resolve Task
                            </button>
                          )}
                        </>
                      )}
                      {canEdit && selectedItem.status === 'RESOLVED' && (
                        <button
                          type="button"
                          disabled={busyId === selectedItem.id}
                          onClick={() =>
                            handlePatchTask(selectedItem.id, { status: 'OPEN', comment: 'Task reopened from Operations Work Queues.' }, 'Task reopened.')
                          }
                          className="inline-flex items-center gap-1 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-1.5 font-semibold text-[#162E6E] hover:bg-[#E5ECFA] disabled:opacity-50"
                        >
                          <RotateCcw className="h-3 w-3" /> Reopen
                        </button>
                      )}
                    </div>

                    {selectedItem.resolution_notes && (
                      <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-emerald-900">
                        <div className="font-bold">Resolution Summary ({selectedItem.resolved_by})</div>
                        <div className="mt-0.5">{selectedItem.resolution_notes}</div>
                      </div>
                    )}

                    {/* Activity & Comments Timeline */}
                    <div className="space-y-2.5">
                      <div className="font-bold text-[#162E6E]">Activity &amp; Audit Notes ({(selectedItem.notes || []).length})</div>
                      {canEdit && (
                        <form onSubmit={handleAddNote} className="flex gap-2">
                          <input
                            value={newComment}
                            onChange={(e) => setNewComment(e.target.value)}
                            placeholder="Add investigation note or handoff update..."
                            className="flex-1 rounded-xl border border-[#DCE4F2] px-3 py-1.5 text-xs focus:border-[#0149C5] focus:outline-none"
                          />
                          <button
                            type="submit"
                            disabled={!newComment.trim() || busyId === `note-${selectedItem.id}`}
                            className="inline-flex items-center gap-1 rounded-xl bg-[#0149C5] px-3 py-1.5 font-semibold text-white hover:bg-[#013A9E] disabled:opacity-50"
                          >
                            <MessageSquarePlus className="h-3.5 w-3.5" /> Log
                          </button>
                        </form>
                      )}
                      <div className="max-h-56 space-y-2 overflow-y-auto pr-1">
                        {(selectedItem.notes || []).length === 0 ? (
                          <p className="text-[11px] text-[#4A5878]">No activity notes recorded yet.</p>
                        ) : (
                          selectedItem.notes.map((n: any) => (
                            <div key={n.id} className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-2.5">
                              <div className="flex items-center justify-between gap-2 text-[10px]">
                                <span className="font-bold text-[#162E6E]">{n.author_name}</span>
                                <Badge tone={n.note_type === 'ESCALATION' ? 'magenta' : n.note_type === 'RESOLUTION' ? 'teal' : 'slate'}>
                                  {n.note_type}
                                </Badge>
                              </div>
                              <p className="mt-1 text-[11px] text-[#0F1B3D]">{n.body}</p>
                              <div className="mt-1 font-mono-num text-[10px] text-[#4A5878]">
                                {String(n.created_at || '').replace('T', ' ').slice(0, 16)}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="rounded-2xl border border-[#DCE4F2] bg-white p-8 text-center text-xs text-[#4A5878]">
                    Select a work item to inspect SLA timers, extend deadlines, reassign, or log activity notes.
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
              {(['OPEN', 'IN_PROGRESS', 'ESCALATED', 'RESOLVED'] as const).map((col) => {
                const colItems = filteredWorkItems.filter((w) => w.status === col);
                return (
                  <div key={col} className="rounded-2xl border border-[#DCE4F2] bg-[#F7F9FE] p-3 space-y-2.5">
                    <div className="flex items-center justify-between px-1">
                      <span className="text-xs font-extrabold uppercase tracking-wide text-[#162E6E]">{col.replace('_', ' ')}</span>
                      <Badge tone={col === 'ESCALATED' ? 'magenta' : col === 'RESOLVED' ? 'teal' : col === 'IN_PROGRESS' ? 'gold' : 'purple'}>
                        {colItems.length}
                      </Badge>
                    </div>
                    <div className="space-y-2.5">
                      {colItems.map((w) => {
                        const sla = formatSlaLabel(w);
                        return (
                          <div key={w.id} className="rounded-xl border border-[#DCE4F2] bg-white p-3 text-xs shadow-2xs space-y-2">
                            <div className="flex items-center justify-between gap-1">
                              <Badge tone={w.priority === 'CRITICAL' ? 'red' : w.priority === 'HIGH' ? 'orange' : 'gold'}>{w.priority}</Badge>
                              <span className="text-[10px] font-semibold text-[#4A5878]">{sla.text}</span>
                            </div>
                            <div className="font-bold text-[#0F1B3D]">{w.title}</div>
                            <div className="text-[10px] text-[#4A5878]">{w.assigned_to || w.assigned_role}</div>
                            <div className="flex flex-wrap gap-1 pt-1 border-t border-[#DCE4F2]">
                              {canEdit && col !== 'IN_PROGRESS' && col !== 'RESOLVED' && (
                                <button
                                  type="button"
                                  disabled={busyId === w.id}
                                  onClick={() => handlePatchTask(w.id, { status: 'IN_PROGRESS' }, 'Moved to In Progress.')}
                                  className="rounded-md bg-[#162E6E]/10 px-2 py-0.5 text-[10px] font-bold text-[#162E6E] hover:bg-[#162E6E] hover:text-white disabled:opacity-50"
                                >
                                  Start
                                </button>
                              )}
                              {canResolve && col !== 'RESOLVED' && (
                                <button
                                  type="button"
                                  disabled={busyId === w.id}
                                  onClick={() => {
                                    setResolveModal(w);
                                    setResolveNotes('');
                                  }}
                                  className="rounded-md bg-[#17803A]/10 px-2 py-0.5 text-[10px] font-bold text-[#126430] hover:bg-[#17803A] hover:text-white disabled:opacity-50"
                                >
                                  Resolve
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedId(w.id);
                                  setViewMode('LIST');
                                }}
                                className="rounded-md border border-[#DCE4F2] px-2 py-0.5 text-[10px] font-semibold text-[#4A5878] hover:border-[#0149C5]"
                              >
                                Inspect
                              </button>
                            </div>
                          </div>
                        );
                      })}
                      {colItems.length === 0 && (
                        <div className="rounded-xl border border-dashed border-[#DCE4F2] p-4 text-center text-[11px] text-[#4A5878]">Empty</div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ================================================================= */}
      {/* SUBMODULE 2: APPROVALS (4-EYES) (operations:approvals)            */}
      {/* ================================================================= */}
      {sub === 'approvals' && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-gradient-to-r from-[#162E6E] via-[#0830A2] to-[#0149C5] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#7BE495]">
                  <UserCheck className="h-3.5 w-3.5" />
                  Operations &rsaquo; Approvals
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Maker-Checker (4-Eyes) Unified Approval Inbox
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Execute secondary checker sign-offs across External Payroll batches, T+3 cheques in GL 2200 suspense, Credit Committee apps, Affiliate attributions &amp; KYC evidence.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={exportApprovalsCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> Export Approvals CSV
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

          {!!opsData.approvalProgress?.length&&<section className="rounded-xl border border-blue-200 bg-white p-4 text-sm">
            <h2 className="font-bold text-blue-950">Awaiting further signatures</h2>
            {opsData.approvalProgress.map(p=><div key={p.kind+p.id} className="mt-2 break-words border-t py-2">
              <strong>{p.label}</strong> &middot; {p.votes.length} of {p.total} signed by {p.votes.map(v=>v.name).join(', ')}
              <p>Next approver &middot; {p.next}</p>
              {p.proposal.rationale&&<p>{p.proposal.decision} &middot; {p.proposal.rationale}</p>}
              {p.proposal.smeId&&<p>Employer &middot; {p.proposal.smeId}</p>}
            </div>)}
          </section>}
          {/* 4 Approval-Only KPI Cards */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Total Awaiting Checker</div>
              <div className="mt-1 font-mono-num text-2xl font-extrabold text-[#162E6E]">{summary?.pendingApprovalsCount || 0}</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Across 6 maker-checker queues</div>
            </div>
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Value Pending Approval</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#0149C5]">{formatKes(approvalsTotalValueCents)}</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Batches, cheques, credit &amp; commissions</div>
            </div>
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Uncleared Cheques (GL 2200)</div>
              <div className="mt-1 font-mono-num text-2xl font-extrabold text-[#0149C5]">{approvals.pendingCheques.length}</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Pending clearing verification (PF-06)</div>
            </div>
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Credit &amp; Payroll Releases</div>
              <div className="mt-1 font-mono-num text-2xl font-extrabold text-[#17803A]">
                {approvals.creditApplications.length + approvals.payrollBatches.length}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">
                {approvals.creditApplications.length} credit &middot; {approvals.payrollBatches.length} payroll
              </div>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            {[
              { id: 'ALL', label: `All Pending (${summary?.pendingApprovalsCount || 0})` },
              { id: 'PAYROLL', label: `Payroll Batches (${approvals.payrollBatches.length})` },
              { id: 'CHEQUES', label: `Pending Cheques (${approvals.pendingCheques.length})` },
              { id: 'CREDIT', label: `Credit Applications (${approvals.creditApplications.length})` },
              { id: 'AFFILIATES', label: `Affiliates & Commissions (${approvals.affiliateReferrals.length + approvals.accruedCommissions.length})` },
              { id: 'DOCS', label: `KYC & Risk Docs (${approvals.pendingDocuments.length})` },
            ].map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setApprovalCat(c.id as any)}
                className={`rounded-full border px-3.5 py-1.5 text-xs font-semibold transition ${
                  approvalCat === c.id
                    ? 'border-[#162E6E] bg-[#162E6E] text-white'
                    : 'border-[#DCE4F2] bg-white text-[#4A5878] hover:border-[#0149C5]'
                }`}
              >
                {c.label}
              </button>
            ))}
          </div>

          {(approvalCat === 'ALL' || approvalCat === 'PAYROLL') && (
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-extrabold text-[#162E6E]">External Payroll Batches Awaiting Checker Release ({approvals.payrollBatches.length})</h2>
                <span className="text-[11px] font-semibold text-[#4A5878]">4-Eyes Payroll Checker Queue</span>
              </div>
              {approvals.payrollBatches.length === 0 ? (
                <p className="rounded-xl bg-[#F7F9FE] p-3.5 text-xs text-[#4A5878]">All submitted SME payroll batches have been released.</p>
              ) : (
                <div className="space-y-2.5">
                  {approvals.payrollBatches.map((b) => (
                    <div key={b.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 text-xs">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono-num font-bold text-[#162E6E]">{b.batch_no}</span>
                          <Badge>{b.status}</Badge>
                          <Badge tone="purple">NO AUTO-DEBIT</Badge>
                        </div>
                        <div className="mt-1 font-bold text-[#0F1B3D]">{b.sme_name} — Period {b.period_label} ({b.total_employees} employees)</div>
                        <div className="mt-0.5 text-[11px] text-[#4A5878]">
                          Net Payout: <strong className="font-mono-num text-[#162E6E]">{formatKes(b.total_payout_cents)}</strong> &middot; SA Netted: <strong className="font-mono-num">{formatKes(b.total_sa_deduction_cents)}</strong> &middot; Maker: {b.prepared_by}
                        </div>
                      </div>
                      {canApprove && (
                        <div>
                          {b.status === 'SME_APPROVED' || b.status === 'RELEASE_PENDING' ? (
                            <button
                              type="button"
                              disabled={busyId === b.id}
                              onClick={() =>
                                runAction(b.id, async () => {
                                  await apiFetch(`/sme/payroll-batches/${b.id}/release`, { method: 'POST', body: JSON.stringify({}) });
                                  onNotify(`Payroll batch ${b.batch_no} approved & disbursed (4-eyes checked).`);
                                  onReload();
                                })
                              }
                              className="rounded-xl bg-[#17803A] px-3.5 py-2 font-bold text-white hover:bg-[#126430] disabled:opacity-50"
                            >
                              Approve &amp; Release
                            </button>
                          ) : (
                            <span>Awaiting employer approval</span>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {(approvalCat === 'ALL' || approvalCat === 'CHEQUES') && (
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-extrabold text-[#162E6E]">Pending Clearing Cheques — GL 1030 / 2200 Control ({approvals.pendingCheques.length})</h2>
                <span className="text-[11px] font-semibold text-[#4A5878]">Cheque Suspense Clearing</span>
              </div>
              {approvals.pendingCheques.length === 0 ? (
                <p className="rounded-xl bg-[#F7F9FE] p-3.5 text-xs text-[#4A5878]">Zero cheques pending clearing confirmation.</p>
              ) : (
                <div className="space-y-2.5">
                  {approvals.pendingCheques.map((r) => (
                    <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#F59E0B]/40 bg-[#FFFBF2] p-4 text-xs">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono-num font-bold text-[#162E6E]">{r.receipt_no}</span>
                          <Badge tone="gold">PENDING CLEARING (PF-06)</Badge>
                          <Badge tone="purple">{r.facility_no}</Badge>
                        </div>
                        <div className="mt-1 font-bold text-[#0F1B3D]">
                          {r.obligor_name} — Cheque Ref <span className="font-mono-num">{r.external_ref}</span>
                        </div>
                        <div className="mt-0.5 text-[11px] text-[#4A5878]">
                          Amount: <strong className="font-mono-num text-[#162E6E]">{formatKes(r.amount_cents)}</strong> &middot; Value Date: {r.value_date} &middot; Recorded by: {r.recorded_by}
                        </div>
                      </div>
                      {canApprove && (
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={busyId === r.id}
                            onClick={() =>
                              runAction(r.id, async () => {
                                await apiFetch(`/finance/receipts/${r.id}/clear-cheque`, {
                                  method: 'POST',
                                  body: JSON.stringify({ approvalInbox: true, action: 'CLEAR' }),
                                });
                                onNotify(`Cheque ${r.external_ref} cleared & allocated to ${r.facility_no} (GL 2200 released).`);
                                onReload();
                              })
                            }
                            className="rounded-xl bg-[#17803A] px-3.5 py-2 font-bold text-white hover:bg-[#126430] disabled:opacity-50"
                          >
                            Confirm Cleared &amp; Allocate
                          </button>
                          <button
                            type="button"
                            disabled={busyId === r.id}
                            onClick={() =>
                              runAction(r.id, async () => {
                                await apiFetch(`/finance/receipts/${r.id}/clear-cheque`, {
                                  method: 'POST',
                                  body: JSON.stringify({ approvalInbox: true,
                                    action: 'RETURN',
                                    remarks: 'Cheque returned unpaid during Operations 4-eyes clearing check.',
                                  }),
                                });
                                onNotify(`Cheque ${r.external_ref} marked returned unpaid; GL 2200 reversed.`);
                                onReload();
                              })
                            }
                            className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                          >
                            Return Unpaid
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {(approvalCat === 'ALL' || approvalCat === 'CREDIT') && (
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-extrabold text-[#162E6E]">Credit Committee Pipeline ({approvals.creditApplications.length})</h2>
                <span className="text-[11px] font-semibold text-[#4A5878]">4-Eyes Underwriting Sign-Off</span>
              </div>
              {approvals.creditApplications.length === 0 ? (
                <p className="rounded-xl bg-[#F7F9FE] p-3.5 text-xs text-[#4A5878]">No credit applications awaiting underwriting or committee decision.</p>
              ) : (
                <div className="space-y-2.5">
                  {approvals.creditApplications.map((a) => (
                    <div key={a.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 text-xs">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono-num font-bold text-[#162E6E]">{a.application_no}</span>
                          <Badge>{a.status}</Badge>
                          <Badge tone="purple">{a.product_family.replace(/_/g, ' ')}</Badge>
                          <Badge tone="teal">
                            {a.risk_score !== null && a.risk_score !== undefined
                              ? `Policy Score: ${a.risk_score}/100 (${a.risk_grade})`
                              : `Policy Status: ${a.risk_grade || 'EXEMPT'}`}
                          </Badge>
                        </div>
                        <div className="mt-1 font-bold text-[#0F1B3D]">
                          {a.borrower_name} — <span className="font-mono-num">{formatKes(a.requested_amount_cents)}</span> ({tenorLabel(a.tenor_days, a.tenor_months)})
                        </div>
                      </div>
                      {canApprove && (
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setCreditDecisionModal(a);
                              const signed = opsData.approvalProgress?.find(p=>p.kind==='credit'&&p.id===a.id)?.proposal;
                              setCreditDecisionForm({ decision: 'APPROVE', rationale: '', disburseImmediately: a.product_family==='INDIVIDUAL_LOAN', loanDate: '', ...signed,
                                terms: signed ? termsText({ interest_rate_bps: signed.interestRateBps, fee_bps: signed.feeBps, access_fee_bps: signed.accessFeeBps, maintenance_fee_bps: signed.maintenanceFeeBps }) : termsText(a.terms), repaymentDay: (signed ? signed.repaymentDay : a.repayment_day) ?? undefined });
                            }}
                            className="rounded-xl bg-[#17803A] px-3 py-1.5 font-bold text-white hover:bg-[#126430]"
                          >
                            Decide Now
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {(approvalCat === 'ALL' || approvalCat === 'AFFILIATES') && (
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-extrabold text-[#162E6E]">
                  Affiliate Attributions ({approvals.affiliateReferrals.length}) &amp; Year-1 Accrued Commissions ({approvals.accruedCommissions.length})
                </h2>
                <span className="text-[11px] font-semibold text-[#4A5878]">Referral &amp; Commission Approval</span>
              </div>
              {approvals.affiliateReferrals.length === 0 && approvals.accruedCommissions.length === 0 ? (
                <p className="rounded-xl bg-[#F7F9FE] p-3.5 text-xs text-[#4A5878]">Zero pending affiliate referrals or accrued commissions.</p>
              ) : (
                <div className="space-y-2.5">
                  {approvals.affiliateReferrals.map((r) => (
                    <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 text-xs">
                      <div>
                        <div className="flex items-center gap-1.5">
                          <Badge tone="gold">REFERRAL ATTRIBUTION</Badge>
                          <span className="font-mono-num font-bold text-[#162E6E]">{r.affiliate_code}</span>
                        </div>
                        <div className="mt-1 font-bold text-[#0F1B3D]">{r.business_name} — Referred by {r.affiliate_name}</div>
                        <div className="text-[11px] text-[#4A5878]">Contact: {r.contact_person} ({r.contact_phone})</div>
                      </div>
                      {canApprove && (
                        <div className="flex items-center gap-2">
                          <select aria-label={`Registered SME for ${r.business_name}`} value={referralSmes[r.id] || r.sme_id || ''} onChange={e => setReferralSmes({ ...referralSmes, [r.id]: e.target.value })}>
                            <option value="">Select registered SME</option>
                            {smesList.map(s => <option key={s.id} value={s.id}>{s.trading_name}</option>)}
                          </select>
                          <button
                            type="button"
                            disabled={busyId === r.id || !(referralSmes[r.id] || r.sme_id)}
                            onClick={() =>
                              runAction(r.id, async () => {
                                await apiFetch(`/affiliate/referrals/${r.id}/approve`, {
                                  method: 'POST',
                                  body: JSON.stringify({ approvalInbox: true, attributionStatus: 'APPROVED', smeId: referralSmes[r.id] || r.sme_id }),
                                });
                                onNotify(`Approved affiliate referral attribution for ${r.business_name}.`);
                                onReload();
                              })
                            }
                            className="rounded-xl bg-[#17803A] px-3 py-1.5 font-semibold text-white hover:bg-[#126430] disabled:opacity-50"
                          >
                            Approve Attribution
                          </button>
                          <button
                            type="button"
                            disabled={busyId === r.id}
                            onClick={() =>
                              runAction(r.id, async () => {
                                await apiFetch(`/affiliate/referrals/${r.id}/approve`, {
                                  method: 'POST',
                                  body: JSON.stringify({ approvalInbox: true, attributionStatus: 'REJECTED' }),
                                });
                                onNotify(`Rejected referral attribution for ${r.business_name}.`);
                                onReload();
                              })
                            }
                            className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-1.5 font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                          >
                            Reject
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                  {approvals.accruedCommissions.map((c) => (
                    <div key={c.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 text-xs">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone="purple">YEAR-{c.activation_year} COMMISSION</Badge>
                          <Badge tone="teal">{String(c.product_family || '').replace(/_/g, ' ')}</Badge>
                          <span className="font-mono-num text-[11px] font-bold text-[#162E6E]">{(Number(c.rate_bps || 0) / 100).toFixed(2)}%</span>
                        </div>
                        <div className="mt-1 font-bold text-[#0F1B3D]">
                          {c.affiliate_name} ({c.affiliate_code}) — <span className="font-mono-num">{formatKes(c.commission_amount_cents)}</span>
                        </div>
                        <div className="text-[11px] text-[#4A5878]">
                          SME: {c.sme_name || c.sme_id} &middot; Base: {formatKes(c.commission_base_cents)} &middot; Facility: {c.facility_id}
                        </div>
                      </div>
                      {canApprove && (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={busyId === c.id}
                            onClick={() =>
                              runAction(c.id, async () => {
                                await apiFetch(`/affiliate/commissions/${c.id}/status`, {
                                  method: 'POST',
                                  body: JSON.stringify({ approvalInbox: true, status: 'APPROVED' }),
                                });
                                onNotify(`Commission approved for ${c.affiliate_name} (ready for treasury payout).`);
                                onReload();
                              })
                            }
                            className="rounded-xl bg-[#17803A] px-3 py-1.5 font-semibold text-white hover:bg-[#126430] disabled:opacity-50"
                          >
                            Approve Commission
                          </button>
                          <button
                            type="button"
                            disabled={busyId === c.id}
                            onClick={() =>
                              runAction(c.id, async () => {
                                await apiFetch(`/affiliate/commissions/${c.id}/status`, {
                                  method: 'POST',
                                  body: JSON.stringify({ approvalInbox: true, status: 'HELD' }),
                                });
                                onNotify(`Commission placed on HOLD for audit review.`);
                                onReload();
                              })
                            }
                            className="rounded-xl border border-[#DCE4F2] bg-white px-3 py-1.5 font-semibold text-[#4A5878] hover:border-[#B42318] disabled:opacity-50"
                          >
                            Hold
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {(approvalCat === 'ALL' || approvalCat === 'DOCS') && (
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-extrabold text-[#162E6E]">Pending KYC &amp; Risk Evidence Documents ({approvals.pendingDocuments.length})</h2>
                <span className="text-[11px] font-semibold text-[#4A5878]">4-Eyes Compliance Verification</span>
              </div>
              {approvals.pendingDocuments.length === 0 ? (
                <p className="rounded-xl bg-[#F7F9FE] p-3.5 text-xs text-[#4A5878]">All uploaded KYC and underwriting evidence documents have been reviewed.</p>
              ) : (
                <div className="space-y-2.5">
                  {approvals.pendingDocuments.map((d) => (
                    <div key={d.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 text-xs">
                      <div>
                        <div className="flex items-center gap-1.5">
                          <Badge tone={d.doc_source === 'RISK_DOC' ? 'purple' : 'teal'}>{d.doc_source === 'RISK_DOC' ? 'RISK EVIDENCE' : 'KYC / KYB'}</Badge>
                          <Badge tone="gold">{d.doc_category || d.doc_type}</Badge>
                        </div>
                        <div className="mt-1 font-bold text-[#0F1B3D]">{d.title} ({d.file_name})</div>
                        {d.subject_type === 'COLLATERAL' && (d.has_evidence_file
                          ? <button type="button" className="font-semibold text-[#17803A]" onClick={() => runAction(d.id, () => downloadCollateralEvidence(d.subject_id, d.id))}>Download evidence</button>
                          : <span className="text-xs">Filename record only</span>)}
                        <div className="text-[11px] text-[#4A5878]">
                          {d.doc_source === 'RISK_DOC' ? `Application ${d.application_no} (${d.borrower_name})` : `${d.subject_type} · ${d.subject_id}`}
                        </div>
                      </div>
                      {canApprove && (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={busyId === d.id}
                            onClick={() =>
                              runAction(d.id, async () => {
                                if (d.doc_source === 'RISK_DOC') {
                                  await apiFetch(`/credit/applications/${d.application_id}/documents/${d.id}/review`, {
                                    method: 'PATCH',
                                    body: JSON.stringify({ approvalInbox: true, reviewStatus: 'VERIFIED', reviewNotes: 'Verified via Operations 4-Eyes Inbox.' }),
                                  });
                                } else {
                                  await apiFetch(`/crm/kyc/documents/${d.id}/verify`, {
                                    method: 'POST',
                                    body: JSON.stringify({ approvalInbox: true, status: 'VERIFIED' }),
                                  });
                                }
                                onNotify(`Document "${d.title}" verified.`);
                                onReload();
                              })
                            }
                            className="rounded-xl bg-[#17803A] px-3 py-1.5 font-semibold text-white hover:bg-[#126430] disabled:opacity-50"
                          >
                            Verify Document
                          </button>
                          <button
                            type="button"
                            disabled={busyId === d.id}
                            onClick={() =>
                              runAction(d.id, async () => {
                                if (d.doc_source === 'RISK_DOC') {
                                  await apiFetch(`/credit/applications/${d.application_id}/documents/${d.id}/review`, {
                                    method: 'PATCH',
                                    body: JSON.stringify({ approvalInbox: true, reviewStatus: 'FLAGGED_INTEGRITY', reviewNotes: 'Flagged for integrity re-check in Operations.' }),
                                  });
                                } else {
                                  await apiFetch(`/crm/kyc/documents/${d.id}/verify`, {
                                    method: 'POST',
                                    body: JSON.stringify({ approvalInbox: true, status: 'REJECTED' }),
                                  });
                                }
                                onNotify(`Document "${d.title}" flagged/rejected.`);
                                onReload();
                              })
                            }
                            className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-1.5 font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                          >
                            Flag / Reject
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Recent Checker Decisions Audit Trail */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3 text-xs">
            <div className="flex items-center gap-2">
              <History className="h-4 w-4 text-[#0149C5]" />
              <h2 className="text-sm font-extrabold text-[#162E6E]">Recent Checker Decisions Trail ({recentCheckerDecisions.length})</h2>
            </div>
            {recentCheckerDecisions.length === 0 ? (
              <p className="rounded-xl bg-[#F7F9FE] p-3.5 text-[#4A5878]">No maker-checker approval events logged yet.</p>
            ) : (
              <div className="space-y-1.5 max-h-60 overflow-y-auto pr-1">
                {recentCheckerDecisions.map((ev) => (
                  <div key={ev.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3.5 py-2.5">
                    <div>
                      <Badge tone="teal">{ev.action}</Badge>
                      <span className="ml-2 font-bold text-[#0F1B3D]">{ev.entity_type} ({ev.entity_id})</span>
                      {ev.reason && <span className="ml-2 text-[#4A5878]">&mdash; {ev.reason}</span>}
                    </div>
                    <span className="font-mono-num text-[10px] text-[#4A5878]">
                      {ev.actor_role} &middot; {String(ev.created_at || '').replace('T', ' ').slice(0, 16)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* SUBMODULE 3: EXCEPTIONS & RETRIES (operations:exceptions)         */}
      {/* ================================================================= */}
      {sub === 'exceptions' && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-gradient-to-r from-[#162E6E] via-[#0149C5] to-[#126430] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#7BE495]">
                  <AlertOctagon className="h-3.5 w-3.5" />
                  Operations &rsaquo; Exceptions
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Operational Exceptions, Payout Retries &amp; Expiry Watchlist
                </h1>
                <p className="mt-0.5 text-xs text-white/85">
                  Execute idempotent payroll/M-Pesa retries, resolve reconciliation breaks in place, issue departed-staff employer recovery invoices, and monitor collateral perfection &amp; 180-day expiries.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={exportExceptionsCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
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

          {/* 4 Exception-Only KPI Cards */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Failed / Returned Payouts</div>
              <div className="mt-1 font-mono-num text-2xl font-extrabold text-[#B42318]">
                {exceptions.failedPayrollLines.length + exceptions.failedInstructions.length}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Idempotent retry ready (SA-07 / PF-03)</div>
            </div>
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Recon Suspense Exposure</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#0149C5]">{formatKes(reconSuspenseCents)}</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">{exceptions.reconciliationBreaks.length} unmatched/variance break(s)</div>
            </div>
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Departed Staff Obligors</div>
              <div className="mt-1 font-mono-num text-2xl font-extrabold text-[#162E6E]">{exceptions.employerObligorAlerts.length}</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Employer recovery invoicing required</div>
            </div>
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">180-Day Expiry Watchlist</div>
              <div className="mt-1 font-mono-num text-2xl font-extrabold text-[#0149C5]">{exceptions.expiryWatchlist.length}</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Collateral perfection &amp; KYC renewals</div>
            </div>
          </div>

          {/* 1. Failed Payouts */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <AlertOctagon className="h-4 w-4 text-[#B42318]" />
                <h2 className="text-sm font-extrabold text-[#162E6E]">
                  Failed / Returned Payouts — Idempotent Retry Console ({exceptions.failedPayrollLines.length + exceptions.failedInstructions.length})
                </h2>
              </div>
              <Badge tone="teal">SA-07 / PF-03 Duplicate-Safe</Badge>
            </div>
            {exceptions.failedPayrollLines.length === 0 && exceptions.failedInstructions.length === 0 ? (
              <p className="rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-xs text-emerald-800">
                All outbound payroll lines and M-Pesa/Bank disbursement instructions have settled cleanly with zero failed retries pending.
              </p>
            ) : (
              <div className="space-y-2.5">
                {exceptions.failedPayrollLines.map((pl) => (
                  <div key={pl.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50/70 p-4 text-xs">
                    <div>
                      <div className="flex items-center gap-1.5">
                        <Badge tone="red">{pl.payout_status}</Badge>
                        <span className="font-mono-num font-bold text-[#162E6E]">{pl.batch_no}</span>
                        <span className="text-[#4A5878]">{pl.sme_name}</span>
                      </div>
                      <div className="mt-1 font-bold text-[#0F1B3D]">
                        {pl.employee_name} — <span className="font-mono-num">{formatKes(pl.net_payout_cents)}</span> ({pl.payout_channel}: {pl.payout_account})
                      </div>
                      <div className="text-[11px] text-rose-700">Reason: {pl.failure_reason || 'Provider returned payout failure'}</div>
                    </div>
                    {canApprove && pl.batch_status === 'PARTIALLY_DISBURSED' && (
                      <button
                        type="button"
                        disabled={busyId === pl.id}
                        onClick={() =>
                          runAction(pl.id, async () => {
                            await apiFetch(`/sme/payroll-batches/${pl.batch_id}/release`, { method: 'POST', body: JSON.stringify({ exceptionRetry: true }) });
                            onNotify(`Idempotent retry executed for failed line(s) in ${pl.batch_no}.`);
                            onReload();
                          })
                        }
                        className="rounded-xl bg-[#0149C5] px-3.5 py-2 font-bold text-white hover:bg-[#013A9E] disabled:opacity-50"
                      >
                        Idempotent Retry Batch
                      </button>
                    )}
                  </div>
                ))}
                {exceptions.failedInstructions.map((pi) => (
                  <div key={pi.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50/70 p-4 text-xs">
                    <div>
                      <div className="flex items-center gap-1.5">
                        <Badge tone="red">{pi.status}</Badge>
                        <Badge tone="purple">{pi.channel}</Badge>
                        <span className="font-mono-num font-bold text-[#162E6E]">{pi.source_type}</span>
                      </div>
                      <div className="mt-1 font-bold text-[#0F1B3D]">
                        {pi.counterparty_name} — <span className="font-mono-num">{formatKes(pi.amount_cents)}</span> ({pi.account_ref})
                      </div>
                    </div>
                    {caps?.canPay && hasSourceAccess('payments:outbound') && pi.direction === 'OUTBOUND' && !pi.provider_managed && ['FAILED', 'UNKNOWN'].includes(pi.status) && !['PAYROLL_LINE', 'PAYROLL_BATCH', 'AFFILIATE_COMMISSION'].includes(pi.source_type) && (
                      <button
                        type="button"
                        disabled={busyId === pi.id}
                        onClick={() =>
                          runAction(pi.id, async () => {
                            const providerRef = window.prompt('Enter the external provider reference for this completed payout.');
                            if (!providerRef?.trim()) return;
                            await apiFetch(`/finance/payments/outbound/${pi.id}/retry`, { method: 'POST', body: JSON.stringify({ providerRef }) });
                            onNotify(`Confirmed external settlement for ${pi.id}.`);
                            onReload();
                          })
                        }
                        className="rounded-xl bg-[#0149C5] px-3.5 py-2 font-bold text-white hover:bg-[#013A9E] disabled:opacity-50"
                      >
                        Confirm external settlement
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 2. Reconciliation Suspense Breaks (In-Place Modal) */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 text-[#0149C5]" />
                <h2 className="text-sm font-extrabold text-[#162E6E]">
                  Reconciliation Suspense &amp; Variance Breaks ({exceptions.reconciliationBreaks.length})
                </h2>
              </div>
              <span className="text-[11px] font-semibold text-[#4A5878]">GL 2200 Suspense Clearance</span>
            </div>
            {exceptions.reconciliationBreaks.length === 0 ? (
              <p className="rounded-xl bg-[#F7F9FE] p-3.5 text-xs text-[#4A5878]">Zero unmatched bank/M-Pesa suspense entries.</p>
            ) : (
              <div className="space-y-2.5">
                {exceptions.reconciliationBreaks.map((r) => (
                  <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#F59E0B]/40 bg-[#FFFBF2] p-4 text-xs">
                    <div>
                      <div className="flex items-center gap-1.5">
                        <Badge tone={r.match_status === 'UNMATCHED' ? 'orange' : 'gold'}>{r.match_status}</Badge>
                        <Badge tone="purple">{r.channel}</Badge>
                        <span className="font-mono-num font-bold text-[#162E6E]">{r.statement_ref}</span>
                      </div>
                      <div className="mt-1 font-bold text-[#0F1B3D]">
                        {r.counterparty} — <span className="font-mono-num">{formatKes(r.amount_cents)}</span> (Value Date: {r.value_date})
                      </div>
                      <div className="text-[11px] text-[#4A5878]">{r.notes}</div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {canAdd && (
                        <button
                          type="button"
                          disabled={busyId === `raise-${r.id}`}
                          onClick={() =>
                            raiseWorkItemFromSource({
                              queueType: 'RECONCILIATION_EXCEPTION',
                              title: `Reconcile ${r.channel} ${r.statement_ref} (${formatKes(r.amount_cents)})`,
                              description: `${r.counterparty} — ${r.notes || 'Suspense allocation required in GL 2200.'}`,
                              entityType: 'RECONCILIATION',
                              entityId: r.id,
                              priority: 'HIGH',
                              assignedRole: 'FINANCE_TREASURY',
                            })
                          }
                          className="rounded-xl border border-[#162E6E]/20 bg-white px-3 py-1.5 font-semibold text-[#162E6E] hover:border-[#0149C5] disabled:opacity-50"
                        >
                          + Raise SLA Task
                        </button>
                      )}
                      {canResolve && (
                        <button
                          type="button"
                          onClick={() => {
                            setReconResolveModal(r);
                            setReconMatchedRef(r.matched_ref || r.statement_ref);
                            setReconNotes('');
                          }}
                          className="rounded-xl bg-[#17803A] px-3 py-1.5 font-semibold text-white hover:bg-[#126430]"
                        >
                          Resolve / Match Variance
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 3. Departed Staff Employer Obligor Alerts + Recovery Invoice */}
          {exceptions.employerObligorAlerts.length > 0 && (
            <div className="rounded-2xl border border-[#F59E0B]/40 bg-[#FFF7ED] p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-extrabold text-[#162E6E]">
                  Employer Obligor Alerts — Departed Staff Salary Advances ({exceptions.employerObligorAlerts.length})
                </h2>
                <span className="text-[11px] font-semibold text-[#4A5878]">SA-04/SA-05 Indemnity Recovery</span>
              </div>
              {exceptions.employerObligorAlerts.map((sa) => (
                <div key={sa.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#1F9D45]/30 bg-white p-3.5 text-xs">
                  <div>
                    <span className="font-mono-num font-bold text-[#162E6E]">{sa.advance_no}</span> &middot;{' '}
                    <strong>{sa.sme_name}</strong> (Employer Obligor) &middot; Employee: {sa.employee_name} ({sa.employee_status}) &middot;{' '}
                    <strong className="font-mono-num">{formatKes(sa.recovery_balance_cents)}</strong>
                  </div>
                  {canAdd && (
                    <div className="flex flex-wrap items-center gap-2">
                      {sa.recovery_token ? (
                        <a href={`/invoice/${sa.recovery_token}`} target="_blank" rel="noopener noreferrer" className="rounded-lg border border-[#162E6E]/25 px-3 py-1.5 font-semibold text-[#162E6E]">View {sa.recovery_invoice_no}</a>
                      ) : hasSourceAccess('collections:employer-followups','payments:invoices') && <button
                        type="button"
                        disabled={busyId === `inv-${sa.id}`}
                        onClick={() =>
                          runAction(`inv-${sa.id}`, async () => {
                            const res = await apiFetch<{ invoice: { invoice_no: string } }>('/finance/collections/employer-followup/invoice', {
                              method: 'POST',
                              body: JSON.stringify({ salaryAdvanceId: sa.id }),
                            });
                            onNotify(`Issued employer recovery invoice ${res.invoice.invoice_no} to ${sa.sme_name}.`);
                            onReload();
                          })
                        }
                        className="inline-flex items-center gap-1 rounded-lg bg-[#162E6E] px-3 py-1.5 font-semibold text-white hover:bg-[#1E3F96] disabled:opacity-50"
                      >
                        <Receipt className="h-3 w-3" /> Generate Recovery Invoice
                      </button>}
                      <button
                        type="button"
                        disabled={busyId === `raise-${sa.id}`}
                        onClick={() =>
                          raiseWorkItemFromSource({
                            queueType: 'EMPLOYER_COLLECTIONS',
                            title: `Employer Indemnity Recovery: ${sa.sme_name} (${sa.advance_no})`,
                            description: `Employee ${sa.employee_name} (${sa.employee_status}) departed with open advance of ${formatKes(sa.recovery_balance_cents)}. Employer remains sole obligor (SA-04/SA-05).`,
                            entityType: 'SALARY_ADVANCE',
                            entityId: sa.id,
                            priority: 'CRITICAL',
                            assignedRole: 'COLLECTIONS_OFFICER',
                          })
                        }
                        className="rounded-lg bg-[#17803A] px-3 py-1.5 font-semibold text-white hover:bg-[#126430] disabled:opacity-50"
                      >
                        + Raise Critical Task
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* 4. Collateral, CAK Licence & KYC Expiry Watchlist */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 text-[#0149C5]" />
                <h2 className="text-sm font-extrabold text-[#162E6E]">
                  Collateral Perfection, CAK Licence &amp; Compliance Watchlist ({exceptions.expiryWatchlist.length})
                </h2>
              </div>
              <span className="text-[11px] font-semibold text-[#4A5878]">Perfection &amp; Expiry Monitoring</span>
            </div>
            {exceptions.expiryWatchlist.length === 0 ? (
              <p className="rounded-xl bg-[#F7F9FE] p-3.5 text-xs text-[#4A5878]">All registered collateral and KYC documents are perfected and within validity windows.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1040px] text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[10px] uppercase text-[#4A5878]">
                      <th className="px-3 py-2">Type</th>
                      <th className="px-3 py-2 min-w-[220px]">Asset / Document</th>
                      <th className="px-3 py-2 min-w-[150px]">Counterparty</th>
                      <th className="px-3 py-2">Legal / Compliance Status</th>
                      <th className="px-3 py-2 min-w-[120px]">Expiry &amp; Countdown</th>
                      <th className="px-3 py-2 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#DCE4F2]">
                    {exceptions.expiryWatchlist.map((w) => {
                      const cd = daysUntil(w.expiry_date);
                      return (
                        <tr key={`${w.kind}-${w.id}`}>
                          <td className="px-3 py-2.5 whitespace-nowrap"><Badge tone="purple">{w.category.replace(/_/g, ' ')}</Badge></td>
                          <td className="px-3 py-2.5">
                            <div className="font-bold text-[#0F1B3D]">{w.title}</div>
                            <div className="font-mono-num text-[10px] text-[#4A5878]">{w.identifier}</div>
                          </td>
                          <td className="px-3 py-2.5 font-medium">{w.counterparty}</td>
                          <td className="px-3 py-2.5"><Badge>{w.status}</Badge></td>
                          <td className="px-3 py-2.5">
                            <div className="font-mono-num">{w.expiry_date || 'N/A'}</div>
                            {w.expiry_date && <Badge tone={cd.tone}>{cd.label}</Badge>}
                          </td>
                          <td className="px-3 py-2.5 text-right">
                            {canAdd && (
                              <button
                                type="button"
                                disabled={busyId === `raise-${w.id}`}
                                onClick={() =>
                                  raiseWorkItemFromSource({
                                    queueType: 'KYC_COMPLIANCE',
                                    title: `Review ${w.category.replace(/_/g, ' ')}: ${w.title}`,
                                    description: `${w.counterparty} (${w.identifier}) flagged ${w.status}. Expiry: ${w.expiry_date || 'N/A'}.`,
                                    entityType: w.kind === 'COLLATERAL' ? 'ASSET' : 'DOCUMENT',
                                    entityId: w.id,
                                    priority: 'MEDIUM',
                                    assignedRole: 'COMPLIANCE_OFFICER',
                                  })
                                }
                                className="rounded-lg border border-[#DCE4F2] bg-[#F7F9FE] px-2.5 py-1 text-[11px] font-semibold text-[#162E6E] hover:border-[#0149C5] disabled:opacity-50"
                              >
                                + Raise Task
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* SUBMODULE 4: CONTROLS & EOD RUNBOOK (operations:controls)         */}
      {/* ================================================================= */}
      {sub === 'controls' && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-gradient-to-r from-[#071A4C] via-[#162E6E] to-[#126430] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#7BE495]">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Operations &rsaquo; End of Day
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Automated Live Controls &amp; Daily 16:00 EAT EOD Runbook
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Real-time policy verification across GL Trial Balance, Salary Advance window, cheque suspense, maturity guardrails, and daily EOD sign-off certificates.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {runbookRuns.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setPrintRunbook(runbookRuns[0])}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#17803A] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#126430]"
                  >
                    <Printer className="h-3.5 w-3.5" /> Print Latest EOD Certificate
                  </button>
                )}
                <button
                  type="button"
                  onClick={exportControlsCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> Export Controls CSV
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

          {/* 4 Governance-Only KPI Cards */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Live Controls Passing</div>
              <div className="mt-1 font-mono-num text-2xl font-extrabold text-[#17803A]">
                {summary?.controlsPassCount || 0} / {summary?.controlsTotalCount || 0}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Evaluated live from SQLite</div>
            </div>
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Today&apos;s 16:00 EAT Cut-Off</div>
              <div className="mt-1 flex items-baseline justify-between">
                <span className="font-mono-num text-lg font-extrabold text-[#162E6E]">{summary?.todayDate}</span>
                <Badge tone={summary?.signedOffToday ? 'green' : 'gold'}>
                  {summary?.signedOffToday ? 'EOD Signed' : 'EOD Pending'}
                </Badge>
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Nairobi daily close attestation</div>
            </div>
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">GL Trial Balance (DR = CR)</div>
              <div className="mt-1 flex items-baseline justify-between">
                <span className="font-mono-num text-lg font-extrabold text-[#162E6E]">{glControl?.status || 'PASS'}</span>
                <Badge tone={glControl?.status === 'PASS' ? 'teal' : 'red'}>{glControl?.status || 'PASS'}</Badge>
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">{glControl?.metric || 'Balanced'}</div>
            </div>
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Archived EOD Packs</div>
              <div className="mt-1 font-mono-num text-2xl font-extrabold text-[#0149C5]">{runbookRuns.length}</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Signed audit runbook history</div>
            </div>
          </div>

          {/* 7 Automated Live Control Checks */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-extrabold text-[#162E6E]">Automated Live Operational &amp; Regulatory Control Checks</h2>
                <p className="text-xs text-[#4A5878]">Evaluated live against SQLite General Ledger, Payroll Engine, Treasury &amp; CBK Collections rules</p>
              </div>
              <Badge tone={summary?.controlsPassCount === summary?.controlsTotalCount ? 'teal' : 'gold'}>
                <ShieldCheck className="h-3.5 w-3.5" /> {summary?.controlsPassCount} / {summary?.controlsTotalCount} Passing
              </Badge>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              {controls.map((c) => (
                <div
                  key={c.key}
                  className={`rounded-xl border p-4 text-xs ${
                    c.status === 'PASS'
                      ? 'border-emerald-200 bg-emerald-50/40'
                      : c.status === 'WARN'
                        ? 'border-[#F59E0B]/50 bg-[#FFFBF2]'
                        : 'border-rose-300 bg-rose-50/70'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-[10px] font-bold uppercase tracking-wider text-[#4A5878]">{c.category}</div>
                      <div className="mt-0.5 font-bold text-[#0F1B3D]">{c.label}</div>
                    </div>
                    <div className="shrink-0 whitespace-nowrap">
                      <Badge tone={c.status === 'PASS' ? 'teal' : c.status === 'WARN' ? 'orange' : 'red'}>
                        {c.status.replace('_', ' ')}
                      </Badge>
                    </div>
                  </div>
                  <div className="mt-2 font-mono-num text-sm font-extrabold text-[#162E6E]">{c.metric}</div>
                  <p className="mt-1 text-[11px] text-[#4A5878]">{c.detail}</p>
                  <div className="mt-2.5 flex flex-wrap items-center gap-3">
                    <span className="font-mono-num text-[10px] font-semibold text-[#4A5878]">Control Key: {c.key}</span>
                    {canAdd && c.status !== 'PASS' && (
                      <button
                        type="button"
                        disabled={busyId === `raise-${c.key}`}
                        onClick={() =>
                          raiseWorkItemFromSource({
                            queueType: 'GENERAL_OPS',
                            title: `Remediate Control (${c.key}): ${c.label}`,
                            description: `${c.metric} — ${c.detail}`,
                            entityType: 'CONTROL_CHECK',
                            entityId: c.key,
                            priority: c.status === 'ACTION_REQUIRED' ? 'CRITICAL' : 'HIGH',
                            assignedRole: 'OPERATIONS',
                          })
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-[#1F9D45]/40 bg-white px-2.5 py-1 text-[10px] font-bold text-[#B54708] hover:bg-[#17803A] hover:text-white transition disabled:opacity-50"
                      >
                        + Raise Remediation Task
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Interactive EOD Runbook Sign-Off + History */}
          <div className="grid gap-5 lg:grid-cols-12">
            <form onSubmit={handleEodSignOff} className="lg:col-span-6 rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-4 text-xs">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <ClipboardCheck className="h-4 w-4 text-[#17803A]" />
                  <h2 className="text-sm font-extrabold text-[#162E6E]">Daily EOD Control Pack Sign-Off ({summary?.todayDate})</h2>
                </div>
                {summary?.signedOffToday && <Badge tone="green">Signed Off Today</Badge>}
              </div>

              <div className="space-y-2">
                {eodChecks.map((item, idx) => (
                  <label
                    key={idx}
                    className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3 hover:border-[#0149C5]"
                  >
                    <input
                      type="checkbox"
                      checked={item.checked}
                      onChange={(e) => {
                        setReviewed(e.target.checked ? [...reviewed, item.label] : reviewed.filter(label => label !== item.label));
                      }}
                      className="mt-0.5 h-4 w-4 accent-[#162E6E]"
                    />
                    <span className="text-[#0F1B3D]">{item.label}</span>
                  </label>
                ))}
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-bold text-[#162E6E]">Operations Manager Variance Remarks</label>
                <textarea
                  rows={2}
                  value={eodRemarks}
                  onChange={(e) => setEodRemarks(e.target.value)}
                  placeholder="Note any carried-forward pending cheques, suspense items, or escalations..."
                  className="w-full rounded-xl border border-[#DCE4F2] p-2.5 text-xs focus:border-[#0149C5] focus:outline-none"
                />
              </div>

              <button
                type="submit"
                disabled={!canApprove || !eodChecks.length || !eodChecks.every(item => item.checked) || busyId === 'eod-signoff'}
                className="rc-btn-primary inline-flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-bold disabled:opacity-50"
              >
                <UserCheck className="h-4 w-4" />
                Sign Off &amp; Archive Daily EOD Control Pack
              </button>
            </form>

            <div className="lg:col-span-6 rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3 text-xs">
              <h2 className="text-sm font-extrabold text-[#162E6E]">Signed-Off EOD Runbook History ({runbookRuns.length})</h2>
              <div className="max-h-96 space-y-2.5 overflow-y-auto pr-1">
                {runbookRuns.map((rb) => (
                  <div key={rb.id} className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3.5 space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono-num font-extrabold text-[#162E6E]">{rb.run_no}</span>
                        <Badge tone={rb.overall_status === 'PASS' ? 'teal' : rb.overall_status === 'PASS_WITH_EXCEPTIONS' ? 'gold' : 'red'}>
                          {String(rb.overall_status || '').replace(/_/g, ' ')}
                        </Badge>
                      </div>
                      <button
                        type="button"
                        onClick={() => setPrintRunbook(rb)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[#DCE4F2] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#162E6E] hover:border-[#0149C5]"
                      >
                        <Printer className="h-3 w-3" /> Certificate
                      </button>
                    </div>
                    <p className="text-[#0F1B3D]">{rb.remarks}</p>
                    <div className="text-[10px] text-[#4A5878]">
                      Signed by <strong>{rb.signed_off_by}</strong> ({rb.signed_off_role}) &middot;{' '}
                      <span className="font-mono-num">{String(rb.created_at || '').replace('T', ' ').slice(0, 16)}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODAL 1: NEW OPERATIONAL TASK                                     */}
      {/* ================================================================= */}
      {newTaskOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-lg rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#162E6E]">Create Operational Work Item</h3>
              <button type="button" aria-label="Close modal" onClick={() => setNewTaskOpen(false)} className="text-[#4A5878] hover:text-[#162E6E]">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleCreateTask} className="mt-4 space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Queue</label>
                  <select
                    value={taskForm.queueType}
                    onChange={(e) => setTaskForm({ ...taskForm, queueType: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  >
                    {QUEUE_TYPES.map((qt) => (
                      <option key={qt} value={qt}>{qt.replace(/_/g, ' ')}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Priority</label>
                  <select
                    value={taskForm.priority}
                    onChange={(e) => setTaskForm({ ...taskForm, priority: e.target.value as any })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  >
                    <option value="LOW">LOW</option>
                    <option value="MEDIUM">MEDIUM</option>
                    <option value="HIGH">HIGH</option>
                    <option value="CRITICAL">CRITICAL</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Task Title</label>
                <input
                  required
                  value={taskForm.title}
                  onChange={(e) => setTaskForm({ ...taskForm, title: e.target.value })}
                  placeholder="Describe the work to be done"
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                />
              </div>

              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Instructions / Context</label>
                <textarea
                  rows={2}
                  value={taskForm.description}
                  onChange={(e) => setTaskForm({ ...taskForm, description: e.target.value })}
                  placeholder="Include required verification evidence or policy guardrail..."
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Link Type</label>
                  <select
                    value={taskForm.entityType}
                    onChange={(e) => {
                      const et = e.target.value;
                      const defaultId =
                        et === 'SME'
                          ? smesList[0]?.id || 'N/A'
                          : et === 'FACILITY'
                            ? facilitiesList[0]?.id || 'N/A'
                            : 'N/A';
                      setTaskForm({ ...taskForm, entityType: et, entityId: defaultId });
                    }}
                    className="w-full rounded-xl border border-[#DCE4F2] px-2.5 py-2"
                  >
                    <option value="GENERAL">General Operations</option>
                    <option value="SME">SME / Employer</option>
                    <option value="FACILITY">Loan Facility</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Linked Record</label>
                  {taskForm.entityType === 'SME' ? (
                    <select
                      value={taskForm.entityId}
                      onChange={(e) => setTaskForm({ ...taskForm, entityId: e.target.value })}
                      className="w-full rounded-xl border border-[#DCE4F2] px-2.5 py-2"
                    >
                      {smesList.map((s) => (
                        <option key={s.id} value={s.id}>{s.trading_name}</option>
                      ))}
                    </select>
                  ) : taskForm.entityType === 'FACILITY' ? (
                    <select
                      value={taskForm.entityId}
                      onChange={(e) => setTaskForm({ ...taskForm, entityId: e.target.value })}
                      className="w-full rounded-xl border border-[#DCE4F2] px-2.5 py-2"
                    >
                      {facilitiesList.map((f) => (
                        <option key={f.id} value={f.id}>{f.facility_no} — {f.obligor_name}</option>
                      ))}
                    </select>
                  ) : (
                    <input
                      value={taskForm.entityId}
                      onChange={(e) => setTaskForm({ ...taskForm, entityId: e.target.value })}
                      placeholder="Ref ID (optional)"
                      className="w-full rounded-xl border border-[#DCE4F2] px-2.5 py-2"
                    />
                  )}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Role</label>
                  <select
                    value={taskForm.assignedRole}
                    onChange={(e) => setTaskForm({ ...taskForm, assignedRole: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-2.5 py-2"
                  >
                    {ROLES.map((r) => (
                      <option key={r} value={r}>{r}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Assignee</label>
                  <select
                    value={taskForm.assignedTo}
                    onChange={(e) => setTaskForm({ ...taskForm, assignedTo: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-2.5 py-2"
                  >
                    <option value="">Unassigned</option>
                    {staffDirectory.map((s) => (
                      <option key={s.id} value={s.full_name}>{s.full_name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">SLA (Hours)</label>
                  <NumberField
                    type="number"
                    min={1}
                    max={720}
                    value={taskForm.slaHours}
                    onChange={(e) => setTaskForm({ ...taskForm, slaHours: Number(e.target.value) })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-2.5 py-2"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setNewTaskOpen(false)} className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]">
                  Cancel
                </button>
                <button type="submit" disabled={busyId === 'new-task'} className="rc-btn-primary rounded-xl px-4 py-2 font-bold">
                  Create Work Item
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODAL 2: RESOLVE WORK ITEM                                        */}
      {/* ================================================================= */}
      {resolveModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#162E6E]">Resolve Operational Task</h3>
              <button type="button" aria-label="Close modal" onClick={() => setResolveModal(null)} className="text-[#4A5878] hover:text-[#162E6E]">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleResolveSubmit} className="mt-4 space-y-3 text-xs">
              <div className="rounded-xl bg-[#F7F9FE] p-3 font-bold text-[#162E6E]">{resolveModal.title}</div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Resolution Evidence &amp; Notes (Audited)</label>
                <textarea
                  required
                  rows={3}
                  value={resolveNotes}
                  onChange={(e) => setResolveNotes(e.target.value)}
                  placeholder="Describe verification completed, reference numbers, or approval decision..."
                  className="w-full rounded-xl border border-[#DCE4F2] p-2.5"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setResolveModal(null)} className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]">
                  Cancel
                </button>
                <button type="submit" disabled={busyId === resolveModal.id} className="rounded-xl bg-[#17803A] px-4 py-2 font-bold text-white hover:bg-[#126430]">
                  <CheckCircle2 className="mr-1 inline h-3.5 w-3.5" /> Confirm Resolution
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODAL 3: IN-PLACE RECON VARIANCE RESOLUTION                       */}
      {/* ================================================================= */}
      {reconResolveModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#162E6E]">
                Resolve Reconciliation Break — {reconResolveModal.statement_ref}
              </h3>
              <button type="button" aria-label="Close modal" onClick={() => setReconResolveModal(null)} className="text-[#4A5878]">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleResolveReconSubmit} className="mt-4 space-y-3 text-xs">
              <div className="rounded-xl bg-[#FFFBF2] border border-[#F59E0B]/30 p-3">
                <div className="font-bold text-[#162E6E]">{reconResolveModal.counterparty}</div>
                <div className="mt-0.5 font-mono-num text-[11px] text-[#4A5878]">
                  {reconResolveModal.channel} &middot; {formatKes(reconResolveModal.amount_cents)} &middot; Value Date {reconResolveModal.value_date}
                </div>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Matched Facility / Receipt / GL Ref</label>
                <input
                  value={reconMatchedRef}
                  onChange={(e) => setReconMatchedRef(e.target.value)}
                  placeholder="e.g., RCP-2026-004 or FAC-WC-2026-002"
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Mandatory Variance Resolution Notes</label>
                <textarea
                  required
                  rows={3}
                  value={reconNotes}
                  onChange={(e) => setReconNotes(e.target.value)}
                  placeholder="Confirm sender bank/Paybill trace and suspense clearance rationale..."
                  className="w-full rounded-xl border border-[#DCE4F2] p-2.5"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setReconResolveModal(null)} className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]">
                  Cancel
                </button>
                <button type="submit" disabled={busyId === `recon-${reconResolveModal.id}`} className="rounded-xl bg-[#17803A] px-4 py-2 font-bold text-white hover:bg-[#126430]">
                  <CheckCircle2 className="mr-1 inline h-3.5 w-3.5" /> Confirm Match &amp; Resolve
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODAL 4: PRINTABLE EOD CONTROL PACK CERTIFICATE                   */}
      {/* ================================================================= */}
      {printRunbook && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
          <div className="print-document max-h-[90vh] print:max-h-none w-full max-w-2xl overflow-y-auto print:overflow-visible rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl text-xs space-y-4">
            <div className="flex items-start justify-between border-b-2 border-[#162E6E] pb-3">
              <div>
                <div className="text-[10px] font-bold uppercase tracking-widest text-[#0149C5]">MKASH Limited &middot; Operations Control Pack</div>
                <h3 className="font-display text-lg font-extrabold text-[#162E6E]">{printRunbook.run_no} — EOD Audit Certificate</h3>
                <div className="text-[11px] text-[#4A5878]">
                  Date: {printRunbook.run_date} (Africa/Nairobi) &middot; Signed By: {printRunbook.signed_off_by} ({printRunbook.signed_off_role})
                </div>
              </div>
              <div className="flex items-center gap-2 print:hidden">
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="inline-flex items-center gap-1 rounded-xl bg-[#162E6E] px-3 py-1.5 font-semibold text-white hover:bg-[#1E3F96]"
                >
                  <Printer className="h-3.5 w-3.5" /> Print / PDF
                </button>
                <button type="button" aria-label="Close EOD certificate" onClick={() => setPrintRunbook(null)} className="text-[#4A5878] hover:text-[#162E6E]">
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="space-y-2">
              <div className="font-bold text-[#162E6E]">Automated Control Checks Snapshot</div>
              {(printRunbook.checks || []).map((c: any, i: number) => (
                <div key={i} className="flex items-center justify-between rounded-lg border border-[#DCE4F2] px-3 py-2">
                  <span>{c.label}</span>
                  <div className="flex items-center gap-2">
                    {c.metric && <span className="font-mono-num text-[11px] text-[#4A5878]">{c.metric}</span>}
                    <Badge tone={c.status === 'PASS' ? 'teal' : c.status === 'WARN' ? 'orange' : 'red'}>{c.status}</Badge>
                  </div>
                </div>
              ))}
            </div>

            <div className="space-y-2">
              <div className="font-bold text-[#162E6E]">Operations Manager Manual Checklist</div>
              {(printRunbook.manual_checklist || []).map((m: any, i: number) => (
                <div key={i} className="flex items-center gap-2 rounded-lg bg-[#F7F9FE] px-3 py-2">
                  <FileCheck2 className={`h-3.5 w-3.5 ${m.checked ? 'text-[#17803A]' : 'text-[#B42318]'}`} />
                  <span>{m.label}</span>
                </div>
              ))}
            </div>

            <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
              <div className="font-bold text-[#162E6E]">Sign-Off Remarks</div>
              <p className="mt-1 text-[#0F1B3D]">{printRunbook.remarks}</p>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODAL 5: INLINE CREDIT COMMITTEE DECISION                         */}
      {/* ================================================================= */}
      {creditDecisionModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#162E6E]">
                Credit Decision — {creditDecisionModal.application_no}
              </h3>
              <button type="button" aria-label="Close credit decision modal" onClick={() => setCreditDecisionModal(null)} className="text-[#4A5878] hover:text-[#162E6E]">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleCreditDecision} className="mt-4 space-y-3 text-xs">
              <div className="rounded-xl bg-[#F7F9FE] p-3">
                <div className="font-bold text-[#162E6E]">{creditDecisionModal.borrower_name}</div>
                <div className="mt-0.5 text-[11px] text-[#4A5878]">
                  {creditDecisionModal.product_family.replace(/_/g, ' ')} &middot;{' '}
                  <strong className="font-mono-num">{formatKes(creditDecisionModal.requested_amount_cents)}</strong> &middot;{' '}
                  <strong>
                    {creditDecisionModal.risk_score !== null && creditDecisionModal.risk_score !== undefined
                      ? `Score ${creditDecisionModal.risk_score}/100 (${creditDecisionModal.risk_grade})`
                      : `Policy Status: ${creditDecisionModal.risk_grade || 'EXEMPT'}`}
                  </strong>
                </div>
              </div>

              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Committee Decision</label>
                <select
                  value={creditDecisionForm.decision}
                  onChange={(e) => setCreditDecisionForm({ ...creditDecisionForm, decision: e.target.value as any })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                >
                  <option value="APPROVE">APPROVE (Create Active Facility)</option>
                  <option value="CONDITIONALLY_APPROVE">CONDITIONALLY APPROVE</option>
                  <option value="DECLINE">DECLINE</option>
                </select>
              </div>

              {creditDecisionModal.product_family==='INDIVIDUAL_LOAN'&&<IndividualQuote amount={creditDecisionModal.requested_amount_cents} days={creditDecisionModal.tenor_days} rate={creditDecisionModal.submission_interest_bps}/>}
              {creditDecisionForm.decision === 'APPROVE' && creditDecisionModal.product_family !== 'PAYROLL_FINANCING' && (
                <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-2.5">
                  <input
                    type="checkbox"
                    disabled={creditDecisionModal.product_family==='INDIVIDUAL_LOAN'&&creditDecisionForm.disburseImmediately}
                    checked={creditDecisionForm.disburseImmediately}
                    onChange={(e) => setCreditDecisionForm({ ...creditDecisionForm, disburseImmediately: e.target.checked })}
                    className="h-4 w-4 accent-[#162E6E]"
                  />
                  <span>Disburse immediately upon approval (posts balanced GL &amp; outbound instruction)</span>
                </label>
              )}

              {creditDecisionForm.decision === 'APPROVE' && creditDecisionForm.disburseImmediately && (
                <PayoutNote />
              )}
              {creditDecisionForm.decision === 'APPROVE' && canBackdate(creditDecisionModal) &&
                <><LoanDateField value={creditDecisionForm.loanDate} onChange={(loanDate) => setCreditDecisionForm({ ...creditDecisionForm, loanDate })} />
                <LoanTermsFields value={creditDecisionForm.terms} onChange={(terms) => setCreditDecisionForm({ ...creditDecisionForm, terms })} standard={creditDecisionModal.terms} note={TERMS_NOTE} />
                {hasRepaymentDay(creditDecisionModal) && <LoanRepaymentDay value={creditDecisionForm.repaymentDay} onChange={(repaymentDay) => setCreditDecisionForm({ ...creditDecisionForm, repaymentDay })} />}</>}
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Mandatory Decision Rationale (Audited)</label>
                <textarea
                  required
                  rows={3}
                  value={creditDecisionForm.rationale}
                  onChange={(e) => setCreditDecisionForm({ ...creditDecisionForm, rationale: e.target.value })}
                  placeholder="Enter underwriting rationale, collateral/cashflow comfort, or conditions precedent..."
                  className="w-full rounded-xl border border-[#DCE4F2] p-2.5"
                />
              </div>

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setCreditDecisionModal(null)}
                  className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busyId === `decide-${creditDecisionModal.id}`}
                  className={`rounded-xl px-4 py-2 font-bold text-white ${
                    creditDecisionForm.decision === 'DECLINE'
                      ? 'bg-[#B42318] hover:bg-[#8F1A12]'
                      : 'bg-[#17803A] hover:bg-[#126430]'
                  }`}
                >
                  Confirm {creditDecisionForm.decision.replace(/_/g, ' ')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
