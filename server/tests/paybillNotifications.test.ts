import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { dueMonth } from '../src/domain/borrowerProducts.js';
import { loanPlan } from '../src/domain/instalments.js';
import { addCalendarDaysISO, todayNairobiISO } from '../src/domain/money.js';
import { ingestC2bTransaction } from '../src/domain/mpesaDaraja.js';

test('A Paybill payment with the SME loan account is credited without approval, and every notification leaves a trace', async () => {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  db.exec(`UPDATE users SET portal='CLIENT',role='CLIENT_ADMIN',role_id='rol_client_admin' WHERE id='usr_sme1_app';
    UPDATE smes SET kyb_status='VERIFIED',status='ACTIVE',working_capital_enabled=1 WHERE id='sme_1'; UPDATE accounting_periods SET status='OPEN'`);
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const old = { ...process.env }, secret = 'local-test-'.repeat(4);
  const live = async <T>(run: () => T | Promise<T>) => {
    Object.assign(process.env, { DARAJA_C2B_USE_B2C_OAUTH: 'true', DARAJA_B2C_ENV: 'production', DARAJA_SHORTCODE: '4201785', DARAJA_B2C_SHORTCODE: '4201785',
      DARAJA_B2C_CONSUMER_KEY: 'test', DARAJA_B2C_CONSUMER_SECRET: 'test', DARAJA_C2B_WEBHOOK_SECRET: secret, NODE_ENV: 'production' });
    try { return await run(); } finally { process.env = { ...old }; }
  };
  const notify = (body: object, token = secret, kind = 'confirmation') => live(async () => (await fetch(`${base}/paybill/c2b/${kind}?token=${token}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ BusinessShortCode: '4201785', MSISDN: 'masked', ...body }) })).status);
  const seen = async (user = 'usr_finance_1') => {
    const r = await fetch(base + '/mpesa/c2b/notifications', { headers: { Authorization: 'Bearer ' + createSessionForUser(user) } });
    return { status: r.status, body: await r.json() as any };
  };
  const post = async (user: string, path: string, body: object) => (await fetch(base + path, { method: 'POST', body: JSON.stringify(body),
    headers: { Authorization: 'Bearer ' + createSessionForUser(user), 'content-type': 'application/json' } })).json() as any;
  const paid = (code: string) => db.prepare('SELECT c.allocation_status status, r.clearing_status cleared, r.facility_id facility FROM mpesa_c2b_transactions c LEFT JOIN payment_receipts r ON r.id=c.receipt_id WHERE c.trans_id=?').get(code) as any;
  try {
    // A 12-month SME loan of KES 220,000 that is two instalments behind.
    const { application } = await post('usr_sme1_app', '/credit/applications', { productFamily: 'WORKING_CAPITAL', structure: 'TERM', requestedAmountKes: 220000, tenorMonths: 12, purpose: 'Stock' });
    const { facility } = await post('usr_credit_1', `/credit/applications/${application.id}/decide`, { decision: 'APPROVE', rationale: 'Verified', disburseImmediately: true,
      loanDate: addCalendarDaysISO(dueMonth(todayNairobiISO(), -2), -5), interestRateBps: 275 });
    const loan = () => loanPlan(db, facility.id)!;
    assert.equal(loan().arrearsCents, 2 * 2438400);
    const account = String(db.prepare('SELECT account_no n FROM facility_payment_accounts WHERE facility_id=?').get(facility.id)!.n);
    assert.equal((await seen()).body.last, null);

    // A stranger without the code changes nothing, and nothing they sent is kept.
    assert.equal(await notify({ TransID: 'FAKE000001', TransAmount: 500, BillRefNumber: account }, 'wrong'), 403);
    assert.equal(paid('FAKE000001'), undefined);
    let state = (await seen()).body;
    assert.equal(state.last, null);
    assert.ok(state.lastRefused);
    assert.equal(db.prepare("SELECT count(*) n FROM mpesa_notifications WHERE trans_id IS NOT NULL OR account_ref IS NOT NULL").get()!.n, 0);

    // The account number is recognised however the payer spaces it.
    for (const [code, ref] of [['REAL000001', account], ['REAL000002', account.slice(0, 4) + ' ' + account.slice(4)], ['REAL000003', ` ${account.slice(0, 4)}-${account.slice(4)} `]]) {
      assert.equal(await notify({ TransID: code, TransAmount: 8128, BillRefNumber: ref }), 200);
      assert.deepEqual({ ...paid(code) }, { status: 'ALLOCATED', cleared: 'CLEARED', facility: facility.id }, ref);
    }
    assert.deepEqual([loan().rows[0].status, loan().rows[0].paidCents, loan().arrearsCents], ['PAID', 2438400, 2438400], 'the first instalment is cleared');
    assert.equal(db.prepare('SELECT count(*) n FROM manual_repayments').get()!.n, 0, 'no approval request');

    // Safaricom repeating a notification never credits twice.
    const after = loan().payoffCents;
    assert.equal(await notify({ TransID: 'REAL000003', TransAmount: 8128, BillRefNumber: ` ${account.slice(0, 4)}-${account.slice(4)} ` }), 200);
    assert.equal(loan().payoffCents, after);

    // A code confirmed by a code check is credited too when Safaricom gives the account, and only then.
    await live(() => ingestC2bTransaction(db, { transId: 'CHECK00001', amountKes: 500, billRefNumber: account, msisdn: 'masked', sourceChannel: 'TX_STATUS_VERIFY' }));
    assert.equal(paid('CHECK00001').status, 'ALLOCATED');
    await live(() => ingestC2bTransaction(db, { transId: 'CHECK00002', amountKes: 500, billRefNumber: 'UNSPECIFIED', msisdn: 'masked', sourceChannel: 'TX_STATUS_VERIFY' }));
    assert.equal(paid('CHECK00002').status, 'SUSPENSE');

    // The notification arrives after that check: the account number credits the loan, once.
    const left = loan().payoffCents;
    for (let i = 0; i < 2; i++) assert.equal(await notify({ TransID: 'CHECK00002', TransAmount: 500, BillRefNumber: account }), 200);
    assert.deepEqual({ ...paid('CHECK00002') }, { status: 'ALLOCATED', cleared: 'CLEARED', facility: facility.id });
    assert.equal(loan().payoffCents, left - 50000);
    // Checking the code of a payment that is already credited is not an error, but a different amount or account is.
    const check = (ref: string, kes = 500) => live(() => ingestC2bTransaction(db, { transId: 'CHECK00002', amountKes: kes, billRefNumber: ref, msisdn: 'masked', sourceChannel: 'TX_STATUS_VERIFY' }));
    assert.equal((await check('UNSPECIFIED')).alreadyRecorded, true);
    await assert.rejects(check('UNSPECIFIED', 501), /Conflicting/);
    await assert.rejects(check(account + '1'), /Conflicting/);
    // Staff already asked for approval of a match: the notification does not credit it a second way.
    await live(() => ingestC2bTransaction(db, { transId: 'CHECK00003', amountKes: 500, billRefNumber: 'UNSPECIFIED', msisdn: 'masked', sourceChannel: 'TX_STATUS_VERIFY' }));
    const held = await post('usr_finance_1', `/mpesa/c2b/${db.prepare("SELECT id FROM mpesa_c2b_transactions WHERE trans_id='CHECK00003'").get()!.id}/allocate`, { facilityId: facility.id });
    assert.ok(held.id, held.error);
    assert.equal(await notify({ TransID: 'CHECK00003', TransAmount: 500, BillRefNumber: account }), 200);
    assert.equal(paid('CHECK00003').status, 'SUSPENSE');
    assert.equal((await post('usr_admin_1', `/finance/repayments/${held.id}`, { decision: 'APPROVE', note: 'Seen' })).error, undefined);
    assert.equal(paid('CHECK00003').status, 'ALLOCATED');
    assert.equal(loan().payoffCents, left - 100000);

    // One digit wrong waits for staff. It is never guessed.
    assert.equal(await notify({ TransID: 'WRONG00001', TransAmount: 500, BillRefNumber: account + '1' }), 200);
    assert.equal(paid('WRONG00001').status, 'SUSPENSE');
    assert.equal(await notify({ TransID: 'BAD0000001', TransAmount: -5, BillRefNumber: account }), 400);
    assert.equal(await notify({ TransAmount: 500, BillRefNumber: account }, secret, 'validation'), 200);

    state = (await seen()).body;
    assert.ok(state.last);
    assert.deepEqual(state.recent.map((r: any) => r.outcome), ['CHECKED', 'FAILED', 'WAITING', 'WAITING', 'CREDITED', 'CREDITED', 'CREDITED', 'CREDITED', 'CREDITED', 'CREDITED']);
    assert.equal(JSON.stringify(state).includes(secret), false);
    assert.equal((await seen('usr_client_1')).status, 403);
  } finally {
    process.env = { ...old };
    await new Promise<void>((ok) => server.close(() => ok()));
  }
});
