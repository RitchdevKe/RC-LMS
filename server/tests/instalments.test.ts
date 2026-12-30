import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { monthlyDue } from '../src/domain/loanDates.js';
import { dueMonth } from '../src/domain/borrowerProducts.js';
import { agreedInstalments, loanPlan } from '../src/domain/instalments.js';
import { ingestC2bTransaction } from '../src/domain/mpesaDaraja.js';
import { addCalendarDaysISO, todayNairobiISO } from '../src/domain/money.js';

test('Agreed instalments: fixed monthly interest, exact totals, part months by the day', () => {
  const rows = agreedInstalments({ start: '2026-10-13', end: '2027-10-13', principal: 22000000, rateBps: 275, months: true });
  assert.equal(rows.length, 12);
  assert.ok(rows.every((r) => r.interestCents === 605000));
  assert.deepEqual([rows[0].dueDate, rows[0].totalDueCents, rows[0].closingBalanceCents, rows[11].dueDate, rows[11].closingBalanceCents], ['2026-11-13', 2438400, 20166600, '2027-10-13', 0]);
  // Rounded up to a whole shilling. The extra comes off the last instalment, so the total does not change.
  assert.ok(rows.slice(0, 11).every((r) => r.totalDueCents === 2438400));
  assert.equal(rows[11].totalDueCents, 2437600);
  for (const [principal, rateBps, end] of [[10000100, 275, '2027-04-13'], [12345600, 333, '2027-08-13'], [100000, 0, '2027-05-13'], [77777700, 1000, '2026-12-13'], [1000, 300, '2028-10-13']] as Array<[number, number, string]>) {
    const list = agreedInstalments({ start: '2026-10-13', end, principal, rateBps, months: true }), total = list.reduce((n, r) => n + r.totalDueCents, 0);
    assert.ok(list.slice(0, -1).every((r) => r.principalCents >= 0 && (r.totalDueCents % 100 === 0 || r.openingBalanceCents === r.principalCents || !r.principalCents)), JSON.stringify(list));
    assert.equal(list.reduce((n, r) => n + r.principalCents, 0), principal);
    const agreed = principal + list.length * Math.round((principal * rateBps) / 10000);
    assert.ok(total <= agreed && agreed - total < 100, principal + ': ' + total + ' of ' + agreed);
  }
  assert.equal(rows.reduce((n, r) => n + r.totalDueCents, 0), 29260000);
  // An agreed repayment day: the first is the one nearest to a month in, short months use their last day, the count stays the same.
  const due = (day: number, start = '2026-10-13') => Array.from({ length: 5 }, (_, i) => monthlyDue(start, i + 1, day));
  assert.deepEqual(due(5), ['2026-11-05', '2026-12-05', '2027-01-05', '2027-02-05', '2027-03-05']);
  assert.deepEqual(due(31), ['2026-10-31', '2026-11-30', '2026-12-31', '2027-01-31', '2027-02-28']);
  assert.equal(monthlyDue('2026-10-25', 1, 5), '2026-12-05');
  assert.equal(monthlyDue('2027-01-31', 1, 1), '2027-03-01');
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
    assert.deepEqual([p.monthlyInstalmentCents, p.arrearsCents, p.nextDueCents, p.daysLate > 60], [2438400, 3 * 2438400, 2438400, true]);
    assert.equal(p.ageing.d1to30 + p.ageing.d31to60 + p.ageing.d61to89 + p.ageing.over90, p.arrearsCents);

    // An underpayment covers interest first, stays on its instalment and is written on the receipt.
    const first = dueMonth(start, 1);
    const under = await pay(id, 1000000, first);
    assert.ok(under.status < 300, under.json.error);
    assert.deepEqual((under as any).summary.instalment, { expected: 2438400, interest: 605000, principal: 395000 });
    const receipt = db.prepare("SELECT * FROM payment_receipts WHERE facility_id=? ORDER BY rowid DESC").get(id)!;
    assert.match(String(receipt.proof_notes), /Underpayment: KES 14384\.00 short of KES 24384\.00 due/);
    assert.deepEqual({ ...db.prepare('SELECT principal_cents p,charges_cents c FROM loan_payment_splits WHERE receipt_id=?').get(receipt.id) }, { p: 395000, c: 605000 });
    p = plan(id);
    assert.deepEqual([p.rows[0].status, p.rows[0].paidCents, p.rows[0].shortfallCents, p.outstandingPrincipalCents], ['OVERDUE', 1000000, 1438400, 21605000]);
    assert.equal((await call(checker, `credit/facilities/${id}/rate`, { interestRateBps: 300, reason: 'Late' })).status, 409);

    // Both portals and the statement show the same figures.
    for (const user of [co, admin]) {
      const s = (await call(user, `credit/facilities/${id}/schedule`)).json;
      assert.deepEqual([s.plan.arrearsCents, s.instalments[0].shortfallCents, s.payoffQuote.earlySettlementTotalCents], [p.arrearsCents, 1438400, p.payoffCents]);
      const st = (await call(user, `credit/facilities/${id}/statement`)).json.statement;
      assert.equal(st.plan.rows.length, 12);
      assert.equal(st.entries.filter((e: any) => e.detail.startsWith('Interest ')).length, 3);
    }
    const listed = (await call(co, 'credit/facilities')).json.facilities.find((f: any) => f.id === id);
    assert.equal(listed.instalment.nextDueCents, 1438400);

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
    
    // Repayment day: asked for on the application, changed before approval, then moved on the running loan.
    const bad = await call(co, 'credit/applications', { productFamily: 'WORKING_CAPITAL', structure: 'TERM', requestedAmountKes: 220000, tenorMonths: 12, purpose: 'Day', repaymentDay: 32 });
    assert.equal(bad.status, 400);
    const app = (await call(co, 'credit/applications', { productFamily: 'WORKING_CAPITAL', structure: 'TERM', requestedAmountKes: 220000, tenorMonths: 12, purpose: 'Day', repaymentDay: 10 })).json.application;
    assert.equal(app.repayment_day, 10);
    assert.equal((await call('usr_client_1', `credit/applications/${app.id}/repayment-day`, { repaymentDay: 5 })).status, 404);
    assert.equal((await call(co, `credit/applications/${app.id}/repayment-day`, { repaymentDay: 5 })).status, 200);
    const third = (await call(checker, `credit/applications/${app.id}/decide`, { decision: 'APPROVE', rationale: 'Verified', disburseImmediately: true, loanDate: start, interestRateBps: 275 })).json.facility;
    let d = plan(third.id);
    assert.deepEqual([d.rows.length, d.repaymentDay, d.rows.every((r) => r.dueDate.endsWith('-05') && r.interestCents === 605000), third.maturity_date, third.next_due_date], [12, 5, true, d.rows[11].dueDate, d.rows[0].dueDate]);
    assert.equal((await call(co, `credit/applications/${app.id}/repayment-day`, { repaymentDay: 6 })).status, 409);
    const move = (user: string, body: object) => call(user, `credit/facilities/${third.id}/repayment-day`, body);
    assert.equal((await move(co, { repaymentDay: 20, reason: 'Payday' })).status, 403);
    assert.equal((await move(checker, { repaymentDay: 20 })).status, 400);
    const before = d.rows, was = before.filter((r) => r.dueDate <= today).length;
    assert.equal((await move(checker, { repaymentDay: 20, reason: 'Payday' })).status, 200);
    d = plan(third.id);
    assert.deepEqual(d.rows.map((r) => r.totalDueCents), before.map((r) => r.totalDueCents));
    assert.deepEqual(d.rows.slice(0, was).map((r) => r.dueDate), before.slice(0, was).map((r) => r.dueDate));
    assert.ok(d.rows.slice(was).every((r) => r.dueDate.endsWith('-20') && r.dueDate > today));
    assert.equal(db.prepare('SELECT maturity_date m FROM facilities WHERE id=?').get(third.id)!.m, d.rows[11].dueDate);
    assert.equal((await move(checker, { repaymentDay: 28, all: true, reason: 'Typed wrong' })).status, 200);
    assert.ok(plan(third.id).rows.every((r) => r.dueDate.endsWith('-28')));

    // An overpayment is carried forward: the next instalment asks only for the rest.
    d = plan(third.id);
    const over = await pay(third.id, d.expectedNowCents + 1000000);
    assert.ok(over.status < 300, over.json.error);
    const ahead = plan(third.id);
    assert.deepEqual([ahead.arrearsCents, ahead.advanceCents, ahead.nextDueCents], [0, 1000000, 1438400]);
    assert.match(String(db.prepare('SELECT proof_notes n FROM payment_receipts WHERE facility_id=? ORDER BY rowid DESC').get(third.id)!.n), /Overpayment: KES 10000\.00 carried forward/);
    assert.equal((await move(checker, { repaymentDay: 1, all: true, reason: 'No' })).status, 409);
    // With two approvers, the second must agree to the same rate and dates as the first.
    db.prepare("INSERT OR REPLACE INTO approval_controls(action_key,approvers,allow_initiator,changed_by,changed_by_name,changed_at) VALUES(?,2,0,'usr_admin_1','Admin','2026-01-01')").run('CREDIT_DECISION');
    const two = (await call(co, 'credit/applications', { productFamily: 'WORKING_CAPITAL', structure: 'TERM', requestedAmountKes: 90000, tenorMonths: 6, purpose: 'Two approvers' })).json.application;
    const sign = (user: string, over: object) => call(user, `credit/applications/${two.id}/decide`, { decision: 'APPROVE', rationale: 'Verified', disburseImmediately: true, interestRateBps: 275, repaymentDay: 5, ...over });
    assert.equal((await sign(checker, {})).status, 202);
    const differs = await sign(admin, { interestRateBps: 100 });
    assert.equal(differs.status, 409);
    assert.match(differs.json.error, /loan interest 2\.75%, repayment date 5/);
    assert.equal((await sign(admin, {})).json.facility.interest_rate_bps, 275);

    // Loan interest and fees set in Settings reach open loans without payments, and terms agreed on an application reach Settings.
    db.prepare("INSERT OR REPLACE INTO approval_controls(action_key,approvers,allow_initiator,changed_by,changed_by_name,changed_at) VALUES(?,1,0,'usr_admin_1','Admin','2026-01-01')").run('CREDIT_DECISION');
    const facility = (id: string) => db.prepare('SELECT interest_rate_bps r, fee_bps f, access_fee_bps a FROM facilities WHERE id=?').get(id)!;
    const setting = (rule: string) => db.prepare("SELECT override_value v FROM rate_overrides WHERE entity_id='sme_1' AND rule_key=?").get(rule)?.v;
    const apply = (user: string, over: object) => call(user, 'credit/applications', { productFamily: 'WORKING_CAPITAL', structure: 'TERM', borrowerType: 'SME', borrowerId: 'sme_1', requestedAmountKes: 70000, tenorMonths: 6, purpose: 'Terms ' + JSON.stringify(over), ...over });
    assert.equal((await apply(co, { interestRateBps: 100 })).status, 403);
    assert.equal((await apply(admin, { feeBps: 10001 })).status, 400);
    const fresh = await apply(admin, { interestRateBps: 225, feeBps: 150 });
    assert.equal(fresh.status, 201, fresh.json.error);
    assert.equal(setting('CUSTOM_PROCESSING_FEE_PCT'), undefined);
    const paidRate = facility(third.id).r;
    const four = (await call(checker, `credit/applications/${fresh.json.application.id}/decide`, { decision: 'APPROVE', rationale: 'Verified', disburseImmediately: true })).json.facility;
    assert.deepEqual([four.interest_rate_bps, four.fee_bps], [225, 150]);
    assert.deepEqual([setting('CUSTOM_MONTHLY_RATE_PCT'), setting('CUSTOM_PROCESSING_FEE_PCT'), setting('CUSTOM_ACCESS_FEE_PCT')], ['2.25', '1.5', undefined]);
    const put = async (updates: object[]) => { const r = await fetch(base + 'operations/settings/rates-rules', { method: 'PUT', headers: { Authorization: 'Bearer ' + (token[admin] ??= createSessionForUser(admin)), 'Content-Type': 'application/json' }, body: JSON.stringify({ updates }) }); return { status: r.status, json: await r.json() as any }; };
    db.prepare("INSERT OR REPLACE INTO approval_controls(action_key,approvers,allow_initiator,changed_by,changed_by_name,changed_at) VALUES(?,1,1,'usr_admin_1','Admin','2026-01-01')").run('RATES_RULES_CHANGE');
    assert.equal((await put([{ key: 'COMPANY_LOAN_RATE:sme_1', value: '101' }])).status, 400);
    const changed = await put([{ key: 'COMPANY_LOAN_RATE:sme_1', value: '2.75' }]);
    assert.equal(changed.status, 200, changed.json.error);
    assert.ok(changed.json.repriced.includes(four.facility_no));
    assert.equal(facility(four.id).r, 275);
    assert.equal(plan(four.id).monthlyInterestCents, 192500);
    assert.equal(facility(third.id).r, paidRate, 'a loan with a payment keeps its rate');
    const next = (await apply(co, {})).json.application;
    assert.equal((await call(checker, `credit/applications/${next.id}/decide`, { decision: 'APPROVE', rationale: 'Verified', disburseImmediately: true })).json.facility.interest_rate_bps, 275);
    balanced();
  } finally {
    await new Promise((ok) => server.close(ok));
  }
});

