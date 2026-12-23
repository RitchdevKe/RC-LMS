import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Download, Plus, Search, Upload } from 'lucide-react';
import { apiFetch } from '../../api/client';
import { CompanyFields, EMPTY_COMPANY, type CompanyForm } from '../../components/common/CompanyFields';
import { Modal } from '../../components/common/Modal';
import { AuthUser } from '../../types';
import { downloadCsv, websiteEnquiries } from '../../utils/csv';
import { readRosterCsv } from '../sme/rosterCsv';

type Enquiry = {
  id: string; kind: 'ENQUIRY' | 'REGISTRATION'; status: string; source: string; enquiry_type: string; portal: 'SME' | 'CLIENT' | null;
  contact_name: string; company_name: string | null; email: string | null; phone: string | null; message: string; notes: string | null;
  registration_number: string | null; kra_pin: string | null; sector: string | null; county: string | null; address: string | null; payday: number | null; employees: number | null;
  consent: { version: string; acceptedAt: string } | null; prepared_by_name: string | null; decided_by_name: string | null; decided_at: string | null; decision_note: string | null;
  linked_company: string | null; password_set_at: string | null; signed: number; can_decide: boolean; existing_company: string | null; email_in_use: boolean; created_at: string;
};

const TYPES: Record<string, string> = { INFRASTRUCTURE: 'Infrastructure', OVERDRAFT: 'Overdraft', SALARY_ADVANCE: 'Salary advance', WORKING_CAPITAL: 'Working capital', OTHER: 'Other' };
const SOURCES: Record<string, string> = { WEBSITE: 'Website', PHONE: 'Phone call', EMAIL: 'Email', WALK_IN: 'Walk-in', REFERRAL: 'Referral', OTHER: 'Other', SME_PORTAL: 'SME portal', PAYROLL_PORTAL: 'Payroll portal' };
const STATUSES: Record<string, [string, string]> = {
  NEW: ['New', 'bg-orange-100 text-orange-900'], CONTACTED: ['Contacted', 'bg-sky-100 text-sky-900'], CLOSED: ['Closed', 'bg-slate-200 text-slate-800'],
  PENDING: ['Awaiting approval', 'bg-amber-100 text-amber-900'], APPROVED: ['Approved', 'bg-emerald-100 text-emerald-900'], DECLINED: ['Declined', 'bg-rose-100 text-rose-900'],
};
const PORTALS = { SME: 'Payroll portal', CLIENT: 'SME portal' };
const WEEK = 7 * 86400000;
const when = (iso: string) => new Date(iso).toLocaleString('en-KE', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Nairobi' });
const isThisWeek = (e: Enquiry) => Date.now() - new Date(e.created_at).getTime() < WEEK;
const outline = 'min-h-10 rounded-xl border border-[#C9D4EA] bg-white px-4 text-sm font-semibold text-[#162E6E] hover:bg-[#F3F6FC] disabled:opacity-60';
const solid = 'min-h-10 rounded-xl bg-[#162E6E] px-4 text-sm font-bold text-white hover:bg-[#052A9B] disabled:opacity-60';
const input = 'min-h-11 w-full rounded-xl border border-[#C9D4EA] bg-white px-3 text-sm text-[#0F1B3D]';

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return <button type="button" aria-pressed={on} onClick={onClick}
    className={'min-h-9 whitespace-nowrap rounded-full border px-4 text-xs font-semibold ' + (on ? 'border-[#162E6E] bg-[#162E6E] text-white' : 'border-[#DCE4F2] bg-white text-[#162E6E] hover:bg-[#F3F6FC]')}>{children}</button>;
}
function StatusPill({ status }: { status: string }) {
  const [label, tone] = STATUSES[status] || [status, 'bg-slate-200 text-slate-800'];
  return <span className={'inline-block whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold ' + tone}>{label}</span>;
}

