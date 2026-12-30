import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Router, type Request } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { withProvenanceActor } from '../db/provenance.js';
import { clearPasswordAttempts, emailEnabled, fingerprint, limited, loginPortal, loginUser,
  sendAccountMail, validMailbox, type LoginUser } from '../domain/loginMfa.js';
import { nowNairobiISO } from '../domain/money.js';
import { checkPassword, hashPassword, passwordPolicyError } from '../domain/passwords.js';

// Recovery proofs cannot be used as MFA challenges or portal sessions.
type Recovery = { binding:string; expires:number; code?:Buffer; proof?:Buffer };
const stores = new WeakMap<DatabaseSync, Map<string,Recovery>>();
const secret = randomBytes(32);
const digest = (value:string) => createHmac('sha256',secret).update(value).digest();
const codeMinutes = 10;
const proofLifetime = 300_000;
const portals:Record<string,{name:string;base:string}> = {
  ADMIN:{name:'Main',base:'https://app.mkash.co.ke/'},
  AFFILIATE:{name:'Sales',base:'https://app.mkash.co.ke/'},
  EMPLOYEE:{name:'Staff',base:'https://staff.mkash.co.ke/'},
  CLIENT:{name:'SME',base:'https://sme.mkash.co.ke/'},
  SME:{name:'Payroll',base:'https://payroll.mkash.co.ke/'}
};

