import React, { useEffect, useMemo, useState } from 'react';
import {
  Bot,
  Download,
  Eye,
  EyeOff,
  Filter,
  Search,
  Send,
  Sparkles,
} from 'lucide-react';
import { useVisibleRefresh } from '../../api/useVisibleRefresh';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes, maskId } from '../../types';
import { MetricCard } from '../../components/common/MetricCard';
import { Badge } from '../../components/common/Badge';
import { Modal } from '../../components/common/Modal';
import {
  DisbursementCollectionChart,
  MonthlyPerfPoint,
} from '../../components/charts/DisbursementCollectionChart';
import { DiversitySlice, ProductDiversityChart } from '../../components/charts/ProductDiversityChart';
import { OriginationFunnel, ParAgeingChart } from '../../components/charts/OriginationFunnel';

interface OverviewPayload {
  asOf: string;
  readiness?: { openOwnership: number; invalidPeriods: number; failedPayments: number; quarantined: number; seedMarkers: number; journalExceptions: number };
  canViewLedger: boolean;
  coreMetrics: Array<{
    id: string;
    label: string;
    valueCents: number;
    formattedValue: string;
    context: string;
    tone: string;
    sparkline: number[];
  }>;
  monthlyPerformance: MonthlyPerfPoint[];
  productDiversity: DiversitySlice[];
  originationFunnel: Array<{ stage: string; count: number; pct: number }>;
  parAgeing: Array<{ bucket: string; amountCents: number; color: string }>;
  priorityActions: Array<{
    id: string;
    queue_type: string;
    title: string;
    priority: string;
    assigned_role: string;
    status: string;
  }>;
  portfolioLedger: Array<{
    id: string;
    facility_no: string;
    product_family: string;
    product_subtype: string;
    structure: string;
    obligor_type: string;
    obligor_id: string;
    obligor_name: string;
    approved_limit_cents: number;
    disbursed_principal_cents: number;
    outstanding_principal_cents: number;
    repayment_mode: string;
    next_due_date: string | null;
    maturity_date: string | null;
    effective_due_date: string | null;
    controlling_constraint: string | null;
    days_past_due: number;
    status: string;
  }>;
  quickStats?: {
    autoApprovalRatePct: number;
    totalSalaryAdvances: number;
    pendingClearingCount: number;
    pendingClearingCents: number;
    collectionEfficiencyPct: number;
    avgBatchTurnaroundMins: number;
    payrollBatchesCount: number;
  };
}

