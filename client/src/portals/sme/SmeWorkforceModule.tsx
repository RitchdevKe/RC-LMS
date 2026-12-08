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
import { apiFetch } from '../../api/client';
import { readRosterCsv } from './rosterCsv';
import { formatKes, type AuthUser } from '../../types';
import { Badge } from '../../components/common/Badge';

interface SmeWorkforceModuleProps {
  activeNav: string;
  user: AuthUser;
  employerScope?: string;
  data: any;
  onReload: () => void;
  onNavigate?: (navId: string) => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

const DEFAULT_CSV =
  'FullName,NationalID,Phone,NetSalaryKES,Channel,Account\nFaith Mutua,32445566,+254714556677,60000,MPESA,+254714556677\nKevin Otieno,33556677,+254725667788,48000,MPESA,+254725667788\nMercy Wambui,30112233,+254735778899,75000,BANK,011092837400';

const CSV_TEMPLATE =
  'FullName,NationalID,Phone,NetSalaryKES,Channel,Account\nJane Wanjiku,34112233,+254712345678,54000,MPESA,+254712345678\nPeter Kamau,29887766,0722987654,82000,BANK,011099887766';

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

function normalizedPhone(raw: string): string {
  const cleaned = raw.replace(/[\s()-]/g, '');
  return /^(\+254|254|0)(7|1)\d{8}$/.test(cleaned) ? '+254' + cleaned.slice(-9) : '';
}

export const SmeWorkforceModule: React.FC<SmeWorkforceModuleProps> = ({
  activeNav,
  user,
  employerScope,
  data,
  onReload,
  onNavigate,
  onNotify,
  onError,
}) => {
  const sub: 'roster' | 'upload' | 'history' =
    activeNav === 'sme:roster-upload' ? 'upload' : activeNav === 'sme:roster-history' ? 'history' : 'roster';

  const managesRoster = !user.isPreview && (user.portal === 'ADMIN' || ['PRIMARY_OWNER','PAYROLL_PREPARER','PAYROLL_APPROVER','DIRECTOR'].includes(user.role));
  const canAdd = managesRoster && !!user.access?.capabilities.canAdd;
  const canEdit = managesRoster && !!user.access?.capabilities.canEdit;
  const scope = employerScope ? { smeId: employerScope } : {};
  const employees = data.employees || [];
  const salaryAdvances = data.salaryAdvances || [];
  const rosterPeriods = data.rosterPeriods || [];
  const statusHistory = data.statusHistory || [];
  const sme = data.sme || {};

  // Roster filters & inspector
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [channelFilter, setChannelFilter] = useState('ALL');
  const [selectedEmpId, setSelectedEmpId] = useState('');

  // Bulk CSV workspace state
  const [periodLabel, setPeriodLabel] = useState(new Date().toISOString().slice(0, 7));
  const [csvText, setCsvText] = useState('');

  // Snapshots / audit trail filters
  const [auditFilter, setAuditFilter] = useState<'ALL' | 'DEPARTURES' | 'SALARY_CHANGES'>('ALL');
  const [auditSearch, setAuditSearch] = useState('');

  const [busyId, setBusyId] = useState<string | null>(null);

  // Modals
  const [addOpen, setAddOpen] = useState(false);
  const [addForm, setAddForm] = useState({
    fullName: '',
    nationalId: '',
    phone: '+254712000111',
    netSalaryKes: 54000,
    payoutChannel: 'MPESA' as 'MPESA' | 'BANK',
    bankName: 'KCB Bank Kenya',
    payoutAccount: '',
  });

  const [editModal, setEditModal] = useState<any | null>(null);
  const [editForm, setEditForm] = useState({
    netSalaryKes: 0,
    payoutChannel: 'MPESA' as 'MPESA' | 'BANK',
    bankName: '',
    payoutAccount: '',
    reason: '',
  });

  const [statusModal, setStatusModal] = useState<any | null>(null);
  const [statusForm, setStatusForm] = useState({
    status: 'ACTIVE' as 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED' | 'FIRED' | 'LEFT',
    reason: '',
  });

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

  // Pre-flight CSV parser & diff validator
  const csvPreFlight = useMemo(() => {
    const empty = { rows: [], newCount: 0, amendedCount: 0, errorCount: 0, projectedNetCents: 0, message: '' };
    let records;
    try { records = readRosterCsv(csvText.trim()); }
    catch (error) { return { ...empty, errorCount: 1, message: (error as Error).message }; }
    if (!records.length) return empty;
    if (records[0].join(',').toLowerCase() !== 'fullname,nationalid,phone,netsalarykes,channel,account') {
      return { ...empty, errorCount: 1, message: 'Use the six column headers shown in the template.' };
    }
    const existingByNid = new Map<string, any>();
    employees.forEach((e: any) => existingByNid.set(String(e.national_id || '').trim(), e));

    const seenNids = new Set<string>();
    const parsedRows = records.slice(1).map((cols, index) => {
      const fullName = (cols[0] || '').trim();
      const nationalId = (cols[1] || '').trim();
      const phone = (cols[2] || '').trim();
      const netSalaryKes = Number((cols[3] || '').trim());
      const payoutChannel = (cols[4] || '').trim().toUpperCase();
      const payoutAccount = (cols[5] || '').trim() || (payoutChannel === 'MPESA' ? normalizedPhone(phone) : '');

      const errors: string[] = [];
      if (cols.length !== 6) errors.push('Expected six columns');
      if (!['BANK','MPESA'].includes(payoutChannel)) errors.push('Channel must be BANK or MPESA');
      if (!payoutAccount) errors.push('Missing payout account');
      if (!fullName) errors.push('Missing FullName');
      if (!nationalId) errors.push('Missing NationalID');
      if (nationalId && seenNids.has(nationalId)) errors.push('Duplicate NationalID in CSV');
      if (nationalId) seenNids.add(nationalId);
      if (!normalizedPhone(phone)) errors.push('Invalid Kenyan phone (+2547... / 07...)');
      if (!Number.isFinite(netSalaryKes) || netSalaryKes <= 0) errors.push('NetSalaryKES must be > 0');

      const existing = existingByNid.get(nationalId);
      const salCents = Math.round((Number.isFinite(netSalaryKes) ? netSalaryKes : 0) * 100);
      let diffType: 'NEW' | 'AMENDED' | 'UNCHANGED' = 'NEW';
      if (existing) {
        const changed = Number(existing.net_salary_cents) !== salCents || existing.full_name !== fullName ||
          normalizedPhone(existing.phone) !== normalizedPhone(phone) || existing.payout_channel !== payoutChannel || existing.payout_account !== payoutAccount;
        diffType = changed ? 'AMENDED' : 'UNCHANGED';
      }

      return {
        rowNum: index + 2,
        fullName,
        nationalId,
        phone,
        netSalaryKes: Number.isFinite(netSalaryKes) ? netSalaryKes : 0,
        salCents,
        payoutChannel,
        payoutAccount,
        existingSalaryCents: existing ? Number(existing.net_salary_cents || 0) : null,
        diffType,
        errors,
      };
    });

    const validRows = parsedRows.filter((r) => r.errors.length === 0);
    return {
      message: '',
      rows: parsedRows,
      newCount: validRows.filter((r) => r.diffType === 'NEW').length,
      amendedCount: validRows.filter((r) => r.diffType === 'AMENDED').length,
      errorCount: parsedRows.filter((r) => r.errors.length > 0).length,
      projectedNetCents: validRows.reduce((s, r) => s + r.salCents, 0),
    };
  }, [csvText, employees]);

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

  const runAction = async (id: string, fn: () => Promise<void>) => {
    setBusyId(id);
    try {
      await fn();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Workforce action failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleAddEmployee = async (e: React.FormEvent) => {
    e.preventDefault();
    await runAction('add-emp', async () => {
      const res = await apiFetch<{ employee: any }>('/sme/roster/employees', {
        method: 'POST',
        body: JSON.stringify({
          ...scope,
          fullName: addForm.fullName,
          nationalId: addForm.nationalId,
          phone: addForm.phone,
          netSalaryKes: addForm.netSalaryKes,
          payoutChannel: addForm.payoutChannel,
          bankName: addForm.payoutChannel === 'BANK' ? addForm.bankName : undefined,
          payoutAccount: addForm.payoutAccount || (addForm.payoutChannel === 'MPESA' ? addForm.phone : ''),
        }),
      });
      setAddOpen(false);
      if (res.employee?.id) setSelectedEmpId(res.employee.id);
      setAddForm({
        fullName: '',
        nationalId: '',
        phone: '+254712000111',
        netSalaryKes: 54000,
        payoutChannel: 'MPESA',
        bankName: 'KCB Bank Kenya',
        payoutAccount: '',
      });
      onNotify(`Employee "${addForm.fullName}" added to confirmed monthly net-salary roster.`);
      onReload();
    });
  };

  const handleEditSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editModal) return;
    await runAction(editModal.id, async () => {
      await apiFetch(`/sme/roster/employees/${editModal.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          ...scope,
          status: editModal.status,
          netSalaryKes: editForm.netSalaryKes,
          payoutChannel: editForm.payoutChannel,
          bankName: editForm.payoutChannel === 'BANK' ? editForm.bankName : '',
          payoutAccount: editForm.payoutAccount,
          reason: editForm.reason || 'HR compensation & payout profile update',
        }),
      });
      setEditModal(null);
      onNotify(`Updated net salary & payout details for ${editModal.full_name}.`);
      onReload();
    });
  };

  const handleStatusSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!statusModal) return;
    await runAction(statusModal.id, async () => {
      const res = await apiFetch<{ flaggedAdvancesForEmployerFollowup: number }>(
        `/sme/roster/employees/${statusModal.id}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
          ...scope,
            status: statusForm.status,
            reason: statusForm.reason || `Employer roster transition to ${statusForm.status}`,
          }),
        }
      );
      setStatusModal(null);
      onNotify(
        `Updated ${statusModal.full_name} status to ${statusForm.status}.${
          res.flaggedAdvancesForEmployerFollowup > 0
            ? ` ${res.flaggedAdvancesForEmployerFollowup} active Salary Advance(s) flagged for employer obligor recovery.`
            : ''
        }`
      );
      onReload();
    });
  };

  const handleConfirmCsv = async () => {
    if (csvPreFlight.errorCount > 0 || csvPreFlight.rows.length === 0) {
      onError('Resolve all CSV validation errors before confirming monthly roster.');
      return;
    }
    await runAction('csv-confirm', async () => {
      const res = await apiFetch<any>('/sme/roster/confirm-period', {
        method: 'POST',
        body: JSON.stringify({
          ...scope,
          periodLabel,
          csvRows: csvPreFlight.rows.map((r) => ({
            fullName: r.fullName,
            nationalId: r.nationalId,
            phone: r.phone,
            netSalaryKes: r.netSalaryKes,
            payoutChannel: r.payoutChannel,
            payoutAccount: r.payoutAccount,
          })),
        }),
      });
      onNotify(
        `Roster ${periodLabel} confirmed (${res.summary.totalEmployees} employees: ${res.summary.newCount} new, ${res.summary.amendedCount} amended). Immutable snapshots saved.`
      );
      onReload();
    });
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setCsvText(reader.result);
        onNotify(`Loaded ${file.name} into CSV Pre-Flight Validator.`);
      }
    };
    reader.readAsText(file);
  };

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
                  onClick={() => setAddOpen(true)}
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
                    onClick={() => onNavigate('sme:roster-upload')}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                  >
                    <Upload className="h-3.5 w-3.5" /> Bulk CSV Upload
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
              <option value="BANK">Bank Only</option>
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
                          {e.payout_channel}: {e.payout_account || e.phone}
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
                      onClick={() => {
                        setEditModal(selectedEmployee);
                        setEditForm({
                          netSalaryKes: Number(selectedEmployee.net_salary_cents || 0) / 100,
                          payoutChannel: (selectedEmployee.payout_channel || 'MPESA') as 'MPESA' | 'BANK',
                          bankName: selectedEmployee.bank_name || 'KCB Bank Kenya',
                          payoutAccount: selectedEmployee.payout_account || selectedEmployee.phone || '',
                          reason: '',
                        });
                      }}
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
                      <div className="font-bold text-[#310264]">{selectedEmployee.payout_channel || 'MPESA'}</div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase text-[#5B4D72]">Account / Wallet</div>
                      <div className="font-mono-num font-semibold text-[#1A0D2E]">{selectedEmployee.payout_account || selectedEmployee.phone}</div>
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
                      onClick={() => {
                        setEditModal(selectedEmployee);
                        setEditForm({
                          netSalaryKes: Number(selectedEmployee.net_salary_cents || 0) / 100,
                          payoutChannel: (selectedEmployee.payout_channel || 'MPESA') as 'MPESA' | 'BANK',
                          bankName: selectedEmployee.bank_name || 'KCB Bank Kenya',
                          payoutAccount: selectedEmployee.payout_account || selectedEmployee.phone || '',
                          reason: '',
                        });
                      }}
                      className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#310264] px-3 py-2 font-bold text-white hover:bg-[#4A0580]"
                    >
                      <Wallet className="h-3.5 w-3.5" /> Update Salary / Payout
                    </button>
                    <button
                      type="button"
                      disabled={!canEdit}
                      onClick={() => {
                        setStatusModal(selectedEmployee);
                        setStatusForm({
                          status: selectedEmployee.status || 'ACTIVE',
                          reason: '',
                        });
                      }}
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
      {/* SUBMODULE 2: WORKFORCE > BULK CSV (sme:roster-upload)                 */}
      {/* ===================================================================== */}
      {sub === 'upload' && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-gradient-to-r from-[#087F8C] via-[#06636e] to-[#310264] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                  <FileSpreadsheet className="h-3.5 w-3.5" />
                  Bulk Monthly Roster Confirmation &amp; Snapshot Engine
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  CSV Roster Importer, Pre-Flight Validator &amp; Salary Diff Preview
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Upload .csv files or edit rows directly. Validates duplicate National IDs, Kenyan phones &amp; positive net salaries before locking snapshots.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  aria-label="Roster period" type="month"
                  value={periodLabel}
                  onChange={(e) => setPeriodLabel(e.target.value)}
                  className="rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-bold text-white focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => downloadTextFile('ritch-capital-roster-template.csv', 'text/csv;charset=utf-8;', CSV_TEMPLATE)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> CSV Template
                </button>
                <label className="cursor-pointer inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#E05C00]">
                  <Upload className="h-3.5 w-3.5" /> Upload .csv File
                  <input type="file" accept=".csv,text/csv" onChange={handleFileUpload} className="hidden" />
                </label>
              </div>
            </div>
          </div>

          {/* Bulk CSV 4-Card Pre-Flight KPI Strip */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Parsed CSV Rows</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#310264]">{csvPreFlight.rows.length}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Target Period: {periodLabel}</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">New vs. Amended Staff</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono-num text-xl font-extrabold text-[#087F8C]">{csvPreFlight.newCount}</span>
                <span className="text-xs text-[#5B4D72]">new · <strong className="text-[#9403AC]">{csvPreFlight.amendedCount}</strong> amended</span>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Matched by National ID</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Projected Upload Net Total</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#310264]">
                {formatKes(csvPreFlight.projectedNetCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Net salary only (Section 2.2)</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Validation Status</div>
              <div className="mt-1.5">
                <Badge tone={csvPreFlight.errorCount > 0 ? 'red' : 'teal'}>
                  {csvPreFlight.errorCount > 0 ? `${csvPreFlight.errorCount} Row Error(s)` : csvPreFlight.rows.length ? 'Ready to Confirm ✓' : 'Awaiting CSV rows'}
                </Badge>
              </div>
              <div className="mt-1.5 text-[11px] text-[#5B4D72]">Pre-flight duplicate &amp; format checks</div>
            </div>
          </div>

          <div className="grid gap-5 lg:grid-cols-12">
            {/* CSV Editor */}
            <div className="lg:col-span-5 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-extrabold text-[#310264]">CSV Source Payload</h2>
                <button
                  type="button"
                  onClick={() => setCsvText(DEFAULT_CSV)}
                  className="text-[11px] font-semibold text-[#9403AC] hover:underline"
                >
                  Load Sample CSV
                </button>
              </div>
              <div className="rounded-xl border border-[#9403AC]/20 bg-[#FAF5FF] p-3 text-[11px] text-[#310264]">
                <ShieldCheck className="mr-1 inline h-3.5 w-3.5 text-[#9403AC]" />
                <strong>Net Salary Only:</strong> Columns <code className="font-mono-num">FullName,NationalID,Phone,NetSalaryKES,Channel,Account</code>
              </div>
              {csvPreFlight.message && <p role="alert" className="text-rose-700">{csvPreFlight.message}</p>}
              <textarea
                aria-label="CSV source payload"
                rows={10}
                value={csvText}
                onChange={(e) => setCsvText(e.target.value)}
                className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3 font-mono-num text-xs focus:border-[#087F8C] focus:outline-none"
              />
              <button
                type="button"
                disabled={!canEdit || !/^\d{4}-(0[1-9]|1[0-2])$/.test(periodLabel) || busyId === 'csv-confirm' || csvPreFlight.errorCount > 0 || csvPreFlight.rows.length === 0}
                onClick={handleConfirmCsv}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#F86805] py-2.5 text-xs font-extrabold text-white transition hover:bg-[#E05C00] disabled:opacity-45"
              >
                <CheckCircle2 className="h-4 w-4" />
                {busyId === 'csv-confirm' ? 'Confirming Snapshots...' : `Validate & Confirm ${periodLabel} Roster`}
              </button>
            </div>

            {/* Live Pre-Flight Validation & Salary Diff Table */}
            <div className="lg:col-span-7 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3">
              <h2 className="text-sm font-extrabold text-[#310264]">Pre-Flight Row Validation &amp; Diff Preview</h2>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] uppercase text-[#5B4D72]">
                      <th className="px-2.5 py-2">Employee</th>
                      <th className="px-2.5 py-2">National ID / Phone</th>
                      <th className="px-2.5 py-2 text-right">Net Salary</th>
                      <th className="px-2.5 py-2">Diff / Validation</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E6E0F0]">
                    {csvPreFlight.rows.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="px-3 py-8 text-center text-[#5B4D72]">
                          Paste CSV rows or upload a .csv file to inspect pre-flight validation.
                        </td>
                      </tr>
                    ) : (
                      csvPreFlight.rows.map((r) => (
                        <tr key={`${r.rowNum}-${r.nationalId}`} className={r.errors.length > 0 ? 'bg-rose-50/70' : ''}>
                          <td className="px-2.5 py-2.5">
                            <div className="font-bold text-[#310264]">{r.fullName || '—'}</div>
                            <div className="text-[10px] text-[#5B4D72]">{r.payoutChannel}: {r.payoutAccount}</div>
                          </td>
                          <td className="px-2.5 py-2.5 font-mono-num text-[11px]">
                            <div>{r.nationalId || '—'}</div>
                            <div className="text-[#5B4D72]">{r.phone}</div>
                          </td>
                          <td className="px-2.5 py-2.5 text-right font-mono-num font-bold text-[#1A0D2E]">
                            KES {r.netSalaryKes.toLocaleString()}
                          </td>
                          <td className="px-2.5 py-2.5">
                            {r.errors.length > 0 ? (
                              <span className="inline-flex items-center gap-1 rounded-lg bg-rose-100 px-2 py-1 text-[10px] font-bold text-rose-800">
                                <AlertTriangle className="h-3 w-3" /> {r.errors.join(' · ')}
                              </span>
                            ) : r.diffType === 'NEW' ? (
                              <Badge tone="teal">NEW ADDITION</Badge>
                            ) : r.diffType === 'AMENDED' ? (
                              <div>
                                <Badge tone="orange">AMENDED</Badge>
                                <div className="mt-0.5 font-mono-num text-[10px] text-[#5B4D72]">
                                  {formatKes(r.existingSalaryCents || 0)} → {formatKes(r.salCents)}
                                </div>
                              </div>
                            ) : (
                              <Badge tone="slate">UNCHANGED</Badge>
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
        </div>
      )}

      {/* ===================================================================== */}
      {/* SUBMODULE 3: WORKFORCE > SNAPSHOTS (sme:roster-history)               */}
      {/* ===================================================================== */}
      {sub === 'history' && (
        <div className="space-y-5">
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
                    onClick={() => onNavigate('sme:roster-upload')}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                  >
                    <Plus className="h-3.5 w-3.5" /> Confirm New Period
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

      {/* ===================================================================== */}
      {/* MODAL 1: ADD EMPLOYEE TO ROSTER                                       */}
      {/* ===================================================================== */}
      {addOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#310264]">Add Employee to Confirmed Net Roster</h3>
              <button aria-label="Close add employee dialog" type="button" onClick={() => setAddOpen(false)} className="text-[#5B4D72]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handleAddEmployee} className="mt-4 space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Full Name</label>
                  <input required value={addForm.fullName} onChange={(e) => setAddForm({ ...addForm, fullName: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">National ID</label>
                  <input required value={addForm.nationalId} onChange={(e) => setAddForm({ ...addForm, nationalId: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Kenyan Phone (+254...)</label>
                  <input required value={addForm.phone} onChange={(e) => setAddForm({ ...addForm, phone: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num" />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Confirmed Net Salary (KES)</label>
                  <input type="number" required min={0.01} step="0.01" value={addForm.netSalaryKes} onChange={(e) => setAddForm({ ...addForm, netSalaryKes: Number(e.target.value) })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num" />
                </div>
              </div>
              <div className="rounded-xl border border-[#087F8C]/30 bg-[#F0FDFA] p-2.5 font-mono-num text-[11px] text-[#06636D]">
                Automatic 1/3 Salary Advance Limit: <strong>KES {Math.floor(addForm.netSalaryKes / 3).toLocaleString()}</strong> (pre-approved 15th–20th window)
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Payout Channel</label>
                  <select value={addForm.payoutChannel} onChange={(e) => setAddForm({ ...addForm, payoutChannel: e.target.value as 'MPESA' | 'BANK' })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2">
                    <option value="MPESA">M-Pesa Mobile Wallet</option>
                    <option value="BANK">Bank Account Transfer</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">{addForm.payoutChannel === 'BANK' ? 'Bank Account No.' : 'M-Pesa Number'}</label>
                  <input
                    required={addForm.payoutChannel === 'BANK'}
                    value={addForm.payoutAccount}
                    onChange={(e) => setAddForm({ ...addForm, payoutAccount: e.target.value })}
                    placeholder={addForm.payoutChannel === 'MPESA' ? 'Defaults to phone' : 'e.g., 011092837400'}
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
                  />
                </div>
              </div>
              {addForm.payoutChannel === 'BANK' && (
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Bank Name</label>
                  <input value={addForm.bankName} onChange={(e) => setAddForm({ ...addForm, bankName: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
                </div>
              )}
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setAddOpen(false)} className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]">Cancel</button>
                <button type="submit" disabled={busyId === 'add-emp'} className="rc-btn-primary rounded-xl px-4 py-2 font-bold">Add Employee</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL 2: EDIT NET SALARY & PAYOUT DETAILS                             */}
      {/* ===================================================================== */}
      {editModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#310264]">Edit Net Salary &amp; Payout — {editModal.full_name}</h3>
              <button aria-label="Close edit employee dialog" type="button" onClick={() => setEditModal(null)} className="text-[#5B4D72]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handleEditSave} className="mt-4 space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-bold text-[#310264]">New Confirmed Net Salary (KES)</label>
                <input
                  type="number"
                  required
                  min={0.01} step="0.01"
                  value={editForm.netSalaryKes}
                  onChange={(e) => setEditForm({ ...editForm, netSalaryKes: Number(e.target.value) })}
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num font-bold text-[#310264]"
                />
                <div className="mt-1 text-[10px] text-[#087F8C] font-mono-num">
                  Updated 1/3 Advance Cap: KES {Math.floor(editForm.netSalaryKes / 3).toLocaleString()}
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Payout Channel</label>
                  <select value={editForm.payoutChannel} onChange={(e) => setEditForm({ ...editForm, payoutChannel: e.target.value as 'MPESA' | 'BANK' })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2">
                    <option value="MPESA">M-Pesa</option>
                    <option value="BANK">Bank Account</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Payout Account</label>
                  <input required value={editForm.payoutAccount} onChange={(e) => setEditForm({ ...editForm, payoutAccount: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num" />
                </div>
              </div>
              {editForm.payoutChannel === 'BANK' && (
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Bank Name</label>
                  <input value={editForm.bankName} onChange={(e) => setEditForm({ ...editForm, bankName: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
                </div>
              )}
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Amendment Reason</label>
                <input
                  required
                  value={editForm.reason}
                  onChange={(e) => setEditForm({ ...editForm, reason: e.target.value })}
                  placeholder="e.g., Annual salary review / updated M-Pesa number"
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setEditModal(null)} className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]">Cancel</button>
                <button type="submit" disabled={busyId === editModal.id} className="rc-btn-primary rounded-xl px-4 py-2 font-bold">Save Changes</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL 3: PROTECTED LIFECYCLE TRANSITION (SECTION 2.2.2 GUARDRAIL)     */}
      {/* ===================================================================== */}
      {statusModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#A30653]">Update Employment Status — {statusModal.full_name}</h3>
              <button aria-label="Close status employee dialog" type="button" onClick={() => setStatusModal(null)} className="text-[#5B4D72]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handleStatusSave} className="mt-4 space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-bold text-[#310264]">New Employment Status</label>
                <select
                  value={statusForm.status}
                  onChange={(e) => setStatusForm({ ...statusForm, status: e.target.value as any })}
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-bold"
                >
                  <option value="ACTIVE">ACTIVE (Pre-approved for 1/3 Salary Advance)</option>
                  <option value="SUSPENDED">SUSPENDED (Blocked from new Advances)</option>
                  <option value="DEACTIVATED">DEACTIVATED</option>
                  <option value="FIRED">FIRED (Dismissed — Employer Obligor Recovery Triggered)</option>
                  <option value="LEFT">LEFT (Resigned — Employer Obligor Recovery Triggered)</option>
                </select>
              </div>
              {statusForm.status !== 'ACTIVE' && (advanceMap.get(statusModal.id)?.totalCents || 0) > 0 && (
                <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-rose-800">
                  <strong>Section 2.2.2 Employer Obligor Warning:</strong> {statusModal.full_name} currently holds{' '}
                  <strong className="font-mono-num">{formatKes(advanceMap.get(statusModal.id)!.totalCents)}</strong> in active Salary Advance(s). Transitioning away from ACTIVE immediately blocks new advances and flags the balance for Employer Obligor settlement.
                </div>
              )}
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Mandatory Audit Reason</label>
                <textarea
                  required
                  rows={2}
                  value={statusForm.reason}
                  onChange={(e) => setStatusForm({ ...statusForm, reason: e.target.value })}
                  placeholder="e.g., Resignation effective end of month / Disciplinary termination..."
                  className="w-full rounded-xl border border-[#E6E0F0] p-2.5"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setStatusModal(null)} className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]">Cancel</button>
                <button type="submit" disabled={busyId === statusModal.id} className="inline-flex items-center gap-1 rounded-xl bg-[#A30653] px-4 py-2 font-bold text-white hover:bg-[#820442]">
                  <UserCheck className="h-3.5 w-3.5" /> Confirm Transition
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
