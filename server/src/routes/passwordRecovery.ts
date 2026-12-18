import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Router, type Request } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { withProvenanceActor } from '../db/provenance.js';
import { clearPasswordAttempts, emailEnabled, fingerprint, limited, loginPortal, loginUser,
  sendAccountMail, validMailbox, type LoginUser } from '../domain/loginMfa.js';
import { nowNairobiISO } from '../domain/money.js';
import { checkPassword, hashPassword } from '../domain/passwords.js';

// Recovery proofs cannot be used as MFA challenges or portal sessions.
type Recovery = { binding:string; expires:number; code?:Buffer; proof?:Buffer };
const stores = new WeakMap<DatabaseSync, Map<string,Recovery>>();
const secret = randomBytes(32);
const digest = (value:string) => createHmac('sha256',secret).update(value).digest();
const lifetime = 300_000;
const portals:Record<string,string> = {ADMIN:'Main', AFFILIATE:'Sales', EMPLOYEE:'Staff', CLIENT:'SME', SME:'Payroll'};

function audit(db:DatabaseSync,user:LoginUser,action:string,verified=false) {
  db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,reason,created_at)
    VALUES(?,?,?,?,?,?,?,'USER',?,'Email password recovery',?)`)
    .run(newId('aud'),newId('rec'),verified?user.id:'SERVICE:password-recovery',verified?user.role:'SYSTEM',
      user.portal,user.sme_id,action,user.id,nowNairobiISO());
}

export function passwordRecovery(clientIp:(req:Request)=>string) {
  const router=Router();
  router.post('/:step',(req,res)=>{
    const {step}=req.params;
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
      // Respond before looking up the mailbox or waiting for the email provider.
      res.status(202).json({accepted:true});
      const user=loginUser(db,email,portal);
      if (!user || user.email.toLowerCase()!==email || limited(db,'recovery-send:'+user.id,1,60000) ||
          limited(db,'recovery-mailbox:'+email,4,900000) || limited(db,'recovery-total',40,86400000)) return;
      const code=String(randomInt(1000000)).padStart(6,'0');
      const item:Recovery={binding:fingerprint(user),expires:now+lifetime,code:digest(code)};
      records.set(user.id,item);
      const name=portals[portal];
      void sendAccountMail(user,'Reset your MKASH '+name+' password',
        'Your MKASH '+name+' password reset code is '+code+'.\n\nEnter it on the '+name+' portal within 5 minutes. Never share this code. If you did not request a reset, ignore this email. Your password has not changed.')
        .then(()=>audit(db,user,'PASSWORD_RECOVERY_EMAIL_ACCEPTED'),()=>{
          if (records.get(user.id)===item) records.delete(user.id);
          audit(db,user,'PASSWORD_RECOVERY_EMAIL_FAILED');
        }).catch(()=>console.error('Password recovery audit failed'));
      return;
    }

    const invalid=()=>res.status(400).json({error:'The code is incorrect, expired or already used. Try the latest code or request a new one.'});
    const user=loginUser(db,email,portal);
    const item=user && records.get(user.id);
    if (step==='verify') {
      const code=req.body.code;
      if (limited(db,'recovery-code:'+email,5,900000,false))
        return void res.status(429).json({error:'Too many incorrect codes. Try again in 15 minutes.'});
      if (!user || !item?.code || item.binding!==fingerprint(user) ||
          typeof code!=='string' || !/^\d{6}$/.test(code) || !timingSafeEqual(item.code,digest(code))) {
        limited(db,'recovery-code:'+email,5,900000);
        return void invalid();
      }
      const proof=randomBytes(32).toString('hex');
      records.set(user.id,{binding:item.binding,proof:digest(proof),expires:now+lifetime});
      return void res.json({proof});
    }
    const {proof,newPassword}=req.body;
    if (step!=='complete' || !user || !item?.proof || item.binding!==fingerprint(user) ||
        typeof proof!=='string' || !/^[0-9a-f]{64}$/.test(proof) || !timingSafeEqual(item.proof,digest(proof)))
      return void res.status(400).json({error:'Password reset expired. Start again and request a new code.'});
    if (typeof newPassword!=='string' || newPassword.trim().length<12 || newPassword.length>128 ||
        newPassword.trim().toLowerCase()===email || new Set(newPassword).size<5)
      return void res.status(400).json({error:'Use 12 to 128 characters with at least five different characters. Avoid your email address.'});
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
      'Your password was reset through the '+portals[portal]+' portal. All sessions for this login have ended. If you did not make this change, call MKASH immediately on 0722 592 592.')
      .catch(()=>audit(db,user,'PASSWORD_RECOVERY_NOTICE_FAILED')).catch(()=>console.error('Password notice audit failed'));
  });
  return router;
}
