import { PASSWORD_HINT, PASSWORD_INPUT } from '../../utils/password';
import React, { useEffect, useMemo, useState } from 'react';
import {
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Mail,
  Phone,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  UserCheck,
  UserPlus,
  Users,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser } from '../../types';
import { Badge } from '../../components/common/Badge';
import { Modal } from '../../components/common/Modal';

const CLIENT_ADMIN_ROLES = new Set([
  'CLIENT_ADMIN',
  'PRIMARY_OWNER',
  'INDIVIDUAL_BORROWER',
  'DIRECTOR',
]);

const CLIENT_ROLE_OPTIONS: Array<{
  value: string;
  label: string;
  manageUsers: boolean;
  applyLoans: boolean;
  makePayments: boolean;
  viewReports: boolean;
  summary: string;
}> = [
  {
    value: 'CLIENT_ADMIN',
    label: 'Account Admin',
    manageUsers: true,
    applyLoans: true,
    makePayments: true,
    viewReports: true,
    summary: 'Full SME/Client portal control: add & remove portal users, assign roles, apply & pay.',
  },
  {
    value: 'INDIVIDUAL_BORROWER',
    label: 'Primary Account Owner',
    manageUsers: true,
    applyLoans: true,
    makePayments: true,
    viewReports: true,
    summary: 'Primary business owner with loan application, payment execution & user governance.',
  },
  {
    value: 'FINANCE_MANAGER',
    label: 'Finance Manager',
    manageUsers: false,
    applyLoans: true,
    makePayments: true,
    viewReports: true,
    summary: 'Executes M-Pesa STK Push repayments, split paybill setup & downloads statements.',
  },
  {
    value: 'OPERATIONS_OFFICER',
    label: 'Operations Officer',
    manageUsers: false,
    applyLoans: true,
    makePayments: false,
    viewReports: true,
    summary: 'Submits credit scoring assessments, uploads KYC documents & tracks facility applications.',
  },
  {
    value: 'VIEWER',
    label: 'Viewer (Read-Only)',
    manageUsers: false,
    applyLoans: false,
    makePayments: false,
    viewReports: true,
    summary: 'Read-only access to schedules, payment receipts, credit score history & contracts.',
  },
];

function roleMeta(role: string) {
  return (
    CLIENT_ROLE_OPTIONS.find((r) => r.value === role) ||
    CLIENT_ROLE_OPTIONS[CLIENT_ROLE_OPTIONS.length - 1]
  );
}