export const DashboardOverview: React.FC<{
  subTab: string;
  user?: AuthUser;
  onNavigate: (navId: string) => void;
}> = ({ subTab, user, onNavigate }) => {
  const widgetSet = user?.access?.allowedWidgets ? new Set(user.access.allowedWidgets) : null;
  const hasWidget = (key: string) => (!widgetSet || widgetSet.has(key)) &&
    (key !== 'wgt_4eyes_approvals' || user?.access?.allowedSubmodules.includes('operations:queues'));
  const [data, setData] = useState<OverviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [overviewError, setOverviewError] = useState(false);
  const [searchStatus, setSearchStatus] = useState('');
  const [aiError, setAiError] = useState('');
  const [ledgerSearch, setLedgerSearch] = useState('');
  const [productFilter, setProductFilter] = useState('ALL');
  const [masked, setMasked] = useState(true);
  const [selectedFacility, setSelectedFacility] = useState<OverviewPayload['portfolioLedger'][0] | null>(null);

  // Quick Search & Seer AI states
  const [globalQuery, setGlobalQuery] = useState('');
  const [searchResults, setSearchResults] = useState<Array<{ id: string; title: string; subtitle: string; type: string }>>([]);
  const [aiPrompt, setAiPrompt] = useState('Which facilities are overdue or have pending cheques?');
  const [aiResponse, setAiResponse] = useState<{ answer: string; basis: string; guardrail: string } | null>(null);
  const [aiLoading, setAiLoading] = useState(false);

  const fetching = React.useRef(false);
  const loadOverview = async () => {
    if (fetching.current) return;
    fetching.current = true;
    setLoading(true);
    try {
      const res = await apiFetch<OverviewPayload>('/dashboard/overview', {cache:'no-store'});
      setData(res);
      setSelectedFacility(current => current && (res.portfolioLedger.find(f => f.id === current.id) ?? null));
      setOverviewError(false);
    } catch {
      setOverviewError(true);
    } finally {
      fetching.current = false;
      setLoading(false);
    }
  };

  const showMetrics = subTab === 'dashboard:overview' || subTab === 'dashboard:quick-stats';
  useVisibleRefresh(loadOverview, showMetrics);
  useEffect(() => {
    if (showMetrics) loadOverview();
  }, [subTab]);

  const filteredLedger = useMemo(() => {
    if (!data) return [];
    return data.portfolioLedger.filter((row) => {
      const matchesProduct = productFilter === 'ALL' || row.product_family === productFilter;
      const q = ledgerSearch.trim().toLowerCase();
      const matchesQuery =
        !q ||
        row.facility_no.toLowerCase().includes(q) ||
        row.obligor_name.toLowerCase().includes(q) ||
        row.product_family.toLowerCase().includes(q);
      return matchesProduct && matchesQuery;
    });
  }, [data, ledgerSearch, productFilter]);

  const exportCsv = () => {
    if (!filteredLedger.length) return;
    const headers = ['FacilityNo', 'Obligor', 'Product', 'Structure', 'ApprovedLimitKES', 'OutstandingKES', 'DueDate', 'DPD', 'Status'];
    const lines = filteredLedger.map((r) =>
      [
        r.facility_no,
        r.obligor_name,
        r.product_family,
        r.structure,
        r.approved_limit_cents / 100,
        r.outstanding_principal_cents / 100,
        r.effective_due_date || r.next_due_date || '',
        r.days_past_due,
        r.status,
      ].map(value => {
        if (typeof value !== 'string') return value;
        const text = /^\s*[=+@-]/.test(value) ? "'" + value : value;
        return '"' + text.replace(/"/g, '""') + '"';
      }).join(',')
    );
    const blob = new Blob([[headers.join(','), ...lines].join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'ritch_capital_portfolio_ledger.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const runGlobalSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!globalQuery.trim()) return;
    setSearchResults([]);
    setSearchStatus('Searching…');
    try {
      const res = await apiFetch<{ results: Array<{ id: string; title: string; subtitle: string; type: string }> }>(
      `/dashboard/quick-search?q=${encodeURIComponent(globalQuery)}`
    );
      setSearchResults(res.results);
      setSearchStatus(res.results.length ? '' : 'No matching records within your access.');
    } catch {
      setSearchStatus('Search failed. Please try again.');
    }
  };

  const askSeerAI = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!aiPrompt.trim()) return;
    setAiLoading(true);
    setAiError('');
    setAiResponse(null);
    try {
      const res = await apiFetch<{ answer: string; basis: string; guardrail: string }>(
        '/dashboard/seer-ai',
        { method: 'POST', body: JSON.stringify({ prompt: aiPrompt }) }
      );
      setAiResponse(res);
    } catch (e) {
      setAiError(e instanceof Error ? e.message : 'Unable to answer. Please retry.');
    } finally {
      setAiLoading(false);
    }
  };

  const searchPanel = (
        <section aria-label="Quick search" className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
          <form onSubmit={runGlobalSearch} className="flex flex-col gap-3 sm:flex-row">
            <div className="relative flex-1">
              <Search className="absolute left-3.5 top-3 h-4 w-4 text-[#5B4D72]" />
              <input
                aria-label="Search customer, facility or payroll batch"
                disabled={searchStatus === 'Searching…'}
                value={globalQuery}
                onChange={(e) => {setGlobalQuery(e.target.value); setSearchResults([]); setSearchStatus('');}}
                placeholder="Search by customer, facility, national ID or batch"
                className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] py-2.5 pl-10 pr-4 text-sm focus:border-[#9403AC] focus:outline-none"
              />
            </div>
            <button type="submit" disabled={!globalQuery.trim() || searchStatus === 'Searching…'} className="rc-btn-primary disabled:opacity-50 rounded-xl px-5 py-2.5 text-sm font-semibold">
              Search
            </button>
          </form>

          <p role="status" className={searchStatus ? 'mt-3 text-sm' : ''}>{searchStatus}</p>
          {searchResults.length > 0 && <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {searchResults.map((r) => (
              <div key={`${r.type}-${r.id}`} className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-4">
                <Badge tone="purple">{r.type}</Badge>
                <div className="mt-2 font-bold text-[#310264]">{r.title}</div>
                <div className="mt-0.5 text-xs text-[#5B4D72]">{r.subtitle}</div>
              </div>
            ))}
          </div>}
        </section>
  );

  if (subTab === 'dashboard:quick-search') return searchPanel;

  if (subTab === 'dashboard:seer-ai') {
    return (
      <div className="space-y-6">
        <div className="rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-xs">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl rc-spectrum-bar text-white shadow">
              <Bot className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-[#310264]">Seer AI — Portfolio Decision Support</h2>
              <p className="text-xs text-[#5B4D72]">
                Queries live permission-filtered portfolio data with source transparency. Cannot approve or disburse autonomously.
              </p>
            </div>
          </div>

          <form onSubmit={askSeerAI} className="mt-5 flex flex-col gap-3 sm:flex-row">
            <input
              aria-label="Portfolio question"
              value={aiPrompt}
              onChange={(e) => setAiPrompt(e.target.value)}
              placeholder="Ask about overdue facilities, pending cheques, or product exposure..."
              className="flex-1 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-4 py-2.5 text-sm focus:border-[#9403AC] focus:outline-none"
            />
            <button
              type="submit"
              disabled={aiLoading || !aiPrompt.trim()}
              className="rc-btn-orange inline-flex items-center justify-center gap-2 rounded-xl px-5 py-2.5 text-sm font-semibold"
            >
              <Send className="h-4 w-4" />
              {aiLoading ? 'Analyzing...' : 'Ask Seer AI'}
            </button>
          </form>

          <div className="mt-3 flex flex-wrap gap-2">
            {[
              'Which facilities are overdue or at risk?',
              'Show pending clearing cheques and reconciliation status',
              'Summarize exposure across all 4 product families',
            ].map((q) => (
              <button
                key={q}
                type="button"
                onClick={() => setAiPrompt(q)}
                className="rounded-full border border-[#E6E0F0] bg-[#FAF8FD] px-3 py-1 text-xs font-medium text-[#310264] hover:border-[#9403AC]"
              >
                <Sparkles className="mr-1 inline h-3 w-3 text-[#F86805]" />
                {q}
              </button>
            ))}
          </div>

          {aiError && <p role="alert" className="mt-4 text-sm text-rose-800">{aiError}</p>}
          {aiResponse && (
            <div className="mt-6 space-y-3 rounded-xl border border-[#9403AC]/25 bg-[#FAF5FD] p-5">
              <div className="text-sm font-medium text-[#1A0D2E] leading-relaxed">{aiResponse.answer}</div>
              <div className="border-t border-[#E6E0F0] pt-3 text-xs text-[#5B4D72]">
                <div><strong className="text-[#310264]">Data Basis:</strong> {aiResponse.basis}</div>
                <div className="mt-1"><strong className="text-[#A30653]">Control Guardrail:</strong> {aiResponse.guardrail}</div>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (!data && !loading && overviewError) return (
    <section role="alert" className="space-y-3 rounded-2xl bg-white p-5 text-sm">
      <p>Could not refresh the portfolio. Check your connection and try again.</p>
      <button className="rc-btn-primary rounded-xl px-4 py-3" onClick={loadOverview}>Retry dashboard</button>
    </section>
  );

  if (!data) {
    return (
      <div role="status" className="rounded-2xl border border-[#E6E0F0] bg-white p-12 text-center text-sm text-[#5B4D72]">
        Loading portfolio overview…
      </div>
    );
  }

  return (
    <div className="portfolio-overview space-y-5">
      {/* Page Title Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-lg font-extrabold text-[#310264]">
            Dashboard — Portfolio Overview
          </h1>
          {data.asOf && <p className="mt-1 text-xs text-[#5B4D72]">
            Updated <time dateTime={data.asOf}>{new Date(data.asOf).toLocaleTimeString('en-GB',{timeZone:'Africa/Nairobi'})}</time> EAT · Refreshes every 15 seconds
          </p>}
          {overviewError && <p role="alert" className="text-sm font-semibold text-rose-800">Refresh failed. Showing the last successful update.</p>}
          {!!data.readiness?.seedMarkers && <p className="mt-1 text-xs font-semibold text-amber-800">
            This database still contains seed records. Review balances before using these figures for reporting.
          </p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={loadOverview}
            disabled={loading}
            className="rounded-xl border border-[#E6E0F0] bg-white px-3 py-1.5 text-xs font-semibold text-[#310264] hover:bg-[#FAF8FD]"
          >
            {loading ? 'Refreshing…' : 'Refresh Live Metrics'}
          </button>
          {!user?.isPreview && user?.access?.allowedSubmodules.includes('testing-dashboard:preview') && (
          <button
            type="button"
            onClick={() => onNavigate('testing-dashboard:preview')}
            className="rc-btn-orange rounded-xl px-3.5 py-1.5 text-xs font-semibold"
          >
            Open Portal Preview
          </button>
          )}
        </div>
      </div>

      {user?.access?.allowedSubmodules.includes('dashboard:quick-search') && searchPanel}

      {/* TIER 1: 10 Core Metric Cards (Section 4.3) */}
      {hasWidget('wgt_core_kpis') && (
        <section aria-label="Core Portfolio Metrics">
          <div className="portfolio-cards grid gap-3">
            {!data.coreMetrics.length && <p className="col-span-full rounded-xl bg-white p-4">No portfolio metrics available yet.</p>}
            {data.coreMetrics.map((m) => (
              <MetricCard
                key={m.id}
                label={m.label}
                value={m.formattedValue}
                tone={m.tone}
                sparkline={m.sparkline}
              />
            ))}
          </div>
        </section>
      )}

      {hasWidget('wgt_4eyes_approvals') && (
        <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
          <div className="flex flex-wrap gap-3 items-center justify-between">
            <h2 className="text-sm font-bold text-[#310264]">Priority Actions</h2>
            <button
              type="button"
              onClick={() => onNavigate('operations:queues')}
              className="text-[11px] font-semibold text-[#9403AC] hover:underline"
            >
              View all actions
            </button>
          </div>
          <div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {!data.priorityActions.length && <p className="col-span-full text-sm text-[#514367]">No priority actions are waiting for you.</p>}
            {data.priorityActions.map((act) => (
              <div key={act.id} className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Badge>{act.priority}</Badge>
                  <span className="text-[13px] font-semibold text-[#5B4D72]">{act.assigned_role?.replaceAll('_', ' ')}</span>
                </div>
                <div className="mt-1 font-medium text-[#1A0D2E]">{act.title}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TIER 2: Performance Visualisations */}
      {(hasWidget('wgt_disbursement_velocity') || hasWidget('wgt_product_mix')) && (
        <section className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {hasWidget('wgt_disbursement_velocity') && (
            <div className={`${hasWidget('wgt_product_mix') ? 'lg:col-span-7' : 'lg:col-span-12'} rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs`}>
              <div className="mb-2.5 flex flex-wrap gap-2 items-center justify-between">
                <h2 className="text-sm font-bold text-[#310264]">Disbursement vs. Collection Performance</h2>
                <Badge tone="purple">Portfolio data</Badge>
              </div>
              <DisbursementCollectionChart data={data.monthlyPerformance} />
            </div>
          )}

          {hasWidget('wgt_product_mix') && (
            <div className={`${hasWidget('wgt_disbursement_velocity') ? 'lg:col-span-5' : 'lg:col-span-12'} rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs`}>
              <div className="mb-2.5 flex flex-wrap gap-2 items-center justify-between">
                <h2 className="text-sm font-bold text-[#310264]">Exposure by product</h2>
                <Badge tone="orange">{data.productDiversity.length} products</Badge>
              </div>
              <ProductDiversityChart slices={data.productDiversity} />
            </div>
          )}
        </section>
      )}

      {hasWidget('wgt_par_funnel') && (
        <section className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
                <h2 className="mb-3 text-sm font-bold text-[#310264]">Origination Funnel</h2>
                <OriginationFunnel stages={data.originationFunnel} />
              </div>

              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
                <h2 className="mb-3 text-sm font-bold text-[#310264]">Arrears / PAR Ageing</h2>
                <ParAgeingChart buckets={data.parAgeing} />
              </div>

        </section>
      )}

      {widgetSet &&
        !hasWidget('wgt_core_kpis') &&
        !hasWidget('wgt_disbursement_velocity') &&
        !hasWidget('wgt_product_mix') &&
        !hasWidget('wgt_par_funnel') &&
        !hasWidget('wgt_4eyes_approvals') && (
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-8 text-center text-xs text-[#5B4D72]">
            All executive dashboard widgets are currently disabled for role{' '}
            <strong className="text-[#310264]">{user?.access?.roleName || user?.role}</strong>. An administrator can
            enable widgets under <strong>Settings &rsaquo; Widgets</strong>.
          </div>
        )}

      {data.readiness && (
        <details className="rounded-2xl border border-[#E6E0F0] bg-white px-4 text-sm text-[#310264]">
          <summary className="cursor-pointer py-4 font-bold">
            Live data review · {Object.values(data.readiness).some(n => n > 0) ? 'Action required' : 'Manual sign-off required'}
          </summary>
          <dl className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {[
              ['Open ownership reviews', data.readiness.openOwnership],
              ['Quarantined records', data.readiness.quarantined],
              ['Nonstandard salary periods', data.readiness.invalidPeriods],
              ['Failed payment instructions', data.readiness.failedPayments],
              ['Incomplete or unbalanced journals', data.readiness.journalExceptions],
              ['Financial records with seed IDs', data.readiness.seedMarkers],
            ].map(([label,count]) => <div key={label} className="rounded-xl bg-[#FAF8FD] p-3">
              <dt>{label}</dt><dd className="text-lg font-bold">{count}</dd>
            </div>)}
          </dl>
          <p className="py-3 text-xs">Seed IDs cover invoices, advances, payment instructions and reconciliation entries. Review all opening balances and owners before cutover. These counts cannot certify live data.</p>
          <div className="flex flex-wrap gap-2 pb-4">
            <button className="rounded-xl border px-3 py-3" onClick={() => onNavigate('settings:audit-trail')}>Audit trail</button>
            <button className="rounded-xl border px-3 py-3" onClick={() => onNavigate('payments:outbound')}>Outbound payments</button>
            <button className="rounded-xl border px-3 py-3" onClick={() => onNavigate('payroll:rosters')}>Payroll rosters</button>
          </div>
        </details>
      )}

      {/* Quick stats: the server sends these only to roles allowed to see them. */}
      {data.quickStats && (
        <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <div className="rounded-2xl border border-[#E6E0F0] bg-white px-4 py-3 text-xs shadow-xs">
            <div className="font-bold uppercase text-[#5B4D72]">SA Auto-Approval Rate</div>
            <div className="mt-2 font-mono-num text-base font-extrabold text-[#310264]">
              {data.quickStats.totalSalaryAdvances ? data.quickStats.autoApprovalRatePct + '% · ' + data.quickStats.totalSalaryAdvances + (data.quickStats.totalSalaryAdvances === 1 ? ' advance' : ' advances') : 'No advances yet'}
            </div>
          </div>
          <div className="rounded-2xl border border-[#E6E0F0] bg-white px-4 py-3 text-xs shadow-xs">
            <div className="font-bold uppercase text-[#5B4D72]">Pending Clearing</div>
            <div className="mt-2 font-mono-num text-base font-extrabold text-[#973b06]">
              {data.quickStats.pendingClearingCount ? data.quickStats.pendingClearingCount + ' pending · ' + formatKes(data.quickStats.pendingClearingCents) : 'Nothing pending'}
            </div>
          </div>
          <div className="rounded-2xl border border-[#E6E0F0] bg-white px-4 py-3 text-xs shadow-xs">
            <div className="font-bold uppercase text-[#5B4D72]">Collection Efficiency</div>
            <div className="mt-2 font-mono-num text-base font-extrabold text-[#086371]">
              {data.quickStats.collectionEfficiencyPct}%
            </div>
          </div>
          <div className="rounded-2xl border border-[#E6E0F0] bg-white px-4 py-3 text-xs shadow-xs">
            <div className="font-bold uppercase text-[#5B4D72]">Payroll Batch Turnaround</div>
            <div className="mt-2 font-mono-num text-base font-extrabold text-[#9403AC]">
              {data.quickStats.payrollBatchesCount ? data.quickStats.avgBatchTurnaroundMins + ' min avg · ' + data.quickStats.payrollBatchesCount + ' locked' : 'No locked batches'}
            </div>
          </div>
        </section>
      )}

      {data.canViewLedger && <>
      <section className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-xs">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-bold text-[#310264]">Portfolio Detail Ledger</h2>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
              <input
                aria-label="Filter ledger"
                value={ledgerSearch}
                onChange={(e) => setLedgerSearch(e.target.value)}
                placeholder="Search borrower or facility..."
                className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] py-1.5 pl-8 pr-3 text-xs focus:border-[#9403AC] focus:outline-none"
              />
            </div>
            <div className="flex items-center gap-1 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-2.5 py-1.5 text-xs">
              <Filter className="h-3.5 w-3.5 text-[#5B4D72]" />
              <select aria-label="Filter product family"
                value={productFilter}
                onChange={(e) => setProductFilter(e.target.value)}
                className="bg-transparent text-xs font-medium text-[#310264] focus:outline-none"
              >
                <option value="ALL">All Products</option>
                <option value="PAYROLL_FINANCING">Payroll Financing</option>
                <option value="WORKING_CAPITAL">Working Capital</option>
                <option value="DIGITAL_INFRASTRUCTURE">Digital Infrastructure</option>
              </select>
            </div>
            <button
              type="button"
              onClick={() => setMasked((m) => !m)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#E6E0F0] px-3 py-1.5 text-xs font-semibold text-[#310264] hover:bg-[#FAF8FD]"
            >
              {masked ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
              {masked ? 'Unmask IDs' : 'Mask IDs'}
            </button>
            <button
              type="button"
              disabled={!filteredLedger.length}
              onClick={exportCsv}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#310264] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#9403AC]"
            >
              <Download className="h-3.5 w-3.5" /> Export CSV
            </button>
          </div>
        </div>

        <div role="region" aria-label="Portfolio detail ledger" tabIndex={0} className="ledger-lines overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[11px] font-bold uppercase tracking-wider text-[#5B4D72]">
                <th className="px-3 py-2.5">Facility ID</th>
                <th className="px-3 py-2.5">Borrower / SME</th>
                <th className="px-3 py-2.5">Product Family</th>
                <th className="px-3 py-2.5">Approved Limit</th>
                <th className="px-3 py-2.5">Outstanding</th>
                <th className="px-3 py-2.5">Due / Constraint</th>
                <th className="px-3 py-2.5">Status</th>
                <th className="px-3 py-2.5 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E6E0F0]">
              {!filteredLedger.length && <tr><td colSpan={8} className="p-4 text-sm">{data.portfolioLedger.length ? 'No facilities match the selected filters.' : 'No facilities are available in this ledger yet.'}</td></tr>}
              {filteredLedger.map((f) => (
                <tr key={f.id} className="hover:bg-[#FAF8FD]">
                  <td data-label="Facility ID" className="px-3 py-3 font-mono-num font-semibold text-[#310264]">{f.facility_no}</td>
                  <td data-label="Borrower" className="px-3 py-3">
                    <div className="font-semibold text-[#1A0D2E]">{f.obligor_name}</div>
                    <div className="text-[10px] text-[#5B4D72]">
                      {f.obligor_type} • Ref: {maskId(f.obligor_id, masked)}
                    </div>
                  </td>
                  <td data-label="Product" className="px-3 py-3">
                    <div className="font-medium text-[#1A0D2E]">{f.product_family.replace(/_/g, ' ')}</div>
                    <div className="text-[10px] text-[#5B4D72]">{f.structure}</div>
                  </td>
                  <td data-label="Approved limit" className="px-3 py-3 font-mono-num">{formatKes(f.approved_limit_cents)}</td>
                  <td data-label="Outstanding" className="px-3 py-3 font-mono-num font-bold text-[#310264]">
                    {formatKes(f.outstanding_principal_cents)}
                  </td>
                  <td data-label="Due date" className="px-3 py-3">
                    <div className="font-mono-num">{f.effective_due_date || f.next_due_date || '—'}</div>
                    {f.controlling_constraint && (
                      <div className="text-[10px] font-semibold text-[#A30653]">
                        {f.controlling_constraint.replace(/_/g, ' ')}
                      </div>
                    )}
                  </td>
                  <td data-label="Status" className="px-3 py-3">
                    <Badge>{f.status}</Badge>
                    {f.days_past_due > 0 && (
                      <span className="ml-1.5 text-[10px] font-bold text-rose-600">{f.days_past_due} DPD</span>
                    )}
                  </td>
                  <td data-label="Action" className="px-3 py-3 text-right">
                    <button
                      type="button"
                      onClick={() => setSelectedFacility(f)}
                      className="rounded-lg border border-[#E6E0F0] px-2.5 py-1 text-[11px] font-semibold text-[#9403AC] hover:bg-[#9403AC] hover:text-white"
                    >
                      Inspect
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      </>}

      <Modal
        open={!!selectedFacility}
        onClose={() => setSelectedFacility(null)}
        title={selectedFacility ? `Facility ${selectedFacility.facility_no}` : ''}
        subtitle={selectedFacility ? `${selectedFacility.obligor_name} • ${selectedFacility.product_family}` : ''}
      >
        {selectedFacility && (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <div className="rounded-xl bg-[#FAF8FD] p-3 border border-[#E6E0F0]">
                <div className="text-[#5B4D72]">Approved Limit</div>
                <div className="mt-1 font-mono-num text-sm font-bold text-[#310264]">
                  {formatKes(selectedFacility.approved_limit_cents)}
                </div>
              </div>
              <div className="rounded-xl bg-[#FAF8FD] p-3 border border-[#E6E0F0]">
                <div className="text-[#5B4D72]">Disbursed Principal</div>
                <div className="mt-1 font-mono-num text-sm font-bold text-[#9403AC]">
                  {formatKes(selectedFacility.disbursed_principal_cents)}
                </div>
              </div>
              <div className="rounded-xl bg-[#FAF8FD] p-3 border border-[#E6E0F0]">
                <div className="text-[#5B4D72]">Outstanding Principal</div>
                <div className="mt-1 font-mono-num text-sm font-bold text-[#F86805]">
                  {formatKes(selectedFacility.outstanding_principal_cents)}
                </div>
              </div>
            </div>
            <div className="rounded-xl border border-[#E6E0F0] p-4 space-y-2">
              <div><strong>Repayment Mode:</strong> {selectedFacility.repayment_mode}</div>
              <div><strong>Next Due Date:</strong> {selectedFacility.effective_due_date || selectedFacility.next_due_date || '—'}</div>
              <div><strong>Maturity Date:</strong> {selectedFacility.maturity_date || '—'}</div>
              {selectedFacility.controlling_constraint && (
                <div className="text-[#A30653]">
                  <strong>Payroll Controlling Maturity Constraint:</strong> {selectedFacility.controlling_constraint}
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};
