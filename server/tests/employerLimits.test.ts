import { salaryAdvanceFeeBps } from '../src/domain/advanceFee.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { todayNairobiISO, addCalendarDaysISO } from '../src/domain/money.js';
import { requestSalaryAdvance, checkSalaryAdvanceEligibility } from '../src/domain/salaryAdvance.js';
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
    const company={borrowerCategory:'EMPLOYER',legalName:'Band Test Employer',registrationNumber:'BAND-0001',kraPin:'P000000601A',county:'Nairobi',sector:'Services',address:'Test office',primaryContactName:'Officer',primaryContactEmail:'fixturerate@example.invalid',primaryContactPhone:'0712345077',nextPayrollDate:'2027-01-28'};
    for(const borrowerCategory of ['BOTH','EMPLOYER'])await api('crm/smes',{...company,borrowerCategory,nextPayrollDate:undefined,advanceFeePct:5},maker,400);
    const smeOnly=await api('crm/smes',{...company,borrowerCategory:'SME',nextPayrollDate:undefined,registrationNumber:'SME-ONLY',kraPin:'P000000805A',legalName:'SME only',primaryContactEmail:'separate@example.invalid'},maker,201);
    assert.equal(smeOnly.sme.next_payroll_date,'');
    await api('crm/smes',company,maker,400);
    await api('crm/smes',{...company,advanceFeePct:0},maker,400);
    const registered=await api('crm/smes',{...company,advanceFeePct:6.5},maker,201);
    const employer=registered.sme.id;
    const pendingRate=db.prepare("SELECT id FROM settings_change_requests WHERE json_extract(payload_json,'$[0].key')=? AND status='PENDING'").get('COMPANY_SA_FEE:'+employer)!;
    assert.ok(pendingRate);
    assert.equal(salaryAdvanceFeeBps(db,employer),0);
    await api('operations/settings/change-requests/'+pendingRate.id+'/decide',{decision:'APPROVE',notes:'Confirmed employer agreement'},checker);
    assert.equal(salaryAdvanceFeeBps(db,employer),650);
    // A new employer can get its payroll limit before its first staff list is approved.
    db.prepare("UPDATE smes SET kyb_status='VERIFIED',status='ACTIVE',payroll_financing_enabled=1 WHERE id=?").run(employer);
    const fresh='employer-limits/'+employer,early={...request,amountCents:135000000};
    const open=(await api(fresh)).rows.find((r:any)=>r.kind==='PAYROLL');
    assert.equal(open.rosterPending,true);
    assert.ok(open.max>=early.amountCents);
    await api(fresh,{...early,amountCents:open.max+1},maker,400);
    const first=await api(fresh,early,maker,201);
    await api(fresh+'/'+first.id,accept,maker,403);
    const made=await api(fresh+'/'+first.id,accept,checker);
    assert.equal(payrollCapacity(db,made.facilityId).available,early.amountCents);
    // With an approved list, confirmed payroll is the ceiling again.
    assert.equal((await api(path)).rows.find((r:any)=>r.kind==='PAYROLL').rosterPending,false);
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
    const high={...request,kind:'EMPLOYEE',target:'emp_6',amountCents:3100000};
    assert.equal(checkSalaryAdvanceEligibility(db,'emp_6',16).availableLimitCents,0);
    const proposed=await api(path,high,maker,201);
    assert.equal(checkSalaryAdvanceEligibility(db,'emp_6',16).availableLimitCents,0);
    await api(path+'/'+proposed.id,accept,checker);
    assert.equal(checkSalaryAdvanceEligibility(db,'emp_6',16).availableLimitCents,3100000);
    db.prepare("UPDATE employer_limit_requests SET expires_on='2000-01-01' WHERE id=?").run(proposed.id);
    assert.equal(checkSalaryAdvanceEligibility(db,'emp_6',16).availableLimitCents,0);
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
    await api(decide,{...approval,disburseImmediately:false,statementRef:undefined},checker,400);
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

