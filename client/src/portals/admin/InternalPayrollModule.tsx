import { salaryLimitCents, manualSalaryLimit } from '../../../../server/src/domain/salaryBands';
import { SalaryBands } from '../../components/SalaryBands';
import { NumberField } from '../../components/common/NumberField';
import React, { useEffect, useMemo, useState } from 'react';
import { useInitiatorMayApprove } from '../../hooks/useApprovalControls';
import {
  Briefcase,
  Building2,
  Calculator,
  Calendar,
  CheckCircle2,
  Download,
  Edit3,
  FileText,
  Landmark,
  Play,
  Plus,
  Printer,
  RefreshCw,
  Search,
  ShieldCheck,
  UserPlus,
  Wallet,
  X,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';

export interface InternalPayrollPayload {
  staff: any[];
  advances: any[];
  payrollRuns: any[];
  remittances?: any[];
  staffChangeRequests?: Array<{
    id: string; staff_id: string; staff_no: string; full_name: string; summary_json: string; status: string;
    requested_by: string; requested_by_name: string; requested_at: string;
    decided_by_name?: string | null; decided_at?: string | null; decision_notes?: string | null;
  }>;
  summary?: {
    nssfMonthlyMaxCents: number;
    activeStaffCount: number;
    totalStaffCount: number;
    monthlyGrossCents: number;
    monthlyPayeCents: number;
    monthlyNssfCents: number;
    monthlyShifCents: number;
    monthlyAhlCents: number;
    monthlyStatutoryCents: number;
    monthlyNetBeforeAdvCents: number;
    openAdvancesCount: number;
    openAdvancesCents: number;
    settledAdvancesCount?: number;
    settledAdvancesCents?: number;
    totalAvailableAdvanceHeadroomCents?: number;
    pendingRemittancesCount: number;
    pendingRemittancesCents: number;
    paidRemittancesCount?: number;
    paidRemittancesCents?: number;
    gl2130BalanceCents: number;
    completedRunsCount: number;
  };
}

interface InternalPayrollModuleProps {
  activeNav?: string;
  hrData: InternalPayrollPayload;
  user?: AuthUser;
  onReload: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

function downloadCsv(filename: string, headers: string[], rows: Array<Array<string | number>>) {
  const esc = (value: string | number) => {
    const text = String(value ?? '');
    const cell = typeof value === 'string' && /^[=+@\-\t\r]/.test(text) ? "'" + text : text;
    return '"' + cell.replace(/"/g, '""') + '"';
  };
  const csv = [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))].join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function calculateKenyaPayrollPreview(grossKes: number, nssfMonthlyMaxCents: number) {
  const gross = Math.max(0, Math.round(grossKes * 100));
  if (gross === 0) {
    return {
      grossCents: 0,
      nssfCents: 0,
      shifCents: 0,
      ahlCents: 0,
      payeCents: 0,
      totalStatutoryCents: 0,
      netSalaryCents: 0,
      advanceCapCents: 0,
    };
  }
  const nssfCents = Math.min(nssfMonthlyMaxCents, Math.round(gross * 0.06));
  const shifCents = Math.max(300 * 100, Math.round(gross * 0.0275));
  const ahlCents = Math.round(gross * 0.015);
  const taxableKes = Math.max(0, gross - nssfCents - shifCents - ahlCents) / 100;
  let taxKes = 0;
  let rem = taxableKes;
  const bands: Array<[number, number]> = [
    [24000, 0.1],
    [8333, 0.25],
    [467667, 0.3],
    [300000, 0.325],
    [Infinity, 0.35],
  ];
  for (const [width, rate] of bands) {
    if (rem <= 0) break;
    const chunk = Math.min(rem, width);
    taxKes += chunk * rate;
    rem -= chunk;
  }
  const payeCents = Math.max(0, Math.round(taxKes * 100) - 2400 * 100);
  const totalStatutoryCents = nssfCents + shifCents + ahlCents + payeCents;
  const netSalaryCents = Math.max(0, gross - totalStatutoryCents);
  return {
    grossCents: gross,
    nssfCents,
    shifCents,
    ahlCents,
    payeCents,
    totalStatutoryCents,
    netSalaryCents,
    advanceCapCents: salaryLimitCents(netSalaryCents),
  };
}

const AUTHORITY_META: Record<string, { label: string; shortLabel: string; channel: string; dueRule: string }> = {
  KRA_PAYE: { label: 'KRA PAYE (Income Tax)', shortLabel: 'KRA PAYE', channel: 'KRA iTax / PRN', dueRule: '9th of following month' },
  NSSF: { label: 'NSSF (Tier I + II)', shortLabel: 'NSSF Tier I+II', channel: 'NSSF Employer Portal', dueRule: '9th of following month' },
  SHA_SHIF: { label: 'SHA SHIF (2.75%)', shortLabel: 'SHA SHIF (2.75%)', channel: 'SHA / eCitizen Portal', dueRule: '9th of following month' },
  KRA_AHL: { label: 'Affordable Housing Levy (1.5%)', shortLabel: 'Housing Levy 1.5%', channel: 'KRA iTax / AHL PRN', dueRule: '9th working day of following month' },
};

export const InternalPayrollModule: React.FC<InternalPayrollModuleProps> = ({
  activeNav,
  hrData,
  user,
  onReload,
  onNotify,
  onError,
}) => {
  const caps = user?.access?.capabilities;
  const canAdd = !user || Boolean(caps?.canAdd);
  const canEdit = !user || Boolean(caps?.canEdit);
  const canPay = !user || Boolean(caps?.canPay);
  const canApprove = !user || Boolean(caps?.canApprove);
  const rawSub = activeNav?.startsWith('hr:') ? activeNav.split(':')[1] : 'staff';
  const sub: 'staff' | 'advances' | 'payroll' | 'statutory' =
    rawSub === 'advances' || rawSub === 'payroll' || rawSub === 'statutory' ? rawSub : 'staff';

  const staff = hrData.staff || [];
  const advances = hrData.advances || [];
  const payrollRuns = hrData.payrollRuns || [];
  const remittances = hrData.remittances || [];
  const summary = hrData.summary;

  // Staff filters, compensation simulator & selection
  const [search, setSearch] = useState('');
  const [deptFilter, setDeptFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [selectedStaffId, setSelectedStaffId] = useState('');
  const [simGrossKes, setSimGrossKes] = useState<number>(150000);
  const [simExpanded, setSimExpanded] = useState(false);

  // Advances filters
  const [advFilter, setAdvFilter] = useState('ALL');
  const [advSearch, setAdvSearch] = useState('');

  // Payroll run state
  const [runPeriod, setRunPeriod] = useState(new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 7));
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);

  // Statutory filters
  const [statStatusFilter, setStatStatusFilter] = useState<'ALL' | 'PENDING' | 'PAID'>('ALL');
  const [statAuthorityFilter, setStatAuthorityFilter] = useState<string>('ALL');

  const [busyId, setBusyId] = useState<string | null>(null);

  // Modals
  const [staffModalOpen, setStaffModalOpen] = useState(false);
  const [editingStaff, setEditingStaff] = useState<any | null>(null);
  const [staffForm, setStaffForm] = useState({
    fullName: '',
    email: '',
    phone: '',
    nationalId: '',
    kraPin: '',
    department: 'Credit & Risk',
    jobTitle: 'Credit Analyst',
    payoutChannel: 'BANK' as 'BANK' | 'MPESA',
    bankName: 'KCB Bank Kenya',
    payoutAccount: '',
    grossSalaryKes: 120000,
    leaveBalanceDays: 21,
    status: 'ACTIVE' as 'ACTIVE' | 'ON_LEAVE' | 'SUSPENDED' | 'EXITED',
  });

  const [advanceRef, setAdvanceRef] = useState('');
  const [advModalOpen, setAdvModalOpen] = useState(false);
  const [advForm, setAdvForm] = useState({
    staffId: '',
    amountKes: 0,
    payoutChannel: 'BANK' as 'BANK' | 'MPESA',
    reason: 'Mid-month internal staff salary advance',
  });

  const [payslipModal, setPayslipModal] = useState<{ run: any; line: any } | null>(null);

  const [remitModal, setRemitModal] = useState<any | null>(null);
  const [bankRef, setBankRef] = useState('');
  const staffSelfOk = useInitiatorMayApprove('STAFF_PAY_CHANGE');
  const [remitRef, setRemitRef] = useState('');

  useEffect(() => {
    const active = staff.find((s) => s.status === 'ACTIVE' && s.available_advance_cents > 0);
    if (!advForm.staffId && active) {
      setAdvForm((prev) => ({ ...prev, staffId: active.id, payoutChannel: active.payout_channel }));
    }
  }, [staff, advForm.staffId]);

  const departments = useMemo(() => {
    const map = new Map<string, { name: string; count: number; grossCents: number; netCents: number }>();
    staff.forEach((m) => {
      const dept = m.department || 'Unassigned';
      const cur = map.get(dept) || { name: dept, count: 0, grossCents: 0, netCents: 0 };
      cur.count += 1;
      if (m.status === 'ACTIVE') {
        cur.grossCents += Number(m.gross_salary_cents || 0);
        cur.netCents += Number(m.net_salary_cents || 0);
      }
      map.set(dept, cur);
    });
    return Array.from(map.values()).sort((a, b) => b.grossCents - a.grossCents);
  }, [staff]);

  const filteredStaff = useMemo(() => {
    const q = search.trim().toLowerCase();
    return staff.filter((s) => {
      if (deptFilter !== 'ALL' && s.department !== deptFilter) return false;
      if (statusFilter !== 'ALL' && s.status !== statusFilter) return false;
      if (q && !`${s.staff_no} ${s.full_name} ${s.department} ${s.job_title} ${s.kra_pin || ''}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [staff, search, deptFilter, statusFilter]);

  const selectedStaff = useMemo(
    () => filteredStaff.find((s) => s.id === selectedStaffId) || filteredStaff[0] || null,
    [filteredStaff, selectedStaffId]
  );

  const selectedAdvStaff = useMemo(
    () => staff.find((s) => s.id === advForm.staffId && s.status === 'ACTIVE') || null,
    [staff, advForm.staffId]
  );

  const filteredAdvances = useMemo(() => {
    const q = advSearch.trim().toLowerCase();
    return advances.filter((a) => {
      if (advFilter !== 'ALL' && a.status !== advFilter) return false;
      if (q && !`${a.advance_no} ${a.staff_name || ''} ${a.staff_no || ''} ${a.department || ''}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [advances, advFilter, advSearch]);

  const activePreviewRows = useMemo(() => {
    const period = sub === 'payroll' ? runPeriod : new Date(Date.now() + 3*3600_000).toISOString().slice(0,7);
    const cap = (period < '2025-02' ? 2160 : period < '2026-02' ? 4320 : 6480)*100;
    const eligibleAdvances = advances.filter(a => a.status==='DISBURSED' && String(a.disbursement_date || a.requested_at).slice(0,7)<=period)
      .sort((a,b) => String(a.requested_at).localeCompare(String(b.requested_at)) || String(a.id).localeCompare(String(b.id)));
    return staff.filter(s => s.status==='ACTIVE' && (!s.registered_at || s.registered_at.slice(0,7)<=period)).map(s => {
      const calc = calculateKenyaPayrollPreview(Number(s.gross_salary_cents)/100, cap);
      let remaining = calc.netSalaryCents;
      for (const advance of eligibleAdvances) {
        if (advance.staff_id === s.id && advance.requested_amount_cents > 0 && advance.requested_amount_cents <= remaining) remaining -= advance.requested_amount_cents;
      }
      return {...s, paye_cents:calc.payeCents, nssf_cents:calc.nssfCents, shif_cents:calc.shifCents,
        ahl_cents:calc.ahlCents, statutory_deductions_cents:calc.totalStatutoryCents, net_salary_cents:calc.netSalaryCents,
        advance_deduction_cents:calc.netSalaryCents-remaining, final_net_payout_cents:remaining};
    });
  }, [staff, advances, runPeriod, sub]);

  const totals = useMemo(() => {
    const gross = activePreviewRows.reduce((s, r) => s + Number(r.gross_salary_cents || 0), 0);
    const statutory = activePreviewRows.reduce((s, r) => s + Number(r.statutory_deductions_cents || 0), 0);
    const netBeforeAdv = activePreviewRows.reduce((s, r) => s + Number(r.net_salary_cents || 0), 0);
    const openAdv = activePreviewRows.reduce((s, r) => s + Number(r.advance_deduction_cents || 0), 0);
    const finalNetPayout = Math.max(0, netBeforeAdv - openAdv);
    const totalHeadroom =
      summary?.totalAvailableAdvanceHeadroomCents ??
      activePreviewRows.reduce((s, r) => s + Number(r.available_advance_cents || 0), 0);
    const settledAdvs = advances.filter((a) => a.status === 'DEDUCTED_IN_PAYROLL');
    const settledAdvCount = summary?.settledAdvancesCount ?? settledAdvs.length;
    const settledAdvCents =
      summary?.settledAdvancesCents ??
      settledAdvs.reduce((s, a) => s + Number(a.requested_amount_cents || 0), 0);
    const avgLeave =
      staff.length > 0
        ? Math.round((staff.reduce((s, m) => s + Number(m.leave_balance_days ?? 0), 0) / staff.length) * 10) / 10
        : 0;
    const onLeaveCount = staff.filter((m) => m.status === 'ON_LEAVE').length;

    return {
      activeCount: activePreviewRows.length,
      gross,
      paye: activePreviewRows.reduce((s, r) => s + Number(r.paye_cents || 0), 0),
      nssf: activePreviewRows.reduce((s, r) => s + Number(r.nssf_cents || 0), 0),
      shif: activePreviewRows.reduce((s, r) => s + Number(r.shif_cents || 0), 0),
      ahl: activePreviewRows.reduce((s, r) => s + Number(r.ahl_cents || 0), 0),
      statutory,
      netBeforeAdv,
      openAdvCount: summary?.openAdvancesCount ?? advances.filter((a) => a.status === 'DISBURSED').length,
      openAdvCents: openAdv,
      settledAdvCount,
      settledAdvCents,
      totalHeadroom,
      finalNetPayout,
      avgLeave,
      onLeaveCount,
    };
  }, [summary, activePreviewRows, advances, staff]);

  const authoritySummary = useMemo(() => {
    const keys = ['KRA_PAYE', 'NSSF', 'SHA_SHIF', 'KRA_AHL'];
    return keys.map((auth) => {
      const items = remittances.filter((r) => r.authority === auth);
      const pendingCents = items.filter((r) => r.status === 'PENDING').reduce((s, r) => s + Number(r.amount_cents || 0), 0);
      const paidCents = items.filter((r) => r.status === 'PAID').reduce((s, r) => s + Number(r.amount_cents || 0), 0);
      const pendingCount = items.filter((r) => r.status === 'PENDING').length;
      return {
        authority: auth,
        ...AUTHORITY_META[auth],
        pendingCents,
        paidCents,
        pendingCount,
      };
    });
  }, [remittances]);

  const filteredRemittances = useMemo(() => {
    return remittances.filter((r) => {
      if (statStatusFilter !== 'ALL' && r.status !== statStatusFilter) return false;
      if (statAuthorityFilter !== 'ALL' && r.authority !== statAuthorityFilter) return false;
      return true;
    });
  }, [remittances, statStatusFilter, statAuthorityFilter]);

  const nssfMonthlyMaxCents = summary?.nssfMonthlyMaxCents ?? 648000;
  const simPreview = useMemo(() => calculateKenyaPayrollPreview(simGrossKes, nssfMonthlyMaxCents), [simGrossKes, nssfMonthlyMaxCents]);
  const existingPeriodRun = useMemo(() => payrollRuns.find((r) => r.period_label === runPeriod) || null, [payrollRuns, runPeriod]);

  const decideStaffChange = (requestId: string, decision: 'APPROVE' | 'REJECT') =>
    runAction('staff-change-' + requestId, async () => {
      let notes = '';
      if (decision === 'REJECT') {
        notes = (window.prompt('Reason for rejecting this change') || '').trim();
        if (!notes) return;
      }
      const res = await apiFetch<{ pendingApproval?: boolean; message?: string }>(`/operations/internal-hr/staff-changes/${requestId}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision, notes: notes || undefined }),
      });
      onNotify(res?.pendingApproval ? res.message || 'Approval recorded.' : decision === 'APPROVE' ? 'Change approved and applied to the payroll profile.' : 'Change rejected. The payroll profile is unchanged.');
      onReload();
    });
  const changeLabel: Record<string, string> = { grossSalaryKes: 'Gross salary (KES)', payoutChannel: 'Payout channel', payoutAccount: 'Payout account', bankName: 'Bank' };
  const pendingStaffChanges = (hrData.staffChangeRequests || []).filter((r) => r.status === 'PENDING');

  const runAction = async (id: string, fn: () => Promise<void>) => {
    setBusyId(id);
    try {
      await fn();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Operation failed');
    } finally {
      setBusyId(null);
    }
  };

  const openAddStaff = (presetGrossKes?: number) => {
    setEditingStaff(null);
    setStaffForm({
      fullName: '',
      email: '',
      phone: '',
      nationalId: '',
      kraPin: '',
      department: 'Credit & Risk',
      jobTitle: 'Credit Analyst',
      payoutChannel: 'BANK',
      bankName: 'KCB Bank Kenya',
      payoutAccount: '',
      grossSalaryKes: presetGrossKes || 120000,
      leaveBalanceDays: 21,
      status: 'ACTIVE',
    });
    setStaffModalOpen(true);
  };

  const openEditStaff = (s: any) => {
    setEditingStaff(s);
    setStaffForm({
      fullName: s.full_name || '',
      email: s.email || '',
      phone: s.phone || '',
      nationalId: s.national_id || '',
      kraPin: s.kra_pin || '',
      department: s.department || '',
      jobTitle: s.job_title || '',
      payoutChannel: (s.payout_channel || 'BANK') as 'BANK' | 'MPESA',
      bankName: s.bank_name || '',
      payoutAccount: s.payout_account || '',
      grossSalaryKes: Number(s.gross_salary_cents || 0) / 100,
      leaveBalanceDays: Number(s.leave_balance_days ?? 21),
      status: (s.status || 'ACTIVE') as any,
    });
    setStaffModalOpen(true);
  };

  const handleSaveStaff = async (e: React.FormEvent) => {
    e.preventDefault();
    await runAction('save-staff', async () => {
      if (editingStaff) {
        const res = await apiFetch<{ pendingApproval?: boolean }>(`/operations/internal-hr/staff/${editingStaff.id}`, {
          method: 'PATCH',
          body: JSON.stringify(staffForm),
        });
        onNotify(res?.pendingApproval
          ? `Pay or payout-account change for ${staffForm.fullName} submitted. A different approver must approve it before it takes effect.`
          : `Updated ${staffForm.fullName} & recalculated Kenya statutory deductions.`);
      } else {
        const res = await apiFetch<{ staffMember: any }>('/operations/internal-hr/staff', {
          method: 'POST',
          body: JSON.stringify(staffForm),
        });
        if (res.staffMember?.id) setSelectedStaffId(res.staffMember.id);
        onNotify(`Onboarded internal staff member ${staffForm.fullName}.`);
      }
      setStaffModalOpen(false);
      onReload();
    });
  };

  const handleDisburseAdvance = async (e: React.FormEvent) => {
    e.preventDefault();
    await runAction('disburse-adv', async () => {
      const res = await apiFetch<{ advance: any }>('/operations/internal-hr/advances', {
        method: 'POST',
        body: JSON.stringify({ ...advForm, providerRef: advanceRef.trim() }),
      });
      setAdvModalOpen(false);
      onNotify(
        `Disbursed Internal Staff Advance ${res.advance.advance_no} (${formatKes(res.advance.net_payout_cents)}, net after a ${formatKes(res.advance.fee_cents)} fee).`
      );
      onReload();
    });
  };

  const handleExecutePayrollRun = async () => {
    const historical = runPeriod < new Date(Date.now() + 3*3600_000).toISOString().slice(0,7);
    if (historical && !window.confirm('Confirm that the displayed current salaries and active roster are correct for '+runPeriod+'. Historical employment changes are unavailable.')) return;
    await runAction('run-payroll', async () => {
      const res = await apiFetch<{ payrollRun: any; nettedAdvancesCount: number }>('/operations/internal-hr/payroll-runs', {
        method: 'POST',
        body: JSON.stringify({ periodLabel: runPeriod, reviewedHistoricalRoster: historical }),
      });
      if (res.payrollRun?.id) setExpandedRunId(res.payrollRun.id);
      onNotify(
        `Executed Internal Payroll Run ${res.payrollRun.run_no} (netted ${res.nettedAdvancesCount} advance(s), generated payslips & statutory liabilities).`
      );
      onReload();
    });
  };

  const handlePayRemittance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!remitModal) return;
    await runAction(remitModal.id, async () => {
      await apiFetch(`/operations/internal-hr/remittances/${remitModal.id}/pay`, {
        method: 'POST',
        body: JSON.stringify({ referenceNo: remitRef, statementRef: bankRef }),
      });
      setRemitModal(null);
      setRemitRef('');
      onNotify(`Remitted ${remitModal.authority} (${remitModal.period_label}) & posted DR 2130 / CR 1010 GL journal.`);
      onReload();
    });
  };

  const exportStaffCsv = () => {
    downloadCsv(
      'ritch-capital-internal-staff-roll.csv',
      ['Staff No', 'Full Name', 'Department', 'Job Title', 'Status', 'KRA PIN', 'Gross (KES)', 'PAYE (KES)', 'NSSF (KES)', 'SHIF (KES)', 'AHL (KES)', 'Net Pay (KES)', 'Leave Days'],
      filteredStaff.map((s) => [
        s.staff_no,
        s.full_name,
        s.department,
        s.job_title,
        s.status,
        s.kra_pin || '',
        (Number(s.gross_salary_cents || 0) / 100).toFixed(2),
        (Number(s.paye_cents || 0) / 100).toFixed(2),
        (Number(s.nssf_cents || 0) / 100).toFixed(2),
        (Number(s.shif_cents || 0) / 100).toFixed(2),
        (Number(s.ahl_cents || 0) / 100).toFixed(2),
        (Number(s.net_salary_cents || 0) / 100).toFixed(2),
        s.leave_balance_days ?? 0,
      ])
    );
  };

  const exportAdvancesCsv = () => {
    downloadCsv(
      'ritch-capital-internal-staff-advances.csv',
      ['Advance No', 'Staff No', 'Staff Name', 'Department', 'Channel', 'Net Snapshot (KES)', 'Limit at issue (KES)', 'Gross (KES)', 'Fee (KES)', 'Disbursed (KES)', 'Status', 'Run No', 'Payment Reference'],
      filteredAdvances.map((a) => [
        a.advance_no,
        a.staff_no || '',
        a.staff_name || '',
        a.department || '',
        a.payout_channel || 'BANK',
        (Number(a.net_salary_snapshot_cents || 0) / 100).toFixed(2),
        (Number(a.one_third_limit_cents || 0) / 100).toFixed(2),
        (Number(a.requested_amount_cents)/100).toFixed(2),
        (Number(a.fee_cents)/100).toFixed(2),
        (Number(a.net_payout_cents || 0) / 100).toFixed(2),
        a.status,
        a.payroll_run_no || '',
        a.provider_ref || '',
      ])
    );
  };

  const exportBankEftCsv = (run: any) => {
    downloadCsv(
      `ritch-capital-internal-eft-${run.run_no}.csv`,
      ['Staff No', 'Full Name', 'KRA PIN', 'Channel', 'Bank', 'Account', 'Gross (KES)', 'Statutory (KES)', 'Advance Netted (KES)', 'Net Payout (KES)'],
      (run.lines || []).filter((l: any) => l.payout_channel === 'BANK' && l.net_payout_cents > 0 && !l.settlement_ref && ['ACCRUED','PARTIALLY_PAID'].includes(run.status)).map((l: any) => [
        l.staff_no,
        l.full_name,
        l.kra_pin || '',
        l.payout_channel,
        l.bank_name || '',
        l.payout_account || '',
        (l.gross_salary_cents / 100).toFixed(2),
        (l.statutory_deductions_cents / 100).toFixed(2),
        (l.advance_deduction_cents / 100).toFixed(2),
        (l.net_payout_cents / 100).toFixed(2),
      ])
    );
  };

  const exportStatutoryCsv = () => {
    downloadCsv(
      `ritch-capital-kenya-statutory-remittances.csv`,
      ['Run No', 'Period', 'Authority', 'Payment target', 'Amount (KES)', 'Status', 'Payment Ref', 'Paid By'],
      filteredRemittances.map((r) => [
        r.run_no || '',
        r.period_label,
        r.authority,
        r.due_date,
        (r.amount_cents / 100).toFixed(2),
        r.status,
        r.reference_no || '',
        r.paid_by || '',
      ])
    );
  };

  const paidRemitsCount = summary?.paidRemittancesCount ?? remittances.filter((r) => r.status === 'PAID').length;
  const paidRemitsCents =
    summary?.paidRemittancesCents ??
    remittances.filter((r) => r.status === 'PAID').reduce((s, r) => s + Number(r.amount_cents || 0), 0);

  const kraPendingCents = authoritySummary
    .filter((a) => a.authority === 'KRA_PAYE' || a.authority === 'KRA_AHL')
    .reduce((s, a) => s + a.pendingCents, 0);
  const socialPendingCents = authoritySummary
    .filter((a) => a.authority === 'NSSF' || a.authority === 'SHA_SHIF')
    .reduce((s, a) => s + a.pendingCents, 0);

  return (
    <div className="space-y-6">
      {/* ===================================================================== */}
      {/* SUBMODULE 1: STAFF & COMPENSATION (hr:staff)                          */}
      {/* ===================================================================== */}
      {sub === 'staff' && (
        <div className="space-y-5">
          {pendingStaffChanges.length > 0 && (
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4">
              <h3 className="text-sm font-bold text-amber-900">Pay and payout-account changes awaiting a second approver</h3>
              <p className="mt-0.5 text-xs text-amber-800">These changes are not applied until a different approver approves them. Payroll cannot run while any are pending.</p>
              <div className="mt-3 space-y-2">
                {pendingStaffChanges.map((r) => {
                  let changes: Record<string, { from: unknown; to: unknown }> = {};
                  try { changes = JSON.parse(r.summary_json); } catch { changes = {}; }
                  const mine = user?.userId === r.requested_by && !staffSelfOk;
                  return (
                    <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-100 bg-white p-3">
                      <div className="min-w-0 text-xs text-slate-700">
                        <div className="font-semibold text-slate-900">{r.full_name} <span className="font-mono text-slate-500">{r.staff_no}</span></div>
                        {Object.entries(changes).map(([k, v]) => (
                          <div key={k}>{changeLabel[k] || k}: <span className="text-slate-500">{String(v.from || '—')}</span> → <span className="font-semibold">{String(v.to || '—')}</span></div>
                        ))}
                        <div className="text-[11px] text-slate-500">Requested by {r.requested_by_name} · {String(r.requested_at).slice(0, 16).replace('T', ' ')}</div>
                      </div>
                      {mine ? (
                        <span className="text-xs font-semibold text-amber-700">Waiting for another approver</span>
                      ) : canApprove ? (
                        <div className="flex gap-2">
                          <button type="button" disabled={busyId === 'staff-change-' + r.id} onClick={() => decideStaffChange(r.id, 'APPROVE')}
                            className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">Approve</button>
                          <button type="button" disabled={busyId === 'staff-change-' + r.id} onClick={() => decideStaffChange(r.id, 'REJECT')}
                            className="rounded-lg border border-rose-200 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50">Reject</button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          <div className="rounded-2xl bg-gradient-to-r from-[#310264] via-[#4A0580] to-[#9403AC] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                  <Briefcase className="h-3.5 w-3.5" />
                  MKASH Internal HR — Isolated from External SME Payroll
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Staff Directory, Kenya Compensation Structure &amp; Leave Dossier
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Manage MKASH employees, statutory PAYE/NSSF/SHIF/AHL waterfalls, departmental budgets, and offer salary simulations.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canAdd && (
                  <button
                    type="button"
                    onClick={() => openAddStaff()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#E05C00]"
                  >
                    <UserPlus className="h-3.5 w-3.5" /> Onboard Internal Staff
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setSimExpanded(!simExpanded)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Calculator className="h-3.5 w-3.5" /> {simExpanded ? 'Hide Calculator' : 'Salary Calculator'}
                </button>
                <button
                  type="button"
                  onClick={exportStaffCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> Export Staff Roll CSV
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

          {/* Staff-Only 4-Card KPI Strip */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Active Internal Headcount</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#310264]">
                {totals.activeCount} <span className="text-xs font-semibold text-[#5B4D72]">/ {staff.length} staff</span>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">{departments.length} departments active</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Monthly Gross Roll</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#9403AC]">{formatKes(totals.gross)}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Before statutory &amp; advance deductions</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Monthly Net Take-Home</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#087F8C]">{formatKes(totals.netBeforeAdv)}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Total Statutory: −{formatKes(totals.statutory)}</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Leave Pool &amp; Away</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#310264]">
                {totals.avgLeave} <span className="text-xs font-semibold text-[#5B4D72]">avg days</span>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">{totals.onLeaveCount} staff currently on leave</div>
            </div>
          </div>

          {/* Interactive Kenya Gross-to-Net Compensation Simulator */}
          {simExpanded && (
            <div className="rounded-2xl border border-[#9403AC]/30 bg-gradient-to-br from-[#FAF5FF] to-white p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2 text-xs font-extrabold text-[#310264]">
                    <Calculator className="h-4 w-4 text-[#9403AC]" />
                    Kenya Statutory Gross-to-Net Salary &amp; Offer Simulator
                  </div>
                  <p className="text-[11px] text-[#5B4D72]">
                    Uses live KRA PAYE bands (after KES 2,400 relief), NSSF Tier I+II (max {formatKes(nssfMonthlyMaxCents)}), SHA SHIF (2.75%), and AHL (1.5%).
                  </p>
                </div>
                {canAdd && (
                  <button
                    type="button"
                    onClick={() => openAddStaff(simGrossKes)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#310264] px-3.5 py-2 text-xs font-bold text-white hover:bg-[#4A0580]"
                  >
                    <UserPlus className="h-3.5 w-3.5" /> Onboard Staff at KES {simGrossKes.toLocaleString()}
                  </button>
                )}
              </div>
              <div className="grid gap-3 sm:grid-cols-6 items-center text-xs">
                <div className="sm:col-span-2">
                  <label className="mb-1 block font-bold text-[#310264]">Proposed Gross Salary (KES)</label>
                  <NumberField
                    type="number"
                    min={1000}
                    step={0.01}
                    value={simGrossKes}
                    onChange={(e) => setSimGrossKes(Number(e.target.value))}
                    className="w-full rounded-xl border border-[#E6E0F0] bg-white px-3 py-2 font-mono-num font-bold text-[#310264]"
                  />
                </div>
                <div className="rounded-xl border border-[#E6E0F0] bg-white p-2.5 font-mono-num">
                  <div className="font-sans text-[10px] text-[#5B4D72]">NSSF / SHIF / AHL</div>
                  <div className="font-bold text-[#A30653]">
                    −{formatKes(simPreview.nssfCents + simPreview.shifCents + simPreview.ahlCents)}
                  </div>
                </div>
                <div className="rounded-xl border border-[#E6E0F0] bg-white p-2.5 font-mono-num">
                  <div className="font-sans text-[10px] text-[#5B4D72]">KRA PAYE</div>
                  <div className="font-bold text-[#A30653]">−{formatKes(simPreview.payeCents)}</div>
                </div>
                <div className="rounded-xl border border-[#087F8C]/30 bg-[#F0FDFA] p-2.5 font-mono-num">
                  <div className="font-sans text-[10px] text-[#06636D]">Net Take-Home</div>
                  <div className="font-extrabold text-[#087F8C]">{formatKes(simPreview.netSalaryCents)}</div>
                </div>
                <div className="rounded-xl border border-[#F86805]/30 bg-[#FFF7ED] p-2.5 font-mono-num">
                  <div className="font-sans text-[10px] text-[#F86805]">Advance Cap</div>
                  <div className="font-extrabold text-[#F86805]">{manualSalaryLimit(simPreview.netSalaryCents)?'Manual limit':formatKes(simPreview.advanceCapCents)}</div>
                </div>
              </div>
            </div>
          )}

          {/* Departmental Payroll Distribution Strip */}
          {departments.length > 0 && (
            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
              {departments.map((d) => {
                const active = deptFilter === d.name;
                return (
                  <button
                    key={d.name}
                    type="button"
                    onClick={() => setDeptFilter(active ? 'ALL' : d.name)}
                    className={`rounded-2xl border p-3.5 text-left transition ${
                      active ? 'border-[#9403AC] bg-[#FAF5FF] ring-1 ring-[#9403AC]/30' : 'border-[#E6E0F0] bg-white hover:border-[#9403AC]/50'
                    }`}
                  >
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-bold text-[#310264]">{d.name}</span>
                      <Badge tone="purple">{d.count} staff</Badge>
                    </div>
                    <div className="mt-1.5 font-mono-num text-sm font-extrabold text-[#1A0D2E]">{formatKes(d.grossCents)}</div>
                    <div className="text-[10px] text-[#5B4D72]">Net roll: {formatKes(d.netCents)}</div>
                  </button>
                );
              })}
            </div>
          )}

          {/* Search & Status Filters */}
          <div className="flex flex-wrap items-center gap-2.5 rounded-2xl border border-[#E6E0F0] bg-white p-3.5 text-xs">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search staff no, name, title, KRA PIN..."
                className="w-full rounded-xl border border-[#E6E0F0] py-2 pl-8 pr-3 text-xs focus:border-[#9403AC] focus:outline-none"
              />
            </div>
            <select
              value={deptFilter}
              onChange={(e) => setDeptFilter(e.target.value)}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2 text-xs"
            >
              <option value="ALL">All Departments</option>
              {departments.map((d) => (
                <option key={d.name} value={d.name}>{d.name}</option>
              ))}
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="rounded-xl border border-[#E6E0F0] px-3 py-2 text-xs"
            >
              <option value="ALL">All Statuses</option>
              <option value="ONBOARDING">Onboarding</option>
              <option value="ACTIVE">Active</option>
              <option value="ON_LEAVE">On Leave</option>
              <option value="SUSPENDED">Suspended</option>
              <option value="EXITED">Exited</option>
            </select>
          </div>

          <div className="grid gap-5 lg:grid-cols-12">
            {/* Left 7 Cols: Staff Cards */}
            <div className="lg:col-span-7 space-y-2.5">
              {filteredStaff.map((s) => {
                const isSel = selectedStaff?.id === s.id;
                const cap = Number(s.salary_limit_cents ?? 0);
                const used = Number(s.active_advance_cents || 0);
                const utilPct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0;
                return (
                  <div
                    key={s.id}
                    onClick={() => setSelectedStaffId(s.id)}
                    className={`cursor-pointer rounded-2xl border p-4 text-xs transition ${
                      isSel
                        ? 'border-[#9403AC] bg-[#FAF5FF] shadow-xs ring-1 ring-[#9403AC]/30'
                        : 'border-[#E6E0F0] bg-white hover:border-[#9403AC]/50'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono-num font-bold text-[#9403AC]">{s.staff_no}</span>
                        <span className="text-sm font-extrabold text-[#310264]">{s.full_name}</span>
                        <Badge tone={s.status === 'ACTIVE' ? 'teal' : s.status === 'ON_LEAVE' ? 'gold' : 'magenta'}>
                          {s.status}
                        </Badge>
                      </div>
                      <span className="font-mono-num text-[11px] text-[#5B4D72]">
                        {s.kra_pin ? `KRA: ${s.kra_pin}` : 'KRA PIN Missing'}
                      </span>
                    </div>

                    <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px] text-[#5B4D72]">
                      <span className="inline-flex items-center gap-1"><Building2 className="h-3 w-3" /> {s.department} · {s.job_title}</span>
                      {s.registration_status && <span className="font-bold text-[#720872]">{s.registration_status} · Payroll pending</span>}
                      <span>Leave: <strong className="text-[#310264]">{s.leave_balance_days} days</strong></span>
                    </div>

                    <div className="mt-3 grid grid-cols-3 gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-2.5 font-mono-num text-[11px]">
                      <div>
                        <div className="font-sans text-[10px] text-[#5B4D72]">Gross Salary</div>
                        <div className="font-bold text-[#1A0D2E]">{formatKes(s.gross_salary_cents)}</div>
                      </div>
                      <div>
                        <div className="font-sans text-[10px] text-[#5B4D72]">Kenya Statutory</div>
                        <div className="font-bold text-[#A30653]">−{formatKes(s.statutory_deductions_cents)}</div>
                      </div>
                      <div className="text-right">
                        <div className="font-sans text-[10px] text-[#5B4D72]">Monthly Net Pay</div>
                        <div className="font-extrabold text-[#087F8C]">{formatKes(s.net_salary_cents)}</div>
                      </div>
                    </div>

                    <div className="mt-2.5 space-y-1">
                      <div className="flex justify-between text-[10px] text-[#5B4D72]">
                        <span>Advance Cap Utilization ({utilPct}%)</span>
                        <span className="font-mono-num font-bold text-[#087F8C]">
                          Avail: {formatKes(s.available_advance_cents)} / {formatKes(cap)}
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
                        <div
                          className={`h-full rounded-full ${utilPct >= 90 ? 'bg-[#A30653]' : utilPct > 0 ? 'bg-[#F86805]' : 'bg-[#087F8C]'}`}
                          style={{ width: `${utilPct}%` }}
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Right 5 Cols: Staff Compensation & Statutory Inspector */}
            <div className="lg:col-span-5">
              {selectedStaff ? (
                <div className="sticky top-4 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-4 text-xs shadow-xs">
                  <div className="flex items-start justify-between gap-2 border-b border-[#E6E0F0] pb-3">
                    <div>
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono-num font-bold text-[#9403AC]">{selectedStaff.staff_no}</span>
                        <Badge tone={selectedStaff.status === 'ACTIVE' ? 'teal' : 'magenta'}>{selectedStaff.status}</Badge>
                      </div>
                      <h2 className="mt-1 text-base font-extrabold text-[#310264]">{selectedStaff.full_name}</h2>
                      <div className="text-[11px] text-[#5B4D72]">{selectedStaff.department} · {selectedStaff.job_title}</div>
                    </div>
                    {canEdit && !selectedStaff.registration_status && <button
                      type="button"
                      onClick={() => openEditStaff(selectedStaff)}
                      className="inline-flex items-center gap-1 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3 py-1.5 font-semibold text-[#310264] hover:border-[#9403AC]"
                    >
                      <Edit3 className="h-3.5 w-3.5" /> Edit
                    </button>}
                  </div>

                  <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3.5 space-y-1.5">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-[#9403AC]">
                      Itemized Kenya Monthly Statutory Waterfall
                    </div>
                    <div className="flex justify-between font-semibold text-[#1A0D2E]">
                      <span>Gross Monthly Salary</span>
                      <span className="font-mono-num">{formatKes(selectedStaff.gross_salary_cents)}</span>
                    </div>
                    <div className="flex justify-between text-[#5B4D72]">
                      <span>NSSF (Tier I + II · Tax-Deductible)</span>
                      <span className="font-mono-num text-[#A30653]">−{formatKes(selectedStaff.nssf_cents || 0)}</span>
                    </div>
                    <div className="flex justify-between text-[#5B4D72]">
                      <span>SHA SHIF (2.75% · Tax-Deductible)</span>
                      <span className="font-mono-num text-[#A30653]">−{formatKes(selectedStaff.shif_cents || 0)}</span>
                    </div>
                    <div className="flex justify-between text-[#5B4D72]">
                      <span>Affordable Housing Levy (1.50%)</span>
                      <span className="font-mono-num text-[#A30653]">−{formatKes(selectedStaff.ahl_cents || 0)}</span>
                    </div>
                    <div className="flex justify-between text-[#5B4D72]">
                      <span>KRA PAYE (After KES 2,400 Relief)</span>
                      <span className="font-mono-num text-[#A30653]">−{formatKes(selectedStaff.paye_cents || 0)}</span>
                    </div>
                    <div className="flex justify-between border-t border-[#E6E0F0] pt-1.5 font-extrabold text-[#087F8C]">
                      <span>Net Take-Home Salary</span>
                      <span className="font-mono-num text-sm">{formatKes(selectedStaff.net_salary_cents)}</span>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5 rounded-xl border border-[#E6E0F0] p-3 text-[11px]">
                    <div>
                      <div className="text-[10px] uppercase text-[#5B4D72]">KRA PIN / ID</div>
                      <div className="font-mono-num font-bold text-[#310264]">
                        {selectedStaff.kra_pin || '—'} · {selectedStaff.national_id || '—'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase text-[#5B4D72]">Payout Channel</div>
                      <div className="font-semibold text-[#1A0D2E]">
                        {selectedStaff.payout_channel==='PENDING'?'Pending confirmation':[selectedStaff.payout_channel,selectedStaff.bank_name].filter(Boolean).join(' · ')}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase text-[#5B4D72]">Account / Phone</div>
                      <div className="font-mono-num text-[#1A0D2E]">{selectedStaff.payout_channel==='PENDING'?'—':selectedStaff.payout_account || selectedStaff.phone || '—'}</div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase text-[#5B4D72]">Leave Balance</div>
                      <div className="font-bold text-[#310264]">{selectedStaff.leave_balance_days} days remaining</div>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    {canPay && (
                      <button
                        type="button"
                        disabled={selectedStaff.status !== 'ACTIVE' || Number(selectedStaff.available_advance_cents || 0) < 1}
                        onClick={() => {
                          setAdvanceRef('');
                          setAdvForm({
                            staffId: selectedStaff.id,
                            amountKes: 0,
                            payoutChannel: (selectedStaff.payout_channel || 'BANK') as 'BANK' | 'MPESA',
                            reason: 'Mid-month internal staff salary advance',
                          });
                          setAdvModalOpen(true);
                        }}
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#F86805] px-3 py-2 font-bold text-white hover:bg-[#E05C00] disabled:opacity-40"
                      >
                        <Wallet className="h-3.5 w-3.5" /> Record advance
                      </button>
                    )}
                    {canEdit && (
                      <button
                        type="button"
                        onClick={() => openEditStaff(selectedStaff)}
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#310264] px-3 py-2 font-bold text-white hover:bg-[#4A0580]"
                      >
                        <Calendar className="h-3.5 w-3.5" /> Salary / Leave
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="rounded-2xl border border-[#E6E0F0] bg-white p-8 text-center text-xs text-[#5B4D72]">
                  Select an internal staff member to inspect itemized Kenya statutory deductions and payout profile.
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SUBMODULE 2: STAFF ADVANCES (hr:advances)                    */}
      {/* ===================================================================== */}
      {sub === 'advances' && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-gradient-to-r from-[#F86805] via-[#d85704] to-[#310264] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-white/90">
                  <Wallet className="h-3.5 w-3.5" />
                  Internal Staff Advances — GL 1260 Receivable
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Staff salary advances
                </h1>
                <p className="mt-0.5 text-xs text-white/85">
                  Use the company rate to calculate the net payout. Payroll recovers the gross advance.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canPay && (
                  <button
                    type="button"
                    onClick={() => { const first = staff.find((s) => s.status === 'ACTIVE' && s.available_advance_cents > 0); if (first) { setAdvanceRef(''); setAdvForm({ staffId: first.id, payoutChannel: first.payout_channel, amountKes: 0, reason: '' }); setAdvModalOpen(true); } }}
                    disabled={!staff.some((s) => s.status === 'ACTIVE' && s.available_advance_cents > 0)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3.5 py-2 text-xs font-extrabold text-[#310264] shadow-xs transition hover:bg-[#FAF5FF]"
                  >
                    <Plus className="h-3.5 w-3.5" /> Record staff advance
                  </button>
                )}
                <button
                  type="button"
                  onClick={exportAdvancesCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> Export Advances CSV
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

          {/* Advance-Only 4-Card KPI Strip */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Open Advances (GL 1260)</div>
              <div className="mt-1 flex items-baseline justify-between">
                <span className="font-mono-num text-xl font-extrabold text-[#F86805]">{formatKes(totals.openAdvCents)}</span>
                <Badge tone="orange">{totals.openAdvCount} Open</Badge>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Pending netting on next payroll run</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Payroll-Netted Historical</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#087F8C]">{formatKes(totals.settledAdvCents)}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">{totals.settledAdvCount} recovered cleanly via payroll</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Remaining Headroom</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#310264]">{formatKes(totals.totalHeadroom)}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Available across {totals.activeCount} active staff</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Staff Benefit Policy</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#9403AC]">Company rate</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Fee deducted at payout</div>
            </div>
          </div>

          <SalaryBands/>
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-extrabold text-[#310264]">Available by employee</h2>
              <span className="text-[11px] text-[#5B4D72]">Click + Advance on any employee with open headroom</span>
            </div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {activePreviewRows.map((s) => {
                const cap = Number(s.salary_limit_cents ?? 0);
                const used = Number(s.active_advance_cents || 0);
                const avail = Number(s.available_advance_cents || 0);
                const utilPct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0;
                return (
                  <div key={s.id} className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3.5 text-xs space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="font-bold text-[#310264]">{s.full_name}</div>
                        <div className="text-[10px] text-[#5B4D72]">{s.staff_no} · {s.department}</div>
                      </div>
                      {canPay && (
                        <button
                          type="button"
                          disabled={avail < 1}
                          onClick={() => {
                            setAdvanceRef('');
                          setAdvForm({
                              staffId: s.id,
                              amountKes: 0,
                              payoutChannel: (s.payout_channel || 'BANK') as 'BANK' | 'MPESA',
                              reason: 'Mid-month internal staff salary advance',
                            });
                            setAdvModalOpen(true);
                          }}
                          className="rounded-lg bg-[#F86805] px-2.5 py-1 text-[11px] font-bold text-white hover:bg-[#E05C00] disabled:opacity-40"
                        >
                          + Advance
                        </button>
                      )}
                    </div>
                    <div className="flex justify-between font-mono-num text-[11px]">
                      <span className="text-[#5B4D72]">Cap: {formatKes(cap)}</span>
                      <span className="font-bold text-[#087F8C]">{!s.advance_fee_bps?'Employer rate missing':s.manual_needed?'Manual limit required':'Available '+formatKes(avail)}</span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#E6E0F0]">
                      <div
                        className={`h-full rounded-full ${utilPct >= 90 ? 'bg-[#A30653]' : utilPct > 0 ? 'bg-[#F86805]' : 'bg-[#087F8C]'}`}
                        style={{ width: `${utilPct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Filterable Advances Register */}
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap gap-1.5">
                {['ALL', 'DISBURSED', 'DEDUCTED_IN_PAYROLL'].map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setAdvFilter(st)}
                    className={`rounded-full border px-3 py-1 text-xs font-semibold transition ${
                      advFilter === st ? 'border-[#310264] bg-[#310264] text-white' : 'border-[#E6E0F0] bg-white text-[#5B4D72]'
                    }`}
                  >
                    {st === 'ALL' ? `All (${advances.length})` : st.replace(/_/g, ' ')}
                  </button>
                ))}
              </div>
              <div className="relative min-w-[220px]">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
                <input
                  value={advSearch}
                  onChange={(e) => setAdvSearch(e.target.value)}
                  placeholder="Search advance ref, staff, dept..."
                  className="w-full rounded-xl border border-[#E6E0F0] py-1.5 pl-8 pr-3 text-xs focus:border-[#F86805] focus:outline-none"
                />
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] font-bold uppercase text-[#5B4D72]">
                  <tr>
                    <th className="px-3 py-2.5">Advance No</th>
                    <th className="px-3 py-2.5">MKASH Staff</th>
                    <th className="px-3 py-2.5">Channel</th>
                    <th className="px-3 py-2.5">Net Snapshot / Cap</th>
                    <th className="px-3 py-2.5 text-right">Disbursed</th>
                    <th className="px-3 py-2.5">Status &amp; Payroll Netting</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E6E0F0]">
                  {filteredAdvances.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-[#5B4D72]">
                        No internal staff salary advances found for this filter.
                      </td>
                    </tr>
                  ) : (
                    filteredAdvances.map((a) => (
                      <tr key={a.id} className="hover:bg-[#FAF8FD]">
                        <td className="px-3 py-3 font-mono-num font-bold text-[#310264]">{a.advance_no}</td>
                        <td className="px-3 py-3">
                          <div className="font-bold text-[#1A0D2E]">{a.staff_name}</div>
                          <div className="text-[10px] text-[#5B4D72]">{a.staff_no} · {a.department}</div>
                        </td>
                        <td className="px-3 py-3"><Badge tone="purple">{a.payout_channel || 'BANK'}</Badge>
                          {a.provider_ref && <div className="mt-1 font-mono-num text-[10px]">{a.provider_ref}</div>}
                        </td>
                        <td className="px-3 py-3 font-mono-num text-[11px]">
                          <div>Net: {formatKes(a.net_salary_snapshot_cents)}</div>
                          <div className="text-[10px] text-[#087F8C]">Cap: {formatKes(a.one_third_limit_cents)}</div>
                        </td>
                        <td className="px-3 py-3 text-right font-mono-num font-extrabold text-[#F86805]">
                          {formatKes(a.net_payout_cents)}
                          <div className="text-xs text-[#59445e]">Gross {formatKes(a.requested_amount_cents)} · Fee {formatKes(a.fee_cents)}</div>
                          <div className="font-sans text-[10px] font-normal text-[#5B4D72]">{a.reason}</div>
                        </td>
                        <td className="px-3 py-3">
                          <Badge tone={a.status === 'DEDUCTED_IN_PAYROLL' ? 'teal' : 'orange'}>{a.status.replace(/_/g, ' ')}</Badge>
                          {a.payroll_run_no && (
                            <div className="mt-0.5 font-mono-num text-[10px] text-[#087F8C]">Netted in {a.payroll_run_no}</div>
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
      )}

      {/* ===================================================================== */}
      {/* SUBMODULE 3: PAYROLL RUNS & PAYSLIPS (hr:payroll)                     */}
      {/* ===================================================================== */}
      {sub === 'payroll' && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-gradient-to-r from-[#087F8C] via-[#06636e] to-[#310264] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                  <Play className="h-3.5 w-3.5" />
                  Monthly Payroll Execution, Bank EFT &amp; Official Payslips
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Pre-Run Netting Preview, GL Posting &amp; Employee Payslips
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Books gross salaries and employer contributions. Net salaries stay payable until matched to outbound statements.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="month" min="2024-12" max="2027-01"
                  value={runPeriod}
                  onChange={(e) => setRunPeriod(e.target.value)}
                  className="rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-bold text-white focus:outline-none"
                />
                {canApprove && (
                  <button
                    type="button"
                    disabled={busyId === 'run-payroll' || Boolean(existingPeriodRun)}
                    onClick={handleExecutePayrollRun}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-4 py-2 text-xs font-extrabold text-white shadow-xs transition hover:bg-[#E05C00] disabled:opacity-50"
                  >
                    <Play className="h-3.5 w-3.5" />
                    {existingPeriodRun ? `Run ${existingPeriodRun.run_no} Executed` : busyId === 'run-payroll' ? 'Executing...' : 'Execute Payroll Run'}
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

          {/* Payroll-Run Only 4-Card KPI Strip */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Next Run Gross (DR 5020)</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#310264]">{formatKes(totals.gross)}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">{totals.activeCount} active MKASH staff</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Statutory Withholdings (CR 2130)</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#A30653]">−{formatKes(totals.statutory)}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">PAYE · NSSF · SHIF · Housing Levy</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Advances Auto-Netted (CR 1260)</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#F86805]">−{formatKes(totals.openAdvCents)}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">{totals.openAdvCount} open advances netted</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Final Net Bank Payout (CR 1010)</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#087F8C]">{formatKes(totals.finalNetPayout)}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">{payrollRuns.length} completed run(s) archived</div>
            </div>
          </div>

          {/* Pre-Run Netting Preview */}
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-extrabold text-[#310264]">Pre-Run Payout &amp; Advance Netting Preview ({runPeriod})</h2>
                <p className="text-xs text-[#5B4D72]">
                  {existingPeriodRun
                    ? `Period ${runPeriod} is already locked under run ${existingPeriodRun.run_no}. Select a new period month to run payroll.`
                    : 'Review per-employee statutory withholdings and advance recovery before committing to the General Ledger.'}
                </p>
              </div>
              <Badge tone={existingPeriodRun ? 'orange' : 'teal'}>
                {existingPeriodRun ? `Locked (${existingPeriodRun.run_no})` : 'Ready to Execute'}
              </Badge>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] uppercase text-[#5B4D72]">
                  <tr>
                    <th className="px-3 py-2">Staff</th>
                    <th className="px-3 py-2 text-right">Gross</th>
                    <th className="px-3 py-2 text-right">NSSF</th>
                    <th className="px-3 py-2 text-right">SHIF</th>
                    <th className="px-3 py-2 text-right">AHL</th>
                    <th className="px-3 py-2 text-right">PAYE</th>
                    <th className="px-3 py-2 text-right">Adv Netted</th>
                    <th className="px-3 py-2 text-right">Net Payout</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E6E0F0] font-mono-num">
                  {activePreviewRows.map((r) => (
                    <tr key={r.id}>
                      <td className="px-3 py-2 font-sans">
                        <span className="font-mono-num font-bold text-[#9403AC]">{r.staff_no}</span>{' '}
                        <strong className="text-[#310264]">{r.full_name}</strong>
                      </td>
                      <td className="px-3 py-2 text-right">{formatKes(r.gross_salary_cents)}</td>
                      <td className="px-3 py-2 text-right text-[#5B4D72]">{formatKes(r.nssf_cents)}</td>
                      <td className="px-3 py-2 text-right text-[#5B4D72]">{formatKes(r.shif_cents)}</td>
                      <td className="px-3 py-2 text-right text-[#5B4D72]">{formatKes(r.ahl_cents)}</td>
                      <td className="px-3 py-2 text-right text-[#A30653]">{formatKes(r.paye_cents)}</td>
                      <td className="px-3 py-2 text-right text-[#F86805]">{formatKes(r.advance_deduction_cents)}</td>
                      <td className="px-3 py-2 text-right font-bold text-[#087F8C]">{formatKes(r.final_net_payout_cents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Completed Runs Archive */}
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#310264]">
                <ShieldCheck className="h-4 w-4 text-[#087F8C]" /> Completed Payroll Runs &amp; Printable Payslips ({payrollRuns.length})
              </h2>
            </div>
            {payrollRuns.length === 0 ? (
              <p className="rounded-xl bg-[#FAF8FD] p-4 text-xs text-[#5B4D72]">
                No internal payroll runs executed yet. Click <strong>Execute Payroll Run</strong> above to process salaries, generate employee payslips, and create statutory remittance obligations.
              </p>
            ) : (
              <div className="space-y-3">
                {payrollRuns.map((run) => {
                  const isOpen = expandedRunId === run.id;
                  return (
                    <div key={run.id} className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-4 text-xs space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="font-mono-num font-extrabold text-[#310264]">{run.run_no}</span>
                            <Badge tone="teal">{run.status}</Badge>
                            <Badge tone="purple">Period {run.period_label}</Badge>
                          </div>
                          <div className="mt-1 text-[11px] text-[#5B4D72]">
                            {run.staff_count} staff · Gross <strong>{formatKes(run.total_gross_cents)}</strong> · Statutory{' '}
                            <strong className="text-[#A30653]">{formatKes(run.total_statutory_cents)}</strong> · Net pay{' '}
                            <strong className="text-[#087F8C]">{formatKes(run.total_net_payout_cents)}</strong> · by {run.run_by}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {['ACCRUED','PARTIALLY_PAID'].includes(run.status) && (run.lines || []).some((l: any) => l.payout_channel === 'BANK' && l.net_payout_cents > 0 && !l.settlement_ref) && (
                            <button
                              type="button"
                              onClick={() => exportBankEftCsv(run)}
                              className="inline-flex items-center gap-1 rounded-lg border border-[#E6E0F0] bg-white px-2.5 py-1.5 font-semibold text-[#310264] hover:border-[#9403AC]"
                            >
                              <Download className="h-3.5 w-3.5" /> Bank EFT CSV
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setExpandedRunId(isOpen ? null : run.id)}
                            className="rounded-lg bg-[#310264] px-3 py-1.5 font-semibold text-white hover:bg-[#4A0580]"
                          >
                            {isOpen ? 'Hide Payslips' : `View Payslips (${(run.lines || []).length})`}
                          </button>
                        </div>
                      </div>

                      {isOpen && (run.lines || []).length > 0 && (
                        <div className="overflow-x-auto rounded-xl border border-[#E6E0F0] bg-white">
                          <table className="w-full text-left text-[11px]">
                            <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] uppercase text-[#5B4D72]">
                              <tr>
                                <th className="px-3 py-2">Staff</th>
                                <th className="px-3 py-2">Payout</th>
                                <th className="px-3 py-2 text-right">Gross</th>
                                <th className="px-3 py-2 text-right">Statutory</th>
                                <th className="px-3 py-2 text-right">Advance</th>
                                <th className="px-3 py-2 text-right">Net Pay</th>
                                <th className="px-3 py-2 text-right">Payslip</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-[#E6E0F0]">
                              {run.lines.map((l: any) => (
                                <tr key={l.id}>
                                  <td className="px-3 py-2 font-bold text-[#310264]">{l.staff_no} · {l.full_name}</td>
                                  <td className="px-3 py-2 text-[#5B4D72]">{l.payout_channel} · {l.payout_account || '—'}</td>
                                  <td className="px-3 py-2 text-right font-mono-num">{formatKes(l.gross_salary_cents)}</td>
                                  <td className="px-3 py-2 text-right font-mono-num text-[#A30653]">{formatKes(l.statutory_deductions_cents)}</td>
                                  <td className="px-3 py-2 text-right font-mono-num text-[#F86805]">{formatKes(l.advance_deduction_cents)}</td>
                                  <td className="px-3 py-2 text-right font-mono-num font-bold text-[#087F8C]">{formatKes(l.net_payout_cents)}</td>
                                  <td className="px-3 py-2 text-right">
                                    <button
                                      type="button"
                                      onClick={() => setPayslipModal({ run, line: l })}
                                      className="inline-flex items-center gap-1 rounded-lg border border-[#9403AC]/30 bg-[#FAF5FF] px-2.5 py-1 font-semibold text-[#9403AC] hover:bg-[#9403AC] hover:text-white"
                                    >
                                      <FileText className="h-3 w-3" /> Payslip
                                    </button>
                                    {l.settlement_ref && <div>{l.settlement_ref}</div>}
                                    {canPay && ['ACCRUED','PARTIALLY_PAID'].includes(run.status) && !l.settlement_ref && l.net_payout_cents > 0 && (
                                      <button type="button" disabled={busyId === l.id} className="rounded-lg border px-2 py-1" onClick={async () => {
                                        const statementRef = window.prompt('Imported outbound statement reference for '+l.full_name+' ('+formatKes(l.net_payout_cents)+')');
                                        if (!statementRef?.trim()) return;
                                        await runAction(l.id, async () => {
                                          await apiFetch('/operations/internal-hr/payroll-runs/'+run.id+'/lines/'+l.id+'/settle', {
                                            method:'POST', body:JSON.stringify({statementRef:statementRef.trim()})
                                          });
                                          onNotify('Salary settlement recorded for '+l.full_name);
                                          onReload();
                                        });
                                      }}>Record payout</button>
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SUBMODULE 4: STATUTORY & TAX (KRA/SHIF) (hr:statutory)                */}
      {/* ===================================================================== */}
      {sub === 'statutory' && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-gradient-to-r from-[#A30653] via-[#7c0440] to-[#310264] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                  <Landmark className="h-3.5 w-3.5" />
                  Kenya Statutory Remittance &amp; Tax Compliance Desk (GL 2130)
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  KRA PAYE, NSSF, SHA SHIF &amp; Housing Levy Filings
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Internal payment target is the ninth calendar day of the following month. The housing levy deadline is the ninth working day. Match the authority receipt to an imported outbound bank statement.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={exportStatutoryCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#E05C00]"
                >
                  <Download className="h-3.5 w-3.5" /> Export Statutory Returns CSV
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

          {/* Statutory-Only 4-Card KPI Strip */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Pending Liabilities (GL 2130)</div>
              <div className="mt-1 flex items-baseline justify-between gap-2">
                <span className="whitespace-nowrap font-mono-num text-lg xl:text-xl font-extrabold text-[#A30653]">
                  {formatKes(summary?.pendingRemittancesCents || 0)}
                </span>
                <span className="whitespace-nowrap shrink-0">
                  <Badge tone={(summary?.pendingRemittancesCount || 0) > 0 ? 'red' : 'teal'}>
                    {summary?.pendingRemittancesCount || 0} Due
                  </Badge>
                </span>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">GL 2130 Bal: {formatKes(summary?.gl2130BalanceCents || 0)}</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Settled Returns</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#087F8C]">{formatKes(paidRemitsCents)}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">{paidRemitsCount} PRN filings settled</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">KRA iTax (PAYE + AHL)</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#310264]">{formatKes(kraPendingCents)}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Income tax &amp; 1.5% Housing Levy due</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">NSSF &amp; SHA SHIF Due</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#9403AC]">{formatKes(socialPendingCents)}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Pension &amp; 2.75% health deductions</div>
            </div>
          </div>

          {/* 4-Authority Clickable Filter Cards */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {authoritySummary.map((auth) => {
              const active = statAuthorityFilter === auth.authority;
              return (
                <button
                  key={auth.authority}
                  type="button"
                  onClick={() => setStatAuthorityFilter(active ? 'ALL' : auth.authority)}
                  className={`rounded-2xl border p-4 text-left transition ${
                    active ? 'border-[#A30653] bg-rose-50/50 ring-1 ring-[#A30653]/30' : 'border-[#E6E0F0] bg-white hover:border-[#A30653]/60'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-extrabold text-[#310264]">{auth.shortLabel}</span>
                    <Badge tone={auth.pendingCount > 0 ? 'orange' : 'teal'}>{auth.pendingCount} due</Badge>
                  </div>
                  <div className="mt-0.5 text-[10px] text-[#5B4D72]">{auth.channel}</div>
                  <div className="mt-2 font-mono-num text-sm font-extrabold text-[#A30653]">{formatKes(auth.pendingCents)}</div>
                  <div className="text-[10px] text-[#087F8C]">Paid to date: {formatKes(auth.paidCents)}</div>
                </button>
              );
            })}
          </div>

          {/* Statutory Queue Table */}
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap gap-1.5">
                {(['ALL', 'PENDING', 'PAID'] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setStatStatusFilter(st)}
                    className={`rounded-full border px-3 py-1 text-xs font-semibold transition ${
                      statStatusFilter === st
                        ? 'border-[#310264] bg-[#310264] text-white'
                        : 'border-[#E6E0F0] bg-[#FAF8FD] text-[#5B4D72] hover:border-[#9403AC]'
                    }`}
                  >
                    {st === 'ALL' ? 'All Remittances' : st}
                  </button>
                ))}
              </div>
              {statAuthorityFilter !== 'ALL' && (
                <button
                  type="button"
                  onClick={() => setStatAuthorityFilter('ALL')}
                  className="text-xs font-semibold text-[#A30653] hover:underline"
                >
                  Clear Authority Filter ({AUTHORITY_META[statAuthorityFilter]?.shortLabel})
                </button>
              )}
            </div>

            {filteredRemittances.length === 0 ? (
              <p className="rounded-xl bg-[#FAF8FD] p-5 text-xs text-[#5B4D72]">
                No statutory remittance records match this filter. Execute a monthly internal payroll run to generate KRA PAYE, NSSF, SHA SHIF, and Housing Levy obligations.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] uppercase text-[#5B4D72]">
                    <tr>
                      <th className="px-3 py-2.5">Authority &amp; Filing Channel</th>
                      <th className="px-3 py-2.5">Run / Period</th>
                      <th className="px-3 py-2.5">Payment target</th>
                      <th className="px-3 py-2.5 text-right">Amount Payable</th>
                      <th className="px-3 py-2.5">Status &amp; Reference</th>
                      <th className="px-3 py-2.5 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E6E0F0]">
                    {filteredRemittances.map((r) => {
                      const meta = AUTHORITY_META[r.authority] || { label: r.authority, channel: 'Portal' };
                      return (
                        <tr key={r.id} className="hover:bg-[#FAF8FD]/60">
                          <td className="px-3 py-3">
                            <div className="font-bold text-[#310264]">{meta.label}</div>
                            <div className="text-[10px] text-[#5B4D72]">{meta.channel}</div>
                          </td>
                          <td className="px-3 py-3 font-mono-num">
                            <div className="font-bold">{r.period_label}</div>
                            <div className="text-[10px] text-[#5B4D72]">{r.run_no}</div>
                          </td>
                          <td className="px-3 py-3 font-mono-num">{r.due_date}</td>
                          <td className="px-3 py-3 text-right font-mono-num font-extrabold text-[#310264]">
                            {formatKes(r.amount_cents)}
                          </td>
                          <td className="px-3 py-3">
                            <Badge tone={r.status === 'PAID' ? 'teal' : 'orange'}>{r.status}</Badge>
                            {r.reference_no && (
                              <div className="mt-0.5 font-mono-num text-[10px] text-[#087F8C]">Ref: {r.reference_no}</div>
                            )}
                          </td>
                          <td className="px-3 py-3 text-right">
                            {r.status === 'PENDING' ? (
                              canPay ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setBankRef('');
                                    setRemitModal(r);
                                    setRemitRef('');
                                  }}
                                  className="inline-flex items-center gap-1 rounded-xl bg-[#087F8C] px-3 py-1.5 font-semibold text-white hover:bg-[#06636D]"
                                >
                                  <Landmark className="h-3.5 w-3.5" /> Record Remittance
                                </button>
                              ) : (
                                <span className="text-[11px] font-semibold text-[#5B4D72]">Awaiting Pay Role</span>
                              )
                            ) : (
                              <span className="text-[11px] text-[#5B4D72]">Settled by {r.paid_by}</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL 1: ADD / EDIT INTERNAL STAFF                                    */}
      {/* ===================================================================== */}
      {staffModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#310264]">
                {editingStaff ? `Edit Internal Staff — ${editingStaff.staff_no}` : 'Onboard MKASH Internal Staff'}
              </h3>
              <button type="button" aria-label="Close staff form" onClick={() => setStaffModalOpen(false)} className="text-[#5B4D72]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handleSaveStaff} className="mt-4 space-y-3 text-xs">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Full Name</label>
                  <input required value={staffForm.fullName} onChange={(e) => setStaffForm({ ...staffForm, fullName: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Work Email</label>
                  <input type="email" value={staffForm.email} onChange={(e) => setStaffForm({ ...staffForm, email: e.target.value })} placeholder="name@mkash.co.ke" className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Phone</label>
                  <input value={staffForm.phone} onChange={(e) => setStaffForm({ ...staffForm, phone: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">National ID</label>
                  <input value={staffForm.nationalId} onChange={(e) => setStaffForm({ ...staffForm, nationalId: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num" />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">KRA PIN</label>
                  <input value={staffForm.kraPin} onChange={(e) => setStaffForm({ ...staffForm, kraPin: e.target.value.toUpperCase() })} placeholder="A00..." className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num" />
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Department</label>
                  <input required value={staffForm.department} onChange={(e) => setStaffForm({ ...staffForm, department: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Job Title</label>
                  <input required value={staffForm.jobTitle} onChange={(e) => setStaffForm({ ...staffForm, jobTitle: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Employment Status</label>
                  <select value={staffForm.status} onChange={(e) => setStaffForm({ ...staffForm, status: e.target.value as any })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2">
                    <option value="ACTIVE">ACTIVE</option>
                    <option value="ON_LEAVE">ON LEAVE</option>
                    <option value="SUSPENDED">SUSPENDED</option>
                    <option value="EXITED">EXITED</option>
                  </select>
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Monthly Gross Salary (KES)</label>
                  <NumberField type="number" required min={1000} step={0.01} value={staffForm.grossSalaryKes} onChange={(e) => setStaffForm({ ...staffForm, grossSalaryKes: Number(e.target.value) })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num" />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Payout Channel</label>
                  <select value={staffForm.payoutChannel} onChange={(e) => setStaffForm({ ...staffForm, payoutChannel: e.target.value as any })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2">
                    <option value="BANK">BANK TRANSFER</option>
                    <option value="MPESA">M-PESA</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Leave Balance (Days)</label>
                  <NumberField type="number" min={0} step="any" value={staffForm.leaveBalanceDays} onChange={(e) => setStaffForm({ ...staffForm, leaveBalanceDays: Number(e.target.value) })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num" />
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Bank Name</label>
                  <input value={staffForm.bankName} onChange={(e) => setStaffForm({ ...staffForm, bankName: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Bank Account / M-Pesa Number</label>
                  <input value={staffForm.payoutAccount} onChange={(e) => setStaffForm({ ...staffForm, payoutAccount: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num" />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setStaffModalOpen(false)} className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]">Cancel</button>
                <button type="submit" disabled={busyId === 'save-staff'} className="rc-btn-primary rounded-xl px-4 py-2 font-bold">
                  {editingStaff ? 'Save Staff Profile' : 'Onboard Internal Staff'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 2: DISBURSE INTERNAL STAFF ADVANCE */}
      {advModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#310264]">Disburse Internal Staff Advance</h3>
              <button type="button" aria-label="Close advance form" onClick={() => setAdvModalOpen(false)} className="text-[#5B4D72]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handleDisburseAdvance} className="mt-4 space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Staff Member</label>
                <select required value={advForm.staffId} onChange={(e) => {
                  const member = staff.find((s) => s.id === e.target.value);
                  setAdvanceRef('');
                  setAdvForm({ ...advForm, staffId: e.target.value, amountKes: 0, payoutChannel: member?.payout_channel || 'BANK' });
                }} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2">
                  {staff.filter((s) => s.status === 'ACTIVE').map((s) => (
                    <option key={s.id} value={s.id}>{s.staff_no} — {s.full_name} (Avail: {formatKes(s.available_advance_cents || 0)})</option>
                  ))}
                </select>
              </div>
              {selectedAdvStaff && (
                <div className="grid grid-cols-3 gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3 font-mono-num">
                  <div><div className="font-sans text-[10px] text-[#5B4D72]">Net Pay</div><strong>{formatKes(selectedAdvStaff.net_salary_cents)}</strong></div>
                  <div><div className="font-sans text-[10px] text-[#5B4D72]">Cap</div><strong>{formatKes(selectedAdvStaff.salary_limit_cents)}</strong></div>
                  <div><div className="font-sans text-[10px] text-[#5B4D72]">Available</div><strong className="text-[#087F8C]">{formatKes(selectedAdvStaff.available_advance_cents)}</strong></div>
                </div>
              )}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Amount (KES)</label>
                  <input type="number" required min={1000} step={1000} max={Number(selectedAdvStaff?.available_advance_cents || 0) / 100} value={advForm.amountKes || ''} onChange={(e) => setAdvForm({ ...advForm, amountKes: Number(e.target.value) })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num" />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Disbursement Channel</label>
                  <select value={advForm.payoutChannel} onChange={(e) => setAdvForm({ ...advForm, payoutChannel: e.target.value as any })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2">
                    <option value="BANK">Bank Transfer (GL 1010)</option>
                    <option value="MPESA">M-Pesa B2C (GL 1020)</option>
                  </select>
                </div>
              </div>
              {selectedAdvStaff && <div className="rounded-xl bg-purple-50 p-3 text-sm">
                <strong>Request in KES 1,000 steps</strong>
                <p>Company fee {selectedAdvStaff.advance_fee_bps/100}% · {formatKes(Math.round(advForm.amountKes*selectedAdvStaff.advance_fee_bps/100))}</p>
                <p>Match a net payout of {formatKes(Math.round(advForm.amountKes*100)-Math.round(advForm.amountKes*selectedAdvStaff.advance_fee_bps/100))}</p>
                <p>Recover {formatKes(Math.round(advForm.amountKes*100))} through payroll.</p>
              </div>}
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Imported outbound statement reference</label>
                <input required aria-label="Imported outbound statement reference" value={advanceRef} onChange={(e) => setAdvanceRef(e.target.value)} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
                <label className="mb-1 block font-bold text-[#310264]">Reason</label>
                <input value={advForm.reason} onChange={(e) => setAdvForm({ ...advForm, reason: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setAdvModalOpen(false)} className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]">Cancel</button>
                <button type="submit" disabled={busyId === 'disburse-adv'} className="rc-btn-orange rounded-xl px-4 py-2 font-bold disabled:opacity-50">
                  <CheckCircle2 className="mr-1 inline h-3.5 w-3.5" /> {busyId === 'disburse-adv' ? 'Disbursing...' : 'Disburse Advance'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 3: PRINTABLE BRANDED PAYSLIP */}
      {payslipModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="print-document max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl text-xs space-y-4">
            <div className="flex items-start justify-between border-b border-[#E6E0F0] pb-3">
              <div>
                <div className="text-[10px] font-bold uppercase tracking-widest text-[#9403AC]">MKASH Limited · Official Payslip</div>
                <h3 className="font-display text-lg font-extrabold text-[#310264]">{payslipModal.line.full_name}</h3>
                <div className="text-[11px] text-[#5B4D72]">
                  {payslipModal.line.staff_no} · {payslipModal.line.department} · {payslipModal.line.job_title}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => window.print()} className="inline-flex items-center gap-1 rounded-xl bg-[#310264] px-3 py-1.5 font-semibold text-white hover:bg-[#4A0580]">
                  <Printer className="h-3.5 w-3.5" /> Print / PDF
                </button>
                <button type="button" aria-label="Close payslip modal" onClick={() => setPayslipModal(null)} className="text-[#5B4D72]"><X className="h-4 w-4" /></button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 rounded-xl bg-[#FAF8FD] p-3 text-[11px]">
              <div>Payroll Run: <strong className="font-mono-num">{payslipModal.run.run_no}</strong></div>
              <div>Period: <strong className="font-mono-num">{payslipModal.line.period_label}</strong></div>
              <div>KRA PIN: <strong className="font-mono-num">{payslipModal.line.kra_pin || '—'}</strong></div>
              <div>Bank / Acct: <strong>{(payslipModal.line.payout_channel === 'MPESA' ? 'M-Pesa' : payslipModal.line.bank_name || 'Bank')} ({payslipModal.line.payout_account || '—'})</strong></div>
            </div>

            <div className="space-y-1.5">
              <div className="flex justify-between border-b border-[#E6E0F0] py-1.5 font-bold text-[#310264]">
                <span>Basic / Gross Monthly Salary</span>
                <span className="font-mono-num">{formatKes(payslipModal.line.gross_salary_cents)}</span>
              </div>
              <div className="flex justify-between py-1 text-[#5B4D72]"><span>NSSF Contribution (Tier I + II)</span><span className="font-mono-num">−{formatKes(payslipModal.line.nssf_cents)}</span></div>
              <div className="flex justify-between py-1 text-[#5B4D72]"><span>SHA SHIF (2.75%)</span><span className="font-mono-num">−{formatKes(payslipModal.line.shif_cents)}</span></div>
              <div className="flex justify-between py-1 text-[#5B4D72]"><span>Affordable Housing Levy (1.50%)</span><span className="font-mono-num">−{formatKes(payslipModal.line.ahl_cents)}</span></div>
              <div className="flex justify-between py-1 text-[#5B4D72]"><span>KRA PAYE (Net of KES 2,400 Relief)</span><span className="font-mono-num">−{formatKes(payslipModal.line.paye_cents)}</span></div>
              {payslipModal.line.advance_deduction_cents > 0 && (
                <div className="flex justify-between py-1 font-semibold text-[#F86805]">
                  <span>Internal Staff Salary Advance Netted</span>
                  <span className="font-mono-num">−{formatKes(payslipModal.line.advance_deduction_cents)}</span>
                </div>
              )}
              <div className="flex justify-between rounded-xl bg-[#310264] px-4 py-3 text-sm font-extrabold text-white">
                <span>Net take-home pay</span>
                <span className="font-mono-num">{formatKes(payslipModal.line.net_payout_cents)}</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 4: RECORD STATUTORY REMITTANCE PAYMENT */}
      {remitModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#310264]">Record Statutory Remittance</h3>
              <button type="button" aria-label="Close remittance" onClick={() => setRemitModal(null)} className="text-[#5B4D72]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handlePayRemittance} className="mt-4 space-y-3 text-xs">
              <div className="rounded-xl bg-[#FAF8FD] p-3">
                <div className="font-bold text-[#310264]">{AUTHORITY_META[remitModal.authority]?.label || remitModal.authority}</div>
                <div className="mt-0.5 text-[#5B4D72]">
                  Period {remitModal.period_label} · Amount:{' '}
                  <strong className="font-mono-num text-[#310264]">{formatKes(remitModal.amount_cents)}</strong>
                </div>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Authority receipt or payment reference</label>
                <input
                  required
                  value={remitRef}
                  onChange={(e) => setRemitRef(e.target.value)}
                  placeholder="e.g., PRN2026110098412"
                  className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
                />
              </div>
              <label className="block font-bold">Imported bank statement reference
                <input required value={bankRef} onChange={(e) => setBankRef(e.target.value)} placeholder="Bank statement reference" className="w-full rounded-xl border p-2" />
              </label>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setRemitModal(null)} className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]">Cancel</button>
                <button type="submit" disabled={busyId === remitModal.id} className="rounded-xl bg-[#087F8C] px-4 py-2 font-bold text-white hover:bg-[#06636D] disabled:opacity-50">
                  {busyId === remitModal.id ? 'Recording...' : 'Confirm Payment (DR 2130 / CR 1010)'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
