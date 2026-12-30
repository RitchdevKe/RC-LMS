import { useKeptState } from '../../hooks/useKeptState';
import { QuickSearch } from './QuickSearch';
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
  incomeBreakdown?: { totalCents: number; monthCents: number; types: Array<{ id: string; label: string; cents: number; monthCents: number }> } | null;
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
  const [data, setData] = useKeptState<OverviewPayload | null>('dashboard:data', null);
  const [loading, setLoading] = useState(true);
  const [overviewError, setOverviewError] = useState(false);
  const [aiError, setAiError] = useState('');
  const [ledgerSearch, setLedgerSearch] = useState('');
  const [productFilter, setProductFilter] = useState('ALL');
  const [masked, setMasked] = useState(true);
  const [selectedFacility, setSelectedFacility] = useState<OverviewPayload['portfolioLedger'][0] | null>(null);

  // Quick Search & Seer AI states
  const [aiPrompt, setAiPrompt] = useState('Which facilities are overdue or have pending cheques?');
  const [aiResponse, setAiResponse] = useState<{ answer: string; basis: string; guardrail: string; source: string; tables: Array<{ title: string; count: number; columns: string[]; rows: string[][]; total?: string }> } | null>(null);
  const [aiLoading, setAiLoading] = useState(false);

  const fetching = React.useRef(false);
  const loadOverview = async (background = false) => {
    if (fetching.current) return;
    fetching.current = true;
    if (!background) setLoading(true);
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
  useVisibleRefresh(() => loadOverview(true), showMetrics);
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

  const askSeerAI = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!aiPrompt.trim()) return;
    setAiLoading(true);
    setAiError('');
    setAiResponse(null);
    try {
      const res = await apiFetch<{ answer: string; basis: string; guardrail: string; source: string; tables: Array<{ title: string; count: number; columns: string[]; rows: string[][]; total?: string }> }>(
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

  if (subTab === 'dashboard:quick-search') return <QuickSearch user={user}/>;

  if (subTab === 'dashboard:seer-ai') {
    return (
      <div className="space-y-6">
        <div className="rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-xs">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl rc-spectrum-bar text-white shadow">
              <Bot className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-[#162E6E]">Seer AI</h2>
              <p className="text-xs text-[#4A5878]">
                Ask in your own words. Answers come from live records your role can view. Seer AI cannot approve or change anything.
              </p>
            </div>
          </div>

          <form onSubmit={askSeerAI} className="mt-5 flex flex-col gap-3 sm:flex-row">
            <input
              aria-label="Portfolio question"
              value={aiPrompt}
              onChange={(e) => setAiPrompt(e.target.value)}
              maxLength={500}
              placeholder="For example: how much has a company paid this month?"
              className="flex-1 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-4 py-2.5 text-sm focus:border-[#0149C5] focus:outline-none"
            />
            <button
              type="submit"
              disabled={aiLoading || !aiPrompt.trim()}
              className="rc-btn-orange inline-flex items-center justify-center gap-2 rounded-xl px-5 py-2.5 text-sm font-semibold"
            >
              <Send className="h-4 w-4" />
              {aiLoading ? 'Checking records…' : 'Ask Seer AI'}
            </button>
          </form>

          <div className="mt-3 flex flex-wrap gap-2">
            {[
              'Which loans are overdue, and by how much?',
              'How much was paid this month?',
              'Which instalments are due in the next 30 days?',
              'Summarise the loan balance for each product',
            ].map((q) => (
              <button
                key={q}
                type="button"
                onClick={() => setAiPrompt(q)}
                className="rounded-full border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-1 text-xs font-medium text-[#162E6E] hover:border-[#0149C5]"
              >
                <Sparkles className="mr-1 inline h-3 w-3 text-[#0149C5]" />
                {q}
              </button>
            ))}
          </div>

          {aiError && <p role="alert" className="mt-4 text-sm text-rose-800">{aiError}</p>}
          {aiResponse && (
            <div className="mt-6 space-y-3 rounded-xl border border-[#0149C5]/25 bg-[#F1F6FF] p-5">
              <div className="text-sm font-medium text-[#0F1B3D] leading-relaxed">{aiResponse.answer}</div>
              <div className="border-t border-[#DCE4F2] pt-3 text-xs text-[#4A5878]">
                <p>{aiResponse.basis}</p>
                <p className="mt-1">{aiResponse.source === 'GROQ' ? 'Worded by Groq AI from the records below. Check important figures. ' : ''}{aiResponse.guardrail}</p>
              </div>
              {aiResponse.tables.filter((t) => t.rows.length > 0).map((t, i) => (
                <details key={i} open={aiResponse.tables.length === 1 || undefined} className="min-w-0 rounded-xl border border-[#DCE4F2] bg-white p-3 text-xs">
                  <summary className="cursor-pointer font-bold text-[#162E6E]">{t.title} ({t.count}){t.total && <span className="font-normal"> · {t.total}</span>}</summary>
                  <div className="mt-2 overflow-x-auto">
                    <table className="w-full text-left">
                      <thead><tr>{t.columns.map((h) => <th key={h} scope="col" className="whitespace-nowrap px-2 py-1.5 font-semibold text-[#4A5878]">{h}</th>)}</tr></thead>
                      <tbody>{t.rows.map((r, i) => <tr key={i} className="border-t border-[#E8EEF9]">{r.map((v, n) => <td key={n} className="whitespace-nowrap px-2 py-1.5">{v}</td>)}</tr>)}</tbody>
                    </table>
                  </div>
                  {t.count > t.rows.length && <p className="mt-2">Showing the first {t.rows.length} of {t.count}.</p>}
                </details>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (!data && !loading && overviewError) return (
    <section role="alert" className="space-y-3 rounded-2xl bg-white p-5 text-sm">
      <p>Could not refresh the portfolio. Check your connection and try again.</p>
      <button className="rc-btn-primary rounded-xl px-4 py-3" onClick={() => loadOverview()}>Retry dashboard</button>
    </section>
  );

  if (!data) {
    return (
      <div role="status" className="rounded-2xl border border-[#DCE4F2] bg-white p-12 text-center text-sm text-[#4A5878]">
        Loading portfolio overview…
      </div>
    );
  }

  return (
    <div className="portfolio-overview space-y-5">
      {/* Page Title Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-lg font-extrabold text-[#162E6E]">
            Dashboard — Portfolio Overview
          </h1>
          {data.asOf && <p className="mt-1 text-xs text-[#4A5878]">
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
            onClick={() => loadOverview()}
            disabled={loading}
            className="rounded-xl border border-[#DCE4F2] bg-white px-3 py-1.5 text-xs font-semibold text-[#162E6E] hover:bg-[#F7F9FE]"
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
          {data.incomeBreakdown && (
            <div className="mt-3 rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <h2 className="text-sm font-bold text-[#162E6E]">Fee &amp; interest income</h2>
                <p className="text-xs text-[#4A5878]">Total <b className="font-mono-num text-[#0F1B3D]">{formatKes(data.incomeBreakdown.totalCents)}</b> · This month <b className="font-mono-num text-[#0F1B3D]">{formatKes(data.incomeBreakdown.monthCents)}</b></p>
              </div>
              <dl className="mt-3 grid grid-cols-2 gap-2 lg:grid-cols-4">
                {data.incomeBreakdown.types.map((t) => (
                  <div key={t.id} className="min-w-0 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                    <dt className="text-xs text-[#4A5878]">{t.label}</dt>
                    <dd className="font-mono-num break-words text-sm font-extrabold text-[#0F1B3D]">{formatKes(t.cents)}</dd>
                    <dd className="text-[11px] text-[#4A5878]">{formatKes(t.monthCents)} this month</dd>
                  </div>
                ))}
              </dl>
              <p className="mt-2 text-[11px] text-[#4A5878]">Processing and access fees count when the money is paid out. Loan interest and maintenance fees count when they are repaid.</p>
            </div>
          )}
        </section>
      )}

      {hasWidget('wgt_4eyes_approvals') && (
        <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
          <div className="flex flex-wrap gap-3 items-center justify-between">
            <h2 className="text-sm font-bold text-[#162E6E]">Priority Actions</h2>
            <button
              type="button"
              onClick={() => onNavigate('operations:queues')}
              className="text-[11px] font-semibold text-[#0149C5] hover:underline"
            >
              View all actions
            </button>
          </div>
          <div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {!data.priorityActions.length && <p className="col-span-full text-sm text-[#3A4B6D]">No priority actions are waiting for you.</p>}
            {data.priorityActions.map((act) => (
              <div key={act.id} className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Badge>{act.priority}</Badge>
                  <span className="text-[13px] font-semibold text-[#4A5878]">{act.assigned_role?.replaceAll('_', ' ')}</span>
                </div>
                <div className="mt-1 font-medium text-[#0F1B3D]">{act.title}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TIER 2: Performance Visualisations */}
      {(hasWidget('wgt_disbursement_velocity') || hasWidget('wgt_product_mix')) && (
        <section className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {hasWidget('wgt_disbursement_velocity') && (
            <div className={`${hasWidget('wgt_product_mix') ? 'lg:col-span-7' : 'lg:col-span-12'} rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs`}>
              <div className="mb-2.5 flex flex-wrap gap-2 items-center justify-between">
                <h2 className="text-sm font-bold text-[#162E6E]">Disbursement vs. Collection Performance</h2>
                <Badge tone="purple">Portfolio data</Badge>
              </div>
              <DisbursementCollectionChart data={data.monthlyPerformance} />
            </div>
          )}

          {hasWidget('wgt_product_mix') && (
            <div className={`${hasWidget('wgt_disbursement_velocity') ? 'lg:col-span-5' : 'lg:col-span-12'} rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs`}>
              <div className="mb-2.5 flex flex-wrap gap-2 items-center justify-between">
                <h2 className="text-sm font-bold text-[#162E6E]">Exposure by product</h2>
                <Badge tone="orange">{data.productDiversity.length} products</Badge>
              </div>
              <ProductDiversityChart slices={data.productDiversity} />
            </div>
          )}
        </section>
      )}

      {hasWidget('wgt_par_funnel') && (
        <section className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
                <h2 className="mb-3 text-sm font-bold text-[#162E6E]">Origination Funnel</h2>
                <OriginationFunnel stages={data.originationFunnel} />
              </div>

              <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
                <h2 className="mb-3 text-sm font-bold text-[#162E6E]">Arrears / PAR Ageing</h2>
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
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-8 text-center text-xs text-[#4A5878]">
            All executive dashboard widgets are currently disabled for role{' '}
            <strong className="text-[#162E6E]">{user?.access?.roleName || user?.role}</strong>. An administrator can
            enable widgets under <strong>Settings &rsaquo; Widgets</strong>.
          </div>
        )}

      {data.readiness && (
        <details className="rounded-2xl border border-[#DCE4F2] bg-white px-4 text-sm text-[#162E6E]">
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
            ].map(([label,count]) => <div key={label} className="rounded-xl bg-[#F7F9FE] p-3">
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
          <div className="rounded-2xl border border-[#DCE4F2] bg-white px-4 py-3 text-xs shadow-xs">
            <div className="font-bold uppercase text-[#4A5878]">SA Auto-Approval Rate</div>
            <div className="mt-2 font-mono-num text-base font-extrabold text-[#162E6E]">
              {data.quickStats.totalSalaryAdvances ? data.quickStats.autoApprovalRatePct + '% · ' + data.quickStats.totalSalaryAdvances + (data.quickStats.totalSalaryAdvances === 1 ? ' advance' : ' advances') : 'No advances yet'}
            </div>
          </div>
          <div className="rounded-2xl border border-[#DCE4F2] bg-white px-4 py-3 text-xs shadow-xs">
            <div className="font-bold uppercase text-[#4A5878]">Pending Clearing</div>
            <div className="mt-2 font-mono-num text-base font-extrabold text-[#973b06]">
              {data.quickStats.pendingClearingCount ? data.quickStats.pendingClearingCount + ' pending · ' + formatKes(data.quickStats.pendingClearingCents) : 'Nothing pending'}
            </div>
          </div>
          <div className="rounded-2xl border border-[#DCE4F2] bg-white px-4 py-3 text-xs shadow-xs">
            <div className="font-bold uppercase text-[#4A5878]">Collection Efficiency</div>
            <div className="mt-2 font-mono-num text-base font-extrabold text-[#2F653B]">
              {data.quickStats.collectionEfficiencyPct}%
            </div>
          </div>
          <div className="rounded-2xl border border-[#DCE4F2] bg-white px-4 py-3 text-xs shadow-xs">
            <div className="font-bold uppercase text-[#4A5878]">Payroll Batch Turnaround</div>
            <div className="mt-2 font-mono-num text-base font-extrabold text-[#0149C5]">
              {data.quickStats.payrollBatchesCount ? data.quickStats.avgBatchTurnaroundMins + ' min avg · ' + data.quickStats.payrollBatchesCount + ' locked' : 'No locked batches'}
            </div>
          </div>
        </section>
      )}

      {data.canViewLedger && <>
      <section className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-bold text-[#162E6E]">Portfolio Detail Ledger</h2>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="absolute left-3 top-2.5 h-3.5 w-3.5 text-[#4A5878]" />
              <input
                aria-label="Filter ledger"
                value={ledgerSearch}
                onChange={(e) => setLedgerSearch(e.target.value)}
                placeholder="Search borrower or facility..."
                className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] py-1.5 pl-8 pr-3 text-xs focus:border-[#0149C5] focus:outline-none"
              />
            </div>
            <div className="flex items-center gap-1 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-2.5 py-1.5 text-xs">
              <Filter className="h-3.5 w-3.5 text-[#4A5878]" />
              <select aria-label="Filter product family"
                value={productFilter}
                onChange={(e) => setProductFilter(e.target.value)}
                className="bg-transparent text-xs font-medium text-[#162E6E] focus:outline-none"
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
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE4F2] px-3 py-1.5 text-xs font-semibold text-[#162E6E] hover:bg-[#F7F9FE]"
            >
              {masked ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
              {masked ? 'Unmask IDs' : 'Mask IDs'}
            </button>
            <button
              type="button"
              disabled={!filteredLedger.length}
              onClick={exportCsv}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#162E6E] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#0149C5]"
            >
              <Download className="h-3.5 w-3.5" /> Export CSV
            </button>
          </div>
        </div>

        <div role="region" aria-label="Portfolio detail ledger" tabIndex={0} className="ledger-lines overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[11px] font-bold uppercase tracking-wider text-[#4A5878]">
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
            <tbody className="divide-y divide-[#DCE4F2]">
              {!filteredLedger.length && <tr><td colSpan={8} className="p-4 text-sm">{data.portfolioLedger.length ? 'No facilities match the selected filters.' : 'No facilities are available in this ledger yet.'}</td></tr>}
              {filteredLedger.map((f) => (
                <tr key={f.id} className="hover:bg-[#F7F9FE]">
                  <td data-label="Facility ID" className="px-3 py-3 font-mono-num font-semibold text-[#162E6E]">{f.facility_no}</td>
                  <td data-label="Borrower" className="px-3 py-3">
                    <div className="font-semibold text-[#0F1B3D]">{f.obligor_name}</div>
                    <div className="text-[10px] text-[#4A5878]">
                      {f.obligor_type} • Ref: {maskId(f.obligor_id, masked)}
                    </div>
                  </td>
                  <td data-label="Product" className="px-3 py-3">
                    <div className="font-medium text-[#0F1B3D]">{f.product_family.replace(/_/g, ' ')}</div>
                    <div className="text-[10px] text-[#4A5878]">{f.structure}</div>
                  </td>
                  <td data-label="Approved limit" className="px-3 py-3 font-mono-num">{formatKes(f.approved_limit_cents)}</td>
                  <td data-label="Outstanding" className="px-3 py-3 font-mono-num font-bold text-[#162E6E]">
                    {formatKes(f.outstanding_principal_cents)}
                  </td>
                  <td data-label="Due date" className="px-3 py-3">
                    <div className="font-mono-num">{f.effective_due_date || f.next_due_date || '—'}</div>
                    {f.controlling_constraint && (
                      <div className="text-[10px] font-semibold text-[#B42318]">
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
                      className="rounded-lg border border-[#DCE4F2] px-2.5 py-1 text-[11px] font-semibold text-[#0149C5] hover:bg-[#0149C5] hover:text-white"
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
              <div className="rounded-xl bg-[#F7F9FE] p-3 border border-[#DCE4F2]">
                <div className="text-[#4A5878]">Approved Limit</div>
                <div className="mt-1 font-mono-num text-sm font-bold text-[#162E6E]">
                  {formatKes(selectedFacility.approved_limit_cents)}
                </div>
              </div>
              <div className="rounded-xl bg-[#F7F9FE] p-3 border border-[#DCE4F2]">
                <div className="text-[#4A5878]">Disbursed Principal</div>
                <div className="mt-1 font-mono-num text-sm font-bold text-[#0149C5]">
                  {formatKes(selectedFacility.disbursed_principal_cents)}
                </div>
              </div>
              <div className="rounded-xl bg-[#F7F9FE] p-3 border border-[#DCE4F2]">
                <div className="text-[#4A5878]">Outstanding Principal</div>
                <div className="mt-1 font-mono-num text-sm font-bold text-[#0149C5]">
                  {formatKes(selectedFacility.outstanding_principal_cents)}
                </div>
              </div>
            </div>
            <div className="rounded-xl border border-[#DCE4F2] p-4 space-y-2">
              <div><strong>Repayment Mode:</strong> {selectedFacility.repayment_mode}</div>
              <div><strong>Next Due Date:</strong> {selectedFacility.effective_due_date || selectedFacility.next_due_date || '—'}</div>
              <div><strong>Maturity Date:</strong> {selectedFacility.maturity_date || '—'}</div>
              {selectedFacility.controlling_constraint && (
                <div className="text-[#B42318]">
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
