import {PaymentRegister,type Movement} from './PaymentRegister';
import { RepaymentCards } from './RepaymentCards';
import { NumberField } from '../../components/common/NumberField';
import { DrawdownAllocation, type OpenDrawdown } from './DrawdownAllocation';
import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  Award,
  CheckCircle2,
  Download,
  FileText,
  Landmark,
  Plus,
  Printer,
  RefreshCw,
  Scale,
  Search,
  Send,
  Share2,
  ShieldCheck,
  Sliders,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { MetricCard } from '../../components/common/MetricCard';
import { Modal } from '../../components/common/Modal';
import { GenerateInvoiceModal, ShareInvoiceModal } from './InvoiceModals';
import { MpesaInboundPanel, MpesaOutboundB2cPanel, MpesaReconcilePullPanel } from './MpesaPaymentsPanels';

export interface PaymentsPayload {
  movements?:Movement[];
  instructions: any[];
  receipts: any[];
  unsettledSalaryAdvances: any[];
  openDrawdowns?: OpenDrawdown[];
  facilities: any[];
  invoices: any[];
  smes?: any[];
  individuals?: any[];
  reconciliations: any[];
  glControls?: {
    bankBalanceCents: number;
    mpesaFloatCents: number;
    pendingChequesCents: number;
    suspenseLiabilityCents: number;
    affiliatePayableCents: number;
    isLedgerBalanced: boolean;
  };
  affiliates: any[];
  referrals: any[];
  commissions: any[];
}

