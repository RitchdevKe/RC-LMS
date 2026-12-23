import { NumberField } from '../../components/common/NumberField';
import React, { useMemo, useState } from 'react';
import { useInitiatorMayApprove } from '../../hooks/useApprovalControls';
import {
  Award,
  Calculator,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Edit3,
  MessageCircle,
  Play,
  Plus,
  RefreshCw,
  Search,
  Share2,
  ShieldCheck,
  UserPlus,
  X,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';

export interface AffiliatesPayload {
  affiliates: any[];
  referrals: any[];
  commissions: any[];
  changeRequests?: Array<{
    id: string;
    affiliate_id: string;
    affiliate_name: string;
    summary_json: string;
    status: string;
    requested_by: string;
    requested_by_name: string;
    requested_at: string;
  }>;
  smes?: Array<{
    id: string;
    trading_name: string;
    legal_name?: string;
    activation_date?: string | null;
    referred_by_affiliate_id?: string | null;
  }>;
  summary?: {
    activePartnersCount: number;
    totalPartnersCount: number;
    independentPartnersCount?: number;
    bdStaffPartnersCount?: number;
    totalEligiblePortfolioCents: number;
    pendingAttributionsCount: number;
    approvedAttributionsCount: number;
    disputedAttributionsCount: number;
    activeYear1ReferralsCount?: number;
    expiredYear1ReferralsCount?: number;
    accruedPayableCents: number;
    paidOutCents: number;
    payrollCommissionCents?: number;
    salaryAdvanceCommissionCents?: number;
    heldCommissionsCents?: number;
    monthlyRetainersCents: number;
  };
}

interface AffiliatesModuleProps {
  activeNav?: string;
  currentUser?: AuthUser;
  affData: AffiliatesPayload;
  onReload: () => void;
  onNavigate?: (navId: string) => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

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

function normalizeWaPhone(phone: string): string {
  const digits = (phone || '').replace(/\D/g, '');
  if (digits.startsWith('0') && digits.length === 10) return `254${digits.slice(1)}`;
  return digits;
}

export const AffiliatesModule: React.FC<AffiliatesModuleProps> = ({
  activeNav,
  currentUser,
  affData,
  onReload,
  onNotify,
  onError,
}) => {
  const caps = currentUser?.access?.capabilities;
  const canAdd = caps ? caps.canAdd : true;
  const canEdit = caps ? caps.canEdit : true;
  const canApprove = caps ? caps.canApprove : true;
  const canPay = caps ? caps.canPay : true;
  const rawSub = activeNav?.startsWith('affiliates:') ? activeNav.split(':')[1] : 'partners';
  const sub: 'partners' | 'referrals' | 'commissions' =
    rawSub === 'referrals' || rawSub === 'commissions' ? rawSub : 'partners';

  const [search, setSearch] = useState('');
  const [catFilter, setCatFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [selectedAffId, setSelectedAffId] = useState('');
  const [simVolumeKes, setSimVolumeKes] = useState<number>(5000000);

  // Referral & Commission filters
  const [refStatusFilter, setRefStatusFilter] = useState('ALL');
  const [refSearch, setRefSearch] = useState('');
  const [comProdFilter, setComProdFilter] = useState('ALL');
  const [comStatusFilter, setComStatusFilter] = useState('ALL');
  const [comSearch, setComSearch] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  // Inline rate editor per selected partner
  const [rateDraft, setRateDraft] = useState<{ partnerId: string; bps: number } | null>(null);

  // Modals
  const [partnerModalOpen, setPartnerModalOpen] = useState(false);
  const [editingPartner, setEditingPartner] = useState<any | null>(null);
  const [partnerForm, setPartnerForm] = useState({
    fullName: '',
    category: 'INDEPENDENT_AFFILIATE' as 'INDEPENDENT_AFFILIATE' | 'BD_STAFF',
    phone: '+2547',
    email: '',
    commissionRateBps: 75,
    retainerMonthlyKes: 0,
    payoutChannel: 'MPESA',
    payoutAccount: '',
    status: 'ACTIVE' as 'ACTIVE' | 'PAUSED' | 'TERMINATED',
  });

  const [newRefOpen, setNewRefOpen] = useState(false);
  const [refForm, setRefForm] = useState({
    affiliateId: affData.affiliates[0]?.id || '',
    businessName: '',
    contactPerson: '',
    contactPhone: '+2547',
  });

  const [reviewRefModal, setReviewRefModal] = useState<any | null>(null);
  const partnerSelfOk = useInitiatorMayApprove('PARTNER_PAYOUT_CHANGE');
  const [reviewRefForm, setReviewRefForm] = useState({
    smeId: '',
    attributionStatus: 'APPROVED' as 'APPROVED' | 'DISPUTED' | 'REJECTED',
    activationDate: new Date().toISOString().slice(0, 10),
  });

  const affiliates = affData.affiliates || [];
  const referrals = affData.referrals || [];
  const commissions = affData.commissions || [];
  const smes = affData.smes || [];
  const summary = affData.summary;

  const filteredPartners = useMemo(() => {
    const q = search.trim().toLowerCase();
    return affiliates
      .filter((a) => {
        if (catFilter !== 'ALL' && a.category !== catFilter) return false;
        if (statusFilter !== 'ALL' && a.status !== statusFilter) return false;
        if (q && !`${a.affiliate_code} ${a.full_name} ${a.email} ${a.phone}`.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => Number(b.totalEarnedCents || 0) - Number(a.totalEarnedCents || 0));
  }, [affiliates, search, catFilter, statusFilter]);

  const selectedPartner = useMemo(() => {
    return filteredPartners.find((a) => a.id === selectedAffId) || filteredPartners[0] || null;
  }, [filteredPartners, selectedAffId]);

  const setRateDraftBps = (bps: number | null) => setRateDraft(bps !== null && selectedPartner ? { partnerId: selectedPartner.id, bps } : null);
  const activeRateBps = rateDraft && rateDraft.partnerId === selectedPartner?.id ? rateDraft.bps : Number(selectedPartner?.commission_rate_bps ?? 100);
  const simEstimateCents = Math.round((simVolumeKes * activeRateBps) / 100);

  const filteredReferrals = useMemo(() => {
    const q = refSearch.trim().toLowerCase();
    return referrals.filter((r) => {
      if (refStatusFilter !== 'ALL' && r.attribution_status !== refStatusFilter) return false;
      if (
        q &&
        !`${r.id} ${r.sme_id || ''} ${r.business_name} ${r.affiliate_name || ''} ${r.affiliate_code || ''} ${r.contact_person || ''} ${r.sme_name || ''}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [referrals, refStatusFilter, refSearch]);

  const filteredCommissions = useMemo(() => {
    const q = comSearch.trim().toLowerCase();
    return commissions.filter((c) => {
      if (comProdFilter !== 'ALL' && c.product_family !== comProdFilter) return false;
      if (comStatusFilter !== 'ALL' && c.status !== comStatusFilter) return false;
      if (
        q &&
        !`${c.affiliate_name || ''} ${c.affiliate_code || ''} ${c.business_name || ''} ${c.disbursement_date || ''} ${c.source_ref || ''} ${c.referral_id || ''} ${c.payout_ref || ''}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [commissions, comProdFilter, comStatusFilter, comSearch]);

  const metrics = useMemo(() => {
    const indCount = summary?.independentPartnersCount ?? affiliates.filter((a) => a.category === 'INDEPENDENT_AFFILIATE').length;
    const bdCount = summary?.bdStaffPartnersCount ?? affiliates.filter((a) => a.category === 'BD_STAFF').length;
    const activeYr1 = summary?.activeYear1ReferralsCount ?? referrals.filter((r) => r.attribution_status === 'APPROVED' && r.year1_eligible).length;
    const expiredYr1 = summary?.expiredYear1ReferralsCount ?? referrals.filter((r) => r.attribution_status === 'APPROVED' && r.year1_days_remaining === 0).length;
    const payrollCommCents =
      summary?.payrollCommissionCents ??
      commissions.filter((c) => c.product_family === 'PAYROLL_FINANCING').reduce((s, c) => s + Number(c.commission_amount_cents || 0), 0);
    const saCommCents =
      summary?.salaryAdvanceCommissionCents ??
      commissions.filter((c) => c.product_family === 'SALARY_ADVANCE').reduce((s, c) => s + Number(c.commission_amount_cents || 0), 0);
    return {
      indCount,
      bdCount,
      activeYr1,
      expiredYr1,
      payrollCommCents,
      saCommCents,
      lifetimePartnerEarningsCents: (summary?.accruedPayableCents || 0) + (summary?.paidOutCents || 0),
    };
  }, [summary, affiliates, referrals, commissions]);

  const runAction = async (id: string, fn: () => Promise<void>) => {
    setBusyId(id);
    try {
      await fn();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Operation failed');
    } finally {
      setBusyId(null);
    }
  };

  const openOnboardPartner = () => {
    setEditingPartner(null);
    setPartnerForm({
      fullName: '',
      category: 'INDEPENDENT_AFFILIATE',
      phone: '+2547',
      email: '',
      commissionRateBps: 75,
      retainerMonthlyKes: 0,
      payoutChannel: 'MPESA',
      payoutAccount: '',
      status: 'ACTIVE',
    });
    setPartnerModalOpen(true);
  };

  const openEditPartner = (p: any) => {
    setEditingPartner(p);
    setPartnerForm({
      fullName: p.full_name || '',
      category: p.category || 'INDEPENDENT_AFFILIATE',
      phone: p.phone || '',
      email: p.email || '',
      commissionRateBps: Number(p.commission_rate_bps ?? 100),
      retainerMonthlyKes: Number(p.retainer_monthly_cents || 0) / 100,
      payoutChannel: p.payout_channel || 'MPESA',
      payoutAccount: p.payout_account || '',
      status: p.status || 'ACTIVE',
    });
    setPartnerModalOpen(true);
  };

  const handleSavePartner = async (e: React.FormEvent) => {
    e.preventDefault();
    await runAction('save-partner', async () => {
      if (editingPartner) {
        const res = await apiFetch<{ pendingApproval?: boolean }>(`/affiliate/partners/${editingPartner.id}`, {
          method: 'PATCH',
          body: JSON.stringify(partnerForm),
        });
        if (res.pendingApproval) onNotify(`Saved ${partnerForm.fullName}. The payout or retainer change was sent to a different approver and applies once approved.`);
        else onNotify(`Updated partner ${partnerForm.fullName} (${(partnerForm.commissionRateBps / 100).toFixed(2)}% Year-1 rate).`);
      } else {
        const res = await apiFetch<{ affiliate: any }>('/affiliate/partners', {
          method: 'POST',
          body: JSON.stringify(partnerForm),
        });
        if (res.affiliate?.id) setSelectedAffId(res.affiliate.id);
        setSearch('');
        setCatFilter('ALL');
        setStatusFilter('ALL');
        onNotify(`Onboarded affiliate partner ${res.affiliate.full_name} (${res.affiliate.affiliate_code}).`);
      }
      setPartnerModalOpen(false);
      setRateDraftBps(null);
      onReload();
    });
  };

  const decidePartnerChange = async (requestId: string, decision: 'APPROVE' | 'REJECT') => {
    let notes: string | undefined;
    if (decision === 'REJECT') {
      const reason = window.prompt('Reason for rejecting this payout change');
      if (!reason || !reason.trim()) return;
      notes = reason.trim();
    }
    await runAction(`decide-${requestId}`, async () => {
      const res = await apiFetch<{ pendingApproval?: boolean; message?: string }>(`/affiliate/partners/changes/${requestId}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision, notes }),
      });
      onNotify(res?.pendingApproval ? res.message || 'Approval recorded.' : decision === 'APPROVE' ? 'Payout change approved and applied.' : 'Payout change rejected.');
      onReload();
    });
  };

  const changeLabel: Record<string, string> = { payoutChannel: 'Payout channel', payoutAccount: 'Payout account', retainerMonthlyKes: 'Monthly retainer (KES)' };

  const handleQuickSaveRate = async () => {
    if (!selectedPartner) return;
    await runAction(`rate-${selectedPartner.id}`, async () => {
      await apiFetch(`/affiliate/${selectedPartner.id}/rate`, {
        method: 'PATCH',
        body: JSON.stringify({ commissionRateBps: activeRateBps }),
      });
      setRateDraftBps(null);
      onNotify(`Year-1 commission rate for ${selectedPartner.full_name} calibrated to ${(activeRateBps / 100).toFixed(2)}%.`);
      onReload();
    });
  };

  const handleCreateReferral = async (e: React.FormEvent) => {
    e.preventDefault();
    await runAction('new-ref', async () => {
      await apiFetch('/affiliate/referrals', {
        method: 'POST',
        body: JSON.stringify({
          ...refForm,
          affiliateId: refForm.affiliateId,
        }),
      });
      setNewRefOpen(false);
      setRefForm({ affiliateId: affiliates[0]?.id || '', businessName: '', contactPerson: '', contactPhone: '+2547' });
      onNotify(`Referral "${refForm.businessName}" logged for attribution approval.`);
      onReload();
    });
  };

  const handleReviewReferral = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reviewRefModal) return;
    await runAction(reviewRefModal.id, async () => {
      await apiFetch(`/affiliate/referrals/${reviewRefModal.id}/approve`, {
        method: 'POST',
        body: JSON.stringify({
          smeId: reviewRefForm.attributionStatus === 'APPROVED' ? reviewRefForm.smeId : undefined,
          attributionStatus: reviewRefForm.attributionStatus,
          activationDate:
            reviewRefForm.attributionStatus === 'APPROVED' && reviewRefForm.activationDate?.trim()
              ? reviewRefForm.activationDate.trim()
              : undefined,
        }),
      });
      setReviewRefModal(null);
      onNotify(`Attribution for "${reviewRefModal.business_name}" marked ${reviewRefForm.attributionStatus}.`);
      onReload();
    });
  };

  const handleRunPortfolioAccrual = async () => {
    await runAction('run-accrual', async () => {
      const res = await apiFetch<{ createdCount: number }>('/affiliate/commissions/run-portfolio', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      onNotify(
        res.createdCount > 0
          ? `Accrued ${res.createdCount} incremental Year-1 Payroll/SA commission(s) to GL 5010 / 2110.`
          : 'Portfolio accrual is up to date — no new unaccrued Year-1 Payroll/SA volume.'
      );
      onReload();
    });
  };

  const handleCommissionStatus = async (c: any, status: 'APPROVED' | 'PAID' | 'HELD' | 'REVERSED') => {
    if (status === 'REVERSED' && !window.confirm(`Reverse the ${formatKes(c.commission_amount_cents)} commission for ${c.affiliate_name}?`)) return;
    const statementRef = status === 'PAID'
      ? window.prompt('Enter the imported outbound statement reference for this completed payout.')?.trim()
      : undefined;
    if (status === 'PAID' && !statementRef) return;
    await runAction(c.id, async () => {
      await apiFetch(`/affiliate/commissions/${c.id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status, statementRef }),
      });
      onNotify(
        status === 'PAID'
          ? `Paid ${formatKes(c.commission_amount_cents)} to ${c.affiliate_name} (DR 2110 / CR ${c.payout_channel?.includes('MPESA') ? '1020' : '1010'}).`
          : `Commission for ${c.affiliate_name} marked ${status}.`
      );
      onReload();
    });
  };

  const referralContactLink = (partner: any) => {
    if (!partner.email?.trim()) return '';
    const subject = encodeURIComponent(`Business referral enquiry · ${partner.affiliate_code}`);
    const body = encodeURIComponent('Business name:\nContact person:\nContact phone:\nPlease contact me about a business referral.');
    return `mailto:${encodeURIComponent(partner.email.trim()).replace('%40', '@')}?subject=${subject}&body=${body}`;
  };

  const copyReferralKit = async (partner: any) => {
    try {
      await navigator.clipboard.writeText(referralContactLink(partner));
      onNotify(`Copied the referral contact link for ${partner.affiliate_code}.`);
    } catch {
      onError('Clipboard unavailable. Select and copy the referral contact link below.');
    }
  };

  const openWhatsAppKit = (partner: any) => {
    const msg = `Hello ${partner.full_name}, your MKASH partner code is ${partner.affiliate_code}. Your Year-1 rate is ${(Number(partner.commission_rate_bps ?? 100) / 100).toFixed(2)}% on eligible Payroll Overdraft and Salary Advances. Share your referral contact link with prospects, then submit the business in your affiliate dashboard for attribution review.\n${referralContactLink(partner)}`;
    window.open(`https://wa.me/${normalizeWaPhone(partner.phone)}?text=${encodeURIComponent(msg)}`, '_blank', 'noopener,noreferrer');
  };

  const exportPartnersCsv = () => {
    downloadCsv(
      'ritch-capital-affiliate-partners.csv',
      ['Code', 'Partner', 'Category', 'Status', 'Year-1 Rate %', 'Referrals', 'Approved', 'Eligible Portfolio (KES)', 'Payable (KES)', 'Paid Out (KES)', 'Monthly Retainer (KES)'],
      filteredPartners.map((a) => [
        a.affiliate_code,
        a.full_name,
        a.category,
        a.status,
        (Number(a.commission_rate_bps ?? 100) / 100).toFixed(2),
        a.referralsCount || 0,
        a.approvedReferralsCount || 0,
        (Number(a.eligiblePortfolioCents || 0) / 100).toFixed(2),
        (Number(a.accruedPayableCents || 0) / 100).toFixed(2),
        (Number(a.paidOutCents || 0) / 100).toFixed(2),
        (Number(a.retainer_monthly_cents || 0) / 100).toFixed(2),
      ])
    );
  };

  const exportReferralsCsv = () => {
    downloadCsv(
      'ritch-capital-affiliate-referrals.csv',
      ['Referral ID', 'SME ID', 'Business Name', 'Partner Code', 'Partner Name', 'Contact Person', 'Phone', 'Attribution Status', 'Linked SME', 'Activation Date', 'Yr-1 Days Remaining', 'Eligible Volume (KES)'],
      filteredReferrals.map((r) => [
        r.id, r.sme_id || '', r.business_name,
        r.affiliate_code || '',
        r.affiliate_name || '',
        r.contact_person || '',
        r.contact_phone || '',
        r.attribution_status,
        r.sme_name || 'Unlinked',
        r.activation_date || '',
        r.year1_days_remaining ?? 'Pending',
        (Number(r.eligible_volume_cents || 0) / 100).toFixed(2),
      ])
    );
  };

  const exportCommissionsCsv = () => {
    downloadCsv(
      'ritch-capital-affiliate-commissions.csv',
      ['Affiliate Code', 'Affiliate Name', 'Referred SME', 'Product', 'Disbursement Date', 'Rate %', 'Eligible Base (KES)', 'Commission (KES)', 'Status', 'Referral ID', 'Disbursement source', 'Payout reference'],
      filteredCommissions.map((c) => [
        c.affiliate_code || '',
        c.affiliate_name || '',
        c.business_name || '',
        c.product_family || 'PAYROLL_FINANCING',
        c.disbursement_date || '',
        (Number(c.rate_bps || 0) / 100).toFixed(2),
        (Number(c.commission_base_cents || 0) / 100).toFixed(2),
        (Number(c.commission_amount_cents || 0) / 100).toFixed(2),
        c.status, c.referral_id, c.source_ref || c.facility_id, c.payout_ref || '',
      ])
    );
  };

  return (
    <div className="space-y-6">
      {/* ===================================================================== */}
      {/* SUBMODULE 1: PARTNERS & LEADERBOARD (affiliates:partners)             */}
      {/* ===================================================================== */}
      {sub === 'partners' && (
        <div className="space-y-5">
          {(affData.changeRequests?.length ?? 0) > 0 && (
            <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4">
              <h2 className="text-sm font-bold text-amber-900">Partner payout changes awaiting a second approver</h2>
              <p className="mt-0.5 text-xs text-amber-800">Nothing changes until a different approver approves. The person who asked cannot decide their own request.</p>
              <div className="mt-3 space-y-2">
                {affData.changeRequests!.map((r) => {
                  let summary: Record<string, { from: unknown; to: unknown }> = {};
                  try { summary = JSON.parse(r.summary_json); } catch { summary = {}; }
                  const mine = r.requested_by === currentUser?.userId && !partnerSelfOk;
                  return (
                    <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-white px-3 py-2">
                      <div className="text-xs text-slate-700">
                        <div className="font-semibold text-slate-900">{r.affiliate_name}</div>
                        {Object.entries(summary).map(([k, v]) => (
                          <div key={k}>{changeLabel[k] || k}: <span className="text-slate-500">{String(v?.from ?? '—')}</span> → <span className="font-semibold">{String(v?.to ?? '—')}</span></div>
                        ))}
                        <div className="text-[11px] text-slate-500">Requested by {r.requested_by_name} · {String(r.requested_at).slice(0, 16).replace('T', ' ')}</div>
                      </div>
                      {mine ? (
                        <span className="text-xs font-semibold text-amber-700">Waiting for another approver</span>
                      ) : canApprove ? (
                        <div className="flex gap-2">
                          <button type="button" disabled={busyId === `decide-${r.id}`} onClick={() => decidePartnerChange(r.id, 'APPROVE')} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">Approve</button>
                          <button type="button" disabled={busyId === `decide-${r.id}`} onClick={() => decidePartnerChange(r.id, 'REJECT')} className="rounded-lg border border-rose-300 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50">Reject</button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          <div className="rounded-2xl bg-gradient-to-r from-[#162E6E] via-[#1E3F96] to-[#0149C5] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#7BE495]">
                  <Award className="h-3.5 w-3.5" />
                  Affiliate Partner Network &amp; Leaderboard
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Partner Roster, Year-1 Rate Calibration &amp; Referral Kits
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Manage Independent Affiliates &amp; BD Staff, configure Year-1 rates (0.25%–1.00%), preview monthly commissions &amp; share kits.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canAdd && (
                  <button
                    type="button"
                    onClick={openOnboardPartner}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#17803A] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#126430]"
                  >
                    <UserPlus className="h-3.5 w-3.5" /> Onboard Partner
                  </button>
                )}
                <button
                  type="button"
                  onClick={exportPartnersCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> Export Statement CSV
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

          {/* Partner-Only 4-Card KPI Strip */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Active Partners</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#162E6E]">
                {summary?.activePartnersCount ?? affiliates.length} <span className="text-xs font-semibold text-[#4A5878]">/ {summary?.totalPartnersCount ?? affiliates.length}</span>
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Signed Year-1 agreements</div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Partner Channel Mix</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono-num text-xl font-extrabold text-[#17803A]">{metrics.indCount}</span>
                <span className="text-xs text-[#4A5878]">Independent · <strong className="text-[#0149C5]">{metrics.bdCount}</strong> BD Staff</span>
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Dual origination network</div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Monthly Retainer Book</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#0149C5]">
                {formatKes(summary?.monthlyRetainersCents || 0)}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Active fixed BD / partner retainers</div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Cumulative Partner Earnings</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-emerald-700">
                {formatKes(metrics.lifetimePartnerEarningsCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Accrued + settled commissions</div>
            </div>
          </div>

          {/* Search & Category Filter */}
          <div className="flex flex-wrap items-center gap-2.5 rounded-2xl border border-[#DCE4F2] bg-white p-3.5 text-xs">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#4A5878]" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search partner code, name, email, phone..."
                className="w-full rounded-xl border border-[#DCE4F2] py-2 pl-8 pr-3 text-xs focus:border-[#0149C5] focus:outline-none"
              />
            </div>
            <div className="flex gap-1.5">
              {[
                { id: 'ALL', label: 'All Partners' },
                { id: 'INDEPENDENT_AFFILIATE', label: `Independent (${metrics.indCount})` },
                { id: 'BD_STAFF', label: `BD Staff (${metrics.bdCount})` },
              ].map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setCatFilter(cat.id)}
                  className={`rounded-xl border px-3 py-1.5 text-xs font-semibold transition ${
                    catFilter === cat.id ? 'border-[#162E6E] bg-[#162E6E] text-white' : 'border-[#DCE4F2] bg-[#F7F9FE] text-[#4A5878]'
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>
            <select aria-label="Partner status" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="rounded-xl border border-[#DCE4F2] px-3 py-2 text-xs">
              <option value="ALL">All Statuses</option>
              <option value="ACTIVE">Active</option>
              <option value="PAUSED">Paused</option>
              <option value="TERMINATED">Terminated</option>
            </select>
          </div>

          <div className="grid gap-5 lg:grid-cols-12">
            {/* Left 7 Cols: Ranked Partner Leaderboard */}
            <div className="lg:col-span-7 space-y-2.5">
              {filteredPartners.map((p, idx) => {
                const isSel = selectedPartner?.id === p.id;
                return (
                  <div
                    key={p.id}
                    role="button" tabIndex={0} aria-label={`Select ${p.affiliate_code} ${p.full_name}`}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedAffId(p.id); setRateDraftBps(null); } }}
                    onClick={() => {
                      setSelectedAffId(p.id);
                      setRateDraftBps(null);
                    }}
                    className={`cursor-pointer rounded-2xl border p-4 text-xs transition ${
                      isSel
                        ? 'border-[#0149C5] bg-[#F1F6FF] shadow-xs ring-1 ring-[#0149C5]/30'
                        : 'border-[#DCE4F2] bg-white hover:border-[#0149C5]/50'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[#162E6E] font-mono-num text-[10px] font-extrabold text-white">
                          #{idx + 1}
                        </span>
                        <span className="font-mono-num font-bold text-[#0149C5]">{p.affiliate_code}</span>
                        <span className="text-sm font-extrabold text-[#162E6E]">{p.full_name}</span>
                        <Badge tone={p.category === 'BD_STAFF' ? 'purple' : 'teal'}>{p.category.replace(/_/g, ' ')}</Badge>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Badge tone="orange">{(Number(p.commission_rate_bps ?? 100) / 100).toFixed(2)}% Yr-1</Badge>
                        <Badge tone={p.status === 'ACTIVE' ? 'green' : p.status === 'PAUSED' ? 'gold' : 'red'}>{p.status}</Badge>
                      </div>
                    </div>

                    <div className="mt-1 text-[11px] text-[#4A5878]">
                      {p.email} · {p.phone} · Payout: <strong>{p.payout_channel}</strong> ({p.payout_account})
                    </div>

                    <div className="mt-3 grid grid-cols-4 gap-2 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-2.5 font-mono-num text-[11px]">
                      <div>
                        <div className="font-sans text-[10px] text-[#4A5878]">Referrals</div>
                        <div className="font-bold text-[#162E6E]">{p.approvedReferralsCount || 0}/{p.referralsCount || 0} ({p.conversionRatePct || 0}%)</div>
                      </div>
                      <div>
                        <div className="font-sans text-[10px] text-[#4A5878]">Yr-1 Portfolio</div>
                        <div className="font-bold text-[#17803A]">{formatKes(p.eligiblePortfolioCents || 0)}</div>
                      </div>
                      <div>
                        <div className="font-sans text-[10px] text-[#4A5878]">Payable</div>
                        <div className="font-bold text-[#0149C5]">{formatKes(p.accruedPayableCents || 0)}</div>
                      </div>
                      <div className="text-right">
                        <div className="font-sans text-[10px] text-[#4A5878]">Paid Out</div>
                        <div className="font-extrabold text-emerald-700">{formatKes(p.paidOutCents || 0)}</div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Right 5 Cols: Sticky 360° Partner Dossier, Rate Calibrator & Earnings Estimator */}
            <div className="lg:col-span-5">
              {selectedPartner ? (
                <div className="sticky top-4 rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-4 text-xs shadow-xs">
                  <div className="flex items-start justify-between gap-2 border-b border-[#DCE4F2] pb-3">
                    <div>
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono-num font-bold text-[#0149C5]">{selectedPartner.affiliate_code}</span>
                        <Badge tone={selectedPartner.status === 'ACTIVE' ? 'teal' : 'magenta'}>{selectedPartner.status}</Badge>
                      </div>
                      <h2 className="mt-1 text-base font-extrabold text-[#162E6E]">{selectedPartner.full_name}</h2>
                      <div className="text-[11px] text-[#4A5878]">
                        {selectedPartner.category.replace(/_/g, ' ')} · Since {selectedPartner.agreement_start}
                      </div>
                    </div>
                    {canEdit && (
                      <button
                        type="button"
                        onClick={() => openEditPartner(selectedPartner)}
                        className="inline-flex items-center gap-1 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-1.5 font-semibold text-[#162E6E] hover:border-[#0149C5]"
                      >
                        <Edit3 className="h-3.5 w-3.5" /> Edit
                      </button>
                    )}
                  </div>

                  {/* Year-1 Configurable Rate Calibrator */}
                  <div className="rounded-xl border border-[#0149C5]/25 bg-[#F1F6FF] p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-[#162E6E]">Year-1 Commission Rate (0.25% – 1.00%)</span>
                      <span className="font-mono-num text-sm font-extrabold text-[#0149C5]">
                        {(activeRateBps / 100).toFixed(2)}% ({activeRateBps} bps)
                      </span>
                    </div>
                    <input
                      type="range" aria-label="Year-one commission basis points"
                      min={25}
                      max={100}
                      step={1}
                      disabled={!canEdit}
                      value={activeRateBps}
                      onChange={(e) => setRateDraftBps(Number(e.target.value))}
                      className="w-full accent-[#0149C5]"
                    />
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex gap-1">
                        {[25, 50, 75, 100].map((bps) => (
                          <button
                            key={bps}
                            type="button"
                            disabled={!canEdit}
                            onClick={() => setRateDraftBps(bps)}
                            className={`rounded-lg border px-2 py-1 font-mono-num text-[10px] font-bold disabled:opacity-50 ${
                              activeRateBps === bps ? 'border-[#0149C5] bg-[#0149C5] text-white' : 'border-[#DCE4F2] bg-white text-[#4A5878]'
                            }`}
                          >
                            {(bps / 100).toFixed(2)}%
                          </button>
                        ))}
                      </div>
                      {canEdit && (
                        <button
                          type="button"
                          disabled={busyId === `rate-${selectedPartner.id}` || activeRateBps === Number(selectedPartner.commission_rate_bps)}
                          onClick={handleQuickSaveRate}
                          className="rounded-lg bg-[#162E6E] px-3 py-1 font-bold text-white hover:bg-[#1E3F96] disabled:opacity-40"
                        >
                          Save Rate
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Interactive Partner Earnings Estimator */}
                  <div className="rounded-xl border border-[#17803A]/25 bg-[#F3FDF4] p-3.5 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="inline-flex items-center gap-1.5 font-bold text-[#126430]">
                        <Calculator className="h-3.5 w-3.5" /> Yr-1 Earnings Estimator
                      </span>
                      <span className="font-mono-num text-sm font-extrabold text-[#17803A]">
                        {formatKes(simEstimateCents)} / mo
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="text-[#4A5878]">Referred Monthly Payroll/SA Volume:</span>
                      <NumberField
                        type="number"
                        aria-label="Eligible monthly volume (KES)" min={0}
                        step="0.01"
                        value={simVolumeKes}
                        onChange={(e) => setSimVolumeKes(Math.max(0, Number(e.target.value)))}
                        className="w-32 rounded-lg border border-[#DCE4F2] bg-white px-2 py-1 text-right font-mono-num font-bold text-[#162E6E]"
                      />
                    </div>
                  </div>

                  {/* Payout & Retainer Summary */}
                  <div className="grid grid-cols-2 gap-2.5 rounded-xl border border-[#DCE4F2] p-3 text-[11px]">
                    <div>
                      <div className="text-[10px] uppercase text-[#4A5878]">Payout Channel</div>
                      <div className="font-bold text-[#162E6E]">{selectedPartner.payout_channel}</div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase text-[#4A5878]">Account / M-Pesa</div>
                      <div className="font-mono-num font-semibold text-[#0F1B3D]">{selectedPartner.payout_account}</div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase text-[#4A5878]">Monthly Retainer</div>
                      <div className="font-mono-num font-bold text-[#17803A]">{formatKes(selectedPartner.retainer_monthly_cents || 0)}</div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase text-[#4A5878]">Total Earned</div>
                      <div className="font-mono-num font-bold text-[#0149C5]">{formatKes(selectedPartner.totalEarnedCents || 0)}</div>
                    </div>
                  </div>

                  {/* Shareable Referral Kit */}
                  <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3.5 space-y-2.5">
                    <div className="flex items-center gap-1.5 font-bold text-[#162E6E]">
                      <Share2 className="h-3.5 w-3.5 text-[#17803A]" /> Partner Referral Kit
                    </div>
                    <div className="select-all break-all rounded-lg border border-[#DCE4F2] bg-white px-2.5 py-1.5 font-mono-num text-[11px] text-[#4A5878]">
                      {referralContactLink(selectedPartner) || 'Add a partner email to share the referral contact link.'}
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={!referralContactLink(selectedPartner)} onClick={() => copyReferralKit(selectedPartner)}
                        className="inline-flex items-center justify-center gap-1 rounded-xl border border-[#DCE4F2] bg-white px-3 py-1.5 font-semibold text-[#162E6E] hover:border-[#0149C5]"
                      >
                        <Copy className="h-3.5 w-3.5" /> Copy Contact Link
                      </button>
                      <button
                        type="button"
                        disabled={!referralContactLink(selectedPartner) || !selectedPartner.phone?.trim()} onClick={() => openWhatsAppKit(selectedPartner)}
                        className="inline-flex items-center justify-center gap-1 rounded-xl bg-[#17803A] px-3 py-1.5 font-semibold text-white hover:bg-[#126430]"
                      >
                        <MessageCircle className="h-3.5 w-3.5" /> WhatsApp Kit
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="rounded-2xl border border-[#DCE4F2] bg-white p-8 text-center text-xs text-[#4A5878]">
                  Select a partner to manage Year-1 rates, payout channels, and referral kits.
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SUBMODULE 2: REFERRALS & YEAR-1 WINDOW (affiliates:referrals)         */}
      {/* ===================================================================== */}
      {sub === 'referrals' && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-gradient-to-r from-[#126430] via-[#126430] to-[#162E6E] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-white/90">
                  <Clock className="h-3.5 w-3.5" />
                  Attribution Pipeline (AFF-02) &amp; 365-Day Year-1 Eligibility Window
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Referral Attribution Verification &amp; SME Year-1 Countdown
                </h1>
                <p className="mt-0.5 text-xs text-white/85">
                  Enforce strict attribution verification before payouts, link approved referrals to onboarded SMEs &amp; monitor 365-day windows.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canAdd && (
                  <button
                    type="button"
                    onClick={() => {
                      setRefForm({ ...refForm, affiliateId: selectedPartner?.status === 'ACTIVE' ? selectedPartner.id : affiliates.find(a => a.status === 'ACTIVE')?.id || '' });
                      setNewRefOpen(true);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-extrabold text-[#162E6E] shadow-xs transition hover:bg-[#F1F6FF]"
                  >
                    <Plus className="h-3.5 w-3.5" /> Log Referral
                  </button>
                )}
                <button
                  type="button"
                  onClick={exportReferralsCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> Export Referrals CSV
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

          {/* Attribution-Only 4-Card KPI Strip */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Pending Attribution Review</div>
              <div className="mt-1 flex items-baseline justify-between">
                <span className="font-mono-num text-xl font-extrabold text-[#0149C5]">{summary?.pendingAttributionsCount || 0}</span>
                <Badge tone={(summary?.pendingAttributionsCount || 0) > 0 ? 'orange' : 'teal'}>Queue</Badge>
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Awaiting SME link &amp; approval</div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Approved Attributed SMEs</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#17803A]">{summary?.approvedAttributionsCount || 0}</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Active eligible portfolio: {formatKes(summary?.totalEligiblePortfolioCents || 0)}</div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Active Year-1 Windows</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#162E6E]">{metrics.activeYr1}</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Within first 365 days of activation</div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Disputed / Yr-2+ Expired</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono-num text-xl font-extrabold text-[#B42318]">{summary?.disputedAttributionsCount || 0}</span>
                <span className="text-xs text-[#4A5878]">disputed · {metrics.expiredYr1} expired</span>
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">0% commission in Year 2+</div>
            </div>
          </div>

          {/* Pipeline Filter & Search */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap gap-1.5">
                {['ALL', 'PENDING', 'APPROVED', 'DISPUTED', 'REJECTED'].map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setRefStatusFilter(st)}
                    className={`rounded-full border px-3 py-1 text-xs font-semibold transition ${
                      refStatusFilter === st ? 'border-[#162E6E] bg-[#162E6E] text-white' : 'border-[#DCE4F2] bg-[#F7F9FE] text-[#4A5878]'
                    }`}
                  >
                    {st}
                  </button>
                ))}
              </div>
              <div className="relative min-w-[230px]">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#4A5878]" />
                <input
                  value={refSearch}
                  onChange={(e) => setRefSearch(e.target.value)}
                  placeholder="Search SME, business, partner code..."
                  className="w-full rounded-xl border border-[#DCE4F2] py-1.5 pl-8 pr-3 text-xs focus:border-[#1F9D45] focus:outline-none"
                />
              </div>
            </div>

            <div className="space-y-3">
              {filteredReferrals.length === 0 ? (
                <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-8 text-center text-xs text-[#4A5878]">
                  No referrals match your current attribution filter.
                </div>
              ) : (
                filteredReferrals.map((r) => {
                  const daysRem = r.year1_days_remaining;
                  const pctElapsed =
                    r.year1_days_elapsed !== null && r.year1_days_elapsed !== undefined
                      ? Math.max(0, Math.min(100, Math.floor((Number(r.year1_days_elapsed) / 365) * 100)))
                      : 0;
                  return (
                    <div key={r.id} className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 text-xs space-y-2.5">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-extrabold text-[#162E6E]">{r.business_name}</span>
                            <Badge tone={r.attribution_status === 'APPROVED' ? 'teal' : r.attribution_status === 'PENDING' ? 'orange' : 'magenta'}>
                              {r.attribution_status}
                            </Badge>
                            {r.sme_name && <Badge tone="purple">Linked SME: {r.sme_name}</Badge>}
                          </div>
                          <div className="mt-0.5 text-[11px] text-[#4A5878]">
                            Referral {r.id} · {r.sme_id && <>SME {r.sme_id} · </>}Affiliate: <strong>{r.affiliate_name}</strong> ({r.affiliate_code}) · Contact: {r.contact_person} ({r.contact_phone})
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <div className="text-right font-mono-num">
                            <div className="text-[10px] text-[#4A5878]">Eligible Payroll/SA Vol</div>
                            <div className="font-bold text-[#17803A]">{formatKes(r.eligible_volume_cents || 0)}</div>
                          </div>
                          {canApprove && (
                            <button
                              type="button"
                              onClick={() => {
                                setReviewRefModal(r);
                                setReviewRefForm({
                                  smeId: r.sme_id || '',
                                  attributionStatus: r.attribution_status === 'PENDING' ? 'APPROVED' : r.attribution_status,
                                  activationDate: r.activation_date || r.sme_activation_date || '',
                                });
                              }}
                              className="rounded-xl bg-[#162E6E] px-3 py-1.5 font-semibold text-white hover:bg-[#1E3F96]"
                            >
                              {r.attribution_status === 'PENDING' ? 'Review & Link SME' : 'Edit Attribution'}
                            </button>
                          )}
                        </div>
                      </div>

                      {r.attribution_status === 'APPROVED' && (
                        <div className="rounded-lg border border-[#DCE4F2] bg-white p-2.5 space-y-1">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="inline-flex items-center gap-1 font-semibold text-[#162E6E]">
                              <Clock className="h-3 w-3 text-[#0149C5]" /> Year-1 Window (Activated {r.activation_date || 'Pending'})
                            </span>
                            {r.year1_eligible && daysRem > 0 ? (
                              <span className="font-mono-num font-bold text-[#17803A]">{daysRem} {daysRem === 1 ? 'day' : 'days'} remaining in Year 1</span>
                            ) : daysRem === 0 ? (
                              <span className="font-bold text-[#B42318]">Year-1 Commission Window Expired (0% in Year 2+)</span>
                            ) : (
                              <span className="text-[#4A5878]">{!r.activation_date ? 'Awaiting first eligible disbursement' : r.year1_days_elapsed < 0 ? 'Activation has not started' : 'Commission eligibility inactive'}</span>
                            )}
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#DCE4F2]">
                            <div
                              className={`h-full rounded-full ${pctElapsed >= 100 ? 'bg-[#B42318]' : pctElapsed >= 80 ? 'bg-[#F59E0B]' : 'bg-[#17803A]'}`}
                              style={{ width: `${pctElapsed}%` }}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SUBMODULE 3: COMMISSIONS & PAYOUTS (affiliates:commissions)           */}
      {/* ===================================================================== */}
      {sub === 'commissions' && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-gradient-to-r from-[#126430] via-[#126430] to-[#162E6E] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#7BE495]">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Year-1 Accrual Engine (AFF-01) &amp; GL 2110 Commission Settlement
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Payroll Overdraft &amp; Salary Advance Commission Ledger
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Run incremental Year-1 accruals strictly on attributed Payroll/SA drawdowns, approve vouchers, and settle GL 2110 payables.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canApprove && (
                  <button
                    type="button"
                    disabled={busyId === 'run-accrual'}
                    onClick={handleRunPortfolioAccrual}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#7BE495] px-3.5 py-2 text-xs font-extrabold text-[#162E6E] shadow-xs transition hover:bg-white disabled:opacity-50"
                  >
                    <Play className="h-3.5 w-3.5" /> Run Incremental Year-1 Accrual
                  </button>
                )}
                <button
                  type="button"
                  onClick={exportCommissionsCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> Export Ledger CSV
                </button>
              </div>
            </div>
          </div>

          {/* Commission-Only 4-Card KPI Strip */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Unsettled Payable (GL 2110)</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#0149C5]">
                {formatKes(summary?.accruedPayableCents || 0)}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Accrued, approved and held commissions</div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Total Settled / Paid Out</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-emerald-700">
                {formatKes(summary?.paidOutCents || 0)}
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Disbursed via M-Pesa / Bank EFT</div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Payroll Overdraft Commissions</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#162E6E]">{formatKes(metrics.payrollCommCents)}</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Eligible product (Year-1 0.25%–1.00%)</div>
            </div>

            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4A5878]">Salary Advance Commissions</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#17803A]">{formatKes(metrics.saCommCents)}</div>
              <div className="mt-1 text-[11px] text-[#4A5878]">Eligible product (Year-1 0.25%–1.00%)</div>
            </div>
          </div>

          {/* Policy Guard Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#17803A]/25 bg-[#F3FDF4] px-4 py-3 text-xs text-[#126430]">
            <span>
              <strong>AFF-01 &amp; AFF-02 Guardrails Active:</strong> Commissions accrue strictly on <strong>Payroll Overdraft</strong> &amp; <strong>Employee Salary Advances</strong> within 365 days of SME activation. General SME loans &amp; Year-2+ renewals automatically yield 0%.
            </span>
            <Badge tone="teal">0.25% – 1.00% Bounds Enforced</Badge>
          </div>

          {/* Commission Ledger */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <select value={comProdFilter} onChange={(e) => setComProdFilter(e.target.value)} className="rounded-xl border border-[#DCE4F2] px-3 py-1.5 text-xs">
                  <option value="ALL">All Eligible Products</option>
                  <option value="PAYROLL_FINANCING">Payroll Overdraft</option>
                  <option value="SALARY_ADVANCE">Salary Advance</option>
                </select>
                <select value={comStatusFilter} onChange={(e) => setComStatusFilter(e.target.value)} className="rounded-xl border border-[#DCE4F2] px-3 py-1.5 text-xs">
                  <option value="ALL">All Statuses</option>
                  <option value="REVERSED">Reversed</option>
                  <option value="ACCRUED">Accrued</option>
                  <option value="APPROVED">Approved</option>
                  <option value="PAID">Paid</option>
                  <option value="HELD">Held</option>
                </select>
              </div>
              <div className="relative min-w-[220px]">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#4A5878]" />
                <input
                  value={comSearch}
                  onChange={(e) => setComSearch(e.target.value)}
                  placeholder="Search partner, SME or transaction reference..."
                  className="w-full rounded-xl border border-[#DCE4F2] py-1.5 pl-8 pr-3 text-xs focus:border-[#17803A] focus:outline-none"
                />
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[10px] uppercase text-[#4A5878]">
                    <th className="px-3 py-2.5">Affiliate</th>
                    <th className="px-3 py-2.5">Referred SME</th>
                    <th className="px-3 py-2.5">Product (Yr 1)</th>
                    <th className="px-3 py-2.5 text-right">Rate</th>
                    <th className="px-3 py-2.5 text-right">Eligible Base</th>
                    <th className="px-3 py-2.5 text-right">Commission</th>
                    <th className="px-3 py-2.5">Status</th>
                    <th className="px-3 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#DCE4F2]">
                  {filteredCommissions.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="px-4 py-8 text-center text-[#4A5878]">
                        No commission entries match this filter.
                      </td>
                    </tr>
                  ) : (
                    filteredCommissions.map((c) => (
                      <tr key={c.id} className="hover:bg-[#F7F9FE]">
                        <td className="px-3 py-2.5">
                          <div className="font-bold text-[#162E6E]">{c.affiliate_name}</div>
                          <div className="font-mono-num text-[10px] text-[#4A5878]">{c.affiliate_code}</div>
                          <div className="text-[10px] text-[#4A5878]">{c.payout_channel} · {c.payout_account}</div>
                        </td>
                        <td className="px-3 py-2.5">
                          <div className="font-semibold">{c.business_name}</div>
                          <div className="text-[10px]">{c.source_ref ? c.source_ref : 'Legacy record · '+c.facility_id} · {c.referral_id}</div>
                          {c.payout_ref && <div className="text-[10px]">{c.payout_ref}</div>}
                          <div className="font-mono-num text-[10px] text-[#4A5878]">{c.disbursement_date}</div>
                        </td>
                        <td className="px-3 py-2.5">
                          <Badge tone="purple">{String(c.product_family || 'PAYROLL_FINANCING').replace(/_/g, ' ')}</Badge>
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono-num font-bold text-[#0149C5]">
                          {(Number(c.rate_bps || 0) / 100).toFixed(2)}%
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono-num">{formatKes(c.commission_base_cents)}</td>
                        <td className="px-3 py-2.5 text-right font-mono-num font-extrabold text-[#162E6E]">
                          {formatKes(c.commission_amount_cents)}
                        </td>
                        <td className="px-3 py-2.5"><Badge>{c.status}</Badge></td>
                        <td className="px-3 py-2.5 text-right space-x-1">
                          {canApprove && (c.status === 'ACCRUED' || c.status === 'HELD') && (
                            <button
                              type="button"
                              disabled={busyId === c.id}
                              onClick={() => handleCommissionStatus(c, 'APPROVED')}
                              className="rounded-lg bg-[#162E6E] px-2.5 py-1 text-[10px] font-bold text-white hover:bg-[#1E3F96]"
                            >
                              Approve
                            </button>
                          )}
                          {canApprove && c.status === 'ACCRUED' && (
                            <button
                              type="button"
                              disabled={busyId === c.id}
                              onClick={() => handleCommissionStatus(c, 'HELD')}
                              className="rounded-lg border border-[#DCE4F2] bg-white px-2 py-1 text-[10px] font-semibold text-[#4A5878]"
                            >
                              Hold
                            </button>
                          )}
                          {canPay && c.status === 'APPROVED' && (
                            <button
                              type="button"
                              disabled={busyId === c.id}
                              onClick={() => handleCommissionStatus(c, 'PAID')}
                              className="rounded-lg bg-[#17803A] px-2.5 py-1 text-[10px] font-bold text-white hover:bg-[#126430]"
                            >
                              Record payout
                            </button>
                          )}
                          {canApprove && ['ACCRUED', 'APPROVED', 'HELD'].includes(c.status) && (
                            <button
                              type="button"
                              disabled={busyId === c.id}
                              onClick={() => handleCommissionStatus(c, 'REVERSED')}
                              className="rounded-lg border border-[#B42318]/35 px-2 py-1 text-[10px] font-semibold text-[#B42318] hover:bg-[#FEF3F2]"
                            >
                              Reverse
                            </button>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 1: ONBOARD / EDIT PARTNER */}
      {partnerModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
          <div className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#162E6E]">
                {editingPartner ? `Edit Partner — ${editingPartner.affiliate_code}` : 'Onboard Affiliate Partner'}
              </h3>
              <button type="button" onClick={() => setPartnerModalOpen(false)} aria-label="Close partner form" className="text-[#4A5878]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handleSavePartner} className="mt-4 space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Full Name</label>
                  <input required aria-label="fullName" value={partnerForm.fullName} onChange={(e) => setPartnerForm({ ...partnerForm, fullName: e.target.value })} className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2" />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Category</label>
                  <select aria-label="category" value={partnerForm.category} onChange={(e) => setPartnerForm({ ...partnerForm, category: e.target.value as any })} className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2">
                    <option value="INDEPENDENT_AFFILIATE">Independent Affiliate</option>
                    <option value="BD_STAFF">BD Staff</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Phone</label>
                  <input required aria-label="phone" value={partnerForm.phone} onChange={(e) => setPartnerForm({ ...partnerForm, phone: e.target.value })} className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2" />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Email</label>
                  <input required type="email" aria-label="email" value={partnerForm.email} onChange={(e) => setPartnerForm({ ...partnerForm, email: e.target.value })} className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2" />
                </div>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Yr-1 Rate (25–100 bps)</label>
                  <NumberField
                    type="number"
                    min={25}
                    max={100}
                    required
                    aria-label="commissionRateBps" value={partnerForm.commissionRateBps}
                    onChange={(e) => setPartnerForm({ ...partnerForm, commissionRateBps: Number(e.target.value) })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                  />
                  <div className="mt-0.5 text-[10px] text-[#0149C5]">{(Number(partnerForm.commissionRateBps || 0) / 100).toFixed(2)}%</div>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Retainer (KES/mo)</label>
                  <NumberField
                    type="number"
                    min={0}
                    step="0.01" aria-label="retainerMonthlyKes" value={partnerForm.retainerMonthlyKes}
                    onChange={(e) => setPartnerForm({ ...partnerForm, retainerMonthlyKes: Number(e.target.value) })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Status</label>
                  <select aria-label="status" value={partnerForm.status} onChange={(e) => setPartnerForm({ ...partnerForm, status: e.target.value as any })} className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2">
                    <option value="ACTIVE">ACTIVE</option>
                    <option value="PAUSED">PAUSED</option>
                    <option value="TERMINATED">TERMINATED</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Payout Channel</label>
                  <select aria-label="payoutChannel" value={partnerForm.payoutChannel} onChange={(e) => setPartnerForm({ ...partnerForm, payoutChannel: e.target.value })} className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2">
                    <option value="MPESA">MPESA</option>
                    <option value="BANK">BANK</option>
                    {editingPartner && !['MPESA', 'BANK'].includes(editingPartner.payout_channel) && <option value={editingPartner.payout_channel}>{editingPartner.payout_channel}</option>}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Payout Account / Phone</label>
                  <input required aria-label="payoutAccount" value={partnerForm.payoutAccount} onChange={(e) => setPartnerForm({ ...partnerForm, payoutAccount: e.target.value })} className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num" />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setPartnerModalOpen(false)} className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]">Cancel</button>
                <button type="submit" disabled={busyId === 'save-partner'} className="rc-btn-primary rounded-xl px-4 py-2 font-bold">
                  {editingPartner ? 'Save Changes' : 'Onboard Partner'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 2: LOG NEW REFERRAL */}
      {newRefOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#162E6E]">Log Affiliate Business Referral</h3>
              <button type="button" aria-label="Close referral form" onClick={() => setNewRefOpen(false)} className="text-[#4A5878]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handleCreateReferral} className="mt-4 space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Referring Partner</label>
                <select required aria-label="Referring partner" value={refForm.affiliateId} onChange={(e) => setRefForm({ ...refForm, affiliateId: e.target.value })} className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2">
                  <option value="">Select an active partner</option>
                  {affiliates.filter(a => a.status === 'ACTIVE').map((a) => (
                    <option key={a.id} value={a.id}>{a.affiliate_code} — {a.full_name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Referred SME / Business Name</label>
                <input required value={refForm.businessName} onChange={(e) => setRefForm({ ...refForm, businessName: e.target.value })} placeholder="e.g., Mombasa Freight & Cold Chain Ltd" className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Contact Person</label>
                  <input required value={refForm.contactPerson} onChange={(e) => setRefForm({ ...refForm, contactPerson: e.target.value })} className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2" />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Contact Phone</label>
                  <input required value={refForm.contactPhone} onChange={(e) => setRefForm({ ...refForm, contactPhone: e.target.value })} className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2" />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setNewRefOpen(false)} className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]">Cancel</button>
                <button type="submit" disabled={busyId === 'new-ref'} className="rc-btn-primary rounded-xl px-4 py-2 font-bold">Submit Referral</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 3: REVIEW & LINK SME ATTRIBUTION */}
      {reviewRefModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#162E6E]">Review Attribution &amp; Link SME</h3>
              <button type="button" aria-label="Close attribution review" onClick={() => setReviewRefModal(null)} className="text-[#4A5878]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handleReviewReferral} className="mt-4 space-y-3 text-xs">
              <div className="rounded-xl bg-[#F7F9FE] p-3">
                <div className="font-bold text-[#162E6E]">{reviewRefModal.business_name}</div>
                <div className="text-[11px] text-[#4A5878]">Referred by {reviewRefModal.affiliate_name} ({reviewRefModal.affiliate_code})</div>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Decision</label>
                <select
                  value={reviewRefForm.attributionStatus}
                  onChange={(e) => setReviewRefForm({ ...reviewRefForm, attributionStatus: e.target.value as any })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                >
                  <option value="APPROVED">APPROVED (Eligible for Year-1 Payroll/SA Commission)</option>
                  <option value="DISPUTED">DISPUTED (Hold Attribution Pending Review)</option>
                  <option value="REJECTED">REJECTED (No Commission Eligibility)</option>
                </select>
              </div>
              {reviewRefForm.attributionStatus === 'APPROVED' && (
                <>
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Link Registered SME Account</label>
                    <select
                      required aria-label="Registered SME" value={reviewRefForm.smeId}
                      onChange={(e) => setReviewRefForm({ ...reviewRefForm, smeId: e.target.value, activationDate: smes.find(s => s.id === e.target.value)?.activation_date || (reviewRefModal.sme_id === e.target.value ? reviewRefModal.activation_date : '') || '' })}
                      className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                    >
                      <option value="">Select a registered SME</option>
                      {smes.map((s) => (
                        <option key={s.id} value={s.id}>{s.trading_name} ({s.id})</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Year-1 Activation Start Date</label>
                    <input
                      type="date"
                      aria-label="Activation date" readOnly={Boolean(smes.find(s => s.id === reviewRefForm.smeId)?.activation_date || (reviewRefForm.smeId === reviewRefModal.sme_id && reviewRefModal.activation_date))}
                      value={reviewRefForm.activationDate}
                      onChange={(e) => setReviewRefForm({ ...reviewRefForm, activationDate: e.target.value })}
                      className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                    />
                  </div>
                </>
              )}
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setReviewRefModal(null)} className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]">Cancel</button>
                <button type="submit" disabled={busyId === reviewRefModal.id} className="rounded-xl bg-[#17803A] px-4 py-2 font-bold text-white hover:bg-[#126430]">
                  <CheckCircle2 className="mr-1 inline h-3.5 w-3.5" /> Save Attribution
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