test('Salary bands use exact cents and never grant an unapproved manual limit',()=>{
  const db=resetDbForTests(':memory:');seedDatabase(db);
  const eligibility=()=>checkSalaryAdvanceEligibility(db,'emp_1',16);
  const set=(n:number)=>db.prepare("UPDATE net_salary_snapshots SET net_salary_cents=? WHERE employee_id='emp_1'").run(n);
  for(const [min,max,limit] of [[1000000,1500000,3000],[1500001,2000000,5000],[2000001,3000000,7000],
    [3000001,4000000,10000],[4000001,5000000,12000],[5000001,7000000,20000],[7000001,10000000,25000]]){
    for(const amount of [min,max]){
      set(amount);
      const e=eligibility();
      assert.equal(e.salaryLimitCents,limit*100);
      assert.deepEqual(e.tierCents,Array.from({length:limit/1000},(_,i)=>(i+1)*100000));
    }
  }
  set(999999);assert.equal(eligibility().eligible,false);
  set(10000001);assert.equal(eligibility().availableLimitCents,0);
  assert.match(eligibility().reasons.join(' '),/manual/i);
  set(2955937);assert.equal(eligibility().availableLimitCents,700000);
  const req=(n:number)=>requestSalaryAdvance(db,{employeeId:'emp_1',actorUserId:'usr_emp_1',overrideDayOfMonth:16,requestedAmountCents:n,channel:'EMPLOYEE_PORTAL'}) as any;
  for(const invalid of [100,150000,750000,800000])assert.throws(()=>req(invalid));
  db.exec("DELETE FROM rate_overrides WHERE entity_id='sme_1' AND rule_key='SA_PROCESSING_FEE_PCT'");
  assert.match(eligibility().reasons.join(' '),/Employer rate missing/);
  assert.throws(()=>req(100000),/Employer rate missing/);
  db.exec("INSERT INTO rate_overrides(id,entity_type,entity_id,entity_name,rule_key,override_value,updated_by,updated_at) VALUES('company_fee','SME','sme_1','Test','SA_PROCESSING_FEE_PCT','6.5','checker',CURRENT_TIMESTAMP)");
  const first=req(200000);
  assert.equal(first.processing_fee_cents,13000);
  assert.equal(first.net_payout_cents,187000);
  assert.equal(eligibility().availableLimitCents,500000);
  req(500000);assert.equal(eligibility().availableLimitCents,0);
  assert.throws(()=>req(100000));
});

