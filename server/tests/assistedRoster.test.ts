import test from 'node:test';
import assert from 'node:assert/strict';
import {resetDbForTests} from '../src/db/index.js';
import {seedDatabase} from '../src/db/seed.js';
import {createApp} from '../src/app.js';
import {createSessionForUser} from '../src/middleware/auth.js';

test('Main prepares additions only, HR signs and another Main approver publishes',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.UTC(2027,0,9)});
 const db=resetDbForTests(':memory:');seedDatabase(db);
 db.exec(`INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,role_id,status,created_at)
    SELECT 'other_admin','other@example.test','+254711111165','Other Tester',password_hash,portal,role,role_id,status,created_at FROM users WHERE id='usr_admin_1'`);
 const server=createApp({skipSeed:true}).listen(0,'127.0.0.1');
 await new Promise<void>(resolve=>server.once('listening',resolve));
 const url='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/sme/roster/monthly';
 const maker=createSessionForUser('usr_admin_1'),hr=createSessionForUser('usr_sme2_owner'),other=createSessionForUser('other_admin');
 const smeId='sme_2';
 async function call(token:string,body?:any,status=200){
   const res=await fetch(url+'?smeId='+smeId+'&assist=1',{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'content-type':'application/json'},body:body&&JSON.stringify({...body,smeId})});
   const data=await res.json() as any;
   assert.equal(res.status,status,String(data.error||''));return data;
 }
 try{
   const draft=await call(maker);
   assert(draft.assisted);
   const additions=[{id:'',name:'Test Case',phone:'0700000123',idNo:'55500012',email:'',salary:'25000',status:'ACTIVE',channel:'MPESA'}];
   const count=()=>db.prepare('select count(*) n from sme_employees where sme_id=?').get(smeId)!.n;
   const before=Number(count());
   const data={period:draft.period,revision:draft.revision,action:'DRAFT',assist:true,additions};
   await call(maker,{...data,rows:[]},409);
   await call(maker,data);
   await call(maker,data,409);
   assert.equal(count(),before);
   const forHR=await call(hr);
   assert.equal(forHR.rows.length,draft.rows.length+1);
   const submit={action:'SUBMITTED',period:draft.period,revision:forHR.revision,rows:forHR.rows.map((r:any)=>({...r,status:r.status||'ACTIVE'}))};
   await call(maker,submit,403);
   await call(hr,submit);
   const review=await call(maker);
   assert(!review.canReview);
   const approval={action:'APPROVED',period:draft.period,revision:review.revision};
   await call(maker,approval,409);
   await call(other,approval);
   assert.equal(count(),before+1);
 }finally{server.close()}
});
