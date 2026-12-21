import type { DatabaseSync } from 'node:sqlite';
import { FEATURE_BY_KEY, isFeatureKey } from './features.js';

export interface UserCapabilities {
  canAdd: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canApprove: boolean;
  canImport: boolean;
  canActivate: boolean;
  canDeactivate: boolean;
  canPublish: boolean;
  canPay: boolean;
  canResolve: boolean;
  canView: boolean;
  canCancel: boolean;
}

export interface UserAccessContext {
  roleId: string | null;
  roleCode: string;
  roleName: string;
  /** Actions allowed on the current route; requireSubmodule narrows them to the submodule being used. */
  capabilities: UserCapabilities;
  /** The role's general actions, before any submodule feature is switched on or off. */
  roleCapabilities: UserCapabilities;
  /** Explicit `submodule#action` settings; an action that is not listed follows the role. */
  features: Record<string, boolean>;
  allowedSubmodules: string[];
  allowedWidgets: string[];
}

/** A staff persona may only be previewed by someone who already sees everything that persona sees. */
export function previewWithinOwnerAccess(owner: UserAccessContext, target: UserAccessContext, targetPortal: string): boolean {
  if (targetPortal !== 'ADMIN') return true;
  if (target.roleCode === 'SUPER_ADMIN' && owner.roleCode !== 'SUPER_ADMIN') return false;
  const own = new Set(owner.allowedSubmodules);
  if (!target.allowedSubmodules.every((id) => own.has(id))) return false;
  const keys = Object.keys(target.roleCapabilities) as Array<keyof UserCapabilities>;
  return keys.every((k) => (!target.roleCapabilities[k] || owner.roleCapabilities[k]) &&
    target.allowedSubmodules.every((id) => !capabilityIn(target, k, id) || capabilityIn(owner, k, id)));
}