test('SME registration emails only the owner, binds the SME login and requires SMS and a private password', async () => {
  const db=resetDbForTests(':memory:');
  seedDatabase(db);
  const server=createApp({skipSeed:true}).listen(0,'127.0.0.1');
  await new Promise<void>(ok=>server.once('listening',ok));
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/';
  const token=createSessionForUser('usr_admin_1');
  const realFetch=globalThis.fetch, env={...process.env};
  const sent:any[]=[];
  let sms='',fail=false;
  try {
    Object.assign(process.env,{MKASH_EMAIL_OTP_ENABLED:'true',RESEND_API_KEY:'re_'+'x'.repeat(24),TILIL_API_KEY:'mock',TILIL_API_URL:'https://sms.example.invalid'});
    globalThis.fetch=async(url,opts)=>{
      if(String(url).startsWith(base))return realFetch(url,opts);
      const body=JSON.parse(String(opts!.body));
      if(String(url)==='https://sms.example.invalid'){
        sms=body.message.match(/\b\d{6}\b/)[0];
        return Response.json([{status_code:1000}]);
      }
      assert.equal(url,'https://api.resend.com/emails');
      sent.push(body);
      return fail?Response.json({},{status:503}):Response.json({id:'mail'});
    };
    async function post(path:string,body:object,status:number){
      const res=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',
        ...(path==='crm/smes'?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});
      const data=await res.json() as any;
      assert.equal(res.status,status,path+' '+(data.error||''));
      return data;
    }
    const company={borrowerCategory:'SME',legalName:'Example SME',registrationNumber:'SME-EMAIL',kraPin:'P000000901A',county:'Nairobi',sector:'Services',address:'Test office',primaryContactName:'Test Owner',primaryContactEmail:'owner@example.invalid',primaryContactPhone:'0712345088',createPortalUser:true};
    const created=await post('crm/smes',company,201);
    assert.equal(created.portalUser.portal,'CLIENT');
    assert.equal(created.portalUser.role,'CLIENT_ADMIN');
    assert.equal(created.welcomeEmail,'accepted');
    assert.equal(created.sme.payroll_financing_enabled,0);
    assert.equal(created.sme.working_capital_enabled,1);
    assert.equal(sent.length,1);
    assert.deepEqual(sent[0].to,[company.primaryContactEmail]);
    assert.match(sent[0].text,/https:\/\/sme\.mkash\.co\.ke\//);
    assert.doesNotMatch(sent[0].text,/payroll\.mkash/);
    const password=sent[0].text.match(/Temporary password: (\S+)/)[1];
    assert.ok(password.length>=12);
    assert.ok(!JSON.stringify(created).includes(password));
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM audit_events').all()).includes(password));
    const login={identifier:company.primaryContactEmail,password,portal:'CLIENT'};
    await post('auth/login',{...login,portal:'SME'},401);
    const start=await post('auth/login',login,200);
    assert.ok(start.firstPassword&&start.passwordRequired&&!start.token);
    const factor={portal:'CLIENT',challenge:start.challenge,method:'sms'};
    await post('auth/mfa/send',{...factor,method:'email'},400);
    await post('auth/mfa/send',factor,200);
    const proof=await post('auth/mfa/verify',{...factor,code:sms},200);
    assert.ok(proof.passwordRequired&&!proof.token);
    const finish={portal:'CLIENT',challenge:proof.challenge};
    await post('auth/mfa/password',{...finish,newPassword:password},400);
    const privatePassword='Example-Only-Private-888';
    const session=await post('auth/mfa/password',{...finish,newPassword:privatePassword},200);
    assert.equal(session.user.smeId,created.sme.id);
    assert.equal(session.user.portal,'CLIENT');
    assert.ok(session.token);
    await post('auth/login',login,401);
    assert.equal((await post('auth/login',{...login,password:privatePassword},200)).passwordRequired,false);
    await post('crm/smes',company,409);
    const noLogin=await post('crm/smes',{...company,registrationNumber:'NO-LOGIN',kraPin:'P000000902A',createPortalUser:false},201);
    assert.equal(noLogin.portalUser,null);
    for(const borrowerCategory of ['EMPLOYER','BOTH']){
      const payroll=await post('crm/smes',{...company,borrowerCategory,registrationNumber:'QA-'+borrowerCategory,
        kraPin:borrowerCategory==='BOTH'?'P000000903A':'P000000904A',primaryContactEmail:borrowerCategory+'@example.invalid',
        advanceFeePct:5,nextPayrollDate:'2027-03-28',portalPassword:'Example-Only-Payroll-123'},201);
      assert.equal(payroll.portalUser.portal,'SME');
      assert.equal(payroll.portalUser.role,'PRIMARY_OWNER');
    }
    assert.equal(sent.length,1);
    fail=true;
    const email='delayed@example.invalid';
    const delayed=await post('crm/smes',{...company,registrationNumber:'DELAYED',kraPin:'P000000905A',primaryContactEmail:email},201);
    assert.equal(delayed.welcomeEmail,'failed');
    assert.equal(sent.length,2);
    const pass2=sent[1].text.match(/Temporary password: (\S+)/)[1];
    assert.ok(pass2!==password);
    db.prepare('UPDATE sme_first_passwords SET expires_ms=0 WHERE user_id=?').run(delayed.portalUser.id);
    await post('auth/login',{...login,identifier:email,password:pass2},401);
  }finally{
    globalThis.fetch=realFetch;
    process.env=env;
    server.close();
  }
});
