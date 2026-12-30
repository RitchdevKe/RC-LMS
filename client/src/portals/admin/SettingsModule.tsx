import { PASSWORD_HINT, PASSWORD_INPUT } from '../../utils/password';
import { SalaryBands } from '../../components/SalaryBands';
import { employerTeamRoles } from '../sme/teamRoles';
import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Award,
  Building2,
  Check,
  Download,
  Edit3,
  Eye,
  EyeOff,
  KeyRound,
  LayoutGrid,
  Lock,
  Plus,
  RefreshCw,
  Save,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Trash2,
  Upload,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { SessionPanel } from './SessionPanel';
import { TrainingTraces } from './TrainingTraces';
import { apiFetch } from '../../api/client';
import { AuthUser } from '../../types';
import { Badge } from '../../components/common/Badge';
import { AccessControl } from './AccessControl';
import { COMPANY_PF_RULE, COMPANY_FEE_RULE, CompanyRates } from './CompanyRates';
import { CompanyLoanRates, LOAN_RULES } from './CompanyLoanRates';
import { useInitiatorMayApprove } from '../../hooks/useApprovalControls';

export interface SettingsHubPayload {
  featureCatalog?: Array<{ key: string; submoduleId: string; label: string; capability?: string; widget?: string }>;
  profileChoices?:Array<{portal:string;id:string;name:string}>;
  config: Array<{
    key: string;
    value: string;
    category: string;
    description: string;
    version: number;
    owner: string;
    updated_at: string;
  }>;
  profile?: {
    companyName: string;
    address: string;
    phone: string;
    email: string;
    kraPin: string;
    cbkLicense: string;
    settlementBank: string;
    logoDataUrl: string;
  };
  constants?: {
    softwareName: string;
    platformVersion: string;
    supportTel: string;
    senderEmail: string;
    replyEmail: string;
    emailPassword: string;
    botKey: string;
    firebaseKey: string;
    companyWebsite: string;
    currencySymbol: string;
    mpesaShortcode: string;
    ussdShortcode: string;
    darajaEnv?: string;
    darajaConsumerKey: string;
    darajaSecretKey: string;
    darajaPasskey?: string;
    darajaB2cShortcode?: string;
    darajaInitiatorName?: string;
    darajaSecurityCredential?: string;
    darajaPullNominatedNumber?: string;
    darajaCallbackBaseUrl?: string;
    tililShortcode?: string;
    tililServiceId?: string;
    tililApiUrl?: string;
    tililApiKey?: string;
  };
  roles?: Array<{
    id: string;
    name: string;
    code: string;
    description: string;
    is_system: number;
    user_count?: number;
    can_add: number;
    can_edit: number;
    can_del: number;
    can_approve: number;
    can_import: number;
    can_activate: number;
    can_deactivate: number;
    can_publish: number;
    can_pay: number;
    can_resolve: number;
    can_view: number;
    can_cancel: number;
  }>;
  users?: Array<{
    id: string;
    email: string;
    phone: string | null;
    full_name: string;
    portal: 'ADMIN' | 'CLIENT' | 'SME' | 'EMPLOYEE' | 'AFFILIATE';
    role: string;
    role_id?: string | null;
    department: string;
    status: 'ACTIVE' | 'SUSPENDED' | 'LOCKED';
    created_at: string;
  }>;
  permissions?: Array<{
    id: string;
    role_id: string;
    user_id: string | null;
    module_key: string;
    submodule_id: string;
    allowed: number;
  }>;
  widgets?: Array<{
    id: string;
    role_id: string;
    widget_key: string;
    category: string;
    allowed: number;
  }>;
  rateChangeRequests?: Array<{ id: string; summary_json: string; reason: string | null; requested_by: string; requested_by_name: string; requested_at: string }>;
  rateOverrides?: Array<{
    id: string;
    entity_type: 'AFFILIATE' | 'SME';
    entity_id: string;
    entity_name: string;
    rule_key: string;
    override_value: string;
    notes: string | null;
    updated_by: string;
    updated_at: string;
  }>;
  loanStandard?: Record<'interest_rate_bps' | 'fee_bps' | 'access_fee_bps' | 'maintenance_fee_bps', number>;
  overrideTargets?: Array<{
    entityType: 'AFFILIATE' | 'SME';
    id: string;
    name: string;
    meta: string;
    advances?: boolean;
    borrows?: boolean;
  }>;
  loginActivity?: Array<{
    id: string;
    user_id: string | null;
    full_name: string;
    email: string;
    role_name: string;
    portal: string;
    action: string;
    details: string;
    device: string | null;
    ip_address: string | null;
    status: 'SUCCESS' | 'FAILED' | 'BLOCKED';
    created_at: string;
  }>;
  auditEvents: Array<{
    id: string;
    correlation_id: string;
    actor_user_id: string;
    actor_role: string;
    portal: string;
    action: string;
    entity_type: string;
    entity_id: string;
    reason: string | null;
    created_at: string;
  }>;
  analytics?: {
    portalSummary: {
      smeLogins: number;
      employeeClientLogins: number;
      affiliateLogins: number;
      adminLogins: number;
      failedAttempts: number;
    };
    hourly: Array<{ hour: number; label: string; count: number }>;
    actionDistribution: {
      auth: number;
      credit: number;
      finance: number;
      governance: number;
    };
  };
}