export function EnquiriesModule({ user }: { user: AuthUser }) {
  const caps = user.access?.capabilities;
  const [rows, setRows] = useState<Enquiry[] | null>(null);
  const [approvers, setApprovers] = useState(1);
  const [search, setSearch] = useState('');
  const [type, setType] = useState('ALL');
  const [show, setShow] = useState<'ALL' | 'ENQUIRY' | 'PENDING'>('ALL');
  const [week, setWeek] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [mode, setMode] = useState<'view' | 'register' | 'decline'>('view');
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState<CompanyForm>(EMPTY_COMPANY);
  const [portal, setPortal] = useState<'SME' | 'CLIENT'>('CLIENT');
  const [reason, setReason] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [skipped, setSkipped] = useState<Array<{ row: number; reason: string }>>([]);
  const file = useRef<HTMLInputElement>(null);
  const open = rows?.find((r) => r.id === openId) || null;

  const load = async () => {
    try {
      const data = await apiFetch<{ enquiries: Enquiry[]; approvers: number }>('/enquiries');
      setRows(data.enquiries);
      setApprovers(data.approvers);
    } catch (e) {
      setRows((prev) => prev || []);
      setMessage({ ok: false, text: e instanceof Error ? e.message : 'Enquiries could not be loaded.' });
    }
  };
  useEffect(() => { void load(); }, []);

  /** Runs one change, refreshes the list and reports the outcome where the person is looking. */
  const run = async (work: () => Promise<string>) => {
    if (busy) return false;
    setBusy(true);
    setMessage(null);
    try { const text = await work(); await load(); setMessage({ ok: true, text }); return true; }
    catch (e) { setMessage({ ok: false, text: e instanceof Error ? e.message : 'Please try again.' }); return false; }
    finally { setBusy(false); }
  };
  const send = <T,>(path: string, method: string, body?: object) => apiFetch<T>('/enquiries' + path, { method, body: body ? JSON.stringify(body) : undefined });

  const show1 = (e: Enquiry) => { setOpenId(e.id); setMode('view'); setReason(''); setNotes(e.notes || ''); setMessage(null); };
  const close = () => { setOpenId(null); setMode('view'); };
  const startRegister = (e: Enquiry) => {
    setForm({ companyName: e.company_name || '', registrationNumber: e.registration_number || '', kraPin: e.kra_pin || '', sector: e.sector || (e.enquiry_type === 'INFRASTRUCTURE' ? 'Internet and telecom (ISP)' : ''),
      county: e.county || '', address: e.address || '', contactName: e.contact_name, email: e.email || '', phone: e.phone || '', payday: String(e.payday || 28), employees: e.employees ? String(e.employees) : '' });
    setPortal(e.portal || (['SALARY_ADVANCE', 'OVERDRAFT'].includes(e.enquiry_type) ? 'SME' : 'CLIENT'));
    setMessage(null);
    setMode('register');
  };

  const approve = async (e: Enquiry) => {
    const link = Boolean(e.existing_company);
    if (!window.confirm(link
      ? `${e.existing_company} is already registered with this number. Have you confirmed that ${e.contact_name} works there? Approving gives them access to that company on the ${PORTALS[e.portal!]}.`
      : `Approve ${e.company_name}? This registers the company and emails ${e.email} a link to set a password for the ${PORTALS[e.portal!]}.`)) return;
    await run(async () => {
      const r = await send<{ pendingApproval?: boolean; message?: string; emailSent: boolean }>(`/${e.id}/decision`, 'POST', { decision: 'APPROVE', linkCompany: link });
      if (r.pendingApproval) return r.message!;
      return r.emailSent ? `Approved. A link to set a password was emailed to ${e.email}.` : 'Approved, but the email could not be sent. Use "Send link again".';
    });
  };
  const remove = async (e: Enquiry) => {
    if (!window.confirm(`Delete the ${e.kind === 'REGISTRATION' ? 'registration' : 'enquiry'} from ${e.contact_name}? This cannot be undone.`)) return;
    if (await run(async () => { await send(`/${e.id}`, 'DELETE'); return 'Deleted.'; })) close();
  };
  const importFile = async (f: File) => {
    setSkipped([]);
    await run(async () => {
      const list = websiteEnquiries(readRosterCsv(await f.text()));
      const r = await send<{ added: number; duplicates: number; skipped: Array<{ row: number; reason: string }> }>('/import', 'POST', { rows: list });
      setSkipped(r.skipped);
      return `${r.added} added${r.duplicates ? `, ${r.duplicates} already here` : ''}${r.skipped.length ? `, ${r.skipped.length} skipped` : ''}.`;
    });
  };

  const list = rows || [];
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return list.filter((e) => (type === 'ALL' || e.enquiry_type === type) && (!week || isThisWeek(e)) &&
      (show === 'ALL' || (show === 'PENDING' ? e.status === 'PENDING' : e.kind === 'ENQUIRY')) &&
      (!q || [e.contact_name, e.company_name, e.email, e.phone, e.registration_number].some((v) => v?.toLowerCase().includes(q))));
  }, [rows, search, type, show, week]);
  const count = (test: (e: Enquiry) => boolean) => list.filter(test).length;
  const pending = count((e) => e.status === 'PENDING');

  const banner = message && <p role={message.ok ? 'status' : 'alert'} className={'rounded-xl border px-4 py-3 text-sm ' + (message.ok ? 'border-emerald-300 bg-emerald-50 text-emerald-900' : 'border-rose-300 bg-rose-50 text-rose-900')}>{message.text}</p>;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-display text-xl font-bold text-[#162E6E]">Enquiries</h1>
          <p className="text-sm text-[#4A5878]">Website enquiries and companies registering on the SME and Payroll portals.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {caps?.canAdd && <button type="button" disabled={busy} className={outline + ' inline-flex items-center gap-2'} onClick={() => file.current?.click()}><Upload aria-hidden="true" className="h-4 w-4" />Import CSV</button>}
          <input ref={file} type="file" accept=".csv,text/csv" className="hidden" aria-label="Website enquiries CSV file" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void importFile(f); }} />
          <button type="button" disabled={!filtered.length} className={outline + ' inline-flex items-center gap-2'} onClick={() => downloadCsv('MKASH enquiries.csv',
            ['Date', 'Type', 'Name', 'Company', 'Email', 'Phone', 'Message', 'Status', 'Source'],
            filtered.map((e) => [e.created_at, TYPES[e.enquiry_type], e.contact_name, e.company_name || '', e.email || '', e.phone || '', e.message, STATUSES[e.status][0], SOURCES[e.source] || e.source]))}><Download aria-hidden="true" className="h-4 w-4" />Export CSV</button>
          {caps?.canAdd && <button type="button" className={solid + ' inline-flex items-center gap-2'} onClick={() => { setAdding(true); setMessage(null); }}><Plus aria-hidden="true" className="h-4 w-4" />Add enquiry</button>}
        </div>
      </div>
      {!open && !adding && banner}
      {skipped.length > 0 && !open && <ul className="max-h-40 overflow-y-auto rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">{skipped.map((s) => <li key={s.row}>Row {s.row}: {s.reason}</li>)}</ul>}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {([['Total', list.length], ['This week', count(isThisWeek)], ['Awaiting approval', pending], ['Infrastructure', count((e) => e.enquiry_type === 'INFRASTRUCTURE')],
          ['Overdraft', count((e) => e.enquiry_type === 'OVERDRAFT')], ['Salary advance', count((e) => e.enquiry_type === 'SALARY_ADVANCE')]] as Array<[string, number]>).map(([label, n]) => (
          <div key={label} className="rounded-2xl border border-[#DCE4F2] bg-white p-4"><div className="text-xs font-semibold text-[#4A5878]">{label}</div><div className="mt-1 text-2xl font-bold tabular-nums text-[#162E6E]">{n}</div></div>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:w-72">
          <Search aria-hidden="true" className="absolute left-3 top-3 h-4 w-4 text-[#4A5878]" />
          <input type="search" aria-label="Search enquiries" placeholder="Search name, company, email" value={search} onChange={(e) => setSearch(e.target.value)} className={input + ' min-h-10 pl-9'} />
        </div>
        <Chip on={show === 'PENDING'} onClick={() => setShow(show === 'PENDING' ? 'ALL' : 'PENDING')}>Awaiting approval{pending ? ` (${pending})` : ''}</Chip>
        <Chip on={show === 'ENQUIRY'} onClick={() => setShow(show === 'ENQUIRY' ? 'ALL' : 'ENQUIRY')}>Enquiries only</Chip>
        <Chip on={week} onClick={() => setWeek(!week)}>This week</Chip>
        <span aria-hidden="true" className="mx-1 hidden h-6 w-px bg-[#C9D4EA] lg:block" />
        <Chip on={type === 'ALL'} onClick={() => setType('ALL')}>All types</Chip>
        {Object.entries(TYPES).filter(([key]) => key === type || list.some((e) => e.enquiry_type === key)).map(([key, label]) => <Chip key={key} on={type === key} onClick={() => setType(key)}>{label}</Chip>)}
      </div>

      <div className="overflow-hidden rounded-2xl border border-[#DCE4F2] bg-white">
        {!rows ? <p role="status" className="p-8 text-center text-sm text-[#4A5878]">Loading enquiries...</p>
          : !filtered.length ? <p className="p-8 text-center text-sm text-[#4A5878]">{list.length ? 'Nothing matches these filters.' : 'No enquiries yet. Import the list from the website, or add one.'}</p>
          : <>
            <table className="hidden w-full text-left text-sm md:table">
              <thead className="bg-[#F7F9FE] text-xs text-[#4A5878]"><tr>{['When', 'Type', 'Name', 'Company', 'Contact', 'Status', ''].map((h, i) => <th key={i} scope="col" className="px-4 py-3 font-semibold">{h || <span className="sr-only">Actions</span>}</th>)}</tr></thead>
              <tbody>{filtered.map((e) => (
                <tr key={e.id} className="border-t border-[#E7EDF8] align-top">
                  <td className="whitespace-nowrap px-4 py-3 text-[#4A5878]">{when(e.created_at)}</td>
                  <td className="px-4 py-3">{TYPES[e.enquiry_type]}<div className="text-xs text-[#4A5878]">{SOURCES[e.source] || e.source}</div></td>
                  <td className="px-4 py-3 font-semibold text-[#162E6E]">{e.contact_name}</td>
                  <td className="px-4 py-3">{e.company_name || 'Not given'}</td>
                  <td className="px-4 py-3"><div className="break-all">{e.email}</div><div>{e.phone}</div></td>
                  <td className="px-4 py-3"><StatusPill status={e.status} /></td>
                  <td className="whitespace-nowrap px-4 py-3 text-right"><button type="button" className="min-h-9 px-2 font-semibold text-[#123EB2] underline" onClick={() => show1(e)} aria-label={'View ' + e.contact_name}>View</button></td>
                </tr>))}</tbody>
            </table>
            <ul className="divide-y divide-[#E7EDF8] md:hidden">{filtered.map((e) => (
              <li key={e.id}><button type="button" onClick={() => show1(e)} className="flex w-full items-start justify-between gap-3 px-4 py-3 text-left">
                <span className="min-w-0"><span className="block font-semibold text-[#162E6E]">{e.contact_name}</span><span className="block text-sm">{e.company_name || TYPES[e.enquiry_type]}</span><span className="block text-xs text-[#4A5878]">{when(e.created_at)}</span></span>
                <StatusPill status={e.status} />
              </button></li>))}</ul>
          </>}
      </div>

      <Modal open={Boolean(open)} onClose={close} title={open ? (mode === 'register' ? (open.kind === 'ENQUIRY' ? 'Upgrade to a registration' : 'Edit registration') : open.company_name || open.contact_name) : ''}
        subtitle={open && mode === 'view' ? `${open.kind === 'REGISTRATION' ? 'Registration' : 'Enquiry'} · ${SOURCES[open.source] || open.source} · ${when(open.created_at)}` : undefined}>
        {open && mode === 'view' && (
          <div className="space-y-4 text-sm">
            {banner}
            <div className="flex flex-wrap items-center gap-2"><StatusPill status={open.status} />{open.portal && <span className="text-[#4A5878]">{PORTALS[open.portal]}</span>}{open.signed > 0 && <span className="text-[#4A5878]">{open.signed} of {approvers} approvals</span>}</div>
            {open.email_in_use && <p className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-amber-950">This email already has a portal login. Edit the registration and use a different email before approving.</p>}
            {open.existing_company && <p className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-amber-950"><strong>{open.existing_company}</strong> is already registered with this number. Approving gives this person access to that company, so call the company first.</p>}
            <dl className="grid gap-3 rounded-xl bg-[#F7F9FE] p-4 sm:grid-cols-2">
              {([['Contact person', open.contact_name], ['Interested in', TYPES[open.enquiry_type]], ['Email', open.email], ['Phone', open.phone], ['Registration number', open.registration_number], ['KRA PIN', open.kra_pin],
                ['Type of business', open.sector], ['County', open.county], ['Physical address', open.address], ['Employees', open.employees], ['Payday', open.portal === 'SME' && open.payday ? `Day ${open.payday}` : null],
                ['Policies accepted', open.consent ? when(open.consent.acceptedAt) : null], ['Prepared by', open.prepared_by_name], [open.status === 'DECLINED' ? 'Declined by' : 'Approved by', open.decided_by_name],
                ['Reason', open.decision_note], ['Company record', open.linked_company], ['Password', open.status === 'APPROVED' ? (open.password_set_at ? 'Set' : 'Not set yet') : null]] as Array<[string, string | number | null]>)
                .filter(([, v]) => v !== null && v !== '').map(([k, v]) => <div key={k}><dt className="text-xs text-[#4A5878]">{k}</dt><dd className="break-words font-semibold text-[#162E6E]">{v}</dd></div>)}
            </dl>
            {open.message && <div><h4 className="font-semibold text-[#162E6E]">Message</h4><p className="mt-1 whitespace-pre-wrap break-words">{open.message}</p></div>}
            {caps?.canEdit ? <form onSubmit={(e) => { e.preventDefault(); void run(async () => { await send(`/${open.id}`, 'PATCH', { notes }); return 'Notes saved.'; }); }}>
              <label htmlFor="enquiry-notes" className="font-semibold text-[#162E6E]">Notes for the team</label>
              <textarea id="enquiry-notes" rows={2} maxLength={4000} value={notes} onChange={(e) => setNotes(e.target.value)} className={input + ' mt-1 py-2'} />
              {notes !== (open.notes || '') && <button type="submit" disabled={busy} className={outline + ' mt-2'}>Save notes</button>}
            </form> : open.notes && <p><strong>Notes:</strong> {open.notes}</p>}
            {open.status === 'PENDING' && !open.can_decide && caps?.canApprove && <p className="text-[#4A5878]">You prepared or already approved this registration. Another approver must decide it.</p>}
            <div className="flex flex-wrap gap-2 border-t border-[#E7EDF8] pt-4">
              {open.can_decide && <button type="button" disabled={busy || open.email_in_use} className={solid} onClick={() => void approve(open)}>{busy ? 'Please wait...' : 'Approve and give access'}</button>}
              {open.can_decide && <button type="button" disabled={busy} className={outline} onClick={() => { setMode('decline'); setMessage(null); }}>Decline</button>}
              {caps?.canAdd && open.kind === 'ENQUIRY' && <button type="button" disabled={busy} className={solid} onClick={() => startRegister(open)}>Upgrade to registration</button>}
              {caps?.canAdd && open.kind === 'REGISTRATION' && open.status !== 'APPROVED' && <button type="button" disabled={busy} className={outline} onClick={() => startRegister(open)}>Edit details</button>}
              {caps?.canEdit && open.kind === 'ENQUIRY' && open.status !== 'CONTACTED' && <button type="button" disabled={busy} className={outline} onClick={() => void run(async () => { await send(`/${open.id}`, 'PATCH', { status: 'CONTACTED' }); return 'Marked as contacted.'; })}>Mark contacted</button>}
              {caps?.canEdit && open.kind === 'ENQUIRY' && open.status !== 'CLOSED' && <button type="button" disabled={busy} className={outline} onClick={() => void run(async () => { await send(`/${open.id}`, 'PATCH', { status: 'CLOSED' }); return 'Enquiry closed.'; })}>Close enquiry</button>}
              {caps?.canApprove && open.status === 'APPROVED' && !open.password_set_at && <button type="button" disabled={busy} className={outline} onClick={() => void run(async () => { await send(`/${open.id}/resend`, 'POST', {}); return `A new link was emailed to ${open.email}.`; })}>Send link again</button>}
              {caps?.canDelete && open.status !== 'APPROVED' && <button type="button" disabled={busy} className="min-h-10 rounded-xl px-4 text-sm font-semibold text-rose-700 hover:bg-rose-50 sm:ml-auto" onClick={() => void remove(open)}>Delete</button>}
            </div>
          </div>
        )}
        {open && mode === 'decline' && (
          <form className="space-y-3 text-sm" onSubmit={async (e) => { e.preventDefault(); if (await run(async () => {
            const r = await send<{ emailSent: boolean }>(`/${open.id}/decision`, 'POST', { decision: 'DECLINE', reason });
            return r.emailSent ? 'Declined. The applicant was told by email.' : 'Declined. No email was sent, so let the applicant know.'; })) setMode('view'); }}>
            {banner}
            <label htmlFor="decline-reason" className="font-semibold text-[#162E6E]">Why are you declining it?</label>
            <textarea id="decline-reason" required autoFocus rows={3} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} className={input + ' py-2'} />
            <p className="text-[#4A5878]">Only MKASH staff see this reason.</p>
            <div className="flex gap-2"><button type="submit" disabled={busy || !reason.trim()} className={solid}>Decline registration</button><button type="button" className={outline} onClick={() => setMode('view')}>Back</button></div>
          </form>
        )}
        {open && mode === 'register' && (
          <form className="space-y-4 text-sm" onSubmit={async (e) => { e.preventDefault(); if (await run(async () => { await send(`/${open.id}/registration`, 'POST', { ...form, portal }); return 'Registration saved and waiting for approval.'; })) setMode('view'); }}>
            {banner}
            <p className="text-[#4A5878]">{open.kind === 'ENQUIRY' ? 'The enquiry details are already filled in. Add what is missing.' : 'Saving sends the corrected details for approval again.'}</p>
            <fieldset><legend className="mb-1 text-xs font-semibold text-[#4A5878]">Portal they will use</legend>
              <div className="flex flex-wrap gap-2">{(['CLIENT', 'SME'] as const).map((p) => <label key={p} className={'flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border px-4 font-semibold ' + (portal === p ? 'border-[#162E6E] bg-[#F3F6FC] text-[#162E6E]' : 'border-[#C9D4EA]')}><input type="radio" name="portal" checked={portal === p} onChange={() => setPortal(p)} />{PORTALS[p]}</label>)}</div>
            </fieldset>
            <CompanyFields form={form} set={setForm} payroll={portal === 'SME'} disabled={busy} />
            <div className="flex gap-2"><button type="submit" disabled={busy} className={solid}>{busy ? 'Saving...' : 'Send for approval'}</button><button type="button" className={outline} onClick={() => setMode('view')}>Back</button></div>
          </form>
        )}
      </Modal>

      <Modal open={adding} onClose={() => setAdding(false)} title="Add enquiry" subtitle="For someone who called, emailed or walked in.">
        <form className="grid gap-3 text-sm sm:grid-cols-2" onSubmit={async (e) => {
          e.preventDefault();
          const data = Object.fromEntries(new FormData(e.currentTarget));
          if (await run(async () => { await send('', 'POST', data); return 'Enquiry added.'; })) setAdding(false);
        }}>
          {message && !message.ok && <div className="sm:col-span-2">{banner}</div>}
          <label className="font-semibold text-[#4A5878]">Name<input name="contactName" required maxLength={120} className={input + ' mt-1 font-normal'} /></label>
          <label className="font-semibold text-[#4A5878]">Company<input name="companyName" maxLength={160} className={input + ' mt-1 font-normal'} /></label>
          <label className="font-semibold text-[#4A5878]">Email<input name="email" type="email" maxLength={254} className={input + ' mt-1 font-normal'} /></label>
          <label className="font-semibold text-[#4A5878]">Mobile number<input name="phone" type="tel" maxLength={16} placeholder="0712 345 678" className={input + ' mt-1 font-normal'} /></label>
          <label className="font-semibold text-[#4A5878]">Interested in<select name="type" className={input + ' mt-1 font-normal'}>{Object.entries(TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <label className="font-semibold text-[#4A5878]">How they reached us<select name="source" defaultValue="PHONE" className={input + ' mt-1 font-normal'}>{Object.entries(SOURCES).filter(([k]) => !k.endsWith('_PORTAL')).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <label className="font-semibold text-[#4A5878] sm:col-span-2">Message<textarea name="message" rows={3} maxLength={4000} className={input + ' mt-1 py-2 font-normal'} /></label>
          <div className="sm:col-span-2"><button type="submit" disabled={busy} className={solid}>{busy ? 'Saving...' : 'Add enquiry'}</button></div>
        </form>
      </Modal>
    </div>
  );
}
