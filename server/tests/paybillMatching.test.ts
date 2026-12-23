import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { ingestC2bTransaction } from '../src/domain/mpesaDaraja.js';

test('Paybill payments are checked with Safaricom, matched to loans or advances, and approved by a second person', async (t) => {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  db.exec(`INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,role_id,status,created_at)
    SELECT 'checker','checker@example.test','+254711111116','Other Tester',password_hash,portal,role,role_id,status,created_at FROM users WHERE id='usr_admin_1'`);
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/';
  const maker = createSessionForUser('usr_admin_1'), checker = createSessionForUser('checker');
  const realFetch = globalThis.fetch, env = { ...process.env };
  const api = async (method: string, path: string, body: object | undefined, status: number, token = maker) => {
    const r = await realFetch(base + path, { method, headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await r.text();
    assert.equal(r.status, status, path + ' ' + text.slice(0, 250));
    return JSON.parse(text);
  };
  const receive = (transId: string, amountKes: number) =>
    ingestC2bTransaction(db, { transId, amountKes, msisdn: 'a1b2c3masked', billRefNumber: 'VERA', payerName: 'NANCY', transTime: '20261012091508', sourceChannel: 'SANDBOX_SIMULATED' }).transaction;
  const balance = (account: string) => Number(db.prepare('SELECT COALESCE(sum(credit_cents-debit_cents),0) n FROM journal_lines WHERE account_code=?').get(account)!.n);
  const approve = (id: string, status = 200) => api('POST', 'finance/repayments/' + id, { decision: 'APPROVE', note: 'Payer confirmed by phone' }, status, checker);
  const tasks = async (token: string) => ((await api('GET', 'auth/notifications', undefined, 200, token)).notifications as any[]).filter((n) => n.id === 'task:repayments');
  try {
    // 1. A salary advance: matched in full from suspense, only after someone else approves.
    const suspense = balance('2200'), cash = balance('1020');
    const first = receive('QAPAYBILL1', 3000);
    assert.equal(balance('2200') - suspense, 300000);
    let list = (await api('GET', 'mpesa/c2b/unmatched', undefined, 200)).payments;
    const row = list.find((p: any) => p.id === first.id);
    assert.deepEqual([row.receipt, row.accountRef, row.sender, row.phone, row.amountCents, row.paidAt, row.awaitingApproval],
      ['QAPAYBILL1', 'VERA', 'NANCY', null, 300000, '2026-10-12T09:15:08+03:00', false]);
    const { targets } = await api('GET', 'mpesa/c2b/match-targets', undefined, 200);
    const target = targets.find((x: any) => x.key === 'sme_1');
    assert.equal(target.owesCents, 1000000);
    const part = (amountCents: number, balanceCents = target.owesCents) => ({ smeId: target.smeId, allocations: [{ advanceId: 'sa_seed_1', amountCents, balanceCents }] });
    await api('POST', `mpesa/c2b/${first.id}/allocate`, part(200000), 409);
    await api('POST', `mpesa/c2b/${first.id}/allocate`, { ...part(300000), smeId: 'sme_2' }, 409);
    const asked = await api('POST', `mpesa/c2b/${first.id}/allocate`, part(300000), 202);
    await api('POST', `mpesa/c2b/${first.id}/allocate`, part(300000), 409);
    list = (await api('GET', 'mpesa/c2b/unmatched', undefined, 200)).payments;
    assert.equal(list.find((p: any) => p.id === first.id).awaitingApproval, true);
    assert.equal(balance('2200') - suspense, 300000, 'nothing moves before approval');
    assert.equal((await tasks(maker)).length, 0, 'the submitter is not asked to approve');
    assert.equal((await tasks(checker))[0].link, 'payments:inbound');
    await approve(asked.id);
    assert.equal(balance('2200'), suspense);
    assert.equal(cash - balance('1020'), 300000, 'the cash is counted once');
    assert.equal(db.prepare('SELECT allocation_status s FROM mpesa_c2b_transactions WHERE id=?').get(first.id)!.s, 'ALLOCATED');
    assert.equal(db.prepare("SELECT match_status s FROM reconciliation_entries WHERE statement_ref='QAPAYBILL1'").get()!.s, 'MATCHED');
    assert.equal((await api('GET', 'mpesa/c2b/match-targets', undefined, 200)).targets.find((x: any) => x.key === 'sme_1').owesCents, 700000);
    const account = db.prepare("SELECT account_no FROM salary_payment_accounts WHERE advance_id='sa_seed_1'").get()!.account_no;
    const moved = (await api('GET', 'finance/payments', undefined, 200)).movements.filter((m: any) => m.reference === 'QAPAYBILL1');
    assert.deepEqual(moved.map((m: any) => [m.match, m.account, m.amount]), [['Matched', account, 300000]]);
    assert.equal((await tasks(checker)).length, 0);

    // One company receipt covering two employees. Prepared deductions change only on review.
    db.exec(`INSERT INTO salary_advances
      (id,advance_no,sme_id,employee_id,employee_name,snapshot_id,net_salary_snapshot_cents,one_third_limit_cents,
       requested_amount_cents,processing_fee_cents,net_payout_cents,channel,payout_destination,approval_reason,status,requested_at)
      SELECT 'sa_two','SA-TWO',sme_id,'emp_1','Test Two',snapshot_id,net_salary_snapshot_cents,one_third_limit_cents,
       2000,200,1800,channel,payout_destination,'test','DISBURSED','2026-12-16' FROM salary_advances WHERE id='sa_seed_1';
      INSERT INTO payroll_batches(id,batch_no,sme_id,facility_id,period_label,total_employees,total_net_salary_cents,total_sa_deduction_cents,total_payout_cents,prepared_by,created_at)
      VALUES('hold','HOLD','sme_1','fac_pf_1','2026-12',1,1000000,2000,998000,'usr_admin_1','2026-12-17');
      INSERT INTO payroll_lines(id,batch_id,employee_id,employee_name,national_id,payout_channel,payout_account,net_salary_cents,sa_deduction_cents,linked_advance_ids,net_payout_cents)
      VALUES('line','hold','emp_1','Test','test','MPESA','test',1000000,2000,'["sa_two"]',998000)`);
    const payment=ingestC2bTransaction(db,{transId:'TWOEMP0001',amountKes:7020,msisdn:'masked',billRefNumber:'UNSPECIFIED',sourceChannel:'TX_STATUS_VERIFY'}).transaction;
    const submit=()=>api('POST','mpesa/c2b/'+payment.id+'/allocate',{smeId:'sme_1',allocations:[
      {advanceId:'sa_seed_1',amountCents:700000,balanceCents:700000},
      {advanceId:'sa_two',amountCents:2000,balanceCents:2000}]},202);
    const draft=await submit();
    const {approvePayrollBatchBySme}=await import('../src/domain/payrollEngine.js');
    assert.throws(()=>approvePayrollBatchBySme(db,{smeId:'sme_1',batchId:'hold',approverUserId:'checker',version:1}),/pending|awaiting independent review/i);
    await api('POST','finance/repayments/'+draft.id,{decision:'APPROVE',note:'own request'},403);
    db.exec("UPDATE payroll_batches SET version=version+1 WHERE id='hold'");
    await approve(draft.id,409);
    assert.equal(db.prepare("SELECT sa_deduction_cents v FROM payroll_lines WHERE id='line'").get()!.v,2000);
    await api('POST','finance/repayments/'+draft.id,{decision:'REJECT',note:'changed version'},200,checker);
    const fresh=await submit();
    await approve(fresh.id);
    const revised=db.prepare("SELECT version,status,total_sa_deduction_cents,total_payout_cents FROM payroll_batches WHERE id='hold'").get()!;
    assert.deepEqual(Object.values(revised),[3,'PREPARED',0,1000000]);
    assert.equal(db.prepare("SELECT linked_advance_ids ids FROM payroll_lines WHERE id='line'").get()!.ids,'[]');
    const notices=db.prepare("SELECT message FROM paybill_notices WHERE payment_id=?").all(payment.id);
    assert.equal(notices.length,1);
    assert.match(String(notices[0].message),/7,020.00/);
    assert.doesNotMatch(String(notices[0].message),/Test Two|SA-TWO|8000000/);
    assert.equal(balance('2200'),suspense);
    // 2. A loan with no open invoice used to fail here.
    db.exec("UPDATE invoices SET status='VOID' WHERE facility_id='fac_pf_1' AND status<>'PAID'");
    const second = receive('QAPAYBILL2', 1000);
    const owed = () => Number(db.prepare("SELECT outstanding_principal_cents n FROM facilities WHERE id='fac_pf_1'").get()!.n);
    const before = owed();
    const loan = await api('POST', `mpesa/c2b/${second.id}/allocate`, { facilityId: 'fac_pf_1' }, 202);
    await approve(loan.id);
    assert.equal(before - owed(), 100000);
    assert.equal(balance('2200'), suspense);

    // 3. Checking a code: our own records first, then Safaricom.
    const check = (receiptCode: string, status = 200) => api('POST', 'mpesa/tx-status/query', { receiptCode }, status);
    const third = receive('QAPAYBILL3', 500);
    assert.equal((await check('qapaybill3')).outcome, 'WAITING');
    assert.equal((await check('QAPAYBILL1')).outcome, 'MATCHED');
    assert.equal((await check('ABCDEFGH12')).outcome, 'NOT_FOUND');
    const secret = 'status-test-'.repeat(4);
    Object.assign(process.env, { DARAJA_STATUS_USE_B2C: 'true', DARAJA_B2C_ENV: 'production', DARAJA_SHORTCODE: '4201785', DARAJA_B2C_SHORTCODE: '4201785',
      DARAJA_B2C_CONSUMER_KEY: 'test', DARAJA_B2C_CONSUMER_SECRET: 'test', DARAJA_B2C_INITIATOR_NAME: 'test', DARAJA_B2C_SECURITY_CREDENTIAL: 'test',
      DARAJA_B2C_WEBHOOK_SECRET: secret, DARAJA_C2B_USE_B2C_OAUTH: 'true', DARAJA_C2B_WEBHOOK_SECRET: secret });
    let sent = 0, conversation = 0;
    t.mock.method(globalThis, 'fetch', async (url: string, init: any) => {
      if (String(url).includes('/oauth/')) return Response.json({ access_token: 'mock' });
      assert.equal(url, 'https://api.safaricom.co.ke/mpesa/transactionstatus/v1/query');
      const body = JSON.parse(init.body);
      assert.equal(body.PartyA, '4201785');
      assert.equal(new URL(body.ResultURL).searchParams.get('token'), secret);
      sent++;
      return Response.json({ ResponseCode: '0', ConversationID: 'AG_' + ++conversation });
    });
    const answer = (id: string, code: string, extra: object = {}, key = secret) => realFetch(base + 'mpesa/tx-status/result', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-daraja-secret': key },
      body: JSON.stringify({ Result: { ResultCode: 0, ConversationID: id, ResultParameters: { ResultParameter: Object.entries({ ReceiptNo: code, Amount: 750,
        TransactionStatus: 'Completed', CreditPartyName: '4201785 - MKASH', DebitPartyName: '254700000001 - PAUL RUTO', InitiatedTime: '20261012063433', ...extra }).map(([Key, Value]) => ({ Key, Value })) } } }) });
    const result = async (log: any) => api('GET', 'mpesa/tx-status/' + log.id, undefined, 200);
    const recorded = (code: string) => Number(db.prepare('SELECT count(*) n FROM mpesa_c2b_transactions WHERE trans_id=?').get(code)!.n);

    await check('SHORT', 400);
    const good = await check('UJCFKA2OIJ');
    assert.equal(good.outcome, 'ASKED');
    assert.equal((await check('UJCFKA2OIJ')).log.id, good.log.id, 'a second click does not ask twice');
    assert.equal(sent, 1);
    assert.equal((await result(good.log)).outcome, 'ASKED');
    assert.equal((await answer('AG_1', 'UJCFKA2OIJ', {}, 'wrong')).status, 403);
    assert.equal(recorded('UJCFKA2OIJ'), 0);
    await answer('AG_1', 'UJCFKA2OIJ');
    await answer('AG_1', 'UJCFKA2OIJ');
    assert.equal((await result(good.log)).outcome, 'WAITING');
    const found = (await api('GET', 'mpesa/c2b/unmatched', undefined, 200)).payments.find((p: any) => p.receipt === 'UJCFKA2OIJ');
    assert.deepEqual([found.sender, found.phone, found.amountCents], ['PAUL RUTO', '+254700000001', 75000]);

    // Money that is not ours, not finished, or never asked about is never recorded.
    const cases: Array<[string, object]> = [['UJCNOTOURS', { CreditPartyName: '555111 - SOMEONE ELSE' }], ['UJCNOPARTY', { CreditPartyName: '' }],
      ['UJCPENDING', { TransactionStatus: 'Pending' }], ['UJCMISMTCH', { ReceiptNo: 'UJCANOTHER' }]];
    for (const [code, extra] of cases) {
      const { log } = await check(code);
      await answer('AG_' + conversation, code, extra);
      const out = await result(log);
      assert.equal(out.outcome, 'NOT_FOUND', code);
      assert.ok(out.message, code);
      assert.equal(recorded(code) + recorded('UJCANOTHER'), 0, code);
    }
    await answer('AG_unknown', 'UJCUNASKED');
    assert.equal(recorded('UJCUNASKED'), 0);
    assert.equal(recorded('QAPAYBILL3'), 1);
    assert.ok(third.id);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM (SELECT journal_id FROM journal_lines GROUP BY journal_id HAVING sum(debit_cents)<>sum(credit_cents))').get()!.n, 0);
  } finally {
    process.env = env;
    server.close();
  }
});