interface SettingsModuleProps {
  activeNav: string;
  currentUser?: AuthUser;
  settingsData: SettingsHubPayload;
  onReload: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

const CAPABILITY_COLS: Array<{ key: string; label: string }> = [
  { key: 'can_add', label: 'Add' },
  { key: 'can_edit', label: 'Edit' },
  { key: 'can_del', label: 'Del' },
  { key: 'can_approve', label: 'Approve' },
  { key: 'can_import', label: 'Import' },
  { key: 'can_activate', label: 'Activate' },
  { key: 'can_deactivate', label: 'Deactivate' },
  { key: 'can_publish', label: 'Publish' },
  { key: 'can_pay', label: 'Pay' },
  { key: 'can_resolve', label: 'Resolve' },
  { key: 'can_view', label: 'View' },
  { key: 'can_cancel', label: 'Cancel' },
];

function downloadCsv(filename: string, headers: string[], rows: (string | number)[][]) {
  const esc = (v: string | number) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export const SettingsModule: React.FC<SettingsModuleProps> = ({
  activeNav,
  currentUser,
  settingsData,
  onReload,
  onNotify,
  onError,
}) => {
  const navSub = activeNav.split(':')[1] || 'profile';
  const sub =
    navSub === 'roles' ||
    navSub === 'permissions' ||
    navSub === 'widgets' ||
    navSub === 'rates-rules' ||
    navSub === 'constants' ||
    navSub === 'audit-trail'
      ? navSub
      : 'profile';

  const caps = currentUser?.access?.capabilities;
  const superAdmin=currentUser?.access?.roleCode==='SUPER_ADMIN' && !currentUser.isPreview;
  const writable=!currentUser?.isPreview && (superAdmin || !['roles','permissions','widgets','constants'].includes(navSub));
  const canAdd = writable && !!caps?.canAdd;
  const canEdit = writable && !!caps?.canEdit;
  const canDelete = writable && !!caps?.canDelete;

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyKey(key);
    try {
      await fn();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Operation failed');
    } finally {
      setBusyKey(null);
    }
  };

  const roles = settingsData.roles || [];
  const payrollRoles = employerTeamRoles.map(({ value, label }) => ({ id: value, code: value, name: label }));
  const users = settingsData.users || [];
  const permissions = settingsData.permissions || [];
  const widgets = settingsData.widgets || [];
  const rateOverrides = settingsData.rateOverrides || [];
  const rateChangeRequests = settingsData.rateChangeRequests || [];
  const ratesSelfOk = useInitiatorMayApprove('RATES_RULES_CHANGE');
  const canApproveRates = !currentUser?.isPreview && !!caps?.canApprove;
  const overrideTargets = settingsData.overrideTargets || [];
  const loginActivity = settingsData.loginActivity || [];
  const auditEvents = settingsData.auditEvents || [];
  const cfgList = settingsData.config || [];

  const cfgMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const c of cfgList) m.set(c.key, c.value);
    return m;
  }, [cfgList]);

  // ==================== 1. PROFILE STATE ====================
  const [profileForm, setProfileForm] = useState({
    companyName: settingsData.profile?.companyName || '',
    address: settingsData.profile?.address || '',
    phone: settingsData.profile?.phone || '',
    email: settingsData.profile?.email || '',
    kraPin: settingsData.profile?.kraPin || '',
    cbkLicense: settingsData.profile?.cbkLicense || '',
    settlementBank: settingsData.profile?.settlementBank || '',
    logoDataUrl: settingsData.profile?.logoDataUrl || '/images/mkash-logo.png',
  });
  useEffect(() => {
    if (settingsData.profile) {
      setProfileForm({
        companyName: settingsData.profile.companyName || '',
        address: settingsData.profile.address || '',
        phone: settingsData.profile.phone || '',
        email: settingsData.profile.email || '',
        kraPin: settingsData.profile.kraPin || '',
        cbkLicense: settingsData.profile.cbkLicense || '',
        settlementBank: settingsData.profile.settlementBank || '',
        logoDataUrl: settingsData.profile.logoDataUrl || '/images/mkash-logo.png',
      });
    }
  }, [settingsData.profile]);

  // ==================== 2. ROLES & USERS STATE ====================
  const [roleSearch, setRoleSearch] = useState('');
  const [userSearch, setUserSearch] = useState('');
  const [userPortalFilter, setUserPortalFilter] = useState('ALL');
  const [roleModal, setRoleModal] = useState<{
    mode: 'CREATE' | 'EDIT';
    id?: string;
    name: string;
    description: string;
    caps: Record<string, boolean>;
  } | null>(null);
  const [profileId,setProfileId]=useState('');
  const [newUserOpen, setNewUserOpen] = useState(false);
  const [pwModal, setPwModal] = useState<{ userId: string; fullName: string; email: string; password: string } | null>(null);
  // Escape closes these hand-built dialogs, like the shared Modal does.
  useEffect(() => {
    if (!roleModal && !newUserOpen && !pwModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setRoleModal(null);
      setNewUserOpen(false);
      setPwModal(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [roleModal, newUserOpen, pwModal]);
  const [newUserForm, setNewUserForm] = useState({
    fullName: '',
    email: '',
    smeId: '',
    phone: '',
    portal: 'ADMIN' as 'ADMIN' | 'CLIENT' | 'SME' | 'EMPLOYEE' | 'AFFILIATE',
    role: 'CREDIT_MANAGER',
    department: 'Credit & Risk',
    password: '',
  });

  // ==================== 5. RATES & RULES STATE ====================
  const [ratesForm, setRatesForm] = useState({
    AFF_YEAR1_DEFAULT_PCT: '0.50',
    AFF_YEAR1_MIN_BPS: '25',
    AFF_YEAR1_MAX_BPS: '100',
    SA_PROCESSING_FEE_BPS: '1000',
    SA_WINDOW_START_DAY: '15',
    SA_WINDOW_END_DAY: '20',
    SA_SIMULATED_DAY_OF_MONTH: 'LIVE',
    PF_MONTHLY_RATE_PCT: '4.0',
    PF_ACCESS_FEE_PCT: '1.5',
    PF_MAX_CALENDAR_DAYS: '30',
    PF_BEFORE_25TH_DAY: '24',
    WC_MONTHLY_RATE_PCT: '3.5',
    WC_ISP_ARR_MAX_PCT: '70',
    DI_MONTHLY_RATE_PCT: '3.0',
    CBK_CRB_NOTICE_DAYS: '30',
  });
  useEffect(() => {
    if (cfgList.length > 0) {
      setRatesForm((prev) => {
        const next = { ...prev };
        (Object.keys(next) as Array<keyof typeof next>).forEach((k) => {
          const val = cfgMap.get(k);
          if (val !== undefined) next[k] = val;
        });
        return next;
      });
    }
  }, [cfgList, cfgMap]);

  const [overrideSearch, setOverrideSearch] = useState('');
  const [selectedOverrideTarget, setSelectedOverrideTarget] = useState<{
    entityType: 'AFFILIATE' | 'SME';
    id: string;
    name: string;
    meta: string;
  } | null>(null);
  const [overrideRuleKey, setOverrideRuleKey] = useState('AFF_YEAR1_RATE_PCT');
  const [overrideValue, setOverrideValue] = useState('0.75');
  const [overrideNotes, setOverrideNotes] = useState('');

  // ==================== 6. CONSTANTS STATE ====================
  const [constForm, setConstForm] = useState({
    softwareName: settingsData.constants?.softwareName || 'MKASH CORE',
    platformVersion: settingsData.constants?.platformVersion || '',
    supportTel: settingsData.constants?.supportTel || '',
    senderEmail: settingsData.constants?.senderEmail || '',
    replyEmail: settingsData.constants?.replyEmail || '',
    emailPassword: settingsData.constants?.emailPassword || '',
    botKey: settingsData.constants?.botKey || '',
    firebaseKey: settingsData.constants?.firebaseKey || '',
    companyWebsite: settingsData.constants?.companyWebsite || '',
    currencySymbol: settingsData.constants?.currencySymbol || 'KES',
    mpesaShortcode: settingsData.constants?.mpesaShortcode || '4092811',
    ussdShortcode: settingsData.constants?.ussdShortcode || '*658*3#',
    darajaEnv: settingsData.constants?.darajaEnv || 'sandbox',
    darajaConsumerKey: settingsData.constants?.darajaConsumerKey || '',
    darajaSecretKey: settingsData.constants?.darajaSecretKey || '',
    darajaPasskey: settingsData.constants?.darajaPasskey || '',
    darajaB2cShortcode: settingsData.constants?.darajaB2cShortcode || settingsData.constants?.mpesaShortcode || '4092811',
    darajaInitiatorName: settingsData.constants?.darajaInitiatorName || '',
    darajaSecurityCredential: settingsData.constants?.darajaSecurityCredential || '',
    darajaPullNominatedNumber: settingsData.constants?.darajaPullNominatedNumber || '',
    darajaCallbackBaseUrl: settingsData.constants?.darajaCallbackBaseUrl || 'https://app.mkash.co.ke/api/mpesa',
    tililShortcode: settingsData.constants?.tililShortcode || 'MKASH',
    tililServiceId: settingsData.constants?.tililServiceId || '0',
    tililApiUrl: settingsData.constants?.tililApiUrl || 'https://api.tililtech.com/sms/v3/sendsms',
    tililApiKey: settingsData.constants?.tililApiKey || '',
  });
  const [showSecrets, setShowSecrets] = useState(false);
  useEffect(() => {
    if (settingsData.constants) {
      setConstForm({
        softwareName: settingsData.constants.softwareName || 'MKASH CORE',
        platformVersion: settingsData.constants.platformVersion || '',
        supportTel: settingsData.constants.supportTel || '',
        senderEmail: settingsData.constants.senderEmail || '',
        replyEmail: settingsData.constants.replyEmail || '',
        emailPassword: settingsData.constants.emailPassword || '',
        botKey: settingsData.constants.botKey || '',
        firebaseKey: settingsData.constants.firebaseKey || '',
        companyWebsite: settingsData.constants.companyWebsite || '',
        currencySymbol: settingsData.constants.currencySymbol || 'KES',
        mpesaShortcode: settingsData.constants.mpesaShortcode || '4092811',
        ussdShortcode: settingsData.constants.ussdShortcode || '*658*3#',
        darajaEnv: settingsData.constants.darajaEnv || 'sandbox',
        darajaConsumerKey: settingsData.constants.darajaConsumerKey || '',
        darajaSecretKey: settingsData.constants.darajaSecretKey || '',
        darajaPasskey: settingsData.constants.darajaPasskey || '',
        darajaB2cShortcode: settingsData.constants.darajaB2cShortcode || settingsData.constants.mpesaShortcode || '4092811',
        darajaInitiatorName: settingsData.constants.darajaInitiatorName || '',
        darajaSecurityCredential: settingsData.constants.darajaSecurityCredential || '',
        darajaPullNominatedNumber: settingsData.constants.darajaPullNominatedNumber || '',
        darajaCallbackBaseUrl: settingsData.constants.darajaCallbackBaseUrl || 'https://app.mkash.co.ke/api/mpesa',
        tililShortcode: settingsData.constants.tililShortcode || 'MKASH',
        tililServiceId: settingsData.constants.tililServiceId || '0',
        tililApiUrl: settingsData.constants.tililApiUrl || 'https://api.tililtech.com/sms/v3/sendsms',
        tililApiKey: settingsData.constants.tililApiKey || '',
      });
    }
  }, [settingsData.constants]);

  // ==================== 7. AUDIT TRAIL STATE ====================
  const [auditTab, setAuditTab] = useState<'LOGINS' | 'ALL' | 'SECURITY' | 'TRAINING'>('LOGINS');
  const [selectedTrace, setSelectedTrace] = useState<string | null>(null);
  const [traceRefresh, setTraceRefresh] = useState(0);
  const [auditRoleFilter, setAuditRoleFilter] = useState('ALL');
  const [auditStatusFilter, setAuditStatusFilter] = useState('ALL');
  const [auditSearch, setAuditSearch] = useState('');
  const [auditPageSize, setAuditPageSize] = useState(50);

  const combinedRows = useMemo(() => {
    const loginRows = loginActivity.map((l) => ({
      id: l.id,
      kind: 'LOGIN' as const,
      timestamp: l.created_at,
      name: l.full_name,
      email: l.email,
      role: l.role_name,
      portal: l.portal,
      action: l.action,
      details: `${l.details} · ${l.id}`,
      device: l.device || 'Web Client',
      ip: l.ip_address || '—',
      status: l.status,
    }));

    const auditRows = auditEvents.map((ev) => ({
      id: ev.id,
      kind: 'AUDIT' as const,
      timestamp: ev.created_at,
      name: ev.actor_user_id,
      email: ev.portal,
      role: ev.actor_role,
      portal: ev.portal,
      action: ev.action,
      details: `${ev.entity_type} (${ev.entity_id})${ev.reason ? ` — ${ev.reason}` : ''}`,
      device: 'Admin Core API',
      ip: ev.correlation_id || '—',
      status: ev.action.includes('FAIL') || ev.action.includes('REJECT') || ev.action.includes('BLOCK') ? ('FAILED' as const) : ('SUCCESS' as const),
    }));

    let base: Array<{
      id: string;
      kind: 'LOGIN' | 'AUDIT';
      timestamp: string;
      name: string;
      email: string;
      role: string;
      portal: string;
      action: string;
      details: string;
      device: string;
      ip: string;
      status: 'SUCCESS' | 'FAILED' | 'BLOCKED';
    }> = loginRows;
    if (auditTab === 'ALL') base = [...loginRows, ...auditRows].sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
    else if (auditTab === 'SECURITY') {
      base = [...loginRows, ...auditRows].filter(
        (r) =>
          r.status !== 'SUCCESS' ||
          r.action.includes('ROLE') ||
          r.action.includes('PERMISSION') ||
          r.action.includes('CONSTANTS') ||
          r.action.includes('OVERRIDE') ||
          r.action.includes('FAILED')
      );
    }

    const q = auditSearch.trim().toLowerCase();
    return base.filter((row) => {
      if (auditRoleFilter === 'SME' && row.portal !== 'SME') return false;
      if (auditRoleFilter === 'EMP_CLIENT' && row.portal !== 'EMPLOYEE' && row.portal !== 'CLIENT') return false;
      if (auditRoleFilter === 'AFFILIATE' && row.portal !== 'AFFILIATE') return false;
      if (auditRoleFilter === 'ADMIN' && row.portal !== 'ADMIN') return false;
      if (auditStatusFilter !== 'ALL' && row.status !== auditStatusFilter) return false;
      if (q && !`${row.id} ${row.name} ${row.email} ${row.role} ${row.action} ${row.details} ${row.ip}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [loginActivity, auditEvents, auditTab, auditRoleFilter, auditStatusFilter, auditSearch]);

  // =========================================================================
  // 1. PROFILE (settings:profile)
  // =========================================================================
  if (sub === 'profile') {
    const handleLogoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;
      if (file.size > 1_500_000) {
        onError('Logo file must be under 1.5 MB');
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string') {
          setProfileForm((p) => ({ ...p, logoDataUrl: reader.result as string }));
        }
      };
      reader.readAsDataURL(file);
    };

    const saveProfile = (e: React.FormEvent) => {
      e.preventDefault();
      runAction('save-profile', async () => {
        await apiFetch('/operations/settings/profile', {
          method: 'PUT',
          body: JSON.stringify(profileForm),
        });
        onNotify('System Profile & Company Branding saved.');
        onReload();
      });
    };

    return (
      <div className="space-y-5">
        <div className="rounded-2xl bg-gradient-to-r from-[#162E6E] via-[#1E3F96] to-[#0149C5] p-5 text-white shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#7BE495]">
                <Building2 className="h-3.5 w-3.5" /> Settings &rsaquo; Profile
              </div>
              <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                System Profile &amp; Company Branding
              </h1>
              <p className="mt-0.5 text-xs text-white/80">
                Manage official MKASH corporate branding, KRA/CBK registration credentials, and disbursement/collection coordinates.
              </p>
            </div>
            <button
              type="button"
              onClick={onReload}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
            >
              <RefreshCw className="h-3.5 w-3.5" /> Refresh
            </button>
          </div>
        </div>

        <form onSubmit={saveProfile} className="grid gap-5 lg:grid-cols-12">
          {/* Left 4 Cols: Logo & Brand Palette */}
          <div className="lg:col-span-4 rounded-2xl border border-[#DCE4F2] bg-white p-6 space-y-4 shadow-xs text-xs">
            <h2 className="border-b border-[#DCE4F2] pb-2.5 text-sm font-extrabold text-[#162E6E]">
              Company Branding
            </h2>
            <div>
              <div className="mb-2 font-semibold text-[#4A5878]">Company Logo</div>
              <div className="flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-[#DCE4F2] bg-[#F7F9FE] p-5 text-center">
                <img
                  src={profileForm.logoDataUrl || '/images/mkash-logo.png'}
                  alt="MKASH Logo"
                  className="h-20 w-auto rounded-xl object-contain bg-[#162E6E] px-4 py-2.5 shadow-sm border border-[#DCE4F2]"
                />
                <p className="mt-3 text-[11px] text-[#4A5878]">
                  Official mark rendered on invoices, statements &amp; portal headers (PNG / JPG, 500&times;500px recommended).
                </p>
                <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-[#0149C5]/40 bg-white px-3.5 py-2 font-bold text-[#162E6E] transition hover:border-[#0149C5] hover:bg-[#F1F6FF]">
                    <Upload className="h-3.5 w-3.5 text-[#0149C5]" />
                    Upload New Logo
                    <input type="file" accept="image/png,image/jpeg,image/webp" onChange={handleLogoUpload} className="hidden" />
                  </label>
                  <button
                    type="button"
                    onClick={() => setProfileForm((p) => ({ ...p, logoDataUrl: '/images/mkash-logo.png' }))}
                    className="rounded-xl border border-[#DCE4F2] px-3 py-2 font-semibold text-[#4A5878] hover:bg-[#F7F9FE]"
                  >
                    Reset Default
                  </button>
                </div>
              </div>
            </div>

            <div className="border-t border-[#DCE4F2] pt-3">
              <div className="mb-2 font-semibold text-[#4A5878]">Active Brand Spectrum</div>
              <div className="flex items-center gap-2">
                {['#162E6E', '#0149C5', '#0B6FE0', '#1F9D45', '#17803A', '#7BE495'].map((hex) => (
                  <div key={hex} className="flex flex-col items-center gap-1">
                    <span className="h-6 w-6 rounded-lg border border-black/10" style={{ backgroundColor: hex }} />
                    <span className="font-mono-num text-[9px] text-[#4A5878]">{hex}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Right 8 Cols: Company Details */}
          <div className="lg:col-span-8 rounded-2xl border border-[#DCE4F2] bg-white p-6 space-y-4 shadow-xs text-xs">
            <h2 className="border-b border-[#DCE4F2] pb-2.5 text-sm font-extrabold text-[#162E6E]">
              Company &amp; Regulatory Details
            </h2>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label className="mb-1 block font-bold text-[#162E6E]">Company Name</label>
                <input
                  required
                  value={profileForm.companyName}
                  onChange={(e) => setProfileForm({ ...profileForm, companyName: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3.5 py-2.5 text-xs focus:border-[#0149C5] focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Official Physical Address</label>
                <input
                  value={profileForm.address}
                  onChange={(e) => setProfileForm({ ...profileForm, address: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3.5 py-2.5 text-xs focus:border-[#0149C5] focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Contact Phone</label>
                <input
                  value={profileForm.phone}
                  onChange={(e) => setProfileForm({ ...profileForm, phone: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3.5 py-2.5 font-mono-num text-xs focus:border-[#0149C5] focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Official Support Email</label>
                <input
                  type="email"
                  value={profileForm.email}
                  onChange={(e) => setProfileForm({ ...profileForm, email: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3.5 py-2.5 text-xs focus:border-[#0149C5] focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Corporate KRA PIN</label>
                <input
                  value={profileForm.kraPin}
                  onChange={(e) => setProfileForm({ ...profileForm, kraPin: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3.5 py-2.5 font-mono-num text-xs focus:border-[#0149C5] focus:outline-none"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="mb-1 block font-bold text-[#162E6E]">
                  CBK Regulatory Registration (Non-Deposit Taking Credit Providers 2026)
                </label>
                <input
                  value={profileForm.cbkLicense}
                  onChange={(e) => setProfileForm({ ...profileForm, cbkLicense: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3.5 py-2.5 text-xs focus:border-[#0149C5] focus:outline-none"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="mb-1 block font-bold text-[#162E6E]">
                  Primary Settlement Bank &amp; Paybill Rails (Rendered on Shareable Invoices)
                </label>
                <input
                  value={profileForm.settlementBank}
                  onChange={(e) => setProfileForm({ ...profileForm, settlementBank: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3.5 py-2.5 text-xs focus:border-[#0149C5] focus:outline-none"
                />
              </div>
            </div>

            <div className="flex justify-end border-t border-[#DCE4F2] pt-4">
              <button
                type="submit"
                disabled={busyKey === 'save-profile' || !canEdit}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#B42318] px-5 py-2.5 text-xs font-bold text-white shadow-xs transition hover:bg-[#8F1A12] disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" /> Save Changes
              </button>
            </div>
          </div>
        </form>

        {/* Live Statement & Invoice Header Preview */}
        <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-xs text-xs">
          <div className="mb-3 flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-[#4A5878]">
              Live Document &amp; Portal Header Preview
            </span>
            <Badge tone="teal">Synced to Invoices &amp; Statements</Badge>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4">
            <div className="flex items-center gap-3.5">
              <img
                src={profileForm.logoDataUrl || '/images/mkash-logo.png'}
                alt={profileForm.companyName}
                className="h-12 w-36 rounded-xl border border-[#DCE4F2] bg-[#162E6E] object-contain px-2.5 py-1.5"
              />
              <div>
                <div className="font-display text-sm font-extrabold text-[#162E6E]">{profileForm.companyName}</div>
                <div className="text-[11px] text-[#4A5878]">
                  {profileForm.address} &middot; {profileForm.phone} &middot; {profileForm.email}
                </div>
                <div className="mt-0.5 font-mono-num text-[10px] text-[#0149C5]">
                  KRA PIN: {profileForm.kraPin || '—'} &middot; {profileForm.cbkLicense || 'Licence not recorded'}
                </div>
              </div>
            </div>
            <div className="rounded-xl border border-[#DCE4F2] bg-white px-3.5 py-2 text-right">
              <div className="text-[10px] font-bold uppercase text-[#4A5878]">Settlement Coordinates</div>
              <div className="mt-0.5 font-mono-num text-[11px] font-bold text-[#162E6E]">
                {profileForm.settlementBank || 'Settlement details not recorded'}
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // 2. ROLES & USER ROLE ASSIGNMENT (settings:roles)
  // =========================================================================
  if (sub === 'roles') {
    const filteredRoles = roles.filter((r) => {
      const q = roleSearch.trim().toLowerCase();
      if (!q) return true;
      return `${r.name} ${r.code} ${r.description || ''}`.toLowerCase().includes(q);
    });

    const filteredUsers = users.filter((u) => {
      if (userPortalFilter !== 'ALL' && u.portal !== userPortalFilter) return false;
      const q = userSearch.trim().toLowerCase();
      if (!q) return true;
      return `${u.full_name} ${u.email} ${u.role} ${u.department} ${u.portal}`.toLowerCase().includes(q);
    });

    const openNewRoleModal = () => {
      const caps: Record<string, boolean> = {};
      CAPABILITY_COLS.forEach((c) => {
        caps[c.key] = c.key === 'can_view';
      });
      setRoleModal({ mode: 'CREATE', name: '', description: '', caps });
    };

    const openEditRoleModal = (r: any) => {
      const caps: Record<string, boolean> = {};
      CAPABILITY_COLS.forEach((c) => {
        caps[c.key] = Boolean(r[c.key]);
      });
      setRoleModal({ mode: 'EDIT', id: r.id, name: r.name, description: r.description || '', caps });
    };

    const toggleRoleCapability = (role: any, capKey: string) => {
      const nextVal = !role[capKey];
      runAction(`cap-${role.id}-${capKey}`, async () => {
        await apiFetch(`/operations/settings/roles/${role.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ capabilities: { [capKey]: nextVal } }),
        });
        onNotify(`Updated ${capKey.replace('can_', '')} capability on ${role.name}.`);
        onReload();
      });
    };

    const saveRoleModal = (e: React.FormEvent) => {
      e.preventDefault();
      if (!roleModal) return;
      runAction('save-role', async () => {
        if (roleModal.mode === 'CREATE') {
          await apiFetch('/operations/settings/roles', {
            method: 'POST',
            body: JSON.stringify({
              name: roleModal.name,
              description: roleModal.description,
              capabilities: roleModal.caps,
            }),
          });
          onNotify(`Created role "${roleModal.name}".`);
        } else {
          await apiFetch(`/operations/settings/roles/${roleModal.id}`, {
            method: 'PATCH',
            body: JSON.stringify({
              name: roleModal.name,
              description: roleModal.description,
              capabilities: roleModal.caps,
            }),
          });
          onNotify(`Updated role "${roleModal.name}".`);
        }
        setRoleModal(null);
        onReload();
      });
    };

    const deleteCustomRole = (r: any) => {
      runAction(`del-${r.id}`, async () => {
        await apiFetch(`/operations/settings/roles/${r.id}`, { method: 'DELETE' });
        onNotify(`Deleted role "${r.name}".`);
        onReload();
      });
    };

    const createSystemUser = (e: React.FormEvent) => {
      e.preventDefault();
      runAction('create-user', async () => {
        const cleanPwd = newUserForm.password;
        await apiFetch('/operations/settings/users', {
          method: 'POST',
          body: JSON.stringify({
            ...newUserForm,
            employeeId:newUserForm.portal==='EMPLOYEE'?profileId:undefined,
            individualId:newUserForm.portal==='CLIENT'?profileId:undefined,
            affiliateId:newUserForm.portal==='AFFILIATE'?profileId:undefined,
            password: cleanPwd || undefined,
          }),
        });
        setNewUserOpen(false);
        setProfileId('');
        setNewUserForm({
          fullName: '',
          email: '',
          smeId: '',
          phone: '',
          portal: 'ADMIN',
          role: roles[0]?.code || 'CREDIT_MANAGER',
          department: 'Credit & Risk',
          password: '',
        });
        onNotify(`Provisioned system user ${newUserForm.fullName}.`);
        onReload();
      });
    };

    return (
      <div className="space-y-5">
        <div className="rounded-2xl bg-gradient-to-r from-[#162E6E] via-[#1E3F96] to-[#0149C5] p-5 text-white shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#7BE495]">
                <ShieldCheck className="h-3.5 w-3.5" /> Settings &rsaquo; Roles
              </div>
              <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                Roles &amp; Operational Permissions Matrix
              </h1>
              <p className="mt-0.5 text-xs text-white/80">
                Manage RBAC access levels across 12 operational capabilities and assign roles to system users across all MKASH portals.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {canAdd && (
                <>
                  <button
                    type="button"
                    onClick={openNewRoleModal}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#17803A] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#126430]"
                  >
                    <Plus className="h-3.5 w-3.5" /> New Role
                  </button>
                  <button
                    type="button"
                    onClick={() => setNewUserOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#17803A] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#126430]"
                  >
                    <UserPlus className="h-3.5 w-3.5" /> Add System User
                  </button>
                </>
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

        {/* Role Capability Matrix */}
        <div className="overflow-hidden rounded-2xl border border-[#DCE4F2] bg-white shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#DCE4F2] bg-[#F7F9FE] px-5 py-3.5 text-xs">
            <div className="flex items-center gap-2">
              <span className="text-sm font-extrabold text-[#162E6E]">Role List ({filteredRoles.length})</span>
              <Badge tone="purple">Click any check mark to toggle live</Badge>
            </div>
            <div className="relative w-64">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#4A5878]" />
              <input
                value={roleSearch}
                onChange={(e) => setRoleSearch(e.target.value)}
                placeholder="Search role..."
                className="w-full rounded-xl border border-[#DCE4F2] bg-white py-2 pl-8 pr-3 text-xs focus:border-[#0149C5] focus:outline-none"
              />
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[11px] font-bold text-[#162E6E]">
                <tr>
                  <th className="px-4 py-3 min-w-[200px]">Role</th>
                  {CAPABILITY_COLS.map((c) => (
                    <th key={c.key} className="px-2 py-3 text-center">
                      {c.label}
                    </th>
                  ))}
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DCE4F2]">
                {filteredRoles.map((r) => (
                  <tr key={r.id} className="hover:bg-[#F7F9FE]">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-[#0F1B3D]">{r.name}</span>
                        {Number(r.user_count || 0) > 0 && (
                          <span className="rounded-full bg-[#F1F6FF] px-2 py-0.5 font-mono-num text-[10px] font-bold text-[#0149C5] border border-[#DCE4F2]">
                            {r.user_count} user{Number(r.user_count) === 1 ? '' : 's'}
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] font-mono-num text-[#4A5878]">{r.code}</div>
                    </td>
                    {CAPABILITY_COLS.map((c) => {
                      const enabled = Boolean((r as any)[c.key]);
                      return (
                        <td key={c.key} className="px-2 py-3 text-center">
                          <button
                            type="button"
                            disabled={!canEdit || r.code === 'SUPER_ADMIN' || busyKey === `cap-${r.id}-${c.key}`}
                            onClick={() => toggleRoleCapability(r, c.key)}
                            title={r.code === 'SUPER_ADMIN' ? 'Protected SUPER_ADMIN capability' : `Toggle ${c.label} for ${r.name}`}
                            className={`inline-flex h-6 w-6 items-center justify-center rounded-md text-xs font-bold transition disabled:opacity-50 ${
                              enabled
                                ? 'bg-[#F3FDF4] text-[#17803A] hover:bg-[#17803A] hover:text-white'
                                : 'text-[#4A5878] hover:bg-[#FFF1F2] hover:text-[#B42318]'
                            }`}
                          >
                            {enabled ? <Check className="h-3.5 w-3.5" /> : <X className="h-3 w-3" />}
                          </button>
                        </td>
                      );
                    })}
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        {canEdit && r.code !== 'SUPER_ADMIN' && (
                          <button
                            type="button"
                            onClick={() => openEditRoleModal(r)}
                            className="inline-flex items-center gap-1 rounded-lg border border-[#DCE4F2] bg-[#F1F6FF] px-2.5 py-1 text-[11px] font-semibold text-[#162E6E] hover:border-[#0149C5]"
                          >
                            <Edit3 className="h-3 w-3" /> Edit
                          </button>
                        )}
                        {canDelete && r.is_system === 0 && (
                          <button
                            type="button"
                            disabled={busyKey === `del-${r.id}`}
                            onClick={() => deleteCustomRole(r)}
                            className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                          >
                            <Trash2 className="h-3 w-3" /> Del
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* System Users & Role Assignment */}
        <div className="overflow-hidden rounded-2xl border border-[#DCE4F2] bg-white shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#DCE4F2] bg-[#F7F9FE] px-5 py-3.5 text-xs">
            <div>
              <span className="text-sm font-extrabold text-[#162E6E]">
                System Users &amp; Role Assignment ({filteredUsers.length})
              </span>
              <span className="ml-2 text-[#4A5878]">
                Assigning a user&apos;s role binds their capabilities, module permissions &amp; dashboard widgets.
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative w-56">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#4A5878]" />
                <input
                  value={userSearch}
                  onChange={(e) => setUserSearch(e.target.value)}
                  placeholder="Search user name, email, role..."
                  className="w-full rounded-xl border border-[#DCE4F2] bg-white py-2 pl-8 pr-3 text-xs focus:border-[#0149C5] focus:outline-none"
                />
              </div>
              <select
                value={userPortalFilter}
                onChange={(e) => setUserPortalFilter(e.target.value)}
                className="rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 text-xs"
              >
                <option value="ALL">All Portals</option>
                <option value="ADMIN">Admin Hub</option>
                <option value="SME">SME Portal</option>
                <option value="AFFILIATE">Affiliate Portal</option>
                <option value="EMPLOYEE">Employee Portal</option>
                <option value="CLIENT">Client Portal</option>
              </select>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[10px] font-bold uppercase tracking-wider text-[#4A5878]">
                <tr>
                  <th className="px-4 py-2.5">User &amp; Contact</th>
                  <th className="px-3 py-2.5">Portal</th>
                  <th className="px-3 py-2.5">Department</th>
                  <th className="px-3 py-2.5">Assigned Role</th>
                  <th className="px-4 py-2.5 text-right">Status &amp; Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DCE4F2]">
                {filteredUsers.map((u) => {
                  const isSelf = u.id === currentUser?.userId;
                  return (
                  <tr key={u.id} className="hover:bg-[#F7F9FE]">
                    <td className="px-4 py-3">
                      <div className="font-bold text-[#0F1B3D]">
                        {u.full_name}{' '}
                        {isSelf && <Badge tone="teal">You</Badge>}
                      </div>
                      <div className="font-mono-num text-[11px] text-[#4A5878]">
                        {u.email} {u.phone ? `· ${u.phone}` : ''}
                      </div>
                    </td>
                    <td className="px-3 py-3">
                      <Badge tone={u.portal === 'ADMIN' ? 'purple' : u.portal === 'SME' ? 'teal' : 'gold'}>
                        {u.portal}
                      </Badge>
                    </td>
                    <td className="px-3 py-3 text-[#4A5878]">{u.department || 'Operations'}</td>
                    <td className="px-3 py-3">
                      <select
                        value={u.role}
                        disabled={isSelf || !canEdit || busyKey === `usr-role-${u.id}`}
                        onChange={(e) => {
                          const nextRole = e.target.value;
                          runAction(`usr-role-${u.id}`, async () => {
                            await apiFetch(`/operations/settings/users/${u.id}`, {
                              method: 'PATCH',
                              body: JSON.stringify({ role: nextRole }),
                            });
                            onNotify(`Assigned role ${nextRole} to ${u.full_name}.`);
                            onReload();
                          });
                        }}
                        className="rounded-xl border border-[#DCE4F2] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#162E6E] disabled:opacity-60"
                      >
                        {(u.portal === 'SME' ? payrollRoles : roles).map((r) => (
                          <option key={r.id} value={r.code}>
                            {r.name} ({r.code})
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <select
                          value={u.status}
                          disabled={isSelf || !canEdit || busyKey === `usr-st-${u.id}`}
                          onChange={(e) => {
                            const nextStatus = e.target.value;
                            runAction(`usr-st-${u.id}`, async () => {
                              await apiFetch(`/operations/settings/users/${u.id}`, {
                                method: 'PATCH',
                                body: JSON.stringify({ status: nextStatus }),
                              });
                              onNotify(`Set ${u.full_name} status to ${nextStatus}.`);
                              onReload();
                            });
                          }}
                          className={`rounded-lg border px-2.5 py-1 text-[11px] font-bold disabled:opacity-60 ${
                            u.status === 'ACTIVE'
                              ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                              : 'border-rose-200 bg-rose-50 text-rose-700'
                          }`}
                        >
                          <option value="ACTIVE">ACTIVE</option>
                          <option value="SUSPENDED">SUSPENDED</option>
                          <option value="LOCKED">LOCKED</option>
                        </select>
                        {canEdit && (
                          <button
                            type="button"
                            disabled={busyKey === `usr-pw-${u.id}`}
                            onClick={() => setPwModal({ userId: u.id, fullName: u.full_name, email: u.email, password: '' })}
                            aria-label={`Reset password for ${u.full_name}`}
                            title="Reset password"
                            className="rounded-lg border border-[#DCE4F2] bg-white px-2 py-1 text-[11px] font-semibold text-[#162E6E] hover:bg-blue-50 disabled:opacity-50"
                          >
                            <KeyRound className="h-3.5 w-3.5" />
                          </button>
                        )}
                        {canDelete && (
                          <button
                            type="button"
                            disabled={isSelf || busyKey === `usr-del-${u.id}`}
                            title={isSelf ? 'Cannot delete current session' : 'Delete user'}
                            onClick={() => {
                              runAction(`usr-del-${u.id}`, async () => {
                                await apiFetch(`/operations/settings/users/${u.id}`, {
                                  method: 'DELETE',
                                });
                                onNotify(`Deleted user ${u.full_name} (${u.email}).`);
                                onReload();
                              });
                            }}
                            className="rounded-lg border border-rose-200 bg-white px-2 py-1 text-[11px] font-bold text-rose-700 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        {/* MODAL: CREATE / EDIT ROLE */}
        {roleModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
            <div className="w-full max-w-lg rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
              <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
                <h3 className="font-display text-base font-extrabold text-[#162E6E]">
                  {roleModal.mode === 'CREATE' ? 'Create Custom RBAC Role' : `Edit Role — ${roleModal.name}`}
                </h3>
                <button type="button" aria-label="Close role modal" onClick={() => setRoleModal(null)} className="text-[#4A5878]">
                  <X className="h-4 w-4" />
                </button>
              </div>
              <form onSubmit={saveRoleModal} className="mt-4 space-y-3 text-xs">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Role Name</label>
                  <input
                    required
                    value={roleModal.name}
                    onChange={(e) => setRoleModal({ ...roleModal, name: e.target.value })}
                    placeholder="e.g., Senior Credit Underwriter"
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Scope &amp; Governance Description</label>
                  <input
                    value={roleModal.description}
                    onChange={(e) => setRoleModal({ ...roleModal, description: e.target.value })}
                    placeholder="Describe permissions boundary and approval responsibilities..."
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="mb-2 block font-bold text-[#162E6E]">Action Capabilities</label>
                  <div className="grid grid-cols-3 gap-2 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                    {CAPABILITY_COLS.map((c) => (
                      <label key={c.key} className="inline-flex cursor-pointer items-center gap-2 font-semibold text-[#162E6E]">
                        <input
                          type="checkbox"
                          checked={Boolean(roleModal.caps[c.key])}
                          onChange={(e) =>
                            setRoleModal({
                              ...roleModal,
                              caps: { ...roleModal.caps, [c.key]: e.target.checked },
                            })
                          }
                          className="h-3.5 w-3.5 accent-[#0149C5]"
                        />
                        {c.label}
                      </label>
                    ))}
                  </div>
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setRoleModal(null)}
                    className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]"
                  >
                    Cancel
                  </button>
                  <button type="submit" disabled={busyKey === 'save-role'} className="rc-btn-primary rounded-xl px-4 py-2 font-bold disabled:opacity-50">
                    {roleModal.mode === 'CREATE' ? 'Create Role' : 'Save Role'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* MODAL: ADD SYSTEM USER */}
        {newUserOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
            <div className="w-full max-w-lg rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
              <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
                <h3 className="font-display text-base font-extrabold text-[#162E6E]">Provision Role-Based System User</h3>
                <button type="button" aria-label="Close add user modal" onClick={() => setNewUserOpen(false)} className="text-[#4A5878]">
                  <X className="h-4 w-4" />
                </button>
              </div>
              <form onSubmit={createSystemUser} className="mt-4 space-y-3 text-xs">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Full Name</label>
                    <input
                      required
                      value={newUserForm.fullName}
                      onChange={(e) => setNewUserForm({ ...newUserForm, fullName: e.target.value })}
                      placeholder="e.g., Esther Nyambura"
                      className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Email Address</label>
                    <input
                      required
                      type="email"
                      value={newUserForm.email}
                      onChange={(e) => setNewUserForm({ ...newUserForm, email: e.target.value })}
                      placeholder="name@mkash.co.ke"
                      className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Phone (+254...)</label>
                    <input
                      value={newUserForm.phone}
                      onChange={(e) => setNewUserForm({ ...newUserForm, phone: e.target.value })}
                      className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Portal</label>
                    <select
                      value={newUserForm.portal}
                      onChange={(e) => {setProfileId('');setNewUserForm({ ...newUserForm, portal: e.target.value as typeof newUserForm.portal, smeId: '', role: e.target.value === 'SME' ? 'PAYROLL_PREPARER' : '' });}}
                      className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                    >
                      <option value="ADMIN">ADMIN</option>
                      <option value="SME">Payroll</option>
                    </select>
                    <p className="mt-1 text-[11px] text-[#4A5878]">
                      Borrower, employee and affiliate logins belong to one record each: create them from Registration, the employer's workforce or Affiliates.
                    </p>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Assigned RBAC Role</label>
                    <select
                      required value={newUserForm.role}
                      onChange={(e) => setNewUserForm({ ...newUserForm, role: e.target.value })}
                      className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                    >
                      <option value="" disabled>Select role</option>
                      {(newUserForm.portal === 'SME' ? payrollRoles : newUserForm.portal==='ADMIN'?roles:
                        (newUserForm.portal==='EMPLOYEE'?['EMPLOYEE_BENEFICIARY']:newUserForm.portal==='AFFILIATE'?['AFFILIATE_PARTNER']:
                        ['CLIENT_ADMIN','INDIVIDUAL_BORROWER','FINANCE_MANAGER','OPERATIONS_OFFICER','VIEWER']).map(code=>({code,id:code,name:code.replaceAll('_',' ')}))).map((r) => (
                        <option key={r.id} value={r.code}>
                          {r.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Department</label>
                    <input
                      value={newUserForm.department}
                      onChange={(e) => setNewUserForm({ ...newUserForm, department: e.target.value })}
                      className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                    />
                  </div>
                </div>
                {['EMPLOYEE','CLIENT','AFFILIATE'].includes(newUserForm.portal) && (
                  <label className="block font-bold text-[#162E6E]">Linked profile
                    <select required value={profileId} onChange={e=>setProfileId(e.target.value)} className="mt-1 w-full rounded-xl border px-3 py-2">
                      <option value="">Select the account owner's profile</option>
                      {settingsData.profileChoices?.filter(row=>row.portal===newUserForm.portal).map(row=>
                        <option key={row.id} value={row.id}>{row.name}</option>)}
                    </select>
                  </label>
                )}
                {newUserForm.portal === 'SME' && (
                  <label className="block font-bold text-[#162E6E]">Employer
                    <select required value={newUserForm.smeId} onChange={e => setNewUserForm({ ...newUserForm, smeId: e.target.value })}
                      className="mt-1 w-full rounded-xl border border-[#DCE4F2] px-3 py-2">
                      <option value="">Select employer</option>
                      {overrideTargets.filter(target => target.entityType === 'SME').map(target => (
                        <option key={target.id} value={target.id}>{target.name}</option>
                      ))}
                    </select>
                  </label>
                )}
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Initial Login Password</label>
                  <p className="mb-1 text-[#4A5878]">{PASSWORD_HINT}</p>
                  <input
                    required
                    {...PASSWORD_INPUT}
                    type="password"
                    value={newUserForm.password}
                    onChange={(e) => setNewUserForm({ ...newUserForm, password: e.target.value })}
                    placeholder="Enter secure login password (min 8 characters)"
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setNewUserOpen(false)}
                    className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]"
                  >
                    Cancel
                  </button>
                  <button type="submit" disabled={busyKey === 'create-user'} className="rc-btn-primary rounded-xl px-4 py-2 font-bold disabled:opacity-50">
                    Create User
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* MODAL: RESET USER PASSWORD */}
        {pwModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B3D]/50 p-4 backdrop-blur-xs">
            <div className="w-full max-w-md rounded-2xl border border-[#DCE4F2] bg-white p-6 shadow-2xl">
              <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-3">
                <h3 className="font-display text-base font-extrabold text-[#162E6E]">
                  Reset Password — {pwModal.fullName}
                </h3>
                <button type="button" aria-label="Close reset password modal" onClick={() => setPwModal(null)} className="text-[#4A5878]">
                  <X className="h-4 w-4" />
                </button>
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const cleanPw = pwModal.password;
                  if (cleanPw.trim() !== cleanPw) {
                    onError('Remove the space at the start or end of the password.');
                    return;
                  }
                  const target = pwModal;
                  runAction(`usr-pw-${target.userId}`, async () => {
                    await apiFetch(`/operations/settings/users/${target.userId}`, {
                      method: 'PATCH',
                      body: JSON.stringify({ password: cleanPw }),
                    });
                    setPwModal(null);
                    onNotify(`Password updated for ${target.fullName}.`);
                  });
                }}
                className="mt-4 space-y-3 text-xs"
              >
                <div className="rounded-xl bg-[#F7F9FE] p-3 text-[#4A5878]">
                  Account: <strong className="text-[#162E6E]">{pwModal.email}</strong>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">New Password</label>
                  <p className="mb-1 text-[#4A5878]">{PASSWORD_HINT}</p>
                  <input
                    required
                    {...PASSWORD_INPUT}
                    type="password"
                    value={pwModal.password}
                    onChange={(e) => setPwModal({ ...pwModal, password: e.target.value })}
                    placeholder="Enter new secure password"
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                  />
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setPwModal(null)}
                    className="rounded-xl border border-[#DCE4F2] px-4 py-2 font-semibold text-[#4A5878]"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={busyKey === `usr-pw-${pwModal.userId}`}
                    className="rc-btn-primary rounded-xl px-4 py-2 font-bold disabled:opacity-50"
                  >
                    Update Password
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // 3 & 4. WIDGETS AND PERMISSIONS (settings:widgets, settings:permissions)
  // =========================================================================
  if (sub === 'widgets' || sub === 'permissions') {
    return <AccessControl data={settingsData} currentUser={currentUser} canEdit={canEdit} onReload={onReload} onNotify={onNotify} onError={onError} />;
  }

  // =========================================================================
  // 5. RATES & RULES (settings:rates-rules)
  // =========================================================================
  if (sub === 'rates-rules') {
    const filteredTargets = overrideTargets.filter((t) => {
      if (t.entityType !== 'AFFILIATE') return false;
      const q = overrideSearch.trim().toLowerCase();
      if (!q) return true;
      return `${t.name} ${t.meta} ${t.entityType}`.toLowerCase().includes(q);
    });

    const standardPct = Number(cfgMap.get('SA_PROCESSING_FEE_BPS') ?? 1000) / 100;
    const partnerOverrides = rateOverrides.filter((r) => r.rule_key !== COMPANY_FEE_RULE && r.rule_key !== COMPANY_PF_RULE && !LOAN_RULES.includes(r.rule_key));
    const saveCompanyRate = async (key: string, value: string, reason: string, name: string) => {
      setBusyKey('company-rate');
      try {
        const res = await apiFetch<{ pendingApproval?: boolean; message?: string }>('/operations/settings/rates-rules', {
          method: 'PUT',
          body: JSON.stringify({ updates: [{ key, value }], reason: reason || `${key.startsWith('COMPANY_PF_RATE:')?'Payroll interest':'Salary advance rate'} for ${name}` }),
        });
        onNotify(res?.pendingApproval ? (res.message || 'Sent for approval.') : key.startsWith('COMPANY_PF_RATE:') ? 'Payroll rate updated for new batches.' : value ? `${name} now pays ${Number(value)}% on new salary advances.` : `${name} has no approved fee. New advances are blocked.`);
        onReload();
        return true;
      } catch (e) {
        onError(e instanceof Error ? e.message : 'Unable to save this rate.');
        return false;
      } finally {
        setBusyKey(null);
      }
    };

    const saveLoanRates = async (updates: Array<{ key: string; value: string }>, reason: string, name: string) => {
      setBusyKey('company-rate');
      try {
        const res = await apiFetch<{ pendingApproval?: boolean; message?: string; repriced?: string[] }>('/operations/settings/rates-rules', { method: 'PUT', body: JSON.stringify({ updates, reason: reason || `Loan interest and fees for ${name}` }) });
        onNotify(res.pendingApproval ? (res.message || 'Sent for approval.') : `Loan rates saved for ${name}.${res.repriced?.length ? ` Updated open loan${res.repriced.length > 1 ? 's' : ''} ${res.repriced.join(', ')}.` : ''}`);
        onReload();
        return true;
      } catch (e) { onError(e instanceof Error ? e.message : 'Unable to save these rates.'); return false; } finally { setBusyKey(null); }
    };

    const saveGlobalRatesRules = (e: React.FormEvent) => {
      e.preventDefault();
      runAction('save-rates', async () => {
        const updates = (Object.entries(ratesForm) as Array<[string, string]>).map(([key, value]) => ({
          key,
          value,
        }));
        const res = await apiFetch<{ pendingApproval?: boolean; message?: string }>('/operations/settings/rates-rules', {
          method: 'PUT',
          body: JSON.stringify({ updates, reason: 'Updated Global Rates & Credit Policy Rules' }),
        });
        onNotify(res?.pendingApproval ? (res.message || 'Sent for approval.') : 'Saved Global Rates, Referral Commission Rules & Credit Policy Bounds.');
        onReload();
      });
    };

    const decideRates = (id: string, decision: 'APPROVE' | 'REJECT') => {
      const notes = decision === 'REJECT' ? window.prompt('Reason for rejecting this Rates & Rules change') : '';
      if (decision === 'REJECT' && !notes?.trim()) return;
      if (decision === 'APPROVE' && !window.confirm('Apply this Rates & Rules change now?')) return;
      runAction('decide-rates-' + id, async () => {
        const res = await apiFetch<{ pendingApproval?: boolean; message?: string }>(`/operations/settings/change-requests/${id}/decide`, {
          method: 'POST',
          body: JSON.stringify({ decision, notes: notes || undefined }),
        });
        onNotify(res?.pendingApproval ? (res.message || 'Approval recorded.') : decision === 'APPROVE' ? 'Rates & Rules change applied.' : 'Rates & Rules change rejected.');
        onReload();
      });
    };

    const saveOverride = (e: React.FormEvent) => {
      e.preventDefault();
      if (!selectedOverrideTarget) return;
      runAction('save-override', async () => {
        await apiFetch('/operations/settings/rate-overrides', {
          method: 'POST',
          body: JSON.stringify({
            entityType: selectedOverrideTarget.entityType,
            entityId: selectedOverrideTarget.id,
            entityName: selectedOverrideTarget.name,
            ruleKey: overrideRuleKey,
            overrideValue,
            notes: overrideNotes,
          }),
        });
        onNotify(`Saved custom rate override for ${selectedOverrideTarget.name}.`);
        setSelectedOverrideTarget(null);
        setOverrideNotes('');
        onReload();
      });
    };

    const removeOverride = (id: string, entityName: string) => {
      runAction(`del-ovr-${id}`, async () => {
        await apiFetch(`/operations/settings/rate-overrides/${id}`, { method: 'DELETE' });
        onNotify(`Removed custom rate override for ${entityName}.`);
        onReload();
      });
    };

    return (
      <div className="space-y-5">
        <div className="rounded-2xl bg-gradient-to-r from-[#162E6E] via-[#0B35A9] to-[#126430] p-5 text-white shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#7BE495]">
                <Sliders className="h-3.5 w-3.5" /> Settings &rsaquo; Rates &amp; Rules
              </div>
              <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                Rates, Commissions &amp; Credit Governance Rules
              </h1>
              <p className="mt-0.5 text-xs text-white/85">
                Configure Year-1 Affiliate commission structures (0.25%–1.00%), Salary Advance window controls, product monthly pricing, and per-entity overrides.
              </p>
            </div>
            <button
              type="button"
              onClick={onReload}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
            >
              <RefreshCw className="h-3.5 w-3.5" /> Refresh
            </button>
          </div>
        </div>
        {rateChangeRequests.length > 0 && (
          <section className="rounded-2xl border border-amber-200 bg-amber-50 p-4 shadow-sm" aria-label="Rates and Rules changes awaiting approval">
            <h2 className="text-sm font-bold text-[#162E6E]">Rates &amp; Rules changes awaiting approval</h2>
            <p className="mt-0.5 text-xs text-slate-600">Nothing changes until an approver applies the change.</p>
            <div className="mt-3 space-y-3">
              {rateChangeRequests.map((r) => {
                let rows: Array<{ key: string; label: string; from: string | null; to: string }> = [];
                try { rows = JSON.parse(r.summary_json); } catch { rows = []; }
                const mine = r.requested_by === currentUser?.userId && !ratesSelfOk;
                return (
                  <div key={r.id} className="rounded-xl border border-amber-200 bg-white p-3">
                    <div className="text-xs text-slate-500">Requested by <span className="font-semibold text-slate-700">{r.requested_by_name}</span> · {String(r.requested_at).slice(0, 16).replace('T', ' ')}{r.reason ? ` · ${r.reason}` : ''}</div>
                    <ul className="mt-2 space-y-1 text-sm">
                      {rows.map((c) => (
                        <li key={c.key}><span className="font-semibold text-slate-700">{c.label}:</span> {c.from ?? '—'} → <span className="font-semibold text-[#0B35A9]">{c.to}</span></li>
                      ))}
                    </ul>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {mine ? (
                        <span className="text-xs font-semibold text-amber-700">Waiting for another approver</span>
                      ) : canApproveRates ? (
                        <>
                          <button type="button" disabled={busyKey === 'decide-rates-' + r.id} onClick={() => decideRates(r.id, 'APPROVE')} className="rounded-lg bg-[#162E6E] px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">Approve</button>
                          <button type="button" disabled={busyKey === 'decide-rates-' + r.id} onClick={() => decideRates(r.id, 'REJECT')} className="rounded-lg border border-rose-300 px-3 py-1.5 text-xs font-bold text-rose-700 disabled:opacity-50">Reject</button>
                        </>
                      ) : (
                        <span className="text-xs text-slate-500">Waiting for an approver</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        <CompanyLoanRates data={settingsData} canEdit={canEdit} busy={busyKey === 'company-rate'} save={saveLoanRates} />
        <CompanyRates data={settingsData} standardPct={standardPct} canEdit={canEdit} busy={busyKey === 'company-rate'} save={saveCompanyRate} />
        <CompanyRates payroll data={settingsData} standardPct={Number((settingsData as any).payrollRateBps ?? 350)/100} canEdit={canEdit} busy={busyKey === 'company-rate'} save={saveCompanyRate} />

        <div className="grid gap-5 lg:grid-cols-12">
          {/* Left 7 Cols: Global Referral & Product Rules */}
          <form onSubmit={saveGlobalRatesRules} className="lg:col-span-7 space-y-5 text-xs">
            {/* Referral Commission Card */}
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-4 shadow-xs">
              <div className="flex items-center justify-between border-b border-[#DCE4F2] pb-2.5">
                <div className="flex items-center gap-2">
                  <Award className="h-4 w-4 text-[#0149C5]" />
                  <h2 className="text-sm font-extrabold text-[#162E6E]">Affiliate Referral Program Settings</h2>
                </div>
                <Badge tone="teal">Year-1 Only · PF &amp; SA</Badge>
              </div>

              <div className="rounded-xl border border-[#F59E0B]/40 bg-[#FFFBF2] p-3 text-[11px] text-[#162E6E]">
                Year-1 affiliate commissions (<strong>0.25% – 1.00%</strong>) apply strictly to{' '}
                <strong>Payroll Overdraft</strong> and <strong>Salary Advances</strong>. Working Capital &amp; Digital Infrastructure carry <strong>0.00%</strong> affiliate accrual.
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                  <label className="block text-[10px] font-bold uppercase text-[#4A5878]">Default Year-1 Rate (%)</label>
                  <input
                    type="number"
                    step="0.05"
                    min="0.25"
                    max="1.00"
                    value={ratesForm.AFF_YEAR1_DEFAULT_PCT}
                    onChange={(e) => setRatesForm({ ...ratesForm, AFF_YEAR1_DEFAULT_PCT: e.target.value })}
                    className="mt-1.5 w-full rounded-lg border border-[#DCE4F2] bg-white px-2.5 py-1.5 font-mono-num font-bold text-[#162E6E]"
                  />
                </div>
                <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                  <label className="block text-[10px] font-bold uppercase text-[#4A5878]">Min Floor (bps · 25 = 0.25%)</label>
                  <input
                    type="number"
                    min="25"
                    max="100"
                    value={ratesForm.AFF_YEAR1_MIN_BPS}
                    onChange={(e) => setRatesForm({ ...ratesForm, AFF_YEAR1_MIN_BPS: e.target.value })}
                    className="mt-1.5 w-full rounded-lg border border-[#DCE4F2] bg-white px-2.5 py-1.5 font-mono-num font-bold text-[#162E6E]"
                  />
                </div>
                <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                  <label className="block text-[10px] font-bold uppercase text-[#4A5878]">Max Ceiling (bps · 100 = 1.00%)</label>
                  <input
                    type="number"
                    min="25"
                    max="100"
                    value={ratesForm.AFF_YEAR1_MAX_BPS}
                    onChange={(e) => setRatesForm({ ...ratesForm, AFF_YEAR1_MAX_BPS: e.target.value })}
                    className="mt-1.5 w-full rounded-lg border border-[#DCE4F2] bg-white px-2.5 py-1.5 font-mono-num font-bold text-[#162E6E]"
                  />
                </div>
              </div>
            </div>

            {/* Product Pricing & SA Window Policy */}
            <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#DCE4F2] pb-2.5">
                <h2 className="text-sm font-extrabold text-[#162E6E]">Credit Policy, Window &amp; Product Pricing Rules</h2>
                <div className="flex items-center gap-1">
                  <span className="mr-1 text-[10px] font-bold uppercase text-[#4A5878]">SA Clock Mode:</span>
                  {['LIVE', '16', '10'].map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      onClick={() => setRatesForm({ ...ratesForm, SA_SIMULATED_DAY_OF_MONTH: opt })}
                      className={`rounded-lg px-2.5 py-1 text-[10px] font-bold ${
                        ratesForm.SA_SIMULATED_DAY_OF_MONTH === opt
                          ? 'bg-[#162E6E] text-white'
                          : 'border border-[#DCE4F2] text-[#162E6E]'
                      }`}
                    >
                      {opt === 'LIVE' ? 'Live Clock' : `Day ${opt}`}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">SA Window Start Day</label>
                  <input
                    type="number"
                    value={ratesForm.SA_WINDOW_START_DAY}
                    onChange={(e) => setRatesForm({ ...ratesForm, SA_WINDOW_START_DAY: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">SA Window End Day</label>
                  <input
                    type="number"
                    value={ratesForm.SA_WINDOW_END_DAY}
                    onChange={(e) => setRatesForm({ ...ratesForm, SA_WINDOW_END_DAY: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Product reference rate (%) · company approval required</label>
                  <input
                    type="number"
                    min="0"
                    max="50"
                    step="0.01"
                    required
                    value={ratesForm.SA_PROCESSING_FEE_BPS === '' ? '' : Number(ratesForm.SA_PROCESSING_FEE_BPS) / 100}
                    onChange={(e) => setRatesForm({ ...ratesForm, SA_PROCESSING_FEE_BPS: e.target.value === '' ? '' : String(Math.round(Number(e.target.value) * 100)) })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                  />
                </div>
                <div className="col-span-full"><SalaryBands expanded/></div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">PF Max Calendar Days</label>
                  <input
                    type="number"
                    value={ratesForm.PF_MAX_CALENDAR_DAYS}
                    onChange={(e) => setRatesForm({ ...ratesForm, PF_MAX_CALENDAR_DAYS: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">PF Before-25th Rule Day</label>
                  <input
                    type="number"
                    value={ratesForm.PF_BEFORE_25TH_DAY}
                    onChange={(e) => setRatesForm({ ...ratesForm, PF_BEFORE_25TH_DAY: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Payroll Financing Monthly (%)</label>
                  <input
                    value={ratesForm.PF_MONTHLY_RATE_PCT}
                    onChange={(e) => setRatesForm({ ...ratesForm, PF_MONTHLY_RATE_PCT: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Working Capital Monthly (%)</label>
                  <input
                    value={ratesForm.WC_MONTHLY_RATE_PCT}
                    onChange={(e) => setRatesForm({ ...ratesForm, WC_MONTHLY_RATE_PCT: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Digital Infra Monthly (%)</label>
                  <input
                    value={ratesForm.DI_MONTHLY_RATE_PCT}
                    onChange={(e) => setRatesForm({ ...ratesForm, DI_MONTHLY_RATE_PCT: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">PF Facility Access Fee (%)</label>
                  <input
                    value={ratesForm.PF_ACCESS_FEE_PCT}
                    onChange={(e) => setRatesForm({ ...ratesForm, PF_ACCESS_FEE_PCT: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">ISP Max ARR Coverage (%)</label>
                  <input
                    type="number"
                    value={ratesForm.WC_ISP_ARR_MAX_PCT}
                    onChange={(e) => setRatesForm({ ...ratesForm, WC_ISP_ARR_MAX_PCT: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">CBK Pre-CRB Notice (Days)</label>
                  <input
                    type="number"
                    value={ratesForm.CBK_CRB_NOTICE_DAYS}
                    onChange={(e) => setRatesForm({ ...ratesForm, CBK_CRB_NOTICE_DAYS: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                  />
                </div>
              </div>

              <div className="flex justify-end border-t border-[#DCE4F2] pt-3">
                <button
                  type="submit"
                  disabled={!canEdit || busyKey === 'save-rates'}
                  className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-5 py-2.5 font-bold disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" /> Save Global Rates &amp; Rules
                </button>
              </div>
            </div>
          </form>

          {/* Right 5 Cols: Partner & Obligor Custom Overrides */}
          <div className="lg:col-span-5 rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-4 shadow-xs text-xs">
            <h2 className="border-b border-[#DCE4F2] pb-2.5 text-sm font-extrabold text-[#162E6E]">
              Affiliate rates
            </h2>

            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#4A5878]" />
              <input
                value={overrideSearch}
                onChange={(e) => setOverrideSearch(e.target.value)}
                placeholder="Search affiliate partner..."
                className="w-full rounded-xl border border-[#DCE4F2] py-2 pl-8 pr-3 text-xs focus:border-[#0149C5] focus:outline-none"
              />
            </div>

            {/* Matching Targets List */}
            <div className="max-h-40 space-y-1.5 overflow-y-auto pr-1">
              {filteredTargets.map((t) => {
                const isSel = selectedOverrideTarget?.id === t.id && selectedOverrideTarget?.entityType === t.entityType;
                return (
                  <button
                    key={`${t.entityType}-${t.id}`}
                    type="button"
                    onClick={() => {
                      setSelectedOverrideTarget(t);
                      setOverrideRuleKey('AFF_YEAR1_RATE_PCT');
                      setOverrideValue('0.75');
                    }}
                    className={`flex w-full items-center justify-between rounded-xl border px-3 py-2 text-left transition ${
                      isSel
                        ? 'border-[#0149C5] bg-[#F1F6FF]'
                        : 'border-[#DCE4F2] bg-[#F7F9FE] hover:border-[#0149C5]/50'
                    }`}
                  >
                    <div>
                      <div className="font-bold text-[#0F1B3D]">{t.name}</div>
                      <div className="text-[10px] text-[#4A5878]">{t.meta}</div>
                    </div>
                    <Badge tone={t.entityType === 'AFFILIATE' ? 'orange' : 'purple'}>{t.entityType}</Badge>
                  </button>
                );
              })}
            </div>

            {/* Selected Target Override Editor */}
            {selectedOverrideTarget && (
              <form onSubmit={saveOverride} className="rounded-xl border border-[#0149C5]/30 bg-[#F1F6FF] p-3.5 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="font-extrabold text-[#162E6E]">Override: {selectedOverrideTarget.name}</span>
                  <button type="button" aria-label="Close override editor" onClick={() => setSelectedOverrideTarget(null)} className="text-[#4A5878]">
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="mb-1 block text-[10px] font-bold uppercase text-[#4A5878]">Rule</label>
                    <select
                      value={overrideRuleKey}
                      onChange={(e) => setOverrideRuleKey(e.target.value)}
                      className="w-full rounded-lg border border-[#DCE4F2] bg-white px-2.5 py-1.5"
                    >
                      <option value="AFF_YEAR1_RATE_PCT">Year-1 Rate % (0.25–1.00)</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-[10px] font-bold uppercase text-[#4A5878]">Override Value (%)</label>
                    <input
                      required
                      value={overrideValue}
                      onChange={(e) => setOverrideValue(e.target.value)}
                      className="w-full rounded-lg border border-[#DCE4F2] bg-white px-2.5 py-1.5 font-mono-num font-bold"
                    />
                  </div>
                </div>
                <input
                  value={overrideNotes}
                  onChange={(e) => setOverrideNotes(e.target.value)}
                  placeholder="Approval rationale / Committee reference..."
                  className="w-full rounded-lg border border-[#DCE4F2] bg-white px-2.5 py-1.5"
                />
                <button
                  type="submit"
                  disabled={!canAdd || busyKey === 'save-override'}
                  className="rc-btn-primary w-full rounded-xl py-2 font-bold disabled:opacity-50"
                >
                  Apply Custom Override
                </button>
              </form>
            )}

            {/* Active Overrides Register */}
            <div className="border-t border-[#DCE4F2] pt-3 space-y-2">
              <div className="font-bold text-[#162E6E]">Active Custom Overrides ({partnerOverrides.length})</div>
              {partnerOverrides.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[#DCE4F2] p-4 text-center text-[11px] text-[#4A5878]">
                  No user or partner overrides configured. Global default rates apply system-wide.
                </div>
              ) : (
                <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                  {partnerOverrides.map((ovr) => (
                    <div key={ovr.id} className="flex items-start justify-between gap-2 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                      <div>
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold text-[#0F1B3D]">{ovr.entity_name}</span>
                          <Badge tone={ovr.entity_type === 'AFFILIATE' ? 'orange' : 'purple'}>{ovr.entity_type}</Badge>
                        </div>
                        <div className="mt-0.5 font-mono-num text-[11px] text-[#162E6E]">
                          {ovr.rule_key}: <strong>{ovr.override_value}%</strong>
                        </div>
                        {ovr.notes && <div className="mt-0.5 text-[10px] text-[#4A5878]">{ovr.notes}</div>}
                      </div>
                      {canDelete && (
                        <button
                          type="button"
                          disabled={busyKey === `del-ovr-${ovr.id}`}
                          onClick={() => removeOverride(ovr.id, ovr.entity_name)}
                          className="rounded-lg border border-rose-200 bg-white px-2 py-1 text-[10px] font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // 6. CONSTANTS (settings:constants)
  // =========================================================================
  if (sub === 'constants') {
    const saveConstants = (e: React.FormEvent) => {
      e.preventDefault();
      runAction('save-constants', async () => {
        await apiFetch('/operations/settings/constants', {
          method: 'PUT',
          body: JSON.stringify(constForm),
        });
        onNotify('Software Constants & Integration Gateway configuration saved.');
        onReload();
      });
    };

    return (
      <div className="space-y-5">
        <div className="rounded-2xl bg-gradient-to-r from-[#162E6E] via-[#1E3F96] to-[#126430] p-5 text-white shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#7BE495]">
                <KeyRound className="h-3.5 w-3.5" /> Settings &rsaquo; Constants
              </div>
              <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                Software Constants &amp; Integration Credentials
              </h1>
              <p className="mt-0.5 text-xs text-white/80">
                Manage platform environment keys, SMTP dispatchers, Daraja M-Pesa Paybill {constForm.mpesaShortcode}, and USSD {constForm.ussdShortcode} parameters.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowSecrets((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
              >
                {showSecrets ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                {showSecrets ? 'Mask Keys' : 'Reveal Input'}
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

        <form onSubmit={saveConstants} className="overflow-hidden rounded-2xl border border-[#DCE4F2] bg-white shadow-xs">
          <div className="border-b border-[#DCE4F2] bg-[#F1F6FF] px-6 py-3.5">
            <h2 className="text-sm font-extrabold text-[#162E6E]">Software Constants</h2>
          </div>

          <div className="p-6 space-y-4 text-xs">
            <div className="grid gap-4 sm:grid-cols-3">
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Software</label>
                <input
                  value={constForm.softwareName}
                  onChange={(e) => setConstForm({ ...constForm, softwareName: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Platform</label>
                <input
                  value={constForm.platformVersion}
                  onChange={(e) => setConstForm({ ...constForm, platformVersion: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Support Tel</label>
                <input
                  value={constForm.supportTel}
                  onChange={(e) => setConstForm({ ...constForm, supportTel: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                />
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Sender Email</label>
                <input
                  value={constForm.senderEmail}
                  onChange={(e) => setConstForm({ ...constForm, senderEmail: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Reply Email</label>
                <input
                  value={constForm.replyEmail}
                  onChange={(e) => setConstForm({ ...constForm, replyEmail: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Email Password</label>
                <input
                  type={showSecrets ? 'text' : 'password'}
                  value={constForm.emailPassword}
                  onChange={(e) => setConstForm({ ...constForm, emailPassword: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Seer AI Bot Key</label>
              <input
                type={showSecrets ? 'text' : 'password'}
                value={constForm.botKey}
                onChange={(e) => setConstForm({ ...constForm, botKey: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
              />
            </div>

            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Firebase Push Key</label>
              <input
                type={showSecrets ? 'text' : 'password'}
                value={constForm.firebaseKey}
                onChange={(e) => setConstForm({ ...constForm, firebaseKey: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
              />
            </div>

            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Company Website</label>
              <input
                value={constForm.companyWebsite}
                onChange={(e) => setConstForm({ ...constForm, companyWebsite: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
              />
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Currency Symbol</label>
                <input
                  value={constForm.currencySymbol}
                  onChange={(e) => setConstForm({ ...constForm, currencySymbol: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num font-bold"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">M-Pesa Paybill Shortcode</label>
                <input
                  value={constForm.mpesaShortcode}
                  onChange={(e) => setConstForm({ ...constForm, mpesaShortcode: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num font-bold"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">USSD Gateway Shortcode</label>
                <input
                  value={constForm.ussdShortcode}
                  onChange={(e) => setConstForm({ ...constForm, ussdShortcode: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num font-bold"
                />
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Daraja Consumer Key</label>
                <input
                  type={showSecrets ? 'text' : 'password'}
                  value={constForm.darajaConsumerKey}
                  onChange={(e) => setConstForm({ ...constForm, darajaConsumerKey: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Daraja Secret Key</label>
                <input
                  type={showSecrets ? 'text' : 'password'}
                  value={constForm.darajaSecretKey}
                  onChange={(e) => setConstForm({ ...constForm, darajaSecretKey: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono-num"
                />
              </div>
            </div>

            <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 space-y-3">
              <div className="font-bold text-[#162E6E]">Safaricom M-Pesa Daraja 2.0 / 3.0 Gateway Parameters</div>
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Daraja Environment</label>
                  <select
                    value={constForm.darajaEnv}
                    onChange={(e) => setConstForm({ ...constForm, darajaEnv: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-mono-num font-bold"
                  >
                    <option value="sandbox">sandbox (sandbox.safaricom.co.ke)</option>
                    <option value="production">production (api.safaricom.co.ke)</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">B2C Shortcode</label>
                  <input
                    value={constForm.darajaB2cShortcode}
                    onChange={(e) => setConstForm({ ...constForm, darajaB2cShortcode: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-mono-num font-bold"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Pull API Nominated MSISDN</label>
                  <input
                    value={constForm.darajaPullNominatedNumber}
                    onChange={(e) => setConstForm({ ...constForm, darajaPullNominatedNumber: e.target.value })}
                    placeholder="2547XXXXXXXX"
                    className="w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-mono-num"
                  />
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Lipa Na M-Pesa Passkey</label>
                  <input
                    type={showSecrets ? 'text' : 'password'}
                    value={constForm.darajaPasskey}
                    onChange={(e) => setConstForm({ ...constForm, darajaPasskey: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-mono-num"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">API Initiator Username</label>
                  <input
                    value={constForm.darajaInitiatorName}
                    onChange={(e) => setConstForm({ ...constForm, darajaInitiatorName: e.target.value })}
                    placeholder="e.g., mkashapi"
                    className="w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-mono-num"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">RSA SecurityCredential</label>
                  <input
                    type={showSecrets ? 'text' : 'password'}
                    value={constForm.darajaSecurityCredential}
                    onChange={(e) => setConstForm({ ...constForm, darajaSecurityCredential: e.target.value })}
                    placeholder="Base64 encrypted credential"
                    className="w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-mono-num"
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Public HTTPS Daraja Callback Base URL</label>
                <input
                  value={constForm.darajaCallbackBaseUrl}
                  onChange={(e) => setConstForm({ ...constForm, darajaCallbackBaseUrl: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-mono-num"
                />
                <div className="mt-1.5 font-mono-num text-[10px] text-[#4A5878]">
                  Webhooks: {constForm.darajaCallbackBaseUrl}/stk/callback · /c2b/confirmation · /c2b/validation · /b2c/result · /b2c/timeout · /tx-status/result · /pull/callback
                </div>
              </div>
            </div>

            <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4 space-y-3">
              <div className="font-bold text-[#162E6E]">Tilil Tech Bulk SMS Gateway (https://portal.tililtech.com/)</div>
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Sender ID / Shortcode</label>
                  <input
                    value={constForm.tililShortcode}
                    onChange={(e) => setConstForm({ ...constForm, tililShortcode: e.target.value })}
                    placeholder="MKASH"
                    className="w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-mono-num font-bold"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Service ID</label>
                  <input
                    value={constForm.tililServiceId}
                    onChange={(e) => setConstForm({ ...constForm, tililServiceId: e.target.value })}
                    placeholder="0"
                    className="w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-mono-num"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#162E6E]">Tilil Bulk SMS API Key</label>
                  <input
                    type={showSecrets ? 'text' : 'password'}
                    value={constForm.tililApiKey}
                    onChange={(e) => setConstForm({ ...constForm, tililApiKey: e.target.value })}
                    placeholder="Paste Tilil API key"
                    className="w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-mono-num"
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Tilil Send SMS API URL</label>
                <input
                  value={constForm.tililApiUrl}
                  onChange={(e) => setConstForm({ ...constForm, tililApiUrl: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-mono-num"
                />
              </div>
            </div>

            <div className="flex justify-end border-t border-[#DCE4F2] pt-4">
              <button
                type="submit"
                disabled={!canEdit || busyKey === 'save-constants'}
                className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-5 py-2.5 font-bold disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" /> Save Constants
              </button>
            </div>
          </div>
        </form>

        {/* Active Gateway Health Cards (derived from live Constants config) */}
        <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-xs">
          <h2 className="mb-3 text-sm font-extrabold text-[#162E6E]">Configured Integration Endpoints &amp; Channel Status</h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 text-xs">
            {[
              {
                name: `Safaricom M-Pesa Paybill (${constForm.mpesaShortcode || 'Not Set'})`,
                mode: 'Idempotent Daraja Webhook',
                configured: Boolean(constForm.mpesaShortcode && constForm.darajaConsumerKey),
              },
              {
                name: 'KCB / NCBA EFT & RTGS Rails',
                mode: profileForm.settlementBank || 'Settlement bank proof rails',
                configured: Boolean(profileForm.settlementBank),
              },
              {
                name: `USSD Gateway (${constForm.ussdShortcode || 'Not Set'})`,
                mode: 'Portal simulator · carrier API pending',
                configured: false,
              },
              {
                name: 'IPRS / KRA PIN / BRS CR12',
                mode: 'Verified Registry Adapter',
                configured: Boolean(profileForm.kraPin && profileForm.cbkLicense),
              },
              {
                name: 'Seer AI Portfolio Assistant',
                mode: 'Permission-Filtered Query Engine',
                configured: Boolean(constForm.botKey),
              },
              {
                name: 'SMS / WhatsApp / Email Dispatcher',
                mode: constForm.senderEmail || 'No sender configured',
                configured: Boolean(constForm.senderEmail),
              },
            ].map((ch) => (
              <div key={ch.name} className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-[#162E6E]">{ch.name}</span>
                  <Badge tone={ch.configured ? 'teal' : 'gold'}>{ch.configured ? 'CONFIGURED' : 'UNSET'}</Badge>
                </div>
                <div className="mt-1 text-[11px] text-[#4A5878]">{ch.mode}</div>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // 7. AUDIT TRAIL & LOGIN ACTIVITY (settings:audit-trail)
  // =========================================================================
  const portalSummary = settingsData.analytics?.portalSummary || {
    smeLogins: 0,
    employeeClientLogins: 0,
    affiliateLogins: 0,
    adminLogins: 0,
    failedAttempts: 0,
  };
  const hourlyData = settingsData.analytics?.hourly || Array.from({ length: 24 }, (_, h) => ({ hour: h, label: `${h}:00`, count: 0 }));
  const maxHourCount = Math.max(1, ...hourlyData.map((h) => h.count));
  const dist = settingsData.analytics?.actionDistribution || { auth: 1, credit: 0, finance: 0, governance: 0 };
  const totalDist = Math.max(1, dist.auth + dist.credit + dist.finance + dist.governance);

  const displayedRows = combinedRows.slice(0, auditPageSize);

  const securityCount =
    loginActivity.filter((l) => l.status !== 'SUCCESS').length +
    auditEvents.filter(
      (ev) =>
        ev.action.includes('FAIL') ||
        ev.action.includes('REJECT') ||
        ev.action.includes('BLOCK') ||
        ev.action.includes('ACCESS_DENIED') ||
        ev.action.includes('ROLE') ||
        ev.action.includes('PERMISSION') ||
        ev.action.includes('CONSTANTS') ||
        ev.action.includes('OVERRIDE')
    ).length;

  // Compute SVG donut arc dasharrays
  const rDonut = 42;
  const circ = 2 * Math.PI * rDonut;
  const segments = [
    { label: 'Auth', val: dist.auth, color: '#162E6E' },
    { label: 'Credit & Facilities', val: dist.credit, color: '#0149C5' },
    { label: 'Finance & Payments', val: dist.finance, color: '#0B8BE8' },
    { label: 'Governance', val: dist.governance, color: '#1F9D45' },
  ];
  let accumOffset = 0;

  return (
    <div className="space-y-5">
      {/* Audit Trail Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-widest text-[#0149C5]">
            <Activity className="h-3.5 w-3.5" /> Settings &rsaquo; Audit Trail
          </div>
          <h1 className="mt-0.5 font-display text-xl font-extrabold text-[#0F1B3D]">
            User Access, Login Activity &amp; Audit Trail
          </h1>
          <p className="text-xs text-[#4A5878]">
            Complete authentication and governance trail covering SMEs, Employees, Clients, Affiliates, and Administrators.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {auditTab !== 'TRAINING' && <button
            type="button"
            onClick={() =>
              downloadCsv(
                'ritch-capital-audit-trail.csv',
                ['Timestamp (EAT)', 'User', 'Email/Portal', 'Role', 'Action', 'Details', 'Device', 'IP/Ref', 'Status'],
                combinedRows.map((r) => [r.timestamp, r.name, r.email, r.role, r.action, r.details, r.device, r.ip, r.status])
              )
            }
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-semibold text-[#162E6E] hover:border-[#0149C5]"
          >
            <Download className="h-3.5 w-3.5" /> Export CSV
          </button>}
          <button
            type="button"
            onClick={() => { onReload(); setTraceRefresh(n => n + 1); }}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-semibold text-[#162E6E] hover:border-[#0149C5]"
          >
            <RefreshCw className="h-3.5 w-3.5" /> Refresh
          </button>
          <span className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 font-bold text-emerald-700">
            <ShieldCheck className="h-3.5 w-3.5" /> System Status: Active
          </span>
        </div>
      </div>

      {superAdmin && <SessionPanel />}
      {/* 4 Portal Login KPI Cards */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {[
          { label: 'SME & EMPLOYER LOGINS', count: portalSummary.smeLogins, sub: 'Payroll Preparers, Approvers & Owners', icon: Building2, iconBg: 'bg-[#F1F6FF] text-[#0149C5]', filter: 'SME' },
          { label: 'EMPLOYEE & CLIENT LOGINS', count: portalSummary.employeeClientLogins, sub: 'Salary Advance & Client Portal Users', icon: Users, iconBg: 'bg-[#FFF7ED] text-[#B54708]', filter: 'EMP_CLIENT' },
          { label: 'AFFILIATES & PARTNERS', count: portalSummary.affiliateLogins, sub: 'Year-1 Referral Partners', icon: Award, iconBg: 'bg-[#FEF3F2] text-[#B42318]', filter: 'AFFILIATE' },
          { label: 'ADMINISTRATORS & STAFF', count: portalSummary.adminLogins, sub: `${loginActivity.length} total logins recorded`, icon: Settings, iconBg: 'bg-[#F3FDF4] text-[#17803A]', filter: 'ADMIN' },
        ].map((card) => {
          const Icon = card.icon;
          const active = auditRoleFilter === card.filter;
          return (
            <button
              key={card.label}
              type="button"
              onClick={() => setAuditRoleFilter((prev) => (prev === card.filter ? 'ALL' : card.filter))}
              className={`flex items-center justify-between rounded-2xl border p-4 text-left transition shadow-xs ${
                active ? 'border-[#0149C5] bg-[#F1F6FF]' : 'border-[#DCE4F2] bg-white hover:border-[#0149C5]/50'
              }`}
            >
              <div>
                <div className="text-[10px] font-bold uppercase tracking-wider text-[#4A5878]">{card.label}</div>
                <div className="mt-1 font-mono-num text-2xl font-extrabold text-[#0F1B3D]">{card.count}</div>
                <div className="mt-1 text-[11px] text-[#4A5878]">{card.sub}</div>
              </div>
              <div className={`flex h-11 w-11 items-center justify-center rounded-xl ${card.iconBg}`}>
                <Icon className="h-5 w-5" />
              </div>
            </button>
          );
        })}
      </div>

      {/* 2 Visual Analytics Cards: Activity by Hour (24h) + Action Distribution */}
      <div className="grid gap-5 lg:grid-cols-12">
        <div className="lg:col-span-7 rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-xs">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-extrabold text-[#0F1B3D]">Activity by Hour (24h EAT)</h2>
            <span className="text-[11px] text-[#4A5878]">Logins &amp; Governance Events</span>
          </div>
          <div className="flex h-44 items-end gap-1 border-b border-[#DCE4F2] pb-2 pt-4">
            {hourlyData.map((h) => {
              const pct = Math.max(8, Math.round((h.count / maxHourCount) * 100));
              return (
                <div key={h.hour} className="group flex h-full flex-1 flex-col items-center gap-1" title={`${h.label} EAT — ${h.count} event(s)`}>
                  <div className="flex h-full w-full flex-1 items-end justify-center">
                    <div
                      className={`w-full max-w-[16px] rounded-t-md transition-all ${
                        h.count > 0 ? 'bg-gradient-to-t from-[#162E6E] to-[#0149C5] group-hover:from-[#126430] group-hover:to-[#126430]' : 'bg-[#E9EEF9]'
                      }`}
                      style={{ height: `${h.count > 0 ? pct : 6}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
          <div className="mt-1.5 flex justify-between font-mono-num text-[9px] text-[#4A5878]">
            <span>0:00</span>
            <span>4:00</span>
            <span>8:00</span>
            <span>12:00</span>
            <span>16:00</span>
            <span>20:00</span>
            <span>23:00</span>
          </div>
        </div>

        <div className="lg:col-span-5 rounded-2xl border border-[#DCE4F2] bg-white p-5 shadow-xs">
          <h2 className="mb-3 text-sm font-extrabold text-[#0F1B3D]">Action Distribution</h2>
          <div className="flex flex-wrap items-center justify-center gap-6 py-2">
            <svg viewBox="0 0 120 120" className="h-36 w-36 -rotate-90">
              <circle cx="60" cy="60" r={rDonut} fill="transparent" stroke="#E9EEF9" strokeWidth="18" />
              {segments.map((seg) => {
                const segLen = (seg.val / totalDist) * circ;
                const dashArray = `${segLen} ${circ - segLen}`;
                const offset = -accumOffset;
                accumOffset += segLen;
                if (seg.val <= 0) return null;
                return (
                  <circle
                    key={seg.label}
                    cx="60"
                    cy="60"
                    r={rDonut}
                    fill="transparent"
                    stroke={seg.color}
                    strokeWidth="18"
                    strokeDasharray={dashArray}
                    strokeDashoffset={offset}
                  />
                );
              })}
            </svg>
            <div className="space-y-2 text-xs">
              {segments.map((seg) => (
                <div key={seg.label} className="flex items-center justify-between gap-4">
                  <span className="inline-flex items-center gap-2 font-medium text-[#4A5878]">
                    <span className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: seg.color }} />
                    {seg.label}
                  </span>
                  <span className="font-mono-num font-bold text-[#0F1B3D]">{seg.val}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* 3-Tab Filterable Log Table */}
      <div className="overflow-hidden rounded-2xl border border-[#DCE4F2] bg-white shadow-xs text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#DCE4F2] px-5 pt-3">
          <div className="flex flex-wrap gap-1">
            {[
              { key: 'LOGINS' as const, label: 'User Logins', count: loginActivity.length, icon: KeyRound },
              { key: 'ALL' as const, label: 'All Activity', count: loginActivity.length + auditEvents.length, icon: Activity },
              { key: 'SECURITY' as const, label: 'Security & Errors', count: securityCount, icon: ShieldAlert },
            ].map((t) => {
              const Icon = t.icon;
              const active = auditTab === t.key;
              return (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => setAuditTab(t.key)}
                  className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 font-bold transition ${
                    active ? 'border-[#B42318] text-[#B42318]' : 'border-transparent text-[#4A5878] hover:text-[#162E6E]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{t.label}</span>
                  <span className="rounded-full bg-[#F1F6FF] px-2 py-0.5 font-mono-num text-[10px] font-bold text-[#162E6E] border border-[#DCE4F2]">
                    {t.count}
                  </span>
                </button>
              );
            })}
            <button type="button" aria-pressed={auditTab === 'TRAINING'} onClick={() => { setSelectedTrace(null); setAuditTab('TRAINING'); }}
              className={`px-4 py-2.5 font-bold border-b-2 ${auditTab === 'TRAINING' ? 'border-[#B42318] text-[#B42318]' : 'border-transparent text-[#4A5878]'}`}>Training traces</button>
          </div>
        </div>

        {auditTab === 'TRAINING' ? <TrainingTraces key={traceRefresh} selected={selectedTrace} onSelect={setSelectedTrace} /> : <>
        {/* Role Filter Pills + Search */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#DCE4F2] bg-[#F7F9FE] px-5 py-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[10px] font-bold uppercase text-[#4A5878]">Filter Role:</span>
            {[
              { key: 'ALL', label: 'All Roles' },
              { key: 'SME', label: `SME Employers (${portalSummary.smeLogins})` },
              { key: 'EMP_CLIENT', label: `Employees & Clients (${portalSummary.employeeClientLogins})` },
              { key: 'AFFILIATE', label: `Affiliates (${portalSummary.affiliateLogins})` },
              { key: 'ADMIN', label: `Admin & Staff (${portalSummary.adminLogins})` },
            ].map((pill) => (
              <button
                key={pill.key}
                type="button"
                onClick={() => setAuditRoleFilter(pill.key)}
                className={`rounded-full px-3 py-1 text-[11px] font-semibold transition ${
                  auditRoleFilter === pill.key
                    ? 'bg-[#162E6E] text-white'
                    : 'border border-[#DCE4F2] bg-white text-[#4A5878] hover:border-[#0149C5]'
                }`}
              >
                {pill.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-60">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#4A5878]" />
              <input
                value={auditSearch}
                onChange={(e) => setAuditSearch(e.target.value)}
                placeholder="Search by name, email, IP, role..."
                className="w-full rounded-xl border border-[#DCE4F2] bg-white py-1.5 pl-8 pr-3 text-xs focus:border-[#0149C5] focus:outline-none"
              />
            </div>
            <select
              value={auditStatusFilter}
              onChange={(e) => setAuditStatusFilter(e.target.value)}
              className="rounded-xl border border-[#DCE4F2] bg-white px-2.5 py-1.5 text-xs"
            >
              <option value="ALL">All Statuses</option>
              <option value="SUCCESS">Success</option>
              <option value="FAILED">Failed / Blocked</option>
            </select>
            <select
              value={auditPageSize}
              onChange={(e) => setAuditPageSize(Number(e.target.value))}
              className="rounded-xl border border-[#DCE4F2] bg-white px-2.5 py-1.5 text-xs"
            >
              <option value={25}>25 / page</option>
              <option value={50}>50 / page</option>
              <option value={100}>100 / page</option>
            </select>
          </div>
        </div>

        {/* Data Table */}
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[10px] font-bold uppercase tracking-wider text-[#4A5878]">
              <tr>
                <th className="px-4 py-3">Timestamp (EAT)</th>
                <th className="px-3 py-3">User &amp; Email</th>
                <th className="px-3 py-3">Role</th>
                <th className="px-3 py-3">Action</th>
                <th className="px-3 py-3">Details / Device</th>
                <th className="px-3 py-3">IP / Ref</th>
                <th className="px-4 py-3 text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#DCE4F2]">
              {displayedRows.map((row) => (
                <tr key={`${row.kind}-${row.id}`} className="hover:bg-[#F7F9FE]">
                  <td className="px-4 py-3 align-top whitespace-nowrap">
                    <div className="font-mono-num font-bold text-[#0F1B3D]">
                      {String(row.timestamp || '').replace('T', ' ').slice(0, 19)}
                    </div>
                    <div className="text-[10px] text-[#4A5878]">East Africa Time</div>
                  </td>
                  <td className="px-3 py-3 align-top">
                    <div className="font-bold text-[#0F1B3D]">{row.name}</div>
                    <div className="font-mono-num text-[11px] text-[#4A5878]">{row.email}</div>
                  </td>
                  <td className="px-3 py-3 align-top">
                    <Badge tone={row.portal === 'ADMIN' ? 'teal' : row.portal === 'SME' ? 'purple' : 'gold'}>
                      {row.role}
                    </Badge>
                  </td>
                  <td className="px-3 py-3 align-top">
                    <Badge tone={row.status === 'SUCCESS' ? 'green' : 'red'}>{row.action}</Badge>
                  </td>
                  <td className="px-3 py-3 align-top max-w-xs">
                    <div className="text-[#0F1B3D]">{row.details}</div>
                    {row.action === 'TRAINING_WORKFLOW_VERIFIED' && <button type="button" className="mt-1 font-semibold text-[#0F3AAF]"
                      onClick={() => { setSelectedTrace(row.id); setAuditTab('TRAINING'); }}>Open trace</button>}
                    {row.device && (
                      <span className="mt-1 inline-block rounded-md bg-[#F7F9FE] px-2 py-0.5 font-mono-num text-[10px] text-[#4A5878] border border-[#DCE4F2]">
                        {row.device}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-3 align-top font-mono-num text-[11px] text-[#4A5878]">{row.ip}</td>
                  <td className="px-4 py-3 align-top text-right">
                    <Badge tone={row.status === 'SUCCESS' ? 'green' : 'red'}>
                      {row.status === 'SUCCESS' ? 'Success' : 'Failed'}
                    </Badge>
                  </td>
                </tr>
              ))}
              {displayedRows.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-[#4A5878]">
                    No audit or login activity rows match your active filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        </>}
      </div>
    </div>
  );
};
