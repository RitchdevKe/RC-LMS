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
  assert.equal(list.length,one('SELECT (SELECT COUNT(*) FROM facilities)+(SELECT COUNT(*) FROM salary_advances) n').n);
  const account=one("SELECT account_no FROM loan_accounts WHERE facility_id='fac_wc_1'").account_no;
  assert.match(account,/^8[0-9]{7}$/);
  const other=one("SELECT account_no FROM loan_accounts WHERE facility_id='fac_pf_1'").account_no;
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
  await pay(other,120,'TESTNONWC');
  await pay('missing',20,'TESTUNKNOWN');
  await pay(account,initial/100+1000,'TESTEXCESS');
  assert.equal(one("SELECT count(*) n FROM mpesa_c2b_transactions WHERE trans_id LIKE 'TEST%' AND allocation_status='SUSPENSE'").n,3);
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
  const payments=await api('finance/payments');
  const posted=payments.movements.filter((m:any)=>m.posted&&m.direction==='INBOUND');
  const incoming=one("SELECT SUM(l.debit_cents) cents FROM journal_lines l JOIN journals j ON j.id=l.journal_id WHERE l.account_code IN ('1010','1020') AND j.status='POSTED' AND j.source_event_id NOT LIKE 'OPENING_CAPITAL%'").cents;
  assert.equal(posted.reduce((sum:number,m:any)=>sum+m.amount,0),incoming);
  assert.equal(payments.movements.filter((m:any)=>m.reference==='TESTSECOND'&&m.match==='Matched'&&m.account===account).length,1);
  assert.equal(payments.movements.filter((m:any)=>m.reference==='TESTEXCESS'&&m.match==='Pending matching').length,1);
  assert.equal(one('SELECT COUNT(*) n FROM (SELECT journal_id FROM journal_lines GROUP BY journal_id HAVING sum(debit_cents)<>sum(credit_cents))').n,0);
 }finally{process.env=old;server.close()}
});