test('An SME pays an instalment by M-Pesa prompt: recorded only on success, whole shillings, once', async () => {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  const old = process.env.RITCH_ALLOW_SIMULATED_FACILITY_STK;
  process.env.RITCH_ALLOW_SIMULATED_FACILITY_STK = '1';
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
    const co = 'usr_sme1_app', start = addCalendarDaysISO(dueMonth(todayNairobiISO(), -3), -5);
    const app = (await call(co, 'credit/applications', { productFamily: 'WORKING_CAPITAL', structure: 'TERM', requestedAmountKes: 220000, tenorMonths: 12, purpose: 'Stock' })).json.application;
    const fac = (await call('usr_credit_1', `credit/applications/${app.id}/decide`, { decision: 'APPROVE', rationale: 'Verified', disburseImmediately: true, loanDate: start, interestRateBps: 275 })).json.facility;
    const schedule = async () => (await call(co, `credit/facilities/${fac.id}/schedule`)).json;
    const prompt = (amountKes: number) => call(co, 'mpesa/stk/initiate', { paymentPurpose: 'FACILITY_REPAYMENT', facilityId: fac.id, amountKes, phone: '0712345678' });
    const result = (id: string, outcome: string, mpesaReceiptNo?: string) => call(co, `mpesa/stk/${id}/simulate-callback`, { outcome, mpesaReceiptNo });
    const receipts = () => Number(db.prepare('SELECT COUNT(*) n FROM payment_receipts WHERE facility_id=?').get(fac.id)!.n);

    // The company sees the same instalments as Main.
    const mine = await schedule(), main = (await call('usr_admin_1', `credit/facilities/${fac.id}/schedule`)).json;
    assert.equal(mine.instalments.length, 12);
    assert.deepEqual(mine.instalments, main.instalments);
    assert.equal(mine.plan.monthlyInstalmentCents, 2438400);

    const cents = await prompt(24383.33);
    assert.equal(cents.status, 400);
    assert.match(cents.json.error, /whole shillings/);

    // Nothing is recorded while waiting, or when the prompt is cancelled.
    const cancelled = (await prompt(24384)).json.stkRequest;
    assert.equal(receipts(), 0);
    assert.equal((await result(cancelled.id, 'CANCEL')).json.stkRequest.status, 'CANCELLED');
    assert.equal(receipts(), 0);
    assert.equal((await schedule()).plan.totalPaidCents, 0);

    // Success records it at once, and exactly covers the instalment.
    const paid = (await prompt(24384)).json.stkRequest;
    assert.equal((await result(paid.id, 'ACCEPT', 'SLK9PAY001')).json.stkRequest.status, 'COMPLETED');
    const after = await schedule();
    assert.equal(receipts(), 1);
    assert.deepEqual([after.plan.totalPaidCents, after.instalments[0].status, after.instalments[1].paidCents], [2438400, 'PAID', 0]);
    assert.equal((await result(paid.id, 'ACCEPT', 'SLK9PAY001')).json.alreadyProcessed, true);
    assert.equal(receipts(), 1);

    // The Paybill message for the same payment can arrive first. The prompt then links to it.
    const account = String(db.prepare('SELECT account_no FROM facility_payment_accounts WHERE facility_id=?').get(fac.id)!.account_no);
    const race = (await prompt(1000)).json.stkRequest;
    ingestC2bTransaction(db, { transId: 'SLK9PAY002', amountKes: 1000, billRefNumber: account, msisdn: '254712345678', sourceChannel: 'SANDBOX_SIMULATED' });
    assert.equal(receipts(), 2);
    assert.equal((await result(race.id, 'ACCEPT', 'SLK9PAY002')).json.stkRequest.status, 'COMPLETED');
    assert.equal(receipts(), 2);
    assert.equal((await schedule()).plan.totalPaidCents, 2538400);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM (SELECT journal_id FROM journal_lines GROUP BY journal_id HAVING SUM(debit_cents)<>SUM(credit_cents))').get()!.n, 0);
  } finally {
    if (old === undefined) delete process.env.RITCH_ALLOW_SIMULATED_FACILITY_STK; else process.env.RITCH_ALLOW_SIMULATED_FACILITY_STK = old;
    server.close();
  }
});
