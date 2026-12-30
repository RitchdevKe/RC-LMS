import { hasMinimum } from '../../utils/loanTerms';
import {IndividualQuote} from './IndividualQuote';
import {ProductForm, LOAN_TYPES} from './ProductForm';
import { NumberField } from '../../components/common/NumberField';
import React, { useMemo, useState } from 'react';
import { useInitiatorMayApprove } from '../../hooks/useApprovalControls';
import {
  Calculator,
  Edit3,
  Plus,
  Trash2,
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

/** SME loans charge the maintenance fee once per loan. */
const oneFee = (family: string) => ['WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE'].includes(family);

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
    border: 'border-t-4 border-t-[#17803A]',
    badgeTone: 'teal',
    accentBg: 'bg-[#17803A]',
  },
  PAYROLL_FINANCING: {
    border: 'border-t-4 border-t-[#0149C5]',
    badgeTone: 'purple',
    accentBg: 'bg-[#0149C5]',
  },
  WORKING_CAPITAL: {
    border: 'border-t-4 border-t-[#162E6E]',
    badgeTone: 'purple',
    accentBg: 'bg-[#162E6E]',
  },
  DIGITAL_INFRASTRUCTURE: {
    border: 'border-t-4 border-t-[#1F9D45]',
    badgeTone: 'orange',
    accentBg: 'bg-[#0B8BE8]',
  },
};

