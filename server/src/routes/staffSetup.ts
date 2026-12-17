import { Router } from 'express';
import { getDb,runInTx } from '../db/index.js';
import { withProvenanceActor } from '../db/provenance.js';
import { invitationDigest, pendingStaff,recordRegistration } from '../domain/staffRegistration.js';
import { checkSms, limited, portalHost, sendCode, type Challenge } from '../domain/loginMfa.js';
import { nowNairobiISO } from '../domain/money.js';
import { hashPassword } from '../domain/passwords.js';

export const staffSetup=Router();
const codes=new Map<string,Challenge>();
const invalid='This link is invalid, expired or already used. Contact HR for help.';

staffSetup.post(['/code','/complete'],async(req,res)=>{
  if (portalHost(req)!=='EMPLOYEE') return void res.sendStatus(404);
  res.set('Cache-Control','private, no-store');
  const token=req.body?.token;
  if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token)) return void res.status(400).json({error:invalid});
  const db=getDb(),digest=invitationDigest(token);
  const pending=()=>db.prepare(pendingStaff+' AND r.token_hash=? AND r.expires_ms>?').get(digest,Date.now());
  const row=pending();
  if(!row) return void res.status(410).json({error:invalid});
  const id=String(row.id),phone=String(row.phone);
  for (const [k,v] of codes) if(v.expires<=Date.now()) codes.delete(k);
  if(req.path==='/code') {
    if (codes.get(digest)?.sending || limited(db,'invite:'+id,1,60000) || limited(db,'texts:'+phone,8,900000))
      return void res.status(429).json({error:'Please wait before requesting another code.'});
    const item:Challenge={userId:id,portal:'EMPLOYEE',fingerprint:digest,expires:Date.now()+300000};
    codes.set(digest,item);
    // Use only the phone on the HR registration, never an existing login or a QA override.
    try {await sendCode(db,phone,item);}
    catch {codes.delete(digest);return void res.status(503).json({error:'SMS could not be sent. Try again in a minute.'});}
    return void res.json({last4:phone.slice(-4)});
  }
  const {code,password,confirm}=req.body;
  if(typeof password!=='string'||password.trim().length<12||password.length>128||new Set(password).size<5||
      password.trim().toLowerCase()===row.email||password!==confirm)
    return void res.status(400).json({error:'Enter matching passwords with 12 to 128 characters and at least five different characters.'});
  const item=codes.get(digest);
  if(!item || item.userId!==id || item.expires<=Date.now() || typeof code!=='string'||!/^\d{6}$/.test(code)
      || limited(db,'verify-registration:'+id,5,300000)||!checkSms(item,code))
    return void res.status(400).json({error:'Invalid or expired code. Check the SMS or request another code.'});
  codes.delete(digest);
  const actor='registration:'+id;
  const hash=hashPassword(password);
  const ok=withProvenanceActor(actor,()=>runInTx(db,()=>{
    if(!pending())return false;
    const result=db.prepare(`UPDATE staff_registrations SET password_hash=?,verified_at=?,token_hash=NULL,expires_ms=NULL
      WHERE id=? AND token_hash=? AND verified_at IS NULL AND expires_ms>?`).run(hash,nowNairobiISO(),id,digest,Date.now());
    if(!result.changes)return false;
    recordRegistration(db,actor,'STAFF_PASSWORD_REGISTERED','STAFF_REGISTRATION',id,String(row.sme_id),
      {staffId:row.staff_id,emailLink:true,sms:true,access:'PENDING'});
    return true;
  }));
  if(!ok)return void res.status(410).json({error:invalid});
  res.json({status:'PENDING'});
});
