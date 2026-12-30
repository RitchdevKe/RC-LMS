import { NumberField } from '../../components/common/NumberField';
import { DrawdownAllocation, type OpenDrawdown } from './DrawdownAllocation';
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  CalendarCheck,
  CheckCircle2,
  Download,
  ExternalLink,
  FileText,
  Gavel,
  Mail,
  MessageCircle,
  MessageSquare,
  PhoneCall,
  Plus,
  Printer,
  Scale,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { LoanInstalments } from '../../components/InstalmentPlan';
import { MetricCard } from '../../components/common/MetricCard';
import { Modal } from '../../components/common/Modal';

export interface CollectionsPayload {
  overdueFacilities: any[];
  activeFacilities?: any[];
  employerFollowups: any[];
  allOpenEmployerAdvances?: any[];
  openDrawdowns?: OpenDrawdown[];
  ptps?: any[];
  actions?: any[];
  cases?: any[];
  portfolioSummary?: {
    totalBookCents: number;
    totalParCents: number;
    par30PlusCents: number;
    parRatioPct: number;
    par30RatioPct: number;
    buckets: Array<{
      key: string;
      label: string;
      provisionRatePct: number;
      count: number;
      exposureCents: number;
      recommendedProvisionCents: number;
    }>;
    recommendedProvisionCents: number;
    bookedAllowanceCents: number;
    openPtpValueCents: number;
    openPtpCount: number;
    ptpKeptRatePct: number;
  };
}

