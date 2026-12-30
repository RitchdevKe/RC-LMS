import { nairobiToday } from './companyDocuments';
import {LoanStatement} from '../../components/LoanStatement';
import { RepaymentCards } from './RepaymentCards';
import { NumberField } from '../../components/common/NumberField';
import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  Download,
  Landmark,
  LayoutGrid,
  List,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { MetricCard } from '../../components/common/MetricCard';
import { Modal } from '../../components/common/Modal';

interface FacilitiesModuleProps {
  openBatches?: () => void;
  activeNav: string;
  user?: AuthUser;
  facData: {
    payrollDemand?: Array<{id:string;reference:string;status:string;borrower_name:string;requested_amount_cents:number}>;
    facilities: any[];
    drawdowns: any[];
    salaryAdvances: any[];
    salaryAdvanceWindow?: { startDay: number; endDay: number };
    assets?: any[];
  };
  onReload: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

function isIssuedAdvance(status: string): boolean {
  return ['DISBURSED', 'EMPLOYER_OVERDUE', 'SETTLED_BY_EMPLOYER_REMITTANCE', 'SETTLED_BY_PAYROLL_NETTING'].includes(status);
}

function facTone(status: string): 'teal' | 'orange' | 'magenta' | 'purple' {
  if (['ACTIVE', 'SETTLED', 'SETTLED_BY_PAYROLL_NETTING', 'SETTLED_BY_EMPLOYER_REMITTANCE', 'PLEDGEABLE_PERFECTED', 'CLEARED'].includes(status))
    return 'teal';
  if (['DISBURSED', 'RESTRUCTURED', 'PARTIALLY_PAID', 'LEGAL_REVIEW_PENDING', 'PENDING_CLEARING', 'APPROVED'].includes(status))
    return 'orange';
  if (['OVERDUE', 'EMPLOYER_OVERDUE', 'WRITTEN_OFF', 'FAILED', 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT', 'RETURNED'].includes(status))
    return 'magenta';
  return 'purple';
}

function pctOf(part: number, whole: number): number {
  if (!whole || whole <= 0) return 0;
  return Math.min(100, Math.round((part / whole) * 100));
}

export const FacilitiesModule: React.FC<FacilitiesModuleProps> = ({
  activeNav,
  user,
  facData,
  openBatches,
  onReload,
  onNotify,
  onError,
}) => {
  const caps = user?.access?.capabilities;
  const canPay = caps ? caps.canPay : true;
  const canApprove = caps ? caps.canApprove : true;
  const sub = activeNav.split(':')[1] || 'register';
  const facilities = facData.facilities || [];
  const drawdowns = facData.drawdowns || [];
  const salaryAdvances = facData.salaryAdvances || [];
  const assets = facData.assets || [];

  // Register filters
  const [search, setSearch] = useState('');
  const [familyFilter, setFamilyFilter] = useState('ALL');
  const [structureFilter, setStructureFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [viewMode, setViewMode] = useState<'table' | 'cards'>('table');

  // Servicing Modals
  const [drawdownModal, setDrawdownModal] = useState<any | null>(null);
  const [drawdownStatementRef, setDrawdownStatementRef] = useState('');
  const [drawdownDate, setDrawdownDate] = useState('');
  const [drawdownAmtKes, setDrawdownAmtKes] = useState(250000);
  const [statementModal, setStatementModal] = useState<any | null>(null);
  const [restructureModal, setRestructureModal] = useState<any | null>(null);
  const [restructureForm, setRestructureForm] = useState({
    newMaturityDate: '',
    newInterestRatePct: '',
    reason: '',
  });

  const openStatement = async (facId: string) => {
    try {
      const st = await apiFetch(`/credit/facilities/${facId}/statement`);
      setStatementModal(st);
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Failed to load facility statement');
    }
  };

  const openDrawdown = (fac: any) => {
    const headroomKes = Math.max(
      0,
      (Number(fac.approved_limit_cents || 0) - Number(fac.outstanding_principal_cents || 0)) / 100
    );
    setDrawdownAmtKes(headroomKes > 0 ? Math.min(250000, headroomKes) : 0);
    setDrawdownStatementRef('');
    setDrawdownDate(nairobiToday());
    setDrawdownModal({ ...fac, requestId: crypto.randomUUID() });
  };

  const openRestructure = (fac: any) => {
    setRestructureForm({
      newMaturityDate: fac.maturity_date || '',
      newInterestRatePct: ((Number(fac.interest_rate_bps ?? 0)) / 100).toFixed(2),
      reason: '',
    });
    setRestructureModal(fac);
  };

  const exportCsv = () => {
    const rows = [
      ['Facility No', 'Obligor', 'Product Family', 'Structure', 'Limit (KES)', 'Outstanding (KES)', 'Rate %', 'Next Due', 'Maturity', 'Status'],
      ...filteredRegister.map((f) => [
        f.facility_no,
        f.obligor_name,
        f.product_family,
        f.structure,
        (Number(f.approved_limit_cents || 0) / 100).toFixed(2),
        (Number(f.outstanding_principal_cents || 0) / 100).toFixed(2),
        (Number(f.interest_rate_bps || 0) / 100).toFixed(2),
        f.next_due_date || '',
        f.maturity_date || '',
        f.status,
      ]),
    ]
      .map((row) => row.map((value) => {
        const text = String(value ?? '');
        const cell = /^[=+@\-\t\r]/.test(text) ? "'" + text : text;
        return '"' + cell.replace(/"/g, '""') + '"';
      }).join(','))
      .join('\r\n');
    const blob = new Blob([rows], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'ritch_capital_facilities.csv';
    a.click();
    URL.revokeObjectURL(url);
    onNotify('Exported Master Facility Register to CSV.');
  };

  const registerActions = (f: any) => (
    <div className="inline-flex gap-1.5">
      {canPay && f.status === 'ACTIVE' && f.structure === 'REVOLVING' && f.product_family !== 'PAYROLL_FINANCING' && Number(f.outstanding_principal_cents) < Number(f.approved_limit_cents) && (
        <button
          type="button"
          onClick={() => openDrawdown(f)}
          className="rounded-lg bg-[#0149C5]/10 px-2.5 py-1 text-[11px] font-semibold text-[#0149C5] hover:bg-[#0149C5] hover:text-white"
        >
          +Drawdown
        </button>
      )}
      <button
        type="button"
        onClick={() => openStatement(f.id)}
        className="rounded-lg border border-[#17803A]/35 px-2.5 py-1 text-[11px] font-semibold text-[#126430] hover:bg-[#17803A] hover:text-white"
      >
        Statement
      </button>
      {canApprove && !['SETTLED', 'WRITTEN_OFF'].includes(f.status) && (
        <button
          type="button"
          onClick={() => openRestructure(f)}
          className="rounded-lg border border-[#DCE4F2] px-2.5 py-1 text-[11px] font-semibold text-[#162E6E] hover:bg-[#F1F6FF]"
        >
          Restructure
        </button>
      )}
    </div>
  );

  // Metrics for Register
  const regMetrics = useMemo(() => {
    const totalLimit = facilities.filter(f=>f.payroll_kind!=='LOAN').reduce((s, f) => s + Number(f.approved_limit_cents || 0), 0);
    const totalOut = facilities.reduce((s, f) => s + Number(f.outstanding_principal_cents || 0), 0);
    const revHeadroom = facilities
      .filter((f) => f.payroll_kind!=='LOAN' && (f.structure === 'REVOLVING'||f.product_family==='PAYROLL_FINANCING') && f.status === 'ACTIVE')
      .reduce(
        (s, f) => s + (f.available_limit_cents ?? Math.max(0, Number(f.approved_limit_cents || 0) - Number(f.outstanding_principal_cents || 0))),
        0
      );
    const watchCount = facilities.filter((f) => f.status === 'OVERDUE' || f.status === 'RESTRUCTURED' || Number(f.days_past_due || 0) > 0).length;
    return { totalLimit, totalOut, revHeadroom, watchCount };
  }, [facilities]);

  const filteredRegister = useMemo(() => {
    const q = search.trim().toLowerCase();
    return facilities.filter((f) => {
      const matchQ =
        !q ||
        f.facility_no?.toLowerCase().includes(q) || f.account_no?.includes(q) ||
        f.obligor_name?.toLowerCase().includes(q) ||
        f.agreement_ref?.toLowerCase().includes(q);
      const matchFam = familyFilter === 'ALL' || f.product_family === familyFilter;
      const matchStr = structureFilter === 'ALL' || f.structure === structureFilter;
      const matchSt = statusFilter === 'ALL' || f.status === statusFilter;
      return matchQ && matchFam && matchStr && matchSt;
    });
  }, [facilities, search, familyFilter, structureFilter, statusFilter]);

  const departureFollowups = useMemo(
    () => salaryAdvances.filter((sa) => sa.employer_followup_flag === 1),
    [salaryAdvances]
  );

  // Filtered subsets for product submodules
  const pfFacilities = useMemo(() => facilities.filter((f) => f.product_family === 'PAYROLL_FINANCING'), [facilities]);
  const pfDrawdowns = useMemo(
    () => drawdowns.filter((d) => d.product_family === 'PAYROLL_FINANCING' || !!d.payroll_batch_id),
    [drawdowns]
  );
  const wcFacilities = useMemo(() => facilities.filter((f) => f.product_family === 'WORKING_CAPITAL'), [facilities]);
  const diFacilities = useMemo(() => facilities.filter((f) => f.product_family === 'DIGITAL_INFRASTRUCTURE'), [facilities]);

  return (
    <div className="space-y-5">
      {/* ==================== 1. MASTER FACILITY REGISTER ==================== */}
      {sub === 'register' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#162E6E]">
                Master Facility Register
              </h1>
              <p className="text-xs text-[#4A5878]">
                Cross-product portfolio servicing, revolving headroom, facility statements & restructuring
              </p>
            </div>
            <button
              type="button"
              onClick={exportCsv}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#162E6E]/25 bg-white px-3.5 py-2 text-xs font-semibold text-[#162E6E] hover:bg-[#F1F6FF]"
            >
              <Download className="h-3.5 w-3.5" /> Export CSV
            </button>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Approved Limits"
              value={formatKes(regMetrics.totalLimit)}
              tone="purple"
            />
            <MetricCard
              label="Principal Balance"
              value={formatKes(regMetrics.totalOut)}
              tone="orange"
            />
            <MetricCard
              label="Revolving Headroom"
              value={formatKes(regMetrics.revHeadroom)}
              tone="teal"
            />
            <MetricCard
              label="Watchlist Accts"
              value={`${regMetrics.watchCount} accts`}
              tone="magenta"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#DCE4F2] bg-white px-4 py-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#4A5878]" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search facility no, obligor, agreement..."
                className="w-64 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] py-1.5 pl-8 pr-3 text-xs text-[#162E6E]"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Product family"
                value={familyFilter}
                onChange={(e) => setFamilyFilter(e.target.value)}
                className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-2.5 py-1.5 text-xs font-medium text-[#162E6E]"
              >
                <option value="ALL">All Products</option>
                <option value="PAYROLL_FINANCING">Payroll Credit</option>
                <option value="SALARY_ADVANCE">Salary Advance</option>
                <option value="WORKING_CAPITAL">Working Capital</option>
                <option value="DIGITAL_INFRASTRUCTURE">Digital Infra</option>
              </select>
              <select
                aria-label="Facility structure"
                value={structureFilter}
                onChange={(e) => setStructureFilter(e.target.value)}
                className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-2.5 py-1.5 text-xs font-medium text-[#162E6E]"
              >
                <option value="ALL">All Structures</option>
                <option value="REVOLVING">Revolving</option>
                <option value="TERM">Term</option>
              </select>
              <select
                aria-label="Facility status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-2.5 py-1.5 text-xs font-medium text-[#162E6E]"
              >
                <option value="ALL">All Statuses</option>
                <option value="ACTIVE">Active</option>
                <option value="RESTRUCTURED">Restructured</option>
                <option value="OVERDUE">Overdue</option>
                <option value="SETTLED">Settled</option>
                <option value="WRITTEN_OFF">Written Off</option>
              </select>
              <div className="flex rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-0.5">
                <button
                  type="button"
                  aria-label="Table view"
                  aria-pressed={viewMode === 'table'}
                  onClick={() => setViewMode('table')}
                  className={`rounded-lg p-1.5 ${viewMode === 'table' ? 'bg-[#162E6E] text-white' : 'text-[#4A5878]'}`}
                >
                  <List className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="Card view"
                  aria-pressed={viewMode === 'cards'}
                  onClick={() => setViewMode('cards')}
                  className={`rounded-lg p-1.5 ${viewMode === 'cards' ? 'bg-[#162E6E] text-white' : 'text-[#4A5878]'}`}
                >
                  <LayoutGrid className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>

          {filteredRegister.length === 0 ? (
            <p role="status" className="rounded-2xl border border-[#DCE4F2] bg-white p-5 text-sm text-[#4A5878]">No facilities match these filters.</p>
          ) : viewMode === 'table' ? (
            <div className="overflow-x-auto rounded-2xl border border-[#DCE4F2] bg-white">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[11px] font-bold uppercase text-[#4A5878]">
                  <tr>
                    <th className="px-4 py-3">Facility & Obligor</th>
                    <th className="px-4 py-3">Product & Rate</th>
                    <th className="px-4 py-3">Utilization</th>
                    <th className="px-4 py-3">Maturity & DPD</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3 text-right">Servicing</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#DCE4F2]">
                  {filteredRegister.map((f) => {
                    const util = pctOf(f.outstanding_principal_cents, f.approved_limit_cents);
                    return (
                      <tr key={f.id} className="hover:bg-[#F7F9FE]">
                        <td className="px-4 py-3">
                          <div className="font-mono-num font-bold text-[#162E6E]">{f.facility_no}</div><div>Loan account {f.account_no}</div>
                          <div className="font-semibold text-[#0F1B3D]">{f.obligor_name}</div>
                          <div className="text-[10px] text-[#4A5878]">{f.agreement_ref}</div>
                        </td>
                        <td className="px-4 py-3">
                          <Badge tone="purple">{f.product_family}</Badge>
                          <div className="mt-1 text-[10px] text-[#4A5878]">
                            {f.structure} • {(Number(f.interest_rate_bps || 0) / 100).toFixed(2)}% p.m.
                          </div>
                        </td>
                        <td className="w-48 px-4 py-3">
                          <div className="flex justify-between font-mono-num text-[11px]">
                            <span className="font-bold text-[#162E6E]">{formatKes(f.outstanding_principal_cents)}</span>
                            <span className="text-[#4A5878]">{util}%</span>
                          </div>
                          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-[#DCE4F2]">
                            <div
                              className={`h-full rounded-full ${util >= 85 ? 'bg-[#B42318]' : 'bg-gradient-to-r from-[#162E6E] to-[#126430]'}`}
                              style={{ width: `${util}%` }}
                            />
                          </div>
                          <div className="mt-0.5 text-[10px] text-[#4A5878]">Limit: {formatKes(f.approved_limit_cents)}</div>
                        </td>
                        <td className="px-4 py-3 font-mono-num text-[11px] whitespace-nowrap">
                          <div className="text-[#162E6E]">Due: {f.next_due_date || 'N/A'}</div>
                          <div className="text-[10px] text-[#4A5878]">Mat: {f.maturity_date || 'N/A'}</div>
                          {Number(f.days_past_due || 0) > 0 && (
                            <span className="text-[10px] font-bold text-[#B42318]">{f.days_past_due} DPD</span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <Badge tone={facTone(f.status)}>{f.status}</Badge>
                        </td>
                        <td className="px-4 py-3 text-right">
                          {registerActions(f)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {filteredRegister.map((f) => {
                const util = pctOf(f.outstanding_principal_cents, f.approved_limit_cents);
                return (
                  <div key={f.id} className="rounded-2xl border border-[#DCE4F2] bg-white p-5 text-xs">
                    <div className="flex items-start justify-between">
                      <div>
                        <span className="font-mono-num font-extrabold text-[#162E6E]">{f.facility_no}</span>
                        <h3 className="mt-0.5 text-sm font-bold text-[#0F1B3D]">{f.obligor_name}</h3>
                      </div>
                      <Badge tone={facTone(f.status)}>{f.status}</Badge>
                    </div>
                    <div className="mt-3 flex items-center justify-between text-[11px]">
                      <span className="text-[#4A5878]">{f.product_family} • {f.structure}</span>
                      <span className="font-mono-num font-bold text-[#162E6E]">{util}% utilized</span>
                    </div>
                    <div className="mt-1 h-2 overflow-hidden rounded-full bg-[#DCE4F2]">
                      <div className="h-full rounded-full bg-gradient-to-r from-[#162E6E] to-[#126430]" style={{ width: `${util}%` }} />
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-2 rounded-xl bg-[#F7F9FE] p-3">
                      <div>Limit: <strong className="font-mono-num">{formatKes(f.approved_limit_cents)}</strong></div>
                      <div>Outstanding: <strong className="font-mono-num text-[#0149C5]">{formatKes(f.outstanding_principal_cents)}</strong></div>
                    </div>
                    <div className="mt-3 flex justify-end">{registerActions(f)}</div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* ==================== 2. SALARY ADVANCE (EMPLOYER OBLIGOR LEDGER) ==================== */}
      {sub === 'salary-advance' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#162E6E]">
                Salary Advance — Employer Obligor Ledger
              </h1>
              <p className="text-xs text-[#4A5878]">
                Employer-sponsored advances and payroll recovery by employer and employee.
              </p>
            </div>
            <div className="flex gap-2">
              {facData.salaryAdvanceWindow && <Badge tone="teal">Monthly window: days {facData.salaryAdvanceWindow.startDay}–{facData.salaryAdvanceWindow.endDay}</Badge>}
              <Badge tone="purple">Fixed net pay bands</Badge>
            </div>
          </div>

          <RepaymentCards key="SALARY_ADVANCE" family="SALARY_ADVANCE" user={user} facilities={facilities} advances={salaryAdvances} drawdowns={drawdowns} refresh={onReload} />
          {/* Departure Obligor Alert Panel (SA-04 / SA-05) */}
          {departureFollowups.length > 0 && (
            <div className="rounded-2xl border border-[#B42318]/40 bg-[#FEF3F2] p-4 text-xs">
              <div className="flex items-center gap-2 font-extrabold text-[#B42318]">
                <ShieldAlert className="h-4 w-4" /> Departed / Fired Employee Follow-Up Required ({departureFollowups.length})
              </div>
              <p className="mt-1 text-[#4A5878]">
                Per policy SA-05, the SME Employer remains contractually obligated to remit outstanding advances for departed employees.
              </p>
            </div>
          )}

          <details className="space-y-4"><summary className="cursor-pointer rounded-xl border bg-white p-3 text-sm font-bold text-[#162E6E]">All advance records</summary>
          {/* Beneficiary Ledger Table */}
          <div className="overflow-x-auto rounded-2xl border border-[#DCE4F2] bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[11px] font-bold uppercase text-[#4A5878]">
                <tr>
                  <th className="px-4 py-3">Advance & Channel</th>
                  <th className="px-4 py-3">Employee & Employer Obligor</th>
                  <th className="px-4 py-3">Net salary & limit used</th>
                  <th className="px-4 py-3">Requested / Fee / Net Paid</th>
                  <th className="px-4 py-3">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DCE4F2]">
                {salaryAdvances.length === 0 && <tr><td colSpan={5} className="px-4 py-6 text-center text-[#4A5878]">No salary advances recorded.</td></tr>}
                {salaryAdvances.map((sa) => {
                  const capPct = pctOf(sa.requested_amount_cents, sa.one_third_limit_cents);
                  return (
                    <tr key={sa.id} className="hover:bg-[#F7F9FE]">
                      <td className="px-4 py-3">
                        <div className="font-mono-num font-bold text-[#162E6E]">{sa.advance_no}</div>
                        <div className="text-[10px] text-[#0149C5]">{sa.channel}</div>
                        <details className="mt-1 text-[11px]">
                          <summary className="cursor-pointer text-[#126430]">Payroll source</summary>
                          <div>Salary snapshot: {sa.snapshot_id}</div>
                          <div>Roster: {sa.roster_id || 'Unavailable'} {sa.roster_period && ('· ' + sa.roster_period)}</div>
                          {sa.settlement_ref && <div>Settlement: {sa.settlement_ref}</div>}
                          {sa.recovery_statement_ref && <div>Inbound statement: {sa.recovery_statement_ref}</div>}
                          {sa.recovery_journal_no && <div>Recovery journal: {sa.recovery_journal_no}</div>}
                          {sa.recovery_amount_cents > 0 && <div>Recovery allocation: {formatKes(sa.recovery_amount_cents)}</div>}
                          {sa.settled_via_batch_id && <div>Payroll batch: {sa.settlement_batch_no || sa.settled_via_batch_id}</div>}
                        </details>
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-bold text-[#0F1B3D]">{sa.employee_name}</div>
                        <div className="text-[11px] font-semibold text-[#4A5878]">Obligor: {sa.sme_name}</div>
                      </td>
                      <td className="w-52 px-4 py-3">
                        <div className="flex justify-between font-mono-num text-[11px]">
                          <span>Net: {formatKes(sa.net_salary_snapshot_cents)}</span>
                          <span className="font-bold text-[#17803A]">{capPct}% of cap</span>
                        </div>
                        <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-[#DCE4F2]">
                          <div className="h-full rounded-full bg-[#17803A]" style={{ width: `${capPct}%` }} />
                        </div>
                        <div className="mt-0.5 text-[10px] text-[#4A5878]">Limit at issue: {formatKes(sa.one_third_limit_cents)}</div>
                      </td>
                      <td className="px-4 py-3 font-mono-num">
                        <div>Req: <strong>{formatKes(sa.requested_amount_cents)}</strong></div>
                        {isIssuedAdvance(sa.status) && <div>Outstanding: {formatKes(sa.remaining_recovery_cents)}</div>}
                        <div className="text-[10px] text-[#4A5878]">
                          Fee: {formatKes(sa.processing_fee_cents)} • Net Paid: <strong className="text-[#162E6E]">{formatKes(isIssuedAdvance(sa.status) ? sa.net_payout_cents : 0)}</strong>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <Badge tone={facTone(sa.status)}>{sa.status}</Badge>
                        {sa.employer_followup_flag === 1 && (
                          <div className="mt-1">
                            <Badge tone="magenta">Departure Follow-up</Badge>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          </details>
        </>
      )}

      {/* ==================== 3. PAYROLL CREDIT (OVERDRAFT & 3-CONSTRAINT MATURITIES) ==================== */}
      {sub === 'payroll-financing' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#162E6E]">
                Payroll Financing / Revolving Payroll Overdraft
              </h1>
              <p className="text-xs text-[#4A5878]">
                Batch payroll funding limits, 3-constraint maturity enforcement & manual repayment control
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Badge tone="magenta">Manual Repayment Only • No Auto-Debit</Badge>
            </div>
          </div>

          <section aria-label="Payroll funding" className="space-y-3 rounded-2xl border border-[#DCE4F2] bg-white p-4 text-xs text-[#162E6E]">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-sm font-bold">Payroll funding</h2>
              {openBatches && <button type="button" onClick={openBatches}
                className="rounded-xl bg-[#162E6E] px-4 py-2.5 font-bold text-white">Open payroll batches →</button>}
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              {[
                ['Payroll limits', pfFacilities.filter(f=>f.payroll_kind!=='LOAN' && f.status==='ACTIVE').reduce((n,f)=>n+f.approved_limit_cents,0)],
                ['Awaiting disbursement', (facData.payrollDemand || []).reduce((n,r)=>n+r.requested_amount_cents,0)],
                ['Outstanding loans', pfFacilities.reduce((n,f)=>n+f.outstanding_principal_cents,0)],
              ].map(([label, amount])=><div key={label} className="min-w-0 rounded-xl bg-[#F4F7FD] p-3 [overflow-wrap:anywhere]">
                <span className="text-[#4A5878]">{label}</span>
                <strong className="mt-1 block font-mono-num text-base">{formatKes(Number(amount))}</strong>
              </div>)}
            </div>
            {(facData.payrollDemand || []).map(row=><div key={row.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-[#DCE4F2] pt-3 [overflow-wrap:anywhere]">
              <div><strong>{row.borrower_name}</strong><p className="mt-1 text-[#4A5878]">{row.reference} · {row.status === 'APPROVED' ? 'Awaiting disbursement' : row.status.replaceAll('_',' ')}</p></div>
              <strong className="font-mono-num">{formatKes(row.requested_amount_cents)}</strong>
            </div>)}
            <p className="leading-relaxed text-[#4A5878]">Prepare and approve the batch in the Payroll portal. After importing the outbound payment records, select <strong>Release Payroll Batch</strong> in External Payroll → Batches to record the disbursement.</p>
          </section>
          <h2 className="text-sm font-bold text-[#162E6E]">Disbursed payroll loans</h2>
          {pfFacilities.some(f=>f.disbursed_principal_cents>0)
            ? <RepaymentCards key="PAYROLL_FINANCING" family="PAYROLL_FINANCING" user={user} facilities={pfFacilities.filter(f=>f.disbursed_principal_cents>0)} advances={salaryAdvances} drawdowns={drawdowns} refresh={onReload} />
            : <p className="rounded-xl bg-white p-4 text-xs text-[#4A5878]">No payroll loans have been disbursed.</p>}
          <details className="space-y-4"><summary className="cursor-pointer rounded-xl border bg-white p-3 text-sm font-bold text-[#162E6E]">Limits, approvals and facility statements</summary>
          {/* Revolving Payroll Overdraft Cards */}
          <div className="grid gap-4 md:grid-cols-2">
            {pfFacilities.map((f) => {
              const util = pctOf(f.used_limit_cents ?? f.outstanding_principal_cents, f.approved_limit_cents);
              const avail = (f.available_limit_cents ?? Math.max(0, Number(f.approved_limit_cents || 0) - Number(f.outstanding_principal_cents || 0)));
              return (
                <div key={f.id} className="rounded-2xl border-t-4 border-t-[#0149C5] border border-[#DCE4F2] bg-white p-5 text-xs">
                  <div className="flex items-start justify-between">
                    <div>
                      <span className="font-mono-num font-bold text-[#0149C5]">{f.facility_no}</span>
                      <h3 className="mt-0.5 text-base font-extrabold text-[#162E6E]">{f.obligor_name}</h3>
                    </div>
                    <Badge tone={facTone(f.status)}>{f.status}</Badge>
                  </div>
                  <div className="mt-3 grid grid-cols-3 gap-2 rounded-xl bg-[#F7F9FE] p-3">
                    <div>
                      <div className="text-[10px] text-[#4A5878]">{f.payroll_kind==='LOAN'?'Loan request':'Approved limit'}</div>
                      <div className="font-mono-num font-bold text-[#162E6E]">{formatKes(f.approved_limit_cents)}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[#4A5878]">Utilised</div>
                      <div className="font-mono-num font-bold text-[#0149C5]">{formatKes(f.used_limit_cents ?? f.outstanding_principal_cents)}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[#4A5878]">Available Headroom</div>
                      <div className="font-mono-num font-bold text-[#17803A]">{formatKes(avail)}</div>
                    </div>
                  </div>
                  <div className="mt-3 h-2 overflow-hidden rounded-full bg-[#DCE4F2]">
                    <div className="h-full rounded-full bg-[#0149C5]" style={{ width: `${util}%` }} />
                  </div>
                  <div className="mt-3 flex justify-end gap-2">
                    <button type="button" onClick={() => openStatement(f.id)} className="rounded-lg border border-[#17803A]/35 px-3 py-1.5 font-semibold text-[#126430]">Statement</button>
                    {canApprove && !['SETTLED', 'WRITTEN_OFF'].includes(f.status) && (
                      <button type="button" onClick={() => openRestructure(f)} className="rounded-lg border border-[#DCE4F2] px-3 py-1.5 font-semibold text-[#162E6E]">Restructure</button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* The Maturities tab carries this table with settlement; show it here only to roles without that tab. */}
          {!user?.access?.allowedSubmodules?.includes('payroll:maturity') && <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5">
            <h2 className="mb-3 inline-flex items-center gap-1.5 text-sm font-extrabold text-[#162E6E]">
              <CalendarClock className="h-4 w-4 text-[#0149C5]" /> Payroll drawdowns and repayment dates
            </h2>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[11px] font-bold uppercase text-[#4A5878]">
                  <tr>
                    <th className="px-3 py-2.5">Drawdown & Obligor</th>
                    <th className="px-3 py-2.5">Disbursed</th>
                    <th className="px-3 py-2.5">30-day maturity</th>
                    <th className="px-3 py-2.5">Effective Due & Constraint</th>
                    <th className="px-3 py-2.5">Outstanding</th>
                    <th className="px-3 py-2.5">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#DCE4F2]">
                  {pfDrawdowns.map((d) => (
                    <tr key={d.id} className="hover:bg-[#F7F9FE]">
                      <td className="px-3 py-2.5">
                        <div className="font-mono-num font-bold text-[#162E6E]">{d.drawdown_no}</div>
                        <div className="text-[11px] text-[#4A5878]">{d.obligor_name} ({d.facility_no})</div>
                      </td>
                      <td className="px-3 py-2.5 font-mono-num whitespace-nowrap">{d.disbursement_date}</td>
                      <td className="px-3 py-2.5 font-mono-num text-[11px] text-[#4A5878] whitespace-nowrap">
                        {d.maturity_30d_date || '-'}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="font-mono-num font-extrabold text-[#0149C5]">{d.effective_due_date}</div>
                        {d.controlling_constraint && (
                          <span className="text-[10px] font-semibold text-[#B42318]">{d.controlling_constraint}</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 font-mono-num font-bold text-[#162E6E]">
                        {formatKes(d.outstanding_cents)}
                      </td>
                      <td className="px-3 py-2.5">
                        <Badge tone={facTone(d.status)}>{d.status}</Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>}
          </details>
        </>
      )}

      {/* ==================== 4. WORKING CAPITAL (REVOLVING + TERM SPLIT) ==================== */}
      {sub === 'working-capital' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#162E6E]">
                Working Capital Facilities (SME, ISP & Individual)
              </h1>
              <p className="text-xs text-[#4A5878]">
                Revolving working capital headroom redraws & scheduled term facility servicing
              </p>
            </div>
            <Badge tone="purple">{wcFacilities.filter((f) => f.status === 'ACTIVE').length} Active Accounts</Badge>
          </div>

          <RepaymentCards key="WORKING_CAPITAL" family="WORKING_CAPITAL" user={user} facilities={facilities} advances={salaryAdvances} drawdowns={drawdowns} refresh={onReload} />
          <details className="space-y-4"><summary className="cursor-pointer rounded-xl border bg-white p-3 text-sm font-bold text-[#162E6E]">Facility servicing and account details</summary>
          <div className="grid gap-4 md:grid-cols-2">
            {wcFacilities.map((f) => {
              const util = pctOf(f.outstanding_principal_cents, f.approved_limit_cents);
              const avail = (f.available_limit_cents ?? Math.max(0, Number(f.approved_limit_cents || 0) - Number(f.outstanding_principal_cents || 0)));
              return (
                <div
                  key={f.id}
                  className="rounded-2xl border border-[#DCE4F2] border-l-4 border-l-[#162E6E] bg-white p-5 text-xs"
                >
                  <div className="flex items-start justify-between">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono-num font-bold text-[#162E6E]">{f.facility_no}</span>
                        <Badge tone={f.structure === 'REVOLVING' ? 'orange' : 'purple'}>{f.structure}</Badge>
                      </div>
                      <h3 className="mt-1 text-base font-extrabold text-[#0F1B3D]">{f.obligor_name}</h3>
                      <div className="text-[11px] text-[#4A5878]">
                        Rate: {(Number(f.interest_rate_bps || 0) / 100).toFixed(2)}% p.m. • Mode: {f.repayment_mode}
                      </div>
                    </div>
                    <Badge tone={facTone(f.status)}>{f.status}</Badge>
                  </div>

                  <div className="mt-4 grid grid-cols-3 gap-2 rounded-xl bg-[#F7F9FE] p-3">
                    <div>
                      <div className="text-[10px] text-[#4A5878]">Approved Limit</div>
                      <div className="font-mono-num font-bold text-[#162E6E]">{formatKes(f.approved_limit_cents)}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[#4A5878]">Outstanding</div>
                      <div className="font-mono-num font-bold text-[#0149C5]">{formatKes(f.outstanding_principal_cents)}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[#4A5878]">{f.structure === 'REVOLVING' ? 'Available' : 'Structure'}</div>
                      <div className="font-mono-num font-bold text-[#17803A]">
                        {f.structure === 'REVOLVING' ? formatKes(avail) : 'Fixed Term'}
                      </div>
                    </div>
                  </div>

                  <div className="mt-3 h-2 overflow-hidden rounded-full bg-[#DCE4F2]">
                    <div className="h-full rounded-full bg-gradient-to-r from-[#162E6E] to-[#126430]" style={{ width: `${util}%` }} />
                  </div>

                  <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[#DCE4F2] pt-3">
                    <span className="text-[11px] text-[#4A5878]">Next Due: <strong>{f.next_due_date}</strong></span>
                    <div className="flex gap-1.5">
                      {canPay && f.status === 'ACTIVE' && f.structure === 'REVOLVING' && (
                        <button
                          type="button"
                          onClick={() => openDrawdown(f)}
                          className="rc-btn-orange inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 font-semibold"
                        >
                          <Plus className="h-3 w-3" /> Post Drawdown
                        </button>
                      )}
                      <button type="button" onClick={() => openStatement(f.id)} className="rounded-lg border border-[#17803A]/35 px-2.5 py-1.5 font-semibold text-[#126430]">Statement</button>
                      {canApprove && !['SETTLED', 'WRITTEN_OFF'].includes(f.status) && (
                        <button type="button" onClick={() => openRestructure(f)} className="rounded-lg border border-[#DCE4F2] px-2.5 py-1.5 font-semibold text-[#162E6E]">Restructure</button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
          </details>
        </>
      )}

      {/* ==================== 5. DIGITAL INFRASTRUCTURE & FINANCED ASSET SECURITY ==================== */}
      {sub === 'digital-infra' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#162E6E]">
                Digital Infrastructure Financing & Asset Security
              </h1>
              <p className="text-xs text-[#4A5878]">
                Data-centre racks, cross-connects, ASN/IP blocks, CA ISP licences & legal perfection coverage
              </p>
            </div>
            <Badge tone="orange">{diFacilities.length} Infra Facilities</Badge>
          </div>

          <RepaymentCards key="DIGITAL_INFRASTRUCTURE" family="DIGITAL_INFRASTRUCTURE" user={user} facilities={facilities} advances={salaryAdvances} drawdowns={drawdowns} refresh={onReload} />
          <details className="space-y-4"><summary className="cursor-pointer rounded-xl border bg-white p-3 text-sm font-bold text-[#162E6E]">Facility servicing and account details</summary>
          <div className="space-y-4">
            {diFacilities.map((f) => {
              const linkedAssets = assets.filter(
                (a) => a.status === 'ACTIVE' && a.facility_id === f.id && f.obligor_type === 'SME' && a.sme_id === f.obligor_id
              );
              const totalFsv = linkedAssets.reduce(
                (s, a) =>
                  s +
                  (a.pledgeable_legal_status === 'PLEDGEABLE_PERFECTED'
                    ? Number(a.fsv_cents)
                    : 0),
                0
              );
              const coverage =
                Number(f.outstanding_principal_cents || 0) > 0
                  ? (totalFsv / Number(f.outstanding_principal_cents)).toFixed(2) + 'x'
                  : 'N/A';

              return (
                <div key={f.id} className="overflow-hidden rounded-2xl border border-[#DCE4F2] bg-white shadow-xs">
                  <div className="flex flex-wrap items-center justify-between gap-3 bg-gradient-to-r from-[#162E6E] via-[#042A9C] to-[#0149C5] p-5 text-white">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono-num text-xs font-bold text-[#7BE495]">{f.facility_no}</span>
                        <span className="rounded-full bg-white/15 px-2.5 py-0.5 text-[10px] font-bold">
                          {f.product_subtype || f.structure}
                        </span>
                      </div>
                      <h3 className="mt-1 font-display text-lg font-extrabold">{f.obligor_name}</h3>
                    </div>
                    <div className="flex gap-4 text-right text-xs">
                      <div>
                        <div className="text-[10px] text-white/75">Outstanding</div>
                        <div className="font-mono-num text-base font-extrabold text-[#BDF1C5]">
                          {formatKes(f.outstanding_principal_cents)}
                        </div>
                      </div>
                      <div>
                        <div className="text-[10px] text-white/75">Perfected Asset Coverage</div>
                        <div className="font-mono-num text-base font-extrabold">{coverage}</div>
                      </div>
                    </div>
                  </div>

                  <div className="p-5 text-xs">
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <h4 className="inline-flex items-center gap-1.5 font-extrabold text-[#162E6E]">
                        <Server className="h-4 w-4 text-[#17803A]" /> Linked Infrastructure Assets & Rights ({linkedAssets.length})
                      </h4>
                      <div className="flex gap-2">
                        <button type="button" onClick={() => openStatement(f.id)} className="rounded-lg border border-[#17803A]/35 px-3 py-1.5 font-semibold text-[#126430]">Statement</button>
                        {canApprove && !['SETTLED', 'WRITTEN_OFF'].includes(f.status) && (
                          <button type="button" onClick={() => openRestructure(f)} className="rc-btn-primary rounded-lg px-3 py-1.5 font-semibold">Restructure</button>
                        )}
                      </div>
                    </div>

                    <div className="grid gap-3 md:grid-cols-2">
                      {linkedAssets.map((a) => (
                        <div key={a.id} className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3.5">
                          <div className="flex items-start justify-between gap-2">
                            <div>
                              <span className="rounded-md bg-white px-2 py-0.5 text-[10px] font-bold text-[#162E6E] border border-[#DCE4F2]">
                                {a.asset_category}
                              </span>
                              <div className="mt-1.5 font-bold text-[#162E6E]">{a.title}</div>
                              <div className="font-mono-num text-[10px] text-[#4A5878]">
                                Ref: {a.identifier_or_serial} • Issuer: {a.counterparty_or_issuer || 'N/A'}
                              </div>
                            </div>
                            <div className="text-right">
                              <div className="font-mono-num font-extrabold text-[#162E6E]">
                                {formatKes(a.valuation_cents)}
                              </div>
                              <div className="mt-1">
                                <Badge tone={facTone(a.pledgeable_legal_status)}>
                                  {a.pledgeable_legal_status}
                                </Badge>
                              </div>
                            </div>
                          </div>
                          {a.expiry_date && (
                            <div className="mt-2 text-[10px] font-semibold text-[#0149C5]">
                              Contract / Licence Expiry: {a.expiry_date}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
          </details>
        </>
      )}

      {/* ==================== SERVICING MODALS ==================== */}
      {/* 1. Custom Revolving Drawdown Modal */}
      <Modal
        open={!!drawdownModal}
        onClose={() => setDrawdownModal(null)}
        title={drawdownModal ? `Post Revolving Drawdown — ${drawdownModal.facility_no}` : ''}
      >
        {drawdownModal && (() => {
          const headroomCents = Math.max(
            0,
            Number(drawdownModal.approved_limit_cents || 0) - Number(drawdownModal.outstanding_principal_cents || 0)
          );
          return (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  await apiFetch(`/credit/facilities/${drawdownModal.id}/drawdown`, {
                    method: 'POST',
                    body: JSON.stringify({ amountKes: drawdownAmtKes, statementRef: drawdownStatementRef.trim(), drawdownDate, requestId: drawdownModal.requestId }),
                  });
                  setDrawdownModal(null);
                  onNotify(`Posted KES ${drawdownAmtKes.toLocaleString()} drawdown on ${drawdownModal.facility_no} with balanced GL journal.`);
                  onReload();
                } catch (err: unknown) {
                  onError(err instanceof Error ? err.message : 'Drawdown failed');
                }
              }}
              className="space-y-3 text-xs"
            >
              <div className="grid grid-cols-2 gap-2 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                <div>Approved Limit: <strong className="font-mono-num">{formatKes(drawdownModal.approved_limit_cents)}</strong></div>
                <div>Available Headroom: <strong className="font-mono-num text-[#17803A]">{formatKes(headroomCents)}</strong></div>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Drawdown Amount (KES)</label>
                <NumberField
                  type="number"
                  required
                  min={0.01}
                  step="0.01"
                  max={headroomCents / 100}
                  value={drawdownAmtKes}
                  onChange={(e) => setDrawdownAmtKes(Number(e.target.value))}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                />
              </div>
              <label className="block font-bold text-[#162E6E]">
                Outbound bank statement reference
                <input required value={drawdownStatementRef} onChange={e => setDrawdownStatementRef(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num" />
              </label>
              <label className="block font-bold text-[#162E6E]">
                Date the money was sent
                <input type="date" required min={drawdownModal.start_date || undefined} max={nairobiToday()} value={drawdownDate} onChange={e => setDrawdownDate(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#DCE4F2] px-3 py-2" />
                <span className="mt-1 block font-normal text-[#4A5878]">Past dates are allowed. It must be the date on the bank line.</span>
              </label>
              <button
                type="submit"
                disabled={headroomCents <= 0 || !drawdownStatementRef.trim()}
                className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold disabled:opacity-50"
              >
                <Landmark className="mr-1.5 inline h-4 w-4" /> Disburse Revolving Drawdown
              </button>
            </form>
          );
        })()}
      </Modal>

      {/* 2. Printable Facility Statement Modal */}
      <Modal
        open={!!statementModal}
        onClose={() => setStatementModal(null)}
        title={statementModal ? `Loan statement · ${statementModal.facility.facility_no}` : ''}
        maxWidthClass="max-w-4xl"
      >
        {statementModal && (
          <div className="space-y-4 text-xs">
            <LoanStatement data={statementModal.statement}/>
            <h3 className="text-sm font-extrabold text-[#162E6E]">Staff record</h3>
            <div>
              <h4 className="mb-1.5 font-bold text-[#162E6E]">Linked collateral ({statementModal.collateral.length})</h4>
              {statementModal.collateral.length === 0 && <p>No collateral linked to this facility and obligor.</p>}
              {statementModal.collateral.map((asset: any) => (
                <p key={asset.id}>{asset.title} · {asset.identifier_or_serial} · {asset.status} · {asset.pledgeable_legal_status}</p>
              ))}
            </div>
            <div>
              <h4 className="mb-1.5 font-bold text-[#162E6E]">Drawdowns ({statementModal.drawdowns.length})</h4>
              {statementModal.drawdowns.length === 0 && <p className="text-[#4A5878]">No drawdowns recorded.</p>}
              {statementModal.drawdowns.map((d: any) => (
                <div key={d.id} className="mb-1.5 flex justify-between rounded-lg border border-[#DCE4F2] p-2.5">
                  <span>{d.drawdown_no} • Due {d.effective_due_date}{d.outbound_statement_refs && <small className="block">Outbound statement {d.outbound_statement_refs}</small>}{d.journal_no && <small className="block">Journal {d.journal_no}</small>}</span>
                  <span className="font-mono-num font-bold">{formatKes(d.outstanding_cents)} / {formatKes(d.principal_cents)}</span>
                </div>
              ))}
            </div>
            <div>
              <h4 className="mb-1.5 font-bold text-[#162E6E]">Payment Receipts ({statementModal.receipts.length})</h4>
              {statementModal.receipts.length === 0 && <p className="text-[#4A5878]">No receipts posted yet.</p>}
              {statementModal.receipts.map((r: any) => (
                <div key={r.id} className="mb-1.5 flex justify-between rounded-lg border border-[#DCE4F2] p-2.5">
                  <span>{r.receipt_no} • {r.channel} ({r.external_ref})
                    {r.drawdown_no && <small className="block">Drawdown {r.drawdown_no}</small>}
                    {r.journal_no && <small className="block">Journal {r.journal_no}</small>}
                    {r.inbound_statement_refs && <small className="block">Inbound statement {r.inbound_statement_refs}</small>}
                  </span>
                  <span>
                    <strong className="font-mono-num">{formatKes(r.amount_cents)}</strong>{' '}
                    <Badge tone={facTone(r.clearing_status)} className="ml-1">{r.clearing_status}</Badge>
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </Modal>

      {/* 3. Full Facility Restructure Modal */}
      <Modal
        open={!!restructureModal}
        onClose={() => setRestructureModal(null)}
        title={restructureModal ? `Restructure Facility — ${restructureModal.facility_no}` : ''}
      >
        {restructureModal && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await apiFetch(`/credit/facilities/${restructureModal.id}/restructure`, {
                  method: 'POST',
                  body: JSON.stringify({
                    newMaturityDate: restructureForm.newMaturityDate,
                    newInterestRateBps: restructureForm.newInterestRatePct
                      ? Math.round(Number(restructureForm.newInterestRatePct) * 100)
                      : undefined,
                    reason: restructureForm.reason,
                  }),
                });
                setRestructureModal(null);
                onNotify(`Restructured ${restructureModal.facility_no} with audit trail.`);
                onReload();
              } catch (err: unknown) {
                onError(err instanceof Error ? err.message : 'Restructure failed');
              }
            }}
            className="space-y-3 text-xs"
          >
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Revised Maturity Date</label>
                <input
                  type="date"
                  required
                  value={restructureForm.newMaturityDate}
                  onChange={(e) => setRestructureForm({ ...restructureForm, newMaturityDate: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Revised Rate (% p.m.)</label>
                <input
                  type="number"
                  step="0.01"
                  max={100}
                  min={0}
                  value={restructureForm.newInterestRatePct}
                  onChange={(e) => setRestructureForm({ ...restructureForm, newInterestRatePct: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Mandatory Restructuring Rationale</label>
              <textarea
                required
                rows={2}
                value={restructureForm.reason}
                onChange={(e) => setRestructureForm({ ...restructureForm, reason: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] p-2.5"
              />
            </div>
            <button type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">
              <RefreshCw className="mr-1.5 inline h-3.5 w-3.5" /> Confirm Restructure
            </button>
          </form>
        )}
      </Modal>
    </div>
  );
};
