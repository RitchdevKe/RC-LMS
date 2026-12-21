import { mayDo } from '../../utils/access';
import { CompanyCreditActions } from './CompanyCreditActions';
import React, { useState, useEffect, useRef } from 'react';
import { Building2, Copy, Download, Search, X } from 'lucide-react';
import { apiFetch, downloadKycOriginal } from '../../api/client';
import type { AuthUser } from '../../types';
import { workbook, report } from './deskExports';
import './EmployerDesk.css';

type Row = Record<string, any>;
type Props = { user: AuthUser; page: 'companies' | 'transactions'; apply?: (id: string, family: string) => void; navigate: (id: string) => void };
type Column = [string, (r: Row) => React.ReactNode];
const money = (n: number) => 'Ksh ' + (n / 100).toLocaleString('en-KE', { maximumFractionDigits: 2 });
const date = (v: string) =>
  v
    ? new Date(v).toLocaleDateString('en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'Africa/Nairobi',
      })
    : '—';
const day = (v: string) => new Date(v).toLocaleDateString('sv-SE', { timeZone: 'Africa/Nairobi' });
const funded = (r: Row) =>
  ['DISBURSED', 'EMPLOYER_OVERDUE', 'SETTLED_BY_PAYROLL_NETTING', 'SETTLED_BY_EMPLOYER_REMITTANCE'].includes(
    r.status,
  );
const open = (r: Row) => ['DISBURSED', 'EMPLOYER_OVERDUE'].includes(r.status);
const total = (a: Row[], field = 'requested_amount_cents') => a.reduce((t, r) => t + Number(r[field]), 0);
const badge = (v: string) => (
  <span
    className={
      'pill ' + (['VERIFIED', 'Approved', 'ACTIVE', 'DISBURSED'].includes(v) || v.startsWith('SETTLED') ? 'ok' : '')
    }
  >
    {v.replaceAll('_', ' ')}
  </span>
);
const state = (s: Row) =>
  ['CLOSED', 'SUSPENDED'].includes(s.status) ? s.status : s.kyb_status === 'VERIFIED' ? 'Approved' : s.kyb_status;