function parseRuleChips(rulesJson: string): string[] {
  try {
    const r = JSON.parse(rulesJson || '{}');
    const chips: string[] = [];
    if (['ONE_THIRD_NET_SALARY','FIXED_NET_PAY_BANDS'].includes(r.capRule)) chips.push('Fixed net pay bands');
    if (Array.isArray(r.windowDays)) chips.push(`Window: ${r.windowDays[0]}th–${r.windowDays[1]}th`);
    if (r.obligor === 'EMPLOYER') chips.push('Employer Obligor');
    if (r.autoApprove) chips.push('Auto-Approved');
    if (r.maturityRule === 'EARLIEST_OF_30D_24TH_NEXT_PAYROLL')
      chips.push('Principal and interest due in 30 days');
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
  const canAdd = caps ? caps.canAdd : true;
  const canDelete = caps ? caps.canDelete : true;
  const products = productsData.products || [];
  const pricingHistory = productsData.pricingHistory || [];
  const pricingRequests = productsData.pricingRequests || [];
  const canApprove = caps ? caps.canApprove : false;
  const decidePricing = async (id: string, decision: 'APPROVE' | 'REJECT') => {
    const note = decision === 'REJECT' ? window.prompt('Reason for rejecting this product change?') : '';
    if (note === null) return;
    try {
      const res = await apiFetch<{ pendingApproval?: boolean; message?: string }>(`/credit/products/pricing-requests/${id}/decide`, { method: 'POST', body: JSON.stringify({ decision, note: note || undefined }) });
      onNotify(res?.pendingApproval ? res.message || 'Approval recorded.' : decision === 'APPROVE' ? 'Product change approved.' : 'Product change rejected.');
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Product decision failed');
      onReload();
    }
  };
  const deleteProduct = async (p: any) => {
    const reason = window.prompt(`Why should ${p.name} be deleted? It is removed for good once approved.`)?.trim();
    if (!reason) return;
    try {
      await apiFetch(`/credit/products/${p.id}`, { method: 'DELETE', body: JSON.stringify({ reason }) });
      onNotify(`Deleting ${p.name} was sent for approval.`);
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'The product could not be deleted');
    }
  };
  const smes = productsData.smes || [];
  const individuals = productsData.individuals || [];

  // Product being edited, or 'new' while registering one
  const [editProd, setEditProd] = useState<any | 'new' | null>(null);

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

  const openQuote = (p: any) => {
    setQuoteProd(p);
    const minK = hasMinimum(p.family) ? Math.round(Number(p.min_amount_cents || 0) / 100) : 0;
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
          <h1 className="font-display text-xl font-extrabold text-[#162E6E]">
            Loan Products
          </h1>
          <p className="text-xs text-[#4A5878]">
            Register, price, pause and delete loan products. Changes take effect once approved.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
        {canAdd && (
          <button type="button" onClick={() => setEditProd('new')} className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold">
            <Plus className="h-4 w-4" /> Register Product
          </button>
        )}
        {products[0] && (
          <button
            type="button"
            onClick={() => openQuote(products[0])}
            className="rc-btn-orange inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold"
          >
            <Calculator className="h-4 w-4" /> Quote Simulator
          </button>
        )}
        </div>
      </div>

      {/* 4 Lean Product KPIs */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard
          label="Active Products"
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
              className={`flex flex-col justify-between rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-xs transition hover:shadow-md ${style.border}`}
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
                  <span className="flex gap-1">
                    {Boolean(p.is_default) && <Badge tone="purple">STANDARD</Badge>}
                    <Badge tone={p.status === 'ACTIVE' ? 'teal' : 'magenta'}>{p.status}</Badge>
                  </span>
                </div>

                <h3 className="mt-3 text-base font-extrabold text-[#162E6E]">{p.name}</h3>
                <p className="mt-0.5 text-xs text-[#4A5878]">
                  Audience: <strong>{p.audience}</strong> • Structure: <strong>{p.structure}</strong>
                </p>

                {/* Pricing & Limits Grid (Monthly Interest + Processing, Access & Maintenance Fees) */}
                <div className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-3">
                  <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-2.5">
                    <div className="text-[10px] text-[#4A5878]">Monthly Interest</div>
                    <div className="font-mono-num font-extrabold text-[#17803A]">
                      {(Number(p.interest_rate_bps || 0) / 100).toFixed(2)}% / mo
                    </div>
                  </div>
                  <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-2.5">
                    <div className="text-[10px] text-[#4A5878]">Processing Fee</div>
                    <div className="font-mono-num font-extrabold text-[#0149C5]">
                      {(Number(p.fee_bps || 0) / 100).toFixed(2)}%
                    </div>
                  </div>
                  <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-2.5">
                    <div className="text-[10px] text-[#4A5878]">Access Fee</div>
                    <div className="font-mono-num font-bold text-[#162E6E]">
                      {(Number(p.access_fee_bps || 0) / 100).toFixed(2)}%
                    </div>
                  </div>
                  <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-2.5">
                    <div className="text-[10px] text-[#4A5878]">Maintenance Fee</div>
                    <div className="font-mono-num font-bold text-[#162E6E]">
                      {(Number(p.maintenance_fee_bps || 0) / 100).toFixed(2)}%{oneFee(p.family) ? ' once' : ' / mo'}
                    </div>
                  </div>
                  <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-2.5">
                    <div className="text-[10px] text-[#4A5878]">Min Limit</div>
                    <div className="font-mono-num font-bold text-[#162E6E]">{hasMinimum(p.family) ? formatKes(p.min_amount_cents) : 'No minimum'}</div>
                  </div>
                  <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-2.5">
                    <div className="text-[10px] text-[#4A5878]">Max Limit</div>
                    <div className="font-mono-num font-bold text-[#162E6E]">{formatKes(p.max_amount_cents)}</div>
                  </div>
                </div>

                {/* Human-Readable Policy Chips */}
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {chips.map((c) => (
                    <span
                      key={c}
                      className="inline-flex items-center gap-1 rounded-full bg-[#F1F6FF] px-2.5 py-0.5 text-[10px] font-semibold text-[#162E6E] border border-[#DCE4F2]"
                    >
                      <ShieldCheck className="h-2.5 w-2.5 text-[#0149C5]" /> {c}
                    </span>
                  ))}
                </div>
              </div>

              {/* Adoption Footer + Action Bar */}
              <div className="mt-4 space-y-3 border-t border-[#DCE4F2] pt-3">
                <div className="flex items-center justify-between text-[11px] text-[#4A5878]">
                  <span>
                    Live Facilities: <strong className="text-[#162E6E]">{p.active_facility_count || 0}</strong>
                  </span>
                  <span>
                    Active Exposure:{' '}
                    <strong className="font-mono-num text-[#162E6E]">
                      {formatKes(p.active_exposure_cents || 0)}
                    </strong>
                  </span>
                </div>

                <div className="flex flex-wrap gap-2 [&>button]:grow [&>button]:px-3">
                  {canEdit && (
                    <button
                      type="button"
                      onClick={() => setEditProd(p)}
                      className="inline-flex items-center justify-center gap-1 rounded-xl border border-[#DCE4F2] bg-white py-2 text-[11px] font-semibold text-[#162E6E] hover:bg-[#F1F6FF]"
                    >
                      <Edit3 className="h-3.5 w-3.5" /> Edit
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => openQuote(p)}
                    className="inline-flex items-center justify-center gap-1 rounded-xl border border-[#F59E0B]/40 bg-[#FFF7ED] py-2 text-[11px] font-semibold text-[#B54708] hover:bg-[#F59E0B] hover:text-white transition"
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
                  {canDelete && (
                    <button
                      type="button"
                      disabled={Boolean(p.delete_blocker)}
                      onClick={() => deleteProduct(p)}
                      className="inline-flex items-center justify-center gap-1 rounded-xl border border-[#B42318]/35 bg-white py-2 text-[11px] font-semibold text-[#B42318] hover:bg-[#FEF3F2] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" /> Delete
                    </button>
                  )}
                </div>
                {canDelete && p.delete_blocker && <p className="text-[11px] text-[#4A5878]">{p.delete_blocker}</p>}
              </div>
            </div>
          );
        })}
      </div>

      {/* Pricing changes waiting for a second approver */}
      {pricingRequests.length > 0 && (
        <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5">
          <h2 className="mb-3 text-sm font-extrabold text-[#162E6E]">Product changes and approvals</h2>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[11px] font-bold uppercase text-[#4A5878]">
                <tr>
                  <th className="px-3 py-2">Product</th>
                  <th className="px-3 py-2">Requested change</th>
                  <th className="px-3 py-2">Reason</th>
                  <th className="px-3 py-2">Requested by</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DCE4F2]">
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
                    ['Name', 'name', current.name, changes.name ?? null],
                    ['Structure', 'structure', current.structure, changes.structure ?? null],
                    ['Standard', 'isDefault', current.is_default ? 'Yes' : 'No', changes.isDefault ? 'Yes' : null],
                  ];
                  const diff = fields.filter(([, , before, after]) => after !== null && String(after) !== String(before));
                  return (
                    <tr key={r.id}>
                      <td className="px-3 py-2 font-mono-num font-bold text-[#162E6E]">{r.product_code}</td>
                      <td className="px-3 py-2 font-mono-num text-[11px] text-[#4A5878]">
                        {r.status === 'PENDING'
                          ? changes.action === 'DELETE' ? `Delete ${String(changes.name)}`
                            : changes.action === 'CREATE' ? `Register ${String(changes.name)} (${LOAN_TYPES[String(changes.family)]?.label}): ` + fields.filter(([label, , , after]) => after !== null && label !== 'Name').map(([label, , , after]) => `${label}: ${String(after)}`).join(' · ')
                            : diff.map(([label, , before, after]) => `${label}: ${String(before)} → ${String(after)}`).join(' · ') || 'No change from current terms'
                          : Object.entries(changes).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}: ${String(v)}`).join(' · ')}
                      </td>
                      <td className="px-3 py-2 text-[#4A5878]">{r.reason}</td>
                      <td className="px-3 py-2 text-[#4A5878]">{r.requested_by_name}</td>
                      <td className="px-3 py-2">
                        <Badge tone={r.status === 'PENDING' ? 'orange' : r.status === 'APPROVED' ? 'teal' : 'magenta'}>{r.status}</Badge>
                      </td>
                      <td className="px-3 py-2 text-right">
                        {r.status === 'PENDING' && canApprove && !own && (
                          <span className="inline-flex gap-1">
                            <button type="button" onClick={() => decidePricing(r.id, 'APPROVE')} className="rounded-lg bg-[#17803A] px-2 py-1 text-[10px] font-semibold text-white">Approve</button>
                            <button type="button" onClick={() => decidePricing(r.id, 'REJECT')} className="rounded-lg border border-[#DCE4F2] px-2 py-1 text-[10px] font-semibold text-[#0149C5]">Reject</button>
                          </span>
                        )}
                        {r.status === 'PENDING' && own && <span className="text-[10px] text-[#4A5878]">Waiting for another approver</span>}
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
      <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#162E6E]">
            <History className="h-4 w-4 text-[#0149C5]" /> Prospective Pricing Version Audit Log
          </h2>
          <span className="text-[11px] text-[#4A5878]">
            Changes apply prospectively to new facilities only
          </span>
        </div>
        {pricingHistory.length === 0 ? (
          <p className="text-xs text-[#4A5878]">
            All products are on initial v1 baselines. Use <strong>Edit</strong> on any product card to publish a prospective version update.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[11px] font-bold uppercase text-[#4A5878]">
                <tr>
                  <th className="px-3 py-2">Product Code</th>
                  <th className="px-3 py-2">Before</th>
                  <th className="px-3 py-2">After (Prospective)</th>
                  <th className="px-3 py-2">Rationale</th>
                  <th className="px-3 py-2">Timestamp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DCE4F2]">
                {pricingHistory.map((h) => (
                  <tr key={h.id}>
                    <td className="px-3 py-2 font-mono-num font-bold text-[#162E6E]">{h.correlation_id}</td>
                    <td className="px-3 py-2 font-mono-num text-[11px] text-[#4A5878]">{h.before_json}</td>
                    <td className="px-3 py-2 font-mono-num text-[11px] font-semibold text-[#17803A]">{h.after_json}</td>
                    <td className="px-3 py-2 text-[#4A5878]">{h.reason}</td>
                    <td className="px-3 py-2 font-mono-num text-[11px] text-[#4A5878]">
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
      {/* 1. Register or edit a product */}
      {editProd && (
        <ProductForm product={editProd === 'new' ? undefined : editProd} products={products} close={() => setEditProd(null)}
          done={(message) => { setEditProd(null); onNotify(message); onReload(); }} />
      )}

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
          const maintAmt = Math.round(quotePrincipalKes * (Number(quoteProd.maintenance_fee_bps || 0) / 10000) * (oneFee(quoteProd.family) ? 1 : months));
          const interestAmt = quoteProd.family==='INDIVIDUAL_LOAN'?Math.round(quotePrincipalKes*Number(quoteProd.interest_rate_bps)*months/100)/100:Math.round(
            quotePrincipalKes * (Number(quoteProd.interest_rate_bps || 0) / 10000) * months
          );
          const totalFeesAndInterest = feeAmt + accessAmt + maintAmt + interestAmt;
          const netDisbursed = quoteProd.family==='INDIVIDUAL_LOAN'?quotePrincipalKes-interestAmt:
            quoteProd.family === 'SALARY_ADVANCE' || oneFee(quoteProd.family) ? quotePrincipalKes - feeAmt - accessAmt : quotePrincipalKes;
          const totalRepay = quoteProd.family==='INDIVIDUAL_LOAN'?quotePrincipalKes:
            quoteProd.family === 'SALARY_ADVANCE' || oneFee(quoteProd.family)
              ? quotePrincipalKes + maintAmt + interestAmt
              : quotePrincipalKes + totalFeesAndInterest;
          const totalCostPct =
            quotePrincipalKes > 0 ? ((totalFeesAndInterest / quotePrincipalKes) * 100).toFixed(2) : '0.00';

          return (
            <div className="space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Principal Amount (KES)</label>
                  <NumberField
                    type="number"
                    min={1000}
                    value={quotePrincipalKes}
                    onChange={(e) => setQuotePrincipalKes(Number(e.target.value))}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Tenor (Days — {months.toFixed(1)} mos)</label>
                  <NumberField
                    type="number"
                    min={quoteProd.family==='INDIVIDUAL_LOAN'?30:1}
                    max={quoteProd.family==='INDIVIDUAL_LOAN'?90:1095}
                    step={quoteProd.family==='INDIVIDUAL_LOAN'?30:1}
                    value={quoteTenorDays}
                    onChange={(e) => setQuoteTenorDays(Number(e.target.value))}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                  />
                </div>
              </div>

              {invalidTerm&&<p role="alert">Choose 30, 60 or 90 days for an individual loan quote.</p>}
              <div hidden={invalidTerm} className="rounded-2xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 space-y-2">
                <div className="flex justify-between">
                  <span className="text-[#4A5878]">Monthly Interest ({(Number(quoteProd.interest_rate_bps || 0) / 100).toFixed(2)}% p.m. × {months.toFixed(1)}m):</span>
                  <strong className="font-mono-num text-[#162E6E]">KES {interestAmt.toLocaleString()}</strong>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#4A5878]">Processing Fee ({(Number(quoteProd.fee_bps || 0) / 100).toFixed(2)}%):</span>
                  <strong className="font-mono-num text-[#162E6E]">KES {feeAmt.toLocaleString()}</strong>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#4A5878]">Access Fee ({(Number(quoteProd.access_fee_bps || 0) / 100).toFixed(2)}%):</span>
                  <strong className="font-mono-num text-[#162E6E]">KES {accessAmt.toLocaleString()}</strong>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#4A5878]">Maintenance Fee ({(Number(quoteProd.maintenance_fee_bps || 0) / 100).toFixed(2)}%{oneFee(quoteProd.family) ? ' once' : ' p.m.'}):</span>
                  <strong className="font-mono-num text-[#162E6E]">KES {maintAmt.toLocaleString()}</strong>
                </div>
                <div className="flex justify-between border-t border-[#DCE4F2] pt-2">
                  <span className="font-bold text-[#17803A]">Net Customer Payout:</span>
                  <strong className="font-mono-num text-[#17803A]">KES {netDisbursed.toLocaleString()}</strong>
                </div>
                <div className="flex justify-between">
                  <span className="font-bold text-[#162E6E]">Total Repayment Due:</span>
                  <strong className="font-mono-num text-sm text-[#0149C5]">KES {totalRepay.toLocaleString()}</strong>
                </div>
                <div className="flex justify-between text-[11px] text-[#4A5878]">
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
                className="rounded-xl border border-[#DCE4F2] px-2.5 py-2 font-semibold text-[#162E6E]"
              >
                <option value="OFFER_LETTER">Facility Offer Letter</option>
                {contractProd.family!=='INDIVIDUAL_LOAN'&&<option value="EMPLOYER_MANDATE">Employer Payroll Mandate</option>}
                <option value="FACILITY_AGREEMENT">Master Facility Agreement</option>
              </select>
              <select
                value={selectedContractParty ? contractObligorKey : ''}
                onChange={(e) => setContractObligorKey(e.target.value)}
                className="rounded-xl border border-[#DCE4F2] px-2.5 py-2"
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
                className="rounded-xl border border-[#DCE4F2] px-2.5 py-2 font-mono-num"
              />
            </div>

            <div className="rounded-2xl border-2 border-[#162E6E]/20 bg-[#F7F9FE] p-4 space-y-2">
              <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-2">
                <span className="font-display font-extrabold text-[#162E6E]">
                  MKASH — {contractTemplate.replace(/_/g, ' ')}
                </span>
                <span className="font-mono-num text-[10px] font-bold text-[#0149C5]">
                  {contractProd.code} v{contractProd.version}
                </span>
              </div>
              {selectedContractParty ? <>
              <div><strong>Obligor:</strong> {selectedContractParty.name} ({selectedContractParty.type})</div>
              <div><strong>Registration / ID:</strong> {selectedContractParty.reg}</div>
              <div><strong>Primary Contact:</strong> {selectedContractParty.contact}</div>
              </> : <p role="alert">Select a registered borrower to prepare this document.</p>}
              <div><strong>Facility Limit:</strong> <span className="font-mono-num font-bold text-[#162E6E]">KES {contractAmountKes.toLocaleString()}</span></div>
              {contractProd.family==='INDIVIDUAL_LOAN'&&<>
                <label>Term in months <select value={term} onChange={e=>setTerm(Number(e.target.value))}>{[1,2,3].map(n=><option key={n}>{n}</option>)}</select></label>
                <IndividualQuote amount={Math.round(contractAmountKes*100)} rate={contractProd.interest_rate_bps} days={term*30}/>
              </>}
              <div><strong>Pricing Schedule:</strong> {(Number(contractProd.interest_rate_bps || 0) / 100).toFixed(2)}% p.m. (monthly) • Processing Fee {(Number(contractProd.fee_bps || 0) / 100).toFixed(2)}% • Access Fee {(Number(contractProd.access_fee_bps || 0) / 100).toFixed(2)}% • Maintenance Fee {(Number(contractProd.maintenance_fee_bps || 0) / 100).toFixed(2)}%{oneFee(contractProd.family) ? ' once per loan' : ' p.m.'}</div>
              <div><strong>Governing Law & Currency:</strong> Republic of Kenya • Kenya Shillings (KES)</div>
              <div className="pt-1 text-[11px] text-[#4A5878]">
                <strong>Policy Clauses:</strong> {parseRuleChips(contractProd.rules_json).join(' • ')}
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={!selectedContractParty||contractAmountKes<=0||(hasMinimum(contractProd.family)&&contractAmountKes*100<contractProd.min_amount_cents)||contractAmountKes*100>contractProd.max_amount_cents}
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
