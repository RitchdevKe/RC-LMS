import {grossPayroll,payrollCeiling,payrollNet} from '../src/domain/payrollBilling.js';
import { payrollCapacity } from '../src/domain/employerLimits.js';
import { OPEN_LOAN_DEMAND } from '../src/domain/loanDemand.js';
import { reviewDocument } from '../src/domain/documentReview.js';
import { explainCredit } from '../src/domain/creditExplanation.js';
import { parseStatementCsv } from '../src/domain/statementParser.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { getDb, resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp, CONTENT_SECURITY_POLICY } from '../src/app.js';
import { sessionKey, createSessionForUser } from '../src/middleware/auth.js';
import { limited } from '../src/domain/loginMfa.js';
import { sendPasswordSetupLink } from '../src/domain/passwordSetup.js';
import { checkPassword } from '../src/domain/passwords.js';
import { addCalendarDaysISO, kesToCents, todayNairobiISO, validateKenyanPhone } from '../src/domain/money.js';
import {
  checkSalaryAdvanceEligibility,
  requestSalaryAdvance,
  settleSalaryAdvance,
  updateEmployeeStatusWithObligorProtection,
} from '../src/domain/salaryAdvance.js';
import {
  approvePayrollBatchBySme,
  calculatePayrollMaturity,
  preparePayrollBatch,
  processEmployerSalaryAdvanceRemittance,
  releasePayrollBatch,
} from '../src/domain/payrollEngine.js';
import { accrueCommissionForDisbursement, getCommissionRateForYear, getEligibleCommissionSources, runYear1PortfolioCommissionAccrual } from '../src/domain/affiliateEngine.js';
import { getFinancialStatements, getTrialBalance, postJournal } from '../src/domain/ledgerEngine.js';
import {
  evaluateCreditScorecardV1,
  SCORING_POLICY_VERSION,
  type AlternativeDataInputs,
} from '../src/domain/creditScoringEngine.js';

// Complete a pending manual payment as a distinct checker before testing downstream effects.
async function approveRecordedPayment(response:Response){
  assert.equal(response.status,202,await response.clone().text());
  const {id,pendingApproval}=await response.json() as {id:string;pendingApproval:boolean};
  assert.equal(pendingApproval,true);
  getDb().exec(`INSERT OR IGNORE INTO users(id,email,phone,full_name,password_hash,portal,role,role_id,status,created_at)
    SELECT 'usr_checker_qa','paymentcheck@example.test','+254711111111','QA Payment Checker',password_hash,portal,role,role_id,status,created_at
    FROM users WHERE id='usr_admin_1'`);
  const checker=createSessionForUser('usr_checker_qa');
  return fetch(new URL('/api/finance/repayments/'+id,response.url),{method:'POST',headers:{Authorization:'Bearer '+checker,'Content-Type':'application/json'},
    body:JSON.stringify({decision:'APPROVE',note:'Checked evidence and allocations'})});
}

test('Authenticator replacement requires a separate, single-use proof and leaves the first device working until confirmation',async()=>{
  const db=setupFreshDb(),server=http.createServer(createApp());
  const {totp}=await import('../src/domain/loginMfa.js');
  const original=globalThis.fetch,env=process.env;
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/auth/';
  const post=async(path:string,data:object)=>{
    const r=await original(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({portal:'ADMIN',...data})});
    return {status:r.status,body:await r.json() as any};
  };
  const decode=(value:string)=>Buffer.from([...value].map(c=>'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5,'0')).join('').match(/.{8}/g)!.map(v=>parseInt(v,2)));
  const login=async()=> (await post('login',{identifier:'admin@ritchcapital.co.ke',password:'Ritch@2026!'})).body.challenge;
  let code='';
  try{
    process.env={...env,MKASH_AUTHENTICATOR_ENABLED:'true',TILIL_API_KEY:'mock'};
    globalThis.fetch=async(input,init)=>{
      assert.equal(String(input),'https://api.tililtech.com/sms/v3/sendsms');
      code=JSON.parse(String(init!.body)).message.match(/replacement code (\d{6})/)[1];
      return Response.json([{status_code:1000}]);
    };
    const first=await login();
    const old=decode((await post('mfa/qr',{challenge:first})).body.setupSecret);
    const step=()=>Math.floor(Date.now()/30000);
    assert.ok((await post('mfa/verify',{challenge:first,method:'app',code:totp(old,step())})).body.token);
    const challenge=await login(), rescan={challenge,method:'sms',rescan:true};
    assert.equal((await post('mfa/qr',{challenge})).status,409);
    const iv=()=>Buffer.from(db.prepare("SELECT iv FROM login_authenticators WHERE user_id='usr_admin_1'").get()!.iv as Uint8Array);
    const previous=iv();
    assert.equal((await post('mfa/send',rescan)).status,200);
    assert.equal((await post('mfa/verify',{challenge,method:'sms',code})).status,401);
    assert.equal((await post('mfa/verify',{...rescan,portal:'SME',code})).status,401);
    const replacement=(await post('mfa/verify',{...rescan,code})).body;
    assert.ok(replacement.setupSecret&&!replacement.token&&replacement.challenge!==challenge);
    assert.equal((await post('mfa/verify',{...rescan,code})).status,401);
    assert.deepEqual(iv(),previous);
    const key=decode(replacement.setupSecret);
    assert.ok(!key.equals(old));
    const fresh={challenge:replacement.challenge,method:'app'};
    const wrong=Array.from({length:5},(_,i)=>String(i).padStart(6,'0')).find(c=>![-1,0,1].some(s=>totp(key,step()+s)===c));
    assert.equal((await post('mfa/verify',{...fresh,code:wrong})).status,401);
    assert.deepEqual(iv(),previous);
    assert.ok((await post('mfa/verify',{...fresh,code:totp(key,step())})).body.token);
    assert.ok(!iv().equals(previous));
    assert.equal((await post('mfa/verify',{...fresh,code:totp(key,step()+1)})).status,401);
    assert.equal(db.prepare("SELECT count(*) n FROM audit_events WHERE action='MFA_AUTHENTICATOR_REPLACED'").get()!.n,1);
  } finally {server.close();process.env=env;globalThis.fetch=original;}
});

test('Recovery retries transient mail failures once, keeps the previous code on failure and records safe outcomes',async()=>{
  const db=setupFreshDb(), server=http.createServer(createApp());
  const original=globalThis.fetch, env=process.env, clock=Date.now;
  const userEmail='admin@ritchcapital.co.ke';
  const messages:{body:string,key:string}[]=[];
  const actions=()=>db.prepare("SELECT action FROM audit_events WHERE action LIKE 'PASSWORD_RECOVERY_%' ORDER BY rowid").all().map(r=>String(r.action));
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+(server.address() as import('node:net').AddressInfo).port+'/api/auth/recovery/';
  const post=(step:string,body:object={})=>original(url+step,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({portal:'ADMIN',email:userEmail,...body})});
  try{
    process.env={...env,MKASH_EMAIL_OTP_ENABLED:'true',RESEND_API_KEY:'re_'+crypto.randomUUID()};
    globalThis.fetch=async(input,options)=>{
      assert.equal(String(input),'https://api.resend.com/emails');
      messages.push({body:String(options?.body),key:new Headers(options?.headers).get('Idempotency-Key')||''});
      if(messages.length===1)return Response.json({},{status:503});
      if(messages.length===2)return Response.json({id:'aefc01cf-5dfb-482f-bede-cedf209efb4e'});
      return Response.json({},{status:422});
    };
    const start=clock();Date.now=()=>start;
    const first=await post('request',{email:'  '+userEmail.toUpperCase()+' '});
    assert.equal(first.status,202);
    assert.equal(first.headers.get('x-recovery-reference'),messages[0].key);
    for(let i=0;i<50&&!actions().includes('PASSWORD_RECOVERY_EMAIL_ACCEPTED');i++)await new Promise(resolve=>setTimeout(resolve,60));
    assert.equal(messages.length,2);
    assert.ok(messages[0].key&&messages[0].key===messages[1].key&&messages[0].body===messages[1].body);
    assert.match(JSON.parse(messages[0].body).text,/within 10 minutes/);
    assert.equal(JSON.parse(messages[0].body).text.match(/https:\/\/\S+/)[0],'https://app.mkash.co.ke/?reset=code');
    const delivery=db.prepare("SELECT after_json FROM audit_events WHERE action='PASSWORD_RECOVERY_EMAIL_ACCEPTED'").get();
    assert.equal(JSON.parse(String(delivery?.after_json)).providerId,'aefc01cf-5dfb-482f-bede-cedf209efb4e');
    const code=JSON.parse(messages[0].body).text.match(/code is (\d{6})/)[1];
    await post('request');
    assert.equal(messages.length,2);
    assert.ok(actions().includes('PASSWORD_RECOVERY_COOLDOWN'));
    await post('request',{email:'no-login@example.invalid'});
    assert.ok(actions().includes('PASSWORD_RECOVERY_NO_MATCH'));
    Date.now=()=>start+599000;
    await post('request');
    assert.equal(messages.length,3);
    assert.ok(actions().includes('PASSWORD_RECOVERY_EMAIL_FAILED'));
    assert.equal((await post('verify',{code})).status,200);
    assert.ok(!JSON.stringify(db.prepare("SELECT reason,after_json FROM audit_events WHERE action LIKE 'PASSWORD_RECOVERY_%'").all()).includes(code));
  }finally{Date.now=clock;globalThis.fetch=original;process.env=env;server.close();}
});

test('Recovery on a wrong or delegated portal sends only a private hint, preserving the owner code',async()=>{
  const db=setupFreshDb(), server=http.createServer(createApp());
  const {loginUser}=await import('../src/domain/loginMfa.js');
  const original=globalThis.fetch, env=process.env;
  const email='admin@ritchcapital.co.ke';
  const sent:{to:string[];subject:string;text:string}[]=[];
  db.prepare(`INSERT INTO portal_access_grants(id,owner_id,profile_id,portal,role,role_id,sme_id,individual_id,employee_id,created_at)
    SELECT 'recovery_test_grant','usr_admin_1',id,portal,role,role_id,sme_id,individual_id,employee_id,CURRENT_TIMESTAMP
    FROM users WHERE id='usr_client_1'`).run();
  assert.ok(loginUser(db,email,'CLIENT')?.grant_id);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+(server.address() as import('node:net').AddressInfo).port+'/api/auth/recovery/';
  const post=(portal:string,step='request',data:object={})=>original(url+step,{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({portal,email,...data})});
  try{
    process.env={...env,MKASH_EMAIL_OTP_ENABLED:'true',RESEND_API_KEY:'re_'+crypto.randomUUID()};
    globalThis.fetch=async(input,init)=>{
      assert.equal(String(input),'https://api.resend.com/emails');
      sent.push(JSON.parse(String(init!.body)));
      return Response.json({id:'simulated'});
    };
    const missing=await post('SME','request',{email:'unregistered@example.invalid'});
    assert.equal(sent.length,0);
    const delegated=await post('CLIENT');
    assert.equal(delegated.status,202);
    assert.deepEqual(await delegated.json(),await missing.json());
    assert.equal(sent.length,1);
    assert.deepEqual(sent[0].to,[email]);
    assert.match(sent[0].text,/SME portal\. This email is not registered/);
    assert.match(sent[0].text,/https:\/\/app\.mkash\.co\.ke\/\?reset=request\b/);
    assert.doesNotMatch(sent[0].text,/\d{6}/);
    await post('ADMIN');
    const code=sent[1].text.match(/code is (\d{6})/)![1];
    await post('SME');
    assert.equal(sent.length,2);
    for(const portal of ['SME','CLIENT']) assert.equal((await post(portal,'verify',{code})).status,400);
    assert.equal((await post('ADMIN','verify',{code})).status,200);
  }finally{globalThis.fetch=original;process.env=env;server.close();}
});

test('Recovery emails are private, single-use, portal-bound and leave existing MFA in place',async()=>{
  const db=setupFreshDb(), server=http.createServer(createApp());
  const {hashPassword,checkPassword}=await import('../src/domain/passwords.js');
  const {begin,loginUser,setupKey,checkApp,current,totp}=await import('../src/domain/loginMfa.js');
  const original=globalThis.fetch, oldEnv=process.env, clock=Date.now;
  const sent:{to:string[];subject:string;text:string}[]=[];
  const email='admin@ritchcapital.co.ke', previous='Aa#'+crypto.randomUUID()+'1', next='Aa#'+crypto.randomUUID()+'1';
  db.prepare("UPDATE users SET password_hash=? WHERE id='usr_admin_1'").run(hashPassword(previous));
  createSessionForUser('usr_admin_1');
  createSessionForUser('usr_emp_1');
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+(server.address() as import('node:net').AddressInfo).port+'/api/auth/';
  const post=(step:string,data:object={})=>original(base+step,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({portal:'ADMIN',email,...data})});
  const request=()=>post('recovery/request');
  const lastCode=()=>sent.at(-1)!.text.match(/code is (\d{6})/)![1];
  try{
    process.env={...oldEnv,MKASH_EMAIL_OTP_ENABLED:'true',RESEND_API_KEY:'re_'+crypto.randomUUID(),MKASH_AUTHENTICATOR_ENABLED:'true'};
    globalThis.fetch=async(input,init)=>{
      assert.equal(String(input),'https://api.resend.com/emails');
      sent.push(JSON.parse(String(init!.body)));
      return Response.json({id:'simulated'});
    };
    const user=loginUser(db,email,'ADMIN')!;
    const challenge=begin(db,user);
    const state=current(db,{body:challenge,socket:{},hostname:'app.mkash.co.ke'} as any)!;
    setupKey(db,state.item);
    assert.ok(checkApp(db,state.item,totp(state.item.pending!,Math.floor(Date.now()/30000))));
    const start=clock();Date.now=()=>start;
    const unknown=await post('recovery/request',{email:'missing@example.invalid'});
    const known=await request();
    assert.equal(known.status,202);
    assert.equal(known.status,unknown.status);
    assert.deepEqual(await known.json(),await unknown.json());
    assert.match(known.headers.get('cache-control')! ,/no-store/);
    assert.deepEqual(sent.map(m=>m.to),[[email]]);
    await request();
    assert.equal(sent.length,1);
    let code=lastCode();
    assert.equal((await post('mfa/verify',{...challenge,method:'email',code})).status,401);
    const wrongPortal=await post('recovery/verify',{code,portal:'CLIENT'});
    assert.equal(wrongPortal.status,400);
    assert.match((await wrongPortal.json() as {error:string}).error,/on SME\. Open the portal named in your email/);
    assert.equal((await post('recovery/verify',{code,portal:'EMPLOYEE'})).status,400);
    Date.now=()=>start+600000;
    assert.equal((await post('recovery/verify',{code})).status,400);
    await request();code=lastCode();
    assert.equal((await post('recovery/verify',{code:code==='000000'?'111111':'000000'})).status,400);
    const proof=await (await post('recovery/verify',{code})).json() as {proof:string};
    assert.ok(proof.proof && !('token' in proof));
    assert.equal((await post('recovery/verify',{code})).status,400);
    assert.equal((await post('mfa/password',{challenge:proof.proof,newPassword:next})).status,401);
    const finish=(newPassword:string)=>post('recovery/complete',{...proof,newPassword});
    for(const password of ['short',previous]) assert.equal((await finish(password)).status,400);
    assert.deepEqual(await (await finish(next)).json(),{changed:true});
    assert.equal((await finish(next)).status,400);
    assert.ok(checkPassword(next,loginUser(db,email,'ADMIN')!.password_hash));
    assert.equal((await post('mfa/send',challenge)).status,401);
    assert.equal(db.prepare('SELECT count(*) n FROM login_authenticators').get()?.n,1);
    assert.deepEqual(db.prepare('SELECT user_id FROM sessions').all().map(r=>r.user_id),['usr_emp_1']);
    assert.equal(db.prepare("SELECT actor_user_id FROM audit_events WHERE action='PASSWORD_RECOVERY_COMPLETED'").get()?.actor_user_id,user.id);
    assert.match(sent.at(-1)!.subject,/password has changed/);
    assert.ok(!JSON.stringify(sent).includes(next));

    // A verified registration takes precedence over a legacy Staff login at the same mailbox.
    const legacy=db.prepare("SELECT email,password_hash FROM users WHERE id='usr_emp_1'").get()!;
    db.prepare(`INSERT INTO internal_staff(id,staff_no,full_name,email,phone,national_id,department,job_title,gross_salary_cents,statutory_deductions_cents,net_salary_cents,status)
      VALUES('test_staff','test_no','Test Person',?,'+254700000021','81234561','Test','Fixture',3500000,500000,3000000,'ONBOARDING')`).run(legacy.email);
    db.prepare(`INSERT INTO staff_registrations(id,staff_id,sme_id,email,phone,password_hash,verified_at,created_at)
      VALUES('reg','test_staff','sme_1',?,'+254700000021','TRANSFERRED',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`).run(legacy.email);
    db.exec(`INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,sme_id,employee_id,status,created_at)
      VALUES('staff_test','staff:reg','+254700000021','Test Person','fixture','EMPLOYEE','EMPLOYEE_BENEFICIARY','sme_1','test_staff','ACTIVE',CURRENT_TIMESTAMP);
      INSERT INTO staff_portal_access(registration_id,user_id,activated_at) VALUES('reg','staff_test',CURRENT_TIMESTAMP)`);
    const staff={portal:'EMPLOYEE',email:String(legacy.email).toUpperCase()};
    await post('recovery/request',staff);
    assert.deepEqual(sent.at(-1)!.to,[legacy.email]);
    const verified=await (await post('recovery/verify',{...staff,code:lastCode()})).json() as {proof:string};
    assert.equal((await post('recovery/complete',{...staff,...verified,newPassword:next})).status,200);
    assert.equal(db.prepare("SELECT password_hash FROM users WHERE id='usr_emp_1'").get()?.password_hash,legacy.password_hash);
    assert.ok(checkPassword(next,loginUser(db,staff.email,'EMPLOYEE')!.password_hash));
  } finally {Date.now=clock;globalThis.fetch=original;process.env=oldEnv;server.close();}
});

test('A verified OTP grants a one-use password change before any portal session',async()=>{
  const db=setupFreshDb();
  const {createHash}=await import('node:crypto');
  const {hashPassword,checkPassword}=await import('../src/domain/passwords.js');
  const previous='Aa#'+crypto.randomUUID()+'1', next='Aa#'+crypto.randomUUID()+'1';
  const digest=createHash('sha256').update('ritch_salt_'+previous).digest('hex');
  db.prepare("UPDATE users SET must_change_password=1,password_hash=? WHERE id='usr_admin_1'")
    .run('legacy-'+hashPassword(digest));
  const server=http.createServer(createApp());
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+(server.address() as import('node:net').AddressInfo).port+'/api/auth/';
  const original=globalThis.fetch, oldKey=process.env.TILIL_API_KEY;
  let code='';
  try {
    process.env.TILIL_API_KEY='test-only';
    globalThis.fetch=async(input,init)=>{
      assert.equal(String(input),'https://api.tililtech.com/sms/v3/sendsms');
      code=JSON.parse(String(init!.body)).message.match(/code (\d{6})/)[1];
      return Response.json([{status_code:1000}]);
    };
    const post=(path:string,data:object)=>original(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
    const {challenge}=await (await post('login',{identifier:'admin@ritchcapital.co.ke',password:previous})).json() as any;
    assert.ok(challenge);
    assert.equal((await post('mfa/password',{challenge,newPassword:next})).status,401);
    assert.equal((await post('mfa/send',{challenge})).status,200);
    const proof=await (await post('mfa/verify',{challenge,method:'sms',code})).json() as any;
    assert.ok(proof.passwordRequired && proof.challenge!==challenge && !proof.token);
    assert.equal(db.prepare('SELECT count(*) n FROM sessions').get()?.n,0);
    assert.equal((await post('mfa/verify',{challenge,method:'sms',code})).status,401);
    assert.equal((await post('mfa/send',proof)).status,401);
    assert.equal((await post('mfa/password',{...proof,newPassword:next,portal:'EMPLOYEE'})).status,401);
    for (const newPassword of [previous,'short']) assert.equal((await post('mfa/password',{...proof,newPassword})).status,400);
    const result=await (await post('mfa/password',{...proof,newPassword:next})).json() as any;
    assert.ok(result.token);
    assert.equal((await post('mfa/password',{...proof,newPassword:next})).status,401);
    const stored=db.prepare("SELECT password_hash,must_change_password FROM users WHERE id='usr_admin_1'").get()!;
    assert.equal(stored.must_change_password,0);
    assert.ok(checkPassword(next,String(stored.password_hash)) && !checkPassword(previous,String(stored.password_hash)));
    assert.equal(db.prepare('SELECT token FROM sessions').get()?.token,sessionKey(result.token));
    assert.equal(db.prepare("SELECT actor_user_id FROM audit_events WHERE action='USER_PASSWORD_CHANGED'").get()?.actor_user_id,'usr_admin_1');
  } finally {
    globalThis.fetch=original;
    if(oldKey===undefined) delete process.env.TILIL_API_KEY; else process.env.TILIL_API_KEY=oldKey;
    server.close();
  }
});

test('Every portal checks the host, and session revocation is scoped, audited and safe across re-login',async()=>{
  const db=setupFreshDb(),server=http.createServer(createApp());
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=(server.address() as import('node:net').AddressInfo).port;
  const call=(token:string,host:string,path='/auth/me',method='GET')=>new Promise<{status:number;body:any}>((resolve,reject)=>{
    const r=http.request({hostname:'127.0.0.1',port,path:'/api'+path,method,headers:{Host:host+'.mkash.co.ke',Authorization:'Bearer '+token}},res=>{
      let body='';res.setEncoding('utf8');res.on('data',chunk=>body+=chunk);
      res.on('end',()=>resolve({status:res.statusCode!,body:JSON.parse(body)}));
    });
    r.on('error',reject);r.end();
  });
  try {
    const owners={app:'usr_admin_1',sme:'usr_client_1',payroll:'usr_sme1_app',staff:'usr_emp_1'};
    const tokens:Record<string,string>={};
    for(const [host,id] of Object.entries(owners)){
      const token=tokens[host]=createSessionForUser(id);
      for(const other of Object.keys(owners))assert.equal((await call(token,other)).status,other===host?200:403);
      if(host!=='app')assert.equal((await call(token,host,'/auth/sessions')).status,403);
    }
    const manage=(path='',method='GET')=>call(tokens.app,'app','/auth/sessions'+path,method);
    const rows=(await manage()).body.sessions;
    assert.equal(rows.length,4);
    for(const token of Object.values(tokens)) {
      assert.ok(!JSON.stringify(rows).includes(token));
      assert.ok(!JSON.stringify(rows).includes(sessionKey(token)));
    }
    const end=(row:any)=>manage('/'+row.ref,'DELETE');
    assert.equal((await end(rows.find((x:any)=>x.current))).status,409);
    const staffRow=rows.find((x:any)=>x.portal==='EMPLOYEE');
    assert.equal((await end(staffRow)).status,200);
    assert.equal((await call(tokens.staff,'staff')).status,401);
    const fresh=createSessionForUser(owners.staff);
    assert.equal((await end(staffRow)).status,404);
    assert.equal((await call(fresh,'staff')).status,200);
    assert.equal(db.prepare("SELECT entity_id FROM audit_events WHERE action='SESSION_REVOKED'").get()?.entity_id,owners.staff);
    assert.equal((await call(createSessionForUser('usr_credit_1'),'app','/auth/sessions')).status,403);
  } finally {server.close();}
});

test('Sales accounts stay scoped and commission defaults preserve custom terms and booked amounts',async()=>{
 const db=setupFreshDb(),server=http.createServer(createApp());
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const base='http://127.0.0.1:'+(server.address() as import('node:net').AddressInfo).port+'/api';
  const admin=createSessionForUser('usr_admin_1');
  const call=(path:string,method='GET',data?:object,token=admin)=>fetch(base+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:data&&JSON.stringify(data)});
  const input={name:'Test Seller',email:'test.sales@example.invalid',phone:'0700222345',staff:'QA-01',password:'TestSeller#987'};
  const add=await call('/affiliate/sales','POST',input);
  assert.equal(add.status,201);
  const {id}=await add.json() as any;
  assert.equal((await call('/affiliate/sales','POST',input)).status,409);
  const u=db.prepare("SELECT id FROM users WHERE portal='AFFILIATE' AND affiliate_id=?").get(id)!;
  const response=await verifiedLogin(base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({identifier:input.email,password:input.password,portal:'AFFILIATE'})});
  const {token,user}=await response.json() as any;
  assert.equal(user.affiliateId,id);
  assert.equal((await call('/affiliate/sales','GET',undefined,token)).status,403);
  assert.equal((await call('/affiliate/sales/payments','GET',undefined,token)).status,403);
  const own=await (await call('/affiliate/overview','GET',undefined,token)).json() as any;
  assert.equal(own.affiliate.id,id);assert.equal(own.commissions.length,0);
  const onboard=await call('/crm/smes','POST',{advanceFeePct:'6.5',legalName:'Sales QA',registrationNumber:'QA-SALES-1',kraPin:'P000000002Q',
    sector:'Services',county:'Nairobi',address:'QA Road',primaryContactName:'Company QA',primaryContactPhone:'0700222348',
    primaryContactEmail:'qa-company@example.invalid',nextPayrollDate:'2027-01-28',referredByAffiliateId:id});
  assert.equal(onboard.status,201);
  const {sme}=await onboard.json() as any;
  const directory=await (await call('/affiliate/sales')).json() as any;
  assert.equal(directory.companies.find((s:any)=>s.id===sme.id).owner,id);
  assert.ok(!directory.people.some((p:any)=>p.email==='qa-company@example.invalid'));
  const linked=await (await call('/affiliate/overview','GET',undefined,token)).json() as any;
  assert.equal(linked.referrals.length,1);assert.equal(linked.referrals[0].sme_id,sme.id);
  assert.equal(linked.referrals[0].attribution_status,'APPROVED');
  const rate=()=>db.prepare('SELECT commission_rate_bps FROM affiliates WHERE id=?').get(id)?.commission_rate_bps;
  const setDefault=(value:string)=>call('/operations/settings/rates-rules','PUT',{updates:[{key:'AFF_YEAR1_DEFAULT_PCT',value}]});
  assert.equal((await setDefault('4')).status,400);
  assert.equal((await setDefault('0.65')).status,200);assert.equal(rate(),65);
  assert.equal((await call('/affiliate/'+id+'/rate','PATCH',{commissionRateBps:80})).status,200);
  await setDefault('0.7');assert.equal(rate(),80);
  assert.equal((await call('/affiliate/sales/'+id+'/default','POST',{})).status,200);assert.equal(rate(),70);
  assert.equal(db.prepare("SELECT commission_amount_cents FROM commission_accruals WHERE id='com_2'").get()?.commission_amount_cents,650000);
  assert.equal((await call('/affiliate/sales/'+id+'/login','PATCH',{status:'SUSPENDED'})).status,200);
  assert.equal((await call('/affiliate/overview','GET',undefined,token)).status,401);
  assert.equal((await call('/affiliate/sales/'+id+'/login','PATCH',{status:'ACTIVE'})).status,200);
  assert.equal((await call('/affiliate/sales/'+id,'DELETE')).status,200);
  assert.equal(db.prepare('SELECT status FROM users WHERE id=?').get(u.id)?.status,'SUSPENDED');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM audit_events WHERE entity_id=? AND after_json LIKE ?").get(id,'%'+input.password+'%')?.n,0);
 }finally{server.close()}
});

test('Companies and Transactions trace one advance to the roster, journal and employer with role isolation',async()=>{
  const db=setupFreshDb();
  const server=http.createServer(createApp());
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const base='http://127.0.0.1:'+(server.address() as import('node:net').AddressInfo).port+'/api';
    const admin=createSessionForUser('usr_admin_1'),employee=createSessionForUser('usr_emp_1');
    const call=(path:string,token=admin,body?:object)=>fetch(base+path,{method:body?'PATCH':'GET',
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
    assert.equal((await call('/crm/advance-transactions',employee)).status,403);
    const {rows}=await (await call('/crm/advance-transactions')).json() as any;
    const tx=rows.filter((r:any)=>r.id==='sa_seed_1');
    assert.equal(tx.length,1);
    const a=tx[0];
    assert.equal(a.requested_amount_cents,a.processing_fee_cents+a.net_payout_cents);
    assert.equal(db.prepare('SELECT source_event_id FROM journals WHERE id=?').get(a.journal_id)?.source_event_id,a.id);
    const profile=await (await call('/crm/smes/'+a.sme_id+'/360')).json() as any;
    assert.equal(profile.sme.legal_name,a.legal_name);
    // Customer 360 masks national IDs; the full value comes only from the audited reveal endpoint.
    assert.equal(profile.employees.find((e:any)=>e.id===a.employee_id).national_id,'****'+String(a.national_id).slice(-4));
    assert.equal(profile.salaryAdvances.find((e:any)=>e.id===a.id).remaining_cents,a.requested_amount_cents);
    assert.equal((await call('/crm/smes/'+a.sme_id,admin,{status:'CLOSED'})).status,409);
    const director=profile.directors.find((d:any)=>d.capacity==='DIRECTOR');
    assert.ok(director);
    const path='/crm/directors/'+director.id+'/pin';
    assert.equal((await call(path,employee,{kraPin:'A000000001B'})).status,403);
    assert.equal((await call(path,admin,{kraPin:'invalid'})).status,400);
    assert.equal((await call(path,admin,{kraPin:'A000000001B'})).status,200);
    assert.equal(db.prepare('SELECT recorded_by FROM director_tax_pins WHERE director_id=?').get(director.id)?.recorded_by,'usr_admin_1');
  } finally { server.close(); }
});

test('SMS-only login blocks setup and valid app codes while preserving linked devices',async()=>{
  const {begin,current,checkApp,setupKey,totp,loginUser}=await import('../src/domain/loginMfa.js');
  const db=setupFreshDb();
  const server=createApp({skipSeed:true}).listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const port=(server.address() as {port:number}).port;
  const old=process.env.MKASH_AUTHENTICATOR_ENABLED;
  const post=(path:string,body:object)=>fetch('http://127.0.0.1:'+port+'/api/auth/'+path,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,portal:'ADMIN'})
  });
  try {
    delete process.env.MKASH_AUTHENTICATOR_ENABLED;
    const user=loginUser(db,'admin@ritchcapital.co.ke','ADMIN')!;
    const req={body:begin(db,user),socket:{},hostname:'app.mkash.co.ke'} as unknown as import('express').Request;
    const {item}=current(db,req)!;
    assert.equal((await post('mfa/qr',req.body)).status,403);
    setupKey(db,item);
    const step=Math.floor(Date.now()/30000);
    assert.ok(checkApp(db,item,totp(item.pending!,step)));
    const login=async()=>await (await post('login',{identifier:user.email,password:'Ritch@2026!'})).json() as {challenge:string;appEnabled:boolean;enrolled:boolean};
    const methods = async () => {
      const response=await fetch('http://127.0.0.1:'+port+'/api/auth/mfa/methods');
      assert.match(response.headers.get('cache-control')||'',/no-store/);
      return response.json();
    };
    assert.deepEqual(await methods(), {sms:true,app:false,email:false});
    const paused=await login();
    for (const method of ['email','app']) {
      assert.equal((await post('mfa/send',{challenge:paused.challenge,method})).status,400);
    }
    assert.equal(paused.appEnabled,false);
    assert.equal(paused.enrolled,false);
    const verify=(challenge:string)=>post('mfa/verify',{challenge,method:'app',code:totp(item.pending!,step+1)});
    assert.equal((await verify(paused.challenge)).status,403);
    process.env.MKASH_AUTHENTICATOR_ENABLED='true';
    assert.deepEqual(await methods(), {sms:true,app:true,email:false});
    const restored=await login();
    assert.ok(restored.appEnabled && restored.enrolled);
    assert.equal((await verify(restored.challenge)).status,200);
  } finally {
    if(old===undefined) delete process.env.MKASH_AUTHENTICATOR_ENABLED;
    else process.env.MKASH_AUTHENTICATOR_ENABLED=old;
    server.close();
  }
});

test('One administrator signs in under explicit portal grants with separate audit identity and revocable sessions',async()=>{
  const db=setupFreshDb();
  const {loginUser,mobile}=await import('../src/domain/loginMfa.js');
  const {hashPassword}=await import('../src/db/seed.js');
  const password='Test-only-1'+crypto.randomUUID();
  const email='operator@example.invalid';
  const id='usr_cross_portal';
  db.prepare(`INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,status,created_at)
    VALUES (?,?,?,'Test Operator',?,'ADMIN','SUPER_ADMIN','LOCKED',CURRENT_TIMESTAMP)`)
    .run(id,email,'+254711111111',hashPassword(password));
  const cases=[
    ['ADMIN',id,'/dashboard/overview'],['SME','usr_sme1_app','/sme/overview'],
    ['EMPLOYEE','usr_emp_1','/employee/me'],['CLIENT','usr_client_1','/client-smart/scoring']
  ];
  for(const [portal,profile] of cases.slice(1)) {
    db.prepare(`INSERT INTO portal_access_grants(id,owner_id,profile_id,portal,role,role_id,sme_id,individual_id,employee_id,created_at)
      SELECT ?,?,id,portal,role,role_id,sme_id,individual_id,employee_id,CURRENT_TIMESTAMP FROM users WHERE id=?`)
      .run('grant_'+portal,id,profile);
  }
  const old={...process.env};
  const server=createApp({skipSeed:true}).listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api';
  try {
    Object.assign(process.env,{MKASH_QA_LOGIN_USERS:'usr_sme1_app,usr_emp_1,usr_client_1,usr_admin_1',
      MKASH_QA_EMAIL_USERS:'usr_finance_1',MKASH_QA_LOGIN_PHONE:'0712222222'});
    for(const [portal] of cases) assert.equal(loginUser(db,email,portal),undefined);
    db.prepare("UPDATE users SET status='ACTIVE' WHERE id=?").run(id);
    assert.equal(loginUser(db,email,'AFFILIATE'),undefined);
    assert.equal(loginUser(db,'0712222222','ADMIN')?.id,'usr_admin_1');
    const realOwner=db.prepare("SELECT phone FROM users WHERE id='usr_sme2_owner'").get()!;
    db.exec("UPDATE users SET phone='+254712222222' WHERE id='usr_sme2_owner'");
    assert.equal(loginUser(db,'0712222222','SME')?.id,'usr_sme2_owner');
    assert.equal(loginUser(db,String(db.prepare('SELECT email FROM users WHERE id=?').get('usr_sme1_app')!.email),'SME')?.id,'usr_sme1_app');
    db.prepare("UPDATE users SET phone=? WHERE id='usr_sme2_owner'").run(realOwner.phone);
    for(const [portal,profile,path] of cases) {
      const target=db.prepare('SELECT * FROM users WHERE id=?').get(profile)!;
      const acct=loginUser(db,'0711111111',portal)!;
      assert.equal(acct.id,id);
      assert.equal(mobile(acct),'+254711111111');
      if(portal!=='ADMIN')assert.equal(loginUser(db,'0712222222',portal)?.id,profile);
      const response=await verifiedLogin(base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({identifier:email,password,portal})});
      assert.equal(response.status,200);
      const {token,user}=await response.json() as any;
      const get=(route:string)=>fetch(base+route,{headers:{Authorization:'Bearer '+token}});
      const me=(await (await get('/auth/me')).json() as any).user;
      assert.equal(user.portal,portal);
      assert.equal(me.userId,id);
      assert.equal(me.email,email);
      assert.equal(me.role,target.role);
      assert.equal(me.portal,portal);
      assert.equal(me.isPreview,false);
      assert.equal(me.employeeId,target.employee_id);
      assert.equal(me.individualId,target.individual_id);
      assert.equal(me.smeId,target.sme_id);
      assert.equal((await get(path)).status,200,portal);
      assert.equal(db.prepare("SELECT count(*) n FROM audit_events WHERE actor_user_id=? AND portal=? AND action='USER_LOGIN'").get(id,portal)!.n,1);
      if (portal==='ADMIN') continue;
      assert.notEqual(me.access.roleCode,'SUPER_ADMIN');
      assert.equal((await get('/dashboard/overview')).status,403);
      if(portal==='SME')assert.equal((await get('/sme/overview?smeId=sme_2')).status,403);
      if(portal==='CLIENT')db.prepare("UPDATE users SET individual_id=NULL WHERE id=?").run(profile);
      else if(portal==='SME')db.prepare("UPDATE users SET status='SUSPENDED' WHERE id=?").run(profile);
      else db.prepare('DELETE FROM portal_access_grants WHERE profile_id=?').run(profile);
      assert.equal((await get('/auth/me')).status,401);
      assert.equal(loginUser(db,email,portal),undefined);
    }
  } finally {
    for(const k of ['MKASH_QA_LOGIN_USERS','MKASH_QA_EMAIL_USERS','MKASH_QA_LOGIN_PHONE'])
      if(old[k]===undefined) delete process.env[k]; else process.env[k]=old[k];
    server.close();
  }
});

test('Resend sign-in sends only to the account and binds the email code to one challenge and portal',async()=>{
  const {begin,loginUser}=await import('../src/domain/loginMfa.js');
  const db=setupFreshDb();
  const server=createApp({skipSeed:true}).listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/auth/';
  const original=globalThis.fetch,old={...process.env};
  const user=loginUser(db,'0700100100','ADMIN')!;
  let code='',requests=0;
  const challenge=begin(db,user).challenge;
  const post=(action:string,method='email',portal='ADMIN')=>original(base+'mfa/'+action,{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({challenge,method,code,portal,to:'other@example.invalid'})});
  try {
    process.env.MKASH_EMAIL_OTP_ENABLED='true';
    process.env.RESEND_API_KEY='re_'+'fake'.repeat(8);
    globalThis.fetch=async(url,init)=>{
      assert.equal(url,'https://api.resend.com/emails');
      const b=JSON.parse(String(init?.body));
      assert.deepEqual(b.to,[user.email]);
      assert.equal(b.from,'MKASH <signin@noreply.mkash.co.ke>');
      code=b.text.match(/code is (\d{6})/)[1];
      requests++;
      return Response.json({id:'qa-only'});
    };
    assert.equal((await post('send','email','EMPLOYEE')).status,401);
    assert.equal((await post('send')).status,200);
    assert.equal((await post('send')).status,429);
    assert.equal(requests,1);
    assert.equal((await post('verify','sms')).status,401);
    const verified=await post('verify');
    assert.equal(verified.status,200);
    assert.ok((await verified.json() as any).token);
    assert.equal((await post('verify')).status,401);
    assert.equal(db.prepare("SELECT count(*) n FROM audit_events WHERE action='MFA_EMAIL_ACCEPTED' AND actor_user_id=?").get(user.id)!.n,1);
  } finally {
    globalThis.fetch=original;
    for(const k of ['MKASH_EMAIL_OTP_ENABLED','RESEND_API_KEY']) if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];
    server.close();
  }
});

test('Login binds SMS and Authenticator challenges to one active account and rejects replay',async()=>{
  const {begin,current,checkSms,checkApp,sendCode,setupKey,totp,loginUser,limited}=await import('../src/domain/loginMfa.js');
  const db=setupFreshDb();
  const user=loginUser(db,'0700100100','ADMIN')!;
  assert.equal(user.id,'usr_admin_1');
  assert.equal(loginUser(db,'+254700100100','EMPLOYEE'),undefined);
  assert.equal(loginUser(db,user.email.toUpperCase(),'ADMIN')?.id,user.id);
  const original=globalThis.fetch,oldKey=process.env.TILIL_API_KEY,now=Date.now;
  let code='';
  try {
    process.env.TILIL_API_KEY='test-only';
    globalThis.fetch=async(_url,init)=>{
      code=JSON.parse(String(init?.body)).message.match(/code (\d{6})/)[1];
      return Response.json([{status_code:1000}]);
    };
    const challenge=begin(db,user);
    const req={body:challenge,socket:{},hostname:'app.mkash.co.ke'} as unknown as import('express').Request;
    const {item}=current(db,req)!;
    assert.equal(checkApp(db,item,'123456'),false);
    const qr=setupKey(db,item);
    assert.equal(setupKey(db,item),qr);
    assert.equal(code,'');
    assert.equal(checkApp(db,item,'xxxxxx'),false);
    assert.equal(totp(Buffer.from('12345678901234567890'),1),'287082');
    assert.equal(setupKey(db,item).length,32);
    const step=Math.floor(now()/30000);
    const first=totp(item.pending!,step);
    assert.ok(checkApp(db,item,first));
    req.body=begin(db,user);
    const next=current(db,req)!.item;
    assert.equal(checkApp(db,next,first),false);
    await sendCode(db,user.phone!,next);
    assert.equal(checkSms(next,code==='000000'?'111111':'000000'),false);
    assert.ok(checkSms(next,code));
    assert.equal(checkSms(next,code),false);
    Date.now=()=>now()+30000;
    assert.ok(checkApp(db,next,totp(item.pending!,step+1)));
    Date.now=()=>now()+301000;
    assert.equal(current(db,req),undefined);
    Date.now=now;
    db.prepare("UPDATE users SET status='SUSPENDED' WHERE id=?").run(user.id);
    assert.equal(current(db,req),undefined);
    for(let i=0;i<5;i++)assert.equal(limited(db,'bad',5,900000),false);
    assert.ok(limited(db,'bad',5,900000));
  } finally {
    globalThis.fetch=original;Date.now=now;
    if(oldKey===undefined)delete process.env.TILIL_API_KEY;else process.env.TILIL_API_KEY=oldKey;
  }
});

async function verifiedLogin(url:string,options:RequestInit) {
  const db=getDb();
  assert.equal(db.prepare('pragma database_list').get()?.file,'');
  const {identifier,email}=JSON.parse(String(options.body));
  db.prepare("UPDATE users SET phone=coalesce(nullif(phone,''),'+254700123456') WHERE lower(email)=lower(?)").run(identifier||email);
  const original=globalThis.fetch, now=Date.now, oldKey=process.env.TILIL_API_KEY;
  let code='';
  try {
    // Allow a second login after a password reset without sleeping for the resend interval.
    const count=Number(db.prepare("SELECT count(*) n FROM audit_events WHERE action='MFA_SMS_ACCEPTED'").get()?.n);
    Date.now=()=>now()+61000*count;
    process.env.TILIL_API_KEY='test-only';
    globalThis.fetch=async (input,init)=>{
      if(String(input)=== 'https://api.tililtech.com/sms/v3/sendsms'){
        code=JSON.parse(String(init?.body)).message.match(/code (\d{6})/)[1];
        return Response.json([{status_code:1000}]);
      }
      return original(input,init);
    };
    const response=await fetch(url,options);
    if(!response.ok)return response;
    const {challenge,token}=await response.json() as {challenge:string;token?:string};
    assert.ok(challenge&&!token);
    const post=(path:string,data:object)=>fetch(url.replace(/login$/,'mfa/'+path),{...options,body:JSON.stringify({challenge,...data})});
    assert.equal((await post('send',{})).status,200);
    assert.ok(code);
    return await post('verify',{method:'sms',code});
  } finally {
    globalThis.fetch=original;Date.now=now;
    if(oldKey===undefined)delete process.env.TILIL_API_KEY;else process.env.TILIL_API_KEY=oldKey;
  }
}

/** A second super-admin, for steps that four-eyes rules reserve for someone other than the maker. */
function checkerToken(db: ReturnType<typeof setupFreshDb> = getDb()): string {
  db.prepare(`INSERT OR IGNORE INTO users(id,email,phone,full_name,password_hash,portal,role,status,created_at)
    VALUES('usr_qa_checker','checker@example.invalid','+254700199199','QA Checker','disabled','ADMIN','SUPER_ADMIN','ACTIVE',CURRENT_TIMESTAMP)`).run();
  return createSessionForUser('usr_qa_checker');
}

function setupFreshDb() {
  process.env.RITCH_ALLOW_SIMULATED_FACILITY_STK = '1';
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  return db;
}

test('Persistent startup and restart do not manufacture sample data', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const os = await import('node:os');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mkash-boot-'));
  const file = path.join(folder, 'check.db');
  try {
    let db = resetDbForTests(file);
    createApp();
    assert.equal(db.prepare('SELECT count(*) n FROM users').get()?.n, 0);
    db.exec("INSERT INTO users(id,email,full_name,password_hash,portal,role,created_at) VALUES('qa','qa@example.invalid','QA','disabled','ADMIN','SUPER_ADMIN',CURRENT_TIMESTAMP)");
    db = resetDbForTests(file);
    createApp();
    const server = createApp().listen(0,'127.0.0.1');
    try {
      await new Promise(resolve => server.once('listening',resolve));
      const base = 'http://127.0.0.1:' + (server.address() as {port:number}).port + '/api/mpesa/';
      assert.equal(db.prepare("SELECT must_change_password FROM users WHERE id='qa'").get()?.must_change_password,1);
      const locked = {Authorization:'Bearer '+createSessionForUser('qa')};
      assert.equal((await fetch(base+'status',{headers:locked})).status,401);
      // Complete the persistent fixture's setup before testing its payment permissions.
      db.exec("UPDATE users SET must_change_password=0,password_hash='fixture-complete' WHERE id='qa'");
      const headers = {Authorization:'Bearer '+createSessionForUser('qa'), 'Content-Type':'application/json'};
      const status = await fetch(base+'status',{headers});
      assert.equal(status.status,200);
      assert.equal((await status.json() as any).simulationEnabled,false);
      for (const route of ['c2b/simulate','stk/example/simulate-callback','b2c/example/simulate-callback','pull/query']) {
        const response = await fetch(base+route,{headers,method:'POST',body:JSON.stringify({simulatedTransactions:[]})});
        assert.equal(response.status,403,route);
      }
    } finally {server.close();}
    for (const name of ['generated_reports','report_schedules','login_activity_logs','rate_overrides','invoices','payment_instructions','reconciliation_entries','support_tasks','support_communications','ops_runbook_runs','accounting_periods']) {
      assert.equal(db.prepare('SELECT count(*) n FROM '+name).get()?.n, 0, name);
    }
  } finally {
    resetDbForTests();
    fs.rmSync(folder, {recursive:true, force:true});
  }
});

test('Dashboard filters restricted records, redacts queries and lists each facility once', async () => {
  const db = setupFreshDb();
  db.exec(`INSERT INTO facility_drawdowns(id,drawdown_no,facility_id,principal_cents,outstanding_cents,disbursement_date,effective_due_date,status)
    VALUES('review_a','REVIEW-A','fac_wc_1',100,100,'2026-01-01','2026-01-15','ACTIVE'),
          ('review_b','REVIEW-B','fac_wc_1',100,100,'2026-01-01','2026-01-10','PARTIALLY_PAID')`);
  for (const key of ['dashboard:overview','dashboard:quick-search','dashboard:seer-ai','loans:register','registration:smes','registration:individuals','payroll:batches']) {
    db.prepare("INSERT INTO role_permissions VALUES (?, 'rol_credit_mgr','usr_credit_1',?,?,?,CURRENT_TIMESTAMP)")
      .run('check-'+key, key.split(':')[0],key, Number(key.startsWith('dashboard:')));
  }
  const server = createApp({skipSeed:true}).listen(0,'127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening',resolve));
    const port = (server.address() as {port:number}).port;
    const get = (user:string, route:string) => fetch('http://127.0.0.1:'+port+'/api/dashboard/'+route,
      {headers:{Authorization:'Bearer '+createSessionForUser(user)}});
    const admin = await (await get('usr_admin_1','overview')).json() as any;
    assert.ok(admin.readiness.seedMarkers > 0);
    const rows = admin.portfolioLedger.filter((r:any)=>r.id==='fac_wc_1');
    assert.equal(rows.length,1);
    assert.equal(rows[0].effective_due_date,'2026-01-10');
    const staff = await (await get('usr_credit_1','overview')).json() as any;
    assert.equal(staff.readiness,undefined);
    assert.deepEqual(staff.portfolioLedger,[]);
    assert.deepEqual(await (await get('usr_credit_1','quick-search?q=Savanna')).json(),{results:[]});
    assert.equal(db.prepare("SELECT count(*) n FROM audit_events WHERE action='QUICK_SEARCH_LOOKUP' AND (correlation_id='Savanna' OR entity_id='Savanna')").get()?.n,0);
    assert.equal((await get('usr_emp_1','overview')).status,403);
  } finally {server.close();}
});

test('Non-calendar roster labels cannot override confirmed salary eligibility', () => {
  const db = setupFreshDb();
  const before = checkSalaryAdvanceEligibility(db,'emp_1',16);
  db.exec(`INSERT INTO employee_roster_periods(id,sme_id,period_label,uploaded_by,status,total_employees,total_net_salary_cents,created_at)
    VALUES('bad_period','sme_1','ZZTEST','QA','CONFIRMED',1,99999999,CURRENT_TIMESTAMP);
    INSERT INTO net_salary_snapshots VALUES('bad_snapshot','sme_1','emp_1','bad_period','ZZTEST',99999999,'ACTIVE','2026-01-01','QA',CURRENT_TIMESTAMP)`);
  assert.equal(checkSalaryAdvanceEligibility(db,'emp_1',16).snapshotId,before.snapshotId);
});

test('Staff eligibility uses an effective confirmed salary and real programme flags', () => {
  const db = setupFreshDb();
  const check = () => checkSalaryAdvanceEligibility(db, 'emp_1', 16);
  assert.equal(check().employerActive,true);
  db.exec("UPDATE smes SET salary_advance_enabled=0 WHERE id='sme_1'");
  assert.equal(check().employerActive,false);
  assert.equal(check().eligible,false);
  db.exec("UPDATE smes SET salary_advance_enabled=1 WHERE id='sme_1'");
  db.exec("UPDATE net_salary_snapshots SET period_label='9999-12' WHERE employee_id='emp_1'");
  db.exec("UPDATE employee_roster_periods SET period_label='9999-12' WHERE sme_id='sme_1'");
  const absent = check();
  assert.equal(absent.snapshotId,null);
  assert.equal(absent.periodLabel,null);
  assert.equal(absent.netSalaryCents,0);
  assert.equal(absent.maximumRequestCents,0);
  assert.equal(absent.eligible,false);
  assert.equal(absent.rosterApproved,false);
});

test('Staff requires matching account, employer and employee before serving any advance screen', async () => {
  const db = setupFreshDb();
  const server = createApp({skipSeed:true}).listen(0,'127.0.0.1');
  await new Promise<void>(resolve => server.once('listening',resolve));
  try {
    const base = 'http://127.0.0.1:' + (server.address() as {port:number}).port + '/api/employee';
    const headers = {Authorization:'Bearer ' + createSessionForUser('usr_emp_1'), 'Content-Type':'application/json'};
    assert.equal((await fetch(base+'/me',{headers})).status,200);
    db.exec("UPDATE users SET sme_id='sme_2' WHERE id='usr_emp_1'");
    assert.equal((await fetch(base+'/me',{headers})).status,403);
    for (const route of ['/ussd','/salary-advance/request']) {
      assert.equal((await fetch(base+route,{headers,method:'POST',body:'{}'})).status,403);
    }
  } finally {server.close();}
});

/** Manual journals are prepared by one person and posted by another: submit, then approve as the checker. */
async function postManualJournalApproved(baseUrl: string, headers: Record<string, string>, body: object) {
  const submitted = await fetch(baseUrl + '/finance/accounting/manual-journal', { method: 'POST', headers, body: JSON.stringify(body) });
  if (submitted.status !== 202) return submitted;
  const { request } = await submitted.json() as { request: { id: string } };
  return fetch(baseUrl + '/finance/accounting/manual-journal/requests/' + request.id + '/decide', {
    method: 'POST', headers: { ...headers, Authorization: 'Bearer ' + checkerToken() }, body: JSON.stringify({ decision: 'APPROVE' }),
  });
}

function seedVerifiedMpsr(db:ReturnType<typeof getDb>, assetId:string) {
  db.prepare(`INSERT INTO documents (id,subject_type,subject_id,doc_type,title,file_name,status,verified_by,uploaded_by,created_at)
    VALUES (?,'COLLATERAL',?,'MPSR_CERTIFICATE','MPSR certificate','mpsr.pdf','VERIFIED','usr_credit_1','usr_finance_1',CURRENT_TIMESTAMP)`).run('doc_mpsr_'+assetId, assetId);
}

function seedFacilityStatement(db:ReturnType<typeof getDb>, facilityId:string, ref:string, direction:string, cents:number, channel = 'BANK_TRANSFER') {
  db.prepare(`INSERT INTO reconciliation_entries (id,statement_ref,channel,direction,value_date,counterparty,amount_cents,match_status,created_at)
    SELECT ?,?,?,?,?,obligor_name,?,'UNMATCHED',CURRENT_TIMESTAMP FROM facilities WHERE id=?`).run(ref,ref,channel,direction,todayNairobiISO(),cents,facilityId);
}

function seedAdvanceSettlement(db:ReturnType<typeof getDb>, advanceId:string) {
  const instruction = db.prepare("SELECT * FROM payment_instructions WHERE source_id=? AND source_type='SALARY_ADVANCE'").get(advanceId)!;
  const ref = 'QA-ADV-'+advanceId;
  db.prepare(`INSERT INTO reconciliation_entries(id,statement_ref,channel,direction,value_date,counterparty,amount_cents,match_status,created_at)
    VALUES (?,?,?,'OUTBOUND',?,?,?,'UNMATCHED',CURRENT_TIMESTAMP)`).run(ref,ref,instruction.channel==='MPESA_B2C'?'MPESA':'BANK_TRANSFER',
      todayNairobiISO(),instruction.account_ref,instruction.amount_cents);
  return settleSalaryAdvance(db,String(instruction.id),ref,'usr_finance_1');
}

test('SA-01: Employee net salary KES 60,000 yields max Salary Advance KES 20,000 (fixed net pay band)', () => {
  const db = setupFreshDb();
  const elig = checkSalaryAdvanceEligibility(db, 'emp_1', 16);
  assert.equal(elig.netSalaryCents, kesToCents(60000));
  assert.equal(elig.salaryLimitCents, kesToCents(20000));
  assert.equal(elig.availableLimitCents, kesToCents(20000));
});

test('Tilil accepts only exact gateway addresses from the local proxy', async () => {
  const {tililGateway}=await import('../src/routes/tililUssd.js');
  const ips=['185.240.51.122','185.240.51.50','197.248.122.31'];
  for (const [i,ip] of ips.entries()) {
    assert.equal(tililGateway('::ffff:127.0.0.1',ip),'tilil-'+(i+1));
    assert.equal(tililGateway('127.0.0.1',ip),'tilil-'+(i+1));
    assert.equal(tililGateway('192.0.2.2',ip),undefined);
  }
  for (const ip of [undefined,'185.240.51.51',ips.join(', '),'::ffff:'+ips[0]]) {
    assert.equal(tililGateway('127.0.0.1',ip),undefined);
  }
});

test('Tilil USSD requires a verified caller, ordered inputs and one confirmation per quote', async (t) => {
  const db=setupFreshDb();
  const server=createApp({skipSeed:true}).listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const port=(server.address() as {port:number}).port;
  const old={...process.env};
  const token='isolated-test-only'.repeat(3);
  const day=(n:number)=>db.prepare("UPDATE config_register SET value=? WHERE key='SA_SIMULATED_DAY_OF_MONTH'").run(String(n));
  const {get}=await import('node:http');
  const call=async(SESSIONID:string,INPUT:string,MSISDN='0714556677',auth=token,status=200,host='app.mkash.co.ke',USSDCODE='*658*3#',realIp='185.240.51.122')=>{
    const q=new URLSearchParams({SESSIONID,INPUT,MSISDN,USSDCODE,NETWORK:'saf'});
    const r=await new Promise<import('node:http').IncomingMessage>((resolve,reject)=>{
      get({hostname:'127.0.0.1',port,path:'/api/ussd/tilil?'+q,
        headers:{host,authorization:'Bearer '+auth,'X-Real-IP':realIp,'X-Forwarded-For':'185.240.51.122'}},resolve).on('error',reject);
    });
    assert.equal(r.statusCode,status);
    assert.equal(r.headers['cache-control'],'no-store');
    let text='';
    for await (const chunk of r) text+=chunk;
    return text;
  };
  try {
    const shared=(id:string,answer:string)=>call(id,answer,undefined,token,200,'app.mkash.co.ke','*658#');
    process.env.TILIL_USSD_ENABLED='false';
    process.env.TILIL_USSD_CHECK_ONLY='true';
    // An obsolete connection-test flag must never expose a simulation.
    await call('check','3',undefined,token,503,'app.mkash.co.ke','*658#');
    assert.equal(db.prepare('SELECT count(*) n FROM ussd_identity_sessions').get()!.n,0);
    t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-17T09:00:00Z')});
    Object.assign(process.env,{NODE_ENV:'production',TILIL_USSD_INPUT:'cumulative',TILIL_USSD_QA_PHONE:'0700000000',
      TILIL_USSD_QA_UNTIL:'2026-12-20T21:00:00Z',TILIL_USSD_REVIEW_ONLY:'true'});
    for (const source of ['', '192.0.2.44', '185.240.51.122, 192.0.2.44']) {
      await call('blocked','3','254700000000','',403,'app.mkash.co.ke','*658#',source);
    }
    for (const source of ['185.240.51.122','185.240.51.50','197.248.122.31']) {
      assert.match(await call('ok','3',undefined,'',200,'app.mkash.co.ke','*658#',source),/Enter your National ID/);
    }
    const {registeredCaller}=await import('../src/domain/ussdServices.js');
    assert.equal(registeredCaller(db,'+254712345678','29884512'),undefined);
    assert.equal(registeredCaller(db,'+254714556677','32445566'),undefined);
    const {withProvenanceActor}=await import('../src/db/provenance.js');
    withProvenanceActor('usr_admin_1',()=>db.exec(`
      INSERT INTO individual_customers (id, full_name, national_id, phone, email, kra_pin, address, business_activity, kyc_status, risk_rating, relationship_manager, status, created_at)
        VALUES ('ind_aabbccddeeff','Example Customer','88001122','+254700000023','check@example.invalid','P000000023Z','Example','Trade','VERIFIED','LOW','Support','ACTIVE',CURRENT_TIMESTAMP);
      INSERT INTO users (id,email,phone,full_name,password_hash,portal,role,individual_id,status,created_at)
        VALUES ('usr_regcheck','check@example.invalid','+254700000023','Example Customer','disabled','CLIENT','INDIVIDUAL_BORROWER','ind_aabbccddeeff','ACTIVE',CURRENT_TIMESTAMP);
    `));
    assert.equal(registeredCaller(db,'+254700000023','88001122')?.owner,'ind_aabbccddeeff');
    // The remaining simulated requests use in-memory fixtures only.
    process.env.NODE_ENV='test';
    const funds=()=>['mpesa_b2c_transactions','payment_instructions','salary_advances','payment_receipts','journals','credit_applications']
      .map(name=>db.prepare('SELECT count(*) n FROM '+name).get()?.n);
    const before=funds();
    const review=(sid:string,answer:string,phone='0714556677')=>call('rev'+sid,answer,phone,'',200,'app.mkash.co.ke','*658#');
    db.exec("UPDATE users SET phone='0700000000' WHERE id='usr_emp_1'");
    for (const id of ['32445566','90000001']){
      await review(id,'3','0700000000');
      assert.match(await review(id,'3*'+id,'0700000000'),/^END Unable/);
    }
    const employee=async(s:string)=>{
      assert.match(await review(s,'3'),/^CON Welcome to MKASH/);
      const menu=await review(s,'3*32445566','254714556677');
      assert.match(menu,/Welcome, Faith!\n1. Access salary advance\n2. Working Capital\n3. Payroll financing/);
      assert.ok(menu.length<=160);
    };
    await employee('changed');
    db.exec("UPDATE sme_employees SET phone='0700000000' WHERE id='emp_1'");
    assert.match(await review('changed','3*32445566*2'),/^END Unable/);
    await review('edit','3','0700000000');
    assert.match(await review('edit','3*32445566','0700000000'),/^END Unable/);
    db.exec("UPDATE sme_employees SET phone='+254714556677' WHERE id='emp_1'");
    await employee('cancel');
    const cancel=(v:string)=>review('cancel','3*32445566*3'+v);
    await cancel('');await cancel('*8000');
    assert.match(await cancel('*8000*2'),/cancelled/);
    await employee('skip');
    assert.match(await review('skip','3*32445566*2*500*1'),/expired/);
    const admin=createSessionForUser('usr_admin_1');
    await employee('working');
    assert.match(await review('working','3*32445566*2'),/1. Apply for Working Capital\n2. Repay Working Capital/);
    assert.match(await review('working','3*32445566*2*2'),/registered borrower/);
    for (const option of ['1','3']){
      await employee(option);
      const step=(v:string)=>review(option,'3*32445566*'+option+v);
      const prefix=option==='1'?'*1':'';
      if (option==='1') assert.match(await step(''),/Employer: Savanna/);
      const amount=option==='1'?'*7000':'*1000';
      assert.match(await step(prefix),option==='1'?/steps of 1000/:/Enter amount/);
      const prompt=await step(prefix+amount);
      assert.match(prompt,/review/i);
      if (option==='1') assert.match(prompt,/Processing fee: KES 700\nNet amount: KES 6,300\nTotal repayment: KES 7,000/);
      const result=await step(prefix+amount+'*1');
      assert.match(result,/Submitted for review/);
      assert.equal(await step(prefix+amount+'*1'),result);
      const cases=await fetch('http://127.0.0.1:'+port+'/api/operations/support-cases',{headers:{Authorization:'Bearer '+admin}});
      const items=(await cases.json() as any).cases.filter((c:any)=>result.includes(c.case_no));
      assert.equal(items.length,1);
      assert.equal(items[0].requester_id,'emp_1');
      assert.equal(items[0].status,'OPEN');
      const event=db.prepare("SELECT * FROM audit_events WHERE entity_id=? AND action='SUPPORT_CASE_CREATED'").get(items[0].id)!;
      assert.equal(event.actor_user_id,'usr_emp_1');
      assert.equal(JSON.parse(String(event.after_json)).amountCents,option==='1'?700000:100000);
      assert.equal(JSON.parse(String(event.after_json)).option,Number(option));
      assert.ok(!JSON.stringify([event,items]).includes('32445566'));
    }
    assert.equal(db.prepare("SELECT count(*) n FROM support_cases WHERE case_no LIKE 'CASE-USSD-%'").get()?.n,2);
    await employee('status');
    await review('status','3*32445566*1');
    assert.match(await review('status','3*32445566*1*2'),/CASE-USSD-.*KES 7,000 \(IN REVIEW\)/);
    const client=(value:string)=>review('client',value,'0712345678');
    await client('3');assert.match(await client('3*29884512'),/Welcome, Amina!/);
    assert.match(await client('3*29884512*1'),/require an active employee/);
    db.exec("UPDATE directors_signatories SET phone='+254722889900' WHERE id='dir_1'");
    const employer=(value:string)=>review('director',value,'0722889900');
    await employer('3');assert.match(await employer('3*24551109'),/Welcome, David!/);
    await employer('3*24551109*3');await employer('3*24551109*3*10000');
    assert.match(await employer('3*24551109*3*10000*1'),/Submitted for review/);
    assert.equal(db.prepare("SELECT requester_id FROM support_cases WHERE portal='SME' AND case_no LIKE 'CASE-USSD-%'").get()?.requester_id,'sme_1');
    assert.deepEqual(funds(),before);
    delete process.env.TILIL_USSD_REVIEW_ONLY;
    t.mock.timers.tick(301000);
    t.mock.timers.reset();
    if(old.NODE_ENV===undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV=old.NODE_ENV;
    delete process.env.TILIL_USSD_QA_PHONE;
    delete process.env.TILIL_USSD_QA_UNTIL;
    delete process.env.TILIL_USSD_CHECK_ONLY;
    await call('off','',undefined,token,503);
    Object.assign(process.env,{TILIL_USSD_ENABLED:'true',TILIL_USSD_TOKEN:token,TILIL_USSD_INPUT:'single',TILIL_USSD_RESPONSE:'plain'});
    for (const portal of ['staff','payroll','sme']) {
      await call('other','',undefined,token,404,portal+'.mkash.co.ke');
    }
    await call('bad','',undefined,'wrong',401);
    const id='32445566';
    const start=async(s:string)=>{
      assert.match(await call(s,''),/^CON Welcome/);
      assert.match(await call(s,id),/^CON Welcome, Faith/);
    };
    assert.match(await shared('wrong','4'),/^END Session expired/);
    assert.match(await shared('split','3'),/^CON Welcome/);
    assert.match(await shared('split',id),/^CON Welcome, Faith/);
    assert.match(await shared('split','0'),/^END Thank/);
    process.env.TILIL_USSD_INPUT='cumulative';
    assert.match(await shared('combined','3'),/^CON Welcome/);
    assert.match(await shared('combined','3*'+id),/^CON Welcome, Faith/);
    assert.match(await shared('combined','3*'+id+'*0'),/^END Thank/);
    process.env.TILIL_USSD_INPUT='single';
    await call('id','');
    assert.match(await call('id','00000000'),/^END Unable/);
    await start('phone');
    assert.match(await call('phone','2','0700000000'),/^END Session expired/);
    await call('phone','1');
    assert.match(await call('phone','2'),/^END Recent Advances/);
    await start('quit');
    assert.match(await call('quit','0'),/^END Thank/);
    day(14);
    await start('window');await call('window','1');
    assert.match(await call('window','1'),/^END Unavailable/);
    day(15);
    await start('changed');
    db.prepare("UPDATE sme_employees SET status='SUSPENDED' WHERE id='emp_1'").run();
    assert.match(await call('changed','1'),/^END Unable/);
    db.prepare("UPDATE sme_employees SET status='ACTIVE' WHERE id='emp_1'").run();
    await start('cancel');await call('cancel','1');
    assert.match(await call('cancel','1'),/Available limit/);
    assert.match(await call('cancel','3000'),/Processing fee/);
    assert.match(await call('cancel','2'),/cancelled/);
    assert.match(await call('cancel','1'),/^END Session expired/);
    const count=()=>Number(db.prepare("SELECT count(*) n FROM salary_advances WHERE employee_id='emp_1' AND channel='USSD'").get()!.n);
    for(const mode of ['single','cumulative']){
      process.env.TILIL_USSD_INPUT=mode;
      if(mode==='cumulative'){
        assert.match(await shared(mode,'3'),/^CON Welcome/);
        assert.match(await shared(mode,'3*'+id),/^CON Welcome, Faith/);
      } else await start(mode);
      if(mode==='cumulative')await shared(mode,'3*'+id+'*1');else await call(mode,'1');
      const before=count();
      const step=(v:string)=>mode==='single'?call(mode,v.split('*').pop()!):shared(mode,'3*'+id+'*1*'+v);
      assert.match(await step('1'),/Available limit/);
      const quote=await step('1*5000');
      assert.match(quote,/Net amount/);
      assert.equal(await step('1*5000'),quote);
      const result=await step('1*5000*1');
      assert.match(result,/^END REQUEST RECEIVED/);
      assert.equal(await step('1*5000*1'),result);
      assert.equal(count(),before+1);
      const ref=result.split('Ref: ')[1].split('\n')[0];
      const evidence=db.prepare(`SELECT p.status, p.amount_cents, a.net_payout_cents, e.actor_user_id
        FROM salary_advances a JOIN payment_instructions p ON p.source_id=a.id
        JOIN audit_events e ON e.entity_id=a.id AND e.action='SALARY_ADVANCE_REQUESTED'
        WHERE a.advance_no=? AND a.employee_id='emp_1'`).all(ref);
      assert.equal(evidence.length,1);
      assert.equal(evidence[0].actor_user_id,'usr_emp_1');
      assert.equal(evidence[0].status,'QUEUED');
      assert.equal(evidence[0].amount_cents,evidence[0].net_payout_cents);
      if(mode==='cumulative'){
        const advance=db.prepare(`SELECT a.*,r.id AS roster,r.status AS roster_status,r.approved_by FROM salary_advances a
          JOIN net_salary_snapshots s ON s.id=a.snapshot_id AND a.employee_id=s.employee_id AND a.sme_id=s.sme_id
          JOIN employee_roster_periods r ON r.id=s.roster_period_id AND r.sme_id=s.sme_id WHERE a.advance_no=?`).get(ref)!;
        assert.equal(advance.roster_status,'CONFIRMED');
        assert.equal(advance.approved_by,'usr_sme1_app');
        assert.equal(advance.processing_fee_cents,50000);
        assert.equal(advance.net_payout_cents,450000);
        const {initiateB2cDisbursement,applyB2cCallback}=await import('../src/domain/mpesaDaraja.js');
        const payout={sourceType:'SALARY_ADVANCE',sourceId:String(advance.id),commandId:'SalaryPayment' as const,
          phone:'0714556677',amountKes:4500,recipientName:String(advance.employee_name),
          actorUserId:'usr_finance_1',actorRole:'FINANCE_TREASURY'};
        const n=()=>db.prepare("SELECT count(*) AS n FROM payment_instructions WHERE source_id=?").get(advance.id)!.n;
        await assert.rejects(initiateB2cDisbursement(db,{...payout,amountKes:1000}),/No matching/);
        await assert.rejects(initiateB2cDisbursement(db,{...payout,phone:'0700000000'}),/No matching/);
        const {transaction:tx}=await initiateB2cDisbursement(db,payout);
        await assert.rejects(initiateB2cDisbursement(db,payout),/No matching/);
        assert.equal(n(),1);
        const cb={conversationId:tx.conversation_id,originatorConversationId:tx.originator_conversation_id,
          resultCode:0,resultDesc:'QA only',mpesaReceiptNo:'TESTSA0925',amountKes:4500};
        applyB2cCallback(db,{...cb,timedOut:true,resultCode:-1});
        assert.throws(()=>applyB2cCallback(db,{...cb,amountKes:924}),/amount mismatch/);
        assert.equal(applyB2cCallback(db,cb).transaction.status,'COMPLETED');
        assert.equal(applyB2cCallback(db,cb).alreadyProcessed,true);
        assert.equal(n(),1);
        const matched=db.prepare("SELECT * FROM reconciliation_entries WHERE statement_ref=?").get(cb.mpesaReceiptNo)!;
        assert.equal(matched.matched_entity_id,tx.instruction_id);
        assert.equal(matched.match_status,'MATCHED');
        assert.equal(matched.amount_cents,450000);
        const {batch,lines}=preparePayrollBatch(db,{smeId:'sme_1',facilityId:'fac_pf_1',periodLabel:'2026-11',
          preparedBy:'usr_sme1_prep',lines:[{employeeId:'emp_1',netSalaryCents:kesToCents(60000)}]});
        assert.deepEqual(JSON.parse(String(lines[0].linked_advance_ids)),[advance.id]);
        assert.equal(lines[0].net_payout_cents,kesToCents(55000));
        const batchId=String(batch!.id);
        approvePayrollBatchBySme(db,{smeId:'sme_1',batchId,approverUserId:'usr_sme1_app'});
        releasePayrollBatch(db,{batchId,siscomApproverUserId:'usr_admin_1',disbursementDateISO:'2026-11-16'});
        const settled=db.prepare('SELECT * FROM salary_advances WHERE id=?').get(advance.id)!;
        assert.equal(settled.settled_via_batch_id,batchId);
        assert.equal(settled.status,'SETTLED_BY_PAYROLL_NETTING');
        const entries=db.prepare(`SELECT j.journal_no,j.source_event_id,sum(l.debit_cents) dr,sum(l.credit_cents) cr,
          sum(CASE WHEN account_code='1210' THEN debit_cents-credit_cents ELSE 0 END) receivable
          FROM journals j JOIN journal_lines l ON l.journal_id=j.id
          WHERE j.source_event_id IN (?,?) AND j.status='POSTED' GROUP BY j.id ORDER BY j.rowid`).all(advance.id,batchId);
        assert.equal(entries.length,2);
        for(const e of entries) assert.equal(e.dr,e.cr);
        assert.deepEqual(entries.map(e=>e.receivable),[500000,-500000]);
        assert.equal(await step('1*5000*1'),result);
        assert.equal(count(),before+1);
        const single=db.prepare("SELECT * FROM salary_advances WHERE employee_id='emp_1' AND status='REQUESTED' AND channel='USSD'").get()!;
        const failed=await initiateB2cDisbursement(db,{...payout,sourceId:String(single.id)});
        applyB2cCallback(db,{conversationId:failed.transaction.conversation_id,resultCode:2001,resultDesc:'Test rejection'});
        assert.equal(db.prepare("SELECT status FROM salary_advances WHERE id=?").get(single.id)!.status,'FAILED');
        assert.equal(db.prepare('SELECT count(*) n FROM journals WHERE source_event_id=?').get(single.id)!.n,0);
        console.log('Tilil test trace',advance.roster,advance.snapshot_id,ref,entries[0].journal_no,batch!.batch_no,entries[1].journal_no,settled.status);
      }
    }
  } finally {
    for (const k of ['NODE_ENV','TILIL_USSD_REVIEW_ONLY','TILIL_USSD_QA_PHONE','TILIL_USSD_QA_UNTIL','TILIL_USSD_CHECK_ONLY','TILIL_USSD_ENABLED','TILIL_USSD_TOKEN','TILIL_USSD_RESPONSE','TILIL_USSD_INPUT']) {
      if(old[k]===undefined) delete process.env[k]; else process.env[k]=old[k];
    }
    server.close();
  }
});

test('USSD confirmation requires the disclosed quote and a replay returns the same request', async () => {
  const db = setupFreshDb();
  db.prepare("UPDATE config_register SET value='16' WHERE key='SA_SIMULATED_DAY_OF_MONTH'").run();
  const server = createApp({skipSeed:true}).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const port = (server.address() as {port:number}).port;
  const token = createSessionForUser('usr_emp_1');
  let sessionId: string | undefined;
  async function step(inputSequence: string, quoteId?: string, nationalId?: string) {
    const response = await fetch(`http://127.0.0.1:${port}/api/employee/ussd`, {
      method:'POST', headers:{Authorization:`Bearer ${token}`, 'Content-Type':'application/json'},
      body:JSON.stringify({inputSequence, quoteId, nationalId, sessionId}),
    });
    assert.equal(response.status, 200);
    return await response.json() as {screen:string; quoteId?:string; sessionId?:string};
  }
  try {
    assert.match((await step('')).screen, /Enter your National ID Number/);
    assert.match((await step('1*1')).screen, /verify your National ID/);
    assert.match((await step('', undefined, '00000000')).screen, /Unable to verify/);
    const employee = db.prepare("SELECT national_id FROM sme_employees WHERE id='emp_1'").get()!;
    const webRequest = async (nationalId: string, channel: string) => fetch(`http://127.0.0.1:${port}/api/employee/salary-advance/request`, {
      method:'POST', headers:{Authorization:`Bearer ${token}`, 'Content-Type':'application/json'},
      body:JSON.stringify({amountKes:3000, nationalId, channel})
    });
    assert.equal((await webRequest('00000000','EMPLOYEE_PORTAL')).status,403);
    assert.equal((await webRequest(String(employee.national_id),'USSD')).status,400);
    assert.equal((await webRequest(String(employee.national_id),'EMPLOYEE_PORTAL')).status,201);
    sessionId = (await step('', undefined, String(employee.national_id))).sessionId;
    assert.ok(sessionId);
    for (const day of [14, 15, 20, 21]) {
      db.prepare("UPDATE config_register SET value=? WHERE key='SA_SIMULATED_DAY_OF_MONTH'").run(String(day));
      assert.match((await step('1*1')).screen, day === 15 || day === 20 ? /Available limit/ : /Unavailable/);
    }
    db.prepare("UPDATE config_register SET value='16' WHERE key='SA_SIMULATED_DAY_OF_MONTH'").run();
    assert.match((await step('1*1*999')).screen, /1,000 steps/);
    const cancelled = await step('1*1*3000');
    assert.match((await step('1*1*3000*2', cancelled.quoteId)).screen, /cancelled/);
    assert.match((await step('1*1*3000*1', cancelled.quoteId)).screen, /review/);
    const quote = await step('1*1*3000');
    assert.ok(quote.quoteId);
    assert.match((await step('1*1*2000*1', quote.quoteId)).screen, /review/);
    assert.match((await step('1*1*3000*1', quote.quoteId)).screen, /REQUEST RECEIVED/);
    assert.match((await step('1*1*3000*1', quote.quoteId)).screen, /already received/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payment_instructions WHERE idempotency_key=?').get(quote.quoteId)?.n, 1);
  } finally {
    server.close();
  }
});

test('Staff salary log requires the employee, employer and period of a confirmed roster', async () => {
  const db = setupFreshDb();
  const server = createApp({ skipSeed:true }).listen(0, '127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  try {
    const port = (server.address() as {port:number}).port, token=createSessionForUser('usr_emp_1');
    async function snapshots() {
      const response = await fetch(`http://127.0.0.1:${port}/api/employee/me`, {headers:{Authorization:`Bearer ${token}`}});
      assert.equal(response.status,200);
      return (await response.json() as {snapshots:Record<string,unknown>[]}).snapshots;
    }
    const [record] = await snapshots();
    assert.equal(record.employee_id,'emp_1');
    assert.equal(record.roster_period_id,'rst_sme1_202611');
    assert.equal(record.approved_by,'usr_sme1_app');
    db.prepare("UPDATE employee_roster_periods SET status='SUBMITTED' WHERE id=?").run(String(record.roster_period_id));
    assert.equal((await snapshots()).length,0);
    db.prepare("UPDATE employee_roster_periods SET status='CONFIRMED',period_label='2026-10' WHERE id=?").run(String(record.roster_period_id));
    assert.equal((await snapshots()).length,0);
  } finally { server.close(); }
});

test('Staff statement links only its employee advance to outbound evidence and the payout journal', async () => {
  const db = setupFreshDb();
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    const advance = requestSalaryAdvance(db, { employeeId:'emp_1', channel:'EMPLOYEE_PORTAL',
      actorUserId:'usr_emp_1', requestedAmountCents:300000, overrideDayOfMonth:16 });
    const token = createSessionForUser('usr_emp_1');
    const port = (server.address() as {port:number}).port;
    async function readHistory() {
      const response = await fetch(`http://127.0.0.1:${port}/api/employee/me`, { headers:{Authorization:`Bearer ${token}`} });
      assert.equal(response.status,200);
      return (await response.json() as {history:Record<string,unknown>[]}).history;
    }
    const before = await readHistory();
    assert.ok(before.every(row => row.employee_id === 'emp_1'));
    assert.equal(before.find(row => row.id === advance.id)?.disbursement_journal_no,null);
    seedAdvanceSettlement(db,String(advance.id));
    const record = (await readHistory()).find(row => row.id === advance.id)!;
    assert.equal(record.status,'DISBURSED');
    assert.equal(record.snapshot_id,advance.snapshot_id);
    assert.equal(record.sme_id,advance.sme_id);
    assert.equal(record.outbound_statement_ref,'QA-ADV-'+advance.id);
    const journal = db.prepare('SELECT journal_no, source_event_id FROM journals WHERE id=?').get(String(record.disbursement_journal_id));
    assert.equal(journal?.source_event_id,advance.id);
    assert.equal(journal?.journal_no,record.disbursement_journal_no);
    // The original seeded payout uses a legacy source event and has no imported statement.
    db.prepare("UPDATE journals SET source_event_id='DISB_SA_SEED_1' WHERE source_module='SALARY_ADVANCE' AND source_event_id='sa_seed_1'").run();
    const admin = createSessionForUser('usr_admin_1');
    const legacy = await fetch(`http://127.0.0.1:${port}/api/employee/me?employeeId=emp_2`, { headers:{Authorization:`Bearer ${admin}`} });
    assert.equal(legacy.status,200);
    const seeded = (await legacy.json() as {history:Record<string,unknown>[]}).history.find(row=>row.id==='sa_seed_1')!;
    assert.ok(seeded.disbursement_journal_no);
    assert.equal(seeded.outbound_statement_ref,null);
  } finally { server.close(); }
});

test('Staff confirmation rejects stale terms and replays a submitted request only once', () => {
  const db = setupFreshDb();
  const elig = checkSalaryAdvanceEligibility(db, 'emp_1', 16);
  const emp = db.prepare("SELECT payout_channel, payout_account FROM sme_employees WHERE id='emp_1'").get()!;
  const quote = {snapshotId: elig.snapshotId!, feeBps: elig.feeBps, payoutDestination: emp.payout_channel + ':' + emp.payout_account};
  const submit = (override: Partial<typeof quote>) => requestSalaryAdvance(db, {
    employeeId: 'emp_1', actorUserId: 'usr_emp_1', channel: 'EMPLOYEE_PORTAL',
    overrideDayOfMonth: 16, requestedAmountCents: 300000, idempotencyKey: 'staff-review-test',
    quote: {...quote, ...override},
  });
  for (const change of [{snapshotId:'old'}, {feeBps:quote.feeBps+1}, {payoutDestination:'changed'}]) {
    assert.throws(() => submit(change), /review again/);
  }
  const advance = submit({});
  assert.equal(submit({}).id, advance.id);
  assert.equal(db.prepare('SELECT id FROM payment_instructions WHERE source_id=?').all(advance.id).length, 1);
});

test('Staff advance requests respect the configured product range and salary cap', () => {
  const db = setupFreshDb();
  db.prepare("UPDATE products SET min_amount_cents=120000, max_amount_cents=500000 WHERE family='SALARY_ADVANCE'").run();
  const eligibility = checkSalaryAdvanceEligibility(db, 'emp_1', 16);
  assert.equal(eligibility.minimumRequestCents, 120000);
  assert.equal(eligibility.maximumRequestCents, 500000);
  const request = (cents: number) => requestSalaryAdvance(db, {
    employeeId: 'emp_1', actorUserId: 'usr_emp_1', channel: 'EMPLOYEE_PORTAL',
    overrideDayOfMonth: 16, requestedAmountCents: cents,
  });
  assert.throws(() => request(119999), /product limits/);
  assert.throws(() => request(500001), /product limits/);
  assert.throws(()=>request(120000),/1,000 steps/);
  assert.deepEqual(eligibility.tierCents,[200000,300000,400000,500000]);
  assert.equal(request(300000).requested_amount_cents, 300000);
});

test('SA-02 & SA-03: Window 15th-20th auto-approves eligible requests and blocks outside window', () => {
  const db = setupFreshDb();
  // Inside window (16th)
  const adv = requestSalaryAdvance(db, {
    employeeId: 'emp_1',
    requestedAmountCents: kesToCents(7000),
    channel: 'EMPLOYEE_PORTAL',
    actorUserId: 'usr_emp_1',
    overrideDayOfMonth: 16,
  }) as { auto_approved: number; processing_fee_cents: number; net_payout_cents: number; status: string };

  assert.equal(adv.auto_approved, 1);
  assert.equal(adv.processing_fee_cents, kesToCents(700)); // 10% of 7,000
  assert.equal(adv.net_payout_cents, kesToCents(6300));
  assert.equal(adv.status, 'REQUESTED');
  assert.equal(adv.provider_ref,null);
  const pi=db.prepare("SELECT * FROM payment_instructions WHERE source_id=?").get(adv.id)!;
  assert.equal(pi.status,'QUEUED');
  assert.equal(db.prepare("SELECT id FROM journals WHERE source_event_id=?").get(adv.id),undefined);
  assert.throws(()=>settleSalaryAdvance(db,String(pi.id),'NO-SOURCE','usr_finance_1'),/outbound statement/);
  seedAdvanceSettlement(db,String(adv.id));
  assert.equal(db.prepare('SELECT status FROM salary_advances WHERE id=?').get(adv.id)!.status,'DISBURSED');
  assert.throws(()=>settleSalaryAdvance(db,String(pi.id),'unused','usr_finance_1'),/queued salary advance/);
  const evidence = db.prepare("SELECT id,matched_entity_id FROM reconciliation_entries WHERE id=?").get('QA-ADV-'+adv.id)!;
  assert.equal(evidence.matched_entity_id,pi.id);
  const trace = db.prepare("SELECT actor_user_id,after_json FROM audit_events WHERE entity_id=? AND action='SALARY_ADVANCE_DISBURSED'").get(adv.id)!;
  assert.equal(trace.actor_user_id,'usr_finance_1');
  assert.equal(JSON.parse(String(trace.after_json)).statementId,evidence.id);


  // Outside window (10th) -> blocked
  assert.throws(
    () =>
      requestSalaryAdvance(db, {
        employeeId: 'emp_1',
        requestedAmountCents: kesToCents(2000),
        channel: 'USSD',
        actorUserId: 'usr_emp_1',
        overrideDayOfMonth: 10,
      }),
    /15th to the 20th/
  );
});

test('SA-04 & SA-05: Fired/Left employee blocks new requests while preserving employer obligor follow-up', () => {
  const db = setupFreshDb();
  // Faith takes KES 10,000 advance
  const requested = requestSalaryAdvance(db, {
    employeeId: 'emp_1',
    requestedAmountCents: kesToCents(10000),
    channel: 'EMPLOYEE_PORTAL',
    actorUserId: 'usr_emp_1',
    overrideDayOfMonth: 17,
  });

  seedAdvanceSettlement(db,String(requested!.id));

  // Employer marks Faith as FIRED
  const res = updateEmployeeStatusWithObligorProtection(db, {
    smeId: 'sme_1',
    employeeId: 'emp_1',
    newStatus: 'FIRED',
    reason: 'Contract ended',
    actorUserId: 'usr_sme1_app',
  });
  assert.equal(res.flaggedAdvancesForEmployerFollowup, 1);

  // New Salary Advance is blocked
  assert.throws(
    () =>
      requestSalaryAdvance(db, {
        employeeId: 'emp_1',
        requestedAmountCents: kesToCents(5000),
        channel: 'EMPLOYEE_PORTAL',
        actorUserId: 'usr_emp_1',
        overrideDayOfMonth: 18,
      }),
    /FIRED/
  );

  // Advance remains linked to employer obligor (sme_1) with follow-up flag
  const advRow = db
    .prepare(`SELECT sme_id, employer_followup_flag, status FROM salary_advances WHERE employee_id = 'emp_1' LIMIT 1`)
    .get() as { sme_id: string; employer_followup_flag: number; status: string };
  assert.equal(advRow.sme_id, 'sme_1');
  assert.equal(advRow.employer_followup_flag, 1);
  assert.equal(advRow.status, 'DISBURSED');
});

test('SA-06, SA-07, PF-01, PF-02, PF-03, PF-07: Payroll batch maker-checker, netting, idempotent partial retry & duplicate recovery guard', () => {
  const db = setupFreshDb();
  const pendingPayroll = () => db.prepare(`SELECT COALESCE(SUM(requested_amount_cents),0) cents FROM ${OPEN_LOAN_DEMAND}
    WHERE product_family='PAYROLL_FINANCING'`).get()?.cents;
  // With a fresh application there is no previously funded or closed facility to exclude.
  db.prepare("UPDATE credit_applications SET product_family='PAYROLL_FINANCING',structure='REVOLVING',status='APPROVED' WHERE id='app_pending_1'").run();
  assert.equal(pendingPayroll(),0);
  db.prepare("INSERT INTO payroll_application_intents(application_id,kind,limit_facility_id) VALUES('app_pending_1','LOAN','fac_pf_1')").run();
  assert.equal(pendingPayroll(),kesToCents(4500000));
  db.prepare("UPDATE credit_applications SET status='DECLINED' WHERE id='app_pending_1'").run();
  assert.equal(pendingPayroll(),0);
  // Seeded emp_2 (Kevin Otieno) has open Salary Advance SA-000001 for KES 10,000.
  const batch = preparePayrollBatch(db, {
    smeId: 'sme_1',
    facilityId: 'fac_pf_1',
    periodLabel: '2026-11',
    preparedBy: 'usr_sme1_prep',
    lines: [
      { employeeId: 'emp_1', netSalaryKes: 60000 } as unknown as { employeeId: string; netSalaryCents: number },
      { employeeId: 'emp_2', netSalaryKes: 48000 } as unknown as { employeeId: string; netSalaryCents: number },
    ].map((x) => ({
      employeeId: x.employeeId,
      netSalaryCents: kesToCents((x as unknown as { netSalaryKes: number }).netSalaryKes),
    })),
  });

  const pb = batch.batch as { id: string; total_net_salary_cents: number; total_sa_deduction_cents: number; total_payout_cents: number; status: string };
  assert.equal(pb.total_net_salary_cents, kesToCents(108000));
  assert.equal(pb.total_sa_deduction_cents, kesToCents(10000));
  assert.equal(pb.total_payout_cents, kesToCents(98000));
  assert.equal(pb.status, 'PREPARED');

  // PF-02: Cannot release unapproved batch
  assert.throws(
    () => releasePayrollBatch(db, { batchId: pb.id, siscomApproverUserId: 'usr_admin_1' }),
    /Employer approval/
  );

  // SME-01: Same preparer cannot approve own batch
  assert.throws(
    () => approvePayrollBatchBySme(db, { smeId: 'sme_1', batchId: pb.id, approverUserId: 'usr_sme1_prep' }),
    /Maker-checker violation/
  );

  // Different SME approver approves batch
  const approved = approvePayrollBatchBySme(db, {
    smeId: 'sme_1',
    batchId: pb.id,
    approverUserId: 'usr_sme1_app',
  });
  assert.equal((approved.batch as { status: string }).status, 'SME_APPROVED');

  // PF-03: Release with simulated failure on emp_2 -> emp_1 PAID, emp_2 FAILED
  assert.equal(pendingPayroll(),Math.round(10800000/0.975));
  const partial = releasePayrollBatch(db, {
    batchId: pb.id,
    siscomApproverUserId: 'usr_admin_1',
    disbursementDateISO: '2026-11-16',
    simulateFailEmployeeIds: ['emp_2'],
  });
  assert.equal((partial.batch as { status: string }).status, 'PARTIALLY_DISBURSED');
  assert.equal(pendingPayroll(),Math.round(10800000/0.975)-Math.round(6000000/0.975));
  const lines1 = partial.lines as Array<{ employee_id: string; payout_status: string; provider_ref: string | null }>;
  const emp1LineBefore = lines1.find((l) => l.employee_id === 'emp_1')!;
  assert.equal(emp1LineBefore.payout_status, 'PAID');
  assert.equal(lines1.find((l) => l.employee_id === 'emp_2')!.payout_status, 'FAILED');

  // Retry batch release -> emp_1 is NOT re-paid, emp_2 succeeds & settles SA-000001
  const retried = releasePayrollBatch(db, {
    batchId: pb.id,
    siscomApproverUserId: 'usr_admin_1',
    disbursementDateISO: '2026-11-16',
  });
  assert.equal((retried.batch as { status: string }).status, 'DISBURSED');
  assert.equal(pendingPayroll(),0);
  const lines2 = retried.lines as Array<{ employee_id: string; payout_status: string; provider_ref: string | null }>;
  assert.equal(lines2.find((l) => l.employee_id === 'emp_1')!.provider_ref, emp1LineBefore.provider_ref);
  assert.equal(lines2.find((l) => l.employee_id === 'emp_2')!.payout_status, 'PAID');

  // SA-07: Presenting sa_seed_1 again in a later employer remittance is detected & blocked
  const remResults = processEmployerSalaryAdvanceRemittance(db, {
    smeId: 'sme_1',
    advanceIds: ['sa_seed_1'],
    channel: 'BANK_TRANSFER',
    externalRef: 'DUP-EFT-999',
    actorUserId: 'usr_finance_1',
  });
  assert.equal(remResults[0].status, 'DUPLICATE_REJECTED');
});

test('PF-04: Payroll Financing maturity engine picks earliest of 30 days, 24th of next month, and day before next payroll', () => {
  // Case A: Disbursed 2026-11-05, next payroll 2026-11-28 -> day before next payroll (2026-11-27) is earliest
  const caseA = calculatePayrollMaturity('2026-11-05', '2026-11-28');
  assert.equal(caseA.constraint30Days, '2026-12-05');
  assert.equal(caseA.constraint24thNextMonth, '2026-12-24');
  assert.equal(caseA.constraintBeforeNextPayroll, '2026-11-27');
  assert.equal(caseA.effectiveDueDate, '2026-11-27');
  assert.equal(caseA.controllingConstraint, 'BEFORE_NEXT_PAYROLL');

  // Case B: Disbursed 2026-10-28, next payroll 2026-11-28 -> 24th of next month (2026-11-24) beats 30d (2026-11-27) and 11-27
  const caseB = calculatePayrollMaturity('2026-10-28', '2026-11-28');
  assert.equal(caseB.effectiveDueDate, '2026-11-24');
  assert.equal(caseB.controllingConstraint, 'BEFORE_25TH_NEXT_MONTH');

  // Case C: Disbursed 2026-11-01, next payroll 2026-12-15 -> 30 days (2026-12-01) is earliest
  const caseC = calculatePayrollMaturity('2026-11-01', '2026-12-15');
  assert.equal(caseC.effectiveDueDate, '2026-12-01');
  assert.equal(caseC.controllingConstraint, 'WITHIN_30_DAYS');
});

test('AFF-01 & AFF-02: Year-1 only configurable 0.25%–1.00% commission on Payroll Overdraft & Salary Advance ONLY, and no accrual without attribution', () => {
  const db = setupFreshDb();
  assert.equal(getCommissionRateForYear(1, 100), 100);
  assert.equal(getCommissionRateForYear(1, 50), 50);
  assert.equal(getCommissionRateForYear(1, 25), 25);
  assert.equal(getCommissionRateForYear(1, 10), 25); // clamped to 0.25% floor
  assert.equal(getCommissionRateForYear(1, 200), 100); // clamped to 1.00% cap
  assert.equal(getCommissionRateForYear(2, 100), 0); // Year 2+ = 0%
  assert.equal(getCommissionRateForYear(3, 100), 0); // Year 3+ = 0%

  // sme_1 activated 2026-02-01 (Year 1 on 2026-11-16): Payroll Overdraft -> accrues 1.00%
  const cPf = accrueCommissionForDisbursement(db, {
    smeId: 'sme_1',
    facilityId: 'fac_pf_1',
    productFamily: 'PAYROLL_FINANCING',
    disbursedPrincipalCents: kesToCents(1000000),
    disbursementDateISO: '2026-11-16',
    actorUserId: 'usr_admin_1',
  }) as { activation_year: number; rate_bps: number; commission_amount_cents: number; product_family: string };
  assert.equal(cPf.activation_year, 1);
  assert.equal(cPf.rate_bps, 100);
  assert.equal(cPf.commission_amount_cents, kesToCents(10000));
  assert.equal(cPf.product_family, 'PAYROLL_FINANCING');

  // Salary Advance in Year 1 at custom 0.50% (50 bps) -> accrues 0.50%
  const cSa = accrueCommissionForDisbursement(db, {
    smeId: 'sme_1',
    facilityId: 'SA-TEST-01',
    productFamily: 'SALARY_ADVANCE',
    disbursedPrincipalCents: kesToCents(200000),
    disbursementDateISO: '2026-11-16',
    customRateBps: 50,
    actorUserId: 'usr_admin_1',
  }) as { activation_year: number; rate_bps: number; commission_amount_cents: number };
  assert.equal(cSa.rate_bps, 50);
  assert.equal(cSa.commission_amount_cents, kesToCents(1000));

  // Working Capital & Digital Infrastructure -> NOT eligible for affiliate commission (returns null)
  const cWc = accrueCommissionForDisbursement(db, {
    smeId: 'sme_1',
    facilityId: 'fac_wc_1',
    productFamily: 'WORKING_CAPITAL',
    disbursedPrincipalCents: kesToCents(1000000),
    disbursementDateISO: '2026-11-16',
    actorUserId: 'usr_admin_1',
  });
  assert.equal(cWc, null);

  const cDi = accrueCommissionForDisbursement(db, {
    smeId: 'sme_1',
    facilityId: 'fac_di_1',
    productFamily: 'DIGITAL_INFRASTRUCTURE',
    disbursedPrincipalCents: kesToCents(1000000),
    disbursementDateISO: '2026-11-16',
    actorUserId: 'usr_admin_1',
  });
  assert.equal(cDi, null);

  // sme_2 activated 2024-09-15 -> Year 2 on 2025-10-01 -> Expired (Year 1 only!) -> returns null
  const cYr2 = accrueCommissionForDisbursement(db, {
    smeId: 'sme_2',
    facilityId: 'fac_pf_2',
    productFamily: 'PAYROLL_FINANCING',
    disbursedPrincipalCents: kesToCents(1000000),
    disbursementDateISO: '2025-10-01',
    actorUserId: 'usr_admin_1',
  });
  assert.equal(cYr2, null);

  // AFF-02: sme_3 has no approved affiliate attribution -> returns null
  const cNoAttr = accrueCommissionForDisbursement(db, {
    smeId: 'sme_3',
    facilityId: 'fac_pf_3',
    productFamily: 'PAYROLL_FINANCING',
    disbursedPrincipalCents: kesToCents(1000000),
    disbursementDateISO: '2026-11-16',
    actorUserId: 'usr_admin_1',
  });
  assert.equal(cNoAttr, null);
});

test('ACC-01: Double-entry General Ledger remains balanced across all operations', () => {
  const db = setupFreshDb();
  requestSalaryAdvance(db, {
    employeeId: 'emp_1',
    requestedAmountCents: kesToCents(10000),
    channel: 'EMPLOYEE_PORTAL',
    actorUserId: 'usr_emp_1',
    overrideDayOfMonth: 16,
  });
  const tb = getTrialBalance(db);
  assert.equal(tb.isBalanced, true);
  assert.ok(tb.totalDebitsCents > 0);
  assert.equal(tb.totalDebitsCents, tb.totalCreditsCents);
});

test('TEN-01 & PF-06 & Employee isolation: HTTP API enforces tenant boundaries and uncleared cheque control', async () => {
  setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const sme2Token = createSessionForUser('usr_sme2_owner');
    const empToken = createSessionForUser('usr_emp_1');
    const sme1ApproverToken = createSessionForUser('usr_sme1_app');

    // TEN-01: SME 2 owner tries to read SME 1 overview -> 403 Forbidden
    const tenResp = await fetch(`${baseUrl}/sme/overview?smeId=sme_1`, {
      headers: { Authorization: `Bearer ${sme2Token}` },
    });
    assert.equal(tenResp.status, 403);

    // Employee Portal isolation: Employee tries to access master facilities -> 403 Forbidden
    const empFacResp = await fetch(`${baseUrl}/credit/facilities`, {
      headers: { Authorization: `Bearer ${empToken}` },
    });
    assert.equal(empFacResp.status, 403);

    // PF-06: SME records Cheque repayment -> PENDING_CLEARING, facility balance does not drop yet
    const facBeforeResp = await fetch(`${baseUrl}/sme/overview`, {
      headers: { Authorization: `Bearer ${sme1ApproverToken}` },
    });
    const facBeforeData = (await facBeforeResp.json()) as {
      facilities: Array<{ id: string; outstanding_principal_cents: number }>;
    };
    const pfFacBefore = facBeforeData.facilities.find((f) => f.id === 'fac_pf_1')!;

    const chqResp = await fetch(`${baseUrl}/sme/repayments/manual`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sme1ApproverToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        facilityId: 'fac_pf_1',
        drawdownId: 'drw_seed_1',
        channel: 'CHEQUE',
        externalRef: 'CHQ-TEST-777',
        amountKes: 100000,
      }),
    });
    assert.equal(chqResp.status, 201);
    const chqData = (await chqResp.json()) as {
      receipt: { clearing_status: string };
      facility: { outstanding_principal_cents: number };
    };
    assert.equal(chqData.receipt.clearing_status, 'PENDING_CLEARING');
    assert.equal(chqData.facility.outstanding_principal_cents, pfFacBefore.outstanding_principal_cents);
  } finally {
    server.close();
  }
});

function buildCompleteScoringInputs(overrides: Partial<AlternativeDataInputs> = {}): AlternativeDataInputs {
  return {
    statementCoverageMonths: 12,
    statementIntegrityConcern: false,
    reconciledWithinTolerance: true,
    excludedTransfersKes: 420_000,
    excludedFinancingKes: 150_000,
    verifiedOperatingInflowsPct: 92,
    repeatableReceiptsPct: 74,
    credibleBusinessCycleEvidence: true,
    recentRevenueTrendPct: 8.5,
    monthlyReceiptCvPct: 16.2,
    peakWindowRepeatPct: 83,
    shortfallMonthsCount: 0,
    topCustomerSharePct: 14,
    liquidityBufferDays: 24,
    debtPaymentConduct: 'CURRENT_TIMELY',
    ttmOperatingReceiptsKes: 28_800_000,
    recurringRevenueEvidenced: true,
    mrrVerifiedKes: 1_900_000,
    monthlyOperatingRevenueKes: 2_400_000,
    monthlyOperatingExpenseKes: 1_560_000,
    existingMonthlyDebtServiceKes: 120_000,
    proposedMonthlyInstalmentKes: 380_000,
    expenseCvPct: 14,
    materialUnexplainedExpenseSpikes: false,
    positiveCashFlowMonths6m: 6,
    expenseVerifiedPct: 93,
    keyPersonContinuityScore: 5,
    managementDelegationScore: 3,
    financialControlsScore: 4,
    supplierResilienceScore: 3,
    registrationComplianceScore: 3,
    legalEligibilityBreach: false,
    crbHistoryBand: 'CLEAN_24M',
    crbCurrentArrearsBand: 'NONE',
    crbDirectorsBand: 'CLEAN',
    crbObligationsConsistent: true,
    crbNoRecentUnresolved24m: true,
    crbUnderActiveDispute: false,
    verifiedYearsOperating: 7.5,
    paymentWindows: [
      { windowId: 1, label: '1st–5th', calendarDays: 5, verifiedReceiptsKes: 620_000, txCount: 44 },
      { windowId: 2, label: '6th–10th', calendarDays: 5, verifiedReceiptsKes: 380_000, txCount: 28 },
      { windowId: 3, label: '11th–15th', calendarDays: 5, verifiedReceiptsKes: 310_000, txCount: 24 },
      { windowId: 4, label: '16th–20th', calendarDays: 5, verifiedReceiptsKes: 260_000, txCount: 19 },
      { windowId: 5, label: '21st–25th', calendarDays: 5, verifiedReceiptsKes: 300_000, txCount: 22 },
      { windowId: 6, label: '26th–Month-End', calendarDays: 5.4, verifiedReceiptsKes: 530_000, txCount: 38 },
    ],
    confidenceComponents: {
      coverageAndRecency: 24,
      sourceProvenance: 19,
      reconciliation: 20,
      transactionClassification: 14,
      crossSourceConsistency: 9,
      identityDocumentConsistency: 9,
    },
    requestedAmountKes: 2_500_000,
    tenorDays: 180,
    isIspTelecom: true,
    ...overrides,
  };
}

test('CS-01, CS-02, CS-03: Policy v1.0 100-pt ceilings, Missing-Data Provisional Rule, Factor 1.6 override, Six-Window & DRR=MRR/30.4', () => {
  // 1. Complete, clean case
  const full = evaluateCreditScorecardV1(buildCompleteScoringInputs());
  assert.equal(full.policy_version, SCORING_POLICY_VERSION);
  assert.equal(full.is_provisional, false);
  assert.equal(full.assessed_max, 100);
  assert.ok(full.policy_score !== null && full.policy_score <= 100 && full.policy_score >= 80);
  assert.equal(full.score_band, 'Strong');
  assert.deepEqual(
    full.category_scores.map((c) => c.maxPoints),
    [40, 25, 20, 10, 5]
  );
  // Category points never exceed ceilings and sum to policy_score
  for (const cat of full.category_scores) {
    assert.ok(cat.points <= cat.maxPoints);
  }
  const catSum = full.category_scores.reduce((s, c) => s + c.points, 0);
  assert.equal(catSum, full.policy_score);

  // Separate Data Confidence Score & Pilot AI PD Gate
  assert.equal(full.data_confidence.score, 95);
  assert.equal(full.data_confidence.band, 'High');
  assert.equal(full.ai_pd_12m.value, null);
  assert.equal(full.ai_pd_12m.status, 'NOT_AVAILABLE');

  // Appendix C DRR = MRR / 30.4 & ARR = MRR * 12 & Six-Window sum reconciliation
  assert.equal(full.financial_metrics.drr_verified_kes, Math.round((1_900_000 / 30.4) * 100) / 100);
  assert.equal(full.financial_metrics.arr_verified_kes, 1_900_000 * 12);
  const windowSum = full.payment_timing.windows.reduce((s, w) => s + w.verifiedReceiptsKes, 0);
  assert.equal(windowSum, full.payment_timing.total_verified_receipts_kes);
  assert.equal(full.payment_timing.peak_payment_window?.windowId, 1);

  // 2. Missing-Data / Provisional Rule: <6 months OR missing factor -> NO rescaling, policy_score = null
  const prov = evaluateCreditScorecardV1(
    buildCompleteScoringInputs({
      statementCoverageMonths: 4,
      topCustomerSharePct: null,
    })
  );
  assert.equal(prov.is_provisional, true);
  assert.equal(prov.policy_score, null);
  assert.ok(prov.assessed_max < 100);
  assert.equal(prov.decision_status, 'PROVISIONAL');
  assert.ok(prov.payment_timing.insufficient_history_warning !== null);

  // 3. Factor 1.6 override: 2+ shortfall months forces 0/5 even when peakWindowRepeatPct = 85
  const shortfall = evaluateCreditScorecardV1(
    buildCompleteScoringInputs({
      peakWindowRepeatPct: 85,
      shortfallMonthsCount: 2,
    })
  );
  const f16 = shortfall.category_scores[0].factors.find((f) => f.code === '1.6');
  assert.equal(f16?.points, 0);
  assert.equal(f16?.exceptionFlag, 'REPEATED_LIQUIDITY_SHORTFALL');
});

test('CS-04: Credit Scorecard HTTP API persists immutable versioned snapshots & human override audit trail', async () => {
  setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const appsResp = await fetch(`${baseUrl}/credit/applications`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(appsResp.status, 200);
    const { applications } = (await appsResp.json()) as { applications: Array<{ id: string }> };
    assert.ok(applications.length > 0);
    const appId = applications[0].id;

    // Initial GET computes Policy v1.0 scorecard
    const getResp = await fetch(`${baseUrl}/credit/applications/${appId}/scorecard`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(getResp.status, 200);
    const initial = (await getResp.json()) as { inputs: AlternativeDataInputs; scorecard: { ai_pd_12m: { status: string } } };
    assert.equal(initial.scorecard.ai_pd_12m.status, 'NOT_AVAILABLE');

    // Save immutable snapshot v1 and v2
    const save1 = await fetch(`${baseUrl}/credit/applications/${appId}/scorecard`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs: buildCompleteScoringInputs() }),
    });
    assert.equal(save1.status, 201);
    const s1 = (await save1.json()) as { version: number; scorecard: { policy_score: number } };
    assert.equal(s1.version, 1);
    assert.ok(s1.scorecard.policy_score >= 80);

    const save2 = await fetch(`${baseUrl}/credit/applications/${appId}/scorecard`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs: buildCompleteScoringInputs({ shortfallMonthsCount: 2 }) }),
    });
    assert.equal(save2.status, 201);
    const s2 = (await save2.json()) as { version: number };
    assert.equal(s2.version, 2);

    // Record human override audit log
    const ovResp = await fetch(`${baseUrl}/credit/applications/${appId}/scorecard/override`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        factorCode: '3.1',
        originalValue: '5 (5/6)',
        correctedValue: '6/6 — verified deputy COO & dual signatory mandate',
        reasonCode: 'VERIFIED_OFFLINE_EVIDENCE',
        rationale: 'Board minutes and bank mandate confirm dual operational authority.',
      }),
    });
    assert.equal(ovResp.status, 201);

    // Re-fetch verifies both versions & override audit record are preserved
    const afterResp = await fetch(`${baseUrl}/credit/applications/${appId}/scorecard`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const afterData = (await afterResp.json()) as {
      currentVersion: number;
      versions: Array<{ version: number }>;
      overrides: Array<{ factor_code: string; reason_code: string }>;
    };
    assert.equal(afterData.currentVersion, 2);
    assert.equal(afterData.versions.length, 2);
    assert.equal(afterData.overrides.length, 1);
    assert.equal(afterData.overrides[0].factor_code, '3.1');
    assert.equal(afterData.overrides[0].reason_code, 'VERIFIED_OFFLINE_EVIDENCE');

    // CS-05: Fully secured products (PAYROLL_FINANCING, SALARY_ADVANCE) are exempt from Alternative-Data Risk Scoring
    const pfAppResp = await fetch(`${baseUrl}/credit/applications`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        borrowerType: 'SME',
        borrowerId: 'sme_1',
        productFamily: 'PAYROLL_FINANCING',
        structure: 'REVOLVING',
        requestedAmountKes: 300_000,
        tenorDays: 30,
        purpose: 'Monthly SME net payroll limit',
      }),
    });
    assert.equal(pfAppResp.status, 201);
    const { application: pfApp } = (await pfAppResp.json()) as {
      application: { id: string; risk_score: number | null; risk_grade: string; affordability_status: string };
    };
    assert.equal(pfApp.risk_score, null);
    assert.equal(pfApp.risk_grade, 'EXEMPT');
    assert.equal(pfApp.affordability_status, 'FULLY_SECURED');

    const pfScoreGet = await fetch(`${baseUrl}/credit/applications/${pfApp.id}/scorecard`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(pfScoreGet.status, 200);
    const pfScoreData = (await pfScoreGet.json()) as { eligible: boolean; scorecard: unknown };
    assert.equal(pfScoreData.eligible, false);
    assert.equal(pfScoreData.scorecard, null);

    const pfScorePost = await fetch(`${baseUrl}/credit/applications/${pfApp.id}/scorecard`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs: buildCompleteScoringInputs() }),
    });
    assert.equal(pfScorePost.status, 400);

    const pfOverridePost = await fetch(`${baseUrl}/credit/applications/${pfApp.id}/scorecard/override`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        factorCode: '1.1',
        originalValue: '0',
        correctedValue: '4',
        reasonCode: 'VERIFIED_OFFLINE_EVIDENCE',
        rationale: 'Should be blocked for fully secured payroll product',
      }),
    });
    assert.equal(pfOverridePost.status, 400);
  } finally {
    server.close();
  }
});

test('PAY-01: Monthly Credit Pricing (Access/Maintenance Fees), Invoices, Reconciliations & Year-1 Commission Payouts', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');

    // 1. Verify Credit Products use monthly rates + Access & Maintenance Fees at 0%
    const prodResp = await fetch(`${baseUrl}/credit/products`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(prodResp.status, 200);
    const { products } = (await prodResp.json()) as {
      products: Array<{
        family: string;
        interest_rate_bps: number;
        interest_period: string;
        fee_bps: number;
        access_fee_bps: number;
        maintenance_fee_bps: number;
      }>;
    };
    const byFam = new Map(products.map((p) => [p.family, p]));
    assert.equal(byFam.get('WORKING_CAPITAL')?.interest_rate_bps, 300);
    assert.equal(byFam.get('DIGITAL_INFRASTRUCTURE')?.interest_rate_bps, 300);
    assert.equal(byFam.get('PAYROLL_FINANCING')?.interest_rate_bps, 350);
    assert.equal(byFam.get('SALARY_ADVANCE')?.interest_rate_bps, 0);
    assert.equal(byFam.get('SALARY_ADVANCE')?.fee_bps, 1000);
    for (const p of products) {
      assert.equal(p.interest_period, 'MONTHLY');
      assert.equal(p.access_fee_bps, 0);
      assert.equal(p.maintenance_fee_bps, 0);
    }

    // 2. Generate Invoice & Record Payment against it -> updates Invoice to PAID & balances GL
    const invResp = await fetch(`${baseUrl}/finance/invoices`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        facilityId: 'fac_wc_1',
        billingPeriod: '2026-12',
        principalDueKes: 200000,
        interestDueKes: 126000,
        processingFeeKes: 0,
        accessFeeKes: 0,
        maintenanceFeeKes: 0,
      }),
    });
    assert.equal(invResp.status, 201);
    const { invoice } = (await invResp.json()) as { invoice: { id: string; total_amount_cents: number } };
    assert.equal(invoice.total_amount_cents, kesToCents(326000));

    const payInvResp = await approveRecordedPayment(await fetch(`${baseUrl}/finance/invoices/${invoice.id}/record-payment`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'BANK_TRANSFER',
        externalRef: 'KCB-INV-MATCH-771',
        amountKes: 326000,
      }),
    }));
    assert.equal(payInvResp.status, 200);
    const paidInv = (await payInvResp.json()) as { invoice: { status: string } };
    assert.equal(paidInv.invoice.status, 'PAID');

    // 3. Reconciliation Import Auto-Matches KCB-INV-MATCH-771 with 0 variance
    const recResp = await fetch(`${baseUrl}/finance/reconciliations/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        statementRef: 'KCB-INV-MATCH-771',
        channel: 'BANK_TRANSFER',
        direction: 'INBOUND',
        counterparty: 'Savanna Fiber Ltd',
        amountKes: 326000,
      }),
    });
    assert.equal(recResp.status, 201);
    const { entry } = (await recResp.json()) as { entry: { match_status: string; variance_cents: number } };
    assert.equal(entry.match_status, 'MATCHED');
    assert.equal(entry.variance_cents, 0);

    // 4. Affiliate rate validation (0.25%–1.00%) & Commission Payout -> Outbound Instruction + Balanced GL
    const badRate = await fetch(`${baseUrl}/affiliate/aff_1/rate`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ commissionRateBps: 150 }),
    });
    assert.equal(badRate.status, 400);

    const goodRate = await fetch(`${baseUrl}/affiliate/aff_1/rate`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ commissionRateBps: 60 }),
    });
    assert.equal(goodRate.status, 200);

    const headers = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };
    const recordPayout = (statementRef?: string) => fetch(`${baseUrl}/affiliate/commissions/com_2/status`, {
      method: 'POST', headers, body: JSON.stringify({ status: 'PAID', statementRef }),
    });
    assert.equal((await recordPayout()).status, 400);
    const statementRef = 'TEST-AFF-PAYMENT';
    const statement = await fetch(`${baseUrl}/finance/reconciliations/import`, {
      method: 'POST', headers: { ...headers, Authorization: 'Bearer ' + checkerToken() }, body: JSON.stringify({
        statementRef, counterparty: 'Samuel Kariuki', direction: 'OUTBOUND', channel: 'MPESA', amountKes: 6500,
      }),
    });
    assert.equal(statement.status, 201);
    const payoutResp = await recordPayout(statementRef);
    assert.equal(payoutResp.status, 200);
    const payoutData = (await payoutResp.json()) as {
      commission: { status: string };
      paymentInstruction: { direction: string; source_type: string; status: string };
    };
    assert.equal(payoutData.commission.status, 'PAID');
    assert.equal(payoutData.paymentInstruction.direction, 'OUTBOUND');
    assert.equal(payoutData.paymentInstruction.source_type, 'AFFILIATE_COMMISSION');
    assert.equal(payoutData.paymentInstruction.status, 'SUCCESS');
    assert.equal((await recordPayout(statementRef)).status,400);
    const salesReport=await (await fetch(baseUrl+'/affiliate/sales/payments',{headers})).json() as any;
    const matched=salesReport.items.find((r:any)=>r.id==='com_2');
    assert.equal(matched.payment_ref,statementRef);assert.ok(matched.journal&&matched.paid_on);

    const tb = getTrialBalance(db);
    assert.equal(tb.isBalanced, true);
  } finally {
    server.close();
  }
});

test('CS-06: Risk Scoring Document Upload, SHA-256 Hashing, CSV Bank/M-Pesa 6-Window Parsing & Review Workflow', async () => {
  setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const authHeader = { Authorization: `Bearer ${adminToken}` };

    // 1. Upload 6-month M-Pesa CSV statement to Working Capital / Digital Infra application
    const sampleCsv = [
      'Date,Description,Credit,Debit,Balance',
      '2026-05-03,Paybill Subscriptions,500000,0,500000',
      '2026-05-24,Payroll & Rent,0,300000,200000',
      '2026-06-04,Paybill Subscriptions,540000,0,740000',
      '2026-06-10,Inter-Account Sweep Own Account,120000,0,860000',
      '2026-06-25,Payroll & Rent,0,320000,540000',
      '2026-07-02,Paybill Subscriptions,560000,0,1100000',
      '2026-07-26,Operating Expense,0,330000,770000',
      '2026-08-05,Paybill Subscriptions,580000,0,1350000',
      '2026-08-25,Operating Expense,0,340000,1010000',
      '2026-09-03,Paybill Subscriptions,610000,0,1620000',
      '2026-09-25,Operating Expense,0,350000,1270000',
      '2026-10-04,Paybill Subscriptions,650000,0,1920000',
      '2026-10-28,Month-End Retainer,250000,0,2170000',
      '2026-10-29,Operating Expense,0,360000,1810000',
    ].join('\n');

    const uploadResp = await fetch(`${baseUrl}/credit/applications/app_pending_1/documents`, {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        docCategory: 'MPESA_STATEMENT',
        title: 'Safaricom Paybill 6m Statement CSV',
        fileName: 'savanna_mpesa_6m.csv',
        mimeType: 'text/csv',
        contentBase64: Buffer.from(sampleCsv, 'utf8').toString('base64'),
        sourceProvenance: 'OFFICIAL_DIGITAL_EXPORT',
      }),
    });
    assert.equal(uploadResp.status, 201);
    const uploaded = (await uploadResp.json()) as {
      document: { id: string; sha256_hash: string; coverage_months: number; review_status: string; has_file: number };
      extractedMetrics: {
        monthsCovered: number;
        excludedTransfersKes: number;
        paymentWindows: Array<{ windowId: number; verifiedReceiptsKes: number }>;
      };
    };
    assert.equal(uploaded.document.has_file, 1);
    assert.equal(uploaded.document.sha256_hash.length, 64);
    assert.equal(uploaded.document.coverage_months, 6);
    assert.equal(uploaded.extractedMetrics.monthsCovered, 6);
    assert.equal(uploaded.extractedMetrics.excludedTransfersKes, 120000);
    assert.equal(uploaded.extractedMetrics.paymentWindows.length, 6);
    assert.ok(uploaded.extractedMetrics.paymentWindows[0].verifiedReceiptsKes > 0);

    // 2. Download / preview streamed file matches uploaded content
    const fileResp = await fetch(
      `${baseUrl}/credit/applications/app_pending_1/documents/${uploaded.document.id}/file`,
      { headers: authHeader }
    );
    assert.equal(fileResp.status, 200);
    const downloadedText = await fileResp.text();
    assert.equal(downloadedText, sampleCsv);

    // 3. Review workflow: mark VERIFIED
    const revResp = await fetch(
      `${baseUrl}/credit/applications/app_pending_1/documents/${uploaded.document.id}/review`,
      {
        method: 'PATCH',
        headers: { Authorization: 'Bearer ' + checkerToken(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ reviewStatus: 'VERIFIED', reviewNotes: 'Matches Safaricom portal export' }),
      }
    );
    assert.equal(revResp.status, 200);
    const reviewed = (await revResp.json()) as { document: { review_status: string } };
    assert.equal(reviewed.document.review_status, 'VERIFIED');

    // 4. Scorecard endpoint includes uploaded documents + linked borrower KYC documents
    const scResp = await fetch(`${baseUrl}/credit/applications/app_pending_1/scorecard`, { headers: authHeader });
    const scData = (await scResp.json()) as { documents: Array<{ id: string }>; kycDocuments: Array<{ id: string }> };
    assert.ok(scData.documents.some((d) => d.id === uploaded.document.id));
    assert.ok(scData.kycDocuments.length >= 2);

    // 5. Verified evidence is kept: deleting it is refused (reject it instead)
    const delResp = await fetch(
      `${baseUrl}/credit/applications/app_pending_1/documents/${uploaded.document.id}`,
      { method: 'DELETE', headers: authHeader }
    );
    assert.equal(delResp.status, 409);
  } finally {
    server.close();
  }
});

test('INV-02: Full Custom Multi-Line Invoice Generation, Email/WhatsApp/SMS/Link Sharing & Public Invoice Lookup', async () => {
  setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const authHeader = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. Generate a custom multi-line SME invoice
    const createResp = await fetch(`${baseUrl}/finance/invoices`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        obligorType: 'SME',
        obligorId: 'sme_1',
        productFamily: 'DIGITAL_INFRASTRUCTURE',
        billingPeriod: '2026-12',
        dueDate: '2026-12-20',
        lineItems: [
          { description: 'Cross-Connect Structuring & Valuation Fee', quantity: 1, unitPriceKes: 75000 },
          { description: 'Monthly Rack Colocation Monitoring', quantity: 2, unitPriceKes: 15000 },
        ],
        status: 'DRAFT',
        notes: 'Payable via M-Pesa Paybill 4092811',
      }),
    });
    assert.equal(createResp.status, 201);
    const { invoice } = (await createResp.json()) as {
      invoice: { id: string; share_token: string; total_amount_cents: number; recipient_email: string; recipient_phone: string; status: string };
    };
    assert.ok(invoice.share_token.startsWith('rcinv_'));
    assert.equal(invoice.total_amount_cents, kesToCents(105000));
    assert.equal(invoice.recipient_email, 'approver@savannafiber.co.ke');
    assert.equal(invoice.recipient_phone, '+254722889900');
    assert.equal(invoice.status, 'DRAFT');

    // 2. Share via WhatsApp, Email, SMS, and Direct Link (also promotes DRAFT -> ISSUED)
    const waShare = await fetch(`${baseUrl}/finance/invoices/${invoice.id}/share`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ channel: 'WHATSAPP', origin: 'http://localhost:4000' }),
    });
    assert.equal(waShare.status, 201);
    const waData = (await waShare.json()) as { shareUrl: string; whatsappUrl: string; invoice: { status: string; share_count: number } };
    assert.equal(waData.shareUrl, `http://localhost:4000/invoice/${invoice.share_token}`);
    assert.ok(waData.whatsappUrl.startsWith('https://wa.me/254722889900?text='));
    assert.equal(waData.invoice.status, 'ISSUED');
    assert.equal(waData.invoice.share_count, 1);

    const emailShare = await fetch(`${baseUrl}/finance/invoices/${invoice.id}/share`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ channel: 'EMAIL', origin: 'http://localhost:4000' }),
    });
    assert.equal(emailShare.status, 201);
    const emailData = (await emailShare.json()) as { mailtoUrl: string };
    assert.ok(emailData.mailtoUrl.startsWith('mailto:approver%40savannafiber.co.ke?'));
    const gated=decodeURIComponent(emailData.mailtoUrl);
    assert.ok(!gated.includes(invoice.share_token));
    const key=gated.match(/email-invoice#([a-f0-9]{64})/)![1];
    const rejected=await fetch(baseUrl+'/public/email-invoice',{method:'POST',headers:authHeader,body:JSON.stringify({token:key})});
    assert.equal(rejected.status,400);

    const smsShare = await fetch(`${baseUrl}/finance/invoices/${invoice.id}/share`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ channel: 'SMS', origin: 'http://localhost:4000' }),
    });
    assert.equal(smsShare.status, 201);
    const smsData = (await smsShare.json()) as { smsUrl: string };
    assert.ok(smsData.smsUrl.startsWith('sms:%2B254722889900?body='));

    const linkShare = await fetch(`${baseUrl}/finance/invoices/${invoice.id}/share`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ channel: 'LINK', origin: 'http://localhost:4000' }),
    });
    assert.equal(linkShare.status, 201);
    const linkData = (await linkShare.json()) as { invoice: { share_count: number } };
    assert.equal(linkData.invoice.share_count, 4);

    // 3. Unauthenticated public invoice lookup by share_token returns branded invoice & Paybill details
    const pubResp = await fetch(`${baseUrl}/public/invoices/${invoice.share_token}`);
    assert.equal(pubResp.status, 200);
    const pubData = (await pubResp.json()) as {
      invoice: { total_amount_cents: number; line_items: Array<{ description: string }> };
      paymentInstructions: { mpesaPaybill: string };
    };
    assert.equal(pubData.invoice.total_amount_cents, kesToCents(105000));
    assert.equal(pubData.invoice.line_items.length, 2);
    assert.equal(pubData.paymentInstructions.mpesaPaybill, '4092811');
  } finally {
    server.close();
  }
});

test('COL-01: Collections PAR Ageing, PTP Settlement, WhatsApp Reminders, CBK 30-Day CRB Notice, Dispute Hold & Balanced Provision/Write-Off', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const authHeader = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. GET /collections computes PAR ageing & CBK 20% provision for fac_wc_2 (35 DPD, KES 1,450,000)
    db.prepare("UPDATE invoices SET due_date = ? WHERE id = 'inv_seed_4'").run(addCalendarDaysISO(todayNairobiISO(), -35));
    const colResp = await fetch(`${baseUrl}/finance/collections`, { headers: authHeader });
    assert.equal(colResp.status, 200);
    const col = (await colResp.json()) as {
      overdueFacilities: Array<{ id: string; par_bucket: string; cbk_provision_rate_pct: number; recommended_provision_cents: number }>;
      portfolioSummary: { totalParCents: number; buckets: Array<{ key: string; count: number }> };
    };
    const wc2 = col.overdueFacilities.find((f) => f.id === 'fac_wc_2')!;
    assert.equal(wc2.par_bucket, 'SUBSTANDARD_31_60');
    assert.equal(wc2.cbk_provision_rate_pct, 20);
    assert.equal(wc2.recommended_provision_cents, kesToCents(290000));

    // 2. Log WhatsApp Reminder -> returns wa.me link
    const remResp = await fetch(`${baseUrl}/finance/collections/actions`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        facilityId: 'fac_wc_2',
        actionType: 'WHATSAPP_REMINDER',
        channel: 'WHATSAPP',
        recipient: '+254711223344',
        outcome: 'REMINDER_SENT',
        notes: 'Sent 35-DPD demand reminder',
      }),
    });
    assert.equal(remResp.status, 201);
    const remData = (await remResp.json()) as { dispatch: { whatsappUrl: string } };
    assert.ok(remData.dispatch.whatsappUrl.startsWith('https://wa.me/254711223344?text='));

    // 3. Create PTP & Settle as KEPT with direct payment -> reduces facility outstanding & keeps GL balanced
    const ptpResp = await fetch(`${baseUrl}/finance/collections/ptps`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        facilityId: 'fac_wc_2',
        promisedAmountKes: 250000,
        promisedDate: '2026-11-26',
        expectedChannel: 'BANK_TRANSFER',
      }),
    });
    assert.equal(ptpResp.status, 201);
    const { ptp } = (await ptpResp.json()) as { ptp: { id: string } };

    seedFacilityStatement(db, 'fac_wc_2', 'KCB-PTP-SETTLE-01', 'INBOUND', 25000000);
    const settlePtp = await approveRecordedPayment(await fetch(`${baseUrl}/finance/collections/ptps/${ptp.id}/status`, {
      method: 'PATCH',
      headers: authHeader,
      body: JSON.stringify({
        status: 'KEPT',
        recordPayment: true,
        paidAmountKes: 250000,
        channel: 'BANK_TRANSFER',
        externalRef: 'KCB-PTP-SETTLE-01',
      }),
    }));
    assert.equal(settlePtp.status, 200);
    const facAfterPtp = db.prepare(`SELECT outstanding_principal_cents FROM facilities WHERE id = 'fac_wc_2'`).get() as {
      outstanding_principal_cents: number;
    };
    assert.equal(facAfterPtp.outstanding_principal_cents, kesToCents(1200000));

    // 4. Open 30-Day CBK CRB Notice with Dispute Hold -> blocks Write-Off (400), then Book Provision (5030/1290)
    const caseResp = await fetch(`${baseUrl}/finance/collections/cases`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        facilityId: 'fac_wc_2',
        stage: 'CRB_30DAY_NOTICE',
        crbDisputeHold: true,
        notes: 'Borrower raised invoice dispute; Reg 40 hold active',
      }),
    });
    assert.equal(caseResp.status, 201);
    const { caseItem } = (await caseResp.json()) as {
      caseItem: { crb_notice_expiry_date: string; crb_dispute_hold: number };
    };
    assert.ok(caseItem.crb_notice_expiry_date);
    assert.equal(caseItem.crb_dispute_hold, 1);

    const blockedWo = await fetch(`${baseUrl}/finance/collections/cases/fac_wc_2/write-off`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ rationale: 'Attempt write-off while dispute hold active' }),
    });
    assert.equal(blockedWo.status, 400);

    const provResp = await fetch(`${baseUrl}/finance/collections/cases/fac_wc_2/provision`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ amountKes: 240000, reason: 'Substandard 20% CBK provision' }),
    });
    assert.equal(provResp.status, 201);

    // 5. Generate shareable Employer Follow-up Recovery Invoice for sa_seed_1
    const empInvResp = await fetch(`${baseUrl}/finance/collections/employer-followup/invoice`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ salaryAdvanceId: 'sa_seed_1' }),
    });
    assert.equal(empInvResp.status, 201);
    const { invoice: empInv } = (await empInvResp.json()) as { invoice: { share_token: string; total_amount_cents: number } };
    assert.ok(empInv.share_token.startsWith('rcinv_'));
    assert.equal(empInv.total_amount_cents, kesToCents(10000));

    // GL remains 100% balanced across recovery, provision & invoicing
    const tb = getTrialBalance(db);
    assert.equal(tb.isBalanced, true);
  } finally {
    server.close();
  }
});

test('OPS-01: Operations Control Tower — SLA Work Queues, 4-Eyes Approvals, Live Exceptions & Daily EOD Runbook Sign-Off', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const authHeader = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. Command center returns KPI summary, approvals, exceptions & 7 live controls
    const ccResp = await fetch(`${baseUrl}/operations/command-center`, { headers: authHeader });
    assert.equal(ccResp.status, 200);
    const cc = (await ccResp.json()) as {
      summary: { openTasks: number; pendingApprovalsCount: number; controlsTotalCount: number; signedOffToday: boolean; approvalsValueCents: number; exceptionsValueCents: number };
      workItems: Array<{ id: string; nav_target: string; sla_state: string }>;
      officerWorkload: Array<{ officer: string; activeCount: number }>;
      approvalsValueCents: number;
      recentCheckerDecisions: any[];
      approvals: { pendingCheques: any[]; creditApplications: any[]; accruedCommissions: any[] };
      exceptions: { reconciliationBreaks: any[]; expiryWatchlist: any[] };
      controls: Array<{ key: string; status: string }>;
    };
    assert.ok(cc.workItems.length >= 3);
    assert.ok(Array.isArray(cc.officerWorkload) && cc.officerWorkload.length >= 1);
    assert.ok(cc.approvalsValueCents >= 0);
    assert.ok(Array.isArray(cc.recentCheckerDecisions));
    assert.ok(cc.approvals.pendingCheques.length >= 1);
    assert.ok(cc.approvals.creditApplications.length >= 1);
    assert.ok(cc.exceptions.reconciliationBreaks.length >= 1);
    assert.ok(cc.exceptions.expiryWatchlist.length >= 1);
    assert.equal(cc.controls.length, 7);
    assert.equal(cc.controls.find((c) => c.key === 'GL_BALANCE')?.status, 'PASS');

    // 2. Create operational task with SLA & log note + escalate + resolve
    const createResp = await fetch(`${baseUrl}/operations/work-items`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        queueType: 'RECONCILIATION_EXCEPTION',
        title: 'Investigate M-Pesa Paybill suspense KES 145,000',
        description: 'Contact remitter 0722***911 and allocate to facility',
        entityType: 'RECONCILIATION',
        entityId: 'rec_seed_2',
        priority: 'HIGH',
        assignedRole: 'FINANCE_TREASURY',
        assignedTo: 'Catherine Muthoni',
        slaHours: 12,
      }),
    });
    assert.equal(createResp.status, 201);
    const { workItem: created } = (await createResp.json()) as { workItem: { id: string; sla_state: string; notes: any[] } };
    assert.equal(created.sla_state, 'DUE_SOON');
    assert.equal(created.notes.length, 1);

    const missingSource = await fetch(`${baseUrl}/operations/work-items`, {
      method: 'POST', headers: authHeader,
      body: JSON.stringify({ title: 'Invalid linked facility', entityType: 'FACILITY', entityId: 'missing-source' }),
    });
    assert.equal(missingSource.status, 400);
    const undocumentedExtension = await fetch(`${baseUrl}/operations/work-items/${created.id}`, {
      method: 'PATCH', headers: authHeader, body: JSON.stringify({ extendSlaHours: 12 }),
    });
    assert.equal(undocumentedExtension.status, 400);
    const patchResp = await fetch(`${baseUrl}/operations/work-items/${created.id}`, {
      method: 'PATCH',
      headers: authHeader,
      body: JSON.stringify({ status: 'ESCALATED', priority: 'CRITICAL', comment: 'Escalated before EOD cut-off' }),
    });
    assert.equal(patchResp.status, 200);
    const patched = (await patchResp.json()) as { workItem: { status: string; priority: string; notes: any[] } };
    assert.equal(patched.workItem.status, 'ESCALATED');
    assert.equal(patched.workItem.priority, 'CRITICAL');
    assert.ok(patched.workItem.notes.length >= 2);

    const noteResp = await fetch(`${baseUrl}/operations/work-items/${created.id}/notes`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ body: 'Confirmed sender via Safaricom Paybill portal' }),
    });
    assert.equal(noteResp.status, 201);

    const resResp = await fetch(`${baseUrl}/operations/work-items/${created.id}/resolve`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ resolutionNotes: 'Allocated to Savanna Fiber WC facility and cleared suspense' }),
    });
    assert.equal(resResp.status, 200);
    const resolved = (await resResp.json()) as { workItem: { status: string; sla_state: string; resolution_notes: string } };
    assert.equal(resolved.workItem.status, 'RESOLVED');
    assert.equal(resolved.workItem.sla_state, 'RESOLVED');
    assert.ok(resolved.workItem.resolution_notes.includes('cleared suspense'));

    // 3. Sign off Daily EOD Control Pack -> flips signedOffToday = true
    const controlPayload = await (await fetch(baseUrl + '/operations/command-center', { headers: authHeader })).json() as {
      eodChecklist: string[];
    };
    const reviewed = controlPayload.eodChecklist.map(label => ({ label, checked: true }));
    const before = db.prepare('SELECT COUNT(*) AS n FROM ops_runbook_runs').get()?.n;
    for (const invalid of [[], reviewed.slice(1), reviewed.map((item, i) => ({ ...item, checked: i !== 0 }))]) {
      const rejected = await fetch(baseUrl + '/operations/runbooks/sign-off', {
        method: 'POST', headers: authHeader, body: JSON.stringify({ manualChecklist: invalid, remarks: 'Review in progress' }),
      });
      assert.equal(rejected.status, 400);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ops_runbook_runs').get()?.n, before);
    const eodResp = await fetch(`${baseUrl}/operations/runbooks/sign-off`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        manualChecklist: reviewed,
        remarks: 'All EOD controls verified cleanly.',
      }),
    });
    assert.equal(eodResp.status, 201);
    const eod = (await eodResp.json()) as { runbook: { run_no: string; checks: any[] } };
    assert.ok(eod.runbook.run_no.startsWith('EOD-'));
    assert.equal(eod.runbook.checks.length, 7);

    // 4. SLA extension (+24h) on a work item & in-place reconciliation variance resolution
    const slaTarget = cc.workItems[0];
    const extResp = await fetch(`${baseUrl}/operations/work-items/${slaTarget.id}`, {
      method: 'PATCH',
      headers: authHeader,
      body: JSON.stringify({ extendSlaHours: 24, comment: 'Provider evidence due tomorrow' }),
    });
    assert.equal(extResp.status, 200);
    const extJson = (await extResp.json()) as { workItem: { sla_due_at: string; notes: Array<{ body: string }> } };
    assert.ok(extJson.workItem.notes.some((n) => n.body.includes('+24h')));

    const firstBreak = cc.exceptions.reconciliationBreaks[0];
    const reconRes = await fetch(`${baseUrl}/operations/exceptions/resolve-recon`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        reconciliationId: firstBreak.id,
        matchedRef: 'RCP-OPS-TEST-01',
        resolutionNotes: 'Verified sender bank trace and matched suspense variance',
      }),
    });
    assert.equal(reconRes.status, 200);
    const reconJson = (await reconRes.json()) as { reconciliation: { match_status: string; matched_ref: string } };
    assert.equal(reconJson.reconciliation.match_status, 'RESOLVED');
    assert.equal(reconJson.reconciliation.matched_ref, 'RCP-OPS-TEST-01');

    const ccAfter = (await (await fetch(`${baseUrl}/operations/command-center`, { headers: authHeader })).json()) as {
      summary: { signedOffToday: boolean };
      recentCheckerDecisions: Array<{ action: string }>;
    };
    assert.equal(ccAfter.summary.signedOffToday, true);
    assert.ok(ccAfter.recentCheckerDecisions.some((d) => d.action === 'RECON_BREAK_RESOLVED'));
  } finally {
    server.close();
  }
});

test('AST-01: Collateral Hub — FSV Haircut Math, Non-Assignable Exclusion, MPSR Perfection, Revaluation, Inspection & Release Guardrail', async () => {
  setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const authHeader = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. Register new hardware collateral linked to active facility fac_wc_1 (KES 4,000,000 OMV, 25% haircut -> KES 3,000,000 FSV)
    const createResp = await fetch(`${baseUrl}/credit/assets`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        smeId: 'sme_1',
        facilityId: 'fac_wc_1',
        assetCategory: 'NETWORK_EQUIPMENT',
        title: 'Juniper MX480 Edge Routers (2 Units)',
        identifierOrSerial: 'JNPR-MX480-0092',
        valuationKes: 4000000,
        haircutPct: 25,
        pledgeableLegalStatus: 'LEGAL_REVIEW_PENDING',
        location: 'Savanna Fiber NOC, Westlands',
      }),
    });
    assert.equal(createResp.status, 201);
    const { asset: created } = (await createResp.json()) as { asset: { id: string; fsv_cents: number } };
    assert.equal(created.fsv_cents, kesToCents(3000000));

    // 2. Perfect legal status & record eCitizen MPSR registration number (needs a verified certificate first)
    const blockedPerf = await fetch(`${baseUrl}/credit/assets/${created.id}`, { method: 'PATCH', headers: authHeader,
      body: JSON.stringify({ pledgeableLegalStatus: 'PLEDGEABLE_PERFECTED', mpsrRegNo: 'MPSR-KE-2026-99102' }) });
    assert.equal(blockedPerf.status, 409);
    seedVerifiedMpsr(getDb(), created.id);
    const perfResp = await fetch(`${baseUrl}/credit/assets/${created.id}`, {
      method: 'PATCH',
      headers: authHeader,
      body: JSON.stringify({
        pledgeableLegalStatus: 'PLEDGEABLE_PERFECTED',
        mpsrRegNo: 'MPSR-KE-2026-99102',
        insurancePolicy: 'JUB-NET-2026-11',
        insuranceExpiryDate: '2027-11-30',
      }),
    });
    assert.equal(perfResp.status, 200);

    // A revaluation and its evidence must either both persist or both roll back.
    const collateralDb = getDb();
    collateralDb.exec(`CREATE TEMP TRIGGER qa_interrupt_collateral_audit BEFORE INSERT ON audit_events
      WHEN NEW.action = 'COLLATERAL_REVALUED' BEGIN SELECT RAISE(ABORT, 'Test interruption'); END`);
    try {
      const interrupted = await fetch(`${baseUrl}/credit/assets/${created.id}/revalue`, {
        method: 'POST', headers: authHeader,
        body: JSON.stringify({ valuationKes: 4800000, haircutPct: 20, valuerName: 'Regent Valuers Kenya' }),
      });
      assert.equal(interrupted.status, 500);
      assert.equal(collateralDb.prepare('SELECT valuation_cents FROM assets_collateral WHERE id=?').get(created.id)?.valuation_cents, kesToCents(4000000));
      assert.equal(collateralDb.prepare("SELECT id FROM collateral_events WHERE asset_id=? AND event_type='REVALUATION'").get(created.id), undefined);
    } finally {
      collateralDb.exec('DROP TRIGGER qa_interrupt_collateral_audit');
    }

    const duplicateAsset = await fetch(`${baseUrl}/credit/assets`, {
      method: 'POST', headers: authHeader, body: JSON.stringify({ smeId: 'sme_1', assetCategory: 'NETWORK_EQUIPMENT', identifierOrSerial: 'jnpr-mx480-0092', title: 'Duplicate pledge', valuationKes: 4000000 }),
    });
    assert.equal(duplicateAsset.status, 409);
    assert.equal((await fetch(`${baseUrl}/credit/assets/${created.id}/revalue`, {
      method: 'POST', headers: authHeader, body: JSON.stringify({ valuationKes: 4800000 }),
    })).status, 400);

    // 3. Revalue asset (KES 4,800,000 OMV, 20% haircut -> KES 3,840,000 FSV)
    const revResp = await fetch(`${baseUrl}/credit/assets/${created.id}/revalue`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ valuationKes: 4800000, haircutPct: 20, valuerName: 'Regent Valuers Kenya' }),
    });
    assert.equal(revResp.status, 200);
    const { asset: revalued } = (await revResp.json()) as { asset: { fsv_cents: number } };
    assert.equal(revalued.fsv_cents, kesToCents(3840000));

    // 4. Log physical site inspection & attach MPSR document
    const inspResp = await fetch(`${baseUrl}/credit/assets/${created.id}/inspect`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ inspectionStatus: 'VERIFIED', notes: 'Both MX480 serial plates sighted intact.' }),
    });
    assert.equal(inspResp.status, 200);

    const docResp = await fetch(`${baseUrl}/credit/assets/${created.id}/documents`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ docType: 'MPSR_CERTIFICATE', title: 'MPSR Certificate', fileName: 'mpsr_99102.pdf' }),
    });
    assert.equal(docResp.status, 201);
    const metadata = await docResp.json() as { document: { id: string; status: string } };
    assert.equal(metadata.document.status, 'PENDING');
    const verifyMetadata = await fetch(`${baseUrl}/crm/kyc/documents/${metadata.document.id}/verify`, {
      method: 'POST', headers: { ...authHeader, Authorization: 'Bearer ' + checkerToken() }, body: JSON.stringify({ status: 'VERIFIED' }),
    });
    assert.equal(verifyMetadata.status, 400);
    const fileBase64 = Buffer.from('seeded MPSR evidence').toString('base64');
    const stored = await fetch(`${baseUrl}/credit/assets/${created.id}/documents`, {
      method: 'POST', headers: authHeader,
      body: JSON.stringify({ docType: 'MPSR_CERTIFICATE', title: 'Registration evidence', fileName: 'certificate.txt', fileBase64 }),
    });
    assert.equal(stored.status, 201);
    const { document } = await stored.json() as { document: { id: string; status: string; verified_by: string | null } };
    assert.equal(document.status, 'PENDING');
    assert.equal(document.verified_by, null);
    const download = await fetch(`${baseUrl}/credit/assets/${created.id}/documents/${document.id}/file`, { headers: authHeader });
    assert.equal(download.status, 200);
    assert.equal(((await download.json()) as { fileBase64: string }).fileBase64, fileBase64);
    const wrongAsset = await fetch(`${baseUrl}/credit/assets/ast_1/documents/${document.id}/file`, { headers: authHeader });
    assert.equal(wrongAsset.status, 404);

    // 5. Verify GET /credit/assets excludes NON_ASSIGNABLE_CONTRACTUAL_RIGHT from FSV & computes LTV coverage
    const listResp = await fetch(`${baseUrl}/credit/assets`, { headers: authHeader });
    assert.equal(listResp.status, 200);
    const data = (await listResp.json()) as {
      assets: Array<{ id: string; fsv_cents: number; pledgeable_legal_status: string; events: any[]; documents: any[] }>;
      facilityCoverage: Array<{ id: string; perfectedFsvCents: number; ltvPct: number | null }>;
      summary: {
        mpsrPerfectedCount: number;
        verifiedInspectionCount: number;
        netSecurityBufferCents: number;
      };
    };
    const ispLicence = data.assets.find((a) => a.id === 'ast_2')!;
    assert.equal(ispLicence.pledgeable_legal_status, 'NON_ASSIGNABLE_CONTRACTUAL_RIGHT');
    assert.equal(ispLicence.fsv_cents, 0);

    const enrichedCreated = data.assets.find((a) => a.id === created.id)!;
    assert.ok(enrichedCreated.events.length >= 4);
    assert.equal(enrichedCreated.documents.length, 3); // two uploaded + the verified MPSR certificate

    assert.ok(data.summary.mpsrPerfectedCount >= 1);
    assert.ok(data.summary.verifiedInspectionCount >= 1);
    assert.equal(typeof data.summary.netSecurityBufferCents, 'number');

    const wc1Cov = data.facilityCoverage.find((f) => f.id === 'fac_wc_1')!;
    assert.equal(wc1Cov.perfectedFsvCents, kesToCents(3840000));
    assert.ok(wc1Cov.ltvPct !== null && wc1Cov.ltvPct > 0);

    // 6. Release guardrail blocks discharge while fac_wc_1 has outstanding balance unless forceOverride = true
    const blockedRel = await fetch(`${baseUrl}/credit/assets/${created.id}/release`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ reason: 'Early release without override' }),
    });
    assert.equal(blockedRel.status, 400);

    const overrideRel = await fetch(`${baseUrl}/credit/assets/${created.id}/release`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ reason: 'Credit Committee approved collateral substitution', forceOverride: true }),
    });
    // Early release on an owed loan is a request; the same person cannot confirm it.
    assert.equal(overrideRel.status, 202);
    const sameAgain = await fetch(`${baseUrl}/credit/assets/${created.id}/release`, {
      method: 'POST', headers: authHeader, body: JSON.stringify({ reason: 'Confirming my own request', forceOverride: true }),
    });
    assert.equal(sameAgain.status, 409);
    assert.equal(getDb().prepare('SELECT status FROM assets_collateral WHERE id = ?').get(created.id)?.status, 'ACTIVE');
    const confirmRel = await fetch(`${baseUrl}/credit/assets/${created.id}/release`, {
      method: 'POST', headers: { ...authHeader, Authorization: 'Bearer ' + checkerToken() },
      body: JSON.stringify({ reason: 'Second approver confirms committee minute CC-2026-12', forceOverride: true }),
    });
    assert.equal(confirmRel.status, 200);
    const overrideJson = confirmRel;
    const { asset: released } = (await overrideJson.json()) as { asset: { status: string; released_at: string } };
    assert.equal(released.status, 'RELEASED');
    assert.ok(released.released_at);
  } finally {
    server.close();
  }
});

test('ACC-02: Accounting Hub — Custom GL Account, Multi-Line Journal, Unbalanced Guard, Ledger Running Balance, Balanced Financial Statements & Period Close Lock', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const authHeader = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. Add custom GL account 5040 (Bank Charges & M-Pesa Tariffs)
    const acctResp = await fetch(`${baseUrl}/finance/accounting/accounts`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ code: '5040', name: 'Bank Charges & M-Pesa Tariffs', accountType: 'EXPENSE' }),
    });
    assert.equal(acctResp.status, 201);

    // 2. Reject unbalanced multi-line journal (400)
    const badJrn = await fetch(`${baseUrl}/finance/accounting/manual-journal`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        description: 'Unbalanced test',
        postingDate: '2026-11-18',
        lines: [
          { accountCode: '5040', debitKes: 10000 },
          { accountCode: '1010', creditKes: 9000 },
        ],
      }),
    });
    assert.equal(badJrn.status, 400);

    // 3. Post 3-line balanced journal (DR 5040 15,000 -> CR 1010 10,000 + CR 1020 5,000)
    const goodJrn = await postManualJournalApproved(baseUrl, authHeader, ({
        description: 'November KCB & M-Pesa settlement tariffs',
        postingDate: '2026-11-18',
        lines: [
          { accountCode: '5040', debitKes: 15000, subledgerRef: 'TREASURY-NOV' },
          { accountCode: '1010', creditKes: 10000, subledgerRef: 'KCB-FEE' },
          { accountCode: '1020', creditKes: 5000, subledgerRef: 'MPESA-FEE' },
        ],
      }));
    assert.equal(goodJrn.status, 201);

    // 4. Account ledger drill-down for 5040 returns closing balance KES 15,000
    const ledResp = await fetch(`${baseUrl}/finance/accounting/accounts/5040/ledger`, { headers: authHeader });
    assert.equal(ledResp.status, 200);
    const led = (await ledResp.json()) as { closingBalanceCents: number; entries: any[] };
    assert.equal(led.closingBalanceCents, kesToCents(15000));
    assert.equal(led.entries.length, 1);

    // 5. GET /finance/accounting verifies Trial Balance & Balance Sheet equation (Assets === Liab + Equity + Net Income)
    const accResp = await fetch(`${baseUrl}/finance/accounting`, { headers: authHeader });
    assert.equal(accResp.status, 200);
    const acc = (await accResp.json()) as {
      trialBalance: { isBalanced: boolean };
      financialStatements: {
        balanceSheet: { isBalanced: boolean; totalAssetsCents: number; totalLiabilitiesAndEquityCents: number };
      };
      summary: {
        manualJournalsCount: number;
        totalJournalVolumeCents: number;
        reversalJournalsCount: number;
      };
    };
    assert.equal(acc.trialBalance.isBalanced, true);
    assert.equal(acc.financialStatements.balanceSheet.isBalanced, true);
    assert.equal(
      acc.financialStatements.balanceSheet.totalAssetsCents,
      acc.financialStatements.balanceSheet.totalLiabilitiesAndEquityCents
    );
    assert.ok(acc.summary.manualJournalsCount >= 1);
    assert.ok(acc.summary.totalJournalVolumeCents > 0);

    // 6. Close & lock period 2026-10 -> backdated posting into 2026-10 is blocked (400), then reopen works
    const closeResp = await fetch(`${baseUrl}/finance/accounting/periods/2026-10/close`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ action: 'CLOSE', notes: 'October books closed' }),
    });
    assert.equal(closeResp.status, 200);

    const blockedBackdate = await fetch(`${baseUrl}/finance/accounting/manual-journal`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        description: 'Attempt backdated entry into closed October',
        postingDate: '2026-10-25',
        debitAccountCode: '5040',
        creditAccountCode: '1010',
        amountKes: 2000,
      }),
    });
    assert.equal(blockedBackdate.status, 400);
    const decide = (period: string, action: string, notes: string) => fetch(baseUrl+'/finance/accounting/periods/'+period+'/close', {
      method: 'POST', headers: authHeader, body: JSON.stringify({action,notes})
    });
    assert.equal((await decide('2026-10','REOPEN','  ')).status,400);
    assert.equal((await decide('2019-02','REOPEN','No prior close')).status,400);
    // Whoever closed the period cannot reopen it themselves.
    assert.equal((await decide('2026-10','REOPEN','Reopening my own close')).status,403);
    assert.equal((await fetch(baseUrl+'/finance/accounting/periods/2026-10/close', { method: 'POST',
      headers: { ...authHeader, Authorization: 'Bearer ' + checkerToken() }, body: JSON.stringify({ action: 'REOPEN', notes: 'Source reconciliation verified' }) })).status,200);
    const audit = db.prepare("SELECT before_json,after_json,reason FROM audit_events WHERE entity_id='2026-10' AND action='ACCOUNTING_PERIOD_REOPENED'").get() as any;
    assert.equal(JSON.parse(audit.before_json).status,'CLOSED');
    assert.equal(JSON.parse(audit.after_json).status,'OPEN');
    assert.equal(JSON.parse(audit.after_json).cutoff,'2026-10-31');
    assert.equal(audit.reason,'Source reconciliation verified');
    const postDate = (date: string) => postManualJournalApproved(baseUrl, authHeader,
      {description:'Period close validation',postingDate:date,debitAccountCode:'5040',creditAccountCode:'1010',amountKes:2000});
    assert.equal((await postDate('2026-10-25')).status,201);
    assert.equal((await postDate('2026-11-31')).status,400);
    db.exec("CREATE TEMP TRIGGER reject_close_audit BEFORE INSERT ON audit_events WHEN NEW.action='ACCOUNTING_PERIOD_CLOSED' BEGIN SELECT RAISE(ABORT,'test rollback'); END;");
    assert.equal((await decide('2026-10','CLOSE','Rollback seed')).status,400);
    assert.equal(db.prepare("SELECT status FROM accounting_periods WHERE period_key='2026-10'").get()!.status,'OPEN');

  } finally {
    server.close();
  }
});

test('HR-01: Internal Payroll Hub — Itemized Kenya PAYE/NSSF/SHIF/AHL, banded Staff Advance, Payslip Lines, Duplicate Run Guard & GL 2130 Remittance', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const authHeader = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. Onboard internal staff at KES 100,000 gross -> verify exact Kenya statutory deductions
    const addResp = await fetch(`${baseUrl}/operations/internal-hr/staff`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        fullName: 'Samuel Kiprop',
        email: 'samuel@ritchcapital.co.ke',
        kraPin: 'A009911223Z',
        department: 'Engineering',
        jobTitle: 'Platform Engineer',
        payoutChannel: 'MPESA',
        payoutAccount: '+254722998877',
        grossSalaryKes: 100000,
      }),
    });
    assert.equal(addResp.status, 201);
    const { staffMember, breakdown } = (await addResp.json()) as {
      staffMember: { id: string; net_salary_cents: number };
      breakdown: { nssfCents: number; shifCents: number; ahlCents: number; payeCents: number; totalStatutoryCents: number; netSalaryCents: number };
    };
    assert.equal(breakdown.nssfCents, kesToCents(6000));
    assert.equal(breakdown.shifCents, kesToCents(2750));
    assert.equal(breakdown.ahlCents, kesToCents(1500));
    assert.ok(breakdown.payeCents > 0);
    assert.equal(breakdown.totalStatutoryCents + breakdown.netSalaryCents, kesToCents(100000));

    // 2. Update leave balance & verify PATCH works
    const patchResp = await fetch(`${baseUrl}/operations/internal-hr/staff/${staffMember.id}`, {
      method: 'PATCH',
      headers: authHeader,
      body: JSON.stringify({ leaveBalanceDays: 18 }),
    });
    assert.equal(patchResp.status, 200);

    db.prepare("INSERT INTO staff_registrations(id,staff_id,sme_id,email,phone,created_at) VALUES('rate_link',?,'sme_1','fixture-staff@example.invalid','+254722998877',CURRENT_TIMESTAMP)").run(staffMember.id);
    // 3. Issue company-priced internal advance within banded cap & reject over-cap (400)
    const overCap = await fetch(`${baseUrl}/operations/internal-hr/advances`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ staffId: staffMember.id, amountKes: 50000, payoutChannel: 'MPESA' }),
    });
    assert.equal(overCap.status, 400);

    db.prepare("INSERT INTO reconciliation_entries (id, statement_ref, channel, direction, value_date, counterparty, amount_cents, match_status, created_at) VALUES (?, ?, 'MPESA', 'OUTBOUND', ?, ?, 1350000, 'UNMATCHED', CURRENT_TIMESTAMP)").run('QA-ADV-staffMember', 'QA-ADV-staffMember', todayNairobiISO(), '+254722998877');
    const okAdv = await fetch(`${baseUrl}/operations/internal-hr/advances`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ staffId: staffMember.id, amountKes: 15000, payoutChannel: 'MPESA', providerRef: 'QA-ADV-staffMember', reason: 'School fees' }),
    });
    assert.equal(okAdv.status, 201);

    // 4. Execute monthly payroll run -> persists payslip lines, nets advance, creates 4 statutory remittances
    const runResp = await fetch(`${baseUrl}/operations/internal-hr/payroll-runs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${checkerToken(db)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ periodLabel: todayNairobiISO().slice(0,7) }),
    });
    assert.equal(runResp.status, 201);
    const runData = (await runResp.json()) as {
      payrollRun: { id: string; lines: Array<{ staff_id: string; advance_deduction_cents: number }> };
      remittances: Array<{ id: string; authority: string; status: string }>;
      nettedAdvancesCount: number;
    };
    assert.equal(runData.nettedAdvancesCount, 1);
    assert.ok(runData.payrollRun.lines.length >= 4);
    const samLine = runData.payrollRun.lines.find((l) => l.staff_id === staffMember.id)!;
    assert.equal(samLine.advance_deduction_cents, kesToCents(15000));
    assert.equal(runData.remittances.length, 4);

    // 5. Duplicate payroll run for same period is blocked (409)
    const dupRun = await fetch(`${baseUrl}/operations/internal-hr/payroll-runs`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ periodLabel: todayNairobiISO().slice(0,7) }),
    });
    assert.equal(dupRun.status, 409);

    // 6. Settle KRA_PAYE statutory remittance -> DR 2130 / CR 1010 & balanced Trial Balance
    const payeRem = runData.remittances.find((r) => r.authority === 'KRA_PAYE')!;
    const missing = await fetch(baseUrl+'/operations/internal-hr/remittances/'+payeRem.id+'/pay', { method:'POST', headers:authHeader, body:JSON.stringify({referenceNo:'PRN202611008812'}) });
    assert.equal(missing.status,400);
    db.prepare(`INSERT INTO reconciliation_entries (id,statement_ref,channel,direction,value_date,counterparty,amount_cents,match_status,created_at)
      SELECT 'paye_bank','BANK-PAYE','BANK_TRANSFER','OUTBOUND',?,'Kenya Revenue Authority',amount_cents,'UNMATCHED',CURRENT_TIMESTAMP FROM internal_statutory_remittances WHERE id=?`).run(todayNairobiISO(),payeRem.id);
    const payRemResp = await fetch(`${baseUrl}/operations/internal-hr/remittances/${payeRem.id}/pay`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ referenceNo: 'PRN202611008812', statementRef:'BANK-PAYE' }),
    });
    assert.equal(payRemResp.status, 200);
    const paidRem = (await payRemResp.json()) as { remittance: { status: string; reference_no: string } };
    assert.equal(paidRem.remittance.status, 'PAID');
    assert.equal(paidRem.remittance.reference_no, 'PRN202611008812');

    // 7. Verify GET /operations/internal-hr summary exposes settled advance & paid statutory rollups
    const hrResp = await fetch(`${baseUrl}/operations/internal-hr`, { headers: authHeader });
    assert.equal(hrResp.status, 200);
    const hrSummaryData = (await hrResp.json()) as {
      summary: {
        paidRemittancesCount: number;
        settledAdvancesCount: number;
        totalAvailableAdvanceHeadroomCents: number;
      };
    };
    assert.ok(hrSummaryData.summary.paidRemittancesCount >= 1);
    assert.ok(hrSummaryData.summary.settledAdvancesCount >= 1);
    assert.equal(typeof hrSummaryData.summary.totalAvailableAdvanceHeadroomCents, 'number');

    const tb = getTrialBalance(db);
    assert.equal(tb.isBalanced, true);
  } finally {
    server.close();
  }
});

test('Affiliate catch-up accrues once per dated source and keeps resolved legacy entries attached', () => {
  const db = setupFreshDb();
  const template = db.prepare("SELECT * FROM salary_advances WHERE id='sa_seed_1'").get()!;
  for (const [id, date, cents] of [['qa_adv_oct','2026-10-14',100000],['qa_adv_nov','2026-11-23',130000]] as const) {
    const record = {...template,id,advance_no:id,requested_at:date,requested_amount_cents:cents,provider_ref:id};
    db.prepare('INSERT INTO salary_advances ('+Object.keys(record).join(',')+') VALUES ('+Object.keys(record).map(()=>'?').join(',')+')').run(...Object.values(record));
  }
  const priorSources = getEligibleCommissionSources(db,'2026-10-31');
  assert.ok(priorSources.some(s=>s.source_id==='qa_adv_oct'));
  assert.equal(priorSources.some(s=>s.source_id==='qa_adv_nov'),false);
  const run = (date:string)=>runYear1PortfolioCommissionAccrual(db,{actorUserId:'usr_admin_1',asOfDateISO:date});
  run('2026-10-31');
  assert.equal(db.prepare("SELECT source_id FROM commission_accruals WHERE id='com_2'").get()!.source_id,'drw_seed_1');
  assert.equal(db.prepare("SELECT id FROM commission_accruals WHERE source_id='qa_adv_nov'").get(),undefined);
  run('2026-11-30');
  assert.equal(run('2026-11-30').length,0);
  for(const [id, cents] of [['qa_adv_oct',1000],['qa_adv_nov',1300]] as const) {
    const accrual=db.prepare('SELECT id,referral_id,commission_amount_cents FROM commission_accruals WHERE source_id=?').get(id)!;
    assert.equal(accrual.referral_id,'ref_1'); assert.equal(accrual.commission_amount_cents,cents);
    assert.ok(db.prepare("SELECT id FROM journals WHERE source_module='AFFILIATE' AND source_event_id=?").get(accrual.id));
  }
  db.prepare("UPDATE smes SET referred_by_affiliate_id='different-owner' WHERE id='sme_1'").run();
  assert.equal(getEligibleCommissionSources(db,'2026-11-30').some(source=>source.sme_id==='sme_1'),false);
  assert.equal(accrueCommissionForDisbursement(db,{smeId:'sme_1',facilityId:'qa_adv_nov',productFamily:'SALARY_ADVANCE',
    disbursedPrincipalCents:130000,disbursementDateISO:'2026-11-23',actorUserId:'usr_admin_1'}),null);

});

test('AFF-03: Affiliates Hub — Partner Onboarding, 0.25%–1.00% Rate Bounds, SME-Linked Attribution, Year-1 Countdown & Rollups', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const authHeader = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. Reject out-of-bounds Year-1 rate (> 100 bps or < 25 bps)
    const badRate = await fetch(`${baseUrl}/affiliate/partners`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        fullName: 'Invalid Rate Partner',
        phone: '+254700000001',
        email: 'bad@partner.co.ke',
        commissionRateBps: 150,
      }),
    });
    assert.equal(badRate.status, 400);

    // 2. Onboard valid Independent Affiliate at 0.50% (50 bps)
    const addResp = await fetch(`${baseUrl}/affiliate/partners`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        fullName: 'Grace Muthoni Partners',
        category: 'INDEPENDENT_AFFILIATE',
        phone: '+254722887766',
        email: 'grace@partners.co.ke',
        commissionRateBps: 50,
        retainerMonthlyKes: 0,
        payoutChannel: 'MPESA',
        payoutAccount: '+254722887766',
      }),
    });
    assert.equal(addResp.status, 201);
    const { affiliate } = (await addResp.json()) as { affiliate: { id: string; affiliate_code: string; commission_rate_bps: number } };
    assert.ok(affiliate.affiliate_code.startsWith('AFF-'));
    assert.equal(affiliate.commission_rate_bps, 50);

    // 3. Update partner rate to 0.75% (75 bps) via PATCH /partners/:id
    const patchResp = await fetch(`${baseUrl}/affiliate/partners/${affiliate.id}`, {
      method: 'PATCH',
      headers: authHeader,
      body: JSON.stringify({ commissionRateBps: 75, status: 'ACTIVE' }),
    });
    assert.equal(patchResp.status, 200);

    // 4. The previously attributed SME is protected. Seed an unclaimed business with its actual activation date.
    const activation = addCalendarDaysISO(todayNairobiISO(), -10);
    db.prepare(`INSERT INTO smes (id,legal_name,trading_name,registration_number,kra_pin,sector,county,address,primary_contact_name,primary_contact_phone,primary_contact_email,next_payroll_date,activation_date,created_at)
      VALUES ('sme_aff_test','Seed Logistics Ltd','Seed Logistics','TEST-AFF-REG','TEST-AFF-PIN','Transport','Nairobi','Seed Road','Peter Mwangi','+254733112233','seed@example.invalid',?,?,?)`).run(activation, activation, activation);
    const refResp = await fetch(`${baseUrl}/affiliate/referrals`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        affiliateId: affiliate.id,
        businessName: 'Seed Logistics',
        contactPerson: 'Peter Mwangi',
        contactPhone: '+254733112233',
      }),
    });
    assert.equal(refResp.status, 201);
    const { referral } = (await refResp.json()) as { referral: { id: string } };

    const conflicting = await fetch(`${baseUrl}/affiliate/referrals/${referral.id}/approve`, {
      method: 'POST', headers: { ...authHeader, Authorization: 'Bearer ' + checkerToken() }, body: JSON.stringify({ smeId: 'sme_2', attributionStatus: 'APPROVED' }),
    });
    assert.equal(conflicting.status, 409);
    const appResp = await fetch(`${baseUrl}/affiliate/referrals/${referral.id}/approve`, {
      method: 'POST',
      headers: { ...authHeader, Authorization: 'Bearer ' + checkerToken() },
      body: JSON.stringify({ smeId: 'sme_aff_test', attributionStatus: 'APPROVED', activationDate: activation }),
    });
    assert.equal(appResp.status, 200);

    // 5. GET /affiliate/overview returns enriched partner rollups, Year-1 days remaining & KPI summary
    const ovResp = await fetch(`${baseUrl}/affiliate/overview`, { headers: authHeader });
    assert.equal(ovResp.status, 200);
    const ov = (await ovResp.json()) as {
      affiliates: Array<{ id: string; referralsCount: number; approvedReferralsCount: number; commission_rate_bps: number }>;
      referrals: Array<{ id: string; sme_id: string; year1_days_remaining: number; year1_eligible: boolean }>;
      summary: {
        activePartnersCount: number;
        approvedAttributionsCount: number;
        independentPartnersCount: number;
        activeYear1ReferralsCount: number;
      };
    };
    const grace = ov.affiliates.find((a) => a.id === affiliate.id)!;
    assert.equal(grace.commission_rate_bps, 75);
    assert.equal(grace.referralsCount, 1);
    assert.equal(grace.approvedReferralsCount, 1);
    const linkedRef = ov.referrals.find((r) => r.id === referral.id)!;
    assert.equal(linkedRef.sme_id, 'sme_aff_test');
    assert.equal(linkedRef.year1_eligible, true);
    assert.equal(linkedRef.year1_days_remaining, 355);
    assert.ok(ov.summary.activePartnersCount >= 2);
    assert.ok(ov.summary.independentPartnersCount >= 1);
    assert.ok(ov.summary.activeYear1ReferralsCount >= 1);

    const tb = getTrialBalance(db);
    assert.equal(tb.isBalanced, true);
  } finally {
    server.close();
  }
});

test('SUP-01: Support, Omnichannel Communications (SMS/WhatsApp/Email/In-App Bulk & Individual) & 5-Stage Task Tracker', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const authHeader = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. Create support case, reply with public portal message & escalate then resolve
    const casResp = await fetch(`${baseUrl}/operations/support-cases`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        category: 'BILLING_QUERY',
        priority: 'HIGH',
        subject: 'Confirm Nov Payroll Invoice Deduction',
        description: 'Client queried interest accrual breakdown on INV-2026-0001.',
        portal: 'SME',
        requesterType: 'SME',
        requesterId: 'sme_1',
        requesterName: 'Savanna Fiber Ltd',
      }),
    });
    assert.equal(casResp.status, 201);
    const { caseItem } = (await casResp.json()) as { caseItem: { id: string; case_no: string } };

    const msgResp = await fetch(`${baseUrl}/operations/support-cases/${caseItem.id}/messages`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ body: 'Sent itemized breakdown to Savanna Fiber finance inbox.', isInternal: false }),
    });
    assert.equal(msgResp.status, 201);
    const employerHeaders = { Authorization: 'Bearer ' + createSessionForUser('usr_sme1_app') };
    const overview = await fetch(baseUrl + '/sme/overview', { headers: employerHeaders });
    assert.equal(overview.status, 200);
    const employerView = await overview.json() as {
      supportCases: Array<{ id: string; requester_id: string; created_by_user_id: string }>;
      supportCaseMessages: Array<{ case_id: string; sender_user_id: string; sender_portal: string; body: string }>;
    };
    const ownedCase = employerView.supportCases.find(item => item.id === caseItem.id);
    assert.equal(ownedCase?.requester_id, 'sme_1');
    assert.equal(ownedCase.created_by_user_id, 'usr_admin_1');
    const publicReply = employerView.supportCaseMessages.find(item => item.case_id === caseItem.id &&
      item.body === 'Sent itemized breakdown to Savanna Fiber finance inbox.');
    assert.equal(publicReply?.sender_user_id, 'usr_admin_1');
    assert.equal(publicReply.sender_portal, 'ADMIN');

    const clientHeaders = { ...authHeader, Authorization: 'Bearer ' + createSessionForUser('usr_client_1') };
    const borrowerCase = await fetch(baseUrl + '/operations/support-cases', {
      method: 'POST', headers: clientHeaders,
      body: JSON.stringify({ category: 'CLIENT_SUPPORT', subject: 'Seed receipt inquiry', description: 'Check the seed receipt.' }),
    });
    assert.equal(borrowerCase.status, 201);
    const { caseItem: owned } = await borrowerCase.json() as { caseItem: { id: string } };
    for (const isInternal of [true, false]) {
      const message = await fetch(baseUrl + '/operations/support-cases/' + owned.id + '/messages', {
        method: 'POST', headers: authHeader, body: JSON.stringify({ body: isInternal ? 'Internal review' : 'Seed reply', isInternal }),
      });
      assert.equal(message.status, 201);
    }
    const borrowerThreads = await fetch(baseUrl + '/operations/support-cases?includeMessages=true', { headers: clientHeaders });
    assert.equal(borrowerThreads.status, 200);
    const { cases: threads } = await borrowerThreads.json() as { cases: Array<{
      id: string; requester_id: string; messages: Array<{body: string; sender_user_id: string}>;
    }> };
    assert(!threads.some(c => c.id === caseItem.id));
    const thread = threads.find(c => c.id === owned.id);
    assert.equal(thread?.requester_id, 'ind_1');
    assert.deepEqual(thread.messages.map(m => [m.body, m.sender_user_id]), [
      ['Check the seed receipt.', 'usr_client_1'], ['Seed reply', 'usr_admin_1'],
    ]);

    const escCaseResp = await fetch(`${baseUrl}/operations/support-cases/${caseItem.id}`, {
      method: 'PATCH',
      headers: authHeader,
      body: JSON.stringify({ status: 'ESCALATED', assignedTo: 'Catherine Muthoni' }),
    });
    assert.equal(escCaseResp.status, 200);

    // 2. Individual WhatsApp message returns wa.me link; Bulk In-App Broadcast to ALL_SMES delivers live notifications
    const waResp = await fetch(`${baseUrl}/operations/communications/send`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        mode: 'INDIVIDUAL',
        channel: 'WHATSAPP',
        linkedCaseId: caseItem.id,
        recipients: [{ id: 'sme_1', name: 'Savanna Fiber Ltd', phone: '+254722889900' }],
        messageBody: 'Hello {{name}}, your statement breakdown has been uploaded.',
      }),
    });
    assert.equal(waResp.status, 201);
    const waData = (await waResp.json()) as {
      communication: { id: string; status: string; recipients: Array<{ sourceType: string }> };
      dispatchLinks: { whatsappUrl: string };
    };
    assert.equal(waData.communication.status, 'QUEUED');
    assert.equal(waData.communication.recipients[0].sourceType, 'SME');
    assert.ok(db.prepare("SELECT id FROM audit_events WHERE entity_id=? AND action='SUPPORT_COMMUNICATION_PREPARED'").get(waData.communication.id));
    const alert = (recipients: unknown[], linkedCaseId?: string) => fetch(`${baseUrl}/operations/communications/send`, {
      method: 'POST', headers: authHeader, body: JSON.stringify({
        mode: 'INDIVIDUAL', channel: 'IN_APP', recipients, linkedCaseId, messageBody: 'Case update for {{name}}',
      }),
    });
    assert.equal((await alert([{ name: 'Unlinked customer' }])).status, 400);
    assert.equal((await alert([{ id: 'sme_2' }], 'cas_1')).status, 400);
    const employeeAlert = await alert([{ id: 'emp_1', portal: 'SME', smeId: 'sme_2' }]);
    assert.equal(employeeAlert.status, 201);
    const posted = await employeeAlert.json() as { communication: { recipients: Array<{ notificationId: string }> } };
    const mailbox = db.prepare('SELECT target_portal,target_sme_id,target_user_id FROM notifications WHERE id=?')
      .get(posted.communication.recipients[0].notificationId);
    assert.equal(mailbox?.target_portal, 'EMPLOYEE');
    assert.equal(mailbox?.target_sme_id, 'sme_1');
    assert.equal(mailbox?.target_user_id, 'usr_emp_1');
    assert.ok(waData.dispatchLinks.whatsappUrl.startsWith('https://wa.me/254722889900?text='));

    const ntfBefore = (db.prepare(`SELECT COUNT(*) AS cnt FROM notifications`).get() as { cnt: number }).cnt;
    const bulkResp = await fetch(`${baseUrl}/operations/communications/send`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        mode: 'BULK',
        channel: 'IN_APP',
        audienceSegment: 'ALL_SMES',
        subject: 'November Payroll Cutoff Reminder',
        messageBody: 'Dear {{name}}, please submit confirmed November rosters before the 24th.',
      }),
    });
    assert.equal(bulkResp.status, 202);
    const bulkPending = (await bulkResp.json()) as { requestId: string };
    assert.equal((db.prepare('SELECT COUNT(*) AS cnt FROM notifications').get() as { cnt: number }).cnt, ntfBefore, 'nothing is sent before approval');
    const bulkApproved = await fetch(`${baseUrl}/operations/communications/bulk-requests/${bulkPending.requestId}/decide`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${checkerToken(db)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'APPROVE' }),
    });
    assert.equal(bulkApproved.status, 201);
    const bulkData = (await bulkApproved.json()) as { communication: { recipient_count: number } };
    assert.ok(bulkData.communication.recipient_count >= 3);
    const ntfAfter = (db.prepare(`SELECT COUNT(*) AS cnt FROM notifications`).get() as { cnt: number }).cnt;
    assert.ok(ntfAfter >= ntfBefore + 3);

    // 3. Support Tasks lifecycle: RECEIVED -> IN_PROGRESS -> ESCALATED -> COMPLETED + REJECTED with mandatory reason
    const t1Resp = await fetch(`${baseUrl}/operations/support-tasks`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        title: 'Re-issue VAT breakdown PDF for Savanna Fiber',
        linkedCaseId: caseItem.id,
        linkedEntityLabel: 'Savanna Fiber Ltd',
        priority: 'HIGH',
      }),
    });
    assert.equal(t1Resp.status, 201);
    const { task: t1 } = (await t1Resp.json()) as { task: { id: string; status: string } };
    assert.equal(t1.status, 'RECEIVED');
    const patchTask = (body: object) => fetch(baseUrl+'/operations/support-tasks/'+t1.id, {
      method:'PATCH', headers:authHeader, body:JSON.stringify(body)
    });
    assert.equal((await patchTask({dueDate:'2026-02-30'})).status,400);
    assert.equal((await patchTask({assignedTo:'Unknown QA assignee'})).status,400);
    assert.equal((await patchTask({priority:'LOW',department:'Collections',assignedTo:'usr_admin_1',dueDate:'2026-12-10'})).status,200);
    const change = db.prepare("SELECT after_json FROM audit_events WHERE entity_id=? AND action='SUPPORT_TASK_UPDATED' ORDER BY rowid DESC LIMIT 1").get(t1.id)!;
    const auditTask = JSON.parse(String(change.after_json));
    assert.equal(auditTask.priority,'LOW');
    assert.equal(auditTask.linked_case_id,caseItem.id);
    assert.equal(auditTask.assigned_user_id,'usr_admin_1');
    assert.equal(auditTask.due_date,'2026-12-10');
    assert.match(String(db.prepare("SELECT body FROM support_task_updates WHERE task_id=? ORDER BY rowid DESC LIMIT 1").get(t1.id)!.body),/Priority.*Due date.*Department/);


    assert.equal(
      (
        await fetch(`${baseUrl}/operations/support-tasks/${t1.id}`, {
          method: 'PATCH',
          headers: authHeader,
          body: JSON.stringify({ status: 'IN_PROGRESS' }),
        })
      ).status,
      200
    );
    // Reject missing reason on ESCALATED -> 400
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/support-tasks/${t1.id}`, {
          method: 'PATCH',
          headers: authHeader,
          body: JSON.stringify({ status: 'ESCALATED' }),
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/support-tasks/${t1.id}`, {
          method: 'PATCH',
          headers: authHeader,
          body: JSON.stringify({ status: 'ESCALATED', statusReason: 'Needs CFO sign-off' }),
        })
      ).status,
      200
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/support-tasks/${t1.id}`, {
          method: 'PATCH',
          headers: authHeader,
          body: JSON.stringify({ status: 'COMPLETED', statusReason: 'Signed and emailed' }),
        })
      ).status,
      200
    );

    const t2Resp = await fetch(`${baseUrl}/operations/support-tasks`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ title: 'Duplicate commission waiver request', priority: 'LOW' }),
    });
    const { task: t2 } = (await t2Resp.json()) as { task: { id: string } };
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/support-tasks/${t2.id}`, {
          method: 'PATCH',
          headers: authHeader,
          body: JSON.stringify({ status: 'REJECTED', statusReason: 'Out of policy: Year 2 SMEs ineligible' }),
        })
      ).status,
      200
    );

    // 4. Verify Support Hub endpoint & summary counts
    const hubResp = await fetch(`${baseUrl}/operations/support-hub`, { headers: authHeader });
    assert.equal(hubResp.status, 200);
    const hub = (await hubResp.json()) as {
      cases: any[];
      communications: any[];
      tasks: any[];
      directory: any[];
      segments: any[];
      summary: { totalComms: number; tasksCompleted: number; tasksRejected: number };
    };
    const linkedDispatch = hub.communications.find(c => c.id === waData.communication.id);
    assert.equal(linkedDispatch?.linked_case_no, caseItem.case_no);
    assert.equal(linkedDispatch?.status, 'QUEUED');
    assert.equal(hub.tasks.find(task => task.id === t1.id)?.linked_case_no, caseItem.case_no);
    assert.ok(hub.directory.length >= 5);
    assert.equal(hub.segments.length, 6);
    assert.ok(hub.summary.totalComms >= 2);
    assert.ok(hub.summary.tasksCompleted >= 1);
    assert.ok(hub.summary.tasksRejected >= 1);
  } finally {
    server.close();
  }
});

test('SET-01: Role-Based Governance, Permissions, Widgets, Rate Overrides (0.25%–1.00%), Constants & Login Activity Audit', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const authHeader = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. Update System Profile & Software Constants (masked secret preserves underlying key)
    const profResp = await fetch(`${baseUrl}/operations/settings/profile`, {
      method: 'PUT',
      headers: authHeader,
      body: JSON.stringify({
        companyName: 'Ritch Capital Limited KE',
        phone: '+254 700 999 000',
        kraPin: 'P051948201K',
      }),
    });
    assert.equal(profResp.status, 200);

    const constResp = await fetch(`${baseUrl}/operations/settings/constants`, {
      method: 'PUT',
      headers: authHeader,
      body: JSON.stringify({
        softwareName: 'RITCH CAPITAL CORE v2',
        mpesaShortcode: '4092811',
        ussdShortcode: '*658*3#',
        emailPassword: '••••••••••••',
      }),
    });
    assert.equal(constResp.status, 200);
    const emailPwRow = db.prepare(`SELECT value FROM config_register WHERE key = 'CONST_EMAIL_PASSWORD'`).get() as { value: string };
    assert.notEqual(emailPwRow.value, '••••••••••••');

    // 2. Create custom RBAC role, toggle capabilities & assign to newly created system user
    const roleResp = await fetch(`${baseUrl}/operations/settings/roles`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        name: 'Senior Credit Underwriter',
        description: 'Reviews Policy v1.0 scorecards & committee submissions',
        capabilities: { can_add: true, can_edit: true, can_approve: true, can_view: true, can_pay: false },
      }),
    });
    assert.equal(roleResp.status, 201);
    const { role: customRole } = (await roleResp.json()) as { role: { id: string; code: string; can_approve: number; can_pay: number } };
    assert.equal(customRole.code, 'SENIOR_CREDIT_UNDERWRITER');
    assert.equal(customRole.can_approve, 1);
    assert.equal(customRole.can_pay, 0);

    const usrResp = await fetch(`${baseUrl}/operations/settings/users`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        fullName: 'Daniel Mwema',
        email: 'dmwema@ritchcapital.co.ke',
        phone: '+254722901122',
        portal: 'ADMIN',
        role: customRole.code,
        department: 'Credit & Risk',
        password: 'Mwema#Init2027',
      }),
    });
    assert.equal(usrResp.status, 201);
    const { user: provisionedUser } = (await usrResp.json()) as { user: { id: string; role: string } };
    assert.equal(provisionedUser.role, customRole.code);

    // 3. Configure sub-module Permissions & Dashboard Widgets for custom role
    const permResp = await fetch(`${baseUrl}/operations/settings/permissions`, {
      method: 'PUT',
      headers: authHeader,
      body: JSON.stringify({
        roleId: customRole.id,
        items: [
          { moduleKey: 'credit', submoduleId: 'credit:affordability', allowed: true },
          { moduleKey: 'accounting', submoduleId: 'accounting:trial-balance', allowed: false },
        ],
      }),
    });
    assert.equal(permResp.status, 200);

    const wgtResp = await fetch(`${baseUrl}/operations/settings/widgets`, {
      method: 'PUT',
      headers: authHeader,
      body: JSON.stringify({
        roleId: customRole.id,
        items: [{ widgetKey: 'wgt_risk_heatmap', category: 'Credit & Risk', allowed: true }],
      }),
    });
    assert.equal(wgtResp.status, 200);

    // 4. Rate override guardrail (reject 1.50%, allow 0.85% -> syncs affiliate bps to 85)
    const badOvr = await fetch(`${baseUrl}/operations/settings/rate-overrides`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        entityType: 'AFFILIATE',
        entityId: 'aff_1',
        entityName: 'Samuel Kariuki',
        ruleKey: 'AFF_YEAR1_RATE_PCT',
        overrideValue: '1.50',
      }),
    });
    assert.equal(badOvr.status, 400);

    const okOvr = await fetch(`${baseUrl}/operations/settings/rate-overrides`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        entityType: 'AFFILIATE',
        entityId: 'aff_1',
        entityName: 'Samuel Kariuki',
        ruleKey: 'AFF_YEAR1_RATE_PCT',
        overrideValue: '0.85',
        notes: 'Approved top partner tier for Q4 2026',
      }),
    });
    assert.equal(okOvr.status, 200); // ovr_seed_1 exists for (AFFILIATE, aff_1, AFF_YEAR1_RATE_PCT) -> updates
    const affRow = db.prepare(`SELECT commission_rate_bps FROM affiliates WHERE id = 'aff_1'`).get() as { commission_rate_bps: number };
    assert.equal(affRow.commission_rate_bps, 85);

    // 5. Fetch unified settings payload & verify analytics + login activity + RBAC artifacts
    const getResp = await fetch(`${baseUrl}/operations/settings`, { headers: authHeader });
    assert.equal(getResp.status, 200);
    const data = (await getResp.json()) as {
      profile: { companyName: string };
      constants: { softwareName: string; emailPassword: string };
      roles: any[];
      users: any[];
      permissions: any[];
      widgets: any[];
      rateOverrides: any[];
      loginActivity: any[];
      auditEvents: any[];
      analytics: { hourly: any[]; portalSummary: { adminLogins: number }; actionDistribution: { governance: number } };
    };
    assert.equal(data.profile.companyName, 'Ritch Capital Limited KE');
    assert.equal(data.constants.softwareName, 'RITCH CAPITAL CORE v2');
    assert.equal(data.constants.emailPassword, '••••••••••••');
    assert.ok(data.roles.some((r) => r.code === 'SENIOR_CREDIT_UNDERWRITER' && Number(r.user_count) === 1));
    assert.ok(data.users.some((u) => u.email === 'dmwema@ritchcapital.co.ke'));
    assert.ok(data.permissions.some((p) => p.role_id === customRole.id && p.submodule_id === 'credit:affordability' && p.allowed === 1));
    assert.ok(data.widgets.some((w) => w.role_id === customRole.id && w.widget_key === 'wgt_risk_heatmap' && w.allowed === 1));
    assert.equal(data.analytics.hourly.length, 24);
    assert.ok(data.analytics.portalSummary.adminLogins >= 1);
    assert.ok(data.analytics.actionDistribution.governance >= 4);
    assert.ok(data.loginActivity.length >= 5);
  } finally {
    server.close();
  }
});

test('RPT-01: Reports & Regulatory Analytics Suite — 4 Domains, Signed Snapshots (RPT-2026-XXXX) & Recurring Schedules', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const authHeader = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    const saved = await fetch(`${baseUrl}/operations/settings/profile`, {
      method: 'PUT', headers: authHeader, body: JSON.stringify({ companyName: 'QA Reporting Entity' }),
    });
    assert.equal(saved.status, 200);
    // 1. Live multi-domain Reports Hub aggregation
    const hubResp = await fetch(`${baseUrl}/operations/reports-hub?asOf=2026-11-21&productFamily=ALL`, {
      headers: authHeader,
    });
    assert.equal(hubResp.status, 200);
    const hub = (await hubResp.json()) as {
      asOfDate: string;
      companyProfile: { companyName: string; kraPin: string };
      portfolio: { summary: { disbursedPrincipalCents: number; outstandingPrincipalCents: number }; productMix: any[]; facilityBook: any[] };
      riskPayroll: { parBuckets: any[]; collateralSummary: { eligibleFsvCents: number }; maturitySchedule: any[]; employerLedger: any[] };
      treasuryCompliance: {
        cashflow: { trialBalance: { isBalanced: boolean } };
        affiliateSummary: { eligibleOnlyVerified: boolean };
        cbkReadiness: any[];
        statutoryHr: { summary: { totalGrossCents: number } };
      };
      generatedReports: any[];
      schedules: any[];
    };
    assert.equal(hub.asOfDate, '2026-11-21');
    assert.equal(hub.companyProfile.companyName, 'QA Reporting Entity');
    assert.equal(hub.portfolio.productMix.length, 4);
    assert.ok(hub.portfolio.summary.disbursedPrincipalCents > 0);
    assert.ok(hub.portfolio.facilityBook.length >= 4);
    assert.equal(hub.riskPayroll.parBuckets.length, 5);
    assert.ok(hub.riskPayroll.employerLedger.length >= 2);
    assert.equal(hub.treasuryCompliance.cashflow.trialBalance.isBalanced, true);
    assert.equal(hub.treasuryCompliance.affiliateSummary.eligibleOnlyVerified, true);
    assert.equal(hub.treasuryCompliance.cbkReadiness.length, 6);
    assert.equal(hub.treasuryCompliance.statutoryHr.summary.totalGrossCents, 0);
    assert.equal(hub.treasuryCompliance.cbkReadiness.some(c => c.status === 'COMPLIANT'), false);
    // Treasury reconstruction must use posted obligations including employer shares and
    // exclude payments after cutoff rather than projecting today's payment state backward.
    db.prepare(`INSERT INTO internal_payroll_runs (id,run_no,period_label,staff_count,total_gross_cents,
      total_statutory_cents,total_advance_deduction_cents,total_net_payout_cents,run_by,created_at)
      VALUES ('qa_report_run','QA-RUN-11','2026-11',1,10000000,600000,0,9400000,'seed','2026-11-21')`).run();
    db.prepare(`INSERT INTO internal_statutory_remittances (id,run_id,period_label,authority,due_date,amount_cents,status,
      reference_no,paid_by,paid_at,created_at) VALUES ('qa_report_nssf','qa_report_run','2026-11','NSSF','2026-12-09',1200000,
      'PAID','QA-FUTURE-REF','seed','2026-11-24','2026-11-21')`).run();
    const treasuryAt = async (date:string) => (await (await fetch(baseUrl+'/operations/reports-hub?asOf='+date,{headers:authHeader})).json() as any).treasuryCompliance;
    const beforePayment = await treasuryAt('2026-11-21');
    assert.equal(beforePayment.statutoryHr.summary.totalStatutoryCents,1200000);
    assert.equal(beforePayment.statutoryHr.summary.totalNssfCents,1200000);
    assert.equal(beforePayment.statutoryHr.remittances[0].status,'PENDING');
    assert.equal(beforePayment.statutoryHr.remittances[0].reference_no,null);
    assert.equal(beforePayment.statutoryHr.remittances[0].run_no,'QA-RUN-11');
    assert.equal((await treasuryAt('2026-11-25')).statutoryHr.remittances[0].reference_no,'QA-FUTURE-REF');


    // 2. Mint an immutable signed report snapshot (RPT-2026-XXXX)
    const genResp = await fetch(`${baseUrl}/operations/reports/generate`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        reportKey: 'PORTFOLIO',
        title: 'Q4 2026 Executive Board Pack',
        asOfDate: '2026-11-21',
        productFamily: 'ALL',
      }),
    });
    assert.equal(genResp.status, 201);
    const { report } = (await genResp.json()) as { report: { report_no: string; row_count: number; control_total_cents: number } };
    assert.ok(report.report_no.startsWith('RPT-2026-'));
    assert.ok(report.row_count >= 4);
    assert.ok(report.control_total_cents > 0);
    const auditRow = db.prepare(`SELECT action FROM audit_events WHERE correlation_id = ?`).get(report.report_no) as { action: string } | undefined;
    assert.equal(auditRow?.action, 'REPORT_SNAPSHOT_SIGNED');

    // 3. Create recurring schedule, toggle pause/resume, and trigger run-now
    const schResp = await fetch(`${baseUrl}/operations/reports/schedules`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        reportKey: 'CBK_COMPLIANCE',
        title: 'Monthly CBK Legal Notice 191 Return',
        cadence: 'MONTHLY_1ST',
        format: 'PDF_PACK',
        recipients: 'compliance@ritchcapital.co.ke',
      }),
    });
    assert.equal(schResp.status, 201);
    const { schedule } = (await schResp.json()) as { schedule: { id: string; schedule_no: string; status: string } };
    assert.ok(schedule.schedule_no.startsWith('SCH-2026-'));
    assert.equal(schedule.status, 'ACTIVE');

    const pauseResp = await fetch(`${baseUrl}/operations/reports/schedules/${schedule.id}`, {
      method: 'PATCH',
      headers: authHeader,
      body: JSON.stringify({ status: 'PAUSED' }),
    });
    assert.equal(pauseResp.status, 200);
    assert.equal(((await pauseResp.json()) as { schedule: { status: string } }).schedule.status, 'PAUSED');

    const runResp = await fetch(`${baseUrl}/operations/reports/schedules/${schedule.id}/run-now`, {
      method: 'POST',
      headers: authHeader,
    });
    assert.equal(runResp.status, 201);
    const runData = (await runResp.json()) as { report: { report_no: string }; schedule: { last_run_at: string } };
    assert.ok(runData.report.report_no.startsWith('RPT-2026-'));
    assert.ok(Boolean(runData.schedule.last_run_at));
  } finally {
    server.close();
  }
});

test('CS-AI & SPL-01: Autonomous AI Credit Scoring Qualification & Automated Paybill Split Payments (Untouched Excess + 11PM EAT Sweep)', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const clientToken = createSessionForUser('usr_client_1');
    const authHeader = { Authorization: `Bearer ${clientToken}`, 'Content-Type': 'application/json' };

    // 1. Upload M-Pesa 6-month CSV + Compliance & Management Accounts for Autonomous AI Scoring
    const mpesaCsv = [
      'Receipt No,Completion Time,Details,Paid In,Withdrawn,Opening Balance,Balance',
      'MP123456,2026-06-15,Customer Paybill Receipts,420000,190000,0,230000',
      'MP123457,2026-07-15,Customer Paybill Receipts,450000,205000,230000,475000',
      'MP123458,2026-08-15,Customer Paybill Receipts,470000,210000,475000,735000',
      'MP123459,2026-09-15,Customer Paybill Receipts,495000,220000,735000,1010000',
      'MP1234510,2026-10-15,Customer Paybill Receipts,515000,225000,1010000,1300000',
      'MP1234511,2026-11-15,Customer Paybill Receipts,540000,235000,1300000,1605000',
    ].join('\n');

    const uploadMpesa = await fetch(`${baseUrl}/client-smart/scoring/documents`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        docCategory: 'MPESA_STATEMENT',
        title: '6-Month M-Pesa Till Statement',
        fileName: 'amina_mpesa_6m.csv',
        coverageMonths: 36,
        mimeType: 'text/csv',
        contentBase64: Buffer.from(mpesaCsv, 'utf8').toString('base64'),
      }),
    });
    assert.equal(uploadMpesa.status, 201);
    const { document: statement } = await uploadMpesa.json();
    assert.equal(statement.coverage_months, 6);
    assert.equal(statement.extracted.totalCreditsKes, 2890000);
    assert.equal(statement.extracted.totalDebitsKes, 1285000);

    const uploadCr12 = await fetch(`${baseUrl}/client-smart/scoring/documents`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        docCategory: 'COMPANY_CR12',
        title: 'Official BRS CR12 & KRA TCC',
        fileName: 'cr12_tcc_2026.pdf',
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('Verified CR12 Company Registration & Tax Compliance Certificate KRA A009812341P', 'utf8').toString('base64'),
      }),
    });
    assert.equal(uploadCr12.status, 201);

    const uploadFin = await fetch(`${baseUrl}/client-smart/scoring/documents`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        docCategory: 'MANAGEMENT_ACCOUNTS',
        title: '2026 YTD Management Accounts',
        fileName: 'mgmt_accounts_2026.pdf',
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('Management Accounts 2026 Revenue KES 2.89M EBITDA positive', 'utf8').toString('base64'),
      }),
    });
    assert.equal(uploadFin.status, 201);

    const uploadCrb = await fetch(`${baseUrl}/client-smart/scoring/documents`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        docCategory: 'CRB_REPORT',
        title: 'Metropole Credit Bureau Clearance Certificate',
        fileName: 'crb_report_2026.pdf',
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('Metropole CRB Clear Status Zero Arrears 24M Clean', 'utf8').toString('base64'),
      }),
    });
    assert.equal(uploadCrb.status, 201);
    assert.deepEqual(statement.extracted.reconciliation, { status: 'RECONCILED', checkedRows: 6 });
    const assess = () => fetch(baseUrl + '/client-smart/scoring/assess', { method: 'POST', headers: authHeader, body: '{}' });
    const unverified = await (await assess()).json();
    assert.equal(unverified.run.qualifying_limit_cents, 0);
    assert.ok(unverified.scorecard.category_scores.find((p: any) => p.category === 4).factors.every((f: any) => f.points === null));
    const approved = await fetch(baseUrl + '/crm/kyc/verify-external', {
      method: 'POST', headers: { ...authHeader, Authorization: 'Bearer ' + createSessionForUser('usr_admin_1') },
      body: JSON.stringify({ subjectType: 'INDIVIDUAL', subjectId: 'ind_1', provider: 'CRB_METROPOLE',
        resultStatus: 'MATCHED', referenceNo: 'TEST-CRB-01', summary: 'Seed report checked by reviewer',
        crbFindings: { crbHistoryBand: 'CLEAN_24M', crbCurrentArrearsBand: 'NONE', crbDirectorsBand: 'CLEAN',
          crbObligationsConsistent: true, crbNoRecentUnresolved24m: true, crbUnderActiveDispute: false } }),
    });
    assert.equal(approved.status, 201);

    const assessResp = await fetch(`${baseUrl}/client-smart/scoring/assess`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        requestedAmountKes: 500000,
        yearsOperating: 3,
      }),
    });
    assert.equal(assessResp.status, 201);
    const assessData = (await assessResp.json()) as {
      run: {
        policy_score: number | null;
        assessed_points: number;
        assessed_max: number;
        data_confidence: number;
        qualifying_limit_cents: number;
        documents_used_count: number;
        ai_narrative: string;
      };
    };
    assert.ok(assessData.run.assessed_points > 0);
    // Upload categories and declared years do not verify management or business age.
    const scored = assessData.run as any;
    assert.equal(scored.policy_score,null);
    assert.equal(scored.is_provisional,1);
    assert.equal(scored.assessed_max,scored.pillars.reduce((sum:number,p:any)=>sum+p.assessedMax,0));
    for (const category of [3,5]) assert.equal(scored.pillars.find((p:any)=>p.category===category).assessedMax,0);
    assert.equal(scored.reasonCodes.source.actorId,'usr_client_1');
    assert.equal(scored.reasonCodes.source.documents.length,4);
    assert.ok(scored.reasonCodes.source.bureauId);
    assert.ok(scored.reasonCodes.source.documents.some((d:any)=>d.id===statement.id && d.sha256===statement.sha256_hash));
    const evidence = await fetch(baseUrl+'/client-smart/scoring/documents/'+statement.id,{method:'DELETE',headers:authHeader});
    assert.equal(evidence.status,409);
    const mainHeaders = {...authHeader,Authorization:'Bearer '+createSessionForUser('usr_admin_1')};
    assert.equal((await fetch(baseUrl+'/client-smart/scoring',{headers:mainHeaders})).status,400);
    const customer = await (await fetch(baseUrl+'/crm/individuals/ind_1/360',{headers:mainHeaders})).json();
    const match = customer.assessments.find((r:any)=>r.id===scored.id);
    assert.equal(match.actor_id,'usr_client_1');
    assert.deepEqual(JSON.parse(match.sources),scored.reasonCodes.source.documents);
    assert.equal(db.prepare("SELECT actor_user_id FROM audit_events WHERE action='BORROWER_ASSESSED' AND entity_id=?").get(scored.id)?.actor_user_id,'usr_client_1');
    if (assessData.run.policy_score !== null) {
      assert.ok(assessData.run.policy_score > 0);
    }
    assert.ok(assessData.run.data_confidence > 0);
    assert.ok(assessData.run.qualifying_limit_cents > 0);
    assert.equal(assessData.run.documents_used_count, 4);
    assert.ok(assessData.run.ai_narrative.length > 20);

    const catalogue = await (await fetch(baseUrl+'/credit/products',{headers:authHeader})).json();
    assert.ok(catalogue.products.length>0);
    assert.ok(catalogue.products.every((p:any)=>p.active_facility_count===undefined && p.active_exposure_cents===undefined));
    const scoringGet = await fetch(`${baseUrl}/client-smart/scoring`, { headers: authHeader });
    assert.equal(scoringGet.status, 200);
    const scoringPayload = (await scoringGet.json()) as { documents: any[]; runs: any[] };
    assert.ok(scoringPayload.documents.length >= 3);
    assert.ok(scoringPayload.runs.length >= 1);

    // 2. Automated Paybill Split Payments setup & live listener rules
    const splitInitResp = await fetch(`${baseUrl}/client-smart/split-payments`, { headers: authHeader });
    assert.equal(splitInitResp.status, 200);
    const splitInit = (await splitInitResp.json()) as {
      ritchPaybillNo: string;
      facilities: Array<{ id: string }>;
    };
    assert.equal(splitInit.ritchPaybillNo, '4092811');

    const saveMandateResp = await fetch(`${baseUrl}/client-smart/split-payments/mandate`, {
      method: 'PUT',
      headers: authHeader,
      body: JSON.stringify({
        facilityId: splitInit.facilities?.[0]?.id,
        companyPaybillNo: '5421800',
        companyAccountName: 'Amina Fibre Retail',
        ritchWhitelisted: true,
        darajaConsumerKey: 'daraja_ck_test_991',
        darajaConsumerSecret: 'daraja_cs_test_991',
        darajaPasskey: 'daraja_pk_test_991',
        darajaInitiatorName: 'ritch_split_api',
        webhookUrl: 'https://api.ritchcapital.co.ke/webhooks/daraja/c2b-split',
        monthlyInstalmentKes: 90000,
        billingCycleDays: 30,
        mpesaChargeKes: 55,
      }),
    });
    assert.equal(saveMandateResp.status, 200);

    const testConnResp = await fetch(`${baseUrl}/client-smart/split-payments/test-connection`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({}),
    });
    assert.equal(testConnResp.status, 200);
    const testConnData = (await testConnResp.json()) as { connected: boolean; mandate: { status: string } };
    assert.equal(testConnData.connected, true);
    assert.equal(testConnData.mandate.status, 'ACTIVE');

    // Day 1: sub-threshold inflow (KES 2,000 < KES 3,055 threshold) waits in buffer
    const inf1Resp = await fetch(`${baseUrl}/client-smart/split-payments/inflow`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        amountKes: 2000,
        payerName: 'Customer Alpha',
        mpesaRef: 'MP-SPL-001',
        cycleDate: '2026-11-24',
      }),
    });
    assert.equal(inf1Resp.status, 200);
    const inf1 = (await inf1Resp.json()) as { autoDeducted: boolean; cycle: any };
    const duplicate = await fetch(`${baseUrl}/client-smart/split-payments/inflow`, {
      method: 'POST', headers: authHeader,
      body: JSON.stringify({ amountKes: 2000, mpesaRef: 'MP-SPL-001', cycleDate: '2026-11-24' }),
    });
    assert.equal(duplicate.status, 409);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM split_payment_events WHERE provider_ref='MP-SPL-001' AND event_type='INFLOW_RECEIVED'").get()?.n, 1);
    assert.equal(inf1.autoDeducted, false);
    assert.equal(inf1.cycle.status, 'LISTENING');
    assert.equal(inf1.cycle.available_paybill_balance_cents, kesToCents(2000));
    assert.equal(inf1.cycle.deducted_principal_cents, 0);

    // Day 1: second inflow (KES 3,000 -> total KES 5,000 >= KES 3,055) triggers single deduction, leaves KES 1,945 untouched
    const inf2Resp = await fetch(`${baseUrl}/client-smart/split-payments/inflow`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        amountKes: 3000,
        payerName: 'Customer Beta',
        mpesaRef: 'MP-SPL-002',
        cycleDate: '2026-11-24',
      }),
    });
    assert.equal(inf2Resp.status, 200);
    const inf2 = (await inf2Resp.json()) as { autoDeducted: boolean; cycle: any };
    assert.equal(inf2.autoDeducted, true);
    assert.equal(inf2.cycle.status, 'SATISFIED');
    assert.equal(inf2.cycle.deducted_principal_cents, kesToCents(3000));
    assert.equal(inf2.cycle.deducted_mpesa_fee_cents, kesToCents(55));
    assert.equal(inf2.cycle.untouched_sme_funds_cents, kesToCents(1945));

    // Day 1: subsequent inflow (KES 4,500) after SATISFIED is 100% untouched
    const inf3Resp = await fetch(`${baseUrl}/client-smart/split-payments/inflow`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        amountKes: 4500,
        payerName: 'Customer Gamma',
        mpesaRef: 'MP-SPL-003',
        cycleDate: '2026-11-24',
      }),
    });
    assert.equal(inf3Resp.status, 200);
    const inf3 = (await inf3Resp.json()) as { autoDeducted: boolean; untouchedCents: number; cycle: any };
    assert.equal(inf3.autoDeducted, false);
    assert.equal(inf3.untouchedCents, kesToCents(4500));
    assert.equal(inf3.cycle.deducted_principal_cents, kesToCents(3000));
    assert.equal(inf3.cycle.untouched_sme_funds_cents, kesToCents(6445));

    // Day 2: partial inflows (KES 1,200) -> 11:00 PM EAT sweep takes available net of fee & carries shortfall forward
    const day2InfResp = await fetch(`${baseUrl}/client-smart/split-payments/inflow`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        amountKes: 1200,
        payerName: 'Customer Delta',
        mpesaRef: 'MP-SPL-004',
        cycleDate: '2026-11-25',
      }),
    });
    assert.equal(day2InfResp.status, 200);

    const sweepResp = await fetch(`${baseUrl}/client-smart/split-payments/run-11pm-sweep`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ cycleDate: '2026-11-25' }),
    });
    assert.equal(sweepResp.status, 200);
    const sweepData = (await sweepResp.json()) as {
      closedCycle: any;
      nextDayCycle: any;
      shortfallCarriedForwardCents: number;
    };
    assert.equal(sweepData.closedCycle.status, 'PARTIAL_SWEEP_11PM');
    assert.equal(sweepData.closedCycle.deducted_mpesa_fee_cents, kesToCents(35));
    assert.equal(sweepData.closedCycle.deducted_principal_cents, kesToCents(1165));
    assert.equal(sweepData.shortfallCarriedForwardCents, kesToCents(1835));
    assert.equal(sweepData.nextDayCycle.cycle_date, '2026-11-26');
    assert.equal(sweepData.nextDayCycle.carry_forward_in_cents, kesToCents(1835));
    assert.equal(sweepData.nextDayCycle.total_required_cents, kesToCents(4835));

    // General Ledger remains strictly balanced after split-payment settlements
    assert.equal(getTrialBalance(db).isBalanced, true);
  } finally {
    server.close();
  }
});

test('PRD-CL-01: Client Portal Products Catalogue, Full-Field Application Submission & Borrower Withdrawal Isolation', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const clientToken = createSessionForUser('usr_client_1');
    const smeToken = createSessionForUser('usr_sme1_app');
    const clientHeaders = { Authorization: `Bearer ${clientToken}`, 'Content-Type': 'application/json' };
    const smeHeaders = { Authorization: `Bearer ${smeToken}`, 'Content-Type': 'application/json' };

    // 1. Fetch product catalogue as CLIENT user
    const prodResp = await fetch(`${baseUrl}/credit/products`, { headers: clientHeaders });
    assert.equal(prodResp.status, 200);
    const { products } = (await prodResp.json()) as { products: Array<{ family: string }> };
    const families = new Set(products.map((p) => p.family));
    assert.deepEqual([...families],['INDIVIDUAL_LOAN']);
    const wrongProduct=await fetch(baseUrl+'/credit/applications',{method:'POST',headers:clientHeaders,
      body:JSON.stringify({productFamily:'DIGITAL_INFRASTRUCTURE',structure:'TERM',requestedAmountKes:500000,tenorDays:270,purpose:'Equipment'})});
    assert.equal(wrongProduct.status,400);

    // 2. Submit a full-field individual loan application
    const appResp = await fetch(`${baseUrl}/credit/applications`, {
      method: 'POST',
      headers: clientHeaders,
      body: JSON.stringify({
        productFamily: 'INDIVIDUAL_LOAN',
        structure: 'TERM',
        requestedAmountKes: 50000,
        tenorDays: 90,
        monthlyRevenueKes: 520000,
        monthlyExpenseKes: 240000,
        mrrKes: 400000,
        collateralSummary: 'Fibre OLT hardware & receivables',
        purpose: 'Last-mile fibre buildout',
      }),
    });
    assert.equal(appResp.status, 201);
    const { application } = (await appResp.json()) as {
      application: {
        id: string;
        application_no: string;
        product_family: string;
        tenor_days: number;
        mrr_cents: number;
        collateral_summary: string;
        status: string;
      };
    };
    assert.equal(application.product_family, 'INDIVIDUAL_LOAN');
    assert.equal(application.tenor_days, 90);
    assert.equal(application.mrr_cents, kesToCents(400000));
    assert.equal(application.collateral_summary, 'Fibre OLT hardware & receivables');
    assert.equal(application.status, 'SUBMITTED');

    // 3. Cross-tenant isolation: SME user cannot withdraw Client user's application
    const foreignWithdraw = await fetch(`${baseUrl}/credit/applications/${application.id}/withdraw`, {
      method: 'PATCH',
      headers: smeHeaders,
      body: JSON.stringify({ reason: 'Unauthorized attempt' }),
    });
    assert.equal(foreignWithdraw.status, 403);

    // 4. Owning borrower withdraws pending application -> marks DECLINED + rationale + audit log
    const ownWithdraw = await fetch(`${baseUrl}/credit/applications/${application.id}/withdraw`, {
      method: 'PATCH',
      headers: clientHeaders,
      body: JSON.stringify({ reason: 'Switching facility structure' }),
    });
    assert.equal(ownWithdraw.status, 200);
    const withdrawn = (await ownWithdraw.json()) as {
      application: { status: string; decision_rationale: string };
    };
    assert.equal(withdrawn.application.status, 'DECLINED');
    assert.ok(withdrawn.application.decision_rationale.startsWith('Withdrawn by borrower: Switching facility structure'));

    const aud = db
      .prepare(`SELECT action FROM audit_events WHERE entity_id = ? AND action = 'APPLICATION_WITHDRAWN'`)
      .get(application.id) as { action: string } | undefined;
    assert.equal(aud?.action, 'APPLICATION_WITHDRAWN');

    // 5. Re-withdrawing already-closed application returns 400
    const repeatWithdraw = await fetch(`${baseUrl}/credit/applications/${application.id}/withdraw`, {
      method: 'PATCH',
      headers: clientHeaders,
      body: JSON.stringify({ reason: 'Second attempt' }),
    });
    assert.equal(repeatWithdraw.status, 400);
  } finally {
    server.close();
  }
});

test('FAC-CL-01: Client Portal Facilities Schedule Amortization, Early Payoff Quote, Statement & Cross-Tenant Isolation', async () => {
  setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const clientToken = createSessionForUser('usr_client_1');
    const smeToken = createSessionForUser('usr_sme1_app');
    const clientHeaders = { Authorization: `Bearer ${clientToken}` };
    const smeHeaders = { Authorization: `Bearer ${smeToken}` };

    // 1. Fetch itemized schedule & payoff quote for individual facility fac_ind_1
    const schedResp = await fetch(`${baseUrl}/credit/facilities/fac_ind_1/schedule`, {
      headers: clientHeaders,
    });
    assert.equal(schedResp.status, 200);
    const sched = (await schedResp.json()) as {
      facility: { id: string; facility_no: string };
      summary: {
        disbursedPrincipalCents: number;
        repaidPrincipalCents: number;
        outstandingPrincipalCents: number;
        paidInstalments: number;
        remainingInstalments: number;
      };
      payoffQuote: {
        earlySettlementTotalCents: number;
        remainingScheduledInterestCents: number;
        estimatedInterestSavingsCents: number;
      };
      dailySplit: {
        nextMonthlyInstalmentCents: number;
        dailyTargetCents: number;
        estimatedMpesaFeeCents: number;
      };
      instalments: Array<{
        instalmentNo: number;
        principalCents: number;
        interestCents: number;
        status: string;
      }>;
    };

    assert.equal(sched.facility.id, 'fac_ind_1');
    assert.equal(sched.summary.disbursedPrincipalCents, kesToCents(1200000));
    assert.equal(sched.summary.repaidPrincipalCents, kesToCents(420000));
    assert.equal(sched.summary.outstandingPrincipalCents, kesToCents(780000));
    assert.equal(sched.payoffQuote.earlySettlementTotalCents, kesToCents(780000 + 19200));

    const unpaidPrincipalSum = sched.instalments
      .filter((r) => r.status !== 'PAID')
      .reduce((s, r) => s + r.principalCents, 0);
    assert.equal(unpaidPrincipalSum, kesToCents(780000));
    assert.ok(sched.dailySplit.dailyTargetCents > 0);
    assert.ok(sched.dailySplit.estimatedMpesaFeeCents > 0);

    // 2. Fetch facility statement for fac_ind_1
    const stmtResp = await fetch(`${baseUrl}/credit/facilities/fac_ind_1/statement`, {
      headers: clientHeaders,
    });
    assert.equal(stmtResp.status, 200);
    const stmt = (await stmtResp.json()) as { facility: { id: string } };
    assert.equal(stmt.facility.id, 'fac_ind_1');

    // 3. Cross-tenant isolation: CLIENT cannot inspect SME fac_wc_1; SME cannot inspect CLIENT fac_ind_1
    const clientOnSmeResp = await fetch(`${baseUrl}/credit/facilities/fac_wc_1/schedule`, {
      headers: clientHeaders,
    });
    assert.equal(clientOnSmeResp.status, 403);

    const smeOnClientResp = await fetch(`${baseUrl}/credit/facilities/fac_ind_1/schedule`, {
      headers: smeHeaders,
    });
    assert.equal(smeOnClientResp.status, 403);
  } finally {
    server.close();
  }
});

test('STK-01: M-Pesa STK Push (Client Portal + Employer Portal Facilities & Salary Advance Remittances, Cancellation, Idempotency & Tenant Isolation)', async () => {
  const previousSimulation = process.env.RITCH_ALLOW_SIMULATED_SA_STK;
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const clientToken = createSessionForUser('usr_client_1');
    const smeToken = createSessionForUser('usr_sme1_app');
    const clientHeaders = { Authorization: `Bearer ${clientToken}`, 'Content-Type': 'application/json' };
    const smeHeaders = { Authorization: `Bearer ${smeToken}`, 'Content-Type': 'application/json' };

    delete process.env.RITCH_ALLOW_SIMULATED_FACILITY_STK;
    const simulationOff = await fetch(`${baseUrl}/mpesa/stk/initiate`, {
      method:'POST', headers:smeHeaders, body:JSON.stringify({paymentPurpose:'FACILITY_REPAYMENT',facilityId:'fac_wc_1',amountKes:100,phone:'0712345678'})
    });
    assert.equal(simulationOff.status,503);
    process.env.RITCH_ALLOW_SIMULATED_FACILITY_STK='1';

    // 1. Client Portal pushes M-Pesa STK for KES 50,000 on fac_ind_1 (initial balance KES 780,000)
    const initClientResp = await fetch(`${baseUrl}/mpesa/stk/initiate`, {
      method: 'POST',
      headers: clientHeaders,
      body: JSON.stringify({
        paymentPurpose: 'FACILITY_REPAYMENT',
        facilityId: 'fac_ind_1',
        amountKes: 50000,
        phone: '0712345678',
      }),
    });
    assert.equal(initClientResp.status, 201);
    const { stkRequest: clientStk } = (await initClientResp.json()) as {
      stkRequest: {
        id: string;
        checkout_request_id: string;
        phone_msisdn: string;
        status: string;
        daraja_mode: string;
      };
    };
    assert.equal(clientStk.status, 'PENDING');
    assert.equal(clientStk.phone_msisdn, '254712345678');
    assert.equal(clientStk.daraja_mode, 'SANDBOX_SIMULATED');

    // Confirm PIN on handset -> COMPLETED, receipt created, balance reduced to KES 730,000
    const confirmClientResp = await fetch(`${baseUrl}/mpesa/stk/${clientStk.id}/simulate-callback`, {
      method: 'POST',
      headers: clientHeaders,
      body: JSON.stringify({ outcome: 'ACCEPT', mpesaReceiptNo: 'SLK8STK001' }),
    });
    assert.equal(confirmClientResp.status, 200);
    const confirmClientBody = (await confirmClientResp.json()) as {
      alreadyProcessed: boolean;
      stkRequest: { status: string; mpesa_receipt_no: string; settlement_summary: any };
    };
    assert.equal(confirmClientBody.alreadyProcessed, false);
    assert.equal(confirmClientBody.stkRequest.status, 'COMPLETED');
    assert.equal(confirmClientBody.stkRequest.mpesa_receipt_no, 'SLK8STK001');
    assert.equal(
      confirmClientBody.stkRequest.settlement_summary.facility.outstanding_principal_cents,
      kesToCents(730000)
    );

    // 2. Duplicate Daraja webhook callback must be idempotent (no second deduction)
    const dupWebhook = await fetch(`${baseUrl}/mpesa/stk/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        Body: {
          stkCallback: {
            CheckoutRequestID: clientStk.checkout_request_id,
            ResultCode: 0,
            ResultDesc: 'Success duplicate webhook',
            CallbackMetadata: { Item: [{ Name: 'MpesaReceiptNumber', Value: 'SLK8STK001' }] },
          },
        },
      }),
    });
    assert.equal(dupWebhook.status, 200);
    const facAfterDup = db
      .prepare(`SELECT outstanding_principal_cents FROM facilities WHERE id = 'fac_ind_1'`)
      .get() as { outstanding_principal_cents: number };
    assert.equal(facAfterDup.outstanding_principal_cents, kesToCents(730000));

    // 3. Employer Portal pushes M-Pesa STK on fac_wc_1 -> cancelled on phone (ResultCode 1032) -> zero balance mutation
    const wcBefore = (
      db.prepare(`SELECT outstanding_principal_cents FROM facilities WHERE id = 'fac_wc_1'`).get() as {
        outstanding_principal_cents: number;
      }
    ).outstanding_principal_cents;

    const cancelInitResp = await fetch(`${baseUrl}/mpesa/stk/initiate`, {
      method: 'POST',
      headers: smeHeaders,
      body: JSON.stringify({
        paymentPurpose: 'FACILITY_REPAYMENT',
        facilityId: 'fac_wc_1',
        amountKes: 100000,
        phone: '+254722100200',
      }),
    });
    assert.equal(cancelInitResp.status, 201);
    const { stkRequest: cancelStk } = (await cancelInitResp.json()) as {
      stkRequest: { id: string };
    };

    const cancelCbResp = await fetch(`${baseUrl}/mpesa/stk/${cancelStk.id}/simulate-callback`, {
      method: 'POST',
      headers: smeHeaders,
      body: JSON.stringify({ outcome: 'CANCEL' }),
    });
    assert.equal(cancelCbResp.status, 200);
    const { stkRequest: cancelledStk } = (await cancelCbResp.json()) as {
      stkRequest: { status: string; result_code: number };
    };
    assert.equal(cancelledStk.status, 'CANCELLED');
    assert.equal(cancelledStk.result_code, 1032);
    const wcAfterCancel = (
      db.prepare(`SELECT outstanding_principal_cents FROM facilities WHERE id = 'fac_wc_1'`).get() as {
        outstanding_principal_cents: number;
      }
    ).outstanding_principal_cents;
    assert.equal(wcAfterCancel, wcBefore);

    // 4. Employer Portal pushes M-Pesa STK on fac_wc_1 -> confirmed -> reduces balance by KES 100,000
    const smeFacInitResp = await fetch(`${baseUrl}/mpesa/stk/initiate`, {
      method: 'POST',
      headers: smeHeaders,
      body: JSON.stringify({
        paymentPurpose: 'FACILITY_REPAYMENT',
        facilityId: 'fac_wc_1',
        amountKes: 100000,
        phone: '+254722100200',
      }),
    });
    assert.equal(smeFacInitResp.status, 201);
    const { stkRequest: smeFacStk } = (await smeFacInitResp.json()) as { stkRequest: { id: string } };
    const smeFacConfResp = await fetch(`${baseUrl}/mpesa/stk/${smeFacStk.id}/simulate-callback`, {
      method: 'POST',
      headers: smeHeaders,
      body: JSON.stringify({ outcome: 'ACCEPT', mpesaReceiptNo: 'SLK8SME002' }),
    });
    assert.equal(smeFacConfResp.status, 200);
    const wcAfterPay = (
      db.prepare(`SELECT outstanding_principal_cents FROM facilities WHERE id = 'fac_wc_1'`).get() as {
        outstanding_principal_cents: number;
      }
    ).outstanding_principal_cents;
    assert.equal(wcAfterPay, wcBefore - kesToCents(100000));

    // 5. Employer Portal pushes M-Pesa STK for Salary Advance Remittance (sa_seed_1)
    delete process.env.RITCH_ALLOW_SIMULATED_SA_STK;
    const disabledSimulation = await fetch(`${baseUrl}/mpesa/stk/initiate`, {
      method:'POST',headers:smeHeaders,body:JSON.stringify({paymentPurpose:'SA_REMITTANCE',advanceIds:['sa_seed_1'],phone:'0722100200'}),
    });
    assert.equal(disabledSimulation.status,503);
    process.env.RITCH_ALLOW_SIMULATED_SA_STK = '1';
    const saInitResp = await fetch(`${baseUrl}/mpesa/stk/initiate`, {
      method: 'POST',
      headers: smeHeaders,
      body: JSON.stringify({
        paymentPurpose: 'SA_REMITTANCE',
        advanceIds: ['sa_seed_1'],
        phone: '0722100200',
      }),
    });
    assert.equal(saInitResp.status, 201);
    const { stkRequest: saStk } = (await saInitResp.json()) as {
      stkRequest: { id: string; amount_cents: number };
    };
    assert.equal(saStk.amount_cents, kesToCents(10000));

    const saConfResp = await fetch(`${baseUrl}/mpesa/stk/${saStk.id}/simulate-callback`, {
      method: 'POST',
      headers: smeHeaders,
      body: JSON.stringify({ outcome: 'ACCEPT', mpesaReceiptNo: 'SLK8SA003' }),
    });
    assert.equal(saConfResp.status, 200);
    const { stkRequest: saDone } = (await saConfResp.json()) as {
      stkRequest: { status: string; settlement_summary: { allocatedCount: number } };
    };
    assert.equal(saDone.status, 'COMPLETED');
    assert.equal(saDone.settlement_summary.allocatedCount, 1);

    const saRow = db.prepare(`SELECT status, settlement_ref FROM salary_advances WHERE id = 'sa_seed_1'`).get() as {
      status: string;
      settlement_ref: string;
    };
    assert.equal(saRow.status, 'SETTLED_BY_EMPLOYER_REMITTANCE');
    assert.equal(saRow.settlement_ref, 'REM-SLK8SA003-sa_seed_1');

    // 6. Cross-tenant isolation & balanced General Ledger check
    const crossClient = await fetch(`${baseUrl}/mpesa/stk/initiate`, {
      method: 'POST',
      headers: clientHeaders,
      body: JSON.stringify({
        paymentPurpose: 'FACILITY_REPAYMENT',
        facilityId: 'fac_wc_1',
        amountKes: 5000,
        phone: '0712345678',
      }),
    });
    assert.equal(crossClient.status, 403);

    const crossSme = await fetch(`${baseUrl}/mpesa/stk/initiate`, {
      method: 'POST',
      headers: smeHeaders,
      body: JSON.stringify({
        paymentPurpose: 'FACILITY_REPAYMENT',
        facilityId: 'fac_ind_1',
        amountKes: 5000,
        phone: '0722100200',
      }),
    });
    assert.equal(crossSme.status, 403);

    const tb = getTrialBalance(getDb());
    assert.equal(tb.isBalanced, true);
  } finally {
    if (previousSimulation === undefined) delete process.env.RITCH_ALLOW_SIMULATED_SA_STK;
    else process.env.RITCH_ALLOW_SIMULATED_SA_STK = previousSimulation;
    server.close();
  }
});

test('USR-01: Employer Portal & Client/SME Portal User Provisioning, Real Login Passwords, Role Updates & Deletion', async () => {
  setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const smeAdminToken = createSessionForUser('usr_sme1_app');
    const smeAdminHeaders = { Authorization: `Bearer ${smeAdminToken}`, 'Content-Type': 'application/json' };
    const clientAdminToken = createSessionForUser('usr_client_1');
    const clientAdminHeaders = { Authorization: `Bearer ${clientAdminToken}`, 'Content-Type': 'application/json' };

    // 1. Employer Portal Admin provisions a new user with explicit password + role
    const createSmeResp = await fetch(`${baseUrl}/sme/team`, {
      method: 'POST',
      headers: smeAdminHeaders,
      body: JSON.stringify({
        fullName: 'Mercy Wanjiru',
        email: 'mercy.w@savannafiber.co.ke',
        phone: '+254722445566',
        role: 'FINANCE_MANAGER',
        password: 'Mercy@2027-QA',
      }),
    });
    assert.equal(createSmeResp.status, 201);
    const { user: createdSmeUser } = (await createSmeResp.json()) as {
      user: { id: string; email: string; role: string };
    };
    assert.equal(createdSmeUser.role, 'FINANCE_MANAGER');

    // New SME user logs in with real password -> 200
    const smeLoginResp = await verifiedLogin(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'mercy.w@savannafiber.co.ke', password: 'Mercy@2027-QA' }),
    });
    assert.equal(smeLoginResp.status, 200);

    // Update role & reset password
    const patchSmeResp = await fetch(`${baseUrl}/sme/team/${createdSmeUser.id}`, {
      method: 'PATCH',
      headers: smeAdminHeaders,
      body: JSON.stringify({ role: 'PAYROLL_APPROVER', password: 'MercyNew@2027' }),
    });
    assert.equal(patchSmeResp.status, 200);
    const patchedSme = (await patchSmeResp.json()) as { user: { role: string } };
    assert.equal(patchedSme.user.role, 'PAYROLL_APPROVER');

    const smeReloginResp = await verifiedLogin(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'mercy.w@savannafiber.co.ke', password: 'MercyNew@2027' }),
    });
    assert.equal(smeReloginResp.status, 200);

    // Delete SME user -> subsequent login fails (401)
    const deniedDelete = await fetch(`${baseUrl}/sme/team/${createdSmeUser.id}`, {method: 'DELETE', headers:smeAdminHeaders});
    assert.equal(deniedDelete.status,403);
    const mainHeaders = { Authorization:'Bearer ' + createSessionForUser('usr_admin_1'), 'Content-Type':'application/json' };
    const delSmeResp = await fetch(`${baseUrl}/sme/team/${createdSmeUser.id}?smeId=sme_1`, {
      method: 'DELETE',
      headers: mainHeaders,
    });
    assert.equal(delSmeResp.status, 200);
    const smeDeadLoginResp = await verifiedLogin(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'mercy.w@savannafiber.co.ke', password: 'MercyNew@2027' }),
    });
    assert.equal(smeDeadLoginResp.status, 401);

    // 2. SME / Client Portal Admin provisions a new user with explicit password + role
    const createClientResp = await fetch(`${baseUrl}/client-team`, {
      method: 'POST',
      headers: clientAdminHeaders,
      body: JSON.stringify({
        fullName: 'Daniel Kariuki',
        email: 'daniel@mkash.co.ke',
        phone: '+254733889911',
        role: 'FINANCE_MANAGER',
        password: 'Daniel@2027-QA',
      }),
    });
    assert.equal(createClientResp.status, 201);
    const { user: createdClientUser } = (await createClientResp.json()) as {
      user: { id: string; role: string };
    };
    assert.equal(createdClientUser.role, 'FINANCE_MANAGER');

    const clientLoginResp = await verifiedLogin(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'daniel@mkash.co.ke', password: 'Daniel@2027-QA' }),
    });
    assert.equal(clientLoginResp.status, 200);

    const roster = await fetch(baseUrl + '/client-team?individualId=ind_1', { headers: mainHeaders });
    const { users: rosterUsers } = await roster.json() as { users: Array<{id:string;individual_id:string;created_by_user_id:string}> };
    const member = rosterUsers.find(u => u.id === createdClientUser.id);
    assert.equal(member?.individual_id, 'ind_1');
    assert.equal(member.created_by_user_id, 'usr_client_1');
    assert.equal((await fetch(baseUrl + '/client-team', {headers: mainHeaders})).status, 400);

    // Non-admin role (FINANCE_MANAGER) cannot create another user in /client-team -> 403
    const { token: fmToken } = (await clientLoginResp.json()) as { token: string };
    const nonAdminAttempt = await fetch(`${baseUrl}/client-team`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fmToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Unauthorized User',
        email: 'unauth@mkash.co.ke',
        role: 'VIEWER',
        password: 'Test@2027',
      }),
    });
    assert.equal(nonAdminAttempt.status, 403);

    // Client Admin updates role -> VIEWER and then deletes user
    const patchClientResp = await fetch(`${baseUrl}/client-team/${createdClientUser.id}`, {
      method: 'PATCH',
      headers: clientAdminHeaders,
      body: JSON.stringify({ role: 'VIEWER' }),
    });
    assert.equal(patchClientResp.status, 200);
    assert.equal(((await patchClientResp.json()) as { user: { role: string } }).user.role, 'VIEWER');

    const viewerWrite = await fetch(baseUrl + '/operations/support-cases', {
      method:'POST', headers:{Authorization:'Bearer '+fmToken,'Content-Type':'application/json'},
      body:JSON.stringify({subject:'Viewer test',description:'Read-only role check'}),
    });
    assert.equal(viewerWrite.status,403);
    const delClientResp = await fetch(`${baseUrl}/client-team/${createdClientUser.id}`, {
      method: 'DELETE',
      headers: clientAdminHeaders,
    });
    assert.equal(delClientResp.status, 200);
  } finally {
    server.close();
  }
});

test('RBAC-01: Live Settings Role Permissions, Widget Visibility & Backend Route/Capability Enforcement', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. Create a custom Registration Clerk role with view/add but NO delete/approve
    const roleResp = await fetch(`${baseUrl}/operations/settings/roles`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'Registration Clerk',
        description: 'View SMEs & Individuals and register branches without deleting or Settings access',
        capabilities: { can_view: true, can_add: true, can_edit: false, can_del: false, can_approve: false },
      }),
    });
    assert.equal(roleResp.status, 201);
    const { role: clerkRole } = (await roleResp.json()) as { role: { id: string; code: string } };
    assert.equal(clerkRole.code, 'REGISTRATION_CLERK');

    // 2. Grant ONLY registration:smes & registration:branches permissions + wgt_core_kpis widget
    const permResp = await fetch(`${baseUrl}/operations/settings/permissions`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        roleId: clerkRole.id,
        items: [
          { moduleKey: 'registration', submoduleId: 'registration:smes', allowed: true },
          { moduleKey: 'registration', submoduleId: 'registration:branches', allowed: true },
          { moduleKey: 'settings', submoduleId: 'settings:roles', allowed: false },
        ],
      }),
    });
    assert.equal(permResp.status, 200);

    const wgtResp = await fetch(`${baseUrl}/operations/settings/widgets`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        roleId: clerkRole.id,
        items: [
          { widgetKey: 'wgt_core_kpis', category: 'Dashboard', allowed: true },
          { widgetKey: 'wgt_disbursement_velocity', category: 'Dashboard', allowed: false },
        ],
      }),
    });
    assert.equal(wgtResp.status, 200);

    // 3. Provision user assigned to REGISTRATION_CLERK (verify role_id link & password login)
    const usrResp = await fetch(`${baseUrl}/operations/settings/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        fullName: 'Alice Clerk',
        email: 'alice.clerk@mkash.co.ke',
        portal: 'ADMIN',
        role: 'REGISTRATION_CLERK',
        password: 'Clerk@2027-QA',
      }),
    });
    assert.equal(usrResp.status, 201);
    const createdUsr = (await usrResp.json()) as { user: { id: string } };
    const dbUserRow = db.prepare(`SELECT role_id FROM users WHERE id = ?`).get(createdUsr.user.id) as { role_id: string };
    assert.equal(dbUserRow.role_id, clerkRole.id);

    // 4. Clerk logs in -> receives resolved capabilities, allowedSubmodules & allowedWidgets
    const loginResp = await verifiedLogin(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'alice.clerk@mkash.co.ke', password: 'Clerk@2027-QA' }),
    });
    assert.equal(loginResp.status, 200);
    const loginData = (await loginResp.json()) as {
      token: string;
      user: {
        roleId: string;
        access: {
          capabilities: { canAdd: boolean; canEdit: boolean; canDelete: boolean };
          allowedSubmodules: string[];
          allowedWidgets: string[];
        };
      };
    };
    assert.equal(loginData.user.roleId, clerkRole.id);
    assert.equal(loginData.user.access.capabilities.canAdd, true);
    assert.equal(loginData.user.access.capabilities.canEdit, false);
    assert.equal(loginData.user.access.capabilities.canDelete, false);
    assert.ok(loginData.user.access.allowedSubmodules.includes('registration:smes'));
    assert.ok(!loginData.user.access.allowedSubmodules.includes('settings:roles'));
    assert.ok(loginData.user.access.allowedWidgets.includes('wgt_core_kpis'));
    assert.ok(!loginData.user.access.allowedWidgets.includes('wgt_disbursement_velocity'));

    // 5. Enforce RBAC on routes: allowed to GET /crm/customers (200), denied Settings GET /operations/settings (403), denied PATCH /crm/smes/sme_1 (403 missing canEdit)
    const clerkHeaders = { Authorization: `Bearer ${loginData.token}`, 'Content-Type': 'application/json' };
    assert.equal((await fetch(`${baseUrl}/crm/customers`, { headers: clerkHeaders })).status, 200);
    assert.equal((await fetch(`${baseUrl}/operations/settings`, { headers: clerkHeaders })).status, 403);
    assert.equal(
      (
        await fetch(`${baseUrl}/crm/smes/sme_1`, {
          method: 'PATCH',
          headers: clerkHeaders,
          body: JSON.stringify({ kybStatus: 'VERIFIED' }),
        })
      ).status,
      403
    );

    // Phase 1 fixes: restricted clerk also receives 403 on PATCH /operations/settings/:key, rate-overrides, GET /crm/kyc, POST /crm/kyc/documents
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/NON_EXISTENT_KEY`, {
          method: 'PATCH',
          headers: clerkHeaders,
          body: JSON.stringify({ value: 'x' }),
        })
      ).status,
      403
    );
    assert.equal((await fetch(`${baseUrl}/crm/kyc`, { headers: clerkHeaders })).status, 403);
    assert.equal(
      (
        await fetch(`${baseUrl}/crm/kyc/documents`, {
          method: 'POST',
          headers: clerkHeaders,
          body: JSON.stringify({ subjectType: 'SME', subjectId: 'sme_1', docType: 'CR12', title: 'CR12', fileName: 'cr12.pdf' }),
        })
      ).status,
      403
    );

    // Deleting a custom role while users remain assigned is rejected cleanly (400)
    assert.equal((await fetch(`${baseUrl}/operations/settings/roles/${clerkRole.id}`, { method: 'DELETE', headers: adminHeaders })).status, 400);
  } finally {
    server.close();
  }
});

test('REG-01: Full Registration & KYC Lifecycle Interlinked with Portal Users, Branches, Directors & 360 View', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const headers = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    const emptyProfile = await fetch(`${baseUrl}/operations/settings/profile`, {
      method: 'PUT', headers, body: JSON.stringify({ cbkLicense: '', settlementBank: '' }),
    });
    assert.equal(emptyProfile.status, 200);
    const settings = await (await fetch(`${baseUrl}/operations/settings`, { headers })).json() as any;
    assert.equal(settings.profile.cbkLicense, '');
    assert.equal(settings.profile.settlementBank, '');
    const incomplete = await fetch(`${baseUrl}/crm/smes`, {
      method: 'POST', headers, body: JSON.stringify({legalName: 'Incomplete', registrationNumber: 'QA-01', kraPin: 'QA'}),
    });
    assert.equal(incomplete.status, 400);

    // 1. Register SME + linked Employer Portal login + affiliate attribution
    const smeResp = await fetch(`${baseUrl}/crm/smes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        advanceFeePct:'6.5',legalName: 'Rift Fibre Networks Ltd',
        tradingName: 'Rift Fibre',
        registrationNumber: 'PVT-RIFT-889',
        kraPin: 'P051889900K',
        sector: 'ISP / Telecommunications',
        isIspTelecom: true,
        county: 'Nakuru',
        address: 'Kenyatta Ave, Nakuru',
        primaryContactName: 'Peter Korir',
        primaryContactPhone: '+254722900100',
        primaryContactEmail: 'peter.korir@riftfibre.co.ke',
        nextPayrollDate: '2026-11-28',
        referredByAffiliateId: 'aff_1',
        createPortalUser: true,
        portalPassword: 'RiftUser@2027',
      }),
    });
    assert.equal(smeResp.status, 201);
    const { sme, portalUser } = (await smeResp.json()) as {
      sme: { id: string; referred_by_affiliate_id: string };
      portalUser: { email: string; role: string };
    };
    assert.equal(sme.referred_by_affiliate_id, 'aff_1');
    assert.equal(portalUser.email, 'peter.korir@riftfibre.co.ke');
    assert.equal(portalUser.role, 'PRIMARY_OWNER');

    // Linked SME portal user can log in immediately
    const smeLogin = await verifiedLogin(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'peter.korir@riftfibre.co.ke', password: 'RiftUser@2027' }),
    });
    assert.equal(smeLogin.status, 200);

    // 2. Branch & Director CRUD + Customer 360 cross-module check
    const brResp = await fetch(`${baseUrl}/crm/smes/${sme.id}/branches`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ branchName: 'Nakuru NOC', branchType: 'NOC', county: 'Nakuru', address: 'Westside Mall' }),
    });
    assert.equal(brResp.status, 201);
    const { branch } = (await brResp.json()) as { branch: { id: string } };

    const dirResp = await fetch(`${baseUrl}/crm/smes/${sme.id}/directors`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ fullName: 'Peter Korir', nationalId: '28445511', capacity: 'DIRECTOR', ownershipPct: 60 }),
    });
    assert.equal(dirResp.status, 201);
    const { director } = (await dirResp.json()) as { director: { id: string } };

    assert.equal(
      (
        await fetch(`${baseUrl}/crm/directors/${director.id}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ verified: true }),
        })
      ).status,
      200
    );

    const view360Resp = await fetch(`${baseUrl}/crm/smes/${sme.id}/360`, { headers });
    assert.equal(view360Resp.status, 200);
    const view360 = (await view360Resp.json()) as {
      portalUsers: Array<{ email: string }>;
      branches: Array<{ id: string }>;
      directors: Array<{ id: string; verified: number }>;
    };
    assert.equal(view360.portalUsers[0].email, 'peter.korir@riftfibre.co.ke');
    assert.equal(view360.branches.length, 1);
    assert.equal(view360.directors[0].verified, 1);

    // Clean delete branch & director works
    assert.equal((await fetch(`${baseUrl}/crm/branches/${branch.id}`, { method: 'DELETE', headers })).status, 200);
    assert.equal((await fetch(`${baseUrl}/crm/directors/${director.id}`, { method: 'DELETE', headers })).status, 200);

    // Verify db FK check intact
    assert.equal((db.prepare(`SELECT COUNT(*) AS cnt FROM sme_branches WHERE sme_id = ?`).get(sme.id) as { cnt: number }).cnt, 0);

    const original = Buffer.from('Seed permit evidence');
    const borrowerHeaders = { ...headers, Authorization: 'Bearer ' + createSessionForUser('usr_client_1') };
    const submission = { title: 'Borrower seed permit', docType: 'BUSINESS_PERMIT', fileName: 'permit.txt' };
    const upload = (body: object) => fetch(baseUrl + '/crm/kyc/documents', {
      method: 'POST', headers: borrowerHeaders, body: JSON.stringify(body),
    });
    assert.equal((await upload(submission)).status, 400);
    const saved = await upload({ ...submission, contentBase64: original.toString('base64') });
    assert.equal(saved.status, 201);
    const { document: permit } = await saved.json() as { document: { id: string; subject_id: string; uploaded_by: string } };
    assert.equal(permit.subject_id, 'ind_1');
    assert.equal(permit.uploaded_by, 'usr_client_1');
    for (const reader of [borrowerHeaders, headers]) {
      const download = await fetch(baseUrl + '/crm/kyc/documents/' + permit.id + '/original', { headers: reader });
      assert.equal(download.status, 200);
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), original);
    }
    const customer = await (await fetch(baseUrl + '/crm/individuals/ind_1/360', { headers })).json() as {
      auditTrail: Array<{ entity_id: string; actor_user_id: string; action: string }>;
    };
    assert(customer.auditTrail.some(e => e.entity_id === permit.id && e.actor_user_id === 'usr_client_1' && e.action === 'KYC_DOCUMENT_UPLOADED'));

    // 3. KYC document upload, 404 on invalid verify ID, persistence of rejection notes & audit_events
    const docResp = await fetch(`${baseUrl}/crm/kyc/documents`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        subjectType: 'SME',
        subjectId: sme.id,
        docType: 'CR12',
        title: 'Rift Fibre CR12',
        fileName: '../../../../tmp/rift_cr12.pdf',
        contentBase64: Buffer.from('Rift Fibre CR12 evidence').toString('base64'),
      }),
    });
    assert.equal(docResp.status, 201);
    const { document: docRow } = (await docResp.json()) as { document: { id: string; file_name: string } };
    assert.equal(docRow.file_name, 'rift_cr12.pdf');

    assert.equal(
      (
        await fetch(`${baseUrl}/crm/kyc/documents/doc_missing_404/verify`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ status: 'VERIFIED' }),
        })
      ).status,
      404
    );

    const rejResp = await fetch(`${baseUrl}/crm/kyc/documents/${docRow.id}/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ status: 'REJECTED', notes: 'Expired TCC missing' }),
    });
    assert.equal(rejResp.status, 200);
    const rejData = (await rejResp.json()) as { document: { status: string; notes: string } };
    assert.equal(rejData.document.status, 'REJECTED');
    assert.equal(rejData.document.notes, 'Expired TCC missing');

    const verify = (data: Record<string, string>) => fetch(`${baseUrl}/crm/kyc/verify-external`, {
      method: 'POST', headers, body: JSON.stringify({ subjectType: 'SME', subjectId: sme.id, provider: 'SANCTIONS', ...data }),
    });
    assert.equal((await verify({ resultStatus: 'MATCHED' })).status, 400);
    const pending = await verify({});
    assert.equal(pending.status, 201);
    assert.equal(((await pending.json()) as any).check.result_status, 'PENDING');
    const reviewed = await verify({ resultStatus: 'MISMATCH', referenceNo: 'QA-EVIDENCE-001', summary: 'Name differs on report' });
    assert.equal(reviewed.status, 201);
    const check = ((await reviewed.json()) as any).check;
    const event = db.prepare('SELECT actor_user_id, correlation_id, after_json FROM audit_events WHERE entity_id = ?').get(check.id)!;
    assert.equal(event.actor_user_id, 'usr_admin_1');
    assert.equal(event.correlation_id, sme.id);
    assert.equal(JSON.parse(String(event.after_json)).referenceNo, 'QA-EVIDENCE-001');

    // Audit trail captures KYC + branch/director mutations
    const audCount = (db.prepare(`SELECT COUNT(*) AS cnt FROM audit_events WHERE correlation_id = ? OR sme_id = ?`).get(sme.id, sme.id) as { cnt: number }).cnt;
    assert.ok(audCount >= 5);
  } finally {
    server.close();
  }
});

test('CRM-01: CRM & Affiliates RBAC, Interlinked Conversion (Lead -> Opp -> Registered Customer), Campaign ROI & SME Attribution Sync', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const headers = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. Restricted role without crm:* / affiliates:* / write capabilities gets 403 on all Phase 2 routes
    const roleResp = await fetch(`${baseUrl}/operations/settings/roles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Phase2 Restricted Role', capabilities: { can_view: true, can_add: false, can_edit: false, can_approve: false, can_pay: false } }),
    });
    assert.equal(roleResp.status, 201);
    const { role: restrictedRole } = (await roleResp.json()) as { role: { id: string; code: string } };
    const usrResp = await fetch(`${baseUrl}/operations/settings/users`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ fullName: 'Phase2 Restricted', email: 'phase2.clerk@mkash.co.ke', portal: 'ADMIN', role: restrictedRole.code, password: 'Phase2@2027-QA' }),
    });
    assert.equal(usrResp.status, 201);
    const rLogin = await (await verifiedLogin(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'phase2.clerk@mkash.co.ke', password: 'Phase2@2027-QA' }),
    })).json() as { token: string };
    const rHeaders = { Authorization: `Bearer ${rLogin.token}`, 'Content-Type': 'application/json' };

    assert.equal((await fetch(`${baseUrl}/crm/leads`, { headers: rHeaders })).status, 403);
    assert.equal((await fetch(`${baseUrl}/affiliate/overview`, { headers: rHeaders })).status, 403);
    assert.equal((await fetch(`${baseUrl}/affiliate/partners`, { method: 'POST', headers: rHeaders, body: JSON.stringify({}) })).status, 403);

    // 2. Registering SME with affiliate attribution auto-creates APPROVED affiliate_referrals record
    const regSmeResp = await fetch(`${baseUrl}/crm/smes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        advanceFeePct:'6.5',legalName: 'Coast Fibre Grids Ltd',
        registrationNumber: 'PVT-CFG-100',
        kraPin: 'P051CFG100K',
        sector: 'ISP / Telecommunications',
        county: 'Mombasa',
        address: 'Nyali',
        primaryContactName: 'Omar Hassan',
        primaryContactPhone: '+254722111000',
        primaryContactEmail: 'omar@coastfibre.co.ke',
        nextPayrollDate: '2026-12-28',
        referredByAffiliateId: 'aff_1',
      }),
    });
    assert.equal(regSmeResp.status, 201);
    const { sme: regSme } = (await regSmeResp.json()) as { sme: { id: string } };
    const autoRef = db.prepare(`SELECT attribution_status FROM affiliate_referrals WHERE sme_id = ? AND affiliate_id = 'aff_1'`).get(regSme.id) as { attribution_status: string } | undefined;
    assert.equal(autoRef?.attribution_status, 'APPROVED');

    // 3. Campaign -> Lead -> Promote -> Convert creates NEW SME customer (not sme_1) & increments campaign conversions_count
    const cmpResp = await fetch(`${baseUrl}/crm/campaigns`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Q4 Backhaul Blitz', channel: 'LINKEDIN_B2B', budgetKes: 150000 }),
    });
    assert.equal(cmpResp.status, 201);
    const { campaign } = (await cmpResp.json()) as { campaign: { id: string } };

    const ldResp = await fetch(`${baseUrl}/crm/leads`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        leadType: 'SME',
        businessOrName: 'Turkana Backhaul Holdings',
        contactName: 'Faith Eregae',
        phone: '+254711908877',
        location: 'Lodwar',
        productInterest: 'WORKING_CAPITAL',
        source: 'AFFILIATE',
        campaignId: campaign.id,
        affiliateId: 'aff_1',
        estimatedValueKes: 4200000,
      }),
    });
    assert.equal(ldResp.status, 201);
    const { lead } = (await ldResp.json()) as { lead: { id: string } };

    const promResp = await fetch(`${baseUrl}/crm/leads/${lead.id}/promote`, { method: 'POST', headers });
    assert.equal(promResp.status, 201);
    const { opportunity } = (await promResp.json()) as { opportunity: { id: string } };
    assert.equal((await fetch(`${baseUrl}/crm/leads/${lead.id}/promote`, { method: 'POST', headers })).status, 400);

    const missingBorrower = await fetch(`${baseUrl}/crm/opportunities/${opportunity.id}/convert`, { method: 'POST', headers });
    assert.equal(missingBorrower.status, 409);
    const registered = await fetch(`${baseUrl}/crm/smes`, {
      method: 'POST', headers, body: JSON.stringify({
        advanceFeePct:'6.5',legalName: 'Turkana Backhaul Holdings', tradingName: 'Turkana Backhaul Holdings',
        registrationNumber: 'TEST-CRM-401', kraPin: 'P000000401A', sector: 'Technology', county: 'Turkana',
        address: 'Seed office', primaryContactName: 'Faith Eregae', primaryContactPhone: '+254711908877',
        primaryContactEmail: 'source@example.invalid', nextPayrollDate: '2026-12-28', referredByAffiliateId: 'aff_1',
      }),
    });
    assert.equal(registered.status, 201);
    const convResp = await fetch(`${baseUrl}/crm/opportunities/${opportunity.id}/convert`, { method: 'POST', headers });
    assert.equal(convResp.status, 201);
    const { application } = (await convResp.json()) as { application: { borrower_id: string; borrower_type: string } };
    const submission = db.prepare("SELECT id FROM credit_applications WHERE borrower_id=? AND risk_score IS NULL AND affordability_status='PENDING'").get(application.borrower_id);
    assert.ok(submission);
    const creator = db.prepare("SELECT actor, correlation_id FROM record_provenance WHERE record_table='credit_applications' AND record_key=? AND operation='insert'").get(submission.id);
    assert.equal(creator?.actor, 'usr_admin_1');
    assert.ok(creator?.correlation_id);
    const relatedWrites = db.prepare('SELECT DISTINCT record_table FROM record_provenance WHERE correlation_id=?').all(creator!.correlation_id);
    for (const table of ['opportunities','leads','credit_applications','application_submission_sources','audit_events']) {
      assert.ok(relatedWrites.some(row => row.record_table === table), table);
    }
    assert.equal(application.borrower_type, 'SME');
    assert.notEqual(application.borrower_id, 'sme_1');
    const createdCustomer = db.prepare(`SELECT legal_name, referred_by_affiliate_id FROM smes WHERE id = ?`).get(application.borrower_id) as { legal_name: string; referred_by_affiliate_id: string } | undefined;
    assert.equal(createdCustomer?.legal_name, 'Turkana Backhaul Holdings');
    assert.equal(createdCustomer?.referred_by_affiliate_id, 'aff_1');

    const cmpAfter = db.prepare(`SELECT leads_count, conversions_count FROM campaigns WHERE id = ?`).get(campaign.id) as { leads_count: number; conversions_count: number };
    assert.equal(cmpAfter.leads_count, 1);
    assert.equal(cmpAfter.conversions_count, 1);

    // 4. Nonexistent referral approval & invalid commission status return clean 404/400
    assert.equal(
      (
        await fetch(`${baseUrl}/affiliate/referrals/ref_missing_404/approve`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ smeId: 'sme_1', attributionStatus: 'APPROVED' }),
        })
      ).status,
      404
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/affiliate/commissions/com_missing_404/status`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ status: 'APPROVED' }),
        })
      ).status,
      404
    );
  } finally {
    server.close();
  }
});

test('CRD-01: Phase 3 Credit & Collateral RBAC, Product PII Isolation, State-Machine Guards & Perfection Invariants', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const clientToken = createSessionForUser('usr_client_1');
    const smeToken = createSessionForUser('usr_sme1_app');
    const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. Non-ADMIN portals get /credit/products WITHOUT admin PII (smes, individuals) or pricingHistory
    for (const tok of [clientToken, smeToken]) {
      const pResp = await fetch(`${baseUrl}/credit/products`, { headers: { Authorization: `Bearer ${tok}` } });
      assert.equal(pResp.status, 200);
      const body = (await pResp.json()) as Record<string, unknown>;
      assert.ok(Array.isArray(body.products));
      assert.equal(body.smes, undefined);
      assert.equal(body.individuals, undefined);
      assert.equal(body.pricingHistory, undefined);
    }

    // 2. Restricted ADMIN role without credit/assets permissions receives 403 across Phase 3 endpoints
    const roleResp = await fetch(`${baseUrl}/operations/settings/roles`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'Phase3 Restricted Viewer',
        capabilities: { can_view: true, can_add: false, can_edit: false, can_del: false, can_approve: false },
      }),
    });
    assert.equal(roleResp.status, 201);
    const { role: obsRole } = (await roleResp.json()) as { role: { id: string; code: string } };

    const usrResp = await fetch(`${baseUrl}/operations/settings/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        fullName: 'Phase3 Restricted User',
        email: 'obs_credit@mkash.co.ke',
        portal: 'ADMIN',
        role: obsRole.code,
        password: 'Phase3@2027-QA',
      }),
    });
    assert.equal(usrResp.status, 201);

    const obsLogin = (await (
      await verifiedLogin(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'obs_credit@mkash.co.ke', password: 'Phase3@2027-QA' }),
      })
    ).json()) as { token: string };
    const obsHeaders = { Authorization: `Bearer ${obsLogin.token}`, 'Content-Type': 'application/json' };

    assert.equal((await fetch(`${baseUrl}/credit/products`, { headers: obsHeaders })).status, 403);
    assert.equal((await fetch(`${baseUrl}/credit/applications`, { headers: obsHeaders })).status, 403);
    assert.equal((await fetch(`${baseUrl}/credit/assets`, { headers: obsHeaders })).status, 403);
    assert.equal(
      (
        await fetch(`${baseUrl}/credit/applications/app_pending_1/decide`, {
          method: 'POST',
          headers: obsHeaders,
          body: JSON.stringify({ decision: 'DECLINE', rationale: 'Blocked by RBAC' }),
        })
      ).status,
      403
    );

    // Grant read-only credit & assets access without canEdit / canApprove and verify mutation 403s
    const permResp = await fetch(`${baseUrl}/operations/settings/permissions`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        roleId: obsRole.id,
        items: [
          { moduleKey: 'credit', submoduleId: 'credit:applications', allowed: true },
          { moduleKey: 'credit', submoduleId: 'credit:decisions', allowed: true },
          { moduleKey: 'credit', submoduleId: 'credit:products', allowed: true },
          { moduleKey: 'assets', submoduleId: 'assets:registry', allowed: true },
        ],
      }),
    });
    assert.equal(permResp.status, 200);
    assert.equal((await fetch(`${baseUrl}/credit/applications`, { headers: obsHeaders })).status, 200);
    assert.equal(
      (
        await fetch(`${baseUrl}/credit/applications/app_pending_1/decide`, {
          method: 'POST',
          headers: obsHeaders,
          body: JSON.stringify({ decision: 'APPROVE', rationale: 'No canApprove cap' }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/credit/assets/ast_1/release`, {
          method: 'POST',
          headers: obsHeaders,
          body: JSON.stringify({ reason: 'Unauthorized release' }),
        })
      ).status,
      403
    );

    // 3. State-machine & validation guards on Assessment and Decide endpoints
    const badAssess = await fetch(`${baseUrl}/credit/applications/app_pending_1/assessment`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ status: 'DISBURSED' }),
    });
    assert.equal(badAssess.status, 400);

    const badDecisionEnum = await fetch(`${baseUrl}/credit/applications/app_pending_1/decide`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ decision: 'INVALID_MAGIC', rationale: 'Must reject invalid enum' }),
    });
    assert.equal(badDecisionEnum.status, 400);

    // Create fresh application, decline it cleanly, verify re-deciding is blocked with 400 and audit events exist
    const createApp = await fetch(`${baseUrl}/credit/applications`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        borrowerType: 'SME',
        borrowerId: 'sme_1',
        productFamily: 'WORKING_CAPITAL',
        structure: 'TERM',
        requestedAmountKes: 500000,
        tenorDays: 180,
        purpose: 'Phase 3 state-machine verification',
        monthlyRevenueKes: 900000,
        monthlyExpenseKes: 450000,
      }),
    });
    assert.equal(createApp.status, 201);
    const { application: newApp } = (await createApp.json()) as { application: { id: string } };

    const declineOk = await fetch(`${baseUrl}/credit/applications/${newApp.id}/decide`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ decision: 'DECLINE', rationale: 'Committee decline test' }),
    });
    assert.equal(declineOk.status, 200);

    const doubleDecide = await fetch(`${baseUrl}/credit/applications/${newApp.id}/decide`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ decision: 'APPROVE', rationale: 'Attempt double-decision after decline' }),
    });
    assert.equal(doubleDecide.status, 400);

    const audRows = db
      .prepare(`SELECT action FROM audit_events WHERE entity_id = ?`)
      .all(newApp.id) as Array<{ action: string }>;
    assert.ok(audRows.some((r) => r.action === 'CREDIT_APPLICATION_SUBMITTED'));
    assert.ok(audRows.some((r) => r.action === 'CREDIT_DECISION_LOGGED'));

    // 4. Collateral perfection invariants (non-assignable ISP_LICENCE & movable assets lacking MPSR)
    const badIspPerf = await fetch(`${baseUrl}/credit/assets`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        smeId: 'sme_1',
        assetCategory: 'ISP_LICENCE',
        title: 'CAK Tier 3 Licence',
        identifierOrSerial: 'CAK-BAD-01',
        valuationKes: 1000000,
        pledgeableLegalStatus: 'PLEDGEABLE_PERFECTED',
      }),
    });
    assert.equal(badIspPerf.status, 400);

    const badMpsrPerf = await fetch(`${baseUrl}/credit/assets`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        smeId: 'sme_1',
        assetCategory: 'NETWORK_EQUIPMENT',
        title: 'Core Router Missing MPSR',
        identifierOrSerial: 'RTR-NO-MPSR',
        valuationKes: 1500000,
        pledgeableLegalStatus: 'PLEDGEABLE_PERFECTED',
      }),
    });
    assert.equal(badMpsrPerf.status, 400);
  } finally {
    server.close();
  }
});

test('FAC-01: Phase 4 Loans & Payroll Ops RBAC, Cross-Portal Isolation, 100%-Netted GL Posting & Ceiling Guards', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const empToken = createSessionForUser('usr_emp_1');
    const sme1AppToken = createSessionForUser('usr_sme1_app');
    const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };
    const sme1Headers = { Authorization: `Bearer ${sme1AppToken}`, 'Content-Type': 'application/json' };

    // 1. Restricted ADMIN role gets 403 across Phase 4 endpoints
    const roleResp = await fetch(`${baseUrl}/operations/settings/roles`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'Phase4 Restricted Obs',
        capabilities: { can_view: true, can_add: false, can_edit: false, can_del: false, can_approve: false, can_pay: false },
      }),
    });
    assert.equal(roleResp.status, 201);
    const { role: obsRole } = (await roleResp.json()) as { role: { id: string; code: string } };

    const usrResp = await fetch(`${baseUrl}/operations/settings/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        fullName: 'Phase4 Obs User',
        email: 'obs_phase4@mkash.co.ke',
        portal: 'ADMIN',
        role: obsRole.code,
        password: 'Phase4@2027-QA',
      }),
    });
    assert.equal(usrResp.status, 201);

    const obsLogin = (await (
      await verifiedLogin(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'obs_phase4@mkash.co.ke', password: 'Phase4@2027-QA' }),
      })
    ).json()) as { token: string };
    const obsHeaders = { Authorization: `Bearer ${obsLogin.token}`, 'Content-Type': 'application/json' };

    assert.equal((await fetch(`${baseUrl}/credit/facilities`, { headers: obsHeaders })).status, 403);
    assert.equal((await fetch(`${baseUrl}/credit/facilities/fac_wc_1/statement`, { headers: obsHeaders })).status, 403);
    assert.equal((await fetch(`${baseUrl}/sme/payroll-batches`, { headers: obsHeaders })).status, 403);
    assert.equal((await fetch(`${baseUrl}/employee/me`, { headers: obsHeaders })).status, 403);

    // Grant read-only loans:register & payroll:batches -> GET 200, mutations still 403
    const permResp = await fetch(`${baseUrl}/operations/settings/permissions`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        roleId: obsRole.id,
        items: [
          { moduleKey: 'loans', submoduleId: 'loans:register', allowed: true },
          { moduleKey: 'payroll', submoduleId: 'payroll:batches', allowed: true },
        ],
      }),
    });
    assert.equal(permResp.status, 200);
    assert.equal((await fetch(`${baseUrl}/credit/facilities`, { headers: obsHeaders })).status, 200);
    assert.equal((await fetch(`${baseUrl}/sme/payroll-batches`, { headers: obsHeaders })).status, 200);
    assert.equal(
      (
        await fetch(`${baseUrl}/credit/facilities/fac_wc_1/drawdown`, {
          method: 'POST',
          headers: obsHeaders,
          body: JSON.stringify({ amountKes: 50000 }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/credit/facilities/fac_wc_1/restructure`, {
          method: 'POST',
          headers: obsHeaders,
          body: JSON.stringify({ newMaturityDate: '2027-06-30', reason: 'Restricted' }),
        })
      ).status,
      403
    );

    // 2. Cross-portal isolation: EMPLOYEE cannot inspect /credit/facilities/:id/statement, SME cannot use foreign drawdownId
    assert.equal(
      (await fetch(`${baseUrl}/credit/facilities/fac_wc_1/statement`, { headers: { Authorization: `Bearer ${empToken}` } })).status,
      403
    );
    const foreignDrwRepay = await fetch(`${baseUrl}/sme/repayments/manual`, {
      method: 'POST',
      headers: sme1Headers,
      body: JSON.stringify({
        facilityId: 'fac_pf_1',
        drawdownId: 'drw_wrong_facility',
        channel: 'BANK_TRANSFER',
        externalRef: 'EFT-BAD-DRW',
        amountKes: 50000,
      }),
    });
    assert.equal(foreignDrwRepay.status, 400);

    // Overpayment beyond outstanding principal is rejected cleanly
    const overpay = await fetch(`${baseUrl}/sme/repayments/manual`, {
      method: 'POST',
      headers: sme1Headers,
      body: JSON.stringify({
        facilityId: 'fac_pf_1',
        channel: 'BANK_TRANSFER',
        externalRef: 'EFT-OVERPAY',
        amountKes: 9000000,
      }),
    });
    assert.equal(overpay.status, 400);

    // 3. Ad-hoc drawdown blocked on PAYROLL_FINANCING, works on revolving WORKING_CAPITAL with audit event
    assert.equal(
      (
        await fetch(`${baseUrl}/credit/facilities/fac_pf_1/drawdown`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ amountKes: 50000 }),
        })
      ).status,
      400
    );
    const drawWorkingCapital = (amountKes: number) => fetch(`${baseUrl}/credit/facilities/fac_wc_1/drawdown`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ amountKes, requestId: 'working-capital-retry', statementRef: 'QA-WC-OUT' }),
    });
    assert.equal((await drawWorkingCapital(0.001)).status, 400);
    assert.equal((await drawWorkingCapital(100000.01)).status,409);
    // The bank line shows what was sent: the drawdown less its processing and access fees.
    const lineFees = db.prepare("SELECT fee_bps f, access_fee_bps a FROM facilities WHERE id='fac_wc_1'").get()!;
    const wcSent = 10000001 - Math.round(10000001 * Number(lineFees.f) / 10000) - Math.round(10000001 * Number(lineFees.a) / 10000);
    seedFacilityStatement(db,'fac_wc_1','QA-WC-OUT','OUTBOUND',wcSent);
    const wcDrw = await drawWorkingCapital(100000.01);
    assert.equal(wcDrw.status, 201);
    const { drawdownId } = await wcDrw.json() as { drawdownId: string };
    const replay = await drawWorkingCapital(100000.01);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json() as { drawdownId: string }).drawdownId, drawdownId);
    assert.equal((await drawWorkingCapital(1)).status, 409);
    const payment = db.prepare('SELECT amount_cents FROM payment_instructions WHERE source_id = ?').get(drawdownId);
    assert.equal(payment?.amount_cents, wcSent);
    const audDrw = db
      .prepare(`SELECT action FROM audit_events WHERE entity_id = 'fac_wc_1' AND action = 'FACILITY_DRAWDOWN_POSTED'`)
      .get() as { action: string } | undefined;
    assert.equal(audDrw?.action, 'FACILITY_DRAWDOWN_POSTED');

    const repayDraw = (ref:string, amountKes:number) => fetch(`${baseUrl}/sme/repayments/manual`, {
      method:'POST', headers:sme1Headers, body:JSON.stringify({ facilityId:'fac_wc_1', drawdownId, channel:'BANK_TRANSFER', externalRef:ref, amountKes }),
    });
    const inboundRef = 'QA-DRAW-REPAYMENT';
    assert.equal((await repayDraw(inboundRef, 501.23)).status,409);
    seedFacilityStatement(db,'fac_wc_1',inboundRef,'INBOUND',50123);
    assert.equal((await repayDraw(inboundRef, 500)).status,409);
    const recovered = await repayDraw(inboundRef,501.23);
    assert.equal(recovered.status,201);
    const { receipt: facilityReceipt } = await recovered.json() as {receipt:{id:string}};
    assert.equal(db.prepare('SELECT matched_entity_id FROM reconciliation_entries WHERE id=?').get(inboundRef)?.matched_entity_id,facilityReceipt.id);
    assert.equal(db.prepare('SELECT outstanding_cents FROM facility_drawdowns WHERE id=?').get(drawdownId)?.outstanding_cents,10000001-50123);
    assert.equal((await repayDraw(inboundRef,501.23)).status,409);

    // 4. Undrawn facility schedule must not report fabricated 100% repaid instalments
    db.prepare(
      `INSERT INTO facilities (
        id, facility_no, application_id, product_family, structure, obligor_type, obligor_id, obligor_name,
        approved_limit_cents, disbursed_principal_cents, outstanding_principal_cents, accrued_interest_fees_cents,
        interest_rate_bps, interest_period, fee_bps, repayment_mode, auto_debit_allowed, status, created_at
      ) VALUES ('fac_undrawn_test', 'RC-WC-2026-999', 'app_1', 'WORKING_CAPITAL', 'REVOLVING', 'SME', 'sme_1', 'Savanna Fiber Ltd', ?, 0, 0, 0, 300, 'MONTHLY', 200, 'BANK_OR_MPESA', 1, 'ACTIVE', ?)`
    ).run(kesToCents(1000000), new Date().toISOString());
    const schedResp = await fetch(`${baseUrl}/credit/facilities/fac_undrawn_test/schedule`, { headers: adminHeaders });
    assert.equal(schedResp.status, 200);
    const schedBody = (await schedResp.json()) as { summary: { paidInstalments: number; disbursedPrincipalCents: number } };
    assert.equal(schedBody.summary.paidInstalments, 0);
    assert.equal(schedBody.summary.disbursedPrincipalCents, 0);

    // 5. 100%-netted Salary Advance payroll batch still posts drawdown, facility balance, balanced GL & audit event, and blocks double-locking advances
    const pfFacBefore = db
      .prepare(`SELECT outstanding_principal_cents FROM facilities WHERE id = 'fac_pf_1'`)
      .get() as { outstanding_principal_cents: number };
    const net100Batch = preparePayrollBatch(db, {
      smeId: 'sme_1',
      facilityId: 'fac_pf_1',
      periodLabel: '2026-12',
      preparedBy: 'usr_sme1_prep',
      lines: [{ employeeId: 'emp_2', netSalaryCents: kesToCents(10000) }], // Equals seeded SA-000001 (10,000 KES) -> 0 net cash payout
    });
    const netBatchId = (net100Batch.batch as { id: string }).id;
    assert.equal((net100Batch.batch as { total_payout_cents: number }).total_payout_cents, 0);
    assert.equal((net100Batch.batch as { total_sa_deduction_cents: number }).total_sa_deduction_cents, kesToCents(10000));

    // Overlapping pending batch trying to reserve SA-000001 again must throw
    assert.throws(
      () =>
        preparePayrollBatch(db, {
          smeId: 'sme_1',
          facilityId: 'fac_pf_1',
          periodLabel: '2026-12',
          preparedBy: 'usr_sme1_prep',
          lines: [{ employeeId: 'emp_2', netSalaryCents: kesToCents(48000) }],
        }),
      /already locked in a pending payroll batch/
    );

    approvePayrollBatchBySme(db, { smeId: 'sme_1', batchId: netBatchId, approverUserId: 'usr_sme1_app' });
    releasePayrollBatch(db, { batchId: netBatchId, siscomApproverUserId: 'usr_admin_1', disbursementDateISO: '2026-12-02' });

    const pfFacAfter = db
      .prepare(`SELECT outstanding_principal_cents FROM facilities WHERE id = 'fac_pf_1'`)
      .get() as { outstanding_principal_cents: number };
    assert.equal(pfFacAfter.outstanding_principal_cents - pfFacBefore.outstanding_principal_cents, Math.round(1000000/0.975));

    const tb = getTrialBalance(db);
    assert.equal(tb.isBalanced, true);
    assert.equal(tb.totalDebitsCents, tb.totalCreditsCents);

    const audBatch = db
      .prepare(`SELECT action FROM audit_events WHERE entity_id = ? AND action = 'PAYROLL_BATCH_DISBURSED'`)
      .get(netBatchId) as { action: string } | undefined;
    assert.equal(audBatch?.action, 'PAYROLL_BATCH_DISBURSED');
  } finally {
    server.close();
  }
});

test('PAYCOL-01: Phase 5 Payments & Collections RBAC, State-Machine, Custom-Invoice GL, CBK Reg 40 Wait & Settled Follow-up Guards', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. Restricted Viewer Role & User via live Settings RBAC API -> 200 on allowed views, 403 on all Finance/Collections/STK mutations
    const roleResp = await fetch(`${baseUrl}/operations/settings/roles`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'PayCol Viewer QA',
        capabilities: {
          can_view: true,
          can_add: false,
          can_edit: false,
          can_del: false,
          can_approve: false,
          can_pay: false,
          can_export: false,
          can_import: false,
          can_resolve: false,
        },
      }),
    });
    assert.equal(roleResp.status, 201);
    const { role: obsRole } = (await roleResp.json()) as { role: { id: string; code: string } };

    const permResp = await fetch(`${baseUrl}/operations/settings/permissions`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        roleId: obsRole.id,
        items: [
          { moduleKey: 'payments', submoduleId: 'payments:inbound', allowed: true },
          { moduleKey: 'collections', submoduleId: 'collections:legal', allowed: true },
        ],
      }),
    });
    assert.equal(permResp.status, 200);

    const usrResp = await fetch(`${baseUrl}/operations/settings/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        fullName: 'PayCol Viewer',
        email: 'paycol.view@mkash.co.ke',
        portal: 'ADMIN',
        role: obsRole.code,
        password: 'Phase5@2027-QA',
      }),
    });
    assert.equal(usrResp.status, 201);

    const viewLogin = (await (
      await verifiedLogin(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'paycol.view@mkash.co.ke', password: 'Phase5@2027-QA' }),
      })
    ).json()) as { token: string };
    const viewHeaders = { Authorization: `Bearer ${viewLogin.token}`, 'Content-Type': 'application/json' };

    const payListResp = await fetch(`${baseUrl}/finance/payments`, { headers: viewHeaders });
    assert.equal(payListResp.status, 200);
    const payListBody = (await payListResp.json()) as { individuals: Array<Record<string, unknown>> };
    assert.ok(!('national_id' in (payListBody.individuals[0] || {})));

    assert.equal(
      (await fetch(`${baseUrl}/finance/collections`, { headers: viewHeaders })).status,
      200
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/payments/inbound`, {
          method: 'POST',
          headers: viewHeaders,
          body: JSON.stringify({ facilityId: 'fac_wc_1', channel: 'BANK_TRANSFER', externalRef: 'RBAC-1', amountKes: 5000 }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/invoices`, {
          method: 'POST',
          headers: viewHeaders,
          body: JSON.stringify({ obligorType: 'SME', obligorId: 'sme_1', lineItems: [{ description: 'Test', quantity: 1, unitPriceKes: 1000 }] }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/reconciliations/import`, {
          method: 'POST',
          headers: viewHeaders,
          body: JSON.stringify({ statementRef: 'RBAC-REC-1', channel: 'BANK_TRANSFER', counterparty: 'X', amountKes: 1000 }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/collections/cases/fac_wc_2/provision`, {
          method: 'POST',
          headers: viewHeaders,
          body: JSON.stringify({ amountKes: 10000 }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/mpesa/stk/initiate`, {
          method: 'POST',
          headers: viewHeaders,
          body: JSON.stringify({ paymentPurpose: 'FACILITY_REPAYMENT', facilityId: 'fac_wc_1', amountKes: 5000, phone: '0712345678' }),
        })
      ).status,
      403
    );

    // 2. Custom Invoice (facility_id NULL): DRAFT blocked on public lookup, qty=0 excluded, share->ISSUED->200 public, payment posts GL 4020 & blocks VOID/repay
    const invCreateResp = await fetch(`${baseUrl}/finance/invoices`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        obligorType: 'SME',
        obligorId: 'sme_1',
        productFamily: 'WORKING_CAPITAL',
        status: 'DRAFT',
        lineItems: [
          { description: 'Zero Qty Ignored', quantity: 0, unitPriceKes: 99999 },
          { description: 'Advisory Retainer', quantity: 1, unitPriceKes: 12000 },
        ],
      }),
    });
    assert.equal(invCreateResp.status, 201);
    const { invoice: customInv } = (await invCreateResp.json()) as {
      invoice: { id: string; share_token: string; total_amount_cents: number };
    };
    assert.equal(customInv.total_amount_cents, kesToCents(12000));

    // DRAFT invoice must NOT leak on public share lookup
    assert.equal((await fetch(`${baseUrl}/public/invoices/${customInv.share_token}`)).status, 404);

    // Promote via share -> public lookup succeeds
    const shareResp = await fetch(`${baseUrl}/finance/invoices/${customInv.id}/share`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ channel: 'LINK', origin: 'http://localhost:4000' }),
    });
    assert.equal(shareResp.status, 201);
    assert.equal((await fetch(`${baseUrl}/public/invoices/${customInv.share_token}`)).status, 200);

    // Record payment on facility_id=NULL custom invoice -> posts GL 4020 & blocks overpay/status revert
    const overpayInvResp = await fetch(`${baseUrl}/finance/invoices/${customInv.id}/record-payment`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ channel: 'BANK_TRANSFER', externalRef: 'OVERPAY-1', amountKes: 20000 }),
    });
    assert.equal(overpayInvResp.status, 400);

    const payCustomInvResp = await fetch(`${baseUrl}/finance/invoices/${customInv.id}/record-payment`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ channel: 'BANK_TRANSFER', externalRef: 'CUST-EFT-01', amountKes: 12000 }),
    });
    assert.equal(payCustomInvResp.status, 200);
    const paymentSource = db.prepare(`SELECT a.entity_id FROM journals j JOIN audit_events a ON a.id = j.source_event_id
      WHERE a.entity_id = ? AND a.action = 'INVOICE_PAYMENT_RECORDED' AND json_extract(a.after_json, '$.journalId') = j.id`).get(customInv.id);
    assert.equal(paymentSource?.entity_id, customInv.id);
    const revertInvStatus = await fetch(`${baseUrl}/finance/invoices/${customInv.id}/status`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ status: 'VOID' }),
    });
    assert.equal(revertInvStatus.status, 400);

    // 3. Cheque clearing / action validation + Reconciliation duplicate & re-resolve guards
    const chqInResp = await approveRecordedPayment(await fetch(`${baseUrl}/finance/payments/inbound`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ facilityId: 'fac_wc_1', channel: 'CHEQUE', externalRef: 'CHQ-PHASE5-01', amountKes: 25000 }),
    }));
    assert.equal(chqInResp.status, 201);
    const { receipt: chqRcp } = (await chqInResp.json()) as { receipt: { id: string } };

    assert.equal(
      (
        await fetch(`${baseUrl}/finance/receipts/${chqRcp.id}/clear-cheque`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ action: 'INVALID' }),
        })
      ).status,
      400
    );
    const clearCheque = () => fetch(`${baseUrl}/finance/receipts/${chqRcp.id}/clear-cheque`, {
      method:'POST', headers:{ ...adminHeaders, Authorization: 'Bearer ' + checkerToken() }, body:JSON.stringify({ action:'CLEAR' }),
    });
    assert.equal((await clearCheque()).status,409);
    seedFacilityStatement(db,'fac_wc_1','CHQ-PHASE5-01','INBOUND',2500000,'CHEQUE');
    db.prepare("UPDATE reconciliation_entries SET counterparty='Wrong payer' WHERE statement_ref='CHQ-PHASE5-01'").run();
    assert.equal((await clearCheque()).status,409);
    db.prepare("UPDATE reconciliation_entries SET counterparty=(SELECT obligor_name FROM facilities WHERE id='fac_wc_1') WHERE statement_ref='CHQ-PHASE5-01'").run();
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/receipts/${chqRcp.id}/clear-cheque`, {
          method: 'POST',
          headers: { ...adminHeaders, Authorization: 'Bearer ' + checkerToken() },
          body: JSON.stringify({ action: 'CLEAR' }),
        })
      ).status,
      200
    );

    const postedCheque=db.prepare("SELECT id FROM reconciliation_entries WHERE matched_entity_type='PAYMENT_RECEIPT' AND matched_entity_id=? AND match_status='MATCHED'").get(chqRcp.id);
    assert.ok(postedCheque);
    const chequeList = await (await fetch(`${baseUrl}/finance/payments`,{headers:adminHeaders})).json() as { receipts:Array<{id:string;statement_id:string;journal_no:string;clearing_journal_no:string}> };
    const chequeTrace=chequeList.receipts.find(r=>r.id===chqRcp.id);
    assert.equal(chequeTrace?.statement_id,postedCheque.id);
    assert.ok(chequeTrace?.journal_no && chequeTrace?.clearing_journal_no);
    const recImp1 = await fetch(`${baseUrl}/finance/reconciliations/import`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ statementRef: 'STMT-UNIQ-01', channel: 'BANK_TRANSFER', direction: 'INBOUND', counterparty: 'Test', amountKes: 10000 }),
    });
    assert.equal(recImp1.status, 201);
    const { entry: recEntry } = (await recImp1.json()) as { entry: { id: string } };

    assert.equal(
      (
        await fetch(`${baseUrl}/finance/reconciliations/import`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ statementRef: 'STMT-UNIQ-01', channel: 'BANK_TRANSFER', direction: 'INBOUND', counterparty: 'Test', amountKes: 10000 }),
        })
      ).status,
      409
    );
    assert.equal(
      (await fetch(`${baseUrl}/finance/reconciliations/${recEntry.id}/resolve`, { method: 'POST', headers: { ...adminHeaders, Authorization: 'Bearer ' + checkerToken() }, body: JSON.stringify({ notes: 'OK' }) })).status,
      200
    );
    assert.equal(
      (await fetch(`${baseUrl}/finance/reconciliations/${recEntry.id}/resolve`, { method: 'POST', headers: { ...adminHeaders, Authorization: 'Bearer ' + checkerToken() }, body: JSON.stringify({ notes: 'Dup' }) })).status,
      400
    );

    // 4. PTP double-settlement guard + CBK 30-day statutory wait + Reg 40 dispute hold expiry preservation
    const ptpNewResp = await fetch(`${baseUrl}/finance/collections/ptps`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ facilityId: 'fac_wc_2', promisedAmountKes: 50000, promisedDate: '2026-12-20' }),
    });
    assert.equal(ptpNewResp.status, 201);
    const { ptp: newPtp } = (await ptpNewResp.json()) as { ptp: { id: string } };
    seedFacilityStatement(db, 'fac_wc_2', 'PTP-P5-01', 'INBOUND', 5000000);
    assert.equal(
      (
        await approveRecordedPayment(await fetch(`${baseUrl}/finance/collections/ptps/${newPtp.id}/status`, {
          method: 'PATCH',
          headers: adminHeaders,
          body: JSON.stringify({ status: 'KEPT', recordPayment: true, paidAmountKes: 50000, externalRef: 'PTP-P5-01' }),
        }))
      ).status,
      200
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/collections/ptps/${newPtp.id}/status`, {
          method: 'PATCH',
          headers: adminHeaders,
          body: JSON.stringify({ status: 'KEPT', recordPayment: true, paidAmountKes: 50000, externalRef: 'PTP-P5-02' }),
        })
      ).status,
      400
    );

    const crbCaseResp = await fetch(`${baseUrl}/finance/collections/cases`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ facilityId: 'fac_wc_2', stage: 'CRB_30DAY_NOTICE', crbDisputeHold: false }),
    });
    assert.equal(crbCaseResp.status, 201);
    const { caseItem: crbCase } = (await crbCaseResp.json()) as { caseItem: { crb_notice_expiry_date: string } };

    // Immediate LEGAL_RECOVERY blocked while 30-day statutory notice period has not elapsed
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/collections/cases`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ facilityId: 'fac_wc_2', stage: 'LEGAL_RECOVERY', crbDisputeHold: false }),
        })
      ).status,
      400
    );
    // Toggling dispute hold keeps existing crb_notice_expiry_date intact
    const holdToggleResp = await fetch(`${baseUrl}/finance/collections/cases`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ facilityId: 'fac_wc_2', stage: 'CRB_30DAY_NOTICE', crbDisputeHold: true }),
    });
    assert.equal(holdToggleResp.status, 201);
    const { caseItem: heldCase } = (await holdToggleResp.json()) as { caseItem: { crb_notice_expiry_date: string; crb_dispute_hold: number } };
    assert.equal(heldCase.crb_dispute_hold, 1);
    assert.equal(heldCase.crb_notice_expiry_date, crbCase.crb_notice_expiry_date);

    // 5. Employer Follow-Up settlement clears employer_followup_flag and excludes from followups + recovery invoicing
    db.prepare(`UPDATE salary_advances SET employer_followup_flag = 1 WHERE id = 'sa_seed_1'`).run();
    db.prepare(`INSERT INTO reconciliation_entries (id,statement_ref,channel,direction,value_date,counterparty,amount_cents,match_status,created_at)
      SELECT 'rec_emp_p5','EMP-P5-CLEAN','BANK_TRANSFER','INBOUND',?,s.legal_name,a.requested_amount_cents,'UNMATCHED',CURRENT_TIMESTAMP
      FROM salary_advances a JOIN smes s ON s.id=a.sme_id WHERE a.id='sa_seed_1'`).run(todayNairobiISO());
    const remitResp = await approveRecordedPayment(await fetch(`${baseUrl}/finance/salary-advance-remittance`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ smeId: 'sme_1', advanceIds: ['sa_seed_1'], channel: 'BANK_TRANSFER', externalRef: 'EMP-P5-CLEAN' }),
    }));
    assert.equal(remitResp.status, 200);
    const saSettled = db.prepare(`SELECT employer_followup_flag, status FROM salary_advances WHERE id = 'sa_seed_1'`).get() as {
      employer_followup_flag: number;
      status: string;
    };
    assert.equal(saSettled.employer_followup_flag, 0);
    assert.equal(saSettled.status, 'SETTLED_BY_EMPLOYER_REMITTANCE');

    const colAfter = (await (await fetch(`${baseUrl}/finance/collections`, { headers: adminHeaders })).json()) as {
      employerFollowups: Array<{ id: string }>;
    };
    assert.ok(!colAfter.employerFollowups.some((x) => x.id === 'sa_seed_1'));
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/collections/employer-followup/invoice`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ salaryAdvanceId: 'sa_seed_1' }),
        })
      ).status,
      400
    );

    const tb = getTrialBalance(db);
    assert.equal(tb.isBalanced, true);
    assert.equal(tb.totalDebitsCents, tb.totalCreditsCents);

    const auditActions = (
      db.prepare(`SELECT DISTINCT action FROM audit_events`).all() as Array<{ action: string }>
    ).map((r) => r.action);
    for (const expected of ['INVOICE_GENERATED', 'INBOUND_CHEQUE_LOGGED', 'CHEQUE_CLEARED', 'RECONCILIATION_RESOLVED', 'PTP_KEPT']) {
      assert.ok(auditActions.includes(expected), `Missing expected audit action ${expected}`);
    }
  } finally {
    server.close();
  }
});

test('ACCHR-01: Phase 6 Accounting & Internal Payroll RBAC, GL Validation, Reversal, Period Lock, MPESA Routing & PRN Guards', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. RBAC Enforcement for Accounting & Internal Payroll
    const roleResp = await fetch(`${baseUrl}/operations/settings/roles`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'AccHr Viewer QA',
        capabilities: {
          can_view: true,
          can_add: false,
          can_edit: false,
          can_del: false,
          can_approve: false,
          can_pay: false,
          can_export: false,
          can_import: false,
          can_resolve: false,
        },
      }),
    });
    assert.equal(roleResp.status, 201);
    const { role: obsRole } = (await roleResp.json()) as { role: { id: string; code: string } };

    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/permissions`, {
          method: 'PUT',
          headers: adminHeaders,
          body: JSON.stringify({
            roleId: obsRole.id,
            items: [
              { moduleKey: 'accounting', submoduleId: 'accounting:trial-balance', allowed: true },
              { moduleKey: 'hr', submoduleId: 'hr:staff', allowed: true },
            ],
          }),
        })
      ).status,
      200
    );

    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/users`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            fullName: 'AccHr Viewer',
            email: 'acchr.view@mkash.co.ke',
            portal: 'ADMIN',
            role: obsRole.code,
            password: 'Phase6@2027-QA',
          }),
        })
      ).status,
      201
    );

    const viewLogin = (await (
      await verifiedLogin(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'acchr.view@mkash.co.ke', password: 'Phase6@2027-QA' }),
      })
    ).json()) as { token: string };
    const viewHeaders = { Authorization: `Bearer ${viewLogin.token}`, 'Content-Type': 'application/json' };

    assert.equal((await fetch(`${baseUrl}/finance/accounting`, { headers: viewHeaders })).status, 200);
    assert.equal((await fetch(`${baseUrl}/finance/accounting/accounts/1010/ledger`, { headers: viewHeaders })).status, 200);
    assert.equal((await fetch(`${baseUrl}/operations/internal-hr`, { headers: viewHeaders })).status, 200);

    assert.equal(
      (
        await fetch(`${baseUrl}/finance/accounting/accounts`, {
          method: 'POST',
          headers: viewHeaders,
          body: JSON.stringify({ code: '5099', name: 'Denied Account', accountType: 'EXPENSE' }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/accounting/manual-journal`, {
          method: 'POST',
          headers: viewHeaders,
          body: JSON.stringify({ description: 'Denied', debitAccountCode: '1020', creditAccountCode: '1010', amountKes: 1000 }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/accounting/periods/2026-10/close`, {
          method: 'POST',
          headers: viewHeaders,
          body: JSON.stringify({ action: 'CLOSE', notes: 'Denied' }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/internal-hr/staff`, {
          method: 'POST',
          headers: viewHeaders,
          body: JSON.stringify({ fullName: 'Denied', department: 'IT', jobTitle: 'Dev', grossSalaryKes: 50000 }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/internal-hr/payroll-runs`, {
          method: 'POST',
          headers: viewHeaders,
          body: JSON.stringify({ periodLabel: '2026-12' }),
        })
      ).status,
      403
    );

    // 2. GL Validation, Self-Canceling Rejection, Reversal-of-Reversal Block & Period Transition Guards
    assert.equal((await fetch(`${baseUrl}/finance/accounting?asOf=not-a-date`, { headers: adminHeaders })).status, 400);
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/accounting/accounts`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ code: '5099', name: 'Bad Type', accountType: 'INVALID_TYPE' }),
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/accounting/manual-journal`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            description: 'Negative debit bypass',
            lines: [
              { accountCode: '1020', debitKes: 1000, creditKes: -500 },
              { accountCode: '1010', creditKes: 1500 },
            ],
          }),
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/accounting/manual-journal`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            description: 'Single-line self-canceling bypass',
            lines: [
              { accountCode: '1010', debitKes: 5000, creditKes: 5000 },
              { accountCode: '1020', debitKes: 0, creditKes: 0 },
            ],
          }),
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/accounting/manual-journal`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            description: 'Unknown GL code',
            debitAccountCode: '9999',
            creditAccountCode: '1010',
            amountKes: 1000,
          }),
        })
      ).status,
      400
    );

    for (const invalid of [{ amountKes: 1.005 }, { postingDate: '2026-02-31' }, { sourceReference: '  ' }]) {
      const response = await fetch(`${baseUrl}/finance/accounting/manual-journal`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ description: 'Invalid manual voucher', debitAccountCode: '1020',
          creditAccountCode: '1010', amountKes: 1, ...invalid }),
      });
      assert.equal(response.status, 400);
    }

    const validJrnResp = await postManualJournalApproved(baseUrl, adminHeaders, {
        description: 'Treasury float movement to M-Pesa',
        sourceReference: 'TEST-KCB-FLOAT-TRANSFER',
        postingDate: '2026-11-20',
        debitAccountCode: '1020',
        creditAccountCode: '1010',
        amountKes: 25000,
    });
    assert.equal(validJrnResp.status, 201);
    const { journalId: postedJrnId, journal: postedJournal } = (await validJrnResp.json()) as {
      journalId: string; journal: { source_event_id: string };
    };
    assert.equal(postedJournal.source_event_id, 'TEST-KCB-FLOAT-TRANSFER');
    assert.equal((await fetch(`${baseUrl}/finance/accounting/journals/${postedJrnId}/reverse`, {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ reason: '  ' }),
    })).status, 400);

    const revResp = await fetch(`${baseUrl}/finance/accounting/journals/${postedJrnId}/reverse`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ reason: 'Correcting float timing' }),
    });
    assert.equal(revResp.status, 201);
    const { reversalJournalId } = (await revResp.json()) as { reversalJournalId: string };

    // Double reversal & reversing a REVERSAL journal both blocked
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/accounting/journals/${postedJrnId}/reverse`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ reason: 'Dup rev' }),
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/accounting/journals/${reversalJournalId}/reverse`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ reason: 'Reverse reversal' }),
        })
      ).status,
      400
    );

    // Re-closing already CLOSED period or re-opening OPEN period is blocked
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/accounting/periods/2026-09/close`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ action: 'CLOSE', notes: 'Sept close' }),
        })
      ).status,
      200
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/finance/accounting/periods/2026-09/close`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ action: 'CLOSE', notes: 'Double close' }),
        })
      ).status,
      400
    );

    // 3. Internal HR Guards: minimum gross, advance salary floor check, MPESA credit 1020, closed period payroll lock, duplicate PRN
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/internal-hr/staff`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ fullName: 'Too Low', department: 'Ops', jobTitle: 'Intern', grossSalaryKes: 1 }),
        })
      ).status,
      400
    );

    const mpesaStaffResp = await fetch(`${baseUrl}/operations/internal-hr/staff`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        fullName: 'Faith Wambui',
        department: 'Collections',
        jobTitle: 'Senior Collector',
        payoutChannel: 'MPESA',
        payoutAccount: '+254711445566',
        grossSalaryKes: 80000,
      }),
    });
    assert.equal(mpesaStaffResp.status, 201);
    const { staffMember: faith } = (await mpesaStaffResp.json()) as { staffMember: { id: string } };

    db.prepare("INSERT INTO staff_registrations(id,staff_id,sme_id,email,phone,created_at) VALUES('linked_staff',?,'sme_1','fixture@example.invalid','+254711445566',CURRENT_TIMESTAMP)").run(faith.id);
    db.prepare("INSERT INTO reconciliation_entries (id, statement_ref, channel, direction, value_date, counterparty, amount_cents, match_status, created_at) VALUES (?, ?, 'MPESA', 'OUTBOUND', ?, ?, 1350000, 'UNMATCHED', CURRENT_TIMESTAMP)").run('QA-ADV-faith', 'QA-ADV-faith', todayNairobiISO(), '+254711445566');
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/internal-hr/advances`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ staffId: faith.id, amountKes: 15000, payoutChannel: 'MPESA', providerRef: 'QA-ADV-faith', reason: 'Medical' }),
        })
      ).status,
      201
    );

    // Reducing salary below open advance balance is blocked
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/internal-hr/staff/${faith.id}`, {
          method: 'PATCH',
          headers: adminHeaders,
          body: JSON.stringify({ grossSalaryKes: 10000 }),
        })
      ).status,
      400
    );

    // Payroll execution into CLOSED period 2026-09 is blocked
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/internal-hr/payroll-runs`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ periodLabel: '2026-09' }),
        })
      ).status,
      400
    );

    const runResp = await fetch(`${baseUrl}/operations/internal-hr/payroll-runs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${checkerToken(db)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ periodLabel: '2026-12' }),
    });
    assert.equal(runResp.status, 201);
    const runData = (await runResp.json()) as {
      payrollRun: { run_no: string };
      remittances: Array<{ id: string; authority: string }>;
    };

    const line = db.prepare(`SELECT l.*, r.status FROM internal_payroll_lines l JOIN internal_payroll_runs r ON r.id=l.run_id
      WHERE r.run_no=? AND l.payout_channel='MPESA' AND l.net_payout_cents>0 LIMIT 1`).get(runData.payrollRun.run_no) as any;
    assert.equal(line.status,'ACCRUED');
    assert.ok(db.prepare("SELECT id FROM journal_lines WHERE account_code='2140' AND subledger_ref=? AND credit_cents>0").get(runData.payrollRun.run_no));
    const settle = () => fetch(baseUrl+'/operations/internal-hr/payroll-runs/'+line.run_id+'/lines/'+line.id+'/settle',
      {method:'POST',headers:adminHeaders,body:JSON.stringify({statementRef:'BANK-SALARY'})});
    assert.equal((await settle()).status,400);
    db.prepare(`INSERT INTO reconciliation_entries (id,statement_ref,channel,direction,value_date,counterparty,amount_cents,match_status,created_at)
      VALUES ('mpesa_salary','BANK-SALARY','MPESA','OUTBOUND',?,?,?,'UNMATCHED',CURRENT_TIMESTAMP)`).run(todayNairobiISO(),line.full_name,line.net_payout_cents);
    assert.equal((await settle()).status,200);
    assert.equal((await settle()).status,400);
    assert.ok(db.prepare("SELECT id FROM journal_lines WHERE account_code='1020' AND subledger_ref='BANK-SALARY' AND credit_cents=?").get(line.net_payout_cents));

    // Duplicate statutory receipt reference across KRA_PAYE / re-pay blocked
    const nssfRem = runData.remittances.find((r) => r.authority === 'NSSF')!;
    const remit = db.prepare('SELECT amount_cents,run_id FROM internal_statutory_remittances WHERE id=?').get(nssfRem.id) as any;
    assert.equal(remit.amount_cents,2*Number(db.prepare('SELECT total_nssf_cents FROM internal_payroll_runs WHERE id=?').get(remit.run_id)!.total_nssf_cents));
    db.prepare(`INSERT INTO reconciliation_entries (id,statement_ref,channel,direction,value_date,counterparty,amount_cents,match_status,created_at)
      VALUES ('nssf_bank','NSSF-202612-PRN','BANK_TRANSFER','OUTBOUND',?,'NSSF',?,'UNMATCHED',CURRENT_TIMESTAMP)`).run(todayNairobiISO(),remit.amount_cents);
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/internal-hr/remittances/${nssfRem.id}/pay`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ referenceNo: 'NSSF-202612-PRN' }),
        })
      ).status,
      200
    );

    const tb = getTrialBalance(db);
    assert.equal(tb.isBalanced, true);
    assert.equal(tb.totalDebitsCents, tb.totalCreditsCents);

    const auditActions = (
      db.prepare(`SELECT DISTINCT action FROM audit_events`).all() as Array<{ action: string }>
    ).map((r) => r.action);
    for (const expected of [
      'MANUAL_JOURNAL_POSTED',
      'JOURNAL_REVERSED',
      'INTERNAL_STAFF_CREATED',
      'INTERNAL_ADVANCE_DISBURSED',
      'INTERNAL_PAYROLL_EXECUTED',
      'STATUTORY_REMITTANCE_PAID',
    ]) {
      assert.ok(auditActions.includes(expected), `Missing expected audit action ${expected}`);
    }
  } finally {
    server.close();
  }
});

test('OPSSUP-01: Operations & Support RBAC, Notification Isolation, Validation, Payroll-Line Retry Fix & Audit Coverage', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. RBAC: View-only role with operations:queues & support:cases
    const roleResp = await fetch(`${baseUrl}/operations/settings/roles`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'OpsSup Observer',
        canView: true,
        canAdd: false,
        canEdit: false,
        canApprove: false,
        canResolve: false,
        canDelete: false,
      }),
    });
    assert.equal(roleResp.status, 201);
    const { role: obsRole } = (await roleResp.json()) as { role: { id: string; code: string } };

    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/permissions`, {
          method: 'PUT',
          headers: adminHeaders,
          body: JSON.stringify({
            roleId: obsRole.id,
            items: [
              { moduleKey: 'operations', submoduleId: 'operations:queues', allowed: true },
              { moduleKey: 'support', submoduleId: 'support:cases', allowed: true },
            ],
          }),
        })
      ).status,
      200
    );

    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/users`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            fullName: 'OpsSup Viewer',
            email: 'opssup.view@mkash.co.ke',
            portal: 'ADMIN',
            role: obsRole.code,
            password: 'Phase7@2027-QA',
          }),
        })
      ).status,
      201
    );

    const viewLogin = (await (
      await verifiedLogin(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'opssup.view@mkash.co.ke', password: 'Phase7@2027-QA' }),
      })
    ).json()) as { token: string };
    const viewHeaders = { Authorization: `Bearer ${viewLogin.token}`, 'Content-Type': 'application/json' };

    assert.equal((await fetch(`${baseUrl}/operations/command-center`, { headers: viewHeaders })).status, 200);
    assert.equal((await fetch(`${baseUrl}/operations/work-items`, { headers: viewHeaders })).status, 200);
    assert.equal((await fetch(`${baseUrl}/operations/support-hub`, { headers: viewHeaders })).status, 200);
    assert.equal((await fetch(`${baseUrl}/operations/support-cases`, { headers: viewHeaders })).status, 200);

    for (const [method, path, body] of [
      ['POST', '/operations/work-items', { queueType: 'GENERAL_OPS', title: 'Denied Task' }],
      ['POST', '/operations/runbooks/sign-off', { remarks: 'Denied EOD' }],
      ['POST', '/operations/exceptions/resolve-recon', { reconciliationId: 'rec_seed_2', resolutionNotes: 'Denied' }],
      ['POST', '/operations/support-cases', { subject: 'Denied', description: 'Denied case' }],
      ['POST', '/operations/communications/send', { mode: 'INDIVIDUAL', channel: 'IN_APP', recipients: [{ name: 'A' }], messageBody: 'Denied' }],
      ['POST', '/operations/support-tasks', { title: 'Denied task' }],
    ] as const) {
      const r = await fetch(`${baseUrl}${path}`, {
        method,
        headers: viewHeaders,
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 403, `Expected 403 for ${method} ${path}, got ${r.status}`);
    }

    // Role lacking all Phase 7 submodules is denied GET /command-center & GET /support-hub (403)
    const noOpsRoleResp = await fetch(`${baseUrl}/operations/settings/roles`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'Overview Only Ops', canView: true }),
    });
    const { role: noOpsRole } = (await noOpsRoleResp.json()) as { role: { id: string; code: string } };
    await fetch(`${baseUrl}/operations/settings/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        fullName: 'NoOps User',
        email: 'noops.view@mkash.co.ke',
        portal: 'ADMIN',
        role: noOpsRole.code,
        password: 'Phase7@2027-QA',
      }),
    });
    const noOpsLogin = (await (
      await verifiedLogin(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'noops.view@mkash.co.ke', password: 'Phase7@2027-QA' }),
      })
    ).json()) as { token: string };
    const noOpsHeaders = { Authorization: `Bearer ${noOpsLogin.token}` };
    assert.equal((await fetch(`${baseUrl}/operations/command-center`, { headers: noOpsHeaders })).status, 403);
    assert.equal((await fetch(`${baseUrl}/operations/support-hub`, { headers: noOpsHeaders })).status, 403);

    // 2. Notification target_user_id isolation on individual CLIENT support case replies
    db.prepare(
      `INSERT INTO individual_customers (id, full_name, national_id, phone, email, kyc_status, created_at)
       VALUES ('ind_iso_2', 'Isolated Client Two', '39990022', '+254711990022', 'client2@iso.test', 'VERIFIED', '2026-11-01T00:00:00Z')`
    ).run();
    db.prepare(
      `INSERT INTO users (id, email, full_name, portal, role, individual_id, password_hash, status, created_at)
       VALUES ('usr_client_iso_2', 'client2@iso.test', 'Isolated Client Two', 'CLIENT', 'CLIENT_USER', 'ind_iso_2', 'x', 'ACTIVE', '2026-11-01T00:00:00Z')`
    ).run();

    const client1Token = createSessionForUser('usr_client_1');
    const client2Token = createSessionForUser('usr_client_iso_2');
    const c1Create = await fetch(`${baseUrl}/operations/support-cases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${client1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ category: 'GENERAL', priority: 'MEDIUM', subject: 'Private Balance Check', description: 'Check my limit' }),
    });
    assert.equal(c1Create.status, 201);
    const { caseItem: privateCase } = (await c1Create.json()) as { caseItem: { id: string; case_no: string } };

    const replyResp = await fetch(`${baseUrl}/operations/support-cases/${privateCase.id}/messages`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ body: 'Private reply strictly for client 1', isInternal: false }),
    });
    assert.equal(replyResp.status, 201);

    const n1 = (await (await fetch(`${baseUrl}/auth/notifications`, { headers: { Authorization: `Bearer ${client1Token}` } })).json()) as {
      notifications: Array<{ title: string }>;
    };
    const n2 = (await (await fetch(`${baseUrl}/auth/notifications`, { headers: { Authorization: `Bearer ${client2Token}` } })).json()) as {
      notifications: Array<{ title: string }>;
    };
    assert.ok(n1.notifications.some((n) => n.title.includes(privateCase.case_no)));
    assert.ok(!n2.notifications.some((n) => n.title.includes(privateCase.case_no)), 'Cross-customer reply leaked to second client');

    // 3. Work item validation, reopen clearing resolved_by/at & note audit
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/work-items`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ queueType: 'INVALID_QUEUE', title: 'Bad Queue' }),
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/work-items`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ queueType: 'GENERAL_OPS', title: 'Neg SLA', slaHours: -4 }),
        })
      ).status,
      400
    );
    const wiCreate = await fetch(`${baseUrl}/operations/work-items`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ queueType: 'GENERAL_OPS', title: 'Reopen Test Item', priority: 'HIGH', slaHours: 10 }),
    });
    assert.equal(wiCreate.status, 201);
    const { workItem: wi } = (await wiCreate.json()) as { workItem: { id: string } };

    assert.equal(
      (
        await fetch(`${baseUrl}/operations/work-items/${wi.id}`, {
          method: 'PATCH',
          headers: adminHeaders,
          body: JSON.stringify({ extendSlaHours: -10 }),
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/work-items/${wi.id}/notes`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ body: 'Audit note check' }),
        })
      ).status,
      201
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/work-items/${wi.id}/resolve`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ resolutionNotes: 'Resolved first pass' }),
        })
      ).status,
      200
    );
    const reopenResp = await fetch(`${baseUrl}/operations/work-items/${wi.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ status: 'IN_PROGRESS', comment: 'Reopened for follow-up' }),
    });
    assert.equal(reopenResp.status, 200);
    const reopened = (await reopenResp.json()) as { workItem: { resolved_by: string | null; resolved_at: string | null; resolution_notes: string | null } };
    assert.equal(reopened.workItem.resolved_by, null);
    assert.equal(reopened.workItem.resolved_at, null);
    assert.equal(reopened.workItem.resolution_notes, null);

    // 4. Reconciliation break guard, zeroed variance & userId attribution + recentCheckerDecisions action match
    const reconFirst = await fetch(`${baseUrl}/operations/exceptions/resolve-recon`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ reconciliationId: 'rec_seed_2', matchedRef: 'RCP-771', resolutionNotes: 'Matched cleanly' }),
    });
    assert.equal(reconFirst.status, 200);
    const reconJson = (await reconFirst.json()) as { reconciliation: { variance_cents: number; reconciled_by: string } };
    assert.equal(reconJson.reconciliation.variance_cents, 0);
    assert.equal(reconJson.reconciliation.reconciled_by, 'usr_admin_1');

    assert.equal(
      (
        await fetch(`${baseUrl}/operations/exceptions/resolve-recon`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ reconciliationId: 'rec_seed_2', resolutionNotes: 'Double resolve blocked' }),
        })
      ).status,
      400
    );

    const ccAfter = (await (await fetch(`${baseUrl}/operations/command-center`, { headers: adminHeaders })).json()) as {
      recentCheckerDecisions: Array<{ action: string }>;
    };
    assert.ok(ccAfter.recentCheckerDecisions.some((d) => d.action === 'RECON_BREAK_RESOLVED'));

    // 5. Payroll-line settlement must go through batch release and its linked ledger postings
    const failedLine = db.prepare(`SELECT id, batch_id, employee_name, payout_account, net_payout_cents FROM payroll_lines LIMIT 1`).get() as any;
    if (failedLine) {
      db.prepare(`UPDATE payroll_lines SET payout_status = 'FAILED' WHERE id = ?`).run(failedLine.id);
      db.prepare(
        `INSERT INTO payment_instructions (id, source_type, source_id, channel, counterparty_name, account_ref, amount_cents, status, created_at, updated_at)
         VALUES ('pi_retry_pl_1', 'PAYROLL_LINE', ?, 'MPESA', ?, ?, ?, 'FAILED', '2026-11-20T00:00:00Z', '2026-11-20T00:00:00Z')`
      ).run(failedLine.id, failedLine.employee_name, failedLine.payout_account, failedLine.net_payout_cents);

      const retryResp = await fetch(`${baseUrl}/finance/payments/outbound/pi_retry_pl_1/retry`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(retryResp.status, 409);
      const lineAfter = db.prepare(`SELECT payout_status, paid_at FROM payroll_lines WHERE id = ?`).get(failedLine.id) as {
        payout_status: string;
        paid_at: string | null;
      };
      assert.equal(lineAfter.payout_status, 'FAILED');
    }

    // 6. Support validation, legacy /resolve 404/audit, task note audit
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/communications/send`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ mode: 'INDIVIDUAL', channel: 'EMAIL', recipients: [{ name: 'Bad Email', email: 'not-an-email' }], messageBody: 'Hi' }),
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/support-tasks`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ title: 'Bad Linked Case', linkedCaseId: 'cas_nonexistent_999' }),
        })
      ).status,
      400
    );
    const taskResp = await fetch(`${baseUrl}/operations/support-tasks`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ title: 'Audit Note Task', linkedCaseId: privateCase.id }),
    });
    assert.equal(taskResp.status, 201);
    const { task: sTask } = (await taskResp.json()) as { task: { id: string } };
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/support-tasks/${sTask.id}/notes`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ body: 'Audited support task note' }),
        })
      ).status,
      201
    );

    assert.equal((await fetch(`${baseUrl}/operations/support-cases/cas_nonexistent_999/resolve`, { method: 'POST', headers: adminHeaders })).status, 404);
    assert.equal((await fetch(`${baseUrl}/operations/support-cases/${privateCase.id}/resolve`, { method: 'POST', headers: adminHeaders })).status, 200);

    const audActions = (db.prepare(`SELECT DISTINCT action FROM audit_events`).all() as Array<{ action: string }>).map((r) => r.action);
    for (const expected of [
      'WORK_ITEM_NOTE_ADDED',
      'SUPPORT_CASE_CREATED',
      'SUPPORT_CASE_MESSAGE_POSTED',
      'SUPPORT_TASK_NOTE_ADDED',
      'SUPPORT_CASE_RESOLVED',
    ]) {
      assert.ok(audActions.includes(expected), `Missing Phase 7 audit event: ${expected}`);
    }
  } finally {
    server.close();
  }
});

test('RPTSET-01: Phase 8 Reports, Settings & Testing Hub security, validation, RBAC, and audit invariants', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };
    const clientToken = createSessionForUser('usr_client_1');

    // 1. Testing Hub persona switching: 401 unauth, 403 non-admin / missing submodule / SUPER_ADMIN target
    assert.equal((await fetch(`${baseUrl}/auth/personas`)).status, 401);
    assert.equal(
      (
        await fetch(`${baseUrl}/auth/switch-persona`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId: 'usr_client_1' }),
        })
      ).status,
      401
    );
    assert.equal((await fetch(`${baseUrl}/auth/personas`, { headers: { Authorization: `Bearer ${clientToken}` } })).status, 403);
    assert.equal(
      (
        await fetch(`${baseUrl}/auth/switch-persona`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${clientToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId: 'usr_client_1' }),
        })
      ).status,
      403
    );

    // Role 1: Restricted Reports Observer (reports:portfolio + settings:profile, no testing-dashboard:preview)
    const obsRoleResp = await fetch(`${baseUrl}/operations/settings/roles`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'Reports Observer', canView: true, canAdd: false, canEdit: false, canDelete: false }),
    });
    assert.equal(obsRoleResp.status, 201);
    const { role: obsRole } = (await obsRoleResp.json()) as { role: { id: string; code: string } };
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/permissions`, {
          method: 'PUT',
          headers: adminHeaders,
          body: JSON.stringify({
            roleId: obsRole.id,
            items: [
              { moduleKey: 'reports', submoduleId: 'reports:portfolio', allowed: true },
              { moduleKey: 'settings', submoduleId: 'settings:profile', allowed: true },
            ],
          }),
        })
      ).status,
      200
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/users`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            fullName: 'Reports Observer User',
            email: 'rpt.obs@mkash.co.ke',
            portal: 'ADMIN',
            role: obsRole.code,
            password: 'Phase8@2027-QA',
          }),
        })
      ).status,
      201
    );
    const obsLogin = (await (
      await verifiedLogin(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'rpt.obs@mkash.co.ke', password: 'Phase8@2027-QA' }),
      })
    ).json()) as { token: string };
    const obsHeaders = { Authorization: `Bearer ${obsLogin.token}`, 'Content-Type': 'application/json' };

    // Missing testing-dashboard:preview -> 403
    assert.equal((await fetch(`${baseUrl}/auth/personas`, { headers: obsHeaders })).status, 403);
    assert.equal(
      (
        await fetch(`${baseUrl}/auth/switch-persona`, {
          method: 'POST',
          headers: obsHeaders,
          body: JSON.stringify({ userId: 'usr_client_1' }),
        })
      ).status,
      403
    );

    // Role 2: Non-SUPER_ADMIN with testing-dashboard:preview + settings:roles (canAdd/Edit/Delete)
    const subMgrResp = await fetch(`${baseUrl}/operations/settings/roles`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'Sub Admin Manager', canView: true, canAdd: true, canEdit: true, canDelete: true }),
    });
    assert.equal(subMgrResp.status, 201);
    const { role: subMgrRole } = (await subMgrResp.json()) as { role: { id: string; code: string } };
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/permissions`, {
          method: 'PUT',
          headers: adminHeaders,
          body: JSON.stringify({
            roleId: subMgrRole.id,
            items: [
              { moduleKey: 'testing-dashboard', submoduleId: 'testing-dashboard:preview', allowed: true },
              { moduleKey: 'settings', submoduleId: 'settings:roles', allowed: true },
              { moduleKey: 'settings', submoduleId: 'settings:constants', allowed: true },
            ],
          }),
        })
      ).status,
      200
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/users`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            fullName: 'Sub Manager User',
            email: 'sub.mgr@mkash.co.ke',
            portal: 'ADMIN',
            role: subMgrRole.code,
            password: 'Phase8@2027-QA',
          }),
        })
      ).status,
      201
    );
    const subLogin = (await (
      await verifiedLogin(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'sub.mgr@mkash.co.ke', password: 'Phase8@2027-QA' }),
      })
    ).json()) as { token: string };
    const subHeaders = { Authorization: `Bearer ${subLogin.token}`, 'Content-Type': 'application/json' };

    // Non-SUPER_ADMIN sees /personas (200) without SUPER_ADMIN, and cannot switch into SUPER_ADMIN (403)
    const subPersonasResp = await fetch(`${baseUrl}/auth/personas`, { headers: subHeaders });
    assert.equal(subPersonasResp.status, 200);
    const subPersonas = (await subPersonasResp.json()) as { personas: Array<{ id: string; role: string }> };
    assert.ok(!subPersonas.personas.some((p) => p.role === 'SUPER_ADMIN'), 'SUPER_ADMIN leaked to non-SUPER_ADMIN personas list');
    assert.equal(
      (
        await fetch(`${baseUrl}/auth/switch-persona`, {
          method: 'POST',
          headers: subHeaders,
          body: JSON.stringify({ userId: 'usr_admin_1' }),
        })
      ).status,
      403
    );

    // SUPER_ADMIN can switch persona and emit PERSONA_SWITCHED audit event
    const switchOk = await fetch(`${baseUrl}/auth/switch-persona`, {
      method: 'POST',
      headers: { ...adminHeaders, Authorization: 'Bearer ' + createSessionForUser('usr_admin_1') },
      body: JSON.stringify({ userId: 'usr_client_1' }),
    });
    assert.equal(switchOk.status, 200);
    const preview = await switchOk.json() as { token: string; user: { isPreview: boolean } };
    assert.equal(preview.user.isPreview, true);
    const cookie = switchOk.headers.get('set-cookie')!.split(';')[0];
    const previewHeaders = { Authorization: 'Bearer ' + preview.token, 'Content-Type': 'application/json' };
    assert.equal((await fetch(`${baseUrl}/auth/notifications/anything/read`, { method: 'POST', headers: previewHeaders })).status, 403);
    const restored = await fetch(`${baseUrl}/auth/return-persona`, { method: 'POST', headers: {...previewHeaders, Cookie: cookie} });
    assert.equal(restored.status, 200);
    assert.equal((await restored.json() as { user: { userId: string } }).user.userId, 'usr_admin_1');
    assert.equal((await fetch(`${baseUrl}/auth/me`, { headers: previewHeaders })).status, 401);

    // 2. Expired session enforcement + deletion
    const expiredTok = createSessionForUser('usr_admin_1');
    db.prepare(`UPDATE sessions SET expires_at = '2020-01-01T00:00:00Z' WHERE token = ?`).run(sessionKey(expiredTok));
    assert.equal((await fetch(`${baseUrl}/auth/me`, { headers: { Authorization: `Bearer ${expiredTok}` } })).status, 401);
    const remainingSess = db.prepare(`SELECT token FROM sessions WHERE token = ?`).get(sessionKey(expiredTok));
    assert.equal(remainingSess, undefined);
    // The preview and expiry checks replaced the administrator's original login.
    assert.equal((await fetch(`${baseUrl}/auth/me`, {headers:adminHeaders})).status,401);
    adminHeaders.Authorization = 'Bearer ' + createSessionForUser('usr_admin_1');

    // Notification /read isolation: client cannot mark ADMIN-targeted notification read
    db.prepare(
      `INSERT INTO notifications (id, target_portal, title, message, severity, is_read, created_at)
       VALUES ('ntf_admin_only_8', 'ADMIN', 'Admin Only Alert', 'Internal security notice', 'WARNING', 0, '2026-12-01T00:00:00Z')`
    ).run();
    assert.equal(
      (await fetch(`${baseUrl}/auth/notifications/ntf_admin_only_8/read`, { method: 'POST', headers: { Authorization: `Bearer ${clientToken}` } })).status,
      404
    );

    // 3. Reports RBAC, validation, schedule lifecycle & audit events
    const portfolioOnly = await fetch(`${baseUrl}/operations/reports-hub?asOf=2026-11-21&productFamily=ALL`, { headers: obsHeaders });
    assert.equal(portfolioOnly.status, 200);
    const reportView = await portfolioOnly.json() as Record<string, unknown>;
    assert.ok(reportView.portfolio);
    assert.equal(reportView.riskPayroll, undefined);
    assert.equal(reportView.treasuryCompliance, undefined);
    assert.deepEqual(reportView.generatedReports, []);
    assert.deepEqual(reportView.schedules, []);
    assert.equal((await fetch(`${baseUrl}/operations/reports-hub?asOf=2026-02-30`, { headers: obsHeaders })).status, 400);
    assert.equal((await fetch(`${baseUrl}/operations/reports-hub?asOf=2026-11-21&productFamily=ALL`, { headers: subHeaders })).status, 403);

    const createSchResp = await fetch(`${baseUrl}/operations/reports/schedules`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        reportKey: 'PORTFOLIO',
        title: 'Weekly Executive Portfolio Pack',
        cadence: 'WEEKLY_MON',
        format: 'PDF_PACK',
        recipients: 'board@mkash.co.ke',
      }),
    });
    assert.equal(createSchResp.status, 201);
    const { schedule: sch } = (await createSchResp.json()) as { schedule: { id: string } };

    // View-only obsHeaders denied on all Reports mutations (403)
    assert.equal(
      (await fetch(`${baseUrl}/operations/reports/generate`, { method: 'POST', headers: obsHeaders, body: JSON.stringify({ reportKey: 'PORTFOLIO' }) })).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/reports/schedules`, {
          method: 'POST',
          headers: obsHeaders,
          body: JSON.stringify({ reportKey: 'PORTFOLIO', title: 'Denied', cadence: 'WEEKLY_MON', format: 'CSV', recipients: 'a@b.co' }),
        })
      ).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/operations/reports/schedules/${sch.id}`, { method: 'PATCH', headers: obsHeaders, body: JSON.stringify({ status: 'PAUSED' }) })).status,
      403
    );
    assert.equal((await fetch(`${baseUrl}/operations/reports/schedules/${sch.id}/run-now`, { method: 'POST', headers: obsHeaders })).status, 403);

    // Query & payload validation (400)
    assert.equal((await fetch(`${baseUrl}/operations/reports-hub?asOf=not-a-date`, { headers: adminHeaders })).status, 400);
    assert.equal((await fetch(`${baseUrl}/operations/reports-hub?productFamily=UNKNOWN_PROD`, { headers: adminHeaders })).status, 400);
    assert.equal(
      (await fetch(`${baseUrl}/operations/reports/generate`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ reportKey: 'BAD_KEY' }) })).status,
      400
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/reports/schedules`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ reportKey: 'PORTFOLIO', title: 'Bad Cadence', cadence: 'HOURLY', format: 'CSV', recipients: 'a@b.co' }),
        })
      ).status,
      400
    );

    assert.equal(
      (await fetch(`${baseUrl}/operations/reports/schedules/${sch.id}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ status: 'PAUSED' }) })).status,
      200
    );
    const runSchResp = await fetch(`${baseUrl}/operations/reports/schedules/${sch.id}/run-now`, { method: 'POST', headers: adminHeaders });
    assert.ok(runSchResp.status === 200 || runSchResp.status === 201, `Expected 200/201 from run-now, got ${runSchResp.status}`);

    // 4. Settings security: secret mask guard + audit redaction + privilege escalation + bounds
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/CONST_EMAIL_PASSWORD`, {
          method: 'PATCH',
          headers: adminHeaders,
          body: JSON.stringify({ value: '••••••••••••' }),
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/CONST_EMAIL_PASSWORD`, {
          method: 'PATCH',
          headers: adminHeaders,
          body: JSON.stringify({ value: 'SecretPhase8Value!99' }),
        })
      ).status,
      200
    );
    const secretAudit = db
      .prepare(
        `SELECT before_json, after_json, reason FROM audit_events WHERE action = 'CONFIG_UPDATED' AND entity_id = 'CONST_EMAIL_PASSWORD' ORDER BY created_at DESC LIMIT 1`
      )
      .get() as { before_json: string | null; after_json: string | null; reason: string | null } | undefined;
    assert.ok(secretAudit, 'Missing CONFIG_UPDATED audit row for CONST_EMAIL_PASSWORD');
    const serializedAudit = `${secretAudit.before_json ?? ''}${secretAudit.after_json ?? ''}${secretAudit.reason ?? ''}`;
    assert.ok(!serializedAudit.includes('SecretPhase8Value!99'), 'Secret plaintext leaked into audit_events');

    // Non-SUPER_ADMIN cannot modify SUPER_ADMIN role/users or escalate self
    const superRole = db.prepare(`SELECT id FROM system_roles WHERE code = 'SUPER_ADMIN'`).get() as { id: string };
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/roles/${superRole.id}`, {
          method: 'PATCH',
          headers: subHeaders,
          body: JSON.stringify({ canDelete: false }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/users`, {
          method: 'POST',
          headers: subHeaders,
          body: JSON.stringify({ fullName: 'Escalate', email: 'esc@mkash.co.ke', portal: 'ADMIN', role: 'SUPER_ADMIN', password: 'Phase8@2027-QA' }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/users/usr_admin_1`, {
          method: 'PATCH',
          headers: subHeaders,
          body: JSON.stringify({ status: 'SUSPENDED' }),
        })
      ).status,
      403
    );
    assert.equal((await fetch(`${baseUrl}/operations/settings/users/usr_admin_1`, { method: 'DELETE', headers: subHeaders })).status, 403);

    // Self-lockout / self-demote blocked (400)
    assert.equal(
      (await fetch(`${baseUrl}/operations/settings/users/usr_admin_1`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ status: 'SUSPENDED' }) })).status,
      400
    );
    assert.equal(
      (await fetch(`${baseUrl}/operations/settings/users/usr_admin_1`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ role: obsRole.code }) })).status,
      400
    );

    // Policy bounds & rate-overrides FK validation
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/rates-rules`, {
          method: 'PUT',
          headers: adminHeaders,
          body: JSON.stringify({ updates: { SA_RATE_MIN_BPS: '700', SA_RATE_MAX_BPS: '400' } }),
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/rates-rules`, {
          method: 'PUT',
          headers: adminHeaders,
          body: JSON.stringify({ updates: { SA_ONE_THIRD_DIVISOR: '0' } }),
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/operations/settings/rate-overrides`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ entityType: 'SME', entityId: 'sme_nonexistent_999', ruleKey: 'CUSTOM_MONTHLY_RATE_PCT', overrideValue: '5.5' }),
        })
      ).status,
      404
    );
    const anySme = db.prepare(`SELECT id FROM smes LIMIT 1`).get() as { id: string } | undefined;
    if (anySme) {
      assert.equal(
        (
          await fetch(`${baseUrl}/operations/settings/rate-overrides`, {
            method: 'POST',
            headers: adminHeaders,
            body: JSON.stringify({ entityType: 'SME', entityId: anySme.id, ruleKey: 'INVALID_RULE_KEY', overrideValue: '0.75' }),
          })
        ).status,
        400
      );
    }

    const audActions = (db.prepare(`SELECT DISTINCT action FROM audit_events`).all() as Array<{ action: string }>).map((r) => r.action);
    for (const expected of ['PERSONA_SWITCHED', 'REPORT_SCHEDULE_UPDATED', 'REPORT_SCHEDULE_RUN']) {
      assert.ok(audActions.includes(expected), `Missing Phase 8 audit event: ${expected}`);
    }
  } finally {
    server.close();
  }
});

test('One session per owner, independent previews, idle boundary and real activity', async t => {
  const db = setupFreshDb();
  const server = createApp({skipSeed:true}).listen(0,'127.0.0.1');
  await new Promise<void>(resolve => server.once('listening',resolve));
  const base='http://127.0.0.1:'+(server.address() as import('node:net').AddressInfo).port+'/api';
  const call=(token:string,path='/auth/session',method='GET') => fetch(base+path,{
    method,headers:{authorization:'Bearer '+token}
  });
  try {
    t.mock.timers.enable({apis:['Date'],now:Date.now()});
    const first=createSessionForUser('usr_admin_1');
    const employee=createSessionForUser('usr_emp_1');
    const preview=createSessionForUser('usr_emp_1',{ownerId:'usr_admin_1',expiresAt:new Date(Date.now()+3600000).toISOString()});
    assert.equal((await call(first)).status,401);
    assert.equal((await call(employee)).status,200);
    assert.equal((await call(preview,'/auth/activity','POST')).status,204);
    const second=createSessionForUser('usr_admin_1');
    assert.equal((await call(preview)).status,401);
    t.mock.timers.tick(599999);
    assert.equal((await call(employee,'/auth/activity','POST')).status,204);
    assert.equal((await call(second,'/dashboard/overview')).status,200);
    assert.equal((await (await call(second)).json() as any).remainingMs,1);
    t.mock.timers.tick(1);
    assert.equal((await call(second,'/auth/activity','POST')).status,401);
    assert.equal((await call(second,'/dashboard/overview')).status,401);
    assert.equal((await call(employee)).status,200);
    t.mock.timers.tick(599999);
    assert.equal((await call(employee,'/auth/me')).status,401);
    assert.equal(db.prepare('SELECT count(*) n FROM sessions').get()!.n,0);
  } finally { t.mock.timers.reset(); server.close(); }
});

test('DATA-01: Zero hardcoded metrics on Dashboard Overview & end-to-end traceable chronological seed lineage', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. Chronological Audit Trail Lineage: Users -> SMEs/KYC -> Applications -> Facilities -> Payments -> Reports
    const stageTimes = (action: string) =>
      db.prepare(`SELECT MIN(created_at) AS first_at FROM audit_events WHERE action = ?`).get(action) as {
        first_at: string | null;
      };
    const requiredStages = [
      'USER_REGISTERED',
      'INDIVIDUAL_REGISTERED',
      'SME_REGISTERED',
      'KYC_VERIFIED',
      'ROSTER_CONFIRMED',
      'APPLICATION_SUBMITTED',
      'APPLICATION_APPROVED',
      'FACILITY_DISBURSED',
      'PAYMENT_CLEARED',
      'COMMISSION_ACCRUED',
      'REPORT_GENERATED',
    ];
    for (const action of requiredStages) {
      const row = stageTimes(action);
      assert.ok(row?.first_at, `Missing chronological seed audit event: ${action}`);
    }
    assert.ok(stageTimes('USER_REGISTERED').first_at! <= stageTimes('SME_REGISTERED').first_at!);
    assert.ok(stageTimes('SME_REGISTERED').first_at! <= stageTimes('APPLICATION_APPROVED').first_at!);
    assert.ok(stageTimes('APPLICATION_APPROVED').first_at! <= stageTimes('FACILITY_DISBURSED').first_at!);
    assert.ok(stageTimes('FACILITY_DISBURSED').first_at! <= stageTimes('PAYMENT_CLEARED').first_at!);
    assert.ok(stageTimes('PAYMENT_CLEARED').first_at! <= stageTimes('REPORT_GENERATED').first_at!);

    // 2. 1:1 Facility -> Credit Application lineage & balanced GL
    const orphanFacs = db
      .prepare(
        `SELECT f.id FROM facilities f
         LEFT JOIN credit_applications a ON a.id = f.application_id
         WHERE a.id IS NULL OR a.status != 'DISBURSED'`
      )
      .all();
    assert.equal(orphanFacs.length, 0, 'Every seeded facility must link 1:1 to a DISBURSED credit_application');

    const glCheck = db
      .prepare(`SELECT COALESCE(SUM(debit_cents), 0) AS dr, COALESCE(SUM(credit_cents), 0) AS cr FROM journal_lines`)
      .get() as { dr: number; cr: number };
    assert.equal(glCheck.dr, glCheck.cr, 'Seeded General Ledger must balance DR == CR');
    assert.ok(glCheck.dr > 0);

    // 3. Baseline signed report rpt_seed_1 control total matches live facilities + SA totals
    const rptSeed = db.prepare(`SELECT row_count, control_total_cents FROM generated_reports WHERE id = 'rpt_seed_1'`).get() as {
      row_count: number;
      control_total_cents: number;
    };
    const facSum = db.prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(outstanding_principal_cents), 0) AS out_cents FROM facilities`).get() as {
      cnt: number;
      out_cents: number;
    };
    const saOut = db
      .prepare(`SELECT COALESCE(SUM(requested_amount_cents), 0) AS cents FROM salary_advances WHERE status IN ('DISBURSED','APPROVED','EMPLOYER_OVERDUE')`)
      .get() as { cents: number };
    assert.equal(rptSeed.row_count, facSum.cnt);
    assert.equal(rptSeed.control_total_cents, facSum.out_cents + saOut.cents);

    // 4. Dashboard Overview returns exact DB counts (no synthetic offsets) + live Quick Stats + dynamic monthlyPerformance
    const ovResp = await fetch(`${baseUrl}/dashboard/overview`, { headers: adminHeaders });
    assert.equal(ovResp.status, 200);
    const ov = (await ovResp.json()) as {
      originationFunnel: Array<{ stage: string; count: number; pct: number }>;
      monthlyPerformance: Array<{ month: string; disbursedKes: number; collectedKes: number }>;
      quickStats: {
        autoApprovalRatePct: number;
        totalSalaryAdvances: number;
        pendingClearingCount: number;
        collectionEfficiencyPct: number;
        avgBatchTurnaroundMins: number;
      };
      coreMetrics: Array<{ id: string; sparkline: number[] }>;
    };

    const dbLeadCnt = (db.prepare(`SELECT COUNT(*) AS c FROM leads`).get() as { c: number }).c;
    const dbAppCnt = (db.prepare(`SELECT COUNT(*) AS c FROM credit_applications`).get() as { c: number }).c;
    const funnelMap = new Map(ov.originationFunnel.map((s) => [s.stage, s.count]));
    assert.equal(funnelMap.get('Leads Captured'), dbLeadCnt);
    assert.equal(funnelMap.get('Credit Applications'), dbAppCnt);
    assert.equal(funnelMap.get('Disbursed Facilities'), db.prepare('SELECT count(*) n FROM facilities WHERE disbursed_principal_cents > 0').get()!.n);
    assert.equal(ovResp.headers.get('cache-control'),'no-store');

    assert.equal(ov.quickStats.pendingClearingCount, 1);
    assert.equal(ov.quickStats.avgBatchTurnaroundMins, 15);
    assert.ok(ov.quickStats.totalSalaryAdvances >= 1);
    assert.equal(ov.monthlyPerformance.length, 6);
    for (const metric of ov.coreMetrics) {
      assert.equal(metric.sparkline.length, 6, `Expected 6-point SQLite series on ${metric.id}`);
    }

    // Mutate DB with a new cleared receipt in today's Nairobi month and confirm Dashboard reflects it dynamically
    const beforeCleared = ov.monthlyPerformance[5].collectedKes;
    const todayDate = new Date().toISOString().slice(0, 10);
    db.prepare(
      `INSERT INTO payment_receipts (
        id, receipt_no, facility_id, obligor_type, obligor_id, obligor_name, channel, external_ref,
        amount_cents, value_date, clearing_status, allocated_cents, recorded_by, cleared_by, created_at
      ) VALUES ('rcp_live_check_1', 'RCP-LIVE-001', 'fac_wc_1', 'SME', 'sme_1', 'Savanna Fiber Ltd', 'MPESA', 'LIVE-MPESA-1', 2500000, ?, 'CLEARED', 2500000, 'usr_finance_1', 'usr_finance_1', ?)`
    ).run(todayDate, new Date().toISOString());

    const ovAfter = (await (await fetch(`${baseUrl}/dashboard/overview`, { headers: adminHeaders })).json()) as typeof ov;
    assert.equal(ovAfter.monthlyPerformance[5].collectedKes, beforeCleared + 25000);
  } finally {
    server.close();
  }
});

test('Production C2B accepts only the configured paybill and secret and redacts registration URLs', async (t)=>{
  const db=setupFreshDb();
  const {registerDarajaC2bUrls}=await import('../src/domain/mpesaDaraja.js');
  const values={DARAJA_C2B_USE_B2C_OAUTH:'true',DARAJA_B2C_ENV:'production',DARAJA_SHORTCODE:'4201785',
    DARAJA_B2C_SHORTCODE:'4201785',DARAJA_B2C_CONSUMER_KEY:'test',DARAJA_B2C_CONSUMER_SECRET:'test',
    DARAJA_C2B_WEBHOOK_SECRET:'test-only-'.repeat(5),NODE_ENV:'production'};
  const old={...process.env};
  const server=createApp({skipSeed:true}).listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/paybill/c2b/';
  try {
    Object.assign(process.env,values);
    const post=(sc:string,secret=values.DARAJA_C2B_WEBHOOK_SECRET,path='confirmation')=>fetch(base+path,{
      method:'POST',headers:{'content-type':'application/json','x-daraja-secret':secret},
      body:JSON.stringify({TransID:'QAONLY1000',TransAmount:'25.00',BusinessShortCode:sc,MSISDN:'masked',BillRefNumber:'RC-WC-2026-002'})});
    assert.equal((await post('4201785','wrong')).status,403);
    assert.equal((await post('4092811')).status,400);
    assert.equal((await post('')).status,400);
    assert.equal((await post('4201785',undefined,'validation')).status,200);
    assert.equal((await post('4201785')).status,200);
    assert.equal((await post('4201785')).status,200);
    assert.equal(db.prepare("SELECT count(*) n FROM mpesa_c2b_transactions WHERE trans_id='QAONLY1000' AND allocation_status='SUSPENSE'").get()!.n,1);
    let ok=false;
    t.mock.method(globalThis,'fetch',async (url:string,init:any)=>{
      if (url.startsWith('https://api.safaricom.co.ke/oauth/')) return Response.json({access_token:'mock'});
      assert.equal(url,'https://api.safaricom.co.ke/mpesa/c2b/v2/registerurl');
      const req=JSON.parse(init.body);
      assert.equal(req.ShortCode,'4201785');
      for (const [key,path] of [['ValidationURL','validation'],['ConfirmationURL','confirmation']]) {
        const url=new URL(req[key]);
        assert.equal(url.origin+url.pathname,'https://app.mkash.co.ke/api/paybill/c2b/'+path);
      }
      for(const key of ['ValidationURL','ConfirmationURL']) assert.equal(new URL(req[key]).searchParams.get('token'),values.DARAJA_C2B_WEBHOOK_SECRET);
      return Response.json({ResponseCode:ok?'00000000':'00000001'});
    });
    await assert.rejects(registerDarajaC2bUrls(db,'usr_admin_1','SUPER_ADMIN'),/not confirmed/);
    ok=true;
    const result=await registerDarajaC2bUrls(db,'usr_admin_1','SUPER_ADMIN');
    const rows=db.prepare("SELECT * FROM audit_events WHERE action='MPESA_C2B_URLS_REGISTERED'").all();
    assert.equal(rows.length,1);
    assert.equal(JSON.parse(String(rows[0].after_json)).responseCode,'00000000');
    assert.equal(JSON.stringify([result,rows]).includes(values.DARAJA_C2B_WEBHOOK_SECRET),false);
  } finally {
    for(const k of Object.keys(values)) if(old[k]===undefined) delete process.env[k]; else process.env[k]=old[k];
    server.close();
  }
});

test('B2C test payments expense only confirmed amounts once, without loans or salary deductions',async()=>{
  const db=setupFreshDb();
  const {initiateB2cDisbursement,applyB2cCallback}=await import('../src/domain/mpesaDaraja.js');
  const balances=()=>['salary_advances','facilities','internal_salary_advances'].map(t=>db.prepare('SELECT * FROM '+t).all());
  const before=balances();
  const payment={sourceType:'B2C_TEST_EXPENSE',phone:'0700000000',amountKes:300,recipientName:'Isolated test',actorUserId:'usr_admin_1',actorRole:'SUPER_ADMIN'};
  await assert.rejects(initiateB2cDisbursement(db,{...payment,commandId:'SalaryPayment'}),/BusinessPayment/);
  for (const amountKes of [300,10,20]) {
    const {transaction:tx}=await initiateB2cDisbursement(db,{...payment,amountKes});
    assert.equal(tx.daraja_mode,'SANDBOX_SIMULATED');
    const fail=amountKes===20;
    const result={conversationId:tx.conversation_id,originatorConversationId:tx.originator_conversation_id,
      amountKes,mpesaReceiptNo:'TESTEXP'+amountKes,resultCode:fail?2001:0,resultDesc:'Isolated test'};
    if (!fail) assert.throws(()=>applyB2cCallback(db,{...result,amountKes:amountKes+1}),/amount mismatch/);
    assert.equal(applyB2cCallback(db,result).transaction.status,fail?'FAILED':'COMPLETED');
    assert.equal(applyB2cCallback(db,result).alreadyProcessed,true);
    const lines=db.prepare(`SELECT account_code,debit_cents,credit_cents FROM journal_lines l JOIN journals j ON j.id=l.journal_id
      WHERE j.source_event_id=? ORDER BY account_code`).all('B2C_'+tx.id);
    assert.deepEqual(lines.map(l=>[l.account_code,l.debit_cents,l.credit_cents]),fail?[]:[['1020',0,amountKes*100],['5050',amountKes*100,0]]);
    assert.equal(db.prepare("SELECT count(*) n FROM reconciliation_entries WHERE matched_entity_id=? AND statement_ref=? AND match_status='MATCHED' AND variance_cents=0").get(tx.instruction_id,result.mpesaReceiptNo)!.n,fail?0:1);
  }
  assert.deepEqual(balances(),before);
});

test('MPESA-FULL-01: Full M-Pesa Daraja Integration (B2C, C2B Auto-Match & Suspense, STK Query, Pull API, TxStatus & Auto-Reconcile)', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 1. Daraja Gateway Status
    const stRes = await fetch(`${baseUrl}/mpesa/status`, { headers: adminHeaders });
    assert.equal(stRes.status, 200);
    const st = (await stRes.json()) as { env: string; shortcode: string; callbacks: { c2bConfirmation: string } };
    assert.ok(st.shortcode);
    assert.ok(st.callbacks.c2bConfirmation.endsWith('/c2b/confirmation'));

    // 2. B2C Disbursement + Result Callback + Idempotency + GL & Reconciliation
    const b2cInit = await fetch(`${baseUrl}/mpesa/b2c/disburse`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        phone: '0712345678',
        amountKes: 15000,
        recipientName: 'Kevin Otieno',
        commandId: 'SalaryPayment',
        occasion: 'TEST_B2C',
      }),
    });
    assert.equal(b2cInit.status, 201);
    const { transaction: b2cTx } = (await b2cInit.json()) as {
      transaction: { id: string; conversation_id: string; originator_conversation_id: string; status: string };
    };
    assert.equal(b2cTx.status, 'PENDING');

    const b2cWebhook = await fetch(`${baseUrl}/mpesa/b2c/result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        Result: {
          ConversationID: b2cTx.conversation_id,
          OriginatorConversationID: b2cTx.originator_conversation_id,
          ResultCode: 0,
          ResultDesc: 'The service request is processed successfully.',
          ResultParameters: {
            ResultParameter: [
              { Key: 'TransactionReceipt', Value: 'UBC8B2CTEST' },
              { Key: 'B2CUtilityAccountAvailableFunds', Value: 950000 },
              { Key: 'B2CWorkingAccountAvailableFunds', Value: 120000 },
            ],
          },
        },
      }),
    });
    assert.equal(b2cWebhook.status, 200);

    // Duplicate callback is idempotent
    const b2cWebhookDup = await fetch(`${baseUrl}/mpesa/b2c/result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        Result: {
          ConversationID: b2cTx.conversation_id,
          ResultCode: 0,
          ResultDesc: 'Duplicate callback',
          ResultParameters: { ResultParameter: [{ Key: 'TransactionReceipt', Value: 'UBC8B2CTEST' }] },
        },
      }),
    });
    assert.equal(b2cWebhookDup.status, 200);

    const b2cRow = db.prepare(`SELECT status, mpesa_receipt_no FROM mpesa_b2c_transactions WHERE id = ?`).get(b2cTx.id) as {
      status: string;
      mpesa_receipt_no: string;
    };
    assert.equal(b2cRow.status, 'COMPLETED');
    assert.equal(b2cRow.mpesa_receipt_no, 'UBC8B2CTEST');
    const b2cRec = db.prepare(`SELECT match_status FROM reconciliation_entries WHERE statement_ref = 'UBC8B2CTEST'`).get() as {
      match_status: string;
    };
    assert.equal(b2cRec.match_status, 'MATCHED');

    // 3. C2B Validation & Confirmation (Auto-Match to facility + Unmatched Suspense 2200 -> Manual Allocate)
    const valOk = await fetch(`${baseUrl}/mpesa/c2b/validation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ TransID: 'VC1', TransAmount: '5000', BusinessShortCode: st.shortcode }),
    });
    assert.equal(valOk.status, 200);
    assert.equal(((await valOk.json()) as { ResultCode: number }).ResultCode, 0);

    const facBefore = (
      db.prepare(`SELECT outstanding_principal_cents FROM facilities WHERE id = 'fac_wc_1'`).get() as {
        outstanding_principal_cents: number;
      }
    ).outstanding_principal_cents;

    const c2bMatchRes = await fetch(`${baseUrl}/mpesa/c2b/confirmation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        TransID: 'C2BMATCH01',
        TransactionType: 'Pay Bill',
        TransAmount: '50000',
        BusinessShortCode: st.shortcode,
        BillRefNumber: 'RC-WC-2026-002',
        MSISDN: '254722889900',
        FirstName: 'Savanna',
        LastName: 'Fiber',
      }),
    });
    assert.equal(c2bMatchRes.status, 200);
    const facAfter = (
      db.prepare(`SELECT outstanding_principal_cents FROM facilities WHERE id = 'fac_wc_1'`).get() as {
        outstanding_principal_cents: number;
      }
    ).outstanding_principal_cents;
    assert.equal(facAfter, facBefore - 5000000);

    // Unmatched C2B goes to GL 2200 Suspense -> Manual Allocate to fac_wc_1
    const c2bSuspRes = await fetch(`${baseUrl}/mpesa/c2b/confirmation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        TransID: 'C2BSUSP01',
        TransactionType: 'Pay Bill',
        TransAmount: '25000',
        BusinessShortCode: st.shortcode,
        BillRefNumber: 'UNKNOWN-ACCOUNT',
        MSISDN: '254711000222',
        FirstName: 'Walkin',
      }),
    });
    assert.equal(c2bSuspRes.status, 200);
    const suspRow = db.prepare(`SELECT id, allocation_status FROM mpesa_c2b_transactions WHERE trans_id = 'C2BSUSP01'`).get() as {
      id: string;
      allocation_status: string;
    };
    assert.equal(suspRow.allocation_status, 'SUSPENSE');

    const allocRes = await approveRecordedPayment(await fetch(`${baseUrl}/mpesa/c2b/${suspRow.id}/allocate`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ facilityId: 'fac_wc_1', notes: 'Confirmed Savanna transfer' }),
    }));
    assert.equal(allocRes.status, 200);
    const facAfterAlloc = (
      db.prepare(`SELECT outstanding_principal_cents FROM facilities WHERE id = 'fac_wc_1'`).get() as {
        outstanding_principal_cents: number;
      }
    ).outstanding_principal_cents;
    assert.equal(facAfterAlloc,facAfter);
    assert.equal(db.prepare("SELECT available_cents FROM loan_customer_credits c JOIN payment_receipts p ON p.id=c.receipt_id WHERE p.external_ref='C2BSUSP01'").get()?.available_cents,2500000);

    // 4. STK Push + STK Query
    const stkInit = await fetch(`${baseUrl}/mpesa/stk/initiate`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ paymentPurpose: 'FACILITY_REPAYMENT', phone: '0722889900', facilityId: 'fac_wc_1', amountKes: 10000 }),
    });
    assert.equal(stkInit.status, 201);
    const { stkRequest } = (await stkInit.json()) as { stkRequest: { id: string } };
    const stkQuery = await fetch(`${baseUrl}/mpesa/stk/${stkRequest.id}/query`, { method: 'POST', headers: adminHeaders });
    assert.equal(stkQuery.status, 200);

    // 5. Pull Transactions API (deduplicates C2BMATCH01, ingests PULLNEW01)
    const pullRes = await fetch(`${baseUrl}/mpesa/pull/query`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        simulatedTransactions: [
          { transactionId: 'C2BMATCH01', amount: 50000, msisdn: '254722889900', billRefNumber: 'RC-WC-2026-002', sender: 'Savanna' },
          { transactionId: 'PULLNEW01', amount: 15000, msisdn: '254722889900', billRefNumber: 'RC-WC-2026-002', sender: 'Savanna Missed' },
        ],
      }),
    });
    assert.equal(pullRes.status, 200);
    const pullJson = (await pullRes.json()) as { transactionsFound: number; newlyRecorded: number; alreadyRecorded: number };
    assert.equal(pullJson.transactionsFound, 2);
    assert.equal(pullJson.newlyRecorded, 1);
    assert.equal(pullJson.alreadyRecorded, 1);

    // 6. Transaction Status Verification & Auto-Reconcile
    const txVerifyLocal = await fetch(`${baseUrl}/mpesa/tx-status/query`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ receiptCode: 'PULLNEW01' }),
    });
    assert.equal(txVerifyLocal.status, 200);
    assert.equal(((await txVerifyLocal.json()) as { foundLocally: boolean }).foundLocally, true);

    const txVerifyRecover = await fetch(`${baseUrl}/mpesa/tx-status/query`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        receiptCode: 'TXVERIFY99',
        amountKes: 12000,
        phone: '0722889900',
        billRefNumber: 'RC-WC-2026-002',
        recordIfMissing: true,
      }),
    });
    assert.equal(txVerifyRecover.status, 200);
    assert.ok(((await txVerifyRecover.json()) as { recordedC2b: { trans_id: string } }).recordedC2b.trans_id === 'TXVERIFY99');

    // Insert an unmatched MPESA statement row matching PULLNEW01 (15,000 KES) -> auto-reconcile matches it cleanly
    db.prepare(
      `INSERT INTO reconciliation_entries (
        id, statement_ref, channel, direction, value_date, counterparty, amount_cents, match_status, notes, created_at
      ) VALUES ('rec_mpesa_open', 'PULLNEW01', 'MPESA', 'INBOUND', ?, 'Savanna Missed', 1500000, 'UNMATCHED', 'Awaiting match', ?)`
    ).run(new Date().toISOString().slice(0, 10), new Date().toISOString());

    const autoRec = await fetch(`${baseUrl}/mpesa/reconcile/auto`, { method: 'POST', headers: adminHeaders });
    assert.equal(autoRec.status, 200);
    const autoJson = (await autoRec.json()) as { matched: number };
    assert.ok(autoJson.matched >= 1);
    assert.equal(
      (db.prepare(`SELECT match_status FROM reconciliation_entries WHERE id = 'rec_mpesa_open'`).get() as { match_status: string }).match_status,
      'MATCHED'
    );

    // 7. View-only RBAC guard (403 on M-Pesa mutations)
    const rViewResp = await fetch(`${baseUrl}/operations/settings/roles`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'Mpesa Viewer', canView: true, canPay: false, canEdit: false, canResolve: false }),
    });
    const { role: mvRole } = (await rViewResp.json()) as { role: { id: string; code: string } };
    await fetch(`${baseUrl}/operations/settings/permissions`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        roleId: mvRole.id,
        items: [
          { moduleKey: 'payments', submoduleId: 'payments:inbound', allowed: true },
          { moduleKey: 'payments', submoduleId: 'payments:outbound', allowed: true },
          { moduleKey: 'payments', submoduleId: 'payments:reconciliations', allowed: true },
        ],
      }),
    });
    await fetch(`${baseUrl}/operations/settings/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ fullName: 'Mpesa Viewer', email: 'mpesa.view@mkash.co.ke', portal: 'ADMIN', role: mvRole.code, password: 'Phase8@2027-QA' }),
    });
    const mvLogin = (await (
      await verifiedLogin(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'mpesa.view@mkash.co.ke', password: 'Phase8@2027-QA' }),
      })
    ).json()) as { token: string };
    const mvHeaders = { Authorization: `Bearer ${mvLogin.token}`, 'Content-Type': 'application/json' };
    assert.equal((await fetch(`${baseUrl}/mpesa/status`, { headers: mvHeaders })).status, 200);
    assert.equal(
      (await fetch(`${baseUrl}/mpesa/b2c/disburse`, { method: 'POST', headers: mvHeaders, body: JSON.stringify({ phone: '0712345678', amountKes: 100, recipientName: 'X' }) })).status,
      403
    );
    assert.equal((await fetch(`${baseUrl}/mpesa/pull/query`, { method: 'POST', headers: mvHeaders, body: JSON.stringify({}) })).status, 403);
    assert.equal((await fetch(`${baseUrl}/mpesa/reconcile/auto`, { method: 'POST', headers: mvHeaders })).status, 403);

    // GL stays 100% balanced across all M-Pesa events
    const gl = db.prepare(`SELECT SUM(debit_cents) AS dr, SUM(credit_cents) AS cr FROM journal_lines`).get() as { dr: number; cr: number };
    assert.equal(gl.dr, gl.cr);
  } finally {
    server.close();
  }
});

test('Credit submission sources retain the borrower, evidence and exact product terms after later edits', () => {
  const db = setupFreshDb();
  const id = 'app_pending_1';
  const app = db.prepare('SELECT * FROM credit_applications WHERE id=?').get(id)!;
  const snapshot = () => db.prepare('SELECT * FROM application_submission_sources WHERE application_id=?').get(id)!;
  const first = snapshot();
  assert.equal(first.borrower_id, app.borrower_id);
  const product = db.prepare('SELECT * FROM products WHERE id=?').get(first.product_id)!;
  assert.equal(product.family, app.product_family);
  assert.equal(first.product_version, product.version);
  assert.equal(first.interest_rate_bps, product.interest_rate_bps);
  const docs = JSON.parse(String(first.documents_json));
  assert.ok(docs.length > 0);
  for (const doc of docs) {
    const stored = db.prepare('SELECT * FROM documents WHERE id=?').get(doc.id)!;
    assert.equal(stored.subject_id, app.borrower_id);
    assert.equal(stored.subject_type, app.borrower_type);
    assert.equal(stored.version, doc.version);
    assert.equal(stored.status, doc.status);
  }
  db.prepare('UPDATE products SET interest_rate_bps=interest_rate_bps+17 WHERE id=?').run(product.id);
  db.prepare("UPDATE documents SET status='EXPIRED' WHERE id=?").run(docs[0].id);
  assert.deepEqual(snapshot(), first);
});

test('Employee advance traces to a confirmed employer roster and settles exactly once through payroll', () => {
  const db = setupFreshDb();
  const elig = checkSalaryAdvanceEligibility(db, 'emp_1', 16);
  const advance = requestSalaryAdvance(db, {
    employeeId: 'emp_1', requestedAmountCents: kesToCents(3000), channel: 'EMPLOYEE_PORTAL',
    actorUserId: 'usr_emp_1', overrideDayOfMonth: 16,
  })!;
  seedAdvanceSettlement(db,String(advance.id));
  assert.equal(advance.snapshot_id, elig.snapshotId);
  const source = db.prepare(`SELECT s.net_salary_cents, r.id, r.approved_by, r.status FROM net_salary_snapshots s
    JOIN employee_roster_periods r ON r.id=s.roster_period_id AND r.sme_id=s.sme_id
    WHERE s.id=? AND s.employee_id=? AND s.sme_id=?`).get(advance.snapshot_id, advance.employee_id, advance.sme_id)!;
  assert.equal(source.status, 'CONFIRMED');
  assert.equal(source.approved_by, 'usr_sme1_app');
  assert.equal(source.net_salary_cents, kesToCents(60000));
  assert.equal(advance.net_payout_cents, kesToCents(2700));
  const { batch, lines } = preparePayrollBatch(db, {smeId:'sme_1', facilityId:'fac_pf_1', periodLabel:'2026-11',
    preparedBy:'usr_sme1_prep', lines:[{employeeId:'emp_1',netSalaryCents:kesToCents(60000)}]});
  assert.deepEqual(JSON.parse(String(lines[0].linked_advance_ids)), [advance.id]);
  assert.equal(lines[0].net_payout_cents, kesToCents(57000));
  const remittance = processEmployerSalaryAdvanceRemittance(db, {smeId:'sme_1',advanceIds:[String(advance.id)],
    channel:'BANK_TRANSFER',externalRef:'QA-RESERVED',actorUserId:'usr_sme1_app'});
  assert.equal(remittance[0].status, 'DUPLICATE_REJECTED');
  assert.match(remittance[0].reason, /reserved/);
  const batchId = String(batch!.id);
  approvePayrollBatchBySme(db,{smeId:'sme_1',batchId,approverUserId:'usr_sme1_app'});
  releasePayrollBatch(db,{batchId,siscomApproverUserId:'usr_admin_1',disbursementDateISO:'2026-11-16'});
  const settled = db.prepare('SELECT * FROM salary_advances WHERE id=?').get(advance.id)!;
  assert.equal(settled.settled_via_batch_id,batchId);
  assert.equal(settled.status,'SETTLED_BY_PAYROLL_NETTING');
  db.prepare("UPDATE employee_roster_periods SET status='DRAFT' WHERE id=?").run(source.id);
  assert.equal(checkSalaryAdvanceEligibility(db,'emp_1',16).eligible,false);
});

test('An invoice bank transfer reconciles to its receipt and balanced principal and charge journal', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const token = createSessionForUser('usr_admin_1');
  const post = (path: string, data: object) => fetch(`http://127.0.0.1:${port}/api/finance/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  try {
    const payment = { channel: 'BANK_TRANSFER', amountKes: 1192000, externalRef: 'QA-EFT-DI-001' };
    const settlement = await approveRecordedPayment(await post('invoices/inv_seed_3/record-payment', payment));
    assert.equal(settlement.status, 200);
    const { receipt, invoice } = await settlement.json() as { receipt: { id: string }, invoice: { status: string } };
    assert.equal(invoice.status, 'PAID');
    const imported = await post('reconciliations/import', {
      statementRef: payment.externalRef, channel: payment.channel, direction: 'INBOUND',
      amountKes: payment.amountKes, counterparty: 'Kifaru Cloud Networks',
    });
    assert.equal(imported.status, 201);
    const { entry } = await imported.json() as { entry: { matched_entity_id: string; match_status: string; variance_cents: number } };
    assert.equal(entry.matched_entity_id, receipt.id);
    assert.equal(entry.match_status, 'MATCHED');
    assert.equal(entry.variance_cents, 0);
    const lines = db.prepare(`SELECT account_code, debit_cents, credit_cents FROM journals j
      JOIN journal_lines l ON l.journal_id = j.id WHERE j.source_event_id = ?`).all(receipt.id);
    const total = (side: 'credit_cents' | 'debit_cents') => lines.reduce((sum, line) => sum + Number(line[side]), 0);
    assert.equal(total('debit_cents'), kesToCents(payment.amountKes));
    assert.equal(total('credit_cents'), total('debit_cents'));
    assert.equal(lines.find(line => line.account_code === '1240')?.credit_cents, kesToCents(850000));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Invoice payments separate principal and charges on direct settlement, inbound transfers and cleared cheques', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const token = createSessionForUser('usr_admin_1');
  const post = (path: string, body: Record<string, unknown>) => fetch(`http://127.0.0.1:${port}/api/finance${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    const facilityId = 'fac_wc_1';
    const getPrincipal = () => (db.prepare('SELECT outstanding_principal_cents AS principal FROM facilities WHERE id = ?')
      .get(facilityId) as { principal: number }).principal;
    const before = getPrincipal();
    const invalid = await post('/invoices', { facilityId, lineItems: [{ description: '', quantity: 0, unitPriceKes: 10 }] });
    assert.equal(invalid.status, 400);
    for (const channel of ['DIRECT', 'BANK_TRANSFER', 'CHEQUE']) {
      const issued = await post('/invoices', { facilityId, principalDueKes: 10, interestDueKes: 2.25, status: 'ISSUED' });
      assert.equal(issued.status, 201);
      const { invoice } = await issued.json() as { invoice: { id: string } };
      const input = { amountKes: 12.25, externalRef: 'QA-MIXED-' + channel };
      if (channel==='BANK_TRANSFER' || channel==='CHEQUE') seedFacilityStatement(db,facilityId,input.externalRef,'INBOUND',1225,channel);
      const posted = await approveRecordedPayment(channel === 'DIRECT'
        ? await post(`/invoices/${invoice.id}/record-payment`, { ...input, channel: 'MPESA' })
        : await post('/payments/inbound', { ...input, facilityId, invoiceId: invoice.id, channel }));
      assert.equal(posted.status, channel === 'DIRECT' ? 200 : 201);
      const { receipt } = await posted.json() as { receipt: { id: string; invoice_id: string } };
      assert.equal(receipt.invoice_id, invoice.id);
      if (channel === 'CHEQUE') {
        assert.equal((db.prepare('SELECT paid_amount_cents AS paid FROM invoices WHERE id = ?').get(invoice.id) as { paid: number }).paid, 0);
        const cleared = await fetch(`http://127.0.0.1:${port}/api/finance/receipts/${receipt.id}/clear-cheque`, {
          method: 'POST', headers: { Authorization: 'Bearer ' + checkerToken(), 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'CLEAR' }),
        });
        assert.equal(cleared.status, 200);
      }
      const event = channel === 'CHEQUE' ? 'CLR-' + receipt.id : receipt.id;
      const lines = db.prepare(`SELECT l.* FROM journal_lines l JOIN journals j ON j.id = l.journal_id WHERE j.source_event_id = ?`)
        .all(event) as Array<{ debit_cents: number; credit_cents: number; account_code: string }>;
      assert.equal(lines.find(l => l.account_code === '1230')?.credit_cents, 1000);
      assert.equal(lines.find(l => l.account_code === '4020')?.credit_cents, 225);
      assert.equal(lines.reduce((balance, l) => balance + l.debit_cents - l.credit_cents, 0), 0);
      assert.equal((db.prepare('SELECT status FROM invoices WHERE id = ?').get(invoice.id) as { status: string }).status, 'PAID');
    }
    assert.equal(before - getPrincipal(), 3000);
  } finally {
    server.close();
  }
});

test('Employer recovery invoice partial payment and payroll netting settle the same advance only once', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const token = createSessionForUser('usr_admin_1');
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/finance';
  const post = (route: string, data: Record<string, unknown>) => fetch(url + route, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  try {
    const source = { salaryAdvanceId: 'sa_seed_1' };
    const issue = await post('/collections/employer-followup/invoice', source);
    assert.equal(issue.status, 201);
    const { invoice } = await issue.json() as { invoice: { id: string; salary_advance_id: string } };
    assert.equal(invoice.salary_advance_id, source.salaryAdvanceId);
    assert.equal((await post('/collections/employer-followup/invoice', source)).status, 409);
    const payRoute = '/invoices/' + invoice.id + '/record-payment';
    assert.equal((await approveRecordedPayment(await post(payRoute, { amountKes: 125.25, channel: 'BANK_TRANSFER', externalRef: 'QA-PARTIAL' }))).status, 200);
    const { batch, lines } = preparePayrollBatch(db, {
      smeId: 'sme_1', facilityId: 'fac_pf_1', preparedBy: 'usr_sme1_prep', periodLabel: '2026-12',
      lines: [{ employeeId: 'emp_2', netSalaryCents: 4800000 }],
    });
    assert.equal((lines[0] as { sa_deduction_cents: number }).sa_deduction_cents, 987475);
    const batchId = (batch as { id: string }).id;
    assert.equal((await post(payRoute, { amountKes: 1, channel: 'BANK_TRANSFER', externalRef: 'QA-RESERVED' })).status, 409);
    approvePayrollBatchBySme(db, { smeId: 'sme_1', batchId, approverUserId: 'usr_sme1_app' });
    releasePayrollBatch(db, { batchId, siscomApproverUserId: 'usr_admin_1', disbursementDateISO: '2026-12-02' });
    assert.deepEqual({ ...db.prepare('SELECT status, paid_amount_cents FROM invoices WHERE id = ?').get(invoice.id) }, { status: 'PAID', paid_amount_cents: 1000000 });
    assert.deepEqual({ ...db.prepare('SELECT status, settled_via_batch_id FROM salary_advances WHERE id = ?').get(source.salaryAdvanceId) }, { status: 'SETTLED_BY_PAYROLL_NETTING', settled_via_batch_id: batchId });
    const duplicate = processEmployerSalaryAdvanceRemittance(db, { smeId: 'sme_1', advanceIds: [source.salaryAdvanceId], channel: 'BANK_TRANSFER', externalRef: 'QA-REPEAT', actorUserId: 'usr_admin_1' });
    assert.equal(duplicate[0].status, 'DUPLICATE_REJECTED');
    assert.equal((await post('/collections/employer-followup/invoice', source)).status, 400);
  } finally {
    server.close();
  }
});

test('Legal provisions survive retries and both write-off entry points consume the facility allowance', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const token = createSessionForUser('usr_admin_1');
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api';
    const post = (route: string, body: object) => fetch(base + route, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    for (const [id, viaRegister] of [['fac_wc_1', true], ['fac_ind_1', false]] as const) {
      const cases = '/finance/collections/cases/' + id;
      db.prepare('UPDATE facilities SET days_past_due=120 WHERE id=?').run(id); // write-off needs real arrears
      const principal = Number(db.prepare('SELECT outstanding_principal_cents FROM facilities WHERE id=?').get(id)?.outstanding_principal_cents);
      const provision = { amountKes: 50.25, requestId: 'qa-retry' };
      assert.equal((await post(cases + '/provision', provision)).status, 201);
      assert.equal((await post(cases + '/provision', provision)).status, 200);
      assert.equal((await post(cases + '/provision', { ...provision, amountKes: 100 })).status, 409);
      const route = viaRegister ? '/credit/facilities/' + id + '/write-off' : cases + '/write-off';
      const body = viaRegister ? { reason: 'Committee approval QA-1' } : { rationale: 'Committee approval QA-2' };
      assert.equal((await post(route, body)).status, 200);
      assert.equal((await post(route, body)).status, 400);
      const colCase = db.prepare('SELECT stage, provision_cents FROM collection_cases WHERE facility_id=?').get(id);
      assert.equal(colCase?.stage, 'WRITTEN_OFF');
      assert.equal(colCase?.provision_cents, 0);
      const lines = db.prepare("SELECT account_code, debit_cents FROM journal_lines JOIN journals ON journals.id=journal_id WHERE source_module='COLLECTIONS_WRITEOFF' AND source_event_id=?").all('WO-' + id);
      assert.equal(lines.find((line) => line.account_code === '1290')?.debit_cents, 5025);
      assert.equal(lines.find((line) => line.account_code === '5030')?.debit_cents, principal - 5025);
    }
    assert.equal(getTrialBalance(db).isBalanced, true);
  } finally {
    server.close();
  }
});

test('Operations exceptions trace payroll failures to their lines and keep closed records off the watchlist', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/operations';
  const headers = { Authorization: 'Bearer ' + createSessionForUser('usr_admin_1'), 'Content-Type': 'application/json' };
  try {
    const { batch } = preparePayrollBatch(db, {
      smeId: 'sme_1', facilityId: 'fac_pf_1', preparedBy: 'usr_sme1_prep', periodLabel: '2026-12',
      lines: [{ employeeId: 'emp_1', netSalaryCents: 6000000 }, { employeeId: 'emp_2', netSalaryCents: 4800000 }],
    });
    const batchId = (batch as { id: string }).id;
    approvePayrollBatchBySme(db, { smeId: 'sme_1', batchId, approverUserId: 'usr_sme1_app' });
    releasePayrollBatch(db, { batchId, siscomApproverUserId: 'usr_admin_1', simulateFailEmployeeIds: ['emp_1'] });
    db.prepare("UPDATE assets_collateral SET status = 'RELEASED' WHERE id = 'ast_3'").run();
    const getExceptions = async () => {
      const response = await fetch(url + '/command-center', { headers });
      assert.equal(response.status, 200);
      const result = await response.json() as { exceptions: { failedPayrollLines: Array<{ id: string; batch_id: string }>; failedInstructions: Array<{ source_id: string }>; expiryWatchlist: Array<{ id: string }> } };
      return result.exceptions;
    };
    const before = await getExceptions();
    const failed = before.failedPayrollLines.filter(line => line.batch_id === batchId);
    assert.equal(failed.length, 1);
    assert(!before.failedInstructions.some(instruction => instruction.source_id === failed[0].id));
    assert(!before.expiryWatchlist.some(item => item.id === 'ast_3'));
    releasePayrollBatch(db, { batchId, siscomApproverUserId: 'usr_admin_1' });
    const after = await getExceptions();
    assert(!after.failedPayrollLines.some(line => line.batch_id === batchId));
    assert(!after.failedInstructions.some(instruction => instruction.source_id === failed[0].id));
    const payload = { singleOpenSourceTask: true, queueType: 'RECONCILIATION_EXCEPTION', title: 'Investigate identified statement break', entityType: 'RECONCILIATION', entityId: 'rec_seed_2' };
    const create = () => fetch(url + '/work-items', { method: 'POST', headers, body: JSON.stringify(payload) });
    assert.equal((await create()).status, 201);
    assert.equal((await create()).status, 409);
  } finally {
    server.close();
  }
});
test('Payroll KYB stores the original for its employer and Main, rejects missing or damaged evidence', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + (server.address() as { port:number }).port + '/api';
    const headers = (id:string) => ({ Authorization: 'Bearer ' + createSessionForUser(id), 'Content-Type':'application/json' });
    const employer = headers('usr_sme2_owner');
    const upload = (contentBase64?: string) => fetch(base + '/crm/kyc/documents', {
      method:'POST', headers:employer, body:JSON.stringify({ subjectId:'sme_1', docType:'BANK_STATEMENT', title:'Statement', fileName:'statement.csv', contentBase64 })
    });
    assert.equal((await upload()).status, 400);
    assert.equal((await upload('invalid')).status, 400);
    const bytes = Buffer.from('date,amount\n2026-12-01,1200');
    const result = await upload(bytes.toString('base64'));
    assert.equal(result.status, 201);
    const { document } = await result.json() as {document:{id:string,subject_id:string,sha256:string}};
    assert.equal(document.subject_id, 'sme_2');
    const original = base + '/crm/kyc/documents/' + document.id + '/original';
    for (const reader of [employer, headers('usr_admin_1')]) {
      assert.deepEqual(Buffer.from(await (await fetch(original, {headers:reader})).arrayBuffer()), bytes);
    }
    for (const reader of [headers('usr_sme1_app'), headers('usr_client_1')]) {
      assert.equal((await fetch(original, {headers:reader})).status, 404);
    }
    const overview = await (await fetch(base + '/sme/overview',{headers:employer})).json() as {documents:{id:string,sha256:string}[]};
    assert.match(document.sha256, /^[a-f0-9]{64}$/);
    assert.equal(overview.documents.find(d=>d.id===document.id)?.sha256, document.sha256);
    db.prepare('UPDATE kyc_document_files SET content=? WHERE document_id=?').run(Buffer.from('changed'), document.id);
    assert.equal((await fetch(original,{headers:employer})).status, 409);
    const review = await fetch(base + '/crm/kyc/documents/' + document.id + '/verify', {
      method:'POST', headers:headers('usr_admin_1'), body:JSON.stringify({status:'VERIFIED'})
    });
    assert.equal(review.status, 409);

    db.exec("INSERT INTO system_roles(id,name,code,created_at,updated_at) VALUES('qa_read','QA read only','QA_READ',datetime('now'),datetime('now'))");
    db.exec("UPDATE users SET role_id='qa_read' WHERE id='usr_sme2_owner'");
    assert.equal((await upload(bytes.toString('base64'))).status, 403);
    for (const route of ['/sme/roster/employees','/sme/roster/confirm-period','/sme/repayments/manual','/sme/salary-advances/remit']) {
      const response = await fetch(base + route, {method:'POST',headers:employer,body:'{}'});
      assert.equal(response.status, 403, route);
    }
    db.exec("UPDATE system_roles SET can_view=0 WHERE id='qa_read'");
    assert.equal((await fetch(base + '/sme/overview', {headers:employer})).status, 403);
    assert.equal((await fetch(original,{headers:employer})).status, 404);
  } finally { server.close(); }
});

test('Operations checker decisions require an independent maker and matched settlement evidence', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api';
    const headers = { Authorization: 'Bearer ' + createSessionForUser('usr_admin_1'), 'Content-Type': 'application/json' };
    const post = (path: string, data: object) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(data) });
    const doc = db.prepare("SELECT id FROM documents WHERE subject_type IN ('SME','INDIVIDUAL') LIMIT 1").get()!;
    db.prepare("UPDATE documents SET status='PENDING', uploaded_by='usr_admin_1' WHERE id=?").run(doc.id);
    // Verification needs an intact original on file.
    const evidence = Buffer.from('maker-checker evidence');
    db.prepare('INSERT OR REPLACE INTO kyc_document_files (document_id, sha256, content) VALUES (?, ?, ?)')
      .run(doc.id, (await import('node:crypto')).createHash('sha256').update(evidence).digest('hex'), evidence);
    const review = () => post('/crm/kyc/documents/' + doc.id + '/verify', { approvalInbox: true, status: 'VERIFIED' });
    assert.equal((await review()).status, 403);
    db.prepare("UPDATE documents SET uploaded_by='usr_credit_1' WHERE id=?").run(doc.id);
    assert.equal((await review()).status, 200);
    assert.equal((await review()).status, 409);

    const { batch, lines } = preparePayrollBatch(db, {
      smeId: 'sme_1', facilityId: 'fac_pf_1', periodLabel: '2026-12', preparedBy: 'usr_sme1_prep',
      lines: [{ employeeId: 'emp_1', netSalaryCents: 6000000 }],
    }) as { batch: { id: string; batch_no: string }; lines: { payout_account: string; net_payout_cents: number; payout_channel: string; id: string }[] };
    const path = '/sme/payroll-batches/' + batch.id;
    assert.equal((await post(path + '/sme-approve', { smeId: 'sme_1' })).status, 403);
    approvePayrollBatchBySme(db, { smeId: 'sme_1', batchId: batch.id, approverUserId: 'usr_sme1_app' });
    assert.equal((await post(path + '/release', { exceptionRetry: true })).status, 409);
    assert.equal((await post(path + '/release', {})).status, 400);
    const line = lines[0];
    const imported = await fetch(base + '/finance/reconciliations/import', { method: 'POST', headers: { Authorization: 'Bearer ' + checkerToken(), 'Content-Type': 'application/json' }, body: JSON.stringify({
      statementRef: 'QA-PAYROLL-SETTLED', valueDate: todayNairobiISO(), direction: 'OUTBOUND',
      channel: line.payout_channel === 'MPESA' ? 'MPESA' : 'BANK_TRANSFER', amountKes: line.net_payout_cents / 100,
      counterparty: line.payout_account, notes: batch.batch_no,
    }) });
    assert.equal(imported.status, 201);
    assert.equal((await post(path + '/release', {})).status, 200);
    const matched = db.prepare("SELECT matched_entity_id FROM reconciliation_entries WHERE statement_ref='QA-PAYROLL-SETTLED' AND match_status='MATCHED'").get();
    assert.ok(matched);
    const instruction = db.prepare('SELECT source_id, provider_ref FROM payment_instructions WHERE id=?').get(matched.matched_entity_id);
    assert.equal(instruction?.source_id, line.id);
    assert.equal(instruction?.provider_ref, 'QA-PAYROLL-SETTLED');
    assert.equal((await post(path + '/release', {})).status, 400);
    assert.equal(getTrialBalance(db).isBalanced, true);
  } finally {
    server.close();
  }
});

test('Facility coverage counts active perfected security belonging to its facility and borrower', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  try {
    const facility = 'fac_di_1';
    const asset = db.prepare("SELECT * FROM assets_collateral WHERE id = 'ast_1'").get()!;
    const cols = Object.keys(asset);
    const insert = db.prepare('INSERT INTO assets_collateral (' + cols.join(',') + ') VALUES (' + cols.map(() => '?').join(',') + ')');
    for (const patch of [
      { id: 'qa_unlinked', facility_id: null },
      { id: 'qa_mismatched', sme_id: 'sme_1' },
      { id: 'qa_pending', pledgeable_legal_status: 'LEGAL_REVIEW_PENDING' },
      { id: 'qa_released', status: 'RELEASED' },
    ]) {
      const row = { ...asset, ...patch, identifier_or_serial: patch.id };
      insert.run(...cols.map(k => (row as typeof asset)[k]));
    }
    const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/credit/assets';
    const response = await fetch(url, { headers: { Authorization: 'Bearer ' + createSessionForUser('usr_admin_1') } });
    assert.equal(response.status, 200);
    const data = await response.json() as { summary: { netSecurityBufferCents: number }; facilityCoverage: Array<{ id: string; outstanding_principal_cents: number; linkedAssetIds: string[]; perfectedFsvCents: number; pendingFsvCents: number }> };
    const f = data.facilityCoverage.find(row => row.id === facility)!;
    assert.deepEqual(f.linkedAssetIds.sort(), ['ast_1', 'qa_pending']);
    assert.equal(f.perfectedFsvCents, asset.fsv_cents || Math.round(Number(asset.valuation_cents) * (100 - Number(asset.haircut_pct)) / 100));
    assert.equal(f.pendingFsvCents, f.perfectedFsvCents);
    assert.equal(data.summary.netSecurityBufferCents, data.facilityCoverage.reduce((sum, facility) => sum + facility.perfectedFsvCents - facility.outstanding_principal_cents, 0));
  } finally {
    server.close();
  }
});

test('Internal staff compensation and advance evidence remain traceable through payroll', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/operations/internal-hr';
  const token = createSessionForUser('usr_admin_1');
  const send = (path: string, body: object, method = 'POST') => fetch(base + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    const employee = { fullName: 'QA Compensation', email: 'qa-comp@example.invalid', nationalId: 'QA-STF-ID', department: 'QA', jobTitle: 'Analyst', payoutChannel: 'BANK', payoutAccount: 'QA-STF-ACCOUNT', grossSalaryKes: 80000.55, status: 'ON_LEAVE' };
    const created = await send('/staff', employee);
    assert.equal(created.status, 201);
    const { staffMember } = await created.json() as { staffMember: { id: string; status: string; gross_salary_cents: number } };
    assert.equal(staffMember.status, 'ON_LEAVE');
    assert.equal(staffMember.gross_salary_cents, 8000055);
    assert.equal((await send('/staff', { ...employee, email: employee.email.toUpperCase() })).status, 409);
    db.prepare("INSERT INTO staff_registrations(id,staff_id,sme_id,email,phone,created_at) VALUES('linked_staff',?,'sme_1','fixture@example.invalid','+254711445566',CURRENT_TIMESTAMP)").run(staffMember.id);
    const data = { staffId: staffMember.id, payoutChannel: 'BANK', amountKes: 1000, providerRef: 'REF-QA-STAFF-ADV' };
    assert.equal((await send('/advances', data)).status, 400);
    assert.equal((await send('/staff/' + staffMember.id, { status: 'ACTIVE' }, 'PATCH')).status, 200);
    assert.equal((await send('/advances', { ...data, amountKes: 0.001 })).status, 400);
    assert.equal((await send('/advances', data)).status, 409);
    const insert = db.prepare("INSERT INTO reconciliation_entries(id,statement_ref,channel,direction,value_date,counterparty,amount_cents,match_status,created_at) VALUES('qastf_evidence',?,'BANK_TRANSFER','OUTBOUND',?, ?,90000,'UNMATCHED',CURRENT_TIMESTAMP)");
    insert.run(data.providerRef, todayNairobiISO(), employee.payoutAccount);
    const recorded = await send('/advances', data);
    assert.equal(recorded.status, 201);
    const { advance } = await recorded.json() as { advance: { id: string; fee_cents: number } };
    assert.equal(advance.fee_cents, 10000);
    assert.equal((await send('/advances', data)).status, 409);
    const source = db.prepare("SELECT pi.source_id, pi.amount_cents, pi.provider_ref FROM reconciliation_entries r JOIN payment_instructions pi ON pi.id = r.matched_entity_id WHERE r.id = 'qastf_evidence' AND r.match_status = 'MATCHED'").get();
    assert.deepEqual({ ...source }, { source_id: advance.id, amount_cents: 90000, provider_ref: data.providerRef });
    assert.equal((await fetch(base + '/payroll-runs', { method: 'POST', headers: { Authorization: 'Bearer ' + checkerToken(db), 'Content-Type': 'application/json' },
      body: JSON.stringify({ periodLabel: todayNairobiISO().slice(0, 7) }) })).status, 201);
    const line = db.prepare("SELECT l.staff_id, l.gross_salary_cents, l.advance_deduction_cents FROM internal_salary_advances a JOIN internal_payroll_lines l ON l.run_id = a.payroll_run_id AND l.staff_id = a.staff_id WHERE a.id = ? AND a.status = 'DEDUCTED_IN_PAYROLL'").get(advance.id);
    assert.deepEqual({ ...line }, { staff_id: staffMember.id, gross_salary_cents: 8000055, advance_deduction_cents: 100000 });
  } finally {
    server.close();
  }
});


test('Accounting report and account ledger share an inclusive posting cutoff and contra-asset source', async () => {
  const db = setupFreshDb();
  db.prepare("INSERT INTO ledger_accounts (code, name, account_type, normal_balance) VALUES ('QA_CONTRA','QA loss allowance','ASSET','CREDIT')").run();
  const cutoff = '2026-12-01';
  const prior = getFinancialStatements(db, cutoff);
  const postAllowance = (date: string, source: string, debit: string, credit: string, amount: number) =>
    postJournal(db, { postingDate: date, sourceModule: 'MANUAL', sourceEventId: source, postedBy: 'usr_admin_1',
      description: 'QA allowance adjustment', lines: [{accountCode: debit, debitCents: amount}, {accountCode: credit, creditCents: amount}] });
  const first = postAllowance(cutoff, 'QA-ALLOW-1', '5020', 'QA_CONTRA', 12345);
  postAllowance('2026-12-02', 'QA-ALLOW-2', 'QA_CONTRA', '5020', 2345);
  const statements = getFinancialStatements(db, cutoff);
  assert.equal(statements.balanceSheet.totalAssetsCents, prior.balanceSheet.totalAssetsCents - 12345);
  assert.equal(statements.incomeStatement.netIncomeCents, prior.incomeStatement.netIncomeCents - 12345);
  assert.equal(statements.balanceSheet.totalLiabilitiesAndEquityCents, statements.balanceSheet.totalAssetsCents);
  const server = http.createServer(createApp());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const endpoint = `http://127.0.0.1:${address.port}/api/finance/accounting/accounts/QA_CONTRA/ledger`;
    const headers = { Authorization: `Bearer ${createSessionForUser('usr_admin_1')}` };
    const result = await fetch(endpoint + '?asOf=' + cutoff, { headers });
    assert.equal(result.status, 200);
    const ledger = await result.json() as { closingBalanceCents: number; entries: { journal_id: string; source_event_id: string }[] };
    assert.equal(ledger.closingBalanceCents, 12345);
    assert.deepEqual(ledger.entries.map((entry) => [entry.journal_id, entry.source_event_id]), [[first, 'QA-ALLOW-1']]);
    assert.equal((await fetch(endpoint + '?asOf=2026-02-31', { headers })).status, 400);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});


test('Portfolio reports trace funded principal, paid payroll deductions and facility risk under the selected cutoff', async () => {
  const db = setupFreshDb();
  const reference = db.prepare("SELECT * FROM salary_advances LIMIT 1").get()!;
  const pending = { ...reference, id: 'qa_unfunded_report', advance_no: 'QA-UNFUNDED-REPORT', status: 'APPROVED' };
  const keys = Object.keys(pending);
  db.prepare(`INSERT INTO salary_advances (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
    .run(...Object.values(pending));
  const period = '2026-12-01';
  const putLine = db.prepare(`INSERT INTO payroll_lines (id, batch_id, employee_id, employee_name, national_id, payout_channel, payout_account,
    net_salary_cents, sa_deduction_cents, net_payout_cents, payout_status, paid_at)
    VALUES (?, 'pb_seed_1', 'emp_1', 'Seed Employee', 'QA', 'BANK','QA-BANK', 10000, 1234, 8766, ?, ?)`);
  putLine.run('qa_report_paid', 'PAID', period);
  putLine.run('qa_report_pending', 'PENDING', null);
  putLine.run('qa_report_future', 'PAID', '2026-12-02');
  const server = http.createServer(createApp());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const headers = { Authorization: `Bearer ${createSessionForUser('usr_admin_1')}` };
    const hub = async (date: string, product: string) => {
      const response = await fetch(`http://127.0.0.1:${addr.port}/api/operations/reports-hub?asOf=${date}&productFamily=${product}`, { headers });
      assert.equal(response.status, 200);
      return await response.json() as { portfolio: { facilityBook: { id: string; product_family: string; outstanding_principal_cents: number }[]; summary: { outstandingPrincipalCents: number } };
        riskPayroll: { employerLedger: { sme_id: string; sa_netted_cents: number }[]; parBuckets: { exposureCents: number }[]; maturitySchedule: unknown[] } };
    };
    const current = await hub(period, 'ALL');
    const earlier = await hub('2026-11-30', 'ALL');
    const netted = (rows: typeof current) => rows.riskPayroll.employerLedger.find(row => row.sme_id === 'sme_1')!.sa_netted_cents;
    assert.equal(netted(current) - netted(earlier), 1234);
    assert.equal(current.portfolio.facilityBook.some(row => row.id === pending.id), false);
    assert.equal(current.portfolio.summary.outstandingPrincipalCents, current.portfolio.facilityBook.reduce((n, r) => n + r.outstanding_principal_cents, 0));
    const advances = await hub(period, 'SALARY_ADVANCE');
    assert.ok(advances.portfolio.facilityBook.every(row => row.product_family === 'SALARY_ADVANCE'));
    assert.ok(advances.riskPayroll.parBuckets.every(row => row.exposureCents === 0));
    assert.equal(advances.riskPayroll.maturitySchedule.length, 0);
    assert.equal((await hub('2000-01-01','ALL')).portfolio.facilityBook.length, 0);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('The audit viewer can open archived training receipts and reads the current historical status', async () => {
  const db = setupFreshDb();
  const id = 'ownership-training-v1:cmp_training_test';
  db.prepare(`INSERT INTO ownership_review(record_table,record_id,disposition,source_ref,reviewed_by)
    VALUES ('campaigns','cmp_training_test','OPEN','Missing creation record','SYSTEM:test')`).run();
  const evidence = { creation:'aud_training', owner:'usr_admin_1' };
  const payload = { trace:{ historical:'cmp_training_test',workflow:'Campaign creation',evidence },reportSha256:'test-digest' };
  db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,after_json,created_at)
    VALUES (?,'ownership-training-v1','SYSTEM:training','SYSTEM','ADMIN','TRAINING_WORKFLOW_VERIFIED','TRAINING_WORKFLOW',?,?,'2000-01-01')`)
    .run(id,id,JSON.stringify(payload));
  const server = http.createServer(createApp({skipSeed:true}));
  await new Promise<void>(ok => server.listen(0,'127.0.0.1',ok));
  try {
    const url = 'http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/operations/settings/training-traces';
    const get = (user:string) => fetch(url,{headers:{Authorization:'Bearer '+createSessionForUser(user)}});
    assert.equal((await get('usr_emp_1')).status,403);
    const response = await get('usr_admin_1');
    assert.equal(response.status,200);
    assert.deepEqual((await response.json()).traces,[{id,historical:'cmp_training_test',disposition:'OPEN',
      workflow:'Campaign creation',evidence,reportSha256:'test-digest'}]);
    assert.equal(db.prepare('SELECT disposition FROM ownership_review WHERE record_id=?').get('cmp_training_test')?.disposition,'OPEN');
  } finally { await new Promise<void>(ok => server.close(() => ok())); }
});

test('Retired USSD grants cannot bypass live verification, even with old test flags',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-17T10:00:00Z')});
  const db=setupFreshDb();
  const old={...process.env};
  const {stageEmployer}=await import('../src/domain/staffRegistration.js');
  const server=createApp({skipSeed:true}).listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const port=(server.address() as {port:number}).port;
  try{
    const hire={name:'Test User',nationalId:'80305711',phone:'0700000012',department:'Testing',title:'Tester',email:'test@example.invalid',grossCents:3500000};
    const {registrations}=stageEmployer(db,'Example Test','Example',[hire,{...hire,phone:'0700000013',nationalId:'80305712',email:'other@example.invalid'}]);
    Object.assign(process.env,{NODE_ENV:'production',TILIL_USSD_REVIEW_ONLY:'true',TILIL_USSD_INPUT:'cumulative'});
    const phone='+254700000012',id=hire.nationalId;
    const counts=()=>['support_cases','salary_advances','internal_salary_advances','payment_instructions','journals','mpesa_b2c_transactions','employee_roster_periods','users'].map(table=>db.prepare('SELECT count(*) n FROM '+table).get()!.n);
    const before=counts();
    // A restored backup may contain unexpired simulation access.
    const {createHash}=await import('node:crypto');
    const fingerprint=createHash('sha256').update(JSON.stringify([registrations[0].id,phone,id])).digest('hex');
    db.prepare("INSERT INTO ussd_test_access(id,registration_id,period,identity_hash,enabled_at) VALUES('legacy',?,'2026-12',?,'2026-12-16T09:00:00+03:00')").run(registrations[0].id,fingerprint);
    process.env.TILIL_USSD_CHECK_ONLY='true';
    const dial=async(SESSIONID:string,INPUT:string)=>{
      const q=new URLSearchParams({SESSIONID,INPUT,MSISDN:phone,USSDCODE:'*658#',NETWORK:'saf'});
      const r=await new Promise<import('node:http').IncomingMessage>((resolve,reject)=>{
        http.get({hostname:'127.0.0.1',port,path:'/api/ussd/tilil?'+q,headers:{host:'app.mkash.co.ke','X-Real-IP':'185.240.51.122'}},resolve).on('error',reject);
      });
      let text='';for await(const chunk of r)text+=chunk;
      assert.equal(r.statusCode,200);
      return text;
    };
    assert.match(await dial('former','3'),/^CON Welcome to MKASH/);
    assert.match(await dial('former','3*'+id),/^END Unable to verify/);
    assert.match(await dial('former','3*'+id+'*1'),/^END Session expired/);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM ussd_test_confirmations').get()?.n,0);
    assert.deepEqual(counts(),before);
  }finally{
    for(const key of ['NODE_ENV','TILIL_USSD_CHECK_ONLY','TILIL_USSD_INPUT','TILIL_USSD_REVIEW_ONLY']){if(old[key])process.env[key]=old[key];else delete process.env[key];}
    await new Promise<void>(ok=>server.close(()=>ok()));
  }
});

test('Financing links bind USSD identity, consent and KYB review, STK posts only after the matching callback',async()=>{
  const old={...process.env},original=globalThis.fetch;
  const db=setupFreshDb();
  const {request}=await import('node:http');
  const {createHash}=await import('node:crypto');
  const {deliverApprovals}=await import('../src/domain/emailLinks.js');
  const server=createApp({skipSeed:true}).listen(0,'127.0.0.1');
  await new Promise<void>(ok=>server.once('listening',ok));
  const port=(server.address() as {port:number}).port;
  const secret='test-only-secret-for-fixtures-only-001';
  const receipts:any[]=[],prompts:any[]=[];
  const api=async(host:string,path:string,body?:object,bearer?:string,method=body?'POST':'GET')=>{
    const r=await new Promise<import('node:http').IncomingMessage>((ok,fail)=>{
      const q=request({hostname:'127.0.0.1',port,path:'/api/'+path,method,headers:{host:host+'.mkash.co.ke',
        'X-Real-IP':'185.240.51.122','Content-Type':'application/json',Authorization:'Bearer '+(bearer||'')}},ok);
      q.on('error',fail);q.end(JSON.stringify(body));
    });
    let text='';for await(const part of r)text+=part;
    return {status:r.statusCode,text};
  };
  async function dial(sid:string,steps:string[],employer=false){
    const id=employer?'24551109':'29884512',phone=employer?'0722889900':'0712345678';
    let value='',screen='';
    for(const input of ['3',id,...steps]){
      value+=value?'*'+input:input;
      const response=await api('app','ussd/tilil?'+new URLSearchParams({SESSIONID:'fin'+sid,USSDCODE:'*658#',INPUT:value,NETWORK:'saf',MSISDN:phone}));
      assert.equal(response.status,200,response.text);
      screen=response.text;
    }
    return screen;
  }
  try{
    Object.assign(process.env,{TILIL_USSD_INPUT:'cumulative',TILIL_USSD_REVIEW_ONLY:'true',MKASH_EMAIL_OTP_ENABLED:'true',
      RESEND_API_KEY:'re_local_test_only_0000000000000',DARAJA_ENV:'sandbox',MKASH_POLICY_VERSION:''});
    globalThis.fetch=async(url,init)=>{
      if(url==='https://api.resend.com/emails'){receipts.push(JSON.parse(String(init?.body)));return Response.json({id:'mail-'+receipts.length});}
      if(String(url).startsWith('https://api.safaricom.co.ke/oauth/'))return Response.json({access_token:'mock'});
      assert.equal(url,'https://api.safaricom.co.ke/mpesa/stkpush/v1/processrequest');
      prompts.push(JSON.parse(String(init?.body)));
      return Response.json({ResponseCode:'0',MerchantRequestID:'merchant-1',CheckoutRequestID:'checkout-1'});
    };
    db.exec("UPDATE directors_signatories SET phone='+254722889900' WHERE id='dir_1'");
    const inbox='approver@savannafiber.co.ke';
    assert.match(await dial('pending',['3',inbox],true),/activation email has been sent.*Payroll portal/);
    const token=receipts[0].text.match(/payroll\.mkash\.co\.ke\/financing#(\w{64})/)[1];
    assert.match(receipts[0].text,/pending publication/);
    Object.assign(process.env,{MKASH_TERMS_URL:'https://example.org/terms',MKASH_DATA_POLICY_URL:'https://example.org/data',MKASH_POLICY_VERSION:'v1'});
    assert.match(await dial('wrong',['3','wrong@example.org'],true),/activation email has been sent/);
    assert.match(receipts.pop().text,/payroll\.mkash\.co\.ke\/register-financing#/);
    assert.equal(receipts.length,1);
    const accept={terms:true,policy:true,token,version:'v1'};
    const approver=createSessionForUser('usr_sme1_app'),admin=createSessionForUser('usr_admin_1'),client=createSessionForUser('usr_client_1');
    const visit=(b:object,user=approver,host='payroll')=>api(host,'email-links/accept',b,user);
    assert.equal((await visit({...accept,policy:false})).status,400);
    assert.equal((await visit(accept,client,'sme')).status,410);
    assert.match((await visit(accept)).text,/sme:kyb/);
    assert.equal((await visit(accept)).status,410);
    const approve=()=>api('app','crm/smes/sme_1',{kybStatus:'VERIFIED'},admin,'PATCH');
    assert.equal((await approve()).status,409);
    await deliverApprovals(db);assert.equal(receipts.length,1);
    for(const kind of ['CR12_OWNERSHIP','BUSINESS_CERTIFICATE','OWNER_ID']){
      const content=Buffer.from('mock original '+kind);
      db.prepare(`INSERT INTO documents(id,subject_type,subject_id,doc_type,title,file_name,status,expiry_date,version,uploaded_by,created_at)
        VALUES(?,'SME','sme_1',?,'Test','test.pdf','VERIFIED','2099-12-31',2,'usr_sme1_app',CURRENT_TIMESTAMP)`).run(kind,kind);
      db.prepare('INSERT INTO kyc_document_files VALUES(?,?,?)').run(kind,createHash('sha256').update(content).digest('hex'),content);
    }
    const approved=await approve();assert.equal(approved.status,200,approved.text);
    await deliverApprovals(db);await deliverApprovals(db);
    assert.equal(receipts.length,2);assert.match(receipts[1].text,/physical due diligence/);
    assert.deepEqual(receipts[1].to,[inbox]);
    assert.match(await dial('apply',['2','1','client@ritchcapital.co.ke']),/activation email has been sent.*SME portal/);
    const wc=receipts[2].text.match(/sme\.mkash\.co\.ke\/financing#(\w{64})/)[1];
    assert.match((await visit({...accept,token:wc},client,'sme')).text,/client:apply/);
    assert.equal(db.prepare('SELECT count(*) n FROM email_link_consents').get()?.n,2);
    const items=await dial('list',['2','2']);
    assert.match(items,/RC-IND-2026-004/);assert.doesNotMatch(items,/RC-WC/);
    const repay=['2','2','1','300'];
    assert.match(await dial('excess',['2','2','1','800000']),/Invalid amount/);
    assert.match(await dial('cancel',[...repay,'2']),/cancelled/);
    assert.match(await dial('sandbox',[...repay,'1']),/unavailable/);
    assert.equal(prompts.length,0);
    Object.assign(process.env,{DARAJA_ENV:'production',DARAJA_SHORTCODE:'4201785',DARAJA_CONSUMER_KEY:'mock',DARAJA_CONSUMER_SECRET:'mock',
      DARAJA_CALLBACK_URL:'https://app.mkash.co.ke/api/mpesa/stk/callback',DARAJA_PASSKEY:'mock',DARAJA_WEBHOOK_SECRET:secret});
    const balance=()=>Number(db.prepare("SELECT outstanding_principal_cents v FROM facilities WHERE id='fac_ind_1'").get()?.v);
    const before=balance();
    assert.match(await dial('push',[...repay,'1']),/Check your M-PESA prompt/);
    assert.match(await dial('again',[...repay,'1']),/No new prompt/);
    assert.equal(prompts.length,1);assert.equal(prompts[0].Amount,300);assert.equal(prompts[0].PhoneNumber,'254712345678');
    assert.equal(balance(),before);
    const callback=(value:string)=>api('app','mpesa/stk/callback?token='+secret,{Body:{stkCallback:{
      MerchantRequestID:'merchant-1',CheckoutRequestID:'checkout-1',ResultCode:0,CallbackMetadata:{Item:[
        {Name:'PhoneNumber',Value:value},{Name:'Amount',Value:300},{Name:'MpesaReceiptNumber',Value:'FINTEST001'}]}}}});
    assert.equal((await callback('254700000000')).status,400);assert.equal(balance(),before);
    const result=await callback('254712345678');assert.equal(result.status,200,result.text);
    assert.equal((await callback('254712345678')).status,200);
    assert.equal(balance(),before-30000);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM payment_receipts WHERE external_ref='FINTEST001'").get()?.n,1);
    assert.equal(db.prepare("SELECT SUM(debit_cents) n FROM journal_lines WHERE subledger_ref='FINTEST001'").get()?.n,30000);
  }finally{
    globalThis.fetch=original;server.close();
    for(const k of Object.keys(process.env))if(!(k in old))delete process.env[k];
    Object.assign(process.env,old);
  }
});

test('Monthly roll call emails only eligible primary contacts on the 12th, once', async t=>{
  const db=setupFreshDb();
  const {sendRosterReminders}=await import('../src/domain/rosterReminder.js');
  const {withProvenanceActor}=await import('../src/db/provenance.js');
  const sent:string[]=[];
  t.mock.method(globalThis,'fetch',async (_url:string,opts:RequestInit)=>{
    sent.push(...JSON.parse(String(opts.body)).to);
    return Response.json({id:'stub-receipt'});
  });
  const env={...process.env};
  try{
    Object.assign(process.env,{MKASH_EMAIL_OTP_ENABLED:'true',RESEND_API_KEY:'re_isolated_fake_only'});
    withProvenanceActor('usr_admin_1',()=>db.exec(`INSERT INTO smes(id,legal_name,trading_name,registration_number,kra_pin,sector,county,address,
      primary_contact_name,primary_contact_phone,primary_contact_email,next_payroll_date,kyb_status,verified_by,created_at)
      VALUES('sme_abcdef981','Example','Example','ABC-98765','TEST','Example','Nairobi','Street','Test','0700000000','owner@example.invalid','2026-12-30','PENDING','usr_admin_1',CURRENT_TIMESTAMP)`));
    const run=()=>sendRosterReminders(db,new Date('2026-12-12T05:00:00Z'));
    await run();
    db.exec("UPDATE smes SET kyb_status='VERIFIED' WHERE id='sme_abcdef981'");
    await sendRosterReminders(db,new Date('2026-12-12T04:59:59Z'));
    assert.deepEqual(sent,[]);
    await Promise.all([run(),run()]);await run();
    assert.deepEqual(sent,['owner@example.invalid']);
  }finally{
    for(const key of ['MKASH_EMAIL_OTP_ENABLED','RESEND_API_KEY']){if(env[key])process.env[key]=env[key];else delete process.env[key];}
  }
});

test('December late payroll requires distinct ordered signers, a reason and one original roster, and enforces the same rules on inbox and direct approvals', async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-18T08:00:00Z')});
  const db=setupFreshDb(),old={...process.env};
  const {withProvenanceActor}=await import('../src/db/provenance.js');
  const {registeredCaller}=await import('../src/domain/ussdServices.js');
  const {checkSalaryAdvanceEligibility}=await import('../src/domain/salaryAdvance.js');
  withProvenanceActor('usr_admin_1',()=>db.exec(`
    INSERT INTO smes(id,legal_name,trading_name,registration_number,kra_pin,sector,county,address,
      primary_contact_name,primary_contact_phone,primary_contact_email,next_payroll_date,kyb_status,verified_by,created_at)
      VALUES('sme_cafed012','Example','Example','','','Example','','Street','Test','0700000000','owner@example.invalid','2026-12-28','VERIFIED','usr_admin_1',CURRENT_TIMESTAMP);
    INSERT INTO rate_overrides(id,entity_type,entity_id,entity_name,rule_key,override_value,updated_by,updated_at) VALUES('local_fee','SME','sme_cafed012','Example','SA_PROCESSING_FEE_PCT','10','test',CURRENT_TIMESTAMP);
    UPDATE users SET sme_id='sme_cafed012' WHERE id='usr_sme2_owner';
    UPDATE users SET department='Finance' WHERE id='usr_admin_1';
    INSERT INTO users(id,email,full_name,password_hash,portal,role,role_id,department,status,created_at)
      SELECT 'usr_checker','checker@example.invalid','Second Reviewer',password_hash,'ADMIN',role,role_id,'Accounting','ACTIVE',CURRENT_TIMESTAMP
      FROM users WHERE id='usr_admin_1';
    UPDATE documents SET status='PENDING' WHERE id='doc_1';
  `));
  { // Verification now needs the original file on record.
    const original = Buffer.from('%PDF-1.4 KYC original');
    db.prepare('INSERT OR REPLACE INTO kyc_document_files (document_id, sha256, content) VALUES (?, ?, ?)')
      .run('doc_1', (await import('node:crypto')).createHash('sha256').update(original).digest('hex'), original);
  }
  const server=createApp({skipSeed:true}).listen(0,'127.0.0.1');
  await new Promise<void>(ok=>server.once('listening',ok));
  const root='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/';
  const admin=createSessionForUser('usr_admin_1'),hr=createSessionForUser('usr_sme2_owner'),checker=createSessionForUser('usr_checker');
  const api=async(token:string,path:string,body?:object,method=body?'POST':'GET')=>{
    const r=await fetch(root+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
    return {status:r.status,body:await r.json() as any};
  };
  try{
    const path='crm/smes/sme_cafed012';
    assert.equal((await api(admin,path,{registrationNumber:'PVT-000001',kraPin:'bad'},'PATCH')).status,400);
    const filled=await api(admin,path,{registrationNumber:'PVT-000001',kraPin:'P000000001X',county:'Nairobi'},'PATCH');
    assert.equal(filled.status,200,filled.body.error);
    assert.equal(filled.body.sme.registration_number,'PVT-000001');
    assert.equal((await api(admin,path,{registrationNumber:'XX000011'},'PATCH')).status,409);
    assert.equal((await api(hr,'approval-rules')).status,403);
    const set=(steps:string[],token=admin)=>api(token,'approval-rules',{rules:['MONTHLY','LATE','QUEUE'].map(scope=>({scope,id:'default',steps}))},'PUT');
    assert.equal((await set(['user:usr_checker','user:usr_checker'])).status,409);
    assert.equal((await set(['user:usr_checker','dept:Finance'])).status,200);
    assert.equal((await set(['any'])).status,409);
    const sign=(token:string,inbox:boolean)=>api(token,'crm/kyc/documents/doc_1/verify',{approvalInbox:inbox,status:'VERIFIED'});
    assert.equal((await sign(admin,false)).status,403);
    const partial=await sign(checker,true);
    assert.equal(partial.status,202,partial.body.error);
    assert.equal(db.prepare("SELECT status FROM documents WHERE id='doc_1'").get()?.status,'PENDING');
    assert.equal((await sign(checker,false)).status,403);
    const final=await sign(admin,true);
    assert.equal(final.status,200,final.body.error);
    assert.equal(db.prepare("SELECT status FROM documents WHERE id='doc_1'").get()?.status,'VERIFIED');
    const payroll='sme/roster/monthly';
    const rows=['Joseph','James'].map((name,i)=>({name:name+' Fixture',idNo:'8123456'+i,phone:'070000002'+i,salary:'30000',status:'ACTIVE',email:''}));
    for(const [i,row] of rows.entries()){
      const phone='+254'+row.phone.slice(1),email='example'+i+'@example.invalid';
      db.prepare(`INSERT INTO internal_staff(id,staff_no,full_name,email,phone,national_id,department,job_title,gross_salary_cents,statutory_deductions_cents,net_salary_cents,status)
        VALUES(?,?,?,?,?,?,'Test','Fixture',3500000,500000,3000000,'ONBOARDING')`).run('internal'+i,'fixture'+i,row.name,email,phone,row.idNo);
      db.prepare(`INSERT INTO staff_registrations(id,staff_id,sme_id,email,phone,password_hash,verified_at,created_at)
        VALUES(?,?,'sme_cafed012',?,?,'TRANSFERRED',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`).run('reg'+i,'internal'+i,email,phone);
      db.prepare(`INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,sme_id,employee_id,status,created_at)
        VALUES(?,?,?,?,'fixture','EMPLOYEE','EMPLOYEE_BENEFICIARY','sme_cafed012',?,'ACTIVE',CURRENT_TIMESTAMP)`).run('staff'+i,email,phone,row.name,'internal'+i);
      db.prepare('INSERT INTO staff_portal_access(registration_id,user_id,activated_at) VALUES(?,?,CURRENT_TIMESTAMP)').run('reg'+i,'staff'+i);
    }
    const send=(token:string,action:string,revision:number,note='December onboarding completed late',late=true)=>
      api(token,payroll,{period:'2026-12',revision,action,rows,smeId:'sme_cafed012',note,late});
    const {pendingPayrollMessage}=await import('../src/domain/ussdServices.js');
    const source=db.prepare("SELECT id FROM audit_events LIMIT 1").get()!.id;
    db.prepare("INSERT INTO monthly_roster_prefills VALUES('imp','sme_cafed012','2026-12',?,CURRENT_TIMESTAMP,?)").run(JSON.stringify(rows),source);
    assert.match(pendingPayrollMessage(db,'sme_cafed012'),/HR submission/);
    assert.equal((await api(hr,payroll)).body.prefilled,false);
    const prefilled=(await api(hr,payroll+'?late=1')).body;
    assert.equal(prefilled.prefilled,true);
    assert.equal(prefilled.revision,0);
    assert.deepEqual(prefilled.rows.map((r:any)=>r.idNo),rows.map(row=>row.idNo));
    assert.equal((await api(hr,payroll)).body.period,'2027-01');
    assert.equal((await api(hr,payroll+'?late=1')).body.period,'2026-12');
    assert.equal((await send(hr,'SUBMITTED',0,'')).status,409);
    assert.equal((await send(hr,'SUBMITTED',0,'December roster',false)).status,409);
    assert.equal((await send(hr,'SUBMITTED',0)).status,200);
    assert.equal((await send(hr,'APPROVED',1)).status,403);
    assert.equal((await api(hr,payroll+'?late=1')).body.prefilled,false);
    assert.match(pendingPayrollMessage(db,'sme_cafed012'),/Waiting for MKASH/);
    db.prepare("INSERT INTO payroll_operator_links VALUES('usr_sme2_owner','usr_checker',?)").run(source);
    assert.equal((await send(checker,'APPROVED',1)).status,409);
    assert.equal((await api(checker,payroll+'?late=1&smeId=sme_cafed012')).body.canReview,false);
    db.exec("DELETE FROM payroll_operator_links WHERE payroll_user_id='usr_sme2_owner'");
    assert.equal((await send(admin,'APPROVED',1)).status,409);
    assert.equal((await send(checker,'APPROVED',1,'')).status,409);
    assert.equal((await send(checker,'APPROVED',1)).body.state,'PARTIAL');
    assert.equal((await send(checker,'APPROVED',1)).status,409);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM net_salary_snapshots WHERE sme_id='sme_cafed012'").get()?.n,0);
    const legacyApproval=()=>api(admin,payroll,{period:'2026-12',revision:1,action:'APPROVED',smeId:'sme_cafed012',note:'December onboarding completed late',late:true,handsetPayout:true});
    assert.match((await legacyApproval()).body.error,/Reload payroll/);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM ussd_salary_permits").get()?.n,0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM net_salary_snapshots WHERE sme_id='sme_cafed012'").get()?.n,0);
    // Random IDs can be all digits. Those employees are real, not demo records like emp_1.
    let digits=0;
    const ids=t.mock.method((await import('node:crypto')).default,'randomUUID',()=>(10000000+ ++digits)+'-1111-4111-8111-111111111111' as any);
    const accepted=await send(admin,'APPROVED',1);
    ids.mock.restore();
    assert.equal(accepted.status,200,accepted.body.error);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM sme_employees WHERE sme_id='sme_cafed012' AND id NOT GLOB 'emp_*[^0-9]*'").get()?.n,2);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM ussd_salary_permits").get()?.n,0);
    assert.equal((await send(hr,'SUBMITTED',2)).status,409);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM late_payroll_approvals').get()?.n,1);
    Object.assign(process.env,{NODE_ENV:'production',TILIL_USSD_INPUT:'cumulative',TILIL_USSD_REVIEW_ONLY:'true'});
    db.exec("UPDATE config_register SET value='LIVE' WHERE key='SA_SIMULATED_DAY_OF_MONTH'");
    const counts=()=>['mpesa_b2c_transactions','payment_instructions','salary_advances','journals'].map(table=>db.prepare('SELECT COUNT(*) n FROM '+table).get()?.n);
    const before=counts();
    for(const [i,row] of rows.entries()){
      const actor=registeredCaller(db,'+254'+row.phone.slice(1),row.idNo)!;
      assert.ok(actor?.user.startsWith('ROSTER:'));
      const staffToken=createSessionForUser('staff'+i);
      const staffPortal=await api(staffToken,'employee/me');
      assert.equal(staffPortal.status,200,staffPortal.body.error);
      assert.equal(staffPortal.body.employeeProfile.id,actor.owner);
      assert.equal(staffPortal.body.eligibility.snapshotId,actor.source);
      assert.equal(db.prepare('SELECT employee_id FROM users WHERE id=?').get('staff'+i)?.employee_id,'internal'+i);
      const elig=checkSalaryAdvanceEligibility(db,actor.owner);
      assert.equal(elig.eligible,true,elig.reasons.join(' '));
      const dial=async(INPUT:string)=>{
        const q=new URLSearchParams({SESSIONID:'december'+i,INPUT:'3'+INPUT,MSISDN:row.phone,USSDCODE:'*658#',NETWORK:'saf'});
        const r=await new Promise<import('node:http').IncomingMessage>((resolve,reject)=>{
          http.get({hostname:'127.0.0.1',port:(server.address() as {port:number}).port,path:'/api/ussd/tilil?'+q,
            headers:{host:'app.mkash.co.ke','X-Real-IP':'185.240.51.122'}},resolve).on('error',reject);
        });
        let text='';for await(const chunk of r)text+=chunk;return text;
      };
      const id='*'+row.idNo;
      await dial('');assert.match(await dial(id),/Welcome/);await dial(id+'*1');await dial(id+'*1*1');
      assert.match(await dial(id+'*1*1*7000'),/6,300/);
      assert.match(await dial(id+'*1*1*7000*1'),/Submitted for review/);
      const event=db.prepare("SELECT after_json FROM audit_events WHERE actor_user_id=? AND action='SUPPORT_CASE_CREATED'").get(actor.user)!;
      assert.equal(JSON.parse(String(event.after_json)).terms.snapshotId,actor.source);
    }
    assert.deepEqual(counts(),before);
    t.mock.timers.setTime(Date.parse('2026-12-20T21:00:00Z'));
    const laterHr=createSessionForUser('usr_sme2_owner'),laterAdmin=createSessionForUser('usr_admin_1');
    assert.equal((await send(laterHr,'SUBMITTED',2)).status,409);
    assert.equal((await api(laterHr,payroll+'?late=1')).body.late,false);
    const cfg=(await api(laterAdmin,'approval-rules')).body;
    const single=await api(laterAdmin,'approval-rules',{rules:['MONTHLY','LATE','QUEUE'].map(scope=>({scope,id:cfg.rules[scope].id,steps:['user:usr_admin_1']}))},'PUT');
    assert.equal(single.status,200,single.body.error);
  }finally{
    for(const k of ['NODE_ENV','TILIL_USSD_INPUT','TILIL_USSD_REVIEW_ONLY']){if(old[k])process.env[k]=old[k];else delete process.env[k];}
    server.close();
  }
});

test('Monthly roll call requires independent approval and supports roster-only USSD review', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-12T09:00:00Z')});
  const db=setupFreshDb();
  const old={...process.env};
  const server=http.createServer(createApp({skipSeed:true}));
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=(server.address() as {port:number}).port;
  const base='http://127.0.0.1:'+port+'/api/sme/roster';
  // Use an attributed employer and a fresh registration so production source checks run too.
  const {withProvenanceActor}=await import('../src/db/provenance.js');
  withProvenanceActor('usr_admin_1',()=>db.exec(`
    INSERT INTO smes(id,legal_name,trading_name,registration_number,kra_pin,sector,county,address,
      primary_contact_name,primary_contact_phone,primary_contact_email,next_payroll_date,kyb_status,verified_by,created_at)
      VALUES('sme_cafed012','Example','Example','ABC-98765','TEST','Example','Nairobi','Street','Test','0700000000','owner@example.invalid','2026-12-30','PENDING','usr_admin_1',CURRENT_TIMESTAMP);
    INSERT INTO rate_overrides(id,entity_type,entity_id,entity_name,rule_key,override_value,updated_by,updated_at) VALUES('local_fee','SME','sme_cafed012','Example','SA_PROCESSING_FEE_PCT','10','test',CURRENT_TIMESTAMP);
    UPDATE users SET sme_id='sme_cafed012' WHERE id='usr_sme2_owner';
    INSERT INTO sme_employees SELECT 'emp_ext_'||id,'sme_cafed012',employee_code,full_name,national_id,phone,payout_channel,payout_account,
      bank_name,net_salary_cents,pre_approved_salary_advance,status,effective_period,updated_at FROM sme_employees WHERE sme_id='sme_2';
  `));
  const hr=createSessionForUser('usr_sme2_owner'),admin=createSessionForUser('usr_admin_1');
  const call=(token:string,body?:object,path='/monthly')=>fetch(base+path,{
    method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
  const ok=async (r:Response)=>{const data=await r.json();assert.equal(r.status,200,data.error);return data;};
  try{
    const first=await ok(await call(hr));
    assert.equal(first.period,'2026-12');
    const send=(token:string,action:string,revision:number,rows=first.rows,note='')=>call(token,{period:first.period,revision,action,rows,smeId:'sme_cafed012',note});
    assert.equal((await call(hr,undefined,'/monthly?smeId=sme_1')).status,403);
    assert.equal((await call(hr,{},'/confirm-period')).status,409);
    assert.equal((await send(hr,'SUBMITTED',0)).status,409);
    const rows=first.rows;
    rows[0].status='ACTIVE';rows[0].salary='44444.40';rows[1].status='LEFT';
    rows.push({id:'',name:'Test Employee',idNo:'81123456',phone:'0700000009',salary:'33000',email:'',status:'ACTIVE'});
    await ok(await send(hr,'DRAFT',0));
    assert.equal((await send(hr,'SUBMITTED',0)).status,409);
    await ok(await send(hr,'SUBMITTED',1));
    assert.equal((await send(hr,'APPROVED',2)).status,403);
    assert.equal((await send(admin,'RETURNED',2)).status,409);
    db.prepare("INSERT INTO employee_payroll_destinations VALUES('payroll_revision_2','sme_cafed012',?,'AIRTEL','+254730000123',NULL,'usr_sme2_owner',CURRENT_TIMESTAMP)").run(rows[0].id);
    const stale=await send(admin,'APPROVED',2);
    assert.equal(stale.status,409);
    assert.match((await stale.json()).error,/payment details changed/i);
    await ok(await send(admin,'RETURNED',2,[],'Confirm salary'));
    const refreshed=(await ok(await call(hr))).rows;
    assert.equal(refreshed[0].revision,'payroll_revision_2');
    assert.equal(refreshed[0].channel,'AIRTEL');
    await ok(await send(hr,'SUBMITTED',3,refreshed));
    assert.equal(db.prepare("SELECT 1 FROM sme_employees WHERE national_id='81123456'").get(),undefined);
    assert.equal((await send(admin,'APPROVED',4,[])).status,409);
    db.exec("UPDATE smes SET salary_advance_enabled=1,kyb_status='VERIFIED' WHERE id='sme_cafed012'");
    await ok(await send(admin,'APPROVED',4,[]));
    const emp=db.prepare("SELECT id FROM sme_employees WHERE national_id='81123456'").get()!;
    assert.ok(emp);
    assert.equal(db.prepare('SELECT 1 FROM users WHERE employee_id=?').get(emp.id),undefined);
    assert.equal(db.prepare('SELECT status FROM sme_employees WHERE id=?').get(rows[1].id)?.status,'LEFT');
    assert.equal(db.prepare('SELECT net_salary_cents FROM sme_employees WHERE id=?').get(rows[0].id)?.net_salary_cents,4444440);
    const {registeredCaller}=await import('../src/domain/ussdServices.js');
    const lookup=()=>registeredCaller(db,'+254700000009','81123456');
    assert.equal(lookup()?.owner,emp.id);
    assert.equal(registeredCaller(db,'+254700000008','81123456'),undefined);
    t.mock.timers.setTime(Date.parse('2026-12-14T21:00:00Z'));
    assert.equal((await send(createSessionForUser('usr_sme2_owner'),'SUBMITTED',5)).status,409);
    Object.assign(process.env,{NODE_ENV:'production',TILIL_USSD_INPUT:'cumulative',TILIL_USSD_REVIEW_ONLY:'true'});
    db.exec("UPDATE config_register SET value='LIVE' WHERE key='SA_SIMULATED_DAY_OF_MONTH'");
    assert.equal(lookup()?.owner,emp.id);
    db.prepare("UPDATE sme_employees SET phone='+254700000089' WHERE id=?").run(emp.id);
    assert.equal(lookup(),undefined);
    assert.equal(registeredCaller(db,'+254700000089','81123456'),undefined);
    db.prepare("UPDATE sme_employees SET phone='+254700000009' WHERE id=?").run(emp.id);
    const dial=async(INPUT:string)=>{
      const q=new URLSearchParams({SESSIONID:'rolltest',INPUT,MSISDN:'0700000009',USSDCODE:'*658#',NETWORK:'saf'});
      const r=await new Promise<import('node:http').IncomingMessage>((resolve,reject)=>{
        http.get({hostname:'127.0.0.1',port,path:'/api/ussd/tilil?'+q,
          headers:{host:'app.mkash.co.ke','X-Real-IP':'185.240.51.122'}},resolve).on('error',reject);
      });
      let text='';for await(const chunk of r)text+=chunk;
      return text;
    };
    const funds=()=>['mpesa_b2c_transactions','payment_instructions','salary_advances','journals'].map(table=>db.prepare('SELECT COUNT(*) n FROM '+table).get()?.n);
    const before=funds();
    assert.match(await dial('3'),/National ID/);
    const input='3*81123456';
    assert.match(await dial(input),/Welcome, Test/);
    assert.match(await dial(input+'*1'),/Salary Advance/i);
    assert.match(await dial(input+'*1*1'),/steps of 1000/);
    assert.match(await dial(input+'*1*1*7000'),/6,300/);
    const done=await dial(input+'*1*1*7000*1');
    assert.match(done,/Submitted for review/);
    assert.equal(await dial(input+'*1*1*7000*1'),done);
    const audit=db.prepare("SELECT after_json FROM audit_events WHERE actor_user_id=? AND action='SUPPORT_CASE_CREATED'").all('ROSTER:'+emp.id);
    assert.equal(audit.length,1);
    assert.equal(JSON.parse(String(audit[0].after_json)).terms.snapshotId,lookup()?.source);
    assert.deepEqual(funds(),before);
    t.mock.timers.setTime(Date.parse('2027-01-15T06:00:00Z'));
    assert.equal(lookup(),undefined);
  }finally{
    for(const key of ['NODE_ENV','TILIL_USSD_INPUT','TILIL_USSD_REVIEW_ONLY']){if(old[key])process.env[key]=old[key];else delete process.env[key];}
    await new Promise<void>(ok=>server.close(()=>ok()));
  }
});

test('Rounded payroll headroom is never disbursed as extra salary or charged interest',()=>{
  assert.equal(payrollCeiling(10000000,300),10310000);
  assert.equal(payrollNet(10000000,300),9700000);
  const db=setupFreshDb();
  const net=5911874;
  assert.equal(payrollCeiling(net,300),6100000);
  assert.equal(grossPayroll(net,300),6094715);
  db.exec("UPDATE facilities SET fee_bps=300 WHERE id='fac_pf_1'");
  const batch=preparePayrollBatch(db,{smeId:'sme_1',facilityId:'fac_pf_1',periodLabel:'2026-12',preparedBy:'usr_sme1_prep',
    lines:[{employeeId:'emp_1',netSalaryCents:2955937},{employeeId:'emp_2',netSalaryCents:2955937}]}).batch!;
  const batchId=String(batch.id);
  approvePayrollBatchBySme(db,{smeId:'sme_1',batchId,approverUserId:'usr_sme1_app'});
  db.exec("UPDATE salary_advances SET requested_amount_cents=requested_amount_cents+1 WHERE id='sa_seed_1'");
  assert.throws(()=>releasePayrollBatch(db,{batchId,siscomApproverUserId:'usr_admin_1'}),/Salary advances changed/);
  db.exec("UPDATE salary_advances SET requested_amount_cents=requested_amount_cents-1 WHERE id='sa_seed_1'");
  const posted=releasePayrollBatch(db,{batchId,siscomApproverUserId:'usr_admin_1'}).batch!;
  assert.deepEqual([posted.funded_cents,posted.fee_cents,posted.interest_cents,posted.loan_due],[6094715,182841,213315,6308030]);
  assert.equal(getTrialBalance(db).isBalanced,true);
});

test('Payroll loan uses confirmed net salary, reserves its parent once, and moves from demand to the book only on release', async () => {
  const db=setupFreshDb();
  db.exec("UPDATE sme_employees SET status='LEFT' WHERE sme_id='sme_1' AND id NOT IN ('emp_1','emp_2')");
  db.exec("UPDATE sme_employees SET net_salary_cents=2955937 WHERE id IN ('emp_1','emp_2')");
  db.exec("UPDATE net_salary_snapshots SET net_salary_cents=2955937 WHERE employee_id IN ('emp_1','emp_2')");
  const server=http.createServer(createApp({skipSeed:true}));
  await new Promise<void>(ok=>server.listen(0,'127.0.0.1',ok));
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api';
  const admin=createSessionForUser('usr_admin_1'),payer=createSessionForUser('usr_sme1_app');
  const call=(path:string,body?:object,token=admin)=>fetch(base+path,{method:body?'POST':'GET',
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
  const pending=()=>db.prepare(`SELECT COALESCE(SUM(requested_amount_cents),0) cents FROM ${OPEN_LOAN_DEMAND} WHERE product_family='PAYROLL_FINANCING'`).get()!.cents;
  try {
    const available=()=>payrollCapacity(db,'fac_pf_1').available;
    const before=available();
    db.exec(`INSERT INTO salary_advances(id,advance_no,sme_id,employee_id,employee_name,snapshot_id,net_salary_snapshot_cents,
  one_third_limit_cents,requested_amount_cents,processing_fee_cents,net_payout_cents,channel,payout_destination,approval_reason,status,requested_at)
  SELECT 'extra_qa','SA-TEST-002',sme_id,employee_id,employee_name,snapshot_id,net_salary_snapshot_cents,one_third_limit_cents,
  2000,200,1800,channel,payout_destination,'Test instalment','DISBURSED',requested_at FROM salary_advances WHERE id='sa_seed_1'`);
    const report='/credit/salary-statements?smeId=sme_1';
    assert.equal((await call(report,undefined,payer)).status,403);
    const all=await (await call(report)).json() as any;
    assert.ok(all.total.gross>=1000000);
    assert.equal(all.total.gross,all.total.recovered+all.total.balance);
    const one=await (await call(report+'&employeeId=emp_2')).json() as any;
    assert.equal(one.employees.length,1);
    assert.ok(one.employees[0].batches.length>=2);
    assert.equal(one.employees[0].batches.at(-1).accumulated,one.total.gross);
    assert.equal((await call(report+'&employeeId=not_here')).status,404);

    const appPath='/credit/applications';
    const sme=(await (await call(appPath)).json() as any).smes.find((s:any)=>s.id==='sme_1');
    assert.equal(sme.confirmedPayrollCents,5911874);
    const body={borrowerId:'sme_1',borrowerType:'SME',productFamily:'PAYROLL_FINANCING',structure:'REVOLVING',
      payrollPurpose:'LOAN',payrollLimitId:'fac_pf_1',requestedAmountKes:59118.74,tenorDays:30,purpose:'Employee payroll request'};
    assert.equal((await call(appPath,{...body,requestedAmountKes:60700.01})).status,400);
    assert.equal((await call(appPath,{...body,payrollLimitId:'fac_wc_1'})).status,400);
    assert.equal((await call(appPath,body,payer)).status,403);
    const reduced=await call(appPath,{...body,requestedAmountKes:45000});
    assert.equal(reduced.status,201);
    const id=((await reduced.json()) as any).application.id;
    assert.equal(pending(),4500000);
    const checker=createSessionForUser('usr_credit_1');
    const decision=()=>call(appPath+'/'+id+'/decide',{decision:'APPROVE',disburseImmediately:false,rationale:'Independent payroll approval'},checker);
    db.exec("UPDATE sme_employees SET status='LEFT' WHERE id='emp_2'");
    assert.equal((await decision()).status,409);
    db.exec("UPDATE sme_employees SET status='ACTIVE' WHERE id='emp_2'");
    const result=await decision();
    assert.equal(result.status,200,await result.text());
    const facility=db.prepare('SELECT * FROM facilities WHERE application_id=?').get(id)!;
    assert.equal(available(),before-4500000);
    assert.equal(facility.disbursed_principal_cents,0);
    assert.equal(pending(),4500000);
    db.prepare(`INSERT INTO rate_overrides(id,entity_type,entity_id,entity_name,rule_key,override_value,updated_by,updated_at)
      VALUES ('pf_qa','SME','sme_1','QA','PF_MONTHLY_RATE_PCT','4.25','usr_admin_1',?)`).run(new Date().toISOString());
    const prepared=preparePayrollBatch(db,{smeId:'sme_1',facilityId:String(facility.id),periodLabel:'2026-12',
      preparedBy:'usr_sme1_prep',lines:[{employeeId:'emp_1',netSalaryCents:2500000},{employeeId:'emp_2',netSalaryCents:1887500}]});
    db.exec("UPDATE rate_overrides SET override_value='6' WHERE id='pf_qa'");
    const batchId=String((prepared.batch as any).id);
    approvePayrollBatchBySme(db,{smeId:'sme_1',batchId,approverUserId:'usr_sme1_app'});
    assert.equal(pending(),4500000);
    assert.equal(available(),before-4500000);
    releasePayrollBatch(db,{batchId,siscomApproverUserId:'usr_admin_1',simulateFailEmployeeIds:['emp_2']});
    assert.equal(pending(),4500000-Math.round(2500000/0.975));
    assert.equal(available(),before-4500000);
    releasePayrollBatch(db,{batchId,siscomApproverUserId:'usr_admin_1'});
    assert.equal(pending(),0);
    assert.equal(available(),before-4500000);
    assert.equal(db.prepare('SELECT status FROM credit_applications WHERE id=?').get(id)!.status,'DISBURSED');
    assert.equal(db.prepare('SELECT outstanding_principal_cents FROM facilities WHERE id=?').get(facility.id)!.outstanding_principal_cents,4500000);
    assert.equal(payrollCapacity(db,String(facility.id)).available,0);
    const bill=db.prepare('SELECT i.* FROM invoices i JOIN payroll_batch_terms t ON t.loan_invoice_id=i.id WHERE t.batch_id=?').get(batchId)!;
    assert.equal(bill.interest_due_cents,191250);
    assert.equal(bill.total_amount_cents,4691250);
    assert.equal(bill.due_date,addCalendarDaysISO(String(bill.issue_date),30));
    assert.equal(db.prepare("SELECT SUM(l.credit_cents) fee FROM journal_lines l JOIN journals j ON j.id=l.journal_id WHERE j.source_event_id=? AND l.account_code='4030'").get(batchId)!.fee,112500);
    const dr=db.prepare('SELECT * FROM facility_drawdowns WHERE payroll_batch_id=?').get(batchId)!;
    const finance=createSessionForUser('usr_finance_1');
    const incoming={facilityId:facility.id,drawdownId:dr.id,channel:'BANK_TRANSFER',amountKes:46912.5,externalRef:'PAYROLL-CHECK-1'};
    const imported=await call('/finance/reconciliations/import',{statementRef:incoming.externalRef,channel:incoming.channel,
      direction:'INBOUND',valueDate:todayNairobiISO(),counterparty:facility.obligor_name,amountKes:incoming.amountKes},finance);
    assert.equal(imported.status,201,await imported.text());
    const posted=await approveRecordedPayment(await call('/finance/payments/inbound',incoming));
    assert.ok(posted.ok,await posted.text());
    assert.equal(db.prepare('SELECT status FROM invoices WHERE id=?').get(bill.id)!.status,'PAID');
    assert.equal(db.prepare('SELECT status FROM payroll_batches WHERE id=?').get(batchId)!.status,'SETTLED');
    assert.equal(db.prepare('SELECT status FROM facilities WHERE id=?').get(facility.id)!.status,'SETTLED');
    assert.equal(available(),before);
    assert.equal(pending(),0);
    assert.equal(getTrialBalance(db).isBalanced,true);

  } finally {server.close();}
});

test('Payroll destinations preserve M-Pesa advances, require fresh review, lock and settle bank and Airtel separately',async()=>{
  const db=setupFreshDb(),server=http.createServer(createApp({skipSeed:true}));
  await new Promise<void>(ok=>server.listen(0,'127.0.0.1',ok));
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api';
  const admin=createSessionForUser('usr_admin_1'),other=createSessionForUser('usr_sme2_owner'),owner=createSessionForUser('usr_sme1_app');
  const maker=createSessionForUser('usr_sme1_prep'),finance=createSessionForUser('usr_finance_1');
  async function api(token:string,path:string,body?:any,expected=200){
    const res=await fetch(base+path,{method:body?path.includes('destinations')?'PUT':'POST':'GET',
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
    const text=await res.text();
    assert.equal(res.status,expected,path+' '+text.slice(0,200));
    return text.startsWith('{')?JSON.parse(text):null;
  }
  try{
    const original=db.prepare("SELECT phone,payout_account,payout_channel FROM sme_employees WHERE id='emp_1'").get();
    const batch=preparePayrollBatch(db,{smeId:'sme_1',periodLabel:'2026-11',facilityId:'fac_pf_1',preparedBy:'usr_admin_1',
      lines:[{employeeId:'emp_1',netSalaryCents:2955900},{employeeId:'emp_2',netSalaryCents:2955900}]}).batch!;
    const path='/sme/payroll-batches/'+batch.id,edit='/sme/payroll-destinations/';
    const view=await api(owner,path);
    const line=(data:any,id:string)=>data.lines.find((l:any)=>l.employee_id===id);
    const payload=(data:any,id:string)=>{
      const d=line(data,id).destination;
      return {smeId:'sme_1',batchId:batch.id,version:data.batch.version,previousAccount:d.account,previousChannel:d.channel,
        previousBank:d.bank,revision:d.revision,channel:'BANK',bank:'Example Bank',account:'001235679',confirmed:true};
    };
    const bank=payload(view,'emp_1');
    await api(other,edit+'emp_1',bank,403);
    await api(maker,edit+'emp_1',bank,403);
    await api(admin,edit+'emp_1',{...bank,account:'abc'},400);
    await api(admin,edit+'emp_1',bank);
    const fresh=await api(owner,path);
    assert.equal(fresh.batch.version,2);
    assert.equal(line(fresh,'emp_1').payout_bank_name,'Example Bank');
    assert.equal(line(fresh,'emp_1').payout_account,'001235679');
    assert.deepEqual(db.prepare("SELECT phone,payout_account,payout_channel FROM sme_employees WHERE id='emp_1'").get(),original);
    await api(owner,path+'/sme-approve',{version:1},400);
    const airtel={...payload(fresh,'emp_2'),channel:'AIRTEL',bank:'',account:'0733000034'};
    await api(admin,edit+'emp_2',{...airtel,account:'1'},400);
    await api(admin,edit+'emp_2',airtel);
    const ready=await api(owner,path);
    assert.equal(ready.batch.version,3);
    assert.equal(line(ready,'emp_2').payout_account,'+254733000034');
    assert.equal(line(ready,'emp_2').sa_deduction_cents,1000000);
    assert.equal(ready.batch.total_payout_cents,4911800);
    const future={...payload(ready,'emp_2'),batchId:undefined,bank:'Future Bank'};
    await api(maker,edit+'emp_2',future);
    const latest=await api(owner,path);
    assert.equal(line(latest,'emp_2').payout_channel,'AIRTEL');
    assert.equal(line(latest,'emp_2').destination.bank,'Future Bank');
    await api(owner,path+'/sme-approve',{version:3});
    await api(admin,edit+'emp_2',payload(latest,'emp_2'),409);
    const record={statementRef:'AIRTEL-PAYROLL-1',direction:'OUTBOUND',channel:'AIRTEL',amountKes:19559,valueDate:todayNairobiISO(),counterparty:'+254733000034',notes:batch.batch_no};
    await api(admin,'/finance/reconciliations/import',{...record,direction:'INBOUND'},400);
    await api(admin,'/finance/reconciliations/import',record,201);
    await api(finance,path+'/release',{},400);
    await api(admin,'/finance/reconciliations/import',{...record,statementRef:'BANK-PAYROLL-1',channel:'BANK_TRANSFER',amountKes:29559,counterparty:'001235679'},201);
    await api(finance,path+'/release',{});
    const lines=db.prepare("select l.account_code,l.credit_cents from journal_lines l join journals j on l.journal_id=j.id where j.source_event_id=? and l.credit_cents>0").all(batch.id);
    assert.equal(lines.find(l=>l.account_code==='1021')?.credit_cents,1955900);
    assert.equal(lines.find(l=>l.account_code==='1010')?.credit_cents,2955900);
    assert.equal(lines.find(l=>l.account_code==='1210')?.credit_cents,1000000);
    assert.equal(getTrialBalance(db).isBalanced,true);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='PAYROLL_BATCH_DESTINATION_REVISED' AND entity_id=?").get(batch.id)!.n,2);
  }finally{server.close()}
});

test('Employer batch lifecycle shares paid amounts and traceable owners across payroll and main', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({skipSeed:true}));
  await new Promise<void>(ok => server.listen(0,'127.0.0.1',ok));
  const base = 'http://127.0.0.1:'+(server.address() as {port:number}).port+'/api';
  const employer = createSessionForUser('usr_sme1_app');
  const admin = createSessionForUser('usr_admin_1');
  const maker = createSessionForUser('usr_sme1_prep');
  const other = createSessionForUser('usr_sme2_owner');
  const call = (token:string, route:string, body?:unknown) => fetch(base+route,{
    method:body === undefined?'GET':'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:body === undefined?undefined:JSON.stringify(body)
  });
  try {
    // Distinguish an unused limit, a term request and the actual batch that draws it.
    const demand = async () => {
      const overview = await (await call(admin,'/dashboard/overview')).json() as any;
      const metric = (id:string) => overview.coreMetrics.find((m:any)=>m.id===id).valueCents;
      const hub = await (await call(admin,'/operations/reports-hub?asOf=2030-01-01&productFamily=PAYROLL_FINANCING')).json() as any;
      return {demand:metric('demand_pipeline'),book:metric('pf_exposure'),pf:hub.portfolio.summary.demandPipelineCents};
    };
    const initial=await demand();
    db.prepare("UPDATE credit_applications SET product_family='PAYROLL_FINANCING',status='APPROVED',structure='REVOLVING' WHERE id='app_1'").run();
    assert.deepEqual(await demand(),initial);
    db.prepare("UPDATE credit_applications SET structure='TERM' WHERE id='app_1'").run();
    db.prepare("INSERT INTO payroll_application_intents(application_id,kind) VALUES('app_1','LIMIT')").run();
    assert.deepEqual(await demand(),initial); // already funded and settled, even though application says approved
    const path='/sme/payroll-batches';
    const row={employeeId:'emp_2',netSalaryKes:47999.75}; // cents kept, at or below the approved roster salary
    const draft={facilityId:'fac_pf_1',periodLabel:'2026-12',lines:[row]};
    for(const input of [{...draft,periodLabel:'12/2026'}, {...draft,lines:[null]},
      {...draft,lines:[{...row,netSalaryKes:0.001}]}, {...draft,lines:[{...row,payoutAccount:'OLD-TRAINING-ACCOUNT'}]}]) {
      assert.equal((await call(maker,path,input)).status,400);
    }
    const created=await call(employer,path,draft);
    assert.equal(created.status,201);
    const {batch,lines}=await created.json();
    const line=lines[0];
    const payPath=path+'/'+batch.id;
    assert.equal(line.net_salary_cents,4799975);
    assert.ok(line.salary_snapshot_id);
    assert.equal((await call(other,payPath)).status,403);
    assert.equal((await call(employer,payPath+'/sme-approve',{})).status,403);
    assert.equal((await call(admin,payPath+'/release',{})).status,400);

    // Main prepares a separate batch that the independent employer checker can approve.
    const prepared=await call(admin,path,{...draft,smeId:'sme_1',lines:[{employeeId:'emp_1',netSalaryKes:1000.25}]});
    assert.equal(prepared.status,201);
    const parallel=(await prepared.json()).batch;
    const secondPath=path+'/'+parallel.id;
    assert.deepEqual(await demand(), initial); // drafts aren't demand
    const approved=await call(employer,secondPath+'/sme-approve',{});
    assert.equal(approved.status,200);
    const waiting={demand:initial.demand+102590,book:initial.book,pf:initial.pf+102590};
    assert.deepEqual(await demand(),waiting);
    assert.equal((await call(admin,secondPath+'/release',{})).status,403);
    assert.equal((await (await call(admin,secondPath)).json()).batch.status,'SME_APPROVED');
    const overview=(await (await call(employer,'/sme/overview')).json());
    const reserved=overview.salaryAdvances.find((a:{id:string})=>a.id==='sa_seed_1');
    const salarySource=overview.payrollSalarySources.find((snapshot:{id:string})=>snapshot.id===line.salary_snapshot_id);
    assert.deepEqual([salarySource.employee_id,salarySource.net_salary_cents,salarySource.employee_status],['emp_2',4800000,'ACTIVE']);
    assert.equal(reserved.reserved_batch_no,batch.batch_no);
    assert.equal(reserved.remaining_recovery_cents,line.sa_deduction_cents);
    const finance=createSessionForUser('usr_finance_1');
    assert.equal((await call(finance,secondPath+'/release',{})).status,400);
    assert.deepEqual(await demand(),waiting); // failed settlement leaves the request in demand
    const instruction=(await (await call(employer,secondPath)).json()).lines[0];
    assert.equal((await call(admin,'/finance/reconciliations/import',{
      statementRef:'TRAINING-CROSS-BATCH-1',channel:'MPESA',direction:'OUTBOUND',valueDate:todayNairobiISO(),
      counterparty:instruction.payout_account,notes:parallel.batch_no,amountKes:1000.25
    })).status,201);
    assert.equal((await call(finance,secondPath+'/release',{})).status,200);
    assert.deepEqual(await demand(),{...initial,book:initial.book+102590});
    assert.equal((await call(finance,secondPath+'/release',{})).status,400);
    const adminList=(await (await call(admin,path)).json()).batches;
    const employerList=(await (await call(employer,'/sme/overview')).json()).payrollBatches;
    for(const list of [adminList,employerList]){
      const result=list.find((b:{id:string})=>b.id===parallel.id);
      assert.deepEqual([result.status,result.paid_employee_count,result.paid_payout_cents,result.paid_sa_cents],
        ['DISBURSED',1,100025,0]);
    }
    assert.equal(getTrialBalance(db).isBalanced,true);
  } finally { await new Promise<void>(ok=>server.close(()=>ok())); }
});

test('Employer remittance links one exact inbound payment to each advance and its remaining principal', async () => {
  const db = setupFreshDb();
  const extra = requestSalaryAdvance(db, {
    employeeId:'emp_1', requestedAmountCents:kesToCents(3000), channel:'EMPLOYEE_PORTAL',
    actorUserId:'usr_emp_1', overrideDayOfMonth:16,
  }) as { id:string };
  seedAdvanceSettlement(db,extra.id);
  const server = http.createServer(createApp({ skipSeed:true }));
  await new Promise<void>(resolve => server.listen(0,resolve));
  const url = 'http://127.0.0.1:' + (server.address() as { port:number }).port + '/api';
  const admin = createSessionForUser('usr_admin_1');
  const employer = createSessionForUser('usr_sme1_app');
  const post = async (route:string, token:string, payload:object) => fetch(url + route, {
    method:'POST', headers:{ Authorization:'Bearer ' + token, 'Content-Type':'application/json' }, body:JSON.stringify(payload),
  });
  try {
    const issued = await post('/finance/collections/employer-followup/invoice',admin,{ salaryAdvanceId:'sa_seed_1' });
    assert.equal(issued.status,201);
    const { invoice } = await issued.json() as { invoice:{ id:string } };
    assert.equal((await approveRecordedPayment(await post('/finance/invoices/' + invoice.id + '/record-payment',admin,{
      amountKes:125.25,channel:'BANK_TRANSFER',externalRef:'QA-PART-EMP',
    }))).status,200);
    const advances = ['sa_seed_1',extra.id];
    const remittance = { advanceIds:advances,channel:'BANK_TRANSFER',externalRef:'QA-EXACT-GROUP' };
    const remit = async (overrides:object = {}) => post('/sme/salary-advances/remit',employer,{ ...remittance,...overrides });
    assert.equal((await remit({ channel:'UNKNOWN' })).status,400);
    const absent = await (await remit()).json() as { allocatedCount:number };
    assert.equal(absent.allocatedCount,0);
    const statement = async (statementRef:string, counterparty:string, amountKes:number) => {
      const imported = await post('/finance/reconciliations/import',admin,{
        statementRef,counterparty,amountKes,channel:'BANK_TRANSFER',direction:'INBOUND',valueDate:todayNairobiISO(),
      });
      assert.equal(imported.status,201);
    };
    await statement('QA-OTHER-OWNER','Another Employer',12874.75);
    await statement('QA-WRONG-AMOUNT','Savanna Fiber Ltd',12000);
    for (const externalRef of ['QA-OTHER-OWNER','QA-WRONG-AMOUNT']) {
      const rejected = await (await remit({ externalRef })).json() as { allocatedCount:number };
      assert.equal(rejected.allocatedCount,0);
    }
    await statement(remittance.externalRef,'Savanna Fiber Ltd',12874.75);
    const mixed = await (await remit({ advanceIds:[...advances,'invalid-id'] })).json() as { allocatedCount:number };
    assert.equal(mixed.allocatedCount,0);
    const allocated = await (await remit({ advanceIds:[...advances,extra.id] })).json() as {
      totalSettledCents:number; results:Array<{ amountCents:number }>;
    };
    assert.equal(allocated.totalSettledCents,1287475);
    assert.deepEqual(allocated.results.map(r => r.amountCents),[987475,300000]);
    const matched = db.prepare('SELECT id,matched_entity_id,match_status FROM reconciliation_entries WHERE statement_ref=?').get(remittance.externalRef)!;
    assert.equal(matched.match_status,'MATCHED');
    const lines = db.prepare('SELECT account_code,debit_cents,credit_cents FROM journal_lines WHERE journal_id=? ORDER BY rowid').all(matched.matched_entity_id);
    assert.deepEqual(lines.map(l => [l.account_code,l.debit_cents,l.credit_cents]),[
      ['1010',1287475,0],['1210',0,987475],['1210',0,300000],
    ]);
    for (const id of advances) {
      const audit = db.prepare("SELECT actor_user_id,after_json FROM audit_events WHERE entity_id=? AND action='SALARY_ADVANCE_REMITTANCE_ALLOCATED'").get(id)!;
      assert.equal(audit.actor_user_id,'usr_sme1_app');
      assert.equal(JSON.parse(String(audit.after_json)).statementId,matched.id);
      assert.equal(JSON.parse(String(audit.after_json)).journalId,matched.matched_entity_id);
    }
    const repeat = await (await remit()).json() as { allocatedCount:number };
    assert.equal(repeat.allocatedCount,0);
    assert.equal(db.prepare("SELECT paid_amount_cents FROM invoices WHERE id=?").get(invoice.id)!.paid_amount_cents,1000000);
  } finally {
    server.close();
  }
});
test('Returning a payroll cheque reverses the original suspense subledgers and retains its owner on both portals', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  const port = (server.address() as { port:number }).port;
  const employer = createSessionForUser('usr_sme1_app');
  const main = createSessionForUser('usr_admin_1');
  const api = (token:string,path:string,data?:object) => fetch(`http://127.0.0.1:${port}/api${path}`, {
    method:data?'POST':'GET', headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}, body:data?JSON.stringify(data):undefined,
  });
  try {
    const principal = () => db.prepare("SELECT outstanding_principal_cents FROM facilities WHERE id='fac_wc_1'").get()!.outstanding_principal_cents;
    const before = principal();
    const posted = await api(employer,'/sme/repayments/manual',{facilityId:'fac_wc_1',channel:'CHEQUE',amountKes:15.25,externalRef:'QA-RETURN-CHEQUE'});
    assert.equal(posted.status,201);
    const {receipt} = await posted.json() as { receipt:{id:string} };
    const path = '/finance/receipts/'+receipt.id+'/clear-cheque';
    assert.equal((await api(main,path,{action:'RETURN'})).status,200);
    assert.equal((await api(main,path,{action:'RETURN'})).status,400);
    assert.equal(principal(),before);
    const balances = db.prepare(`SELECT account_code,subledger_ref,SUM(debit_cents-credit_cents) AS balance FROM journal_lines l
      JOIN journals j ON j.id=l.journal_id WHERE j.source_module='PAYMENTS' AND j.source_event_id IN (?,?) GROUP BY account_code,subledger_ref`).all(receipt.id,'RET-'+receipt.id);
    assert.equal(balances.length,2);
    assert.ok(balances.every(line=>line.balance===0));
    for (const [token,endpoint] of [[employer,'/sme/overview'],[main,'/finance/payments']]) {
      const body = await (await api(token,endpoint)).json() as { receipts:Array<{id:string;recorded_by:string;cleared_by:string;clearing_status:string;journal_no:string;clearing_journal_no:string;statement_ref:string|null}> };
      const historical = db.prepare("SELECT journal_no FROM journals WHERE source_module='TREASURY' AND source_event_id='RCP_CLEARED_RCP_1'").get();
      assert.ok(historical);
      assert.equal(body.receipts.find(r=>r.id==='rcp_1')?.journal_no, historical.journal_no);
      const row=body.receipts.find(r=>r.id===receipt.id);
      assert.equal(row?.clearing_status,'RETURNED');
      assert.equal(row?.recorded_by,'usr_sme1_app');
      assert.equal(row?.cleared_by,'usr_admin_1');
      assert.ok(row?.journal_no && row?.clearing_journal_no);
      assert.equal(row?.statement_ref,null);
    }
  } finally { server.close(); }
});

test('Employer collateral declaration and main perfection share the owner, facility and audit evidence', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as {port:number}).port;
  const employer = createSessionForUser('usr_sme1_app');
  const admin = createSessionForUser('usr_admin_1');
  const other = createSessionForUser('usr_sme2_owner');
  const api = (token:string, path:string, data?:object, method=data?'POST':'GET') => fetch(`http://127.0.0.1:${port}/api${path}`, {
    method, headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}, body:data?JSON.stringify(data):undefined,
  });
  try {
    const declaration = {assetCategory:'NETWORK_EQUIPMENT',identifierOrSerial:'TEST-NET-057',title:'Network switch',facilityId:'fac_wc_1',valuationKes:3456.78};
    const declare = (changes:object) => api(employer,'/sme/assets',{...declaration,...changes});
    assert.equal((await declare({facilityId:'fac_di_1'})).status,403);
    for (const invalid of [{valuationKes:-10},{valuationKes:1.005},{valuationKes:'invalid'},{expiryDate:'2026-02-31'}]) {
      assert.equal((await declare(invalid)).status,400);
    }
    const created = await declare({});
    assert.equal(created.status,201);
    const {asset} = await created.json() as {asset:{id:string;registered_by_user_id:string}};
    assert.equal(asset.registered_by_user_id,'usr_sme1_app');
    assert.equal((await declare({identifierOrSerial:' test-net-057 '})).status,409);
    const insurancePath='/sme/assets/'+asset.id+'/insurance';
    assert.equal((await api(other,insurancePath,{insurancePolicy:'TEST-INS'},'PATCH')).status,404);
    assert.equal((await api(employer,insurancePath,{insurancePolicy:'TEST-INS',insuranceExpiryDate:'2026-02-31'},'PATCH')).status,400);
    assert.equal((await api(employer,insurancePath,{insurancePolicy:'TEST-INS',insuranceExpiryDate:'2027-12-31'},'PATCH')).status,200);
    seedVerifiedMpsr(db, asset.id);
    assert.equal((await api(admin,'/credit/assets/'+asset.id,{pledgeableLegalStatus:'PLEDGEABLE_PERFECTED',mpsrRegNo:'MPSR-TEST-NET'},'PATCH')).status,200);
    const insured = db.prepare("SELECT actor_user_id FROM audit_events WHERE entity_id=? AND action='COLLATERAL_INSURANCE_UPDATED'").get(asset.id);
    assert.equal(insured?.actor_user_id,'usr_sme1_app');
    for (const [actor,path] of [[admin,'/credit/assets'],[employer,'/sme/overview']]) {
      const response = await api(actor,path);
      assert.equal(response.status,200);
      const data = await response.json() as {assets:Array<Record<string,unknown>>};
      const row=data.assets.find(a=>a.id===asset.id)!;
      assert.equal(row.sme_id,'sme_1');
      assert.equal(row.facility_id,'fac_wc_1');
      assert.equal(row.registered_by_user_id,'usr_sme1_app');
      assert.equal(row.pledgeable_legal_status,'PLEDGEABLE_PERFECTED');
      assert.equal(row.insurance_policy,'TEST-INS');
      assert.equal(row.fsv_cents,259259);
      assert.ok(row.facility_no && row.sme_name);
    }
    db.prepare('UPDATE system_roles SET can_add=0,can_edit=0 WHERE code=?').run('PAYROLL_APPROVER');
    assert.equal((await declare({identifierOrSerial:'TEST-READONLY'})).status,403);
    assert.equal((await api(employer,insurancePath,{insurancePolicy:'READONLY'},'PATCH')).status,403);
  } finally { server.close(); }
});

test('SMS-01: Tilil Tech Bulk SMS configuration (masked secret), balance check, live batch dispatch & audit logging', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  const capturedPayloads: Array<Record<string, unknown>> = [];
  const mockTililServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.includes('getbalance')) {
        res.end(JSON.stringify([{ status_code: '1000', status_desc: 'Success', credit_balance: 450 }]));
        return;
      }
      capturedPayloads.push(body);
      if (body.mobile === '254799999999') {
        res.end(JSON.stringify([{ status_code: '1004', status_desc: 'Invalid mobile destination' }]));
        return;
      }
      res.end(
        JSON.stringify([
          {
            status_code: '1000',
            status_desc: 'Success',
            message_id: 900123,
            mobile_number: body.mobile,
            network_id: '1',
            message_cost: 1,
            credit_balance: 450,
          },
        ])
      );
    });
  });
  await new Promise<void>((resolve) => mockTililServer.listen(0, resolve));
  const tililPort = (mockTililServer.address() as { port: number }).port;

  try {
    const adminToken = createSessionForUser('usr_admin_1');
    const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    const saveRes = await fetch(`${baseUrl}/operations/settings/constants`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        tililShortcode: 'MKASH',
        tililServiceId: '0',
        tililApiUrl: `http://127.0.0.1:${tililPort}/sms/v3/sendsms`,
        tililApiKey: 'TestTililApiKeySecret_12345',
      }),
    });
    assert.equal(saveRes.status, 200);

    const settingsRes = await (await fetch(`${baseUrl}/operations/settings`, { headers: adminHeaders })).json() as {
      constants: { tililShortcode: string; tililApiKey: string };
    };
    assert.equal(settingsRes.constants.tililShortcode, 'MKASH');
    assert.equal(settingsRes.constants.tililApiKey, '••••••••••••');

    const statusRes = await fetch(`${baseUrl}/operations/communications/sms-status`, { headers: adminHeaders });
    assert.equal(statusRes.status, 200);
    const smsStatus = (await statusRes.json()) as { isLiveConfigured: boolean; shortcode: string; creditBalance: number };
    assert.equal(smsStatus.isLiveConfigured, true);
    assert.equal(smsStatus.shortcode, 'MKASH');
    assert.equal(smsStatus.creditBalance, 450);

    const bulkRes = await fetch(`${baseUrl}/operations/communications/send`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        mode: 'BULK',
        channel: 'SMS',
        audienceSegment: 'ALL_SMES',
        subject: 'Payroll Window Reminder',
        messageBody: 'Hello {{name}}, MKASH payroll window is open.',
      }),
    });
    assert.equal(bulkRes.status, 202);
    assert.equal(capturedPayloads.length, 0, 'no SMS leaves before a second approver signs');
    const smsRequestId = ((await bulkRes.json()) as { requestId: string }).requestId;
    const selfApprove = await fetch(`${baseUrl}/operations/communications/bulk-requests/${smsRequestId}/decide`, {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ decision: 'APPROVE' }),
    });
    assert.equal(selfApprove.status, 403);
    const approvedRes = await fetch(`${baseUrl}/operations/communications/bulk-requests/${smsRequestId}/decide`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${checkerToken(db)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'APPROVE' }),
    });
    assert.equal(approvedRes.status, 201);
    const again = await fetch(`${baseUrl}/operations/communications/bulk-requests/${smsRequestId}/decide`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${checkerToken(db)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'APPROVE' }),
    });
    assert.equal(again.status, 409, 'an approved bulk message cannot be sent twice');
    const bulkJson = (await approvedRes.json()) as {
      communication: { status: string; recipients: Array<{ provider: string; providerMessageId: string; providerStatus: string }> };
      smsDispatchSummary: { shortcode: string; deliveredCount: number; failedCount: number };
    };
    assert.equal(bulkJson.communication.status, 'SENT');
    assert.equal(bulkJson.smsDispatchSummary.shortcode, 'MKASH');
    assert.ok(bulkJson.smsDispatchSummary.deliveredCount >= 1);
    assert.ok(capturedPayloads.length >= 1);
    assert.equal(capturedPayloads[0].api_key, 'TestTililApiKeySecret_12345');
    assert.equal(capturedPayloads[0].shortcode, 'MKASH');
    assert.equal(capturedPayloads[0].service_id, 0);
    assert.ok(String(capturedPayloads[0].mobile).startsWith('254'));
    assert.equal(bulkJson.communication.recipients[0].provider, 'TILIL_TECH');
    assert.equal(bulkJson.communication.recipients[0].providerMessageId, '900123');
    assert.equal(bulkJson.communication.recipients[0].providerStatus, 'ACCEPTED');

    const failRes = await fetch(`${baseUrl}/operations/communications/send`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        mode: 'INDIVIDUAL',
        channel: 'SMS',
        recipients: [{ name: 'Bad Test', phone: '0799999999' }],
        messageBody: 'Test failure handling',
      }),
    });
    assert.equal(failRes.status, 201);
    const failJson = (await failRes.json()) as {
      communication: { status: string; recipients: Array<{ deliveryError: string }> };
    };
    assert.equal(failJson.communication.status, 'FAILED');
    assert.ok(failJson.communication.recipients[0].deliveryError.includes('Invalid mobile destination'));

    const aud = db
      .prepare(`SELECT action FROM audit_events WHERE action = 'SUPPORT_SMS_DISPATCHED'`)
      .get() as { action: string } | undefined;
    assert.ok(aud, 'Missing SUPPORT_SMS_DISPATCHED audit event');
  } finally {
    mockTililServer.close();
    server.close();
  }
});

test('Employer team and branch changes retain their owner and actor while enforcing role and tenant boundaries', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({skipSeed:true}));
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  const port = (server.address() as {port:number}).port;
  const employer = createSessionForUser('usr_sme1_app');
  const preparer = createSessionForUser('usr_sme1_prep');
  const admin = createSessionForUser('usr_admin_1');
  const call = (token:string, path:string, method='GET', body?:object) => fetch(`http://127.0.0.1:${port}/api${path}`,{
    method, headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,
  });
  try {
    const account = {fullName:'QA employer preparer',email:'qa-team@example.test',role:'PAYROLL_PREPARER',password:'QA-Team-2027'};
    assert.equal((await call(preparer,'/sme/team','POST',account)).status,403);
    assert.equal((await call(employer,'/sme/team','POST',{...account,smeId:'sme_2'})).status,403);
    assert.equal((await call(employer,'/sme/team','POST',{...account,role:'PRIMARY_OWNER'})).status,403);
    assert.equal((await call(admin,'/operations/settings/users','POST',{...account,portal:'SME'})).status,400);
    const ownerResponse = await call(admin,'/operations/settings/users','POST',{...account,email:'qa-owner@example.test',smeId:'sme_1',portal:'SME',role:'PRIMARY_OWNER'});
    assert.equal(ownerResponse.status,201);
    const ownerId = ((await ownerResponse.json()) as {user:{id:string}}).user.id;
    assert.equal((await call(employer,'/sme/team/'+ownerId,'PATCH',{password:'Rejected-Reset-1'})).status,403);
    const made = await call(employer,'/sme/team','POST',account);
    assert.equal(made.status,201);
    const member = ((await made.json()) as {user:{id:string;created_by_user_id:string;sme_id:string}}).user;
    assert.equal(member.created_by_user_id,'usr_sme1_app');
    assert.equal(member.sme_id,'sme_1');
    const branchData = {branchName:'QA employer branch',branchType:'POP_NODE',county:'Nairobi',address:'Seeded office'};
    const registered = await call(employer,'/sme/branches','POST',branchData);
    assert.equal(registered.status,201);
    const branch = ((await registered.json()) as {branch:{id:string;created_by_user_id:string}}).branch;
    assert.equal(branch.created_by_user_id,'usr_sme1_app');
    assert.equal((await call(admin,'/crm/branches/'+branch.id,'PATCH',{contactPerson:'Updated by main'})).status,200);
    const current = await call(employer,'/sme/overview');
    assert.equal(current.status,200);
    const record = await current.json() as {branches:Array<{id:string;contact_person:string}>;teamUsers:Array<{id:string;created_by_user_id:string}>};
    assert.equal(record.branches.find(b=>b.id===branch.id)?.contact_person,'Updated by main');
    assert.equal(record.teamUsers.find(u=>u.id===ownerId)?.created_by_user_id,'usr_admin_1');
    const dossier = await call(admin,'/crm/smes/sme_1/360');
    assert.equal(dossier.status,200);
    const main = await dossier.json() as {branches:Array<{id:string;created_by_portal:string}>;portalUsers:Array<{id:string;created_by_user_id:string}>};
    assert.equal(main.branches.find(b=>b.id===branch.id)?.created_by_portal,'SME');
    assert.equal(main.portalUsers.find(u=>u.id===member.id)?.created_by_user_id,'usr_sme1_app');
    db.prepare("UPDATE system_roles SET can_add=0 WHERE code='PAYROLL_PREPARER'").run();
    assert.equal((await call(preparer,'/sme/branches','POST',branchData)).status,403);
  } finally { server.close(); }
});

test('Statement reconciliation includes internal transfers and fails closed for missing or inconsistent balances', () => {
  const header = 'Date,Details,Amount,Opening Balance,Balance';
  const rows = ['2026-01-01,Deposit,100.20,-10,90.20', '2026-01-02,Own account,10,,100.20', '2026-01-03,Payment,-5,,95.20'];
  const parse = (lines: string[]) => parseStatementCsv([header, ...lines].join('\n'))!;
  assert.equal(parse(rows).totalCreditsKes, 100);
  for (const order of [rows, [...rows].reverse()]) assert.deepEqual(parse(order).reconciliation, {status:'RECONCILED', checkedRows:3});
  assert.deepEqual(parse([...rows.slice(0,2),'2026-01-03,Payment,-5,,95.21']).reconciliation,
    {status:'MISMATCH', checkedRows:2, row:4, differenceCents:1});
  assert.equal(parse(rows.map(row => row.replace(',-10,', ',,'))).reconciliation.status,'INSUFFICIENT_DATA');
  assert.equal(parse([rows[0], '2026-01-02,Own account,10,,', rows[2]]).reconciledWithinTolerance,false);
});
test('Groq may select recorded factors without changing policy results or disclosing source data', async () => {
  const score = evaluateCreditScorecardV1(buildCompleteScoringInputs());
  score.category_scores[0].factors[0].evidenceRef = 'PRIVATE-REFERENCE';
  const original = JSON.stringify(score);
  const codes = score.category_scores[0].factors.slice(0,3).map(f => f.code);
  const previous = process.env.GROQ_API_KEY;
  const originalFetch = globalThis.fetch;
  try {
    process.env.GROQ_API_KEY = 'seed-only';
    for (const audience of ['officer', 'borrower'] as const) {
      globalThis.fetch = async (_url, options) => {
        assert.ok(!String(options?.body).includes('PRIVATE-REFERENCE'));
        return Response.json({ choices: [{ message: { content: JSON.stringify({codes}) } }] });
      };
      const memo = await explainCredit(score, audience, 25000);
      assert.equal(memo.provider, 'Groq');
      assert.deepEqual(memo.factorCodes, codes);
      if (audience === 'borrower') assert.match(memo.text,/25,000/);
    }
    globalThis.fetch = async () => Response.json({choices:[{message:{content:'{"codes":["invented"]}'}}]});
    assert.equal((await explainCredit(score,'officer')).provider,'Policy summary');
    globalThis.fetch = async () => new Response(null,{status:429});
    assert.equal((await explainCredit(score,'borrower',0)).provider,'Policy summary');
    assert.equal(JSON.stringify(score), original);
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = previous;
  }
});
test('Statement cash estimates trace recurring inflows, spend, transfers and unknown cash to dated rows', () => {
  const source = ['Date,Details,Amount,Opening Balance,Balance','2026-01-01,subscription,3100,0,3100',
    '2026-01-02,rent,-1000,3100,2100','2026-02-01,recurring service fee,2800,2100,4900',
    '2026-02-02,payroll,-1100,4900,3800','2026-02-03,own account,-100,3800,3700'];
  const s = parseStatementCsv(source.join('\n'))!;
  assert.equal(s.reconciliation.status,'RECONCILED');
  assert.deepEqual(s.cashMetrics.recurringRows,[2,4]);
  assert.equal(s.cashMetrics.drrKes,100);
  assert.equal(s.cashMetrics.mrrKes,2950);
  assert.equal(s.cashMetrics.arrKes,35400);
  assert.equal(s.cashMetrics.grossMonthlyBurnKes,1050);
  assert.equal(s.cashMetrics.netMonthlyBurnKes,-1900);
  const ambiguous = parseStatementCsv([...source,'2026-02-04,unknown,-100,3700,3600'].join('\n'))!;
  assert.equal(ambiguous.cashMetrics.netMonthlyBurnKes,null);
  assert.equal(ambiguous.cashMetrics.unclassifiedDebitsKes,100);
});
test('Staff invitation verifies one new registration, preserving shared logins and excluding onboarding staff from pay runs', async () => {
  const db=setupFreshDb();
  const {stageEmployer,inviteStaff}=await import('../src/domain/staffRegistration.js');
  const {checkPassword}=await import('../src/domain/passwords.js');
  const {request}=await import('node:http');
  const server=createApp({skipSeed:true}).listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const port=(server.address() as {port:number}).port;
  const old={...process.env}, original=globalThis.fetch;
  const userRows=()=>db.prepare('SELECT * FROM users ORDER BY id').all();
  const users=userRows();
  const counts=()=>['internal_payroll_runs','salary_advances','internal_salary_advances','journals','payment_instructions','sessions','portal_access_grants']
    .map(table=>db.prepare('SELECT COUNT(*) n FROM '+table).get()!.n);
  const tokenAdmin=createSessionForUser('usr_admin_1');
  const before=counts();
  const call=async(step:string,body:object,host='staff.mkash.co.ke')=>{
    const r=await new Promise<import('node:http').IncomingMessage>((resolve,reject)=>{
      const q=request({hostname:'127.0.0.1',port,path:'/api/staff-setup/'+step,method:'POST',headers:{host,'Content-Type':'application/json'}},resolve);
      q.on('error',reject);q.end(JSON.stringify(body));
    });
    r.resume();
    return r.statusCode;
  };
  try {
    const hire={name:'Staff Applicant',nationalId:'81001003',phone:'0700000012',department:'Training',title:'Trainer',
      email:'faith@savannafiber.co.ke',grossCents:3500000};
    assert.throws(()=>stageEmployer(db,'Test Draft','Draft',[hire,hire]));
    assert.ok(!db.prepare("SELECT 1 FROM smes WHERE legal_name='Test Draft'").get());
    const {sme,registrations:[one,two]}=stageEmployer(db,'Test Draft','Draft',[hire,
      {...hire,nationalId:'81001004',phone:'0700000013',email:'client@ritchcapital.co.ke'}]);
    assert.deepEqual({...db.prepare('SELECT status,kyb_status,salary_advance_enabled FROM smes WHERE id=?').get(sme)},
      {status:'ONBOARDING',kyb_status:'PENDING',salary_advance_enabled:0});
    Object.assign(process.env,{MKASH_EMAIL_OTP_ENABLED:'true',RESEND_API_KEY:'re_onlyForLocalTests00000000',TILIL_API_KEY:'mock'});
    let token='',code='',sent='';
    globalThis.fetch=async(url,init)=>{
      const body=JSON.parse(String(init?.body));
      if(url==='https://api.resend.com/emails'){
        token=body.text.split('staff-setup#')[1].slice(0,64);
        assert.ok(!body.text.includes(hire.nationalId));
        return Response.json({id:'local-receipt'});
      }
      assert.equal(url,'https://api.tililtech.com/sms/v3/sendsms');
      sent=body.mobile;
      code=body.message.match(/[0-9]{6}/)[0];
      return Response.json({status_code:1000});
    };
    process.env.MKASH_POLICY_VERSION='';
    await inviteStaff(db,one.id);
    assert.equal(await call('code',{token,prior:true}),503);
    Object.assign(process.env,{MKASH_TERMS_URL:'https://example.org/terms',MKASH_DATA_POLICY_URL:'https://example.org/data',MKASH_POLICY_VERSION:'test1'});
    await assert.rejects(inviteStaff(db,one.id));
    assert.equal(await call('code',{token},'app.mkash.co.ke'),404);
    assert.equal(await call('code',{token}),200);
    assert.equal(sent,'254700000012');
    assert.equal(await call('code',{token}),429);
    const password='testOnly-Password-'+Date.now();
    const details={token,code,password,confirm:password,version:'test1',terms:true,policy:true};
    const {registrationHint}=await import('../src/domain/ussdServices.js');
    assert.match(registrationHint(db,'+254700000012',hire.nationalId)!,/Finish Staff setup/);
    assert.equal(registrationHint(db,'+254700000013',hire.nationalId),undefined);
    assert.equal(await call('complete',{...details,terms:false}),400);
    assert.equal(await call('complete',{...details,policy:false}),400);
    assert.equal(await call('complete',{...details,version:'expired'}),400);
    assert.equal(await call('complete',{...details,confirm:'mismatch'}),400);
    assert.equal(await call('complete',{...details,code:code==='000001'?'000002':'000001'}),400);
    assert.equal(await call('complete',details),200);
    assert.equal(await call('complete',details),410);
    const verified=db.prepare('SELECT * FROM staff_registrations WHERE id=?').get(one.id)!;
    assert.ok(verified.verified_at);
    const {loginUser}=await import('../src/domain/loginMfa.js');
    const staff=loginUser(db,hire.email,'EMPLOYEE')!;
    assert.ok(staff && checkPassword(password,staff.password_hash));
    assert.equal(staff.employee_id,verified.staff_id);
    const {registeredCaller}=await import('../src/domain/ussdServices.js');
    assert.equal(registeredCaller(db,staff.phone!,hire.nationalId),undefined);
    db.prepare(`INSERT INTO internal_staff_ussd_clearances(staff_id,registration_id,approved_at,approval_event_id)
      SELECT ?,?,CURRENT_TIMESTAMP,id FROM audit_events WHERE action='STAFF_ACCESS_ACTIVATED' AND entity_id=?`).run(verified.staff_id,one.id,staff.id);
    assert.equal(registeredCaller(db,staff.phone!,hire.nationalId)?.internal,true);
    assert.equal(registeredCaller(db,'+254700000013',hire.nationalId),undefined);
    db.prepare('UPDATE internal_staff_ussd_clearances SET revoked_at=CURRENT_TIMESTAMP WHERE staff_id=?').run(verified.staff_id);
    assert.equal(registeredCaller(db,staff.phone!,hire.nationalId),undefined);
    assert.equal(staff.email,hire.email);
    assert.equal(staff.must_change_password,0);
    assert.equal(loginUser(db,hire.phone,'EMPLOYEE')?.id,staff.id);
    assert.equal(loginUser(db,hire.phone,'ADMIN'),undefined);
    assert.equal(loginUser(db,hire.email,'CLIENT'),undefined);
    assert.equal(loginUser(db,'client@ritchcapital.co.ke','CLIENT')?.id,'usr_client_1');
    assert.equal(loginUser(db,'0700000013','EMPLOYEE'),undefined);
    assert.equal(verified.token_hash,null);
    await inviteStaff(db,two.id);
    // Rehearse the one-time migration on an invitation already delivered.
    const {SCHEMA_SQL}=await import('../src/db/schema.js');
    db.exec('DROP TABLE prior_staff_invites');
    db.exec(SCHEMA_SQL);
    const originalToken=token;
    process.env.MKASH_POLICY_VERSION='';
    assert.equal(await call('code',{token}),200);
    const {invitationDigest}=await import('../src/domain/staffRegistration.js');
    token='a'.repeat(64);
    db.prepare('UPDATE staff_registrations SET token_hash=? WHERE id=?').run(invitationDigest(token),two.id);
    db.exec(SCHEMA_SQL);
    assert.equal(await call('code',{token}),503);
    db.prepare('UPDATE staff_registrations SET token_hash=? WHERE id=?').run(invitationDigest(originalToken),two.id);
    token=originalToken;
    db.prepare('UPDATE staff_registrations SET expires_ms=0 WHERE id=?').run(two.id);
    assert.equal(await call('code',{token}),410);
    const response=await original('http://127.0.0.1:'+port+'/api/operations/internal-hr',{headers:{Authorization:'Bearer '+tokenAdmin}});
    const data=await response.json() as any;
    const added=data.staff.filter((s:any)=>s.status==='ONBOARDING');
    assert.equal(added.length,2);
    assert.ok(added.every((s:any)=>s.available_advance_cents===0 && !s.password_hash && !s.token_hash && !s.payout_account));
    assert.equal(added.find((s:any)=>s.staff_no===one.staffNo).registration_status,'Staff access enabled');
    assert.ok(!JSON.stringify(db.prepare("SELECT * FROM audit_events WHERE entity_type='STAFF_REGISTRATION'").all()).includes(password));
    assert.deepEqual(users,userRows().filter(u=>u.id!==staff.id));
    assert.deepEqual(counts(),before);
    const api=async(path:string,body?:object,bearer?:string)=>{
      const response=await original('http://127.0.0.1:'+port+'/api/'+path,{method:body?'POST':'GET',
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+(bearer||'')},body:body?JSON.stringify(body):undefined});
      const result=await response.json() as any;
      assert.equal(response.status,200,result.error);
      return result;
    };
    const portal='EMPLOYEE';
    const {challenge}=await api('auth/login',{portal,identifier:hire.email,password});
    await api('auth/mfa/send',{portal,challenge,method:'sms'});
    assert.equal(sent,'254700000012');
    const auth=await api('auth/mfa/verify',{portal,challenge,method:'sms',code});
    assert.equal(auth.user.employeeId,verified.staff_id);
    assert.equal((await api('auth/me',undefined,auth.token)).user.email,hire.email);
    const dashboard=await api('employee/me',undefined,auth.token);
    assert.equal(dashboard.employeeProfile.full_name,hire.name);
    assert.equal(dashboard.employeeProfile.employee_code,one.staffNo);
    assert.equal(dashboard.eligibility.eligible,false);
    assert.match(dashboard.eligibility.reasons[0],/Test Draft.*employer registration/);
    assert.deepEqual(dashboard.history,[]);
    assert.deepEqual(dashboard.snapshots,[]);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM staff_portal_access").get()!.n,1);
    db.prepare("UPDATE staff_registrations SET password_hash=?,token_hash=NULL,verified_at=CURRENT_TIMESTAMP WHERE id=?").run(staff.password_hash,two.id);
    createApp({skipSeed:true});createApp({skipSeed:true});
    assert.equal(db.prepare("SELECT COUNT(*) n FROM staff_portal_access").get()!.n,2);
    assert.equal(loginUser(db,'client@ritchcapital.co.ke','CLIENT')?.id,'usr_client_1');
    assert.equal(loginUser(db,'client@ritchcapital.co.ke','EMPLOYEE')?.phone,'+254700000013');
    assert.notEqual(loginUser(db,'client@ritchcapital.co.ke','EMPLOYEE')?.id,'usr_client_1');
    assert.equal(db.prepare("SELECT count(*) n FROM sme_employees WHERE sme_id=?").get(sme)!.n,0);
  }finally{
    globalThis.fetch=original;
    for(const key of ['MKASH_EMAIL_OTP_ENABLED','RESEND_API_KEY','TILIL_API_KEY','MKASH_TERMS_URL','MKASH_DATA_POLICY_URL','MKASH_POLICY_VERSION']){
      if(old[key]===undefined) delete process.env[key];else process.env[key]=old[key];
    }
    await new Promise<void>(ok=>server.close(()=>ok()));
  }
});

test('Labelled date conflicts survive model omissions and every finding cites actual source text', async () => {
  const previous = process.env.GROQ_API_KEY;
  const originalFetch = globalThis.fetch;
  try {
    process.env.GROQ_API_KEY = 'seed-test';
    globalThis.fetch = async () => Response.json({choices:[{message:{content:JSON.stringify({findings:[
      {kind:'field',label:'Issuer',quote:'Seed Services Ltd'}, {kind:'field',label:'Invented',quote:'No such source'}]})}}]});
    const check = (end: string) => reviewDocument(Buffer.from('Seed Services Ltd\nEffective: 1 February 2026\nEnd date: '+end),'text/plain','seed.txt');
    const result = await check('2026-01-01');
    const conflict = result.findings.find(f => f.label.startsWith('Date conflict'));
    assert.deepEqual(conflict?.sources,[{page:1,quote:'Effective: 1 February 2026'},{page:1,quote:'End date: 2026-01-01'}]);
    assert.equal(result.findings.some(f=>f.label==='Invented'),false);
    const splitMonth = await check('1 J anuary 2026');
    assert.equal(splitMonth.findings.find(f=>f.label.startsWith('Date conflict'))?.sources[1].quote,'End date: 1 January 2026');
    assert.equal((await check('01/03/2026')).findings.some(f=>f.kind==='concern'),false);
    assert.equal((await check('31/02/2026')).findings.some(f=>f.kind==='concern'),false);
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY=previous;
  }
});
test('SEC-SETTINGS: role names cannot smuggle SUPER_ADMIN, logins never auto-link, config keys stay in their sub-module', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  try {
    const superToken = createSessionForUser('usr_admin_1');
    const call = (path: string, method = 'GET', data?: object, token = superToken) =>
      fetch(base + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: data && JSON.stringify(data) });

    // A delegated user administrator who holds settings:roles and settings:profile, but not constants or rates.
    const roleRes = await call('/operations/settings/roles', 'POST', {
      name: 'User Administrator', capabilities: { can_view: true, can_add: true, can_edit: true, can_del: true },
    });
    assert.equal(roleRes.status, 201);
    const { role } = await roleRes.json() as { role: { id: string; code: string } };
    assert.equal((await call('/operations/settings/permissions', 'PUT', { roleId: role.id, items: [
      { moduleKey: 'settings', submoduleId: 'settings:roles', allowed: true },
      { moduleKey: 'settings', submoduleId: 'settings:profile', allowed: true },
      { moduleKey: 'settings', submoduleId: 'settings:constants', allowed: false },
      { moduleKey: 'settings', submoduleId: 'settings:rates-rules', allowed: false },
    ] })).status, 200);
    const mk = await call('/operations/settings/users', 'POST', {
      fullName: 'Delegated Admin', email: 'delegated.admin@example.invalid', portal: 'ADMIN', role: role.code, password: 'Delegated#2027',
    });
    assert.equal(mk.status, 201);
    const delegatedId = (await mk.json() as { user: { id: string } }).user.id;
    const delegated = createSessionForUser(delegatedId);

    // F1: "Super Admin" (the role's display name) resolves to the SUPER_ADMIN role and must be refused.
    for (const smuggled of ['Super Admin', 'super admin', ' SUPER_ADMIN ']) {
      const r = await call('/operations/settings/users', 'POST', {
        fullName: 'Escalation', email: `esc.${smuggled.trim().replace(/\s/g, '')}@example.invalid`, portal: 'ADMIN', role: smuggled, password: 'Escalate#2027',
      }, delegated);
      assert.equal(r.status, 403, `create with role "${smuggled}"`);
    }
    assert.equal(db.prepare("SELECT count(*) n FROM users WHERE email LIKE 'esc.%'").get()?.n, 0);
    assert.equal((await call('/operations/settings/users/' + delegatedId, 'PATCH', { role: 'Super Admin' }, delegated)).status, 403); // own role
    // Delegated admins may not provision anyone; only a Super Admin changes access.
    assert.equal((await call('/operations/settings/users', 'POST', {
      fullName: 'Plain Officer', email: 'plain.officer@example.invalid', portal: 'ADMIN', role: role.code, password: 'Officer#2027',
    }, delegated)).status, 403);
    const victim = await call('/operations/settings/users', 'POST', {
      fullName: 'Plain Officer', email: 'plain.officer@example.invalid', portal: 'ADMIN', role: role.code, password: 'Officer#2027',
    });
    assert.equal(victim.status, 201);
    const victimId = (await victim.json() as { user: { id: string } }).user.id;
    assert.equal((await call('/operations/settings/users/' + victimId, 'PATCH', { role: 'Super Admin' }, delegated)).status, 403);
    assert.notEqual(db.prepare('SELECT role_id FROM users WHERE id=?').get(victimId)?.role_id, 'rol_super_admin');
    // A super admin stored under the role name is still protected from delegated admins.
    const named = await call('/operations/settings/users', 'POST', {
      fullName: 'Named Super', email: 'named.super@example.invalid', portal: 'ADMIN', role: 'Super Admin', password: 'NamedSuper#2027',
    });
    assert.equal(named.status, 201);
    const namedId = (await named.json() as { user: { id: string; role: string } }).user.id;
    assert.equal(db.prepare('SELECT role FROM users WHERE id=?').get(namedId)?.role, 'SUPER_ADMIN');
    db.prepare("UPDATE users SET role='Super Admin' WHERE id=?").run(namedId);
    assert.equal((await call('/operations/settings/users/' + namedId, 'PATCH', { status: 'SUSPENDED' }, delegated)).status, 403);
    assert.equal((await call('/operations/settings/users/' + namedId, 'DELETE', undefined, delegated)).status, 403);

    // F4: no shared default password.
    assert.equal((await call('/operations/settings/users', 'POST', {
      fullName: 'No Password', email: 'no.password@example.invalid', portal: 'ADMIN', role: role.code,
    })).status, 400);

    // F3: borrower, employee and affiliate logins must name an existing record; nothing is picked for them.
    for (const portal of ['CLIENT', 'EMPLOYEE', 'AFFILIATE']) {
      const r = await call('/operations/settings/users', 'POST', {
        fullName: 'Unlinked ' + portal, email: `unlinked.${portal.toLowerCase()}@example.invalid`, portal, role: 'VIEWER', password: 'Unlinked#2027',
      });
      assert.equal(r.status, 400, portal + ' without a link');
      const bogus = await call('/operations/settings/users', 'POST', {
        fullName: 'Bogus ' + portal, email: `bogus.${portal.toLowerCase()}@example.invalid`, portal, role: 'VIEWER', password: 'Unlinked#2027',
        individualId: 'ind_missing', employeeId: 'emp_missing', affiliateId: 'aff_missing',
      });
      assert.equal(bogus.status, 400, portal + ' with a missing record');
    }
    const emp = await call('/operations/settings/users', 'POST', {
      fullName: 'Linked Employee', email: 'linked.employee@example.invalid', portal: 'EMPLOYEE', role: 'EMPLOYEE_BENEFICIARY',
      password: 'Linked#2027-QA', employeeId: 'emp_2', individualId: 'ind_1',
    });
    assert.equal(emp.status, 201);
    const empRow = db.prepare("SELECT employee_id, sme_id, individual_id FROM users WHERE email='linked.employee@example.invalid'").get() as any;
    assert.equal(empRow.employee_id, 'emp_2');
    assert.equal(empRow.sme_id, db.prepare("SELECT sme_id FROM sme_employees WHERE id='emp_2'").get()?.sme_id);
    assert.equal(empRow.individual_id, null);

    // F2: a profile-only editor cannot reach gateway secrets, constants or policy rules through PATCH /settings/:key.
    const before = db.prepare("SELECT value FROM config_register WHERE key='PF_AUTO_COLLECTION_ALLOWED'").get()?.value;
    assert.equal((await call('/operations/settings/PF_AUTO_COLLECTION_ALLOWED', 'PATCH', { value: 'TRUE' }, delegated)).status, 403);
    assert.equal((await call('/operations/settings/PF_AUTO_COLLECTION_ALLOWED', 'PATCH', { value: 'TRUE' })).status, 403); // protected even for super admin
    assert.equal(db.prepare("SELECT value FROM config_register WHERE key='PF_AUTO_COLLECTION_ALLOWED'").get()?.value, before);
    assert.equal((await call('/operations/settings/CONST_MPESA_SHORTCODE', 'PATCH', { value: '000000' }, delegated)).status, 403);
    assert.equal((await call('/operations/settings/CONST_EMAIL_PASSWORD', 'PATCH', { value: 'attacker' }, delegated)).status, 403);
    assert.equal((await call('/operations/settings/PF_MONTHLY_RATE_PCT', 'PATCH', { value: '1' }, delegated)).status, 403);
    assert.equal((await call('/operations/settings/PROFILE_ADDRESS', 'PATCH', { value: 'QA House' }, delegated)).status, 200);
    // Rates: single-key edits keep the cross-field rules of PUT /settings/rates-rules.
    assert.equal((await call('/operations/settings/AFF_YEAR1_MIN_BPS', 'PATCH', { value: '90' })).status, 400);

    // F6: the Tilil key can only be sent to Tilil over HTTPS.
    for (const tililApiUrl of ['https://evil.example.com/sms/v3/sendsms', 'http://api.tililtech.com/sms/v3/sendsms', 'https://tililtech.com.evil.io/x', 'not a url']) {
      assert.equal((await call('/operations/settings/constants', 'PUT', { tililApiUrl })).status, 400, tililApiUrl);
    }
    assert.equal((await call('/operations/settings/constants', 'PUT', { tililApiUrl: 'https://api.tililtech.com/sms/v3/sendsms' })).status, 200);
    assert.equal((await call('/operations/settings/constants', 'PUT', { darajaCallbackBaseUrl: 'http://app.example.com/api/mpesa' })).status, 400);
    assert.equal((await call('/operations/settings/constants', 'PUT', { darajaEnv: 'staging' })).status, 400);
  } finally {
    server.close();
  }
});

test('SEC-REGISTRATION: customer onboarding validates input, rejects duplicates and never leaks internals', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  try {
    const token = createSessionForUser('usr_admin_1');
    const call = (path: string, method = 'GET', data?: object | string) =>
      fetch(base + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: typeof data === 'string' ? data : data && JSON.stringify(data) });
    const person = { fullName: 'QA Borrower', nationalId: 'QA-ID-7788', phone: '0712000111', email: 'qa.borrower@example.invalid' };

    const ok = await call('/crm/individuals', 'POST', person);
    assert.equal(ok.status, 201);
    const dup = await call('/crm/individuals', 'POST', { ...person, nationalId: ' qa-id-7788 ', email: 'other@example.invalid' });
    assert.equal(dup.status, 409);
    assert.equal(db.prepare("SELECT count(*) n FROM individual_customers WHERE lower(national_id)='qa-id-7788'").get()?.n, 1);
    for (const bad of [{ ...person, nationalId: 'QA-2', fullName: { $ne: 1 } }, { ...person, nationalId: 'QA-3', phone: 12345 }, { ...person, nationalId: 'QA-4', phone: '999' }]) {
      const r = await call('/crm/individuals', 'POST', bad);
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    const badSme = await call('/crm/smes', 'POST', { advanceFeePct:'6.5',legalName: 'Phone QA', registrationNumber: 'QA-PH-1', kraPin: 'P000000009Q', sector: 'Services',
      county: 'Nairobi', address: 'QA Road', primaryContactName: 'QA', primaryContactPhone: 'not-a-phone',
      primaryContactEmail: 'phone.qa@example.invalid', nextPayrollDate: '2027-01-28' });
    assert.equal(badSme.status, 400);

    // Malformed bodies and unexpected failures answer in JSON, without stack traces or SQL.
    const malformed = await call('/crm/individuals', 'POST', '{"fullName":');
    assert.equal(malformed.status, 400);
    const text = await malformed.text();
    assert.doesNotMatch(text, /at |node_modules|SyntaxError|SQLITE/);
    assert.equal(JSON.parse(text).error, 'The request could not be read.');
  } finally {
    server.close();
  }
});

test('Customer 360 workforce keeps staff identifiers separate, audits reveals and restricts employer branch links', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/crm';
    const token = createSessionForUser('usr_admin_1');
    const call = (path: string, data?: object, method = data ? 'PATCH' : 'GET') =>
      fetch(base + path, {method, headers:{Authorization:'Bearer ' + token,'Content-Type':'application/json'},body:data && JSON.stringify(data)});
    const read = async () => (await (await call('/smes/sme_1/360')).json() as any).employees;
    const original = db.prepare("SELECT * FROM sme_employees WHERE id='emp_1'").get()!;
    const roster = await read();
    assert.equal(roster.length, db.prepare("SELECT count(*) n FROM sme_employees WHERE sme_id='sme_1'").get()?.n);
    const row = roster.find((e:any)=>e.id==='emp_1');
    for (const key of ['employee_code','full_name','phone','net_salary_cents']) assert.equal(row[key],original[key]);
    assert.equal(row.national_id,'****'+String(original.national_id).slice(-4));
    assert.equal(row.branch_id,null);
    const reveal = '/national-id/employee/emp_1?smeId=';
    assert.equal((await call(reveal+'sme_2')).status,404);
    const result = await call(reveal+'sme_1');
    assert.equal(result.headers.get('cache-control'),'no-store');
    assert.equal((await result.json() as any).nationalId,original.national_id);
    const path = '/smes/sme_1/employees/emp_1/branch';
    const link = {branchId:'br_1',previousBranchId:null};
    assert.equal((await call(path,{...link,branchId:'br_2'})).status,400);
    assert.equal((await call(path.replace('emp_1','emp_6'),link)).status,404);
    assert.equal((await call(path,link)).status,200);
    assert.equal((await call(path,link)).status,409);
    assert.equal((await call('/branches/br_1',undefined,'DELETE')).status,409);
    const updated = (await read()).find((e:any)=>e.id==='emp_1');
    assert.equal(updated.branch_name,db.prepare("SELECT branch_name FROM sme_branches WHERE id='br_1'").get()?.branch_name);
    assert.equal((await call(path,{branchId:null,previousBranchId:'br_1'})).status,200);
    assert.equal((await read()).find((e:any)=>e.id==='emp_1').branch_id,null);
    assert.deepEqual(db.prepare("SELECT * FROM sme_employees WHERE id='emp_1'").get(),original);
    const audit = db.prepare("SELECT * FROM audit_events WHERE actor_user_id='usr_admin_1' AND sme_id='sme_1' AND entity_id='emp_1' AND action IN ('NATIONAL_ID_REVEALED','EMPLOYEE_BRANCH_CHANGED')").all();
    assert.equal(audit.length,3);
    assert.ok(!JSON.stringify(audit).includes(String(original.national_id)));
  } finally { server.close(); }
});

test('SEC-LIVE-REVIEW: IDs masked with audited reveal, one password policy, real KYC files, safe upload names, guarded permissions', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  try {
    const token = createSessionForUser('usr_admin_1');
    const call = (path: string, method = 'GET', data?: object) =>
      fetch(base + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: data && JSON.stringify(data) });
    const fullInd = String(db.prepare("SELECT national_id FROM individual_customers WHERE id='ind_1'").get()?.national_id);
    const fullDir = String(db.prepare("SELECT national_id FROM directors_signatories WHERE id='dir_1'").get()?.national_id);

    // 1. Registration and KYC reads never carry a full national ID.
    for (const path of ['/crm/customers', '/crm/kyc', '/crm/individuals/ind_1/360', '/crm/smes/sme_1/360']) {
      const text = await (await call(path)).text();
      assert.ok(!text.includes(fullInd) && !text.includes(fullDir), path + ' leaks a national ID');
    }
    const customers = await (await call('/crm/customers')).json() as any;
    assert.equal(customers.individuals.find((i: any) => i.id === 'ind_1').national_id, '****' + fullInd.slice(-4));
    // The reveal endpoint returns the full value and records who looked.
    const revealed = await (await call('/crm/national-id/director/dir_1')).json() as { nationalId: string };
    assert.equal(revealed.nationalId, fullDir);
    assert.equal(db.prepare("SELECT count(*) n FROM audit_events WHERE action='NATIONAL_ID_REVEALED' AND entity_id='dir_1' AND actor_user_id='usr_admin_1'").get()?.n, 1);
    assert.equal((await call('/crm/national-id/sme/sme_1')).status, 400);
    // Saving an edit that echoes the masked value keeps the real ID.
    assert.equal((await call('/crm/directors/dir_1', 'PATCH', { nationalId: '****' + fullDir.slice(-4), capacity: 'DIRECTOR' })).status, 200);
    assert.equal(db.prepare("SELECT national_id FROM directors_signatories WHERE id='dir_1'").get()?.national_id, fullDir);

    // 4. One password policy: 8+ characters with upper and lower case, a number and a special character, checked untrimmed, never the login email.
    const person = (n: number, portalPassword: string) => call('/crm/individuals', 'POST', {
      fullName: 'Policy ' + n, nationalId: 'POL-' + n, phone: '0712000' + (100 + n), email: `policy${n}@example.invalid`, createPortalUser: true, portalPassword });
    for (const [n, weak] of [[1, 'Sho#t27'], [10, 'lower#case27'], [11, 'UPPER#CASE27'], [12, 'NoNumber#here'], [13, 'NoSpecial2027'], [2, ' Padded#Password1 '], [3, 'aaaaaaaaaaaaaa'], [4, 'policy4@example.invalid']] as const)
      assert.equal((await person(n, weak)).status, 400, weak);
    assert.equal((await person(5, 'Str#ng27')).status, 201, 'eight characters are enough');
    assert.equal((await call('/operations/settings/users/usr_credit_1', 'PATCH', { password: 'Sho#t27' })).status, 400);

    // 8. KYC documents need a real file from every portal, and only intact originals can be verified.
    const kyc = { subjectType: 'SME', subjectId: 'sme_1', docType: 'CR12', title: 'CR12', fileName: 'cr12.pdf' };
    assert.equal((await call('/crm/kyc/documents', 'POST', kyc)).status, 400);
    const legacy = db.prepare("SELECT id FROM documents WHERE subject_type IN ('SME','INDIVIDUAL') AND id NOT IN (SELECT document_id FROM kyc_document_files) LIMIT 1").get();
    if (legacy) {
      db.prepare("UPDATE documents SET status='PENDING', uploaded_by='usr_credit_1' WHERE id=?").run(legacy.id);
      assert.equal((await call('/crm/kyc/documents/' + legacy.id + '/verify', 'POST', { status: 'VERIFIED' })).status, 409);
    }

    // 6. Collateral file names keep only a safe final segment.
    const att = await call('/credit/assets/ast_1/documents', 'POST', {
      docType: 'VALUATION_REPORT', title: 'Traversal probe', fileName: '..\\..\\../../tmp/kycpoc\u0000.txt',
      fileBase64: Buffer.from('probe').toString('base64') });
    assert.equal(att.status, 201);
    const { document } = await att.json() as { document: { file_name: string } };
    assert.equal(document.file_name, 'kycpoc.txt');

    // 7. Permission changes are audited item by item, and nobody edits their own role's permissions.
    const role = (await (await call('/operations/settings/roles', 'POST', { name: 'Audit QA', capabilities: { can_view: true } })).json() as any).role;
    assert.equal((await call('/operations/settings/permissions', 'PUT', { roleId: role.id, items: [{ moduleKey: 'registration', submoduleId: 'registration:smes', allowed: true }] })).status, 200);
    const audit = db.prepare("SELECT after_json FROM audit_events WHERE action='PERMISSIONS_UPDATED' AND entity_id=? ORDER BY rowid DESC LIMIT 1").get(role.id);
    assert.deepEqual(JSON.parse(String(audit?.after_json)).changes, [{ submoduleId: 'registration:smes', before: false, after: true }]);
    assert.equal((await call('/operations/settings/permissions', 'PUT', { roleId: role.id, userId: 'usr_admin_1', items: [{ moduleKey: 'registration', submoduleId: 'registration:smes', allowed: true }] })).status, 404); // an override must target a member of the role; self-edits are refused as well

    // 12. Persona preview is withheld in production unless explicitly enabled.
    const env = process.env.NODE_ENV;
    try {
      const { resolveUserAccess, isSubmoduleAllowed } = await import('../src/domain/rbac.js');
      process.env.NODE_ENV = 'production';
      const access = resolveUserAccess(db, { id: 'usr_admin_1', portal: 'ADMIN', role: 'SUPER_ADMIN' });
      assert.ok(!access.allowedSubmodules.some((id: string) => id.startsWith('testing-dashboard')));
      assert.equal(isSubmoduleAllowed(access, 'testing-dashboard:preview'), false);
      process.env.MKASH_ENABLE_PERSONA_PREVIEW = 'true';
      assert.equal(isSubmoduleAllowed(access, 'testing-dashboard:preview'), true);
    } finally {
      process.env.NODE_ENV = env;
      delete process.env.MKASH_ENABLE_PERSONA_PREVIEW;
    }
  } finally {
    server.close();
  }
});

test('SEC-LOGIN: forged forwarding headers cannot dodge the per-IP limit, and unknown accounts cost the same as wrong passwords', async () => {
  setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/auth/login`;
  const login = (identifier: string, headers: Record<string, string> = {}) => fetch(base, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ identifier, password: 'Wrong#Password1' }) });
  try {
    // Timing: an unknown account must not answer noticeably faster than a real one with a wrong password.
    await login('warmup@example.invalid');
    const time = async (id: string) => { const t = performance.now(); await login(id, { 'X-Real-IP': '203.0.113.250' }); return performance.now() - t; };
    let known = 0, unknown = 0;
    for (let i = 0; i < 3; i++) { known += await time('admin@ritchcapital.co.ke'); unknown += await time(`nobody${i}@example.invalid`); }
    assert.ok(unknown > known * 0.5, `unknown ${unknown.toFixed(0)}ms vs known ${known.toFixed(0)}ms`);

    // Per-IP limit: 100 attempts a minute. One real attempt, then the bucket is filled directly
    // (100 scrypt checks would outlast the one-minute window). Rotating X-Forwarded-For changes nothing.
    assert.equal((await login('spray0@example.invalid', { 'X-Real-IP': '198.51.100.7', 'X-Forwarded-For': '10.0.0.1' })).status, 401);
    for (let i = 0; i < 99; i++) limited(getDb(), 'ip:198.51.100.7', 100, 60000);
    for (const forged of ['10.0.1.1', '198.51.100.99', '127.0.0.1'])
      assert.equal((await login('spray1@example.invalid', { 'X-Real-IP': '198.51.100.7', 'X-Forwarded-For': forged })).status, 429);
    // A different client address still gets through.
    assert.equal((await login('fresh@example.invalid', { 'X-Real-IP': '198.51.100.8' })).status, 401);
  } finally {
    server.close();
  }
});

test('SEC-CRM: only Convert wins an opportunity, converted records stay closed, and CRM inputs are checked', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  try {
    const token = createSessionForUser('usr_admin_1');
    const call = (path: string, method = 'GET', data?: object) =>
      fetch(base + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: data && JSON.stringify(data) });
    const applications = () => Number(db.prepare('SELECT COUNT(*) AS c FROM credit_applications').get()?.c);

    // 1. Opportunities: WON only through Convert; a converted opportunity cannot be reopened and converted again.
    const bad = { title: 'Fibre expansion', productFamily: 'WORKING_CAPITAL', proposedAmountKes: 500000, smeId: 'sme_1' };
    assert.equal((await call('/crm/opportunities', 'POST', { ...bad, stage: 'WON' })).status, 400);
    assert.equal((await call('/crm/opportunities', 'POST', { ...bad, productFamily: 'CRYPTO_LOAN' })).status, 400);
    assert.equal((await call('/crm/opportunities', 'POST', { ...bad, expectedCloseDate: '31/12/2026' })).status, 400);
    const created = await call('/crm/opportunities', 'POST', bad);
    assert.equal(created.status, 201);
    const { opportunity } = await created.json() as { opportunity: { id: string; expected_close_date: string } };
    assert.equal(opportunity.expected_close_date, addCalendarDaysISO(todayNairobiISO(), 90));
    assert.equal((await call(`/crm/opportunities/${opportunity.id}`, 'PATCH', { stage: 'WON' })).status, 409);
    const before = applications();
    const converted = await call(`/crm/opportunities/${opportunity.id}/convert`, 'POST');
    assert.equal(converted.status, 201);
    const { application } = await converted.json() as { application: { application_no: string } };
    assert.ok(application.application_no.startsWith(`APP-${todayNairobiISO().slice(0, 4)}-`));
    assert.equal((await call(`/crm/opportunities/${opportunity.id}`, 'PATCH', { stage: 'DISCOVERY' })).status, 409);
    assert.equal((await call(`/crm/opportunities/${opportunity.id}/convert`, 'POST')).status, 400);
    assert.equal(applications(), before + 1);

    // 2. Leads: phone, email, options and active partners are checked.
    const lead = { leadType: 'SME', businessOrName: 'Garissa Solar Co', contactName: 'Amina Hassan', phone: '0712 345 678', productInterest: 'WORKING_CAPITAL', source: 'DIRECT' };
    assert.equal((await call('/crm/leads', 'POST', { ...lead, phone: '12345' })).status, 400);
    assert.equal((await call('/crm/leads', 'POST', { ...lead, email: 'not-an-email' })).status, 400);
    assert.equal((await call('/crm/leads', 'POST', { ...lead, productInterest: 'ANYTHING' })).status, 400);
    assert.equal((await call('/crm/leads', 'POST', { ...lead, leadType: 'ALIEN' })).status, 400);
    assert.equal((await call('/crm/leads', 'POST', { ...lead, businessOrName: { $gt: '' } })).status, 400);
    db.prepare("UPDATE affiliates SET status='PAUSED' WHERE id='aff_1'").run();
    assert.equal((await call('/crm/leads', 'POST', { ...lead, affiliateId: 'aff_1' })).status, 404);
    const code = String(db.prepare("SELECT affiliate_code FROM affiliates WHERE id='aff_1'").get()?.affiliate_code);
    const viaCode = await call('/crm/leads', 'POST', { ...lead, referralCode: code });
    assert.equal(viaCode.status, 201);
    assert.equal((await viaCode.json() as { lead: { affiliate_id: string | null } }).lead.affiliate_id, null);
    db.prepare("UPDATE affiliates SET status='ACTIVE' WHERE id='aff_1'").run();

    // 3. A converted lead is final, so its campaign's conversion count cannot be pumped.
    const cmp = await (await call('/crm/campaigns', 'POST', { name: 'Coast radio', channel: 'RADIO' })).json() as { campaign: { id: string } };
    const made = await call('/crm/leads', 'POST', { ...lead, campaignId: cmp.campaign.id });
    assert.equal(made.status, 201);
    const madeLead = (await made.json() as { lead: { id: string; phone: string } }).lead;
    assert.equal(madeLead.phone, validateKenyanPhone('0712 345 678'));
    assert.equal((await call(`/crm/leads/${madeLead.id}/status`, 'PATCH', { status: 'CONVERTED' })).status, 200);
    assert.equal((await call(`/crm/leads/${madeLead.id}/status`, 'PATCH', { status: 'NEW' })).status, 409);
    assert.equal((await call(`/crm/leads/${madeLead.id}/status`, 'PATCH', { status: 'CONVERTED' })).status, 200);
    assert.equal(Number(db.prepare('SELECT conversions_count AS c FROM campaigns WHERE id=?').get(cmp.campaign.id)?.c), 1);
    await call(`/crm/campaigns/${cmp.campaign.id}/status`, 'PATCH', { status: 'COMPLETED' });
    assert.equal((await call('/crm/leads', 'POST', { ...lead, campaignId: cmp.campaign.id })).status, 404);

    // 4. Timeline entries: known targets, real dates, bounded text.
    const act = { entityType: 'SME', entityId: 'sme_1', activityType: 'CALL', subject: 'Check-in', summary: 'Discussed limits' };
    assert.equal((await call('/crm/activities', 'POST', { ...act, entityType: 'USER' })).status, 400);
    assert.equal((await call('/crm/activities', 'POST', { ...act, dueDate: 'tomorrow' })).status, 400);
    assert.equal((await call('/crm/activities', 'POST', { ...act, subject: 'x'.repeat(201) })).status, 400);
    assert.equal((await call('/crm/activities', 'POST', { ...act, dueDate: '2027-01-15' })).status, 201);
  } finally {
    server.close();
  }
});

test('SEC-CREDIT: uploads cannot run as pages, decided applications are frozen, and submissions are not self-graded', async () => {
  const db = setupFreshDb();
  const previousKey = process.env.GROQ_API_KEY;
  delete process.env.GROQ_API_KEY; // no live AI calls from this test
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  try {
    const token = createSessionForUser('usr_admin_1');
    const call = (path: string, method = 'GET', data?: object) =>
      fetch(base + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: data && JSON.stringify(data) });
    const b64 = (text: string) => Buffer.from(text).toString('base64');

    // 1. Product pick-list carries no full national IDs or phones.
    const products = await (await call('/credit/products')).json() as { individuals: Array<{ national_id: string; phone?: string }> };
    assert.ok(products.individuals.length > 0);
    for (const person of products.individuals) {
      assert.match(person.national_id, /^\*{4}.{0,4}$/);
      assert.equal(person.phone, undefined);
    }

    // 2. Submissions: amounts must be positive and within the maximum, current-year number, no grade from self-reported figures.
    const apply = { productFamily: 'WORKING_CAPITAL', borrowerType: 'SME', borrowerId: 'sme_1', requestedAmountKes: 1_000_000,
      purpose: 'Stock for Q1', monthlyRevenueKes: 9_000_000, monthlyExpenseKes: 1 };
    assert.equal((await call('/credit/applications', 'POST', { ...apply, requestedAmountKes: 0 })).status, 400);
    assert.equal((await call('/credit/applications', 'POST', { ...apply, requestedAmountKes: 50_000_001 })).status, 400);
    assert.equal((await call('/credit/applications', 'POST', { ...apply, purpose: { toString: 1 } })).status, 400);
    const made = await call('/credit/applications', 'POST', apply);
    assert.equal(made.status, 201);
    const { application } = await made.json() as { application: { id: string; application_no: string; risk_score: number | null; risk_grade: string | null; affordability_status: string } };
    assert.ok(application.application_no.startsWith(`APP-${todayNairobiISO().slice(0, 4)}-`));
    assert.equal(application.risk_score, null);
    assert.equal(application.risk_grade, null);
    assert.equal(application.affordability_status, 'PENDING');
    const appPath = `/credit/applications/${application.id}`;
    // With no verified evidence the scorecard draft is provisional and low-confidence, never a strong score.
    const draft = await (await call(`${appPath}/scorecard`)).json() as { currentVersion: number; scorecard: { is_provisional: boolean; data_confidence: { score: number } } };
    assert.equal(draft.currentVersion, 0);
    assert.equal(draft.scorecard.is_provisional, true);
    assert.ok(draft.scorecard.data_confidence.score < 40, String(draft.scorecard.data_confidence.score));

    // 3. Risk documents: the server picks the type; only PDFs and images open inline, and never as a page.
    const upload = (fileName: string, text: string, mimeType?: string) =>
      call(`${appPath}/documents`, 'POST', { docCategory: 'OTHER', title: 'Evidence', fileName, mimeType, contentBase64: b64(text) });
    assert.equal((await upload('evil.html', '<script>alert(1)</script>', 'text/html')).status, 400);
    const disguised = await upload('notes.txt', '<script>alert(1)</script>', 'text/html');
    assert.equal(disguised.status, 201);
    const txtDoc = (await disguised.json() as { document: { id: string; mime_type: string } }).document;
    assert.equal(txtDoc.mime_type, 'text/plain');
    const served = await call(`${appPath}/documents/${txtDoc.id}/file`);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'application/octet-stream');
    assert.match(String(served.headers.get('content-disposition')), /^attachment;/);
    assert.match(String(served.headers.get('content-security-policy')), /sandbox/);
    const pdf = await upload('statement.pdf', '%PDF-1.4\n%%EOF');
    const pdfDoc = (await pdf.json() as { document: { id: string } }).document;
    const pdfServed = await call(`${appPath}/documents/${pdfDoc.id}/file`);
    assert.match(String(pdfServed.headers.get('content-type')), /^application\/pdf/);
    assert.match(String(pdfServed.headers.get('content-disposition')), /^inline;/);

    // 4. Overrides are audited; verified evidence cannot be deleted.
    const override = await call(`${appPath}/scorecard/override`, 'POST', { factorCode: 'DSCR', correctedValue: '1.4', reasonCode: 'STATEMENT_ERROR', rationale: 'Bank statement re-read' });
    assert.equal(override.status, 201);
    assert.ok(db.prepare("SELECT 1 FROM audit_events WHERE action='SCORECARD_OVERRIDE_RECORDED' AND entity_id=?").get(application.id));
    assert.equal((await call(`${appPath}/scorecard/override`, 'POST', { factorCode: 'DSCR', correctedValue: '1.4', reasonCode: 'X', rationale: 'y', assessmentVersion: 99 })).status, 404);
    const checker = checkerToken();
    assert.equal((await fetch(base + `${appPath}/documents/${pdfDoc.id}/review`, { method: 'PATCH', headers: { Authorization: 'Bearer ' + checker, 'Content-Type': 'application/json' }, body: JSON.stringify({ reviewStatus: 'VERIFIED' }) })).status, 200);
    assert.equal((await call(`${appPath}/documents/${pdfDoc.id}`, 'DELETE')).status, 409);

    // 5. Once decided, the scorecard, overrides and evidence are frozen.
    assert.equal((await call(`${appPath}/decide`, 'POST', { decision: 'DECLINE', rationale: 'Outside appetite' })).status, 200);
    assert.equal((await call(`${appPath}/scorecard`, 'POST', { inputs: { monthlyOperatingRevenueKes: 1, monthlyOperatingExpenseKes: 0, existingMonthlyDebtServiceKes: 0, proposedMonthlyInstalmentKes: 0, statementCoverageMonths: 12 } })).status, 409);
    assert.equal((await call(`${appPath}/scorecard/override`, 'POST', { factorCode: 'DSCR', correctedValue: '9', reasonCode: 'X', rationale: 'late change' })).status, 409);
    assert.equal((await upload('late.pdf', '%PDF-1.4\n%%EOF')).status, 409);
    assert.equal((await fetch(base + `${appPath}/documents/${txtDoc.id}/review`, { method: 'PATCH', headers: { Authorization: 'Bearer ' + checker, 'Content-Type': 'application/json' }, body: JSON.stringify({ reviewStatus: 'VERIFIED' }) })).status, 409);
    assert.equal((await call(`${appPath}/documents/${txtDoc.id}`, 'DELETE')).status, 409);
  } finally {
    server.close();
    if (previousKey !== undefined) process.env.GROQ_API_KEY = previousKey;
  }
});

test('SEC-FACILITIES: four eyes on approval, disbursement needs bank evidence, honest schedules, and write-off needs arrears', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  try {
    const as = (userId: string) => {
      const token = createSessionForUser(userId);
      return (path: string, method = 'GET', data?: object) =>
        fetch(base + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: data && JSON.stringify(data) });
    };
    const admin = as('usr_admin_1');
    const credit = as('usr_credit_1');
    const today = todayNairobiISO();

    // 1. The submitter cannot approve their own application on any path; someone else can.
    const made = await (await admin('/credit/applications', 'POST', { productFamily: 'WORKING_CAPITAL', borrowerType: 'SME', borrowerId: 'sme_1', requestedAmountKes: 300000, purpose: 'Four-eyes check' })).json() as { application: { id: string; borrower_name: string } };
    const decide = (call: typeof admin, body: object) => call(`/credit/applications/${made.application.id}/decide`, 'POST', { rationale: 'QA', ...body });
    assert.equal((await decide(admin, { decision: 'APPROVE', disburseImmediately: false })).status, 403);
    assert.equal((await decide(admin, { decision: 'CONDITIONALLY_APPROVE' })).status, 403);

    // 2. A bank line named at approval must exist; a made-up reference is never booked.
    assert.equal((await decide(credit, { decision: 'APPROVE', statementRef: 'RTGS-INVENTED' })).status, 400);
    db.prepare(`INSERT INTO reconciliation_entries (id,statement_ref,channel,direction,value_date,counterparty,amount_cents,match_status,created_at)
      VALUES ('qa_out_1','QA-BANK-OUT-1','BANK_TRANSFER','OUTBOUND',?,?,?,'UNMATCHED',?)`).run(today, made.application.borrower_name, kesToCents(294000), today); // after the 2% processing fee
    const approved = await decide(credit, { decision: 'APPROVE', statementRef: 'QA-BANK-OUT-1' });
    assert.equal(approved.status, 200);
    const { facility } = await approved.json() as { facility: { id: string; facility_no: string } };
    assert.ok(facility.facility_no.includes(`-${today.slice(0, 4)}-`));
    const payout = db.prepare("SELECT provider_ref FROM payment_instructions WHERE source_type='FACILITY_DISBURSEMENT' AND source_id=?").get(facility.id);
    assert.equal(payout?.provider_ref, 'QA-BANK-OUT-1');

    // 3. A matured revolving line cannot be drawn; restructures must move maturity into the future.
    db.prepare("UPDATE facilities SET structure='REVOLVING', maturity_date=? WHERE id='fac_wc_1'").run(addCalendarDaysISO(today, -1));
    const draw = await admin('/credit/facilities/fac_wc_1/drawdown', 'POST', { amountKes: 1000, statementRef: 'X' });
    assert.equal(draw.status, 400);
    assert.match((await draw.json() as { error: string }).error, /matured/);
    assert.equal((await admin('/credit/facilities/fac_wc_1/restructure', 'POST', { newMaturityDate: addCalendarDaysISO(today, -5), reason: 'Backdate' })).status, 400);
    db.prepare("UPDATE facilities SET days_past_due=45 WHERE id='fac_wc_1'").run();
    assert.equal((await admin('/credit/facilities/fac_wc_1/restructure', 'POST', { newMaturityDate: addCalendarDaysISO(today, 180), reason: 'Seasonal cash flow' })).status, 200);
    const restructureAudit = db.prepare("SELECT before_json FROM audit_events WHERE action='FACILITY_RESTRUCTURED' AND entity_id='fac_wc_1'").get();
    assert.equal(JSON.parse(String(restructureAudit?.before_json)).daysPastDue, 45);

    // 4. Schedules: paid rows are the cleared receipts; a zero-rate facility shows no interest.
    const sched = await (await admin('/credit/facilities/fac_ind_1/schedule')).json() as { summary: { paidInstalments: number }; instalments: Array<{ status: string; paidCents: number; dueDate: string }> };
    const cleared = db.prepare("SELECT value_date, amount_cents FROM payment_receipts WHERE facility_id='fac_ind_1' AND clearing_status='CLEARED' ORDER BY value_date, created_at").all();
    const paidRows = sched.instalments.filter((row) => row.status === 'PAID');
    assert.equal(sched.summary.paidInstalments, cleared.length);
    assert.deepEqual(paidRows.map((row) => row.paidCents), cleared.map((row) => Number(row.amount_cents)));
    db.prepare("UPDATE facilities SET interest_rate_bps=0, accrued_interest_fees_cents=0 WHERE id='fac_ind_1'").run();
    const zero = await (await admin('/credit/facilities/fac_ind_1/schedule')).json() as { instalments: Array<{ status: string; interestCents: number }> };
    assert.ok(zero.instalments.filter((row) => row.status !== 'PAID').every((row) => row.interestCents === 0));

    // 5. Write-off needs real arrears (90+ days by default) and returns no ledger dump.
    db.prepare("UPDATE facilities SET days_past_due=10 WHERE id='fac_ind_1'").run();
    assert.equal((await admin('/credit/facilities/fac_ind_1/write-off', 'POST', { reason: 'Performing loan' })).status, 409);
    db.prepare("UPDATE facilities SET days_past_due=120 WHERE id='fac_ind_1'").run();
    const wo = await admin('/credit/facilities/fac_ind_1/write-off', 'POST', { reason: 'Committee approval after 120 days' });
    assert.equal(wo.status, 200);
    assert.equal((await wo.json() as { trialBalance?: unknown }).trialBalance, undefined);

    // 6. Repayment capture rejects non-text identifiers instead of crashing.
    assert.equal((await admin('/sme/repayments/manual', 'POST', { facilityId: { $ne: '' }, channel: 'MPESA', externalRef: 'X', amountKes: 10 })).status, 400);
    assert.equal((await admin('/sme/repayments/manual', 'POST', { facilityId: 'fac_wc_1', channel: 'MPESA', externalRef: ['X'], amountKes: 10 })).status, 400);
  } finally {
    server.close();
  }
});

test('SEC-PRICING: product pricing changes need a second approver before they take effect', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  try {
    const as = (userId: string) => {
      const token = createSessionForUser(userId);
      return (path: string, method = 'GET', data?: object) =>
        fetch(base + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: data && JSON.stringify(data) });
    };
    const maker = as('usr_admin_1');
    const checker = as('usr_credit_1');
    const product = () => ({ ...(db.prepare("SELECT version, interest_rate_bps FROM products WHERE id='prd_pf'").get() as { version: number; interest_rate_bps: number }) });
    const before = product();

    assert.equal((await maker('/credit/products/prd_pf/pricing', 'PATCH', { interestRateBps: 400 })).status, 400); // reason required
    const asked = await maker('/credit/products/prd_pf/pricing', 'PATCH', { interestRateBps: 400, reason: 'Funding cost up' });
    assert.equal(asked.status, 202);
    const { request } = await asked.json() as { request: { id: string; status: string } };
    assert.equal(request.status, 'PENDING');
    assert.deepEqual(product(), before); // nothing changes yet
    assert.equal((await maker('/credit/products/prd_pf/pricing', 'PATCH', { interestRateBps: 450, reason: 'Again' })).status, 409);

    const decidePath = `/credit/products/pricing-requests/${request.id}/decide`;
    assert.equal((await maker(decidePath, 'POST', { decision: 'APPROVE' })).status, 403); // own request
    const listed = await (await checker('/credit/products')).json() as { pricingRequests: Array<{ id: string; status: string }> };
    assert.ok(listed.pricingRequests.some((r) => r.id === request.id && r.status === 'PENDING'));
    assert.equal((await checker(decidePath, 'POST', { decision: 'APPROVE' })).status, 200);
    assert.deepEqual(product(), { version: before.version + 1, interest_rate_bps: 400 });
    assert.equal((await checker(decidePath, 'POST', { decision: 'APPROVE' })).status, 404); // already decided
    assert.ok(db.prepare("SELECT 1 FROM audit_events WHERE action='PRODUCT_PRICING_VERSIONED' AND entity_id='prd_pf' AND reason LIKE '%approved by usr_credit_1%'").get());

    // Rejection leaves the product untouched; a request made against an older version is withdrawn.
    const second = await (await maker('/credit/products/prd_pf/pricing', 'PATCH', { feeBps: 300, reason: 'Fee review' })).json() as { request: { id: string } };
    assert.equal((await checker(`/credit/products/pricing-requests/${second.request.id}/decide`, 'POST', { decision: 'REJECT', note: 'Not now' })).status, 200);
    assert.equal(product().version, before.version + 1);
    const third = await (await maker('/credit/products/prd_pf/pricing', 'PATCH', { feeBps: 275, reason: 'Fee review 2' })).json() as { request: { id: string } };
    db.prepare("UPDATE products SET version = version + 1 WHERE id='prd_pf'").run();
    assert.equal((await checker(`/credit/products/pricing-requests/${third.request.id}/decide`, 'POST', { decision: 'APPROVE' })).status, 409);
  } finally {
    server.close();
  }
});

test('SEC-PAYROLL: batches cannot pay above the approved roster salary; remittance input is bounded; advance list masks IDs', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const call = (token: string, route: string, body?: unknown) => fetch(base + route, {
    method: body === undefined ? 'GET' : 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    const employer = createSessionForUser('usr_sme1_app');
    const admin = createSessionForUser('usr_admin_1');
    const rosterCents = Number(db.prepare(`SELECT ns.net_salary_cents FROM net_salary_snapshots ns
      JOIN employee_roster_periods rp ON rp.id=ns.roster_period_id WHERE ns.employee_id='emp_2' AND rp.status='CONFIRMED'
      ORDER BY ns.period_label DESC, ns.created_at DESC LIMIT 1`).get()?.net_salary_cents);
    assert.ok(rosterCents > 0);
    const draft = (kes: number) => ({ facilityId: 'fac_pf_1', periodLabel: '2026-12', lines: [{ employeeId: 'emp_2', netSalaryKes: kes }] });
    const over = await call(employer, '/sme/payroll-batches', draft(rosterCents / 100 + 1));
    assert.equal(over.status, 400);
    assert.match((await over.json() as { error: string }).error, /above the approved roster amount/);
    assert.equal((await call(employer, '/sme/payroll-batches', draft(rosterCents / 100))).status, 201);

    assert.equal((await call(admin,'/sme/salary-advances/remit',{smeId:'sme_1',advanceIds:['sa_seed_1'],externalRef:'DIRECT'})).status,403);
    const remit = (body: object) => call(employer, '/sme/salary-advances/remit', { smeId: 'sme_1', channel: 'BANK_TRANSFER', ...body });
    assert.equal((await remit({ advanceIds: Array.from({ length: 501 }, (_, i) => 'sa_' + i), externalRef: 'REF' })).status, 400);
    assert.equal((await remit({ advanceIds: ['sa_1'], externalRef: 'R'.repeat(81) })).status, 400);

    const { rows } = await (await call(admin, '/crm/advance-transactions')).json() as { rows: Array<{ national_id: string | null }> };
    assert.ok(rows.length > 0);
    assert.ok(rows.every((r) => r.national_id === null || /^\*{4}.{0,4}$/.test(r.national_id)));
  } finally {
    server.close();
  }
});

test('SEC-PAYMENTS: self-keyed statements are not evidence, makers cannot approve their own records, and invoice links stay on MKASH', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const as = (userId: string) => {
    const token = createSessionForUser(userId);
    return (path: string, data?: object) => fetch(base + path, {
      method: data ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: data && JSON.stringify(data),
    });
  };
  const admin = as('usr_admin_1');
  const finance = as('usr_finance_1');
  try {
    const today = todayNairobiISO();
    const payer = String(db.prepare("SELECT obligor_name FROM facilities WHERE id='fac_ind_1'").get()?.obligor_name);

    // 1. A statement line keyed in by hand is recorded with its importer and cannot be that person's own evidence.
    const imported = await admin('/finance/reconciliations/import', { statementRef: 'QA-SELF-1', channel: 'BANK_TRANSFER', direction: 'INBOUND', valueDate: today, counterparty: payer, amountKes: 1000 });
    assert.equal(imported.status, 201);
    assert.equal(db.prepare("SELECT imported_by FROM reconciliation_entries WHERE statement_ref='QA-SELF-1'").get()?.imported_by, 'usr_admin_1');
    const pay = { facilityId: 'fac_ind_1', channel: 'BANK_TRANSFER', externalRef: 'QA-SELF-1', amountKes: 1000, valueDate: today };
    // M-Pesa still rests on the line itself; a bank payment rests on its reference and someone else's approval.
    assert.equal((await admin('/finance/reconciliations/import', { statementRef: 'QA-SELF-M', channel: 'MPESA', direction: 'INBOUND', valueDate: today, counterparty: payer, amountKes: 1000 })).status, 201);
    const own = await admin('/finance/payments/inbound', { ...pay, channel: 'MPESA', externalRef: 'QA-SELF-M' });
    assert.equal(own.status, 409);
    assert.match((await own.json() as { error: string }).error, /imported this statement line yourself/);
    const held = await admin('/finance/payments/inbound', pay);
    assert.equal(held.status, 202);
    const heldId = (await held.json() as { id: string }).id;
    assert.equal((await admin('/finance/repayments/' + heldId, { decision: 'APPROVE', note: 'Mine' })).status, 403);
    assert.equal((await admin('/finance/repayments/' + heldId, { decision: 'WITHDRAW', note: 'Finance will record it' })).status, 200);
    const byOther = await approveRecordedPayment(await finance('/finance/payments/inbound', pay));
    assert.equal(byOther.status, 201, await byOther.clone().text());

    // 2. Whoever captured a cheque cannot clear it, on any screen; someone else can try (and still needs a bank line).
    const cheque = await approveRecordedPayment(await finance('/finance/payments/inbound', { ...pay, channel: 'CHEQUE', externalRef: 'QA-CHQ-1' }));
    assert.equal(cheque.status, 201);
    const receiptId = String(db.prepare("SELECT id FROM payment_receipts WHERE external_ref='QA-CHQ-1'").get()?.id);
    assert.equal((await finance(`/finance/receipts/${receiptId}/clear-cheque`, { action: 'CLEAR' })).status, 403);
    assert.equal((await admin(`/finance/receipts/${receiptId}/clear-cheque`, { action: 'CLEAR' })).status, 409);
    assert.equal((await finance(`/finance/receipts/${receiptId}/clear-cheque`, { action: 'RETURN' })).status, 200); // returning stays open

    // 2b. Confirming a failed payout needs the outbound bank line, not just a typed reference.
    db.prepare(`INSERT INTO payment_instructions (id, direction, channel, source_type, source_id, counterparty_name, account_ref, amount_cents, status, created_by, created_at, updated_at)
      VALUES ('pi_qa_retry','OUTBOUND','BANK_TRANSFER','FACILITY_DISBURSEMENT','fac_ind_1',?, 'ACC-QA-1', 50000, 'FAILED', 'usr_finance_1', ?, ?)`).run(payer, today, today);
    assert.equal((await admin('/finance/payments/outbound/pi_qa_retry/retry', { providerRef: 'TYPED-REF-1' })).status, 409);
    assert.equal((await finance('/finance/reconciliations/import', { statementRef: 'QA-OUT-1', channel: 'BANK_TRANSFER', direction: 'OUTBOUND', valueDate: today, counterparty: payer, amountKes: 500 })).status, 201);
    const retried = await admin('/finance/payments/outbound/pi_qa_retry/retry', { providerRef: 'QA-OUT-1' });
    assert.equal(retried.status, 200);
    assert.equal(db.prepare("SELECT match_status FROM reconciliation_entries WHERE statement_ref='QA-OUT-1'").get()?.match_status, 'MATCHED');

    // 2c. B2C test payments are capped (KES 500 by default).
    const { initiateB2cDisbursement } = await import('../src/domain/mpesaDaraja.js');
    await assert.rejects(initiateB2cDisbursement(db, { sourceType: 'B2C_TEST_EXPENSE', phone: '0700000000', amountKes: 501, recipientName: 'Cap test', actorUserId: 'usr_admin_1', actorRole: 'SUPER_ADMIN' }), /at most KES 500/);

    // 3. Shared invoice links ignore a foreign origin, and the public view leaves out internal ids and the share token.
    const inv = db.prepare("SELECT id, share_token FROM invoices WHERE status NOT IN ('DRAFT','VOID') AND share_token IS NOT NULL LIMIT 1").get() as { id: string; share_token: string };
    const shared = await (await admin(`/finance/invoices/${inv.id}/share`, { channel: 'LINK', origin: 'https://mkash-pay.example' })).json() as { shareUrl?: string; share?: { shareUrl?: string } };
    assert.doesNotMatch(JSON.stringify(shared), /mkash-pay\.example/);
    const pub = await fetch(`${base}/public/invoices/${inv.share_token}`);
    assert.equal(pub.headers.get('cache-control'), 'private, no-store');
    const { invoice } = await pub.json() as { invoice: Record<string, unknown> };
    assert.equal(invoice.id, undefined);
    assert.equal(invoice.facility_id, undefined);
    assert.equal(invoice.share_token, undefined);
  } finally {
    server.close();
  }
});

test('SEC-COLLECTIONS: promises are settled only against imported bank lines, and only loans in arrears are escalated', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const as = (token: string) => (path: string, data?: object, method = 'POST') => fetch(base + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: data && JSON.stringify(data),
  });
  const admin = as(createSessionForUser('usr_admin_1'));
  const checker = as(checkerToken(db));
  try {
    const today = todayNairobiISO();
    const payer = String(db.prepare("SELECT obligor_name FROM facilities WHERE id='fac_ind_1'").get()?.obligor_name);
    const made = await admin('/finance/collections/ptps', { facilityId: 'fac_ind_1', promisedAmountKes: 2000, promisedDate: addCalendarDaysISO(today, 3), expectedChannel: 'MPESA' });
    assert.equal(made.status, 201);
    const { ptp } = await made.json() as { ptp: { id: string } };
    const settle = (call: typeof admin, ref: string) => call(`/finance/collections/ptps/${ptp.id}/status`, { status: 'KEPT', recordPayment: true, channel: 'MPESA', externalRef: ref }, 'PATCH');
    const before = Number(db.prepare("SELECT outstanding_principal_cents FROM facilities WHERE id='fac_ind_1'").get()?.outstanding_principal_cents);

    // A typed reference with no imported M-Pesa line books nothing.
    assert.equal((await settle(admin, 'TYPED-PTP-1')).status, 409);
    assert.equal(Number(db.prepare("SELECT outstanding_principal_cents FROM facilities WHERE id='fac_ind_1'").get()?.outstanding_principal_cents), before);

    // With the line imported by someone else, the promise settles and the line is matched to the receipt.
    assert.equal((await checker('/finance/reconciliations/import', { statementRef: 'QA-PTP-MPESA-1', channel: 'MPESA', direction: 'INBOUND', valueDate: today, counterparty: payer, amountKes: 2000 })).status, 201);
    const kept = await approveRecordedPayment(await settle(admin, 'QA-PTP-MPESA-1'));
    assert.equal(kept.status, 200);
    assert.equal(db.prepare("SELECT match_status FROM reconciliation_entries WHERE statement_ref='QA-PTP-MPESA-1'").get()?.match_status, 'MATCHED');

    // Escalation beyond early arrears needs days past due.
    db.prepare("UPDATE facilities SET days_past_due=0 WHERE id='fac_di_1'").run();
    assert.equal((await admin('/finance/collections/cases', { facilityId: 'fac_di_1', stage: 'CRB_30DAY_NOTICE' })).status, 409);
    assert.equal((await admin('/finance/collections/cases', { facilityId: 'fac_di_1', stage: 'EARLY_ARREARS', externalCounsel: 'x'.repeat(201) })).status, 400);
    db.prepare("UPDATE facilities SET days_past_due=35 WHERE id='fac_di_1'").run();
    assert.equal((await admin('/finance/collections/cases', { facilityId: 'fac_di_1', stage: 'CRB_30DAY_NOTICE' })).status, 201);
  } finally {
    server.close();
  }
});

test('SEC-OPERATIONS: statement lines are closed by someone other than their importer, and work-item text is bounded', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const as = (token: string) => (path: string, data?: object, method = 'POST') => fetch(base + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: data && JSON.stringify(data),
  });
  const admin = as(createSessionForUser('usr_admin_1'));
  const checker = as(checkerToken(db));
  try {
    const imported = await admin('/finance/reconciliations/import', { statementRef: 'QA-OPS-BREAK-1', channel: 'BANK_TRANSFER', direction: 'INBOUND', valueDate: todayNairobiISO(), counterparty: 'Unknown payer', amountKes: 700 });
    assert.equal(imported.status, 201);
    const { entry } = await imported.json() as { entry: { id: string } };
    // The importer cannot close their own line on either screen.
    assert.equal((await admin('/operations/exceptions/resolve-recon', { reconciliationId: entry.id, resolutionNotes: 'Mine' })).status, 403);
    assert.equal((await admin(`/finance/reconciliations/${entry.id}/resolve`, { notes: 'Mine' })).status, 403);
    assert.equal((await checker(`/finance/reconciliations/${entry.id}/resolve`, { notes: 'x', matchedEntityType: 'JOURNAL', matchedEntityId: 'anything' })).status, 400);
    assert.equal((await checker('/operations/exceptions/resolve-recon', { reconciliationId: entry.id, resolutionNotes: 'x'.repeat(2001) })).status, 400);
    const closed = await checker('/operations/exceptions/resolve-recon', { reconciliationId: entry.id, resolutionNotes: 'Bank confirmed a test credit, reversed on 18 Dec.' });
    assert.equal(closed.status, 200);

    assert.equal((await admin('/operations/work-items', { title: 'x'.repeat(201) })).status, 400);
    assert.equal((await admin('/operations/work-items', { title: 'Check branch float', description: { nested: true } })).status, 400);
    assert.equal((await admin('/operations/work-items', { title: 'Check branch float' })).status, 201);
  } finally {
    server.close();
  }
});

test('SEC-ACCOUNTING: manual journals need a second person to post, and cannot be future-dated', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const as = (token: string) => (path: string, data?: object, method = 'POST') => fetch(base + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: data && JSON.stringify(data),
  });
  const admin = as(createSessionForUser('usr_admin_1'));
  const checker = as(checkerToken(db));
  try {
    const journal = { description: 'QA cash to income', postingDate: todayNairobiISO(), debitAccountCode: '1010', creditAccountCode: '4010', amountKes: 1234 };
    const journalsBefore = Number(db.prepare('SELECT COUNT(*) AS n FROM journals').get()?.n);
    const submitted = await admin('/finance/accounting/manual-journal', journal);
    assert.equal(submitted.status, 202);
    const { request } = await submitted.json() as { request: { id: string; status: string } };
    assert.equal(request.status, 'PENDING');
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM journals').get()?.n), journalsBefore, 'nothing reaches the ledger yet');

    assert.equal((await admin(`/finance/accounting/manual-journal/requests/${request.id}/decide`, { decision: 'APPROVE' })).status, 403);
    assert.equal((await checker(`/finance/accounting/manual-journal/requests/${request.id}/decide`, { decision: 'REJECT' })).status, 400);
    const posted = await checker(`/finance/accounting/manual-journal/requests/${request.id}/decide`, { decision: 'APPROVE' });
    assert.equal(posted.status, 201);
    const { journal: row } = await posted.json() as { journal: { posted_by: string } };
    assert.equal(row.posted_by, 'usr_qa_checker');
    assert.equal((await checker(`/finance/accounting/manual-journal/requests/${request.id}/decide`, { decision: 'APPROVE' })).status, 409);

    assert.equal((await admin('/finance/accounting/manual-journal', { ...journal, postingDate: addCalendarDaysISO(todayNairobiISO(), 2) })).status, 400);
    assert.equal((await admin('/finance/accounting/manual-journal', { ...journal, debitAccountCode: '9999' })).status, 400);
  } finally {
    server.close();
  }
});

test('SEC-HR: internal pay and bank changes need a second approver, and makers cannot run payroll for staff they set up', async () => {
  const db = setupFreshDb();
  const app = createApp({ skipSeed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const adminHeaders = { Authorization: `Bearer ${createSessionForUser('usr_admin_1')}`, 'Content-Type': 'application/json' };
  const checkerHeaders = { Authorization: `Bearer ${checkerToken(db)}`, 'Content-Type': 'application/json' };
  const call = (headers: Record<string, string>, path: string, method: string, body?: unknown) =>
    fetch(`${baseUrl}/operations${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  try {
    const base = { department: 'Finance', jobTitle: 'Analyst', payoutChannel: 'BANK', bankName: 'KCB Bank Kenya', payoutAccount: 'ACC-REAL-001', grossSalaryKes: 90000 };
    assert.equal((await call(adminHeaders, '/internal-hr/staff', 'POST', { ...base, fullName: 'x'.repeat(121) })).status, 400);
    assert.equal((await call(adminHeaders, '/internal-hr/staff', 'POST', { ...base, fullName: 'Bad Email', email: 'not-an-email' })).status, 400);
    assert.equal((await call(adminHeaders, '/internal-hr/staff', 'POST', { ...base, fullName: 'Typed Name', department: 42 })).status, 400);
    const created = await call(adminHeaders, '/internal-hr/staff', 'POST', { ...base, fullName: 'QA Pay Target', email: 'qa.pay@example.invalid' });
    assert.equal(created.status, 201);
    const staffId = ((await created.json()) as { staffMember: { id: string } }).staffMember.id;

    // Changing the payout account is held for approval and changes nothing yet.
    const requested = await call(adminHeaders, `/internal-hr/staff/${staffId}`, 'PATCH', { payoutAccount: 'ACC-OTHER-999' });
    assert.equal(requested.status, 202);
    const { requestId } = (await requested.json()) as { requestId: string };
    assert.equal((db.prepare('SELECT payout_account FROM internal_staff WHERE id=?').get(staffId) as { payout_account: string }).payout_account, 'ACC-REAL-001');
    // Non-pay edits still apply directly, but not while a pay change is pending.
    assert.equal((await call(adminHeaders, `/internal-hr/staff/${staffId}`, 'PATCH', { leaveBalanceDays: 10 })).status, 409);
    // Payroll cannot run while a change is pending, and the maker cannot decide their own request.
    assert.equal((await call(checkerHeaders, '/internal-hr/payroll-runs', 'POST', { periodLabel: todayNairobiISO().slice(0, 7) })).status, 409);
    assert.equal((await call(adminHeaders, `/internal-hr/staff-changes/${requestId}/decide`, 'POST', { decision: 'APPROVE' })).status, 403);
    const approved = await call(checkerHeaders, `/internal-hr/staff-changes/${requestId}/decide`, 'POST', { decision: 'APPROVE' });
    assert.equal(approved.status, 200);
    assert.equal((db.prepare('SELECT payout_account FROM internal_staff WHERE id=?').get(staffId) as { payout_account: string }).payout_account, 'ACC-OTHER-999');
    assert.equal((await call(checkerHeaders, `/internal-hr/staff-changes/${requestId}/decide`, 'POST', { decision: 'APPROVE' })).status, 409);
    assert.equal((await call(adminHeaders, `/internal-hr/staff/${staffId}`, 'PATCH', { leaveBalanceDays: 10 })).status, 200);

    // A raise can be rejected, with a reason.
    const raise = await call(adminHeaders, `/internal-hr/staff/${staffId}`, 'PATCH', { grossSalaryKes: 400000 });
    assert.equal(raise.status, 202);
    const raiseId = ((await raise.json()) as { requestId: string }).requestId;
    assert.equal((await call(checkerHeaders, `/internal-hr/staff-changes/${raiseId}/decide`, 'POST', { decision: 'REJECT' })).status, 400);
    assert.equal((await call(checkerHeaders, `/internal-hr/staff-changes/${raiseId}/decide`, 'POST', { decision: 'REJECT', notes: 'Not budgeted' })).status, 200);
    assert.equal((db.prepare('SELECT gross_salary_cents FROM internal_staff WHERE id=?').get(staffId) as { gross_salary_cents: number }).gross_salary_cents, kesToCents(90000));

    // The admin added this employee and changed their bank details, so a different approver runs payroll.
    const ownRun = await call(adminHeaders, '/internal-hr/payroll-runs', 'POST', { periodLabel: todayNairobiISO().slice(0, 7) });
    assert.equal(ownRun.status, 403);
    assert.match(((await ownRun.json()) as { error: string }).error, /QA Pay Target/);
    assert.equal((await call(checkerHeaders, '/internal-hr/payroll-runs', 'POST', { periodLabel: todayNairobiISO().slice(0, 7) })).status, 201);

    // Nobody records a salary advance to themselves.
    const self = await call(checkerHeaders, '/internal-hr/staff', 'POST', { ...base, fullName: 'Wanjiku Mwangi', email: 'admin@ritchcapital.co.ke', payoutAccount: 'ACC-SELF-1' });
    assert.equal(self.status, 201);
    const selfId = ((await self.json()) as { staffMember: { id: string } }).staffMember.id;
    const selfAdvance = await call(adminHeaders, '/internal-hr/advances', 'POST', { staffId: selfId, amountKes: 1000, providerRef: 'QA-SELF-ADV' });
    assert.equal(selfAdvance.status, 403);
    assert.equal((await call(adminHeaders, '/internal-hr/remittances/none/pay', 'POST', { referenceNo: 'R'.repeat(81) })).status, 400);
  } finally {
    server.close();
  }
});

test('SEC-AFFILIATES: partner payout changes need a second approver and nobody approves their own commission', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/affiliate`;
  const adminHeaders = { Authorization: `Bearer ${createSessionForUser('usr_admin_1')}`, 'Content-Type': 'application/json' };
  const checkerHeaders = { Authorization: `Bearer ${checkerToken(db)}`, 'Content-Type': 'application/json' };
  const call = (headers: Record<string, string>, path: string, method: string, body?: unknown) =>
    fetch(baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  try {
    const partner = { fullName: 'QA Partner', phone: '+254711000111', email: 'qa.partner@example.invalid', payoutChannel: 'MPESA', payoutAccount: '+254711000111' };
    assert.equal((await call(adminHeaders, '/partners', 'POST', { ...partner, fullName: 'P'.repeat(121) })).status, 400);
    const created = await call(adminHeaders, '/partners', 'POST', partner);
    assert.equal(created.status, 201);
    const affId = ((await created.json()) as { affiliate: { id: string } }).affiliate.id;

    // A name change saves at once; the payout account waits for a different approver.
    const changed = await call(adminHeaders, `/partners/${affId}`, 'PATCH', { fullName: 'QA Partner Ltd', payoutAccount: '+254722000999' });
    assert.equal(changed.status, 202);
    const { requestId } = (await changed.json()) as { requestId: string };
    const row = () => db.prepare('SELECT full_name, payout_account FROM affiliates WHERE id=?').get(affId) as { full_name: string; payout_account: string };
    assert.deepEqual({ ...row() }, { full_name: 'QA Partner Ltd', payout_account: '+254711000111' });
    assert.equal((await call(adminHeaders, `/partners/${affId}`, 'PATCH', { retainerMonthlyKes: 5000 })).status, 409);
    assert.equal((await call(adminHeaders, `/partners/changes/${requestId}/decide`, 'POST', { decision: 'APPROVE' })).status, 403);
    assert.equal((await call(checkerHeaders, `/partners/changes/${requestId}/decide`, 'POST', { decision: 'APPROVE' })).status, 200);
    assert.equal(row().payout_account, '+254722000999');

    // Referral text is bounded.
    assert.equal((await call(adminHeaders, '/referrals', 'POST', { businessName: 'B'.repeat(201), contactPerson: 'Jane', contactPhone: '+254711222333', affiliateId: affId })).status, 400);

    // A checker who is also the earning partner cannot approve that commission.
    const commission = db.prepare("SELECT id, affiliate_id FROM commission_accruals ORDER BY created_at LIMIT 1").get() as { id: string; affiliate_id: string } | undefined;
    assert.ok(commission, 'seed has a commission');
    db.prepare("UPDATE commission_accruals SET status='ACCRUED' WHERE id=?").run(commission.id);
    db.prepare("UPDATE affiliates SET email='checker@example.invalid' WHERE id=?").run(commission.affiliate_id);
    const own = await call(checkerHeaders, `/commissions/${commission.id}/status`, 'POST', { status: 'APPROVED' });
    assert.equal(own.status, 403);
    assert.match(((await own.json()) as { error: string }).error, /your own partner account/);
  } finally {
    server.close();
  }
});

test('APPROVAL-TASKS: the approver due to decide sees each pending approval in notifications with a link to it', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const headersFor = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });
  const admin = headersFor(createSessionForUser('usr_admin_1'));
  const checker = headersFor(checkerToken(db));
  const credit = headersFor(createSessionForUser('usr_credit_1'));
  const tasks = async (headers: Record<string, string>) =>
    ((await (await fetch(`${baseUrl}/auth/notifications`, { headers })).json()) as { notifications: Array<{ kind?: string; link?: string; count?: number; title: string }> })
      .notifications.filter((n) => n.kind === 'APPROVAL_TASK');
  try {
    const staff = (db.prepare("SELECT id FROM internal_staff WHERE status='ACTIVE' ORDER BY staff_no LIMIT 1").get() as { id: string }).id;
    const before = (await tasks(checker)).find((t) => t.link === 'hr:staff');
    assert.equal(before, undefined);
    const requested = await fetch(`${baseUrl}/operations/internal-hr/staff/${staff}`, { method: 'PATCH', headers: admin, body: JSON.stringify({ payoutAccount: 'ACC-NOTIFY-1' }) });
    assert.equal(requested.status, 202);
    const { requestId } = (await requested.json()) as { requestId: string };

    // The checker is told, with a shortcut to the screen; the maker and users without that screen are not.
    const forChecker = (await tasks(checker)).find((t) => t.link === 'hr:staff');
    assert.ok(forChecker);
    assert.equal(forChecker.count, 1);
    assert.match(forChecker.title, /1 staff pay or bank change awaiting your approval/);
    assert.equal((await tasks(admin)).some((t) => t.link === 'hr:staff'), false);
    assert.equal((await tasks(credit)).some((t) => t.link === 'hr:staff'), false);

    // Once decided, the reminder disappears.
    assert.equal((await fetch(`${baseUrl}/operations/internal-hr/staff-changes/${requestId}/decide`, { method: 'POST', headers: checker, body: JSON.stringify({ decision: 'REJECT', notes: 'QA' }) })).status, 200);
    assert.equal((await tasks(checker)).some((t) => t.link === 'hr:staff'), false);

    // Inbox items point to the Operations approvals screen for users who work that inbox.
    const inbox = (await tasks(checker)).filter((t) => t.link === 'operations:approvals');
    assert.ok(inbox.every((t) => (t.count || 0) > 0));
  } finally {
    server.close();
  }
});

test('SEC-SUPPORT: bulk messages wait for a second approver, support text is bounded, partner changes are listed for approval', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const root = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const adminHeaders = { Authorization: `Bearer ${createSessionForUser('usr_admin_1')}`, 'Content-Type': 'application/json' };
  const checkerHeaders = { Authorization: `Bearer ${checkerToken(db)}`, 'Content-Type': 'application/json' };
  const call = (headers: Record<string, string>, path: string, method: string, body?: unknown) =>
    fetch(root + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  try {
    // Bulk send queues a request; nothing reaches any inbox until a different approver signs.
    const before = (db.prepare('SELECT COUNT(*) AS n FROM notifications').get() as { n: number }).n;
    const queued = await call(adminHeaders, '/operations/communications/send', 'POST',
      { mode: 'BULK', channel: 'IN_APP', audienceSegment: 'ALL_SMES', subject: 'Notice', messageBody: 'Hello {{name}}' });
    assert.equal(queued.status, 202);
    const { requestId } = (await queued.json()) as { requestId: string };
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM notifications').get() as { n: number }).n, before);
    const hub = (await (await call(checkerHeaders, '/operations/support-hub', 'GET')).json()) as { bulkRequests: Array<{ id: string }> };
    assert.ok(hub.bulkRequests.some((r) => r.id === requestId), 'support hub lists the pending bulk message');
    const tasks = ((await (await call(checkerHeaders, '/auth/notifications', 'GET')).json()) as { notifications: Array<{ kind?: string; link?: string }> }).notifications;
    assert.ok(tasks.some((t) => t.kind === 'APPROVAL_TASK' && t.link === 'support:communications'), 'approver bell links to Communications');
    assert.equal((await call(adminHeaders, `/operations/communications/bulk-requests/${requestId}/decide`, 'POST', { decision: 'APPROVE' })).status, 403);
    assert.equal((await call(checkerHeaders, `/operations/communications/bulk-requests/${requestId}/decide`, 'POST', { decision: 'REJECT' })).status, 400);
    assert.equal((await call(checkerHeaders, `/operations/communications/bulk-requests/${requestId}/decide`, 'POST', { decision: 'REJECT', notes: 'Wrong audience' })).status, 200);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM notifications').get() as { n: number }).n, before, 'a rejected bulk message is never sent');

    // A bulk message nobody in the segment can receive is refused instead of queued.
    assert.equal((await call(adminHeaders, '/operations/communications/send', 'POST',
      { mode: 'BULK', channel: 'IN_APP', audienceSegment: 'INTERNAL_STAFF', subject: 'N', messageBody: 'Hi' })).status, 400);

    // Message and support text limits.
    assert.equal((await call(adminHeaders, '/operations/communications/send', 'POST',
      { mode: 'INDIVIDUAL', channel: 'SMS', recipients: [{ name: 'A', phone: '+254711000111' }], messageBody: 'x'.repeat(919) })).status, 400);
    assert.equal((await call(adminHeaders, '/operations/support-cases', 'POST', { subject: 'S'.repeat(201), description: 'd' })).status, 400);
    assert.equal((await call(adminHeaders, '/operations/support-cases', 'POST', { subject: 'Ok', description: 12345 })).status, 400);
    assert.equal((await call(adminHeaders, '/operations/support-tasks', 'POST', { title: 'Task', description: { a: 1 } })).status, 400);
    const created = await call(adminHeaders, '/operations/support-cases', 'POST', { subject: 'Login help', description: 'Cannot sign in' });
    assert.equal(created.status, 201);
    const caseId = ((await created.json()) as { caseItem: { id: string } }).caseItem.id;
    assert.equal((await call(adminHeaders, `/operations/support-cases/${caseId}/messages`, 'POST', { body: 'm'.repeat(4001) })).status, 400);

    // Affiliates overview now carries pending partner payout changes for the Partners screen.
    const partner = await call(adminHeaders, '/affiliate/partners', 'POST',
      { fullName: 'QA Partner', phone: '+254711000222', email: 'qa.p2@example.invalid', payoutChannel: 'MPESA', payoutAccount: '+254711000222' });
    const affId = ((await partner.json()) as { affiliate: { id: string } }).affiliate.id;
    // A refused edit (bad rate) must not leave a stray pending request.
    assert.equal((await call(adminHeaders, `/affiliate/partners/${affId}`, 'PATCH', { payoutAccount: '+254722000333', commissionRateBps: 5 })).status, 400);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM affiliate_change_requests WHERE affiliate_id=?").get(affId) as { n: number }).n, 0);
    assert.equal((await call(adminHeaders, `/affiliate/partners/${affId}`, 'PATCH', { payoutAccount: '+254722000333' })).status, 202);
    const overview = (await (await call(checkerHeaders, '/affiliate/overview', 'GET')).json()) as { changeRequests: Array<{ affiliate_id: string; affiliate_name: string }> };
    assert.ok(overview.changeRequests.some((r) => r.affiliate_id === affId && r.affiliate_name === 'QA Partner'));
  } finally {
    server.close();
  }
});

test('SEC-REPORTS: archive access does not open another report domain', async () => {
  const db = setupFreshDb();
  for (const [key, allowed] of [['reports:portfolio', 1], ['reports:archive', 1], ['reports:risk-payroll', 0], ['reports:treasury-compliance', 0]] as const) {
    db.prepare("INSERT INTO role_permissions VALUES (?, 'rol_credit_mgr','usr_credit_1','reports',?,?,CURRENT_TIMESTAMP)").run('rep-' + key, key, allowed);
  }
  db.prepare("UPDATE system_roles SET can_add=1, can_edit=1, can_view=1 WHERE id='rol_credit_mgr'").run();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/operations`;
  const admin = { Authorization: `Bearer ${createSessionForUser('usr_admin_1')}`, 'Content-Type': 'application/json' };
  const limited = { Authorization: `Bearer ${createSessionForUser('usr_credit_1')}`, 'Content-Type': 'application/json' };
  const post = (headers: Record<string, string>, path: string, body: unknown) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
  try {
    const treasury = await post(admin, '/reports/generate', { reportKey: 'TREASURY_REVENUE' });
    assert.equal(treasury.status, 201);
    const treasuryId = ((await treasury.json()) as { report: { id: string } }).report.id;
    const portfolio = await post(admin, '/reports/generate', { reportKey: 'PORTFOLIO' });
    const portfolioId = ((await portfolio.json()) as { report: { id: string } }).report.id;
    const schedule = await post(admin, '/reports/schedules', { reportKey: 'STATUTORY_HR', title: 'HR pack', recipients: 'hr@example.invalid' });
    assert.equal(schedule.status, 201);
    const scheduleId = ((await schedule.json()) as { schedule: { id: string } }).schedule.id;

    assert.equal((await fetch(`${base}/reports/archive/${treasuryId}`, { headers: limited })).status, 403);
    assert.equal((await fetch(`${base}/reports/archive/${portfolioId}`, { headers: limited })).status, 200);
    const hub = (await (await fetch(`${base}/reports-hub`, { headers: limited })).json()) as { generatedReports: Array<{ id: string }>; schedules: Array<{ id: string }> };
    assert.ok(hub.generatedReports.some((r) => r.id === portfolioId));
    assert.ok(!hub.generatedReports.some((r) => r.id === treasuryId), 'treasury snapshot hidden from the archive list');
    assert.ok(!hub.schedules.some((r) => r.id === scheduleId), 'HR schedule hidden');
    assert.equal((await post(limited, '/reports/schedules', { reportKey: 'TREASURY_REVENUE', title: 'T', recipients: 'x@example.invalid' })).status, 403);
    assert.equal((await post(limited, `/reports/schedules/${scheduleId}/run-now`, {})).status, 403);
    assert.equal((await post(limited, '/reports/schedules', { reportKey: 'PORTFOLIO', title: 'P'.repeat(201), recipients: 'x@example.invalid' })).status, 400);
    assert.equal((await post(limited, '/reports/schedules', { reportKey: 'PORTFOLIO', title: 'P', recipients: Array.from({ length: 21 }, (_, i) => `u${i}@example.invalid`).join(',') })).status, 400);
  } finally {
    server.close();
  }
});

test('APPROVAL-CONTROLS: Super Admin sets approvers per action and whether a lone approver may be the initiator', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const api = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const h = (user: string) => ({ Authorization: `Bearer ${user === 'checker' ? checkerToken(db) : createSessionForUser(user)}`, 'Content-Type': 'application/json' });
  const call = (user: string, path: string, method = 'GET', body?: unknown) =>
    fetch(api + path, { method, headers: h(user), body: body === undefined ? undefined : JSON.stringify(body) });
  const setRule = (user: string, key: string, approvers: number, allowInitiator: boolean) =>
    call(user, '/approval-rules/controls', 'PUT', { controls: [{ key, approvers, allowInitiator }] });
  const journal = { description: 'QA accrual', postingDate: todayNairobiISO(), lines: [{ accountCode: '5020', debitKes: 100 }, { accountCode: '1010', creditKes: 100 }] };
  const prepare = async (user: string) => {
    const r = await call(user, '/finance/accounting/manual-journal', 'POST', journal);
    assert.equal(r.status, 202);
    return ((await r.json()) as { request: { id: string } }).request.id;
  };
  const decide = (user: string, id: string, decision = 'APPROVE') =>
    call(user, `/finance/accounting/manual-journal/requests/${id}/decide`, 'POST', { decision, notes: decision === 'REJECT' ? 'no' : undefined });
  try {
    // Only a Super Admin can change the rules; every action is listed with today's default.
    assert.equal((await setRule('usr_finance_1', 'MANUAL_JOURNAL', 1, true)).status, 403);
    const listed = (await (await call('usr_admin_1', '/approval-rules')).json()) as { controls: Array<{ key: string; approvers: number; allowInitiator: boolean }> };
    assert.ok(listed.controls.length >= 14);
    assert.deepEqual(listed.controls.find((c) => c.key === 'MANUAL_JOURNAL'), { ...listed.controls.find((c) => c.key === 'MANUAL_JOURNAL'), approvers: 1, allowInitiator: false });
    assert.equal((await setRule('usr_admin_1', 'MANUAL_JOURNAL', 2, true)).status, 400, 'initiator approval only with one approver');
    assert.equal((await setRule('usr_admin_1', 'NOT_A_THING', 1, false)).status, 400);

    // Default: the preparer cannot post their own journal.
    const first = await prepare('usr_finance_1');
    assert.equal((await decide('usr_finance_1', first)).status, 403);

    // One approver, initiator allowed: the preparer may post it themselves.
    assert.equal((await setRule('usr_admin_1', 'MANUAL_JOURNAL', 1, true)).status, 200);
    assert.equal((await decide('usr_finance_1', first)).status, 201);
    const controls = (await (await call('usr_finance_1', '/auth/approval-controls')).json()) as { controls: Record<string, { allowInitiator: boolean }> };
    assert.equal(controls.controls.MANUAL_JOURNAL.allowInitiator, true);

    // Two approvers: the first signature is recorded, the same person cannot sign twice, the second posts it.
    assert.equal((await setRule('usr_admin_1', 'MANUAL_JOURNAL', 2, false)).status, 200);
    const second = await prepare('usr_finance_1');
    assert.equal((await decide('usr_finance_1', second)).status, 403);
    const signedOnce = await decide('usr_admin_1', second);
    assert.equal(signedOnce.status, 202);
    assert.match(((await signedOnce.json()) as { message: string }).message, /1 of 2/);
    assert.equal((db.prepare('SELECT status FROM manual_journal_requests WHERE id=?').get(second) as { status: string }).status, 'PENDING');
    assert.equal((await decide('usr_admin_1', second)).status, 403);
    const notes = ((await (await call('checker', '/auth/notifications')).json()) as { notifications: Array<{ kind?: string; link?: string }> }).notifications;
    assert.ok(notes.some((n) => n.kind === 'APPROVAL_TASK' && n.link === 'accounting:journals'), 'next signer still reminded');
    const adminNotes = ((await (await call('usr_admin_1', '/auth/notifications')).json()) as { notifications: Array<{ link?: string }> }).notifications;
    assert.ok(!adminNotes.some((n) => n.link === 'accounting:journals'), 'a signer who already approved is not reminded again');
    assert.equal((await decide('checker', second)).status, 201);
    assert.equal((db.prepare('SELECT status FROM manual_journal_requests WHERE id=?').get(second) as { status: string }).status, 'POSTED');
    assert.equal((db.prepare("SELECT COUNT(*) n FROM approval_signatures WHERE record_id=?").get(second) as { n: number }).n, 0);

    // Inbox items follow their own rule too: the person who logged a referral may approve it once allowed.
    const affId = (db.prepare("SELECT id FROM affiliates LIMIT 1").get() as { id: string }).id;
    const activation = todayNairobiISO();
    db.prepare(`INSERT INTO smes (id,legal_name,trading_name,registration_number,kra_pin,sector,county,address,primary_contact_name,primary_contact_phone,primary_contact_email,next_payroll_date,activation_date,created_at)
      VALUES ('sme_ctl','Ctl Ltd','Ctl','CTL-REG','CTL-PIN','Transport','Nairobi','Road','Jane','+254733112299','ctl@example.invalid',?,?,?)`).run(activation, activation, activation);
    const ref = await call('usr_admin_1', '/affiliate/referrals', 'POST', { affiliateId: affId, businessName: 'Ctl', contactPerson: 'Jane', contactPhone: '+254733112299' });
    const referralId = ((await ref.json()) as { referral: { id: string } }).referral.id;
    const approveReferral = () => call('usr_admin_1', `/affiliate/referrals/${referralId}/approve`, 'POST', { smeId: 'sme_ctl', attributionStatus: 'APPROVED', activationDate: activation });
    assert.equal((await approveReferral()).status, 403);
    assert.equal((await setRule('usr_admin_1', 'REFERRAL_APPROVAL', 1, true)).status, 200);
    assert.equal((await approveReferral()).status, 200);
  } finally {
    server.close();
  }
});

test('SEC-SETTINGS-2: Rates & Rules changes follow the approval rule; profile, widget and override inputs are checked', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const api = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const h = (user: string) => ({ Authorization: `Bearer ${user === 'checker' ? checkerToken(db) : createSessionForUser(user)}`, 'Content-Type': 'application/json' });
  const call = (user: string, path: string, method = 'GET', body?: unknown) =>
    fetch(api + path, { method, headers: h(user), body: body === undefined ? undefined : JSON.stringify(body) });
  db.prepare(`INSERT OR IGNORE INTO users(id,email,phone,full_name,password_hash,portal,role,status,created_at)
    VALUES('usr_qa_checker2','checker2@example.invalid','+254700199198','QA Checker Two','disabled','ADMIN','SUPER_ADMIN','ACTIVE',CURRENT_TIMESTAMP)`).run();
  const fee = () => (db.prepare("SELECT value FROM config_register WHERE key='SA_PROCESSING_FEE_BPS'").get() as { value: string } | undefined)?.value;
  try {
    // Default keeps today's behaviour: the editor's change applies at once.
    const before = fee();
    const direct = await call('usr_admin_1', '/operations/settings/rates-rules', 'PUT', { updates: [{ key: 'SA_PROCESSING_FEE_BPS', value: '900' }] });
    assert.equal(direct.status, 200);
    assert.equal(fee(), '900');
    assert.notEqual(before, '900');

    // Super Admin requires two approvers: the change waits and nothing moves.
    assert.equal((await call('usr_admin_1', '/approval-rules/controls', 'PUT', { controls: [{ key: 'RATES_RULES_CHANGE', approvers: 2, allowInitiator: false }] })).status, 200);
    assert.equal((await call('usr_admin_1', '/operations/settings/rates-rules', 'PUT', { updates: [{ key: 'SA_PROCESSING_FEE_BPS', value: '900' }] })).status, 400, 'nothing changed');
    const queued = await call('usr_admin_1', '/operations/settings/rates-rules', 'PUT', { updates: [{ key: 'SA_PROCESSING_FEE_BPS', value: '800' }, { key: 'CBK_CRB_NOTICE_DAYS', value: String((db.prepare("SELECT value FROM config_register WHERE key='CBK_CRB_NOTICE_DAYS'").get() as any)?.value ?? '30') }] });
    assert.equal(queued.status, 202);
    const { requestId } = (await queued.json()) as { requestId: string };
    assert.equal(fee(), '900');
    const pending = db.prepare('SELECT payload_json FROM settings_change_requests WHERE id=?').get(requestId) as { payload_json: string };
    assert.deepEqual(JSON.parse(pending.payload_json), [{ key: 'SA_PROCESSING_FEE_BPS', value: '800' }], 'only changed keys are queued');
    assert.equal((await call('usr_admin_1', '/operations/settings/rates-rules', 'PUT', { updates: [{ key: 'SA_PROCESSING_FEE_BPS', value: '700' }] })).status, 409, 'one pending change at a time');
    const settings = (await (await call('usr_admin_1', '/operations/settings')).json()) as { rateChangeRequests?: Array<{ id: string }> };
    assert.ok(settings.rateChangeRequests?.some((r) => r.id === requestId));

    const decide = (user: string, decision = 'APPROVE', notes?: string) =>
      call(user, `/operations/settings/change-requests/${requestId}/decide`, 'POST', { decision, notes });
    assert.equal((await decide('usr_admin_1')).status, 403, 'requester cannot approve');
    assert.equal((await decide('usr_qa_checker2', 'REJECT')).status, 400, 'reject needs a reason');
    const bell = (await (await call('checker', '/auth/notifications')).json()) as { notifications: Array<{ link?: string; tab?: string }> };
    assert.ok(JSON.stringify(bell).includes('settings:rates-rules'), 'approver is reminded');
    assert.equal((await decide('checker')).status, 202, 'first of two approvals');
    assert.equal(fee(), '900');
    assert.equal((await decide('checker')).status, 403, 'same approver cannot sign twice');
    assert.equal((await decide('usr_qa_checker2')).status, 200);
    assert.equal(fee(), '800');
    assert.equal((await decide('checker')).status, 409, 'already decided');
    const audit = db.prepare("SELECT reason FROM audit_events WHERE action='RATES_RULES_UPDATED' ORDER BY created_at DESC, rowid DESC LIMIT 1").get() as { reason: string };
    assert.match(audit.reason, /requested by .*approved by/);

    // Profile: lengths, email and a safe logo only.
    assert.equal((await call('usr_admin_1', '/operations/settings/profile', 'PUT', { companyName: 'x'.repeat(201) })).status, 400);
    assert.equal((await call('usr_admin_1', '/operations/settings/profile', 'PUT', { email: 'not-an-email' })).status, 400);
    assert.equal((await call('usr_admin_1', '/operations/settings/profile', 'PUT', { logoDataUrl: 'javascript:alert(1)' })).status, 400);
    assert.equal((await call('usr_admin_1', '/operations/settings/profile', 'PUT', { logoDataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' })).status, 400);
    assert.equal((await call('usr_admin_1', '/operations/settings/profile', 'PUT', { companyName: 'MKASH QA', logoDataUrl: 'data:image/png;base64,iVBORw0KGgo=' })).status, 200);

    // Widgets need a category and a true/false value.
    const role = db.prepare('SELECT id FROM system_roles LIMIT 1').get() as { id: string };
    assert.equal((await call('usr_admin_1', '/operations/settings/widgets', 'PUT', { roleId: role.id, items: [{ widgetKey: 'x', category: 'y', allowed: 'yes' }] })).status, 400);

    // Overrides store the record's real name, not a typed one.
    const sme = db.prepare('SELECT id, trading_name FROM smes LIMIT 1').get() as { id: string; trading_name: string } | undefined;
    if (sme) {
      const ovr = await call('usr_admin_1', '/operations/settings/rate-overrides', 'POST', { entityType: 'SME', entityId: sme.id, entityName: 'Someone Else Ltd', ruleKey: 'CUSTOM_MONTHLY_RATE_PCT', overrideValue: '2.5' });
      assert.equal(ovr.status, 409, 'company loan rates follow the Rates & Rules approval');
    }
    const partner = db.prepare('SELECT id, full_name FROM affiliates LIMIT 1').get() as { id: string; full_name: string };
    const own = await call('usr_admin_1', '/operations/settings/rate-overrides', 'POST', { entityType: 'AFFILIATE', entityId: partner.id, entityName: 'Someone Else Ltd', ruleKey: 'AFF_YEAR1_RATE_PCT', overrideValue: '0.5' });
    assert.ok([200, 201].includes(own.status));
    assert.equal(((await own.json()) as { override: { entity_name: string } }).override.entity_name, partner.full_name);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SEC-COLLATERAL-2: collateral revaluation follows the approval rule set in Settings', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const api = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const h = (user: string) => ({ Authorization: `Bearer ${user === 'checker' ? checkerToken(db) : createSessionForUser(user)}`, 'Content-Type': 'application/json' });
  const call = (user: string, path: string, method = 'GET', body?: unknown) =>
    fetch(api + path, { method, headers: h(user), body: body === undefined ? undefined : JSON.stringify(body) });
  const asset = db.prepare("SELECT id, valuation_cents FROM assets_collateral WHERE status != 'RELEASED' LIMIT 1").get() as { id: string; valuation_cents: number };
  const value = () => Number((db.prepare('SELECT valuation_cents FROM assets_collateral WHERE id=?').get(asset.id) as { valuation_cents: number }).valuation_cents);
  try {
    // Default: today's behaviour, applied at once.
    const first = Math.round(asset.valuation_cents / 100) + 1000;
    assert.equal((await call('usr_admin_1', `/credit/assets/${asset.id}/revalue`, 'POST', { valuationKes: first, valuerName: 'QA Valuers' })).status, 200);
    assert.equal(value(), first * 100);
    assert.equal((await call('usr_admin_1', `/credit/assets/${asset.id}/revalue`, 'POST', { valuationKes: first, valuerName: 'x'.repeat(201) })).status, 400);

    // Stricter rule: it waits for someone else.
    assert.equal((await call('usr_admin_1', '/approval-rules/controls', 'PUT', { controls: [{ key: 'COLLATERAL_REVALUATION', approvers: 1, allowInitiator: false }] })).status, 200);
    const queued = await call('usr_admin_1', `/credit/assets/${asset.id}/revalue`, 'POST', { valuationKes: first * 3, valuerName: 'QA Valuers', notes: 'Upward review' });
    assert.equal(queued.status, 202);
    const { requestId } = (await queued.json()) as { requestId: string };
    assert.equal(value(), first * 100, 'value unchanged while pending');
    assert.equal((await call('usr_admin_1', `/credit/assets/${asset.id}/revalue`, 'POST', { valuationKes: first * 2, valuerName: 'QA Valuers' })).status, 409);
    const list = (await (await call('usr_admin_1', '/credit/assets')).json()) as { revaluationRequests: Array<{ id: string }> };
    assert.ok(list.revaluationRequests.some((r) => r.id === requestId));
    const decide = (user: string, decision = 'APPROVE', notes?: string) =>
      call(user, `/credit/assets/revaluation-requests/${requestId}/decide`, 'POST', { decision, notes });
    assert.equal((await decide('usr_admin_1')).status, 403, 'requester cannot approve');
    const bell = (await (await call('checker', '/auth/notifications')).json()) as unknown;
    assert.ok(JSON.stringify(bell).includes('collateral revaluation'));
    assert.equal((await decide('checker', 'REJECT')).status, 400, 'reject needs a reason');
    assert.equal((await decide('checker')).status, 200);
    assert.equal(value(), first * 3 * 100);
    assert.equal((await decide('checker')).status, 409);
    const ev = db.prepare("SELECT notes FROM collateral_events WHERE asset_id=? AND event_type='REVALUATION' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(asset.id) as { notes: string };
    assert.match(ev.notes, /approved by QA Checker/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SEC-DASHBOARD: quick search matches whole national IDs only; preview cannot reach wider staff access', async () => {
  const db = setupFreshDb();
  db.prepare("INSERT INTO role_permissions VALUES (?, 'rol_credit_mgr','usr_credit_1','testing-dashboard','testing-dashboard:preview',1,CURRENT_TIMESTAMP)").run('qa-preview-grant');
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const api = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const h = (user: string) => ({ Authorization: `Bearer ${createSessionForUser(user)}`, 'Content-Type': 'application/json' });
  try {
    const person = db.prepare("SELECT full_name, national_id FROM individual_customers WHERE length(national_id) >= 6 LIMIT 1").get() as { full_name: string; national_id: string };
    const search = async (q: string) => (await fetch(`${api}/dashboard/quick-search?q=${encodeURIComponent(q)}`, { headers: h('usr_admin_1') }));
    const inCategory=async(category:string,q='')=>fetch(api+'/dashboard/quick-search?category='+category+'&q='+encodeURIComponent(q),{headers:h('usr_admin_1')});
    const sa=await (await inCategory('SALARY_ADVANCE','SA-000001')).json() as any;
    assert.equal(sa.results.length,1);
    assert.equal(sa.results[0].type,'SALARY_ADVANCE');
    assert.match(sa.results[0].subtitle,/Kevin/);
    assert.equal((await inCategory('INVALID')).status,400);
    for(const family of ['PAYROLL_BATCH','WORKING_CAPITAL','PAYROLL_FINANCING','SME','INDIVIDUAL','DIGITAL_INFRASTRUCTURE','INDIVIDUAL_LOAN']){
      const response=await inCategory(family);
      assert.equal(response.status,200);
      assert.ok(((await response.json()) as any).results.every((r:any)=>r.type===family));
    }
    const hits = async (q: string) => ((await (await search(q)).json()) as { results: Array<{ type: string; title: string }> }).results.filter((r) => r.type === 'INDIVIDUAL');
    assert.equal((await hits(person.national_id.slice(1, -1))).length, 0, 'ID fragments do not match');
    assert.ok((await hits(person.national_id)).some((r) => r.title === person.full_name), 'full ID matches');
    assert.equal((await hits('%')).length, 0, '% is not a wildcard');
    assert.equal((await search('x'.repeat(101))).status, 400);
    assert.equal((await fetch(`${api}/dashboard/seer-ai`, { method: 'POST', headers: h('usr_admin_1'), body: JSON.stringify({ prompt: 'x'.repeat(501) }) })).status, 400);

    // A credit manager with preview rights cannot open finance's wider view, but can preview a customer.
    const toFinance = await fetch(`${api}/auth/switch-persona`, { method: 'POST', headers: h('usr_credit_1'), body: JSON.stringify({ userId: 'usr_finance_1' }) });
    assert.equal(toFinance.status, 403);
    const customer = db.prepare("SELECT id FROM users WHERE portal='CLIENT' AND status='ACTIVE' LIMIT 1").get() as { id: string } | undefined;
    if (customer) {
      const toCustomer = await fetch(`${api}/auth/switch-persona`, { method: 'POST', headers: h('usr_credit_1'), body: JSON.stringify({ userId: customer.id }) });
      assert.equal(toCustomer.status, 200);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SEC-EMPLOYER: employer roles get least-privilege rights; sanctions screening stays internal', async () => {
  const db = setupFreshDb();
  const addUser = (id: string, role: string, phone: string) => db.prepare(`INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,sme_id,status,created_at)
    VALUES(?,?,?,?, 'disabled','SME',?,'sme_1','ACTIVE',CURRENT_TIMESTAMP)`).run(id, `${id}@example.invalid`, phone, `QA ${role}`, role);
  addUser('usr_qa_accounts', 'ACCOUNTS_OFFICER', '+254700199301');
  addUser('usr_qa_hr', 'HR_MANAGER', '+254700199302');
  db.prepare(`INSERT INTO verification_checks(id,subject_type,subject_id,provider,reference_no,result_status,summary,checked_by,checked_at)
    VALUES('vc_qa_sanctions','SME','sme_1','SANCTIONS','QA-SAN-1','MISMATCH','Possible watchlist match under review','Compliance',CURRENT_TIMESTAMP)`).run();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const api = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const h = (user: string) => ({ Authorization: `Bearer ${createSessionForUser(user)}`, 'Content-Type': 'application/json' });
  const call = (user: string, path: string, method = 'GET', body?: unknown) =>
    fetch(api + path, { method, headers: h(user), body: body === undefined ? undefined : JSON.stringify(body) });
  try {
    // Accounts Officer is view-only.
    assert.equal((await call('usr_qa_accounts', '/sme/branches', 'POST', { branchName: 'QA Site', county: 'Nairobi' })).status, 403);
    assert.equal((await call('usr_qa_accounts', '/sme/assets', 'POST', { title: 'QA', category: 'NETWORK_EQUIPMENT' })).status, 403);
    assert.equal((await call('usr_qa_accounts', '/sme/salary-advances/remit', 'POST', { advanceIds: ['x'], channel: 'MPESA', externalRef: 'QA1' })).status, 403);
    const overview = (await (await call('usr_qa_accounts', '/sme/overview')).json()) as { verificationChecks: Array<{ provider: string }>; teamRolePermissions: Record<string, { canPay: boolean; canAdd: boolean }> };
    assert.equal(overview.teamRolePermissions.ACCOUNTS_OFFICER.canAdd, false);
    assert.equal(overview.teamRolePermissions.FINANCE_MANAGER.canPay, true);
    assert.equal(overview.teamRolePermissions.HR_MANAGER.canPay, false);
    // Sanctions screening is hidden from the company, visible to Main.
    assert.ok(!overview.verificationChecks.some((c) => c.provider === 'SANCTIONS'));
    const kyc = (await (await call('usr_qa_accounts', '/crm/kyc')).json()) as { checks: Array<{ provider: string }> };
    assert.ok(!kyc.checks.some((c) => c.provider === 'SANCTIONS'));
    const adminView = (await (await call('usr_admin_1', '/sme/overview?smeId=sme_1')).json()) as { verificationChecks: Array<{ provider: string }> };
    assert.ok(adminView.verificationChecks.some((c) => c.provider === 'SANCTIONS'));
    // Any team member may reply on their own company's case.
    const own = db.prepare("SELECT id FROM support_cases WHERE portal='SME' AND requester_id='sme_1' LIMIT 1").get() as { id: string } | undefined;
    if (own) assert.equal((await call('usr_qa_accounts', `/sme/support-cases/${own.id}/reply`, 'POST', { body: 'Following up' })).status, 201);

    // Only senior roles take on company credit.
    const apply = { productFamily: 'WORKING_CAPITAL', requestedAmountKes: 300000, tenorDays: 90 };
    assert.equal((await call('usr_qa_hr', '/credit/applications', 'POST', apply)).status, 403);
    assert.equal((await call('usr_sme1_prep', '/credit/applications', 'POST', apply)).status, 403);
    // Employer forms are bounded.
    assert.equal((await call('usr_qa_hr', '/sme/branches', 'POST', { branchName: 'x'.repeat(121), county: 'Nairobi', address: 'Mombasa Rd' })).status, 400);
    assert.equal((await call('usr_qa_hr', '/sme/assets', 'POST', { title: 'QA rack', identifierOrSerial: 'S'.repeat(121), assetCategory: 'NETWORK_EQUIPMENT', valuationKes: 1000 })).status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('ROLLCALL-HR: HR Managers can prepare the monthly roll call; view-only roles cannot', async () => {
  const db = setupFreshDb();
  const addUser = (id: string, role: string, phone: string) => db.prepare(`INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,sme_id,status,created_at)
    VALUES(?,?,?,?, 'disabled','SME',?,'sme_1','ACTIVE',CURRENT_TIMESTAMP)`).run(id, `${id}@example.invalid`, phone, `QA ${role}`, role);
  addUser('usr_qa_hr2', 'HR_MANAGER', '+254700199311');
  addUser('usr_qa_acc2', 'ACCOUNTS_OFFICER', '+254700199312');
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const api = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const h = (user: string) => ({ Authorization: `Bearer ${createSessionForUser(user)}`, 'Content-Type': 'application/json' });
  try {
    const view = (await (await fetch(`${api}/sme/roster/monthly`, { headers: h('usr_qa_hr2') })).json()) as { period: string; revision: number; rows: unknown[]; canAdd: boolean };
    assert.equal(view.canAdd, true, 'HR may add employees to the roll call');
    const draft = (user: string) => fetch(`${api}/sme/roster/monthly`, { method: 'POST', headers: h(user),
      body: JSON.stringify({ action: 'DRAFT', period: view.period, revision: view.revision, rows: view.rows }) });
    const hr = await draft('usr_qa_hr2');
    assert.notEqual(hr.status, 403, await hr.clone().text());
    const acc = await draft('usr_qa_acc2');
    assert.equal(acc.status, 403);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SEC-CLIENT: client team roles get least-privilege rights and the account owner is protected', async () => {
  const db = setupFreshDb();
  const addUser = (id: string, role: string, phone: string) => db.prepare(`INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,individual_id,status,created_at)
    VALUES(?,?,?,?, 'disabled','CLIENT',?,'ind_1','ACTIVE',CURRENT_TIMESTAMP)`).run(id, `${id}@example.invalid`, phone, `QA ${role}`, role);
  addUser('usr_qa_cviewer', 'VIEWER', '+254700199401');
  addUser('usr_qa_cops', 'OPERATIONS_OFFICER', '+254700199402');
  addUser('usr_qa_cadmin', 'CLIENT_ADMIN', '+254700199403');
  addUser('usr_qa_cfin', 'FINANCE_MANAGER', '+254700199404');
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const api = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const h = (user: string) => ({ Authorization: `Bearer ${createSessionForUser(user)}`, 'Content-Type': 'application/json' });
  const call = (user: string, path: string, method = 'GET', body?: unknown) =>
    fetch(api + path, { method, headers: h(user), body: body === undefined ? undefined : JSON.stringify(body) });
  const mandate = { companyPaybillNo: '123456', companyAccountName: 'QA Shop', monthlyInstalmentKes: 30000 };
  try {
    // View-only users cannot change Split Payments or credit scoring.
    assert.equal((await call('usr_qa_cviewer', '/client-smart/split-payments/mandate', 'PUT', mandate)).status, 403);
    assert.equal((await call('usr_qa_cviewer', '/client-smart/scoring/assess', 'POST', { requestedAmountKes: 100000 })).status, 403);
    assert.equal((await call('usr_qa_cviewer', '/client-smart/scoring/documents', 'POST', {})).status, 403);
    assert.equal((await call('usr_qa_cviewer', '/client-smart/scoring')).status, 200);
    // Operations Officers can keep records but cannot move money or apply for credit.
    assert.equal((await call('usr_qa_cops', '/client-smart/split-payments/inflow', 'POST', { amountKes: 100 })).status, 403);
    assert.equal((await call('usr_qa_cops', '/credit/applications', 'POST', { productFamily: 'WORKING_CAPITAL' })).status, 403);
    // Mandate fields are checked.
    assert.equal((await call('usr_client_1', '/client-smart/split-payments/mandate', 'PUT', { ...mandate, companyPaybillNo: 'abc' })).status, 400);
    assert.equal((await call('usr_client_1', '/client-smart/split-payments/mandate', 'PUT', { ...mandate, webhookUrl: 'http://evil.example' })).status, 400);
    assert.equal((await call('usr_client_1', '/client-smart/split-payments/mandate', 'PUT', { ...mandate, companyAccountName: 42 })).status, 400);
    assert.equal((await call('usr_client_1', '/client-smart/split-payments/mandate', 'PUT', mandate)).status, 200);
    // MKASH staff need credit access to act on a borrower's scoring.
    assert.equal((await call('usr_finance_1', '/client-smart/scoring?ownerType=CLIENT&ownerId=ind_1')).status, 403);
    assert.equal((await call('usr_credit_1', '/client-smart/scoring?ownerType=CLIENT&ownerId=ind_1')).status, 200);
    // A client admin cannot lock out, demote, reset or remove the account owner.
    assert.equal((await call('usr_qa_cadmin', '/client-team/usr_client_1', 'PATCH', { status: 'SUSPENDED' })).status, 403);
    assert.equal((await call('usr_qa_cadmin', '/client-team/usr_client_1', 'PATCH', { role: 'VIEWER' })).status, 403);
    assert.equal((await call('usr_qa_cadmin', '/client-team/usr_client_1', 'PATCH', { password: 'Another-Strong-Pass-91!' })).status, 403);
    assert.equal((await call('usr_qa_cadmin', '/client-team/usr_client_1', 'DELETE')).status, 403);
    assert.equal((await call('usr_qa_cadmin', '/client-team/usr_qa_cops', 'PATCH', { role: 'INDIVIDUAL_BORROWER' })).status, 403);
    // ...but can still manage fellow team members, with field checks.
    assert.equal((await call('usr_qa_cadmin', '/client-team/usr_qa_cops', 'PATCH', { status: 'SUSPENDED' })).status, 200);
    assert.equal((await call('usr_qa_cadmin', '/client-team/usr_qa_cfin', 'PATCH', { phone: 12345 })).status, 400);
    assert.equal((await call('usr_client_1', '/client-team', 'POST', { fullName: 'QA New', email: 'not-an-email', role: 'VIEWER', password: 'Another-Strong-Pass-91!' })).status, 400);
    // The account owner keeps full control.
    assert.equal((await call('usr_client_1', '/client-team/usr_qa_cadmin', 'PATCH', { role: 'VIEWER' })).status, 200);
  } finally {
    server.close();
  }
});

test('SETUP-LINK: an emailed one-time link lets the login owner set and confirm a password', async () => {
  const db = setupFreshDb();
  const sent: string[] = [];
  const link = await sendPasswordSetupLink(db, 'usr_sme1_app', { id: 'usr_admin_1', role: 'SUPER_ADMIN' },
    async (_user, subject, text) => { sent.push(subject + '\n' + text); });
  assert.match(sent[0], /Set up your MKASH Payroll password/);
  const token = /https:\/\/payroll\.mkash\.co\.ke\/setup-password#([0-9a-f]{64})/.exec(sent[0])![1];
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const api = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/password-setup`;
  const post = (path: string, body: unknown, auth?: string) => fetch(api + path, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${createSessionForUser(auth)}` } : {}) }, body: JSON.stringify(body) });
  try {
    assert.equal(link.email, db.prepare("SELECT email FROM users WHERE id='usr_sme1_app'").get()!.email);
    const check = await post('/check', { token });
    assert.equal(check.status, 200);
    assert.equal(((await check.json()) as { portal: string }).portal, 'Payroll');
    assert.equal((await post('/complete', { token, password: 'Strong-Setup-Pass-71', confirm: 'Strong-Setup-Pass-72' })).status, 400);
    assert.equal((await post('/complete', { token, password: 'short', confirm: 'short' })).status, 400);
    assert.equal((await post('/complete', { token, password: 'Strong-Setup-Pass-71', confirm: 'Strong-Setup-Pass-71' })).status, 200);
    const user = db.prepare("SELECT password_hash, must_change_password FROM users WHERE id='usr_sme1_app'").get() as { password_hash: string; must_change_password: number };
    assert.ok(checkPassword('Strong-Setup-Pass-71', user.password_hash));
    assert.equal(user.must_change_password, 0);
    // One use only, and a bad token reveals nothing.
    assert.equal((await post('/complete', { token, password: 'Another-Setup-Pass-9', confirm: 'Another-Setup-Pass-9' })).status, 410);
    assert.equal((await post('/check', { token: 'f'.repeat(64) })).status, 410);
    // A newer link replaces an older unused one.
    await sendPasswordSetupLink(db, 'usr_sme1_app', { id: 'usr_admin_1', role: 'SUPER_ADMIN' }, async (_u, _s, text) => { sent.push(text); });
    const first = /#([0-9a-f]{64})/.exec(sent[1])![1];
    await sendPasswordSetupLink(db, 'usr_sme1_app', { id: 'usr_admin_1', role: 'SUPER_ADMIN' }, async (_u, _s, text) => { sent.push(text); });
    assert.equal((await post('/check', { token: first })).status, 410);
    // Sales logins get a link to the Main site.
    await sendPasswordSetupLink(db, 'usr_aff_1', { id: 'usr_admin_1', role: 'SUPER_ADMIN' }, async (_u, subject, text) => { sent.push(subject + '\n' + text); });
    assert.match(sent[sent.length - 1], /Set up your MKASH Sales password[\s\S]*https:\/\/app\.mkash\.co\.ke\/setup-password#[0-9a-f]{64}[\s\S]*choose Sales portal/);
    const salesToken = /#([0-9a-f]{64})/.exec(sent[sent.length - 1])![1];
    assert.equal((await post('/complete', { token: salesToken, password: 'Sales-Setup-Pass-44', confirm: 'Sales-Setup-Pass-44' })).status, 200);
    // Only a Super Admin may send links.
    assert.equal((await post('/send', { userId: 'usr_sme1_app' }, 'usr_credit_1')).status, 403);
    assert.ok(db.prepare("SELECT 1 FROM audit_events WHERE action='PASSWORD_SETUP_COMPLETED' AND entity_id='usr_sme1_app'").get());
  } finally {
    server.close();
  }
});

test('SEC-STAFF-PORTAL: only the employee can request an advance or use the menu, and menu input is checked', async () => {
  setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const api = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/employee`;
  const call = (user: string, path: string, method = 'GET', body?: unknown) => fetch(api + path, { method,
    headers: { Authorization: `Bearer ${createSessionForUser(user)}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  try {
    assert.equal((await call('usr_admin_1', '/salary-advance/request', 'POST', { employeeId: 'emp_1', amountKes: 3000, nationalId: '1' })).status, 403);
    assert.equal((await call('usr_admin_1', '/ussd', 'POST', { employeeId: 'emp_1', inputSequence: '' })).status, 403);
    assert.equal((await call('usr_admin_1', '/me?employeeId=emp_1')).status, 200);
    assert.equal((await call('usr_emp_1', '/ussd', 'POST', { inputSequence: { x: 1 } })).status, 400);
    assert.equal((await call('usr_emp_1', '/ussd', 'POST', { inputSequence: '1;DROP' })).status, 400);
    assert.equal((await call('usr_emp_1', '/salary-advance/request', 'POST', { amountKes: 3000, nationalId: '1', idempotencyKey: 'x'.repeat(200) })).status, 400);
    assert.equal((await call('usr_emp_1', '/ussd', 'POST', { inputSequence: '' })).status, 200);
    assert.equal((await call('usr_emp_1', '/ussd', 'POST', { cancelSession: true, sessionId: 'none' })).status, 200);
    assert.equal((await call('usr_emp_1', '/ussd', 'POST', { cancelSession: true, sessionId: null })).status, 200);
  } finally {
    server.close();
  }
});

test('SEC-PARTNER-PORTAL: partners see only their own records, cannot use staff routes, and cannot double-log a business', async () => {
  const db = setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const api = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/affiliate`;
  const call = (user: string, path: string, method = 'GET', body?: unknown) => fetch(api + path, { method,
    headers: { Authorization: `Bearer ${createSessionForUser(user)}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  try {
    const other = db.prepare("SELECT id FROM affiliates WHERE id <> 'aff_1' AND status='ACTIVE' LIMIT 1").get() as { id: string } | undefined;
    const referral = { businessName: 'QA Partner Shop', contactPerson: 'Jane QA', contactPhone: '+254733445566' };
    const logged = await call('usr_aff_1', '/referrals', 'POST', { ...referral, affiliateId: other?.id ?? 'ignored' });
    assert.equal(logged.status, 201);
    // A partner always logs for themselves, whatever partner id is sent.
    assert.equal(((await logged.json()) as { referral: { affiliate_id: string } }).referral.affiliate_id, 'aff_1');
    assert.equal((await call('usr_aff_1', '/referrals', 'POST', referral)).status, 409);
    if (other) assert.equal((await call('usr_admin_1', '/referrals', 'POST', { ...referral, affiliateId: other.id })).status, 409);
    const overview = (await (await call('usr_aff_1', '/overview')).json()) as { affiliate: { id: string }; referrals: Array<{ affiliate_id: string }>; commissions: Array<unknown> };
    assert.equal(overview.affiliate.id, 'aff_1');
    assert.ok(overview.referrals.every((r) => r.affiliate_id === 'aff_1'));
    // Staff-only routes are closed to partners.
    const refId = db.prepare("SELECT id FROM affiliate_referrals WHERE affiliate_id='aff_1' LIMIT 1").get()!.id;
    assert.equal((await call('usr_aff_1', `/referrals/${refId}/approve`, 'POST', {})).status, 403);
    assert.equal((await call('usr_aff_1', '/partners/aff_1', 'PATCH', { payoutAccount: '0700000000' })).status, 403);
    assert.equal((await call('usr_aff_1', '/aff_1/rate', 'PATCH', { rateBps: 100 })).status, 403);
    assert.equal((await call('usr_aff_1', '/commissions/run-portfolio', 'POST', {})).status, 403);
    assert.equal((await call('usr_aff_1', '/sales')).status, 403);
  } finally {
    server.close();
  }
});

test('USSD financing registration for a verified employee uses product-specific, single-use links without granting company access',async()=>{
  const db=setupFreshDb(),env=process.env,original=globalThis.fetch;
  const server=createApp({skipSeed:true}).listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const port=(server.address() as {port:number}).port;
  const before=()=>['users','salary_advances','payment_instructions','credit_applications','smes'].map(t=>db.prepare('SELECT count(*) n FROM '+t).get()?.n);
  const counts=before();
  const messages:any[]=[];
  const api=async(host:string,path:string,body?:object)=>{
    const r=await new Promise<http.IncomingMessage>((ok,fail)=>{
      const q=http.request({hostname:'127.0.0.1',port,path:'/api/'+path,method:body?'POST':'GET',headers:{host:host+'.mkash.co.ke',
        'X-Real-IP':'185.240.51.122','Content-Type':'application/json'}},ok);
      q.on('error',fail);q.end(JSON.stringify(body));
    });
    let text='';for await(const part of r)text+=part;
    return {status:r.statusCode,text};
  };
  async function dial(sid:string,steps:string[]){
    let input='',text='';
    for(const answer of ['3','32445566',...steps]){
      input+=input?'*'+answer:answer;
      const path='ussd/tilil?'+new URLSearchParams({SESSIONID:'reg'+sid,USSDCODE:'*658#',INPUT:input,NETWORK:'saf',MSISDN:'0714556677'});
      text=(await api('app',path)).text;
      if(text.startsWith('END')){assert.equal((await api('app',path)).text,text);break;}
    }
    return text;
  }
  try{
    process.env={...env,TILIL_USSD_INPUT:'cumulative',TILIL_USSD_REVIEW_ONLY:'true',MKASH_EMAIL_OTP_ENABLED:'true',
      RESEND_API_KEY:'re_local_test_only_0000000000000',MKASH_POLICY_VERSION:''};
    globalThis.fetch=async(url,init)=>{
      assert.equal(url,'https://api.resend.com/emails');
      const msg=JSON.parse(String(init?.body));messages.push(msg);
      return Response.json(msg.to[0]==='failure@example.org'?{}:{id:'receipt-'+messages.length});
    };
    const address='employee+finance@example.org';
    assert.match(await dial('invalid',['3','invalid']),/Invalid email/);
    assert.match(await dial('payroll',['3',address]),/^END An activation email has been sent.*Payroll portal/);
    assert.match(await dial('capital',['2','1',address]),/^END An activation email has been sent.*SME portal/);
    assert.match(await dial('fail',['3','failure@example.org']),/could not be confirmed/);
    assert.equal(messages.length,3);
    assert.equal(db.prepare("SELECT token_hash FROM financing_registrations WHERE delivery_id IS NULL").get()?.token_hash,null);
    const form={name:'Test Owner',business:'Test Company',terms:true,policy:true,version:'current'};
    const send=(host:string,token:string,extra={})=>api(host,'public/finance-registration',{...form,token,...extra});
    const payroll=messages[0].text.match(/https:\/\/payroll\.mkash\.co\.ke\/register-financing#(\w{64})/)[1];
    const wc=messages[1].text.match(/https:\/\/sme\.mkash\.co\.ke\/register-financing#(\w{64})/)[1];
    assert.deepEqual(messages[0].to,[address]);assert.deepEqual(messages[1].to,[address]);
    assert.equal((await send('payroll',payroll)).status,400);
    Object.assign(process.env,{MKASH_TERMS_URL:'https://example.org/terms',MKASH_DATA_POLICY_URL:'https://example.org/data',MKASH_POLICY_VERSION:'current'});
    assert.equal((await send('sme',payroll)).status,410);
    assert.equal((await send('payroll',wc)).status,410);
    for(const [host,token] of [['payroll',payroll],['sme',wc]]){
      assert.equal((await send(host,token,{check:true})).status,200);
      for(const fail of [{terms:false},{policy:false},{version:'old'}])assert.equal((await send(host,token,fail)).status,400);
      const result=await send(host,token);
      assert.equal(result.status,201,result.text);
      assert.equal((await send(host,token)).status,410);
    }
    assert.equal(db.prepare(`SELECT count(*) n FROM financing_registrations r JOIN leads l ON l.id=r.lead_id
      JOIN email_link_consents c ON c.source=r.id JOIN audit_events a ON a.entity_id=l.id AND a.correlation_id=r.id
      WHERE l.source='USSD' AND r.token_hash IS NULL AND r.caller_id='usr_emp_1'`).get()?.n,2);
    assert.deepEqual(before(),counts);
  }finally{globalThis.fetch=original;process.env=env;server.close();}
});

test('SEC-CSP: every response carries a script-restricting content security policy', async () => {
  setupFreshDb();
  const server = http.createServer(createApp({ skipSeed: true }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const csp = (await fetch(base + '/api/health')).headers.get('content-security-policy') || '';
    assert.equal(csp, CONTENT_SECURITY_POLICY);
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.doesNotMatch(csp, /script-src[^;]*unsafe/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'self'/);
  } finally {
    server.close();
  }
});

test('Payroll B2C only funds verified employee results and keeps unknown payouts reserved',async()=>{
  const db=setupFreshDb(), server=http.createServer(createApp({skipSeed:true}));
  await new Promise<void>(ok=>server.listen(0,'127.0.0.1',ok));
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api';
  const admin=createSessionForUser('usr_admin_1'), owner=createSessionForUser('usr_sme1_app');
  async function call(token:string,path:string,body?:any,expected=200){
    const res=await fetch(base+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:body&&JSON.stringify(body)});
    const text=await res.text();
    assert.equal(res.status,expected,path+' '+text.slice(0,200));
    return JSON.parse(text);
  }
  try{
    const batch=preparePayrollBatch(db,{smeId:'sme_1',periodLabel:'2026-11',facilityId:'fac_pf_1',preparedBy:'usr_sme1_prep',
      lines:[{employeeId:'emp_1',netSalaryCents:2955900},{employeeId:'emp_2',netSalaryCents:2955900}]}).batch!;
    const path='/sme/payroll-batches/'+batch.id;
    const send=path+'/disburse-mpesa',body={version:batch.version,amount:batch.total_payout_cents,attempts:[null,null],confirm:true};
    const txs=()=>db.prepare("SELECT * FROM mpesa_b2c_transactions WHERE source_type='PAYROLL_LINE' ORDER BY rowid").all() as any[];
    await call(admin,send,body,409);
    await call(owner,path+'/sme-approve',{version:batch.version});
    await call(owner,send,body,403);
    await call(admin,send,{...body,amount:1},409);
    const dashboard=async()=>Object.fromEntries((await call(admin,'/dashboard/overview')).coreMetrics.map((m:any)=>[m.id,m.valueCents]));
    const before=await dashboard();
    assert.equal(txs().length,0);
    await call(admin,send,body);
    await call(admin,send,body,409);
    await call(admin,path+'/release',{},400);
    const [a,b]=txs();
    assert.equal(txs().length,2);
    assert.equal(a.daraja_mode,'SANDBOX_SIMULATED');
    assert.equal(b.command_id,'BusinessPayment');
    assert.deepEqual(await dashboard(),before);
    const result=(t:any,receipt:string,delta=0,code=0)=>({Result:{ConversationID:t.conversation_id,
      OriginatorConversationID:t.originator_conversation_id,ResultCode:code,TransactionID:receipt,
      ResultParameters:{ResultParameter:[{Key:'TransactionAmount',Value:t.amount_cents/100+delta}]}}});
    const url='/mpesa/b2c/result';
    await call('',url,result(a,'PAYROLL01',1),400);
    await call('',url,result(a,'PAYROLL01'));
    await call('',url,result(a,'PAYROLL01'));
    assert.equal((await call(admin,path)).batch.status,'PARTIALLY_DISBURSED');
    const part=await dashboard();
    assert.ok(part.pf_exposure>before.pf_exposure && part.demand_pipeline<before.demand_pipeline);
    await call('','/mpesa/b2c/timeout',result(b,''));
    await call(admin,send,{...body,amount:b.amount_cents,attempts:[b.id]},409);
    await call('',url,result(b,'PAYROLL01'),400);
    await call('',url,result(b,'PAYROLL02'));
    const paid=await call(admin,path),after=await dashboard();
    assert.equal(paid.batch.status,'DISBURSED');
    assert.equal(after.pf_exposure-before.pf_exposure,paid.batch.funded_cents);
    assert.equal(before.demand_pipeline-after.demand_pipeline,paid.batch.funded_cents);
    assert.equal(before.sa_exposure-after.sa_exposure,batch.total_sa_deduction_cents);
    assert.equal(db.prepare("SELECT count(*) n FROM reconciliation_entries WHERE statement_ref LIKE 'PAYROLL0%' AND match_status='MATCHED'").get()!.n,2);
    assert.equal(db.prepare("SELECT count(*) n FROM payment_instructions WHERE source_type='PAYROLL_LINE' AND status='SUCCESS'").get()!.n,2);
    assert.equal(db.prepare("SELECT count(*) n FROM journals WHERE source_module='PAYROLL_FINANCING' AND source_event_id=?").get(batch.id)!.n,2);
    assert.equal(db.prepare("SELECT SUM(debit_cents-credit_cents) n FROM journal_lines WHERE journal_id IN (SELECT id FROM journals WHERE source_event_id=?)").get(batch.id)!.n,0);
    await call(admin,send,body,409);
  }finally{server.close()}
});

test('Employer payment channels require evidence and an independent decision before revising prepared payroll',async()=>{
  const db=setupFreshDb(), server=http.createServer(createApp({skipSeed:true}));
  await new Promise<void>(ok=>server.listen(0,'127.0.0.1',ok));
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api';
  const admin=createSessionForUser('usr_admin_1'),owner=createSessionForUser('usr_sme1_app');
  const call=(path:string,body?:any,token=admin)=>fetch(base+path,{method:body?'POST':'GET',
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
  const exposure=async()=>((await (await call('/dashboard/overview')).json()) as any).coreMetrics.find((m:any)=>m.id==='sa_exposure').valueCents;
  try{
    const batch=preparePayrollBatch(db,{smeId:'sme_1',periodLabel:'2026-11',facilityId:'fac_pf_1',preparedBy:'usr_sme1_prep',
      lines:[{employeeId:'emp_2',netSalaryCents:2955900}]}).batch!;
    const path='/sme/payroll-batches/'+batch.id;
    const company=db.prepare("SELECT legal_name FROM smes WHERE id='sme_1'").get()!.legal_name;
    const slip='data:application/pdf;base64,'+Buffer.from('%PDF-1.6\n%Example payment\n%%EOF').toString('base64');
    let version=1,balance=1000000;
    for(const channel of ['BANK_TRANSFER','CHEQUE','MPESA']){
      const before=await exposure(),ext='TEST-SA-'+channel;
      const evidence=await call('/finance/reconciliations/import',{statementRef:ext,counterparty:company,amountKes:20,channel,direction:'INBOUND',valueDate:todayNairobiISO()});
      assert.ok(evidence.ok,await evidence.clone().text());
      const statementId=(await evidence.json() as any).entry.id;
      const body={channel,externalRef:ext,smeId:'sme_1',advanceIds:['sa_seed_1'],reviseDraft:true,statementId,
        allocations:[{advanceId:'sa_seed_1',amountCents:2000,balanceCents:balance}],
        bankSlip:channel==='BANK_TRANSFER'?slip:undefined,cleared:channel==='CHEQUE'};
      const url='/finance/salary-advance-remittance';
      if(channel==='CHEQUE')assert.equal((await call(url,{...body,cleared:false})).status,400);
      if(channel==='BANK_TRANSFER')assert.equal((await call(url,{...body,bankSlip:'invalid'})).status,400);
      const submitted=await call(url,body);
      assert.equal(submitted.status,202,await submitted.clone().text());
      const id=(await submitted.clone().json() as any).id;
      if(channel==='BANK_TRANSFER'){
        const file='/finance/repayments/'+id+'/slip';
        assert.equal((await call(file,undefined,owner)).status,403);
        assert.match(await (await call(file)).text(),/^%PDF/);
      }
      assert.equal((await call('/finance/repayments/'+id,{decision:'APPROVE',note:'maker'})).status,403);
      assert.equal((await call(path+'/sme-approve',{version},owner)).status,400);
      assert.equal(await exposure(),before);
      const approved=await approveRecordedPayment(submitted);
      assert.equal(approved.status,200,await approved.clone().text());
      balance-=2000;
      assert.equal(await exposure(),before-2000);
      const revised=await (await call(path,undefined,owner)).json() as any;
      assert.equal(revised.batch.total_sa_deduction_cents,balance);
      assert.equal(revised.batch.total_payout_cents,2955900-balance);
      assert.equal(revised.batch.version,++version);
      assert.equal(revised.batch.pending_payment_reviews,0);
    }
    const {ingestC2bTransaction}=await import('../src/domain/mpesaDaraja.js');
    const {transaction:tx}=ingestC2bTransaction(db,{transId:'PENDINGREV01',amountKes:20,msisdn:'254700000001',
      sourceChannel:'SANDBOX_SIMULATED',billRefNumber:'NOACCOUNT',actorUserId:'usr_admin_1'});
    const submitted=await call('/mpesa/c2b/'+tx.id+'/allocate',{smeId:'sme_1',allocations:[
      {advanceId:'sa_seed_1',amountCents:2000,balanceCents:balance}]});
    assert.equal(submitted.status,202,await submitted.clone().text());
    const resolve=await call('/finance/reconciliations/'+tx.reconciliation_id+'/resolve',{notes:'Close exception'});
    assert.equal(resolve.status,400);
    db.prepare("UPDATE reconciliation_entries SET match_status='RESOLVED',variance_cents=0 WHERE id=?").run(tx.reconciliation_id);
    const approved=await approveRecordedPayment(submitted);
    assert.equal(approved.status,200,await approved.clone().text());
    assert.equal(db.prepare('SELECT allocation_status FROM mpesa_c2b_transactions WHERE id=?').get(tx.id)!.allocation_status,'ALLOCATED');
    assert.equal(db.prepare('SELECT total_sa_deduction_cents FROM payroll_batches WHERE id=?').get(batch.id)!.total_sa_deduction_cents,balance-2000);
    version++;
    assert.equal((await call(path+'/sme-approve',{version},owner)).status,200);
  }finally{server.close()}
});
