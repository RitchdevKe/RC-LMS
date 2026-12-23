import {WorkforceActions} from './WorkforceActions';
import '../sme/payroll.css';
import EmployerDesk, { Grid, date, money, state } from './EmployerDesk';
import { RegisterCompany } from './RegisterCompany';
import { Workforce360 } from './Workforce360';
import { CompanyCreditActions } from './CompanyCreditActions';
import { NumberField } from '../../components/common/NumberField';
import React, { useEffect, useMemo, useState } from 'react';
import {
  Building2,
  CalendarClock,
  CheckCircle2,
  Eye,
  EyeOff,
  FileCheck2,
  Landmark,
  LayoutGrid,
  List,
  MapPin,
  Plus,
  Search,
  Server,
  ShieldCheck,
  Trash2,
  Users,
  Wifi,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { MetricCard } from '../../components/common/MetricCard';
import { Modal } from '../../components/common/Modal';

interface RegistryModuleProps {
  activeNav: string;
  user?: AuthUser;
  custData: { individuals: any[]; smes: any[]; branches: any[]; directors: any[]; affiliates?: any[] };
  onReload: () => void;
  onNavigate?: (nav: string) => void;
  apply?:(id:string,family:string)=>void;
  onOpenRegisterInd: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

type Entity360Target = { type: 'SME' | 'INDIVIDUAL'; id: string };
type SubTab360 = 'overview' | 'facilities' | 'workforce' | 'kyc' | 'collateral';

function initials(name: string): string {
  return (name || 'RC')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() || '')
    .join('');
}

function kycTone(status: string): 'teal' | 'orange' | 'magenta' | 'purple' {
  if (status === 'VERIFIED' || status === 'ACTIVE' || status === 'MATCHED') return 'teal';
  if (status === 'PENDING' || status === 'ONBOARDING') return 'orange';
  if (status === 'REJECTED' || status === 'SUSPENDED' || status === 'EXCEPTION') return 'magenta';
  return 'purple';
}

function maskId(id: string, revealed: boolean): string {
  if (revealed || !id || id.includes('*')) return id;
  if (id.length <= 4) return '****';
  return `${'*'.repeat(id.length - 4)}${id.slice(-4)}`;
}

export const RegistryModule: React.FC<RegistryModuleProps> = ({
  activeNav,
  user,
  custData,
  onReload,
  onNavigate,
  apply,
  onOpenRegisterInd,
  onNotify,
  onError,
}) => {
  const sub = activeNav.split(':')[1] || 'smes';
  const caps = user?.access?.capabilities;
  const canAdd = caps ? caps.canAdd : true;
  const canEdit = caps ? caps.canEdit : true;
  const shortcuts = (s: any) => <CompanyCreditActions company={s} user={user} apply={apply} />;
  const canDelete = caps ? caps.canDelete : true;
  const canApprove = caps ? caps.canApprove : true;

  // The company open in Registration > SMEs, and the registration form
  const [companyId, setCompanyId] = useState('');
  const [registering, setRegistering] = useState(false);

  // Filters & view state
  const [search, setSearch] = useState('');
  const [sectorFilter, setSectorFilter] = useState('ALL');
  const [kybFilter, setKybFilter] = useState('ALL');
  const [programmeFilter, setProgrammeFilter] = useState('ALL');
  const [viewMode, setViewMode] = useState<'cards' | 'table'>('cards');
  // Full IDs come only from the audited reveal endpoint; lists carry masked values.
  const [revealedIds, setRevealedIds] = useState<Record<string, string>>({});
  const toggleReveal = async (kind: 'individual' | 'director', id: string) => {
    if (revealedIds[id]) {
      setRevealedIds(({ [id]: _hidden, ...rest }) => rest);
      return;
    }
    try {
      const { nationalId } = await apiFetch<{ nationalId: string }>(`/crm/national-id/${kind}/${id}`);
      setRevealedIds((prev) => ({ ...prev, [id]: nationalId }));
    } catch {
      /* The API reports the reason; keep the masked value. */
    }
  };

  // Customer 360 state (inline drawer modal in SMEs/Individuals + full page in customer360)
  const [target360, setTarget360] = useState<Entity360Target | null>(null);
  const [tab360, setTab360] = useState<SubTab360>('overview');
  const [profile360, setProfile360] = useState<any | null>(null);
  const [loading360, setLoading360] = useState(false);
  const [drawer360Open, setDrawer360Open] = useState(false);

  // Modals for SME governance / programme / branches / directors
  const [editSmeModal, setEditSmeModal] = useState<any | null>(null);
  const [editSmeForm, setEditSmeForm] = useState({
    payrollDayOfMonth: 28,
    nextPayrollDate: '2026-11-28',
    workingCapitalEnabled:true,salaryAdvanceEnabled: true,
    payrollFinancingEnabled: true,
    kybStatus: 'VERIFIED',
    riskGrade: 'B+',
    relationshipManager: '',
    status: 'ACTIVE',
  });

  const [branchModalSme, setBranchModalSme] = useState<any | null>(null);
  const [branchForm, setBranchForm] = useState({
    branchName: '',
    branchType: 'BRANCH',
    county: '',
    address: '',
    gpsCoords: '',
    contactPerson: '',
    phone: '',
    email: '',
  });

  const [directorModalSme, setDirectorModalSme] = useState<any | null>(null);
  const [directorForm, setDirectorForm] = useState({
    fullName: '',
    nationalId: '',
    capacity: 'DIRECTOR' as 'DIRECTOR' | 'BENEFICIAL_OWNER' | 'SIGNATORY' | 'GUARANTOR',
    ownershipPct: 25,
    phone: '',
    email: '',
    verified: false,
  });

  // Reset filters when switching submodule so each submodule starts clean
  useEffect(() => {
    setSearch('');
    setKybFilter('ALL');
    setSectorFilter('ALL');
    setProgrammeFilter('ALL');
    setCompanyId('');
  }, [sub]);

  // Default 360 target to first SME when data arrives
  useEffect(() => {
    if (!target360) {
      if (custData.smes?.[0]) {
        setTarget360({ type: 'SME', id: custData.smes[0].id });
      } else if (custData.individuals?.[0]) {
        setTarget360({ type: 'INDIVIDUAL', id: custData.individuals[0].id });
      }
    }
  }, [custData.smes, custData.individuals, target360]);

  const latestRequest = React.useRef(0);
  const fetch360 = async (target: Entity360Target) => {
    const request = ++latestRequest.current;
    setProfile360(null);
    setLoading360(true);
    try {
      const url =
        target.type === 'SME'
          ? `/crm/smes/${target.id}/360`
          : `/crm/individuals/${target.id}/360`;
      const data = await apiFetch<any>(url);
      if (request === latestRequest.current) setProfile360({ type: target.type, ...data });
    } catch (e: unknown) {
      if (request === latestRequest.current) onError(e instanceof Error ? e.message : 'Failed to load Customer 360');
    } finally {
      if (request === latestRequest.current) setLoading360(false);
    }
  };

  useEffect(() => {
    if (sub === 'customer360' && target360) {
      fetch360(target360);
    }
  }, [sub, target360?.type, target360?.id]);

  const open360 = (type: 'SME' | 'INDIVIDUAL', id: string) => {
    const next = { type, id };
    setTarget360(next);
    setTab360('overview');
    setDrawer360Open(true);
    fetch360(next);
  };

  const openEditSme = (sme: any) => {
    setEditSmeModal(sme);
    setEditSmeForm({
      payrollDayOfMonth: sme.payroll_day_of_month || 28,
      nextPayrollDate: sme.next_payroll_date || '',
      workingCapitalEnabled:!!sme.working_capital_enabled,salaryAdvanceEnabled: !!sme.salary_advance_enabled,
      payrollFinancingEnabled: !!sme.payroll_financing_enabled,
      kybStatus: sme.kyb_status || 'PENDING',
      riskGrade: sme.risk_grade || 'B',
      relationshipManager: sme.relationship_manager || '',
      status: sme.status || 'ACTIVE',
    });
  };

  // Contextual Metrics
  const smeMetrics = useMemo(() => {
    const totalSmes = custData.smes.length;
    const totalLimits = custData.smes.reduce((a, s) => a + Number(s.approved_limit_cents || 0), 0);
    const totalRoster = custData.smes.reduce((a, s) => a + Number(s.employee_count || 0), 0);
    const ispCount = custData.smes.filter((s) => s.is_isp_telecom).length;
    return { totalSmes, totalLimits, totalRoster, ispCount };
  }, [custData.smes]);

  const indMetrics = useMemo(() => {
    const total = custData.individuals.length;
    const verified = custData.individuals.filter((i) => i.kyc_status === 'VERIFIED').length;
    const verifiedPct = total > 0 ? Math.round((verified / total) * 100) : 0;
    const exposure = custData.individuals.reduce(
      (a, i) => a + Number(i.outstanding_principal_cents || 0),
      0
    );
    return { total, verifiedPct, exposure };
  }, [custData.individuals]);

  const sectors = useMemo(
    () => Array.from(new Set(custData.smes.map((s) => s.sector).filter(Boolean))),
    [custData.smes]
  );

  const filteredSmes = useMemo(() => {
    const q = search.trim().toLowerCase();
    return custData.smes.filter((s) => {
      const matchQ =
        !q ||
        s.legal_name?.toLowerCase().includes(q) ||
        s.trading_name?.toLowerCase().includes(q) ||
        s.registration_number?.toLowerCase().includes(q) ||
        s.kra_pin?.toLowerCase().includes(q) ||
        s.county?.toLowerCase().includes(q) ||
        [s.id, s.primary_contact_name, s.primary_contact_phone, s.primary_contact_email, s.relationship_manager, s.affiliate_name]
          .some((v) => String(v || '').toLowerCase().includes(q));
      const matchSector = sectorFilter === 'ALL' || s.sector === sectorFilter;
      const matchKyb = kybFilter === 'ALL' || s.kyb_status === kybFilter || s.status === kybFilter;
      const matchProg =
        programmeFilter === 'ALL' ||
        (programmeFilter === 'SA' && !!s.salary_advance_enabled) ||
        (programmeFilter === 'PF' && !!s.payroll_financing_enabled) ||
        (programmeFilter === 'INFRA' && !!s.is_isp_telecom);
      return matchQ && matchSector && matchKyb && matchProg;
    });
  }, [custData.smes, search, sectorFilter, kybFilter, programmeFilter]);

  // Companies, staff and lending brought in by each sales person
  const salesTeam = useMemo(() => {
    const team = new Map<string, any>();
    for (const s of custData.smes) {
      const name = s.affiliate_name || s.relationship_manager || 'Unassigned';
      const id = s.referred_by_affiliate_id || name;
      const row = team.get(id) || { id, name, count: 0, employees: 0, amount: 0 };
      row.count++;
      row.employees += Number(s.employee_count || 0);
      row.amount += Number(s.disbursed_cents || 0);
      team.set(id, row);
    }
    return [...team.values()];
  }, [custData.smes]);

  const smallButton = 'min-h-11 rounded-lg border border-[#E6E0F0] bg-white px-3 text-xs font-semibold text-[#310264] hover:bg-[#FAF5FD]';
  const companyActions = (s: any) => (
    <div className="flex flex-wrap gap-2" role="group" aria-label={'Actions for ' + s.legal_name}>
      {canEdit && <button type="button" onClick={() => openEditSme(s)} className={smallButton}>Programme & Payroll</button>}
      {canAdd && <button type="button" onClick={() => setBranchModalSme(s)} className={smallButton}>+ Site</button>}
      {canAdd && <button type="button" onClick={() => setDirectorModalSme(s)} className={smallButton}>+ Director</button>}
      <button type="button" onClick={() => open360('SME', s.id)} className={smallButton}>360° summary</button>
    </div>
  );

  const filteredIndividuals = useMemo(() => {
    const q = search.trim().toLowerCase();
    return custData.individuals.filter((ind) => {
      const matchQ =
        !q ||
        ind.full_name?.toLowerCase().includes(q) ||
        ind.national_id?.toLowerCase().includes(q) ||
        ind.phone?.toLowerCase().includes(q) ||
        ind.kra_pin?.toLowerCase().includes(q) ||
        ind.business_activity?.toLowerCase().includes(q);
      const matchKyc = kybFilter === 'ALL' || ind.kyc_status === kybFilter;
      return matchQ && matchKyc;
    });
  }, [custData.individuals, search, kybFilter]);

  const filteredBranches = useMemo(() => {
    const q = search.trim().toLowerCase();
    return custData.branches.filter(
      (b) =>
        !q ||
        b.branch_name?.toLowerCase().includes(q) ||
        b.sme_name?.toLowerCase().includes(q) ||
        b.county?.toLowerCase().includes(q) ||
        b.address?.toLowerCase().includes(q)
    );
  }, [custData.branches, search]);

  const filteredDirectors = useMemo(() => {
    const q = search.trim().toLowerCase();
    return custData.directors.filter(
      (d) =>
        !q ||
        d.full_name?.toLowerCase().includes(q) ||
        d.sme_name?.toLowerCase().includes(q) ||
        d.capacity?.toLowerCase().includes(q)
    );
  }, [custData.directors, search]);

  return (
    <div className="space-y-5">
      {/* ==================== 1. SMEs & EMPLOYERS ==================== */}
      {sub === 'smes' && registering && (
        <RegisterCompany
          user={user}
          affiliates={custData.affiliates || []}
          close={() => setRegistering(false)}
          done={(company, message) => {
            setRegistering(false);
            setCompanyId(company.id);
            onNotify(message);
            onReload();
          }}
        />
      )}
      {sub === 'smes' && companyId && user && (
        <EmployerDesk
          key={companyId}
          user={user}
          page="company"
          companyId={companyId}
          affiliates={custData.affiliates || []}
          version={custData}
          navigate={(nav) => onNavigate?.(nav)}
          apply={apply}
          actions={companyActions}
          back={() => { setCompanyId(''); onReload(); }}
        />
      )}
      {sub === 'smes' && !companyId && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#310264]">
                SMEs & Employers
              </h1>
              <p className="text-xs text-[#5B4D72]">
                Register companies, keep their details and documents, and open their full record
              </p>
            </div>
            {canAdd && (
              <button
                type="button"
                onClick={() => setRegistering(true)}
                className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold"
              >
                <Plus className="h-4 w-4" /> Register SME
              </button>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Registered SMEs"
              value={String(smeMetrics.totalSmes)}
              tone="purple"
            />
            <MetricCard
              label="Approved Limits"
              value={formatKes(smeMetrics.totalLimits)}
              tone="orange"
            />
            <MetricCard
              label="Enrolled Staff Roster"
              value={`${smeMetrics.totalRoster} staff`}
              tone="teal"
            />
            <MetricCard
              label="ISP & Infra Entities"
              value={String(smeMetrics.ispCount)}
              tone="magenta"
            />
          </div>

          {/* Search & Programme Filters */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#E6E0F0] bg-white px-4 py-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#5B4D72]" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                aria-label="Search companies" placeholder="Search company, contact, phone, reg no..."
                className="w-64 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] py-1.5 pl-8 pr-3 text-xs text-[#310264] focus:border-[#9403AC] focus:outline-none"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={sectorFilter}
                onChange={(e) => setSectorFilter(e.target.value)}
                className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-2.5 py-1.5 text-xs font-medium text-[#310264]"
              >
                <option value="ALL">All Sectors</option>
                {sectors.map((sec) => (
                  <option key={sec} value={sec}>
                    {sec}
                  </option>
                ))}
              </select>
              <select
                value={kybFilter}
                onChange={(e) => setKybFilter(e.target.value)}
                className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-2.5 py-1.5 text-xs font-medium text-[#310264]"
              >
                <option value="ALL">All statuses</option>
                <option value="VERIFIED">Approved</option>
                <option value="PENDING">Pending</option>
                <option value="EXCEPTION">Exception</option>
                <option value="REJECTED">Rejected</option>
                <option value="SUSPENDED">Suspended</option>
                <option value="CLOSED">Closed</option>
              </select>
              <select
                value={programmeFilter}
                onChange={(e) => setProgrammeFilter(e.target.value)}
                className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-2.5 py-1.5 text-xs font-medium text-[#310264]"
              >
                <option value="ALL">All Programmes</option>
                <option value="SA">Salary Advance</option>
                <option value="PF">Payroll Financing</option>
                <option value="INFRA">ISP / Infra</option>
              </select>
              <div className="flex rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-0.5">
                <button
                  type="button"
                  onClick={() => setViewMode('cards')}
                  className={`rounded-lg p-1.5 ${
                    viewMode === 'cards' ? 'bg-[#310264] text-white' : 'text-[#5B4D72]'
                  }`}
                  title="Card View"
                >
                  <LayoutGrid className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('table')}
                  className={`rounded-lg p-1.5 ${
                    viewMode === 'table' ? 'bg-[#310264] text-white' : 'text-[#5B4D72]'
                  }`}
                  title="Table View"
                >
                  <List className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>

          {viewMode === 'cards' ? (
            <div className="grid gap-4 md:grid-cols-2">
              {filteredSmes.map((s) => (
                <div
                  key={s.id}
                  className="flex flex-col justify-between rounded-2xl border border-[#E6E0F0] bg-white p-5 transition hover:border-[#9403AC]/50 hover:shadow-md"
                >
                  <div>
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-3">
                        <div
                          className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-sm font-extrabold text-white ${
                            s.is_isp_telecom ? 'bg-[#087F8C]' : 'bg-[#310264]'
                          }`}
                        >
                          {initials(s.legal_name)}
                        </div>
                        <div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <h3 className="text-sm font-extrabold text-[#310264]">{s.legal_name}</h3>
                            {!!s.is_isp_telecom && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-[#087F8C]/10 px-2 py-0.5 text-[10px] font-bold text-[#087F8C]">
                                <Wifi className="h-2.5 w-2.5" /> ISP / Infra
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 text-[11px] text-[#5B4D72]">
                            {s.sector} • {s.county} • Reg:{' '}
                            <span className="font-mono-num">{s.registration_number}</span>
                          </div>
                        </div>
                      </div>
                      <div className="flex flex-col items-end gap-1">
                        <Badge tone={kycTone(['CLOSED', 'SUSPENDED'].includes(s.status) ? 'SUSPENDED' : s.kyb_status)}>{state(s)}</Badge>
                        <span className="rounded-md bg-[#FAF5FD] px-2 py-0.5 text-[10px] font-bold text-[#310264]">
                          Grade {s.risk_grade}
                        </span>
                      </div>
                    </div>

                    <div className="mt-4 grid grid-cols-4 gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3 text-xs">
                      <div>
                        <div className="text-[10px] text-[#5B4D72]">Exposure</div>
                        <div className="font-mono-num font-bold text-[#310264]">
                          {formatKes(s.outstanding_principal_cents || 0)}
                        </div>
                      </div>
                      <div>
                        <div className="text-[10px] text-[#5B4D72]">Facilities</div>
                        <div className="font-bold text-[#310264]">{s.facility_count || 0} active</div>
                      </div>
                      <div>
                        <div className="text-[10px] text-[#5B4D72]">Roster</div>
                        <div className="font-bold text-[#310264]">{s.employee_count || 0} staff</div>
                      </div>
                      <div>
                        <div className="text-[10px] text-[#5B4D72]">Next Payroll</div>
                        <div className="font-mono-num font-bold text-[#F86805]">{s.next_payroll_date}</div>
                      </div>
                    </div>

                    <p className="mt-3 text-xs text-[#5B4D72] [overflow-wrap:anywhere]">
                      <strong className="text-[#310264]">{s.primary_contact_name}</strong> • {s.primary_contact_phone} • {s.primary_contact_email} • Joined {date(s.created_at)}
                    </p>
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <div className="flex flex-wrap gap-1.5">
                        <span
                          className={`rounded-full px-2 py-0.5 font-semibold ${
                            s.salary_advance_enabled
                              ? 'bg-[#087F8C]/12 text-[#06636D]'
                              : 'bg-gray-100 text-gray-500'
                          }`}
                        >
                          Salary Advance: {s.salary_advance_enabled ? 'ON' : 'OFF'}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 font-semibold ${
                            s.payroll_financing_enabled
                              ? 'bg-[#9403AC]/12 text-[#310264]'
                              : 'bg-gray-100 text-gray-500'
                          }`}
                        >
                          Payroll Fin: {s.payroll_financing_enabled ? 'ON' : 'OFF'}
                        </span>
                      </div>
                      <span className="text-[#5B4D72]">RM: {s.relationship_manager || 'Unassigned'}</span>
                    </div>
                  </div>

                  {shortcuts(s)}
                  <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[#E6E0F0] pt-3">
                    {companyActions(s)}
                    <button type="button" onClick={() => setCompanyId(s.id)} className="rc-btn-primary min-h-11 rounded-lg px-4 text-xs font-semibold">
                      View company
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-2xl border border-[#E6E0F0] bg-white">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[11px] font-bold uppercase text-[#5B4D72]">
                  <tr>
                    <th className="px-2.5 py-3">Company</th>
                    <th className="px-2.5 py-3">Contact</th>
                    <th className="px-2.5 py-3">Reg / KRA PIN</th>
                    <th className="px-2.5 py-3">Sector & County</th>
                    <th className="px-2.5 py-3">KYB / Grade</th>
                    <th className="px-2.5 py-3">Exposure</th>
                    <th className="px-2.5 py-3">Roster</th>
                    <th className="px-2.5 py-3">Next Payroll</th>
                    <th className="px-2.5 py-3">Joined</th>
                    <th className="px-2.5 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E6E0F0]">
                  {filteredSmes.map((s) => (
                    <tr key={s.id} className="hover:bg-[#FAF8FD]">
                      <td className="px-2.5 py-3">
                        <button type="button" onClick={() => setCompanyId(s.id)} className="min-h-11 text-left font-bold text-[#310264] underline-offset-2 hover:underline">{s.legal_name}</button>
                      </td>
                      <td className="px-2.5 py-3 text-[#5B4D72]">
                        {s.primary_contact_name}
                        <div className="text-[11px]">{s.primary_contact_phone}</div>
                        <div className="text-[11px]">{s.primary_contact_email}</div>
                      </td>
                      <td className="px-2.5 py-3 font-mono-num text-[#5B4D72]">
                        {s.registration_number}
                        <div className="text-[10px]">{s.kra_pin}</div>
                      </td>
                      <td className="px-2.5 py-3 text-[#5B4D72]">
                        {s.sector}
                        <div className="text-[10px]">{s.county}</div>
                      </td>
                      <td className="px-2.5 py-3">
                        <Badge tone={kycTone(['CLOSED', 'SUSPENDED'].includes(s.status) ? 'SUSPENDED' : s.kyb_status)}>{state(s)}</Badge>
                        <span className="ml-1.5 text-[11px] font-bold text-[#310264]">{s.risk_grade}</span>
                      </td>
                      <td className="px-2.5 py-3 font-mono-num font-bold text-[#310264]">
                        {formatKes(s.outstanding_principal_cents || 0)}
                      </td>
                      <td className="px-2.5 py-3">{s.employee_count || 0} staff</td>
                      <td className="px-2.5 py-3 font-mono-num text-[#F86805]">{s.next_payroll_date}</td>
                      <td className="px-2.5 py-3 text-[#5B4D72]">{date(s.created_at)}</td>
                      <td className="px-2.5 py-3 text-right">
                        <button
                          type="button"
                          onClick={() => setCompanyId(s.id)}
                          aria-label={'View ' + s.legal_name}
                          className="min-h-11 whitespace-nowrap rounded-lg bg-[#310264] px-3 text-xs font-semibold text-white hover:bg-[#9403AC]"
                        >
                          View
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {!filteredSmes.length && <p className="rounded-2xl border border-[#E6E0F0] bg-white p-6 text-center text-sm text-[#5B4D72]">No company matches.</p>}

          <details className="rounded-2xl border border-[#E6E0F0] bg-white p-4">
            <summary className="cursor-pointer text-sm font-bold text-[#310264]">Sales team · companies brought in</summary>
            <div className="employer-desk mt-3 !min-h-0 !p-0">
              <Grid name="Sales team" rows={salesTeam} cols={[
                ['Sales person', (r) => r.name], ['Companies', (r) => r.count], ['Active employees', (r) => r.employees], ['Loan disbursed', (r) => money(r.amount)],
              ]} />
            </div>
          </details>
        </>
      )}

      {/* ==================== 2. INDIVIDUAL CUSTOMERS (LEDGER TABLE VIEW) ==================== */}
      {sub === 'individuals' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#310264]">
                Individual & Sole-Proprietor Borrowers
              </h1>
              <p className="text-xs text-[#5B4D72]">
                Retail & sole-proprietor borrower ledger with National ID privacy masking & KYC controls
              </p>
            </div>
            {canAdd && (
              <button
                type="button"
                onClick={onOpenRegisterInd}
                className="rc-btn-orange inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold"
              >
                <Plus className="h-4 w-4" /> Register Individual
              </button>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <MetricCard
              label="Individual Borrowers"
              value={String(indMetrics.total)}
              tone="orange"
            />
            <MetricCard
              label="KYC Verified Rate"
              value={`${indMetrics.verifiedPct}%`}
              tone="teal"
            />
            <MetricCard
              label="Individual Exposure"
              value={formatKes(indMetrics.exposure)}
              tone="purple"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#E6E0F0] bg-white px-4 py-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#5B4D72]" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search name, National ID, phone, KRA PIN..."
                className="w-64 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] py-1.5 pl-8 pr-3 text-xs text-[#310264] focus:border-[#9403AC] focus:outline-none"
              />
            </div>
            <select
              value={kybFilter}
              onChange={(e) => setKybFilter(e.target.value)}
              className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3 py-1.5 text-xs font-medium text-[#310264]"
            >
              <option value="ALL">All KYC Status</option>
              <option value="VERIFIED">Verified</option>
              <option value="PENDING">Pending</option>
              <option value="REJECTED">Rejected</option>
            </select>
          </div>

          <div className="overflow-x-auto rounded-2xl border border-[#E6E0F0] bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[11px] font-bold uppercase text-[#5B4D72]">
                <tr>
                  <th className="px-4 py-3">Borrower</th>
                  <th className="px-4 py-3">National ID</th>
                  <th className="px-4 py-3">Phone & KRA PIN</th>
                  <th className="px-4 py-3">Risk & RM</th>
                  <th className="px-4 py-3">Exposure</th>
                  <th className="px-4 py-3">KYC Status</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6E0F0]">
                {filteredIndividuals.map((ind) => {
                  const isRevealed = !!revealedIds[ind.id];
                  return (
                    <tr key={ind.id} className="hover:bg-[#FAF8FD]">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2.5">
                          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#F86805] text-[11px] font-extrabold text-white">
                            {initials(ind.full_name)}
                          </div>
                          <div>
                            <div className="font-bold text-[#310264]">{ind.full_name}</div>
                            <div className="text-[11px] text-[#5B4D72]">{ind.business_activity || 'Activity not recorded'}</div>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <span className="inline-flex items-center gap-1.5 font-mono-num font-semibold text-[#310264]">
                          {revealedIds[ind.id] || maskId(ind.national_id, false)}
                          <button
                            type="button"
                            onClick={() => void toggleReveal('individual', ind.id)}
                            className="text-[#5B4D72] hover:text-[#310264]"
                            title={isRevealed ? 'Mask ID' : 'Reveal ID'}
                          >
                            {isRevealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                          </button>
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono-num text-[#5B4D72]">
                        <div>{ind.phone}</div>
                        <div className="text-[10px]">{ind.kra_pin || 'KRA Pending'}</div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-bold text-[#310264]">{ind.risk_rating}</div>
                        <div className="text-[10px] text-[#5B4D72]">{ind.relationship_manager || 'Unassigned'}</div>
                      </td>
                      <td className="px-4 py-3 font-mono-num font-bold text-[#F86805]">
                        {formatKes(ind.outstanding_principal_cents || 0)}
                      </td>
                      <td className="px-4 py-3">
                        <Badge tone={kycTone(ind.kyc_status)}>{ind.kyc_status}</Badge>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex gap-1.5">
                          {canApprove && ind.kyc_status !== 'VERIFIED' && (
                            <button
                              type="button"
                              onClick={async () => {
                                try {
                                  await apiFetch(`/crm/individuals/${ind.id}`, {
                                    method: 'PATCH',
                                    body: JSON.stringify({ kycStatus: 'VERIFIED' }),
                                  });
                                  onNotify(`Verified KYC for ${ind.full_name}.`);
                                  onReload();
                                } catch (ex: unknown) {
                                  onError(ex instanceof Error ? ex.message : 'Failed to verify KYC');
                                }
                              }}
                              className="rounded-lg bg-[#087F8C] px-2.5 py-1 text-[11px] font-semibold text-white"
                            >
                              Verify
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => open360('INDIVIDUAL', ind.id)}
                            className="rounded-lg bg-[#310264] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#9403AC]"
                          >
                            360° →
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* ==================== 3. BRANCHES, SITES & GOVERNANCE ==================== */}
      {sub === 'branches' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="font-display text-xl font-extrabold text-[#310264]">
                Operating Sites & CR12 Governance
              </h1>
              <p className="text-xs text-[#5B4D72]">
                Physical SME branches, ISP NOCs, data-centre halls & beneficial ownership mandates
              </p>
            </div>
            {canAdd && custData.smes[0] && (
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setBranchModalSme(custData.smes[0])}
                  className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold"
                >
                  <Plus className="h-4 w-4" /> Add Operating Site
                </button>
                <button
                  type="button"
                  onClick={() => setDirectorModalSme(custData.smes[0])}
                  className="rc-btn-orange inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold"
                >
                  <Plus className="h-4 w-4" /> Add Director / UBO
                </button>
              </div>
            )}
          </div>

          {/* Search bar */}
          <div className="flex items-center justify-between rounded-2xl border border-[#E6E0F0] bg-white px-4 py-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#5B4D72]" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter by site, county, SME, or director name..."
                className="w-72 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] py-1.5 pl-8 pr-3 text-xs text-[#310264] focus:border-[#9403AC] focus:outline-none"
              />
            </div>
            <div className="flex gap-3 text-xs font-semibold text-[#5B4D72]">
              <span>Sites: <strong className="text-[#310264]">{filteredBranches.length}</strong></span>
              <span>Directors & UBOs: <strong className="text-[#310264]">{filteredDirectors.length}</strong></span>
            </div>
          </div>

          <div className="grid gap-5 lg:grid-cols-12">
            {/* Branches & Data-Centre Sites (5 cols) */}
            <div className="space-y-3 lg:col-span-5">
              <h2 className="text-sm font-extrabold text-[#310264]">
                Physical Branches, NOCs & Data-Centre Sites
              </h2>
              {filteredBranches.map((b) => (
                <div
                  key={b.id}
                  className="rounded-2xl border border-[#E6E0F0] bg-white p-4 text-xs transition hover:border-[#087F8C]/50"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5">
                      <div className="mt-0.5 rounded-xl bg-[#FAF5FD] p-2 text-[#310264]">
                        {b.branch_type === 'DATA_CENTRE' || b.branch_type === 'NOC' ? (
                          <Server className="h-4 w-4 text-[#087F8C]" />
                        ) : (
                          <MapPin className="h-4 w-4" />
                        )}
                      </div>
                      <div>
                        <div className="font-bold text-[#310264]">{b.branch_name}</div>
                        <div className="text-[11px] font-semibold text-[#9403AC]">{b.sme_name}</div>
                        <div className="mt-1 text-[11px] text-[#5B4D72]">
                          {b.county} • {b.address}
                        </div>
                        {b.gps_coords && (
                          <div className="mt-0.5 font-mono-num text-[10px] text-[#087F8C]">
                            GPS: {b.gps_coords}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Badge tone={b.is_isp_telecom ? 'teal' : 'purple'}>{b.branch_type}</Badge>
                      {canDelete && (
                        <button
                          type="button"
                          title="Delete operating site"
                          onClick={async () => {
                            try {
                              await apiFetch(`/crm/branches/${b.id}`, { method: 'DELETE' });
                              onNotify(`Deleted branch "${b.branch_name}".`);
                              onReload();
                            } catch (err: unknown) {
                              onError(err instanceof Error ? err.message : 'Failed to delete branch');
                            }
                          }}
                          className="rounded-lg border border-rose-200 bg-white p-1 text-rose-700 hover:bg-rose-50"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>

            {/* CR12 Directors & Shareholding Table (7 cols) */}
            <div className="space-y-3 lg:col-span-7">
              <h2 className="text-sm font-extrabold text-[#310264]">
                CR12 Directors, Beneficial Owners & Signatories
              </h2>
              <div className="overflow-x-auto rounded-2xl border border-[#E6E0F0] bg-white">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[11px] font-bold uppercase text-[#5B4D72]">
                    <tr>
                      <th className="px-4 py-3">Director / Signatory</th>
                      <th className="px-4 py-3">SME</th>
                      <th className="px-4 py-3">Capacity</th>
                      <th className="px-4 py-3">Ownership %</th>
                      <th className="px-4 py-3">CR12 Status</th>
                      <th className="px-3 py-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E6E0F0]">
                    {filteredDirectors.map((d) => (
                      <tr key={d.id} className="hover:bg-[#FAF8FD]">
                        <td className="px-4 py-3">
                          <div className="font-bold text-[#310264]">{d.full_name}</div>
                          <div className="flex items-center gap-1 font-mono-num text-[10px] text-[#5B4D72]">
                            ID: {revealedIds[d.id] || d.national_id}
                            <button type="button" onClick={() => void toggleReveal('director', d.id)}
                              className="hover:text-[#310264]" title={revealedIds[d.id] ? 'Mask ID' : 'Reveal ID'}>
                              {revealedIds[d.id] ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                            </button>
                          </div>
                        </td>
                        <td className="px-4 py-3 font-medium text-[#9403AC]">{d.sme_name}</td>
                        <td className="px-4 py-3">
                          <Badge tone="purple">{d.capacity}</Badge>
                        </td>
                        <td className="px-4 py-3 w-36">
                          <div className="flex items-center gap-2">
                            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#E6E0F0]">
                              <div
                                className="h-full rounded-full bg-gradient-to-r from-[#310264] to-[#F86805]"
                                style={{ width: `${Math.min(100, Number(d.ownership_pct || 0))}%` }}
                              />
                            </div>
                            <span className="font-mono-num font-bold text-[#310264]">
                              {Number(d.ownership_pct || 0)}%
                            </span>
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <Badge tone={d.verified ? 'teal' : 'orange'}>
                            {d.verified ? 'VERIFIED' : 'PENDING'}
                          </Badge>
                        </td>
                        <td className="px-3 py-3 text-right">
                          <div className="inline-flex items-center gap-1">
                            {canEdit && (
                              <button
                                type="button"
                                onClick={async () => {
                                  try {
                                    await apiFetch(`/crm/directors/${d.id}`, {
                                      method: 'PATCH',
                                      body: JSON.stringify({ verified: !d.verified }),
                                    });
                                    onNotify(
                                      `${d.full_name} marked ${!d.verified ? 'VERIFIED' : 'PENDING'}.`
                                    );
                                    onReload();
                                  } catch (err: unknown) {
                                    onError(err instanceof Error ? err.message : 'Failed to update director');
                                  }
                                }}
                                className="rounded-lg border border-[#E6E0F0] bg-white px-2 py-1 text-[10px] font-bold text-[#310264] hover:bg-purple-50"
                              >
                                {d.verified ? 'Unverify' : 'Verify'}
                              </button>
                            )}
                            {canDelete && (
                              <button
                                type="button"
                                title="Delete director"
                                onClick={async () => {
                                  try {
                                    await apiFetch(`/crm/directors/${d.id}`, { method: 'DELETE' });
                                    onNotify(`Removed ${d.full_name}.`);
                                    onReload();
                                  } catch (err: unknown) {
                                    onError(err instanceof Error ? err.message : 'Failed to delete director');
                                  }
                                }}
                                className="rounded-lg border border-rose-200 bg-white p-1 text-rose-700 hover:bg-rose-50"
                              >
                                <Trash2 className="h-3 w-3" />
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
          </div>
        </>
      )}

      {/* ==================== 4. CUSTOMER 360 COMMAND CENTER ==================== */}
      {sub === 'customer360' && (
        <div className="space-y-4">
          {/* Direct Entity Switcher Header */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#E6E0F0] bg-white px-4 py-3">
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2.5 text-xs">
              <span className="inline-flex items-center gap-1.5 font-extrabold text-[#310264]">
                <ShieldCheck className="h-4 w-4 text-[#FE9A02]" /> Customer 360°
              </span>
              <select
                value={target360 ? `${target360.type}:${target360.id}` : ''}
                onChange={(e) => {
                  const [type, id] = e.target.value.split(':');
                  if (type && id) {
                    setTarget360({ type: type as 'SME' | 'INDIVIDUAL', id });
                    setTab360('overview');
                  }
                }}
                className="min-w-0 max-w-full rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3 py-1.5 text-xs font-semibold text-[#310264]" aria-label="Customer 360 account"
              >
                <optgroup label="SMEs & Employers">
                  {custData.smes.map((s) => (
                    <option key={s.id} value={`SME:${s.id}`}>
                      {s.legal_name} ({s.registration_number})
                    </option>
                  ))}
                </optgroup>
                <optgroup label="Individual / Sole-Proprietor Borrowers">
                  {custData.individuals.map((ind) => (
                    <option key={ind.id} value={`INDIVIDUAL:${ind.id}`}>
                      {ind.full_name} (ID: {ind.national_id})
                    </option>
                  ))}
                </optgroup>
              </select>
            </div>

            {profile360?.type === 'SME' && profile360.sme && (
              <div className="flex flex-wrap gap-2">
                {canEdit && (
                  <button
                    type="button"
                    onClick={() => openEditSme(profile360.sme)}
                    className="rounded-xl border border-[#310264]/20 px-3 py-1.5 text-xs font-semibold text-[#310264] hover:bg-[#FAF5FD]"
                  >
                    Edit Payroll & Status
                  </button>
                )}
                {canAdd && (
                  <>
                    <button
                      type="button"
                      onClick={() => setBranchModalSme(profile360.sme)}
                      className="rounded-xl border border-[#E6E0F0] px-3 py-1.5 text-xs font-semibold text-[#5B4D72] hover:bg-[#FAF5FD]"
                    >
                      + Add Branch
                    </button>
                    <button
                      type="button"
                      onClick={() => setDirectorModalSme(profile360.sme)}
                      className="rounded-xl border border-[#E6E0F0] px-3 py-1.5 text-xs font-semibold text-[#5B4D72] hover:bg-[#FAF5FD]"
                    >
                      + Add Director
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {loading360 && (
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-8 text-center text-xs text-[#5B4D72]">
              Loading Customer 360° profile...
            </div>
          )}

          {!loading360 && profile360 && (
            <>
              {(() => {
                const isSme = profile360.type === 'SME';
                const entity = isSme ? profile360.sme : profile360.individual;
                if (!entity) return null;
                const facilities: any[] = profile360.facilities || [];
                const totalLimit = facilities.reduce((a, f) => a + Number(f.approved_limit_cents || 0), 0);
                const totalOut = facilities.reduce((a, f) => a + Number(f.outstanding_principal_cents || 0), 0);
                const saExposure = (profile360.salaryAdvances || [])
                  .filter((sa: any) => sa.status === 'DISBURSED')
                  .reduce((a: number, sa: any) => a + Number(sa.requested_amount_cents || 0), 0);
                const docs: any[] = profile360.documents || [];
                const verifiedDocs = docs.filter((d) => d.status === 'VERIFIED').length;

                return (
                  <div className="overflow-hidden rounded-2xl border-2 border-[#FE9A02]/60 bg-white shadow-sm">
                    <div className="bg-gradient-to-r from-[#310264] via-[#4D078E] to-[#9403AC] p-5 text-white">
                      <div className="flex flex-wrap items-center justify-between gap-4">
                        <div className="flex min-w-0 max-w-full items-center gap-3.5 [overflow-wrap:anywhere]">
                          <div className="flex h-14 w-14 items-center justify-center rounded-2xl border-2 border-[#FE9A02] bg-white text-lg font-extrabold text-[#310264]">
                            {initials(isSme ? entity.legal_name : entity.full_name)}
                          </div>
                          <div>
                            <div className="flex flex-wrap items-center gap-2">
                              <h2 className="font-display text-lg font-extrabold">
                                {isSme ? entity.legal_name : entity.full_name}
                              </h2>
                              <span className="rounded-full bg-[#FE9A02] px-2.5 py-0.5 text-[10px] font-extrabold text-[#310264]">
                                {isSme ? 'SME / EMPLOYER' : 'INDIVIDUAL BORROWER'}
                              </span>
                              <span className="rounded-full bg-white/15 px-2.5 py-0.5 text-[10px] font-bold">
                                {isSme ? `KYB: ${entity.kyb_status}` : `KYC: ${entity.kyc_status}`}
                              </span>
                            </div>
                            <div className="mt-1 text-xs text-white/80">
                              {isSme
                                ? `${entity.sector} • Reg: ${entity.registration_number} • KRA: ${entity.kra_pin || 'Pending'} • RM: ${entity.relationship_manager || 'Unassigned'}`
                                : `${entity.business_activity || 'Activity not recorded'} • ID: ${entity.national_id} • Phone: ${entity.phone} • RM: ${entity.relationship_manager || 'Unassigned'}`}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-3 text-right">
                          <div className="rounded-xl bg-white/10 px-3.5 py-2 backdrop-blur-sm">
                            <div className="text-[10px] uppercase tracking-wider text-white/75">Risk Grade</div>
                            <div className="text-base font-extrabold text-[#FE9A02]">
                              {isSme ? entity.risk_grade : entity.risk_rating}
                            </div>
                          </div>
                          <div className="rounded-xl bg-white/10 px-3.5 py-2 backdrop-blur-sm">
                            <div className="text-[10px] uppercase tracking-wider text-white/75">Lifecycle</div>
                            <div className="text-base font-extrabold">{entity.status}</div>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="grid gap-3 border-b border-[#E6E0F0] bg-[#FAF8FD] p-4 sm:grid-cols-2 lg:grid-cols-4">
                      <div className="rounded-xl border border-[#E6E0F0] bg-white p-3">
                        <div className="text-[11px] font-semibold text-[#5B4D72]">Approved Limits</div>
                        <div className="mt-1 font-mono-num text-base font-extrabold text-[#310264]">
                          {formatKes(totalLimit)}
                        </div>
                      </div>
                      <div className="rounded-xl border border-[#E6E0F0] bg-white p-3">
                        <div className="text-[11px] font-semibold text-[#5B4D72]">Principal Outstanding</div>
                        <div className="mt-1 font-mono-num text-base font-extrabold text-[#F86805]">
                          {formatKes(totalOut)}
                        </div>
                      </div>
                      <div className="rounded-xl border border-[#E6E0F0] bg-white p-3">
                        <div className="text-[11px] font-semibold text-[#5B4D72]">
                          {isSme ? 'Employer SA Obligor' : 'Active Applications'}
                        </div>
                        <div className="mt-1 font-mono-num text-base font-extrabold text-[#087F8C]">
                          {isSme ? formatKes(saExposure) : `${(profile360.applications || []).length} apps`}
                        </div>
                      </div>
                      <div className="rounded-xl border border-[#E6E0F0] bg-white p-3">
                        <div className="text-[11px] font-semibold text-[#5B4D72]">Documents Verified</div>
                        <div className="mt-1 text-base font-extrabold text-[#310264]">
                          {verifiedDocs} / {docs.length} docs
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-1 border-b border-[#E6E0F0] bg-white px-4 py-2">
                      {(
                        [
                          { id: 'overview', label: 'Overview & Governance', icon: Building2 },
                          { id: 'facilities', label: `Facilities (${facilities.length})`, icon: Landmark },
                          ...(isSme
                            ? [
                                {
                                  id: 'workforce',
                                  label: `Workforce & Advances (${(profile360.employees || []).length})`,
                                  icon: Users,
                                },
                              ]
                            : []),
                          { id: 'kyc', label: `KYC & Documents (${docs.length})`, icon: FileCheck2 },
                          { id: 'collateral', label: 'Collateral & Timeline', icon: CalendarClock },
                        ] as { id: SubTab360; label: string; icon: any }[]
                      ).map((t) => {
                        const Icon = t.icon;
                        return (
                          <button
                            key={t.id}
                            type="button"
                            onClick={() => setTab360(t.id)}
                            className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition ${
                              tab360 === t.id
                                ? 'bg-[#310264] text-white'
                                : 'text-[#5B4D72] hover:bg-[#FAF5FD]'
                            }`}
                          >
                            <Icon className="h-3.5 w-3.5" /> {t.label}
                          </button>
                        );
                      })}
                    </div>

                    <div className="p-5 text-xs">
                      {tab360 === 'overview' && (
                        <div className="grid gap-4 lg:grid-cols-2">
                          <div className="space-y-3 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-4">
                            <h3 className="font-bold text-[#310264]">
                              {isSme ? 'Employer Profile & Payroll Calendar' : 'Borrower Profile'}
                            </h3>
                            {isSme ? (
                              <div className="grid grid-cols-2 gap-2.5 text-[11px]">
                                <div>Trading Name: <strong>{entity.trading_name}</strong></div>
                                <div>County: <strong>{entity.county}</strong></div>
                                <div>Contact: <strong>{entity.primary_contact_name}</strong></div>
                                <div>Phone: <strong>{entity.primary_contact_phone}</strong></div>
                                <div>Payroll Day: <strong>Day {entity.payroll_day_of_month}</strong></div>
                                <div>Next Payroll: <strong className="text-[#F86805]">{entity.next_payroll_date}</strong></div>
                                <div>Salary Advance: <strong>{entity.salary_advance_enabled ? 'Enabled' : 'Disabled'}</strong></div>
                                <div>Payroll Financing: <strong>{entity.payroll_financing_enabled ? 'Enabled' : 'Disabled'}</strong></div>
                              </div>
                            ) : (
                              <div className="grid grid-cols-2 gap-2.5 text-[11px]">
                                <div>Email: <strong>{entity.email || 'N/A'}</strong></div>
                                <div>Address: <strong>{entity.address}</strong></div>
                                <div>KRA PIN: <strong>{entity.kra_pin || 'Pending'}</strong></div>
                                <div>Activity: <strong>{entity.business_activity || 'Not recorded'}</strong></div>
                              </div>
                            )}
                          </div>

                          {isSme ? (
                            <div className="space-y-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-4">
                              <h3 className="font-bold text-[#310264]">
                                Directors & Signatories ({(profile360.directors || []).length})
                              </h3>
                              {(profile360.directors || []).map((d: any) => (
                                <div key={d.id} className="flex items-center justify-between rounded-lg border border-[#E6E0F0] bg-white p-2.5">
                                  <span>
                                    <strong>{d.full_name}</strong> ({d.capacity})
                                  </span>
                                  <span className="font-mono-num font-bold text-[#310264]">
                                    {d.ownership_pct}%
                                  </span>
                                </div>
                              ))}
                                  <h4 className="pt-2 font-bold text-[#310264]">
                                    Linked Portal Users ({(profile360.portalUsers || []).length})
                                  </h4>
                                  {(profile360.portalUsers || []).length === 0 ? (
                                    <p className="text-[11px] text-[#5B4D72]">No portal user logins provisioned yet.</p>
                                  ) : (
                                    (profile360.portalUsers || []).map((pu: any) => (
                                      <div key={pu.id} className="flex items-center justify-between rounded-lg border border-[#E6E0F0] bg-white p-2">
                                        <span><strong>{pu.full_name}</strong> ({pu.email}) · {pu.status}
                                          {pu.created_by_user_id && <small className="block">Created by {pu.created_by_user_id} · {pu.created_by_portal}</small>}
                                        </span>
                                        <Badge tone="teal">{pu.role}</Badge>
                                      </div>
                                    ))
                                  )}
                                  <h4 className="pt-2 font-bold text-[#310264]">
                                    Branches & Sites ({(profile360.branches || []).length})
                                  </h4>
                              {(profile360.branches || []).map((b: any) => (
                                <div key={b.id} className="flex items-center justify-between rounded-lg border border-[#E6E0F0] bg-white p-2.5">
                                  <span>{b.branch_name} ({b.county})
                                    {b.created_by_user_id && <small className="block">Registered by {b.created_by_user_id} · {b.created_by_portal}</small>}
                                  </span>
                                  <Badge tone="purple">{b.branch_type}</Badge>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <div className="space-y-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-4">
                              <h3 className="font-bold text-[#310264]">Quick KYC & Risk Controls</h3>
                              <div className="flex flex-wrap gap-2">
                                {canApprove ? (
                                  (['VERIFIED', 'PENDING', 'REJECTED'] as const).map((st) => (
                                    <button
                                      key={st}
                                      type="button"
                                      onClick={async () => {
                                        try {
                                          await apiFetch(`/crm/individuals/${entity.id}`, {
                                            method: 'PATCH',
                                            body: JSON.stringify({ kycStatus: st }),
                                          });
                                          onNotify(`Updated ${entity.full_name} KYC status to ${st}.`);
                                          fetch360({ type: 'INDIVIDUAL', id: entity.id });
                                          onReload();
                                        } catch (ex: unknown) {
                                          onError(ex instanceof Error ? ex.message : 'Failed to update KYC status');
                                        }
                                      }}
                                      className={`rounded-lg px-3 py-1.5 text-[11px] font-semibold ${
                                        entity.kyc_status === st
                                          ? 'bg-[#310264] text-white'
                                          : 'border border-[#E6E0F0] bg-white text-[#310264]'
                                      }`}
                                    >
                                      Mark {st}
                                    </button>
                                  ))
                                ) : (
                                  <Badge tone={kycTone(entity.kyc_status)}>{entity.kyc_status}</Badge>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {tab360 === 'facilities' && (
                        <div className="space-y-3">
                          {facilities.length === 0 && (
                            <p className="text-[#5B4D72]">No active facilities yet for this customer.</p>
                          )}
                          {facilities.map((f: any) => (
                            <div
                              key={f.id}
                              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3.5"
                            >
                              <div>
                                <div className="font-bold text-[#310264]">
                                  {f.facility_no} • {f.product_family}
                                </div>
                                <div className="text-[11px] text-[#5B4D72]">
                                  Maturity: {f.maturity_date} • Status: {f.status}
                                </div>
                              </div>
                              <div className="text-right font-mono-num">
                                <div className="font-bold text-[#310264]">
                                  Limit: {formatKes(f.approved_limit_cents)}
                                </div>
                                <div className="font-bold text-[#F86805]">
                                  Outstanding: {formatKes(f.outstanding_principal_cents)}
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      {tab360 === 'workforce' && isSme && (
                        <div className="min-w-0 space-y-5">
                          <WorkforceActions key={entity.id+':actions'} company={entity.id} user={user} reload={onReload}/>
                          <Workforce360 key={entity.id} employees={profile360.employees || []} branches={profile360.branches || []}
                            preview={user?.isPreview} editable={canEdit}
                            onBranch={(id, branch) => setProfile360((prev: any) => prev?.sme?.id !== entity.id ? prev : ({
                              ...prev, employees: prev.employees.map((e: any) => e.id === id
                                ? { ...e, branch_id: branch?.id ?? null, branch_name: branch?.branch_name ?? null } : e),
                            }))} />
                          <div className="space-y-2">
                            <h3 id="company-advances" tabIndex={-1} className="font-bold text-[#310264]">
                              Salary Advances (Employer Obligor) ({(profile360.salaryAdvances || []).length})
                            </h3>
                            {(profile360.salaryAdvances || []).map((sa: any) => (
                              <div
                                key={sa.id}
                                className="flex flex-wrap items-center justify-between gap-2 [overflow-wrap:anywhere] rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3"
                              >
                                <div>
                                  <div className="font-bold text-[#310264]">{sa.employee_name}</div>
                                  <div className="text-[11px] text-[#5B4D72]">
                                    {sa.advance_no} • {sa.status}
                                  </div>
                                </div>
                                <div className="font-mono-num font-bold text-[#F86805]">
                                  {formatKes(sa.requested_amount_cents)}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {tab360 === 'kyc' && (
                        <div className="grid gap-4 lg:grid-cols-2">
                          <div className="space-y-2">
                            <h3 className="font-bold text-[#310264]">Submitted Documents ({docs.length})</h3>
                            {docs.map((d: any) => (
                              <div
                                key={d.id}
                                className="flex items-center justify-between rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3"
                              >
                                <div>
                                  <div className="font-bold text-[#310264]">{d.title}</div>
                                  <div className="text-[11px] text-[#5B4D72]">
                                    {d.doc_type} • {d.file_name}
                                  </div>
                                </div>
                                <div className="flex items-center gap-2">
                                  <Badge tone={kycTone(d.status)}>{d.status}</Badge>
                                  {canApprove && d.status !== 'VERIFIED' && (
                                    <button
                                      type="button"
                                      onClick={async () => {
                                        try {
                                          await apiFetch(`/crm/kyc/documents/${d.id}/verify`, {
                                            method: 'POST',
                                            body: JSON.stringify({ status: 'VERIFIED' }),
                                          });
                                          onNotify(`Document ${d.title} verified.`);
                                          fetch360(target360!);
                                          onReload();
                                        } catch (ex: unknown) {
                                          onError(ex instanceof Error ? ex.message : 'Failed to verify document');
                                        }
                                      }}
                                      className="rounded-lg bg-[#087F8C] px-2 py-1 text-[10px] font-bold text-white"
                                    >
                                      Verify
                                    </button>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                          <div className="space-y-2">
                            <h3 className="font-bold text-[#310264]">
                              External Registry Checks ({(profile360.checks || []).length})
                            </h3>
                            {(profile360.checks || []).map((c: any) => (
                              <div
                                key={c.id}
                                className="flex items-center justify-between rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3"
                              >
                                <div>
                                  <div className="font-bold text-[#310264]">{c.provider}</div>
                                  <div className="text-[11px] text-[#5B4D72]">{c.summary}</div>
                                </div>
                                <Badge tone="teal">{c.result_status}</Badge>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {tab360 === 'collateral' && (
                        <div className="grid gap-4 lg:grid-cols-2">
                          <div className="space-y-2">
                            <h3 className="font-bold text-[#310264]">
                              Pledged Assets & Infrastructure ({(profile360.assets || []).length})
                            </h3>
                            {(profile360.assets || []).length === 0 && (
                              <p className="text-[#5B4D72]">No registered collateral items.</p>
                            )}
                            {(profile360.assets || []).map((a: any) => (
                              <div
                                key={a.id}
                                className="flex items-center justify-between rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3"
                              >
                                <div>
                                  <div className="font-bold text-[#310264]">{a.title}</div>
                                  <div className="text-[11px] text-[#5B4D72]">
                                    {a.asset_category} • {a.pledgeable_legal_status}
                                  </div>
                                </div>
                                <div className="font-mono-num font-bold text-[#310264]">
                                  {formatKes(a.valuation_cents)}
                                </div>
                              </div>
                            ))}
                          </div>
                          <div className="space-y-2">
                            <h3 className="font-bold text-[#310264]">
                              Relationship Timeline & Cases ({(profile360.activities || []).length + (profile360.cases || []).length})
                            </h3>
                            {(profile360.cases || []).map((cs: any) => (
                              <div key={cs.id} className="rounded-xl border border-[#F86805]/30 bg-[#FFF7ED] p-3">
                                <div className="font-bold text-[#C84E00]">{cs.case_no} — {cs.subject}</div>
                                <div className="text-[11px] text-[#5B4D72]">{cs.status} • {cs.priority}</div>
                              </div>
                            ))}
                            {(profile360.activities || []).map((act: any) => (
                              <div key={act.id} className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3">
                                <div className="font-bold text-[#310264]">{act.subject}</div>
                                <div className="text-[11px] text-[#5B4D72]">{act.summary}</div>
                              </div>
                            ))}
                            {(profile360.receipts || []).map((rcp: any) => (
                              <div key={rcp.id} className="flex items-center justify-between rounded-xl border border-[#087F8C]/25 bg-[#F0FDFA] p-3">
                                <div>
                                  <div className="font-bold text-[#06636D]">{rcp.receipt_no} • {rcp.channel}</div>
                                  <div className="text-[11px] text-[#5B4D72]">{rcp.facility_no} • {rcp.value_date}</div>
                                </div>
                                <div className="font-mono-num font-bold text-[#06636D]">{formatKes(rcp.amount_cents)}</div>
                              </div>
                            ))}
                            {(profile360.auditTrail || []).slice(0, 6).map((ev: any) => (
                              <div key={ev.id} className="rounded-xl border border-[#E6E0F0] bg-white p-2.5">
                                <div className="flex items-center justify-between text-[11px] font-bold text-[#310264]">
                                  <span>{ev.action}</span>
                                  <span className="font-mono-num text-[10px] text-[#5B4D72]">{String(ev.created_at || '').slice(0, 16).replace('T', ' ')}</span>
                                </div>
                                <div className="text-[11px] text-[#5B4D72]">{ev.reason || ev.entity_type}</div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}
            </>
          )}
        </div>
      )}

      {/* ==================== MODALS ==================== */}
      <Modal
        open={!!editSmeModal}
        onClose={() => setEditSmeModal(null)}
        title={editSmeModal ? `Configure SME — ${editSmeModal.legal_name}` : ''}
      >
        {editSmeModal && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await apiFetch(`/crm/smes/${editSmeModal.id}`, {
                  method: 'PATCH',
                  body: JSON.stringify(editSmeForm),
                });
                setEditSmeModal(null);
                onNotify(`Updated ${editSmeModal.legal_name} programme & payroll settings.`);
                onReload();
                if (sub === 'customer360' && target360?.id === editSmeModal.id) {
                  fetch360({ type: 'SME', id: editSmeModal.id });
                }
              } catch (err: unknown) {
                onError(err instanceof Error ? err.message : 'Update failed');
              }
            }}
            className="space-y-3 text-xs"
          >
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Payroll Day</label>
                <NumberField
                  type="number"
                  min={1}
                  max={31}
                  value={editSmeForm.payrollDayOfMonth}
                  onChange={(e) =>
                    setEditSmeForm({ ...editSmeForm, payrollDayOfMonth: Number(e.target.value) })
                  }
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Next Payroll Date</label>
                <input
                  type="date"
                  value={editSmeForm.nextPayrollDate}
                  onChange={(e) => setEditSmeForm({ ...editSmeForm, nextPayrollDate: e.target.value })}
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                />
              </div>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="mb-1 block font-bold text-[#310264]">KYB Status</label>
                <select
                  value={editSmeForm.kybStatus}
                  onChange={(e) => setEditSmeForm({ ...editSmeForm, kybStatus: e.target.value })}
                  className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2"
                >
                  <option value="VERIFIED">VERIFIED</option>
                  <option value="PENDING">PENDING</option>
                  <option value="EXCEPTION">EXCEPTION</option>
                  <option value="REJECTED">REJECTED</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Risk Grade</label>
                <select
                  value={editSmeForm.riskGrade}
                  onChange={(e) => setEditSmeForm({ ...editSmeForm, riskGrade: e.target.value })}
                  className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2"
                >
                  <option value="A">A</option>
                  <option value="A-">A-</option>
                  <option value="B+">B+</option>
                  <option value="B">B</option>
                  <option value="C">C</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Lifecycle</label>
                <select
                  value={editSmeForm.status}
                  onChange={(e) => setEditSmeForm({ ...editSmeForm, status: e.target.value })}
                  className="w-full rounded-xl border border-[#E6E0F0] px-2.5 py-2"
                >
                  <option value="ACTIVE">ACTIVE</option>
                  <option value="ONBOARDING">ONBOARDING</option>
                  <option value="SUSPENDED">SUSPENDED</option>
                  <option value="CLOSED">CLOSED</option>
                </select>
              </div>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#310264]">Relationship Manager</label>
              <input
                value={editSmeForm.relationshipManager}
                onChange={(e) => setEditSmeForm({ ...editSmeForm, relationshipManager: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
              />
            </div>
            <label className="block font-bold">Borrower Type
              <select className="mt-1 block w-full rounded-xl border p-3" value={!editSmeForm.workingCapitalEnabled?'EMPLOYER':editSmeForm.salaryAdvanceEnabled||editSmeForm.payrollFinancingEnabled?'BOTH':'SME'}
                onChange={e=>setEditSmeForm({...editSmeForm,workingCapitalEnabled:e.target.value!=='EMPLOYER',salaryAdvanceEnabled:e.target.value!=='SME',payrollFinancingEnabled:e.target.value!=='SME'})}>
                <option value="SME">SME</option><option value="EMPLOYER">Employer</option><option value="BOTH">SME/Employer</option>
              </select>
            </label>
            <div className="flex flex-wrap gap-4 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3">
              <label className="flex items-center gap-2 font-semibold text-[#310264]">
                <input
                  type="checkbox"
                  checked={editSmeForm.salaryAdvanceEnabled}
                  onChange={(e) =>
                    setEditSmeForm({ ...editSmeForm, salaryAdvanceEnabled: e.target.checked })
                  }
                />
                Salary Advance Enabled
              </label>
              <label className="flex items-center gap-2 font-semibold text-[#310264]">
                <input
                  type="checkbox"
                  checked={editSmeForm.payrollFinancingEnabled}
                  onChange={(e) =>
                    setEditSmeForm({ ...editSmeForm, payrollFinancingEnabled: e.target.checked })
                  }
                />
                Payroll Financing Enabled
              </label>
            </div>
            <button type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">
              <CheckCircle2 className="mr-1.5 inline h-4 w-4" /> Save SME Settings
            </button>
          </form>
        )}
      </Modal>

      <Modal
        open={!!branchModalSme}
        onClose={() => setBranchModalSme(null)}
        title={branchModalSme ? `Add Branch / Site — ${branchModalSme.legal_name}` : ''}
      >
        {branchModalSme && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await apiFetch(`/crm/smes/${branchModalSme.id}/branches`, {
                  method: 'POST',
                  body: JSON.stringify(branchForm),
                });
                setBranchModalSme(null);
                setBranchForm({
                  branchName: '',
                  branchType: 'BRANCH',
                  county: '',
                  address: '',
                  gpsCoords: '',
                  contactPerson: '',
                  phone: '',
                  email: '',
                });
                onNotify(`Added branch/site to ${branchModalSme.legal_name}.`);
                onReload();
                if (sub === 'customer360' && target360?.id === branchModalSme.id) {
                  fetch360({ type: 'SME', id: branchModalSme.id });
                }
              } catch (err: unknown) {
                onError(err instanceof Error ? err.message : 'Failed to add branch');
              }
            }}
            className="space-y-3 text-xs"
          >
            {custData.smes.length > 1 && (
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Target SME Entity</label>
                <select
                  value={branchModalSme.id}
                  onChange={(e) => {
                    const found = custData.smes.find((s) => s.id === e.target.value);
                    if (found) setBranchModalSme(found);
                  }}
                  className="w-full rounded-xl border border-[#E6E0F0] bg-white px-3 py-2 font-semibold text-[#310264]"
                >
                  {custData.smes.map((s) => (
                    <option key={s.id} value={s.id}>{s.legal_name} ({s.county})</option>
                  ))}
                </select>
              </div>
            )}
            <input
              required
              placeholder="Branch / Site Name (e.g. Mombasa Road NOC)"
              value={branchForm.branchName}
              onChange={(e) => setBranchForm({ ...branchForm, branchName: e.target.value })}
              className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
            />
            <div className="grid grid-cols-2 gap-2">
              <select
                value={branchForm.branchType}
                onChange={(e) => setBranchForm({ ...branchForm, branchType: e.target.value })}
                className="rounded-xl border border-[#E6E0F0] px-3 py-2"
              >
                <option value="BRANCH">Regional Branch</option>
                <option value="HEAD_OFFICE">Head Office</option>
                <option value="DATA_CENTRE">Data Centre Hall</option>
                <option value="NOC">ISP NOC / PoP</option>
              </select>
              <input
                required
                placeholder="County"
                value={branchForm.county}
                onChange={(e) => setBranchForm({ ...branchForm, county: e.target.value })}
                className="rounded-xl border border-[#E6E0F0] px-3 py-2"
              />
            </div>
            <input
              required
              placeholder="Physical Address / Building"
              value={branchForm.address}
              onChange={(e) => setBranchForm({ ...branchForm, address: e.target.value })}
              className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                placeholder="GPS Coordinates (optional)"
                value={branchForm.gpsCoords}
                onChange={(e) => setBranchForm({ ...branchForm, gpsCoords: e.target.value })}
                className="rounded-xl border border-[#E6E0F0] px-3 py-2"
              />
              <input
                placeholder="Site Contact Person"
                value={branchForm.contactPerson}
                onChange={(e) => setBranchForm({ ...branchForm, contactPerson: e.target.value })}
                className="rounded-xl border border-[#E6E0F0] px-3 py-2"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                placeholder="Site Phone (optional)"
                value={branchForm.phone}
                onChange={(e) => setBranchForm({ ...branchForm, phone: e.target.value })}
                className="rounded-xl border border-[#E6E0F0] px-3 py-2"
              />
              <input
                type="email"
                placeholder="Site Email (optional)"
                value={branchForm.email}
                onChange={(e) => setBranchForm({ ...branchForm, email: e.target.value })}
                className="rounded-xl border border-[#E6E0F0] px-3 py-2"
              />
            </div>
            <button type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">
              Save Branch / Operating Site
            </button>
          </form>
        )}
      </Modal>

      <Modal
        open={!!directorModalSme}
        onClose={() => setDirectorModalSme(null)}
        title={directorModalSme ? `Add Director / Signatory — ${directorModalSme.legal_name}` : ''}
      >
        {directorModalSme && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await apiFetch(`/crm/smes/${directorModalSme.id}/directors`, {
                  method: 'POST',
                  body: JSON.stringify(directorForm),
                });
                setDirectorModalSme(null);
                setDirectorForm({
                  fullName: '',
                  nationalId: '',
                  capacity: 'DIRECTOR',
                  ownershipPct: 25,
                  phone: '',
                  email: '',
                  verified: false,
                });
                onNotify(`Added director/signatory to ${directorModalSme.legal_name}.`);
                onReload();
                if (sub === 'customer360' && target360?.id === directorModalSme.id) {
                  fetch360({ type: 'SME', id: directorModalSme.id });
                }
              } catch (err: unknown) {
                onError(err instanceof Error ? err.message : 'Failed to add director');
              }
            }}
            className="space-y-3 text-xs"
          >
            {custData.smes.length > 1 && (
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Target SME Entity</label>
                <select
                  value={directorModalSme.id}
                  onChange={(e) => {
                    const found = custData.smes.find((s) => s.id === e.target.value);
                    if (found) setDirectorModalSme(found);
                  }}
                  className="w-full rounded-xl border border-[#E6E0F0] bg-white px-3 py-2 font-semibold text-[#310264]"
                >
                  {custData.smes.map((s) => (
                    <option key={s.id} value={s.id}>{s.legal_name} ({s.county})</option>
                  ))}
                </select>
              </div>
            )}
            <input
              required
              placeholder="Full Name"
              value={directorForm.fullName}
              onChange={(e) => setDirectorForm({ ...directorForm, fullName: e.target.value })}
              className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                required
                placeholder="National ID / Passport"
                value={directorForm.nationalId}
                onChange={(e) => setDirectorForm({ ...directorForm, nationalId: e.target.value })}
                className="rounded-xl border border-[#E6E0F0] px-3 py-2"
              />
              <select
                value={directorForm.capacity}
                onChange={(e) => setDirectorForm({ ...directorForm, capacity: e.target.value as any })}
                className="rounded-xl border border-[#E6E0F0] px-3 py-2"
              >
                <option value="DIRECTOR">DIRECTOR</option>
                <option value="BENEFICIAL_OWNER">BENEFICIAL_OWNER</option>
                <option value="SIGNATORY">SIGNATORY</option>
                <option value="GUARANTOR">GUARANTOR</option>
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                placeholder="Phone (optional)"
                value={directorForm.phone}
                onChange={(e) => setDirectorForm({ ...directorForm, phone: e.target.value })}
                className="rounded-xl border border-[#E6E0F0] px-3 py-2"
              />
              <input
                type="email"
                placeholder="Email (optional)"
                value={directorForm.email}
                onChange={(e) => setDirectorForm({ ...directorForm, email: e.target.value })}
                className="rounded-xl border border-[#E6E0F0] px-3 py-2"
              />
            </div>
            <div className="grid grid-cols-2 items-center gap-2">
              <NumberField
                type="number"
                min={0}
                max={100}
                placeholder="Ownership %"
                value={directorForm.ownershipPct}
                onChange={(e) => setDirectorForm({ ...directorForm, ownershipPct: Number(e.target.value) })}
                className="rounded-xl border border-[#E6E0F0] px-3 py-2"
              />
              <label className="flex items-center gap-2 font-semibold text-[#310264]">
                <input
                  type="checkbox"
                  checked={directorForm.verified}
                  onChange={(e) => setDirectorForm({ ...directorForm, verified: e.target.checked })}
                />
                CR12 / IPRS Verified
              </label>
            </div>
            <button type="submit" className="rc-btn-orange w-full rounded-xl py-2.5 font-semibold">
              Save Director / Signatory
            </button>
          </form>
        )}
      </Modal>

      {/* In-Place Customer 360 Modal when triggered from SMEs or Individuals sub-modules */}
      <Modal
        open={drawer360Open && sub !== 'customer360'}
        onClose={() => setDrawer360Open(false)}
        title={
          profile360
            ? `Customer 360 — ${profile360.type === 'SME' ? profile360.sme?.legal_name : profile360.individual?.full_name}`
            : 'Loading Customer 360...'
        }
      >
        {loading360 || !profile360 ? (
          <div className="p-6 text-center text-xs text-[#5B4D72]">Loading unified 360 record...</div>
        ) : (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-2 gap-2.5">
              <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3">
                <div className="text-[10px] font-bold uppercase text-[#5B4D72]">Facilities</div>
                <div className="mt-1 font-mono-num text-sm font-extrabold text-[#310264]">
                  {(profile360.facilities || []).length} active
                </div>
              </div>
              <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3">
                <div className="text-[10px] font-bold uppercase text-[#5B4D72]">Portal Logins</div>
                <div className="mt-1 font-mono-num text-sm font-extrabold text-[#087F8C]">
                  {(profile360.portalUsers || []).length} provisioned
                </div>
              </div>
            </div>
            {profile360.type === 'SME' && <details className="rounded-xl border border-[#E6E0F0] p-3">
              <summary className="cursor-pointer py-2 font-bold text-[#310264]">Workforce ({profile360.employees?.length || 0})</summary>
              <Workforce360 key={profile360.sme.id} employees={profile360.employees || []} branches={profile360.branches || []} preview={user?.isPreview}/>
            </details>}
            {profile360.assessments && <details className="rounded-xl border p-3 text-xs">
              <summary className="cursor-pointer py-2 font-bold">Borrower assessments ({profile360.assessments.length})</summary>
              {profile360.assessments.map((r:any)=><article key={r.id} className="space-y-1 border-t py-3 [overflow-wrap:anywhere]">
                <strong>{r.assessment_no} · {r.is_provisional ? 'Provisional' : r.decision_status}</strong>
                <p>Created {r.created_at} · Actor {r.actor_id || 'unconfirmed'}</p>
                <p>CRB evidence · {r.bureau_id || 'unconfirmed'}</p>
                {r.sources ? JSON.parse(r.sources).map((d:any)=><p key={d.id}>{d.category} · {d.id} · SHA-256 {d.sha256}</p>) :
                  <p>Historical record without a document manifest.</p>}
              </article>)}
            </details>}
            {(profile360.portalUsers || []).length > 0 && (
              <div className="space-y-1.5">
                <div className="font-bold text-[#310264]">Linked Portal Accounts</div>
                {(profile360.portalUsers || []).map((u: any) => (
                  <div key={u.id} className="flex items-center justify-between rounded-lg border border-[#E6E0F0] bg-[#FAF8FD] px-3 py-2">
                    <span><strong>{u.full_name}</strong> • {u.email}</span>
                    <Badge tone="purple">{u.role}</Badge>
                  </div>
                ))}
              </div>
            )}
            {(profile360.facilities || []).length > 0 && (
              <div className="space-y-1.5">
                <div className="font-bold text-[#310264]">Facilities</div>
                {(profile360.facilities || []).map((f: any) => (
                  <div key={f.id} className="flex items-center justify-between rounded-lg border border-[#E6E0F0] bg-[#FAF8FD] px-3 py-2">
                    <span><strong>{f.facility_no}</strong> ({f.product_family})</span>
                    <span className="font-mono-num font-bold text-[#F86805]">{formatKes(f.outstanding_principal_cents)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
};
