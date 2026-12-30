import { useMemo, useState } from 'react';
import { ChevronDown, LayoutGrid, RotateCcw, Search } from 'lucide-react';
import { apiFetch } from '../../api/client';
import { ADMIN_NAV_MODULES } from '../../components/layout/navConfig';
import type { AuthUser } from '../../types';
import type { SettingsHubPayload } from './SettingsModule';

interface Screen { id: string; label: string; moduleKey: string }
interface Submodule { id: string; label: string; screens: Screen[]; follows?: string }
interface Module { id: string; label: string; subs: Submodule[] }
interface Change { moduleKey: string; submoduleId: string; allowed: boolean | null }
type Feature = NonNullable<SettingsHubPayload['featureCatalog']>[number];
type State = 'on' | 'off' | 'part';

// Sales Team opens with the Partners permission, so it is shown but not switched on its own.
const FOLLOWS: Record<string, string> = { 'crm:sales-team': 'affiliates:partners' };
const NOTES: Record<string, string> = {
  'crm:sales-team': 'Opens with Affiliates › Partners. Change it there.',
  'payments:outbound': 'People with Credit › Loans › Salary Advance also see salary advance payouts here.',
};

// Column holding each general action on a role.
const COLUMN: Record<string, string> = {
  canAdd: 'can_add', canEdit: 'can_edit', canDelete: 'can_del', canApprove: 'can_approve', canImport: 'can_import', canActivate: 'can_activate',
  canDeactivate: 'can_deactivate', canPublish: 'can_publish', canPay: 'can_pay', canResolve: 'can_resolve', canCancel: 'can_cancel',
};

// Roles of the other portals. Their menus are fixed, so these switches would do nothing for them.
const PORTAL_ROLES = new Set(['PRIMARY_OWNER', 'PAYROLL_APPROVER', 'PAYROLL_PREPARER', 'AFFILIATE_PARTNER', 'EMPLOYEE_BENEFICIARY', 'INDIVIDUAL_BORROWER', 'CLIENT_ADMIN']);

// The menu itself is the source, so a new module or submodule appears here without extra work.
const TREE: Module[] = ADMIN_NAV_MODULES.map((m) => ({
  id: m.id,
  label: m.label,
  subs: m.children.map((c) => ({
    id: c.id,
    label: c.label,
    follows: FOLLOWS[c.id],
    screens: [
      { id: c.id, label: c.tabLabel || c.label, moduleKey: c.moduleKey || m.id },
      ...(c.tabs || []).map((tab) => ({ id: tab.id, label: tab.label, moduleKey: tab.moduleKey || m.id })),
    ],
  })),
}));

