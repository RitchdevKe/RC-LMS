import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { addCalendarDaysISO, todayNairobiISO } from '../src/domain/money.js';

test('A loan can be approved and paid out with an automatic reference, and its bank line links later', async () => {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/`;
  const call = async (who: string, path: string, body: object) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + createSessionForUser(who) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as any };
  };
  try {
    db.exec("UPDATE accounting_periods SET status='OPEN'");
    const today = todayNairobiISO(), past = addCalendarDaysISO(today, -40);
    const make = async (kes: number) => (await call('usr_admin_1', 'credit/applications', { productFamily: 'WORKING_CAPITAL', structure: 'TERM', borrowerType: 'SME', borrowerId: 'sme_1', requestedAmountKes: kes, tenorDays: 90, purpose: 'Stock ' + kes })).body.application;
    const approve = (who: string, id: string, over = {}) => call(who, `credit/applications/${id}/decide`, { decision: 'APPROVE', rationale: 'Verified', disburseImmediately: true, ...over });
    const payout = (id: string) => db.prepare("SELECT * FROM payment_instructions WHERE source_type='FACILITY_DISBURSEMENT' AND source_id=?").all(id) as any[];
    const bank = (ref: string, kes: number, date: string, counterparty: string) => call('usr_finance_1', 'finance/reconciliations/import', { statementRef: ref, channel: 'BANK_TRANSFER', direction: 'OUTBOUND', valueDate: date, counterparty, amountKes: kes });

    const app = await make(310000);
    assert.equal((await approve('usr_admin_1', app.id)).status, 403); // whoever applied still cannot approve
    assert.equal((await approve('usr_credit_1', app.id, { loanDate: addCalendarDaysISO(today, 1) })).status, 400);
    db.prepare("INSERT INTO accounting_periods(period_key,status,updated_at) VALUES(?,'CLOSED',?) ON CONFLICT(period_key) DO UPDATE SET status='CLOSED'").run(past.slice(0, 7), today);
    assert.match((await approve('usr_credit_1', app.id, { loanDate: past })).body.error, /is closed/);
    db.prepare("UPDATE accounting_periods SET status='OPEN' WHERE period_key=?").run(past.slice(0, 7));

    const done = await approve('usr_credit_1', app.id, { loanDate: past });
    assert.equal(done.status, 200, done.body.error);
    const loan = done.body.facility;
    assert.deepEqual([loan.start_date, loan.outstanding_principal_cents, done.body.payoutRef], [past, 31000000, 'PAY-' + loan.facility_no]);
    assert.deepEqual(payout(loan.id).map((p) => [p.provider_ref, p.amount_cents, p.status]), [['PAY-' + loan.facility_no, 31000000, 'SUCCESS']]);
    assert.equal((await approve('usr_credit_1', app.id)).status, 400); // never paid twice

    // A different amount stays open; the real line links to the loan once, and a second one does not.
    assert.equal((await bank('KCB-1', 310001, past, app.borrower_name)).body.entry.match_status, 'UNMATCHED');
    const linked = (await bank('KCB-2', 310000, addCalendarDaysISO(past, 1), app.borrower_name)).body.entry;
    assert.deepEqual([linked.match_status, linked.matched_entity_id], ['MATCHED', payout(loan.id)[0].id]);
    assert.equal((await bank('KCB-3', 310000, past, app.borrower_name)).body.entry.match_status, 'UNMATCHED');

    // A line imported before approval is linked, so it cannot pay for anything else.
    const next = await make(320000);
    await bank('KCB-4', 320000, today, next.borrower_name);
    const second = await approve('usr_credit_1', next.id);
    assert.equal(second.status, 200, second.body.error);
    assert.notEqual(second.body.payoutRef, done.body.payoutRef);
    assert.equal(db.prepare("SELECT matched_entity_id m FROM reconciliation_entries WHERE statement_ref='KCB-4'").get()!.m, payout(second.body.facility.id)[0].id);
    assert.equal(db.prepare('SELECT count(*) n FROM (SELECT journal_id FROM journal_lines GROUP BY journal_id HAVING SUM(debit_cents)<>SUM(credit_cents))').get()!.n, 0);
  } finally { await new Promise<void>((ok) => server.close(() => ok())); }
});