function initialsOf(name?: string): string {
  const parts = String(name || 'U')
    .trim()
    .split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] || ''}${parts[parts.length - 1][0] || ''}`.toUpperCase();
}

export const ClientTeamModule: React.FC<{
  user: AuthUser;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}> = ({ user, onNotify, onError }) => {
  const roleOptions = user.smeId ? CLIENT_ROLE_OPTIONS.filter(r=>r.value!=='INDIVIDUAL_BORROWER') : CLIENT_ROLE_OPTIONS;
  const [teamUsers, setTeamUsers] = useState<any[]>([]);
  const [canManageTeam, setCanManageTeam] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [search, setSearch] = useState<string>('');
  const [filter, setFilter] = useState<'ALL' | 'ADMINS' | 'OPS' | 'SUSPENDED'>('ALL');
  const [creating, setCreating] = useState<boolean>(false);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [pwModalUser, setPwModalUser] = useState<any | null>(null);
  const [pwResetValue, setPwResetValue] = useState<string>('');
  const [savingPwReset, setSavingPwReset] = useState<boolean>(false);

  const [form, setForm] = useState({
    fullName: '',
    email: '',
    phone: '',
    role: 'FINANCE_MANAGER',
    password: '',
  });

  const loadTeam = async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{ users: any[]; canManageTeam: boolean }>('/client-team');
      setTeamUsers(res.users || []);
      setCanManageTeam(Boolean(res.canManageTeam && !user.isPreview));
    } catch (e: unknown) {
      setCanManageTeam(false);
      onError(e instanceof Error ? e.message : 'Failed to load portal users');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadTeam();
  }, [user.userId]);

  const metrics = useMemo(() => {
    const active = teamUsers.filter((u) => u.status === 'ACTIVE');
    const admins = active.filter((u) => CLIENT_ADMIN_ROLES.has(u.role));
    const ops = active.filter((u) => !CLIENT_ADMIN_ROLES.has(u.role));
    const suspended = teamUsers.filter((u) => u.status !== 'ACTIVE');
    return {
      activeCount: active.length,
      adminCount: admins.length,
      opsCount: ops.length,
      suspendedCount: suspended.length,
    };
  }, [teamUsers]);

  const filteredUsers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return teamUsers.filter((u) => {
      if (filter === 'ADMINS' && !CLIENT_ADMIN_ROLES.has(u.role)) return false;
      if (filter === 'OPS' && CLIENT_ADMIN_ROLES.has(u.role)) return false;
      if (filter === 'SUSPENDED' && u.status === 'ACTIVE') return false;
      if (!q) return true;
      return (
        String(u.full_name || '').toLowerCase().includes(q) ||
        String(u.email || '').toLowerCase().includes(q) ||
        String(u.role || '').toLowerCase().includes(q) ||
        String(u.phone || '').toLowerCase().includes(q)
      );
    });
  }, [teamUsers, search, filter]);

  const selectedRolePreview = roleMeta(form.role);

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (form.password.trim() !== form.password) {
      onError('Remove the space at the start or end of the password.');
      return;
    }
    setCreating(true);
    try {
      const res = await apiFetch<{ user: any }>('/client-team', {
        method: 'POST',
        body: JSON.stringify(form),
      });
      onNotify(`Added ${res.user.full_name} (${res.user.email}) with role ${res.user.role}.`);
      setForm({ ...form, fullName: '', email: '', password: '' });
      await loadTeam();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Failed to create portal user');
    } finally {
      setCreating(false);
    }
  };

  const handleUpdateUser = async (
    targetUserId: string,
    payload: { role?: string; status?: 'ACTIVE' | 'SUSPENDED'; password?: string }
  ) => {
    setBusyUserId(targetUserId);
    try {
      const res = await apiFetch<{ user: any }>(`/client-team/${targetUserId}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      onNotify(
        payload.password
          ? `Password updated for ${res.user.full_name} (${res.user.email}).`
          : `Updated ${res.user.full_name}: role ${res.user.role}, status ${res.user.status}.`
      );
      await loadTeam();
      return true;
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Failed to update portal user');
      return false;
    } finally {
      setBusyUserId(null);
    }
  };

  const handleDeleteUser = async (targetUser: any) => {
    setBusyUserId(targetUser.id);
    try {
      await apiFetch(`/client-team/${targetUser.id}`, { method: 'DELETE' });
      onNotify(`Removed user ${targetUser.full_name} (${targetUser.email}).`);
      await loadTeam();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Failed to delete user');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pwModalUser) return;
    if (pwResetValue.trim() !== pwResetValue) {
      onError('Remove the space at the start or end of the password.');
      return;
    }
    setSavingPwReset(true);
    try {
      if (!await handleUpdateUser(pwModalUser.id, { password: pwResetValue })) return;
      setPwModalUser(null);
      setPwResetValue('');
    } finally {
      setSavingPwReset(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Hero */}
      <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#162E6E] via-[#1E3F96] to-[#0149C5] p-6 text-white shadow-lg">
        <div className="relative flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-[#BDF1C5]">
              <Users className="h-3.5 w-3.5" /> Team &amp; Access Governance
            </span>
            <h1 className="font-display text-2xl font-extrabold tracking-tight">
              SME Portal Users &amp; Role Permissions
            </h1>
            <p className="max-w-xl text-xs text-white/85">
              Provision additional logins for your finance, operations, and leadership team on{' '}
              <strong>sme.mkash.co.ke</strong>, assign roles, reset passwords, or revoke access in place.
            </p>
          </div>
          <button
            type="button"
            onClick={loadTeam}
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
          >
            <RefreshCw className="h-3.5 w-3.5" /> Refresh
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#4A5878]">
            <span>Active Portal Users</span>
            <Users className="h-4 w-4 text-[#0B3FA8]" />
          </div>
          <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#162E6E]">
            {metrics.activeCount}{' '}
            <span className="text-sm font-semibold text-[#4A5878]">/ {teamUsers.length}</span>
          </div>
          <div className="mt-1 text-[11px] text-[#4A5878]">Enabled SME portal accounts</div>
        </div>

        <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-800">
            <span>Account Admins</span>
            <ShieldCheck className="h-4 w-4 text-emerald-600" />
          </div>
          <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-emerald-700">
            {metrics.adminCount}
          </div>
          <div className="mt-1 text-[11px] text-emerald-800/90">Can provision users &amp; roles</div>
        </div>

        <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#4A5878]">
            <span>Finance &amp; Ops</span>
            <UserCheck className="h-4 w-4 text-[#0B3FA8]" />
          </div>
          <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#162E6E]">
            {metrics.opsCount}
          </div>
          <div className="mt-1 text-[11px] text-[#4A5878]">Finance, Operations &amp; Viewers</div>
        </div>

        <div className="rounded-2xl border border-amber-200 bg-amber-50/40 p-4 shadow-sm">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-amber-800">
            <span>Suspended</span>
            <KeyRound className="h-4 w-4 text-amber-700" />
          </div>
          <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-amber-800">
            {metrics.suspendedCount}
          </div>
          <div className="mt-1 text-[11px] text-amber-900/80">Revoked portal sessions</div>
        </div>
      </div>

      {/* Main Split Workbench */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Left Directory */}
        <div className="space-y-5 lg:col-span-7">
          <div className="space-y-4 rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="font-display text-base font-extrabold text-[#162E6E]">
                  SME Portal Team Directory
                </h2>
                <p className="text-xs text-[#4A5878]">
                  {canManageTeam
                    ? 'Update roles, reset passwords, suspend, or remove users directly.'
                    : 'View-only directory (Account Admin or Primary Owner required to edit).'}
                </p>
              </div>
              <span className="rounded-full bg-[#EEF3FD] px-3 py-1 text-xs font-bold text-[#162E6E]">
                {filteredUsers.length} of {teamUsers.length}
              </span>
            </div>

            <div className="space-y-2.5">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#4A5878]" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search user name, email, phone or role..."
                  className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] py-2 pl-9 pr-3 text-xs text-[#162E6E] focus:border-[#0B3FA8] focus:bg-white focus:outline-none"
                />
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    ['ALL', 'All Users'],
                    ['ADMINS', 'Admins'],
                    ['OPS', 'Finance & Ops'],
                    ['SUSPENDED', 'Suspended'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setFilter(key)}
                    className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                      filter === key
                        ? 'bg-[#162E6E] text-white'
                        : 'border border-[#DCE4F2] bg-[#F7F9FE] text-[#4A5878] hover:bg-[#DFE9FC]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {loading ? (
              <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-6 text-center text-xs text-[#4A5878]">
                Loading portal users...
              </div>
            ) : filteredUsers.length === 0 ? (
              <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-6 text-center text-xs text-[#4A5878]">
                No users match your current filter.
              </div>
            ) : (
              <div className="space-y-2.5">
                {filteredUsers.map((u) => {
                  const isSelf = u.id === user.userId;
                  const isSuspended = u.status !== 'ACTIVE';
                  return (
                    <div
                      key={u.id}
                      className={`rounded-2xl border p-3.5 text-xs transition ${
                        isSuspended
                          ? 'border-rose-200 bg-rose-50/30 opacity-80'
                          : 'border-[#DCE4F2] bg-[#F7F9FE]'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-center gap-3">
                          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#162E6E] font-display text-xs font-extrabold text-white">
                            {initialsOf(u.full_name)}
                          </div>
                          <div>
                            <div className="flex flex-wrap items-center gap-1.5 font-bold text-[#162E6E]">
                              <span>{u.full_name}</span>
                              {isSelf && <Badge tone="teal">You</Badge>}
                              <Badge tone={u.status === 'ACTIVE' ? 'green' : 'red'}>{u.status}</Badge>
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-3 text-[11px] text-[#4A5878]">
                              <span className="inline-flex items-center gap-1">
                                <Mail className="h-3 w-3" /> {u.email}
                              </span>
                              {u.created_by_user_id && <span>Created by {u.created_by_user_id} · {u.created_by_portal}</span>}
                              {u.phone && (
                                <span className="inline-flex items-center gap-1">
                                  <Phone className="h-3 w-3" /> {u.phone}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          {canManageTeam ? (
                            <>
                              <select
                                disabled={isSelf || busyUserId === u.id}
                                value={u.role}
                                onChange={(e) => handleUpdateUser(u.id, { role: e.target.value })}
                                className="rounded-lg border border-[#DCE4F2] bg-white px-2.5 py-1.5 text-[11px] font-semibold text-[#162E6E]"
                              >
                                {roleOptions.map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                              <button
                                type="button"
                                disabled={busyUserId === u.id}
                                onClick={() => {
                                  setPwModalUser(u);
                                  setPwResetValue('');
                                }}
                                className="inline-flex items-center gap-1 rounded-lg border border-[#DCE4F2] bg-white px-2.5 py-1.5 text-[11px] font-semibold text-[#162E6E] hover:bg-blue-50"
                              >
                                <KeyRound className="h-3 w-3" /> Password
                              </button>
                              <button
                                type="button"
                                disabled={isSelf || busyUserId === u.id}
                                onClick={() =>
                                  handleUpdateUser(u.id, {
                                    status: u.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE',
                                  })
                                }
                                className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-bold transition disabled:cursor-not-allowed disabled:opacity-45 ${
                                  u.status === 'ACTIVE'
                                    ? 'border-amber-200 bg-white text-amber-800 hover:bg-amber-50'
                                    : 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                                }`}
                              >
                                {u.status === 'ACTIVE' ? 'Suspend' : 'Reactivate'}
                              </button>
                              <button
                                type="button"
                                disabled={isSelf || busyUserId === u.id}
                                title={isSelf ? 'Cannot delete current session' : 'Delete user'}
                                onClick={() => handleDeleteUser(u)}
                                className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-white px-2 py-1.5 text-[11px] font-bold text-rose-700 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-40"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </>
                          ) : (
                            <Badge tone="purple">{u.role}</Badge>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Role Permission Matrix */}
          <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-sm">
            <h3 className="mb-3 font-display text-sm font-extrabold text-[#162E6E]">
              SME Portal Role Permission Matrix
            </h3>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[11px]">
                <thead>
                  <tr className="border-b border-[#DCE4F2] text-[10px] font-bold uppercase tracking-wider text-[#4A5878]">
                    <th className="py-2 pr-3">Role</th>
                    <th className="py-2 px-2 text-center">Manage Users</th>
                    <th className="py-2 px-2 text-center">Apply Credit</th>
                    <th className="py-2 px-2 text-center">Make Payments</th>
                    <th className="py-2 pl-2 text-center">View Statements</th>
                  </tr>
                </thead>
                <tbody>
                  {roleOptions.map((r) => (
                    <tr key={r.value} className="border-b border-[#DCE4F2]/70">
                      <td className="py-2 pr-3 font-semibold text-[#162E6E]">{r.label}</td>
                      {[r.manageUsers, r.applyLoans, r.makePayments, r.viewReports].map(
                        (allowed, idx) => (
                          <td key={idx} className="py-2 px-2 text-center">
                            <span
                              className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-bold ${
                                allowed
                                  ? 'bg-emerald-50 text-emerald-700'
                                  : 'bg-slate-100 text-slate-400'
                              }`}
                            >
                              {allowed ? 'Yes' : '—'}
                            </span>
                          </td>
                        )
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* Right Form: Add User */}
        <div className="lg:col-span-5">
          <div className="sticky top-4 space-y-4 rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-sm">
            <div>
              <h2 className="flex items-center gap-1.5 font-display text-base font-extrabold text-[#162E6E]">
                <UserPlus className="h-4 w-4 text-[#0B3FA8]" />
                Add SME Portal User
              </h2>
              <p className="text-[11px] text-[#4A5878]">
                Signed in as <strong>{user.fullName}</strong> ({user.role})
              </p>
            </div>

            {!canManageTeam && (
              <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-[11px] text-amber-900">
                <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  Only Account Admin or Primary Account Owner roles can add or modify portal users.
                </span>
              </div>
            )}

            {canManageTeam && <form onSubmit={handleCreateUser} className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Full Name / Username</label>
                <input
                  required
                  placeholder="e.g. Mary Wanjiku"
                  value={form.fullName}
                  onChange={(e) => setForm({ ...form, fullName: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 text-[#162E6E]"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Login Email</label>
                <input
                  required
                  type="email"
                  placeholder="mary@mkash.co.ke"
                  value={form.email}
                  onChange={(e) => setForm({ ...form, email: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 text-[#162E6E]"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Mobile Phone</label>
                <input
                  required
                  placeholder="+254722000111"
                  value={form.phone}
                  onChange={(e) => setForm({ ...form, phone: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 text-[#162E6E]"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Assigned Role</label>
                <select
                  value={form.role}
                  onChange={(e) => setForm({ ...form, role: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-semibold text-[#162E6E]"
                >
                  {roleOptions.map((r) => (
                    <option key={r.value} value={r.value}>
                      {r.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Login Password</label>
                <p className="mb-1 text-[#4A5878]">{PASSWORD_HINT}</p>
                <div className="relative">
                  <input
                    required
                    {...PASSWORD_INPUT}
                    type={showPassword ? 'text' : 'password'}
                    placeholder="Minimum 8 characters"
                    value={form.password}
                    onChange={(e) => setForm({ ...form, password: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] py-2 pl-3 pr-9 text-[#162E6E]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-2.5 top-2 text-[#4A5878] hover:text-[#162E6E]"
                    aria-label="Toggle password visibility"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <div className="rounded-xl border border-blue-200 bg-[#EEF3FD] p-3 text-[11px]">
                <div className="font-bold text-[#162E6E]">
                  Role Preview: {selectedRolePreview.label}
                </div>
                <p className="mt-1 text-[#4A5878]">{selectedRolePreview.summary}</p>
              </div>

              <button
                type="submit"
                disabled={!canManageTeam || creating}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#162E6E] px-4 py-3 text-xs font-bold text-white shadow-sm transition hover:bg-[#032695] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <UserPlus className="h-3.5 w-3.5" />
                {creating ? 'Creating User...' : 'Create User'}
              </button>
            </form>}
          </div>
        </div>
      </div>

      <Modal
        open={Boolean(pwModalUser)}
        onClose={() => {
          setPwModalUser(null);
          setPwResetValue('');
        }}
        title="Reset Portal User Password"
        subtitle={pwModalUser ? `${pwModalUser.full_name} (${pwModalUser.email})` : ''}
      >
        <form onSubmit={handleResetPassword} className="space-y-4 text-xs">
          <div>
            <label className="mb-1 block font-bold text-[#162E6E]">New Password</label>
            <p className="mb-1 text-[#4A5878]">{PASSWORD_HINT}</p>
            <input
              required
              {...PASSWORD_INPUT}
              type="password"
              placeholder="Enter new password (min 8 characters)"
              value={pwResetValue}
              onChange={(e) => setPwResetValue(e.target.value)}
              className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2.5 text-[#162E6E]"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setPwModalUser(null);
                setPwResetValue('');
              }}
              className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingPwReset}
              className="rc-btn-primary rounded-xl px-4 py-2 font-bold"
            >
              {savingPwReset ? 'Saving...' : 'Update Password'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
