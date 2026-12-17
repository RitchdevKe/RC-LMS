import { policies,acceptance,recordConsent } from '../domain/emailLinks.js';
import { Router } from 'express';
import { getDb,runInTx } from '../db/index.js';
import { withProvenanceActor } from '../db/provenance.js';
import { activateVerifiedStaff, invitationDigest, pendingStaff,recordRegistration } from '../domain/staffRegistration.js';
import { checkSms, limited, portalHost, sendCode, type Challenge } from '../domain/loginMfa.js';
import { nowNairobiISO } from '../domain/money.js';
import { hashPassword } from '../domain/passwords.js';

export const staffSetup=Router();
const codes=new Map<string,Challenge>();
const invalid='This setup link is incomplete or no longer valid. Open the latest invitation in your email.';

staffSetup.post(['/code','/complete'],async(req,res)=>{
  if (portalHost(req)!=='EMPLOYEE') return void res.sendStatus(404);
  res.set('Cache-Control','private, no-store');
  const token=req.body?.token;
  if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token)) return void res.status(400).json({error:invalid});
  const db=getDb(),digest=invitationDigest(token);
  const pending=()=>db.prepare(pendingStaff+' AND r.token_hash=? AND r.expires_ms>?').get(digest,Date.now());
  const row=pending();
  if(!row) {
    const used=db.prepare('SELECT 1 FROM staff_portal_access WHERE consumed_digest=?').get(digest);
    const invite=db.prepare('SELECT expires_ms FROM staff_registrations WHERE token_hash=?').get(digest);
    const error=used ? 'Your password is already set. Sign in with your Staff email or phone number.'
      : invite && Number(invite.expires_ms)<=Date.now() ? 'Your 24-hour invitation has expired. Call MKASH Customer Care for a new link.'
      : invite ? 'Your registration details changed. Contact MKASH Customer Care to confirm your email and mobile number.' : invalid;
    return void res.status(410).json({error,used:!!used});
  }
  const id=String(row.id),phone=String(row.phone);
  for (const [k,v] of codes) if(v.expires<=Date.now()) codes.delete(k);
  const prior=!!db.prepare('SELECT 1 FROM prior_staff_invites WHERE id=? AND token_hash=? AND expires_ms=? AND expires_ms>?')
    .get(id,digest,row.expires_ms,Date.now());
  if(!prior&&!policies())return void res.status(503).json({error:'Staff registration is waiting for MKASH policy documents. Call 0722 592 592.'});
  if(req.path==='/code') {
    if (codes.get(digest)?.sending || limited(db,'invite:'+id,1,60000))
      return void res.status(429).json({error:'We already requested a code. Wait one minute before resending.'});
    if (limited(db,'texts:'+phone,8,900000))
      return void res.status(429).json({error:'SMS request limit reached. Try again in 15 minutes.'});
    const item:Challenge={userId:id,portal:'EMPLOYEE',fingerprint:digest,expires:Date.now()+300000};
    codes.set(digest,item);
    // Use only the phone on the HR registration, never an existing login or a QA override.
    try {await sendCode(db,phone,item);}
    catch {codes.delete(digest);return void res.status(503).json({error:'SMS could not be sent. Try again in a minute.'});}
    return void res.json({last4:phone.slice(-4),prior});
  }
  const docs=acceptance(req.body);
  if(!prior&&!docs)return void res.status(400).json({error:'Review and accept both current policies before continuing.'});
  const {code,password,confirm}=req.body;
  if(typeof password!=='string'||password.trim().length<12||password.length>128)
    return void res.status(400).json({error:'Use 12 to 128 characters for your password.'});
  if(password!==confirm) return void res.status(400).json({error:'The passwords do not match. Re-enter the confirmation.'});
  if(password.trim().toLowerCase()===row.email)
    return void res.status(400).json({error:'Choose a password different from your email address.'});
  if(new Set(password).size<5) return void res.status(400).json({error:'Use at least five different characters in your password.'});
  const item=codes.get(digest);
  if(!item || item.userId!==id || item.expires<=Date.now())
    return void res.status(400).json({error:'Your SMS code has expired. Select Resend code to get a new one.'});
  if(typeof code!=='string'||!/^\d{6}$/.test(code))return void res.status(400).json({error:'Enter all six digits from the SMS.'});
  if(limited(db,'verify-registration:'+id,5,300000))
    return void res.status(429).json({error:'Too many attempts. Wait five minutes and request a new SMS code.'});
  if(!checkSms(item,code))
    return void res.status(400).json({error:'That code does not match the latest SMS sent to the number ending in '+phone.slice(-4)+'.'});
  codes.delete(digest);
  const actor='registration:'+id;
  const hash=hashPassword(password);
  const ok=withProvenanceActor(actor,()=>runInTx(db,()=>{
    if(!pending())return false;
    const result=db.prepare(`UPDATE staff_registrations SET password_hash=?,verified_at=?,token_hash=NULL,expires_ms=NULL
      WHERE id=? AND token_hash=? AND verified_at IS NULL AND expires_ms>?`).run(hash,nowNairobiISO(),id,digest,Date.now());
    if(!result.changes)return false;
    if(prior)db.prepare('DELETE FROM prior_staff_invites WHERE id=?').run(id);
    else recordConsent(db,actor,'STAFF_SETUP',id,docs!);
    recordRegistration(db,actor,'STAFF_PASSWORD_REGISTERED','STAFF_REGISTRATION',id,String(row.sme_id),
      {staffId:row.staff_id,emailLink:true,sms:true,access:'VERIFIED',priorInvitation:prior});
    if(!activateVerifiedStaff(db,id,digest)) throw Error('Staff registration changed');
    return true;
  }));
  if(!ok)return void res.status(410).json({error:invalid});
  res.json({status:'ACTIVE'});
});