function audit(db:DatabaseSync,user:LoginUser,action:string,verified=false,reference=newId('rec'),delivery?:{elapsedMs:number;providerId?:string}) {
  db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,reason,after_json,created_at)
    VALUES(?,?,?,?,?,?,?,'USER',?,'Email password recovery',?,?)`)
    .run(newId('aud'),reference,verified?user.id:'SERVICE:password-recovery',verified?user.role:'SYSTEM',
      user.portal,user.sme_id,action,user.id,delivery?JSON.stringify(delivery):null,nowNairobiISO());
}

// A delegated sign-in must never reset the owner's password from a linked portal.
function recoveryOwner(db:DatabaseSync,email:string,portal:string) {
  const user=loginUser(db,email,portal);
  if (user && !user.grant_id && user.portal===portal && user.email.trim().toLowerCase()===email) return user;
}

// Only the registered mailbox should learn where a login exists. No code or
// recovery proof is created here, and an earlier valid code stays usable.
function notifyWrongPortal(db:DatabaseSync,email:string,attempted:string,reference:string) {
  const matches=Object.keys(portals).filter(p=>p!==attempted)
    .map(p=>recoveryOwner(db,email,p)).filter((u):u is LoginUser=>!!u);
  if (matches.length!==1 || limited(db,'recovery-hint:'+email,1,900000)
      || limited(db,'recovery-hints-total',20,86400000)) return;
  const user=matches[0];
  const {name,base}=portals[user.portal];
  const requestLink=base+(user.portal==='AFFILIATE'?'?reset=request-sales':'?reset=request');
  void sendAccountMail({email:user.email.trim()},'Use the MKASH '+name+' portal to reset your password',
    'A password reset was requested on the MKASH '+portals[attempted].name+' portal. This email is not registered for password resets there. No reset code was sent for that request.\n\n'+
    'To request a code, open the '+name+' portal: '+requestLink+'\n\nIf you did not request a password reset, ignore this notice. Your password has not changed.',reference)
    .then(()=>audit(db,user,'PASSWORD_RECOVERY_PORTAL_NOTICE_ACCEPTED',false,reference),
      ()=>audit(db,user,'PASSWORD_RECOVERY_PORTAL_NOTICE_FAILED',false,reference))
    .catch(()=>console.error('Recovery notice audit failed'));
}

export function passwordRecovery(clientIp:(req:Request)=>string) {
  const router=Router();
  router.post('/:step',(req,res)=>{
    const {step}=req.params;
    res.set('Cache-Control','private, no-store');
    const db=getDb(), portal=loginPortal(req);
    const email=typeof req.body?.email==='string' ? req.body.email.trim().toLowerCase() : '';
    if (!Object.hasOwn(portals,portal) || !validMailbox(email))
      return void res.status(400).json({error:'Enter your registered email address on the correct portal.'});
    if (!emailEnabled()) return void res.status(503).json({error:'Email recovery is temporarily unavailable. Call MKASH on 0722 592 592.'});
    const ip=clientIp(req);
    if (limited(db,'recovery-ip:'+ip,60,900000))
      return void res.status(429).json({error:'Too many attempts. Try again in 15 minutes.'});

    const records=stores.get(db) ?? new Map<string,Recovery>();
    stores.set(db,records);
    const now=Date.now();
    for (const [id,item] of records) if (item.expires<=now) records.delete(id);

    if (step==='request') {
      if (limited(db,'recovery-request:'+ip,12,900000))
        return void res.status(429).json({error:'Too many requests. Try again in 15 minutes.'});
      // Keep the public result identical for every address. Only the audit trail
      // distinguishes a missing account, cooldown and provider failure.
      const reference=newId('rec');
      res.set('X-Recovery-Reference',reference).status(202).json({accepted:true});
      const user=recoveryOwner(db,email,portal);
      if (!user) {
        db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,reason,created_at)
          VALUES(?,?,'SERVICE:password-recovery','SYSTEM',?,'PASSWORD_RECOVERY_NO_MATCH','PASSWORD_RECOVERY',?,'No unique active login for this portal',?)`)
          .run(newId('aud'),reference,portal,reference,nowNairobiISO());
        notifyWrongPortal(db,email,portal,reference);
        return;
      }
      const log=(action:string)=>audit(db,user,'PASSWORD_RECOVERY_'+action,false,reference);
      if (limited(db,'recovery-send:'+user.id,1,60000)) return log('COOLDOWN');
      if (limited(db,'recovery-mailbox:'+email,4,900000) || limited(db,'recovery-total',40,86400000))
        return log('LIMITED');
      const code=String(randomInt(1000000)).padStart(6,'0');
      const binding=fingerprint(user);
      const {name,base}=portals[portal];
      const link=base+(portal==='AFFILIATE'?'?reset=sales':'?reset=code');
      const previous=records.get(user.id);
      log('REQUESTED');
      void sendAccountMail({email:user.email.trim()},'Reset your MKASH '+name+' password',
        'Your MKASH '+name+' password reset code is '+code+'.\n\nEnter it on the '+name+' portal within '+codeMinutes+' minutes.\nOpen the '+name+' reset form: '+link+'\n\nUse your sign-in email and the latest code for this portal. Never share this code. If you did not request a reset, ignore this email. Your password has not changed.',reference)
        .then(id=>{
          // Start validity at mail acceptance. A failed resend leaves the prior code usable.
          // A code already verified in another tab must never be replaced by an in-flight resend.
          const pending=records.get(user.id);
          if (!pending || pending===previous)
            records.set(user.id,{binding,expires:Date.now()+codeMinutes*60_000,code:digest(code)});
          audit(db,user,'PASSWORD_RECOVERY_EMAIL_ACCEPTED',false,reference,{
            elapsedMs:Date.now()-now,providerId:/^[a-f0-9-]{36}$/i.test(id)?id:undefined
          });
        },()=>log('EMAIL_FAILED')).catch(()=>console.error('Password recovery audit failed'));
      return;
    }

    const invalid=()=>res.status(400).json({error:'This code could not be verified on '+portals[portal].name+'. Open the portal named in your email. Check the address and use the latest unused code within '+codeMinutes+' minutes.'});
    const user=recoveryOwner(db,email,portal);
    const item=user && records.get(user.id);
    if (step==='verify') {
      const code=req.body.code;
      if (limited(db,'recovery-code:'+portal+':'+email,5,900000,false))
        return void res.status(429).json({error:'Too many incorrect codes. Try again in 15 minutes.'});
      if (!user || !item?.code || item.binding!==fingerprint(user) ||
          typeof code!=='string' || !/^\d{6}$/.test(code) || !timingSafeEqual(item.code,digest(code))) {
        limited(db,'recovery-code:'+portal+':'+email,5,900000);
        return void invalid();
      }
      const proof=randomBytes(32).toString('hex');
      records.set(user.id,{binding:item.binding,proof:digest(proof),expires:now+proofLifetime});
      return void res.json({proof});
    }
    const {proof,newPassword}=req.body;
    if (step!=='complete' || !user || !item?.proof || item.binding!==fingerprint(user) ||
        typeof proof!=='string' || !/^[0-9a-f]{64}$/.test(proof) || !timingSafeEqual(item.proof,digest(proof)))
      return void res.status(400).json({error:'Password reset expired. Start again and request a new code.'});
    const weak=passwordPolicyError(newPassword,email);
    if (weak) return void res.status(400).json({error:weak});
    if (checkPassword(newPassword,user.password_hash))
      return void res.status(400).json({error:'Choose a different password from your previous one.'});
    const next=hashPassword(newPassword);
    withProvenanceActor(user.id,()=>runInTx(db,()=>{
      const changed=db.prepare("UPDATE users SET password_hash=?,must_change_password=0 WHERE id=? AND status='ACTIVE' AND password_hash=?")
        .run(next,user.id,user.password_hash);
      if (changed.changes!==1) throw Error('Account changed during password recovery');
      db.prepare('DELETE FROM sessions WHERE user_id=? OR preview_owner_id=?').run(user.id,user.id);
      audit(db,user,'PASSWORD_RECOVERY_COMPLETED',true);
    }));
    records.delete(user.id);
    clearPasswordAttempts(db,user.id);
    res.json({changed:true});
    void sendAccountMail(user,'Your MKASH password has changed',
      'Your password was reset through the '+portals[portal].name+' portal. All sessions for this login have ended. If you did not make this change, call MKASH immediately on 0722 592 592.')
      .catch(()=>audit(db,user,'PASSWORD_RECOVERY_NOTICE_FAILED')).catch(()=>console.error('Password notice audit failed'));
  });
  return router;
}
