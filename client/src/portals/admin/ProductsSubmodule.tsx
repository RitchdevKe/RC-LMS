import {IndividualQuote} from './IndividualQuote';
import { NumberField } from '../../components/common/NumberField';
import React, { useMemo, useState } from 'react';
import { useInitiatorMayApprove } from '../../hooks/useApprovalControls';
import {
  Calculator,
  CheckCircle2,
  Edit3,
  FileText,
  History,
  Layers,
  Printer,
  ShieldCheck,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { MetricCard } from '../../components/common/MetricCard';
import { Modal } from '../../components/common/Modal';

interface ProductsSubmoduleProps {
  user?: AuthUser;
  productsData: {
    products: any[];
    pricingHistory: any[];
    pricingRequests?: any[];
    smes: any[];
    individuals: any[];
  };
  onReload: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

const FAMILY_STYLES: Record<
  string,
  { border: string; badgeTone: 'teal' | 'purple' | 'orange' | 'magenta'; accentBg: string }
> = {
  SALARY_ADVANCE: {
    border: 'border-t-4 border-t-[#087F8C]',
    badgeTone: 'teal',
    accentBg: 'bg-[#087F8C]',
  },
  PAYROLL_FINANCING: {
    border: 'border-t-4 border-t-[#9403AC]',
    badgeTone: 'purple',
    accentBg: 'bg-[#9403AC]',
  },
  WORKING_CAPITAL: {
    border: 'border-t-4 border-t-[#310264]',
    badgeTone: 'purple',
    accentBg: 'bg-[#310264]',
  },
  DIGITAL_INFRASTRUCTURE: {
    border: 'border-t-4 border-t-[#F86805]',
    badgeTone: 'orange',
    accentBg: 'bg-[#F86805]',
  },
};

function parseRuleChips(rulesJson: string): string[] {
  try {
    const r = JSON.parse(rulesJson || '{}');
    const chips: string[] = [];
    if (r.capRule === 'ONE_THIRD_NET_SALARY') chips.push('1/3 Net Salary Cap');
    if (Array.isArray(r.windowDays)) chips.push(`Window: ${r.windowDays[0]}th–${r.windowDays[1]}th`);
    if (r.obligor === 'EMPLOYER') chips.push('Employer Obligor');
    if (r.autoApprove) chips.push('Auto-Approved');
    if (r.maturityRule === 'EARLIEST_OF_30D_24TH_NEXT_PAYROLL')
      chips.push('Maturity: Earliest(30d, 24th, Next Payroll)');
    if (r.manualRepaymentOnly) chips.push('Manual Bank/M-Pesa/Cheque Only');
    if (r.supportsDrrMrrArr) chips.push('Supports DRR / MRR / ARR');
    if (r.arrCoverageCeilingPct) chips.push(`${r.arrCoverageCeilingPct}% ARR Ceiling`);
    if (Array.isArray(r.subtypes)) chips.push(`${r.subtypes.length} Infra Subtypes (Racks, ASN, Licences)`);
    return chips.length > 0 ? chips : ['Standard Credit Policy'];
  } catch {
    return ['Standard Credit Policy'];
  }
}

export const ProductsSubmodule: React.FC<ProductsSubmoduleProps> = ({
  user,
  productsData,
  onReload,
  onNotify,
  onError,
}) => {
  const caps = user?.access?.capabilities;
  const canEdit = caps ? caps.canEdit : true;
  const products = productsData.products || [];
  const pricingHistory = productsData.pricingHistory || [];
  const pricingRequests = productsData.pricingRequests || [];
  const canApprove = caps ? caps.canApprove : false;
  const decidePricing = async (id: string, decision: 'APPROVE' | 'REJECT') => {
    const note = decision === 'REJECT' ? window.prompt('Reason for rejecting this pricing change?') : '';
    if (note === null) return;
    try {
      const res = await apiFetch<{ pendingApproval?: boolean; message?: string }>(`/credit/products/pricing-requests/${id}/decide`, { method: 'POST', body: JSON.stringify({ decision, note: note || undefined }) });
      onNotify(res?.pendingApproval ? res.message || 'Approval recorded.' : decision === 'APPROVE' ? 'Pricing change approved and published.' : 'Pricing change rejected.');
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Pricing decision failed');
    }
  };
  const smes = productsData.smes || [];
  const individuals = productsData.individuals || [];

  // Edit Pricing Modal
  const [editProd, setEditProd] = useState<any | null>(null);
  const [editForm, setEditForm] = useState({
    feePct: 2,
    accessFeePct: 0,
    maintenanceFeePct: 0,
    ratePct: 3,
    minAmountKes: 100000,
    maxAmountKes: 25000000,
    status: 'ACTIVE' as 'ACTIVE' | 'PAUSED',
    reason: 'Prospective monthly pricing & fee calibration',
  });

  // Quote & Cost Simulator Modal
  const [quoteProd, setQuoteProd] = useState<any | null>(null);
  const [quotePrincipalKes, setQuotePrincipalKes] = useState(1500000);
  const [quoteTenorDays, setQuoteTenorDays] = useState(180);

  // Dynamic Offer / Contract Generator Modal
  const [contractProd, setContractProd] = useState<any | null>(null);
  const [contractTemplate, setContractTemplate] = useState<'OFFER_LETTER' | 'EMPLOYER_MANDATE' | 'FACILITY_AGREEMENT'>('OFFER_LETTER');
  const [contractObligorKey, setContractObligorKey] = useState<string>(smes[0] ? `SME:${smes[0].id}` : '');
  const pricingSelfOk = useInitiatorMayApprove('PRODUCT_PRICING');
  const [term,setTerm]=useState(1);
  const [contractAmountKes, setContractAmountKes] = useState(2500000);

  const summary = useMemo(() => {
    const activeFamilies = products.filter((p) => p.status === 'ACTIVE').length;
    const liveFacilities = products.reduce((s, p) => s + Number(p.active_facility_count || 0), 0);
    const totalExposure = products.reduce((s, p) => s + Number(p.active_exposure_cents || 0), 0);
    const versionsCount = products.reduce((s, p) => s + Number(p.version || 1), 0);
    return { activeFamilies, liveFacilities, totalExposure, versionsCount };
  }, [products]);

  const openEdit = (p: any) => {
    setEditProd(p);
    setEditForm({
      feePct: Number((Number(p.fee_bps || 0) / 100).toFixed(2)),
      accessFeePct: Number((Number(p.access_fee_bps || 0) / 100).toFixed(2)),
      maintenanceFeePct: Number((Number(p.maintenance_fee_bps || 0) / 100).toFixed(2)),
      ratePct: Number((Number(p.interest_rate_bps || 0) / 100).toFixed(2)),
      minAmountKes: Math.round(Number(p.min_amount_cents || 0) / 100),
      maxAmountKes: Math.round(Number(p.max_amount_cents || 0) / 100),
      status: p.status === 'PAUSED' ? 'PAUSED' : 'ACTIVE',
      reason: 'Prospective monthly pricing & fee calibration',
    });
  };

  const openQuote = (p: any) => {
    setQuoteProd(p);
    const minK = Math.round(Number(p.min_amount_cents || 0) / 100);
    const maxK = Math.round(Number(p.max_amount_cents || 0) / 100);
    setQuotePrincipalKes(Math.min(maxK, Math.max(minK, p.family === 'SALARY_ADVANCE' ? 20000 : 1500000)));
    setQuoteTenorDays(p.family==='INDIVIDUAL_LOAN'||p.family === 'SALARY_ADVANCE' || p.family === 'PAYROLL_FINANCING' ? 30 : 180);
  };

  const openContract = (p: any) => {
    setContractProd(p);
    const personal=p.family==='INDIVIDUAL_LOAN';
    setContractObligorKey(personal?(individuals[0]?'IND:'+individuals[0].id:''):(smes[0]?'SME:'+smes[0].id:''));
    setContractAmountKes(personal?0:p.family==='SALARY_ADVANCE'?20000:2500000);
    setTerm(1);
    setContractTemplate(
      p.family === 'SALARY_ADVANCE' || p.family === 'PAYROLL_FINANCING'
        ? 'EMPLOYER_MANDATE'
        : 'OFFER_LETTER'
    );
  };

  const selectedContractParty = useMemo(() => {
    const [type, id] = (contractObligorKey || '').split(':');
    if (type === 'IND') {
      const ind = individuals.find((i) => i.id === id);
      return ind
        ? { name: ind.full_name, reg: `ID: ${ind.national_id}`, contact: ind.phone, type: 'Individual Borrower' }
        : null;
    }
    const sme = type === 'SME' && smes.find((s) => s.id === id);
    return sme
      ? {
          name: sme.legal_name,
          reg: `${sme.registration_number} • KRA ${sme.kra_pin}`,
          contact: `${sme.primary_contact_name} (${sme.county})`,
          type: 'Corporate / Employer Obligor',
        }
      : null;
  }, [contractObligorKey, smes, individuals]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-xl font-extrabold text-[#310264]">
            Products, Pricing & Contract Studio
          </h1>
          <p className="text-xs text-[#5B4D72]">
            Versioned credit product rules, prospective fee/rate governance, total-cost quotes & printable agreements
          </p>
        </div>
        {products[0] && (
          <button
            type="button"
            onClick={() => openQuote(products[0])}
            className="rc-btn-orange inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold"
          >
            <Calculator className="h-4 w-4" /> Total-Cost Quote Simulator
          </button>
        )}
      </div>

      {/* 4 Lean Product KPIs */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard
          label="Active Product Families"
          value={`${summary.activeFamilies} / ${products.length}`}
          tone="purple"
        />
        <MetricCard
          label="Live Active Facilities"
          value={String(summary.liveFacilities)}
          tone="teal"
        />
        <MetricCard
          label="Active Product Exposure"
          value={formatKes(summary.totalExposure)}
          tone="orange"
        />
        <MetricCard
          label="Published Rule Versions"
          value={`${summary.versionsCount} versions`}
          tone="magenta"
        />
      </div>

      {/* Colour-Coded Product Family Cards */}
      <div className="grid gap-4 md:grid-cols-2">
        {products.map((p) => {
          const style = FAMILY_STYLES[p.family] || FAMILY_STYLES.WORKING_CAPITAL;
          const chips = parseRuleChips(p.rules_json);
          return (
            <div
              key={p.id}
              className={`flex flex-col justify-between rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-xs transition hover:shadow-md ${style.border}`}
            >
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className={`inline-flex h-7 w-7 items-center justify-center rounded-lg text-white ${style.accentBg}`}>
                      <Layers className="h-3.5 w-3.5" />
                    </span>
                    <Badge tone={style.badgeTone}>
                      {p.code} • v{p.version}
                    </Badge>
                  </div>
                  <Badge tone={p.status === 'ACTIVE' ? 'teal' : 'magenta'}>{p.status}</Badge>
                </div>

                <h3 className="mt-3 text-base font-extrabold text-[#310264]">{p.name}</h3>
                <p className="mt-0.5 text-xs text-[#5B4D72]">
                  Audience: <strong>{p.audience}</strong> • Structure: <strong>{p.structure}</strong>
                </p>

                {/* Pricing & Limits Grid (Monthly Interest + Processing, Access & Maintenance Fees) */}
                <div className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-3">
                  <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-2.5">
                    <div className="text-[10px] text-[#5B4D72]">Monthly Interest</div>
                    <div className="font-mono-num font-extrabold text-[#087F8C]">
                      {(Number(p.interest_rate_bps || 0) / 100).toFixed(2)}% / mo
                    </div>
                  </div>
                  <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-2.5">
                    <div className="text-[10px] text-[#5B4D72]">Processing Fee</div>
                    <div className="font-mono-num font-extrabold text-[#F86805]">
                      {(Number(p.fee_bps || 0) / 100).toFixed(2)}%
                    </div>
                  </div>
                  <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-2.5">
                    <div className="text-[10px] text-[#5B4D72]">Access Fee</div>
                    <div className="font-mono-num font-bold text-[#310264]">
                      {(Number(p.access_fee_bps || 0) / 100).toFixed(2)}%
                    </div>
                  </div>
                  <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-2.5">
                    <div className="text-[10px] text-[#5B4D72]">Maintenance Fee</div>
                    <div className="font-mono-num font-bold text-[#310264]">
                      {(Number(p.maintenance_fee_bps || 0) / 100).toFixed(2)}% / mo
                    </div>
                  </div>
                  <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-2.5">
                    <div className="text-[10px] text-[#5B4D72]">Min Limit</div>
                    <div className="font-mono-num font-bold text-[#310264]">{formatKes(p.min_amount_cents)}</div>
                  </div>
                  <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-2.5">
                    <div className="text-[10px] text-[#5B4D72]">Max Limit</div>
                    <div className="font-mono-num font-bold text-[#310264]">{formatKes(p.max_amount_cents)}</div>
                  </div>
                </div>

                {/* Human-Readable Policy Chips */}
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {chips.map((c) => (
                    <span
                      key={c}
                      className="inline-flex items-center gap-1 rounded-full bg-[#FAF5FD] px-2.5 py-0.5 text-[10px] font-semibold text-[#310264] border border-[#E6E0F0]"
                    >
                      <ShieldCheck className="h-2.5 w-2.5 text-[#9403AC]" /> {c}
                    </span>
                  ))}
                </div>
              </div>

              {/* Adoption Footer + Action Bar */}
              <div className="mt-4 space-y-3 border-t border-[#E6E0F0] pt-3">
                <div className="flex items-center justify-between text-[11px] text-[#5B4D72]">
                  <span>
                    Live Facilities: <strong className="text-[#310264]">{p.active_facility_count || 0}</strong>
                  </span>
                  <span>
                    Active Exposure:{' '}
                    <strong className="font-mono-num text-[#310264]">
                      {formatKes(p.active_exposure_cents || 0)}
                    </strong>
                  </span>
                </div>

                <div className={`grid gap-2 ${canEdit ? 'grid-cols-3' : 'grid-cols-2'}`}>
                  {canEdit && (
                    <button
                      type="button"
                      onClick={() => openEdit(p)}
                      className="inline-flex items-center justify-center gap-1 rounded-xl border border-[#E6E0F0] bg-white py-2 text-[11px] font-semibold text-[#310264] hover:bg-[#FAF5FD]"
                    >
                      <Edit3 className="h-3.5 w-3.5" /> Edit Pricing
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => openQuote(p)}
                    className="inline-flex items-center justify-center gap-1 rounded-xl border border-[#F86805]/40 bg-[#FFF7ED] py-2 text-[11px] font-semibold text-[#C84E00] hover:bg-[#F86805] hover:text-white transition"
                  >
                    <Calculator className="h-3.5 w-3.5" /> Quote Cost
                  </button>
                  <button
                    type="button"
                    onClick={() => openContract(p)}
                    className="rc-btn-primary inline-flex items-center justify-center gap-1 rounded-xl py-2 text-[11px] font-semibold"
                  >
                    <FileText className="h-3.5 w-3.5" /> Contract
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Pricing changes waiting for a second approver */}
      {pricingRequests.length > 0 && (
        <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5">
          <h2 className="mb-3 text-sm font-extrabold text-[#310264]">Pricing changes awaiting approval</h2>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[11px] font-bold uppercase text-[#5B4D72]">
                <tr>
                  <th className="px-3 py-2">Product</th>
                  <th className="px-3 py-2">Requested change</th>
                  <th className="px-3 py-2">Reason</th>
                  <th className="px-3 py-2">Requested by</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6E0F0]">
                {pricingRequests.map((r) => {
                  let changes: Record<string, unknown> = {};
                  try { changes = JSON.parse(r.changes_json); } catch { changes = {}; }
                  const own = r.requested_by === user?.userId && !pricingSelfOk;
                  // Show only what would change, as "before → after" in the units the editor uses.
                  const current = products.find((p) => p.id === r.product_id) || {};
                  const fields: Array<[string, string, unknown, unknown]> = [
                    ['Interest % / mo', 'interestRateBps', (current.interest_rate_bps ?? 0) / 100, changes.interestRateBps == null ? null : Number(changes.interestRateBps) / 100],
                    ['Processing fee %', 'feeBps', (current.fee_bps ?? 0) / 100, changes.feeBps == null ? null : Number(changes.feeBps) / 100],
                    ['Access fee %', 'accessFeeBps', (current.access_fee_bps ?? 0) / 100, changes.accessFeeBps == null ? null : Number(changes.accessFeeBps) / 100],
                    ['Maintenance fee %', 'maintenanceFeeBps', (current.maintenance_fee_bps ?? 0) / 100, changes.maintenanceFeeBps == null ? null : Number(changes.maintenanceFeeBps) / 100],
                    ['Min KES', 'minAmountKes', (current.min_amount_cents ?? 0) / 100, changes.minAmountKes ?? null],
                    ['Max KES', 'maxAmountKes', (current.max_amount_cents ?? 0) / 100, changes.maxAmountKes ?? null],
                    ['Status', 'status', current.status, changes.status ?? null],
                  ];
                  const diff = fields.filter(([, , before, after]) => after !== null && String(after) !== String(before));
                  return (
                    <tr key={r.id}>
                      <td className="px-3 py-2 font-mono-num font-bold text-[#310264]">{r.product_code}</td>
                      <td className="px-3 py-2 font-mono-num text-[11px] text-[#5B4D72]">
                        {r.status === 'PENDING'
                          ? diff.map(([label, , before, after]) => `${label}: ${String(before)} → ${String(after)}`).join(' · ') || 'No change from current pricing'
                          : Object.entries(changes).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}: ${String(v)}`).join(' · ')}
                      </td>
                      <td className="px-3 py-2 text-[#5B4D72]">{r.reason}</td>
                      <td className="px-3 py-2 text-[#5B4D72]">{r.requested_by_name}</td>
                      <td className="px-3 py-2">
                        <Badge tone={r.status === 'PENDING' ? 'orange' : r.status === 'APPROVED' ? 'teal' : 'magenta'}>{r.status}</Badge>
                      </td>
                      <td className="px-3 py-2 text-right">
                        {r.status === 'PENDING' && canApprove && !own && (
                          <span className="inline-flex gap-1">
                            <button type="button" onClick={() => decidePricing(r.id, 'APPROVE')} className="rounded-lg bg-[#087F8C] px-2 py-1 text-[10px] font-semibold text-white">Approve</button>
                            <button type="button" onClick={() => decidePricing(r.id, 'REJECT')} className="rounded-lg border border-[#E6E0F0] px-2 py-1 text-[10px] font-semibold text-[#9403AC]">Reject</button>
                          </span>
                        )}
                        {r.status === 'PENDING' && own && <span className="text-[10px] text-[#5B4D72]">Waiting for another approver</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Prospective Pricing Version Audit Trail */}
      <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#310264]">
            <History className="h-4 w-4 text-[#9403AC]" /> Prospective Pricing Version Audit Log
          </h2>
          <span className="text-[11px] text-[#5B4D72]">
            Changes apply prospectively to new facilities only
          </span>
        </div>
        {pricingHistory.length === 0 ? (
          <p className="text-xs text-[#5B4D72]">
            All products are on initial v1 baselines. Use <strong>Edit Pricing</strong> on any product card to publish a prospective version update.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[11px] font-bold uppercase text-[#5B4D72]">
                <tr>
                  <th className="px-3 py-2">Product Code</th>
                  <th className="px-3 py-2">Before</th>
                  <th className="px-3 py-2">After (Prospective)</th>
                  <th className="px-3 py-2">Rationale</th>
                  <th className="px-3 py-2">Timestamp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6E0F0]">
                {pricingHistory.map((h) => (
                  <tr key={h.id}>
                    <td className="px-3 py-2 font-mono-num font-bold text-[#310264]">{h.correlation_id}</td>
                    <td className="px-3 py-2 font-mono-num text-[11px] text-[#5B4D72]">{h.before_json}</td>
                    <td className="px-3 py-2 font-mono-num text-[11px] font-semibold text-[#087F8C]">{h.after_json}</td>
                    <td className="px-3 py-2 text-[#5B4D72]">{h.reason}</td>
                    <td className="px-3 py-2 font-mono-num text-[11px] text-[#5B4D72]">
                      {String(h.created_at || '').slice(0, 16).replace('T', ' ')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ==================== MODALS ==================== */}
      {/* 1. Prospective Pricing Editor Modal */}
      <Modal
        open={!!editProd}
        onClose={() => setEditProd(null)}
        title={editProd ? `Prospective Pricing Update — ${editProd.name}` : ''}
      >
        {editProd && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await apiFetch(`/credit/products/${editProd.id}/pricing`, {
                  method: 'PATCH',
                  body: JSON.stringify({
                    feeBps: Math.round(editForm.feePct * 100),
                    accessFeeBps: Math.round(editForm.accessFeePct * 100),
                    maintenanceFeeBps: Math.round(editForm.maintenanceFeePct * 100),
                    interestRateBps: Math.round(editForm.ratePct * 100),
                    minAmountKes: editForm.minAmountKes,
                    maxAmountKes: editForm.maxAmountKes,
                    status: editForm.status,
                    reason: editForm.reason,
                  }),
                });
                setEditProd(null);
                onNotify(`${editProd.code} pricing change sent for approval. It takes effect when another approver accepts it.`);
                onReload();
              } catch (err: unknown) {
                onError(err instanceof Error ? err.message : 'Pricing update failed');
              }
            }}
            className="space-y-3 text-xs"
          >
            <div className="rounded-xl border border-[#FE9A02]/50 bg-[#FFFBEB] p-3 text-[11px] text-[#9C5C00]">
              Once a second approver accepts it, this bumps <strong>{editProd.code}</strong> from <strong>v{editProd.version}</strong> to{' '}
              <strong>v{editProd.version + 1}</strong>. Interest is calculated <strong>monthly (% p.m.)</strong>. Existing active facilities remain unaffected.
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Monthly Interest (% / mo)</label>
                <NumberField
                  type="number"
                  step="0.05"
                  min={0}
                  value={editForm.ratePct}
                  onChange={(e) => setEditForm({ ...editForm, ratePct: Number(e.target.value) })}
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Processing Fee (%)</label>
                <NumberField
                  type="number"
                  step="0.05"
                  min={0}
                  value={editForm.feePct}
                  onChange={(e) => setEditForm({ ...editForm, feePct: Number(e.target.value) })}
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Access Fee (%)</label>
                <NumberField
                  type="number"
                  step="0.05"
                  min={0}
                  value={editForm.accessFeePct}
                  onChange={(e) => setEditForm({ ...editForm, accessFeePct: Number(e.target.value) })}
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Maintenance Fee (% / mo)</label>
                <NumberField
                  type="number"
                  step="0.05"
                  min={0}
                  value={editForm.maintenanceFeePct}
                  onChange={(e) => setEditForm({ ...editForm, maintenanceFeePct: Number(e.target.value) })}
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Min Limit (KES)</label>
                <NumberField
                  type="number"
                  min={500}
                  value={editForm.minAmountKes}
                  onChange={(e) => setEditForm({ ...editForm, minAmountKes: Number(e.target.value) })}
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Max Limit (KES)</label>
                <NumberField
                  type="number"
                  min={1000}
                  value={editForm.maxAmountKes}
                  onChange={(e) => setEditForm({ ...editForm, maxAmountKes: Number(e.target.value) })}
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Product Status</label>
              <select
                value={editForm.status}
                onChange={(e) => setEditForm({ ...editForm, status: e.target.value as 'ACTIVE' | 'PAUSED' })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
              >
                <option value="ACTIVE">ACTIVE</option>
                <option value="PAUSED">PAUSED</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Audit Rationale</label>
              <input
                required
                value={editForm.reason}
                onChange={(e) => setEditForm({ ...editForm, reason: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
              />
            </div>
            <button type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">
              <CheckCircle2 className="mr-1.5 inline h-4 w-4" /> Submit v{editProd.version + 1} for approval
            </button>
          </form>
        )}
      </Modal>

      {/* 2. Total-Cost Quotation Simulator Modal */}
      <Modal
        open={!!quoteProd}
        onClose={() => setQuoteProd(null)}
        title={quoteProd ? `Total-Cost Quote Simulator — ${quoteProd.name}` : ''}
      >
        {quoteProd && (() => {
          const months = quoteTenorDays / 30;
          const invalidTerm=quoteProd.family==='INDIVIDUAL_LOAN'&&![1,2,3].includes(months);
          const feeAmt = Math.round((quotePrincipalKes * Number(quoteProd.fee_bps || 0)) / 10000);
          const accessAmt = Math.round((quotePrincipalKes * Number(quoteProd.access_fee_bps || 0)) / 10000);
          const maintAmt = Math.round(quotePrincipalKes * (Number(quoteProd.maintenance_fee_bps || 0) / 10000) * months);
          const interestAmt = quoteProd.family==='INDIVIDUAL_LOAN'?Math.round(quotePrincipalKes*Number(quoteProd.interest_rate_bps)*months/100)/100:Math.round(
            quotePrincipalKes * (Number(quoteProd.interest_rate_bps || 0) / 10000) * months
          );
          const totalFeesAndInterest = feeAmt + accessAmt + maintAmt + interestAmt;
          const netDisbursed = quoteProd.family==='INDIVIDUAL_LOAN'?quotePrincipalKes-interestAmt:
            quoteProd.family === 'SALARY_ADVANCE' ? quotePrincipalKes - feeAmt - accessAmt : quotePrincipalKes;
          const totalRepay = quoteProd.family==='INDIVIDUAL_LOAN'?quotePrincipalKes:
            quoteProd.family === 'SALARY_ADVANCE'
              ? quotePrincipalKes + maintAmt + interestAmt
              : quotePrincipalKes + totalFeesAndInterest;
          const totalCostPct =
            quotePrincipalKes > 0 ? ((totalFeesAndInterest / quotePrincipalKes) * 100).toFixed(2) : '0.00';

          return (
            <div className="space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Principal Amount (KES)</label>
                  <NumberField
                    type="number"
                    min={1000}
                    value={quotePrincipalKes}
                    onChange={(e) => setQuotePrincipalKes(Number(e.target.value))}
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Tenor (Days — {months.toFixed(1)} mos)</label>
                  <NumberField
                    type="number"
                    min={quoteProd.family==='INDIVIDUAL_LOAN'?30:1}
                    max={quoteProd.family==='INDIVIDUAL_LOAN'?90:1095}
                    step={quoteProd.family==='INDIVIDUAL_LOAN'?30:1}
                    value={quoteTenorDays}
                    onChange={(e) => setQuoteTenorDays(Number(e.target.value))}
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
                  />
                </div>
              </div>

              {invalidTerm&&<p role="alert">Choose 30, 60 or 90 days for an individual loan quote.</p>}
              <div hidden={invalidTerm} className="rounded-2xl border border-[#E6E0F0] bg-[#FAF8FD] p-4 space-y-2">
                <div className="flex justify-between">
                  <span className="text-[#5B4D72]">Monthly Interest ({(Number(quoteProd.interest_rate_bps || 0) / 100).toFixed(2)}% p.m. × {months.toFixed(1)}m):</span>
                  <strong className="font-mono-num text-[#310264]">KES {interestAmt.toLocaleString()}</strong>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#5B4D72]">Processing Fee ({(Number(quoteProd.fee_bps || 0) / 100).toFixed(2)}%):</span>
                  <strong className="font-mono-num text-[#310264]">KES {feeAmt.toLocaleString()}</strong>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#5B4D72]">Access Fee ({(Number(quoteProd.access_fee_bps || 0) / 100).toFixed(2)}%):</span>
                  <strong className="font-mono-num text-[#310264]">KES {accessAmt.toLocaleString()}</strong>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#5B4D72]">Maintenance Fee ({(Number(quoteProd.maintenance_fee_bps || 0) / 100).toFixed(2)}% p.m.):</span>
                  <strong className="font-mono-num text-[#310264]">KES {maintAmt.toLocaleString()}</strong>
                </div>
                <div className="flex justify-between border-t border-[#E6E0F0] pt-2">
                  <span className="font-bold text-[#087F8C]">Net Customer Payout:</span>
                  <strong className="font-mono-num text-[#087F8C]">KES {netDisbursed.toLocaleString()}</strong>
                </div>
                <div className="flex justify-between">
                  <span className="font-bold text-[#310264]">Total Repayment Due:</span>
                  <strong className="font-mono-num text-sm text-[#F86805]">KES {totalRepay.toLocaleString()}</strong>
                </div>
                <div className="flex justify-between text-[11px] text-[#5B4D72]">
                  <span>Total Cost of Credit (% of Principal):</span>
                  <strong className="font-mono-num">{totalCostPct}%</strong>
                </div>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* 3. Dynamic Printable Contract & Offer Letter Modal */}
      <Modal
        open={!!contractProd}
        onClose={() => setContractProd(null)}
        title={contractProd ? `Contract & Offer Generator — ${contractProd.code}` : ''}
      >
        {contractProd && (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-3 gap-2">
              <select
                value={contractTemplate}
                onChange={(e) => setContractTemplate(e.target.value as any)}
                className="rounded-xl border border-[#E6E0F0] px-2.5 py-2 font-semibold text-[#310264]"
              >
                <option value="OFFER_LETTER">Facility Offer Letter</option>
                {contractProd.family!=='INDIVIDUAL_LOAN'&&<option value="EMPLOYER_MANDATE">Employer Payroll Mandate</option>}
                <option value="FACILITY_AGREEMENT">Master Facility Agreement</option>
              </select>
              <select
                value={selectedContractParty ? contractObligorKey : ''}
                onChange={(e) => setContractObligorKey(e.target.value)}
                className="rounded-xl border border-[#E6E0F0] px-2.5 py-2"
              >
                <option value="" disabled>Select a registered borrower</option>
                <optgroup label="SMEs & Employers">
                  {contractProd.family!=='INDIVIDUAL_LOAN'&&smes.map((s) => (
                    <option key={s.id} value={`SME:${s.id}`}>
                      {s.legal_name}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="Individuals">
                  {contractProd.family==='INDIVIDUAL_LOAN'&&individuals.map((i) => (
                    <option key={i.id} value={`IND:${i.id}`}>
                      {i.full_name}
                    </option>
                  ))}
                </optgroup>
              </select>
              <NumberField
                type="number"
                value={contractAmountKes}
                onChange={(e) => setContractAmountKes(Number(e.target.value))}
                className="rounded-xl border border-[#E6E0F0] px-2.5 py-2 font-mono-num"
              />
            </div>

            <div className="rounded-2xl border-2 border-[#310264]/20 bg-[#FAF8FD] p-4 space-y-2">
              <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-2">
                <span className="font-display font-extrabold text-[#310264]">
                  MKASH — {contractTemplate.replace(/_/g, ' ')}
                </span>
                <span className="font-mono-num text-[10px] font-bold text-[#9403AC]">
                  {contractProd.code} v{contractProd.version}
                </span>
              </div>
              {selectedContractParty ? <>
              <div><strong>Obligor:</strong> {selectedContractParty.name} ({selectedContractParty.type})</div>
              <div><strong>Registration / ID:</strong> {selectedContractParty.reg}</div>
              <div><strong>Primary Contact:</strong> {selectedContractParty.contact}</div>
              </> : <p role="alert">Select a registered borrower to prepare this document.</p>}
              <div><strong>Facility Limit:</strong> <span className="font-mono-num font-bold text-[#310264]">KES {contractAmountKes.toLocaleString()}</span></div>
              {contractProd.family==='INDIVIDUAL_LOAN'&&<>
                <label>Term in months <select value={term} onChange={e=>setTerm(Number(e.target.value))}>{[1,2,3].map(n=><option key={n}>{n}</option>)}</select></label>
                <IndividualQuote amount={Math.round(contractAmountKes*100)} rate={contractProd.interest_rate_bps} days={term*30}/>
              </>}
              <div><strong>Pricing Schedule:</strong> {(Number(contractProd.interest_rate_bps || 0) / 100).toFixed(2)}% p.m. (monthly) • Processing Fee {(Number(contractProd.fee_bps || 0) / 100).toFixed(2)}% • Access Fee {(Number(contractProd.access_fee_bps || 0) / 100).toFixed(2)}% • Maintenance Fee {(Number(contractProd.maintenance_fee_bps || 0) / 100).toFixed(2)}% p.m.</div>
              <div><strong>Governing Law & Currency:</strong> Republic of Kenya • Kenya Shillings (KES)</div>
              <div className="pt-1 text-[11px] text-[#5B4D72]">
                <strong>Policy Clauses:</strong> {parseRuleChips(contractProd.rules_json).join(' • ')}
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={!selectedContractParty||contractAmountKes*100<contractProd.min_amount_cents||contractAmountKes*100>contractProd.max_amount_cents}
                onClick={() => window.print()}
                className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 font-semibold"
              >
                <Printer className="h-3.5 w-3.5" /> Print / Save PDF
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};
