import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { todayNairobiISO, addCalendarDaysISO } from '../src/domain/money.js';
import { checkSalaryAdvanceEligibility } from '../src/domain/salaryAdvance.js';
import { payrollCapacity } from '../src/domain/employerLimits.js';
import { dueMonth } from '../src/domain/borrowerProducts.js';

test('Employer limits and individual loan settlement are authorised, scoped, and balanced', async()=>{
  const db=resetDbForTests(':memory:');
  seedDatabase(db);
  db.exec(`INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,role_id,status,created_at)
    SELECT 'checker','checker@example.test','+254711111116','Other Tester',password_hash,portal,role,role_id,status,created_at FROM users WHERE id='usr_admin_1';
    UPDATE smes SET kyb_status='VERIFIED',status='ACTIVE',payroll_financing_enabled=1,salary_advance_enabled=1 WHERE id='sme_2';`);
  const server=createApp({skipSeed:true}).listen(0,'127.0.0.1');
  await new Promise<void>(ok=>server.once('listening',ok));
  const root='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/';
  const maker=createSessionForUser('usr_admin_1'),checker=createSessionForUser('checker');
  const api=async(path:string,body?:object,token=maker,status=200)=>{
    const res=await fetch(root+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});
    const data=await res.json() as any;
    assert.equal(res.status,status,path+' '+(data.error||data.message||''));
    return data;
  };
  try{
    const today=todayNairobiISO(),path='employer-limits/sme_2';
    const request={kind:'PAYROLL',target:'NEW',amountCents:19000000,review:addCalendarDaysISO(today,15),expiry:addCalendarDaysISO(today,60),reason:'Approved payroll exposure review'};
    const accept={decision:'APPROVE',reason:'Reviewed current utilisation and documents'};
    const count=()=>db.prepare('SELECT COUNT(*) n FROM journals').get()!.n;
    const before=count();
    await api(path,undefined,createSessionForUser('usr_sme2_owner'),403);
    await api(path,{...request,amountCents:''},maker,400);
    await api(path,{...request,amountCents:24000000},maker,400);
    const {id}=await api(path,request,maker,201);
    await api(path,request,maker,409);
    await api(path+'/'+id,accept,maker,403);
    const {facilityId}=await api(path+'/'+id,accept,checker);
    assert.ok(facilityId);
    const f=db.prepare('SELECT * FROM facilities WHERE id=?').get(facilityId)!;
    assert.equal(f.outstanding_principal_cents,0);
    assert.equal(f.approved_limit_cents,request.amountCents);
    assert.ok(db.prepare('SELECT * FROM application_submission_sources WHERE application_id=?').get(f.application_id));
    await api(path+'/'+id,accept,checker,409);
    const reduction={...request,target:facilityId,amountCents:15000000};
    const reduced=await api(path,reduction,maker,201);
    db.prepare('UPDATE facilities SET outstanding_principal_cents=18000000 WHERE id=?').run(facilityId);
    await api(path+'/'+reduced.id,accept,checker,409);
    db.prepare('UPDATE facilities SET outstanding_principal_cents=5000000 WHERE id=?').run(facilityId);
    await api(path+'/'+reduced.id,accept,checker);
    assert.equal(payrollCapacity(db,facilityId).available,10000000);
    db.prepare("UPDATE employer_limit_requests SET expires_on='2000-01-01' WHERE id=?").run(reduced.id);
    assert.equal(payrollCapacity(db,facilityId).available,0);
    const inc=await api(path,{...request,target:facilityId},maker,201);
    await api(path+'/'+inc.id,{...accept,decision:'REJECT'},checker);
    const pool=await api(path,{...request,kind:'AGGREGATE',target:'sme_2'},maker,201);
    await api(path+'/'+pool.id,accept,checker);
    const row=(await api('employer-limits/sme_1')).rows.find((r:any)=>r.kind==='EMPLOYEE'&&!r.used);
    assert.ok(row);
    const personal=await api('employer-limits/sme_1',{...request,kind:'EMPLOYEE',target:row.target,amountCents:0},maker,201);
    await api('employer-limits/sme_1/'+personal.id,accept,checker);
    assert.equal(checkSalaryAdvanceEligibility(db,row.target,16,true).availableLimitCents,0);
    assert.equal(count(),before);
    const app={productFamily:'INDIVIDUAL_LOAN',borrowerType:'INDIVIDUAL',borrowerId:'ind_1',structure:'TERM',requestedAmountKes:10000,tenorDays:60,purpose:'Household repair'};
    for(const bad of [{tenorDays:61},{requestedAmountKes:999},{requestedAmountKes:100001},{borrowerType:'SME',borrowerId:'sme_2'},{productFamily:'PAYROLL_FINANCING',requestedAmountKes:200000}])
      await api('credit/applications',{...app,...bad},maker,400);
    const created=await api('credit/applications',app,maker,201);
    const appId=created.application.id;
    const decide='credit/applications/'+appId+'/decide';
    const approval={decision:'APPROVE',approvalInbox:true,rationale:'Borrower and source evidence verified',disburseImmediately:true,statementRef:'TEST-IL'};
    await api(decide,approval,checker,400);
    db.prepare(`INSERT INTO reconciliation_entries(id,statement_ref,channel,direction,value_date,counterparty,amount_cents,created_at,imported_by)
      VALUES ('line_ind','TEST-IL','BANK_TRANSFER','OUTBOUND',?,'Amina Hassan',700000,?,'usr_admin_1')`).run(today,today);
    await api(decide,approval,checker);
    const loan=db.prepare("SELECT * FROM facilities WHERE application_id=?").get(appId)!;
    assert.equal(loan.outstanding_principal_cents,1000000);
    assert.equal(loan.maturity_date,dueMonth(today,2));
    assert.equal(db.prepare('SELECT amount_cents FROM payment_instructions WHERE source_id=?').get(loan.id)!.amount_cents,700000);
    const entries=db.prepare('SELECT l.* FROM journal_lines l JOIN journals j ON j.id=l.journal_id WHERE j.source_event_id=?').all(loan.id);
    assert.deepEqual(entries.map(r=>[r.account_code,r.debit_cents,r.credit_cents]).sort(),[['1010',0,700000],['1250',1000000,0],['4020',0,300000]]);
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(),undefined);
  }finally{server.close()}
});