export const ALL_ADMIN_SUBMODULES: Array<{ moduleKey: string; submoduleId: string }> = [
  { moduleKey: 'dashboard', submoduleId: 'dashboard:overview' },
  { moduleKey: 'dashboard', submoduleId: 'dashboard:quick-stats' },
  { moduleKey: 'dashboard', submoduleId: 'dashboard:quick-search' },
  { moduleKey: 'dashboard', submoduleId: 'dashboard:seer-ai' },
  { moduleKey: 'registration', submoduleId: 'registration:smes' },
  { moduleKey: 'registration', submoduleId: 'registration:individuals' },
  { moduleKey: 'registration', submoduleId: 'registration:branches' },
  { moduleKey: 'registration', submoduleId: 'registration:customer360' },
  { moduleKey: 'registration', submoduleId: 'kyc:verification' },
  { moduleKey: 'registration', submoduleId: 'kyc:documents' },
  { moduleKey: 'registration', submoduleId: 'kyc:compliance' },
  { moduleKey: 'crm', submoduleId: 'crm:enquiries' },
  { moduleKey: 'crm', submoduleId: 'crm:leads' },
  { moduleKey: 'crm', submoduleId: 'crm:campaigns' },
  { moduleKey: 'crm', submoduleId: 'crm:opportunities' },
  { moduleKey: 'crm', submoduleId: 'crm:timeline' },
  { moduleKey: 'credit', submoduleId: 'credit:applications' },
  { moduleKey: 'credit', submoduleId: 'credit:affordability' },
  { moduleKey: 'credit', submoduleId: 'credit:decisions' },
  { moduleKey: 'credit', submoduleId: 'credit:products' },
  { moduleKey: 'loans', submoduleId: 'loans:register' },
  { moduleKey: 'loans', submoduleId: 'loans:salary-advance' },
  { moduleKey: 'loans', submoduleId: 'loans:payroll-financing' },
  { moduleKey: 'loans', submoduleId: 'loans:working-capital' },
  { moduleKey: 'loans', submoduleId: 'loans:digital-infra' },
  { moduleKey: 'payroll', submoduleId: 'payroll:batches' },
  { moduleKey: 'payroll', submoduleId: 'payroll:maturity' },
  { moduleKey: 'payroll', submoduleId: 'payroll:rosters' },
  { moduleKey: 'payments', submoduleId: 'payments:inbound' },
  { moduleKey: 'payments', submoduleId: 'payments:outbound' },
  { moduleKey: 'payments', submoduleId: 'payments:invoices' },
  { moduleKey: 'payments', submoduleId: 'payments:reconciliations' },
  { moduleKey: 'payments', submoduleId: 'payments:commissions' },
  { moduleKey: 'collections', submoduleId: 'collections:arrears' },
  { moduleKey: 'collections', submoduleId: 'collections:ptp' },
  { moduleKey: 'collections', submoduleId: 'collections:employer-followups' },
  { moduleKey: 'collections', submoduleId: 'collections:legal' },
  { moduleKey: 'operations', submoduleId: 'operations:queues' },
  { moduleKey: 'operations', submoduleId: 'operations:approvals' },
  { moduleKey: 'operations', submoduleId: 'operations:exceptions' },
  { moduleKey: 'operations', submoduleId: 'operations:controls' },
  { moduleKey: 'assets', submoduleId: 'assets:registry' },
  { moduleKey: 'assets', submoduleId: 'assets:coverage' },
  { moduleKey: 'assets', submoduleId: 'assets:compliance' },
  { moduleKey: 'accounting', submoduleId: 'accounting:trial-balance' },
  { moduleKey: 'accounting', submoduleId: 'accounting:journals' },
  { moduleKey: 'accounting', submoduleId: 'accounting:statements' },
  { moduleKey: 'accounting', submoduleId: 'accounting:periods' },
  { moduleKey: 'hr', submoduleId: 'hr:staff' },
  { moduleKey: 'hr', submoduleId: 'hr:advances' },
  { moduleKey: 'hr', submoduleId: 'hr:payroll' },
  { moduleKey: 'hr', submoduleId: 'hr:statutory' },
  { moduleKey: 'affiliates', submoduleId: 'affiliates:partners' },
  { moduleKey: 'affiliates', submoduleId: 'affiliates:referrals' },
  { moduleKey: 'affiliates', submoduleId: 'affiliates:commissions' },
  { moduleKey: 'support', submoduleId: 'support:cases' },
  { moduleKey: 'support', submoduleId: 'support:communications' },
  { moduleKey: 'support', submoduleId: 'support:tasks' },
  { moduleKey: 'reports', submoduleId: 'reports:portfolio' },
  { moduleKey: 'reports', submoduleId: 'reports:risk-payroll' },
  { moduleKey: 'reports', submoduleId: 'reports:treasury-compliance' },
  { moduleKey: 'reports', submoduleId: 'reports:archive' },
  { moduleKey: 'reports', submoduleId: 'reports:suite' },
  { moduleKey: 'settings', submoduleId: 'settings:profile' },
  { moduleKey: 'settings', submoduleId: 'settings:roles' },
  { moduleKey: 'settings', submoduleId: 'settings:permissions' },
  { moduleKey: 'settings', submoduleId: 'settings:approvals' },
  { moduleKey: 'settings', submoduleId: 'settings:widgets' },
  { moduleKey: 'settings', submoduleId: 'settings:rates-rules' },
  { moduleKey: 'settings', submoduleId: 'settings:constants' },
  { moduleKey: 'settings', submoduleId: 'settings:audit-trail' },
  { moduleKey: 'testing-dashboard', submoduleId: 'testing-dashboard:preview' },
];

export const ALL_WIDGET_DEFS: Array<{ widgetKey: string; category: string }> = [
  { widgetKey: 'wgt_cutoff_banner', category: 'Dashboard' },
  { widgetKey: 'wgt_core_kpis', category: 'Dashboard' },
  { widgetKey: 'wgt_disbursement_velocity', category: 'Dashboard' },
  { widgetKey: 'wgt_product_mix', category: 'Dashboard' },
  { widgetKey: 'wgt_par_funnel', category: 'Credit & Risk' },
  { widgetKey: 'wgt_risk_heatmap', category: 'Credit & Risk' },
  { widgetKey: 'wgt_collateral_coverage', category: 'Credit & Risk' },
  { widgetKey: 'wgt_cheque_suspense', category: 'Treasury & Collections' },
  { widgetKey: 'wgt_4eyes_approvals', category: 'Treasury & Collections' },
  { widgetKey: 'wgt_crb_notices', category: 'Treasury & Collections' },
  { widgetKey: 'wgt_sa_window', category: 'Payroll & HR' },
  { widgetKey: 'wgt_maturity_calendar', category: 'Payroll & HR' },
  { widgetKey: 'wgt_statutory_due', category: 'Payroll & HR' },
  { widgetKey: 'wgt_seer_ai', category: 'Portal Widgets' },
  { widgetKey: 'wgt_my_tasks', category: 'Portal Widgets' },
];

