import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';

test('Company-only SME login keeps one borrower across dashboard, documents, facilities and team',async()=>{
  const db=resetDbForTests(':memory:'),env=process.env,original=globalThis.fetch;
  seedDatabase(db);
  const server=createApp({skipSeed:true}).listen(0,'127.0.0.1');
  await new Promise<void>(ok=>server.once('listening',ok));
  const port=(server.address() as {port:number}).port;
  let token='',code='';
  const api=async(path:string,body?:object,host='sme')=>{
    const r=await new Promise<http.IncomingMessage>((ok,fail)=>{
      const q=http.request({hostname:'127.0.0.1',port,path:'/api/'+path,method:body?'POST':'GET',headers:{
        host:host+'.mkash.co.ke','Content-Type':'application/json',Authorization:'Bearer '+token}},ok);
      q.on('error',fail);q.end(JSON.stringify(body));
    });
    let text='';for await(const part of r)text+=part;
    return {status:r.statusCode,json:JSON.parse(text)};
  };
  const get=async(path:string)=>{
    const r=await api(path);assert.equal(r.status,200,path+' '+r.json.error);return r.json;
  };
  try{
    process.env={...env,TILIL_API_KEY:'mock'};
    globalThis.fetch=async(url,init)=>{
      assert.equal(url,'https://api.tililtech.com/sms/v3/sendsms');
      code=JSON.parse(String(init!.body)).message.match(/\b\d{6}\b/)[0];
      return Response.json([{status_code:1000}]);
    };
    db.exec("UPDATE users SET portal='CLIENT',role='CLIENT_ADMIN',role_id='rol_client_admin' WHERE id='usr_sme1_app'");
    const login={identifier:'approver@savannafiber.co.ke',password:'Ritch@2026!'};
    assert.equal((await api('auth/login',login,'payroll')).status,401);
    const start=await api('auth/login',login);assert.equal(start.status,200,start.json.error);
    const factor={challenge:start.json.challenge,method:'sms'};
    assert.equal((await api('auth/mfa/send',factor)).status,200);
    const auth=await api('auth/mfa/verify',{...factor,code});
    assert.equal(auth.status,200,auth.json.error);
    token=auth.json.token;assert.ok(token);
    assert.equal(auth.json.user.smeId,'sme_1');assert.equal(auth.json.user.individualId,null);
    assert.equal((await api('credit/facilities',undefined,'payroll')).status,403);
    const profile=await get('crm/kyc');
    assert.equal(profile.profile.id,'sme_1');assert.match(profile.profile.full_name,/Savanna/);
    assert.ok(profile.documents.every((d:any)=>d.subject_type==='SME'&&d.subject_id==='sme_1'));
    const items=await get('credit/facilities');
    assert.ok(items.facilities.length>0);
    assert.ok([...items.facilities,...items.receipts].every(f=>f.obligor_type==='SME'&&f.obligor_id==='sme_1'));
    const other=db.prepare("SELECT id FROM facilities WHERE obligor_type='INDIVIDUAL' LIMIT 1").get()!;
    assert.equal((await api('credit/facilities/'+other.id+'/statement')).status,403);
    assert.ok((await get('credit/applications')).applications.every((a:any)=>a.borrower_type==='SME'&&a.borrower_id==='sme_1'));
    const team=await get('client-team?individualId=ind_1');
    assert.deepEqual(team.users.map((u:any)=>u.id),['usr_sme1_app']);
    assert.equal(team.profile.id,'sme_1');
    await get('client-smart/scoring');await get('client-smart/split-payments');
    await get('operations/support-cases?includeMessages=true');
    const add=await api('client-team',{fullName:'Team member',email:'member@example.org',role:'VIEWER',password:'ExamplePassword-2027',individualId:'ind_1'});
    assert.equal(add.status,201,add.json.error);
    const saved=db.prepare("SELECT sme_id,individual_id FROM users WHERE id=?").get(add.json.user.id)!;
    assert.equal(saved.sme_id,'sme_1');assert.equal(saved.individual_id,null);
  }finally{process.env=env;globalThis.fetch=original;server.close();}
});
