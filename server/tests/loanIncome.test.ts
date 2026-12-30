import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { agreedInstalments, loanPlan } from '../src/domain/instalments.js';
import { dueMonth } from '../src/domain/borrowerProducts.js';
import { getFinancialStatements } from '../src/domain/ledgerEngine.js';
import { todayNairobiISO } from '../src/domain/money.js';

test('Loan income: fees when paid out, interest and maintenance when repaid', async () => {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/';
  try {
    db.exec("UPDATE accounting_periods SET status='OPEN'");
    const token: Record<string, string> = {};
    const call = async (user: string, path: string, body?: object) => {
      const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + (token[user] ??= createSessionForUser(user)), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
      return { status: r.status, json: await r.json() as any };
    };
    const admin = 'usr_admin_1', checker = 'usr_credit_1', finance = 'usr_finance_1', today = todayNairobiISO(), start = dueMonth(today, -1);
    // Income in the books for one loan, by account.
    const books = (id: string) => Object.fromEntries(db.prepare("SELECT account_code a, SUM(credit_cents-debit_cents) n FROM journal_lines WHERE subledger_ref=? AND account_code LIKE '40%' GROUP BY 1").all('FAC:' + id).map((r) => [r.a, r.n]));
    const income = async () => {
      const o = (await call(admin, 'dashboard/overview')).json;
      const types = Object.fromEntries(o.incomeBreakdown.types.map((t: any) => [t.id, t.cents]));
      const card = o.coreMetrics.find((m: any) => m.id === 'revenue_and_par').valueCents;
      // The card, its breakdown and Accounting always agree.
      assert.equal(card, o.incomeBreakdown.totalCents);
      assert.equal(card, Object.values(types).reduce((a: number, b: any) => a + b, 0));
      assert.equal(card, getFinancialStatements(db).incomeStatement.totalIncomeCents);
      return types;
    };
    let n = 0;
    const lend = async (kes: number, over = {}) => {
      const app = (await call(admin, 'credit/applications', { productFamily: 'WORKING_CAPITAL', structure: 'TERM', borrowerType: 'SME', borrowerId: 'sme_1', requestedAmountKes: kes, tenorMonths: 6, purpose: 'Stock ' + ++n,
        interestRateBps: 300, feeBps: 350, accessFeeBps: 100, maintenanceFeeBps: 100 })).json.application;
      const r = await call(checker, `credit/applications/${app.id}/decide`, { decision: 'APPROVE', rationale: 'Verified', disburseImmediately: true, loanDate: start, ...over });
      assert.equal(r.status, 200, r.json.error);
      return r.json.facility;
    };
    const pay = async (id: string, cents: number) => {
      const held = await call(finance, 'finance/payments/inbound', { facilityId: id, channel: 'BANK_TRANSFER', externalRef: 'IN-' + ++n, amountKes: cents / 100, valueDate: today });
      assert.equal(held.status, 202, held.json.error);
      const r = await call(admin, `finance/repayments/${held.json.id}`, { decision: 'APPROVE', note: 'Seen' });
      assert.ok(r.status < 300, r.json.error);
    };
    const sent = (id: string) => db.prepare("SELECT amount_cents a FROM payment_instructions WHERE source_type='FACILITY_DISBURSEMENT' AND source_id=?").get(id)!.a;

    // Ultralinks' figures: 300,000 with 3.5% processing and 1% access sends 286,500, and the full loan is still owed.
    const before = await income(), loan = await lend(300000);
    assert.deepEqual([sent(loan.id), loan.outstanding_principal_cents, books(loan.id)], [28650000, 30000000, { 4030: 1050000, 4040: 300000 }]);
    let now = await income();
    assert.deepEqual([now.processing - before.processing, now.access - before.access, now.interest - before.interest, now.maintenance - before.maintenance], [1050000, 300000, 0, 0]);
    let p = loanPlan(db, loan.id)!;
    assert.deepEqual(p.rows.map((r) => [r.totalDueCents, r.maintenanceCents]), Array(6).fill([5950000, 50000]));

    // A part payment covers interest, then maintenance, then principal.
    await pay(loan.id, 920000);
    assert.deepEqual(books(loan.id), { 4020: 900000, 4030: 1050000, 4040: 300000, 4050: 20000 });
    await pay(loan.id, 5030000);
    assert.deepEqual(books(loan.id), { 4020: 900000, 4030: 1050000, 4040: 300000, 4050: 50000 });
    now = await income();
    assert.deepEqual([now.interest - before.interest, now.maintenance - before.maintenance], [900000, 50000]);
    // The company sees the same table and the fees on its statement.
    const st = (await call(admin, `credit/facilities/${loan.id}/statement`)).json.statement;
    assert.deepEqual([st.fee, st.net, st.entries[0].debit], [1350000, 28650000, 30000000]);

    // Restructuring keeps what is left of the maintenance fee, without charging it again.
    assert.equal((await call(checker, `credit/facilities/${loan.id}/restructure`, { newMaturityDate: dueMonth(today, 4), reason: 'Shorter' })).status, 200);
    p = loanPlan(db, loan.id)!;
    assert.deepEqual([p.rows.length, p.maintenanceCents], [4, 250000]);
    // Clearing the loan early collects the rest of it, once.
    await pay(loan.id, p.payoffCents);
    assert.deepEqual([db.prepare('SELECT status s FROM facilities WHERE id=?').get(loan.id)!.s, books(loan.id)[4050]], ['SETTLED', 300000]);
    const closed = (await call(admin, `credit/facilities/${loan.id}/statement`)).json.statement;
    assert.equal(closed.entries.at(-1).balance, 0);
    await income();

    // Fees cannot use up the loan.
    const all = (await call(admin, 'credit/applications', { productFamily: 'WORKING_CAPITAL', structure: 'TERM', borrowerType: 'SME', borrowerId: 'sme_1', requestedAmountKes: 1000, tenorMonths: 6, purpose: 'All fees', feeBps: 10000 })).json.application;
    assert.equal((await call(checker, `credit/applications/${all.id}/decide`, { decision: 'APPROVE', rationale: 'Verified', disburseImmediately: true })).status, 400);

    // A loan recorded before this rule, as paid out in full: the fees can be recorded once, by an approver.
    const old = await lend(300000), jrn = db.prepare("SELECT id FROM journals WHERE source_module='CREDIT_DISBURSEMENT' AND source_event_id=?").get(old.id)!.id as string;
    db.prepare("DELETE FROM journal_lines WHERE journal_id=? AND account_code IN ('4030','4040')").run(jrn);
    db.prepare("UPDATE journal_lines SET credit_cents=30000000 WHERE journal_id=? AND account_code='1010'").run(jrn);
    db.prepare("UPDATE payment_instructions SET amount_cents=30000000 WHERE source_id=?").run(old.id);
    const notTaken = async () => (await call(admin, `credit/facilities/${old.id}/schedule`)).json.plan.payoutFees.notTaken;
    assert.deepEqual(await notTaken(), { processing: 1050000, access: 300000, total: 1350000 });
    const fix = (user: string, body: object) => call(user, `credit/facilities/${old.id}/payout-fees`, body);
    assert.equal((await fix('usr_sme1_app', { expectedCents: 1350000, reason: 'x' })).status, 403);
    assert.equal((await fix(checker, { expectedCents: 1350000 })).status, 400);
    assert.equal((await fix(checker, { expectedCents: 1, reason: 'Sent net' })).status, 409);
    const [first, second] = [await fix(checker, { expectedCents: 1350000, reason: 'Sent net' }), await fix(checker, { expectedCents: 1350000, reason: 'Again' })];
    assert.deepEqual([first.status, first.json.sentCents, second.status], [200, 28650000, 409]);
    assert.deepEqual([sent(old.id), books(old.id), await notTaken()], [28650000, { 4030: 1050000, 4040: 300000 }, null]);
    assert.equal(db.prepare("SELECT posting_date d FROM journals WHERE source_module='LOAN_FEES' AND source_event_id=?").get(old.id)!.d, start);
    await income();
    assert.equal(db.prepare('SELECT count(*) n FROM (SELECT journal_id FROM journal_lines GROUP BY journal_id HAVING SUM(debit_cents)<>SUM(credit_cents))').get()!.n, 0);

    // A loan without a maintenance fee keeps exactly the instalments it had (Astotech: 24,384 eleven times, then 24,376).
    const same = agreedInstalments({ start: '2026-10-13', end: '2027-10-13', principal: 22000000, rateBps: 275, months: true });
    assert.deepEqual(same.map((r) => r.totalDueCents), [...Array(11).fill(2438400), 2437600]);
    // Amounts that do not divide evenly still charge the whole fee, to within the last instalment's cents.
    const odd = agreedInstalments({ start: '2026-10-13', end: '2027-05-13', principal: 10000100, rateBps: 275, months: true, maintenance: 100001 });
    assert.ok(100001 - odd.reduce((t, r) => t + r.maintenanceCents, 0) < 100);
    assert.equal(odd.at(-1)!.closingBalanceCents, 0);
    assert.ok(odd.every((r) => r.totalDueCents % 100 === 0));
  } finally {
    await new Promise((ok) => server.close(ok));
  }
});
