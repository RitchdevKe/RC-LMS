import React, { useEffect, useMemo, useState } from 'react';
import { useInitiatorMayApprove } from '../../hooks/useApprovalControls';
import {
  AlertOctagon,
  BellRing,
  CheckCircle2,
  ClipboardList,
  Clock,
  Download,
  ExternalLink,
  Kanban,
  LifeBuoy,
  Mail,
  MessageCircle,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Send,
  Smartphone,
  Table2,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { Badge } from '../../components/common/Badge';

export interface SupportHubPayload {
  caseOptions: Array<{ id: string; case_no: string; subject?: string; requester_id?: string }>;
  cases: any[];
  communications: any[];
  tasks: any[];
  directory: Array<{
    id: string;
    type: string;
    portal: string;
    smeId?: string;
    name: string;
    phone: string;
    email: string;
    extra: string;
  }>;
  segments: Array<{ key: string; label: string; count: number }>;
  staffDirectory: Array<{ id: string; full_name: string; role: string; email: string }>;
  bulkRequests?: Array<{
    id: string;
    channel: string;
    audience_segment: string;
    subject?: string | null;
    message_body: string;
    recipient_count: number;
    requested_by: string;
    requested_by_name: string;
    requested_at: string;
  }>;
  summary: {
    openCases: number;
    inProgressCases: number;
    escalatedCases: number;
    resolvedCases: number;
    totalComms: number;
    totalRecipientsReached: number;
    tasksReceived: number;
    tasksInProgress: number;
    tasksEscalated: number;
    tasksRejected: number;
    tasksCompleted: number;
  };
}

interface SupportModuleProps {
  activeNav: string;
  supportData: SupportHubPayload;
  user?: {
    userId?: string;
    access?: {
      capabilities?: {
        canAdd?: boolean;
        canEdit?: boolean;
        canApprove?: boolean;
        canResolve?: boolean;
      };
    };
  } | null;
  onReload: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

function communicationStatus(c: { channel: string; status: string }) {
  if (c.channel !== 'IN_APP' && c.status === 'SENT') return 'Delivery unconfirmed';
  if (c.channel !== 'IN_APP' && c.status === 'QUEUED') return 'Ready for external dispatch';
  if (c.channel === 'IN_APP' && c.status === 'SENT') return 'Posted to inbox';
  if (c.channel === 'IN_APP' && c.status === 'PARTIAL') return 'Partially posted';
  return c.status;
}

const TEMPLATES = [
  {
    key: 'SA_WINDOW_OPEN',
    label: 'Salary Advance Window Reminder',
    subject: 'MKASH Salary Advance Window Reminder',
    body: 'Dear {{name}}, please check your Employee Portal for your salary advance request window, available amount and current fees.',
  },
  {
    key: 'PAYROLL_MATURITY',
    label: 'Payroll Overdraft Maturity Reminder',
    subject: 'Upcoming Payroll Overdraft Maturity Reminder',
    body: 'Hello {{name}}, please review your payroll financing drawdown in the SME Portal for its maturity date, balance and payment instructions.',
  },
  {
    key: 'PAYMENT_CONFIRMED',
    label: 'Repayment Receipt Confirmation',
    subject: 'MKASH Repayment Received',
    body: 'Dear {{name}}, we confirm receipt and allocation of your repayment to your MKASH facility. Thank you for partnering with MKASH.',
  },
  {
    key: 'KYC_FOLLOWUP',
    label: 'KYC / Risk Document Follow-Up',
    subject: 'Action Required: Pending Verification Document',
    body: 'Hello {{name}}, kindly upload your latest CR12 / KRA TCC or 12-month Bank & M-Pesa statement via your portal to finalize credit underwriting.',
  },
];

type TaskStage = 'RECEIVED' | 'IN_PROGRESS' | 'ESCALATED' | 'REJECTED' | 'COMPLETED';

const TASK_STATUSES: Array<{
  key: TaskStage;
  label: string;
  hint: string;
  tone: 'purple' | 'gold' | 'red' | 'magenta' | 'teal';
  accentClass: string;
}> = [
  { key: 'RECEIVED', label: 'Received', hint: 'Awaiting triage & pickup', tone: 'purple', accentClass: 'border-t-[#310264]' },
  { key: 'IN_PROGRESS', label: 'On Progress', hint: 'Actively being actioned', tone: 'gold', accentClass: 'border-t-[#FE9A02]' },
  { key: 'ESCALATED', label: 'Escalated', hint: 'Requires senior review', tone: 'red', accentClass: 'border-t-[#F86805]' },
  { key: 'REJECTED', label: 'Rejected', hint: 'Returned / declined with reason', tone: 'magenta', accentClass: 'border-t-[#A30653]' },
  { key: 'COMPLETED', label: 'Completed', hint: 'Verified & closed', tone: 'teal', accentClass: 'border-t-[#087F8C]' },
];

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

function caseTone(status: string): 'orange' | 'gold' | 'red' | 'teal' | 'slate' {
  if (status === 'OPEN') return 'orange';
  if (status === 'IN_PROGRESS') return 'gold';
  if (status === 'ESCALATED') return 'red';
  if (status === 'RESOLVED') return 'teal';
  return 'slate';
}

function priorityTone(priority: string): 'red' | 'orange' | 'gold' | 'slate' {
  if (priority === 'CRITICAL') return 'red';
  if (priority === 'HIGH') return 'orange';
  if (priority === 'MEDIUM') return 'gold';
  return 'slate';
}

function taskTone(status: string): 'purple' | 'gold' | 'red' | 'magenta' | 'teal' {
  return TASK_STATUSES.find((t) => t.key === status)?.tone || 'purple';
}

function formatStamp(value?: string) {
  if (!value) return '—';
  return String(value).replace('T', ' ').slice(0, 16);
}

function todayNairobiPlusDaysISO(days = 0): string {
  const nowNairobi = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi' }).format(new Date());
  if (!days) return nowNairobi;
  const d = new Date(`${nowNairobi}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export const SupportModule: React.FC<SupportModuleProps> = ({
  activeNav,
  supportData,
  user,
  onReload,
  onNotify,
  onError,
}) => {
  const caps = user?.access?.capabilities;
  const canAdd = caps ? Boolean(caps.canAdd) : true;
  const canEdit = caps ? Boolean(caps.canEdit) : true;
  const canResolve = caps ? Boolean(caps.canResolve) : true;
  const canApprove = caps ? Boolean(caps.canApprove) : true;
  const navSub = activeNav.split(':')[1] || 'cases';
  const sub: 'cases' | 'communications' | 'tasks' =
    navSub === 'communications' ? 'communications' : navSub === 'tasks' ? 'tasks' : 'cases';

  const cases = supportData.cases || [];
  const communications = supportData.communications || [];
  const tasks = supportData.tasks || [];
  const directory = supportData.directory || [];
  const segments = supportData.segments || [];
  const staffDirectory = supportData.staffDirectory || [];
  const summary = supportData.summary;

  const [busyId, setBusyId] = useState<string | null>(null);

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

  // ==================== CASES STATE ====================
  const [caseSearch, setCaseSearch] = useState('');
  const [casePortalFilter, setCasePortalFilter] = useState('ALL');
  const [caseStatusFilter, setCaseStatusFilter] = useState('ALL');
  const [casePriorityFilter, setCasePriorityFilter] = useState('ALL');
  const [selectedCaseId, setSelectedCaseId] = useState('');
  const [caseReplyText, setCaseReplyText] = useState('');
  const [caseReplyInternal, setCaseReplyInternal] = useState(false);

  const [newCaseOpen, setNewCaseOpen] = useState(false);
  const [newCaseForm, setNewCaseForm] = useState({
    contactId: '',
    category: 'GENERAL',
    priority: 'MEDIUM',
    subject: '',
    description: '',
  });

  // ==================== COMMUNICATIONS STATE ====================
  const [commMode, setCommMode] = useState<'INDIVIDUAL' | 'BULK'>('INDIVIDUAL');
  const [commChannel, setCommChannel] = useState<'SMS' | 'WHATSAPP' | 'EMAIL' | 'IN_APP'>('WHATSAPP');
  const [commSegment, setCommSegment] = useState(segments[0]?.key || 'ALL_SMES');
  const [commContactSearch, setCommContactSearch] = useState('');
  const [selectedContactId, setSelectedContactId] = useState(directory[0]?.id || '');
  const [customRecipient, setCustomRecipient] = useState({ name: '', phone: '', email: '' });
  const [useCustomRecipient, setUseCustomRecipient] = useState(false);
  const [commTemplateKey, setCommTemplateKey] = useState('');
  const [commSubject, setCommSubject] = useState('');
  const [commBody, setCommBody] = useState('');
  const [commCaseId, setCommCaseId] = useState('');
  const [inspectedComm, setInspectedComm] = useState('');
  const [commSearch, setCommSearch] = useState('');
  const [commFilterChannel, setCommFilterChannel] = useState('ALL');
  const [commFilterMode, setCommFilterMode] = useState('ALL');
  const [smsStatus, setSmsStatus] = useState<{
    isLiveConfigured: boolean;
    shortcode: string;
    creditBalance: number | null;
    statusMessage: string;
  } | null>(null);

  const loadSmsStatus = async () => {
    try {
      const res = await apiFetch<{
        isLiveConfigured: boolean;
        shortcode: string;
        creditBalance: number | null;
        statusMessage: string;
      }>('/operations/communications/sms-status');
      setSmsStatus(res);
    } catch {
      // ignore if restricted
    }
  };

  useEffect(() => {
    if (sub === 'communications') {
      loadSmsStatus();
    }
  }, [sub]);

  // ==================== TASKS STATE ====================
  const [taskSearch, setTaskSearch] = useState('');
  const [taskStatusFilter, setTaskStatusFilter] = useState<string>('ALL');
  const [taskPriorityFilter, setTaskPriorityFilter] = useState('ALL');
  const [taskViewMode, setTaskViewMode] = useState<'KANBAN' | 'TABLE'>('KANBAN');
  const [inspectedTaskId, setInspectedTaskId] = useState<string | null>(null);
  const [taskNoteBody, setTaskNoteBody] = useState('');

  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [taskForm, setTaskForm] = useState({
    title: '',
    description: '',
    category: 'CUSTOMER_SUPPORT',
    priority: 'HIGH' as 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL',
    status: 'RECEIVED' as TaskStage,
    assignedTo: '',
    linkedCaseId: '',
    statusReason: '',
    department: 'Support Desk',
    linkedEntityLabel: '',
    dueDate: todayNairobiPlusDaysISO(3),
  });

  const [transitionModal, setTransitionModal] = useState<{
    task: any;
    targetStatus: 'ESCALATED' | 'REJECTED';
  } | null>(null);
  const bulkSelfOk = useInitiatorMayApprove('BULK_MESSAGE');
  const [transitionReason, setTransitionReason] = useState('');

  // ==================== DERIVED DATA ====================
  const caseStats = useMemo(() => {
    const open = summary?.openCases ?? cases.filter((c) => c.status === 'OPEN').length;
    const inProgress = summary?.inProgressCases ?? cases.filter((c) => c.status === 'IN_PROGRESS').length;
    const escalated = summary?.escalatedCases ?? cases.filter((c) => c.status === 'ESCALATED').length;
    const resolvedClosed =
      summary?.resolvedCases ?? cases.filter((c) => c.status === 'RESOLVED' || c.status === 'CLOSED').length;
    return { open, inProgress, escalated, resolvedClosed };
  }, [cases, summary]);

  const filteredCases = useMemo(() => {
    const q = caseSearch.trim().toLowerCase();
    return cases.filter((c) => {
      if (casePortalFilter !== 'ALL' && c.portal !== casePortalFilter) return false;
      if (caseStatusFilter === 'RESOLVED_OR_CLOSED') {
        if (c.status !== 'RESOLVED' && c.status !== 'CLOSED') return false;
      } else if (caseStatusFilter !== 'ALL' && c.status !== caseStatusFilter) {
        return false;
      }
      if (casePriorityFilter !== 'ALL' && c.priority !== casePriorityFilter) return false;
      if (q && !`${c.case_no} ${c.subject} ${c.requester_name} ${c.category} ${c.assigned_to || ''}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [cases, caseSearch, casePortalFilter, caseStatusFilter, casePriorityFilter]);

  const selectedCase = useMemo(
    () => filteredCases.find((c) => c.id === selectedCaseId) || filteredCases[0] || null,
    [filteredCases, selectedCaseId]
  );

  useEffect(() => {
    setCaseReplyText('');
    setCaseReplyInternal(false);
  }, [selectedCase?.id]);

  const filteredDirectory = useMemo(() => {
    const q = commContactSearch.trim().toLowerCase();
    return directory.filter((d) => {
      if (!q) return true;
      return `${d.name} ${d.phone} ${d.email} ${d.extra} ${d.type} ${d.portal}`.toLowerCase().includes(q);
    });
  }, [directory, commContactSearch]);

  const selectedContact = useMemo(
    () => filteredDirectory.find((d) => d.id === selectedContactId) || filteredDirectory[0] || null,
    [filteredDirectory, selectedContactId]
  );

  const matchingCases = commMode === 'INDIVIDUAL' && !useCustomRecipient && selectedContact
    ? (supportData.caseOptions || []).filter(c => c.requester_id === selectedContact.id) : [];
  const linkedCaseId = matchingCases.find(c => c.id === commCaseId)?.id;

  const commsStats = useMemo(() => {
    const inApp = communications.filter((c) => c.channel === 'IN_APP').length;
    const external = communications.filter((c) => c.channel !== 'IN_APP').length;
    const recipients =
      summary?.totalRecipientsReached ??
      communications.reduce((acc, c) => acc + Number(c.recipient_count || 0), 0);
    return {
      total: communications.length,
      recipients,
      inApp,
      external,
    };
  }, [communications, summary]);

  const filteredComms = useMemo(() => {
    const q = commSearch.trim().toLowerCase();
    return communications.filter((c) => {
      if (commFilterChannel === 'EXTERNAL') {
        if (c.channel === 'IN_APP') return false;
      } else if (commFilterChannel !== 'ALL' && c.channel !== commFilterChannel) {
        return false;
      }
      if (commFilterMode !== 'ALL' && c.mode !== commFilterMode) return false;
      if (
        q &&
        !`${c.comm_no} ${c.subject || ''} ${c.message_body || ''} ${c.audience_segment || ''} ${c.sent_by || ''} ${c.linked_case_no || ''} ${(c.recipients || []).map((r: any) => [r.name, r.sourceId, r.destination].join(' ')).join(' ')}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [communications, commFilterChannel, commFilterMode, commSearch]);

  const previewRecipientName = useMemo(() => {
    if (commMode === 'BULK') {
      const seg = segments.find((s) => s.key === commSegment);
      return seg ? `${seg.label} Recipient` : 'Valued Customer';
    }
    if (useCustomRecipient) return customRecipient.name.trim() || 'Customer';
    return selectedContact?.name || 'Customer';
  }, [commMode, commSegment, segments, useCustomRecipient, customRecipient.name, selectedContact]);

  const previewBody = useMemo(() => {
    return (commBody || '').replace(/\{\{name\}\}/g, previewRecipientName);
  }, [commBody, previewRecipientName]);

  const smsLength = Array.from(previewBody).length;
  const basicSms = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
  const extendedSms = "^{}\\[~]|€\f";
  const unicodeSms = Array.from(previewBody).some(char => !basicSms.includes(char) && !extendedSms.includes(char));
  const smsUnits = unicodeSms ? previewBody.length : Array.from(previewBody).reduce((n, char) => n + (extendedSms.includes(char) ? 2 : 1), 0);
  const smsSegments = smsUnits <= (unicodeSms ? 70 : 160) ? 1 : Math.ceil(smsUnits / (unicodeSms ? 67 : 153));

  const taskStageCounts = useMemo(() => {
    return {
      RECEIVED: summary?.tasksReceived ?? tasks.filter((t) => t.status === 'RECEIVED').length,
      IN_PROGRESS: summary?.tasksInProgress ?? tasks.filter((t) => t.status === 'IN_PROGRESS').length,
      ESCALATED: summary?.tasksEscalated ?? tasks.filter((t) => t.status === 'ESCALATED').length,
      REJECTED: summary?.tasksRejected ?? tasks.filter((t) => t.status === 'REJECTED').length,
      COMPLETED: summary?.tasksCompleted ?? tasks.filter((t) => t.status === 'COMPLETED').length,
    };
  }, [tasks, summary]);

  const filteredTasks = useMemo(() => {
    const q = taskSearch.trim().toLowerCase();
    return tasks.filter((t) => {
      if (taskStatusFilter !== 'ALL' && t.status !== taskStatusFilter) return false;
      if (taskPriorityFilter !== 'ALL' && t.priority !== taskPriorityFilter) return false;
      if (
        q &&
        !`${t.task_no} ${t.title} ${t.assigned_to || ''} ${t.department || ''} ${t.linked_entity_label || ''} ${t.linked_case_no || ''} ${t.status_reason || ''}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [tasks, taskSearch, taskStatusFilter, taskPriorityFilter]);

  const inspectedTask = useMemo(
    () => tasks.find((t) => t.id === inspectedTaskId) || null,
    [tasks, inspectedTaskId]
  );

  // ==================== CASES HANDLERS ====================
  const handleCreateCase = async (e: React.FormEvent) => {
    e.preventDefault();
    const contact = directory.find((d) => d.id === newCaseForm.contactId);
    if (!contact) return onError('Select a registered requester.');
    await runAction('new-case', async () => {
      const res = await apiFetch<{ caseItem: any }>('/operations/support-cases', {
        method: 'POST',
        body: JSON.stringify({
          category: newCaseForm.category,
          priority: newCaseForm.priority,
          subject: newCaseForm.subject,
          description: newCaseForm.description,
          portal: contact?.portal || 'SME',
          requesterType: contact?.type || 'SME',
          requesterId: contact?.id,
          requesterName: contact?.name,
        }),
      });
      setNewCaseOpen(false);
      setCaseSearch('');
      setCasePortalFilter('ALL');
      setCaseStatusFilter('ALL');
      setCasePriorityFilter('ALL');
      setNewCaseForm({ ...newCaseForm, subject: '', description: '' });
      if (res.caseItem?.id) setSelectedCaseId(res.caseItem.id);
      onNotify(`Logged support case ${res.caseItem.case_no}.`);
      onReload();
    });
  };

  const handlePatchCase = async (caseId: string, patch: Record<string, unknown>, msg: string) => {
    await runAction(caseId, async () => {
      const resolve = patch.status === 'RESOLVED';
      await apiFetch(`/operations/support-cases/${caseId}${resolve ? '/resolve' : ''}`, {
        method: resolve ? 'POST' : 'PATCH',
        body: JSON.stringify(patch),
      });
      onNotify(msg);
      onReload();
    });
  };

  const handlePostCaseMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCase || !caseReplyText.trim()) return;
    await runAction(`msg-${selectedCase.id}`, async () => {
      const reply = await apiFetch<{ notificationId?: string }>(`/operations/support-cases/${selectedCase.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          body: caseReplyText.trim(),
          isInternal: caseReplyInternal,
          channel: caseReplyInternal ? 'INTERNAL' : 'PORTAL',
        }),
      });
      setCaseReplyText('');
      onNotify(caseReplyInternal ? 'Logged internal agent note.' : reply.notificationId ? `Posted reply and notified ${selectedCase.requester_name}.` : `Recorded reply for ${selectedCase.requester_name}. No linked portal mailbox is available.`);
      onReload();
    });
  };

  const exportCasesCsv = () => {
    downloadCsv(
      'ritch-capital-support-cases.csv',
      ['Case No', 'Case ID', 'Portal', 'Requester ID', 'Opened By User ID', 'Requester', 'Category', 'Priority', 'Status', 'Assignee', 'Subject', 'Created At'],
      filteredCases.map((c) => [
        c.case_no,
        c.id,
        c.portal,
        c.requester_id,
        c.created_by_user_id || '',
        c.requester_name,
        c.category,
        c.priority,
        c.status,
        c.assigned_to || 'Unassigned',
        c.subject,
        formatStamp(c.created_at),
      ])
    );
  };

  // ==================== COMMUNICATIONS HANDLERS ====================
  const handleSendCommunication = async (e: React.FormEvent) => {
    e.preventDefault();
    const rec = useCustomRecipient
      ? [{ name: customRecipient.name, phone: customRecipient.phone, email: customRecipient.email, portal: 'SME' }]
      : selectedContact
        ? [
            {
              id: selectedContact.id,
              name: selectedContact.name,
              phone: selectedContact.phone,
              email: selectedContact.email,
              portal: selectedContact.portal,
              smeId: selectedContact.smeId,
            },
          ]
        : [];

    await runAction('send-comm', async () => {
      const res = await apiFetch<{ communication?: any; pendingApproval?: boolean; message?: string }>('/operations/communications/send', {
        method: 'POST',
        body: JSON.stringify({
          mode: commMode,
          channel: commChannel,
          audienceSegment: commMode === 'BULK' ? commSegment : undefined,
          recipients: commMode === 'INDIVIDUAL' ? rec : undefined,
          subject: commSubject,
          messageBody: commBody,
          templateKey: commTemplateKey || undefined,
          linkedCaseId,
        }),
      });
      if (res.pendingApproval) {
        setCommTemplateKey('');
        setCommSubject('');
        setCommBody('');
        onNotify(res.message || 'Bulk message sent to a different approver. Nothing has been sent yet.');
        onReload();
        return;
      }
      setInspectedComm(res.communication.id);
      setCommTemplateKey('');
      setCommSubject('');
      setCommFilterMode('ALL');
      setCommFilterChannel('ALL');
      setCommSearch('');
      setCommBody('');
      onNotify(
        `${res.communication.comm_no}: ${communicationStatus(res.communication)} for ${res.communication.recipient_count} recipient(s).`
      );
      onReload();
    });
  };

  const decideBulk = async (requestId: string, decision: 'APPROVE' | 'REJECT') => {
    let notes: string | undefined;
    if (decision === 'REJECT') {
      const reason = window.prompt('Reason for rejecting this bulk message');
      if (!reason || !reason.trim()) return;
      notes = reason.trim();
    } else if (!window.confirm('Send this bulk message now? It goes to every recipient in the segment.')) {
      return;
    }
    await runAction(`bulk-${requestId}`, async () => {
      const res = await apiFetch<{ communication?: any; pendingApproval?: boolean; message?: string }>(`/operations/communications/bulk-requests/${requestId}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision, notes }),
      });
      onNotify(res.pendingApproval ? res.message || 'Approval recorded.' : decision === 'APPROVE' && res.communication
        ? `${res.communication.comm_no}: ${communicationStatus(res.communication)} for ${res.communication.recipient_count} recipient(s).`
        : 'Bulk message rejected. Nothing was sent.');
      onReload();
    });
  };

  const exportCommsCsv = () => {
    downloadCsv(
      'ritch-capital-communications-log.csv',
      ['Ref', 'Case', 'Mode', 'Channel', 'Audience/Segment', 'Recipients', 'Recipient sources', 'Subject', 'Status', 'Recorded By', 'Timestamp'],
      filteredComms.map((c) => [
        c.comm_no,
        c.linked_case_no || '',
        c.mode,
        c.channel,
        c.audience_segment || c.recipients?.[0]?.name || '',
        c.recipient_count,
        (c.recipients || []).map((r: any) => [r.name, r.sourceId, r.notificationId, r.issue].filter(Boolean).join(' / ')).join(' | '),
        c.subject || '',
        communicationStatus(c),
        c.sent_by,
        formatStamp(c.created_at),
      ])
    );
  };

  // ==================== TASKS HANDLERS ====================
  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    await runAction('new-task', async () => {
      const res = await apiFetch<{ task: any }>('/operations/support-tasks', {
        method: 'POST',
        body: JSON.stringify(taskForm),
      });
      setNewTaskOpen(false);
      setTaskForm({
        ...taskForm,
        title: '',
        description: '',
        linkedEntityLabel: '',
        linkedCaseId: '',
        statusReason: '',
        status: 'RECEIVED',
      });
      if (res.task?.id) { setTaskNoteBody(''); setInspectedTaskId(res.task.id); }
      onNotify(`Support task ${res.task.task_no} logged in status ${res.task.status}.`);
      onReload();
    });
  };

  const handleTaskStatusChange = async (task: any, nextStatus: TaskStage) => {
    if (nextStatus === 'ESCALATED' || nextStatus === 'REJECTED') {
      setTransitionModal({ task, targetStatus: nextStatus });
      setTransitionReason('');
      return;
    }
    await runAction(task.id, async () => {
      await apiFetch(`/operations/support-tasks/${task.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: nextStatus }),
      });
      onNotify(`Task ${task.task_no} moved to ${TASK_STATUSES.find((s) => s.key === nextStatus)?.label || nextStatus}.`);
      onReload();
    });
  };

  const handleConfirmTransition = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!transitionModal) return;
    await runAction(transitionModal.task.id, async () => {
      await apiFetch(`/operations/support-tasks/${transitionModal.task.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: transitionModal.targetStatus,
          statusReason: transitionReason,
        }),
      });
      setTransitionModal(null);
      setTransitionReason('');
      onNotify(`Task ${transitionModal.task.task_no} marked ${transitionModal.targetStatus}.`);
      onReload();
    });
  };

  const handleAddTaskNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inspectedTask || !taskNoteBody.trim()) return;
    await runAction(`tnote-${inspectedTask.id}`, async () => {
      await apiFetch(`/operations/support-tasks/${inspectedTask.id}/notes`, {
        method: 'POST',
        body: JSON.stringify({ body: taskNoteBody.trim() }),
      });
      setTaskNoteBody('');
      onNotify('Task progress note logged.');
      onReload();
    });
  };

  const exportTasksCsv = () => {
    downloadCsv(
      'ritch-capital-support-tasks.csv',
      ['Task No', 'Title', 'Category', 'Priority', 'Status', 'Assignee', 'Department', 'Entity', 'Case No', 'Due Date', 'Status Reason'],
      filteredTasks.map((t) => [
        t.task_no,
        t.title,
        t.category,
        t.priority,
        t.status,
        t.assigned_to || '',
        t.department,
        t.linked_entity_label || '',
        t.linked_case_no || '',
        t.due_date || '',
        t.status_reason || '',
      ])
    );
  };

  // =========================================================================
  // SUBMODULE 1: SUPPORT > CASES (Customer Help Desk)
  // =========================================================================
  if (sub === 'cases') {
    return (
      <div className="space-y-5">
        {/* Cases-Only Header Banner */}
        <div className="rounded-2xl bg-gradient-to-r from-[#310264] via-[#4A0580] to-[#9403AC] p-5 text-white shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                <LifeBuoy className="h-3.5 w-3.5" />
                Support &rsaquo; Cases
              </div>
              <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                Customer Support Cases &amp; Help Desk
              </h1>
              <p className="mt-0.5 text-xs text-white/80">
                Triage inbound customer queries, assign SLA owners, and post portal replies or internal investigation notes across SME, Client, Employee, and Affiliate portals.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {canAdd && (
                <button
                  type="button"
                  onClick={() => { setNewCaseForm({ contactId: '', category: 'GENERAL', priority: 'MEDIUM', subject: '', description: '' }); setNewCaseOpen(true); }}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#E05C00]"
                >
                  <Plus className="h-3.5 w-3.5" /> Log Support Case
                </button>
              )}
              <button
                type="button"
                onClick={exportCasesCsv}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
              >
                <Download className="h-3.5 w-3.5" /> Export Cases CSV
              </button>
              <button
                type="button"
                onClick={() => {
                  onReload();
                  loadSmsStatus();
                }}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
              >
                <RefreshCw className="h-3.5 w-3.5" /> Refresh
              </button>
            </div>
          </div>
          {smsStatus && (
            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-white/15 pt-3 text-xs">
              <Badge tone={smsStatus.isLiveConfigured ? 'teal' : 'gold'}>
                {smsStatus.isLiveConfigured ? `TILIL LIVE · Sender ID: ${smsStatus.shortcode}` : `SANDBOX SMS (${smsStatus.shortcode})`}
              </Badge>
              {smsStatus.creditBalance !== null && (
                <span className="rounded-lg bg-white/10 px-2.5 py-1 font-mono-num font-bold text-white">
                  SMS Balance: {smsStatus.creditBalance.toLocaleString()} units
                </span>
              )}
              <span className="text-white/80">{smsStatus.statusMessage}</span>
            </div>
          )}
        </div>

        {/* 4 Case-Only KPI Cards */}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[
            {
              key: 'OPEN',
              label: 'Open Cases',
              value: caseStats.open,
              hint: 'Unpicked customer tickets',
              color: 'text-[#F86805]',
              ring: 'border-[#F86805] bg-[#FFF7ED]',
            },
            {
              key: 'IN_PROGRESS',
              label: 'In Progress',
              value: caseStats.inProgress,
              hint: 'Assigned & under review',
              color: 'text-[#310264]',
              ring: 'border-[#310264] bg-[#FAF5FF]',
            },
            {
              key: 'ESCALATED',
              label: 'Escalated Cases',
              value: caseStats.escalated,
              hint: 'Urgent SLA attention',
              color: 'text-[#A30653]',
              ring: 'border-[#A30653] bg-[#FDF2F8]',
            },
            {
              key: 'RESOLVED_OR_CLOSED',
              label: 'Resolved & Closed',
              value: caseStats.resolvedClosed,
              hint: 'Customer issue settled',
              color: 'text-[#087F8C]',
              ring: 'border-[#087F8C] bg-[#F0FDFA]',
            },
          ].map((card) => {
            const active = caseStatusFilter === card.key;
            return (
              <button
                key={card.key}
                type="button"
                onClick={() => setCaseStatusFilter((prev) => (prev === card.key ? 'ALL' : card.key))}
                className={`rounded-2xl border p-4 text-left transition ${
                  active ? `${card.ring} shadow-xs` : 'border-[#E6E0F0] bg-white hover:border-[#9403AC]/60'
                }`}
              >
                <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">{card.label}</div>
                <div className={`mt-1 font-mono-num text-2xl font-extrabold ${card.color}`}>{card.value}</div>
                <div className="mt-1 text-[11px] text-[#5B4D72]">{card.hint}</div>
              </button>
            );
          })}
        </div>

        {/* Filter Bar */}
        <div className="flex flex-wrap items-center gap-2.5 rounded-2xl border border-[#E6E0F0] bg-white p-3.5 text-xs">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
            <input
              value={caseSearch}
              onChange={(e) => setCaseSearch(e.target.value)}
              placeholder="Search case number, requester, subject, or assignee..."
              className="w-full rounded-xl border border-[#E6E0F0] py-2 pl-8 pr-3 text-xs focus:border-[#9403AC] focus:outline-none"
            />
          </div>
          <select
            aria-label="Filter case portal" value={casePortalFilter}
            onChange={(e) => setCasePortalFilter(e.target.value)}
            className="rounded-xl border border-[#E6E0F0] px-3 py-2 text-xs"
          >
            <option value="ALL">All Portals</option>
            <option value="SME">SME Portal</option>
            <option value="CLIENT">Client Portal</option>
            <option value="EMPLOYEE">Employee Portal</option>
            <option value="AFFILIATE">Affiliate Portal</option>
            <option value="ADMIN">Admin Portal</option>
          </select>
          <select
            aria-label="Filter case status" value={caseStatusFilter}
            onChange={(e) => setCaseStatusFilter(e.target.value)}
            className="rounded-xl border border-[#E6E0F0] px-3 py-2 text-xs"
          >
            <option value="ALL">All Statuses</option>
            <option value="OPEN">Open</option>
            <option value="IN_PROGRESS">In Progress</option>
            <option value="ESCALATED">Escalated</option>
            <option value="RESOLVED">Resolved</option>
            <option value="CLOSED">Closed</option>
            <option value="RESOLVED_OR_CLOSED">Resolved &amp; Closed</option>
          </select>
          <select
            aria-label="Filter case priority" value={casePriorityFilter}
            onChange={(e) => setCasePriorityFilter(e.target.value)}
            className="rounded-xl border border-[#E6E0F0] px-3 py-2 text-xs"
          >
            <option value="ALL">All Priorities</option>
            <option value="CRITICAL">Critical</option>
            <option value="HIGH">High</option>
            <option value="MEDIUM">Medium</option>
            <option value="LOW">Low</option>
          </select>
        </div>

        {/* Help Desk Split Workspace: 7-Col Tabular Queue + 5-Col Thread Drawer */}
        <div className="grid gap-5 lg:grid-cols-12">
          <div className="lg:col-span-7 overflow-hidden rounded-2xl border border-[#E6E0F0] bg-white shadow-xs">
            <div className="flex items-center justify-between border-b border-[#E6E0F0] bg-[#FAF8FD] px-4 py-3 text-xs">
              <span className="font-extrabold text-[#310264]">
                Inbound Ticket Queue ({filteredCases.length})
              </span>
              {caseStatusFilter !== 'ALL' && (
                <button
                  type="button"
                  onClick={() => setCaseStatusFilter('ALL')}
                  className="font-semibold text-[#9403AC] hover:underline"
                >
                  Clear status filter
                </button>
              )}
            </div>
            {filteredCases.length === 0 ? (
              <div className="p-10 text-center text-xs text-[#5B4D72]">
                No support cases match your current filter. Click <strong>+ Log Support Case</strong> to open one.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] font-bold uppercase tracking-wider text-[#5B4D72]">
                    <tr>
                      <th className="px-4 py-2.5">Case &amp; Portal</th>
                      <th className="px-3 py-2.5">Requester &amp; Subject</th>
                      <th className="px-3 py-2.5">Priority</th>
                      <th className="px-3 py-2.5">Owner</th>
                      <th className="px-4 py-2.5 text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E6E0F0]">
                    {filteredCases.map((c) => {
                      const isSel = selectedCase?.id === c.id;
                      return (
                        <tr
                          key={c.id}
                          tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedCaseId(c.id); } }}
                          onClick={() => setSelectedCaseId(c.id)}
                          className={`cursor-pointer transition ${
                            isSel ? 'bg-[#FAF5FF]' : 'hover:bg-[#FAF8FD]'
                          }`}
                        >
                          <td className="px-4 py-3 align-top">
                            <div className="whitespace-nowrap font-mono-num font-bold text-[#310264]">{c.case_no}</div>
                            <div className="mt-1">
                              <Badge tone="purple">{c.portal}</Badge>
                            </div>
                          </td>
                          <td className="px-3 py-3 align-top">
                            <div className="font-bold text-[#1A0D2E]">{c.subject}</div>
                            <div className="mt-0.5 text-[11px] text-[#5B4D72]">
                              {c.requester_name} &middot; {c.category} &middot;{' '}
                              <span className="whitespace-nowrap">{(c.messages || []).length} reply(ies)</span>
                            </div>
                          </td>
                          <td className="px-3 py-3 align-top">
                            <Badge tone={priorityTone(c.priority)}>{c.priority}</Badge>
                          </td>
                          <td className="px-3 py-3 align-top text-[11px] font-medium text-[#310264]">
                            {c.assigned_to || 'Unassigned'}
                          </td>
                          <td className="px-4 py-3 align-top text-right">
                            <Badge tone={caseTone(c.status)}>{c.status}</Badge>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Right 5 Cols: Ticket Conversation & Resolution Drawer */}
          <div className="lg:col-span-5">
            {selectedCase ? (
              <div className="sticky top-4 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-4 text-xs shadow-xs">
                <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[#E6E0F0] pb-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono-num font-bold text-[#9403AC]">{selectedCase.case_no}</span>
                      <Badge tone="purple">{selectedCase.portal}</Badge>
                      <Badge tone={priorityTone(selectedCase.priority)}>{selectedCase.priority}</Badge>
                      <Badge tone={caseTone(selectedCase.status)}>{selectedCase.status}</Badge>
                    </div>
                    <h2 className="mt-1.5 text-sm font-extrabold text-[#310264]">{selectedCase.subject}</h2>
                    <div className="text-[11px] text-[#5B4D72]">
                      Requester: <strong className="text-[#1A0D2E]">{selectedCase.requester_name}</strong> &middot; {selectedCase.category}
                      {selectedCase.requester_id && <span className="block">Requester ID {selectedCase.requester_id}</span>}
                      {selectedCase.created_by_user_id && <span className="block">Opened by {selectedCase.created_by_user_id}</span>}
                    </div>
                  </div>
                  {canResolve && selectedCase.status !== 'RESOLVED' && selectedCase.status !== 'CLOSED' && (
                    <button
                      type="button"
                      disabled={busyId === selectedCase.id}
                      onClick={() =>
                        handlePatchCase(
                          selectedCase.id,
                          { status: 'RESOLVED' },
                          `Case ${selectedCase.case_no} marked RESOLVED.`
                        )
                      }
                      className="inline-flex items-center gap-1 rounded-xl bg-[#087F8C] px-3 py-1.5 font-bold text-white transition hover:bg-[#06636D] disabled:opacity-50"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" /> Mark Resolved
                    </button>
                  )}
                </div>

                {communications.filter((c) => c.linked_case_id === selectedCase.id).map((c) => (
                  <div key={c.id} className="text-xs">Communication {c.comm_no} · {c.channel} · {c.status}</div>
                ))}
                {tasks.filter((t) => t.linked_case_id === selectedCase.id).map((t) => (
                  <div key={t.id} className="text-xs">Task {t.task_no} · {t.title} · {t.status}</div>
                ))}

                {/* Ticket Status & Assignee Controls */}
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="mb-1 block text-[10px] font-bold uppercase text-[#5B4D72]">Ticket Status</label>
                    <select
                      aria-label="Ticket status" value={selectedCase.status}
                      disabled={!canEdit || busyId === selectedCase.id}
                      onChange={(e) =>
                        handlePatchCase(
                          selectedCase.id,
                          { status: e.target.value },
                          `Case ${selectedCase.case_no} updated to ${e.target.value}.`
                        )
                      }
                      className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-1.5 disabled:opacity-60"
                    >
                      <option value="OPEN">OPEN</option>
                      <option value="IN_PROGRESS">IN PROGRESS</option>
                      <option value="ESCALATED">ESCALATED</option>
                      <option disabled={!canResolve} value="RESOLVED">RESOLVED</option>
                      <option disabled={!canResolve} value="CLOSED">CLOSED</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-[10px] font-bold uppercase text-[#5B4D72]">Assigned Agent</label>
                    <select
                      aria-label="Assigned agent" value={selectedCase.assigned_to || ''}
                      disabled={!canEdit || busyId === selectedCase.id}
                      onChange={(e) =>
                        handlePatchCase(
                          selectedCase.id,
                          { assignedTo: e.target.value },
                          `Assigned ${selectedCase.case_no} to ${e.target.value || 'Unassigned'}.`
                        )
                      }
                      className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-1.5 disabled:opacity-60"
                    >
                      <option value="">Unassigned</option>
                      <option value="Support Desk">Support Desk</option>
                      {selectedCase.assigned_to &&
                        selectedCase.assigned_to !== 'Support Desk' &&
                        !staffDirectory.some((s) => s.full_name === selectedCase.assigned_to) && (
                          <option value={selectedCase.assigned_to}>{selectedCase.assigned_to}</option>
                        )}
                      {staffDirectory.map((s) => (
                        <option key={s.id} value={s.full_name}>
                          {s.full_name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Conversation Thread */}
                <div className="max-h-64 space-y-2 overflow-y-auto rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3">
                  {!(selectedCase.messages || []).some((m: any) => !m.is_internal && m.body === selectedCase.description && m.created_at === selectedCase.created_at) && (
                  <div className="rounded-lg border border-[#E6E0F0] bg-white p-2.5">
                    <div className="flex justify-between text-[10px] font-bold text-[#310264]">
                      <span>{selectedCase.requester_name} (Initial Ticket)</span>
                      <span className="font-mono-num text-[#5B4D72]">{formatStamp(selectedCase.created_at)}</span>
                    </div>
                    <p className="mt-1 text-[#1A0D2E]">{selectedCase.description}</p>
                  </div>)}
                  {(selectedCase.messages || []).map((m: any) => (
                    <div
                      key={m.id}
                      className={`rounded-lg border p-2.5 ${
                        m.is_internal ? 'border-[#FE9A02]/40 bg-[#FFFBF2]' : 'border-[#087F8C]/30 bg-white'
                      }`}
                    >
                      <div className="flex items-center justify-between text-[10px]">
                        <span className="font-bold text-[#310264]">
                          {m.sender_name} {m.sender_user_id && <span>· {m.sender_user_id} </span>}{m.is_internal ? '(Internal Note)' : `(${m.channel || 'PORTAL'})`}
                        </span>
                        <span className="font-mono-num text-[#5B4D72]">{formatStamp(m.created_at)}</span>
                      </div>
                      <p className="mt-1 text-[#1A0D2E]">{m.body}</p>
                    </div>
                  ))}
                </div>

                {/* Reply Composer */}
                <form onSubmit={handlePostCaseMessage} className="space-y-2 border-t border-[#E6E0F0] pt-3">
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-semibold text-[#5B4D72]">
                    <input
                      type="checkbox"
                      checked={caseReplyInternal}
                      onChange={(e) => setCaseReplyInternal(e.target.checked)}
                      className="h-3.5 w-3.5 accent-[#FE9A02]"
                    />
                    Internal Agent Note Only (hidden from customer portal)
                  </label>
                  <textarea
                    rows={2}
                    value={caseReplyText}
                    onChange={(e) => setCaseReplyText(e.target.value)}
                    placeholder={
                      caseReplyInternal
                        ? 'Write internal investigation note...'
                        : 'Write reply to customer (delivers In-App Portal response)...'
                    }
                    className="w-full rounded-xl border border-[#E6E0F0] p-2.5 text-xs focus:border-[#9403AC] focus:outline-none"
                  />
                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={!canEdit || !caseReplyText.trim() || busyId === `msg-${selectedCase.id}`}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[#310264] px-4 py-2 font-bold text-white transition hover:bg-[#4A0580] disabled:opacity-40"
                    >
                      <MessageSquare className="h-3.5 w-3.5" />
                      {caseReplyInternal ? 'Save Internal Note' : 'Post Portal Reply'}
                    </button>
                  </div>
                </form>
              </div>
            ) : (
              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-10 text-center text-xs text-[#5B4D72]">
                Select a customer case from the queue to view its thread and post replies.
              </div>
            )}
          </div>
        </div>

        {/* MODAL: LOG SUPPORT CASE */}
        {newCaseOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
            <div className="w-full max-w-lg rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl">
              <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-3">
                <h3 className="font-display text-base font-extrabold text-[#310264]">Log Customer Support Case</h3>
                <button type="button" aria-label="Close log case modal" onClick={() => setNewCaseOpen(false)} className="text-[#5B4D72]">
                  <X className="h-4 w-4" />
                </button>
              </div>
              <form onSubmit={handleCreateCase} className="mt-4 space-y-3 text-xs">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">
                    Requester (SME / Client / Employee / Affiliate)
                  </label>
                  <select
                    required aria-label="Case requester" value={newCaseForm.contactId}
                    onChange={(e) => setNewCaseForm({ ...newCaseForm, contactId: e.target.value })}
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                  >
                    <option value="">Select a registered requester</option>
                    {directory.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name} ({d.extra})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block font-bold text-[#310264]">Category</label>
                    <select
                      aria-label="Case category" value={newCaseForm.category}
                      onChange={(e) => setNewCaseForm({ ...newCaseForm, category: e.target.value })}
                      className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                    >
                      <option value="GENERAL">General Enquiry</option>
                      <option value="PAYROLL_BATCH">Payroll Batch</option>
                      <option value="SALARY_ADVANCE">Salary Advance</option>
                      <option value="BILLING_QUERY">Billing / Invoice</option>
                      <option value="STATEMENT">Statement Request</option>
                      <option value="COMPLAINT">Dispute / Complaint</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#310264]">Priority</label>
                    <select
                      aria-label="Case priority" value={newCaseForm.priority}
                      onChange={(e) => setNewCaseForm({ ...newCaseForm, priority: e.target.value })}
                      className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                    >
                      <option value="LOW">LOW</option>
                      <option value="MEDIUM">MEDIUM</option>
                      <option value="HIGH">HIGH</option>
                      <option value="CRITICAL">CRITICAL</option>
                    </select>
                  </div>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Subject</label>
                  <input
                    required
                    aria-label="Case subject" value={newCaseForm.subject}
                    onChange={(e) => setNewCaseForm({ ...newCaseForm, subject: e.target.value })}
                    placeholder="Concise summary of the customer query"
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Issue Description</label>
                  <textarea
                    required
                    rows={3}
                    aria-label="Case description" value={newCaseForm.description}
                    onChange={(e) => setNewCaseForm({ ...newCaseForm, description: e.target.value })}
                    placeholder="Capture full customer details, error reference, or requested adjustment..."
                    className="w-full rounded-xl border border-[#E6E0F0] p-2.5"
                  />
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setNewCaseOpen(false)}
                    className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={busyId === 'new-case'}
                    className="rc-btn-primary rounded-xl px-4 py-2 font-bold"
                  >
                    Log Support Case
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // SUBMODULE 2: SUPPORT > COMMUNICATIONS (Omnichannel Broadcast Studio)
  // =========================================================================
  if (sub === 'communications') {
    return (
      <div className="space-y-5">
        {(supportData.bulkRequests?.length ?? 0) > 0 && (
          <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4">
            <h2 className="text-sm font-bold text-amber-900">Bulk messages awaiting a second approver</h2>
            <p className="mt-0.5 text-xs text-amber-800">Nothing is sent until a different approver approves. The person who prepared a message cannot approve it.</p>
            <div className="mt-3 space-y-2">
              {supportData.bulkRequests!.map((r) => {
                const mine = r.requested_by === user?.userId && !bulkSelfOk;
                return (
                  <div key={r.id} className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-amber-200 bg-white px-3 py-2">
                    <div className="min-w-0 flex-1 text-xs text-slate-700">
                      <div className="font-semibold text-slate-900">
                        {r.channel} to {r.recipient_count} recipient(s) · {segments.find((g) => g.key === r.audience_segment)?.label || r.audience_segment}
                      </div>
                      {r.subject && <div className="font-medium">{r.subject}</div>}
                      <div className="mt-1 whitespace-pre-wrap break-words text-slate-600">{r.message_body}</div>
                      <div className="mt-1 text-[11px] text-slate-500">Prepared by {r.requested_by_name} · {formatStamp(r.requested_at)}</div>
                    </div>
                    {mine ? (
                      <span className="text-xs font-semibold text-amber-700">Waiting for another approver</span>
                    ) : canApprove ? (
                      <div className="flex gap-2">
                        <button type="button" disabled={busyId === `bulk-${r.id}`} onClick={() => decideBulk(r.id, 'APPROVE')} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">Approve &amp; send</button>
                        <button type="button" disabled={busyId === `bulk-${r.id}`} onClick={() => decideBulk(r.id, 'REJECT')} className="rounded-lg border border-rose-300 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50">Reject</button>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {/* Communications-Only Header Banner */}
        <div className="rounded-2xl bg-gradient-to-r from-[#310264] via-[#6B0488] to-[#A30653] p-5 text-white shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                <Send className="h-3.5 w-3.5" />
                Support &rsaquo; Communications
              </div>
              <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                Omnichannel Communications &amp; Broadcast Studio
              </h1>
              <p className="mt-0.5 text-xs text-white/80">
                Compose and dispatch targeted Individual messages or Bulk Broadcast campaigns via SMS, WhatsApp, Email, and In-App Portal Alerts.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={exportCommsCsv}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
              >
                <Download className="h-3.5 w-3.5" /> Export Dispatch Log CSV
              </button>
              <button
                type="button"
                onClick={() => {
                  onReload();
                  loadSmsStatus();
                }}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
              >
                <RefreshCw className="h-3.5 w-3.5" /> Refresh
              </button>
            </div>
          </div>
          {smsStatus && (
            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-white/15 pt-3 text-xs">
              <Badge tone={smsStatus.isLiveConfigured ? 'teal' : 'gold'}>
                {smsStatus.isLiveConfigured ? `TILIL LIVE · Sender ID: ${smsStatus.shortcode}` : `SANDBOX SMS (${smsStatus.shortcode})`}
              </Badge>
              {smsStatus.creditBalance !== null && (
                <span className="rounded-lg bg-white/10 px-2.5 py-1 font-mono-num font-bold text-white">
                  SMS Balance: {smsStatus.creditBalance.toLocaleString()} units
                </span>
              )}
              <span className="text-white/80">{smsStatus.statusMessage}</span>
            </div>
          )}
        </div>

        {/* 4 Comms-Only KPI Cards */}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <button
            type="button"
            onClick={() => setCommFilterChannel('ALL')}
            className={`rounded-2xl border p-4 text-left transition ${
              commFilterChannel === 'ALL'
                ? 'border-[#9403AC] bg-[#FAF5FF] shadow-xs'
                : 'border-[#E6E0F0] bg-white hover:border-[#9403AC]/60'
            }`}
          >
            <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Communications recorded</div>
            <div className="mt-1 font-mono-num text-2xl font-extrabold text-[#310264]">{commsStats.total}</div>
            <div className="mt-1 text-[11px] text-[#5B4D72]">Individual &amp; bulk campaigns</div>
          </button>

          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Recipients targeted</div>
            <div className="mt-1 font-mono-num text-2xl font-extrabold text-[#9403AC]">{commsStats.recipients}</div>
            <div className="mt-1 text-[11px] text-[#5B4D72]">Recipient count across recorded messages</div>
          </div>

          <button
            type="button"
            onClick={() => setCommFilterChannel((prev) => (prev === 'IN_APP' ? 'ALL' : 'IN_APP'))}
            className={`rounded-2xl border p-4 text-left transition ${
              commFilterChannel === 'IN_APP'
                ? 'border-[#087F8C] bg-[#F0FDFA] shadow-xs'
                : 'border-[#E6E0F0] bg-white hover:border-[#087F8C]/60'
            }`}
          >
            <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">In-App Portal Alerts</div>
            <div className="mt-1 font-mono-num text-2xl font-extrabold text-[#087F8C]">{commsStats.inApp}</div>
            <div className="mt-1 text-[11px] text-[#5B4D72]">Messages recorded for portal inboxes</div>
          </button>

          <button
            type="button"
            onClick={() => setCommFilterChannel((prev) => (prev === 'EXTERNAL' ? 'ALL' : 'EXTERNAL'))}
            className={`rounded-2xl border p-4 text-left transition ${
              commFilterChannel === 'EXTERNAL'
                ? 'border-[#F86805] bg-[#FFF7ED] shadow-xs'
                : 'border-[#E6E0F0] bg-white hover:border-[#F86805]/60'
            }`}
          >
            <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">External messages</div>
            <div className="mt-1 font-mono-num text-2xl font-extrabold text-[#F86805]">{commsStats.external}</div>
            <div className="mt-1 text-[11px] text-[#5B4D72]">SMS &middot; WhatsApp &middot; Email outbound</div>
          </button>
        </div>

        {/* Studio Split: 5-Col Composer + 7-Col Campaign Register Table */}
        <div className="grid gap-5 lg:grid-cols-12">
          <div className="lg:col-span-5 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-4 text-xs shadow-xs">
            <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-3">
              <h2 className="text-sm font-extrabold text-[#310264]">Compose &amp; Dispatch</h2>
              <div className="inline-flex rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-0.5">
                {(['INDIVIDUAL', 'BULK'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setCommMode(m)}
                    className={`rounded-lg px-3 py-1 text-[11px] font-bold transition ${
                      commMode === m ? 'bg-[#310264] text-white' : 'text-[#5B4D72]'
                    }`}
                  >
                    {m === 'INDIVIDUAL' ? 'Individual' : 'Bulk Broadcast'}
                  </button>
                ))}
              </div>
            </div>

            <form onSubmit={handleSendCommunication} className="space-y-3">
              {/* Channel Selector */}
              <div>
                <label className="mb-1.5 block font-bold text-[#310264]">Delivery Channel</label>
                <div className="grid grid-cols-4 gap-1.5">
                  {[
                    { key: 'SMS' as const, label: 'SMS', icon: Smartphone },
                    { key: 'WHATSAPP' as const, label: 'WhatsApp', icon: MessageCircle },
                    { key: 'EMAIL' as const, label: 'Email', icon: Mail },
                    { key: 'IN_APP' as const, label: 'In-App', icon: BellRing },
                  ].map((ch) => {
                    const Icon = ch.icon;
                    const active = commChannel === ch.key;
                    return (
                      <button
                        key={ch.key}
                        type="button"
                        onClick={() => { setCommChannel(ch.key); if (ch.key === 'IN_APP') setUseCustomRecipient(false); }}
                        className={`flex flex-col items-center gap-1 rounded-xl border py-2 font-semibold transition ${
                          active
                            ? 'border-[#9403AC] bg-[#FAF5FF] text-[#310264]'
                            : 'border-[#E6E0F0] bg-white text-[#5B4D72] hover:border-[#9403AC]/40'
                        }`}
                      >
                        <Icon className={`h-4 w-4 ${active ? 'text-[#9403AC]' : ''}`} />
                        <span>{ch.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Recipient or Bulk Segment Selection */}
              {commMode === 'BULK' ? (
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Target Audience Segment</label>
                  <select
                    aria-label="Target audience segment" value={commSegment}
                    onChange={(e) => setCommSegment(e.target.value)}
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                  >
                    {segments.map((s) => (
                      <option key={s.key} value={s.key}>
                        {s.label} ({s.count} recipient{s.count === 1 ? '' : 's'})
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="font-bold text-[#310264]">Recipient</label>
                    <button
                      type="button"
                      hidden={commChannel === 'IN_APP'} onClick={() => setUseCustomRecipient((v) => !v)}
                      className="text-[11px] font-semibold text-[#9403AC] hover:underline"
                    >
                      {useCustomRecipient ? 'Select from Directory' : '+ Enter Custom Recipient'}
                    </button>
                  </div>
                  {useCustomRecipient ? (
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        required
                        placeholder="Recipient Full Name"
                        value={customRecipient.name}
                        onChange={(e) => setCustomRecipient({ ...customRecipient, name: e.target.value })}
                        className="col-span-2 rounded-xl border border-[#E6E0F0] px-3 py-2"
                      />
                      <input
                        placeholder="Phone (+254...)"
                        value={customRecipient.phone}
                        onChange={(e) => setCustomRecipient({ ...customRecipient, phone: e.target.value })}
                        className="rounded-xl border border-[#E6E0F0] px-3 py-2"
                      />
                      <input
                        placeholder="Email address"
                        value={customRecipient.email}
                        onChange={(e) => setCustomRecipient({ ...customRecipient, email: e.target.value })}
                        className="rounded-xl border border-[#E6E0F0] px-3 py-2"
                      />
                    </div>
                  ) : (
                    <>
                      <input
                        value={commContactSearch}
                        onChange={(e) => setCommContactSearch(e.target.value)}
                        placeholder="Filter contacts (SME, Client, Staff, Affiliate)..."
                        className="w-full rounded-xl border border-[#E6E0F0] px-3 py-1.5 text-[11px]"
                      />
                      <select
                        required aria-label="Directory recipient" value={selectedContact?.id || ''}
                        onChange={(e) => setSelectedContactId(e.target.value)}
                        className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                      >
                        {filteredDirectory.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name} ({d.extra}) — {d.phone || d.email || d.portal}
                          </option>
                        ))}
                      </select>
                    </>
                  )}
                </div>
              )}

              {matchingCases.length > 0 && (
                <label className="block font-bold text-[#310264]">Linked support case
                  <select value={linkedCaseId || ''} onChange={e => setCommCaseId(e.target.value)} className="mt-1 w-full rounded-xl border border-[#E6E0F0] px-3 py-2">
                    <option value="">No case</option>
                    {matchingCases.map(c => <option key={c.id} value={c.id}>{c.case_no}{c.subject ? ' · ' + c.subject : ''}</option>)}
                  </select>
                </label>
              )}
              {/* Preset Template */}
              <div>
                <label className="mb-1 block font-bold text-[#310264]">MKASH Template (Optional)</label>
                <select
                  aria-label="Message template" value={commTemplateKey}
                  onChange={(e) => {
                    const key = e.target.value;
                    setCommTemplateKey(key);
                    const tpl = TEMPLATES.find((t) => t.key === key);
                    if (tpl) {
                      setCommSubject(tpl.subject);
                      setCommBody(tpl.body);
                    }
                  }}
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                >
                  <option value="">Custom Message</option>
                  {TEMPLATES.map((t) => (
                    <option key={t.key} value={t.key}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </div>

              {(commChannel === 'EMAIL' || commChannel === 'IN_APP') && (
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Subject / Notification Title</label>
                  <input
                    required
                    value={commSubject}
                    onChange={(e) => setCommSubject(e.target.value)}
                    placeholder="e.g., Important Facility Update from MKASH"
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                  />
                </div>
              )}

              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="font-bold text-[#310264]">Message Body (supports {'{{name}}'})</label>
                  {commChannel === 'SMS' && (
                    <span className="font-mono-num text-[10px] text-[#5B4D72]">
                      {smsLength} chars &middot; {smsSegments} estimated SMS segment(s)
                    </span>
                  )}
                </div>
                <textarea
                  required
                  rows={4}
                  value={commBody}
                  onChange={(e) => setCommBody(e.target.value)}
                  placeholder="Write your SMS, WhatsApp, Email, or In-App alert..."
                  className="w-full rounded-xl border border-[#E6E0F0] p-2.5"
                />
              </div>

              {/* Live Recipient Preview */}
              {commBody.trim() && (
                <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3">
                  <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wide text-[#5B4D72]">
                    <span>Live Preview ({commChannel})</span>
                    <span className="text-[#9403AC]">{previewRecipientName}</span>
                  </div>
                  {commSubject && <div className="mt-1 font-bold text-[#310264]">{commSubject}</div>}
                  <p className="mt-1 whitespace-pre-wrap text-[11px] text-[#1A0D2E]">{previewBody}</p>
                </div>
              )}

              <button
                type="submit"
                disabled={!canAdd || busyId === 'send-comm' || !commBody.trim() || (commMode === 'INDIVIDUAL' && !useCustomRecipient && !selectedContact)}
                className="rc-btn-primary inline-flex w-full items-center justify-center gap-2 rounded-xl py-2.5 font-bold disabled:opacity-50"
              >
                <Send className="h-4 w-4" />
                {commMode === 'BULK' ? `Submit bulk ${commChannel === 'IN_APP' ? 'portal alert' : commChannel} for approval` : commChannel === 'IN_APP' ? 'Post portal alert' : `Prepare individual ${commChannel}`}
              </button>
            </form>


          </div>

          {/* Right 7 Cols: Campaign & Message Dispatch Register Table */}
          <div className="lg:col-span-7 overflow-hidden rounded-2xl border border-[#E6E0F0] bg-white shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#E6E0F0] bg-[#FAF8FD] p-4 text-xs">
              <div className="relative flex-1 min-w-[180px]">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
                <input
                  value={commSearch}
                  onChange={(e) => setCommSearch(e.target.value)}
                  placeholder="Search ref, recipient, subject..."
                  className="w-full rounded-xl border border-[#E6E0F0] bg-white py-2 pl-8 pr-3 text-xs focus:border-[#9403AC] focus:outline-none"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={commFilterChannel}
                  onChange={(e) => setCommFilterChannel(e.target.value)}
                  className="rounded-xl border border-[#E6E0F0] bg-white px-3 py-2 text-xs"
                >
                  <option value="ALL">All Channels</option>
                  <option value="SMS">SMS</option>
                  <option value="WHATSAPP">WhatsApp</option>
                  <option value="EMAIL">Email</option>
                  <option value="IN_APP">In-App Message</option>
                  <option value="EXTERNAL">External Only</option>
                </select>
                <select
                  value={commFilterMode}
                  onChange={(e) => setCommFilterMode(e.target.value)}
                  className="rounded-xl border border-[#E6E0F0] bg-white px-3 py-2 text-xs"
                >
                  <option value="ALL">Individual &amp; Bulk</option>
                  <option value="INDIVIDUAL">Individual Only</option>
                  <option value="BULK">Bulk Broadcasts</option>
                </select>
              </div>
            </div>

            {filteredComms.length === 0 ? (
              <div className="p-10 text-center text-xs text-[#5B4D72]">
                No dispatches match the active channel/mode filters.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] font-bold uppercase tracking-wider text-[#5B4D72]">
                    <tr>
                      <th className="px-4 py-2.5">Ref &amp; Mode</th>
                      <th className="px-3 py-2.5">Channel</th>
                      <th className="px-3 py-2.5">Target / Audience</th>
                      <th className="px-3 py-2.5">Message &amp; Sender</th>
                      <th className="px-4 py-2.5 text-right">Targets / Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E6E0F0]">
                    {filteredComms.map((c) => (
                      <tr key={c.id} className="hover:bg-[#FAF8FD]">
                        <td className="px-4 py-3 align-top">
                          <div className="whitespace-nowrap font-mono-num font-bold text-[#310264]">{c.comm_no}</div>
                          <div className="mt-1">
                            <Badge tone={c.mode === 'BULK' ? 'purple' : 'slate'}>{c.mode}</Badge>
                          </div>
                        </td>
                        <td className="px-3 py-3 align-top">
                          <Badge
                            tone={
                              c.channel === 'WHATSAPP'
                                ? 'teal'
                                : c.channel === 'SMS'
                                  ? 'orange'
                                  : c.channel === 'EMAIL'
                                    ? 'gold'
                                    : 'green'
                            }
                          >
                            {c.channel}
                          </Badge>
                        </td>
                        <td className="px-3 py-3 align-top text-[11px] font-semibold text-[#1A0D2E]">
                          {c.audience_segment || c.recipients?.[0]?.name || 'Recipient'}
                          {c.linked_case_no && <div>Case {c.linked_case_no}</div>}
                          <button type="button" className="mt-1 block text-[#9403AC] underline" onClick={() => setInspectedComm(inspectedComm === c.id ? '' : c.id)}>
                            {inspectedComm === c.id ? 'Hide recipients' : 'View recipients'}
                          </button>
                          {inspectedComm === c.id && <ul className="mt-2 space-y-2">
                            {(c.recipients || []).map((r: any, index: number) => <li key={index}>
                              <div>{r.name} · {r.destination || 'No destination'}</div>
                              {r.sourceId && <div>{r.sourceType} {r.sourceId}</div>}
                              {r.notificationId && <div>Notification {r.notificationId}</div>}
                              {r.provider === 'TILIL_TECH' && (
                                <div className="font-mono-num text-[10px] text-[#087F8C]">
                                  Tilil: {r.providerStatus}{r.providerMessageId ? ` · Msg #${r.providerMessageId}` : ''}
                                </div>
                              )}
                              {r.deliveryError && <div className="text-[10px] text-rose-700">{r.deliveryError}</div>}
                              {r.issue && <div>Skipped · {r.issue}</div>}
                              {r.dispatchUrl && canAdd && <a href={r.dispatchUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[#087F8C] underline">
                                {c.channel === 'WHATSAPP' ? 'Open WhatsApp' : c.channel === 'EMAIL' ? 'Open Email Client' : 'Open SMS App'} <ExternalLink className="h-3 w-3" />
                              </a>}
                            </li>)}
                          </ul>}
                        </td>
                        <td className="px-3 py-3 align-top max-w-xs">
                          {c.subject && <div className="font-bold text-[#310264]">{c.subject}</div>}
                          <p className="mt-0.5 line-clamp-2 text-[11px] text-[#5B4D72]">{c.message_body}</p>
                          <div className="mt-1 font-mono-num text-[10px] text-[#5B4D72]">
                            By {c.sent_by} &middot; {formatStamp(c.created_at)}
                          </div>
                        </td>
                        <td className="px-4 py-3 align-top text-right">
                          <div className="inline-flex items-center gap-1 font-mono-num font-bold text-[#310264]">
                            <Users className="h-3 w-3 text-[#087F8C]" /> {c.recipient_count}
                          </div>
                          <div className="mt-1">
                            <Badge tone={c.channel === 'IN_APP' && c.status === 'SENT' ? 'green' : 'slate'}>{communicationStatus(c)}</Badge>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // SUBMODULE 3: SUPPORT > TASKS (5-Stage Deliverable & SLA Tracker)
  // =========================================================================
  const todayIso = todayNairobiPlusDaysISO(0);

  return (
    <div className="space-y-5">
      {/* Tasks-Only Header Banner */}
      <div className="rounded-2xl bg-gradient-to-r from-[#1E083E] via-[#310264] to-[#087F8C] p-5 text-white shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
              <ClipboardList className="h-3.5 w-3.5" />
              Support &rsaquo; Tasks
            </div>
            <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
              Support Tasks &amp; Back-Office Deliverable Tracker
            </h1>
            <p className="mt-0.5 text-xs text-white/80">
              Track operational action items across five governed stages: Received, On Progress, Escalated, Rejected, and Completed.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canAdd && (
              <button
                type="button"
                onClick={() => setNewTaskOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#E05C00]"
              >
                <Plus className="h-3.5 w-3.5" /> New Support Task
              </button>
            )}
            <button
              type="button"
              onClick={() => setTaskViewMode((prev) => (prev === 'KANBAN' ? 'TABLE' : 'KANBAN'))}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
            >
              {taskViewMode === 'KANBAN' ? (
                <>
                  <Table2 className="h-3.5 w-3.5" /> Table View
                </>
              ) : (
                <>
                  <Kanban className="h-3.5 w-3.5" /> 5-Stage Board
                </>
              )}
            </button>
            <button
              type="button"
              onClick={exportTasksCsv}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
            >
              <Download className="h-3.5 w-3.5" /> Export Tasks CSV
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

      {/* 5 Clickable Stage KPI Cards */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        {TASK_STATUSES.map((st, idx) => {
          const active = taskStatusFilter === st.key;
          const cnt = taskStageCounts[st.key];
          return (
            <button
              key={st.key}
              type="button"
              onClick={() => setTaskStatusFilter((prev) => (prev === st.key ? 'ALL' : st.key))}
              className={`rounded-2xl border border-t-4 ${st.accentClass} p-4 text-left transition ${
                active
                  ? 'border-[#9403AC] bg-[#FAF5FF] shadow-xs ring-1 ring-[#9403AC]/30'
                  : 'border-[#E6E0F0] bg-white hover:border-[#9403AC]/50'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] font-bold uppercase tracking-wide text-[#5B4D72]">
                <span className="whitespace-nowrap">
                  {idx + 1}. {st.label}
                </span>
                <Badge tone={st.tone}>{st.key === 'IN_PROGRESS' ? 'ACTIVE' : st.key}</Badge>
              </div>
              <div className="mt-1.5 font-mono-num text-2xl font-extrabold text-[#310264]">{cnt}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">{st.hint}</div>
            </button>
          );
        })}
      </div>

      {/* Task Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#E6E0F0] bg-white p-3.5 text-xs">
        <div className="flex flex-wrap items-center gap-2.5 flex-1 min-w-[240px]">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
            <input
              value={taskSearch}
              onChange={(e) => setTaskSearch(e.target.value)}
              placeholder="Search task no, title, assignee, department, or entity..."
              className="w-full rounded-xl border border-[#E6E0F0] py-2 pl-8 pr-3 text-xs focus:border-[#9403AC] focus:outline-none"
            />
          </div>
          <select
            value={taskPriorityFilter}
            onChange={(e) => setTaskPriorityFilter(e.target.value)}
            className="rounded-xl border border-[#E6E0F0] px-3 py-2"
          >
            <option value="ALL">All Priorities</option>
            <option value="CRITICAL">Critical</option>
            <option value="HIGH">High</option>
            <option value="MEDIUM">Medium</option>
            <option value="LOW">Low</option>
          </select>
        </div>
        <div className="flex items-center gap-2">
          {taskStatusFilter !== 'ALL' && (
            <button
              type="button"
              aria-label="Clear stage filter"
              onClick={() => setTaskStatusFilter('ALL')}
              className="inline-flex items-center gap-1 rounded-full bg-[#FAF5FF] px-3 py-1.5 font-semibold text-[#9403AC] border border-[#9403AC]/30"
            >
              Stage: {TASK_STATUSES.find((s) => s.key === taskStatusFilter)?.label} <X className="h-3 w-3" />
            </button>
          )}
          <span className="font-mono-num text-[#5B4D72]">Showing {filteredTasks.length} of {tasks.length} task(s)</span>
        </div>
      </div>

      {/* Main Tasks View: 5-Column Kanban Pipeline OR Structured Table */}
      {taskViewMode === 'KANBAN' ? (
        <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
          {TASK_STATUSES.map((col) => {
            const colTasks = filteredTasks.filter((t) => t.status === col.key);
            return (
              <div
                key={col.key}
                className={`rounded-2xl border border-[#E6E0F0] border-t-4 ${col.accentClass} bg-[#FAF8FD] p-3 space-y-2.5`}
              >
                <div className="flex items-center justify-between px-1">
                  <span className="text-xs font-extrabold uppercase tracking-wide text-[#310264]">{col.label}</span>
                  <Badge tone={col.tone}>{colTasks.length}</Badge>
                </div>

                <div className="space-y-2.5">
                  {colTasks.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-[#E6E0F0] bg-white/60 p-5 text-center text-[11px] text-[#5B4D72]">
                      No tasks in {col.label}
                    </div>
                  ) : (
                    colTasks.map((t) => {
                      const overdue = t.due_date && t.due_date < todayIso && t.status !== 'COMPLETED' && t.status !== 'REJECTED';
                      return (
                        <div
                          key={t.id}
                          className="rounded-xl border border-[#E6E0F0] bg-white p-3 text-xs shadow-2xs space-y-2 transition hover:border-[#9403AC]/60"
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className="whitespace-nowrap font-mono-num font-bold text-[#9403AC]">{t.task_no}</span>
                            <Badge tone={priorityTone(t.priority)}>{t.priority}</Badge>
                          </div>

                          <div className="font-bold text-[#1A0D2E] leading-snug">{t.title}</div>

                          <div className="flex flex-wrap items-center gap-1">
                            <Badge tone="slate">{t.department}</Badge>
                            {t.linked_entity_label && (
                              <span className="rounded-md bg-[#FAF5FF] px-1.5 py-0.5 text-[10px] font-medium text-[#310264]">
                                {t.linked_entity_label}
                              </span>
                            )}
                          </div>

                          {t.status_reason && (
                            <div className="rounded-lg bg-[#FFF7ED] px-2 py-1 text-[10px] font-medium text-[#C84E00]">
                              Reason: {t.status_reason}
                            </div>
                          )}

                          <div className="flex items-center justify-between gap-1 text-[10px] text-[#5B4D72]">
                            <span className="truncate font-semibold text-[#310264]">{t.assigned_to || 'Unassigned'}</span>
                            <span className={`inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap font-mono-num ${overdue ? 'font-bold text-[#A30653]' : ''}`}>
                              <Clock className="h-2.5 w-2.5" /> {t.due_date || 'No due date'}
                            </span>
                          </div>

                          <div className="flex flex-wrap gap-1 border-t border-[#E6E0F0] pt-2">
                            {canEdit && col.key !== 'IN_PROGRESS' && col.key !== 'COMPLETED' && (
                              <button
                                type="button"
                                disabled={busyId === t.id}
                                onClick={() => handleTaskStatusChange(t, 'IN_PROGRESS')}
                                className="rounded-md bg-[#310264]/10 px-2 py-1 text-[10px] font-bold text-[#310264] hover:bg-[#310264] hover:text-white transition disabled:opacity-50"
                              >
                                Start
                              </button>
                            )}
                            {canEdit && col.key !== 'ESCALATED' && col.key !== 'COMPLETED' && (
                              <button
                                type="button"
                                disabled={busyId === t.id}
                                onClick={() => handleTaskStatusChange(t, 'ESCALATED')}
                                className="rounded-md bg-[#F86805]/10 px-2 py-1 text-[10px] font-bold text-[#C84E00] hover:bg-[#F86805] hover:text-white transition disabled:opacity-50"
                              >
                                Escalate
                              </button>
                            )}
                            {canEdit && col.key !== 'REJECTED' && col.key !== 'COMPLETED' && (
                              <button
                                type="button"
                                disabled={busyId === t.id}
                                onClick={() => handleTaskStatusChange(t, 'REJECTED')}
                                className="rounded-md bg-[#A30653]/10 px-2 py-1 text-[10px] font-bold text-[#A30653] hover:bg-[#A30653] hover:text-white transition disabled:opacity-50"
                              >
                                Reject
                              </button>
                            )}
                            {canEdit && col.key !== 'COMPLETED' && (
                              <button
                                type="button"
                                disabled={busyId === t.id}
                                onClick={() => handleTaskStatusChange(t, 'COMPLETED')}
                                className="rounded-md bg-[#087F8C]/10 px-2 py-1 text-[10px] font-bold text-[#087F8C] hover:bg-[#087F8C] hover:text-white transition disabled:opacity-50"
                              >
                                Complete
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => { setTaskNoteBody(''); setInspectedTaskId(t.id); }}
                              className="ml-auto rounded-md border border-[#E6E0F0] px-2 py-1 text-[10px] font-semibold text-[#5B4D72] hover:border-[#9403AC] hover:text-[#310264]"
                            >
                              Inspect
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-[#E6E0F0] bg-white shadow-xs">
          {filteredTasks.length === 0 ? (
            <div className="p-10 text-center text-xs text-[#5B4D72]">
              No support tasks match your active filter. Click <strong>+ New Support Task</strong> to create one.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] font-bold uppercase tracking-wider text-[#5B4D72]">
                  <tr>
                    <th className="px-4 py-3">Task No</th>
                    <th className="px-3 py-3">Deliverable &amp; Entity</th>
                    <th className="px-3 py-3">Department</th>
                    <th className="px-3 py-3">Priority</th>
                    <th className="px-3 py-3">Assignee</th>
                    <th className="px-3 py-3">Due Date</th>
                    <th className="px-3 py-3">Stage</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E6E0F0]">
                  {filteredTasks.map((t) => {
                    const overdue = t.due_date && t.due_date < todayIso && t.status !== 'COMPLETED' && t.status !== 'REJECTED';
                    return (
                      <tr key={t.id} className="hover:bg-[#FAF8FD]">
                        <td className="px-4 py-3 align-top whitespace-nowrap font-mono-num font-bold text-[#9403AC]">{t.task_no}</td>
                        <td className="px-3 py-3 align-top">
                          <div className="font-bold text-[#1A0D2E]">{t.title}</div>
                          {t.linked_entity_label && (
                            <div className="mt-0.5 text-[11px] text-[#5B4D72]">Entity: {t.linked_entity_label}</div>
                          )}
                          {t.status_reason && (
                            <div className="mt-1 text-[11px] font-medium text-[#C84E00]">Reason: {t.status_reason}</div>
                          )}
                        </td>
                        <td className="px-3 py-3 align-top">
                          <Badge tone="slate">{t.department}</Badge>
                        </td>
                        <td className="px-3 py-3 align-top">
                          <Badge tone={priorityTone(t.priority)}>{t.priority}</Badge>
                        </td>
                        <td className="px-3 py-3 align-top font-semibold text-[#310264]">{t.assigned_to || 'Unassigned'}</td>
                        <td className={`px-3 py-3 align-top whitespace-nowrap font-mono-num ${overdue ? 'font-bold text-[#A30653]' : 'text-[#5B4D72]'}`}>
                          {t.due_date || 'N/A'}
                        </td>
                        <td className="px-3 py-3 align-top">
                          <Badge tone={taskTone(t.status)}>
                            {TASK_STATUSES.find((s) => s.key === t.status)?.label || t.status}
                          </Badge>
                        </td>
                        <td className="px-4 py-3 align-top text-right">
                          <div className="inline-flex items-center gap-1.5">
                            {canEdit && t.status !== 'COMPLETED' && (
                              <button
                                type="button"
                                disabled={busyId === t.id}
                                onClick={() => handleTaskStatusChange(t, 'COMPLETED')}
                                className="rounded-lg bg-[#087F8C]/10 px-2.5 py-1 text-[11px] font-bold text-[#087F8C] hover:bg-[#087F8C] hover:text-white transition disabled:opacity-50"
                              >
                                Complete
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => { setTaskNoteBody(''); setInspectedTaskId(t.id); }}
                              className="rounded-lg border border-[#E6E0F0] px-2.5 py-1 text-[11px] font-semibold text-[#310264] hover:border-[#9403AC]"
                            >
                              Inspect
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* MODAL: CREATE SUPPORT TASK */}
      {newTaskOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-lg rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#310264]">Create Support Task</h3>
              <button type="button" aria-label="Close create task modal" onClick={() => setNewTaskOpen(false)} className="text-[#5B4D72]">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleCreateTask} className="mt-4 space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Task Title</label>
                <input
                  required
                  value={taskForm.title}
                  onChange={(e) => setTaskForm({ ...taskForm, title: e.target.value })}
                  placeholder="e.g., Reconcile October PAYE remittance & tax invoice"
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Instructions / Deliverable Scope</label>
                <textarea
                  rows={2}
                  value={taskForm.description}
                  onChange={(e) => setTaskForm({ ...taskForm, description: e.target.value })}
                  className="w-full rounded-xl border border-[#E6E0F0] p-2.5"
                />
              </div>
              <div className="grid grid-cols-3 gap-2.5">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Initial Stage</label>
                  <select
                    value={taskForm.status}
                    onChange={(e) => setTaskForm({ ...taskForm, status: e.target.value as TaskStage, statusReason:'' })}
                    className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2"
                  >
                    {TASK_STATUSES.map((s) => (
                      <option key={s.key} value={s.key}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Priority</label>
                  <select
                    value={taskForm.priority}
                    onChange={(e) => setTaskForm({ ...taskForm, priority: e.target.value as any })}
                    className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2"
                  >
                    <option value="LOW">LOW</option>
                    <option value="MEDIUM">MEDIUM</option>
                    <option value="HIGH">HIGH</option>
                    <option value="CRITICAL">CRITICAL</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Due Date</label>
                  <input
                    type="date"
                    value={taskForm.dueDate}
                    onChange={(e) => setTaskForm({ ...taskForm, dueDate: e.target.value })}
                    className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2"
                  />
                </div>
              </div>
              <div className="grid grid-cols-3 gap-2.5">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Assignee</label>
                  <select
                    value={taskForm.assignedTo}
                    onChange={(e) => setTaskForm({ ...taskForm, assignedTo: e.target.value })}
                    className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2"
                  >
                    <option value="">Unassigned</option>
                    {staffDirectory.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.full_name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Department</label>
                  <select
                    value={taskForm.department}
                    onChange={(e) => setTaskForm({ ...taskForm, department: e.target.value })}
                    className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2"
                  >
                    <option value="Support Desk">Support Desk</option>
                    <option value="Credit & Risk">Credit &amp; Risk</option>
                    <option value="Finance & Treasury">Finance &amp; Treasury</option>
                    <option value="Collections">Collections</option>
                    <option value="Operations">Operations</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Related Entity (Optional)</label>
                  <input
                    value={taskForm.linkedEntityLabel}
                    onChange={(e) => setTaskForm({ ...taskForm, linkedEntityLabel: e.target.value })}
                    placeholder="e.g., Savanna Fiber Ltd"
                    className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2"
                  />
                </div>
              </div>
              <label className="block font-bold">Linked support case
                <select value={taskForm.linkedCaseId} onChange={e => setTaskForm({...taskForm, linkedCaseId:e.target.value})} className="mt-1 w-full rounded-xl border p-2">
                  <option value="">No linked case</option>
                  {(supportData.caseOptions || []).map(c => <option key={c.id} value={c.id}>{c.case_no}{c.subject ? ' · '+c.subject : ''}</option>)}
                </select>
              </label>
              {['ESCALATED','REJECTED'].includes(taskForm.status) && <label className="block font-bold">Stage reason
                <textarea required value={taskForm.statusReason} onChange={e => setTaskForm({...taskForm,statusReason:e.target.value})} className="mt-1 w-full rounded-xl border p-2" />
              </label>}
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setNewTaskOpen(false)}
                  className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busyId === 'new-task'}
                  className="rc-btn-primary rounded-xl px-4 py-2 font-bold"
                >
                  Create Task
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: INSPECT & UPDATE TASK */}
      {inspectedTask && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl space-y-4 text-xs">
            <div className="flex items-start justify-between gap-3 border-b border-[#E6E0F0] pb-3">
              <div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono-num font-bold text-[#9403AC]">{inspectedTask.task_no}</span>
                  <Badge tone={taskTone(inspectedTask.status)}>
                    {TASK_STATUSES.find((s) => s.key === inspectedTask.status)?.label || inspectedTask.status}
                  </Badge>
                  <Badge tone={priorityTone(inspectedTask.priority)}>{inspectedTask.priority}</Badge>
                </div>
                <h3 className="mt-1.5 font-display text-base font-extrabold text-[#310264]">{inspectedTask.title}</h3>
                {inspectedTask.linked_entity_label && (
                  <div className="mt-0.5 text-[11px] text-[#5B4D72]">
                    Entity: <strong className="text-[#1A0D2E]">{inspectedTask.linked_entity_label}</strong>
                  </div>
                )}
              </div>
              <button
                type="button"
                aria-label="Close inspect task modal"
                onClick={() => setInspectedTaskId(null)}
                className="rounded-lg p-1 text-[#5B4D72] hover:bg-[#FAF8FD]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {inspectedTask.linked_case_no && <p>Linked support case <strong>{inspectedTask.linked_case_no}</strong></p>}
            {inspectedTask.description && (
              <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3 text-[#310264]">
                {inspectedTask.description}
              </div>
            )}

            {inspectedTask.status_reason && (
              <div className="rounded-xl border border-[#F86805]/30 bg-[#FFF7ED] p-3 font-medium text-[#C84E00]">
                Stage Reason: {inspectedTask.status_reason}
              </div>
            )}

            {/* Metadata Controls */}
            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-[10px] font-bold uppercase text-[#5B4D72]">Assignee</label>
                <select
                  value={inspectedTask.assigned_user_id || inspectedTask.assigned_to || ''}
                  disabled={!canEdit || busyId === inspectedTask.id}
                  onChange={(e) =>
                    runAction(inspectedTask.id, async () => {
                      await apiFetch(`/operations/support-tasks/${inspectedTask.id}`, {
                        method: 'PATCH',
                        body: JSON.stringify({ assignedTo: e.target.value }),
                      });
                      onNotify(`Reassigned ${inspectedTask.task_no} assignment.`);
                      onReload();
                    })
                  }
                  className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2 disabled:opacity-60"
                >
                  <option value="">Unassigned</option>
                  {inspectedTask.assigned_to &&
                    !staffDirectory.some((s) => s.id === inspectedTask.assigned_user_id) && (
                      <option value={inspectedTask.assigned_user_id || inspectedTask.assigned_to}>{inspectedTask.assigned_to}</option>
                    )}
                  {staffDirectory.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.full_name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[10px] font-bold uppercase text-[#5B4D72]">Priority</label>
                <select
                  value={inspectedTask.priority}
                  disabled={!canEdit || busyId === inspectedTask.id}
                  onChange={(e) =>
                    runAction(inspectedTask.id, async () => {
                      await apiFetch(`/operations/support-tasks/${inspectedTask.id}`, {
                        method: 'PATCH',
                        body: JSON.stringify({ priority: e.target.value }),
                      });
                      onNotify(`Updated ${inspectedTask.task_no} priority to ${e.target.value}.`);
                      onReload();
                    })
                  }
                  className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2 disabled:opacity-60"
                >
                  <option value="LOW">LOW</option>
                  <option value="MEDIUM">MEDIUM</option>
                  <option value="HIGH">HIGH</option>
                  <option value="CRITICAL">CRITICAL</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[10px] font-bold uppercase text-[#5B4D72]">Due Date</label>
                <input
                  type="date"
                  value={inspectedTask.due_date || ''}
                  disabled={!canEdit || busyId === inspectedTask.id}
                  onChange={(e) =>
                    runAction(inspectedTask.id, async () => {
                      await apiFetch(`/operations/support-tasks/${inspectedTask.id}`, {
                        method: 'PATCH',
                        body: JSON.stringify({ dueDate: e.target.value }),
                      });
                      onNotify(`Updated due date on ${inspectedTask.task_no}.`);
                      onReload();
                    })
                  }
                  className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2 disabled:opacity-60"
                />
              </div>
            </div>

            {/* 5-Stage Lifecycle Transitions */}
            {canEdit && (
              <div className="space-y-2 border-y border-[#E6E0F0] py-3">
                <div className="text-[10px] font-bold uppercase text-[#5B4D72]">Transition 5-Stage Status</div>
                <div className="flex flex-wrap gap-2">
                  {inspectedTask.status !== 'RECEIVED' && (
                    <button
                      type="button"
                      disabled={busyId === inspectedTask.id}
                      onClick={() => handleTaskStatusChange(inspectedTask, 'RECEIVED')}
                      className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3 py-1.5 font-semibold text-[#310264] disabled:opacity-50"
                    >
                      Move to Received
                    </button>
                  )}
                  {inspectedTask.status !== 'IN_PROGRESS' && (
                    <button
                      type="button"
                      disabled={busyId === inspectedTask.id}
                      onClick={() => handleTaskStatusChange(inspectedTask, 'IN_PROGRESS')}
                      className="rounded-xl bg-[#310264] px-3 py-1.5 font-semibold text-white hover:bg-[#4A0580] disabled:opacity-50"
                    >
                      Mark On Progress
                    </button>
                  )}
                  {inspectedTask.status !== 'ESCALATED' && (
                    <button
                      type="button"
                      disabled={busyId === inspectedTask.id}
                      onClick={() => handleTaskStatusChange(inspectedTask, 'ESCALATED')}
                      className="inline-flex items-center gap-1 rounded-xl bg-[#F86805] px-3 py-1.5 font-semibold text-white hover:bg-[#E05C00] disabled:opacity-50"
                    >
                      <AlertOctagon className="h-3.5 w-3.5" /> Escalate
                    </button>
                  )}
                  {inspectedTask.status !== 'REJECTED' && (
                    <button
                      type="button"
                      disabled={busyId === inspectedTask.id}
                      onClick={() => handleTaskStatusChange(inspectedTask, 'REJECTED')}
                      className="inline-flex items-center gap-1 rounded-xl bg-[#A30653] px-3 py-1.5 font-semibold text-white hover:bg-[#820442] disabled:opacity-50"
                    >
                      <XCircle className="h-3.5 w-3.5" /> Reject
                    </button>
                  )}
                  {inspectedTask.status !== 'COMPLETED' && (
                    <button
                      type="button"
                      disabled={busyId === inspectedTask.id}
                      onClick={() => handleTaskStatusChange(inspectedTask, 'COMPLETED')}
                      className="inline-flex items-center gap-1 rounded-xl bg-[#087F8C] px-3 py-1.5 font-semibold text-white hover:bg-[#06636D] disabled:opacity-50"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" /> Mark Completed
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Activity Log & Add Note */}
            <div className="space-y-2.5">
              <div className="font-bold text-[#310264]">
                Task Activity Trail ({(inspectedTask.updates || []).length})
              </div>
              {canEdit && (
                <form onSubmit={handleAddTaskNote} className="flex gap-2">
                  <input
                    value={taskNoteBody}
                    onChange={(e) => setTaskNoteBody(e.target.value)}
                    placeholder="Add progress update or handoff note..."
                    className="flex-1 rounded-xl border border-[#E6E0F0] px-3 py-2 text-xs focus:border-[#9403AC] focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={!taskNoteBody.trim() || busyId === `tnote-${inspectedTask.id}`}
                    className="rounded-xl bg-[#9403AC] px-4 py-2 font-semibold text-white hover:bg-[#7A028F] disabled:opacity-40"
                  >
                    Log Note
                  </button>
                </form>
              )}
              <div className="max-h-52 space-y-1.5 overflow-y-auto pr-1">
                {(inspectedTask.updates || []).map((u: any) => (
                  <div key={u.id} className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-2.5">
                    <div className="flex items-center justify-between text-[10px]">
                      <span className="font-bold text-[#310264]">{u.author_name}</span>
                      <Badge tone="slate">{u.event_type}</Badge>
                    </div>
                    <p className="mt-1 text-[11px] text-[#1A0D2E]">{u.body}</p>
                    <div className="mt-0.5 font-mono-num text-[10px] text-[#5B4D72]">{formatStamp(u.created_at)}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: MANDATORY REASON ON ESCALATE / REJECT */}
      {transitionModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#A30653]">
                {transitionModal.targetStatus === 'ESCALATED' ? 'Escalate Support Task' : 'Reject Support Task'} —{' '}
                {transitionModal.task.task_no}
              </h3>
              <button type="button" aria-label="Close transition modal" onClick={() => setTransitionModal(null)} className="text-[#5B4D72]">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleConfirmTransition} className="mt-4 space-y-3 text-xs">
              <div className="rounded-xl bg-[#FAF8FD] p-3 font-bold text-[#310264]">{transitionModal.task.title}</div>
              <div>
                <label className="mb-1 block font-bold text-[#310264]">
                  Mandatory Reason for {transitionModal.targetStatus} Status
                </label>
                <textarea
                  required
                  rows={3}
                  value={transitionReason}
                  onChange={(e) => setTransitionReason(e.target.value)}
                  placeholder="Enter clear reason for escalating or rejecting this task..."
                  className="w-full rounded-xl border border-[#E6E0F0] p-2.5"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setTransitionModal(null)}
                  className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busyId === transitionModal.task.id}
                  className={`rounded-xl px-4 py-2 font-bold text-white ${
                    transitionModal.targetStatus === 'ESCALATED' ? 'bg-[#F86805]' : 'bg-[#A30653]'
                  }`}
                >
                  Confirm {transitionModal.targetStatus}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
