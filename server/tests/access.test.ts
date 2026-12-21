import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { FEATURES } from '../src/domain/features.js';
import { ALL_ADMIN_SUBMODULES, resolveUserAccess } from '../src/domain/rbac.js';
import { checkSalaryAdvanceEligibility, requestSalaryAdvance } from '../src/domain/salaryAdvance.js';
import { salaryAdvanceFeeBps } from '../src/domain/advanceFee.js';

async function start() {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const root = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api';
  const call = async (user: string, url: string, method = 'GET', body?: unknown) => {
    const res = await fetch(root + url, { method, headers: { Authorization: 'Bearer ' + createSessionForUser(user), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  return { db, call, stop: () => new Promise<void>((ok) => server.close(() => ok())) };
}

test('Every action the API checks for a submodule can be switched in Widgets', () => {
  const known = new Set(FEATURES.map((f) => f.key));
  const superOnly = ['settings:roles', 'settings:permissions', 'settings:widgets', 'settings:constants'];
  const ids = new Set(ALL_ADMIN_SUBMODULES.map((s) => s.submoduleId));
  assert.deepEqual(FEATURES.filter((f) => !ids.has(f.submoduleId)).map((f) => f.key), []);
  const dir = path.join(import.meta.dirname, '../src/routes');
  const missing = new Set<string>();
  let seen = 0;
  for (const file of fs.readdirSync(dir)) {
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const m of source.matchAll(/\w*[rR]outer\.(?:post|put|patch|delete)\(\s*([\s\S]{0,1200}?)(?:\(\s*(?:_?req)|=>)/g)) {
      const subs = [...m[1].matchAll(/requireSubmodule\(([\s\S]*?)\)/g)].flatMap((x) => [...x[1].matchAll(/'([^']+)'/g)].map((y) => y[1]));
      for (const cap of [...m[1].matchAll(/requireCapability\('(\w+)'\)/g)].map((x) => x[1])) for (const sub of subs) {
        seen++;
        if (cap !== 'canView' && !superOnly.includes(sub) && !known.has(`${sub}#${cap}`)) missing.add(`${sub}#${cap}`);
      }
    }
  }
  assert.ok(seen > 100, 'route scan found the guarded routes');
  assert.deepEqual([...missing], []);
});

test('A feature can be denied or given to a role or one person, and the API enforces it', async () => {
  const { db, call, stop } = await start();
  try {
    const set = (items: unknown[], userId?: string) => call('usr_admin_1', '/operations/settings/permissions', 'PUT', { roleId: 'rol_credit_mgr', userId, items });
    const lead = { fullName: 'Test Lead', companyName: 'Lead Ltd', phone: '+254712345678', source: 'REFERRAL' };
    const refused = (r: { status: number }) => r.status === 403;
    assert.ok(!refused(await call('usr_credit_1', '/crm/leads', 'POST', lead)), 'allowed by the role');

    // Denied for the role: only this action stops; the submodule and its other actions still work.
    assert.equal((await set([{ moduleKey: 'crm', submoduleId: 'crm:leads#canAdd', allowed: false }])).status, 200);
    assert.equal((await call('usr_credit_1', '/crm/leads', 'POST', lead)).status, 403);
    assert.ok(!refused(await call('usr_credit_1', '/crm/leads/none/status', 'PATCH', { status: 'CONTACTED' })));
    assert.ok(!refused(await call('usr_credit_1', '/crm/campaigns', 'POST', {})), 'the same action elsewhere is untouched');

    // Given back to one person, then reset to the role.
    assert.equal((await set([{ moduleKey: 'crm', submoduleId: 'crm:leads#canAdd', allowed: true }], 'usr_credit_1')).status, 200);
    assert.ok(!refused(await call('usr_credit_1', '/crm/leads', 'POST', lead)));
    assert.equal((await set([{ moduleKey: 'crm', submoduleId: 'crm:leads#canAdd', allowed: null }], 'usr_credit_1')).status, 200);
    assert.equal((await call('usr_credit_1', '/crm/leads', 'POST', lead)).status, 403);
    assert.equal(db.prepare("SELECT count(*) n FROM role_permissions WHERE user_id='usr_credit_1'").get()!.n, 0);

    // Given an action the role does not have at all, in one submodule only.
    db.prepare("UPDATE system_roles SET can_del=0 WHERE id='rol_credit_mgr'").run();
    assert.equal((await call('usr_credit_1', '/crm/branches/none', 'DELETE')).status, 403);
    await set([{ moduleKey: 'registration', submoduleId: 'registration:branches#canDelete', allowed: true }], 'usr_credit_1');
    assert.ok(!refused(await call('usr_credit_1', '/crm/branches/none', 'DELETE')));
    assert.equal((await call('usr_credit_1', '/credit/products/none', 'DELETE')).status, 403);

    // Denying the submodule wins over its features.
    await set([{ moduleKey: 'registration', submoduleId: 'registration:branches', allowed: false }, { moduleKey: 'registration', submoduleId: 'registration:smes', allowed: false }], 'usr_credit_1');
    assert.equal((await call('usr_credit_1', '/crm/branches/none', 'DELETE')).status, 403);

    // A refusal in Committee also applies to the approval inbox.
    await set([{ moduleKey: 'operations', submoduleId: 'operations:approvals', allowed: true }, { moduleKey: 'credit', submoduleId: 'credit:decisions#canApprove', allowed: false }], 'usr_credit_1');
    const app = db.prepare('SELECT id FROM credit_applications LIMIT 1').get()!.id;
    const inbox = await call('usr_credit_1', `/credit/applications/${app}/decide`, 'POST', { approvalInbox: true, decision: 'APPROVE' });
    assert.equal(inbox.status, 403, JSON.stringify(inbox.body));

    // Dashboard cards: role setting, then one person's exception.
    const cards = () => resolveUserAccess(db, db.prepare("SELECT * FROM users WHERE id='usr_credit_1'").get() as any).allowedWidgets;
    await set([{ moduleKey: 'dashboard', submoduleId: 'dashboard:overview#wgt_core_kpis', allowed: false }]);
    assert.ok(!cards().includes('wgt_core_kpis'));
    assert.deepEqual((await call('usr_credit_1', '/dashboard/overview')).body.coreMetrics, []);
    await set([{ moduleKey: 'dashboard', submoduleId: 'dashboard:overview#wgt_core_kpis', allowed: true }], 'usr_credit_1');
    assert.ok(cards().includes('wgt_core_kpis'));

    // Feature keys never leak into the list of screens.
    const me = (await call('usr_credit_1', '/auth/me')).body.user.access;
    assert.ok(me.allowedSubmodules.every((id: string) => !id.includes('#')));
    assert.equal(me.features['crm:leads#canAdd'], false);

    // Guard rails.
    assert.equal((await set([{ moduleKey: 'crm', submoduleId: 'crm:leads#canPublish', allowed: true }])).status, 400);
    assert.equal((await set([{ moduleKey: 'crm', submoduleId: 'crm:leads', allowed: null }])).status, 400);
    assert.equal((await call('usr_credit_1', '/operations/settings/permissions', 'PUT', { roleId: 'rol_support', items: [{ moduleKey: 'crm', submoduleId: 'crm:leads#canAdd', allowed: true }] })).status, 403);
  } finally { await stop(); }
});

test('A company can have its own salary advance rate and past advances keep theirs', async () => {
  const { db, call, stop } = await start();
  try {
    db.exec("INSERT OR REPLACE INTO approval_controls(action_key,approvers,allow_initiator,changed_by,changed_by_name,changed_at) VALUES('RATES_RULES_CHANGE',1,1,'usr_admin_1','Test','2026-01-01')");
    const save = (value: string, smeId = 'sme_1') => call('usr_admin_1', '/operations/settings/rates-rules', 'PUT', { updates: [{ key: 'COMPANY_SA_FEE:' + smeId, value }], reason: 'Agreed with employer' });
    const payrollRate=(value:string)=>call('usr_admin_1','/operations/settings/rates-rules','PUT',{updates:[{key:'COMPANY_PF_RATE:sme_1',value}],reason:'30 day payroll test'});
    assert.equal((await payrollRate('55')).status,400);
    assert.equal((await payrollRate('4.25')).status,200);
    const terms=(await call('usr_sme1_app','/sme/overview')).body.facilities.find((f:any)=>f.id==='fac_pf_1');
    assert.equal(terms.batch_rate_bps,425);
    assert.equal(terms.interest_rate_bps,350);
    assert.equal((await payrollRate('')).status,200);
    const past = JSON.stringify(db.prepare('SELECT id,processing_fee_cents,net_payout_cents FROM salary_advances ORDER BY id').all());
    assert.equal(salaryAdvanceFeeBps(db, 'sme_1'), 1000);
    for (const bad of ['51', '-1', 'abc', '5.123', '1e1']) assert.equal((await save(bad)).status, 400, bad);
    assert.equal((await save('5', 'sme_missing')).status, 400);
    assert.equal((await save('5')).status, 200);
    assert.equal(salaryAdvanceFeeBps(db, 'sme_1'), 500);
    assert.equal(salaryAdvanceFeeBps(db, 'sme_2'), 1000, 'other companies keep the standard rate');
    assert.equal(JSON.stringify(db.prepare('SELECT id,processing_fee_cents,net_payout_cents FROM salary_advances ORDER BY id').all()), past);

    // The rate reaches the employer, the employee and the money.
    assert.equal((await call('usr_sme1_app', '/sme/overview')).body.saConfig.feeBps, 500);
    const emp = db.prepare("SELECT e.id FROM sme_employees e JOIN net_salary_snapshots n ON n.employee_id=e.id WHERE e.sme_id='sme_1' AND e.status='ACTIVE' AND e.pre_approved_salary_advance=1").all()
      .map((r) => String(r.id)).find((id) => checkSalaryAdvanceEligibility(db, id, 16).eligible)!;
    const elig = checkSalaryAdvanceEligibility(db, emp, 16);
    assert.equal(elig.feeBps, 500);
    const amount = elig.tierCents[0];
    const advance = requestSalaryAdvance(db, { employeeId: emp, requestedAmountCents: amount, channel: 'EMPLOYEE_PORTAL', actorUserId: 'usr_admin_1', overrideDayOfMonth: 16 }) as any;
    assert.equal(advance.processing_fee_cents, amount * 0.05);
    assert.equal(advance.net_payout_cents, amount * 0.95);

    // Listed once, cannot bypass approval, and goes back to the standard rate.
    await save('7.5');
    const row = db.prepare("SELECT * FROM rate_overrides WHERE entity_id='sme_1' AND rule_key='SA_PROCESSING_FEE_PCT'").all();
    assert.equal(row.length, 1);
    assert.equal((await call('usr_admin_1', '/operations/settings/rate-overrides/' + row[0].id, 'DELETE')).status, 409);
    assert.equal((await save('')).status, 200);
    assert.equal(salaryAdvanceFeeBps(db, 'sme_1'), 1000);

    // With a second approver required, nothing changes until it is approved.
    db.exec("UPDATE approval_controls SET allow_initiator=0 WHERE action_key='RATES_RULES_CHANGE'");
    const pending = await save('5');
    assert.equal(pending.status, 202);
    assert.equal(salaryAdvanceFeeBps(db, 'sme_1'), 1000);
    const request = (await call('usr_admin_1', '/operations/settings')).body.rateChangeRequests[0];
    assert.match(request.summary_json, /Salary advance rate for .*"from":"Standard rate","to":"5%"/);
    assert.equal((await call('usr_admin_1', `/operations/settings/change-requests/${pending.body.requestId}/decide`, 'POST', { decision: 'APPROVE' })).status, 403);
    db.exec(`INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,role_id,status,created_at)
      SELECT 'checker','checker@example.test','+254711111116','Other Tester',password_hash,portal,role,role_id,status,created_at FROM users WHERE id='usr_admin_1'`);
    assert.equal((await call('checker', `/operations/settings/change-requests/${pending.body.requestId}/decide`, 'POST', { decision: 'APPROVE' })).status, 200);
    assert.equal(salaryAdvanceFeeBps(db, 'sme_1'), 500);
  } finally { await stop(); }
});
