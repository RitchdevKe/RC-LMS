import test from 'node:test';
import assert from 'node:assert/strict';
import { getDb, resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { approvePayrollBatchBySme, preparePayrollBatch } from '../src/domain/payrollEngine.js';
import { todayNairobiISO } from '../src/domain/money.js';

const today = todayNairobiISO();

async function setup(run: (t: { db: ReturnType<typeof getDb>; api: (who: string, method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>; batch: () => any; lines: () => any[]; id: string }) => Promise<void>) {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  db.exec(`INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,role_id,status,created_at) SELECT 'usr_payer','payer@example.test','+254711111113','Payer',password_hash,portal,role,role_id,status,created_at FROM users WHERE id='usr_admin_1'`);
  const staff = db.prepare("SELECT id FROM sme_employees WHERE sme_id='sme_1' AND status='ACTIVE' ORDER BY id").all() as Array<{ id: string }>;
  const free = staff.filter((e) => !db.prepare("SELECT 1 FROM salary_advances WHERE employee_id=? AND status IN ('DISBURSED','EMPLOYER_OVERDUE') AND settlement_ref IS NULL").get(e.id)).slice(0, 2);
  assert.equal(free.length, 2);
  free.forEach((e, i) => db.prepare("UPDATE sme_employees SET payout_channel='MPESA',payout_account=? WHERE id=?").run('+25471234560' + i, e.id));
  const made = preparePayrollBatch(db, { smeId: 'sme_1', periodLabel: '2026-11', facilityId: 'fac_pf_1', preparedBy: 'usr_admin_1', lines: free.map((e) => ({ employeeId: e.id, netSalaryCents: 2000000 })) }).batch!;
  const id = String(made.id);
  approvePayrollBatchBySme(db, { smeId: 'sme_1', batchId: id, approverUserId: 'usr_sme1_app', version: Number(made.version) });
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  try {
    await run({ db, id,
      api: async (who, method, path, body) => {
        const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + createSessionForUser(who) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json() };
      },
      batch: () => db.prepare('SELECT * FROM payroll_batches WHERE id=?').get(id),
      lines: () => db.prepare('SELECT * FROM payroll_lines WHERE batch_id=? ORDER BY id').all(id) as any[],
    });
  } finally { await new Promise<void>((ok) => server.close(() => ok())); }
}

test('An approved payroll can pay less for an M-Pesa test, never more than the employer approved', () => setup(async ({ db, api, batch, lines, id }) => {
  const url = `/sme/payroll-batches/${id}`, amounts = (n: number) => Object.fromEntries(lines().map((l) => [l.id, n]));
  const version = batch().version;
  assert.equal((await api('usr_payer', 'PUT', url + '/amounts', { version, amounts: amounts(2000100) })).status, 409);
  assert.equal((await api('usr_payer', 'PUT', url + '/amounts', { version, amounts: amounts(900) })).status, 409);
  assert.equal((await api('usr_finance_1', 'PUT', url + '/amounts', { version, amounts: amounts(5000) })).status, 403);
  const low = await api('usr_admin_1', 'PUT', url + '/amounts', { version, amounts: amounts(5000) });
  assert.equal(low.status, 200, low.body.error);
  assert.deepEqual([batch().total_payout_cents, batch().total_net_salary_cents, batch().version], [10000, 10000, version + 1]);
  // The approved amount is remembered, so it can be put back.
  assert.equal((await api('usr_admin_1', 'PUT', url + '/amounts', { version: version + 1, amounts: amounts(2000000) })).status, 200);
  assert.equal((await api('usr_admin_1', 'PUT', url + '/amounts', { version: version + 2, amounts: amounts(5000) })).status, 200);
  const send = { confirm: true, version: version + 3, amount: 10000, attempts: [null, null] };
  assert.equal((await api('usr_payer', 'POST', url + '/disburse-mpesa', { ...send, amount: 4000000 })).status, 409);
  const sent = await api('usr_payer', 'POST', url + '/disburse-mpesa', send);
  assert.equal(sent.status, 200, sent.body.error);
  assert.deepEqual(db.prepare("SELECT amount_cents FROM mpesa_b2c_transactions WHERE source_type='PAYROLL_LINE' AND source_id IN (SELECT id FROM payroll_lines WHERE batch_id=?)").all(id).map((r) => r.amount_cents), [5000, 5000]);
  // Once a payout is on its way, neither the amounts nor the payment method can change.
  assert.equal((await api('usr_admin_1', 'PUT', url + '/amounts', { version: version + 3, amounts: amounts(4000) })).status, 409);
  assert.equal((await api('usr_payer', 'POST', url + '/record-payout', { confirm: true, version: version + 3, amount: 10000, method: 'BANK', reference: 'FT-LATE', datePaid: today })).status, 409);
}));

test('After a small test payment, the rest of each salary can be paid from a new payroll', () => setup(async ({ db, api, batch, lines, id }) => {
  const url = `/sme/payroll-batches/${id}`;
  assert.equal((await api('usr_admin_1', 'PUT', url + '/amounts', { version: batch().version, amounts: Object.fromEntries(lines().map((l) => [l.id, 5000])) })).status, 200);
  assert.equal((await api('usr_payer', 'POST', url + '/record-payout', { confirm: true, version: batch().version, amount: 10000, method: 'BANK', reference: 'FT-SMALL', datePaid: today })).status, 200);
  const rest = preparePayrollBatch(db, { smeId: 'sme_1', periodLabel: '2026-11', facilityId: 'fac_pf_1', preparedBy: 'usr_admin_1', lines: lines().map((l) => ({ employeeId: l.employee_id, netSalaryCents: 1995000 })) }).batch!;
  assert.equal(rest.status, 'PREPARED');
  assert.equal(rest.total_payout_cents, 3990000);
}));

test('Salaries paid by one bank transfer are recorded once and match its statement line', () => setup(async ({ db, api, batch, lines, id }) => {
  const url = `/sme/payroll-batches/${id}/record-payout`;
  const pay = { confirm: true, version: batch().version, amount: 4000000, method: 'BANK', reference: 'ft26364xyz', datePaid: today };
  assert.equal((await api('usr_admin_1', 'POST', url, pay)).status, 403, 'the preparer cannot pay');
  assert.equal((await api('usr_finance_1', 'POST', url, pay)).status, 403, 'only a Super Admin can choose bank or cheque');
  assert.equal((await api('usr_payer', 'POST', url, { ...pay, reference: ' ' })).status, 400);
  assert.equal((await api('usr_payer', 'POST', url, { ...pay, datePaid: '2099-01-01' })).status, 400);
  assert.equal((await api('usr_payer', 'POST', url, { ...pay, amount: 1 })).status, 409);
  const before = db.prepare("SELECT outstanding_principal_cents n FROM facilities WHERE id='fac_pf_1'").get()!.n as number;
  const done = await api('usr_payer', 'POST', url, pay);
  assert.equal(done.status, 200, done.body.error);
  assert.equal(batch().status, 'DISBURSED');
  assert.ok(lines().every((l) => l.payout_status === 'PAID' && l.provider_ref === 'FT26364XYZ'));
  assert.ok(done.body.lines.every((l: any) => l.paid_via === 'BANK_TRANSFER'));
  assert.ok((db.prepare("SELECT outstanding_principal_cents n FROM facilities WHERE id='fac_pf_1'").get()!.n as number) > before);
  const journal = db.prepare("SELECT id FROM journals WHERE source_event_id=? AND source_module='PAYROLL_FINANCING'").get(id)!;
  const sums = db.prepare("SELECT SUM(debit_cents) d,SUM(credit_cents) c,SUM(CASE WHEN account_code='1010' THEN credit_cents END) bank FROM journal_lines WHERE journal_id=?").get(String(journal.id))!;
  assert.equal(sums.d, sums.c);
  assert.equal(sums.bank, 4000000);
  assert.equal((await api('usr_payer', 'POST', url, pay)).status, 409, 'never recorded twice');
  // The bank shows one line for the whole payroll.
  const line = await api('usr_finance_1', 'POST', '/finance/reconciliations/import', { statementRef: 'FT26364XYZ', channel: 'BANK_TRANSFER', direction: 'OUTBOUND', valueDate: today, counterparty: 'Salaries', amountKes: 40000 });
  assert.equal(line.body.entry.match_status, 'MATCHED', JSON.stringify(line.body));
}));

test('Each employee can have their own cheque number, and a number is never reused', () => setup(async ({ db, api, batch, lines, id }) => {
  const url = `/sme/payroll-batches/${id}/record-payout`, [a, b] = lines();
  const pay = { confirm: true, version: batch().version, amount: 4000000, method: 'CHEQUE', datePaid: today };
  assert.equal((await api('usr_payer', 'POST', url, { ...pay, references: { [a.id]: '000101', [b.id]: '000101' } })).status, 400);
  assert.equal((await api('usr_payer', 'POST', url, { ...pay, references: { [a.id]: '000101' } })).status, 409);
  db.prepare(`INSERT INTO payment_instructions(id,direction,channel,source_type,source_id,counterparty_name,account_ref,amount_cents,provider_ref,status,created_by,created_at,updated_at)
    VALUES('pay_old','OUTBOUND','CHEQUE','X','x','x','x',1,'000102','SUCCESS','x','x','x')`).run();
  assert.equal((await api('usr_payer', 'POST', url, { ...pay, references: { [a.id]: '000101', [b.id]: '000102' } })).status, 409);
  assert.ok(lines().every((l) => l.payout_status !== 'PAID'), 'a refusal changes nothing');
  const done = await api('usr_payer', 'POST', url, { ...pay, references: { [a.id]: '000101', [b.id]: '000103' } });
  assert.equal(done.status, 200, done.body.error);
  assert.deepEqual(lines().map((l) => l.provider_ref), ['000101', '000103']);
  assert.equal(db.prepare("SELECT count(*) n FROM payment_instructions WHERE channel='CHEQUE' AND source_type='PAYROLL_LINE' AND status='SUCCESS'").get()!.n, 2);
}));
