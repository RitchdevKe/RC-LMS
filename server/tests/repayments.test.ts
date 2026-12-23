import test from 'node:test';
import assert from 'node:assert/strict';
import {resetDbForTests} from '../src/db/index.js';
import {seedDatabase} from '../src/db/seed.js';
import {createApp} from '../src/app.js';
import {createSessionForUser} from '../src/middleware/auth.js';
import {todayNairobiISO} from '../src/domain/money.js';
import {recoveryBalance} from '../src/domain/payrollEngine.js';
import {advanceUsage} from '../src/domain/employerLimits.js';

test('Company salary recovery requires independent review, tracks partial splits and reconciles each journal once',async()=>{
 const db=resetDbForTests(':memory:');
 seedDatabase(db);
 db.exec(`INSERT INTO salary_advances(id,advance_no,sme_id,employee_id,employee_name,snapshot_id,net_salary_snapshot_cents,one_third_limit_cents,requested_amount_cents,processing_fee_cents,net_payout_cents,channel,payout_destination,auto_approved,approval_reason,status,provider_ref,requested_at)
 SELECT 'second','SA-SECOND',sme_id,employee_id,employee_name,snapshot_id,net_salary_snapshot_cents,one_third_limit_cents,500000,50000,450000,channel,payout_destination,1,'Second test advance','DISBURSED','SECOND-REF','2026-12-16' FROM salary_advances WHERE id='sa_seed_1'`);
 db.exec(`INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,role_id,status,created_at)
    SELECT 'checker','checker@example.test','+254711111116','Other Tester',password_hash,portal,role,role_id,status,created_at FROM users WHERE id='usr_admin_1'`);
 const server=createApp({skipSeed:true}).listen(0,'127.0.0.1');
 await new Promise<void>(ok=>server.once('listening',ok));
 try{
   const base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/finance/';
   const maker=createSessionForUser('usr_admin_1'),checker=createSessionForUser('checker');
   async function call(token:string,path:string,expected:number,body?:object){
     const response=await fetch(base+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});
     const data=await response.text();
     assert.equal(response.status,expected,path+' '+data.slice(0,250));
     return JSON.parse(data);
   }
   const line=(id:string,channel:string,total:number)=>db.prepare(`INSERT INTO reconciliation_entries(id,statement_ref,channel,direction,value_date,counterparty,amount_cents,match_status,created_at,imported_by) SELECT ?,?,?,'INBOUND',?,legal_name,?,'UNMATCHED',CURRENT_TIMESTAMP,'usr_admin_1' FROM smes WHERE id='sme_1'`).run(id,id,channel,todayNairobiISO(),total);
   line('EFT-QA','BANK_TRANSFER',1300000);
   const usage=advanceUsage(db,'sme_1');
   const payload={smeId:'sme_1',channel:'BANK_TRANSFER',externalRef:'EFT-QA',statementId:'EFT-QA',advanceIds:['sa_seed_1','second'],
    allocations:[{advanceId:'sa_seed_1',amountCents:1000000,balanceCents:1000000},{advanceId:'second',amountCents:300000,balanceCents:500000}]};
   const post=(body:object,status=202)=>call(maker,'salary-advance-remittance',status,body);
   const decide=(id:string,token=checker,status=200,decision='APPROVE')=>call(token,'repayments/'+id,status,{decision,note:'Compared incoming funds to payroll entries'});
   const [first,last]=payload.allocations;
   await post({...payload,allocations:[first,first]},400);
   await post({...payload,allocations:[{...first,amountCents:1000001},last]},400);
   await post({...payload,allocations:[{...first,amountCents:900000},last]},409);
   await post({...payload,smeId:'sme_2'},409);
   await post({...payload,allocations:[{...first,amountCents:900012},{...last,amountCents:399988}]},409);
   const rejected=await post(payload);
   await decide(rejected.id,maker,403);
   await decide(rejected.id,checker,200,'REJECT');
   const {id}=await post(payload);
   await post(payload,409);
   const queue=await call(checker,'repayments',200);
   assert.ok(queue.requests.find((r:any)=>r.id===id&&r.canReview));
   assert.equal(advanceUsage(db,'sme_1'),usage);
   assert.equal(db.prepare('SELECT count(*) n FROM advance_payment_allocations').get()!.n,0);
   db.prepare("UPDATE reconciliation_entries SET amount_cents=123 WHERE id='EFT-QA'").run();
   await decide(id,checker,409);
   db.prepare("UPDATE reconciliation_entries SET amount_cents=1300000 WHERE id='EFT-QA'").run();
   await decide(id);
   await decide(id,checker,409);
   assert.equal(recoveryBalance(db,'sa_seed_1',1000000),0);
   assert.equal(recoveryBalance(db,'second',500000),200000);
   assert.equal(advanceUsage(db,'sme_1'),usage-1300000);
   line('MOBILE-QA','MPESA',200000);
   const rest=await post({...payload,channel:'MPESA',externalRef:'MOBILE-QA',statementId:'MOBILE-QA',
     advanceIds:['second'],allocations:[{...last,amountCents:200000,balanceCents:200000}]});
   await decide(rest.id);
   assert.equal(advanceUsage(db,'sme_1'),usage-1500000);
   for(const [ref,total] of [['EFT-QA',1300000],['MOBILE-QA',200000]] as const){
     const row=db.prepare(`SELECT sum(debit_cents) dr,sum(credit_cents) cr FROM journal_lines WHERE journal_id IN
      (SELECT journal_id FROM advance_payment_allocations WHERE statement_id=?)`).get(ref)!;
     assert.equal(row.dr,total);assert.equal(row.cr,total);
     assert.equal(db.prepare('SELECT match_status FROM reconciliation_entries WHERE id=?').get(ref)!.match_status,'MATCHED');
   }
   assert.equal(db.prepare("SELECT count(*) n FROM salary_advances WHERE id IN ('sa_seed_1','second') AND status='SETTLED_BY_EMPLOYER_REMITTANCE'").get()!.n,2);
   for(const facilityId of ['fac_pf_1','fac_wc_1','fac_di_1']){
     const ref='EFT-'+facilityId;
     const principal=()=>Number(db.prepare('SELECT outstanding_principal_cents FROM facilities WHERE id=?').get(facilityId)!.outstanding_principal_cents);
     const before=principal();
     const draw=db.prepare('SELECT id,outstanding_cents FROM facility_drawdowns WHERE facility_id=? AND outstanding_cents>0').get(facilityId);
     db.prepare(`INSERT INTO reconciliation_entries(id,statement_ref,channel,direction,value_date,counterparty,amount_cents,match_status,created_at,imported_by)
       SELECT ?,?,'BANK_TRANSFER','INBOUND',?,obligor_name,12345,'UNMATCHED',CURRENT_TIMESTAMP,'usr_admin_1' FROM facilities WHERE id=?`).run(ref,ref,todayNairobiISO(),facilityId);
     const request=await call(maker,'payments/inbound',202,{facilityId,drawdownId:draw?.id,statementId:ref,channel:'BANK_TRANSFER',externalRef:ref,amountKes:123.45});
     await decide(request.id,maker,403);
     assert.equal(principal(),before);
     assert.equal(db.prepare('SELECT id FROM payment_receipts WHERE external_ref=?').get(ref),undefined);
     await decide(request.id,checker,201);
     assert.equal(principal(),before-12345);
     if(draw)assert.equal(db.prepare('SELECT outstanding_cents FROM facility_drawdowns WHERE id=?').get(draw.id)!.outstanding_cents,Number(draw.outstanding_cents)-12345);
     const receipt=db.prepare(`SELECT p.* FROM reconciliation_entries r JOIN payment_receipts p ON p.id=r.matched_entity_id WHERE r.id=? AND r.match_status='MATCHED'`).get(ref)!;
     assert.equal(receipt.recorded_by,'usr_admin_1');
     assert.equal(receipt.cleared_by,'checker');
     const journal=db.prepare('SELECT sum(l.debit_cents) dr,sum(l.credit_cents) cr FROM journal_lines l JOIN journals j ON j.id=l.journal_id WHERE j.source_event_id=?').get(receipt.id)!;
     assert.equal(journal.dr,12345);assert.equal(journal.cr,12345);
   }
 }finally{server.close()}
});
