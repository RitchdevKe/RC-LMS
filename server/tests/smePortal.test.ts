import test from 'node:test';
import assert from 'node:assert/strict';
import { getDb, resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { approvalTasksFor } from '../src/domain/approvalTasks.js';
import { resolveUserAccess } from '../src/domain/rbac.js';

test('SME portal: apply once, report a payment, request funds and upload valid papers', async () => {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/';
  try {
    db.exec("UPDATE users SET portal='CLIENT',role='CLIENT_ADMIN',role_id='rol_client_admin' WHERE id='usr_sme1_app'; UPDATE smes SET working_capital_enabled=1 WHERE id='sme_1'");
    const token: Record<string, string> = {};
    const call = async (user: string, path: string, body?: object) => {
      const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + (token[user] ??= createSessionForUser(user)), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
      return { status: r.status, json: await r.json() as any };
    };
    const co = 'usr_sme1_app', finance = 'usr_finance_1', person = 'usr_client_1';

    // Applying
    const apply = (over = {}) => call(co, 'credit/applications', { productFamily: 'WORKING_CAPITAL', structure: 'TERM', requestedAmountKes: 500000, tenorDays: 180, purpose: 'Stock', ...over });
    const [a, b] = await Promise.all([apply(), apply()]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    assert.equal((await apply({ purpose: 'Second branch stock' })).status, 201);
    assert.equal((await apply({ requestedAmountKes: 500000.123, purpose: 'x' })).status, 400);
    assert.equal((await apply({ tenorDays: 30.5, purpose: 'x' })).status, 400);
    // A number already in use must be skipped, not crash the submission.
    const next = Number(db.prepare('SELECT COUNT(*) n FROM credit_applications').get()!.n) + 104;
    db.prepare("UPDATE credit_applications SET application_no=? WHERE id=(SELECT id FROM credit_applications ORDER BY rowid LIMIT 1)").run('APP-' + new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Nairobi' }).slice(0, 4) + '-' + String(next).padStart(4, '0'));
    assert.equal((await apply({ purpose: 'Number in use' })).status, 201);

    // Reporting a payment
    const line = db.prepare("SELECT * FROM facilities WHERE obligor_id='sme_1' AND product_family='WORKING_CAPITAL'").get() as any;
    const owed = () => (getDb().prepare('SELECT outstanding_principal_cents n FROM facilities WHERE id=?').get(line.id) as any).n;
    const before = owed();
    const pay = (over = {}, who = co) => call(who, 'sme/repayments/manual', { facilityId: line.id, channel: 'BANK_TRANSFER', externalRef: 'EFT-77', amountKes: 1000, ...over });
    const sent = await pay();
    assert.equal(sent.status, 202, sent.json.error);
    assert.equal(sent.json.request.status, 'PENDING');
    assert.equal(owed(), before, 'a report never moves the balance');
    assert.equal(db.prepare("SELECT count(*) n FROM payment_receipts WHERE external_ref='EFT-77'").get()!.n, 0);
    assert.equal((await pay({ externalRef: ' eft-77 ' })).status, 409);
    assert.equal((await pay({ externalRef: 'EFT-78', amountKes: (line.outstanding_principal_cents + line.accrued_interest_fees_cents) / 100 + 1 })).status, 400);
    assert.equal((await pay({ externalRef: 'EFT-79', valueDate: '2099-01-01' })).status, 400);
    assert.equal((await pay({ externalRef: 'EFT-80' }, person)).status, 403);

    // Asking for funds
    const ask = (amountKes: number, who = co) => call(who, 'facility-requests/drawdown', { facilityId: line.id, amountKes });
    const room = (line.approved_limit_cents - line.outstanding_principal_cents) / 100;
    assert.equal((await ask(room + 1)).status, 400);
    const funds = await ask(room - 1000);
    assert.equal(funds.status, 201, funds.json.error);
    assert.equal((await ask(1001)).status, 400, 'pending requests count towards the limit');
    assert.equal((await ask(10, person)).status, 404);
    const payroll = db.prepare("SELECT id FROM facilities WHERE obligor_id='sme_1' AND product_family='PAYROLL_FINANCING'").get() as any;
    assert.equal((await call(co, 'facility-requests/drawdown', { facilityId: payroll.id, amountKes: 10 })).status, 400);
    assert.deepEqual((await call(person, 'facility-requests')).json.requests, []);
    assert.equal((await call(co, 'credit/facilities')).json.payTo.paybill, '4092811');

    // Main sees both, is told about them, and can decline with a reason
    assert.equal((await call(finance, 'facility-requests')).json.requests.length, 2);
    const row = db.prepare('SELECT * FROM users WHERE id=?').get(finance) as any;
    const task = approvalTasksFor(db, { userId: finance, portal: 'ADMIN', role: row.role, fullName: row.full_name, access: resolveUserAccess(db, row) } as any).find((t) => t.id === 'task:borrower-requests');
    assert.equal(task?.title, '1 payment to confirm and 1 request for funds from borrowers');
    assert.equal((await call(person, `facility-requests/${funds.json.request.id}/close`, {})).status, 404);
    assert.equal((await call(finance, `facility-requests/${funds.json.request.id}/close`, {})).status, 400);
    assert.equal((await call(finance, `facility-requests/${funds.json.request.id}/close`, { note: 'Clear the arrears first' })).status, 200);
    let mine = (await call(co, 'facility-requests')).json.requests;
    assert.equal(mine.find((r: any) => r.kind === 'DRAWDOWN').decision_note, 'Clear the arrears first');

    // Once the money is on the statement and drawn or receipted, the request closes itself
    const again = await ask(5000);
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Nairobi' });
    const statement = (id: string, ref: string, direction: string, cents: number) => {
      const cols = (db.prepare('PRAGMA table_info(reconciliation_entries)').all() as any[]);
      const values: Record<string, any> = { id, statement_ref: ref, direction, channel: 'BANK_TRANSFER', amount_cents: cents, value_date: today, counterparty: line.obligor_name, match_status: 'UNMATCHED', imported_by: 'usr_credit_1' };
      for (const c of cols) if (c.notnull && c.dflt_value === null && !(c.name in values)) values[c.name] = c.type === 'INTEGER' ? 0 : today;
      const names = Object.keys(values).filter((k) => cols.some((c) => c.name === k));
      db.prepare(`INSERT INTO reconciliation_entries(${names.join()}) VALUES(${names.map(() => '?').join()})`).run(...names.map((k) => values[k]));
    };
    const fee = Math.round(500000 * (Number(line.fee_bps) + Number(line.access_fee_bps)) / 10000);
    statement('rec_out', 'OUT-1', 'OUTBOUND', 500000 - fee);
    db.prepare("UPDATE facilities SET status='ACTIVE', maturity_date='2099-01-01' WHERE id=?").run(line.id);
    const drawn = await call(finance, `credit/facilities/${line.id}/drawdown`, { amountKes: 5000, statementRef: 'OUT-1' });
    assert.equal(drawn.status, 201, drawn.json.error);
    mine = (await call(co, 'facility-requests')).json.requests;
    assert.equal(mine.find((r: any) => r.id === again.json.request.id).status, 'DONE');
    statement('rec_in', 'EFT-77', 'INBOUND', 100000);
    const drawdown = db.prepare("SELECT id FROM facility_drawdowns WHERE facility_id=? AND outstanding_cents>=100000").get(line.id) as any;
    const held = await call(finance, 'finance/payments/inbound', { facilityId: line.id, channel: 'BANK_TRANSFER', externalRef: 'EFT-77', amountKes: 1000, valueDate: today, drawdownId: drawdown?.id });
    assert.equal(held.status, 202, held.json.error);
    const approved = await call('usr_admin_1', `finance/repayments/${held.json.id}`, { decision: 'APPROVE', note: 'Seen on statement' });
    assert.equal(approved.status < 300, true, approved.json.error);
    mine = (await call(co, 'facility-requests')).json.requests;
    assert.equal(mine.find((r: any) => r.reference === 'EFT-77').status, 'DONE');
    assert.equal((await call(finance, 'facility-requests')).json.requests.length, 0);

    // Papers
    const paper = (over = {}) => call(co, 'crm/kyc/documents', { docType: 'AUDITED_FINANCIALS', title: 'Accounts', fileName: 'a.pdf', contentBase64: 'dGVzdA==', ...over });
    assert.equal((await paper()).status, 201);
    for (const bad of [{ fileName: 'a.exe' }, { docType: '<b>x' }, { expiryDate: 'soon' }, { expiryDate: '2020-01-01' }, { docType: 'CR12_OWNERSHIP' }])
      assert.equal((await paper(bad)).status, 400, JSON.stringify(bad));

    // A read-only teammate can look but not act
    db.exec("UPDATE users SET role='VIEWER',role_id=NULL WHERE id='usr_sme1_app'");
    delete token[co];
    assert.equal((await call(co, 'facility-requests')).status, 200);
    assert.equal((await ask(10)).status, 403);
    assert.equal((await pay({ externalRef: 'EFT-99' })).status, 403);
  } finally { await new Promise((ok) => server.close(ok)); }
});
