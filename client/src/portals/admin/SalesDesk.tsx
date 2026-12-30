import { PASSWORD_INPUT } from '../../utils/password';
import React, { useEffect, useState } from 'react';
import { UserPlus, Eye, EyeOff, MoreHorizontal } from 'lucide-react';
import type { AuthUser } from '../../types';
import { apiFetch } from '../../api/client';
import { Grid, Tiles, Dialog, money, date, search, matches, total } from './EmployerDesk';
import './SalesDesk.css';
type Row = Record<string, any>;
type Save = (path: string, data?: Row, method?: string) => Promise<boolean>;
type Props = { data: Row; user: AuthUser; save: Save; error: string; busy: boolean };
function Avatar({ person: p, sub }: { person: Row; sub?: string }) {
  return (
    <span className="sales-person">
      <span aria-hidden="true" className="sales-initials">
        {p.full_name
          .split(/\s+/)
          .map((s: string) => s[0])
          .slice(0, 2)
          .join('')
          .toUpperCase()}
      </span>
      <span>
        {p.full_name}
        <small>{sub}</small>
      </span>
    </span>
  );
}
function Password({ name, label, required }: { name: string; label: string; required: boolean }) {
  const [show, toggle] = useState(false);
  return (
    <div className="relative">
      <label>
        {label}
        <input
          type={show ? 'text' : 'password'}
          style={{ paddingRight: 48 }}
          name={name}
          {...PASSWORD_INPUT}
          required={required}
          autoComplete="new-password"
          placeholder={required ? 'Min. 8 characters' : 'Leave blank to keep password'}
        />
      </label>
      <button
        type="button"
        style={{ position: 'absolute', bottom: 1, right: 1, border: 0 }}
        aria-label={(show ? 'Hide ' : 'Show ') + label}
        onClick={() => toggle(!show)}
      >
        {show ? <EyeOff size={16} /> : <Eye size={16} />}
      </button>
    </div>
  );
}
const form = (e: React.FormEvent<HTMLFormElement>) => {
  e.preventDefault();
  return Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
};
function SalesLogin({ p, save }: { p: Row; save: Save }) {
  const [warning, warn] = useState('');
  const exists = !!p.login_status;
  return (
    <details>
      <summary>
        Sales portal login
        <small>
          {exists
            ? p.login_status + ' · ' + p.login_email
            : 'Create credentials for ' + p.full_name + ' to sign in to the sales dashboard'}
        </small>
      </summary>
      <form
        key={[p.login_email, p.login_status, p.login_phone].join()}
        style={{ maxWidth: 460 }}
        onSubmit={async (e) => {
          const el = e.currentTarget,
            d = form(e);
          if (d.password !== d.repeat) return warn('Passwords must match.');
          warn('');
          if (
            await save(
              '/affiliate/sales/' + p.id + '/login',
              { email: d.email, phone: d.phone, password: d.password || undefined },
              'PATCH',
            )
          )
            el.reset();
        }}
      >
        <label>
          Login email
          <input required name="email" type="email" defaultValue={p.login_email || p.email} />
        </label>
        <label>
          OTP mobile number
          <input required name="phone" type="tel" defaultValue={p.login_phone || p.phone} />
        </label>
        <Password name="password" label="New password" required={!exists} />
        <Password name="repeat" label="Confirm password" required={!exists} />
        {warning && <p role="alert">{warning}</p>}
        <div className="bar">
          <button className="primary">{exists ? 'Update login' : 'Create login'}</button>
          {exists && (
            <button
              type="button"
              className="danger"
              onClick={() => {
                const status = p.login_status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
                if (confirm('Set access for ' + p.full_name + ' to ' + status + '?'))
                  void save('/affiliate/sales/' + p.id + '/login', { status }, 'PATCH');
              }}
            >
              {p.login_status === 'ACTIVE' ? 'Disable access' : 'Enable access'}
            </button>
          )}
        </div>
      </form>
    </details>
  );
}
const success = (r: Row) => (r.funded ? ((100 * r.settled) / r.funded).toFixed(1) + '%' : '—');
function Team({ data, user, save, error, busy }: Props) {
  const [q, filter] = useState(''),
    [query, searchCompany] = useState(''),
    [selected, select] = useState(''),
    [menu, setMenu] = useState(''),
    [edit, setEdit] = useState<Row>(),
    [warning, warn] = useState('');
  const caps = user.access!.capabilities,
    manage = user.access!.allowedSubmodules.includes('settings:roles') && !user.isPreview;
  const people: Row[] = data.people.map((p: Row) => {
    const companies = data.companies.filter((s: Row) => s.owner === p.id);
    return {
      ...p,
      companies,
      employees: total(companies, 'employees'),
      gross: total(companies, 'gross'),
      funded: total(companies, 'funded'),
      settled: total(companies, 'settled'),
    };
  });
  const person = people.find((p) => p.id === selected);
  if (person)
    return (
      <>
        <button className="link" onClick={() => select('')}>
          ← Back to Sales Team
        </button>
        <h2>Sales Person Details</h2>
        <p className="mb-5">{person.full_name} performance overview</p>
        <Tiles
          values={[
            ['Companies Onboarded', String(person.companies.length)],
            ['Employees Onboarded', String(person.employees)],
            ['Total Disbursed', money(person.gross)],
            ['Loan Success Rate', success(person)],
          ]}
        />
        {manage &&
          person.status === 'ACTIVE' &&
          person.login_status !== 'LOCKED' &&
          (person.login_status ? caps.canEdit : caps.canAdd) && <SalesLogin key={person.id} p={person} save={save} />}
        <small className="mb-3">
          Repayment success counts settled salary advances as a share of funded advances.
        </small>
        {search(query, searchCompany, 'Search companies')}
        <Grid
          key={query}
          name="Companies"
          rows={person.companies.filter((s: Row) => matches(query, s.legal_name, s.registration_number))}
          cols={[
            [
              'Company',
              (s) => (
                <>
                  {s.legal_name}
                  <small>{s.registration_number}</small>
                </>
              ),
            ],
            ['Employees', (s) => s.employees],
            ['Loan Disbursed', (s) => money(s.gross)],
            ['Loan Repayment Success Rate', success],
          ]}
        />
      </>
    );
  const start = (p: Row) => {
    warn('');
    setMenu('');
    setEdit(p);
  };
  return (
    <>
      <div className="bar spread">
        <div>
          <h2>Sales Persons</h2>
          <p>Sales staff and portal accounts ({people.length}). Company contacts are listed under Companies.</p>
        </div>
        {manage && caps.canAdd && (
          <button className="primary" onClick={() => start({})}>
            <UserPlus size={16} /> Add Sales Person
          </button>
        )}
      </div>
      {search(q, filter, 'Search sales team')}
      <Grid
        key={q}
        name="Sales persons"
        rows={people.filter((p) => matches(q, p.email, p.full_name, p.phone, p.staff_number, p.affiliate_code))}
        cols={[
          [
            'Sales Person Name',
            (p) => (
              <button
                className="link"
                onClick={() => {
                  searchCompany('');
                  select(p.id);
                  setMenu('');
                }}
              >
                <Avatar person={p} sub={p.staff_number || p.affiliate_code} />
              </button>
            ),
          ],
          ['Email Address', (p) => p.email],
          ['Phone Number', (p) => p.phone],
          ['Total Companies', (p) => p.companies.length],
          ['Total Employees', (p) => p.employees],
          ['Loan Disbursed', (p) => money(p.gross)],
          [
            'Actions',
            (p) => (
              <>
                <button
                  aria-label={'Actions for ' + p.full_name}
                  aria-expanded={menu === p.id}
                  onClick={() => setMenu(menu === p.id ? '' : p.id)}
                >
                  <MoreHorizontal size={17} />
                </button>
                {menu === p.id && (
                  <div className="grid gap-1 mt-2">
                    <button
                      onClick={() => {
                        select(p.id);
                        searchCompany('');
                        setMenu('');
                      }}
                    >
                      View details
                    </button>
                    {caps.canEdit && !user.isPreview && <button onClick={() => start(p)}>Edit Details</button>}
                    {manage && caps.canDelete && (
                      <button
                        className="danger"
                        onClick={() => {
                          if (
                            confirm(
                              'Remove ' +
                                p.full_name +
                                ' from Sales Team and end their access and future accruals? Companies and financial history will be retained.',
                            )
                          )
                            void save('/affiliate/sales/' + p.id, {}, 'DELETE');
                        }}
                      >
                        Delete
                      </button>
                    )}
                  </div>
                )}
              </>
            ),
          ],
        ]}
      />
      {edit && (
        <Dialog
          title={edit.id ? 'Edit Sales Person' : 'Add Sales Person'}
          close={() => {
            if (!busy) setEdit(undefined);
          }}
        >
          <p className="mb-4">Sales team member · Company contacts are managed separately</p>
          <form
            onSubmit={async (e) => {
              const d = form(e);
              warn('');
              if (await save('/affiliate/sales' + (edit.id ? '/' + edit.id : ''), d, edit.id ? 'PATCH' : 'POST')) {
                setEdit(undefined);
                filter(d.email.trim());
              } else warn('Check the fields below.');
            }}
          >
            <label>
              Full Name *<input name="name" required defaultValue={edit.full_name} />
            </label>
            <label>
              Staff / ID Number
              <input name="staff" maxLength={60} placeholder="Optional" defaultValue={edit.staff_number} />
            </label>
            <label>
              Email Address *<input name="email" type="email" required defaultValue={edit.email} />
            </label>
            <label>
              Phone Number *<input name="phone" required type="tel" defaultValue={edit.phone} />
            </label>
            {!edit.id && <Password label="Portal Password *" name="password" required />}
            <p>
              {edit.id
                ? 'Login and payout details are managed separately.'
                : 'The phone number will be used for SMS verification and as the initial M-Pesa payout account.'}
            </p>
            {warning && <p role="alert">{error || warning}</p>}
            <div className="bar spread mt-4">
              <button type="button" onClick={() => setEdit(undefined)}>
                Cancel
              </button>
              <button disabled={busy} className="primary">
                {edit.id ? 'Save Changes' : 'Add Sales Person'}
              </button>
            </div>
          </form>
        </Dialog>
      )}
    </>
  );
}