export const FULL_CAPABILITIES: UserCapabilities = {
  canAdd: true,
  canEdit: true,
  canDelete: true,
  canApprove: true,
  canImport: true,
  canActivate: true,
  canDeactivate: true,
  canPublish: true,
  canPay: true,
  canResolve: true,
  canView: true,
  canCancel: true,
};

export function resolveRoleIdForCode(db: DatabaseSync, roleCode: string | null | undefined): string | null {
  const clean = String(roleCode || '').trim();
  if (!clean) return null;
  const row = db
    .prepare(`SELECT id FROM system_roles WHERE UPPER(code) = UPPER(?) OR LOWER(name) = LOWER(?) LIMIT 1`)
    .get(clean, clean) as { id: string } | undefined;
  return row?.id || null;
}

export function resolveUserAccess(
  db: DatabaseSync,
  user: { id?: string; userId?: string; portal: string; role: string; role_id?: string | null }
): UserAccessContext {
  const uid = user.id || user.userId || '';
  const roleRow = (
    user.role_id
      ? db.prepare(`SELECT * FROM system_roles WHERE id = ?`).get(user.role_id)
      : undefined
  ) as any || (
    db
      .prepare(`SELECT * FROM system_roles WHERE UPPER(code) = UPPER(?) OR LOWER(name) = LOWER(?) LIMIT 1`)
      .get(user.role, user.role) as any
  );

  const roleCode = String(roleRow?.code || user.role || '').toUpperCase();
  const roleName = String(roleRow?.name || user.role || '');
  const roleId = roleRow?.id ? String(roleRow.id) : null;

  if (roleCode === 'SUPER_ADMIN' && (user.portal !== 'ADMIN' || user.role.toUpperCase() !== 'SUPER_ADMIN' || !roleRow)) {
    const none = Object.fromEntries(Object.keys(FULL_CAPABILITIES).map(k=>[k,false])) as unknown as UserCapabilities;
    return { roleId:null,roleCode:'INVALID',roleName:'Invalid role',allowedSubmodules:[],allowedWidgets:[],
      capabilities:none,roleCapabilities:none,features:{} };
  }
  if (roleCode === 'SUPER_ADMIN') {
    return {
      roleId,
      roleCode,
      roleName,
      capabilities: { ...FULL_CAPABILITIES },
      roleCapabilities: { ...FULL_CAPABILITIES },
      features: {},
      allowedSubmodules: ALL_ADMIN_SUBMODULES.map((s) => s.submoduleId).filter((id) => personaPreviewEnabled() || !isTestingSubmodule(id)),
      allowedWidgets: ALL_WIDGET_DEFS.map((w) => w.widgetKey),
    };
  }

  const capabilities: UserCapabilities = roleRow
    ? {
        canAdd: Boolean(roleRow.can_add),
        canEdit: Boolean(roleRow.can_edit),
        canDelete: Boolean(roleRow.can_del),
        canApprove: Boolean(roleRow.can_approve),
        canImport: Boolean(roleRow.can_import),
        canActivate: Boolean(roleRow.can_activate),
        canDeactivate: Boolean(roleRow.can_deactivate),
        canPublish: Boolean(roleRow.can_publish),
        canPay: Boolean(roleRow.can_pay),
        canResolve: Boolean(roleRow.can_resolve),
        canView: roleRow.can_view !== 0,
        canCancel: Boolean(roleRow.can_cancel),
      }
    : user.portal === 'ADMIN'
      ? {
          canAdd: false,
          canEdit: false,
          canDelete: false,
          canApprove: false,
          canImport: false,
          canActivate: false,
          canDeactivate: false,
          canPublish: false,
          canPay: false,
          canResolve: false,
          canView: true,
          canCancel: false,
        }
      : { ...FULL_CAPABILITIES };

  // Employer roles without a stored role get a fixed, least-privilege set instead of full access.
  if (!roleRow && user.portal === 'SME') {
    const none = Object.fromEntries(Object.keys(FULL_CAPABILITIES).map((k) => [k, false])) as unknown as UserCapabilities;
    const grant = (...keys: Array<keyof UserCapabilities>) => { const c = { ...none, canView: true }; for (const k of keys) c[k] = true; return c; };
    const sets: Record<string, UserCapabilities> = {
      DIRECTOR: grant('canAdd', 'canEdit', 'canApprove', 'canImport', 'canActivate', 'canPay', 'canResolve', 'canCancel'),
      FINANCE_MANAGER: grant('canAdd', 'canEdit', 'canImport', 'canPay'),
      HR_MANAGER: grant('canAdd', 'canEdit', 'canImport'),
      ACCOUNTS_OFFICER: grant(),
    };
    Object.assign(capabilities, sets[String(user.role).toUpperCase()] || grant());
  }
  // Client team roles without a stored role also get fixed sets; unknown roles are view-only.
  if (!roleRow && user.portal === 'CLIENT') {
    const none = Object.fromEntries(Object.keys(FULL_CAPABILITIES).map((k) => [k, false])) as unknown as UserCapabilities;
    const grant = (...keys: Array<keyof UserCapabilities>) => { const c = { ...none, canView: true }; for (const k of keys) c[k] = true; return c; };
    const owner = { ...FULL_CAPABILITIES };
    const sets: Record<string, UserCapabilities> = {
      INDIVIDUAL_BORROWER: owner, PRIMARY_OWNER: owner, CLIENT_ADMIN: owner, DIRECTOR: owner,
      FINANCE_MANAGER: grant('canAdd', 'canEdit', 'canImport', 'canPay'),
      OPERATIONS_OFFICER: grant('canAdd', 'canEdit', 'canImport'),
      VIEWER: grant(),
    };
    Object.assign(capabilities, sets[String(user.role).toUpperCase()] || grant());
  }
  if (user.portal === 'CLIENT' && user.role === 'VIEWER') {
    for (const capability of Object.keys(capabilities) as Array<keyof UserCapabilities>) {
      capabilities[capability] = capability === 'canView';
    }
  }
  if (user.portal === 'CLIENT' && user.role === 'OPERATIONS_OFFICER') capabilities.canPay = false;
  let allowedSubmodules: string[] = [];
  const features: Record<string, boolean> = {};
  const cards = new Map<string, boolean>();
  if (user.portal === 'ADMIN' && roleRow) {
    const roleRows = db
      .prepare(`SELECT submodule_id, allowed FROM role_permissions WHERE role_id = ? AND user_id IS NULL`)
      .all(roleRow.id) as Array<{ submodule_id: string; allowed: number }>;

    const map = new Map<string, boolean>();
    // Rows for a person are read after the role's, so they win.
    const apply = (id: string, allowed: boolean) => {
      if (!isFeatureKey(id)) return void map.set(id, allowed);
      const feature = FEATURE_BY_KEY.get(id);
      if (feature?.widget) cards.set(feature.widget, allowed);
      else if (feature) features[id] = allowed;
    };
    for (const r of roleRows) apply(r.submodule_id, r.allowed === 1);

    if (uid) {
      const userRows = db
        .prepare(`SELECT submodule_id, allowed FROM role_permissions WHERE role_id = ? AND user_id = ?`)
        .all(roleRow.id, uid) as Array<{ submodule_id: string; allowed: number }>;
      for (const u of userRows) {
        apply(u.submodule_id, u.allowed === 1);
      }
    }

    allowedSubmodules = Array.from(map.entries())
      .filter(([, allowed]) => allowed)
      .map(([subId]) => subId);

    // Keep sibling sub-tabs aligned with legacy `reports:suite` row when Reports parent is granted
    if (allowedSubmodules.includes('reports:suite')) {
      for (const rSub of ['reports:portfolio', 'reports:risk-payroll', 'reports:treasury-compliance', 'reports:archive']) {
        if (!map.has(rSub)) allowedSubmodules.push(rSub);
      }
    }

    if (!map.size && capabilities.canView) {
      allowedSubmodules = ['dashboard:overview'];
    }
  } else if (user.portal === 'ADMIN') {
    // Unknown or deleted role fails closed to overview-only read view
    allowedSubmodules = ['dashboard:overview'];
  }

  let allowedWidgets: string[] = [];
  if (roleRow) {
    const wRows = db
      .prepare(`SELECT widget_key FROM role_widgets WHERE role_id = ? AND allowed = 1`)
      .all(roleRow.id) as Array<{ widget_key: string }>;
    const shown = new Set(wRows.map((w) => w.widget_key));
    for (const [key, allowed] of cards) allowed ? shown.add(key) : shown.delete(key);
    allowedWidgets = [...shown];
  } else if (user.portal === 'ADMIN') {
    allowedWidgets = [];
  } else {
    allowedWidgets = ALL_WIDGET_DEFS.map((w) => w.widgetKey);
  }

  return {
    roleId,
    roleCode,
    roleName,
    capabilities,
    roleCapabilities: { ...capabilities },
    features,
    allowedSubmodules: allowedSubmodules.filter((id) => personaPreviewEnabled() || !isTestingSubmodule(id)),
    allowedWidgets,
  };
}

