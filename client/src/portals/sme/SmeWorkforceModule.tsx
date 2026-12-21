import { EditPay,salaryMethod } from '../../components/PayrollDestination';
import { MonthlyRoster } from './MonthlyRoster';
import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Edit3,
  FileSpreadsheet,
  History,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Upload,
  UserCheck,
  UserPlus,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { formatKes, type AuthUser } from '../../types';
import { Badge } from '../../components/common/Badge';

interface SmeWorkforceModuleProps {
  activeNav: string;
  user: AuthUser;
  employerScope?: string;
  initialReview?: {period:string;revision:number;late:boolean};
  data: any;
  onReload: () => void;
  onNavigate?: (navId: string) => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}


function downloadTextFile(filename: string, mime: string, text: string) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function downloadCsv(filename: string, headers: string[], rows: (string | number)[][]) {
  const esc = (v: string | number) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n');
  downloadTextFile(filename, 'text/csv;charset=utf-8;', csv);
}

export const SmeWorkforceModule: React.FC<SmeWorkforceModuleProps> = ({
  activeNav,
  user,
  onNotify,
  employerScope,
  initialReview,
  data,
  onReload,
  onNavigate,

}) => {
  const sub: 'roster' | 'upload' | 'history' =
    activeNav === 'sme:roster-upload' ? 'upload' : activeNav === 'sme:roster-history' ? 'history' : 'roster';

  const managesRoster = !user.isPreview && (user.portal === 'SME' && ['PRIMARY_OWNER','HR_MANAGER','PAYROLL_PREPARER','PAYROLL_APPROVER','DIRECTOR'].includes(user.role));
  const canAdd = managesRoster && !!user.access?.capabilities.canAdd;
  const canEdit = managesRoster && !!user.access?.capabilities.canEdit;
  const employees = data.employees || [];
  const salaryAdvances = data.salaryAdvances || [];
  const rosterPeriods = data.rosterPeriods || [];
  const statusHistory = data.statusHistory || [];
  const sme = data.sme || {};

  const rosterViews = onNavigate && (
    <div role="group" aria-label="Roster views" className="inline-flex gap-1 rounded-xl border border-[#E6E0F0] bg-white p-1">
      {([['roster', 'sme:roster', 'Current'], ['history', 'sme:roster-history', 'History']] as const).map(([key, id, label]) => (
        <button key={id} type="button" aria-pressed={sub === key} onClick={() => onNavigate(id)}
          className={'min-h-11 rounded-lg px-4 py-2 text-sm font-semibold ' + (sub === key ? 'bg-[#310264] text-white' : 'text-[#5B4D72] hover:bg-purple-50')}>
          {label}
        </button>
      ))}
    </div>
  );

  // Roster filters & inspector
  const [focus,setFocus]=useState('');
  function openMonthly(id=''){setFocus(id);onNavigate?.('sme:roster-upload');}
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [channelFilter, setChannelFilter] = useState('ALL');
  const [selectedEmpId, setSelectedEmpId] = useState('');

  // Snapshots / audit trail filters
  const [auditFilter, setAuditFilter] = useState<'ALL' | 'DEPARTURES' | 'SALARY_CHANGES'>('ALL');
  const [auditSearch, setAuditSearch] = useState('');

  // Top-level derived maps & metrics
  const advanceMap = useMemo(() => {
    const byEmp = new Map<string, { totalCents: number; items: any[] }>();
    for (const a of salaryAdvances) {
      if (['DISBURSED', 'APPROVED', 'EMPLOYER_OVERDUE'].includes(a.status)) {
        const cur = byEmp.get(a.employee_id) || { totalCents: 0, items: [] };
        cur.totalCents += Number(a.requested_amount_cents || 0);
        cur.items.push(a);
        byEmp.set(a.employee_id, cur);
      }
    }
    return byEmp;
  }, [salaryAdvances]);

  const rosterSummary = useMemo(() => {
    const active = employees.filter((e: any) => e.status === 'ACTIVE');
    const netRollCents = active.reduce((s: number, e: any) => s + Number(e.net_salary_cents || 0), 0);
    const totalSaCapCents = active.reduce((s: number, e: any) => s + Math.floor(Number(e.net_salary_cents || 0) / 100 / 3) * 100, 0);
    const activeDrawnCents = Array.from(advanceMap.values()).reduce((s, v) => s + v.totalCents, 0);
    const departedObligors = employees.filter(
      (e: any) => e.status !== 'ACTIVE' && (advanceMap.get(e.id)?.totalCents || 0) > 0
    );
    return {
      activeCount: active.length,
      totalCount: employees.length,
      netRollCents,
      totalSaCapCents,
      activeDrawnCents,
      departedObligorsCount: departedObligors.length,
      departedObligorCents: departedObligors.reduce((s: number, e: any) => s + (advanceMap.get(e.id)?.totalCents || 0), 0),
    };
  }, [employees, advanceMap]);

  const filteredEmployees = useMemo(() => {
    const q = search.trim().toLowerCase();
    return employees.filter((e: any) => {
      if (statusFilter !== 'ALL' && e.status !== statusFilter) return false;
      if (channelFilter !== 'ALL' && e.payout_channel !== channelFilter) return false;
      if (
        q &&
        !`${e.full_name} ${e.employee_code} ${e.national_id} ${e.phone} ${e.payout_account || ''}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [employees, search, statusFilter, channelFilter]);

  const selectedEmployee = useMemo(
    () => filteredEmployees.find((e: any) => e.id === selectedEmpId) || filteredEmployees[0] || null,
    [filteredEmployees, selectedEmpId]
  );

  const filteredHistory = useMemo(() => {
    const q = auditSearch.trim().toLowerCase();
    return statusHistory.filter((h: any) => {
      if (auditFilter === 'DEPARTURES' && !['FIRED', 'LEFT', 'DEACTIVATED'].includes(h.new_status)) return false;
      if (auditFilter === 'SALARY_CHANGES' && Number(h.previous_salary_cents) === Number(h.new_salary_cents)) return false;
      if (
        q &&
        !`${h.employee_name || ''} ${h.employee_code || ''} ${h.previous_status} ${h.new_status} ${h.reason || ''}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [statusHistory, auditFilter, auditSearch]);
  const exportRosterCsv = () => {
    downloadCsv(
      `ritch-capital-roster-${sme.id || 'sme'}.csv`,
      ['Code', 'Full Name', 'National ID', 'Phone', 'Net Salary (KES)', '1/3 SA Cap (KES)', 'Channel', 'Account', 'Status'],
      filteredEmployees.map((e: any) => [
        e.employee_code,
        e.full_name,
        e.national_id,
        e.phone,
        (Number(e.net_salary_cents || 0) / 100).toFixed(2),
        (Math.floor(Number(e.net_salary_cents || 0) / 100 / 3)).toFixed(2),
        e.payout_channel,
        e.payout_account || '',
        e.status,
      ])
    );
  };

  const exportAuditCsv = () => {
    downloadCsv(
      `ritch-capital-workforce-audit-${sme.id || 'sme'}.csv`,
      ['Date', 'Code', 'Employee', 'Prev Status', 'New Status', 'Prev Net (KES)', 'New Net (KES)', 'Audit Reason'],
      filteredHistory.map((h: any) => [
        h.created_at || '',
        h.employee_code || h.employee_id,
        h.employee_name || 'Employee',
        h.previous_status,
        h.new_status,
        (Number(h.previous_salary_cents || 0) / 100).toFixed(2),
        (Number(h.new_salary_cents || 0) / 100).toFixed(2),
        h.reason || '',
      ])
    );
  };

  return (
    <div className="space-y-6">
      {/* ===================================================================== */}
      {/* SUBMODULE 1: WORKFORCE > ROSTER (sme:roster)                          */}
      {/* ===================================================================== */}
      {sub === 'roster' && (
        <div className="space-y-5">
          {rosterViews}
          <div className="rounded-2xl bg-gradient-to-r from-[#310264] via-[#4A0580] to-[#9403AC] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                  <Users className="h-3.5 w-3.5" />
                  Confirmed Net-Salary Employee Roster (Section 2.2)
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Employee Directory, 1/3 Advance Eligibility &amp; Lifecycle Control
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Manage active net take-home salaries (no statutory PAYE/NSSF/SHIF calcs), payout accounts &amp; departure obligor safeguards.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!canAdd}
                  onClick={() => openMonthly('new')}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#E05C00]"
                >
                  <UserPlus className="h-3.5 w-3.5" /> Add Employee
                </button>
                <button
                  type="button"
                  onClick={exportRosterCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> Export Roster CSV
                </button>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => openMonthly()}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                  >
                    <Upload className="h-3.5 w-3.5" /> Open monthly roll call
                  </button>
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

          {/* Roster-Only 4-Card KPI Strip */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Active Eligible Staff</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#310264]">
                {rosterSummary.activeCount} <span className="text-xs font-semibold text-[#5B4D72]">/ {rosterSummary.totalCount}</span>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Confirmed active payroll roster</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Monthly Confirmed Net Roll</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#9403AC]">
                {formatKes(rosterSummary.netRollCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Net salary basis only (post-deductions)</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Total 1/3 Advance Capacity</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#087F8C]">
                {formatKes(rosterSummary.totalSaCapCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                Active drawn: {formatKes(rosterSummary.activeDrawnCents)}
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Departed Obligor Alerts</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className={`font-mono-num text-xl font-extrabold ${rosterSummary.departedObligorsCount > 0 ? 'text-[#A30653]' : 'text-[#087F8C]'}`}>
                  {rosterSummary.departedObligorsCount}
                </span>
                <span className="text-xs font-semibold text-[#5B4D72]">staff</span>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                Obligor balance: {formatKes(rosterSummary.departedObligorCents)}
              </div>
            </div>
          </div>

          {/* Search & Filters */}
          <div className="flex flex-wrap items-center gap-2.5 rounded-2xl border border-[#E6E0F0] bg-white p-3.5 text-xs">
            <div className="relative flex-1 min-w-[210px]">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search employee name, code, National ID, phone, account..."
                className="w-full rounded-xl border border-[#E6E0F0] py-2 pl-8 pr-3 text-xs focus:border-[#9403AC] focus:outline-none"
              />
            </div>
            <div className="flex flex-wrap gap-1.5">
              {['ALL', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED', 'FIRED', 'LEFT'].map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setStatusFilter(st)}
                  className={`rounded-full border px-2.5 py-1 text-[11px] font-semibold transition ${
                    statusFilter === st ? 'border-[#310264] bg-[#310264] text-white' : 'border-[#E6E0F0] bg-[#FAF8FD] text-[#5B4D72]'
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>
            <select
              aria-label="Payout channel filter" value={channelFilter}
              onChange={(e) => setChannelFilter(e.target.value)}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2 text-xs"
            >
              <option value="ALL">All Payout Channels</option>
              <option value="MPESA">M-Pesa Only</option>
              <option value="BANK">Bank Only</option><option value="AIRTEL">Airtel Money</option>
            </select>
          </div>

          {/* Split-Pane Directory + Sticky Employee Inspector */}
          <div className="grid gap-5 lg:grid-cols-12">
            {/* Left 7 Cols: Employee Cards */}
            <div className="lg:col-span-7 space-y-2.5">
              {filteredEmployees.length === 0 ? (
                <div className="rounded-2xl border border-[#E6E0F0] bg-white p-10 text-center text-xs text-[#5B4D72]">
                  No employees match your filters. Click <strong>+ Add Employee</strong> to onboard staff.
                </div>
              ) : (
                filteredEmployees.map((e: any) => {
                  const isSel = selectedEmployee?.id === e.id;
                  const cap = Math.floor(Number(e.net_salary_cents || 0) / 100 / 3) * 100;
                  const drawn = advanceMap.get(e.id)?.totalCents || 0;
                  const utilPct = cap > 0 ? Math.min(100, Math.round((drawn / cap) * 100)) : 0;
                  return (
                    <div
                      key={e.id}
                      onClick={() => setSelectedEmpId(e.id)}
                      className={`cursor-pointer rounded-2xl border p-4 text-xs transition ${
                        isSel
                          ? 'border-[#9403AC] bg-[#FAF5FF] shadow-xs ring-1 ring-[#9403AC]/30'
                          : 'border-[#E6E0F0] bg-white hover:border-[#9403AC]/50'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono-num font-bold text-[#9403AC]">{e.employee_code}</span>
                          <span className="text-sm font-extrabold text-[#310264]">{e.full_name}</span>
                          <Badge tone={e.status === 'ACTIVE' ? 'teal' : e.status === 'SUSPENDED' ? 'gold' : 'magenta'}>
                            {e.status}
                          </Badge>
                        </div>
                        <Badge tone={e.payout_channel === 'MPESA' ? 'teal' : 'purple'}>
                          {salaryMethod(e.payout_channel)}: {e.payout_account || e.phone}
                        </Badge>
                      </div>

                      <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[11px] text-[#5B4D72]">
                        <span>National ID: <strong className="font-mono-num text-[#1A0D2E]">{e.national_id}</strong></span>
                        <span>Phone: <strong className="font-mono-num text-[#1A0D2E]">{e.phone}</strong></span>
                      </div>

                      <div className="mt-3 grid grid-cols-3 gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-2.5 font-mono-num text-[11px]">
                        <div>
                          <div className="font-sans text-[10px] text-[#5B4D72]">Confirmed Net Salary</div>
                          <div className="font-bold text-[#310264]">{formatKes(e.net_salary_cents)}</div>
                        </div>
                        <div>
                          <div className="font-sans text-[10px] text-[#5B4D72]">1/3 SA Cap</div>
                          <div className="font-bold text-[#9403AC]">{formatKes(cap)}</div>
                        </div>
                        <div className="text-right">
                          <div className="font-sans text-[10px] text-[#5B4D72]">Active SA Drawn</div>
                          <div className={`font-extrabold ${drawn > 0 ? 'text-[#F86805]' : 'text-[#087F8C]'}`}>
                            {formatKes(drawn)} ({utilPct}%)
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Right 5 Cols: Sticky 360° Employee Inspector */}
            <div className="lg:col-span-5">
              {selectedEmployee ? (
                <div className="sticky top-4 space-y-4 rounded-2xl border border-[#E6E0F0] bg-white p-5 text-xs shadow-xs">
                  <div className="flex items-start justify-between gap-2 border-b border-[#E6E0F0] pb-3">
                    <div>
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono-num font-bold text-[#9403AC]">{selectedEmployee.employee_code}</span>
                        <Badge tone={selectedEmployee.status === 'ACTIVE' ? 'teal' : 'magenta'}>{selectedEmployee.status}</Badge>
                      </div>
                      <h2 className="mt-1 text-base font-extrabold text-[#310264]">{selectedEmployee.full_name}</h2>
                      <div className="text-[11px] text-[#5B4D72]">
                        ID: {selectedEmployee.national_id} · {selectedEmployee.phone}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={!canEdit}
                      onClick={() => openMonthly(selectedEmployee.id)}
                      className="inline-flex items-center gap-1 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3 py-1.5 font-semibold text-[#310264] hover:border-[#9403AC]"
                    >
                      <Edit3 className="h-3.5 w-3.5" /> Edit Salary
                    </button>
                  </div>

                  {/* 1/3 Advance Capacity Progress */}
                  {(() => {
                    const cap = Math.floor(Number(selectedEmployee.net_salary_cents || 0) / 100 / 3) * 100;
                    const info = advanceMap.get(selectedEmployee.id);
                    const drawn = info?.totalCents || 0;
                    const avail = Math.max(0, cap - drawn);
                    const pct = cap > 0 ? Math.min(100, Math.round((drawn / cap) * 100)) : 0;
                    return (
                      <div className="rounded-xl border border-[#9403AC]/25 bg-[#FAF5FF] p-3.5 space-y-2">
                        <div className="flex justify-between">
                          <span className="font-bold text-[#310264]">Confirmed Net Salary &amp; 1/3 Eligibility</span>
                          <span className="font-mono-num font-extrabold text-[#310264]">{formatKes(selectedEmployee.net_salary_cents)}</span>
                        </div>
                        <div className="h-2 w-full overflow-hidden rounded-full bg-white">
                          <div
                            className={`h-full rounded-full ${pct >= 90 ? 'bg-[#A30653]' : pct > 0 ? 'bg-[#F86805]' : 'bg-[#087F8C]'}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <div className="flex justify-between font-mono-num text-[11px] text-[#5B4D72]">
                          <span>1/3 Cap: <strong className="text-[#9403AC]">{formatKes(cap)}</strong></span>
                          <span>Available: <strong className="text-[#087F8C]">{formatKes(avail)}</strong></span>
                        </div>
                      </div>
                    );
                  })()}

                  {/* Payout Details */}
                  <div className="grid grid-cols-2 gap-2.5 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3 text-[11px]">
                    <div>
                      <div className="text-[10px] uppercase text-[#5B4D72]">Payout Channel</div>
                      <div className="font-bold text-[#310264]">{salaryMethod(selectedEmployee.payout_channel)}</div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase text-[#5B4D72]">Account / Wallet</div>
                      <div className="font-mono-num font-semibold text-[#1A0D2E]"><span className="break-all">{selectedEmployee.payout_account || selectedEmployee.phone}</span></div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase text-[#5B4D72]">Bank Name</div>
                      <div className="font-semibold text-[#1A0D2E]">{selectedEmployee.bank_name || (selectedEmployee.payout_channel === 'MPESA' ? 'Safaricom M-Pesa' : '—')}</div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase text-[#5B4D72]">Effective Period</div>
                      <div className="font-mono-num font-semibold text-[#1A0D2E]">{selectedEmployee.effective_period || 'Current'}</div>
                    </div>
                  </div>

                  {canEdit&&selectedEmployee.status==='ACTIVE'&&<EditPay key={selectedEmployee.id} employeeId={selectedEmployee.id} name={selectedEmployee.full_name} smeId={selectedEmployee.sme_id}
                    current={{channel:selectedEmployee.payout_channel,account:selectedEmployee.payout_account,bank:selectedEmployee.bank_name||'',revision:selectedEmployee.preference_id||''}}
                    onSaved={m=>{onNotify(m);onReload()}}/>}
                  {/* Active Salary Advances Obligor List */}
                  <div className="space-y-1.5">
                    <div className="font-bold text-[#310264]">
                      Active Salary Advances ({(advanceMap.get(selectedEmployee.id)?.items || []).length})
                    </div>
                    {(advanceMap.get(selectedEmployee.id)?.items || []).length === 0 ? (
                      <p className="rounded-xl bg-[#FAF8FD] p-3 text-[11px] text-[#5B4D72]">
                        No active Salary Advances held by this employee.
                      </p>
                    ) : (
                      <div className="space-y-1.5">
                        {advanceMap.get(selectedEmployee.id)!.items.map((sa: any) => (
                          <div key={sa.id} className="flex items-center justify-between rounded-xl border border-[#F86805]/35 bg-[#FFF7ED] px-3 py-2 text-[11px]">
                            <div>
                              <span className="font-mono-num font-bold text-[#310264]">{sa.advance_no}</span>
                              <div className="text-[10px] text-[#5B4D72]">Requested: {String(sa.requested_at || '').slice(0, 10)}</div>
                            </div>
                            <div className="text-right">
                              <div className="font-mono-num font-bold text-[#F86805]">{formatKes(sa.requested_amount_cents)}</div>
                              <Badge tone="orange">{sa.status}</Badge>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Protected Lifecycle Transition Trigger */}
                  <div className="grid grid-cols-2 gap-2 pt-2 border-t border-[#E6E0F0]">
                    <button
                      type="button"
                      disabled={!canEdit}
                      onClick={() => openMonthly(selectedEmployee.id)}
                      className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#310264] px-3 py-2 font-bold text-white hover:bg-[#4A0580]"
                    >
                      <Wallet className="h-3.5 w-3.5" /> Edit payroll details
                    </button>
                    <button
                      type="button"
                      disabled={!canEdit}
                      onClick={() => openMonthly(selectedEmployee.id)}
                      className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#A30653]/40 bg-rose-50 px-3 py-2 font-bold text-[#A30653] hover:bg-rose-100"
                    >
                      <ShieldAlert className="h-3.5 w-3.5" /> Change Status
                    </button>
                  </div>
                </div>
              ) : (
                <div className="rounded-2xl border border-[#E6E0F0] bg-white p-8 text-center text-xs text-[#5B4D72]">
                  Select an employee from the roster to edit net salary, inspect active Salary Advances, or manage employment status.
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SUBMODULE 3: WORKFORCE > ROSTER HISTORY (sme:roster-history)             */}
      {/* ===================================================================== */}
      {sub==='upload' && <MonthlyRoster key={employerScope} scope={employerScope} initialReview={initialReview} focus={focus} onReload={onReload}/>}
      {sub === 'history' && (
        <div className="space-y-5">
          {rosterViews}
          <div className="rounded-2xl bg-gradient-to-r from-[#A30653] via-[#7c0440] to-[#310264] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                  <History className="h-3.5 w-3.5" />
                  Immutable Roster Periods &amp; Employee Transition Audit
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Confirmed Monthly Salary Snapshots &amp; Status History
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Trace every confirmed monthly net-salary snapshot, compensation amendment, and FIRED/LEFT departure audit event.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={exportAuditCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#E05C00]"
                >
                  <Download className="h-3.5 w-3.5" /> Export Audit Log CSV
                </button>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => openMonthly()}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                  >
                    <Plus className="h-3.5 w-3.5" /> Monthly roll call
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Snapshots-Only 4-Card KPI Strip */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Confirmed Periods</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#310264]">{rosterPeriods.length}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Immutable net-salary snapshots</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Latest Snapshot Roll</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#087F8C]">
                {formatKes(rosterPeriods[0]?.total_net_salary_cents || 0)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                {rosterPeriods[0] ? `Period ${rosterPeriods[0].period_label} (${rosterPeriods[0].total_employees} staff)` : 'No confirmed periods'}
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Audit Transitions</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#9403AC]">{statusHistory.length}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Recorded status &amp; salary events</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Departure Events</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#A30653]">
                {statusHistory.filter((h: any) => ['FIRED', 'LEFT', 'DEACTIVATED'].includes(h.new_status)).length}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">FIRED / LEFT / DEACTIVATED log</div>
            </div>
          </div>

          <div className="grid gap-5 lg:grid-cols-12">
            {/* Confirmed Periods Column */}
            <div className="lg:col-span-5 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3">
              <h2 className="text-sm font-extrabold text-[#310264]">Confirmed Monthly Roster Snapshots ({rosterPeriods.length})</h2>
              <div className="space-y-2.5 text-xs">
                {rosterPeriods.length === 0 ? (
                  <p className="rounded-xl bg-[#FAF8FD] p-5 text-[#5B4D72]">No confirmed roster snapshots yet.</p>
                ) : (
                  rosterPeriods.map((rp: any) => (
                    <div key={rp.id} className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3.5 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="font-mono-num text-sm font-extrabold text-[#310264]">Period {rp.period_label}</span>
                        <Badge tone="teal">{rp.status}</Badge>
                      </div>
                      <div className="grid grid-cols-3 gap-2 text-[11px]">
                        <div>Staff: <strong>{rp.total_employees}</strong></div>
                        <div>New: <strong className="text-[#087F8C]">{rp.new_count}</strong></div>
                        <div>Amended: <strong className="text-[#9403AC]">{rp.amended_count}</strong></div>
                      </div>
                      <div className="flex items-center justify-between border-t border-[#E6E0F0] pt-1.5 text-[11px]">
                        <span className="text-[#5B4D72]">Confirmed: {String(rp.confirmed_at || rp.created_at || '').slice(0, 10)}</span>
                        <strong className="font-mono-num text-[#310264]">{formatKes(rp.total_net_salary_cents)}</strong>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* Enriched Employee Audit Log */}
            <div className="lg:col-span-7 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-extrabold text-[#310264]">Employee Status &amp; Salary Audit Trail</h2>
                <div className="flex flex-wrap gap-1.5">
                  {([
                    { id: 'ALL', label: 'All Events' },
                    { id: 'DEPARTURES', label: 'Departures' },
                    { id: 'SALARY_CHANGES', label: 'Salary Changes' },
                  ] as const).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setAuditFilter(f.id)}
                      className={`rounded-full border px-2.5 py-1 text-[11px] font-semibold transition ${
                        auditFilter === f.id ? 'border-[#310264] bg-[#310264] text-white' : 'border-[#E6E0F0] bg-[#FAF8FD] text-[#5B4D72]'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
                <input
                  value={auditSearch}
                  onChange={(e) => setAuditSearch(e.target.value)}
                  placeholder="Search audit log by employee name, code, status, reason..."
                  className="w-full rounded-xl border border-[#E6E0F0] py-1.5 pl-8 pr-3 text-xs focus:border-[#A30653] focus:outline-none"
                />
              </div>

              <div className="max-h-[440px] space-y-2.5 overflow-y-auto pr-1 text-xs">
                {filteredHistory.length === 0 ? (
                  <p className="rounded-xl bg-[#FAF8FD] p-5 text-center text-[#5B4D72]">
                    No status or salary transitions match this filter.
                  </p>
                ) : (
                  filteredHistory.map((h: any) => (
                    <div key={h.id} className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3.5 space-y-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-mono-num font-bold text-[#9403AC]">{h.employee_code || h.employee_id}</span>
                          <span className="font-bold text-[#310264]">{h.employee_name || 'Employee'}</span>
                        </div>
                        <span className="font-mono-num text-[10px] text-[#5B4D72]">
                          {String(h.created_at || '').replace('T', ' ').slice(0, 16)}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[11px]">
                        <Badge tone={h.new_status === 'ACTIVE' ? 'teal' : 'magenta'}>
                          {h.previous_status} → {h.new_status}
                        </Badge>
                        {Number(h.previous_salary_cents) !== Number(h.new_salary_cents) && (
                          <span className="font-mono-num font-semibold text-[#087F8C]">
                            Net: {formatKes(h.previous_salary_cents)} → {formatKes(h.new_salary_cents)}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-[#5B4D72]">{h.reason || 'HR roster amendment'}</div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};
