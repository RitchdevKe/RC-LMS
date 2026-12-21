import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Banknote,
  Building2,
  CalendarClock,
  CheckCircle2,
  CreditCard,
  FileCheck2,
  FileSpreadsheet,
  Landmark,
  Layers,
  Printer,
  Receipt,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Wallet,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { MpesaStkPushModal, StkPushSession } from '../../components/common/MpesaStkPushModal';

interface SmeRepaymentsModuleProps {
  initialFacilityId?: string;
  user: AuthUser;
  activeNav: string;
  data: any;
  onReload: () => void;
  onNavigate?: (navId: string) => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

type PayChannel = 'BANK_TRANSFER' | 'MPESA' | 'CHEQUE';
type ClearingFilter = 'ALL' | 'CLEARED' | 'PENDING_CLEARING' | 'RETURNED';
type ChannelFilter = 'ALL' | PayChannel;

function todayIsoDate(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function productLabel(family?: string): string {
  if (family === 'PAYROLL_FINANCING') return 'Payroll Financing';
  if (family === 'WORKING_CAPITAL') return 'Working Capital';
  if (family === 'DIGITAL_INFRASTRUCTURE') return 'Digital Infrastructure';
  return family || 'Credit Line';
}

function channelLabel(ch?: string): string {
  if (ch === 'BANK_TRANSFER') return 'Bank Transfer';
  if (ch === 'MPESA') return 'M-Pesa PayBill';
  if (ch === 'CHEQUE') return 'Cheque';
  return ch || '—';
}

function formatDateShort(iso?: string | null): string {
  if (!iso) return '—';
  return iso.slice(0, 10);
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

export const SmeRepaymentsModule: React.FC<SmeRepaymentsModuleProps> = ({
  user,
  initialFacilityId,
  activeNav,
  data,
  onReload,
  onNavigate,
  onNotify,
  onError,
}) => {
  const canPay = !user.isPreview && Boolean(user.access?.capabilities.canPay);
  const sme = data?.sme || {};
  const facilities: any[] = data?.facilities || [];
  const drawdowns: any[] = data?.drawdowns || [];
  const receipts: any[] = data?.receipts || [];

  const payableFacilities = useMemo(() => facilities.filter(f =>
    !['SETTLED', 'WRITTEN_OFF'].includes(f.status) && (Number(f.outstanding_principal_cents) > 0||f.product_family==='PAYROLL_FINANCING'&&Number(f.accrued_interest_fees_cents)>0)
  ), [facilities]);

  const defaultFacilityId = useMemo(() => {
    const pf = payableFacilities.find((f) => f.product_family === 'PAYROLL_FINANCING');
    return (pf || payableFacilities[0] || facilities[0])?.id || '';
  }, [payableFacilities, facilities]);

  // Pay Now state (sme:repayments)
  const [facilityId, setFacilityId] = useState<string>(() => initialFacilityId || defaultFacilityId);
  const [drawdownId, setDrawdownId] = useState<string>('');
  const [channel, setChannel] = useState<PayChannel>('BANK_TRANSFER');
  const [externalRef, setExternalRef] = useState<string>('');
  const [amountKes, setAmountKes] = useState<number>(0);
  const [valueDate, setValueDate] = useState<string>(() => todayIsoDate());
  const [proofNotes, setProofNotes] = useState<string>('');
  const [mpesaPhone, setMpesaPhone] = useState<string>(() => sme?.primary_contact_phone || '');
  const [stkSession, setStkSession] = useState<StkPushSession | null>(null);
  const [submittingPay, setSubmittingPay] = useState<boolean>(false);
  const [lastReceipt, setLastReceipt] = useState<any | null>(null);

  useEffect(() => {
    if (sme?.primary_contact_phone) {
      setMpesaPhone((prev) =>
        prev || sme.primary_contact_phone
      );
    }
  }, [sme?.primary_contact_phone]);

  // Receipts view state (sme:receipts)
  const [receiptSearch, setReceiptSearch] = useState<string>(() =>
    activeNav === 'sme:receipts' ? facilities.find(f => f.id === initialFacilityId)?.facility_no || '' : ''
  );
  const [clearingFilter, setClearingFilter] = useState<ClearingFilter>('ALL');
  const [channelFilter, setChannelFilter] = useState<ChannelFilter>('ALL');
  const [selectedReceiptId, setSelectedReceiptId] = useState<string | null>(null);

  // Keep valid facility selected when facilities load/reload
  useEffect(() => {
    if (facilities.length === 0) {
      if (facilityId) setFacilityId('');
      return;
    }
    if (!facilityId || !facilities.some((f) => f.id === facilityId)) {
      setFacilityId(defaultFacilityId);
      setDrawdownId('');
      setAmountKes(0);
    }
  }, [facilities, facilityId, defaultFacilityId]);

  const facilityMap = useMemo(() => {
    const map = new Map<string, any>();
    for (const f of facilities) map.set(f.id, f);
    return map;
  }, [facilities]);

  const drawdownMap = useMemo(() => {
    const map = new Map<string, any>();
    for (const d of drawdowns) map.set(d.id, d);
    return map;
  }, [drawdowns]);

  const openDrawdowns = useMemo(
    () => drawdowns.filter((d) => d.loan_due>0||['ACTIVE', 'PARTIALLY_PAID', 'OVERDUE'].includes(d.status)),
    [drawdowns]
  );

  const metrics = useMemo(() => {
    const totalOutstandingCents = facilities.reduce(
      (s, f) =>
        s + Number(f.outstanding_principal_cents || 0) + Number(f.accrued_interest_fees_cents || 0),
      0
    );
    const openDrawdownsCents = openDrawdowns.reduce(
      (s, d) => s + Number(d.loan_due??d.outstanding_cents??0),
      0
    );
    const earliestDueDate =
      openDrawdowns
        .map((d) => d.effective_due_date)
        .filter(Boolean)
        .sort()[0] || null;

    const cleared = receipts.filter((r) => r.clearing_status === 'CLEARED');
    const pendingCheques = receipts.filter((r) => r.clearing_status === 'PENDING_CLEARING');
    const returned = receipts.filter((r) => r.clearing_status === 'RETURNED');

    return {
      totalOutstandingCents,
      openDrawdownsCount: openDrawdowns.length,
      openDrawdownsCents,
      earliestDueDate,
      clearedCount: cleared.length,
      clearedCents: cleared.reduce((s, r) => s + Number(r.amount_cents || 0), 0),
      pendingChequesCount: pendingCheques.length,
      pendingChequesCents: pendingCheques.reduce((s, r) => s + Number(r.amount_cents || 0), 0),
      returnedCount: returned.length,
      returnedCents: returned.reduce((s, r) => s + Number(r.amount_cents || 0), 0),
      bankCount: receipts.filter((r) => r.channel === 'BANK_TRANSFER').length,
      mpesaCount: receipts.filter((r) => r.channel === 'MPESA').length,
      chequeCount: receipts.filter((r) => r.channel === 'CHEQUE').length,
    };
  }, [facilities, openDrawdowns, receipts]);

  const selectedFacility = useMemo(
    () => (facilityId ? facilityMap.get(facilityId) || null : null),
    [facilityId, facilityMap]
  );

  const selectedFacilityOpenDrawdowns = useMemo(() => {
    if (!facilityId) return [];
    return openDrawdowns.filter((d) => d.facility_id === facilityId);
  }, [openDrawdowns, facilityId]);

  const selectedDrawdown = useMemo(
    () => selectedFacilityOpenDrawdowns.find(d => d.id === drawdownId) || null,
    [drawdownId, selectedFacilityOpenDrawdowns]
  );

  useEffect(() => {
    if (drawdownId && !selectedDrawdown) {
      setDrawdownId('');
      setAmountKes(0);
    }
  }, [drawdownId, selectedDrawdown]);

  const unallocatedPrincipalCents = Math.max(0, Number(selectedFacility?.outstanding_principal_cents || 0) -
    selectedFacilityOpenDrawdowns.reduce((sum, draw) => sum + Number(draw.outstanding_cents), 0));
  const facilityClosed = ['SETTLED', 'WRITTEN_OFF'].includes(selectedFacility?.status);
  const targetBalanceCents = facilityClosed ? 0 : selectedDrawdown ? Number(selectedDrawdown.loan_due??selectedDrawdown.outstanding_cents??0) : unallocatedPrincipalCents;

  // Post-payment live simulation
  const impactPreview = useMemo(() => {
    const payCents = Math.max(0, Math.round((Number(amountKes) || 0) * 100));
    const currentFacCents = Number(selectedFacility?.outstanding_principal_cents || 0)+Number(selectedFacility?.accrued_interest_fees_cents||0);
    const currentDrwCents = Number(selectedDrawdown?.loan_due??selectedDrawdown?.outstanding_cents??0);
    const isCheque = channel === 'CHEQUE';

    return {
      payCents,
      isCheque,
      currentFacCents,
      projectedFacCents: isCheque ? currentFacCents : Math.max(0, currentFacCents - payCents),
      currentDrwCents,
      projectedDrwCents: isCheque ? currentDrwCents : Math.max(0, currentDrwCents - payCents),
    };
  }, [amountKes, channel, selectedFacility, selectedDrawdown]);

  // Receipts filtering
  const filteredReceipts = useMemo(() => {
    const q = receiptSearch.trim().toLowerCase();
    return receipts.filter((r) => {
      if (clearingFilter !== 'ALL' && r.clearing_status !== clearingFilter) return false;
      if (channelFilter !== 'ALL' && r.channel !== channelFilter) return false;
      if (!q) return true;
      const fac = facilityMap.get(r.facility_id);
      const drw = r.drawdown_id ? drawdownMap.get(r.drawdown_id) : null;
      return (
        String(r.receipt_no || '').toLowerCase().includes(q) ||
        String(r.external_ref || '').toLowerCase().includes(q) ||
        [r.statement_ref, r.journal_no, r.clearing_journal_no, r.invoice_no, r.recorded_by, r.cleared_by, r.proof_notes]
          .some(value => String(value || '').toLowerCase().includes(q)) ||
        String(fac?.facility_no || '').toLowerCase().includes(q) ||
        String(drw?.drawdown_no || '').toLowerCase().includes(q)
      );
    });
  }, [receipts, clearingFilter, channelFilter, receiptSearch, facilityMap, drawdownMap]);

  // Auto-select valid receipt for voucher view
  useEffect(() => {
    if (filteredReceipts.length === 0) {
      setSelectedReceiptId(null);
      return;
    }
    if (!selectedReceiptId || !filteredReceipts.some((r) => r.id === selectedReceiptId)) {
      setSelectedReceiptId(filteredReceipts[0].id);
    }
  }, [filteredReceipts, selectedReceiptId]);

  const selectedReceipt = useMemo(() => {
    if (!selectedReceiptId) return null;
    return filteredReceipts.find((r) => r.id === selectedReceiptId) || null;
  }, [filteredReceipts, selectedReceiptId]);

  const handlePickFacility = (fac: any) => {
    setFacilityId(fac.id);
    setDrawdownId('');
    setAmountKes(0);
  };

  const handlePickDrawdown = (fac: any, drw: any) => {
    setFacilityId(fac.id);
    setDrawdownId(drw.id);
    const outKes = Number(drw.loan_due??drw.outstanding_cents??0) / 100;
    if (outKes > 0) setAmountKes(outKes);
  };

  const handleChannelSelect = (ch: PayChannel) => {
    setChannel(ch);
    if (channel !== ch) setExternalRef('');
  };

  const handleSubmitRepayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canPay || submittingPay) return;
    if (!facilityId) {
      onError('Select a target credit facility.');
      return;
    }
    if (!amountKes || amountKes <= 0) {
      onError('Enter a positive payment amount in KES.');
      return;
    }
    if (facilityClosed || Math.round(amountKes * 100) > targetBalanceCents) {
      onError('Choose an outstanding target and an amount within its remaining balance.');
      return;
    }
    if (channel === 'MPESA') {
      if (!mpesaPhone.trim()) {
        onError('Enter an M-Pesa phone number to receive the STK Push prompt.');
        return;
      }
      setSubmittingPay(true);
      try {
        const res = await apiFetch<{ stkRequest: StkPushSession }>('/mpesa/stk/initiate', {
          method: 'POST',
          body: JSON.stringify({
            paymentPurpose: 'FACILITY_REPAYMENT',
            facilityId,
            drawdownId: drawdownId || undefined,
            amountKes,
            phone: mpesaPhone.trim(),
          }),
        });
        setStkSession(res.stkRequest);
        onNotify(`M-Pesa STK Push sent to ${mpesaPhone.trim()}. Enter your M-Pesa PIN to confirm.`);
      } catch (err: unknown) {
        onError(err instanceof Error ? err.message : 'M-Pesa STK Push failed');
      } finally {
        setSubmittingPay(false);
      }
      return;
    }
    if (!externalRef.trim()) {
      onError('Enter the Bank Transfer or Cheque reference number.');
      return;
    }
    setSubmittingPay(true);
    try {
      const res = await apiFetch<{ receipt: any; facility: any }>('/sme/repayments/manual', {
        method: 'POST',
        body: JSON.stringify({
          facilityId,
          drawdownId: drawdownId || undefined,
          channel,
          externalRef: externalRef.trim(),
          amountKes,
          valueDate: valueDate || undefined,
          proofNotes: proofNotes.trim() || undefined,
        }),
      });
      setLastReceipt(res.receipt);
      setSelectedReceiptId(res.receipt.id);
      onNotify(
        `Manual repayment ${res.receipt.receipt_no} recorded (${res.receipt.clearing_status}). ${
          res.receipt.clearing_status === 'PENDING_CLEARING'
            ? 'Cheque held as PENDING_CLEARING until Finance clears it.'
            : 'Facility balance updated.'
        }`
      );
      setExternalRef('');
      setAmountKes(0);
      setProofNotes('');
      setDrawdownId('');
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Repayment capture failed');
    } finally {
      setSubmittingPay(false);
    }
  };

  const handleExportReceiptsCsv = () => {
    downloadCsv(
      `payment-receipts-${sme?.registration_number || 'sme'}.csv`,
      [
        'Receipt No',
        'Facility No',
        'Drawdown No',
        'Channel',
        'External Ref',
        'Amount (KES)',
        'Allocated (KES)',
        'Value Date',
        'Clearing Status',
        'Proof Notes', 'Invoice No', 'Statement Reference', 'Reconciliation Status', 'Posting Journal', 'Clearing Journal', 'Obligor ID', 'Recorded By', 'Cleared By',
      ],
      filteredReceipts.map((r) => {
        const fac = facilityMap.get(r.facility_id);
        const drw = r.drawdown_id ? drawdownMap.get(r.drawdown_id) : null;
        return [
          r.receipt_no,
          fac?.facility_no || r.facility_id,
          drw?.drawdown_no || '',
          r.channel,
          r.external_ref,
          (Number(r.amount_cents || 0) / 100).toFixed(2),
          (Number(r.allocated_cents || 0) / 100).toFixed(2),
          r.value_date,
          r.clearing_status,
          r.proof_notes || '', r.invoice_no || '', r.statement_ref || '', r.reconciliation_status || '',
          r.journal_no || '', r.clearing_journal_no || '', r.obligor_id, r.recorded_by, r.cleared_by || '',
        ];
      })
    );
  };

  const isPayNowView = activeNav === 'sme:repayments';

  return (
    <div className="space-y-6">
      {isPayNowView ? (
        <>
          {/* 1A. PAY NOW HERO BANNER */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#310264] via-[#45078A] to-[#5B06B8] p-6 text-white shadow-lg">
            <div className="pointer-events-none absolute -right-12 -top-12 h-48 w-48 rounded-full bg-white/10 blur-2xl" />
            <div className="pointer-events-none absolute -bottom-16 left-1/3 h-40 w-40 rounded-full bg-[#F86805]/20 blur-2xl" />
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-purple-100">
                    <ShieldCheck className="h-3.5 w-3.5 text-emerald-300" />
                    Manual Settlement Only (No Auto-Debit on PF)
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold text-purple-100">
                    PF-06 Cheque Clearing Control
                  </span>
                </div>
                <h1 className="font-display text-2xl font-extrabold tracking-tight">
                  Facility Repayments &amp; Proof Capture — {sme?.legal_name || 'SME Employer'}
                </h1>
                <p className="max-w-2xl text-xs text-purple-100/90">
                  Target an entire facility or pick a specific overdue/maturing drawdown, submit
                  Bank EFT, M-Pesa PayBill, or Cheque remittance proof, and preview live balance
                  settlement impact.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {onNavigate && (
                  <>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:receipts')}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-bold text-[#310264] shadow-sm transition hover:bg-purple-50"
                    >
                      View Receipts &amp; Clearing <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:facilities')}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                    >
                      <Landmark className="h-3.5 w-3.5" /> Credit Lines
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate('sme:sa-remit')}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                    >
                      SA Remittances
                    </button>
                  </>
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

          {/* 1B. PAYMENT READINESS KPI STRIP */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>Total Outstanding Balance</span>
                <CreditCard className="h-4 w-4 text-[#F86805]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                {formatKes(metrics.totalOutstandingCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                Across {facilities.length} facility line{facilities.length === 1 ? '' : 's'}
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>Open Drawdowns Due</span>
                <CalendarClock className="h-4 w-4 text-[#5B06B8]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                {formatKes(metrics.openDrawdownsCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                {metrics.openDrawdownsCount} active tranche
                {metrics.openDrawdownsCount === 1 ? '' : 's'} &bull; earliest{' '}
                {metrics.earliestDueDate || 'none'}
              </div>
            </div>

            <div
              className={`rounded-2xl border p-4 shadow-sm ${
                metrics.pendingChequesCount > 0
                  ? 'border-amber-200 bg-amber-50/50'
                  : 'border-[#E6E0F0] bg-white'
              }`}
            >
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-amber-800">
                <span>Pending Cheque Clearing</span>
                <ShieldAlert className="h-4 w-4 text-amber-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-amber-700">
                {formatKes(metrics.pendingChequesCents)}
              </div>
              <div className="mt-1 text-[11px] text-amber-800/90">
                {metrics.pendingChequesCount} uncleared cheque
                {metrics.pendingChequesCount === 1 ? '' : 's'} (PF-06)
              </div>
            </div>

            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-800">
                <span>Cleared Repayments Total</span>
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-emerald-700">
                {formatKes(metrics.clearedCents)}
              </div>
              <div className="mt-1 text-[11px] text-emerald-800/90">
                {metrics.clearedCount} verified settlement receipt
                {metrics.clearedCount === 1 ? '' : 's'}
              </div>
            </div>
          </div>

          {/* 1C. TWO-COLUMN SETTLEMENT WORKBENCH */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Left Pane: Interactive Due Obligations Picker & Settlement Coordinates */}
            <div className="space-y-4 lg:col-span-6">
              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-3">
                <div>
                  <h2 className="font-display text-base font-extrabold text-[#310264]">
                    1. Pick Due Facility or Specific Drawdown
                  </h2>
                  <p className="text-xs text-[#5B4D72]">
                    Click a facility card to settle general principal, or click an open drawdown chip
                    to target and pre-fill that exact tranche.
                  </p>
                </div>

                {facilities.length === 0 ? (
                  <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-6 text-center text-xs text-[#5B4D72]">
                    No active credit facilities found for your SME account.
                  </div>
                ) : (
                  <div className="space-y-3">
                    {facilities.map((f) => {
                      const isFacSelected = f.id === facilityId;
                      const facDrawdowns = openDrawdowns.filter((d) => d.facility_id === f.id);
                      return (
                        <div
                          key={f.id}
                          tabIndex={0}
                          onKeyDown={e => {
                            if (e.target === e.currentTarget && ['Enter', ' '].includes(e.key)) {
                              e.preventDefault();
                              handlePickFacility(f);
                            }
                          }}
                          onClick={() => handlePickFacility(f)}
                          className={`cursor-pointer rounded-2xl border p-4 text-xs transition ${
                            isFacSelected
                              ? 'border-[#5B06B8] bg-[#F6F2FB]/60 ring-2 ring-[#5B06B8]/15'
                              : 'border-[#E6E0F0] bg-[#FAF8FC] hover:border-[#5B06B8]/40'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <span className="font-mono-num text-sm font-extrabold text-[#310264]">
                                {f.facility_no} {(f as any).account_no&&' · Loan account '+(f as any).account_no}
                              </span>{' '}
                              <span className="text-[#5B4D72]">
                                &bull; {productLabel(f.product_family)} ({f.structure})
                              </span>
                            </div>
                            <Badge>{f.status}</Badge>
                          </div>

                          <div className="mt-2 grid grid-cols-3 gap-2 text-[11px]">
                            <div>
                              Limit: <strong>{formatKes(f.approved_limit_cents)}</strong>
                            </div>
                            <div>
                              Outstanding:{' '}
                              <strong className="text-[#F86805]">
                                {formatKes(f.outstanding_principal_cents)}
                              </strong>
                            </div>
                            <div>
                              Due: <strong>{f.next_due_date || f.maturity_date || '—'}</strong>
                            </div>
                          </div>

                          {facDrawdowns.length > 0 && (
                            <div className="mt-3 border-t border-[#E6E0F0] pt-2.5">
                              <div className="mb-1.5 flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-[#5B4D72]">
                                <Layers className="h-3 w-3 text-[#5B06B8]" />
                                Open Drawdowns ({facDrawdowns.length}) — Click to Target
                              </div>
                              <div className="space-y-1.5">
                                {facDrawdowns.map((d) => {
                                  const isDrwSelected = d.id === drawdownId;
                                  return (
                                    <button
                                      key={d.id}
                                      type="button"
                                      onClick={(ev) => {
                                        ev.stopPropagation();
                                        handlePickDrawdown(f, d);
                                      }}
                                      className={`flex w-full flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-[11px] transition ${
                                        isDrwSelected
                                          ? 'border-[#310264] bg-[#310264] text-white'
                                          : 'border-[#E6E0F0] bg-white text-[#310264] hover:border-[#5B06B8]'
                                      }`}
                                    >
                                      <div>
                                        <span className="font-mono-num font-bold">
                                          {d.drawdown_no}
                                        </span>{' '}
                                        <span
                                          className={
                                            isDrwSelected ? 'text-purple-100' : 'text-[#5B4D72]'
                                          }
                                        >
                                          &bull; Due {d.effective_due_date}
                                          {d.controlling_constraint
                                            ? ` (${d.controlling_constraint})`
                                            : ''}
                                        </span>
                                      </div>
                                      <span className="font-bold tabular-nums">
                                        {formatKes(d.loan_due??d.outstanding_cents)}
                                      </span>
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Official Settlement Coordinates */}
              <div className="rounded-2xl border border-teal-200 bg-teal-50/50 p-4 text-xs">
                <div className="flex items-center gap-1.5 font-display text-sm font-extrabold text-[#0B5C5F]">
                  <Building2 className="h-4 w-4" />
                  Payment references
                </div>
                <div className="mt-2.5 space-y-1.5 text-[11px] text-[#0B5C5F]">
                  <p>For bank transfers, enter the reference, amount and value date from the employer’s inbound statement recorded in Main Payments.</p>
                  <p>For M-Pesa, use the phone number receiving the payment prompt.</p>
                  <div className="flex justify-between gap-2">
                    <span>Cheque Clearing (PF-06):</span>
                    <strong>Suspense 2200 (PENDING_CLEARING) until Finance clears</strong>
                  </div>
                </div>
              </div>
            </div>

            {/* Right Sticky Pane: Manual Repayment Capture & Live Impact Simulator */}
            <div className="lg:col-span-6">
              <div className="sticky top-4 space-y-4">
                <form
                  onSubmit={handleSubmitRepayment}
                  className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="font-display text-base font-extrabold text-[#310264]">
                        2. Manual SME Repayment Capture
                      </h2>
                      <p className="text-[11px] text-[#5B4D72]">
                        Submitted by <strong>{user.fullName}</strong> ({user.role})
                      </p>
                    </div>
                    <Badge tone={channel === 'CHEQUE' ? 'gold' : 'green'}>
                      {channel === 'CHEQUE' ? 'PF-06 Pending Clearing' : 'Instant Balance Update'}
                    </Badge>
                  </div>

                  {/* Facility & Optional Drawdown Dropdowns */}
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-xs font-bold text-[#310264]">
                        Target Facility
                      </label>
                      <select
                        value={facilityId}
                        onChange={(e) => {
                          handlePickFacility(facilityMap.get(e.target.value));
                        }}
                        className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-xs font-semibold text-[#310264] focus:border-[#5B06B8] focus:bg-white focus:outline-none"
                      >
                        {facilities.map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.facility_no} ({productLabel(f.product_family)})
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="mb-1 block text-xs font-bold text-[#310264]">
                        Target Drawdown
                      </label>
                      <select
                        value={drawdownId}
                        onChange={(e) => {
                          const id = e.target.value;
                          setDrawdownId(id);
                          const drw = drawdownMap.get(id);
                          setAmountKes(drw ? Number(drw.loan_due??drw.outstanding_cents??0) / 100 : unallocatedPrincipalCents / 100);
                        }}
                        className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-xs font-semibold text-[#310264] focus:border-[#5B06B8] focus:bg-white focus:outline-none"
                      >
                        <option value="">{unallocatedPrincipalCents > 0 ? 'General Facility Balance — ' + formatKes(unallocatedPrincipalCents) : 'Select an outstanding drawdown'}</option>
                        {selectedFacilityOpenDrawdowns.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.drawdown_no} — {formatKes(d.loan_due??d.outstanding_cents)} (Due{' '}
                            {d.effective_due_date})
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {/* 3-Channel Tile Selector */}
                  <div>
                    <div className="mb-1.5 text-xs font-bold text-[#310264]">Payment Channel</div>
                    <div className="grid grid-cols-3 gap-2">
                      {(
                        [
                          ['BANK_TRANSFER', 'Bank Transfer', 'Instant Clear', Building2],
                          ['MPESA', 'M-Pesa STK Push', 'Phone PIN Prompt', Smartphone],
                          ['CHEQUE', 'Cheque', 'PF-06 Pending', Banknote],
                        ] as [PayChannel, string, string, React.FC<{ className?: string }>][]
                      ).map(([key, title, sub, Icon]) => {
                        const active = channel === key;
                        return (
                          <button
                            key={key}
                            type="button"
                            onClick={() => handleChannelSelect(key)}
                            className={`rounded-xl border p-2.5 text-left transition ${
                              active
                                ? key === 'CHEQUE'
                                  ? 'border-amber-500 bg-amber-50 ring-2 ring-amber-400/20'
                                  : 'border-[#310264] bg-[#F6F2FB] ring-2 ring-[#5B06B8]/15'
                                : 'border-[#E6E0F0] bg-white hover:bg-[#FAF8FC]'
                            }`}
                          >
                            <div className="flex items-center gap-1.5 text-xs font-bold text-[#310264]">
                              <Icon className="h-3.5 w-3.5" /> {title}
                            </div>
                            <div className="mt-0.5 text-[10px] text-[#5B4D72]">{sub}</div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Amount & Quick-Fill Chips */}
                  <div>
                    <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                      <label className="text-xs font-bold text-[#310264]">
                        Payment Amount (KES)
                      </label>
                      <div className="flex flex-wrap gap-1">
                        {selectedDrawdown && Number(selectedDrawdown.loan_due??selectedDrawdown.outstanding_cents??0) > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setAmountKes(
                                Number(selectedDrawdown.loan_due??selectedDrawdown.outstanding_cents??0) / 100
                              )
                            }
                            className="rounded bg-[#310264] px-2 py-0.5 text-[10px] font-bold text-white"
                          >
                            Full Drawdown
                          </button>
                        )}
                        {!selectedDrawdown && unallocatedPrincipalCents > 0 && (
                            <>
                              <button
                                type="button"
                                onClick={() =>
                                  setAmountKes(
                                    unallocatedPrincipalCents / 100
                                  )
                                }
                                className="rounded bg-[#F6F2FB] px-2 py-0.5 text-[10px] font-bold text-[#310264] hover:bg-[#EDE4F8]"
                              >
                                Full General Balance
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  setAmountKes(
                                    Math.round(unallocatedPrincipalCents / 2) / 100
                                  )
                                }
                                className="rounded bg-[#F6F2FB] px-2 py-0.5 text-[10px] font-bold text-[#310264] hover:bg-[#EDE4F8]"
                              >
                                50% Balance
                              </button>
                            </>
                          )}
                        <button
                          type="button"
                          disabled={targetBalanceCents < 25000000}
                          onClick={() => setAmountKes(250000)}
                          className="rounded bg-[#FAF8FC] border border-[#E6E0F0] px-2 py-0.5 text-[10px] font-semibold text-[#5B4D72]"
                        >
                          KES 250k
                        </button>
                      </div>
                    </div>
                    <input
                      type="number"
                      min={0.01}
                      max={targetBalanceCents / 100}
                      step={0.01}
                      required
                      value={amountKes || ''}
                      onChange={(e) => setAmountKes(Number(e.target.value))}
                      className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-xs font-bold tabular-nums text-[#310264] focus:border-[#5B06B8] focus:bg-white focus:outline-none"
                    />
                  </div>

                  {/* External Reference / M-Pesa Phone & Value Date */}
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {channel === 'MPESA' ? (
                      <div>
                        <label className="mb-1 block text-xs font-bold text-[#310264]">
                          M-Pesa Phone Number (STK Push)
                        </label>
                        <input
                          type="tel"
                          required
                          value={mpesaPhone}
                          onChange={(e) => setMpesaPhone(e.target.value)}
                          placeholder="0712345678 or +254712345678"
                          className="w-full rounded-xl border border-emerald-300 bg-emerald-50/40 px-3 py-2 font-mono text-xs font-semibold text-[#065f46] focus:border-[#047857] focus:bg-white focus:outline-none"
                        />
                      </div>
                    ) : (
                      <div>
                        <label className="mb-1 block text-xs font-bold text-[#310264]">
                          External Payment Reference
                        </label>
                        <input
                          type="text"
                          required
                          value={externalRef}
                          onChange={(e) => setExternalRef(e.target.value)}
                          placeholder="Bank / Cheque Ref"
                          className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-xs font-semibold text-[#310264] focus:border-[#5B06B8] focus:bg-white focus:outline-none"
                        />
                      </div>
                    )}
                    <div>
                      <label className="mb-1 block text-xs font-bold text-[#310264]">
                        Value Date
                      </label>
                      <input
                        type="date"
                        disabled={channel === 'MPESA'}
                        required={channel !== 'MPESA'}
                        value={channel === 'MPESA' ? todayIsoDate() : valueDate}
                        onChange={(e) => setValueDate(e.target.value)}
                        className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-xs font-semibold text-[#310264] focus:border-[#5B06B8] focus:bg-white focus:outline-none"
                      />
                    </div>
                  </div>

                  {/* Proof / Remittance Notes */}
                  <div>
                    <label className="mb-1 block text-xs font-bold text-[#310264]">
                      Proof / Remittance Notes
                    </label>
                    <input
                      type="text"
                      disabled={channel === 'MPESA'}
                      value={channel === 'MPESA' ? '' : proofNotes}
                      onChange={(e) => setProofNotes(e.target.value)}
                      placeholder="Narration, payer bank, or cheque serial..."
                      className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-xs text-[#310264] focus:border-[#5B06B8] focus:bg-white focus:outline-none"
                    />
                  </div>

                  {/* Live Post-Payment Impact Preview */}
                  {impactPreview.isCheque ? (
                    <div className="rounded-xl border border-amber-300 bg-amber-50/70 p-3 text-[11px] text-amber-900">
                      <div className="flex items-center gap-1.5 font-bold">
                        <AlertTriangle className="h-4 w-4 text-amber-700 shrink-0" />
                        PF-06 Cheque Clearing Control
                      </div>
                      <p className="mt-1">
                        Facility principal stays at{' '}
                        <strong>{formatKes(impactPreview.currentFacCents)}</strong> while this
                        cheque sits in GL 1030/2200 Suspense (<code>PENDING_CLEARING</code>) until
                        Finance clears it.
                      </p>
                    </div>
                  ) : (
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-3 text-[11px] text-emerald-900 space-y-1">
                      <div className="flex items-center gap-1.5 font-bold">
                        <CheckCircle2 className="h-4 w-4 text-emerald-700 shrink-0" />
                        Live Instant Settlement Impact
                      </div>
                      <div className="flex justify-between">
                        <span>
                          Facility ({selectedFacility?.facility_no || '—'}) Projected Balance:
                        </span>
                        <span className="font-bold tabular-nums">
                          {formatKes(impactPreview.currentFacCents)} &rarr;{' '}
                          {formatKes(impactPreview.projectedFacCents)}
                        </span>
                      </div>
                      {selectedDrawdown && (
                        <div className="flex justify-between">
                          <span>Drawdown ({selectedDrawdown.drawdown_no}) Projected Balance:</span>
                          <span className="font-bold tabular-nums">
                            {formatKes(impactPreview.currentDrwCents)} &rarr;{' '}
                            {formatKes(impactPreview.projectedDrwCents)}
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={submittingPay || !facilityId || !canPay || targetBalanceCents <= 0}
                    title={canPay ? undefined : 'Payment requires payment access outside preview.'}
                    className={`inline-flex w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-xs font-bold text-white shadow-sm transition disabled:opacity-50 ${
                      channel === 'MPESA'
                        ? 'bg-[#047857] hover:bg-[#065f46]'
                        : 'bg-[#310264] hover:bg-[#45078A]'
                    }`}
                  >
                    <Send className="h-3.5 w-3.5" />
                    {channel === 'MPESA'
                      ? submittingPay
                        ? 'Sending M-Pesa STK Push...'
                        : 'Push M-Pesa STK Prompt'
                      : submittingPay
                      ? 'Recording Payment & Proof...'
                      : 'Submit Payment & Proof'}
                  </button>

                  {lastReceipt && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900">
                      <div>
                        Recorded <strong>{lastReceipt.receipt_no}</strong> (
                        {formatKes(lastReceipt.amount_cents)}) &bull;{' '}
                        <Badge>{lastReceipt.clearing_status}</Badge>
                      </div>
                      {onNavigate && (
                        <button
                          type="button"
                          onClick={() => {
                            setReceiptSearch(lastReceipt.receipt_no);
                            setChannelFilter('ALL');
                            setClearingFilter('ALL');
                            setSelectedReceiptId(lastReceipt.id);
                            onNavigate('sme:receipts');
                          }}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-700 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-800"
                        >
                          Open Receipt Voucher <ArrowRight className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  )}
                </form>
              </div>
            </div>
          </div>
        </>
      ) : (
        <>
          {/* 2A. RECEIPTS HERO BANNER */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#0B5C5F] via-[#0F766E] to-[#115E59] p-6 text-white shadow-lg">
            <div className="pointer-events-none absolute -right-10 -top-12 h-48 w-48 rounded-full bg-white/10 blur-2xl" />
            <div className="pointer-events-none absolute -bottom-14 left-1/4 h-40 w-40 rounded-full bg-emerald-300/15 blur-2xl" />
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2">
                <div className="inline-flex items-center gap-2 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-teal-100">
                  <Receipt className="h-3.5 w-3.5 text-emerald-300" />
                  Payment Receipts &amp; PF-06 Cheque Clearing Registry
                </div>
                <h1 className="font-display text-2xl font-extrabold tracking-tight">
                  Payment Receipts &amp; Clearing Ledger — {sme?.legal_name || 'SME Employer'}
                </h1>
                <p className="max-w-2xl text-xs text-teal-50/90">
                  Audit every repayment receipt, monitor Finance cheque clearing milestones, filter
                  by channel or clearing status, and print official MKASH vouchers.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate('sme:repayments')}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-bold text-[#0B5C5F] shadow-sm transition hover:bg-teal-50"
                  >
                    + Make a Repayment
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleExportReceiptsCsv}
                  disabled={filteredReceipts.length === 0}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20 disabled:opacity-50"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" /> Export Receipts CSV
                </button>
                <button
                  type="button"
                  onClick={() => window.print()}
                  disabled={!selectedReceipt}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20 disabled:opacity-50"
                >
                  <Printer className="h-3.5 w-3.5" /> Print Selected Voucher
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

          {/* 2B. RECEIPTS & CLEARING KPI STRIP */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-800">
                <span>Cleared Receipts</span>
                <FileCheck2 className="h-4 w-4 text-emerald-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-emerald-700">
                {formatKes(metrics.clearedCents)}
              </div>
              <div className="mt-1 text-[11px] text-emerald-800/90">
                {metrics.clearedCount} cleared settlement{metrics.clearedCount === 1 ? '' : 's'}
              </div>
            </div>

            <button
              type="button"
              onClick={() =>
                setClearingFilter((prev) =>
                  prev === 'PENDING_CLEARING' ? 'ALL' : 'PENDING_CLEARING'
                )
              }
              className={`rounded-2xl border p-4 text-left shadow-sm transition ${
                metrics.pendingChequesCount > 0
                  ? 'border-amber-200 bg-amber-50/50 hover:border-amber-300'
                  : 'border-[#E6E0F0] bg-white hover:border-[#0B5C5F]/40'
              } ${clearingFilter === 'PENDING_CLEARING' ? 'ring-2 ring-amber-400/30' : ''}`}
            >
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-amber-800">
                <span>Pending Cheque Clearing</span>
                <ShieldAlert className="h-4 w-4 text-amber-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-amber-700">
                {formatKes(metrics.pendingChequesCents)}
              </div>
              <div className="mt-1 text-[11px] text-amber-800/90">
                {metrics.pendingChequesCount} uncleared cheque
                {metrics.pendingChequesCount === 1 ? '' : 's'} &bull; click to filter
              </div>
            </button>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>Returned / Bounced</span>
                <AlertTriangle className="h-4 w-4 text-rose-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                {formatKes(metrics.returnedCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                {metrics.returnedCount} returned item{metrics.returnedCount === 1 ? '' : 's'}
              </div>
            </div>

            <div className="rounded-2xl border border-teal-200 bg-teal-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-teal-800">
                <span>Channel Mix</span>
                <Wallet className="h-4 w-4 text-[#0B5C5F]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#0B5C5F]">
                {receipts.length}{' '}
                <span className="text-xs font-semibold">total receipts</span>
              </div>
              <div className="mt-1 text-[11px] text-teal-800/90">
                {metrics.bankCount} Bank &bull; {metrics.mpesaCount} M-Pesa &bull;{' '}
                {metrics.chequeCount} Cheque
              </div>
            </div>
          </div>

          {/* 2C. SPLIT-PANE RECEIPTS LEDGER & OFFICIAL VOUCHER */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Left Pane: Searchable & Filterable Receipts Ledger */}
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm lg:col-span-7">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-base font-extrabold text-[#310264]">
                    Payment Receipts Ledger
                  </h2>
                  <p className="text-xs text-[#5B4D72]">
                    Click any row to open its Official Payment Receipt Voucher and clearing
                    timeline.
                  </p>
                </div>
                <span className="rounded-full bg-teal-50 px-3 py-1 text-xs font-bold text-[#0B5C5F]">
                  {filteredReceipts.length} of {receipts.length}
                </span>
              </div>

              <div className="mt-4 space-y-3">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
                  <input
                    type="text"
                    value={receiptSearch}
                    onChange={(e) => setReceiptSearch(e.target.value)}
                    placeholder="Search receipt no, external ref, facility no or proof notes..."
                    className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] py-2 pl-9 pr-3 text-xs text-[#310264] placeholder:text-[#5B4D72]/70 focus:border-[#0B5C5F] focus:bg-white focus:outline-none"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        ['ALL', 'All Statuses'],
                        ['CLEARED', 'Cleared'],
                        ['PENDING_CLEARING', 'Pending Clearing'],
                        ['RETURNED', 'Returned'],
                      ] as [ClearingFilter, string][]
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setClearingFilter(key)}
                        className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                          clearingFilter === key
                            ? 'bg-[#0B5C5F] text-white'
                            : 'border border-[#E6E0F0] bg-[#FAF8FC] text-[#5B4D72] hover:bg-teal-50'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        ['ALL', 'All Channels'],
                        ['BANK_TRANSFER', 'Bank'],
                        ['MPESA', 'M-Pesa'],
                        ['CHEQUE', 'Cheque'],
                      ] as [ChannelFilter, string][]
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setChannelFilter(key)}
                        className={`rounded-lg px-2 py-1 text-xs font-semibold transition ${
                          channelFilter === key
                            ? 'bg-[#310264] text-white'
                            : 'border border-[#E6E0F0] bg-white text-[#5B4D72] hover:bg-[#F6F2FB]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#E6E0F0] text-[10px] font-bold uppercase tracking-wider text-[#5B4D72]">
                      <th className="py-2.5 pr-3">Receipt / Date</th>
                      <th className="py-2.5 pr-3">Target Facility</th>
                      <th className="py-2.5 pr-3">Channel &amp; Ref</th>
                      <th className="py-2.5 pr-3 text-right">Amount</th>
                      <th className="py-2.5">Clearing</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredReceipts.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-10 text-center text-xs text-[#5B4D72]">
                          No payment receipts match your filters.
                        </td>
                      </tr>
                    ) : (
                      filteredReceipts.map((r) => {
                        const fac = facilityMap.get(r.facility_id);
                        const drw = r.drawdown_id ? drawdownMap.get(r.drawdown_id) : null;
                        const isSelected = r.id === selectedReceiptId;
                        return (
                          <tr
                            key={r.id}
                            tabIndex={0}
                            onKeyDown={e => {
                              if (['Enter', ' '].includes(e.key)) {
                                e.preventDefault();
                                setSelectedReceiptId(r.id);
                              }
                            }}
                            onClick={() => setSelectedReceiptId(r.id)}
                            className={`cursor-pointer border-b border-[#E6E0F0]/70 transition ${
                              isSelected
                                ? 'bg-teal-50/50 ring-1 ring-inset ring-[#0B5C5F]/30'
                                : 'hover:bg-[#FAF8FC]'
                            }`}
                          >
                            <td className="py-2.5 pr-3">
                              <div className="font-mono-num font-bold text-[#310264]">
                                {r.receipt_no}
                              </div>
                              <div className="text-[10px] text-[#5B4D72]">{r.value_date}</div>
                            </td>
                            <td className="py-2.5 pr-3">
                              <div className="font-semibold text-[#310264]">
                                {fac?.facility_no || r.facility_id}
                              </div>
                              {drw && (
                                <div className="text-[10px] text-[#5B4D72]">{drw.drawdown_no}</div>
                              )}
                            </td>
                            <td className="py-2.5 pr-3">
                              <div className="font-medium text-[#310264]">
                                {channelLabel(r.channel)}
                              </div>
                              <div className="font-mono-num text-[10px] text-[#5B4D72]">
                                {r.external_ref}
                              </div>
                            </td>
                            <td className="py-2.5 pr-3 text-right font-bold tabular-nums text-[#310264]">
                              {formatKes(r.amount_cents)}
                            </td>
                            <td className="py-2.5">
                              <Badge>{r.clearing_status}</Badge>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Right Sticky Pane: Official Payment Receipt Voucher Dossier */}
            <div className="lg:col-span-5">
              <div className="sticky top-4 rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm">
                {!selectedReceipt ? (
                  <div className="py-12 text-center text-xs text-[#5B4D72]">
                    Select a receipt from the ledger to inspect and print its official voucher.
                  </div>
                ) : (
                  (() => {
                    const fac = facilityMap.get(selectedReceipt.facility_id);
                    const drw = selectedReceipt.drawdown_id
                      ? drawdownMap.get(selectedReceipt.drawdown_id)
                      : null;
                    const clearing = selectedReceipt.clearing_status;
                    return (
                      <div className="print-document space-y-4">
                        {/* Voucher Header */}
                        <div className="border-b border-[#E6E0F0] pb-3">
                          <div className="text-[10px] font-bold uppercase tracking-wider text-[#0B5C5F]">
                            MKASH &bull; Official Payment Receipt Voucher
                          </div>
                          <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
                            <h3 className="font-mono-num text-lg font-extrabold text-[#310264]">
                              {selectedReceipt.receipt_no}
                            </h3>
                            <Badge>{clearing}</Badge>
                          </div>
                          <div className="mt-1 text-[11px] text-[#5B4D72]">
                            Obligor: <strong>{selectedReceipt.obligor_name || sme?.legal_name}</strong>{' '}
                            {sme?.kra_pin ? `• KRA: ${sme.kra_pin}` : ''}
                          </div>
                        </div>

                        {/* Monetary Highlight */}
                        <div className="grid grid-cols-2 gap-3">
                          <div className="rounded-xl bg-[#FAF8FC] p-3">
                            <div className="text-[10px] font-semibold uppercase text-[#5B4D72]">
                              Amount Received
                            </div>
                            <div className="mt-1 font-display text-lg font-extrabold tabular-nums text-[#310264]">
                              {formatKes(selectedReceipt.amount_cents)}
                            </div>
                          </div>
                          <div className="rounded-xl bg-emerald-50/70 p-3">
                            <div className="text-[10px] font-semibold uppercase text-emerald-800">
                              Allocated Principal
                            </div>
                            <div className="mt-1 font-display text-lg font-extrabold tabular-nums text-emerald-700">
                              {formatKes(selectedReceipt.allocated_cents)}
                            </div>
                          </div>
                        </div>

                        {/* Metadata Rows */}
                        <div className="space-y-2 text-[11px]">
                          <div className="flex justify-between">
                            <span className="text-[#5B4D72]">Channel</span>
                            <span className="font-semibold text-[#310264]">
                              {channelLabel(selectedReceipt.channel)}
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-[#5B4D72]">External Ref</span>
                            <span className="font-mono-num font-semibold text-[#310264]">
                              {selectedReceipt.external_ref}
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-[#5B4D72]">Value Date</span>
                            <span className="font-semibold tabular-nums text-[#310264]">
                              {selectedReceipt.value_date}
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-[#5B4D72]">Target Facility</span>
                            <span className="font-semibold text-[#310264]">
                              {fac
                                ? `${fac.facility_no} (${productLabel(fac.product_family)})`
                                : selectedReceipt.facility_id}
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-[#5B4D72]">Target Drawdown</span>
                            <span className="font-semibold text-[#310264]">
                              {drw ? drw.drawdown_no : 'General Facility Principal'}
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-[#5B4D72]">Recorded / Cleared By</span>
                            <span className="font-semibold text-[#310264]">
                              {selectedReceipt.recorded_by} /{' '}
                              {selectedReceipt.cleared_by || (clearing === 'PENDING_CLEARING' ? 'Pending Finance' : '—')}
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-[#5B4D72]">Created</span>
                            <span className="tabular-nums text-[#310264]">
                              {formatDateShort(selectedReceipt.created_at)}
                            </span>
                          </div>
                          <div><strong>Obligor ID</strong> {selectedReceipt.obligor_id}</div>
                          {selectedReceipt.invoice_no && <div><strong>Invoice</strong> {selectedReceipt.invoice_no}</div>}
                          <div><strong>Matched statement</strong> {selectedReceipt.statement_ref || 'No linked statement'}</div>
                          {selectedReceipt.reconciliation_status && <div><strong>Reconciliation</strong> {selectedReceipt.reconciliation_status}</div>}
                          <div><strong>Posting journal</strong> {selectedReceipt.journal_no || 'No linked journal'}</div>
                          {selectedReceipt.clearing_journal_no && <div><strong>Clearing journal</strong> {selectedReceipt.clearing_journal_no}</div>}
                          {selectedReceipt.proof_notes && (
                            <div className="rounded-lg bg-[#FAF8FC] p-2.5 text-[#5B4D72]">
                              <strong className="text-[#310264]">Proof Notes:</strong>{' '}
                              {selectedReceipt.proof_notes}
                            </div>
                          )}
                        </div>

                        {/* 3-Step PF-06 Clearing Timeline */}
                        <div className="border-t border-[#E6E0F0] pt-3">
                          <div className="mb-2 text-[10px] font-bold uppercase tracking-wider text-[#5B4D72]">
                            PF-06 Clearing Lifecycle
                          </div>
                          <div className="flex items-center gap-1.5 text-[10px] font-semibold">
                            <div className="flex-1">
                              <div className="h-1.5 rounded-full bg-[#0B5C5F]" />
                              <div className="mt-1 text-[#0B5C5F]">1. Recorded</div>
                            </div>
                            <div className="flex-1">
                              <div
                                className={`h-1.5 rounded-full ${
                                  clearing === 'CLEARED'
                                    ? 'bg-[#0B5C5F]'
                                    : clearing === 'PENDING_CLEARING'
                                    ? 'bg-amber-500'
                                    : 'bg-rose-500'
                                }`}
                              />
                              <div
                                className={`mt-1 ${
                                  clearing === 'CLEARED'
                                    ? 'text-[#0B5C5F]'
                                    : clearing === 'PENDING_CLEARING'
                                    ? 'text-amber-700'
                                    : 'text-rose-700'
                                }`}
                              >
                                2. {clearing === 'RETURNED' ? 'Returned' : 'Finance Clear'}
                              </div>
                            </div>
                            <div className="flex-1">
                              <div
                                className={`h-1.5 rounded-full ${
                                  clearing === 'CLEARED' ? 'bg-[#0B5C5F]' : 'bg-[#E6E0F0]'
                                }`}
                              />
                              <div
                                className={`mt-1 ${
                                  clearing === 'CLEARED' ? 'text-[#0B5C5F]' : 'text-[#5B4D72]/70'
                                }`}
                              >
                                3. Allocated
                              </div>
                            </div>
                          </div>
                        </div>

                        <div className="flex flex-wrap gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => window.print()}
                            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#0B5C5F] px-3 py-2 text-xs font-bold text-white hover:bg-[#0F766E]"
                          >
                            <Printer className="h-3.5 w-3.5" /> Print Official Voucher
                          </button>
                          {onNavigate && (
                            <button
                              type="button"
                              onClick={() => {
                                const target = facilityMap.get(selectedReceipt.facility_id);
                                if (target) handlePickFacility(target);
                                onNavigate('sme:repayments');
                              }}
                              className="inline-flex items-center justify-center gap-1 rounded-xl border border-[#E6E0F0] bg-white px-3 py-2 text-xs font-semibold text-[#310264] hover:bg-[#FAF8FC]"
                            >
                              Record Another Payment <ArrowRight className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })()
                )}
              </div>
            </div>
          </div>
        </>
      )}

      <MpesaStkPushModal
        session={stkSession}
        onClose={() => setStkSession(null)}
        onCompleted={(completed) => {
          if (completed.settlement_summary?.receipt) {
            setLastReceipt(completed.settlement_summary.receipt);
            setSelectedReceiptId(completed.settlement_summary.receipt.id);
          }
          onNotify(
            `M-Pesa STK repayment confirmed (${completed.mpesa_receipt_no}) — facility balance updated.`
          );
          setDrawdownId('');
          setAmountKes(0);
          setProofNotes('');
          onReload();
        }}
      />
    </div>
  );
};
