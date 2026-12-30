import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { dueMonth } from '../src/domain/borrowerProducts.js';
import { facilityAgeing } from '../src/domain/facilityAgeing.js';
import { addCalendarDaysISO, todayNairobiISO } from '../src/domain/money.js';

test('SME loans: any amount, tenure in days or months, backdated loans, drawdowns and payments', async () => {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/';
  try {
    db.exec(`UPDATE users SET portal='CLIENT',role='CLIENT_ADMIN',role_id='rol_client_admin' WHERE id='usr_sme1_app';
      UPDATE smes SET kyb_status='VERIFIED',status='ACTIVE',working_capital_enabled=1 WHERE id='sme_1'; UPDATE accounting_periods SET status='OPEN'`);
    const token: Record<string, string> = {};
    const call = async (user: string, path: string, body?: object) => {
      const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + (token[user] ??= createSessionForUser(user)), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
      return { status: r.status, json: await r.json() as any };
    };
    const co = 'usr_sme1_app', checker = 'usr_credit_1', finance = 'usr_finance_1', admin = 'usr_admin_1';
    const today = todayNairobiISO(), past = dueMonth(today, -3), name = String(db.prepare("SELECT trading_name n FROM smes WHERE id='sme_1'").get()!.n);
    const line = (ref: string, direction: string, cents: number, date: string) => db.prepare(`INSERT INTO reconciliation_entries
      (id,statement_ref,channel,direction,value_date,counterparty,amount_cents,match_status,created_at,imported_by) VALUES(?,?,'BANK_TRANSFER',?,?,?,?,'UNMATCHED',?,'usr_ops_1')`)
      .run('rec_' + ref, ref, direction, date, name, cents, today);
    let n = 0;
    const apply = (over: object) => call(co, 'credit/applications', { productFamily: 'WORKING_CAPITAL', structure: 'TERM', requestedAmountKes: 90000, tenorDays: 180, purpose: 'Stock ' + ++n, ...over });
    const approve = (id: string, over = {}) => call(checker, `credit/applications/${id}/decide`, { decision: 'APPROVE', rationale: 'Verified', ...over });

    // Any amount above zero, up to the maximum.
    assert.equal((await apply({ requestedAmountKes: 1 })).status, 201);
    assert.equal((await apply({ requestedAmountKes: 0 })).status, 400);
    assert.match((await apply({ requestedAmountKes: 50000001 })).json.error, /maximum/);

    assert.deepEqual([dueMonth('2027-01-31', 1), dueMonth('2026-09-30', 6), dueMonth('2026-12-31', 2), dueMonth('2026-11-30', 1)], ['2027-02-28', '2027-03-30', '2027-02-28', '2026-12-30']);

    // Days are exact; months end on the same day of the month.
    for (const tenorMonths of [0, 1.5, 121, '6']) assert.equal((await apply({ tenorMonths })).status, 400);
    const short = (await apply({ tenorDays: 14 })).json.application, long = (await apply({ tenorMonths: 6 })).json.application;
    assert.deepEqual([short.tenor_days, short.tenor_months, long.tenor_days, long.tenor_months], [14, null, 180, 6]);
    const shortLoan = (await approve(short.id, { disburseImmediately: false, loanDate: past })).json.facility;
    assert.deepEqual([shortLoan.start_date, shortLoan.next_due_date, shortLoan.maturity_date], [past, addCalendarDaysISO(past, 14), addCalendarDaysISO(past, 14)]);

    // A backdated payout must agree with the bank line, and cannot be in the future or in a closed month.
    line('OUT-A', 'OUTBOUND', 8820000, past); // 90,000 less the 2% processing fee
    const pay = { statementRef: 'OUT-A', disburseImmediately: true };
    assert.equal((await approve(long.id, { ...pay, loanDate: addCalendarDaysISO(today, 1) })).status, 400);
    assert.equal((await approve(long.id, { ...pay, loanDate: '2026-02-31' })).status, 400);
    assert.match((await approve(long.id, { ...pay, loanDate: today })).json.error, new RegExp('payout on ' + past));
    db.prepare(`INSERT INTO accounting_periods(period_key,status,updated_at) VALUES(?,'CLOSED',?) ON CONFLICT(period_key) DO UPDATE SET status='CLOSED'`).run(past.slice(0, 7), today);
    assert.match((await approve(long.id, { ...pay, loanDate: past })).json.error, /is closed/);
    assert.equal(db.prepare('SELECT status FROM credit_applications WHERE id=?').get(long.id)!.status, 'SUBMITTED');
    db.prepare("UPDATE accounting_periods SET status='OPEN' WHERE period_key=?").run(past.slice(0, 7));
    const booked = await approve(long.id, pay); // no date given: the bank line decides
    assert.equal(booked.status, 200, booked.json.error);
    const loan = booked.json.facility;
    assert.deepEqual([loan.start_date, loan.next_due_date, loan.maturity_date], [past, dueMonth(past, 1), dueMonth(past, 6)]);
    assert.equal(db.prepare("SELECT posting_date d FROM journals WHERE source_module='CREDIT_DISBURSEMENT' AND source_event_id=?").get(loan.id)!.d, past);
    assert.equal((await call(co, `credit/facilities/${loan.id}/statement`)).json.statement.entries[0].date, past);

    // Past payments keep their own date, cannot precede the loan, and clear the instalments they cover.
    const early = addCalendarDaysISO(past, -1), paid = dueMonth(past, 1);
    assert.match((await call(co, 'sme/repayments/manual', { facilityId: loan.id, channel: 'BANK_TRANSFER', externalRef: 'IN-0', amountKes: 15000, valueDate: early })).json.error, /started on/);
    const receive = async (ref: string, date: string) => {
      line(ref, 'INBOUND', 1770000, date); // 15,000 principal and 2,700 interest
      const held = await call(finance, 'finance/payments/inbound', { facilityId: loan.id, channel: 'BANK_TRANSFER', externalRef: ref, amountKes: 17700, valueDate: date });
      if (held.status !== 202) return held;
      return call(admin, `finance/repayments/${held.json.id}`, { decision: 'APPROVE', note: 'On statement' });
    };
    assert.match((await receive('IN-1', early)).json.error, /started on/);
    const received = await receive('IN-2', paid);
    assert.ok(received.status < 300, received.json.error);
    assert.equal(db.prepare("SELECT value_date d FROM payment_receipts WHERE external_ref='IN-2'").get()!.d, paid);
    assert.equal(db.prepare("SELECT posting_date d FROM journals WHERE source_module='PAYMENTS' ORDER BY rowid DESC LIMIT 1").get()!.d, paid);
    const rows = (await call(co, `credit/facilities/${loan.id}/schedule`)).json.instalments;
    assert.deepEqual([rows.length, rows[0].status, rows[1].dueDate, rows.at(-1).dueDate], [6, 'PAID', dueMonth(past, 2), dueMonth(past, 6)]);

    // With a shorter term the instalments grow, so the first one is short again and sets how late the loan is.
    db.prepare('UPDATE facilities SET maturity_date=? WHERE id=?').run(addCalendarDaysISO(today, -5), loan.id);
    assert.equal(facilityAgeing(db)(db.prepare('SELECT * FROM facilities WHERE id=?').get(loan.id) as any).daysPastDue, Math.round((Date.parse(today) - Date.parse(paid)) / 86400000));

    // Drawdowns on a credit line can be backdated too, but not to before the line started.
    const credit = (await apply({ structure: 'REVOLVING', tenorMonths: 12 })).json.application;
    const limit = (await approve(credit.id, { disburseImmediately: false, loanDate: past })).json.facility;
    line('OUT-B', 'OUTBOUND', 980000, paid);
    const draw = (drawdownDate?: string) => call(finance, `credit/facilities/${limit.id}/drawdown`, { amountKes: 10000, statementRef: 'OUT-B', drawdownDate });
    assert.equal((await draw(early)).status, 400);
    assert.equal((await draw()).status, 409);
    const drawn = await draw(paid);
    assert.equal(drawn.status, 201, drawn.json.error);
    assert.deepEqual({ ...db.prepare('SELECT disbursement_date a, effective_due_date b FROM facility_drawdowns WHERE id=?').get(drawn.json.drawdownId) }, { a: paid, b: addCalendarDaysISO(paid, 30) });
  } finally {
    await new Promise((ok) => server.close(ok));
  }
});
