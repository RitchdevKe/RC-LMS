import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';

async function start() {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  const user = db.prepare("INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,sme_id,individual_id,status,created_at) VALUES(?,?,?,?,'disabled',?,?,?,NULL,'ACTIVE','2026-01-01')");
  user.run('usr_company', 'company@example.org', '+254700199101', 'Company Owner', 'CLIENT', 'CLIENT_ADMIN', 'sme_1');
  db.prepare("UPDATE smes SET working_capital_enabled=1,salary_advance_enabled=1,payroll_financing_enabled=1 WHERE id='sme_1'").run();
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/`;
  const call = async (who: string, path: string, method = 'GET', body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + createSessionForUser(who) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  return { db, call, stop: () => new Promise<void>((ok) => server.close(() => ok())) };
}

test('A product registered in Main can be seen and applied for in the SME portal', async () => {
  const { db, call, stop } = await start();
  try {
    const std = db.prepare("SELECT * FROM products WHERE family='WORKING_CAPITAL' AND is_default=1").get() as any;
    const add = (id: string, status: string, family = 'WORKING_CAPITAL') => {
      const row = { ...(db.prepare('SELECT * FROM products WHERE family=? AND is_default=1').get(family) as any), id, code: id.toUpperCase(), name: 'Product ' + id, status, is_default: 0, structure: family === 'WORKING_CAPITAL' ? 'TERM' : 'REVOLVING', min_amount_cents: 1000000, interest_rate_bps: 275 };
      db.prepare(`INSERT INTO products(${Object.keys(row).join()}) VALUES(${Object.keys(row).map(() => '?').join()})`).run(...Object.values(row) as any[]);
    };
    add('p_new', 'ACTIVE'); add('p_paused', 'PAUSED'); add('p_payroll', 'ACTIVE', 'PAYROLL_FINANCING');
    const shown = (await call('usr_company', 'credit/products')).body.products;
    assert.deepEqual(shown.map((p: any) => p.id), [std.id, 'p_new']);
    assert.equal(shown[1].interest_rate_bps, 275);
    assert.ok(shown.every((p: any) => p.active_exposure_cents === undefined));
    assert.ok(!(await call('usr_sme1_app', 'credit/products')).body.products.some((p: any) => p.id === 'p_payroll'), 'payroll terms follow the standard product');

    const form = { productFamily: 'WORKING_CAPITAL', structure: 'TERM', requestedAmountKes: 20000, tenorDays: 90, purpose: 'Stock' };
    const made = await call('usr_company', 'credit/applications', 'POST', { ...form, productId: 'p_new' });
    assert.equal(made.status, 201, made.body?.error);
    const seen = (await call('usr_admin_1', 'credit/applications')).body.applications.find((a: any) => a.id === made.body.application.id);
    assert.deepEqual([seen.product_id, seen.product_name], ['p_new', 'Product p_new']);
    for (const bad of [{ productId: 'p_paused' }, { productId: 'missing' }, { productId: 'p_payroll' }, { productId: 'p_new', structure: 'REVOLVING' }])
      assert.equal((await call('usr_company', 'credit/applications', 'POST', { ...form, ...bad })).status, 400, JSON.stringify(bad));
  } finally { await stop(); }
});

test('The salary advance statement matches in Main, Payroll and Staff, and each login sees only its own', async () => {
  const { db, call, stop } = await start();
  try {
    const staff = db.prepare("SELECT employee_id,sme_id FROM users WHERE id='usr_emp_1'").get() as any;
    const main = await call('usr_admin_1', 'credit/salary-statements?smeId=sme_1');
    assert.equal(main.status, 200, main.body?.error);
    const employer = await call('usr_sme1_app', 'sme/salary-statement?smeId=sme_2');
    assert.deepEqual([employer.status, employer.body.total, employer.body.count], [200, main.body.total, main.body.count]);
    const mine = await call('usr_emp_1', 'employee/salary-statement');
    const same = await call('usr_admin_1', `credit/salary-statements?smeId=${staff.sme_id}&employeeId=${staff.employee_id}`);
    assert.deepEqual([mine.status, mine.body.total], [same.status, same.body.total]);
    assert.equal(mine.body.employees?.length ?? 0, same.body.employees?.length ?? 0);
    for (const who of ['usr_emp_1', 'usr_company']) assert.equal((await call(who, 'sme/salary-statement')).status, 403);
  } finally { await stop(); }
});

test("A company's own rate set in Main is what Payroll and Staff show", async () => {
  const { db, call, stop } = await start();
  try {
    const set = (rule: string, value: string) => db.prepare("INSERT INTO rate_overrides(id,entity_type,entity_id,entity_name,rule_key,override_value,updated_by,updated_at) VALUES(?,'SME','sme_1','Company',?,?,'test','2026-12-21')").run('ro_' + rule, rule, value);
    db.exec("DELETE FROM rate_overrides WHERE entity_id='sme_1' AND rule_key='SA_PROCESSING_FEE_PCT'");
    set('SA_PROCESSING_FEE_PCT', '5.25'); set('PF_MONTHLY_RATE_PCT', '3.5');
    const payroll = (await call('usr_sme1_app', 'sme/overview')).body;
    assert.equal(payroll.saConfig.feeBps, 525);
    assert.ok(payroll.facilities.filter((f: any) => f.product_family === 'PAYROLL_FINANCING').every((f: any) => f.batch_rate_bps === 350));
    assert.equal((await call('usr_emp_1', 'employee/me')).body.eligibility.feeBps, 525);
  } finally { await stop(); }
});

test('Company documents uploaded on the SME portal are the ones Main needs to verify the company', async () => {
  const { db, call, stop } = await start();
  try {
    db.prepare("UPDATE smes SET kyb_status='PENDING' WHERE id='sme_1'").run();
    const file = Buffer.from('%PDF-1.4').toString('base64');
    for (const docType of ['BUSINESS_CERTIFICATE', 'CR12_OWNERSHIP', 'OWNER_ID']) {
      const up = await call('usr_company', 'crm/kyc/documents', 'POST', { docType, title: docType, fileName: 'a.pdf', contentBase64: file, expiryDate: docType === 'CR12_OWNERSHIP' ? '2030-01-01' : '' });
      assert.equal(up.status, 201, up.body?.error);
      // Payroll sees the same document the SME portal sent.
      assert.ok((await call('usr_sme1_app', 'sme/overview')).body.documents.some((d: any) => d.id === up.body.document.id));
      const ok = await call('usr_admin_1', `crm/kyc/documents/${up.body.document.id}/verify`, 'POST', { status: 'VERIFIED' });
      assert.equal(ok.status, 200, ok.body?.error);
    }
    const done = await call('usr_admin_1', 'crm/smes/sme_1', 'PATCH', { kybStatus: 'VERIFIED' });
    assert.equal(done.status, 200, done.body?.error);
    assert.equal((await call('usr_sme1_app', 'sme/overview')).body.sme.kyb_status, 'VERIFIED');
  } finally { await stop(); }
});
