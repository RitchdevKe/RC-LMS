import { employerTeamRoles as ROLE_OPTIONS } from './teamRoles';
import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  Building2,
  CheckCircle2,
  Eye,
  EyeOff,
  FileSpreadsheet,
  Headphones,
  KeyRound,
  Lock,
  Mail,
  MapPin,
  MessageSquare,
  Phone,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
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

interface SmeCompanyModuleProps {
  user: AuthUser;
  activeNav: string;
  data: any;
  onReload: () => void;
  onNavigate?: (navId: string) => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

type TeamRoleFilter = 'ALL' | 'APPROVERS' | 'PREPARERS_OPS' | 'SUSPENDED';
type SupportFilter = 'ALL' | 'OPEN' | 'RESOLVED';

const APPROVER_ROLES = new Set(['PRIMARY_OWNER', 'PAYROLL_APPROVER', 'DIRECTOR']);



const SUPPORT_CATEGORIES = [
  { value: 'PAYROLL_BATCH', label: 'Payroll Batch & Disbursement' },
  { value: 'SALARY_ADVANCE', label: 'Salary Advance & Remittance' },
  { value: 'REPAYMENT_CLEARING', label: 'Repayment & Cheque Clearing' },
  { value: 'CREDIT_FACILITY', label: 'Credit Facility & Drawdown' },
  { value: 'KYB_COMPLIANCE', label: 'KYB Documents & Verification' },
  { value: 'TECHNICAL_ACCESS', label: 'Portal Access & MFA' },
];

const SUPPORT_PRIORITIES: Array<'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL'> = [
  'LOW',
  'MEDIUM',
  'HIGH',
  'CRITICAL',
];

const BRANCH_TYPES = [
  { value: 'HQ', label: 'Headquarters (HQ)' },
  { value: 'DATA_CENTRE', label: 'Data Centre / Colocation' },
  { value: 'POP_NODE', label: 'Fiber PoP / Relay Node' },
  { value: 'WAREHOUSE', label: 'Equipment Warehouse' },
  { value: 'BRANCH_OFFICE', label: 'Regional Branch Office' },
];

function initialsOf(name?: string): string {
  const parts = String(name || 'U')
    .trim()
    .split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] || ''}${parts[parts.length - 1][0] || ''}`.toUpperCase();
}

function maskNationalId(nid?: string): string {
  const s = String(nid || '').trim();
  if (!s) return '—';
  if (s.length <= 4) return s;
  return `${'•'.repeat(Math.max(2, s.length - 4))}${s.slice(-4)}`;
}

function formatDateShort(iso?: string | null): string {
  if (!iso) return '—';
  return iso.slice(0, 10);
}

function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value);
  return `"${s.replace(/"/g, '""')}"`;
}