// Persona preview is a testing tool. In production it is off unless explicitly enabled.
export function personaPreviewEnabled(): boolean {
  return process.env.NODE_ENV !== 'production' || process.env.MKASH_ENABLE_PERSONA_PREVIEW === 'true';
}
function isTestingSubmodule(id: string): boolean {
  return id.startsWith('testing-dashboard');
}

export function isSubmoduleAllowed(access: UserAccessContext, ...submoduleIds: string[]): boolean {
  if (!personaPreviewEnabled() && submoduleIds.length) {
    submoduleIds = submoduleIds.filter((id) => !isTestingSubmodule(id));
    if (!submoduleIds.length) return false;
  }
  if (access.roleCode === 'SUPER_ADMIN') return true;
  if (submoduleIds.length === 0) return true;
  const set = new Set(access.allowedSubmodules);
  return submoduleIds.some((id) => set.has(id));
}

export function hasCapability(access: UserAccessContext, cap: keyof UserCapabilities): boolean {
  if (access.roleCode === 'SUPER_ADMIN') return true;
  return Boolean(access.capabilities[cap]);
}

// The approval inbox shows other modules' records, so it never outweighs a refusal in the record's own submodule.
const INBOXES = new Set(['operations:approvals', 'operations:queues']);

/** True when the action was switched off for these submodules and none of them still allows it. */
export function featureRefused(access: UserAccessContext, cap: keyof UserCapabilities, ...submoduleIds: string[]): boolean {
  if (access.roleCode === 'SUPER_ADMIN') return false;
  return submoduleIds.some((id) => access.features[`${id}#${cap}`] === false) && !capabilityIn(access, cap, ...submoduleIds);
}

/** May this person do this action in at least one of these submodules? A feature setting outranks the role's general action. */
export function capabilityIn(access: UserAccessContext, cap: keyof UserCapabilities, ...submoduleIds: string[]): boolean {
  if (access.roleCode === 'SUPER_ADMIN') return true;
  const own = submoduleIds.filter((id) => !INBOXES.has(id));
  if (own.length && own.length < submoduleIds.length && featureRefused(access, cap, ...own)) return false;
  return submoduleIds.some((id) => isSubmoduleAllowed(access, id) && (access.features[`${id}#${cap}`] ?? Boolean(access.roleCapabilities[cap])));
}

/** The access context as it applies inside the given submodules. */
export function accessWithin(access: UserAccessContext, ...submoduleIds: string[]): UserAccessContext {
  if (access.roleCode === 'SUPER_ADMIN' || !Object.keys(access.features).length) return access;
  const keys = Object.keys(access.roleCapabilities) as Array<keyof UserCapabilities>;
  return { ...access, capabilities: Object.fromEntries(keys.map((k) => [k, capabilityIn(access, k, ...submoduleIds)])) as unknown as UserCapabilities };
}
