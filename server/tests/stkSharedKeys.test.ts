import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { dueMonth } from '../src/domain/borrowerProducts.js';
import { loanPlan } from '../src/domain/instalments.js';
import { addCalendarDaysISO, todayNairobiISO } from '../src/domain/money.js';
import { resolveExtendedDarajaConfig, resolveStkConfig } from '../src/domain/mpesaDaraja.js';

test('M-Pesa prompts reuse the payout keys once the passkey is saved, and each payment is credited once', async (t) => {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  db.exec(`UPDATE users SET portal='CLIENT',role='CLIENT_ADMIN',role_id='rol_client_admin' WHERE id='usr_sme1_app';
    UPDATE smes SET kyb_status='VERIFIED',status='ACTIVE',working_capital_enabled=1 WHERE id='sme_1'; UPDATE accounting_periods SET status='OPEN';
    DELETE FROM config_register WHERE key LIKE 'CONST_DARAJA%'`);
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const old = { ...process.env }, real = globalThis.fetch, secret = 'local-stk-'.repeat(4), c2b = 'local-c2b-'.repeat(4);
  const live = async <T>(run: () => T | Promise<T>, extra: Record<string, string> = {}) => {
    Object.assign(process.env, { DARAJA_STK_USE_B2C_OAUTH: 'true', DARAJA_STK_WEBHOOK_SECRET: secret, DARAJA_C2B_USE_B2C_OAUTH: 'true', DARAJA_C2B_WEBHOOK_SECRET: c2b,
      DARAJA_B2C_ENV: 'production', DARAJA_SHORTCODE: '4201785', DARAJA_B2C_SHORTCODE: '4201785', DARAJA_B2C_CONSUMER_KEY: 'payout-key', DARAJA_B2C_CONSUMER_SECRET: 'payout-secret', NODE_ENV: 'production', ...extra });
    try { return await run(); } finally { process.env = { ...old }; }
  };
  const call = async (path: string, body: object, headers: Record<string, string> = {}) => {
    const r = await real(base + path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
    return { status: r.status, body: await r.json() as any };
  };
  const as = (user: string) => ({ Authorization: 'Bearer ' + createSessionForUser(user) });
  const sent: any[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: any) => {
    if (String(url).startsWith(base)) return real(url, init);
    if (url.startsWith('https://api.safaricom.co.ke/oauth/')) {
      assert.equal(init.headers.Authorization, 'Basic ' + Buffer.from('payout-key:payout-secret').toString('base64'));
      return Response.json({ access_token: 'mock' });
    }
    assert.equal(url, 'https://api.safaricom.co.ke/mpesa/stkpush/v1/processrequest');
    sent.push(JSON.parse(init.body));
    return Response.json({ ResponseCode: '0', CheckoutRequestID: 'ws_CO_' + sent.length, MerchantRequestID: 'MR_' + sent.length });
  });
  try {
    const { application } = (await call('/credit/applications', { productFamily: 'WORKING_CAPITAL', structure: 'TERM', requestedAmountKes: 220000, tenorMonths: 12, purpose: 'Stock' }, as('usr_sme1_app'))).body;
    const { facility } = (await call(`/credit/applications/${application.id}/decide`, { decision: 'APPROVE', rationale: 'Verified', disburseImmediately: true,
      loanDate: addCalendarDaysISO(dueMonth(todayNairobiISO(), -2), -5), interestRateBps: 275 }, as('usr_credit_1'))).body;
    const paid = () => loanPlan(db, facility.id)!.totalPaidCents;
    const account = String(db.prepare('SELECT account_no n FROM facility_payment_accounts WHERE facility_id=?').get(facility.id)!.n);
    const push = (extra = {}) => live(() => call('/mpesa/stk/initiate', { facilityId: facility.id, phone: '0712345678', amountKes: 1000 }, as('usr_sme1_app')), extra);
    const callback = (n: number, code: string, token = secret, amount = 1000) => live(() => call('/mpesa/stk/callback?token=' + token, { Body: { stkCallback: { CheckoutRequestID: 'ws_CO_' + n, MerchantRequestID: 'MR_' + n, ResultCode: 0, ResultDesc: 'Paid',
      CallbackMetadata: { Item: [{ Name: 'Amount', Value: amount }, { Name: 'MpesaReceiptNumber', Value: code }, { Name: 'PhoneNumber', Value: 254712345678 }] } } } }));
    const notice = (code: string) => live(() => call('/paybill/c2b/confirmation?token=' + c2b, { TransID: code, TransAmount: 1000, BusinessShortCode: '4201785', MSISDN: 'masked', BillRefNumber: account }));

    // No passkey: nothing is sent.
    assert.equal((await push()).status, 503);
    // The passkey alone, saved the way Settings saves it, switches prompts on.
    db.prepare(`INSERT INTO config_register(${db.prepare('PRAGMA table_info(config_register)').all().map((c) => c.name).join()})
      SELECT ${db.prepare('PRAGMA table_info(config_register)').all().map((c) => c.name === 'key' ? "'CONST_DARAJA_PASSKEY'" : c.name === 'value' ? "'local-passkey'" : c.name === 'id' ? "'cfg_passkey'" : c.name).join()} FROM config_register LIMIT 1`).run();
    // Still refused with a weak code, another Paybill or sandbox payout keys.
    for (const bad of [{ DARAJA_STK_WEBHOOK_SECRET: 'short' }, { DARAJA_B2C_SHORTCODE: '600000' }, { DARAJA_B2C_ENV: 'sandbox' }, { DARAJA_STK_USE_B2C_OAUTH: 'false' }] as Array<Record<string, string>>) assert.equal((await push(bad)).status, 503, JSON.stringify(Object.keys(bad)));
    assert.equal(sent.length, 0);
    await live(() => {
      assert.equal(resolveStkConfig(db).isStkLiveConfigured, true);
      const other = resolveExtendedDarajaConfig(db);
      assert.deepEqual([other.isOauthReady, other.consumerKey, other.isPullLiveConfigured], [false, '', false], 'the keys are lent to prompts only');
    });

    const first = await push();
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.stkRequest.daraja_mode, 'LIVE_DARAJA');
    assert.deepEqual([sent[0].BusinessShortCode, sent[0].PartyB, sent[0].Amount, sent[0].AccountReference], ['4201785', '4201785', 1000, account]);
    assert.equal(Buffer.from(sent[0].Password, 'base64').toString(), '4201785local-passkey' + sent[0].Timestamp);
    assert.equal(sent[0].CallBackURL, 'https://app.mkash.co.ke/api/mpesa/stk/callback?token=' + secret);

    assert.equal((await callback(1, 'STKTEST001', 'wrong')).status, 403);
    assert.equal((await callback(1, 'STKTEST001', secret, 999)).status, 400);
    assert.equal(paid(), 0);
    // Safaricom reports the same payment twice: as the prompt's result and as a Paybill payment. Either may come first.
    assert.equal((await callback(1, 'STKTEST001')).status, 200);
    assert.equal(paid(), 100000);
    const late = await notice('STKTEST001');
    assert.equal(paid(), 100000);
    assert.equal(late.status, 200, JSON.stringify(late.body));
    assert.equal(db.prepare("SELECT outcome FROM mpesa_notifications WHERE trans_id='STKTEST001'").get()!.outcome, 'CREDITED');
    assert.equal((await push()).status, 201);
    assert.equal((await notice('STKTEST002')).status, 200);
    assert.equal((await callback(2, 'STKTEST002')).status, 200);
    assert.equal(paid(), 200000);
    assert.equal(db.prepare("SELECT count(*) n FROM payment_receipts WHERE external_ref LIKE 'STKTEST%'").get()!.n, 2);
    assert.equal(db.prepare("SELECT count(*) n FROM mpesa_stk_requests WHERE status='COMPLETED'").get()!.n, 2);
    assert.equal(db.prepare("SELECT count(*) n FROM mpesa_c2b_transactions WHERE trans_id LIKE 'STKTEST%' AND allocation_status='SUSPENSE'").get()!.n, 0, 'nothing is left for staff to match');
  } finally { process.env = { ...old }; server.close(); }
});