interface CollectionsModuleProps {
  activeNav: string;
  colData: CollectionsPayload;
  user?: AuthUser;
  onReload: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

function colTone(status: string): 'teal' | 'orange' | 'magenta' | 'purple' {
  if (['KEPT', 'ACTIVE', 'SETTLED', 'RESTRUCTURED', 'CLEAN'].includes(status)) return 'teal';
  if (['OPEN', 'PARTIALLY_KEPT', 'EARLY_ARREARS', 'DEMAND_LETTER', 'WATCH_1_30', 'SUBSTANDARD_31_60', 'DISBURSED'].includes(status)) {
    return 'orange';
  }
  if (['BROKEN', 'OVERDUE', 'CRB_30DAY_NOTICE', 'LEGAL_RECOVERY', 'WRITTEN_OFF', 'DOUBTFUL_61_90', 'LOSS_90_PLUS', 'FIRED', 'LEFT', 'EMPLOYER_OVERDUE'].includes(status)) {
    return 'magenta';
  }
  return 'purple';
}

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

export const CollectionsModule: React.FC<CollectionsModuleProps> = ({
  activeNav,
  colData,
  user,
  onReload,
  onNotify,
  onError,
}) => {
  const sub = activeNav.split(':')[1] || 'arrears';
  const caps = user?.access?.capabilities;
  const canAdd = !user || Boolean(caps?.canAdd);
  const canEdit = !user || Boolean(caps?.canEdit);
  const canPay = !user || Boolean(caps?.canPay);
  const canApprove = !user || Boolean(caps?.canApprove);

  const overdueFacilities = colData.overdueFacilities || [];
  const activeFacilities = colData.activeFacilities || overdueFacilities;
  const employerFollowups = colData.employerFollowups || [];
  const allOpenEmployerAdvances = colData.allOpenEmployerAdvances || employerFollowups;
  const ptps = colData.ptps || [];
  const actions = colData.actions || [];
  const cases = colData.cases || [];
  const summary = colData.portfolioSummary;

  // Arrears filters & selection
  const [search, setSearch] = useState('');
  const [bucketFilter, setBucketFilter] = useState('ALL');
  const [productFilter, setProductFilter] = useState('ALL');
  const [selectedFacId, setSelectedFacId] = useState('');

  // Modals
  const [logActionModal, setLogActionModal] = useState<any | null>(null);
  const [actionForm, setActionForm] = useState({
    actionType: 'CALL',
    channel: 'PHONE',
    outcome: 'CONTACTED',
    notes: '',
    nextFollowupDate: '',
  });

  const [reminderModal, setReminderModal] = useState<any | null>(null);
  const [reminderChannel, setReminderChannel] = useState<'WHATSAPP' | 'EMAIL' | 'SMS'>('WHATSAPP');
  const [reminderTemplate, setReminderTemplate] = useState<'FRIENDLY' | 'DEMAND' | 'CRB_30DAY'>('DEMAND');
  const [reminderRecipient, setReminderRecipient] = useState('');
  const [reminderLaunchUrl, setReminderLaunchUrl] = useState('');
  const [reminderText, setReminderText] = useState('');

  const [newPtpModalOpen, setNewPtpModalOpen] = useState(false);
  const [ptpForm, setPtpForm] = useState({
    facilityId: '',
    promisedAmountKes: '',
    promisedDate: '',
    expectedChannel: 'BANK_TRANSFER' as 'BANK_TRANSFER' | 'MPESA' | 'CHEQUE',
    notes: '',
  });

  const [settlePtpModal, setSettlePtpModal] = useState<any | null>(null);
  const [settlePtpForm, setSettlePtpForm] = useState({
    paidAmountKes: 0,
    channel: 'BANK_TRANSFER' as 'BANK_TRANSFER' | 'MPESA',
    externalRef: '',
    valueDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi' }).format(new Date()),
    notes: '',
  });

  const [recoveryDrawdownId, setRecoveryDrawdownId] = useState('');
  const [recoveryPayModal, setRecoveryPayModal] = useState<any | null>(null);
  const [recoveryPayForm, setRecoveryPayForm] = useState({
    channel: 'BANK_TRANSFER' as 'BANK_TRANSFER' | 'MPESA' | 'CHEQUE',
    externalRef: '',
    amountKes: '',
    proofNotes: 'Collections recovery remittance',
  });

  // Legal / CRB / Provision / Write-Off modals
  const [escalateModal, setEscalateModal] = useState<any | null>(null);
  const [escalateForm, setEscalateForm] = useState({
    facilityId: '',
    stage: 'CRB_30DAY_NOTICE' as 'EARLY_ARREARS' | 'DEMAND_LETTER' | 'CRB_30DAY_NOTICE' | 'LEGAL_RECOVERY' | 'RESTRUCTURED',
    crbDisputeHold: false,
    externalCounsel: '',
    notes: '',
  });
  const [noticeModal, setNoticeModal] = useState<any | null>(null);
  const printableCrbNotice = noticeModal?.stage === 'CRB_30DAY_NOTICE' && noticeModal.notice_issued_date &&
    noticeModal.crb_notice_expiry_date && noticeModal.crb_dispute_hold !== 1 &&
    !['SETTLED', 'WRITTEN_OFF'].includes(noticeModal.facility_status);
  const [provisionModal, setProvisionModal] = useState<any | null>(null);
  const [provisionAmtKes, setProvisionAmtKes] = useState(0);
  const [provisionReason, setProvisionReason] = useState('CBK / IFRS-9 stage credit loss allowance');
  const [writeOffModal, setWriteOffModal] = useState<any | null>(null);
  const [writeOffRationale, setWriteOffRationale] = useState('');

  // Employer Followup Remittance ref & generated invoice link banner
  const [empRemitRef, setEmpRemitRef] = useState('');
  const [generatedEmpInvoice, setGeneratedEmpInvoice] = useState<any | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [submittingModal, setSubmittingModal] = useState(false);

  const filteredOverdue = useMemo(() => {
    const q = search.trim().toLowerCase();
    return overdueFacilities.filter((f) => {
      const matchQ =
        !q ||
        f.facility_no?.toLowerCase().includes(q) ||
        f.obligor_name?.toLowerCase().includes(q) ||
        f.contact_name?.toLowerCase().includes(q);
      const matchBucket = bucketFilter === 'ALL' || f.par_bucket === bucketFilter;
      const matchProd = productFilter === 'ALL' || f.product_family === productFilter;
      return matchQ && matchBucket && matchProd;
    });
  }, [overdueFacilities, search, bucketFilter, productFilter]);

  useEffect(() => {
    if (filteredOverdue.length === 0) {
      if (selectedFacId) setSelectedFacId('');
      return;
    }
    if (!selectedFacId || !filteredOverdue.some((f) => f.id === selectedFacId)) {
      setSelectedFacId(filteredOverdue[0].id);
    }
  }, [filteredOverdue, selectedFacId]);

  const selectedFac = useMemo(
    () => filteredOverdue.find((f) => f.id === selectedFacId) || filteredOverdue[0] || null,
    [filteredOverdue, selectedFacId]
  );

  const selectedFacActions = useMemo(
    () => (selectedFac ? actions.filter((a) => a.facility_id === selectedFac.id) : []),
    [actions, selectedFac]
  );

  const selectedFacPtps = useMemo(
    () => (selectedFac ? ptps.filter((p) => p.facility_id === selectedFac.id) : []),
    [ptps, selectedFac]
  );

  // Build dynamic reminder template message (Friendly / Overdue Demand / 30-Day CRB Notice)
  const buildReminderCopy = (
    fac: any,
    tpl: 'FRIENDLY' | 'DEMAND' | 'CRB_30DAY'
  ): string => {
    const invoice = fac.ageing_invoice;
    const source = fac.ageing_source_ref ? ' Reference ' + fac.ageing_source_ref + ', due ' + fac.ageing_due_date + '.' : '';
    const dueAmount = invoice ? ' Remaining invoice balance: ' + formatKes(invoice.total_amount_cents - invoice.paid_amount_cents) + '.' : '';
    const invLink = invoice?.share_token ? '\nInvoice link: ' + window.location.origin + '/invoice/' + invoice.share_token : '';
    if (tpl === 'FRIENDLY') {
      return `Hello ${fac.contact_name || fac.obligor_name}, gentle reminder that MKASH facility ${fac.facility_no} has a payment ${fac.days_past_due} days past due.${source}${dueAmount} Please use the payment instructions on your agreement and quote ${fac.facility_no}.${invLink}`;
    }
    if (tpl === 'CRB_30DAY') {
      return `STATUTORY 30-DAY NOTICE (CBK CRB REGULATIONS): ${fac.obligor_name}, your MKASH facility ${fac.facility_no} has a payment ${fac.days_past_due} days past due.${source}${dueAmount} Please refer to the notice issued on ${fac.escalation_case.notice_issued_date}. The existing notice expires on ${fac.escalation_case.crb_notice_expiry_date}. Contact Credit Collections to arrange settlement or raise any dispute.${invLink}`;
    }
    return `FORMAL PAYMENT DEMAND: Dear ${fac.contact_name || fac.obligor_name}, MKASH facility ${fac.facility_no} has a payment ${fac.days_past_due} days past due.${source}${dueAmount} Please use the payment instructions on your agreement and quote ${fac.facility_no}.${invLink}`;
  };

  const canPrepareCrbReminder = (fac: any) => !['SETTLED', 'WRITTEN_OFF'].includes(fac.status)
    && fac.escalation_case?.stage === 'CRB_30DAY_NOTICE'
    && fac.escalation_case.notice_issued_date && fac.escalation_case.crb_notice_expiry_date
    && !fac.escalation_case.crb_dispute_hold;

  const openReminder = (fac: any, ch: 'WHATSAPP' | 'EMAIL' | 'SMS' = 'WHATSAPP') => {
    const tpl: 'FRIENDLY' | 'DEMAND' | 'CRB_30DAY' =
      Number(fac.days_past_due || 0) >= 60 && canPrepareCrbReminder(fac) ? 'CRB_30DAY' : Number(fac.days_past_due || 0) >= 16 ? 'DEMAND' : 'FRIENDLY';
    setReminderLaunchUrl('');
    setReminderModal(fac);
    setReminderChannel(ch);
    setReminderTemplate(tpl);
    setReminderRecipient(ch === 'EMAIL' ? fac.contact_email || '' : fac.contact_phone || '');
    setReminderText(buildReminderCopy(fac, tpl));
  };

  const handleSendReminder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reminderModal) return;
    try {
      const actionType =
        reminderChannel === 'WHATSAPP'
          ? 'WHATSAPP_REMINDER'
          : reminderChannel === 'EMAIL'
          ? 'EMAIL_REMINDER'
          : 'SMS_REMINDER';
      const res = await apiFetch<{ dispatch: { whatsappUrl: string | null; mailtoUrl: string | null; smsUrl: string | null } }>(
        '/finance/collections/actions',
        {
          method: 'POST',
          body: JSON.stringify({
            facilityId: reminderModal.id,
            smeId: reminderModal.obligor_type === 'SME' ? reminderModal.obligor_id : undefined,
            actionType,
            channel: reminderChannel,
            recipient: reminderRecipient,
            outcome: 'REMINDER_PREPARED',
            notes: `[${reminderTemplate}] ${reminderText}`,
            messageText: reminderText,
          }),
        }
      );
      const url = reminderChannel === 'WHATSAPP' ? res.dispatch.whatsappUrl : reminderChannel === 'EMAIL' ? res.dispatch.mailtoUrl : res.dispatch.smsUrl;
      if (!url) throw new Error('The recipient does not have a valid contact address.');
      setReminderLaunchUrl(url);
      onNotify(`Prepared ${reminderChannel} reminder for ${reminderModal.facility_no}.`);
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Failed to log reminder');
    }
  };

  return (
    <div className="space-y-5">
      {/* ==================== 1. ARREARS & PAR AGEING WORKBENCH ==================== */}
      {sub === 'arrears' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#162E6E] inline-flex items-center gap-2">
                <AlertTriangle className="h-5 w-5 text-[#0149C5]" /> Collections, Arrears &amp; PAR Ageing Workbench
              </h1>
              <p className="text-xs text-[#4A5878]">
                CBK / IFRS-9 PAR bucket triage, collector contact logging, WhatsApp/Email/SMS reminders &amp; Promise-to-Pay recovery
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() =>
                  downloadCsv(
                    'ritch_capital_par_ageing.csv',
                    ['Facility No', 'Obligor', 'Product', 'DPD', 'PAR Bucket', 'Outstanding (KES)', 'CBK Provision %', 'Recommended Prov (KES)', 'Status'],
                    filteredOverdue.map((f) => [
                      f.facility_no,
                      f.obligor_name,
                      f.product_family,
                      f.days_past_due,
                      f.par_label,
                      (Number(f.outstanding_principal_cents || 0) / 100).toFixed(2),
                      f.cbk_provision_rate_pct,
                      (Number(f.recommended_provision_cents || 0) / 100).toFixed(2),
                      f.status,
                    ])
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 text-xs font-semibold text-[#162E6E] hover:bg-[#F1F6FF]"
              >
                <Download className="h-3.5 w-3.5" /> Export PAR CSV
              </button>
              {canAdd && (
                <button
                  type="button"
                  onClick={() => {
                    const target = selectedFac || activeFacilities[0];
                    setPtpForm({facilityId: target?.id || '', promisedAmountKes: '', promisedDate: '', expectedChannel: 'BANK_TRANSFER', notes: ''});
                    setNewPtpModalOpen(true);
                  }}
                  className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold"
                >
                  <Plus className="h-4 w-4" /> Log Promise to Pay
                </button>
              )}
            </div>
          </div>

          {/* Top 4 KPIs */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Total PAR (>0 DPD)"
              value={formatKes(summary?.totalParCents || 0)}
              context={`${summary?.parRatioPct ?? 0}% of active book`}
              tone="magenta"
            />
            <MetricCard
              label="PAR 30+ Ratio"
              value={`${summary?.par30RatioPct ?? 0}%`}
              context={formatKes(summary?.par30PlusCents || 0)}
              tone="orange"
            />
            <MetricCard
              label="Open PTP Value"
              value={formatKes(summary?.openPtpValueCents || 0)}
              context={`${summary?.openPtpCount ?? 0} open • ${summary?.ptpKeptRatePct ?? 100}% kept`}
              tone="teal"
            />
            <MetricCard
              label="IFRS-9 Provision"
              value={formatKes(summary?.recommendedProvisionCents || 0)}
              context={`Booked GL 1290: ${formatKes(summary?.bookedAllowanceCents || 0)}`}
              tone="purple"
            />
          </div>

          {/* Interactive Clickable CBK / IFRS-9 PAR Ageing Bucket Strip */}
          {summary?.buckets && (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5 text-xs">
              <button
                type="button"
                onClick={() => setBucketFilter('ALL')}
                className={`rounded-2xl border p-3.5 text-left transition ${
                  bucketFilter === 'ALL'
                    ? 'border-[#162E6E] bg-[#F1F6FF] shadow-sm'
                    : 'border-[#DCE4F2] bg-white hover:border-[#0149C5]/40'
                }`}
              >
                <div className="text-[10px] font-bold uppercase text-[#4A5878]">All Overdue Queue</div>
                <div className="mt-1 font-mono-num text-base font-extrabold text-[#162E6E]">
                  {overdueFacilities.length} account(s)
                </div>
                <div className="text-[10px] text-[#0149C5]">{formatKes(summary.totalParCents)}</div>
              </button>
              {summary.buckets.map((b) => {
                const active = bucketFilter === b.key;
                const borderAccent =
                  b.key === 'LOSS_90_PLUS'
                    ? 'border-l-[#B42318]'
                    : b.key === 'DOUBTFUL_61_90'
                    ? 'border-l-[#1F9D45]'
                    : b.key === 'SUBSTANDARD_31_60'
                    ? 'border-l-[#7BE495]'
                    : 'border-l-[#17803A]';
                return (
                  <button
                    key={b.key}
                    type="button"
                    onClick={() => setBucketFilter(active ? 'ALL' : b.key)}
                    className={`rounded-2xl border border-l-4 ${borderAccent} p-3.5 text-left transition ${
                      active ? 'border-[#162E6E] bg-[#F1F6FF] shadow-sm' : 'border-[#DCE4F2] bg-white hover:bg-[#F7F9FE]'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-bold uppercase text-[#4A5878]">{b.label}</span>
                      <span className="font-mono-num text-[10px] font-bold text-[#0149C5]">{b.provisionRatePct}% prov</span>
                    </div>
                    <div className="mt-1 font-mono-num text-base font-extrabold text-[#162E6E]">
                      {formatKes(b.exposureCents)}
                    </div>
                    <div className="text-[10px] text-[#4A5878]">{b.count} facility(ies)</div>
                  </button>
                );
              })}
            </div>
          )}

          {/* Filter Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#DCE4F2] bg-white px-4 py-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#4A5878]" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search facility no, obligor, contact..."
                className="w-64 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] py-1.5 pl-8 pr-3 text-xs text-[#162E6E]"
              />
            </div>
            <select
              value={productFilter}
              onChange={(e) => setProductFilter(e.target.value)}
              className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-1.5 text-xs font-medium text-[#162E6E]"
            >
              <option value="ALL">All Product Families</option>
              <option value="WORKING_CAPITAL">Working Capital</option>
              <option value="DIGITAL_INFRASTRUCTURE">Digital Infrastructure</option>
              <option value="PAYROLL_FINANCING">Payroll Overdraft (Manual Only)</option>
            </select>
          </div>

          {/* Split-Pane Collector Workbench */}
          <div className="grid gap-5 lg:grid-cols-12">
            {/* Left Queue (5 cols) */}
            <div className="space-y-2.5 lg:col-span-5">
              {filteredOverdue.length === 0 ? (
                <div className="rounded-2xl border border-[#DCE4F2] bg-white p-8 text-center text-xs text-[#4A5878]">
                  No overdue accounts match the selected PAR bucket / filter.
                </div>
              ) : (
                filteredOverdue.map((f) => {
                  const active = selectedFac?.id === f.id;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setSelectedFacId(f.id)}
                      className={`w-full rounded-2xl border p-4 text-left transition ${
                        active
                          ? 'border-[#162E6E] bg-[#F1F6FF] shadow-sm'
                          : 'border-[#DCE4F2] bg-white hover:border-[#0149C5]/40'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono-num text-xs font-extrabold text-[#162E6E]">{f.facility_no}</span>
                            <Badge tone={colTone(f.par_bucket)}>{f.days_past_due} DPD</Badge>
                            {f.in_default && <Badge tone="red">IN DEFAULT</Badge>}
                            {f.product_family === 'PAYROLL_FINANCING' && (
                              <Badge tone="purple">NO AUTO-DEBIT</Badge>
                            )}
                          </div>
                          <div className="mt-1 text-sm font-bold text-[#0F1B3D]">{f.obligor_name}</div>
                          <div className="text-[11px] text-[#4A5878]">
                            {f.par_label} • {f.product_family}
                            {f.instalment_arrears_cents > 0 && <b className="block text-[#B42318]">Overdue instalments {formatKes(f.instalment_arrears_cents)}</b>}
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <div className="font-mono-num text-sm font-extrabold text-[#B42318]">
                            {formatKes(f.outstanding_principal_cents)}
                          </div>
                          <div className="mt-1 whitespace-nowrap">
                            <Badge tone={colTone(f.escalation_case?.stage || f.status)}>
                              {(f.escalation_case?.stage || f.status).replace(/_/g, ' ')}
                            </Badge>
                          </div>
                        </div>
                      </div>
                      {f.escalation_case?.crb_dispute_hold === 1 && (
                        <div className="mt-2 inline-flex items-center gap-1 rounded-lg bg-[#FEF3F2] px-2 py-0.5 text-[10px] font-bold text-[#B42318]">
                          <ShieldAlert className="h-3 w-3" /> CRB Dispute Hold Active (Reg 40)
                        </div>
                      )}
                    </button>
                  );
                })
              )}
            </div>

            {/* Right Recovery Inspector (7 cols) */}
            <div className="lg:col-span-7">
              {selectedFac ? (
                <div className="overflow-hidden rounded-2xl border border-[#DCE4F2] bg-white shadow-xs">
                  <div className="bg-gradient-to-r from-[#162E6E] via-[#042A9C] to-[#0149C5] p-5 text-white">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono-num text-xs font-bold text-[#7BE495]">{selectedFac.facility_no}</span>
                          <span className="rounded-full bg-white/15 px-2.5 py-0.5 text-[10px] font-bold">
                            {selectedFac.par_label}
                          </span>
                          {selectedFac.product_family === 'PAYROLL_FINANCING' && (
                            <span className="rounded-full bg-[#7BE495] px-2.5 py-0.5 text-[10px] font-extrabold text-[#162E6E]">
                              MANUAL REPAYMENT ONLY • NO AUTO-DEBIT
                            </span>
                          )}
                        </div>
                        <h2 className="mt-1.5 font-display text-lg font-extrabold">{selectedFac.obligor_name}</h2>
                        <div className="mt-0.5 text-xs text-white/85">
                          Contact: <strong>{selectedFac.contact_name}</strong> • {selectedFac.contact_phone || 'No phone'} • {selectedFac.contact_email || 'No email'}
                        </div>
                      </div>
                      <div className="text-right">
                        <div className="text-[10px] uppercase text-white/75">{selectedFac.monthly_instalment_cents > 0 ? 'Loan balance' : 'Overdue Principal'}</div>
                        <div className="font-mono-num text-xl font-extrabold text-[#7BE495]">
                          {formatKes(selectedFac.outstanding_principal_cents)}
                        </div>
                        <div className="text-[10px] text-white/80">
                          {selectedFac.days_past_due} DPD • {selectedFac.ageing_due_date ? `Due ${selectedFac.ageing_due_date} · ${selectedFac.ageing_source_ref}` : 'Recorded facility ageing'}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="space-y-4 p-5 text-xs">
                    {/* Quick Action Bar */}
                    <div className="grid gap-2 sm:grid-cols-4">
                      {canAdd && (
                        <>
                          <button
                            type="button"
                            onClick={() => openReminder(selectedFac, 'WHATSAPP')}
                            className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#17803A] py-2 font-semibold text-white hover:bg-[#126430]"
                          >
                            <MessageCircle className="h-3.5 w-3.5" /> Send Reminder
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setLogActionModal(selectedFac);
                              setActionForm({ actionType: 'CALL', channel: 'PHONE', outcome: 'CONTACTED', notes: '', nextFollowupDate: '' });
                            }}
                            className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#162E6E]/25 bg-white py-2 font-semibold text-[#162E6E] hover:bg-[#F1F6FF]"
                          >
                            <PhoneCall className="h-3.5 w-3.5" /> Log Call/Note
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setPtpForm({
                                facilityId: selectedFac.id,
                                promisedAmountKes: '',
                                promisedDate: '',
                                expectedChannel: 'BANK_TRANSFER',
                                notes: '',
                              });
                              setNewPtpModalOpen(true);
                            }}
                            className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#0149C5]/35 bg-[#F1F6FF] py-2 font-semibold text-[#0149C5] hover:bg-[#0149C5] hover:text-white transition"
                          >
                            <CalendarCheck className="h-3.5 w-3.5" /> Record PTP
                          </button>
                        </>
                      )}
                      {canPay && (
                        <button
                          type="button"
                          onClick={() => {
                            setRecoveryDrawdownId('');
                            setRecoveryPayModal(selectedFac);
                            setRecoveryPayForm({
                              channel: 'BANK_TRANSFER',
                              externalRef: '',
                              amountKes: selectedFac.instalment_arrears_cents > 0 ? String(selectedFac.instalment_arrears_cents / 100) : '',
                              proofNotes: 'Collections recovery payment',
                            });
                          }}
                          className="rc-btn-primary inline-flex items-center justify-center gap-1.5 rounded-xl py-2 font-semibold"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" /> Record payment
                        </button>
                      )}
                    </div>

                    {selectedFac.monthly_instalment_cents > 0 && <LoanInstalments id={selectedFac.id} version={selectedFac} manage={canApprove && !user?.isPreview} onChanged={onReload} />}

                    {/* Key Risk & Legal Strip */}
                    <div className="grid gap-3 sm:grid-cols-3">
                      <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                        <div className="text-[10px] font-bold uppercase text-[#4A5878]">CBK Provision ({selectedFac.cbk_provision_rate_pct}%)</div>
                        <div className="mt-1 font-mono-num text-sm font-extrabold text-[#162E6E]">
                          {formatKes(selectedFac.recommended_provision_cents)}
                        </div>
                      </div>
                      <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                        <div className="text-[10px] font-bold uppercase text-[#4A5878]">Active Collateral</div>
                        <div className="mt-1 font-bold text-[#162E6E]">{selectedFac.collateral_count} asset(s) linked</div>
                      </div>
                      <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                        <div className="text-[10px] font-bold uppercase text-[#4A5878]">Repayment Mode</div>
                        <div className="mt-1 font-semibold text-[#17803A]">{selectedFac.repayment_mode}</div>
                      </div>
                    </div>

                    {/* Active PTPs on Account */}
                    {selectedFacPtps.length > 0 && (
                      <div className="rounded-xl border border-[#17803A]/35 bg-[#F2FAF3] p-3.5 space-y-2">
                        <div className="font-bold text-[#126430]">Promises to Pay on this Account ({selectedFacPtps.length})</div>
                        {selectedFacPtps.map((p) => (
                          <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white p-2.5 border border-[#DCE4F2]">
                            <div>
                              <span className="font-mono-num font-bold text-[#162E6E]">{p.ptp_no}</span> • Promised{' '}
                              <strong className="font-mono-num text-[#17803A]">{formatKes(p.promised_amount_cents)}</strong> by{' '}
                              <strong className="font-mono-num">{p.promised_date}</strong> ({p.expected_channel})
                            </div>
                            <Badge tone={colTone(p.status)}>{p.status}</Badge>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Collector Contact Timeline */}
                    <div>
                      <div className="mb-2 font-bold text-[#162E6E]">Collector Activity &amp; Contact Timeline ({selectedFacActions.length})</div>
                      {selectedFacActions.length === 0 ? (
                        <p className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 text-[#4A5878]">
                          No collector interactions logged yet for this facility.
                        </p>
                      ) : (
                        <div className="max-h-56 space-y-2 overflow-y-auto pr-1">
                          {selectedFacActions.map((a) => (
                            <div key={a.id} className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5">
                                  <Badge tone="purple">{a.action_type.replace(/_/g, ' ')}</Badge>
                                  <span className="font-bold text-[#162E6E]">{a.outcome}</span>
                                </div>
                                <span className="font-mono-num text-[10px] text-[#4A5878]">
                                  {a.logged_by} • {String(a.created_at || '').slice(0, 16).replace('T', ' ')}
                                </span>
                              </div>
                              <p className="mt-1 text-[11px] text-[#4A5878]">{a.notes}</p>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="rounded-2xl border border-[#DCE4F2] bg-white p-8 text-center text-xs text-[#4A5878]">
                  Select an overdue account to inspect its recovery dossier.
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* ==================== 2. PROMISES TO PAY (PTP) ==================== */}
      {sub === 'ptp' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#162E6E] inline-flex items-center gap-2">
                <CalendarCheck className="h-5 w-5 text-[#17803A]" /> Promises to Pay (PTP) Ledger
              </h1>
              <p className="text-xs text-[#4A5878]">
                Track borrower payment commitments, send pre-due WhatsApp/SMS nudges &amp; post recovery receipts directly on settlement
              </p>
            </div>
            {canAdd && (
              <button
                type="button"
                onClick={() => {
                  const target = overdueFacilities[0] || activeFacilities[0];
                  setPtpForm({
                    facilityId: target?.id || '',
                    promisedAmountKes: '',
                    promisedDate: '',
                    expectedChannel: 'BANK_TRANSFER',
                    notes: '',
                  });
                  setNewPtpModalOpen(true);
                }}
                className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold"
              >
                <Plus className="h-4 w-4" /> New Promise to Pay
              </button>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard label="Open PTP Value" value={formatKes(summary?.openPtpValueCents || 0)} tone="teal" />
            <MetricCard label="Open Commitments" value={`${summary?.openPtpCount ?? 0} active`} tone="purple" />
            <MetricCard label="PTP Kept Rate" value={summary?.ptpKeptRatePct == null ? '—' : `${summary.ptpKeptRatePct}%` } tone="orange" />
            <MetricCard
              label="Broken PTPs"
              value={String(ptps.filter((p) => p.status === 'BROKEN').length)}
              tone="magenta"
            />
          </div>

          <div className="overflow-x-auto rounded-2xl border border-[#DCE4F2] bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[11px] font-bold uppercase text-[#4A5878]">
                <tr>
                  <th className="px-4 py-3">PTP No &amp; Facility</th>
                  <th className="px-4 py-3">Obligor &amp; Owner</th>
                  <th className="px-4 py-3 text-right">Promised / Paid</th>
                  <th className="px-4 py-3">Promised Date &amp; Channel</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DCE4F2]">
                {ptps.map((p) => (
                  <tr key={p.id} className="hover:bg-[#F7F9FE]">
                    <td className="px-4 py-3">
                      <div className="font-mono-num font-bold text-[#162E6E]">{p.ptp_no}</div>
                      <div className="text-[10px] text-[#0149C5]">{p.facility_no} • {p.days_past_due} DPD</div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-semibold text-[#0F1B3D]">{p.obligor_name}</div>
                      <div className="text-[10px] text-[#4A5878]">Owner: {p.assigned_to} • {p.notes}</div>
                    </td>
                    <td className="px-4 py-3 text-right font-mono-num">
                      <div className="font-extrabold text-[#162E6E]">{formatKes(p.promised_amount_cents)}</div>
                      {Number(p.paid_amount_cents || 0) > 0 && (
                        <div className="text-[10px] text-[#17803A]">Paid: {formatKes(p.paid_amount_cents)}</div>
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono-num">
                      <div className="font-bold text-[#0149C5]">{p.promised_date}</div>
                      <div className="text-[10px] text-[#4A5878]">{p.expected_channel}</div>
                    </td>
                    <td className="px-4 py-3">
                      <Badge tone={colTone(p.status)}>{p.status}</Badge>
                    </td>
                    <td className="px-4 py-3 text-right">
                      {['OPEN', 'PARTIALLY_KEPT'].includes(p.status) ? (
                        <div className="inline-flex flex-wrap justify-end gap-1.5">
                          {canPay && (
                            <button
                              type="button"
                              onClick={() => {
                                setSettlePtpModal(p);
                                setSettlePtpForm({
                                  paidAmountKes: (p.promised_amount_cents - p.paid_amount_cents) / 100,
                                  channel: p.expected_channel === 'MPESA' ? 'MPESA' : 'BANK_TRANSFER',
                                  externalRef: '',
                                  valueDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi' }).format(new Date()),
                                  notes: '',
                                });
                              }}
                              className="rounded-lg bg-[#17803A] px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-[#126430]"
                            >
                              Mark Kept &amp; Post
                            </button>
                          )}
                          {canEdit && (
                            <button
                              type="button"
                              disabled={busyKey === `ptp-${p.id}` || p.promised_date >= new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi' }).format(new Date())}
                              onClick={async () => {
                                setBusyKey(`ptp-${p.id}`);
                                try {
                                  await apiFetch(`/finance/collections/ptps/${p.id}/status`, {
                                    method: 'PATCH',
                                    body: JSON.stringify({ status: 'BROKEN', notes: 'Payment not received by promised date' }),
                                  });
                                  onNotify(`Flagged ${p.ptp_no} as BROKEN and logged escalation action.`);
                                  onReload();
                                } catch (err: unknown) {
                                  onError(err instanceof Error ? err.message : 'Update failed');
                                } finally {
                                  setBusyKey(null);
                                }
                              }}
                              className="rounded-lg bg-[#B42318] px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-[#8F1A12] disabled:opacity-50"
                            >
                              Flag Broken
                            </button>
                          )}
                        </div>
                      ) : (
                        <span className="text-[11px] font-semibold text-[#4A5878]">Closed</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* ==================== 3. EMPLOYER FOLLOW-UPS (SA-04 / SA-05) ==================== */}
      {sub === 'employer-followups' && (
        <>
          <div>
            <h1 className="font-display text-xl font-extrabold text-[#162E6E] inline-flex items-center gap-2">
              <Building2 className="h-5 w-5 text-[#0149C5]" /> Employer Obligor Follow-ups (Salary Advances)
            </h1>
            <p className="text-xs text-[#4A5878]">
              Departed staff indemnity recovery &amp; employer remittance enforcement under signed Employer Undertakings (SA-04, SA-05 &amp; SA-07)
            </p>
          </div>

          {/* Mandatory Employer Obligor Rule Banner */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#162E6E]/20 bg-gradient-to-r from-[#162E6E] to-[#042A9E] p-4 text-xs text-white">
            <div className="flex items-start gap-2.5">
              <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-[#7BE495]" />
              <div>
                <div className="font-bold text-[#7BE495]">Contractual Employer Obligor Rule (SA-04 / SA-05)</div>
                <p className="mt-0.5 text-white/90">
                  When an SME employee is marked <strong>FIRED</strong> or <strong>LEFT</strong> with an open Salary Advance, the <strong>Employer SME remains the sole contractual repayment obligor</strong>. Never convert departed staff into direct retail debtors — issue settlement demands &amp; recovery invoices directly to Employer HR/Finance.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-white/80">Remittance Ref:</span>
              <input
                aria-label="Employer remittance reference"
                placeholder="External payment reference"
                value={empRemitRef}
                onChange={(e) => setEmpRemitRef(e.target.value)}
                className="rounded-lg bg-white/15 px-2.5 py-1 font-mono-num text-xs text-white placeholder-white/60 border border-white/25"
              />
            </div>
          </div>

          {generatedEmpInvoice && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#17803A]/40 bg-[#F2FAF3] p-4 text-xs text-[#126430]">
              <div>
                <strong>Employer Recovery Invoice Generated:</strong>{' '}
                <span className="font-mono-num font-bold text-[#162E6E]">{generatedEmpInvoice.invoice_no}</span> for{' '}
                <strong>{generatedEmpInvoice.obligor_name}</strong> ({formatKes(generatedEmpInvoice.total_amount_cents)}).
              </div>
              {generatedEmpInvoice.share_token && (
                <a
                  href={`${window.location.origin}/invoice/${generatedEmpInvoice.share_token}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-lg bg-[#17803A] px-3 py-1.5 font-semibold text-white hover:bg-[#126430]"
                >
                  Open Shareable Invoice Link <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
          )}

          {/* Flagged Departed-Staff Advances */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
            <h2 className="text-sm font-extrabold text-[#162E6E]">
              Flagged Departed Staff / Overdue Employer Obligors ({employerFollowups.length})
            </h2>
            {employerFollowups.length === 0 ? (
              <p className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 text-xs text-[#4A5878]">
                No departed-employee follow-up flags are currently open. When an employer marks a staff member FIRED or LEFT with an open advance, it automatically routes here for Employer Obligor recovery.
              </p>
            ) : (
              <div className="space-y-3">
                {employerFollowups.map((sa) => (
                  <div key={sa.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#F59E0B]/40 bg-[#FFF7ED] p-4 text-xs">
                    <div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono-num font-bold text-[#162E6E]">{sa.advance_no}</span>
                        <Badge tone="magenta">Employee {sa.employee_status}</Badge>
                        <Badge tone="purple">Employer Obligor: {sa.sme_name}</Badge>
                      </div>
                      <div className="mt-1 text-[#162E6E]">
                        Beneficiary: <strong>{sa.employee_name}</strong> ({sa.employee_code}) • Remaining:{' '}
                        <strong className="font-mono-num">{formatKes(sa.recovery_balance_cents)}</strong>
                      </div>
                      <div className="mt-0.5 text-[11px] text-[#4A5878]">
                        Employer Contact: {sa.sme_contact_name} • {sa.sme_contact_phone} • {sa.sme_contact_email}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {sa.recovery_token ? (
                        <a className="rounded-lg border border-[#17803A]/30 px-3 py-1.5 font-semibold text-[#126430]" href={`/invoice/${sa.recovery_token}`} target="_blank" rel="noopener noreferrer">View {sa.recovery_invoice_no}</a>
                      ) : canAdd && (
                        <button
                          type="button"
                          disabled={busyKey === `emp-inv-${sa.id}`}
                          onClick={async () => {
                            setBusyKey(`emp-inv-${sa.id}`);
                            try {
                              const res = await apiFetch<{ invoice: any }>('/finance/collections/employer-followup/invoice', {
                                method: 'POST',
                                body: JSON.stringify({ salaryAdvanceId: sa.id }),
                              });
                              setGeneratedEmpInvoice(res.invoice);
                              onNotify(`Generated Employer Recovery Invoice ${res.invoice.invoice_no}.`);
                              onReload();
                            } catch (err: unknown) {
                              onError(err instanceof Error ? err.message : 'Invoice generation failed');
                            } finally {
                              setBusyKey(null);
                            }
                          }}
                          className="rounded-lg bg-[#0149C5] px-3 py-1.5 font-semibold text-white hover:bg-[#013A9E] disabled:opacity-50"
                        >
                          Generate Recovery Invoice
                        </button>
                      )}
                      {canPay && (
                        <button
                          type="button"
                          disabled={busyKey === `emp-rem-${sa.id}`}
                          onClick={async () => {
                            if (!empRemitRef.trim()) {
                              onError('Enter an external Remittance Ref before allocating.');
                              return;
                            }
                            setBusyKey(`emp-rem-${sa.id}`);
                            try {
                              const res = await apiFetch<{ pendingApproval?:boolean;message?:string;results: Array<{ status: string; reason: string }> }> (
                                '/finance/salary-advance-remittance',
                                {
                                  method: 'POST',
                                  body: JSON.stringify({
                                    smeId: sa.sme_id,
                                    advanceIds: [sa.id],
                                    channel: 'BANK_TRANSFER',
                                    externalRef: empRemitRef.trim(),
                                  }),
                                }
                              );
                              if(res.pendingApproval){onNotify(res.message!);onReload();return;}
                              const r = res.results[0];
                              if (r.status === 'DUPLICATE_REJECTED') onError(`SA-07 Duplicate Blocked: ${r.reason}`);
                              else {
                                setEmpRemitRef('');
                                onNotify(`Settled employer remittance for ${sa.advance_no}.`);
                              }
                              onReload();
                            } catch (err: unknown) {
                              onError(err instanceof Error ? err.message : 'Remittance failed');
                            } finally {
                              setBusyKey(null);
                            }
                          }}
                          className="rounded-lg bg-[#17803A] px-3 py-1.5 font-semibold text-white hover:bg-[#126430] disabled:opacity-50"
                        >
                          Submit remittance
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* All Open Employer-Backed Salary Advances (Proactive Monitoring) */}
          <div className="overflow-x-auto rounded-2xl border border-[#DCE4F2] bg-white">
            <div className="border-b border-[#DCE4F2] px-5 py-3 flex items-center justify-between">
              <h2 className="text-sm font-extrabold text-[#162E6E]">All Open Employer-Backed Advances ({allOpenEmployerAdvances.length})</h2>
              <span className="text-[11px] text-[#4A5878]">Proactive employer payroll cycle settlement monitoring</span>
            </div>
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[11px] font-bold uppercase text-[#4A5878]">
                <tr>
                  <th className="px-4 py-3">Advance No</th>
                  <th className="px-4 py-3">Employer Obligor &amp; HR Contact</th>
                  <th className="px-4 py-3">Employee Beneficiary</th>
                  <th className="px-4 py-3 text-right">Remaining</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DCE4F2]">
                {allOpenEmployerAdvances.map((sa) => (
                  <tr key={sa.id} className="hover:bg-[#F7F9FE]">
                    <td className="px-4 py-3 font-mono-num font-bold text-[#162E6E]">{sa.advance_no}</td>
                    <td className="px-4 py-3">
                      <div className="font-bold text-[#0F1B3D]">{sa.sme_name}</div>
                      <div className="text-[10px] text-[#4A5878]">{sa.sme_contact_name} • {sa.sme_contact_phone}</div>
                    </td>
                    <td className="px-4 py-3">
                      <span>{sa.employee_name}</span>{' '}
                      <Badge tone={sa.employee_status === 'ACTIVE' ? 'teal' : 'magenta'}>{sa.employee_status}</Badge>
                    </td>
                    <td className="px-4 py-3 text-right font-mono-num font-extrabold text-[#162E6E]">
                      {formatKes(sa.recovery_balance_cents)}
                    </td>
                    <td className="px-4 py-3"><Badge tone={colTone(sa.status)}>{sa.status}</Badge></td>
                    <td className="px-4 py-3 text-right">
                      {sa.recovery_token ? (
                        <a className="rounded-lg border border-[#17803A]/30 px-3 py-1.5 font-semibold text-[#126430]" href={`/invoice/${sa.recovery_token}`} target="_blank" rel="noopener noreferrer">View {sa.recovery_invoice_no}</a>
                      ) : canAdd && (
                        <button
                          type="button"
                          disabled={busyKey === `emp-inv-${sa.id}`}
                          onClick={async () => {
                            setBusyKey(`emp-inv-${sa.id}`);
                            try {
                              const res = await apiFetch<{ invoice: any }>('/finance/collections/employer-followup/invoice', {
                                method: 'POST',
                                body: JSON.stringify({ salaryAdvanceId: sa.id }),
                              });
                              setGeneratedEmpInvoice(res.invoice);
                              onNotify(`Generated Employer Settlement Invoice ${res.invoice.invoice_no}.`);
                              onReload();
                            } catch (err: unknown) {
                              onError(err instanceof Error ? err.message : 'Invoice generation failed');
                            } finally {
                              setBusyKey(null);
                            }
                          }}
                          className="rounded-lg border border-[#162E6E]/25 px-2.5 py-1 text-[10px] font-semibold text-[#162E6E] hover:bg-[#F1F6FF] disabled:opacity-50"
                        >
                          Issue Invoice
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* ==================== 4. LEGAL, CRB & WRITE-OFFS ==================== */}
      {sub === 'legal' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#162E6E] inline-flex items-center gap-2">
                <Gavel className="h-5 w-5 text-[#B42318]" /> Legal Recovery, Kenya CBK CRB Notices &amp; Write-Offs
              </h1>
              <p className="text-xs text-[#4A5878]">
                30-day statutory CBK CRB pre-listing notices, Reg 40 dispute holds, IFRS-9 provisions (GL 5030/1290) &amp; controlled write-offs
              </p>
            </div>
            {canEdit && (
              <button
                type="button"
                onClick={() => {
                  const target = overdueFacilities.find((f) => !['SETTLED', 'WRITTEN_OFF'].includes(f.status)) || activeFacilities[0];
                  setEscalateForm({
                    facilityId: target?.id || '',
                    stage: 'CRB_30DAY_NOTICE',
                    crbDisputeHold: target?.escalation_case?.crb_dispute_hold === 1,
                    externalCounsel: target?.escalation_case?.external_counsel || '',
                    notes: '',
                  });
                  setEscalateModal(target || { id: '' });
                }}
                className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold"
              >
                <Scale className="h-4 w-4" /> Open / Advance Escalation
              </button>
            )}
          </div>

          {/* CBK / IFRS-9 Provisioning Matrix */}
          {summary && (
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-extrabold text-[#162E6E]">CBK / IFRS-9 Provisioning Coverage Matrix</h2>
                <div className="text-xs">
                  Booked Allowance (GL 1290):{' '}
                  <strong className="font-mono-num text-[#17803A]">{formatKes(summary.bookedAllowanceCents)}</strong> vs Recommended:{' '}
                  <strong className="font-mono-num text-[#B42318]">{formatKes(summary.recommendedProvisionCents)}</strong>
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-4 text-xs">
                {summary.buckets.map((b) => (
                  <div key={b.key} className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                    <div className="font-bold text-[#162E6E]">{b.label}</div>
                    <div className="mt-1 text-[11px] text-[#4A5878]">Rate: <strong>{b.provisionRatePct}%</strong> • {b.count} acct(s)</div>
                    <div className="mt-1 font-mono-num font-extrabold text-[#B42318]">
                      Req: {formatKes(b.recommendedProvisionCents)}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Escalation Register */}
          <div className="overflow-x-auto rounded-2xl border border-[#DCE4F2] bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[11px] font-bold uppercase text-[#4A5878]">
                <tr>
                  <th className="px-4 py-3">Case &amp; Facility</th>
                  <th className="px-4 py-3">Stage &amp; CRB Statutory Window</th>
                  <th className="px-4 py-3 text-right">Exposure / Provision</th>
                  <th className="px-4 py-3">Dispute Hold (Reg 40)</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DCE4F2]">
                {cases.map((c) => (
                  <tr key={c.id} className="hover:bg-[#F7F9FE]">
                    <td className="px-4 py-3">
                      <div className="font-mono-num font-bold text-[#162E6E]">{c.case_no} • {c.facility_no}</div>
                      <div className="font-semibold text-[#0F1B3D]">{c.obligor_name}</div>
                      <div className="text-[10px] text-[#4A5878]">{c.days_past_due} DPD • {c.notes}</div>
                    </td>
                    <td className="px-4 py-3">
                      <Badge tone={colTone(c.stage)}>{c.stage.replace(/_/g, ' ')}</Badge>
                      {c.crb_notice_expiry_date && (
                        <div className="mt-1 font-mono-num text-[10px] font-bold text-[#B42318]">
                          30-Day CRB Expiry: {c.crb_notice_expiry_date}
                        </div>
                      )}
                      {c.external_counsel && (
                        <div className="text-[10px] text-[#4A5878]">Counsel: {c.external_counsel}</div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right font-mono-num">
                      <div className="font-extrabold text-[#162E6E]">{formatKes(c.outstanding_principal_cents)}</div>
                      <div className="text-[10px] text-[#17803A]">Prov: {formatKes(c.provision_cents)}</div>
                    </td>
                    <td className="px-4 py-3">
                      <button
                        type="button"
                        disabled={!canEdit || ['SETTLED', 'WRITTEN_OFF'].includes(c.facility_status) || busyKey === `hold-${c.facility_id}`}
                        onClick={async () => {
                          setBusyKey(`hold-${c.facility_id}`);
                          try {
                            await apiFetch('/finance/collections/cases', {
                              method: 'POST',
                              body: JSON.stringify({
                                facilityId: c.facility_id,
                                stage: c.stage,
                                crbDisputeHold: c.crb_dispute_hold !== 1,
                              }),
                            });
                            onNotify(
                              c.crb_dispute_hold === 1
                                ? `Lifted CRB Dispute Hold on ${c.facility_no}.`
                                : `Activated Kenya CBK CRB Reg 40 Dispute Hold on ${c.facility_no}.`
                            );
                            onReload();
                          } catch (err: unknown) {
                            onError(err instanceof Error ? err.message : 'Toggle failed');
                          } finally {
                            setBusyKey(null);
                          }
                        }}
                        className={`rounded-full px-2.5 py-1 text-[10px] font-bold transition disabled:opacity-60 ${
                          c.crb_dispute_hold === 1
                            ? 'bg-[#B42318] text-white'
                            : 'border border-[#DCE4F2] bg-[#F7F9FE] text-[#4A5878] hover:border-[#B42318]'
                        }`}
                      >
                        {c.crb_dispute_hold === 1 ? 'HOLD ACTIVE (Click to Lift)' : 'No Dispute'}
                      </button>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex flex-wrap justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => setNoticeModal(c)}
                          className="inline-flex items-center gap-1 rounded-lg border border-[#162E6E]/25 bg-white px-2.5 py-1 text-[10px] font-semibold text-[#162E6E] hover:bg-[#F1F6FF]"
                        >
                          <FileText className="h-3 w-3" /> Notice
                        </button>
                        {!['SETTLED', 'WRITTEN_OFF'].includes(c.facility_status) && canApprove && (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setProvisionModal({ ...c, requestId: crypto.randomUUID() });
                                setProvisionAmtKes(Math.max(0, (Number(c.recommended_provision_cents || 0) - Number(c.provision_cents || 0)) / 100));
                              }}
                              className="rounded-lg bg-[#17803A] px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-[#126430]"
                            >
                              Book Provision
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setWriteOffModal(c);
                                setWriteOffRationale('');
                              }}
                              className="rounded-lg bg-[#B42318] px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-[#8F1A12]"
                            >
                              Write-Off
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* ==================== MODALS ==================== */}
      {/* 1. Send Reminder (WhatsApp / Email / SMS) Modal */}
      <Modal open={!!reminderModal} onClose={() => setReminderModal(null)} title={reminderModal ? `Send Payment Reminder — ${reminderModal.facility_no}` : ''}>
        {reminderModal && (
          reminderLaunchUrl ? (
            <a href={reminderLaunchUrl} target="_blank" rel="noopener noreferrer" className="rc-btn-primary inline-flex rounded-xl px-4 py-2 text-xs font-semibold">
              Open {reminderChannel} draft
            </a>
          ) : <form onSubmit={handleSendReminder} className="space-y-3 text-xs">
            <div className="grid grid-cols-3 gap-1.5 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-1">
              {(['WHATSAPP', 'EMAIL', 'SMS'] as const).map((ch) => (
                <button
                  key={ch}
                  type="button"
                  onClick={() => {
                    setReminderChannel(ch);
                    setReminderRecipient(ch === 'EMAIL' ? reminderModal.contact_email || '' : reminderModal.contact_phone || '');
                  }}
                  className={`inline-flex items-center justify-center gap-1 rounded-lg py-1.5 font-bold ${
                    reminderChannel === ch ? 'bg-[#162E6E] text-white' : 'text-[#4A5878]'
                  }`}
                >
                  {ch === 'WHATSAPP' ? <MessageCircle className="h-3.5 w-3.5" /> : ch === 'EMAIL' ? <Mail className="h-3.5 w-3.5" /> : <MessageSquare className="h-3.5 w-3.5" />}
                  {ch}
                </button>
              ))}
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Notice Template</label>
              <select
                value={reminderTemplate}
                onChange={(e) => {
                  const next = e.target.value as 'FRIENDLY' | 'DEMAND' | 'CRB_30DAY';
                  setReminderTemplate(next);
                  setReminderText(buildReminderCopy(reminderModal, next));
                }}
                className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-semibold text-[#162E6E]"
              >
                <option value="FRIENDLY">Friendly Reminder (1–15 DPD)</option>
                <option value="DEMAND">Formal Overdue Demand (16–60 DPD)</option>
                <option value="CRB_30DAY" disabled={!canPrepareCrbReminder(reminderModal)}>Statutory 30-Day CBK CRB Pre-Listing Notice (60+ DPD)</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">
                Recipient {reminderChannel === 'EMAIL' ? 'Email' : 'Phone (+254...)'}
              </label>
              <input
                required
                type={reminderChannel === 'EMAIL' ? 'email' : 'tel'}
                pattern={reminderChannel === 'EMAIL' ? undefined : '(?:\\+?254|0)[17][0-9]{8}'}
                value={reminderRecipient}
                onChange={(e) => setReminderRecipient(e.target.value)}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
              />
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Message Content</label>
              <textarea
                required
                rows={5}
                value={reminderText}
                onChange={(e) => setReminderText(e.target.value)}
                className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-2.5 font-mono-num text-[11px]"
              />
            </div>
            <button type="submit" className="rc-btn-primary w-full inline-flex items-center justify-center gap-1.5 rounded-xl py-2.5 font-semibold">
              <Send className="h-3.5 w-3.5" /> Prepare {reminderChannel} draft
            </button>
          </form>
        )}
      </Modal>

      {/* 2. Log Call / Visit Note Modal */}
      <Modal open={!!logActionModal} onClose={() => setLogActionModal(null)} title={logActionModal ? `Log Collector Activity — ${logActionModal.facility_no}` : ''}>
        {logActionModal && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await apiFetch('/finance/collections/actions', {
                  method: 'POST',
                  body: JSON.stringify({
                    facilityId: logActionModal.id,
                    smeId: logActionModal.obligor_type === 'SME' ? logActionModal.obligor_id : undefined,
                    ...actionForm,
                    recipient: actionForm.actionType === 'CALL' ? logActionModal.contact_phone || logActionModal.obligor_name : logActionModal.obligor_name,
                  }),
                });
                setLogActionModal(null);
                onNotify(`Logged ${actionForm.actionType} outcome for ${logActionModal.facility_no}.`);
                onReload();
              } catch (err: unknown) {
                onError(err instanceof Error ? err.message : 'Failed to log action');
              }
            }}
            className="space-y-3 text-xs"
          >
            <div className="grid grid-cols-2 gap-2">
              <select
                value={actionForm.actionType}
                onChange={(e) => setActionForm({ ...actionForm, actionType: e.target.value, channel: e.target.value === 'SITE_VISIT' ? 'IN_PERSON' : e.target.value === 'DEMAND_NOTICE' ? 'WRITTEN' : 'PHONE' })}
                className="rounded-xl border border-[#DCE4F2] px-3 py-2"
              >
                <option value="CALL">Phone Call</option>
                <option value="SITE_VISIT">Field / Site Visit</option>
                <option value="DEMAND_NOTICE">Demand Notice</option>
              </select>
              <select
                value={actionForm.outcome}
                onChange={(e) => setActionForm({ ...actionForm, outcome: e.target.value })}
                className="rounded-xl border border-[#DCE4F2] px-3 py-2"
              >
                <option value="CONTACTED">Contacted — Reviewing</option>
                <option value="PROMISE_OBTAINED">Promise Obtained</option>
                <option value="NO_ANSWER">No Answer / Voicemail</option>
                <option value="DISPUTE_RAISED">Dispute Raised</option>
                <option value="REFUSED_TO_PAY">Refused / Escalate</option>
              </select>
            </div>
            <textarea
              required
              rows={3}
              placeholder="Call outcome summary & borrower feedback..."
              value={actionForm.notes}
              onChange={(e) => setActionForm({ ...actionForm, notes: e.target.value })}
              className="w-full rounded-xl border border-[#DCE4F2] p-2.5"
            />
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Next Follow-Up Date</label>
              <input
                type="date"
                value={actionForm.nextFollowupDate}
                onChange={(e) => setActionForm({ ...actionForm, nextFollowupDate: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
              />
            </div>
            <button type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">
              Save Collector Activity
            </button>
          </form>
        )}
      </Modal>

      {/* 3. Create New Promise to Pay Modal */}
      <Modal open={newPtpModalOpen} onClose={() => setNewPtpModalOpen(false)} title="Record Promise to Pay (PTP)">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await apiFetch('/finance/collections/ptps', {
                method: 'POST',
                body: JSON.stringify(ptpForm),
              });
              setNewPtpModalOpen(false);
              onNotify('Promise to Pay recorded and logged on collector timeline.');
              onReload();
            } catch (err: unknown) {
              onError(err instanceof Error ? err.message : 'Failed to create PTP');
            }
          }}
          className="space-y-3 text-xs"
        >
          <div>
            <label className="mb-1 block font-bold text-[#162E6E]">Target Facility</label>
            <select
              required
              value={ptpForm.facilityId}
              onChange={(e) => setPtpForm({ ...ptpForm, facilityId: e.target.value })}
              className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
            >
              {activeFacilities.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.facility_no} — {f.obligor_name} ({f.days_past_due} DPD • {formatKes(f.outstanding_principal_cents)})
                </option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Promised Amount (KES)</label>
              <input
                type="number"
                required
                min="0.01" step="0.01"
                value={ptpForm.promisedAmountKes}
                onChange={(e) => setPtpForm({ ...ptpForm, promisedAmountKes: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
              />
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Promised Date</label>
              <input
                type="date"
                required
                value={ptpForm.promisedDate}
                onChange={(e) => setPtpForm({ ...ptpForm, promisedDate: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
              />
            </div>
          </div>
          <select
            value={ptpForm.expectedChannel}
            onChange={(e) => setPtpForm({ ...ptpForm, expectedChannel: e.target.value as any })}
            className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
          >
            <option value="BANK_TRANSFER">Bank EFT / RTGS</option>
            <option value="MPESA">M-Pesa Paybill</option>
            <option value="CHEQUE">Cheque</option>
          </select>
          <textarea
            rows={2}
            placeholder="Commitment details / funding source..."
            value={ptpForm.notes}
            onChange={(e) => setPtpForm({ ...ptpForm, notes: e.target.value })}
            className="w-full rounded-xl border border-[#DCE4F2] p-2.5"
          />
          <button type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">
            Save Promise to Pay
          </button>
        </form>
      </Modal>

      {/* 4. Mark PTP Kept for review Modal */}
      <Modal open={!!settlePtpModal} onClose={() => setSettlePtpModal(null)} title={settlePtpModal ? `Settle ${settlePtpModal.ptp_no} & Post Receipt` : ''}>
        {settlePtpModal && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setSubmittingModal(true);
              try {
                const full = Math.round(settlePtpForm.paidAmountKes * 100) === Number(settlePtpModal.promised_amount_cents - settlePtpModal.paid_amount_cents);
                await apiFetch(`/finance/collections/ptps/${settlePtpModal.id}/status`, {
                  method: 'PATCH',
                  body: JSON.stringify({
                    status: full ? 'KEPT' : 'PARTIALLY_KEPT',
                    recordPayment: true,
                    ...settlePtpForm,
                  }),
                });
                setSettlePtpModal(null);
                onNotify('Recovery submitted for approval in Inbound Payments.');
                onReload();
              } catch (err: unknown) {
                onError(err instanceof Error ? err.message : 'Settlement failed');
              } finally {
                setSubmittingModal(false);
              }
            }}
            className="space-y-3 text-xs"
          >
            <div className="grid grid-cols-2 gap-2">
              <NumberField
                type="number"
                required
                min="0.01" step="0.01"
                max={(settlePtpModal.promised_amount_cents - settlePtpModal.paid_amount_cents) / 100}
                value={settlePtpForm.paidAmountKes}
                onChange={(e) => setSettlePtpForm({ ...settlePtpForm, paidAmountKes: Number(e.target.value) })}
                className="rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
              />
              <select
                value={settlePtpForm.channel}
                onChange={(e) => setSettlePtpForm({ ...settlePtpForm, channel: e.target.value as any })}
                className="rounded-xl border border-[#DCE4F2] px-3 py-2"
              >
                <option value="BANK_TRANSFER">Bank EFT / RTGS</option>
                <option value="MPESA">M-Pesa Paybill</option>
              </select>
            </div>
            <input
              required
              placeholder="External Payment Ref"
              value={settlePtpForm.externalRef}
              onChange={(e) => setSettlePtpForm({ ...settlePtpForm, externalRef: e.target.value })}
              className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
            />
            <label className="block text-[11px] font-semibold text-[#162E6E]">
              Payment date on the bank / M-Pesa statement
              <input
                type="date"
                required
                max={new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi' }).format(new Date())}
                value={settlePtpForm.valueDate}
                onChange={(e) => setSettlePtpForm({ ...settlePtpForm, valueDate: e.target.value })}
                className="mt-1 w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
              />
            </label>
            <p className="text-[10px] text-[#4A5878]">The matching line must already be imported in Payments → Reconciliations by another team member.</p>
            <input
              placeholder="Settlement notes (optional)"
              value={settlePtpForm.notes}
              onChange={(e) => setSettlePtpForm({ ...settlePtpForm, notes: e.target.value })}
              className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
            />
            <button type="submit" disabled={submittingModal} className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold disabled:opacity-50">
              {submittingModal ? 'Submitting...' : 'Submit for approval'}
            </button>
          </form>
        )}
      </Modal>

      {/* 5. Direct Recovery Payment Modal (routes to /finance/payments/inbound) */}
      <Modal open={!!recoveryPayModal} onClose={() => setRecoveryPayModal(null)} title={recoveryPayModal ? `Record Recovery Payment — ${recoveryPayModal.facility_no}` : ''}>
        {recoveryPayModal && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await apiFetch('/finance/payments/inbound', {
                  method: 'POST',
                  body: JSON.stringify({
                    facilityId: recoveryPayModal.id,
                    drawdownId: recoveryDrawdownId,
                    ...recoveryPayForm,
                  }),
                });
                setRecoveryPayModal(null);
                onNotify(`Submitted recovery for approval against ${recoveryPayModal.facility_no}.`);
                onReload();
              } catch (err: unknown) {
                onError(err instanceof Error ? err.message : 'Recovery payment failed');
              }
            }}
            className="space-y-3 text-xs"
          >
            <DrawdownAllocation rows={colData.openDrawdowns} facilityId={recoveryPayModal.id} value={recoveryDrawdownId} onChange={setRecoveryDrawdownId} />
            <div className="grid grid-cols-2 gap-2">
              <select
                value={recoveryPayForm.channel}
                onChange={(e) => setRecoveryPayForm({ ...recoveryPayForm, channel: e.target.value as any })}
                className="rounded-xl border border-[#DCE4F2] px-3 py-2"
              >
                <option value="BANK_TRANSFER">Bank EFT / RTGS</option>
                <option value="MPESA">M-Pesa Paybill</option>
                <option value="CHEQUE">Cheque (PF-06 Pending Clearing)</option>
              </select>
              <input
                type="number"
                required
                min="0.01" step="0.01"
                value={recoveryPayForm.amountKes}
                onChange={(e) => setRecoveryPayForm({ ...recoveryPayForm, amountKes: e.target.value })}
                className="rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
              />
            </div>
            <input
              required
              placeholder="Bank / M-Pesa / Cheque Ref"
              value={recoveryPayForm.externalRef}
              onChange={(e) => setRecoveryPayForm({ ...recoveryPayForm, externalRef: e.target.value })}
              className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
            />
            <button type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">
              Submit for approval
            </button>
          </form>
        )}
      </Modal>

      {/* 6. Open / Advance Escalation Modal */}
      <Modal open={!!escalateModal} onClose={() => setEscalateModal(null)} title="Open / Advance Legal & CRB Escalation">
        {escalateModal && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await apiFetch('/finance/collections/cases', {
                  method: 'POST',
                  body: JSON.stringify(escalateForm),
                });
                setEscalateModal(null);
                onNotify(`Updated escalation stage to ${escalateForm.stage}.`);
                onReload();
              } catch (err: unknown) {
                onError(err instanceof Error ? err.message : 'Escalation update failed');
              }
            }}
            className="space-y-3 text-xs"
          >
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Facility</label>
              <select
                required
                value={escalateForm.facilityId}
                onChange={(e) => {
                  const nextCase = cases.find((c) => c.facility_id === e.target.value);
                  setEscalateForm({ ...escalateForm, facilityId: e.target.value, crbDisputeHold: nextCase?.crb_dispute_hold === 1, externalCounsel: nextCase?.external_counsel || '' });
                }}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
              >
                {activeFacilities.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.facility_no} — {f.obligor_name} ({f.days_past_due} DPD)
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Escalation Stage</label>
              <select
                value={escalateForm.stage}
                onChange={(e) => setEscalateForm({ ...escalateForm, stage: e.target.value as any })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
              >
                <option value="EARLY_ARREARS">Early Arrears Monitoring</option>
                <option value="DEMAND_LETTER">Formal Demand Letter</option>
                <option value="CRB_30DAY_NOTICE">30-Day Statutory CBK CRB Pre-Listing Notice</option>
                <option value="LEGAL_RECOVERY">External Legal / Advocate Recovery</option>
                <option value="RESTRUCTURED">Restructure Proposal</option>
              </select>
            </div>
            <input
              placeholder="External Advocate / Recovery Agency (optional)"
              value={escalateForm.externalCounsel}
              onChange={(e) => setEscalateForm({ ...escalateForm, externalCounsel: e.target.value })}
              className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
            />
            <label className="flex items-center gap-2 rounded-xl border border-[#B42318]/30 bg-[#FEF3F2] p-2.5 font-semibold text-[#B42318]">
              <input
                type="checkbox"
                checked={escalateForm.crbDisputeHold}
                onChange={(e) => setEscalateForm({ ...escalateForm, crbDisputeHold: e.target.checked })}
              />
              Enable Active CRB Dispute Hold (Kenya CBK CRB Reg 40 — suspends adverse listing/write-off)
            </label>
            <textarea
              rows={2}
              placeholder="Escalation rationale & instructions..."
              value={escalateForm.notes}
              onChange={(e) => setEscalateForm({ ...escalateForm, notes: e.target.value })}
              className="w-full rounded-xl border border-[#DCE4F2] p-2.5"
            />
            <button type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">
              Save Escalation Stage
            </button>
          </form>
        )}
      </Modal>

      {/* 7. Printable 30-Day Statutory CBK CRB Notice & Formal Demand Letter Modal */}
      <Modal open={!!noticeModal} onClose={() => setNoticeModal(null)} title={noticeModal ? `Case document — ${noticeModal.facility_no}` : ''}>
        {noticeModal && (
          <div className="space-y-4 text-xs">
            <div className="print-document rounded-2xl border-2 border-[#162E6E]/20 bg-[#F7F9FE] p-5 space-y-2.5">
              <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-2">
                <span className="font-display font-extrabold text-[#162E6E]">
                  {printableCrbNotice ? 'MKASH Limited — CRB pre-listing notice' : 'MKASH Limited — Collection case summary'}
                </span>
                <Badge tone="magenta">{noticeModal.stage.replace(/_/g, ' ')}</Badge>
              </div>
              <div><strong>To:</strong> {noticeModal.obligor_name} (Attn: {noticeModal.contact_name})</div>
              <div><strong>Facility Ref:</strong> <span className="font-mono-num">{noticeModal.facility_no}</span> ({noticeModal.product_family})</div>
              <div><strong>Outstanding principal:</strong> <strong className="font-mono-num text-[#B42318]">{formatKes(noticeModal.outstanding_principal_cents)}</strong> ({noticeModal.days_past_due} Days Past Due)</div>
              {noticeModal.crb_notice_expiry_date && (
                <div><strong>Recorded cure deadline:</strong> <strong className="font-mono-num text-[#0149C5]">{noticeModal.crb_notice_expiry_date}</strong></div>
              )}
              {printableCrbNotice && <p className="pt-1 leading-relaxed text-[#162E6E]">
                Pursuant to the <strong>Central Bank of Kenya (Credit Reference Bureau) Regulations</strong>, notice is hereby given that unless the arrears above are settled or an approved restructuring arrangement is executed within <strong>thirty (30) calendar days</strong> from the date of this notice, MKASH Limited shall submit adverse non-performing credit information to licensed Credit Reference Bureaus in Kenya. If you dispute any portion of this balance, notify Credit Compliance immediately so a Regulation 40 Dispute Hold can be recorded pending review.
              </p>}
              {noticeModal.notice_issued_date && <div>Notice issued: {noticeModal.notice_issued_date}</div>}
              {noticeModal.crb_dispute_hold === 1 && <div>Dispute hold active</div>}
            </div>
            <div className="flex justify-end">
              <button type="button" onClick={() => window.print()} className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 font-semibold">
                <Printer className="h-3.5 w-3.5" /> Print / Save PDF
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* 8. Book IFRS-9 / CBK Provision Modal */}
      <Modal open={!!provisionModal} onClose={() => setProvisionModal(null)} title={provisionModal ? `Book IFRS-9 Provision — ${provisionModal.facility_no}` : ''}>
        {provisionModal && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await apiFetch(`/finance/collections/cases/${provisionModal.facility_id}/provision`, {
                  method: 'POST',
                  body: JSON.stringify({ amountKes: provisionAmtKes, reason: provisionReason, requestId: provisionModal.requestId }),
                });
                setProvisionModal(null);
                onNotify(`Booked IFRS-9 provision (DR 5030 / CR 1290) for ${provisionModal.facility_no}.`);
                onReload();
              } catch (err: unknown) {
                onError(err instanceof Error ? err.message : 'Provision failed');
              }
            }}
            className="space-y-3 text-xs"
          >
            <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
              Posts balanced GL entry: <strong>DR 5030 Impairment Expense / CR 1290 Allowance for Credit Losses</strong>.
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Provision Amount (KES)</label>
              <NumberField
                type="number"
                required
                min={0.01}
                step={0.01}
                max={(provisionModal.outstanding_principal_cents - provisionModal.provision_cents) / 100}
                value={provisionAmtKes}
                onChange={(e) => setProvisionAmtKes(Number(e.target.value))}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
              />
            </div>
            <input
              required
              value={provisionReason}
              onChange={(e) => setProvisionReason(e.target.value)}
              className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
            />
            <button type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">
              Post Balanced Provision Journal
            </button>
          </form>
        )}
      </Modal>

      {/* 9. Controlled Write-Off Modal */}
      <Modal open={!!writeOffModal} onClose={() => setWriteOffModal(null)} title={writeOffModal ? `Controlled Credit Write-Off — ${writeOffModal.facility_no}` : ''}>
        {writeOffModal && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await apiFetch(`/finance/collections/cases/${writeOffModal.facility_id}/write-off`, {
                  method: 'POST',
                  body: JSON.stringify({ rationale: writeOffRationale }),
                });
                setWriteOffModal(null);
                onNotify(`Facility ${writeOffModal.facility_no} written off and the allowance and receivable balances updated.`);
                onReload();
              } catch (err: unknown) {
                onError(err instanceof Error ? err.message : 'Write-off failed');
              }
            }}
            className="space-y-3 text-xs"
          >
            <div className="flex items-start gap-2 rounded-xl border border-[#B42318]/40 bg-[#FEF3F2] p-3 text-[#B42318]">
              <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                Writing off <strong>{formatKes(writeOffModal.outstanding_principal_cents)}</strong> uses the booked impairment allowance first and charges any remainder to impairment expense. The facility audit records the write-off. Blocked automatically if CRB Dispute Hold is active.
              </span>
            </div>
            <textarea
              required
              rows={3}
              placeholder="Mandatory Credit Committee / Board write-off approval rationale..."
              value={writeOffRationale}
              onChange={(e) => setWriteOffRationale(e.target.value)}
              className="w-full rounded-xl border border-[#DCE4F2] p-2.5"
            />
            <button type="submit" className="w-full rounded-xl bg-[#B42318] py-2.5 font-semibold text-white hover:bg-[#8F1A12]">
              Confirm Controlled Write-Off
            </button>
          </form>
        )}
      </Modal>
    </div>
  );
};
