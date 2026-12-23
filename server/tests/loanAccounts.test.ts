import test from 'node:test';
import assert from 'node:assert/strict';
import {resetDbForTests} from '../src/db/index.js';
import {seedDatabase} from '../src/db/seed.js';
import {createApp} from '../src/app.js';
import {createSessionForUser} from '../src/middleware/auth.js';
import {todayNairobiISO} from '../src/domain/money.js';
import {monthAfter,installLoanAccounts} from '../src/domain/loanAccounts.js';

test('Numeric loan accounts, oldest invoice first, deferred customer credit and single posting across Daraja retries',async()=>{
 const db=resetDbForTests(':memory:');seedDatabase(db);
 const server=createApp({skipSeed:true}).listen(0,'127.0.0.1');
 await new Promise<void>(resolve=>server.once('listening',resolve));
 const base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/';
 const old={...process.env};
 try{
  const token=createSessionForUser('usr_admin_1');
  const headers={Authorization:'Bearer '+token,'content-type':'application/json'};
  const one=(sql:string)=>db.prepare(sql).get() as any;
  const accounts=()=>db.prepare('SELECT * FROM loan_accounts ORDER BY seq').all();
  const list=accounts();installLoanAccounts(db);assert.deepEqual(accounts(),list);
  assert.equal(list.length,one('SELECT (SELECT COUNT(*) FROM facilities)+(SELECT COUNT(*) FROM salary_account_owners) n').n);
  const account=one("SELECT account_no FROM loan_accounts WHERE facility_id='fac_wc_1'").account_no;
  assert.match(account,/^8[0-9]{7}$/);
  const rawPf=one("SELECT account_no FROM loan_accounts WHERE facility_id='fac_pf_1'").account_no;
  const other=one("SELECT account_no FROM facility_payment_accounts WHERE facility_id='fac_pf_1'").account_no;assert.notEqual(rawPf,other);
  db.exec("UPDATE invoices SET status='VOID' WHERE facility_id='fac_wc_1' AND status<>'PAID'");
  const before=()=>one("SELECT outstanding_principal_cents n FROM facilities WHERE id='fac_wc_1'").n;
  const initial=before();
  async function api(path:string,body?:object){
    const r=await fetch(base+path,{headers,method:body?'POST':'GET',body:JSON.stringify(body)});
    const s=await r.text();assert.ok(r.ok,path+' '+s.slice(0,150));return JSON.parse(s);
  }
  const now=todayNairobiISO(),later=monthAfter(now.slice(0,7))+'-15';
  async function invoice(date:string,n:number){
    return (await api('finance/invoices',{facilityId:'fac_wc_1',principalDueKes:n,interestDueKes:10,dueDate:date,billingPeriod:date.slice(0,7),status:'ISSUED'})).invoice;
  }
  const newer=await invoice(now,300),older=await invoice('2025-01-01',200);
  const paid=(id:string)=>db.prepare('SELECT paid_amount_cents FROM invoices WHERE id=?').get(id)!.paid_amount_cents;
  const secret='local-test-'.repeat(4);
  async function pay(ref:string,amount:number,id:string){
    Object.assign(process.env,{DARAJA_C2B_USE_B2C_OAUTH:'true',DARAJA_B2C_ENV:'production',DARAJA_SHORTCODE:'4201785',DARAJA_B2C_SHORTCODE:'4201785',DARAJA_B2C_CONSUMER_KEY:'test',DARAJA_B2C_CONSUMER_SECRET:'test',DARAJA_C2B_WEBHOOK_SECRET:secret,NODE_ENV:'production'});
    try{
     const r=await fetch(base+'mpesa/c2b/confirmation',{method:'POST',headers:{'content-type':'application/json','x-daraja-secret':secret},
       body:JSON.stringify({BusinessShortCode:'4201785',BillRefNumber:ref,TransID:id,TransAmount:amount,MSISDN:'masked'})});
     assert.equal(r.status,200,await r.text());
    }finally{process.env={...old}}
  }
  await pay(other,120,'TESTPAYROLL');
  assert.equal(one("SELECT allocation_status FROM mpesa_c2b_transactions WHERE trans_id='TESTPAYROLL'").allocation_status,'ALLOCATED');
  await pay('missing',20,'TESTUNKNOWN');
  await pay(account,initial/100+1000,'TESTEXCESS');
  assert.equal(one("SELECT count(*) n FROM mpesa_c2b_transactions WHERE trans_id LIKE 'TEST%' AND allocation_status='SUSPENSE'").n,2);
  assert.equal(before(),initial);
  await pay(account,260,'TESTFIRST');
  assert.equal(paid(older.id),21000);assert.equal(paid(newer.id),5000);
  await pay(account,360,'TESTSECOND');
  await pay(account,360,'TESTSECOND');
  assert.equal(paid(newer.id),31000);
  assert.equal(before(),initial-50000);
  const schedule=await api('credit/facilities/fac_wc_1/schedule');
  assert.equal(schedule.payoffQuote.customerCreditCents,10000);
  assert.equal(schedule.payoffQuote.earlySettlementTotalCents,schedule.payoffQuote.outstandingPrincipalCents+schedule.payoffQuote.accruedInterestFeesCents-10000);
  assert.equal(one('SELECT SUM(available_cents) n FROM loan_customer_credits').n,10000);
  const future=await invoice(later,350);
  assert.equal(paid(future.id),10000);
  assert.equal(before(),initial-60000);
  assert.equal(one('SELECT SUM(available_cents) n FROM loan_customer_credits').n,0);
  assert.equal(one('SELECT count(*) n FROM loan_credit_uses').n,1);
  const pf=await api('credit/facilities/fac_pf_1/statement');
  assert.equal(pf.statement.account,other);
  assert.equal(pf.statement.entries.filter((e:any)=>e.detail==='Drawdown').length,2);
  assert.ok(pf.statement.owner&&pf.statement.phone&&pf.statement.limit>0);
  assert.ok(pf.statement.entries.every((e:any)=>e.kind===(e.credit?'PAYMENT':e.detail==='Interest and charges'?'CHARGE':'ADVANCE')));
  const report=(await api('credit/facilities/fac_wc_1/statement')).statement;
  assert.equal(report.account,account);
  assert.ok(report.company.logoDataUrl);
  assert.equal(report.uses[0].amount_cents,10000);
  const advance=(await api('employee/advances/sa_seed_1/statement')).statement;
  assert.ok(advance.owner&&advance.employer&&!advance.owner.includes(advance.employer)&&advance.limit===undefined);
  assert.equal(advance.entries[0].debit,1000000);
  assert.match(advance.account,/^8[0-9]{7}$/);
  const foreign=await fetch(base+'employee/advances/sa_seed_1/statement',{headers:{Authorization:'Bearer '+createSessionForUser('usr_sme1_app')}});
  assert.equal(foreign.status,403);
  const sa=one("SELECT account_no FROM loan_accounts WHERE advance_id='sa_seed_1'").account_no;
  const employer=one("SELECT salary_account FROM employer_loan_accounts WHERE sme_id='sme_1'").salary_account;
  assert.match(employer,/^7[0-9]{7}$/);
  db.exec("UPDATE smes SET primary_contact_email='rep@example.test'");
  await pay(employer,3000,'AUTOSA1');
  await pay(employer,3000,'AUTOSA1');
  assert.equal(one("SELECT sum(amount_cents) n FROM advance_payment_allocations WHERE advance_id='sa_seed_1'").n,300000);
  await pay(employer,7000,'AUTOSA2');
  await pay(employer,10,'AUTOSA3');
  assert.equal(one("SELECT status FROM salary_advances WHERE id='sa_seed_1'").status,'SETTLED_BY_EMPLOYER_REMITTANCE');
  assert.equal(one("SELECT allocation_status FROM mpesa_c2b_transactions WHERE trans_id='AUTOSA3'").allocation_status,'SUSPENSE');
  assert.equal(one("SELECT COUNT(*) n FROM paybill_notices WHERE account_no='"+sa+"'").n,3);
  assert.equal(one("SELECT count(*) n FROM advance_payment_allocations p JOIN reconciliation_entries r ON r.id=p.statement_id WHERE r.match_status='MATCHED' AND p.advance_id='sa_seed_1'").n,2);
  assert.match(one("SELECT message FROM paybill_notices WHERE account_no='"+sa+"' ORDER BY rowid DESC").message,/pending review/);
  const {deliverPaymentNotices}=await import('../src/domain/paymentNotices.js');
  const originalFetch=globalThis.fetch;
  const sent:any[]=[];
  try{
   process.env.MKASH_EMAIL_OTP_ENABLED='true';process.env.RESEND_API_KEY='re_'+'x'.repeat(20);
   globalThis.fetch=async (url,opts)=>{
    assert.equal(url,'https://api.resend.com/emails');
    sent.push(JSON.parse(String(opts!.body)));
    return Response.json({id:'delivery-'+sent.length});
   };
   await deliverPaymentNotices(db);await deliverPaymentNotices(db);
   assert.equal(sent.filter(e=>e.to[0]==='rep@example.test'&&e.text.includes('AUTOSA')).length,3);
   assert.ok(sent.some(e=>e.text.includes('fully cleared')&&e.text.includes('AUTOSA2')));
   assert.ok(sent.some(e=>e.text.includes('7,000.00')&&e.text.includes('AUTOSA1')));
  }finally{globalThis.fetch=originalFetch}
  for(const family of ['INDIVIDUAL_LOAN','DIGITAL_INFRASTRUCTURE']){
   db.prepare("UPDATE facilities SET product_family=? WHERE id='fac_pf_1'").run(family);
   const principal=()=>one("SELECT outstanding_principal_cents n FROM facilities WHERE id='fac_pf_1'").n;
   const start=principal();
   await pay(rawPf,100,'PAY'+family);
   assert.equal(principal(),start-10000);
  }
  // Preserve a pre-migration alias, then borrow twice after the first loan has cleared.
  const borrow=(id:string,date:string)=>db.prepare(`INSERT INTO salary_advances
    (id,advance_no,sme_id,employee_id,employee_name,snapshot_id,net_salary_snapshot_cents,one_third_limit_cents,
     requested_amount_cents,processing_fee_cents,net_payout_cents,channel,payout_destination,approval_reason,status,requested_at)
    SELECT ?,?,sme_id,employee_id,employee_name,snapshot_id,net_salary_snapshot_cents,one_third_limit_cents,
     100000,10000,90000,channel,payout_destination,'test','DISBURSED',? FROM salary_advances WHERE id='sa_seed_1'`).run(id,id,date);
  borrow('LEGACY-B','2026-11-19');
  assert.equal(accounts().length,list.length);
  db.exec("INSERT INTO loan_accounts(advance_id) VALUES('LEGACY-B')");
  const alias=one("SELECT account_no FROM loan_accounts WHERE advance_id='LEGACY-B'").account_no;
  borrow('NEW-A','2026-12-15');
  borrow('NEW-B','2026-12-16');
  installLoanAccounts(db);
  assert.equal(accounts().length,list.length+1);
  assert.equal(one("SELECT count(*) n FROM salary_loan_accounts WHERE account_no='"+sa+"'").n,4);
  assert.equal(one("SELECT account_no FROM salary_account_references WHERE reference='"+alias+"'").account_no,sa);
  const targets=(await api('mpesa/c2b/match-targets')).targets.filter((t:any)=>t.account===employer);
  assert.equal(targets.length,1);
  assert.equal(targets[0].owesCents,300000);
  assert.equal((await api('employee/advances/NEW-B/statement')).statement.account,sa);
  await pay(alias,1400,'BADALIAS'); await pay(sa,300,'SUBONLY');
  assert.equal(one("SELECT count(*) n FROM mpesa_c2b_transactions WHERE trans_id IN ('SUBONLY','BADALIAS') AND allocation_status='SUSPENSE'").n,2);
  const {validateC2bPayload}=await import('../src/domain/mpesaDaraja.js');
  assert.equal(validateC2bPayload(db,{TransAmount:10,BillRefNumber:sa,BusinessShortCode:'4201785'}).ResultCode,'C2B00012');
  await pay(employer,1400,'SPLITSA1');
  await pay(employer,1400,'SPLITSA1');
  const parts=db.prepare("SELECT advance_id,amount_cents FROM advance_payment_allocations WHERE advance_id IN ('NEW-A','NEW-B','LEGACY-B') ORDER BY advance_id").all();
  assert.deepEqual(parts.map(p=>[p.advance_id,p.amount_cents]),[['LEGACY-B',100000],['NEW-A',40000]]);
  const notice=one("SELECT count(*) n,account_no,message FROM paybill_notices WHERE payment_id=(SELECT id FROM mpesa_c2b_transactions WHERE trans_id='SPLITSA1')");
  assert.equal(notice.n,1);assert.equal(notice.account_no,sa);
  assert.match(notice.message,/1,400.00/);assert.match(notice.message,/1,600.00/);
  db.exec(`INSERT INTO payroll_batches(id,batch_no,sme_id,facility_id,period_label,total_employees,total_net_salary_cents,total_sa_deduction_cents,total_payout_cents,prepared_by,created_at)
    VALUES('hold','HOLD','sme_1','fac_pf_1','2026-12',1,1000000,100000,900000,'usr_admin_1','2026-12-17');
    INSERT INTO payroll_lines(id,batch_id,employee_id,employee_name,national_id,payout_channel,payout_account,net_salary_cents,sa_deduction_cents,linked_advance_ids,net_payout_cents)
    VALUES('line','hold','emp_2','Test','test','MPESA','test',1000000,100000,'["NEW-B"]',900000)`);
  await pay(employer,700,'HOLDSA1');
  await pay(employer,700,'HOLDSA1');
  const heldNotice=one("SELECT count(*) n,message,status FROM paybill_notices WHERE payment_id=(SELECT id FROM mpesa_c2b_transactions WHERE trans_id='HOLDSA1')");
  assert.equal(heldNotice.n,1);assert.equal(heldNotice.status,'QUEUED');
  assert.match(heldNotice.message,/700.00/);assert.match(heldNotice.message,/pending review/);
  assert.ok(heldNotice.message.includes(employer));assert.ok(!heldNotice.message.includes(sa));
  assert.equal(one("SELECT count(*) n FROM paybill_notices WHERE payment_id IN (SELECT id FROM mpesa_c2b_transactions WHERE trans_id IN ('SUBONLY','BADALIAS'))").n,0);
  assert.equal(one("SELECT allocation_status FROM mpesa_c2b_transactions WHERE trans_id='HOLDSA1'").allocation_status,'SUSPENSE');
  assert.equal(one("SELECT sum(amount_cents) n FROM advance_payment_allocations WHERE advance_id='NEW-A'").n,40000);
  await pay(employer,600,'SPLITSA2');
  assert.equal(one("SELECT status FROM salary_advances WHERE id='NEW-A'").status,'SETTLED_BY_EMPLOYER_REMITTANCE');
  assert.match(one("SELECT message FROM paybill_notices WHERE account_no='"+sa+"' ORDER BY rowid DESC").message,/1,000.00/);
  db.exec("UPDATE payroll_batches SET status='REJECTED' WHERE id='hold'");
  await pay(employer,1000,'SPLITSA3');
  assert.match(one("SELECT message FROM paybill_notices WHERE account_no='"+sa+"' ORDER BY rowid DESC").message,/fully cleared/);
  const {queueNotice}=await import('../src/domain/paymentNotices.js');
  const receiptId=one("SELECT id FROM mpesa_c2b_transactions WHERE trans_id='SPLITSA3'").id;
  db.prepare("UPDATE paybill_notices SET status='SENT',message='Allocation pending' WHERE payment_id=?").run(receiptId);
  queueNotice(db,receiptId,'NEW-B',100000,0);
  assert.deepEqual(db.prepare("SELECT message FROM paybill_notices WHERE payment_id=?").all(receiptId).map(n=>n.message),['Allocation pending']);
  borrow('NEW-C','2026-12-17');
  db.exec("INSERT INTO salary_advances (id,advance_no,sme_id,employee_id,employee_name,snapshot_id,net_salary_snapshot_cents,one_third_limit_cents,requested_amount_cents,processing_fee_cents,net_payout_cents,channel,payout_destination,approval_reason,status,requested_at) SELECT 'ANOTHER','SA-OTHER',sme_id,'emp_1','Test Two',snapshot_id,net_salary_snapshot_cents,one_third_limit_cents,100000,10000,90000,channel,payout_destination,'test','DISBURSED','2026-12-16' FROM salary_advances WHERE id='sa_seed_1'");
  await pay(employer,1400,'COMPANYSPLIT');
  await pay(employer,1400,'COMPANYSPLIT');
  assert.deepEqual(db.prepare("SELECT advance_id,amount_cents FROM advance_payment_allocations WHERE advance_id IN ('NEW-C','ANOTHER') ORDER BY advance_id").all().map(p=>[p.advance_id,p.amount_cents]),[['ANOTHER',100000],['NEW-C',40000]]);
  assert.equal(one("SELECT count(*) n FROM paybill_notices WHERE payment_id=(SELECT id FROM mpesa_c2b_transactions WHERE trans_id='COMPANYSPLIT')").n,1);
  const payments=await api('finance/payments');
  const posted=payments.movements.filter((m:any)=>m.posted&&m.direction==='INBOUND');
  const incoming=one("SELECT SUM(l.debit_cents) cents FROM journal_lines l JOIN journals j ON j.id=l.journal_id WHERE l.account_code IN ('1010','1020') AND j.status='POSTED' AND j.source_event_id NOT LIKE 'OPENING_CAPITAL%'").cents;
  assert.equal(posted.reduce((sum:number,m:any)=>sum+m.amount,0),incoming);
  assert.equal(payments.movements.filter((m:any)=>m.reference==='TESTSECOND'&&m.match==='Matched'&&m.account===account).length,1);
  assert.equal(payments.movements.filter((m:any)=>m.reference==='TESTEXCESS'&&m.match==='Pending matching').length,1);
  assert.equal(one('SELECT COUNT(*) n FROM (SELECT journal_id FROM journal_lines GROUP BY journal_id HAVING sum(debit_cents)<>sum(credit_cents))').n,0);
 }finally{process.env=old;server.close()}
});
