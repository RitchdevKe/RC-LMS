import { salaryLimitCents, manualSalaryLimit } from '../../../../server/src/domain/salaryBands';
import {salaryMethod} from '../../components/PayrollDestination';
import React, { useEffect, useState } from 'react';
import { Eye, EyeOff, Search, MapPin } from 'lucide-react';
import { apiFetch } from '../../api/client';
import { formatKes } from '../../types';

type Employee = {
  id: string; sme_id: string; employee_code: string; full_name: string; national_id: string;
  phone: string; branch_id: string | null; branch_name: string | null;
  net_salary_cents: number; status: string; payout_channel: string;
};
type Branch = { id: string; branch_name: string; status: string };
type Props = {
  employees: Employee[]; branches: Branch[]; preview?: boolean; editable?: boolean;
  onBranch?: (id: string, branch: Branch | null) => void;
};

function EmployeeCard({ employee: e, branches, preview, editable, onBranch }: Omit<Props,'employees'> & {employee: Employee}) {
  const [nationalId, setNationalId] = useState('');
  const [editing, setEditing] = useState(false);
  const [choice, setChoice] = useState(e.branch_id ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!nationalId) return;
    const timeout = window.setTimeout(() => setNationalId(''), 30000);
    return () => window.clearTimeout(timeout);
  }, [nationalId]);
  async function reveal() {
    if (nationalId) return setNationalId('');
    setError('');
    setBusy(true);
    try {
      const result = await apiFetch<{nationalId:string}>('/crm/national-id/employee/' + encodeURIComponent(e.id) + '?smeId=' + encodeURIComponent(e.sme_id));
      setNationalId(result.nationalId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to show this national ID.');
    } finally { setBusy(false); }
  }
  async function save() {
    setBusy(true);
    setError('');
    try {
      const branch = branches.find(b => b.id === choice) ?? null;
      await apiFetch('/crm/smes/' + encodeURIComponent(e.sme_id) + '/employees/' + encodeURIComponent(e.id) + '/branch', {
        method: 'PATCH', body: JSON.stringify({ branchId: choice || null, previousBranchId: e.branch_id }),
      });
      onBranch?.(e.id, branch);
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save this branch.');
    } finally { setBusy(false); }
  }
  return (
    <article aria-label={e.full_name} className="min-w-0 rounded-2xl border border-[#E6E0F0] bg-white p-4 text-[#310264] shadow-sm [overflow-wrap:anywhere]">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="min-w-0 text-sm font-bold">{e.full_name}</h4>
        <span className={'rounded-full px-2 py-1 text-[10px] font-bold ' + (e.status === 'ACTIVE' ? 'bg-[#E2F5F3] text-[#076A74]' : 'bg-[#F4F1F8] text-[#5B4D72]')}>{e.status}</span>
      </header>
      <dl className="my-3 grid gap-x-3 gap-y-3 text-[13px] font-semibold [&_dt]:mb-1 [&_dt]:text-[11px] [&_dt]:font-medium [&_dt]:text-[#5B4D72]" style={{gridTemplateColumns:'repeat(auto-fit,minmax(min(100%, max(8.5rem, 45%)),1fr))'}}>
        <div><dt>Staff ID</dt><dd>{e.employee_code || 'Not recorded'}</dd></div>
        <div><dt>Phone number</dt><dd>{e.phone || 'Not recorded'}</dd></div>
        <div><dt>National ID number</dt><dd className="flex flex-wrap items-center gap-1">
          <span className="font-mono-num">{nationalId || e.national_id || 'Not recorded'}</span>
          {!preview && e.national_id && <button type="button" disabled={busy} aria-label={(nationalId ? 'Hide' : 'Show') + ' national ID for ' + e.full_name} onClick={reveal}
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-[#E6E0F0] text-[#780478] hover:bg-purple-50">
            {nationalId ? <EyeOff size={16}/> : <Eye size={16}/>}
          </button>}
        </dd></div>
        <div><dt>Branch</dt><dd>{e.branch_name || 'Unassigned'}</dd>
          {editable && !preview && !editing && <button type="button" disabled={busy} onClick={() => { setChoice(e.branch_id ?? ''); setEditing(true); setError(''); }}
            className="inline-flex min-h-9 items-center gap-1 text-xs font-semibold text-[#850777] hover:underline"><MapPin size={13}/>{e.branch_id ? 'Change branch' : 'Assign branch'}</button>}
        </div>
      </dl>
      {editing && <div className="mb-3 flex flex-wrap items-center gap-2">
        <select aria-label={'Branch for ' + e.full_name} value={choice} disabled={busy} onChange={ev=>setChoice(ev.target.value)}
          className="w-full min-w-0 rounded-lg border border-[#D7CFE5] bg-white p-2 text-xs">
          <option value="">Unassigned</option>
          {branches.filter(b => b.status === 'ACTIVE' || b.id === e.branch_id).map(b => <option key={b.id} value={b.id} disabled={b.status !== 'ACTIVE'}>{b.branch_name}</option>)}
        </select>
        <button type="button" className="rounded-lg bg-[#310264] px-3 py-2 font-semibold text-white disabled:opacity-50" disabled={busy || choice === (e.branch_id ?? '')} onClick={save}>Save branch</button>
        <button type="button" className="rounded-lg border px-3 py-2" disabled={busy} onClick={()=>{setEditing(false);setError('');}}>Cancel</button>
      </div>}
      {error && <p role="alert" className="mb-2 text-red-700">{error}</p>}
      <footer className="flex flex-wrap justify-between gap-2 rounded-xl bg-[#F8F6FC] p-3 text-[11px] text-[#5B4D72]">
        <div>Net salary<strong className="block font-mono-num text-sm text-[#310264]">{formatKes(e.net_salary_cents)}</strong></div>
        <div>Net pay band<strong className="block font-mono-num text-[#087580]">{manualSalaryLimit(e.net_salary_cents)?'Manual limit':formatKes(salaryLimitCents(e.net_salary_cents))}</strong></div>
        <div>Payout<strong className="block text-[#310264]">{salaryMethod(e.payout_channel)}</strong></div>
      </footer>
    </article>
  );
}

export function Workforce360({employees, ...options}: Props) {
  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase();
  const rows = employees.filter(e => [e.full_name, e.phone, e.employee_code, e.branch_name || 'Unassigned']
    .some(value => value?.toLowerCase().includes(term)));
  return <section aria-label="Employee roster" className="min-w-0 space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-sm font-bold text-[#310264]">Employees ({term ? rows.length + ' of ' : ''}{employees.length})</h3>
      {employees.length > 0 && <label className="flex min-w-0 max-w-full items-center gap-2 rounded-xl border border-[#D7CFE5] bg-white px-3 py-2 focus-within:border-purple-700">
        <Search size={16} className="shrink-0 text-[#5B4D72]"/>
        <input type="search" aria-label="Search employees" placeholder="Name, phone, staff ID or branch" value={query}
          onChange={e => setQuery(e.target.value)} className="w-56 min-w-0 bg-transparent text-xs outline-none"/>
      </label>}
    </div>
    <div className="grid gap-3" style={{gridTemplateColumns:'repeat(auto-fit,minmax(min(100%, 21rem),1fr))'}}>
      {rows.map(e=><EmployeeCard key={e.id} employee={e} {...options}/>)}
    </div>
    {!rows.length && <p className="rounded-xl bg-[#FAF8FD] p-4 text-[#5B4D72]">{employees.length ? 'No employees match your search.' : 'No employees are registered for this company.'}</p>}
  </section>;
}
