import { TenorField } from '../../components/common/TenorField';
import { hasMinimum, tenorLabel } from '../../utils/loanTerms';
import { ApplicationRepaymentDay } from '../../components/InstalmentPlan';
import { hasRepaymentDay, LoanRepaymentDay, canBackdate, LoanDateField, LoanTermsFields, PayoutNote, TERMS_NOTE, termsBody, termsText, type LoanTerms } from './LoanDateField';
import { ceiling, PayrollQuote } from '../../components/PayrollQuote';
import {IndividualQuote} from './IndividualQuote';
import { NumberField } from '../../components/common/NumberField';
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calculator,
  CheckCircle2,
  FileText,
  Gavel,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { MetricCard } from '../../components/common/MetricCard';
import { Modal } from '../../components/common/Modal';
import { RiskScoringLab } from './RiskScoringLab';

interface CreditModuleProps {
  activeNav: string;
  user?: AuthUser;
  openApprovals?:()=>void;
  creditStart?:{id:string;family:string};clearStart?:()=>void;
  creditData: { applications: any[]; smes: any[]; individuals: any[] };
  onReload: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

const CONDITIONS_PRESETS = [
  'Perfected BRS CR12 & Board Resolution',
  'Signed Employer Payroll Undertaking',
  'Valid CA Kenya ISP Licence Proof',
  '6-Month Certified Bank / M-Pesa Statements',
  'Personal Guarantee by Majority Director',
  'Comprehensive Asset Insurance Endorsement',
];

function isScorecardApplicable(productFamily?: string | null): boolean {
  return productFamily === 'WORKING_CAPITAL' || productFamily === 'DIGITAL_INFRASTRUCTURE';
}

function appTone(status: string): 'teal' | 'orange' | 'magenta' | 'purple' {
  if (status === 'APPROVED' || status === 'DISBURSED' || status === 'PASS' || status === 'FULLY_SECURED') return 'teal';
  if (
    status === 'SUBMITTED' ||
    status === 'UNDERWRITING' ||
    status === 'CONDITIONALLY_APPROVED' ||
    status === 'TIGHT_DSCR' ||
    status === 'PROVISIONAL'
  )
    return 'orange';
  if (status === 'DECLINED' || status === 'FAIL' || status === 'REVIEW_70PCT_ARR_CAP') return 'magenta';
  return 'purple';
}

function authorityTierFor(amountCents: number): { label: string; tone: 'teal' | 'orange' | 'purple' } {
  const kes = amountCents / 100;
  if (kes <= 2_000_000) return { label: 'Credit Officer (≤ 2M)', tone: 'teal' };
  if (kes <= 10_000_000) return { label: 'Head of Credit (≤ 10M)', tone: 'orange' };
  return { label: 'Credit Committee (> 10M)', tone: 'purple' };
}

// Applications are graded by underwriting; until then there is no score to show.
const scoreLabel = (a: { risk_score?: number | null; risk_grade?: string | null }) =>
  a.risk_score === null || a.risk_score === undefined ? 'Not scored yet' : `${a.risk_score} (${a.risk_grade ?? '—'})`;

export const CreditModule: React.FC<CreditModuleProps> = ({
  activeNav,
  user,
  creditData,creditStart,clearStart,openApprovals,
  onReload,
  onNotify,
  onError,
}) => {
  const caps = user?.access?.capabilities;
  const canAdd = caps ? caps.canAdd : true;
  const canEdit = caps ? caps.canEdit : true;
  const canApprove = caps ? caps.canApprove : true;
  const sub = activeNav.split(':')[1] || 'applications';
  const apps = creditData.applications || [];
  const smes = creditData.smes || [];
  const individuals = creditData.individuals || [];

  // Assessments queue state
  const [search, setSearch] = useState('');
  const [stageFilter, setStageFilter] = useState('ALL');
  const [productFilter, setProductFilter] = useState('ALL');
  const [selectedAppId, setSelectedAppId] = useState<string>('');

  // New application origination modal
  const category=(s:any)=>!s.working_capital_enabled?'EMPLOYER':s.payroll_financing_enabled||s.salary_advance_enabled?'BOTH':'SME';
  const [group,setGroup]=useState('BOTH');
  const [newAppOpen, setNewAppOpen] = useState(false);
  const [payrollLimit, setPayrollLimit] = useState('');
  const [appForm, setAppForm] = useState({
    borrowerType: 'SME' as 'SME' | 'INDIVIDUAL',
    borrowerId: '',
    productId: '',
    productFamily: 'WORKING_CAPITAL' as
      | 'INDIVIDUAL_LOAN'
      | 'SALARY_ADVANCE'
      | 'PAYROLL_FINANCING'
      | 'WORKING_CAPITAL'
      | 'DIGITAL_INFRASTRUCTURE',
    structure: 'TERM' as 'TERM' | 'REVOLVING' | 'ADVANCE',
    requestedAmountKes: 0,
    tenorDays: 0,
    tenorMonths: undefined as number | undefined,
    repaymentDay: undefined as number | undefined,
    purpose: '',
    monthlyRevenueKes: 0,
    monthlyExpenseKes: 0,
    drrKes: 0,
    mrrKes: 0,
    arrKes: 0,
    collateralSummary: '',
    technicalNotes: '',
  });

  // Committee Decision Modal state
  const [decisionModal, setDecisionModal] = useState<any | null>(null);
  const [rationale, setRationale] = useState('Cash flow, KYB/KYC, and collateral verified per MKASH credit policy.');
  const [disburseImmediately, setDisburseImmediately] = useState(true);
  const [loanDate, setLoanDate] = useState('');
  const [loanTerms, setLoanTerms] = useState<LoanTerms>({});
  const [newTerms, setNewTerms] = useState<LoanTerms>({});
  const [loanDay, setLoanDay] = useState<number | undefined>();
  useEffect(() => { setLoanTerms(termsText(decisionModal?.terms)); setLoanDay(decisionModal?.repayment_day ?? undefined); }, [decisionModal?.id]);
  // Each product's own limits, so the form checks the same minimum and maximum as the server.
  const [products, setProducts] = useState<Array<{ id: string; name: string; family: string; structure: string; status: string; is_default: number;
    version: number; fee_bps:number; interest_rate_bps: number; min_amount_cents: number; max_amount_cents: number }>>([]);
  useEffect(() => {
    apiFetch<{ products: typeof products }>('/credit/products').then((d) => setProducts(d.products || [])).catch(() => undefined);
  }, []);
  const [selectedConditions, setSelectedConditions] = useState<string[]>([]);

  // Default selected application
  useEffect(() => {
    if ((!selectedAppId || !apps.some((a) => a.id === selectedAppId)) && apps[0]) {
      setSelectedAppId(apps[0].id);
    }
  }, [apps, selectedAppId]);

  const individual=group==='INDIVIDUAL';
  const borrowers=individual?individuals:smes.filter(s=>category(s)===group);
  const company=individual?null:borrowers.find(s=>s.id===appForm.borrowerId);
  const offered=(family:string)=>products.filter(p=>p.family===family&&p.status!=='PAUSED');
  const choose=(next:string,id?:string,family?:string,productId?:string)=>{
    const person=next==='INDIVIDUAL';
    const items=person?individuals:smes.filter(s=>category(s)===next);
    const borrower=id?items.find(s=>s.id===id):items[0];
    setGroup(next);
    const pf=family==='PAYROLL_FINANCING'||next==='EMPLOYER';
    const limit=pf ? borrower?.payrollLimits?.[0] : null;
    setPayrollLimit(limit?.id||'');
    const type=person?'INDIVIDUAL_LOAN':pf?'PAYROLL_FINANCING':'WORKING_CAPITAL';
    const pick=offered(type).find(p=>p.id===productId)||offered(type).find(p=>p.is_default)||offered(type)[0];
    setAppForm(prev=>({...prev,borrowerType:person?'INDIVIDUAL':'SME',borrowerId:borrower?.id||'',
      productFamily:type,productId:pick?.id||'',
      structure:pf||pick?.structure==='REVOLVING'?'REVOLVING':'TERM',requestedAmountKes:pf?ceiling(borrower?.confirmedPayrollCents,limit?.fee_bps??pick?.fee_bps,limit?.available)/100:0,tenorDays:person||pf?30:180,tenorMonths:person||pf?undefined:6,repaymentDay:undefined,purpose:'',monthlyRevenueKes:0,monthlyExpenseKes:0}));
  };
  useEffect(()=>{
    if(!creditStart||!smes.length)return;
    const s=smes.find(x=>x.id===creditStart.id);
    if(s&&canAdd){choose(category(s),s.id,creditStart.family);setNewAppOpen(true)}
    else onError('This borrower is no longer available.');
    clearStart?.();
  },[creditStart,smes]);
  // Products can finish loading after the form opens, so fall back to the standard one.
  const product=offered(appForm.productFamily).find(p=>p.id===appForm.productId)||offered(appForm.productFamily).find(p=>p.is_default)||offered(appForm.productFamily)[0];
  const selectedLimit=company?.payrollLimits?.find((f:any)=>f.id===payrollLimit);
  const minKes=appForm.productFamily==='PAYROLL_FINANCING'?0.01:product&&hasMinimum(product.family)?product.min_amount_cents/100:0.01;
  const maxKes=appForm.productFamily==='PAYROLL_FINANCING'?Math.min(ceiling(company?.confirmedPayrollCents,selectedLimit?.fee_bps??product?.fee_bps,selectedLimit?.available),product?.max_amount_cents??Infinity)/100:product?product.max_amount_cents/100:undefined;
  const ownTerms=company&&product&&canBackdate({product_family:appForm.productFamily,borrower_type:appForm.borrowerType})?company.loanTerms?.[product.id]:null;
  useEffect(()=>setNewTerms(termsText(ownTerms)),[newAppOpen,appForm.borrowerId,product?.id,!!ownTerms]);
  const structures=product?.structure.split('_OR_')||['TERM'];
  const structure=(structures.includes(appForm.structure)?appForm.structure:structures[0]) as 'TERM'|'REVOLVING'|'ADVANCE';
  const blocked=!appForm.borrowerId||!product||(!individual&&!(appForm.productFamily==='PAYROLL_FINANCING'?company?.payroll_financing_enabled:company?.working_capital_enabled));

  const selectedApp = useMemo(
    () => apps.find((a) => a.id === selectedAppId) || apps[0] || null,
    [apps, selectedAppId]
  );

  // Pipeline KPIs
  const pipelineMetrics = useMemo(() => {
    const activeStatuses = ['SUBMITTED', 'UNDERWRITING', 'CONDITIONALLY_APPROVED'];
    const activeApps = apps.filter((a) => activeStatuses.includes(a.status));
    const pipelineCents = activeApps.reduce((sum, a) => sum + Number(a.requested_amount_cents || 0), 0);
    const scoredApps = apps.filter(
      (a) => isScorecardApplicable(a.product_family) && a.risk_score !== null && a.risk_score !== undefined
    );
    const avgScore =
      scoredApps.length > 0
        ? Math.round(scoredApps.reduce((sum, a) => sum + Number(a.risk_score || 0), 0) / scoredApps.length)
        : 0;
    const committeeCount = activeApps.filter((a) => Number(a.requested_amount_cents || 0) > 200_000_000).length;
    return {
      total: apps.length,
      activeCount: activeApps.length,
      pipelineCents,
      avgScore,
      committeeCount,
    };
  }, [apps]);

  const filteredApps = useMemo(() => {
    const q = search.trim().toLowerCase();
    return apps.filter((a) => {
      const matchQ =
        !q ||
        a.application_no?.toLowerCase().includes(q) ||
        a.borrower_name?.toLowerCase().includes(q) ||
        a.purpose?.toLowerCase().includes(q);
      const matchStage = stageFilter === 'ALL' || a.status === stageFilter;
      const matchProd = productFilter === 'ALL' || a.product_family === productFilter;
      return matchQ && matchStage && matchProd;
    });
  }, [apps, search, stageFilter, productFilter]);

  const handleMoveToUnderwriting = async () => {
    if (!selectedApp) return;
    try {
      await apiFetch(`/credit/applications/${selectedApp.id}/assessment`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'UNDERWRITING' }),
      });
      onNotify(`Moved ${selectedApp.application_no} to Underwriting.`);
      onReload();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Failed to move application to underwriting');
    }
  };

  const handleDecide = async (
    decision: 'APPROVE' | 'CONDITIONALLY_APPROVE' | 'DECLINE' | 'RETURN_TO_UNDERWRITING'
  ) => {
    if (!decisionModal) return;
    if (!rationale.trim()) {
      onError('Mandatory decision rationale is required for the audit trail.');
      return;
    }
    try {
      const saved = await apiFetch<{ payoutRef?: string }>(`/credit/applications/${decisionModal.id}/decide`, {
        method: 'POST',
        body: JSON.stringify({
          decision,
          rationale,
          disburseImmediately:decision==='APPROVE'&&disburseImmediately&&decisionModal.product_family!=='PAYROLL_FINANCING',
          loanDate: decision==='APPROVE'&&canBackdate(decisionModal)&&loanDate||undefined,
          ...(decision==='APPROVE'&&canBackdate(decisionModal)?termsBody(loanTerms):{}),
          repaymentDay: decision==='APPROVE'&&hasRepaymentDay(decisionModal)?loanDay??null:undefined,
          conditions: decision === 'CONDITIONALLY_APPROVE' ? selectedConditions : [],
        }),
      });
      onNotify(`Application ${decisionModal.application_no} recorded as ${decision}.${saved.payoutRef ? ` Payout reference: ${saved.payoutRef}.` : ''}`);
      setDecisionModal(null);
      setSelectedConditions([]);
      setLoanDate('');
      onReload();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Credit decision failed');
    }
  };

  const toggleCondition = (cond: string) => {
    setSelectedConditions((prev) =>
      prev.includes(cond) ? prev.filter((c) => c !== cond) : [...prev, cond]
    );
  };

  return (
    <div className="space-y-5">
      {/* ==================== 1. ASSESSMENTS — UNDERWRITING QUEUE & DEAL ORIGINATION ==================== */}
      {sub === 'applications' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#162E6E]">
                Credit Assessments & Deal Queue
              </h1>
              <p className="text-xs text-[#4A5878]">
                Originate credit applications, triage underwriting packs & review collateral / technical diligence
              </p>
            </div>
            {canAdd && (
              <button
                type="button"
                onClick={() => {choose(smes[0]?category(smes[0]):'INDIVIDUAL');setNewAppOpen(true)}}
                className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold"
              >
                <Plus className="h-4 w-4" /> New Application
              </button>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Active Pipeline"
              value={`${pipelineMetrics.activeCount} deals`}
              tone="purple"
            />
            <MetricCard
              label="Pipeline Volume"
              value={formatKes(pipelineMetrics.pipelineCents)}
              tone="orange"
            />
            <MetricCard
              label="Average Risk Score"
              value={`${pipelineMetrics.avgScore} / 100`}
              tone="teal"
            />
            <MetricCard
              label="Total Applications"
              value={String(pipelineMetrics.total)}
              tone="magenta"
            />
          </div>

          {/* Filters */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#DCE4F2] bg-white px-4 py-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#4A5878]" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search app no, borrower, purpose..."
                className="w-64 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] py-1.5 pl-8 pr-3 text-xs text-[#162E6E] focus:border-[#0149C5] focus:outline-none"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <select
                value={stageFilter}
                onChange={(e) => setStageFilter(e.target.value)}
                className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-2.5 py-1.5 text-xs font-medium text-[#162E6E]"
              >
                <option value="ALL">All Stages</option>
                <option value="SUBMITTED">Submitted</option>
                <option value="UNDERWRITING">Underwriting</option>
                <option value="CONDITIONALLY_APPROVED">Conditionally Approved</option>
                <option value="APPROVED">Approved</option>
                <option value="DISBURSED">Disbursed</option>
                <option value="DECLINED">Declined</option>
              </select>
              <select
                value={productFilter}
                onChange={(e) => setProductFilter(e.target.value)}
                className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-2.5 py-1.5 text-xs font-medium text-[#162E6E]"
              >
                <option value="ALL">All Product Families</option>
                <option value="WORKING_CAPITAL">Working Capital</option>
                <option value="PAYROLL_FINANCING">Payroll Financing</option>
                <option value="INDIVIDUAL_LOAN">Individual Loan</option><option value="DIGITAL_INFRASTRUCTURE">Digital Infrastructure</option>
                <option value="SALARY_ADVANCE">Salary Advance</option>
              </select>
            </div>
          </div>

          {/* Split-Pane Queue (Left) + Deal Pack Inspector (Right) */}
          <div className="grid gap-5 lg:grid-cols-12">
            <div className="space-y-2.5 lg:col-span-5">
              {filteredApps.map((app) => {
                const active = selectedApp?.id === app.id;
                return (
                  <button
                    key={app.id}
                    type="button"
                    onClick={() => setSelectedAppId(app.id)}
                    className={`w-full rounded-2xl border p-4 text-left transition ${
                      active
                        ? 'border-[#162E6E] bg-[#F1F6FF] shadow-sm'
                        : 'border-[#DCE4F2] bg-white hover:border-[#0149C5]/40'
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono-num text-xs font-extrabold text-[#162E6E]">
                            {app.application_no}
                          </span>
                          <Badge tone="purple">{app.product_name||app.product_family}</Badge>
                          {app.payroll_kind && <Badge tone="teal">{app.payroll_kind==='LIMIT'?'Limit only':'Loan request'}</Badge>}
                        </div>
                        <div className="mt-1 truncate text-sm font-bold text-[#0F1B3D]">{app.borrower_name}</div>
                        <div className="mt-0.5 line-clamp-1 text-[11px] text-[#4A5878]">{app.purpose}</div>
                      </div>
                      <div className="shrink-0 text-right">
                        <div className="font-mono-num text-sm font-extrabold text-[#162E6E]">
                          {formatKes(app.requested_amount_cents)}
                        </div>
                        <div className="mt-1 flex justify-end">
                          <Badge tone={appTone(app.status)} className="whitespace-nowrap">{app.status.replace(/_/g, ' ')}</Badge>
                        </div>
                      </div>
                    </div>
                    <div className="mt-3 flex items-center justify-between border-t border-[#DCE4F2] pt-2 text-[11px] text-[#4A5878]">
                      {app.product_family==='INDIVIDUAL_LOAN'?<IndividualQuote amount={app.requested_amount_cents} days={app.tenor_days} rate={app.submission_interest_bps}/>:isScorecardApplicable(app.product_family) ? (
                        <>
                          <span>
                            Score: <strong className="text-[#162E6E]">{scoreLabel(app)}</strong>
                          </span>
                          <Badge tone={appTone(app.affordability_status)}>{app.affordability_status}</Badge>
                        </>
                      ) : (
                        <>
                          <span className="font-semibold text-[#17803A]">Fully Secured Facility</span>
                          <Badge tone="teal">SCORING EXEMPT</Badge>
                        </>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="lg:col-span-7">
              {selectedApp ? (
                <div className="overflow-hidden rounded-2xl border border-[#DCE4F2] bg-white shadow-xs">
                  <div className="border-b border-[#DCE4F2] bg-gradient-to-r from-[#162E6E] to-[#042A9C] p-5 text-white">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono-num text-xs font-bold text-[#7BE495]">
                            {selectedApp.application_no}{selectedApp.payroll_kind && (selectedApp.payroll_kind==='LIMIT'?' · Payroll limit':' · Loan against '+selectedApp.payroll_limit_no)}
                          </span>
                          <span className="rounded-full bg-white/15 px-2.5 py-0.5 text-[10px] font-bold">
                            {selectedApp.structure} • {tenorLabel(selectedApp.tenor_days, selectedApp.tenor_months)}
                          </span>
                          <span className="rounded-full bg-[#7BE495] px-2.5 py-0.5 text-[10px] font-extrabold text-[#162E6E]">
                            {selectedApp.status}
                          </span>
                        </div>
                        <h2 className="mt-1.5 font-display text-lg font-extrabold">{selectedApp.borrower_name}</h2>
                        <p className="text-xs text-white/80">{selectedApp.purpose}</p>
                      </div>
                      <div className="text-right">
                        <div className="text-[10px] uppercase text-white/75">Requested Facility</div>
                        <div className="font-mono-num text-xl font-extrabold text-[#7BE495]">
                          {formatKes(selectedApp.requested_amount_cents)}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="space-y-4 p-5 text-xs">
                    {hasRepaymentDay(selectedApp) && <ApplicationRepaymentDay key={selectedApp.id} app={selectedApp} canEdit={canAdd} onSaved={onReload} />}
                    {selectedApp.terms && <p className="rounded-xl border border-[#DCE4F2] p-3"><b>Interest and fees</b><br />{selectedApp.terms.interest_rate_bps / 100}% a month · Processing fee {selectedApp.terms.fee_bps / 100}% · Access fee {selectedApp.terms.access_fee_bps / 100}% · Maintenance fee {selectedApp.terms.maintenance_fee_bps / 100}% once per loan</p>}
                    <details className="rounded-xl border border-[#DCE4F2] p-3">
                      <summary className="cursor-pointer font-semibold">Submission sources</summary>
                      <p className="mt-2">Borrower: {selectedApp.borrower_type} · {selectedApp.borrower_id}</p>
                      {selectedApp.submission_product_id ? <>
                        <p>Product: {selectedApp.submission_product_id} · version {selectedApp.submission_product_version}</p>
                        <p>Product interest: {selectedApp.submission_interest_bps / 100}% ({selectedApp.submission_interest_period}) · Fee: {selectedApp.submission_fee_bps / 100}% · Access: {selectedApp.submission_access_bps / 100}% · Maintenance: {selectedApp.submission_maintenance_bps / 100}%</p>
                        <p>Documents: {JSON.parse(selectedApp.submission_documents).map((d: {id: string; version: number; status: string}) => d.id + ' v' + d.version + ' (' + d.status + ')').join(', ') || 'None recorded at submission'}</p>
                        <p>External checks: {JSON.parse(selectedApp.submission_checks).map((c: {id: string; reference: string; status: string}) => c.id + ' · ' + c.reference + ' (' + c.status + ')').join(', ') || 'None recorded at submission'}</p>
                      </> : <p>Historical application. Submission-time evidence and rate snapshot unavailable.</p>}
                    </details>
                    {/* Deal Summary Grid */}
                    <div className="grid gap-3 sm:grid-cols-3">
                      <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                        <div className="text-[10px] font-bold uppercase text-[#4A5878]">KYB / KYC Status</div>
                        <div className="mt-1">
                          <Badge tone={appTone(selectedApp.kyb_kyc_status === 'VERIFIED' ? 'APPROVED' : 'SUBMITTED')}>
                            {selectedApp.kyb_kyc_status || 'PENDING'}
                          </Badge>
                        </div>
                      </div>
                      <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                        <div className="text-[10px] font-bold uppercase text-[#4A5878]">Existing Exposure</div>
                        <div className="mt-1 font-mono-num text-sm font-extrabold text-[#162E6E]">
                          {formatKes(selectedApp.existing_exposure_cents || 0)}
                        </div>
                      </div>
                      <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                        <div className="text-[10px] font-bold uppercase text-[#4A5878]">Authority Tier</div>
                        <div className="mt-1">
                          <Badge tone={authorityTierFor(selectedApp.requested_amount_cents).tone}>
                            {authorityTierFor(selectedApp.requested_amount_cents).label}
                          </Badge>
                        </div>
                      </div>
                    </div>

                    {/* Financial & ISP ARR Snapshot (Working Capital & Digital Infrastructure only) */}
                    {selectedApp.product_family==='INDIVIDUAL_LOAN'?<IndividualQuote amount={selectedApp.requested_amount_cents} days={selectedApp.tenor_days} rate={selectedApp.submission_interest_bps}/>:isScorecardApplicable(selectedApp.product_family) ? (
                      <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4">
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <span className="font-bold text-[#162E6E]">Financial & Recurring Revenue Snapshot</span>
                          <span className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-0.5 text-[10px] font-bold text-[#0149C5] border border-[#DCE4F2]">
                            <Calculator className="h-3 w-3" /> Policy v1.0 Eligible
                          </span>
                        </div>
                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                          <div>Monthly Rev: <strong>{formatKes(selectedApp.monthly_revenue_cents || 0)}</strong></div>
                          <div>Monthly Exp: <strong>{formatKes(selectedApp.monthly_expense_cents || 0)}</strong></div>
                          <div>Risk Grade: <strong className="text-[#162E6E]">{scoreLabel(selectedApp)}</strong></div>
                          {Number(selectedApp.arr_cents || 0) > 0 && (
                            <>
                              <div>DRR: <strong>{formatKes(selectedApp.drr_cents || 0)}</strong></div>
                              <div>MRR: <strong>{formatKes(selectedApp.mrr_cents || 0)}</strong></div>
                              <div>70% ARR Cap: <strong className="text-[#17803A]">{formatKes(Math.round(selectedApp.arr_cents * 0.7))}</strong></div>
                            </>
                          )}
                        </div>
                      </div>
                    ) : (
                      <div className="rounded-xl border border-[#17803A]/35 bg-[#F2FAF3] p-4">
                        <div className="flex items-center justify-between">
                          <span className="inline-flex items-center gap-1.5 font-bold text-[#126430]">
                            <ShieldCheck className="h-4 w-4 text-[#17803A]" /> Fully Secured Facility — Risk Scoring Exempt
                          </span>
                          <Badge tone="teal">NO SCORING REQUIRED</Badge>
                        </div>
                        <p className="mt-1.5 text-[11px] text-[#162E6E]">
                          {selectedApp.product_family === 'PAYROLL_FINANCING'
                            ? 'Payroll Financing is fully secured via employer payroll undertaking, maker-checker roster verification, and 3-constraint maturity controls.'
                            : 'Salary Advance is fully secured via employer obligor undertaking, fixed net pay bands, and automatic monthly payroll deduction netting.'}{' '}
                          Alternative-Data Credit Scoring (Policy v1.0) applies only to Working Capital and Digital Infrastructure Financing.
                        </p>
                      </div>
                    )}

                    {/* Collateral & Technical Diligence */}
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="rounded-xl border border-[#DCE4F2] p-3.5">
                        <div className="font-bold text-[#162E6E]">Collateral & Undertakings</div>
                        <p className="mt-1 text-[#4A5878]">
                          {selectedApp.collateral_summary || 'No collateral summary recorded yet.'}
                        </p>
                      </div>
                      <div className="rounded-xl border border-[#DCE4F2] p-3.5">
                        <div className="font-bold text-[#162E6E]">Technical / Legal Diligence</div>
                        <p className="mt-1 text-[#4A5878]">
                          {selectedApp.technical_notes || 'No technical or legal caveats recorded.'}
                        </p>
                      </div>
                    </div>

                    {selectedApp.decision_rationale && (
                      <div className="rounded-xl border border-[#17803A]/30 bg-[#F2FAF3] p-3.5">
                        <div className="font-bold text-[#126430]">Recorded Decision Rationale</div>
                        <p className="mt-1 text-[#162E6E]">{selectedApp.decision_rationale}</p>
                      </div>
                    )}

                    {/* Deal Pack Actions */}
                    <div className="flex flex-wrap justify-end gap-2 border-t border-[#DCE4F2] pt-3">
                      {canEdit && selectedApp.status === 'SUBMITTED' && (
                        <button
                          type="button"
                          onClick={handleMoveToUnderwriting}
                          className="rounded-xl border border-[#162E6E]/25 px-3.5 py-2 text-xs font-semibold text-[#162E6E] hover:bg-[#F1F6FF]"
                        >
                          Move to Underwriting
                        </button>
                      )}
                      {canApprove && ['SUBMITTED', 'UNDERWRITING', 'CONDITIONALLY_APPROVED'].includes(selectedApp.status) && (
                        <button
                          type="button"
                          onClick={() => {
                            setDecisionModal(selectedApp);
                            setSelectedConditions([]);
                          }}
                          className="rc-btn-primary rounded-xl px-4 py-2 text-xs font-semibold"
                        >
                          Record Credit Decision
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="rounded-2xl border border-[#DCE4F2] bg-white p-8 text-center text-xs text-[#4A5878]">
                  Select an application to inspect its underwriting deal pack.
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* ==================== 2. RISK SCORING & AFFORDABILITY LAB (POLICY v1.0) ==================== */}
      {sub === 'affordability' && (
        <RiskScoringLab
          user={user}
          applications={apps}
          selectedAppId={selectedApp?.id || ''}
          onSelectAppId={setSelectedAppId}
          onOpenDecisionModal={(app) => {
            setDecisionModal(app);
            setSelectedConditions([]);
          }}
          onReloadApps={onReload}
          onNotify={onNotify}
          onError={onError}
        />
      )}

      {/* ==================== 3. COMMITTEE — DECISIONS, AUTHORITY LIMITS & AUDIT REGISTER ==================== */}
      {sub === 'decisions' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#162E6E]">
                Credit Committee, Authority Limits & Decision Register
              </h1>
              <p className="text-xs text-[#4A5878]">
                Approval authority matrix, conditions precedent governance & immutable decision audit trail
              </p>
            </div>
            <div className="rounded-xl border border-[#DCE4F2] bg-white px-3.5 py-2 text-xs font-semibold text-[#162E6E]">
              Pending Committee Action: {apps.filter((a) => ['SUBMITTED', 'UNDERWRITING', 'CONDITIONALLY_APPROVED'].includes(a.status)).length}
            </div>
          </div>

          {/* Authority Matrix Reference Strip */}
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="rounded-2xl border-l-4 border-[#17803A] bg-white p-4 shadow-xs">
              <div className="text-[10px] font-bold uppercase text-[#17803A]">Tier 1 — Credit Officer</div>
              <div className="mt-1 font-mono-num text-sm font-extrabold text-[#162E6E]">Up to KES 2,000,000</div>
              <div className="mt-0.5 text-[11px] text-[#4A5878]">Standard passing score ≥ 70 • No policy exceptions</div>
            </div>
            <div className="rounded-2xl border-l-4 border-[#1F9D45] bg-white p-4 shadow-xs">
              <div className="text-[10px] font-bold uppercase text-[#0149C5]">Tier 2 — Head of Credit</div>
              <div className="mt-1 font-mono-num text-sm font-extrabold text-[#162E6E]">KES 2,000,001 – 10,000,000</div>
              <div className="mt-0.5 text-[11px] text-[#4A5878]">SME Working Capital, Payroll Limits & minor conditions</div>
            </div>
            <div className="rounded-2xl border-l-4 border-[#162E6E] bg-white p-4 shadow-xs">
              <div className="text-[10px] font-bold uppercase text-[#162E6E]">Tier 3 — Credit Committee</div>
              <div className="mt-1 font-mono-num text-sm font-extrabold text-[#162E6E]">Above KES 10,000,000</div>
              <div className="mt-0.5 text-[11px] text-[#4A5878]">Digital Infrastructure, ISP ARR overrides & exceptions</div>
            </div>
          </div>

          {/* Decision Register Table */}
          <div className="overflow-x-auto rounded-2xl border border-[#DCE4F2] bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[11px] font-bold uppercase text-[#4A5878]">
                <tr>
                  <th className="px-4 py-3">Application & Borrower</th>
                  <th className="px-4 py-3">Requested & Authority</th>
                  <th className="px-4 py-3">Score / Policy</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Mandatory Rationale & Conditions</th>
                  <th className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DCE4F2]">
                {apps.map((app) => {
                  const tier = authorityTierFor(app.requested_amount_cents);
                  const canDecide = ['SUBMITTED', 'UNDERWRITING', 'CONDITIONALLY_APPROVED'].includes(app.status);
                  return (
                    <tr key={app.id} className="hover:bg-[#F7F9FE]">
                      <td className="px-4 py-3">
                        <div className="font-mono-num font-bold text-[#162E6E]">{app.application_no}</div>
                        <div className="font-semibold text-[#0F1B3D]">{app.borrower_name}</div>
                        <div className="text-[10px] text-[#0149C5]">{app.product_family}{app.payroll_kind && (app.payroll_kind==='LIMIT'?' · Limit only':' · Loan against '+app.payroll_limit_no)}</div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-mono-num font-bold text-[#162E6E]">
                          {formatKes(app.requested_amount_cents)}
                        </div>
                        <div className="mt-1">
                          <Badge tone={tier.tone}>{tier.label}</Badge>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        {app.product_family==='INDIVIDUAL_LOAN'?<IndividualQuote amount={app.requested_amount_cents} days={app.tenor_days} rate={app.submission_interest_bps}/>:isScorecardApplicable(app.product_family) ? (
                          <>
                            <div className="font-bold text-[#162E6E]">
                              {scoreLabel(app)}
                            </div>
                            <div className="mt-1">
                              <Badge tone={appTone(app.affordability_status)}>{app.affordability_status}</Badge>
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="font-bold text-[#17803A]">Fully Secured</div>
                            <div className="mt-1">
                              <Badge tone="teal">SCORING EXEMPT</Badge>
                            </div>
                          </>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <Badge tone={appTone(app.status)}>{app.status}</Badge>
                        {app.decided_at && (
                          <div className="mt-1 text-[10px] text-[#4A5878]">
                            {String(app.decided_at).slice(0, 10)}
                          </div>
                        )}
                      </td>
                      <td className="max-w-xs px-4 py-3 text-[11px] text-[#4A5878]">
                        {app.decision_rationale || <span className="italic">Pending decision</span>}
                      </td>
                      <td className="px-4 py-3 text-right">
                        {canDecide ? (
                          canApprove ? (
                            <button
                              type="button"
                              onClick={() => {
                                setDecisionModal(app);
                                setSelectedConditions([]);
                              }}
                              className="rc-btn-primary inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-[11px] font-semibold"
                            >
                              <Gavel className="h-3 w-3" /> Decide
                            </button>
                          ) : (
                            <span className="text-[11px] font-medium text-[#4A5878]">Approval Restricted</span>
                          )
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#17803A]">
                            <ShieldCheck className="h-3.5 w-3.5" /> Finalized
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* ==================== MODALS ==================== */}
      {/* New Credit Application Origination Modal */}
      <Modal open={newAppOpen} onClose={() => setNewAppOpen(false)} title="Originate New Credit Application">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await apiFetch('/credit/applications', {
                method: 'POST',
                body: JSON.stringify({...appForm,structure,...(appForm.productFamily==='PAYROLL_FINANCING'?{payrollPurpose:payrollLimit?'LOAN':'LIMIT',payrollLimitId:payrollLimit||undefined}:{}),...(ownTerms?termsBody(newTerms,ownTerms):{}),productId:product?.id,borrowerType:group,expectedVersion:product?.version}),
              });
              setNewAppOpen(false);
              setAppForm((prev) => ({ ...prev, purpose: '', collateralSummary: '', technicalNotes: '' }));
              onNotify('Credit application originated and queued for underwriting.');
              onReload();
            } catch (err: unknown) {
              onError(err instanceof Error ? err.message : 'Origination failed');
            }
          }}
          className="space-y-3 text-xs"
        >
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="min-w-0">
              <label className="mb-1 block font-bold text-[#162E6E]">Borrower Type</label>
              <select
                aria-label="Borrower Type" value={group}
                onChange={e=>choose(e.target.value)} className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2">
                <option value="SME">SME</option><option value="EMPLOYER">Employer</option>
                <option value="BOTH">SME/Employer</option><option value="INDIVIDUAL">Individual borrower</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Select Borrower</label>
              <select
                required
                aria-label="Select Borrower" value={appForm.borrowerId}
                onChange={(e) => choose(group,e.target.value)}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
              >
                {!borrowers.length&&<option value="">No matching borrowers</option>}
                {borrowers.map((b) => (
                  <option key={b.id} value={b.id}>
                    {appForm.borrowerType === 'SME' ? b.legal_name : b.full_name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Product</label>
              <select
                aria-label="Product" value={product?.id||''}
                onChange={e=>{const p=products.find(x=>x.id===e.target.value);if(p)choose(group,appForm.borrowerId,p.family,p.id)}} className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2">
                {!product&&<option value="">No product available</option>}
                {[individual&&'INDIVIDUAL_LOAN',!!company?.working_capital_enabled&&'WORKING_CAPITAL',!!company?.payroll_financing_enabled&&'PAYROLL_FINANCING']
                  .flatMap(f=>f?offered(f):[]).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Facility Structure</label>
              <select
                aria-label="Facility Structure" disabled={structures.length<2} value={structure}
                onChange={(e) => setAppForm({ ...appForm, structure: e.target.value as any })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
              >
                {structures.includes('TERM')&&<option value="TERM">Term Facility</option>}
                {structures.includes('REVOLVING')&&<option value="REVOLVING">{appForm.productFamily==='PAYROLL_FINANCING'?'Revolving':'Revolving Limit'}</option>}
              </select>
            </div>
          </div>

          {appForm.productFamily==='PAYROLL_FINANCING' && <label className="block font-semibold text-[#162E6E]">Payroll request type
            <select aria-label="Payroll request type" className="mt-1 w-full min-w-0 rounded-xl border px-3 py-2"
              value={payrollLimit} onChange={e=>{
                const value=e.target.value;
                const line=company?.payrollLimits?.find((f:any)=>f.id===value);
                setPayrollLimit(value);
                setAppForm(prev=>({...prev,requestedAmountKes:ceiling(company?.confirmedPayrollCents,line?.fee_bps??product?.fee_bps,line?.available)/100,tenorDays:30}));
              }}>
              <option value="">Payroll limit only</option>
              {company?.payrollLimits?.map((f:any)=><option key={f.id} value={f.id}>Loan against {f.facility_no}</option>)}
            </select>
            <span className="mt-1 block text-xs font-normal">{payrollLimit?'Confirmed net payroll: '+formatKes(company?.confirmedPayrollCents||0)+' · Available limit: '+formatKes(selectedLimit?.available||0)+'. You can request less.':'Limits are excluded from loan demand. Choose an approved limit to request funds.'}</span>
          </label>}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">{appForm.productFamily==='PAYROLL_FINANCING'&&!payrollLimit?'Requested limit (KES)':'Requested Amount (KES)'}</label>
              <NumberField
                type="number"
                required
                step={0.01} min={minKes}
                max={maxKes}
                aria-label="Requested Amount (KES)" value={appForm.requestedAmountKes||''}
                onChange={(e) => setAppForm({ ...appForm, requestedAmountKes: Number(e.target.value) })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
              />
            </div>
            <div>
              {individual?<label className="block font-bold text-[#162E6E]">Term (months)
                <select className="mt-1 w-full rounded-xl border px-3 py-2" value={appForm.tenorDays} onChange={e=>setAppForm({...appForm,tenorDays:Number(e.target.value)})}>
                  {[1,2,3].map(n=><option key={n} value={30*n}>{n} month{n>1?'s':''}</option>)}
                </select></label>:appForm.productFamily!=='PAYROLL_FINANCING'?<div><span className="mb-1 block font-bold text-[#162E6E]">Loan tenure</span>
                <TenorField instalments={structure==='TERM'} value={appForm} onChange={next=>setAppForm(prev=>({...prev,...next}))}/></div>:<label className="block font-bold text-[#162E6E]">Tenor (Days)
                <NumberField required min={30} max={payrollLimit?30:3650} disabled={!!payrollLimit} value={appForm.tenorDays||''} onChange={e=>setAppForm({...appForm,tenorDays:Number(e.target.value)})} className="mt-1 w-full rounded-xl border px-3 py-2" />
              </label>}
            </div>
          </div>

          {ownTerms&&<LoanTermsFields value={newTerms} onChange={setNewTerms} standard={ownTerms} note={TERMS_NOTE}/>}

          <input
            required
            placeholder="Financing Purpose (e.g. Rack colocation expansion at iColo Nairobi)"
            value={appForm.purpose}
            onChange={(e) => setAppForm({ ...appForm, purpose: e.target.value })}
            className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
          />

          {!!company?.salary_advance_enabled&&<p>Employees can request salary advances through Staff or USSD after payroll approval.</p>}
          {individual&&<IndividualQuote amount={Math.round(appForm.requestedAmountKes*100)} days={appForm.tenorDays} rate={product?.interest_rate_bps??0}/>}
          {payrollLimit&&<PayrollQuote amount={appForm.requestedAmountKes} net={company?.confirmedPayrollCents} line={selectedLimit} choose={n=>setAppForm(prev=>({...prev,requestedAmountKes:n}))}/>}
          {payrollLimit && !maxKes && <p role="alert">No confirmed payroll or available credit. Review the roster and limit first.</p>}
          {!payrollLimit&&product&&!!maxKes&&<p>{ownTerms?'':(product.interest_rate_bps/100).toFixed(2)+'% a month. '}{hasMinimum(product.family)?`Amounts from KES ${minKes.toLocaleString()} to KES ${maxKes.toLocaleString()}`:`Any amount up to KES ${maxKes.toLocaleString()}`}.</p>}
          {!individual&&!isScorecardApplicable(appForm.productFamily) && (
            <div className="rounded-xl border border-[#17803A]/35 bg-[#F2FAF3] px-3 py-2 text-[11px] text-[#126430]">
              <strong>Fully Secured Product:</strong> {appForm.productFamily.replace('_', ' ')} is exempt from Alternative-Data Risk Scoring (which applies only to Working Capital & Digital Infrastructure Financing).
            </div>
          )}

          {isScorecardApplicable(appForm.productFamily) && (
            <div className="grid grid-cols-2 gap-2">
              <NumberField
                type="number"
                placeholder="Monthly Revenue (KES)"
                value={appForm.monthlyRevenueKes||''}
                onChange={(e) => setAppForm({ ...appForm, monthlyRevenueKes: Number(e.target.value) })}
                className="rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
              />
              <NumberField
                type="number"
                placeholder="Monthly Expenses (KES)"
                value={appForm.monthlyExpenseKes||''}
                onChange={(e) => setAppForm({ ...appForm, monthlyExpenseKes: Number(e.target.value) })}
                className="rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
              />
            </div>
          )}

          <button disabled={blocked}  type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">Submit Credit Application
          </button>
        </form>
      </Modal>

      {/* Upgraded Credit Committee Decision Modal */}
      <Modal
        open={!!decisionModal}
        onClose={() => setDecisionModal(null)}
        title={decisionModal ? `Credit Decision — ${decisionModal.application_no}` : ''}
      >
        {decisionModal && (
          <div className="space-y-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3.5">
              <div>
                <div className="font-bold text-[#162E6E]">{decisionModal.borrower_name}</div>
                <div className="text-[11px] text-[#4A5878]">
                  {decisionModal.product_name||decisionModal.product_family} • {formatKes(decisionModal.requested_amount_cents)}
                </div>
              </div>
              <div className="text-right">
                <Badge tone={authorityTierFor(decisionModal.requested_amount_cents).tone}>
                  {authorityTierFor(decisionModal.requested_amount_cents).label}
                </Badge>
                <div className="mt-1 text-[10px] font-bold text-[#162E6E]">
                  {decisionModal.product_family==='INDIVIDUAL_LOAN'?'Individual review':isScorecardApplicable(decisionModal.product_family)
                    ? `Score ${scoreLabel(decisionModal)} • ${decisionModal.affordability_status}`
                    : 'Fully Secured • Risk Scoring Exempt'}
                </div>
              </div>
            </div>

            {decisionModal.product_family==='INDIVIDUAL_LOAN'&&<IndividualQuote amount={decisionModal.requested_amount_cents} days={decisionModal.tenor_days} rate={decisionModal.submission_interest_bps}/>}
            {(decisionModal.affordability_status === 'REVIEW_70PCT_ARR_CAP' ||
              decisionModal.affordability_status === 'FAIL' ||
              decisionModal.affordability_status === 'PROVISIONAL') && (
              <div className="flex items-start gap-2 rounded-xl border border-[#B42318]/40 bg-[#FEF3F2] p-3 text-[#B42318]">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  <strong>
                    {decisionModal.affordability_status === 'PROVISIONAL'
                      ? 'Provisional Scorecard Warning:'
                      : 'Policy Exception Detected:'}
                  </strong>{' '}
                  {decisionModal.affordability_status}. Approving requires an explicit override justification in the
                  rationale below.
                </span>
              </div>
            )}

            <div>
              <label className="mb-1.5 block font-bold text-[#162E6E]">
                Conditions Precedent (optional — attached to Conditional Approvals)
              </label>
              <div className="flex flex-wrap gap-1.5">
                {CONDITIONS_PRESETS.map((cond) => {
                  const active = selectedConditions.includes(cond);
                  return (
                    <button
                      key={cond}
                      type="button"
                      onClick={() => toggleCondition(cond)}
                      className={`rounded-full px-2.5 py-1 text-[10px] font-semibold transition ${
                        active
                          ? 'bg-[#162E6E] text-white'
                          : 'border border-[#DCE4F2] bg-[#F7F9FE] text-[#4A5878] hover:border-[#0149C5]'
                      }`}
                    >
                      {active ? '✓ ' : '+ '}
                      {cond}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">
                Mandatory Decision Rationale & Audit Trail
              </label>
              <textarea
                rows={3}
                value={rationale}
                onChange={(e) => setRationale(e.target.value)}
                className="w-full rounded-xl border border-[#DCE4F2] p-2.5"
              />
            </div>

            {decisionModal.product_family!=='INDIVIDUAL_LOAN' && decisionModal.product_family !== 'PAYROLL_FINANCING' && (
              <label className="flex items-center gap-2 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3 font-semibold text-[#162E6E]">
                <input
                  type="checkbox"
                  checked={disburseImmediately}
                  onChange={(e) => setDisburseImmediately(e.target.checked)}
                />
                Disburse principal immediately upon approval (posts balanced GL journal)
              </label>
            )}
            {decisionModal.product_family!=='INDIVIDUAL_LOAN' && decisionModal.product_family !== 'PAYROLL_FINANCING' && disburseImmediately && (
              <PayoutNote app={decisionModal} terms={loanTerms} />
            )}
            {canBackdate(decisionModal)&&<><LoanDateField value={loanDate} onChange={setLoanDate}/><LoanTermsFields value={loanTerms} onChange={setLoanTerms} standard={decisionModal.terms} note={TERMS_NOTE}/>{hasRepaymentDay(decisionModal)&&<LoanRepaymentDay value={loanDay} onChange={setLoanDay}/>}</>}

            <div className="grid grid-cols-2 gap-2">
              {decisionModal.product_family==='INDIVIDUAL_LOAN'?
                user?.access?.allowedSubmodules.includes('operations:approvals')?<button type="button" className="rounded-xl bg-[#17803A] p-3 font-bold text-white" onClick={openApprovals}>Open approvals to pay out</button>:<p>Final approval and payout are done in Operations → Approvals.</p>:
              <button
                type="button"
                onClick={() => handleDecide('APPROVE')}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#17803A] py-2.5 font-semibold text-white hover:bg-[#126430]"
              >
                <CheckCircle2 className="h-4 w-4" /> Approve Facility
              </button>}
              <button
                type="button"
                onClick={() => handleDecide('CONDITIONALLY_APPROVE')}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#17803A] py-2.5 font-semibold text-white hover:bg-[#126430]"
              >
                <FileText className="h-4 w-4" /> Conditional Approval
              </button>
              <button
                type="button"
                onClick={() => handleDecide('RETURN_TO_UNDERWRITING')}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#162E6E]/25 bg-white py-2 font-semibold text-[#162E6E] hover:bg-[#F1F6FF]"
              >
                <RotateCcw className="h-3.5 w-3.5" /> Return to Underwriting
              </button>
              <button
                type="button"
                onClick={() => handleDecide('DECLINE')}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#B42318] py-2 font-semibold text-white hover:bg-[#8F1A12]"
              >
                <XCircle className="h-3.5 w-3.5" /> Decline
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};