function Rate({ p, save, defaultBps }: { p?: Row; save: Save; defaultBps: number }) {
  const rate = p?.commission_rate_bps ?? defaultBps;
  const [value, set] = useState((rate / 100).toFixed(2));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const bps = Math.round(Number(value) * 100);
        if (p) void save('/affiliate/' + p.id + '/rate', { commissionRateBps: bps }, 'PATCH');
        else
          void save(
            '/operations/settings/rates-rules',
            {
              updates: [{ key: 'AFF_YEAR1_DEFAULT_PCT', value: (bps / 100).toFixed(2) }],
              reason: 'Update default sales commission rate',
            },
            'PUT',
          );
      }}
    >
      {!p && <small>Default commission rate (%)</small>}
      <div className="flex gap-2 items-center flex-wrap">
        <input
          type="number"
          min="0.25"
          max="1"
          step="0.01"
          required
          style={{ width: 94 }}
          value={value}
          aria-label={p ? 'Commission rate for ' + p.full_name : 'Default commission rate (%)'}
          onChange={(e) => set(e.target.value)}
        />
        <button className="primary">{p ? 'Save rate' : 'Save default'}</button>
      </div>
      {p && (
        <small>
          {p.follows ? 'Default' : 'Custom'} · Future accruals{' '}
          {!p.follows && (
            <button className="link" type="button" onClick={() => save('/affiliate/sales/' + p.id + '/default')}>
              Use default
            </button>
          )}
        </small>
      )}
    </form>
  );
}
function Payments({ data, user, save, error, busy }: Props) {
  const [range, setRange] = useState('This year'),
    [month, setMonth] = useState(''),
    [seller, setSeller] = useState(''),
    [status, setStatus] = useState(''),
    [view, setView] = useState(''),
    [message, setMessage] = useState('');
  const caps = user.access!.capabilities,
    canEdit = caps.canEdit && !user.isPreview;
  const people: Row[] = data.people;
  const today = data.today,
    year = Number(today.slice(0, 4)),
    quarter = Math.floor((Number(today.slice(5, 7)) - 1) / 3) * 3;
  const start =
    range === 'This year'
      ? year + '-01-01'
      : range === 'Last quarter'
        ? new Date(Date.UTC(year, quarter - 3, 1)).toISOString().slice(0, 10)
        : range === 'Last 30 days'
          ? new Date(Date.parse(today) - 29 * 86400000).toISOString().slice(0, 10)
          : '';
  const end = range === 'Last quarter' ? new Date(Date.UTC(year, quarter, 0)).toISOString().slice(0, 10) : today;
  const filtered: Row[] = data.items.filter(
    (r: Row) =>
      r.disbursement_date >= start &&
      r.disbursement_date <= end &&
      (!month || r.disbursement_date.slice(5, 7) === month) &&
      (!seller || r.affiliate_id === seller) &&
      (!status || (status === 'Pending' ? ['ACCRUED', 'APPROVED', 'HELD'].includes(r.status) : r.status === status)),
  );
  const live = filtered.filter((r) => r.status !== 'REVERSED'),
    paid = live.filter((r) => r.status === 'PAID');
  const byMonth = new Map<string, Row>();
  for (const r of filtered) {
    const period = r.disbursement_date.slice(0, 7),
      id = r.affiliate_id + '-' + period;
    if (!byMonth.has(id))
      byMonth.set(id, {
        id,
        period,
        person: people.find((p) => p.id === r.affiliate_id),
        items: [],
        base: 0,
        amount: 0,
      });
    const group = byMonth.get(id)!;
    group.items.push(r);
    if (r.status !== 'REVERSED') {
      group.base += r.commission_base_cents;
      group.amount += r.commission_amount_cents;
    }
  }
  const current = byMonth.get(view);
  useEffect(() => {
    if (view && !current) setView('');
  }, [view, !!current]);
  const label = (r: Row) =>
    new Date(r.period + '-01').toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  const open = (r: Row) => {
    setMessage('');
    setView(r.id);
  };
  const act = async (r: Row, next: string, ref?: string) => {
    if (
      !confirm(
        (next === 'PAID'
          ? 'Record reconciled payment of ' + money(r.commission_amount_cents)
          : next === 'HELD'
            ? 'Hold commission'
            : 'Approve commission') +
          ' for ' +
          current?.person.full_name +
          '?',
      )
    )
      return;
    const ok = await save('/affiliate/commissions/' + r.id + '/status', { status: next, statementRef: ref });
    setMessage(ok ? 'Commission updated.' : 'Action failed.');
  };
  return (
    <>
      <div className="bar spread">
        <div>
          <h2>Commission Payments</h2>
          <p>Manage and track sales person commission payments</p>
        </div>
        <div className="box">
          {canEdit && user.access?.allowedSubmodules.includes('settings:rates-rules') ? (
            <Rate key={data.defaultBps} defaultBps={data.defaultBps} save={save} />
          ) : (
            <>Default commission rate {(data.defaultBps / 100).toFixed(2)}%</>
          )}
        </div>
      </div>
      <Tiles
        values={[
          ['Total Disbursed', money(total(live, 'commission_base_cents'))],
          ['Total Commission', money(total(live, 'commission_amount_cents'))],
          ['Pending Payout', money(total(live, 'commission_amount_cents') - total(paid, 'commission_amount_cents'))],
          ['Paid', money(total(paid, 'commission_amount_cents'))],
        ]}
      />
      <div className="bar">
        <select aria-label="Date range" value={range} onChange={(e) => setRange(e.target.value)}>
          {['Last 30 days', 'Last quarter', 'This year', 'All time'].map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>
        <select aria-label="Month" value={month} onChange={(e) => setMonth(e.target.value)}>
          <option value="">All Months</option>
          {Array.from({ length: 12 }, (_, i) => (
            <option key={i} value={String(i + 1).padStart(2, '0')}>
              {new Date(2020, i, 1).toLocaleDateString('en-GB', { month: 'long' })}
            </option>
          ))}
        </select>
        <select aria-label="Sales Person" value={seller} onChange={(e) => setSeller(e.target.value)}>
          <option value="">Sales Person</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.full_name}
            </option>
          ))}
        </select>
        <select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All Status</option>
          {['Pending', 'ACCRUED', 'APPROVED', 'HELD', 'PAID', 'REVERSED'].map((v) => (
            <option key={v} value={v}>
              {v}
            </option>
          ))}
        </select>
        <button
          onClick={() => {
            setMonth('');
            setRange('This year');
            setSeller('');
            setStatus('');
          }}
        >
          Reset
        </button>
      </div>
      <small>
        Year-one payroll financing and salary advances · 0.25%–1.00%. Rate edits affect future accruals. Totals
        exclude reversals.
      </small>
      {seller &&
        canEdit &&
        people
          .filter((p) => p.id === seller && p.status === 'ACTIVE')
          .map((p) => (
            <details key={p.id}>
              <summary>Future rate · {p.full_name}</summary>
              <Rate key={p.commission_rate_bps} p={p} save={save} defaultBps={data.defaultBps} />
            </details>
          ))}
      <Grid
        name="Commission payments"
        key={[range, month, seller, status].join()}
        rows={[...byMonth.values()]}
        cols={[
          [
            'Sales Person Name',
            (r) => (
              <button className="link" onClick={() => open(r)}>
                <Avatar person={r.person} sub={r.person.email} />
              </button>
            ),
          ],
          ['Month', label],
          ['Total Disbursed', (r) => money(r.base)],
          [
            'Commission Rate',
            (r) => (
              <>
                <strong>
                  {[...new Set(r.items.map((c: Row) => (c.rate_bps / 100).toFixed(2) + '%'))].join(', ')} booked
                </strong>
                {canEdit && r.person.status === 'ACTIVE' && (
                  <Rate key={r.person.commission_rate_bps} p={r.person} save={save} defaultBps={data.defaultBps} />
                )}
              </>
            ),
          ],
          ['Commission Payout', (r) => <strong style={{ color: '#08764f' }}>{money(r.amount)}</strong>],
          [
            'Status',
            (r) => (
              <span className={'pill ' + (r.items.every((c: Row) => c.status === 'PAID') ? 'ok' : '')}>
                {[...new Set(r.items.map((c: Row) => c.status))].join(' · ')}
              </span>
            ),
          ],
          [
            'Action',
            (r) => (
              <>
                {r.items.every((c: Row) => c.status === 'PAID' && c.paid_on) && (
                  <small>
                    Paid on{' '}
                    {date(
                      r.items
                        .map((c: Row) => c.paid_on)
                        .sort()
                        .at(-1),
                    )}
                  </small>
                )}
                <button onClick={() => open(r)}>
                  {r.items.some((c: Row) => c.status === 'APPROVED') ? 'Record payout' : 'View details'}
                </button>
              </>
            ),
          ],
        ]}
      />
      {current && (
        <Dialog
          title={current.person.full_name + ' · ' + label(current)}
          close={() => {
            if (!busy) setView('');
          }}
        >
          {message && <p role="status">{error || message}</p>}
          {current.items.map((c: Row) => (
            <section key={c.id} className="box">
              <strong>
                {c.legal_name} · {money(c.commission_amount_cents)}
              </strong>
              <small>
                {date(c.disbursement_date)} · {c.product_family.replaceAll('_', ' ')}
              </small>
              <p>
                {money(c.commission_base_cents)} × {(c.rate_bps / 100).toFixed(2)}% · {c.status}
              </p>
              <p>
                Source · {c.source_ref || c.facility_id} · {c.id}
              </p>
              {c.status === 'PAID' && (
                <p>
                  Payment · {c.payment_ref || 'Reference unavailable'} · {c.journal || 'Journal unavailable'} ·{' '}
                  {date(c.paid_on)}
                </p>
              )}
              {!user.isPreview && caps.canApprove && (
                <div className="bar mt-2">
                  {['ACCRUED', 'HELD'].includes(c.status) && (
                    <button onClick={() => act(c, 'APPROVED')}>Approve</button>
                  )}
                  {['ACCRUED', 'APPROVED'].includes(c.status) && <button onClick={() => act(c, 'HELD')}>Hold</button>}
                </div>
              )}
              {c.status === 'APPROVED' && caps.canPay && !user.isPreview && (
                <form onSubmit={(e) => void act(c, 'PAID', form(e).statementRef)}>
                  <label>
                    Outbound statement reference
                    <input name="statementRef" required />
                  </label>
                  <p>Records an existing matched payout. No funds will be sent.</p>
                  <button className="primary" disabled={busy}>
                    Confirm payment
                  </button>
                </form>
              )}
            </section>
          ))}
        </Dialog>
      )}
    </>
  );
}
export default function SalesDesk({ user, commissions }: { user: AuthUser; commissions: boolean }) {
  const [data, set] = useState<Row>(),
    [error, fail] = useState(''),
    [busy, wait] = useState(false),
    [notice, notify] = useState('');
  const load = async () => set(await apiFetch<Row>('/affiliate/sales' + (commissions ? '/payments' : '')));
  const refresh = async () => {
    wait(true);
    fail('');
    notify('');
    try {
      await load();
    } catch (e: any) {
      fail(e.message);
    } finally {
      wait(false);
    }
  };
  useEffect(() => {
    void refresh();
  }, []);
  const save: Save = async (path, data = {}, method = 'POST') => {
    if (busy) return false;
    wait(true);
    fail('');
    notify('');
    try {
      await apiFetch(path, { method, body: JSON.stringify(data) });
      try {
        await load();
        notify('Changes saved.');
      } catch {
        set(undefined);
        fail('Saved. Refresh to reload.');
      }
      return true;
    } catch (e: any) {
      fail(e.message);
      return false;
    } finally {
      wait(false);
    }
  };
  const Page = commissions ? Payments : Team;
  return (
    <div className="employer-desk sales-desk">
      {(notice || error) && (
        <div role="status" className="note bar spread">
          <span>{error || notice}</span>
          <button
            onClick={() => {
              notify('');
              fail('');
            }}
          >
            Dismiss
          </button>
        </div>
      )}
      <fieldset disabled={busy} style={{ minWidth: 0 }}>
        {data && <Page data={data} user={user} save={save} error={error} busy={busy} />}
      </fieldset>
      <button className="link" disabled={busy} onClick={refresh}>
        {busy ? 'Loading…' : 'Refresh'}
      </button>
    </div>
  );
}