const matches = (q: string, ...values: unknown[]) => values.join(' ').toLowerCase().includes(q.trim().toLowerCase());
const search = (q: string, set: (s: string) => void, label: string) => (
  <div className="bar">
    <Search size={17} />
    <input
      style={{ width: 390 }}
      type="search"
      aria-label={label}
      placeholder={label}
      value={q}
      onChange={(e) => set(e.target.value)}
    />
  </div>
);
function Grid({ rows, cols, name }: { rows: Row[]; cols: Column[]; name: string }) {
  const [page, set] = useState(0);
  const n = Math.min(page, Math.max(0, Math.ceil(rows.length / 10) - 1));
  return (
    <div className="gridbox">
      <div className="overflow-x-auto">
        <table aria-label={name}>
          <thead>
            <tr>
              {cols.map(([k]) => (
                <th key={k}>{k}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(n * 10, n * 10 + 10).map((r) => (
              <tr key={r.id}>
                {cols.map(([k, cell]) => (
                  <td key={k} data-label={k}>
                    <div>{cell(r) ?? '—'}</div>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length && <p className="p-5">No matching {name.toLowerCase()}.</p>}
      <div className="bar">
        <button disabled={!n} onClick={() => set(n - 1)}>
          Previous
        </button>
        <button disabled={10 * (n + 1) >= rows.length} onClick={() => set(n + 1)}>
          Next
        </button>
        <small className="ml-auto">
          {rows.length ? n * 10 + 1 : 0}–{Math.min(rows.length, 10 * n + 10)} of {rows.length}
        </small>
      </div>
    </div>
  );
}
function Tiles({ values, highlight = false }: { values: [string, React.ReactNode][]; highlight?: boolean }) {
  return (
    <div className="tiles">
      {values.map(([title, v], i) => (
        <div key={title} className={highlight && !i ? 'blue' : ''}>
          <small>{title}</small>
          <strong>{v || '—'}</strong>
        </div>
      ))}
    </div>
  );
}
function Dialog({ title, close, children }: { title: string; close: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close();
  }, []);
  return (
    <dialog
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      aria-label={title}
    >
      <div className="bar spread">
        <h2>{title}</h2>
        <button aria-label="Close" onClick={close}>
          <X size={16} />
        </button>
      </div>
      {children}
    </dialog>
  );
}
const isMpesa = (r: Row) => r.rail === 'MPESA_B2C' || String(r.payout_destination).startsWith('MPESA:');
const txFields: [string, (r: Row) => string | number][] = [
  ['Transaction ID', (r) => r.advance_no],
  ['Company', (r) => r.legal_name],
  ['Employee', (r) => r.employee_name],
  ['National ID', (r) => r.national_id || ''],
  ['Gross Amount', (r) => r.requested_amount_cents / 100],
  ['Total Fees', (r) => r.processing_fee_cents / 100],
  ['B2C Charges', () => 'N/A'],
  ['Service Fee', (r) => r.processing_fee_cents / 100],
  ['Net Amount', (r) => r.net_payout_cents / 100],
  ['M-Pesa Number', (r) => (isMpesa(r) ? String(r.payout_destination).replace(/^MPESA:/, '') : '')],
  ['M-Pesa Code', (r) => r.receipt || (isMpesa(r) ? r.provider_ref : '') || ''],
  ['Date', (r) => day(r.requested_at)],
  ['Status', (r) => r.status],
  ['Channel', (r) => r.channel],
  ['Payment reference', (r) => r.provider_ref || r.instruction_ref || ''],
  ['Journal', (r) => r.journal_id || ''],
];
function Transactions({ rows, notify }: { rows: Row[]; notify: (s: string) => void }) {
  const [q, setQ] = useState(''),
    [company, setCompany] = useState(''),
    [status, setStatus] = useState(''),
    [from, setFrom] = useState(''),
    [to, setTo] = useState('');
  const [menu, setMenu] = useState(false),
    [detail, setDetail] = useState<Row>();
  const list = rows.filter(
    (r) =>
      (!company || r.sme_id === company) &&
      (!status || r.status === status) &&
      (!from || day(r.requested_at) >= from) &&
      (!to || day(r.requested_at) <= to) &&
      matches(
        q,
        r.id,
        r.advance_no,
        r.national_id,
        r.provider_ref,
        r.receipt,
        r.instruction_ref,
        r.employee_name,
        r.legal_name,
        r.payout_destination,
      ),
  );
  const paid = list.filter(funded);
  const save = async (pdf: boolean) => {
    setMenu(false);
    const data = [txFields.map(([k]) => k), ...list.map((r) => txFields.map(([, v]) => v(r)))];
    try {
      if (pdf) await report(data);
      else workbook('transactions', data);
    } catch {
      notify('Export failed. Try a smaller date range.');
    }
  };
  return (
    <>
      <div className="bar spread">
        <div>
          <h1>All Transactions</h1>
          <p>View and manage all salary advance disbursements</p>
        </div>
        <button disabled={!list.length} aria-expanded={menu} onClick={() => setMenu(!menu)}>
          <Download size={16} /> Export ▾
        </button>
      </div>
      {menu && (
        <div className="bar justify-end">
          <button onClick={() => save(false)}>Export as Excel (.xlsx)</button>
          <button onClick={() => save(true)}>Export as PDF</button>
        </div>
      )}
      <div className="bar">
        <select aria-label="Transaction Status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Transaction Status</option>
          {[...new Set(rows.map((r) => r.status))].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <select aria-label="Company" value={company} onChange={(e) => setCompany(e.target.value)}>
          <option value="">Company</option>
          {[...new Map(rows.map((r) => [r.sme_id, r.legal_name])).entries()].map(([id, n]) => (
            <option key={id} value={id}>
              {n}
            </option>
          ))}
        </select>
        From <input type="date" aria-label="From" value={from} max={to} onChange={(e) => setFrom(e.target.value)} />{' '}
        To <input type="date" aria-label="To" min={from} value={to} onChange={(e) => setTo(e.target.value)} />
        <button
          onClick={() => {
            setCompany('');
            setStatus('');
            setQ('');
            setFrom('');
            setTo('');
          }}
        >
          Reset
        </button>
      </div>
      {from && to && from > to && <p role="alert">Choose an end date on or after the start date.</p>}
      {search(q, setQ, 'Search national ID, M-Pesa code, transaction ID…')}
      <Tiles
        highlight
        values={[
          ['Total Disbursed (GMV)', money(total(paid))],
          ['Processing fees', money(total(paid, 'processing_fee_cents'))],
          ['Net disbursed', money(total(paid, 'net_payout_cents'))],
          ['Funded transactions', String(paid.length)],
        ]}
      />
      <small>
        Amounts in KES · Nairobi request dates · Service fees are included in total fees. B2C charges are not recorded
        separately.
      </small>
      <Grid
        name="Transactions"
        key={JSON.stringify([q, company, status, from, to])}
        rows={list}
        cols={txFields.map(
          ([k, v], i): Column => [
            k,
            (r) =>
              i === 0 ? (
                <div className="flex items-center gap-1">
                  <button className="link" onClick={() => setDetail(r)}>
                    {r.advance_no}
                  </button>
                  <button
                    aria-label={'Copy ' + r.advance_no}
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(r.advance_no);
                        notify('Transaction ID copied.');
                      } catch {
                        notify('Copy this reference manually: ' + r.advance_no);
                      }
                    }}
                  >
                    <Copy size={13} />
                  </button>
                </div>
              ) : k === 'Status' ? (
                badge(r.status)
              ) : typeof v(r) === 'number' ? (
                money(Number(v(r)) * 100)
              ) : (
                v(r) || '—'
              ),
          ],
        )}
      />
      {detail && (
        <Dialog title={detail.advance_no} close={() => setDetail(undefined)}>
          <Tiles
            values={[
              ['Company', detail.legal_name],
              ['Employee', detail.employee_name],
              ['Roster snapshot', detail.snapshot_id],
              ['Payment instruction', detail.instruction],
              ['Provider reference', detail.receipt || detail.provider_ref],
              ['Journal', detail.journal_id],
              ['Settlement', detail.settlement_ref],
              ['Status', badge(detail.status)],
            ]}
          />
        </Dialog>
      )}
    </>
  );
}

type Save = (url: string, data: Row, method?: string) => Promise<boolean>;
function Onboard({
  user,
  affiliates,
  close,
  save,
  error,
}: {
  error: string;
  user: AuthUser;
  affiliates: Row[];
  close: () => void;
  save: Save;
}) {
  const [step, set] = useState(1),
    [data, update] = useState<Row>({ relationshipManager: user.fullName });
  const field = (label: string, key: string, type = 'text') => (
    <label>
      {label} *
      <input
        required
        type={type}
        value={data[key] || ''}
        pattern={type === 'tel' ? '(\\+?254|0)[17][0-9]{8}' : undefined}
        onChange={(e) => update({ ...data, [key]: e.target.value })}
      />
    </label>
  );
  return (
    <Dialog title="Add New Company" close={close}>
      <p>Onboard a new employer to the platform</p>
      <form
        key={step}
        onSubmit={(e) => {
          e.preventDefault();
          if (step === 1) set(2);
          else
            void save('/crm/smes', {
              ...data,
              tradingName: data.legalName,
              payrollDayOfMonth: Number(data.nextPayrollDate.slice(-2)),
            });
        }}
      >
        <div className="bar mt-5">
          <Building2 />
          <h2>
            Step {step}/2 {step === 1 ? 'Company Details' : 'Registration & payroll'}
          </h2>
        </div>
        {step === 1 ? (
          <>
            {field('Company Name', 'legalName')}
            {field('Registration', 'registrationNumber')}
            {field('Contact Person', 'primaryContactName')}
            <label>
              Sales Person
              <select
                value={data.referredByAffiliateId || ''}
                onChange={(e) => {
                  const a = affiliates.find((a) => a.id === e.target.value);
                  update({
                    ...data,
                    referredByAffiliateId: e.target.value,
                    relationshipManager: a?.full_name || user.fullName,
                  });
                }}
              >
                <option value="">Admin · {user.fullName}</option>
                {affiliates.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.full_name}
                  </option>
                ))}
              </select>
            </label>
            {field('Contact Email', 'primaryContactEmail', 'email')}
            {field('Contact Phone', 'primaryContactPhone', 'tel')}
            {field('Business Address', 'address')}
          </>
        ) : (
          <>
            {field('Company KRA PIN', 'kraPin')}
            {field('County', 'county')}
            {field('Sector', 'sector')}
            {field('Next payroll date', 'nextPayrollDate', 'date')}
            <p>Open the saved company to upload its documents, review KYB and create the employer login.</p>
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <div className="bar spread mt-4">
          <button type="button" onClick={() => (step === 1 ? close() : set(1))}>
            {step === 1 ? 'Cancel' : 'Back'}
          </button>
          <button className="primary">{step === 1 ? 'Next' : 'Add Company'}</button>
        </div>
      </form>
    </Dialog>
  );
}
function Roster({ profile }: { profile: Row }) {
  const [filter, set] = useState(''),
    [asc, sort] = useState(true);
  const rows: Row[] = profile.employees
    .map((e: Row) => {
      const loans = profile.salaryAdvances.filter(
        (a: Row) => a.employee_id === e.id && open(a) && a.remaining_cents > 0,
      );
      const balance = total(loans, 'remaining_cents');
      return {
        ...e,
        balance,
        after: e.net_salary_cents - balance,
        due:
          loans
            .map((a: Row) => a.due_date)
            .filter(Boolean)
            .sort()[0] || (balance ? profile.sme.next_payroll_date : null),
        estimated: balance && !loans.some((a: Row) => a.due_date),
      };
    })
    .filter((e: Row) => !filter || (filter === 'loans' ? e.balance > 0 : e.status === filter))
    .sort((a: Row, b: Row) => (asc ? 1 : -1) * a.full_name.localeCompare(b.full_name));
  const members = rows.filter((r) => r.balance > 0);
  return (
    <>
      <div className="bar spread">
        <h2>Employee Details ({rows.length})</h2>
        <select aria-label="Employee filter" value={filter} onChange={(e) => set(e.target.value)}>
          <option value="">All employees</option>
          <option value="loans">Loan members</option>
          {[...new Set<string>(profile.employees.map((e: Row) => e.status))].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <button
          disabled={!members.length}
          onClick={() =>
            workbook('loan-members', [
              [
                'Company',
                'Employee Name',
                'ID Number',
                'Phone Number',
                'Loan Amount (KES)',
                'Net Salary After Loan (KES)',
                'Status',
                'Due Date',
                'Date source',
              ],
              ...members.map((e) => [
                profile.sme.legal_name,
                e.full_name,
                e.national_id,
                e.phone,
                e.balance / 100,
                e.after / 100,
                e.status,
                e.due || '',
                e.estimated ? 'Next payroll' : 'Invoice',
              ]),
            ])
          }
        >
          <Download size={16} />
          Download Loan Members
        </button>
      </div>
      <button className="link" onClick={() => sort(!asc)}>
        Employee Name {asc ? '↑' : '↓'}
      </button>
      <Grid
        name="Employees"
        key={filter}
        rows={rows}
        cols={[
          ['Employee Name', (e) => e.full_name],
          ['ID Number', (e) => e.national_id],
          ['Phone Number', (e) => e.phone],
          ['Loan Amount', (e) => money(e.balance)],
          ['Net Salary After Loan', (e) => money(e.after)],
          ['Status', (e) => badge(e.status)],
          ['Due Date', (e) => date(e.due) + (e.estimated ? ' (next payroll)' : '')],
        ]}
      />
    </>
  );
}
function Login({ profile, save, user }: { profile: Row; save: Save; user: AuthUser }) {
  const s = profile.sme,
    owner = profile.portalUsers.find((u: Row) => u.portal === 'SME' && u.role === 'PRIMARY_OWNER');
  const [show, set] = useState(false),
    [err, error] = useState('');
  const can =
    mayDo(user, owner ? 'canEdit' : 'canAdd', 'settings:roles') &&
    !user.isPreview &&
    s.status === 'ACTIVE';
  return (
    <details>
      <summary>
        Employer portal login
        <small>{owner ? owner.email + ' · ' + owner.status : 'Create credentials for the employer dashboard'}</small>
      </summary>
      {can ? (
        <form
          style={{ maxWidth: 470 }}
          onSubmit={async (e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const d = Object.fromEntries(new FormData(form));
            if (d.password !== d.repeat) return error('Passwords must match.');
            error('');
            if (
              await save(
                '/sme/team' + (owner ? '/' + owner.id : ''),
                {
                  smeId: s.id,
                  email: d.email,
                  phone: d.phone,
                  password: d.password || undefined,
                  ...(owner ? {} : { fullName: s.primary_contact_name, role: 'PRIMARY_OWNER' }),
                },
                owner ? 'PATCH' : 'POST',
              )
            ) {
              form.reset();
              set(false);
            }
          }}
        >
          <label>
            Login email
            <input name="email" required type="email" defaultValue={owner?.email || s.primary_contact_email} />
          </label>
          <label>
            OTP mobile number
            <input
              name="phone"
              required
              pattern="(\+?254|0)[17][0-9]{8}"
              defaultValue={owner?.phone || s.primary_contact_phone}
            />
          </label>
          <label>
            {owner ? 'New password (optional)' : 'Password'}
            <input
              name="password"
              autoComplete="new-password"
              type={show ? 'text' : 'password'}
              required={!owner}
              minLength={8}
            />
          </label>
          <label>
            Confirm password
            <input name="repeat" autoComplete="new-password" type={show ? 'text' : 'password'} required={!owner} />
          </label>
          {err && <p role="alert">{err}</p>}
          <div className="bar">
            <button type="button" onClick={() => set(!show)}>
              {show ? 'Hide' : 'Show'} passwords
            </button>
            <button className="primary">{owner ? 'Update login' : 'Create login'}</button>
            {owner && (
              <button
                type="button"
                className="danger"
                onClick={() => {
                  const status = owner.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
                  if (confirm('Set this employer login to ' + status + '?'))
                    void save('/sme/team/' + owner.id, { smeId: s.id, status }, 'PATCH');
                }}
              >
                {owner.status === 'ACTIVE' ? 'Disable access' : 'Enable access'}
              </button>
            )}
          </div>
        </form>
      ) : (
        <p>Login changes require an active company and team administration permission.</p>
      )}
    </details>
  );
}

const kinds: Record<string, string> = {
  BUSINESS_CERTIFICATE: 'Business Certificate',
  CR12_OWNERSHIP: 'CR12 (≤ 6 months)',
  OWNER_ID: 'Owner ID',
  KRA_PIN: 'Company KRA PIN certificate',
  OTHER: 'Other company document',
};
function Evidence({
  profile,
  user,
  save,
  notify,
}: {
  profile: Row;
  user: AuthUser;
  save: Save;
  notify: (s: string) => void;
}) {
  const [kind, set] = useState('BUSINESS_CERTIFICATE'),
    [file, pick] = useState<File>(),
    [issued, issue] = useState('');
  const docs: Row[] = profile.documents;
  const allowed = user.access?.allowedSubmodules.some((m) => ['kyc:documents', 'kyc:verification', 'registration:customer360'].includes(m));
  const review = mayDo(user, 'canApprove', 'kyc:documents', 'kyc:verification', 'registration:customer360') && !user.isPreview;
  const latest = Object.keys(kinds)
    .slice(0, 4)
    .map((k) => docs.find((d) => d.doc_type === k));
  const today = day(new Date().toISOString());
  const ready = latest
    .slice(0, 3)
    .every(
      (d, i) =>
        d?.has_original &&
        d.status === 'VERIFIED' &&
        (!d.expiry_date || d.expiry_date >= today) &&
        (i !== 1 || d.expiry_date),
    );
  const upload = async () => {
    if (!file || !file.size || file.size > 8388608 || !/(\.pdf|\.docx?)$/i.test(file.name))
      return notify('Select a PDF or Word file up to 8 MB.');
    let expiryDate: string | undefined;
    if (kind === 'CR12_OWNERSHIP') {
      if (!issued || issued > today) return notify('Select a valid CR12 issue date.');
      const dt = new Date(issued);
      const original = dt.getUTCDate();
      dt.setUTCDate(1);
      dt.setUTCMonth(dt.getUTCMonth() + 6);
      dt.setUTCDate(
        Math.min(original, new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate()),
      );
      expiryDate = dt.toISOString().slice(0, 10);
      if (expiryDate < today) return notify('CR12 must be issued within the last six months.');
    }
    const reader = new FileReader();
    reader.onerror = () => notify('Could not read the selected file.');
    reader.onload = async () => {
      if (
        await save('/crm/kyc/documents', {
          subjectType: 'SME',
          subjectId: profile.sme.id,
          docType: kind,
          title: kinds[kind] + (expiryDate ? ' · issued ' + issued : ''),
          fileName: file.name,
          expiryDate,
          contentBase64: String(reader.result).split(',')[1],
        })
      ) {
        pick(undefined);
        issue('');
      }
    };
    reader.readAsDataURL(file);
  };
  return (
    <>
      <section className="box">
        <h2>Document verification</h2>
        <p>Review the latest original for each required document.</p>
        {latest.map((d, i) => (
          <div key={i} className="bar spread mt-3">
            <span>
              {Object.values(kinds)[i]} {i < 3 ? '*' : ''}
              <small>
                {d?.title}
                {d?.expiry_date ? ' · expires ' + date(d.expiry_date) : ''}
              </small>
            </span>
            {d
              ? badge(
                  !d.has_original ? 'Metadata only' : d.expiry_date && d.expiry_date < today ? 'EXPIRED' : d.status,
                )
              : badge('Missing')}
          </div>
        ))}
        <div className="bar">
          {badge(state(profile.sme))}
          {profile.payrollRegistration && <p>{profile.payrollRegistration.notice_id?'Payroll KYB approval email sent':profile.payrollRegistration.approved_at?'Approval email pending':'Payroll financing registration awaiting KYB review'}</p>}
          {!user.isPreview && mayDo(user, 'canEdit', 'registration:smes', 'kyc:verification', 'registration:customer360') && mayDo(user, 'canApprove', 'registration:smes', 'kyc:verification', 'registration:customer360') &&
            (profile.sme.kyb_status !== 'VERIFIED'||(profile.payrollRegistration && !profile.payrollRegistration.approved_at)) && (
            <>
              <button
                disabled={!ready}
                className="primary"
                onClick={() => save('/crm/smes/' + profile.sme.id, { kybStatus: 'VERIFIED' }, 'PATCH')}
              >
                {profile.payrollRegistration?'Approve payroll KYB':'Approve company'}
              </button>
              <button
                onClick={() => {
                  if (confirm('Reject company KYB?'))
                    void save('/crm/smes/' + profile.sme.id, { kybStatus: 'REJECTED' }, 'PATCH');
                }}
              >
                Reject
              </button>
            </>
          )}
        </div>
      </section>
      <section className="box">
        <h2>All uploaded documents ({docs.length})</h2>
        {mayDo(user, 'canAdd', 'kyc:documents', 'kyc:verification', 'registration:customer360') && !user.isPreview && (
          <div
            className="drop mt-3"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              pick(e.dataTransfer.files[0]);
            }}
          >
            <label>
              Document type
              <select value={kind} onChange={(e) => set(e.target.value)}>
                {Object.entries(kinds).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            {kind === 'CR12_OWNERSHIP' && (
              <label>
                CR12 issue date
                <input type="date" max={today} value={issued} onChange={(e) => issue(e.target.value)} />
              </label>
            )}
            <label>
              Click or drop PDF or Word documents here (max 8 MB)
              <input
                key={file?.name || 'none'}
                type="file"
                accept=".pdf,.doc,.docx"
                onChange={(e) => pick(e.target.files?.[0])}
              />
            </label>
            {file && <p>{file.name}</p>}
            <button disabled={!file} onClick={upload}>
              Upload company document
            </button>
          </div>
        )}
        {docs.map((d) => (
          <div key={d.id} className="bar spread mt-4">
            <div>
              {d.title}
              <small>
                {d.file_name} · v{d.version} · {d.status}
              </small>
            </div>
            {allowed && !!d.has_original && (
              <button onClick={() => downloadKycOriginal(d.id, d.file_name).catch((e) => notify(e.message))}>
                View original
              </button>
            )}
            {review && !!d.has_original && d.status === 'PENDING' && (
              <>
                <button
                  disabled={!!d.expiry_date && d.expiry_date < today}
                  onClick={() => save('/crm/kyc/documents/' + d.id + '/verify', { status: 'VERIFIED' })}
                >
                  Verify
                </button>
                <button
                  onClick={() => {
                    const notes = prompt('Reason for rejection');
                    if (notes?.trim())
                      void save('/crm/kyc/documents/' + d.id + '/verify', { status: 'REJECTED', notes });
                  }}
                >
                  Reject document
                </button>
              </>
            )}
          </div>
        ))}
      </section>
    </>
  );
}

export default function EmployerDesk({ user, page, navigate, apply }: Props) {
  const [rows, setRows] = useState<Row[]>([]),
    [affiliates, setAff] = useState<Row[]>([]),
    [profile, setProfile] = useState<Row>();
  const [q, setQ] = useState(''),
    [add, setAdd] = useState(false),
    [edit, setEdit] = useState(false),
    [notice, notify] = useState(''),
    [busy, wait] = useState(false),
    [error, fail] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const tx = page === 'transactions',
    s = profile?.sme;
  const load = async (id?: string) => {
    if (id) {
      setProfile(await apiFetch<Row>('/crm/smes/' + id + '/360'));
      return;
    }
    if (tx) setRows((await apiFetch<Row>('/crm/advance-transactions')).rows);
    else {
      const d = await apiFetch<Row>('/crm/customers');
      setRows(d.smes);
      setAff(d.affiliates);
      setProfile(undefined);
    }
  };
  const show = async (id?: string) => {
    if (busy) return;
    notify('');
    wait(true);
    try {
      await load(id);
      root.current?.closest('main')?.scrollTo(0, 0);
    } catch (e: any) {
      notify(e.message);
    } finally {
      wait(false);
    }
  };
  useEffect(() => {
    void show();
  }, []);
  const save: Save = async (url, data, method = 'POST') => {
    if (busy) return false;
    wait(true);
    notify('');
    fail('');
    try {
      const result = await apiFetch<Row>(url, { method, body: JSON.stringify(data) });
      setAdd(false);
      setEdit(false);
      try {
        await load(result.sme?.id || s?.id);
        notify('Saved successfully.');
      } catch {
        notify('Saved. Refresh to load the latest data.');
      }
      return true;
    } catch (e: any) {
      fail(e.message);
      notify(e.message);
      return false;
    } finally {
      wait(false);
    }
  };
  const caps = user.access?.capabilities;
  const list = rows.filter((r) =>
    matches(
      q,
      r.legal_name,
      r.trading_name,
      r.registration_number,
      r.id,
      r.primary_contact_name,
      r.primary_contact_phone,
      r.primary_contact_email,
      r.kra_pin,
      state(r),
    ),
  );
  const title = (r: Row) => (
    <button className="link" onClick={() => show(r.id)}>
      <span>
        {r.legal_name}
        <small>{r.id}</small>
      </span>
    </button>
  );
  const sales = new Map<string, Row>();
  if (!tx)
    for (const r of rows) {
      const name = r.affiliate_name || r.relationship_manager || 'Unassigned',
        id = r.referred_by_affiliate_id || name;
      const item = sales.get(id) || { id, name, count: 0, employees: 0, amount: 0 };
      item.count++;
      item.employees += r.employee_count;
      item.amount += Number(r.disbursed_cents || 0);
      sales.set(id, item);
    }
  return (
    <div ref={root} className="employer-desk">
      {notice && (
        <div role="status" className="note bar spread">
          {notice}
          <button onClick={() => notify('')}>Dismiss</button>
        </div>
      )}
      <fieldset className="min-w-0" disabled={busy}>
        <div className="bar spread">
          {tx && <button className="link" onClick={() => navigate('loans:salary-advance')}>
            Salary advance operations ↗
          </button>}
          <button onClick={() => show(s?.id)}>{busy ? 'Loading…' : 'Refresh'}</button>
        </div>
        {tx ? (
          <Transactions rows={rows} notify={notify} />
        ) : profile ? (
          <>
            <div className="bar spread">
              <div>
                <button className="link" onClick={() => show()}>
                  ← Companies
                </button>
                <h2>{s.legal_name}</h2>
                <small>
                  {s.id} · {s.registration_number}
                </small>
              </div>
              {caps?.canEdit && !user.isPreview && (
                <button
                  onClick={() => {
                    fail('');
                    setEdit(true);
                  }}
                >
                  Edit company
                </button>
              )}
              {caps?.canEdit && caps.canDelete && !user.isPreview && s.status !== 'CLOSED' && (
                <button
                  className="danger"
                  onClick={() => {
                    if (
                      confirm(
                        'Close ' +
                          s.legal_name +
                          ' and suspend its employer logins? Historical records are retained.',
                      )
                    )
                      void save('/crm/smes/' + s.id, { status: 'CLOSED' }, 'PATCH');
                  }}
                >
                  Close company
                </button>
              )}
            </div>
            <CompanyCreditActions company={s} user={user} apply={apply} />
            <Tiles
              values={[
                ['Contact Person', s.primary_contact_name],
                [
                  'Sales Person',
                  affiliates.find((a) => a.id === s.referred_by_affiliate_id)?.full_name || s.relationship_manager,
                ],
                ['Loan Disbursed', money(total(profile.salaryAdvances.filter(funded)))],
                ['Number of Employees', String(profile.employees.length)],
                ['Status', badge(state(s))],
                ['Onboarded Date', date(s.created_at)],
              ]}
            />
            <Login key={s.id} user={user} profile={profile} save={save} />
            <h2 className="mb-3">Contact Details</h2>
            <Tiles
              values={[
                ['Email', s.primary_contact_email],
                ['Phone Number', s.primary_contact_phone],
                ['Address', s.address],
                ['Company KRA PIN', s.kra_pin],
                [
                  'Director KRA PINs',
                  profile.directors
                    .filter((d: Row) => d.capacity === 'DIRECTOR')
                    .map((d: Row) => d.full_name + ' · ' + (d.kra_pin || 'Not recorded'))
                    .join(', ') || 'Not recorded',
                ],
              ]}
            />
            {caps?.canEdit && !user.isPreview && profile.directors.some((d: Row) => d.capacity === 'DIRECTOR') && (
              <details>
                <summary>Update director KRA PINs</summary>
                {profile.directors
                  .filter((d: Row) => d.capacity === 'DIRECTOR')
                  .map((d: Row) => (
                    <form
                      key={d.id}
                      onSubmit={(e) => {
                        e.preventDefault();
                        void save(
                          '/crm/directors/' + d.id + '/pin',
                          { kraPin: new FormData(e.currentTarget).get('pin') },
                          'PATCH',
                        );
                      }}
                    >
                      <label>
                        {d.full_name}
                        <input
                          name="pin"
                          pattern="[a-zA-Z][0-9]{9}[a-zA-Z]"
                          placeholder="KRA PIN"
                          required
                          defaultValue={d.kra_pin}
                        />
                      </label>
                      <button>Save PIN</button>
                    </form>
                  ))}
              </details>
            )}
            <Evidence profile={profile} user={user} save={save} notify={notify} />
            <details>
              <summary>Payments · Salary advance recovery</summary>
              <Grid name="Payments" rows={profile.salaryAdvances.filter(funded)} cols={[
                ['Transaction ID',r=>r.advance_no],['Employee',r=>r.employee_name],
                ['Loan amount',r=>money(r.requested_amount_cents)],
                ['Amount paid',r=>money(r.requested_amount_cents-r.remaining_cents)],
                ['Balance',r=>money(r.remaining_cents)],
                ['Method',r=>r.settled_via_batch_id?'Payroll':r.status==='SETTLED_BY_EMPLOYER_REMITTANCE'?'Remittance':'—'],
                ['Reference',r=>r.settlement_ref||r.settled_via_batch_id],['Status',r=>badge(r.status)]
              ]}/>
              {user.access?.allowedSubmodules.includes('payments:inbound')&&<button onClick={()=>navigate('payments:inbound')}>Open inbound payments</button>}
            </details>
            <Roster profile={profile} />
            {edit && (
              <Dialog title="Edit company" close={() => setEdit(false)}>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void save('/crm/smes/' + s.id, Object.fromEntries(new FormData(e.currentTarget)), 'PATCH');
                  }}
                >
                  {caps?.canApprove&&<>
                    <label>Company registration number<input name="registrationNumber" required defaultValue={s.registration_number} readOnly={!!s.registration_number&&s.kyb_status==='VERIFIED'}/></label>
                    <label>Company KRA PIN<input name="kraPin" required defaultValue={s.kra_pin} readOnly={!!s.kra_pin&&s.kyb_status==='VERIFIED'}/></label>
                  </>}
                  <label>County<input name="county" required defaultValue={s.county} maxLength={80}/></label>
                  {Object.entries({
                    legalName: ['legal_name', 'Legal name'],
                    tradingName: ['trading_name', 'Trading name'],
                    address: ['address', 'Physical address'],
                    primaryContactName: ['primary_contact_name', 'Primary contact name'],
                    primaryContactPhone: ['primary_contact_phone', 'Primary contact phone'],
                    primaryContactEmail: ['primary_contact_email', 'Primary contact email'],
                    relationshipManager: ['relationship_manager', 'Relationship manager'],
                  } as Record<string, [string, string]>).map(([key, [col, label]]) => (
                    <label key={key}>
                      {label}
                      <input
                        required
                        name={key}
                        type={key === 'primaryContactEmail' ? 'email' : 'text'}
                        defaultValue={s[col]}
                      />
                    </label>
                  ))}
                  <p>Use Employer portal login to change the login email or OTP number separately.</p>
                  {error && <p role="alert">{error}</p>}
                  <button className="primary">Save changes</button>
                </form>
              </Dialog>
            )}
          </>
        ) : (
          <>
            <div className="bar spread">
              <div>
                <h2>Companies</h2>
                <p>All onboarded companies</p>
              </div>
              {caps?.canAdd && !user.isPreview && (
                <button
                  className="primary"
                  onClick={() => {
                    fail('');
                    setAdd(true);
                  }}
                >
                  <Building2 size={16} />
                  Add Company
                </button>
              )}
            </div>
            {search(q, setQ, 'Search companies')}
            <Grid
              key={q}
              rows={list}
              name="Companies"
              cols={[
                ['Company', (r) => <>
                  {title(r)}
                  <CompanyCreditActions company={r} user={user} apply={apply} />
                </>],
                ['Reg.Number', (r) => r.registration_number],
                ['Phone Number', (r) => r.primary_contact_phone],
                ['Contact Person', (r) => r.primary_contact_name],
                ['Email', (r) => r.primary_contact_email],
                ['Status', (r) => badge(state(r))],
                ['Joined', (r) => date(r.created_at)],
                ['Actions', (r) => <button onClick={() => show(r.id)}>View details</button>],
              ]}
            />
            <details>
              <summary>Sales team · Company portfolio</summary>
              <Grid
                name="Sales team"
                rows={[...sales.values()]}
                cols={[
                  ['Sales person', (r) => r.name],
                  ['Companies', (r) => r.count],
                  ['Active employees', (r) => r.employees],
                  ['Loan disbursed', (r) => money(r.amount)],
                ]}
              />
            </details>
            {add && (
              <Onboard user={user} affiliates={affiliates} close={() => setAdd(false)} save={save} error={error} />
            )}
          </>
        )}
      </fieldset>
    </div>
  );
}

export { Grid, Tiles, Dialog, money, date, search, matches, total };
