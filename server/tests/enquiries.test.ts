import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { approvalTasksFor } from '../src/domain/approvalTasks.js';
import { resolveUserAccess } from '../src/domain/rbac.js';

async function start(sendsEmail = true) {
  const db = resetDbForTests(':memory:'), env = process.env, realFetch = globalThis.fetch;
  seedDatabase(db);
  db.prepare("INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,status,created_at) VALUES('usr_second','second@example.org','+254700199199','Second Admin','disabled','ADMIN','SUPER_ADMIN','ACTIVE','2026-01-01')").run();
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const port = (server.address() as { port: number }).port;
  const mails: Array<{ to: string[]; subject: string; text: string }> = [];
  process.env = { ...env, MKASH_EMAIL_OTP_ENABLED: 'true', RESEND_API_KEY: 're_' + 'x'.repeat(24) };
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.resend.com/emails');
    if (!sendsEmail) return new Response('{}', { status: 500 });
    mails.push(JSON.parse(String(init.body)));
    return Response.json({ id: 'mail_1' });
  }) as typeof fetch;
  const call = async (path: string, method = 'GET', body?: unknown, who?: string, host = 'app') => {
    const r = await new Promise<http.IncomingMessage>((ok, fail) => {
      const q = http.request({ hostname: '127.0.0.1', port, path: '/api/' + path, method, headers: { host: host + '.mkash.co.ke', 'Content-Type': 'application/json',
        ...(who ? { Authorization: 'Bearer ' + createSessionForUser(who) } : {}) } }, ok);
      q.on('error', fail);
      q.end(body === undefined ? undefined : JSON.stringify(body));
    });
    let text = '';
    for await (const part of r) text += part;
    return { status: r.statusCode!, body: JSON.parse(text || 'null') as any };
  };
  const list = async (who = 'usr_admin_1') => (await call('enquiries', 'GET', undefined, who)).body.enquiries as any[];
  const stop = async () => { globalThis.fetch = realFetch; process.env = env; await new Promise<void>((ok) => server.close(() => ok())); };
  return { db, call, list, mails, stop };
}
const company = { companyName: 'Baobab Foods Ltd', registrationNumber: 'pvt-ab12', kraPin: 'p051234567a', sector: 'Agriculture and food', county: 'Kiambu', address: 'Biashara St, Thika',
  contactName: 'Achieng Otieno', email: 'Achieng@Example.org', phone: '0712345678', payday: '30', employees: '40' };
const accepted = { terms: true, privacy: true, dataPolicy: true };

