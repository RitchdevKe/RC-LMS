import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_NAV_MODULES, PORTAL_NAVS, isOpenTab, moduleTabs, openTabs, siblingTabs, type NavModule } from '../../client/src/components/layout/navConfig.js';

// Every screen that existed before the menus were merged. Merging may move one, never drop it.
const SCREENS: Record<string, string> = {
  ADMIN: `
  dashboard:overview dashboard:quick-stats dashboard:quick-search dashboard:seer-ai registration:smes
  registration:individuals registration:branches registration:customer360 kyc:verification kyc:documents
  kyc:compliance crm:sales-team crm:enquiries crm:leads crm:campaigns crm:opportunities crm:timeline
  credit:applications credit:affordability credit:decisions credit:products loans:register loans:salary-advance
  loans:payroll-financing payroll:maturity loans:working-capital loans:digital-infra payroll:batches
  payroll:rosters payments:inbound payments:outbound payments:invoices payments:reconciliations collections:arrears
  collections:employer-followups collections:ptp collections:legal operations:queues support:tasks
  operations:approvals operations:exceptions operations:controls assets:registry assets:coverage assets:compliance
  accounting:trial-balance accounting:journals accounting:statements accounting:periods hr:staff hr:advances
  hr:payroll hr:statutory affiliates:partners affiliates:referrals affiliates:commissions payments:commissions
  support:cases support:communications reports:portfolio reports:risk-payroll reports:treasury-compliance
  reports:archive settings:profile settings:roles settings:approvals settings:widgets settings:permissions
  settings:rates-rules settings:constants settings:audit-trail testing-dashboard:preview`,
  CLIENT: `
  client:dashboard client:analytics client:ai-scoring client:scoring-history client:split-setup client:split-ledger
  client:products client:apply client:applications client:facilities client:schedules client:pay client:receipts
  client:kyc client:documents client:contracts client:team client:support`,
  SME: `
  sme:dashboard sme:analytics sme:roster sme:roster-history sme:roster-upload sme:payroll-prepare sme:payroll
  sme:sa-ledger sme:sa-remit sme:facilities sme:apply sme:repayments sme:receipts sme:assets sme:kyb sme:team
  sme:branches sme:support`,
  EMPLOYEE: `
  employee:dashboard employee:eligibility employee:ussd employee:history employee:profile employee:security
  employee:support`,
  AFFILIATE: `
  affiliate:dashboard affiliate:referrals affiliate:commissions`,
};
const MENU_ITEMS: Record<string, number> = { ADMIN: 41, CLIENT: 11, SME: 11, EMPLOYEE: 5, AFFILIATE: 3 };
const portals: Record<string, NavModule[]> = { ADMIN: ADMIN_NAV_MODULES, ...PORTAL_NAVS };

test('Merged menus keep every screen once, reachable and separately permitted', () => {
  for (const [portal, modules] of Object.entries(portals)) {
    const items = modules.flatMap((m) => m.children);
    const ids = items.flatMap((c) => [c.id, ...(c.tabs || []).map((t) => t.id)]);
    assert.deepEqual([...ids].sort(), SCREENS[portal].split(/\s+/).filter(Boolean).sort(), portal);
    assert.equal(items.length, MENU_ITEMS[portal], portal + ' menu items');
  }

  // Someone allowed only one merged screen still gets it, and nothing beside it. (Sales Team and By Salesperson open with a neighbour's permission.)
  for (const item of ADMIN_NAV_MODULES.flatMap((m) => m.children)) {
    for (const id of [item.id, ...(item.tabs || []).map((t) => t.id)].filter((x) => !['crm:sales-team', 'payments:commissions'].includes(x))) {
      assert.deepEqual(openTabs(item, [id]).map((t) => t.id), [id]);
      assert.deepEqual(siblingTabs(id, [id]), []);
    }
  }
  assert.deepEqual(siblingTabs('crm:timeline', ['crm:leads', 'crm:timeline']).map((t) => t.id), ['crm:leads', 'crm:timeline']);

  // Permissions sits inside Widgets; it gets its own tab only for someone who cannot open Widgets.
  const roles = siblingTabs('settings:roles', ['settings:roles', 'settings:widgets', 'settings:permissions']);
  assert.deepEqual(roles.map((t) => t.id), ['settings:roles', 'settings:widgets']);
  assert.ok(isOpenTab(roles[1], 'settings:permissions', roles));
  assert.deepEqual(siblingTabs('settings:roles', ['settings:roles', 'settings:permissions']).map((t) => t.id), ['settings:roles', 'settings:permissions']);

  const tabs = (portal: 'CLIENT' | 'SME' | 'EMPLOYEE', id: string) => moduleTabs(PORTAL_NAVS[portal].find((m) => m.id === id)).map((t) => t.label);
  assert.deepEqual(tabs('CLIENT', 'client-products'), ['Catalogue', 'Apply Now', 'Applications']);
  assert.deepEqual(tabs('SME', 'sme-payroll-mod'), []);
  assert.deepEqual(tabs('EMPLOYEE', 'emp-profile'), []);
});