function Switch({ state, label, disabled, onClick }: { state: State; label: string; disabled?: boolean; onClick: () => void }) {
  const tone = { on: ['text-[#126430]', 'bg-[#17803A]', 'translate-x-6', 'Allowed'], part: ['text-[#9C5C00]', 'bg-[#7BE495]', 'translate-x-3.5', 'Partly'], off: ['text-[#4A5878]', 'bg-[#C1CFEB]', 'translate-x-1', 'Denied'] }[state];
  return (
    <button type="button" role="switch" aria-checked={state === 'on'} aria-label={state === 'part' ? `${label} (partly allowed)` : label} disabled={disabled} onClick={onClick}
      className="inline-flex min-h-11 shrink-0 items-center gap-2 disabled:cursor-not-allowed disabled:opacity-50">
      <span className={`w-14 text-right text-xs font-semibold ${tone[0]}`}>{tone[3]}</span>
      <span className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${tone[1]}`}>
        <span className={`inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform ${tone[2]}`} />
      </span>
    </button>
  );
}

export function AccessControl({ data, currentUser, canEdit, onReload, onNotify, onError }: {
  data: SettingsHubPayload;
  currentUser?: AuthUser;
  canEdit: boolean;
  onReload: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}) {
  const roles = useMemo(() => (data.roles || []).filter((r) => !PORTAL_ROLES.has(r.code)), [data.roles]);
  const staff = useMemo(
    () => (data.users || []).filter((u) => u.portal === 'ADMIN')
      .map((u) => ({ id: u.id, name: u.full_name, role: roles.find((r) => r.id === u.role_id) || roles.find((r) => r.code === u.role) })),
    [data.users, roles],
  );
  const [mode, setMode] = useState<'role' | 'person'>('role');
  const [roleChoice, setRoleChoice] = useState('');
  const [personId, setPersonId] = useState('');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);

  const person = mode === 'person' ? staff.find((u) => u.id === personId) : undefined;
  const role = mode === 'person' ? person?.role : roles.find((r) => r.id === roleChoice) || roles.find((r) => r.code !== 'SUPER_ADMIN') || roles[0];
  const full = role?.code === 'SUPER_ADMIN';
  const own = person ? person.id === currentUser?.userId : role?.id === currentUser?.access?.roleId;
  const locked = !canEdit || !role || full || own || busy;

  const { roleRows, personRows, cards } = useMemo(() => {
    const rows = (data.permissions || []).filter((p) => p.role_id === role?.id);
    const map = (list: typeof rows) => new Map(list.map((p) => [p.submodule_id, Boolean(p.allowed)]));
    return {
      roleRows: map(rows.filter((p) => !p.user_id)),
      personRows: map(rows.filter((p) => person && p.user_id === person.id)),
      cards: new Map((data.widgets || []).filter((w) => w.role_id === role?.id).map((w) => [w.widget_key, Boolean(w.allowed)])),
    };
  }, [data.permissions, data.widgets, role?.id, person]);

  const catalog = useMemo(() => {
    const map = new Map<string, Feature[]>();
    for (const f of data.featureCatalog || []) map.set(f.submoduleId, [...(map.get(f.submoduleId) || []), f]);
    return map;
  }, [data.featureCatalog]);

  const screenOn = (id: string) => full || (personRows.get(id) ?? roleRows.get(id) ?? false);
  const general = role as unknown as Record<string, unknown> | undefined;
  const roleFeature = (f: Feature) => (f.widget ? cards.get(f.widget) ?? false : roleRows.get(f.key) ?? Boolean(general?.[COLUMN[f.capability || '']]));
  const featureOn = (f: Feature) => full || (personRows.get(f.key) ?? roleFeature(f));
  const stateOf = (screens: Screen[]): State => {
    const on = screens.filter((s) => screenOn(s.id)).length;
    return on === 0 ? 'off' : on === screens.length ? 'on' : 'part';
  };

  const testing = currentUser?.access?.allowedSubmodules.includes('testing-dashboard:preview');
  const q = query.trim().toLowerCase();
  const modules = TREE.filter((m) => testing || m.id !== 'testing-dashboard').map((m) => ({
    ...m,
    screens: m.subs.filter((s) => !s.follows).flatMap((s) => s.screens),
    subs: !q || m.label.toLowerCase().includes(q) ? m.subs : m.subs.filter((s) =>
      [s.label, ...s.screens.flatMap((x) => [x.label, ...(catalog.get(x.id) || []).map((f) => f.label)])].join(' ').toLowerCase().includes(q)),
  })).filter((m) => m.subs.length);
  const who = person ? person.name : `the ${role?.name || ''} role`;

  const save = async (items: Change[], message: string) => {
    if (!role || !items.length) return;
    setBusy(true);
    try {
      await apiFetch('/operations/settings/permissions', {
        method: 'PUT',
        body: JSON.stringify({ roleId: role.id, userId: person?.id || null, items }),
      });
      onNotify(message);
      onReload();
    } catch (e) {
      onError(e instanceof Error ? e.message : 'Unable to save this change.');
    } finally {
      setBusy(false);
    }
  };
  const setScreens = (screens: Screen[], label: string, allowed: boolean, wholeModule = false) => {
    if (wholeModule && !window.confirm(`${allowed ? 'Allow' : 'Deny'} the whole ${label} module for ${who}? This takes effect immediately.`)) return;
    void save(screens.map((s) => ({ moduleKey: s.moduleKey, submoduleId: s.id, allowed })), `${label} ${allowed ? 'allowed' : 'denied'} for ${who}.`);
  };
  const resetPerson = () => {
    if (!person || !window.confirm(`Remove every personal setting for ${person.name}? They will follow the ${role?.name} role.`)) return;
    void save([...personRows.keys()].map((id) => ({ moduleKey: id.split(':')[0], submoduleId: id, allowed: null })), `${person.name} now follows the ${role?.name} role.`);
  };

  const reset = (id: string, moduleKey: string, label: string) => (
    <button type="button" disabled={locked} title="Follow the role again" aria-label={`Follow the role again for ${label}`}
      onClick={() => save([{ moduleKey, submoduleId: id, allowed: null }], `${label} follows the role again.`)}
      className="inline-flex min-h-10 shrink-0 items-center gap-1 rounded-lg px-2 text-[11px] font-semibold text-[#9C5C00] hover:bg-amber-50 disabled:opacity-50">
      <RotateCcw className="h-3 w-3" /> {person ? 'Personal' : 'Changed'}
    </button>
  );

  const features = (screen: Screen) => {
    const list = catalog.get(screen.id) || [];
    if (!list.length) return null;
    const usable = screenOn(screen.id);
    return (
      <div className="flex flex-wrap gap-2 pb-3" role="group" aria-label={`${screen.label} features`}>
        {list.map((f) => {
          const on = usable && featureOn(f);
          const changed = usable && (person ? personRows.has(f.key) : !f.widget && roleRows.has(f.key));
          return (
            <span key={f.key} className={`inline-flex items-center rounded-xl border ${on ? 'border-[#17803A]/40 bg-[#F3FDF4]' : 'border-[#DCE4F2] bg-white'}`}>
              <label className={`inline-flex min-h-10 items-center gap-2 px-3 text-xs font-medium ${on ? 'text-[#126430]' : 'text-[#4A5878]'} ${locked || !usable ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}>
                <input type="checkbox" className="h-4 w-4 accent-[#17803A]" checked={on} disabled={locked || !usable}
                  onChange={() => save([{ moduleKey: screen.moduleKey, submoduleId: f.key, allowed: !on }], `${f.label} ${on ? 'denied' : 'allowed'} for ${who}.`)} />
                {f.label}
              </label>
              {changed && reset(f.key, screen.moduleKey, f.label)}
            </span>
          );
        })}
      </div>
    );
  };

  const field = 'min-h-11 w-full rounded-xl border border-[#DCE4F2] bg-white px-3 text-sm text-[#162E6E] focus:border-[#0149C5] focus:outline-none sm:w-64';
  const empty = 'rounded-2xl border border-dashed border-[#C1CFEB] bg-white p-8 text-center text-sm text-[#4A5878]';
  return (
    <div className="space-y-4">
      <header className="rounded-2xl bg-gradient-to-r from-[#162E6E] via-[#1E3F96] to-[#0149C5] p-5 text-white shadow-sm">
        <div className="flex items-center gap-2 text-xs font-semibold text-[#7BE495]"><LayoutGrid className="h-4 w-4" /> Settings › Roles › Widgets</div>
        <h1 className="mt-1 font-display text-xl font-extrabold">Modules and features</h1>
        <p className="mt-1 max-w-2xl text-sm text-white/85">Allow or deny a whole module, one submodule, or a single feature inside it. Changes take effect immediately.</p>
      </header>

      <section className="space-y-3 rounded-2xl border border-[#DCE4F2] bg-white p-4 shadow-xs">
        <div className="flex flex-wrap items-center gap-3">
          <div role="group" aria-label="Who to change" className="inline-flex w-full rounded-xl border border-[#DCE4F2] p-1 sm:w-auto">
            {([['role', 'A role'], ['person', 'One person']] as const).map(([id, label]) => (
              <button key={id} type="button" aria-pressed={mode === id} onClick={() => setMode(id)}
                className={`min-h-9 flex-1 whitespace-nowrap rounded-lg px-4 text-sm font-semibold ${mode === id ? 'bg-[#162E6E] text-white' : 'text-[#4A5878] hover:bg-blue-50'}`}>{label}</button>
            ))}
          </div>
          {mode === 'role' ? (
            <select aria-label="Role" className={field + ' font-semibold'} value={role?.id || ''} onChange={(e) => setRoleChoice(e.target.value)}>
              {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
          ) : (
            <select aria-label="Person" className={field + ' font-semibold'} value={personId} onChange={(e) => setPersonId(e.target.value)}>
              <option value="">Choose a person</option>
              {staff.map((u) => <option key={u.id} value={u.id}>{u.name} · {u.role?.name || 'No role'}</option>)}
            </select>
          )}
          <div className="relative w-full sm:ml-auto sm:w-64">
            <Search className="pointer-events-none absolute left-3 top-3.5 h-4 w-4 text-[#4A5878]" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a module or feature" aria-label="Find a module or feature" className={field + ' pl-9'} />
          </div>
        </div>
        {role && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-[#4A5878]">
            <span>
              {full ? 'Super Admin always has full access. It cannot be limited.'
                : own ? 'These settings apply to your own account, so another Super Admin must change them.'
                : !canEdit ? 'Only a Super Admin can change access.'
                : !person ? 'Applies to everyone with this role, except where a person has their own setting.'
                : personRows.size ? `${personRows.size} personal ${personRows.size === 1 ? 'setting' : 'settings'}. Everything else follows the ${role.name} role.`
                : `Follows the ${role.name} role. Changes here apply only to ${person.name}.`}
            </span>
            {person && personRows.size > 0 && !locked && (
              <button type="button" onClick={resetPerson} className="min-h-10 rounded-lg px-2 text-sm font-semibold text-[#0149C5] hover:bg-blue-50">Reset to role</button>
            )}
          </div>
        )}
      </section>

      {mode === 'person' && !person ? <p className={empty}>Choose a person to see and change what they can use.</p>
        : !modules.length ? <p className={empty}>Nothing matches “{query}”.</p>
        : modules.map((m) => {
          const expanded = Boolean(q) || Boolean(open[m.id]);
          const moduleState = stateOf(m.screens);
          return (
            <section key={m.id} className="overflow-hidden rounded-2xl border border-[#DCE4F2] bg-white shadow-xs">
              <div className="flex items-center gap-3 px-4 py-2">
                <button type="button" aria-expanded={expanded} onClick={() => setOpen((prev) => ({ ...prev, [m.id]: !prev[m.id] }))} className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left">
                  <ChevronDown className={`h-4 w-4 shrink-0 text-[#0149C5] transition-transform ${expanded ? '' : '-rotate-90'}`} />
                  <span className="min-w-0">
                    <span className="block text-sm font-bold text-[#162E6E]">{m.label}</span>
                    <span className="block text-xs text-[#4A5878]">{m.screens.filter((s) => screenOn(s.id)).length} of {m.screens.length} screens allowed</span>
                  </span>
                </button>
                <Switch state={moduleState} label={`${m.label} module`} disabled={locked} onClick={() => setScreens(m.screens, m.label, moduleState !== 'on', true)} />
              </div>
              {expanded && (
                <ul className="divide-y divide-[#E8EEF9] border-t border-[#DCE4F2] bg-[#FDFCFE]">
                  {m.subs.map((s) => {
                    const state: State = s.follows ? (screenOn(s.follows) ? 'on' : 'off') : stateOf(s.screens);
                    const single = s.screens.length === 1;
                    return (
                      <li key={s.id} className="px-4 pt-1 sm:pl-10">
                        <div className="flex items-center gap-2">
                          <span className="min-w-0 flex-1">
                            <span className="text-sm font-semibold text-[#0F1B3D]">{s.label}</span>
                            {NOTES[s.id] && <span className="block text-xs text-[#4A5878]">{NOTES[s.id]}</span>}
                          </span>
                          {single && personRows.has(s.id) && reset(s.id, s.screens[0].moduleKey, s.label)}
                          <Switch state={state} label={s.label} disabled={locked || Boolean(s.follows)} onClick={() => setScreens(s.screens, s.label, state !== 'on')} />
                        </div>
                        {single ? !s.follows && features(s.screens[0]) : (
                          <div className="mb-3 divide-y divide-[#E8EEF9] rounded-xl border border-[#DCE4F2] bg-white">
                            {s.screens.map((screen) => (
                              <div key={screen.id} className="px-3">
                                <div className="flex items-center gap-2">
                                  <span className="min-w-0 flex-1 text-sm text-[#0F1B3D]">{screen.label}</span>
                                  {personRows.has(screen.id) && reset(screen.id, screen.moduleKey, screen.label)}
                                  <Switch state={screenOn(screen.id) ? 'on' : 'off'} label={`${s.label} › ${screen.label}`} disabled={locked}
                                    onClick={() => setScreens([screen], `${s.label} › ${screen.label}`, !screenOn(screen.id))} />
                                </div>
                                {features(screen)}
                              </div>
                            ))}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          );
        })}
    </div>
  );
}