function downloadCsv(filename: string, headers: string[], rows: unknown[][]): void {
  const csv = [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join(
    '\n'
  );
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export const SmeCompanyModule: React.FC<SmeCompanyModuleProps> = ({
  user,
  activeNav,
  data,
  onReload,
  onNavigate,
  onNotify,
  onError,
}) => {
  const sme = data?.sme || {};
  const teamUsers: any[] = data?.teamUsers || [];
  const branches: any[] = data?.branches || [];
  const directors: any[] = data?.directors || [];
  const supportCases: any[] = data?.supportCases || [];
  const supportCaseMessages: any[] = data?.supportCaseMessages || [];

  // Team & Roles state (sme:team)
  const [teamSearch, setTeamSearch] = useState<string>('');
  const [teamFilter, setTeamFilter] = useState<TeamRoleFilter>('ALL');
  const [creatingUser, setCreatingUser] = useState<boolean>(false);
  const [updatingUserId, setUpdatingUserId] = useState<string | null>(null);
  const [showNewUserPw, setShowNewUserPw] = useState<boolean>(false);
  const [pwModalUser, setPwModalUser] = useState<any | null>(null);
  const [pwResetValue, setPwResetValue] = useState<string>('');
  const [savingPwReset, setSavingPwReset] = useState<boolean>(false);
  const [teamForm, setTeamForm] = useState({
    fullName: '',
    email: '',
    phone: '',
    role: 'HR_MANAGER',
    password: '',
  });

  // Branches state (sme:branches)
  const [branchSearch, setBranchSearch] = useState<string>('');
  const [branchModalOpen, setBranchModalOpen] = useState<boolean>(false);
  const [creatingBranch, setCreatingBranch] = useState<boolean>(false);
  const [branchForm, setBranchForm] = useState({
    branchName: '',
    branchType: 'POP_NODE',
    county: '',
    address: '',
    gpsCoords: '',
    contactPerson: '',
  });

  // Support state (sme:support)
  const [caseSearch, setCaseSearch] = useState<string>('');
  const [caseFilter, setCaseFilter] = useState<SupportFilter>('ALL');
  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);
  const [creatingCase, setCreatingCase] = useState<boolean>(false);
  const [sendingReply, setSendingReply] = useState<boolean>(false);
  const [caseForm, setCaseForm] = useState({
    category: 'PAYROLL_BATCH',
    priority: 'MEDIUM' as 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL',
    subject: '',
    description: '',
  });
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const canCreateCase = !user.isPreview && !!user.access?.capabilities.canAdd;
  const canReply = !user.isPreview && !!user.access?.capabilities.canEdit;

  const isTeamManager = !user.isPreview && APPROVER_ROLES.has(user.role);
  const canCreateUser = isTeamManager && !!user.access?.capabilities.canAdd;
  const canEditUser = isTeamManager && !!user.access?.capabilities.canEdit;
  const canRemoveUser = isTeamManager && !!user.access?.capabilities.canDelete;
  const canManageTeam = canCreateUser || canEditUser || canRemoveUser;
  const canRegisterSite = !user.isPreview && !!user.access?.capabilities.canAdd;

  function mayManageRole(role: string): boolean {
    if (!APPROVER_ROLES.has(role)) return true;
    const target = data?.teamRolePermissions?.[role];
    const granted = user.access?.capabilities;
    if (!target || !granted) return false;
    return (Object.keys(granted) as Array<keyof typeof granted>).every(key => !target[key] || granted[key]);
  }

  const roleMatrix = useMemo(() => ROLE_OPTIONS.map(role => {
    const caps = data?.teamRolePermissions?.[role.value];
    const teamManager = APPROVER_ROLES.has(role.value);
    return {
      ...role,
      preparePayroll: role.value !== 'ACCOUNTS_OFFICER' && !!caps?.canAdd,
      approvePayroll: teamManager && !!caps?.canApprove,
      manageRoster: (teamManager || role.value === 'PAYROLL_PREPARER') && !!(caps?.canAdd || caps?.canEdit),
      manageTeam: teamManager && !!(caps?.canAdd || caps?.canEdit || caps?.canDelete),
    };
  }), [data?.teamRolePermissions]);
  const checkerRoles = useMemo(() => new Set(roleMatrix.filter(role => role.approvePayroll).map(role => role.value)), [roleMatrix]);
  const makerRoles = useMemo(() => new Set(roleMatrix.filter(role => role.preparePayroll).map(role => role.value)), [roleMatrix]);

  // Team KPIs & filters
  const teamMetrics = useMemo(() => {
    const activeUsers = teamUsers.filter((u) => u.status === 'ACTIVE');
    const approvers = activeUsers.filter((u) => checkerRoles.has(u.role));
    const preparersOps = activeUsers.filter((u) => !checkerRoles.has(u.role));
    const makersEligible = activeUsers.filter((u) => makerRoles.has(u.role));
    const mfaEnabled = activeUsers.filter((u) => Boolean(u.mfa_enabled)).length;
    const fourEyesReady = approvers.some(checker => makersEligible.some(maker => maker.id !== checker.id));
    return {
      activeCount: activeUsers.length,
      approverCount: approvers.length,
      preparersOpsCount: preparersOps.length,
      mfaEnabledCount: mfaEnabled,
      fourEyesReady,
    };
  }, [teamUsers, checkerRoles, makerRoles]);

  const filteredTeam = useMemo(() => {
    const q = teamSearch.trim().toLowerCase();
    return teamUsers.filter((u) => {
      if (teamFilter === 'APPROVERS' && !checkerRoles.has(u.role)) return false;
      if (teamFilter === 'PREPARERS_OPS' && checkerRoles.has(u.role)) return false;
      if (teamFilter === 'SUSPENDED' && u.status === 'ACTIVE') return false;
      if (!q) return true;
      return (
        String(u.full_name || '').toLowerCase().includes(q) ||
        String(u.email || '').toLowerCase().includes(q) ||
        String(u.role || '').toLowerCase().includes(q) ||
        String(u.phone || '').toLowerCase().includes(q)
      );
    });
  }, [teamUsers, teamSearch, teamFilter, checkerRoles]);

  // Branches & Directors KPIs
  const branchMetrics = useMemo(() => {
    const counties = new Set(branches.map((b) => String(b.county || '').trim().toLowerCase()).filter(Boolean));
    const ownershipTotal = directors.reduce((s, d) => s + Number(d.ownership_pct || 0), 0);
    return {
      sitesCount: branches.length,
      countiesCount: counties.size,
      directorsCount: directors.length,
      ownershipTotal: Math.round(ownershipTotal * 10) / 10,
    };
  }, [branches, directors]);

  const filteredBranches = useMemo(() => {
    const q = branchSearch.trim().toLowerCase();
    if (!q) return branches;
    return branches.filter(
      (b) =>
        String(b.branch_name || '').toLowerCase().includes(q) ||
        String(b.branch_type || '').toLowerCase().includes(q) ||
        String(b.county || '').toLowerCase().includes(q) ||
        String(b.address || '').toLowerCase().includes(q) ||
        String(b.contact_person || '').toLowerCase().includes(q) ||
        String(b.gps_coords || '').toLowerCase().includes(q)
    );
  }, [branches, branchSearch]);

  // Support KPIs & filters
  const supportMetrics = useMemo(() => {
    const open = supportCases.filter((c) => !['RESOLVED', 'CLOSED'].includes(c.status));
    const resolved = supportCases.filter((c) => ['RESOLVED', 'CLOSED'].includes(c.status));
    const urgent = open.filter((c) => ['HIGH', 'CRITICAL'].includes(c.priority));
    return {
      openCount: open.length,
      urgentCount: urgent.length,
      resolvedCount: resolved.length,
      totalCount: supportCases.length,
    };
  }, [supportCases]);

  const messagesByCase = useMemo(() => {
    const map = new Map<string, any[]>();
    for (const m of supportCaseMessages) {
      if (!map.has(m.case_id)) map.set(m.case_id, []);
      map.get(m.case_id)!.push(m);
    }
    return map;
  }, [supportCaseMessages]);

  const filteredCases = useMemo(() => {
    const q = caseSearch.trim().toLowerCase();
    return supportCases.filter((c) => {
      const isClosed = ['RESOLVED', 'CLOSED'].includes(c.status);
      if (caseFilter === 'OPEN' && isClosed) return false;
      if (caseFilter === 'RESOLVED' && !isClosed) return false;
      if (!q) return true;
      return (
        String(c.case_no || '').toLowerCase().includes(q) ||
        String(c.subject || '').toLowerCase().includes(q) ||
        String(c.category || '').toLowerCase().includes(q) ||
        String(c.description || '').toLowerCase().includes(q)
      );
    });
  }, [supportCases, caseFilter, caseSearch]);

  const selectedCase = filteredCases.find(c => c.id === selectedCaseId) || filteredCases[0] || null;
  const replyBody = selectedCase ? replyDrafts[selectedCase.id] || '' : '';
  const canReplyToCase = canReply && !!selectedCase && selectedCase.status !== 'CLOSED';

  const selectedCaseMessages = useMemo(() => {
    if (!selectedCase) return [];
    return messagesByCase.get(selectedCase.id) || [];
  }, [selectedCase, messagesByCase]);

  // Handlers
  const handleCreateTeamUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canCreateUser || creatingUser || !mayManageRole(teamForm.role)) return;
    if (teamForm.password.trim().length < 6) {
      onError('Password must be at least 6 characters.');
      return;
    }
    setCreatingUser(true);
    try {
      await apiFetch('/sme/team', {
        method: 'POST',
        body: JSON.stringify(teamForm),
      });
      onNotify(`User ${teamForm.fullName} added with role ${teamForm.role} and login enabled.`);
      setTeamForm({ fullName: '', email: '', phone: '', role: 'HR_MANAGER', password: '' });
      setShowNewUserPw(false);
      setTeamSearch('');
      setTeamFilter('ALL');
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Failed to create SME user');
    } finally {
      setCreatingUser(false);
    }
  };

  const handleUpdateTeamMember = async (
    targetUserId: string,
    payload: { role?: string; status?: 'ACTIVE' | 'SUSPENDED'; password?: string }
  ) => {
    const target = teamUsers.find(member => member.id === targetUserId);
    if (!target || !mayManageRole(target.role) || (payload.role && !mayManageRole(payload.role))) return false;
    if (!canEditUser || updatingUserId || (targetUserId === user.userId && (payload.role || payload.status))) return false;
    setUpdatingUserId(targetUserId);
    try {
      const res = await apiFetch<{ user: any }>(`/sme/team/${targetUserId}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      onNotify(
        payload.password
          ? `Password reset for ${res.user.full_name} (${res.user.email}).`
          : `Updated ${res.user.full_name}: role ${res.user.role}, status ${res.user.status}.`
      );
      onReload();
      return true;
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Failed to update SME user');
      return false;
    } finally {
      setUpdatingUserId(null);
    }
  };

  const handleDeleteTeamMember = async (targetUser: any) => {
    if (!canRemoveUser || !mayManageRole(targetUser.role) || updatingUserId || targetUser.id === user.userId) return;
    setUpdatingUserId(targetUser.id);
    try {
      await apiFetch(`/sme/team/${targetUser.id}`, { method: 'DELETE' });
      onNotify(`Removed ${targetUser.full_name} (${targetUser.email}) from Employer Portal.`);
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Failed to delete SME user');
    } finally {
      setUpdatingUserId(null);
    }
  };

  const handleResetUserPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pwModalUser || !canEditUser || savingPwReset) return;
    if (pwResetValue.trim().length < 6) {
      onError('New password must be at least 6 characters.');
      return;
    }
    setSavingPwReset(true);
    try {
      const saved = await handleUpdateTeamMember(pwModalUser.id, { password: pwResetValue.trim() });
      if (!saved) return;
      setPwModalUser(null);
      setPwResetValue('');
    } finally {
      setSavingPwReset(false);
    }
  };

  const handleCreateBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canRegisterSite || creatingBranch) return;
    setCreatingBranch(true);
    try {
      const res = await apiFetch<{ branch: any }>('/sme/branches', {
        method: 'POST',
        body: JSON.stringify(branchForm),
      });
      onNotify(
        `Registered operating site "${res.branch.branch_name}" (${res.branch.county}).`
      );
      setBranchModalOpen(false);
      setBranchSearch('');
      setBranchForm({
        branchName: '',
        branchType: 'POP_NODE',
        county: '',
        address: '',
        gpsCoords: '',
        contactPerson: '',
      });
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Failed to register operating site');
    } finally {
      setCreatingBranch(false);
    }
  };

  const handleCreateCase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canCreateCase || creatingCase || !caseForm.subject.trim() || !caseForm.description.trim()) return;
    setCreatingCase(true);
    try {
      const res = await apiFetch<{ caseItem?: any; case?: any }>('/operations/support-cases', {
        method: 'POST',
        body: JSON.stringify(caseForm),
      });
      const created = res.caseItem || res.case;
      setCaseFilter('ALL');
      setCaseSearch('');
      if (created?.id) setSelectedCaseId(created.id);
      onNotify(`Support ticket ${created?.case_no || ''} logged with MKASH Support Desk.`);
      setCaseForm({ ...caseForm, subject: '', description: '' });
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Failed to submit support ticket');
    } finally {
      setCreatingCase(false);
    }
  };

  const handleSendReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canReplyToCase || !selectedCase || !replyBody.trim() || sendingReply) return;
    setSendingReply(true);
    try {
      await apiFetch(`/sme/support-cases/${selectedCase.id}/reply`, {
        method: 'POST',
        body: JSON.stringify({ body: replyBody.trim() }),
      });
      onNotify(`Reply posted on ticket ${selectedCase.case_no}.`);
      setReplyDrafts(drafts => {
        const next = { ...drafts };
        delete next[selectedCase.id];
        return next;
      });
      if (selectedCase.status === 'RESOLVED' && caseFilter === 'RESOLVED') {
        setSelectedCaseId(selectedCase.id);
        setCaseFilter('OPEN');
      }
      onReload();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Failed to send reply');
    } finally {
      setSendingReply(false);
    }
  };

  const selectedRolePreview = roleMatrix.find(role => role.value === teamForm.role)!;
  const previewActions = [
    selectedRolePreview.preparePayroll && 'prepare payroll', selectedRolePreview.approvePayroll && 'approve payroll',
    selectedRolePreview.manageRoster && 'manage roster', selectedRolePreview.manageTeam && 'manage team',
  ].filter(Boolean);

  return (
    <div className="space-y-6">
      {activeNav === 'sme:team' && (
        <>
          {/* 1A. TEAM HERO BANNER */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#310264] via-[#45078A] to-[#5B06B8] p-6 text-white shadow-lg">
            <div className="pointer-events-none absolute -right-12 -top-12 h-48 w-48 rounded-full bg-white/10 blur-2xl" />
            <div className="pointer-events-none absolute -bottom-16 left-1/3 h-40 w-40 rounded-full bg-[#F86805]/20 blur-2xl" />
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-purple-100">
                    <Users className="h-3.5 w-3.5 text-amber-300" />
                    Access Governance &amp; Roles
                  </span>
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-bold ${
                      teamMetrics.fourEyesReady
                        ? 'border-emerald-300/30 bg-emerald-400/20 text-emerald-200'
                        : 'border-amber-300/30 bg-amber-400/20 text-amber-200'
                    }`}
                  >
                    <ShieldCheck className="h-3.5 w-3.5" />
                    {teamMetrics.fourEyesReady
                      ? '4-Eyes Maker-Checker Ready'
                      : 'Add Separate Approver for 4-Eyes'}
                  </span>
                </div>
                <h1 className="font-display text-2xl font-extrabold tracking-tight">
                  Team &amp; Maker-Checker Roles — {sme?.legal_name || 'SME Employer'}
                </h1>
                <p className="max-w-2xl text-xs text-purple-100/90">
                  Manage portal users, enforce 4-eyes separation between Payroll Preparers and
                  Authorised Approvers, and provision role-based access controls.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    downloadCsv(
                      `sme-team-${sme?.registration_number || 'users'}.csv`,
                      ['Full Name', 'Email', 'Phone', 'Role', 'MFA', 'Status', 'User ID', 'Employer ID', 'Created By', 'Source Portal'],
                      filteredTeam.map((u) => [
                        u.full_name,
                        u.email,
                        u.phone || '',
                        u.role,
                        u.mfa_enabled ? 'ENABLED' : 'DISABLED',
                        u.status,
                        u.id, u.sme_id, u.created_by_user_id, u.created_by_portal,
                      ])
                    )
                  }
                  disabled={filteredTeam.length === 0}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-bold text-[#310264] shadow-sm transition hover:bg-purple-50 disabled:opacity-50"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" /> Export Team CSV
                </button>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate('sme:payroll')}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                  >
                    Go to Payroll Batches <ArrowRight className="h-3.5 w-3.5" />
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

          {/* 1B. TEAM KPI STRIP */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>Active Portal Users</span>
                <Users className="h-4 w-4 text-[#5B06B8]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                {teamMetrics.activeCount}{' '}
                <span className="text-sm font-semibold text-[#5B4D72]">
                  / {teamUsers.length}
                </span>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Provisioned SME workspace accounts</div>
            </div>

            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-800">
                <span>Authorised Approvers</span>
                <ShieldCheck className="h-4 w-4 text-emerald-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-emerald-700">
                {teamMetrics.approverCount}
              </div>
              <div className="mt-1 text-[11px] text-emerald-800/90">
                Owner, Payroll Approver &amp; Directors
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>Preparers &amp; HR Ops</span>
                <UserCheck className="h-4 w-4 text-[#5B06B8]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                {teamMetrics.preparersOpsCount}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                HR, Finance, Preparer &amp; Accounts staff
              </div>
            </div>

            <div className="rounded-2xl border border-teal-200 bg-teal-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-teal-800">
                <span>MFA Enforcement</span>
                <KeyRound className="h-4 w-4 text-[#0B5C5F]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#0B5C5F]">
                {teamMetrics.mfaEnabledCount}{' '}
                <span className="text-xs font-semibold">/ {teamMetrics.activeCount} active</span>
              </div>
              <div className="mt-1 text-[11px] text-teal-800/90">OTP &amp; session security</div>
            </div>
          </div>

          {/* 1C. TEAM WORKBENCH */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Left Pane: Team Directory & Permission Matrix */}
            <div className="space-y-5 lg:col-span-7">
              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-base font-extrabold text-[#310264]">
                      SME Portal Users &amp; Maker-Checker Controls
                    </h2>
                    <p className="text-xs text-[#5B4D72]">
                      {canEditUser
                        ? 'Edit member roles inline or suspend/reactivate accounts.'
                        : 'View-only directory.'}
                    </p>
                  </div>
                  <span className="rounded-full bg-[#F6F2FB] px-3 py-1 text-xs font-bold text-[#310264]">
                    {filteredTeam.length} of {teamUsers.length}
                  </span>
                </div>

                <div className="space-y-2.5">
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
                    <input
                      type="text"
                      value={teamSearch}
                      onChange={(e) => setTeamSearch(e.target.value)}
                      placeholder="Search user name, email, phone or role..."
                      className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] py-2 pl-9 pr-3 text-xs text-[#310264] focus:border-[#5B06B8] focus:bg-white focus:outline-none"
                    />
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        ['ALL', 'All Users'],
                        ['APPROVERS', 'Approvers'],
                        ['PREPARERS_OPS', 'Preparers & Ops'],
                        ['SUSPENDED', 'Suspended'],
                      ] as [TeamRoleFilter, string][]
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setTeamFilter(key)}
                        className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                          teamFilter === key
                            ? 'bg-[#310264] text-white'
                            : 'border border-[#E6E0F0] bg-[#FAF8FC] text-[#5B4D72] hover:bg-[#EDE4F8]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2.5">
                  {filteredTeam.length === 0 ? (
                    <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-6 text-center text-xs text-[#5B4D72]">
                      No team users match your filter.
                    </div>
                  ) : (
                    filteredTeam.map((u) => {
                      const isSelf = u.id === user.userId;
                      const protectedRole = !mayManageRole(u.role);
                      const isSuspended = u.status !== 'ACTIVE';
                      return (
                        <div
                          key={u.id}
                          className={`rounded-2xl border p-3.5 text-xs transition ${
                            isSuspended
                              ? 'border-rose-200 bg-rose-50/30 opacity-80'
                              : 'border-[#E6E0F0] bg-[#FAF8FC]'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="flex items-center gap-3">
                              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#310264] font-display text-xs font-extrabold text-white">
                                {initialsOf(u.full_name)}
                              </div>
                              <div>
                                <div className="flex flex-wrap items-center gap-1.5 font-bold text-[#310264]">
                                  <span>{u.full_name}</span>
                                  {u.created_by_user_id && <span className="text-[10px] font-normal text-[#5B4D72]">Provisioned by {u.created_by_user_id} · {u.created_by_portal}</span>}
                                  {isSelf && <Badge tone="teal">You</Badge>}
                                  <Badge tone={u.status === 'ACTIVE' ? 'green' : 'red'}>
                                    {u.status}
                                  </Badge>
                                  {Boolean(u.mfa_enabled) && (
                                    <span className="rounded bg-purple-100 px-1.5 py-0.5 text-[10px] font-semibold text-[#310264]">
                                      MFA
                                    </span>
                                  )}
                                </div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-3 text-[11px] text-[#5B4D72]">
                                  <span className="inline-flex items-center gap-1">
                                    <Mail className="h-3 w-3" /> {u.email}
                                  </span>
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
                                    disabled={!canEditUser || protectedRole || isSelf || Boolean(updatingUserId)}
                                    aria-label={`Role for ${u.full_name}`}
                                    value={u.role}
                                    onChange={(e) =>
                                      handleUpdateTeamMember(u.id, { role: e.target.value })
                                    }
                                    className="rounded-lg border border-[#E6E0F0] bg-white px-2.5 py-1.5 text-[11px] font-semibold text-[#310264]"
                                  >
                                    {ROLE_OPTIONS.map((opt) => (
                                      <option key={opt.value} value={opt.value} disabled={!mayManageRole(opt.value)}>
                                        {opt.label}
                                      </option>
                                    ))}
                                  </select>
                                  <button
                                    type="button"
                                    disabled={!canEditUser || protectedRole || Boolean(updatingUserId)}
                                    onClick={() => {
                                      setPwModalUser(u);
                                      setPwResetValue('');
                                    }}
                                    className="inline-flex items-center gap-1 rounded-lg border border-[#E6E0F0] bg-white px-2.5 py-1.5 text-[11px] font-semibold text-[#310264] hover:bg-purple-50"
                                  >
                                    <KeyRound className="h-3 w-3" /> Password
                                  </button>
                                  <button
                                    type="button"
                                    disabled={!canEditUser || protectedRole || isSelf || Boolean(updatingUserId)}
                                    onClick={() =>
                                      handleUpdateTeamMember(u.id, {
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
                                    disabled={!canRemoveUser || protectedRole || isSelf || Boolean(updatingUserId)}
                                    title={isSelf ? 'Cannot delete current session' : 'Delete user'}
                                    onClick={() => handleDeleteTeamMember(u)}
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
                    })
                  )}
                </div>
              </div>

              {/* Role Permission Matrix */}
              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm">
                <h3 className="mb-3 font-display text-sm font-extrabold text-[#310264]">
                  4-Eyes Maker-Checker Role Permission Matrix
                </h3>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-[11px]">
                    <thead>
                      <tr className="border-b border-[#E6E0F0] text-[10px] font-bold uppercase tracking-wider text-[#5B4D72]">
                        <th className="py-2 pr-3">Role</th>
                        <th className="py-2 px-2 text-center">Prepare Payroll</th>
                        <th className="py-2 px-2 text-center">Approve &amp; Lock</th>
                        <th className="py-2 px-2 text-center">Manage Roster</th>
                        <th className="py-2 pl-2 text-center">Manage Team</th>
                      </tr>
                    </thead>
                    <tbody>
                      {roleMatrix.map((r) => (
                        <tr key={r.value} className="border-b border-[#E6E0F0]/70">
                          <td className="py-2 pr-3 font-semibold text-[#310264]">{r.label}</td>
                          {[r.preparePayroll, r.approvePayroll, r.manageRoster, r.manageTeam].map(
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

            {/* Right Sticky Pane: Create SME Portal User */}
            <div className="lg:col-span-5">
              <div className="sticky top-4 rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4">
                <div>
                  <h2 className="flex items-center gap-1.5 font-display text-base font-extrabold text-[#310264]">
                    <UserPlus className="h-4 w-4 text-[#5B06B8]" />
                    Provision SME Portal User
                  </h2>
                  <p className="text-[11px] text-[#5B4D72]">
                    Signed in as <strong>{user.fullName}</strong> ({user.role})
                  </p>
                </div>

                {!canCreateUser && (
                  <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-[11px] text-amber-900">
                    <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      Your account has read-only access to user provisioning.
                    </span>
                  </div>
                )}

                <form onSubmit={handleCreateTeamUser} className="text-xs">
                  <fieldset disabled={!canCreateUser || creatingUser} className="space-y-3">
                  <div>
                    <label className="mb-1 block font-bold text-[#310264]">Full Name</label>
                    <input
                      required
                      placeholder="e.g. Grace Wambui"
                      value={teamForm.fullName}
                      onChange={(e) => setTeamForm({ ...teamForm, fullName: e.target.value })}
                      className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-[#310264]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#310264]">Work Email</label>
                    <input
                      required
                      type="email"
                      placeholder="grace@company.co.ke"
                      value={teamForm.email}
                      onChange={(e) => setTeamForm({ ...teamForm, email: e.target.value })}
                      className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-[#310264]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#310264]">Mobile Phone</label>
                    <input
                      required
                      placeholder="+254722000444"
                      value={teamForm.phone}
                      onChange={(e) => setTeamForm({ ...teamForm, phone: e.target.value })}
                      className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-[#310264]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#310264]">Assigned Role</label>
                    <select
                      value={teamForm.role}
                      onChange={(e) => setTeamForm({ ...teamForm, role: e.target.value })}
                      className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 font-semibold text-[#310264]"
                    >
                      {ROLE_OPTIONS.map((r) => (
                        <option key={r.value} value={r.value} disabled={!mayManageRole(r.value)}>
                          {r.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#310264]">Login Password</label>
                    <div className="relative">
                      <input
                        required
                        minLength={6}
                        type={showNewUserPw ? 'text' : 'password'}
                        placeholder="Minimum 6 characters"
                        value={teamForm.password}
                        onChange={(e) => setTeamForm({ ...teamForm, password: e.target.value })}
                        className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] py-2 pl-3 pr-9 text-[#310264]"
                      />
                      <button
                        type="button"
                        onClick={() => setShowNewUserPw((v) => !v)}
                        className="absolute right-2.5 top-2 text-[#5B4D72] hover:text-[#310264]"
                        aria-label="Toggle password visibility"
                      >
                        {showNewUserPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    </div>
                  </div>

                  {/* Live Role Capability Preview */}
                  <div className="rounded-xl border border-purple-200 bg-[#F6F2FB] p-3 text-[11px]">
                    <div className="font-bold text-[#310264]">
                      Role Preview: {selectedRolePreview.label}
                    </div>
                    <p className="mt-1 text-[#5B4D72]">{previewActions.length ? previewActions.join(' · ') : 'View only for the actions in this matrix.'}</p>
                  </div>

                  <button
                    type="submit"
                    disabled={!canCreateUser || creatingUser || !mayManageRole(teamForm.role)}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#310264] px-4 py-3 text-xs font-bold text-white shadow-sm transition hover:bg-[#45078A] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    {creatingUser ? 'Creating User...' : 'Create SME User'}
                  </button>
                  </fieldset>
                </form>
              </div>
            </div>
          </div>

          <Modal
            open={Boolean(pwModalUser)}
            onClose={() => {
              setPwModalUser(null);
              setPwResetValue('');
            }}
            title="Reset User Login Password"
            subtitle={pwModalUser ? `${pwModalUser.full_name} (${pwModalUser.email})` : ''}
          >
            <form onSubmit={handleResetUserPassword} className="space-y-4 text-xs">
              <div>
                <label className="mb-1 block font-bold text-[#310264]">New Password</label>
                <input
                  required
                  minLength={6}
                  type="password"
                  placeholder="Enter new password (min 6 chars)"
                  value={pwResetValue}
                  onChange={(e) => setPwResetValue(e.target.value)}
                  className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2.5 text-[#310264]"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setPwModalUser(null);
                    setPwResetValue('');
                  }}
                  className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!canEditUser || savingPwReset}
                  className="rc-btn-primary rounded-xl px-4 py-2 font-bold"
                >
                  {savingPwReset ? 'Saving...' : 'Update Password'}
                </button>
              </div>
            </form>
          </Modal>
        </>
      )}

      {activeNav === 'sme:branches' && (
        <>
          {/* 2A. BRANCHES HERO BANNER */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#0B5C5F] via-[#0F766E] to-[#115E59] p-6 text-white shadow-lg">
            <div className="pointer-events-none absolute -right-10 -top-12 h-48 w-48 rounded-full bg-white/10 blur-2xl" />
            <div className="pointer-events-none absolute -bottom-14 left-1/4 h-40 w-40 rounded-full bg-emerald-300/15 blur-2xl" />
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-teal-100">
                    <Building2 className="h-3.5 w-3.5 text-emerald-300" />
                    Corporate Footprint &amp; Governance
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold text-teal-100">
                    Reg: {sme?.registration_number || '—'} &bull; KRA: {sme?.kra_pin || '—'}
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300/30 bg-emerald-400/20 px-3 py-1 text-[11px] font-bold text-emerald-200">
                    KYB: {sme?.kyb_status || 'VERIFIED'}
                  </span>
                </div>
                <h1 className="font-display text-2xl font-extrabold tracking-tight">
                  Operating Sites, Data Centres &amp; Directors — {sme?.legal_name || 'SME'}
                </h1>
                <p className="max-w-2xl text-xs text-teal-50/90">
                  Manage physical branches, network PoPs, colocation sites, corporate metadata, and
                  verified beneficial ownership / signatory cap-table records.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!canRegisterSite}
                  onClick={() => setBranchModalOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-bold text-[#0B5C5F] shadow-sm transition hover:bg-teal-50"
                >
                  <Plus className="h-3.5 w-3.5" /> Register Operating Site
                </button>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate('sme:kyb')}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                  >
                    View KYB &amp; Contracts <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    downloadCsv(
                      `sme-operating-sites-${sme?.registration_number || 'sites'}.csv`,
                      ['Branch Name', 'Type', 'County', 'Address', 'GPS Coords', 'Contact Person', 'Site ID', 'Employer ID', 'Created By', 'Source Portal'],
                      filteredBranches.map((b) => [
                        b.branch_name,
                        b.branch_type,
                        b.county,
                        b.address,
                        b.gps_coords || '',
                        b.contact_person || '',
                        b.id, b.sme_id, b.created_by_user_id, b.created_by_portal,
                      ])
                    )
                  }
                  disabled={filteredBranches.length === 0}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20 disabled:opacity-50"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" /> Export Sites CSV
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

          {/* 2B. BRANCHES KPI STRIP */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>Operating Sites</span>
                <MapPin className="h-4 w-4 text-[#0B5C5F]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                {branchMetrics.sitesCount}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Branches, PoPs &amp; Data Centres</div>
            </div>

            <div className="rounded-2xl border border-teal-200 bg-teal-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-teal-800">
                <span>Counties Covered</span>
                <Building2 className="h-4 w-4 text-[#0B5C5F]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#0B5C5F]">
                {branchMetrics.countiesCount}
              </div>
              <div className="mt-1 text-[11px] text-teal-800/90">Geographic operating footprint</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>Directors &amp; Signatories</span>
                <UserCheck className="h-4 w-4 text-[#5B06B8]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                {branchMetrics.directorsCount}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Verified CR12 / mandate officers</div>
            </div>

            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-800">
                <span>Ownership Mapped</span>
                <ShieldCheck className="h-4 w-4 text-emerald-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-emerald-700">
                {branchMetrics.ownershipTotal}%
              </div>
              <div className="mt-1 text-[11px] text-emerald-800/90">Beneficial equity verified</div>
            </div>
          </div>

          {/* 2C. TWO-COLUMN ORGANIZATION FOOTPRINT */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Left Pane: Searchable Operating Sites */}
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4 lg:col-span-7">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-base font-extrabold text-[#310264]">
                    Operating Sites, PoPs &amp; Data Centres
                  </h2>
                  <p className="text-xs text-[#5B4D72]">
                    Physical premises and infrastructure nodes registered on your SME profile.
                  </p>
                </div>
                <span className="rounded-full bg-teal-50 px-3 py-1 text-xs font-bold text-[#0B5C5F]">
                  {filteredBranches.length} site{filteredBranches.length === 1 ? '' : 's'}
                </span>
              </div>

              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
                <input
                  type="text"
                  value={branchSearch}
                  onChange={(e) => setBranchSearch(e.target.value)}
                  placeholder="Search site name, type, county, address or contact..."
                  className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] py-2 pl-9 pr-3 text-xs text-[#310264] focus:border-[#0B5C5F] focus:bg-white focus:outline-none"
                />
              </div>

              {filteredBranches.length === 0 ? (
                <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-6 text-center text-xs text-[#5B4D72]">
                  No operating sites match your search.
                </div>
              ) : (
                <div className="space-y-3">
                  {filteredBranches.map((b) => (
                    <div
                      key={b.id}
                      className="rounded-2xl border border-[#E6E0F0] bg-[#FAF8FC] p-4 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="font-display text-sm font-extrabold text-[#310264]">
                          {b.branch_name}
                        </div>
                        <Badge tone="teal">{String(b.branch_type || 'BRANCH').replace(/_/g, ' ')}</Badge>
                      </div>
                      <div className="mt-1 text-[#310264]">
                        {b.address}, <strong>{b.county}</strong>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#5B4D72]">
                        <span>GPS: {b.gps_coords || 'Not recorded'}</span>
                        <span>Site Lead: {b.contact_person || '—'}</span>
                        {b.created_by_user_id && <span>Registered by {b.created_by_user_id} · {b.created_by_portal}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Right Sticky Pane: Corporate Profile + Ownership Cap-Table */}
            <div className="space-y-4 lg:col-span-5">
              <div className="sticky top-4 space-y-4">
                {/* Corporate Profile Card */}
                <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-3 text-xs">
                  <h2 className="font-display text-sm font-extrabold text-[#310264]">
                    Corporate Profile &amp; RM Desk
                  </h2>
                  <div className="grid grid-cols-2 gap-2.5 text-[11px]">
                    <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                      <div className="text-[#5B4D72]">Legal Name</div>
                      <div className="mt-0.5 font-bold text-[#310264]">{sme?.legal_name || '—'}</div>
                    </div>
                    <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                      <div className="text-[#5B4D72]">Sector</div>
                      <div className="mt-0.5 font-bold text-[#310264]">{sme?.sector || '—'}</div>
                    </div>
                    <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                      <div className="text-[#5B4D72]">Registration / KRA</div>
                      <div className="mt-0.5 font-semibold text-[#310264]">
                        {sme?.registration_number || '—'} &bull; {sme?.kra_pin || '—'}
                      </div>
                    </div>
                    <div className="rounded-xl bg-[#FAF8FC] p-2.5">
                      <div className="text-[#5B4D72]">Next Payroll Cycle</div>
                      <div className="mt-0.5 font-semibold text-[#310264]">
                        {sme?.next_payroll_date || '—'}
                      </div>
                    </div>
                    <div className="rounded-xl bg-teal-50/60 p-2.5 col-span-2">
                      <div className="text-[#0B5C5F]">Relationship Manager &amp; Primary Contact</div>
                      <div className="mt-0.5 font-bold text-[#0B5C5F]">
                        RM: {sme?.relationship_manager || 'Assigned Credit Desk'} &bull;{' '}
                        {sme?.primary_contact_name || ''} ({sme?.primary_contact_email || ''})
                      </div>
                    </div>
                  </div>
                </div>

                {/* Directors & Beneficial Ownership Cap-Table */}
                <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-3 text-xs">
                  <div className="flex items-center justify-between">
                    <h2 className="font-display text-sm font-extrabold text-[#310264]">
                      Directors &amp; Ownership Cap-Table
                    </h2>
                    <span className="text-[11px] font-bold text-[#0B5C5F]">
                      {branchMetrics.ownershipTotal}% Mapped
                    </span>
                  </div>
                  <div className="space-y-2.5">
                    {directors.map((d) => {
                      const pct = Math.max(0, Math.min(100, Number(d.ownership_pct || 0)));
                      return (
                        <div
                          key={d.id}
                          className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-3 space-y-1.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <div className="font-bold text-[#310264]">{d.full_name}</div>
                              <div className="text-[11px] text-[#5B4D72]">
                                {d.capacity} &bull; ID: {maskNationalId(d.national_id)}
                              </div>
                            </div>
                            <Badge tone="teal">
                              {d.verified ? 'VERIFIED' : 'PENDING'}
                            </Badge>
                          </div>
                          <div>
                            <div className="flex justify-between text-[10px] text-[#5B4D72]">
                              <span>Ownership Stake</span>
                              <span className="font-bold tabular-nums text-[#310264]">{pct}%</span>
                            </div>
                            <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
                              <div
                                className="h-full rounded-full bg-[#0B5C5F]"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </>
      )}

      {activeNav === 'sme:support' && (
        <>
          {/* 3A. SUPPORT HERO BANNER */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#1E1B4B] via-[#312E81] to-[#4338CA] p-6 text-white shadow-lg">
            <div className="pointer-events-none absolute -right-12 -top-12 h-48 w-48 rounded-full bg-white/10 blur-2xl" />
            <div className="pointer-events-none absolute -bottom-16 left-1/3 h-40 w-40 rounded-full bg-indigo-300/20 blur-2xl" />
            <div className="relative flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-indigo-100">
                    <Headphones className="h-3.5 w-3.5 text-amber-300" />
                    MKASH Employer Support Desk
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-semibold text-indigo-100">
                    Dedicated RM: {sme?.relationship_manager || 'Operations Desk'}
                  </span>
                </div>
                <h1 className="font-display text-2xl font-extrabold tracking-tight">
                  Organisation Support &amp; Case Desk — {sme?.legal_name || 'SME Employer'}
                </h1>
                <p className="max-w-2xl text-xs text-indigo-100/90">
                  Log categorised payroll, remittance, cheque clearing, or KYB support cases with
                  priority routing and track two-way responses from the Operations Desk.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    downloadCsv(
                      `sme-support-cases-${sme?.registration_number || 'cases'}.csv`,
                      ['Case No', 'Category', 'Priority', 'Status', 'Subject', 'Assigned To', 'Created At', 'Employer ID', 'Opened By User ID', 'Case ID'],
                      filteredCases.map((c) => [
                        c.case_no,
                        c.category,
                        c.priority,
                        c.status,
                        c.subject,
                        c.assigned_to || 'Support Desk',
                        c.created_at, c.requester_id, c.created_by_user_id, c.id,
                      ])
                    )
                  }
                  disabled={filteredCases.length === 0}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-bold text-[#312E81] shadow-sm transition hover:bg-indigo-50 disabled:opacity-50"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" /> Export Cases CSV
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

          {/* 3B. SUPPORT KPI STRIP */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>Open / Active Cases</span>
                <MessageSquare className="h-4 w-4 text-[#4338CA]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                {supportMetrics.openCount}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Open, In Progress or Escalated</div>
            </div>

            <div
              className={`rounded-2xl border p-4 shadow-sm ${
                supportMetrics.urgentCount > 0
                  ? 'border-rose-200 bg-rose-50/40'
                  : 'border-[#E6E0F0] bg-white'
              }`}
            >
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-rose-800">
                <span>High &amp; Critical Priority</span>
                <ShieldAlert className="h-4 w-4 text-rose-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-rose-700">
                {supportMetrics.urgentCount}
              </div>
              <div className="mt-1 text-[11px] text-rose-800/90">Escalated SLA attention</div>
            </div>

            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-emerald-800">
                <span>Resolved / Closed</span>
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-emerald-700">
                {supportMetrics.resolvedCount}
              </div>
              <div className="mt-1 text-[11px] text-emerald-800/90">Completed resolutions</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#5B4D72]">
                <span>Total Cases Logged</span>
                <Headphones className="h-4 w-4 text-[#312E81]" />
              </div>
              <div className="mt-2 font-display text-2xl font-extrabold tabular-nums text-[#310264]">
                {supportMetrics.totalCount}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Full organisation ticket log</div>
            </div>
          </div>

          {/* 3C. SPLIT-PANE SUPPORT WORKBENCH */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Left Pane: Composer + Filterable Ticket Queue */}
            <div className="space-y-5 lg:col-span-6">
              {/* Open Case Form */}
              <form
                onSubmit={handleCreateCase}
                className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-3.5 text-xs"
              >
                <div className="flex items-center justify-between">
                  <h2 className="font-display text-base font-extrabold text-[#310264]">
                    Open SME Support Case
                  </h2>
                  <span className="text-[11px] text-[#5B4D72]">
                    Requester: <strong>{user.fullName}</strong>
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block font-bold text-[#310264]" htmlFor="sme-support-category">Category</label>
                    <select
                      id="sme-support-category"
                      disabled={!canCreateCase || creatingCase}
                      value={caseForm.category}
                      onChange={(e) => setCaseForm({ ...caseForm, category: e.target.value })}
                      className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 font-semibold text-[#310264]"
                    >
                      {SUPPORT_CATEGORIES.map((c) => (
                        <option key={c.value} value={c.value}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#310264]">Priority</label>
                    <div className="grid grid-cols-4 gap-1">
                      {SUPPORT_PRIORITIES.map((p) => (
                        <button
                          key={p}
                          type="button"
                          aria-pressed={caseForm.priority === p}
                          disabled={!canCreateCase || creatingCase}
                          onClick={() => setCaseForm({ ...caseForm, priority: p })}
                          className={`rounded-lg border py-2 text-[10px] font-bold transition ${
                            caseForm.priority === p
                              ? p === 'CRITICAL' || p === 'HIGH'
                                ? 'border-rose-600 bg-rose-600 text-white'
                                : 'border-[#312E81] bg-[#312E81] text-white'
                              : 'border-[#E6E0F0] bg-white text-[#5B4D72] hover:bg-indigo-50'
                          }`}
                        >
                          {p}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div>
                  <label className="mb-1 block font-bold text-[#310264]" htmlFor="sme-support-subject">Subject</label>
                  <input
                    required
                    placeholder="Concise summary of the issue or request"
                    id="sme-support-subject"
                      disabled={!canCreateCase || creatingCase}
                      value={caseForm.subject}
                    onChange={(e) => setCaseForm({ ...caseForm, subject: e.target.value })}
                    className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] px-3 py-2 text-[#310264]"
                  />
                </div>

                <div>
                  <label className="mb-1 block font-bold text-[#310264]" htmlFor="sme-support-description">Details</label>
                  <textarea
                    required
                    rows={3}
                    placeholder="Include batch number, employee code, receipt ref, or supporting details..."
                    id="sme-support-description"
                      disabled={!canCreateCase || creatingCase}
                      value={caseForm.description}
                    onChange={(e) => setCaseForm({ ...caseForm, description: e.target.value })}
                    className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-3 text-[#310264]"
                  />
                </div>

                <button
                  type="submit"
                  disabled={!canCreateCase || creatingCase || !caseForm.subject.trim() || !caseForm.description.trim()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#312E81] px-4 py-3 text-xs font-bold text-white shadow-sm transition hover:bg-[#4338CA] disabled:opacity-50"
                >
                  <Send className="h-3.5 w-3.5" />
                  {creatingCase ? 'Submitting Ticket...' : 'Submit Support Case'}
                </button>
              </form>

              {/* Organisation Tickets Queue */}
              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="font-display text-base font-extrabold text-[#310264]">
                    Organisation Support Tickets ({filteredCases.length})
                  </h2>
                  <div className="flex gap-1.5">
                    {(
                      [
                        ['ALL', 'All'],
                        ['OPEN', 'Open / Active'],
                        ['RESOLVED', 'Resolved'],
                      ] as [SupportFilter, string][]
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setCaseFilter(key)}
                        className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                          caseFilter === key
                            ? 'bg-[#312E81] text-white'
                            : 'border border-[#E6E0F0] bg-[#FAF8FC] text-[#5B4D72] hover:bg-indigo-50'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
                  <input
                    type="text"
                    value={caseSearch}
                    onChange={(e) => setCaseSearch(e.target.value)}
                    placeholder="Search case no, subject or category..."
                    className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] py-2 pl-9 pr-3 text-xs text-[#310264] focus:border-[#4338CA] focus:bg-white focus:outline-none"
                  />
                </div>

                {filteredCases.length === 0 ? (
                  <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-6 text-center text-xs text-[#5B4D72]">
                    No support cases match your filter.
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {filteredCases.map((c) => {
                      const isSelected = c.id === selectedCase?.id;
                      const msgCount = (messagesByCase.get(c.id) || []).length;
                      return (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => setSelectedCaseId(c.id)}
                          className={`w-full rounded-2xl border p-3.5 text-left text-xs transition ${
                            isSelected
                              ? 'border-[#4338CA] bg-indigo-50/40 ring-2 ring-[#4338CA]/15'
                              : 'border-[#E6E0F0] bg-[#FAF8FC] hover:border-[#4338CA]/40'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-mono-num font-extrabold text-[#310264]">
                              {c.case_no}
                            </span>
                            <div className="flex items-center gap-1.5">
                              <Badge
                                tone={
                                  c.priority === 'CRITICAL' || c.priority === 'HIGH'
                                    ? 'red'
                                    : 'slate'
                                }
                              >
                                {c.priority || 'MEDIUM'}
                              </Badge>
                              <Badge>{c.status}</Badge>
                            </div>
                          </div>
                          <div className="mt-1 font-bold text-[#310264]">{c.subject}</div>
                          <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#5B4D72]">
                            <span>
                              {String(c.category || '').replace(/_/g, ' ')} &bull; Desk:{' '}
                              {c.assigned_to || 'Support Desk'}
                            </span>
                            <span>
                              {msgCount} repl{msgCount === 1 ? 'y' : 'ies'} &bull;{' '}
                              {formatDateShort(c.created_at)}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {/* Right Sticky Pane: Live Case Dossier & Conversation Thread */}
            <div className="lg:col-span-6">
              <div className="sticky top-4 rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm">
                {!selectedCase ? (
                  <div className="py-12 text-center text-xs text-[#5B4D72]">
                    Select a support ticket from the queue to view SLA tracking and post replies.
                  </div>
                ) : (
                  <div className="space-y-4 text-xs">
                    <div className="border-b border-[#E6E0F0] pb-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono-num text-sm font-extrabold text-[#310264]">
                          {selectedCase.case_no}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <Badge
                            tone={
                              selectedCase.priority === 'CRITICAL' ||
                              selectedCase.priority === 'HIGH'
                                ? 'red'
                                : 'slate'
                            }
                          >
                            {selectedCase.priority || 'MEDIUM'}
                          </Badge>
                          <Badge>{selectedCase.status}</Badge>
                        </div>
                      </div>
                      <h3 className="mt-1 font-display text-base font-extrabold text-[#310264]">
                        {selectedCase.subject}
                      </h3>
                      <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px] text-[#5B4D72]">
                        <span>Category: {String(selectedCase.category || '').replace(/_/g, ' ')}</span>
                        <span>Employer: {selectedCase.requester_id}</span>
                        {selectedCase.created_by_user_id && <span>Opened by: {selectedCase.created_by_user_id}</span>}
                        <span>Assigned: {selectedCase.assigned_to || 'Support Desk'}</span>
                        {selectedCase.sla_due_at && (
                          <span>SLA Due: {formatDateShort(selectedCase.sla_due_at)}</span>
                        )}
                        <span>Logged: {formatDateShort(selectedCase.created_at)}</span>
                      </div>
                    </div>

                    <div className="rounded-xl bg-[#FAF8FC] p-3.5 text-xs text-[#310264]">
                      <div className="mb-1 text-[10px] font-bold uppercase tracking-wider text-[#5B4D72]">
                        Initial Case Description
                      </div>
                      <p className="leading-relaxed">{selectedCase.description}</p>
                    </div>

                    {selectedCase.resolution_notes && (
                      <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3 text-emerald-900">
                        <div className="flex items-center gap-1.5 font-bold">
                          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                          Resolution Summary
                        </div>
                        <p className="mt-1 text-[11px]">{selectedCase.resolution_notes}</p>
                      </div>
                    )}

                    {/* Conversation Thread */}
                    <div className="space-y-2">
                      <div className="text-[11px] font-bold uppercase tracking-wider text-[#5B4D72]">
                        Case Conversation Thread ({selectedCaseMessages.length})
                      </div>
                      {selectedCaseMessages.length === 0 ? (
                        <div className="rounded-xl border border-dashed border-[#E6E0F0] p-4 text-center text-[11px] text-[#5B4D72]">
                          No follow-up messages yet. Post a reply below to notify the MKASH
                          Support Desk.
                        </div>
                      ) : (
                        <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
                          {selectedCaseMessages.map((m) => {
                            const isFromSme = m.sender_portal === 'SME';
                            return (
                              <div
                                key={m.id}
                                className={`rounded-xl border p-3 text-[11px] ${
                                  isFromSme
                                    ? 'border-indigo-200 bg-indigo-50/40'
                                    : 'border-[#E6E0F0] bg-[#FAF8FC]'
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-bold text-[#310264]">
                                    {m.sender_name}{' '}
                                    <span className="font-normal text-[#5B4D72]">
                                      ({m.sender_role}{m.sender_user_id ? ' · ' + m.sender_user_id : ''})
                                    </span>
                                  </span>
                                  <span className="tabular-nums text-[10px] text-[#5B4D72]">
                                    {formatDateShort(m.created_at)}
                                  </span>
                                </div>
                                <p className="mt-1 text-[#310264]">{m.body}</p>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {selectedCase.status === 'CLOSED' && <p className="text-xs">This case is closed.</p>}
                    {/* Inline Reply Box */}
                    <form onSubmit={handleSendReply} className="space-y-2 border-t border-[#E6E0F0] pt-3">
                      <textarea
                        required
                        rows={2}
                        value={replyBody}
                        disabled={!canReplyToCase || sendingReply}
                        aria-label="Follow-up message"
                        onChange={e => setReplyDrafts({ ...replyDrafts, [selectedCase.id]: e.target.value })}
                        placeholder="Write a follow-up update or question for Operations Support..."
                        className="w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FC] p-2.5 text-xs text-[#310264] focus:border-[#4338CA] focus:bg-white focus:outline-none"
                      />
                      <button
                        type="submit"
                        disabled={!canReplyToCase || sendingReply || !replyBody.trim()}
                        className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-[#312E81] px-4 py-2.5 text-xs font-bold text-white hover:bg-[#4338CA] disabled:opacity-50"
                      >
                        <Send className="h-3.5 w-3.5" />
                        {sendingReply ? 'Sending Reply...' : 'Send Follow-Up Reply'}
                      </button>
                    </form>
                  </div>
                )}
              </div>
            </div>
          </div>
        </>
      )}

      {/* REGISTER OPERATING SITE MODAL */}
      <Modal
        open={branchModalOpen}
        onClose={() => setBranchModalOpen(false)}
        title="Register Operating Site, PoP or Data Centre"
      >
        <form onSubmit={handleCreateBranch} className="space-y-3 text-xs">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Site / Branch Name</label>
              <input
                required
                placeholder="e.g. Westlands PoP Hub #2"
                value={branchForm.branchName}
                onChange={(e) => setBranchForm({ ...branchForm, branchName: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 text-[#310264]"
              />
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Site Type</label>
              <select
                value={branchForm.branchType}
                onChange={(e) => setBranchForm({ ...branchForm, branchType: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-semibold text-[#310264]"
              >
                {BRANCH_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-bold text-[#310264]">County</label>
              <input
                required
                placeholder="e.g. Nairobi"
                value={branchForm.county}
                onChange={(e) => setBranchForm({ ...branchForm, county: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 text-[#310264]"
              />
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">GPS Coordinates (Optional)</label>
              <input
                placeholder="-1.2647, 36.8019"
                value={branchForm.gpsCoords}
                onChange={(e) => setBranchForm({ ...branchForm, gpsCoords: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 text-[#310264]"
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block font-bold text-[#310264]">Physical Street Address</label>
            <input
              required
              placeholder="e.g. 4th Floor, Woodvale Place, Westlands"
              value={branchForm.address}
              onChange={(e) => setBranchForm({ ...branchForm, address: e.target.value })}
              className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 text-[#310264]"
            />
          </div>

          <div>
            <label className="mb-1 block font-bold text-[#310264]">Site Contact Person (Optional)</label>
            <input
              placeholder="e.g. Peter Kimani (+254711223344)"
              value={branchForm.contactPerson}
              onChange={(e) => setBranchForm({ ...branchForm, contactPerson: e.target.value })}
              className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 text-[#310264]"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setBranchModalOpen(false)}
              className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!canRegisterSite || creatingBranch}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#0B5C5F] px-4 py-2 font-bold text-white hover:bg-[#0F766E] disabled:opacity-50"
            >
              <Building2 className="h-3.5 w-3.5" />
              {creatingBranch ? 'Saving Site...' : 'Save Operating Site'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