test('Registering on a portal needs every policy, gives no access, and opens the portal only after approval', async () => {
  const { db, call, list, mails, stop } = await start();
  try {
    const { version } = (await call('public/register', 'GET', undefined, undefined, 'payroll')).body;
    const send = (body: object, host = 'payroll') => call('public/register', 'POST', body, undefined, host);
    for (const missing of ['terms', 'privacy', 'dataPolicy']) assert.equal((await send({ ...company, ...accepted, version, [missing]: false })).status, 400);
    assert.equal((await send({ ...company, ...accepted, version: 'old' })).status, 400);
    assert.equal((await send({ ...company, ...accepted, version, kraPin: 'nope' })).status, 400);
    for (const host of ['app', 'staff']) assert.equal((await send({ ...company, ...accepted, version, portal: 'SME' }, host)).status, 404);
    const before = { users: db.prepare('SELECT count(*) n FROM users').get()!.n, smes: db.prepare('SELECT count(*) n FROM smes').get()!.n };
    // The site decides the portal, whatever the form says. Sending twice keeps one request.
    const first = await send({ ...company, ...accepted, version, portal: 'CLIENT', status: 'APPROVED' });
    assert.deepEqual([first.status, first.body], [201, { received: true }]);
    assert.deepEqual(await send({ ...company, ...accepted, version }), first);
    assert.deepEqual({ users: db.prepare('SELECT count(*) n FROM users').get()!.n, smes: db.prepare('SELECT count(*) n FROM smes').get()!.n }, before);
    const rows = await list();
    assert.equal(rows.length, 1);
    const [r] = rows;
    assert.deepEqual([r.status, r.portal, r.registration_number, r.kra_pin, r.email, r.phone, r.consent.version], ['PENDING', 'SME', 'PVT-AB12', 'P051234567A', 'achieng@example.org', '+254712345678', version]);

    // Approvers are told on the bell; people without the screen are not and cannot open it.
    const tasks = (id: string) => { const u = db.prepare('SELECT * FROM users WHERE id=?').get(id) as any; return approvalTasksFor(db, { userId: id, fullName: u.full_name, portal: 'ADMIN', isPreview: false, access: resolveUserAccess(db, u) } as any); };
    assert.ok(tasks('usr_admin_1').some((t) => t.link === 'crm:enquiries'));
    assert.ok(!tasks('usr_finance_1').some((t) => t.link === 'crm:enquiries'));
    assert.equal((await call('enquiries', 'GET', undefined, 'usr_finance_1')).status, 403);
    assert.equal((await call('enquiries', 'GET', undefined, 'usr_sme1_app')).status, 403);
    assert.equal((await call('enquiries')).status, 401);

    const approved = await call(`enquiries/${r.id}/decision`, 'POST', { decision: 'APPROVE' }, 'usr_admin_1');
    assert.equal(approved.status, 200, approved.body.error);
    assert.equal(approved.body.emailSent, true);
    assert.deepEqual(mails.map((m) => m.to), [['achieng@example.org']]);
    const token = /payroll\.mkash\.co\.ke\/setup-password#([0-9a-f]{64})/.exec(mails[0].text)![1];
    const user = db.prepare("SELECT * FROM users WHERE email='achieng@example.org'").get() as any;
    assert.deepEqual([user.portal, user.role, user.sme_id], ['SME', 'PRIMARY_OWNER', approved.body.smeId]);
    const sme = db.prepare('SELECT * FROM smes WHERE id=?').get(user.sme_id) as any;
    assert.deepEqual([sme.legal_name, sme.kyb_status, sme.payroll_day_of_month, sme.salary_advance_enabled, sme.working_capital_enabled], ['Baobab Foods Ltd', 'PENDING', 30, 1, 0]);
    assert.match(sme.next_payroll_date, /^\d{4}-\d\d-\d\d$/);
    assert.equal((await call('password-setup/check', 'POST', { token }, undefined, 'payroll')).status, 200);
    const password = 'Copper-Kettle-8213-lake';
    assert.equal((await call('password-setup/complete', 'POST', { token, password, confirm: password }, undefined, 'payroll')).status, 200);
    assert.equal((await call('auth/login', 'POST', { identifier: 'achieng@example.org', password }, undefined, 'payroll')).status, 200);

    // The new owner uploads a document for their own company.
    const doc = await call('crm/kyc/documents', 'POST', { docType: 'BUSINESS_CERTIFICATE', title: 'Certificate', fileName: 'cert.pdf', contentBase64: Buffer.from('%PDF-1.4').toString('base64') }, user.id, 'payroll');
    assert.equal(doc.status, 201, doc.body.error);
    assert.equal(doc.body.document.subject_id, sme.id);

    assert.equal((await call(`enquiries/${r.id}/decision`, 'POST', { decision: 'APPROVE' }, 'usr_admin_1')).status, 409);
    assert.equal((await call(`enquiries/${r.id}`, 'DELETE', undefined, 'usr_admin_1')).status, 409);
    assert.equal((await call(`enquiries/${r.id}/resend`, 'POST', {}, 'usr_admin_1')).status, 409);
  } finally { await stop(); }
});