interface PaymentsModuleProps {
  activeNav: string;
  payData: PaymentsPayload;
  user?: AuthUser;
  onReload: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

function statusTone(status: string): 'teal' | 'orange' | 'magenta' | 'purple' {
  if (['CLEARED', 'SUCCESS', 'PAID', 'MATCHED', 'RESOLVED', 'SETTLED_BY_PAYROLL_NETTING', 'SETTLED_BY_EMPLOYER_REMITTANCE'].includes(status)) {
    return 'teal';
  }
  if (['PENDING_CLEARING', 'ISSUED', 'PARTIALLY_PAID', 'QUEUED', 'APPROVED', 'ACCRUED', 'VARIANCE', 'DISBURSED'].includes(status)) {
    return 'orange';
  }
  if (['RETURNED', 'FAILED', 'OVERDUE', 'UNMATCHED', 'VOID', 'REVERSED', 'EMPLOYER_OVERDUE'].includes(status)) {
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

export const PaymentsModule: React.FC<PaymentsModuleProps> = ({
  activeNav,
  payData,
  user,
  onReload,
  onNotify,
  onError,
}) => {
  const sub = activeNav.split(':')[1] || 'inbound';
  const caps = user?.access?.capabilities;
  const canAdd = !user || Boolean(caps?.canAdd);
  const canEdit = !user || Boolean(caps?.canEdit);
  const canPay = !user || Boolean(caps?.canPay);
  const canImport = !user || Boolean(caps?.canImport);
  const canResolve = !user || Boolean(caps?.canResolve);
  const canApprove = !user || Boolean(caps?.canApprove);

  const receipts = payData.receipts || [];
  const instructions = payData.instructions || [];
  const advances = payData.unsettledSalaryAdvances || [];
  const facilities = payData.facilities || [];
  const invoices = payData.invoices || [];
  const smes = payData.smes || [];
  const individuals = payData.individuals || [];
  const reconciliations = payData.reconciliations || [];
  const affiliates = payData.affiliates || [];
  const commissions = payData.commissions || [];
  const payableFacilities = facilities.filter((f) => !['SETTLED', 'WRITTEN_OFF'].includes(f.status) && Number(f.outstanding_principal_cents) > 0);
  const gl = payData.glControls;

  // Shared search/filters
  const [search, setSearch] = useState('');
  const [channelFilter, setChannelFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [sourceFilter, setSourceFilter] = useState('ALL');
  const [remitRef, setRemitRef] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [submittingModal, setSubmittingModal] = useState(false);

  // Inbound Record Payment Modal
  const [inboundModalOpen, setInboundModalOpen] = useState(false);
  const [inboundForm, setInboundForm] = useState({
    drawdownId: '',
    facilityId: '',
    channel: 'BANK_TRANSFER' as 'BANK_TRANSFER' | 'MPESA' | 'CHEQUE',
    externalRef: '',
    amountKes: '',
    proofNotes: '',
    invoiceId: '',
  });
  const [viewReceipt, setViewReceipt] = useState<any | null>(null);

  // Invoice Generator & Share Modals
  const [invoiceModalOpen, setInvoiceModalOpen] = useState(false);
  const [shareInvoiceModal, setShareInvoiceModal] = useState<any | null>(null);
  const [viewInvoice, setViewInvoice] = useState<any | null>(null);
  const [payInvoiceModal, setPayInvoiceModal] = useState<any | null>(null);
  const [payInvoiceForm, setPayInvoiceForm] = useState({
    channel: 'BANK_TRANSFER' as 'BANK_TRANSFER' | 'MPESA',
    externalRef: '',
    amountKes: 0,
  });

  // Reconciliation Statement Import Modal
  const [reconModalOpen, setReconModalOpen] = useState(false);
  const [reconForm, setReconForm] = useState({
    statementRef: '',
    channel: 'BANK_TRANSFER' as 'BANK_TRANSFER' | 'MPESA' | 'CHEQUE',
    direction: 'INBOUND' as 'INBOUND' | 'OUTBOUND',
    counterparty: '',
    valueDate: '',
    amountKes: 100000,
    notes: '',
  });

  // Commissions Rate Editor State (per affiliate id -> % value 0.25..1.00)
  const [rateDrafts, setRateDrafts] = useState<Record<string, string>>({});
  const [runningPortfolio, setRunningPortfolio] = useState(false);

  // ==================== METRICS ====================
  const inboundMetrics = useMemo(() => {
    const clearedCents = receipts
      .filter((r) => r.clearing_status === 'CLEARED')
      .reduce((s, r) => s + Number(r.amount_cents || 0), 0);
    const pendingChequeCents = receipts
      .filter((r) => r.clearing_status === 'PENDING_CLEARING')
      .reduce((s, r) => s + Number(r.amount_cents || 0), 0);
    const openSaCents = advances
      .filter((a) => ['DISBURSED', 'EMPLOYER_OVERDUE'].includes(a.status))
      .reduce((s, a) => s + Number(a.requested_amount_cents || 0), 0);
    return { clearedCents, pendingChequeCents, openSaCents, count: receipts.length };
  }, [receipts, advances]);

  const outboundMetrics = useMemo(() => {
    const outbound = instructions.filter((i) => i.direction === 'OUTBOUND');
    const totalDisbursedCents = outbound
      .filter((i) => i.status === 'SUCCESS')
      .reduce((s, i) => s + Number(i.amount_cents || 0), 0);
    const mpesaCents = outbound
      .filter((i) => i.status === 'SUCCESS' && i.channel.includes('MPESA'))
      .reduce((s, i) => s + Number(i.amount_cents || 0), 0);
    const bankCents = outbound
      .filter((i) => i.status === 'SUCCESS' && i.channel === 'BANK_TRANSFER')
      .reduce((s, i) => s + Number(i.amount_cents || 0), 0);
    const actionRequired = outbound.filter((i) => ['FAILED', 'QUEUED', 'UNKNOWN'].includes(i.status)).length;
    return { outbound, totalDisbursedCents, mpesaCents, bankCents, actionRequired };
  }, [instructions]);

  const inboundInvoice = invoices.find((invoice) => invoice.id === inboundForm.invoiceId);
  const invoiceMetrics = useMemo(() => {
    const active = invoices.filter((i) => i.status !== 'VOID');
    const billedCents = active.reduce((s, i) => s + Number(i.total_amount_cents || 0), 0);
    const paidCents = active.reduce((s, i) => s + Number(i.paid_amount_cents || 0), 0);
    const outstandingCents = Math.max(0, billedCents - paidCents);
    const overdueCount = active.filter((i) => i.status === 'OVERDUE').length;
    return { billedCents, paidCents, outstandingCents, overdueCount };
  }, [invoices]);

  const reconMetrics = useMemo(() => {
    const matched = reconciliations.filter((r) => r.match_status === 'MATCHED' || r.match_status === 'RESOLVED').length;
    const unmatched = reconciliations.filter((r) => r.match_status === 'UNMATCHED' || r.match_status === 'VARIANCE').length;
    const varianceCents = reconciliations
      .filter((r) => r.match_status !== 'MATCHED' && r.match_status !== 'RESOLVED')
      .reduce((s, r) => s + Math.abs(Number(r.variance_cents || 0)), 0);
    const pendingCheques = receipts.filter((r) => r.clearing_status === 'PENDING_CLEARING');
    return { matched, unmatched, varianceCents, pendingCheques };
  }, [reconciliations, receipts]);

  const commMetrics = useMemo(() => {
    const eligiblePortfolioCents = affiliates.reduce((s, a) => s + Number(a.year1EligiblePortfolioCents || 0), 0);
    const activeComms = commissions.filter((c) => c.status !== 'REVERSED');
    const accruedCents = activeComms.reduce((s, c) => s + Number(c.commission_amount_cents || 0), 0);
    const paidCents = activeComms
      .filter((c) => c.status === 'PAID')
      .reduce((s, c) => s + Number(c.commission_amount_cents || 0), 0);
    const payableCents = Math.max(0, accruedCents - paidCents);
    return { eligiblePortfolioCents, accruedCents, paidCents, payableCents };
  }, [affiliates, commissions]);

  // ==================== ACTIONS ====================
  const clearCheque = async (id: string, action: 'CLEAR' | 'RETURN') => {
    setBusyKey(`chq-${id}`);
    try {
      await apiFetch(`/finance/receipts/${id}/clear-cheque`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      onNotify(
        action === 'CLEAR'
          ? 'Cheque cleared to Bank (1010), suspense released & facility balance reduced.'
          : 'Cheque marked RETURNED and uncleared suspense reversed.'
      );
      onReload();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Cheque clearing action failed');
    } finally {
      setBusyKey(null);
    }
  };

  const allocateRemittance = async (sa: any) => {
    if (!remitRef.trim()) {
      onError('Enter an external Remittance Ref before allocating.');
      return;
    }
    setBusyKey(`rem-${sa.id}`);
    try {
      const res = await apiFetch<{ pendingApproval?:boolean;message?:string;results: Array<{ status: string; reason: string }> }> (
        '/finance/salary-advance-remittance',
        {
          method: 'POST',
          body: JSON.stringify({
            smeId: sa.sme_id,
            advanceIds: [sa.id],
            channel: 'BANK_TRANSFER',
            externalRef: remitRef.trim(),
          }),
        }
      );
      if(res.pendingApproval){onNotify(res.message!);onReload();return;}
      const r = res.results[0];
      if (r.status === 'DUPLICATE_REJECTED') {
        onError(`Remittance blocked: ${r.reason}`);
      } else {
        onNotify(`Allocated employer remittance for ${sa.advance_no}.`);
      }
      onReload();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Remittance allocation failed');
    } finally {
      setBusyKey(null);
    }
  };

  const retryOutbound = async (id: string) => {
    const providerRef = window.prompt('Enter the external provider reference for this completed payout.');
    if (!providerRef?.trim()) return;
    setBusyKey(`out-${id}`);
    try {
      await apiFetch(`/finance/payments/outbound/${id}/retry`, { method: 'POST', body: JSON.stringify({ providerRef }) });
      onNotify('External settlement confirmed and provider reference recorded.');
      onReload();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Retry failed');
    } finally {
      setBusyKey(null);
    }
  };

  const saveAffiliateRate = async (aff: any) => {
    const rawPct = rateDrafts[aff.id] ?? (Number(aff.commission_rate_bps || 100) / 100).toFixed(2);
    const bps = Math.round(Number(rawPct) * 100);
    if (!Number.isFinite(bps) || bps < 25 || bps > 100) {
      onError('Affiliate commission rate must be between 0.25% and 1.00%.');
      return;
    }
    setBusyKey(`rate-${aff.id}`);
    try {
      await apiFetch(`/affiliate/${aff.id}/rate`, {
        method: 'PATCH',
        body: JSON.stringify({ commissionRateBps: bps }),
      });
      onNotify(`Updated ${aff.full_name}'s Year-1 commission rate to ${(bps / 100).toFixed(2)}%.`);
      onReload();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Failed to update affiliate rate');
    } finally {
      setBusyKey(null);
    }
  };

  const runPortfolioAccrual = async () => {
    setRunningPortfolio(true);
    try {
      const res = await apiFetch<{ createdCount: number }>('/affiliate/commissions/run-portfolio', {
        method: 'POST',
      });
      onNotify(
        res.createdCount > 0
          ? `Accrued ${res.createdCount} new Year-1 Payroll Overdraft / Salary Advance commission entry(ies).`
          : 'All Year-1 Payroll Overdraft & Salary Advance portfolio volume is already accrued up to date.'
      );
      onReload();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Portfolio accrual failed');
    } finally {
      setRunningPortfolio(false);
    }
  };

  const updateCommissionStatus = async (id: string, status: 'APPROVED' | 'PAID' | 'HELD' | 'REVERSED') => {
    const statementRef = status === 'PAID'
      ? window.prompt('Enter the imported outbound statement reference for this completed payout.')?.trim()
      : undefined;
    if (status === 'PAID' && !statementRef) return;
    setBusyKey(`com-${id}`);
    try {
      await apiFetch(`/affiliate/commissions/${id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status, statementRef }),
      });
      onNotify(
        status === 'PAID'
          ? 'Commission paid out — Outbound instruction generated & balanced GL posted (DR 2110 / CR Cash).'
          : `Commission updated to ${status}.`
      );
      onReload();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Commission status update failed');
    } finally {
      setBusyKey(null);
    }
  };

  // Filtered collections
  const filteredReceipts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return receipts.filter((r) => {
      const matchQ =
        !q ||
        r.receipt_no?.toLowerCase().includes(q) ||
        r.obligor_name?.toLowerCase().includes(q) ||
        r.external_ref?.toLowerCase().includes(q) ||
        r.facility_no?.toLowerCase().includes(q);
      const matchCh = channelFilter === 'ALL' || r.channel === channelFilter;
      const matchSt = statusFilter === 'ALL' || r.clearing_status === statusFilter;
      return matchQ && matchCh && matchSt;
    });
  }, [receipts, search, channelFilter, statusFilter]);

  const filteredOutbound = useMemo(() => {
    const q = search.trim().toLowerCase();
    return outboundMetrics.outbound.filter((pi) => {
      const matchQ =
        !q ||
        pi.counterparty_name?.toLowerCase().includes(q) ||
        pi.source_id?.toLowerCase().includes(q) ||
        pi.account_ref?.toLowerCase().includes(q) ||
        pi.provider_ref?.toLowerCase().includes(q);
      const matchSrc = sourceFilter === 'ALL' || pi.source_type === sourceFilter;
      const matchSt = statusFilter === 'ALL' || pi.status === statusFilter;
      return matchQ && matchSrc && matchSt;
    });
  }, [outboundMetrics.outbound, search, sourceFilter, statusFilter]);

  const filteredInvoices = useMemo(() => {
    const q = search.trim().toLowerCase();
    return invoices.filter((inv) => {
      const matchQ =
        !q ||
        inv.invoice_no?.toLowerCase().includes(q) ||
        inv.obligor_name?.toLowerCase().includes(q) ||
        inv.facility_no?.toLowerCase().includes(q);
      const matchSt = statusFilter === 'ALL' || inv.status === statusFilter;
      return matchQ && matchSt;
    });
  }, [invoices, search, statusFilter]);

  return (
    <div className="space-y-5">
      {['inbound','outbound','reconciliations'].includes(sub)&&<PaymentRegister key={sub} items={payData.movements||[]} view={sub}/>}
      {/* ==================== 1. INBOUND PAYMENTS ==================== */}
      {(sub === 'inbound' || sub === 'receipts' || sub === 'remittance') && (
        <>
          <RepaymentCards queueOnly user={user} refresh={onReload} version={payData} />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#310264] inline-flex items-center gap-2">
                <ArrowDownLeft className="h-5 w-5 text-[#087F8C]" /> Loan receipts & employer remittances
              </h1>
              <p className="text-xs text-[#5B4D72]">
                Customer loan repayments (Bank EFT, M-Pesa Paybill, Cheque) & Employer Salary Advance collections with SA-07 duplicate protection
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() =>
                  downloadCsv(
                    'ritch_inbound_payments.csv',
                    ['Receipt No', 'Facility', 'Obligor', 'Channel', 'Reference', 'Value Date', 'Amount (KES)', 'Status'],
                    filteredReceipts.map((r) => [
                      r.receipt_no,
                      r.facility_no,
                      r.obligor_name,
                      r.channel,
                      r.external_ref,
                      r.value_date,
                      (Number(r.amount_cents || 0) / 100).toFixed(2),
                      r.clearing_status,
                    ])
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#E6E0F0] bg-white px-3 py-2 text-xs font-semibold text-[#310264] hover:bg-[#FAF5FD]"
              >
                <Download className="h-3.5 w-3.5" /> Export CSV
              </button>
              {canPay && (
                <button
                  type="button"
                  onClick={() => {
                    setInboundForm({ drawdownId: '', facilityId: '', channel: 'BANK_TRANSFER', amountKes: '', invoiceId: '', externalRef: '', proofNotes: '' });
                    setInboundModalOpen(true);
                  }}
                  className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold"
                >
                  <Plus className="h-4 w-4" /> Record Inbound Payment
                </button>
              )}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Cleared Inflow"
              value={formatKes(inboundMetrics.clearedCents)}
              tone="teal"
            />
            <MetricCard
              label="Pending Cheques"
              value={formatKes(inboundMetrics.pendingChequeCents)}
              tone="orange"
            />
            <MetricCard
              label="Open SA Remit"
              value={formatKes(inboundMetrics.openSaCents)}
              tone="purple"
            />
            <MetricCard
              label="Receipts Logged"
              value={`${inboundMetrics.count} receipts`}
              tone="magenta"
            />
          </div>

          {/* Search & Channel Filters */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#E6E0F0] bg-white px-4 py-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#5B4D72]" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search receipt, obligor, reference..."
                className="w-64 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] py-1.5 pl-8 pr-3 text-xs text-[#310264] focus:border-[#9403AC] focus:outline-none"
              />
            </div>
            <div className="flex flex-wrap gap-2 text-xs">
              <select
                value={channelFilter}
                onChange={(e) => setChannelFilter(e.target.value)}
                className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-2.5 py-1.5 font-medium text-[#310264]"
              >
                <option value="ALL">All Channels</option>
                <option value="BANK_TRANSFER">Bank EFT / RTGS</option>
                <option value="MPESA">M-Pesa Paybill</option>
                <option value="CHEQUE">Cheque</option>
              </select>
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-2.5 py-1.5 font-medium text-[#310264]"
              >
                <option value="ALL">All Statuses</option>
                <option value="CLEARED">Cleared</option>
                <option value="PENDING_CLEARING">Pending Clearing</option>
                <option value="RETURNED">Returned</option>
              </select>
            </div>
          </div>

          {/* Inbound Receipts Table */}
          <div className="overflow-x-auto rounded-2xl border border-[#E6E0F0] bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[11px] font-bold uppercase text-[#5B4D72]">
                <tr>
                  <th className="px-4 py-3">Receipt & Facility</th>
                  <th className="px-4 py-3">Obligor</th>
                  <th className="px-4 py-3">Channel & External Ref</th>
                  <th className="px-4 py-3">Value Date</th>
                  <th className="px-4 py-3 text-right">Amount</th>
                  <th className="px-4 py-3">Clearing Status</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6E0F0]">
                {filteredReceipts.map((r) => (
                  <tr key={r.id} className="hover:bg-[#FAF8FD]">
                    <td className="px-4 py-3">
                      <div className="font-mono-num font-bold text-[#310264]">{r.receipt_no}</div>
                      <div className="text-[10px] text-[#9403AC]">{r.facility_no} • {r.product_family}</div>
                    </td>
                    <td className="px-4 py-3 font-semibold text-[#1A0D2E]">{r.obligor_name}</td>
                    <td className="px-4 py-3">
                      <Badge tone={r.channel === 'MPESA' ? 'teal' : r.channel === 'CHEQUE' ? 'orange' : 'purple'}>
                        {r.channel}
                      </Badge>
                      <div className="mt-1 font-mono-num text-[11px] text-[#5B4D72]">{r.external_ref}</div>
                    </td>
                    <td className="px-4 py-3 font-mono-num text-[#5B4D72]">{r.value_date}</td>
                    <td className="px-4 py-3 text-right font-mono-num font-extrabold text-[#310264]">
                      {formatKes(r.amount_cents)}
                    </td>
                    <td className="px-4 py-3">
                      <Badge tone={statusTone(r.clearing_status)}>{r.clearing_status}</Badge>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        {r.clearing_status === 'PENDING_CLEARING' && canApprove && (
                          <button
                            type="button"
                            disabled={busyKey === `chq-${r.id}`}
                            onClick={() => clearCheque(r.id, 'CLEAR')}
                            className="rounded-lg bg-[#087F8C] px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-[#06636D] disabled:opacity-50"
                          >
                            {busyKey === `chq-${r.id}` ? 'Saving...' : 'Clear'}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setViewReceipt(r)}
                          className="rounded-lg border border-[#E6E0F0] px-2.5 py-1 text-[10px] font-semibold text-[#310264] hover:bg-[#FAF5FD]"
                        >
                          Slip
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Employer Salary Advance Remittance & SA-07 Guard */}
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-extrabold text-[#310264] inline-flex items-center gap-1.5">
                  <ShieldCheck className="h-4 w-4 text-[#087F8C]" /> Employer Salary Advance Remittances (SA-07 Duplicate Recovery Guard)
                </h2>
                <p className="text-[11px] text-[#5B4D72]">
                  Enter the reference from an unmatched inbound bank statement for the employer. Its amount must equal the outstanding recovery.
                </p>
              </div>
              <div className="flex items-center gap-2 text-xs">
                <span className="font-semibold text-[#5B4D72]">Remittance Ref:</span>
                <input
                  aria-label="Remittance reference"
                  placeholder="Bank remittance reference"
                  value={remitRef}
                  onChange={(e) => setRemitRef(e.target.value)}
                  className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3 py-1.5 font-mono-num text-xs text-[#310264]"
                />
              </div>
            </div>
            <div className="space-y-2">
              {advances.map((sa) => (
                <div key={sa.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3 text-xs">
                  <div>
                    <span className="font-mono-num font-bold text-[#310264]">{sa.advance_no}</span> • {sa.employee_name}{' '}
                    <span className="text-[#5B4D72]">(Employer Obligor: <strong>{sa.sme_name}</strong>)</span>
                    {sa.recovery_statement_ref && <div>Inbound statement: {sa.recovery_statement_ref} · Journal: {sa.recovery_journal_no}</div>}
                    <div className="text-[11px] text-[#5B4D72]">Settlement Ref: {sa.settlement_ref || 'Unsettled — awaiting payroll netting or remittance'}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono-num font-bold text-[#310264]">Outstanding {formatKes(sa.remaining_recovery_cents)}</span>
                    <Badge tone={statusTone(sa.status)}>{sa.status}</Badge>
                    {canPay && !sa.settlement_ref && ['DISBURSED', 'EMPLOYER_OVERDUE'].includes(sa.status) && (
                      <button
                        type="button"
                        disabled={busyKey === `rem-${sa.id}`}
                        onClick={() => allocateRemittance(sa)}
                        className="rounded-lg border border-[#9403AC]/35 bg-white px-3 py-1 text-[11px] font-semibold text-[#9403AC] hover:bg-[#9403AC] hover:text-white transition disabled:opacity-50"
                      >
                        {busyKey === `rem-${sa.id}` ? 'Allocating...' : 'Submit remittance'}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <MpesaInboundPanel
            facilities={facilities}
            canPay={canPay}
            canEdit={canEdit}
            onReload={onReload}
            onNotify={onNotify}
            onError={onError}
          />
        </>
      )}

      {/* ==================== 2. OUTBOUND PAYMENTS ==================== */}
      {sub === 'outbound' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#310264] inline-flex items-center gap-2">
                <ArrowUpRight className="h-5 w-5 text-[#F86805]" /> Payout instructions
              </h1>
              <p className="text-xs text-[#5B4D72]">
                Unified idempotent rail for Facility Disbursements, External Payroll Batches, Salary Advances & Affiliate Commission Payouts
              </p>
            </div>
            <button
              type="button"
              onClick={() =>
                downloadCsv(
                  'ritch_outbound_payouts.csv',
                  ['Source', 'Source ID', 'Channel', 'Counterparty', 'Account', 'Amount (KES)', 'Provider Ref', 'Status', 'Created'],
                  filteredOutbound.map((pi) => [
                    pi.source_type,
                    pi.source_id,
                    pi.channel,
                    pi.counterparty_name,
                    pi.account_ref,
                    (Number(pi.amount_cents || 0) / 100).toFixed(2),
                    pi.provider_ref || '',
                    pi.status,
                    String(pi.created_at || '').slice(0, 16),
                  ])
                )
              }
              className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold"
            >
              <Download className="h-4 w-4" /> Export Payout Batch CSV
            </button>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Total Disbursed"
              value={formatKes(outboundMetrics.totalDisbursedCents)}
              tone="purple"
            />
            <MetricCard
              label="Bank EFT Rail"
              value={formatKes(outboundMetrics.bankCents)}
              tone="teal"
            />
            <MetricCard
              label="M-Pesa B2C Rail"
              value={formatKes(outboundMetrics.mpesaCents)}
              tone="orange"
            />
            <MetricCard
              label="Failed / Queued"
              value={`${outboundMetrics.actionRequired} items`}
              tone={outboundMetrics.actionRequired > 0 ? 'magenta' : 'teal'}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#E6E0F0] bg-white px-4 py-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#5B4D72]" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search beneficiary, account, ref..."
                className="w-64 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] py-1.5 pl-8 pr-3 text-xs text-[#310264]"
              />
            </div>
            <div className="flex flex-wrap gap-2 text-xs">
              <select
                value={sourceFilter}
                onChange={(e) => setSourceFilter(e.target.value)}
                className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-2.5 py-1.5 font-medium text-[#310264]"
              >
                <option value="ALL">All Payout Types</option>
                <option value="DIRECT_DISBURSEMENT">Direct Disbursement</option>
                <option value="FACILITY_DISBURSEMENT">Facility Disbursement</option>
                <option value="PAYROLL_BATCH">Payroll Batch</option>
                <option value="PAYROLL_LINE">Payroll Employee Line</option>
                <option value="SALARY_ADVANCE">Salary Advance</option>
                <option value="AFFILIATE_COMMISSION">Affiliate Commission</option>
              </select>
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-2.5 py-1.5 font-medium text-[#310264]"
              >
                <option value="ALL">All Statuses</option>
                <option value="SUCCESS">Success</option>
                <option value="QUEUED">Queued</option>
                <option value="FAILED">Failed</option>
                <option value="SUBMITTED">Submitted</option>
                <option value="UNKNOWN">Unknown</option>
                <option value="RETURNED">Returned</option>
                <option value="PENDING_CLEARING">Pending clearing</option>
                <option value="CLEARED">Cleared</option>
              </select>
            </div>
          </div>

          <div className="overflow-x-auto rounded-2xl border border-[#E6E0F0] bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[11px] font-bold uppercase text-[#5B4D72]">
                <tr>
                  <th className="px-4 py-3">Source & Channel</th>
                  <th className="px-4 py-3">Beneficiary / Counterparty</th>
                  <th className="px-4 py-3">Destination Account</th>
                  <th className="px-4 py-3 text-right">Amount</th>
                  <th className="px-4 py-3">Provider Ref</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6E0F0]">
                {filteredOutbound.map((pi) => (
                  <tr key={pi.id} className="hover:bg-[#FAF8FD]">
                    <td className="px-4 py-3">
                      <div className="font-bold text-[#310264]">{pi.source_type.replace(/_/g, ' ')}</div>
                      <div className="text-[10px] font-semibold text-[#9403AC]">{pi.channel} · {pi.source_id}</div>
                    </td>
                    <td className="px-4 py-3 font-semibold text-[#1A0D2E]">{pi.counterparty_name}</td>
                    <td className="px-4 py-3 font-mono-num text-[#5B4D72]">{pi.account_ref}</td>
                    <td className="px-4 py-3 text-right font-mono-num font-extrabold text-[#310264]">
                      {formatKes(pi.amount_cents)}
                    </td>
                    <td className="px-4 py-3 font-mono-num text-[11px] text-[#5B4D72]">{pi.provider_ref || '—'}</td>
                    <td className="px-4 py-3">
                      <Badge tone={statusTone(pi.status)}>{pi.status}</Badge>
                    </td>
                    <td className="px-4 py-3 text-right">
                      {pi.provider_managed && pi.status !== 'SUCCESS' ? (
                        <span>M-Pesa B2C: {pi.status}</span>
                      ) : ['PAYROLL_BATCH', 'PAYROLL_LINE', 'AFFILIATE_COMMISSION'].includes(pi.source_type) && ['FAILED', 'QUEUED', 'UNKNOWN'].includes(pi.status) ? (
                        <span>{pi.source_type === 'AFFILIATE_COMMISSION' ? 'Review in Commissions' : 'Review payroll batch'}</span>
                      ) : ['FAILED', 'QUEUED', 'UNKNOWN'].includes(pi.status) ? (
                        canPay ? (
                          <button
                            type="button"
                            disabled={busyKey === `out-${pi.id}`}
                            onClick={() => retryOutbound(pi.id)}
                            className="inline-flex items-center gap-1 rounded-lg bg-[#F86805] px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-[#D95900] disabled:opacity-50"
                          >
                            <RefreshCw className={`h-3 w-3 ${busyKey === `out-${pi.id}` ? 'animate-spin' : ''}`} /> Confirm external settlement
                          </button>
                        ) : (
                          <span className="text-[11px] font-semibold text-[#F86805]">Awaiting Pay Role</span>
                        )
                      ) : (
                        <span className="text-[11px] font-semibold text-[#087F8C]">{['SUCCESS', 'CLEARED'].includes(pi.status) ? 'Settled' : pi.status}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <MpesaOutboundB2cPanel
            canPay={canPay}
            onReload={onReload}
            onNotify={onNotify}
            onError={onError}
          />
        </>
      )}

      {/* ==================== 3. INVOICES ==================== */}
      {sub === 'invoices' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#310264] inline-flex items-center gap-2">
                <FileText className="h-5 w-5 text-[#9403AC]" /> Facility Invoices & Billing Statements
              </h1>
              <p className="text-xs text-[#5B4D72]">
                Generate full facility or custom multi-line invoices and share directly via Email, WhatsApp, SMS link, or shareable URL
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() =>
                  downloadCsv(
                    'ritch_capital_invoices.csv',
                    ['Invoice No', 'Obligor', 'Facility/Product', 'Period', 'Due Date', 'Total (KES)', 'Paid (KES)', 'Status', 'Share Count'],
                    filteredInvoices.map((inv) => [
                      inv.invoice_no,
                      inv.obligor_name,
                      inv.facility_no || inv.product_family,
                      inv.billing_period,
                      inv.due_date,
                      (Number(inv.total_amount_cents || 0) / 100).toFixed(2),
                      (Number(inv.paid_amount_cents || 0) / 100).toFixed(2),
                      inv.status,
                      inv.share_count || 0,
                    ])
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#E6E0F0] bg-white px-3 py-2 text-xs font-semibold text-[#310264] hover:bg-[#FAF5FD]"
              >
                <Download className="h-3.5 w-3.5" /> Export CSV
              </button>
              {canAdd && (
                <button
                  type="button"
                  onClick={() => setInvoiceModalOpen(true)}
                  className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold"
                >
                  <Plus className="h-4 w-4" /> Generate Invoice
                </button>
              )}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Billed Volume"
              value={formatKes(invoiceMetrics.billedCents)}
              tone="purple"
            />
            <MetricCard
              label="Collected"
              value={formatKes(invoiceMetrics.paidCents)}
              tone="teal"
            />
            <MetricCard
              label="Receivables"
              value={formatKes(invoiceMetrics.outstandingCents)}
              tone="orange"
            />
            <MetricCard
              label="Overdue Inv."
              value={`${invoiceMetrics.overdueCount} invoices`}
              tone={invoiceMetrics.overdueCount > 0 ? 'magenta' : 'teal'}
            />
          </div>

          {/* Search & Status Filter Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#E6E0F0] bg-white px-4 py-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#5B4D72]" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search invoice no, customer, facility..."
                className="w-64 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] py-1.5 pl-8 pr-3 text-xs text-[#310264]"
              />
            </div>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3 py-1.5 text-xs font-medium text-[#310264]"
            >
              <option value="ALL">All Statuses</option>
              <option value="DRAFT">Draft</option>
              <option value="ISSUED">Issued</option>
              <option value="PARTIALLY_PAID">Partially Paid</option>
              <option value="PAID">Paid</option>
              <option value="OVERDUE">Overdue</option>
              <option value="VOID">Void</option>
            </select>
          </div>

          <div className="overflow-x-auto rounded-2xl border border-[#E6E0F0] bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[11px] font-bold uppercase text-[#5B4D72]">
                <tr>
                  <th className="px-4 py-3">Invoice & Facility</th>
                  <th className="px-4 py-3">Obligor & Contact</th>
                  <th className="px-4 py-3">Itemised Breakdown</th>
                  <th className="px-4 py-3">Due Date</th>
                  <th className="px-4 py-3 text-right">Total / Paid</th>
                  <th className="px-4 py-3">Status & Shares</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6E0F0]">
                {filteredInvoices.map((inv) => {
                  const feesCents =
                    Number(inv.processing_fee_cents || 0) +
                    Number(inv.access_fee_cents || 0) +
                    Number(inv.maintenance_fee_cents || 0);
                  const customItems: any[] = inv.line_items || [];
                  const balanceCents = Math.max(0, Number(inv.total_amount_cents) - Number(inv.paid_amount_cents || 0));
                  return (
                    <tr key={inv.id} className="hover:bg-[#FAF8FD]">
                      <td className="px-4 py-3">
                        <div className="font-mono-num font-bold text-[#310264]">{inv.invoice_no}</div>
                        <div className="text-[10px] text-[#9403AC]">{inv.facility_no || inv.product_family}</div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-semibold text-[#1A0D2E]">{inv.obligor_name}</div>
                        <div className="text-[10px] text-[#5B4D72]">
                          {inv.recipient_email || inv.recipient_phone || `Period: ${inv.billing_period}`}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono-num text-[11px] text-[#5B4D72]">
                        {(Number(inv.principal_due_cents || 0) > 0 || Number(inv.interest_due_cents || 0) > 0) && (
                          <>
                            <div>Prin: <strong className="text-[#310264]">{formatKes(inv.principal_due_cents)}</strong></div>
                            <div>Int: <strong className="text-[#087F8C]">{formatKes(inv.interest_due_cents)}</strong> • Fees: {formatKes(feesCents)}</div>
                          </>
                        )}
                        {customItems.length > 0 && (
                          <div className="text-[10px] font-semibold text-[#9403AC]">
                            + {customItems.length} custom line item{customItems.length > 1 ? 's' : ''}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono-num text-[#5B4D72]">{inv.due_date}</td>
                      <td className="px-4 py-3 text-right font-mono-num">
                        <div className="font-extrabold text-[#310264]">{formatKes(inv.total_amount_cents)}</div>
                        <div className="text-[10px] text-[#087F8C]">Paid: {formatKes(inv.paid_amount_cents)}</div>
                      </td>
                      <td className="px-4 py-3">
                        <Badge tone={statusTone(inv.status)}>{inv.status}</Badge>
                        {Number(inv.share_count || 0) > 0 && (
                          <div className="mt-1 text-[10px] font-semibold text-[#9403AC]">
                            Shared {inv.share_count}×
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          {canEdit && inv.status !== 'VOID' && (
                            <button
                              type="button"
                              onClick={() => setShareInvoiceModal(inv)}
                              className="inline-flex items-center gap-1 rounded-lg bg-[#9403AC] px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-[#7A028F]"
                              title="Share via Email, WhatsApp, SMS or Link"
                            >
                              <Share2 className="h-3 w-3" /> Share
                            </button>
                          )}
                          {canPay && balanceCents > 0 && !['DRAFT', 'VOID'].includes(inv.status) && (
                            <button
                              type="button"
                              onClick={() => {
                                setPayInvoiceModal(inv);
                                setPayInvoiceForm({
                                  channel: 'BANK_TRANSFER',
                                  externalRef: '',
                                  amountKes: balanceCents / 100,
                                });
                              }}
                              className="rounded-lg bg-[#087F8C] px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-[#06636D]"
                            >
                              Pay
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setViewInvoice(inv)}
                            className="rounded-lg border border-[#E6E0F0] px-2.5 py-1 text-[10px] font-semibold text-[#310264] hover:bg-[#FAF5FD]"
                          >
                            View
                          </button>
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

      {/* ==================== 4. RECONCILIATIONS ==================== */}
      {sub === 'reconciliations' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#310264] inline-flex items-center gap-2">
                <Scale className="h-5 w-5 text-[#087F8C]" /> Statements & cheque clearing
              </h1>
              <p className="text-xs text-[#5B4D72]">
                Bank/M-Pesa statement auto-matching, PF-06 uncleared cheque control & live General Ledger treasury verification
              </p>
            </div>
            {canImport && (
              <button
                type="button"
                onClick={() => setReconModalOpen(true)}
                className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold"
              >
                <Plus className="h-4 w-4" /> Import Statement Line
              </button>
            )}
          </div>

          {/* GL Treasury Control Strip */}
          {gl && (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5 text-xs">
              <div className="rounded-2xl border-l-4 border-[#310264] bg-white p-3.5 shadow-xs">
                <div className="text-[10px] font-bold uppercase text-[#5B4D72]">1010 Bank Float</div>
                <div className="mt-1 font-mono-num text-sm font-extrabold text-[#310264]">{formatKes(gl.bankBalanceCents)}</div>
              </div>
              <div className="rounded-2xl border-l-4 border-[#087F8C] bg-white p-3.5 shadow-xs">
                <div className="text-[10px] font-bold uppercase text-[#5B4D72]">1020 M-Pesa Float</div>
                <div className="mt-1 font-mono-num text-sm font-extrabold text-[#087F8C]">{formatKes(gl.mpesaFloatCents)}</div>
              </div>
              <div className="rounded-2xl border-l-4 border-[#F86805] bg-white p-3.5 shadow-xs">
                <div className="text-[10px] font-bold uppercase text-[#5B4D72]">1030 Pending Cheques</div>
                <div className="mt-1 font-mono-num text-sm font-extrabold text-[#F86805]">{formatKes(gl.pendingChequesCents)}</div>
              </div>
              <div className="rounded-2xl border-l-4 border-[#A30653] bg-white p-3.5 shadow-xs">
                <div className="text-[10px] font-bold uppercase text-[#5B4D72]">2200 Suspense Liability</div>
                <div className="mt-1 font-mono-num text-sm font-extrabold text-[#A30653]">{formatKes(gl.suspenseLiabilityCents)}</div>
              </div>
              <div className="rounded-2xl border-l-4 border-[#9403AC] bg-white p-3.5 shadow-xs">
                <div className="text-[10px] font-bold uppercase text-[#5B4D72]">GL Control Integrity</div>
                <div className="mt-1">
                  <Badge tone={gl.isLedgerBalanced ? 'teal' : 'magenta'}>
                    {gl.isLedgerBalanced ? 'BALANCED' : 'OUT OF BALANCE'}
                  </Badge>
                </div>
              </div>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-3">
            <MetricCard label="Matched Lines" value={String(reconMetrics.matched)} tone="teal" />
            <MetricCard label="Unmatched Items" value={String(reconMetrics.unmatched)} tone={reconMetrics.unmatched > 0 ? 'orange' : 'teal'} />
            <MetricCard label="Open Variance" value={formatKes(reconMetrics.varianceCents)} tone={reconMetrics.varianceCents > 0 ? 'magenta' : 'teal'} />
          </div>

          {/* PF-06 Uncleared Cheque Queue */}
          <div className="rounded-2xl border border-[#F86805]/35 bg-white p-5">
            <h2 className="mb-3 text-sm font-extrabold text-[#310264] inline-flex items-center gap-1.5">
              <Landmark className="h-4 w-4 text-[#F86805]" /> Uncleared Cheques Control Queue (PF-06)
            </h2>
            {reconMetrics.pendingCheques.length === 0 ? (
              <p className="text-xs text-[#087F8C] font-semibold">All deposited cheques have been cleared or resolved.</p>
            ) : (
              <div className="space-y-2.5">
                {reconMetrics.pendingCheques.map((r) => (
                  <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#FE9A02]/50 bg-[#FFFBEB] p-3.5 text-xs">
                    <div>
                      <div className="font-bold text-[#310264]">{r.receipt_no} • {r.obligor_name} ({r.facility_no})</div>
                      <div className="text-[#5B4D72]">Cheque Ref: <strong className="font-mono-num">{r.external_ref}</strong> • Value Date: {r.value_date}</div>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono-num text-sm font-extrabold text-[#310264]">{formatKes(r.amount_cents)}</span>
                      {canApprove && (
                        <>
                          <button
                            type="button"
                            disabled={busyKey === `chq-${r.id}`}
                            onClick={() => clearCheque(r.id, 'CLEAR')}
                            className="rounded-lg bg-[#087F8C] px-3 py-1.5 font-semibold text-white hover:bg-[#06636D] disabled:opacity-50"
                          >
                            {busyKey === `chq-${r.id}` ? 'Processing...' : 'Clear Cheque'}
                          </button>
                          <button
                            type="button"
                            disabled={busyKey === `chq-${r.id}`}
                            onClick={() => clearCheque(r.id, 'RETURN')}
                            className="rounded-lg bg-[#A30653] px-3 py-1.5 font-semibold text-white hover:bg-[#8A0445] disabled:opacity-50"
                          >
                            Return Unpaid
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Bank & M-Pesa Statement Auto-Matcher Table */}
          <div className="overflow-x-auto rounded-2xl border border-[#E6E0F0] bg-white">
            <div className="border-b border-[#E6E0F0] px-5 py-3 flex items-center justify-between">
              <h2 className="text-sm font-extrabold text-[#310264]">Bank & M-Pesa Statement Matching Ledger</h2>
              <span className="text-[11px] text-[#5B4D72]">Auto-matches external references against Inbound receipts & Outbound payouts</span>
            </div>
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[11px] font-bold uppercase text-[#5B4D72]">
                <tr>
                  <th className="px-4 py-3">Statement Ref & Channel</th>
                  <th className="px-4 py-3">Counterparty & Date</th>
                  <th className="px-4 py-3 text-right">Statement Amt</th>
                  <th className="px-4 py-3">Matched Subledger</th>
                  <th className="px-4 py-3 text-right">Variance</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6E0F0]">
                {reconciliations.map((rec) => (
                  <tr key={rec.id} className="hover:bg-[#FAF8FD]">
                    <td className="px-4 py-3">
                      <div className="font-mono-num font-bold text-[#310264]">{rec.statement_ref}</div>
                      <div className="text-[10px] text-[#9403AC]">{rec.direction} • {rec.channel}</div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-semibold text-[#1A0D2E]">{rec.counterparty}</div>
                      <div className="text-[10px] text-[#5B4D72]">{rec.value_date} • {rec.notes}</div>
                    </td>
                    <td className="px-4 py-3 text-right font-mono-num font-bold text-[#310264]">{formatKes(rec.amount_cents)}</td>
                    <td className="px-4 py-3 font-mono-num text-[11px] text-[#5B4D72]">
                      {rec.matched_ref ? `${rec.matched_entity_type}: ${rec.matched_ref}` : <span className="italic text-[#A30653]">Unmatched (Suspense)</span>}
                    </td>
                    <td className={`px-4 py-3 text-right font-mono-num font-bold ${Number(rec.variance_cents) === 0 ? 'text-[#087F8C]' : 'text-[#A30653]'}`}>
                      {formatKes(rec.variance_cents)}
                    </td>
                    <td className="px-4 py-3">
                      <Badge tone={statusTone(rec.match_status)}>{rec.match_status}</Badge>
                    </td>
                    <td className="px-4 py-3 text-right">
                      {rec.match_status === 'UNMATCHED' || rec.match_status === 'VARIANCE' ? (
                        canResolve ? (
                          <button
                            type="button"
                            disabled={busyKey === `rec-${rec.id}`}
                            onClick={async () => {
                              const notes = window.prompt('Enter the resolution reason and supporting reference.')?.trim();
                              if (!notes) return;
                              setBusyKey(`rec-${rec.id}`);
                              try {
                                await apiFetch(`/finance/reconciliations/${rec.id}/resolve`, {
                                  method: 'POST',
                                  body: JSON.stringify({ notes }),
                                });
                                onNotify(`Marked ${rec.statement_ref} as RESOLVED.`);
                                onReload();
                              } catch (e: unknown) {
                                onError(e instanceof Error ? e.message : 'Resolve failed');
                              } finally {
                                setBusyKey(null);
                              }
                            }}
                            className="rounded-lg border border-[#310264]/30 px-2.5 py-1 text-[10px] font-semibold text-[#310264] hover:bg-[#310264] hover:text-white transition disabled:opacity-50"
                          >
                            {busyKey === `rec-${rec.id}` ? 'Resolving...' : 'Resolve'}
                          </button>
                        ) : (
                          <span className="text-[11px] font-semibold text-[#F86805]">Requires Resolve Role</span>
                        )
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#087F8C]">
                          <CheckCircle2 className="h-3.5 w-3.5" /> Clean
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <MpesaReconcilePullPanel
            canEdit={canEdit}
            canResolve={canResolve}
            onReload={onReload}
            onNotify={onNotify}
            onError={onError}
          />
        </>
      )}

      {/* ==================== 5. COMMISSIONS (YEAR 1 ONLY • 0.25%–1.00% • PAYROLL OVERDRAFT & SALARY ADVANCES ONLY) ==================== */}
      {sub === 'commissions' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#310264] inline-flex items-center gap-2">
                <Award className="h-5 w-5 text-[#F86805]" /> Affiliate Commissions & Payouts
              </h1>
              <p className="text-xs text-[#5B4D72]">
                Year-1 portfolio commission calculation (0.25%–1.00%), approval & direct Outbound payout with balanced GL settlement
              </p>
            </div>
            {canApprove && (
              <button
                type="button"
                disabled={runningPortfolio}
                onClick={runPortfolioAccrual}
                className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${runningPortfolio ? 'animate-spin' : ''}`} />
                {runningPortfolio ? 'Calculating...' : 'Run Year-1 Portfolio Accrual'}
              </button>
            )}
          </div>

          {/* Mandatory Commission Policy Scope Banner */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#310264]/20 bg-gradient-to-r from-[#310264] to-[#4F0792] p-4 text-xs text-white shadow-xs">
            <div className="flex items-start gap-2.5">
              <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-[#FE9A02]" />
              <div>
                <div className="font-bold text-[#FE9A02]">Confirmed Affiliate Commission Policy</div>
                <p className="mt-0.5 text-white/90">
                  Affiliates earn a configurable <strong>0.25% to 1.00%</strong> of the referred SME's loan portfolio strictly during the <strong>First Year (&lt; 365 days)</strong> on <strong>Payroll Overdraft</strong> and <strong>Salary Advances ONLY</strong>. Working Capital and Digital Infrastructure are excluded.
                </p>
              </div>
            </div>
            <span className="rounded-full bg-[#FE9A02] px-3 py-1 text-[10px] font-extrabold text-[#310264]">
              YEAR 1 • 0.25%–1.00% • PF & SA ONLY
            </span>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Year-1 Portfolio"
              value={formatKes(commMetrics.eligiblePortfolioCents)}
              tone="purple"
            />
            <MetricCard
              label="Total Accrued"
              value={formatKes(commMetrics.accruedCents)}
              tone="orange"
            />
            <MetricCard
              label="Pending Payout"
              value={formatKes(commMetrics.payableCents)}
              tone="magenta"
            />
            <MetricCard
              label="Total Paid"
              value={formatKes(commMetrics.paidCents)}
              tone="teal"
            />
          </div>

          {/* Affiliate Year-1 Portfolio & Configurable 0.25%–1.00% Rate Controls */}
          <div className="grid gap-4 md:grid-cols-2">
            {affiliates.map((aff) => {
              const currentPct = (Number(aff.commission_rate_bps || 100) / 100).toFixed(2);
              const draftVal = rateDrafts[aff.id] ?? currentPct;
              return (
                <div key={aff.id} className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-xs space-y-3 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono-num font-bold text-[#9403AC]">{aff.affiliate_code}</span>
                        <Badge tone="teal">{aff.status}</Badge>
                      </div>
                      <h3 className="mt-1 text-sm font-extrabold text-[#310264]">{aff.full_name}</h3>
                      <div className="text-[11px] text-[#5B4D72]">
                        Payout Rail: <strong>{aff.payout_channel}</strong> ({aff.payout_account})
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-[10px] uppercase text-[#5B4D72]">Year-1 Active SMEs</div>
                      <div className="font-mono-num text-base font-extrabold text-[#310264]">
                        {aff.year1ActiveSmes || 0}
                        {aff.expiredSmes > 0 && (
                          <span className="ml-1 text-[10px] font-normal text-[#5B4D72]">({aff.expiredSmes} Yr 2+ expired)</span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3">
                    <div>
                      <div className="text-[10px] text-[#5B4D72]">Payroll Overdraft</div>
                      <div className="font-mono-num font-bold text-[#310264]">{formatKes(aff.year1PayrollVolumeCents || 0)}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[#5B4D72]">Salary Advances</div>
                      <div className="font-mono-num font-bold text-[#087F8C]">{formatKes(aff.year1SalaryAdvanceVolumeCents || 0)}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[#5B4D72]">Pending Payout</div>
                      <div className="font-mono-num font-bold text-[#F86805]">{formatKes(aff.pendingPayoutCents || 0)}</div>
                    </div>
                  </div>

                  {/* Editable 0.25%–1.00% Rate Control */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E6E0F0] pt-3">
                    <div className="inline-flex items-center gap-1.5 font-semibold text-[#310264]">
                      <Sliders className="h-3.5 w-3.5 text-[#9403AC]" /> Year-1 Rate (0.25% – 1.00%):
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        step="0.05"
                        min="0.25"
                        max="1.00"
                        value={draftVal}
                        onChange={(e) => setRateDrafts({ ...rateDrafts, [aff.id]: e.target.value })}
                        className="w-20 rounded-lg border border-[#E6E0F0] bg-[#FAF8FD] px-2 py-1 text-right font-mono-num font-bold text-[#310264]"
                      />
                      <span className="font-bold text-[#5B4D72]">%</span>
                      {canEdit && (
                        <button
                          type="button"
                          disabled={busyKey === `rate-${aff.id}`}
                          onClick={() => saveAffiliateRate(aff)}
                          className="rounded-lg bg-[#310264] px-3 py-1 text-[11px] font-semibold text-white hover:bg-[#4D078E] disabled:opacity-50"
                        >
                          {busyKey === `rate-${aff.id}` ? 'Saving...' : 'Save Rate'}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Commission Accruals & Payout Ledger */}
          <div className="overflow-x-auto rounded-2xl border border-[#E6E0F0] bg-white">
            <div className="border-b border-[#E6E0F0] px-5 py-3 flex items-center justify-between">
              <h2 className="text-sm font-extrabold text-[#310264]">Commission Accrual & Payout Ledger</h2>
              <span className="text-[11px] text-[#5B4D72]">Paying a commission automatically creates an Outbound instruction & GL entry</span>
            </div>
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[11px] font-bold uppercase text-[#5B4D72]">
                <tr>
                  <th className="px-4 py-3">Affiliate</th>
                  <th className="px-4 py-3">Referred SME & Product</th>
                  <th className="px-4 py-3">Year / Rate</th>
                  <th className="px-4 py-3 text-right">Portfolio Base</th>
                  <th className="px-4 py-3 text-right">Commission</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6E0F0]">
                {commissions.map((c) => (
                  <tr key={c.id} className="hover:bg-[#FAF8FD]">
                    <td className="px-4 py-3">
                      <div className="font-bold text-[#310264]">{c.affiliate_name}</div>
                      <div className="text-[10px] text-[#5B4D72]">{c.payout_channel} • {c.payout_account}</div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-semibold text-[#1A0D2E]">{c.business_name}</div>
                      <div className="mt-0.5 flex items-center gap-1.5">
                        <Badge tone={c.product_family === 'SALARY_ADVANCE' ? 'teal' : 'purple'}>
                          {c.product_family === 'SALARY_ADVANCE' ? 'Salary Advance' : 'Payroll Overdraft'}
                        </Badge>
                        <span className="font-mono-num text-[10px] text-[#5B4D72]">{c.disbursement_date}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono-num">
                      <span className="font-bold text-[#310264]">Year {c.activation_year}</span> • {(Number(c.rate_bps) / 100).toFixed(2)}%
                    </td>
                    <td className="px-4 py-3 text-right font-mono-num text-[#5B4D72]">{formatKes(c.commission_base_cents)}</td>
                    <td className="px-4 py-3 text-right font-mono-num font-extrabold text-[#310264]">{formatKes(c.commission_amount_cents)}</td>
                    <td className="px-4 py-3">
                      <Badge tone={statusTone(c.status)}>{c.status}</Badge>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex flex-wrap justify-end gap-1.5">
                        {(c.status === 'ACCRUED' || c.status === 'HELD') && canApprove && (
                          <button
                            type="button"
                            disabled={busyKey === `com-${c.id}`}
                            onClick={() => updateCommissionStatus(c.id, 'APPROVED')}
                            className="rounded-lg bg-[#310264] px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-[#4D078E] disabled:opacity-50"
                          >
                            Approve
                          </button>
                        )}
                        {c.status === 'ACCRUED' && canApprove && (
                          <button
                            type="button"
                            disabled={busyKey === `com-${c.id}`}
                            onClick={() => updateCommissionStatus(c.id, 'HELD')}
                            className="rounded-lg border border-[#F86805]/40 px-2 py-1 text-[10px] font-semibold text-[#C84E00] hover:bg-[#FFF7ED] disabled:opacity-50"
                          >
                            Hold
                          </button>
                        )}
                        {c.status === 'APPROVED' && canPay && (
                          <button
                            type="button"
                            disabled={busyKey === `com-${c.id}`}
                            onClick={() => updateCommissionStatus(c.id, 'PAID')}
                            className="inline-flex items-center gap-1 rounded-lg bg-[#087F8C] px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-[#06636D] disabled:opacity-50"
                          >
                            <Send className="h-3 w-3" /> Record payout
                          </button>
                        )}
                        {['ACCRUED', 'APPROVED', 'HELD'].includes(c.status) && canApprove && (
                          <button
                            type="button"
                            disabled={busyKey === `com-${c.id}`}
                            onClick={() => updateCommissionStatus(c.id, 'REVERSED')}
                            className="rounded-lg border border-[#A30653]/35 px-2 py-1 text-[10px] font-semibold text-[#A30653] hover:bg-[#FDF2F8] disabled:opacity-50"
                          >
                            Reverse
                          </button>
                        )}
                        {c.status === 'PAID' && (
                          <span className="text-[11px] font-semibold text-[#087F8C]">Disbursed</span>
                        )}
                        {c.status === 'REVERSED' && (
                          <span className="text-[11px] font-semibold text-[#A30653]">Reversed</span>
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
      {/* 1. Record Inbound Payment Modal */}
      <Modal open={inboundModalOpen} onClose={() => setInboundModalOpen(false)} title="Record Inbound Customer / Employer Payment">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setSubmittingModal(true);
            try {
              await apiFetch('/finance/payments/inbound', {
                method: 'POST',
                body: JSON.stringify({
                  ...inboundForm,
                  amountKes: Number(inboundForm.amountKes),
                  invoiceId: inboundForm.invoiceId || undefined,
                }),
              });
              setInboundModalOpen(false);
              setInboundForm((p) => ({ ...p, externalRef: '', proofNotes: '', invoiceId: '' }));
              onNotify('Payment submitted for independent approval in Inbound Payments.');
              onReload();
            } catch (err: unknown) {
              onError(err instanceof Error ? err.message : 'Failed to record inbound payment');
            } finally {
              setSubmittingModal(false);
            }
          }}
          className="space-y-3 text-xs"
        >
          <div>
            <label className="mb-1 block font-bold text-[#310264]">Target Facility</label>
            <select
              required
              value={inboundForm.facilityId}
              onChange={(e) => setInboundForm({ ...inboundForm, facilityId: e.target.value, invoiceId: '', drawdownId: '' })}
              className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
            >
              <option value="">Select facility</option>
              {payableFacilities.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.facility_no} — {f.obligor_name} (Out: {formatKes(f.outstanding_principal_cents)})
                </option>
              ))}
            </select>
          </div>
          <DrawdownAllocation rows={payData.openDrawdowns} facilityId={inboundForm.facilityId} value={inboundForm.drawdownId} onChange={drawdownId => setInboundForm({ ...inboundForm, drawdownId })} />
          <div>
            <label className="mb-1 block font-bold text-[#310264]" htmlFor="inbound-invoice">Allocate to Invoice (Optional)</label>
            <select id="inbound-invoice" value={inboundForm.invoiceId} onChange={(e) => setInboundForm({ ...inboundForm, invoiceId: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2">
              <option value="">Facility principal only</option>
              {invoices.filter((inv) => inv.facility_id === inboundForm.facilityId && ['ISSUED', 'PARTIALLY_PAID', 'OVERDUE'].includes(inv.status)).map((inv) => (
                <option key={inv.id} value={inv.id}>{inv.invoice_no} — {formatKes(inv.total_amount_cents - inv.paid_amount_cents)} due</option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Channel</label>
              <select
                value={inboundForm.channel}
                onChange={(e) => setInboundForm({ ...inboundForm, channel: e.target.value as any })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
              >
                <option value="BANK_TRANSFER">Bank EFT / RTGS</option>
                <option value="MPESA">M-Pesa Paybill</option>
                <option value="CHEQUE">Cheque (Pending Clearing)</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Amount (KES)</label>
              <input
                type="number"
                required
                min="0.01"
                step="0.01"
                max={inboundInvoice ? (inboundInvoice.total_amount_cents - inboundInvoice.paid_amount_cents) / 100 : undefined}
                value={inboundForm.amountKes}
                onChange={(e) => setInboundForm({ ...inboundForm, amountKes: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
              />
            </div>
          </div>
          <div>
            <label className="mb-1 block font-bold text-[#310264]">External Bank / M-Pesa / Cheque Ref</label>
            <input
              required
              placeholder="e.g. KCB-EFT-993012 or MPESA-SL82910"
              value={inboundForm.externalRef}
              onChange={(e) => setInboundForm({ ...inboundForm, externalRef: e.target.value })}
              className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
            />
          </div>
          {inboundForm.channel === 'CHEQUE' && (
            <div className="flex items-start gap-2 rounded-xl border border-[#F86805]/40 bg-[#FFF7ED] p-3 text-[11px] text-[#C84E00]">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>PF-06 Control: Cheques enter 1030 Cheques Pending Clearing and do not reduce borrower balance until cleared in Reconciliations.</span>
            </div>
          )}
          <input
            placeholder="Payment notes / narration (optional)"
            value={inboundForm.proofNotes}
            onChange={(e) => setInboundForm({ ...inboundForm, proofNotes: e.target.value })}
            className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
          />
          <button type="submit" disabled={submittingModal} className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold disabled:opacity-50">
            {submittingModal ? 'Submitting...' : 'Submit for approval'}
          </button>
        </form>
      </Modal>

      {/* 2. Printable Receipt Slip Modal */}
      <Modal open={!!viewReceipt} onClose={() => setViewReceipt(null)} title={viewReceipt ? `Official Receipt — ${viewReceipt.receipt_no}` : ''}>
        {viewReceipt && (
          <div className="print-document space-y-4 text-xs">
            <div className="rounded-2xl border-2 border-[#310264]/20 bg-[#FAF8FD] p-4 space-y-2">
              <div className="flex justify-between border-b border-[#E6E0F0] pb-2">
                <span className="font-display font-extrabold text-[#310264]">MKASH — PAYMENT RECEIPT</span>
                <Badge tone={statusTone(viewReceipt.clearing_status)}>{viewReceipt.clearing_status}</Badge>
              </div>
              <div><strong>Receipt No:</strong> <span className="font-mono-num">{viewReceipt.receipt_no}</span></div>
              <div><strong>Received From:</strong> {viewReceipt.obligor_name}</div>
              <div><strong>Facility:</strong> {viewReceipt.facility_no}</div>
              <div><strong>Channel & Reference:</strong> {viewReceipt.channel} • <span className="font-mono-num">{viewReceipt.external_ref}</span></div>
              <div><strong>Value Date:</strong> {viewReceipt.value_date}</div>
              {viewReceipt.drawdown_no && <div>Drawdown {viewReceipt.drawdown_no}</div>}
              {viewReceipt.invoice_no && <div>Invoice {viewReceipt.invoice_no}</div>}
              {viewReceipt.recorded_by && <div>Recorded by {viewReceipt.recorded_by}</div>}
              {viewReceipt.cleared_by && <div>Processed by {viewReceipt.cleared_by}</div>}
              {viewReceipt.statement_ref && <div>Statement {viewReceipt.statement_ref} · {viewReceipt.reconciliation_status}</div>}
              {viewReceipt.journal_no && <div>Receipt journal {viewReceipt.journal_no}</div>}
              {viewReceipt.clearing_journal_no && <div>{viewReceipt.clearing_status === 'RETURNED' ? 'Return' : 'Clearing'} journal {viewReceipt.clearing_journal_no}</div>}
              <div className="border-t border-[#E6E0F0] pt-2 text-sm font-extrabold text-[#087F8C]">
                Receipt amount: {formatKes(viewReceipt.amount_cents)}
              </div>
            </div>
            <div className="flex justify-end">
              <button type="button" onClick={() => window.print()} className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 font-semibold">
                <Printer className="h-3.5 w-3.5" /> Print Receipt
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* 3. Full Generate Invoice Modal (Facility Billing & Custom Multi-Line) */}
      <GenerateInvoiceModal
        open={invoiceModalOpen}
        onClose={() => setInvoiceModalOpen(false)}
        facilities={facilities}
        smes={smes}
        individuals={individuals}
        onCreated={(inv, openShareAfter) => {
          onNotify(`Generated invoice ${inv.invoice_no} (${inv.status}).`);
          onReload();
          if (openShareAfter) {
            setShareInvoiceModal(inv);
          }
        }}
        onError={onError}
      />

      {/* 3b. Multi-Channel Invoice Share Modal (Email, WhatsApp, SMS Link, Copy Link) */}
      <ShareInvoiceModal
        invoice={
          shareInvoiceModal
            ? invoices.find((i) => i.id === shareInvoiceModal.id) || shareInvoiceModal
            : null
        }
        onClose={() => setShareInvoiceModal(null)}
        onShared={(m) => {
          onNotify(m);
          onReload();
        }}
        onError={onError}
      />

      {/* 4. Record Payment Against Invoice Modal */}
      <Modal
        open={!!payInvoiceModal}
        onClose={() => setPayInvoiceModal(null)}
        title={payInvoiceModal ? `Allocate Payment — ${payInvoiceModal.invoice_no}` : ''}
      >
        {payInvoiceModal && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setSubmittingModal(true);
              try {
                const payment=await apiFetch<{pendingApproval?:boolean}>(`/finance/invoices/${payInvoiceModal.id}/record-payment`, {
                  method: 'POST',
                  body: JSON.stringify(payInvoiceForm),
                });
                setPayInvoiceModal(null);
                onNotify(payment.pendingApproval ? "Submitted for approval in Inbound Payments." : `Payment allocated against ${payInvoiceModal.invoice_no} and GL updated.`);
                onReload();
              } catch (err: unknown) {
                onError(err instanceof Error ? err.message : 'Payment allocation failed');
              } finally {
                setSubmittingModal(false);
              }
            }}
            className="space-y-3 text-xs"
          >
            <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3">
              <div className="font-bold text-[#310264]">{payInvoiceModal.obligor_name}</div>
              <div className="text-[#5B4D72]">
                Balance Due: <strong>{formatKes(Math.max(0, Number(payInvoiceModal.total_amount_cents) - Number(payInvoiceModal.paid_amount_cents || 0)))}</strong>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <select
                value={payInvoiceForm.channel}
                onChange={(e) => setPayInvoiceForm({ ...payInvoiceForm, channel: e.target.value as any })}
                className="rounded-xl border border-[#E6E0F0] px-3 py-2"
              >
                <option value="BANK_TRANSFER">Bank EFT / RTGS</option>
                <option value="MPESA">M-Pesa Paybill</option>
              </select>
              <NumberField
                type="number"
                required
                min={0.01}
                step={0.01}
                max={(payInvoiceModal.total_amount_cents - payInvoiceModal.paid_amount_cents) / 100}
                value={payInvoiceForm.amountKes}
                onChange={(e) => setPayInvoiceForm({ ...payInvoiceForm, amountKes: Number(e.target.value) })}
                className="rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
              />
            </div>
            <input
              required
              placeholder="External Payment Reference"
              value={payInvoiceForm.externalRef}
              onChange={(e) => setPayInvoiceForm({ ...payInvoiceForm, externalRef: e.target.value })}
              className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
            />
            <button type="submit" disabled={submittingModal} className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold disabled:opacity-50">
              {submittingModal ? 'Submitting...' : 'Submit payment'}
            </button>
          </form>
        )}
      </Modal>

      {/* 5. Printable Branded Invoice Modal */}
      <Modal open={!!viewInvoice} onClose={() => setViewInvoice(null)} title={viewInvoice ? `Tax / Billing Statement — ${viewInvoice.invoice_no}` : ''}>
        {viewInvoice && (
          <div className="print-document space-y-4 text-xs">
            <div className="rounded-2xl border-2 border-[#310264]/20 bg-[#FAF8FD] p-5 space-y-2.5">
              <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-2">
                <div>
                  <div className="font-display text-sm font-extrabold text-[#310264]">MKASH Limited</div>
                  <div className="text-[10px] text-[#5B4D72]">Nairobi, Kenya • Integrated Financing Platform</div>
                </div>
                <div className="text-right">
                  <div className="font-mono-num font-bold text-[#9403AC]">{viewInvoice.invoice_no}</div>
                  <Badge tone={statusTone(viewInvoice.status)}>{viewInvoice.status}</Badge>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div><strong>Billed To:</strong> {viewInvoice.obligor_name}</div>
                <div className="text-right"><strong>Due Date:</strong> {viewInvoice.due_date}</div>
                <div><strong>Facility:</strong> {viewInvoice.facility_no || viewInvoice.product_family}</div>
                <div className="text-right"><strong>Billing Period:</strong> {viewInvoice.billing_period}</div>
              </div>
              <div className="space-y-1 border-t border-b border-[#E6E0F0] py-2 font-mono-num">
                {Number(viewInvoice.principal_due_cents || 0) > 0 && (
                  <div className="flex justify-between"><span>Principal Instalment:</span><strong>{formatKes(viewInvoice.principal_due_cents)}</strong></div>
                )}
                {Number(viewInvoice.interest_due_cents || 0) > 0 && (
                  <div className="flex justify-between"><span>Monthly Interest:</span><strong>{formatKes(viewInvoice.interest_due_cents)}</strong></div>
                )}
                {Number(viewInvoice.processing_fee_cents || 0) > 0 && (
                  <div className="flex justify-between"><span>Processing Fee:</span><span>{formatKes(viewInvoice.processing_fee_cents)}</span></div>
                )}
                {Number(viewInvoice.access_fee_cents || 0) > 0 && (
                  <div className="flex justify-between"><span>Access Fee:</span><span>{formatKes(viewInvoice.access_fee_cents)}</span></div>
                )}
                {Number(viewInvoice.maintenance_fee_cents || 0) > 0 && (
                  <div className="flex justify-between"><span>Maintenance Fee:</span><span>{formatKes(viewInvoice.maintenance_fee_cents)}</span></div>
                )}
                {(viewInvoice.line_items || []).map((li: any, idx: number) => (
                  <div key={idx} className="flex justify-between">
                    <span>{li.description} (×{li.quantity}):</span>
                    <strong>{formatKes(li.amountCents)}</strong>
                  </div>
                ))}
              </div>
              <div className="flex justify-between text-sm font-extrabold text-[#310264]">
                <span>Invoice total:</span>
                <span>{formatKes(viewInvoice.total_amount_cents)}</span>
              </div>
              <div className="flex justify-between text-sm font-extrabold text-[#310264]">
                <span>Balance due:</span>
                <span>{formatKes(Math.max(0, viewInvoice.total_amount_cents - viewInvoice.paid_amount_cents))}</span>
              </div>
              <div className="rounded-xl bg-white p-2.5 text-[11px] text-[#5B4D72] border border-[#E6E0F0]">
                <strong>Remittance Instructions:</strong> KCB Bank Kenya (A/C 1102998811 — MKASH Settlement) or M-Pesa Paybill <strong>{viewInvoice.mpesaPaybill || 'See invoice link'}</strong> (Account: <strong>{viewInvoice.mpesaAccount||viewInvoice.invoice_no}</strong>).
              </div>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              {canEdit && viewInvoice.status !== 'VOID' && (
                <button
                  type="button"
                  onClick={() => {
                    const inv = viewInvoice;
                    setViewInvoice(null);
                    setShareInvoiceModal(inv);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#9403AC] px-4 py-2 font-semibold text-white hover:bg-[#7A028F]"
                >
                  <Share2 className="h-3.5 w-3.5" /> Share (Email / WhatsApp / SMS / Link)
                </button>
              )}
              <button type="button" onClick={() => window.print()} className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 font-semibold">
                <Printer className="h-3.5 w-3.5" /> Print / Save PDF
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* 6. Import Bank / M-Pesa Statement Line for Auto-Matching */}
      <Modal open={reconModalOpen} onClose={() => setReconModalOpen(false)} title="Import Bank / M-Pesa Statement Entry">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setSubmittingModal(true);
            try {
              const res = await apiFetch<{ entry: { match_status: string; matched_ref: string | null } }>(
                '/finance/reconciliations/import',
                {
                  method: 'POST',
                  body: JSON.stringify(reconForm),
                }
              );
              setReconModalOpen(false);
              setReconForm((p) => ({ ...p, statementRef: '', counterparty: '', notes: '' }));
              onNotify(
                res.entry.match_status === 'MATCHED'
                  ? `Auto-matched statement entry to ${res.entry.matched_ref}!`
                  : `Imported statement entry with status ${res.entry.match_status}.`
              );
              onReload();
            } catch (err: unknown) {
              onError(err instanceof Error ? err.message : 'Import failed');
            } finally {
              setSubmittingModal(false);
            }
          }}
          className="space-y-3 text-xs"
        >
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Direction</label>
              <select
                value={reconForm.direction}
                onChange={(e) => setReconForm({ ...reconForm, direction: e.target.value as any })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
              >
                <option value="INBOUND">Inbound Credit</option>
                <option value="OUTBOUND">Outbound Debit</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Channel</label>
              <select
                value={reconForm.channel}
                onChange={(e) => setReconForm({ ...reconForm, channel: e.target.value as any })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
              >
                <option value="BANK_TRANSFER">Bank EFT / RTGS</option>
                <option value="MPESA">M-Pesa Paybill / B2C</option>
                <option value="CHEQUE">Cheque</option>
              </select>
            </div>
          </div>
          <input
            required
            placeholder="Statement Reference (e.g. KCB-EFT-882910 for auto-match)"
            value={reconForm.statementRef}
            onChange={(e) => setReconForm({ ...reconForm, statementRef: e.target.value })}
            className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
          />
          <div className="grid grid-cols-2 gap-2">
            <input
              required
              placeholder="Counterparty Name"
              value={reconForm.counterparty}
              onChange={(e) => setReconForm({ ...reconForm, counterparty: e.target.value })}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2"
            />
            <NumberField
              type="number"
              required
              min={1}
              step="0.01"
              placeholder="Amount (KES)"
              value={reconForm.amountKes}
              onChange={(e) => setReconForm({ ...reconForm, amountKes: Number(e.target.value) })}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
            />
          </div>
          <label className="block font-bold">Statement value date
            <input type="date" required value={reconForm.valueDate}
              onChange={(e) => setReconForm({ ...reconForm, valueDate: e.target.value })}
              className="mt-1 w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
          </label>
          <input
            placeholder="Notes (optional)"
            value={reconForm.notes}
            onChange={(e) => setReconForm({ ...reconForm, notes: e.target.value })}
            className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
          />
          <button type="submit" disabled={submittingModal} className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold disabled:opacity-50">
            {submittingModal ? 'Importing...' : 'Import & Run Auto-Match'}
          </button>
        </form>
      </Modal>
    </div>
  );
};
