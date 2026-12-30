import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { dueMonth } from '../src/domain/borrowerProducts.js';
import { agreedInstalments, loanPlan } from '../src/domain/instalments.js';
import { addCalendarDaysISO, todayNairobiISO } from '../src/domain/money.js';

test('Agreed instalments: fixed monthly interest, exact totals, part months by the day', () => {
  const rows = agreedInstalments({ start: '2026-10-13', end: '2027-10-13', principal: 22000000, rateBps: 275, months: true });
  assert.equal(rows.length, 12);
  assert.ok(rows.every((r) => r.interestCents === 605000));
  assert.deepEqual([rows[0].dueDate, rows[0].totalDueCents, rows[0].closingBalanceCents, rows[11].dueDate, rows[11].closingBalanceCents], ['2026-11-13', 2438333, 20166667, '2027-10-13', 0]);
  assert.equal(rows.reduce((n, r) => n + r.totalDueCents, 0), 29260000);
  const days = agreedInstalments({ start: '2026-10-01', end: '2026-11-15', principal: 100000, rateBps: 300, months: false });
  assert.deepEqual(days.map((r) => [r.dueDate, r.principalCents, r.interestCents]), [['2026-10-31', 50000, 3000], ['2026-11-15', 50000, 1500]]);
});

test('Company loan instalments: underpayments, ageing, default, rate, restructure and payoff agree everywhere', async () => {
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
    const today = todayNairobiISO(), start = addCalendarDaysISO(dueMonth(today, -3), -5);
    let n = 0;
    const lend = async (interestRateBps?: number) => {
      const app = (await call(co, 'credit/applications', { productFamily: 'WORKING_CAPITAL', structure: 'TERM', requestedAmountKes: 220000, tenorMonths: 12, purpose: 'Stock ' + ++n })).json.application;
      const r = await call(checker, `credit/applications/${app.id}/decide`, { decision: 'APPROVE', rationale: 'Verified', disburseImmediately: true, loanDate: start, interestRateBps });
      return { status: r.status, error: r.json.error, fac: r.json.facility };
    };
    const plan = (id: string) => loanPlan(db, id)!;
    const pay = async (id: string, cents: number, date = today) => {
      const held = await call(finance, 'finance/payments/inbound', { facilityId: id, channel: 'BANK_TRANSFER', externalRef: 'REF-' + ++n, amountKes: cents / 100, valueDate: date });
      if (held.status !== 202) return held;
      const summary = JSON.parse(String(db.prepare('SELECT summary_json s FROM manual_repayments WHERE id=?').get(held.json.id)!.s));
      const done = await call(admin, `finance/repayments/${held.json.id}`, { decision: 'APPROVE', note: 'In bank' });
      return { ...done, summary };
    };
    const balanced = () => assert.equal(db.prepare('SELECT COUNT(*) n FROM (SELECT journal_id FROM journal_lines GROUP BY journal_id HAVING SUM(debit_cents)<>SUM(credit_cents))').get()!.n, 0);

    assert.equal((await lend(-1)).status, 400);
    const loan = await lend();
    assert.equal(loan.status, 200, loan.error);
    const id = loan.fac.id;
    assert.equal(plan(id).rateBps, 300);

    // The rate can be corrected before the first payment, by an approver only.
    assert.equal((await call(co, `credit/facilities/${id}/rate`, { interestRateBps: 275, reason: 'Agreed' })).status, 403);
    assert.equal((await call(checker, `credit/facilities/${id}/rate`, { interestRateBps: 275 })).status, 400);
    assert.equal((await call(checker, `credit/facilities/${id}/rate`, { interestRateBps: 275, reason: 'Agreed at 2.75%' })).status, 200);
    let p = plan(id);
    assert.deepEqual([p.monthlyInstalmentCents, p.arrearsCents, p.nextDueCents, p.daysLate > 60], [2438333, 3 * 2438333, 2438333, true]);
    assert.equal(p.ageing.d1to30 + p.ageing.d31to60 + p.ageing.d61to89 + p.ageing.over90, p.arrearsCents);

    // An underpayment covers interest first, stays on its instalment and is written on the receipt.
    const first = dueMonth(start, 1);
    const under = await pay(id, 1000000, first);
    assert.ok(under.status < 300, under.json.error);
    assert.deepEqual((under as any).summary.instalment, { expected: 2438333, interest: 605000, principal: 395000 });
    const receipt = db.prepare("SELECT * FROM payment_receipts WHERE facility_id=? ORDER BY rowid DESC").get(id)!;
    assert.match(String(receipt.proof_notes), /Underpayment: KES 14383\.33 short of KES 24383\.33 due/);
    assert.deepEqual({ ...db.prepare('SELECT principal_cents p,charges_cents c FROM loan_payment_splits WHERE receipt_id=?').get(receipt.id) }, { p: 395000, c: 605000 });
    p = plan(id);
    assert.deepEqual([p.rows[0].status, p.rows[0].paidCents, p.rows[0].shortfallCents, p.outstandingPrincipalCents], ['OVERDUE', 1000000, 1438333, 21605000]);
    assert.equal((await call(checker, `credit/facilities/${id}/rate`, { interestRateBps: 300, reason: 'Late' })).status, 409);

    // Both portals and the statement show the same figures.
    for (const user of [co, admin]) {
      const s = (await call(user, `credit/facilities/${id}/schedule`)).json;
      assert.deepEqual([s.plan.arrearsCents, s.instalments[0].shortfallCents, s.payoffQuote.earlySettlementTotalCents], [p.arrearsCents, 1438333, p.payoffCents]);
      const st = (await call(user, `credit/facilities/${id}/statement`)).json.statement;
      assert.equal(st.plan.rows.length, 12);
      assert.equal(st.entries.filter((e: any) => e.detail.startsWith('Interest ')).length, 3);
    }
    const listed = (await call(co, 'credit/facilities')).json.facilities.find((f: any) => f.id === id);
    assert.equal(listed.instalment.nextDueCents, 1438333);

    // A default needs arrears and a reason, shows in arrears, and clears itself once they are paid.
    assert.equal((await call(checker, `credit/facilities/${id}/default`, {})).status, 400);
    assert.equal((await call(checker, `credit/facilities/${id}/default`, { reason: 'Three missed' })).status, 200);
    assert.equal((await call(checker, `credit/facilities/${id}/default`, { reason: 'Again' })).status, 409);
    const late = (await call(admin, 'finance/collections')).json;
    assert.ok(JSON.stringify(late).includes('"in_default":true'));
    const caught = await pay(id, p.arrearsCents);
    assert.ok(caught.status < 300, caught.json.error);
    p = plan(id);
    assert.deepEqual([p.arrearsCents, p.inDefault, p.rows.slice(0, 4).map((r) => r.status)], [0, false, ['PAID', 'PAID', 'PAID', 'UPCOMING']]);
    assert.equal((await call(checker, `credit/facilities/${id}/default`, { reason: 'None due' })).status, 409);
    assert.equal(db.prepare('SELECT next_due_date d FROM facilities WHERE id=?').get(id)!.d, p.rows[3].dueDate);

    // Restructuring carries unpaid interest into the new instalments.
    const carried = p.interestToDateCents, principal = p.outstandingPrincipalCents;
    const moved = await call(checker, `credit/facilities/${id}/restructure`, { newMaturityDate: dueMonth(today, 6), newInterestRateBps: 200, reason: 'Longer term' });
    assert.ok(moved.status < 300, moved.json.error);
    p = plan(id);
    assert.deepEqual([p.rows.length, p.principalCents, p.rows[0].interestCents, p.rows[1].interestCents], [6, principal, carried + Math.round(principal * 0.02), Math.round(principal * 0.02)]);

    // Paying more than the payoff is refused; the payoff closes the loan.
    assert.equal((await pay(id, p.payoffCents + 100)).status, 400);
    const last = await pay(id, p.payoffCents);
    assert.ok(last.status < 300, last.json.error);
    assert.deepEqual({ ...db.prepare('SELECT status s,outstanding_principal_cents o FROM facilities WHERE id=?').get(id) }, { s: 'SETTLED', o: 0 });
    assert.equal(plan(id).remainingCents, 0);
    const closed = (await call(co, `credit/facilities/${id}/statement`)).json.statement;
    const net = closed.entries.reduce((t: number, e: any) => t + (e.debit ?? e.debitCents ?? 0) - (e.credit ?? e.creditCents ?? 0), 0);
    assert.equal(net, 0, JSON.stringify(closed.entries));

    // A rate can be agreed at approval. The borrower may report the payoff but no more.
    const second = await lend(275);
    assert.equal(second.fac.interest_rate_bps, 275);
    const q = plan(second.fac.id);
    const report = (cents: number) => call(co, 'sme/repayments/manual', { facilityId: second.fac.id, channel: 'BANK_TRANSFER', externalRef: 'SME-' + ++n, amountKes: cents / 100, valueDate: today });
    assert.equal((await report(q.payoffCents + 100)).status >= 400, true);
    const ok = await report(q.payoffCents);
    assert.ok(ok.status < 300, ok.json.error);
    balanced();
  } finally {
    await new Promise((ok) => server.close(ok));
  }
});