test('An enquiry is upgraded with its own details, approved by someone else, and can join a company already on record', async () => {
  const { db, call, list, mails, stop } = await start();
  try {
    const rows = [{ when: '2026-12-18T23:29:49.000Z', type: 'Infrastructure', name: 'Elvis N', company: 'Elvis Inc', email: 'elvis@example.org', phone: '0711222333', message: 'Hello' },
      { when: 'soon', type: 'Overdraft', name: 'No Date', email: 'x@example.org' }];
    const first = (await call('enquiries/import', 'POST', { rows }, 'usr_admin_1')).body;
    assert.deepEqual([first.added, first.duplicates, first.skipped.length], [1, 0, 1]);
    assert.deepEqual([(await call('enquiries/import', 'POST', { rows }, 'usr_admin_1')).body.duplicates, (await list()).length], [1, 1]);
    const [e] = await list();
    assert.deepEqual([e.enquiry_type, e.created_at, e.status], ['INFRASTRUCTURE', '2026-12-19T02:29:49+03:00', 'NEW']);
    assert.equal((await call(`enquiries/${e.id}/decision`, 'POST', { decision: 'APPROVE' }, 'usr_admin_1')).status, 409, 'an enquiry cannot be approved before it is a registration');

    const details = { ...company, companyName: 'Elvis Inc', contactName: 'Elvis N', email: 'elvis@example.org', registrationNumber: 'BN-777', portal: 'CLIENT' };
    assert.equal((await call(`enquiries/${e.id}/registration`, 'POST', details, 'usr_admin_1')).status, 200);
    assert.equal((await call(`enquiries/${e.id}/decision`, 'POST', { decision: 'APPROVE' }, 'usr_admin_1')).status, 403, 'whoever prepared it cannot approve it');
    assert.deepEqual([(await list()).length, (await list())[0].can_decide, (await list('usr_second'))[0].can_decide], [1, false, true]);
    const ok = await call(`enquiries/${e.id}/decision`, 'POST', { decision: 'APPROVE' }, 'usr_second');
    assert.equal(ok.status, 200, ok.body.error);
    const user = db.prepare("SELECT * FROM users WHERE email='elvis@example.org'").get() as any;
    assert.deepEqual([user.portal, user.role, user.sme_id, user.individual_id], ['CLIENT', 'CLIENT_ADMIN', ok.body.smeId, null]);
    assert.match(mails[0].text, /sme\.mkash\.co\.ke\/setup-password#/);
    const profile = await call('crm/kyc', 'GET', undefined, user.id, 'sme');
    assert.deepEqual([profile.status, profile.body.profile.full_name], [200, 'Elvis Inc']);

    // The same company joins the Payroll portal: linked only after an explicit confirmation, never registered twice.
    const { version } = (await call('public/register')).body;
    assert.equal((await call('public/register', 'POST', { ...details, ...accepted, version, email: 'hr@example.org', registrationNumber: 'bn-777' }, undefined, 'payroll')).status, 201);
    const again = (await list()).find((r) => r.status === 'PENDING')!;
    assert.equal(again.existing_company, 'Elvis Inc');
    const smes = db.prepare('SELECT count(*) n FROM smes').get()!.n;
    const refused = await call(`enquiries/${again.id}/decision`, 'POST', { decision: 'APPROVE' }, 'usr_admin_1');
    assert.deepEqual([refused.status, refused.body.existingCompany], [409, 'Elvis Inc']);
    assert.equal((await call(`enquiries/${again.id}/decision`, 'POST', { decision: 'APPROVE', linkCompany: true }, 'usr_admin_1')).body.smeId, ok.body.smeId);
    assert.equal(db.prepare('SELECT count(*) n FROM smes').get()!.n, smes);

    // An email that already signs in somewhere cannot be used again; declining tells the applicant without the reason.
    assert.equal((await call('public/register', 'POST', { ...details, ...accepted, version, registrationNumber: 'BN-778' }, undefined, 'payroll')).status, 201);
    const taken = (await list()).find((r) => r.status === 'PENDING')!;
    assert.equal(taken.email_in_use, true);
    assert.equal((await call(`enquiries/${taken.id}/decision`, 'POST', { decision: 'APPROVE' }, 'usr_admin_1')).status, 409);
    assert.equal((await call(`enquiries/${taken.id}/decision`, 'POST', { decision: 'DECLINE' }, 'usr_admin_1')).status, 400);
    assert.equal((await call(`enquiries/${taken.id}/decision`, 'POST', { decision: 'DECLINE', reason: 'Secret note' }, 'usr_admin_1')).body.status, 'DECLINED');
    assert.ok(!mails.at(-1)!.text.includes('Secret note'));
    assert.equal((await call(`enquiries/${taken.id}`, 'DELETE', undefined, 'usr_admin_1')).status, 200);
  } finally { await stop(); }
});

test('A failed email leaves the company approved and the link can be sent again; feature switches apply', async () => {
  const { call, list, stop } = await start(false);
  try {
    const { version } = (await call('public/register')).body;
    await call('public/register', 'POST', { ...company, ...accepted, version }, undefined, 'sme');
    const [r] = await list();
    const deny = (cap: string) => call('operations/settings/permissions', 'PUT', { roleId: 'rol_credit_mgr', items: [{ moduleKey: 'crm', submoduleId: 'crm:enquiries#' + cap, allowed: false }] }, 'usr_admin_1');
    assert.equal((await deny('canApprove')).status, 200);
    assert.equal((await call(`enquiries/${r.id}/decision`, 'POST', { decision: 'APPROVE' }, 'usr_credit_1')).status, 403);
    assert.equal((await list('usr_credit_1')).length, 1);
    const ok = await call(`enquiries/${r.id}/decision`, 'POST', { decision: 'APPROVE' }, 'usr_admin_1');
    assert.deepEqual([ok.status, ok.body.emailSent], [200, false]);
    assert.equal((await call(`enquiries/${r.id}/resend`, 'POST', {}, 'usr_admin_1')).status, 503);
  } finally { await stop(); }
});
