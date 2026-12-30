import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Request } from 'express';
import { validateKenyanPhone } from './money.js';

export type LoginUser = {
  must_change_password?:number;
  grant_id?:string; profile_id?:string;
  id:string; email:string; phone:string|null; full_name:string; password_hash:string;
  portal:string; role:string; role_id:string|null; sme_id:string|null;
  individual_id:string|null; employee_id:string|null; affiliate_id:string|null;
};

export function portalHost(req:Request) {
  const hosts:Record<string,string> = {'staff.mkash.co.ke':'EMPLOYEE','payroll.mkash.co.ke':'SME',
    'sme.mkash.co.ke':'CLIENT','app.mkash.co.ke':'ADMIN'};
  const ports:Record<number,string> = {4001:'SME',4002:'EMPLOYEE',4003:'CLIENT'};
  const host = req.hostname?.toLowerCase();
  return (Object.hasOwn(hosts,host) && hosts[host]) || ports[req.socket.localPort || 0] ||
    (req.socket.localPort===4000 && process.env.NODE_ENV==='production' ? 'ADMIN' : '');
}

export function loginPortal(req:Request) {
  const host=portalHost(req);
  if (req.body?.portal==='AFFILIATE' && (!host || host==='ADMIN')) return 'AFFILIATE';
  return host ||
    (['ADMIN','CLIENT','SME','EMPLOYEE'].includes(req.body?.portal) ? req.body.portal as string : '');
}

// Temporary QA routing only for explicitly listed accounts. Never write to payroll or user contacts.
function qaRoute(user:LoginUser) {
  const ids = (process.env.MKASH_QA_LOGIN_USERS || '').split(',');
  const alias = ids.includes(user.id);
  const emailOnly = (process.env.MKASH_QA_EMAIL_USERS || '').split(',').includes(user.id);
  if (!alias && !emailOnly) return null;
  return {emailOnly, phone:validateKenyanPhone(process.env.MKASH_QA_LOGIN_PHONE || '')};
}

export function mobile(user:LoginUser) {
  const qa = qaRoute(user);
  return qa ? qa.phone : validateKenyanPhone(user.phone || '');
}

type Grant = Pick<LoginUser,'role'|'role_id'|'sme_id'|'employee_id'|'individual_id'> & {
  grant_id:string; profile_id:string; portal:'SME'|'CLIENT'|'EMPLOYEE'; affiliate_id:null;
};

// Never inherit an administrator's capabilities on a linked portal or authenticate
// using the profile's credentials. A changed role, employer or beneficiary needs a new grant.
export function portalGrant(db: DatabaseSync, ownerId: string, portal: string) {
  return db.prepare(`SELECT g.id AS grant_id,g.profile_id,g.portal,g.role,g.role_id,
      g.sme_id,g.individual_id,g.employee_id,NULL AS affiliate_id
    FROM portal_access_grants g
    JOIN users a ON a.id=g.owner_id AND a.status='ACTIVE' AND a.portal='ADMIN' AND a.role='SUPER_ADMIN'
    JOIN users p ON p.id=g.profile_id AND p.status='ACTIVE' AND p.portal=g.portal
      AND p.role=g.role AND p.role_id IS g.role_id AND p.sme_id IS g.sme_id
      AND p.individual_id IS g.individual_id AND p.employee_id IS g.employee_id
    WHERE g.owner_id=? AND g.portal=? AND g.role<>'SUPER_ADMIN'
      AND (g.role_id IS NULL OR EXISTS (SELECT 1 FROM system_roles r WHERE r.id=g.role_id AND r.code=g.role))
      AND ((g.portal='SME' AND EXISTS(SELECT 1 FROM smes WHERE id=g.sme_id))
        OR (g.portal='CLIENT' AND (EXISTS(SELECT 1 FROM individual_customers WHERE id=g.individual_id)
          OR EXISTS(SELECT 1 FROM smes WHERE id=g.sme_id)))
        OR (g.portal='EMPLOYEE' AND EXISTS(SELECT 1 FROM sme_employees WHERE id=g.employee_id AND sme_id=g.sme_id)))`)
    .get(ownerId,portal) as Grant | undefined;
}

function scopedLogin(db:DatabaseSync, user:LoginUser, portal:string) {
  if (!portal || portal===user.portal) return user;
  const grant=portalGrant(db,user.id,portal);
  return grant ? {...user,...grant} : undefined;
}

export function loginUser(db:DatabaseSync, identifier:string, portal:string) {
  const phone = validateKenyanPhone(identifier);
  if (!phone && !identifier.includes('@')) return;
  // Prefer verified Staff addresses over QA aliases and delegated profiles
  // on the Staff portal only. Never fall through to another account on suspension.
  if(portal==='EMPLOYEE'){
    const login=db.prepare(`SELECT a.user_id FROM staff_registrations r
      JOIN staff_portal_access a ON a.registration_id=r.id WHERE r.phone=? OR lower(trim(r.email))=lower(trim(?))`)
      .get(phone,identifier);
    if(login){
      const real=db.prepare("SELECT * FROM users WHERE id=? AND status='ACTIVE'").get(login.user_id) as LoginUser|undefined;
      return real && staffContact(db,real);
    }
  }
  const users = db.prepare("SELECT * FROM users WHERE email NOT LIKE 'staff:%' AND status='ACTIVE' AND (portal<>'AFFILIATE' OR EXISTS(SELECT 1 FROM affiliates a WHERE a.id=users.affiliate_id AND a.status='ACTIVE')) AND (?='' OR portal=? OR (portal='ADMIN' AND EXISTS (SELECT 1 FROM portal_access_grants g WHERE g.owner_id=users.id AND g.portal=?))) AND (? OR lower(trim(email))=lower(?))")
    .all(portal,portal,portal,phone?1:0,identifier) as LoginUser[];
  const matches = phone ? users.filter(u => !qaRoute(u)?.emailOnly && mobile(u) === phone) : users;
  // A shared QA SMS route must never shadow a registered employer login.
  // Real duplicate numbers remain ambiguous and require an email address.
  if (portal==='SME' && phone && matches.some(u=>u.portal==='SME' && !qaRoute(u))) {
    const registered=matches.filter(u=>!qaRoute(u)).map(u=>scopedLogin(db,u,portal)).filter(Boolean);
    return registered.length===1 ? registered[0] : undefined;
  }
  const scoped = matches.map(user=>scopedLogin(db,user,portal)).filter((u): u is LoginUser=>!!u);
  return scoped.length === 1 ? scoped[0] : undefined;
}

function staffContact(db:DatabaseSync,user:LoginUser) {
  if (!user.email.startsWith('staff:')) return user;
  const contact=db.prepare('SELECT email FROM verified_staff_contacts WHERE user_id=?').get(user.id);
  return contact ? {...user,email:String(contact.email)} : undefined;
}

export type Challenge = {
  userId:string; portal:string; fingerprint:string; expires:number; otp?:Buffer; pending?:Buffer;
  rescanOtp?:boolean; replacingIv?:Uint8Array;
  verifiedMethod?:string; sending?:boolean; sentAt?:number; upgraded?:string;
};
const secret = randomBytes(32);
const ephemeralKey = randomBytes(32);
const stores = new WeakMap<DatabaseSync, {challenges:Map<string,Challenge>; hits:Map<string,number[]>}>();

function store(db:DatabaseSync) {
  let s = stores.get(db);
  if (!s) {
    s = {challenges:new Map(),hits:new Map()};
    stores.set(db,s);
  }
  return s;
}

export function limited(db:DatabaseSync, bucket:string, limit:number, ms:number, consume=true) {
  const hits=store(db).hits;
  const now=Date.now();
  const key=createHash('sha256').update(bucket).digest('hex');
  const recent=(hits.get(key)||[]).filter(t=>t>now-ms);
  if (recent.length>=limit) return true;
  if (consume) {
    if (hits.size>5000) {
      for (const [id,events] of hits) if (events[events.length-1]<now-900000) hits.delete(id);
      if (hits.size>10000 && !hits.has(key)) return true;
    }
    hits.set(key,[...recent,now]);
  }
  return false;
}

export function fingerprint(u:LoginUser) {
  return createHmac('sha256',secret).update(JSON.stringify([u.id,u.must_change_password,u.email,u.phone,mobile(u),u.password_hash,
    u.portal,u.role,u.role_id,u.sme_id,u.individual_id,u.employee_id,u.affiliate_id,u.grant_id,u.profile_id])).digest('hex');
}

export function begin(db:DatabaseSync,u:LoginUser,upgraded?:string) {
  const sessions=store(db).challenges;
  const id=randomBytes(32).toString('hex');
  const expires=Date.now()+300000;
  for (const [k,v] of sessions) if (v.expires<=Date.now() || v.userId===u.id) sessions.delete(k);
  sessions.set(id,{userId:u.id,portal:u.portal,fingerprint:fingerprint(u),expires,upgraded});
  const phone=mobile(u);
  const enrolled=!!db.prepare('SELECT 1 FROM login_authenticators WHERE user_id=?').get(u.id);
  return {challenge:id,expires,phone:phone ? '••• '+phone.slice(-4) : null,enrolled};
}

export function startReplacement(db:DatabaseSync,user:LoginUser,item:Challenge,iv:Uint8Array) {
  const {challenge}=begin(db,user,item.upgraded);
  const pending=store(db).challenges.get(challenge)!;
  pending.replacingIv=iv;
  try {
    return {challenge,setupSecret:setupKey(db,pending)};
  } catch (error) {
    end(db,challenge);
    throw error;
  }
}

// Rotate the challenge after OTP. The old challenge and its OTP can never
// authorize a password change. The new proof cannot access any app route.
export function passwordProof(db:DatabaseSync,id:string,item:Challenge,method:string) {
  end(db,id);
  const challenge=randomBytes(32).toString('hex');
  const expires=Date.now()+300000;
  const {userId,portal,fingerprint}=item;
  store(db).challenges.set(challenge,{userId,portal,fingerprint,expires,verifiedMethod:method});
  return {challenge,expires,passwordRequired:true};
}

export function firstPasswordExpiry(db:DatabaseSync,user:LoginUser) {
  if (!user.must_change_password || user.portal!=='CLIENT') return;
  const row=db.prepare('SELECT expires_ms FROM sme_first_passwords WHERE user_id=?').get(user.id);
  return row ? Number(row.expires_ms) : undefined;
}

export function current(db:DatabaseSync,req:Request,verified=false) {
  const id=req.body?.challenge;
  const item=store(db).challenges.get(id);
  if (!item || Boolean(item.verifiedMethod)!==verified || item.expires<=Date.now()) return;
  const base=db.prepare("SELECT * FROM users WHERE id=? AND status='ACTIVE' AND (portal<>'AFFILIATE' OR EXISTS(SELECT 1 FROM affiliates a WHERE a.id=users.affiliate_id AND a.status='ACTIVE'))").get(item.userId) as LoginUser|undefined;
  const portal=loginPortal(req);
  const identity=base && staffContact(db,base);
  const user=identity && scopedLogin(db,identity,item.portal);
  if (!user || (portal && portal!==user.portal) || item.fingerprint!==fingerprint(user)) return;
  const expiry=firstPasswordExpiry(db,user);
  if (expiry!==undefined && expiry<=Date.now()) return;
  return {item,user,id,firstPassword:expiry!==undefined};
}
export function end(db:DatabaseSync,id:string) {store(db).challenges.delete(id);}

export function emailEnabled() {
  return process.env.MKASH_EMAIL_OTP_ENABLED==='true' &&
    /^re_[A-Za-z0-9_-]{16,}$/.test(process.env.RESEND_API_KEY || '');
}

export function validMailbox(value:string) {
  return value.length<=254 && /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(value);
}

export async function sendAccountMail(user:Pick<LoginUser,'email'>,subject:string,text:string,deliveryKey?:string) {
  if (!emailEnabled() || !validMailbox(user.email)) throw Error('Email unavailable');
  const body=JSON.stringify({from:'MKASH <signin@noreply.mkash.co.ke>',to:[user.email],subject,text});
  for (let attempt=0; ; attempt++) {
    let response: Response | undefined;
    try {
      response=await fetch('https://api.resend.com/emails',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(deliveryKey && attempt===0 ? 5000 : 12000),
        headers:{'Content-Type':'application/json','Authorization':'Bearer '+process.env.RESEND_API_KEY,
          ...(deliveryKey?{'Idempotency-Key':deliveryKey}:{})},
        body
      });
      const id=response.ok && (await response.json())?.id;
      if (id) return String(id);
    } catch { /* Do not log the request or response, which could contain a code. */ }
    // A retry must reuse the same message, code and provider idempotency key.
    if (!deliveryKey || attempt>0 || (response && !response.ok && response.status<500 && ![408,429].includes(response.status)))
      throw Error('Email delivery unconfirmed');
    await new Promise(resolve=>setTimeout(resolve,1100));
  }
}

export function clearPasswordAttempts(db:DatabaseSync,userId:string) {
  store(db).hits.delete(createHash('sha256').update('pw:'+userId).digest('hex'));
}

export async function sendEmailCode(user: LoginUser, item: Challenge, rescan=false) {
  if (!emailEnabled() || !validMailbox(user.email)) throw Error('Email unavailable');
  const code=String(randomInt(1000000)).padStart(6,'0');
  item.sending=true;
  item.otp=undefined;
  try {
    item.rescanOtp=rescan;
    if(rescan) await sendAccountMail(user,'Replace your MKASH Authenticator',
      'Your MKASH Authenticator replacement code is '+code+'. It expires within five minutes. Never share it. If you did not request this change, call 0722 592 592.');
    else await sendAccountMail(user,'Your MKASH sign-in code',
      'Your MKASH sign-in code is '+code+'.\n\nIt expires within five minutes. Never share it. If you did not try to sign in, contact your MKASH administrator.');
    item.sentAt=Date.now();
    item.otp=createHmac('sha256',secret).update('email:'+code).digest();
  } finally { item.sending=false; }
}

export async function sendCode(db:DatabaseSync,phone:string,item:Challenge,rescan=false) {
  item.rescanOtp=rescan;
  const setting=(key:string)=>String(db.prepare('SELECT value FROM config_register WHERE key=?').get(key)?.value||'').trim();
  const apiKey=process.env.TILIL_API_KEY || setting('CONST_TILIL_API_KEY');
  if (!apiKey || apiKey.includes('••') || apiKey.includes('***')) throw Error('SMS unavailable');
  const code=String(randomInt(1000000)).padStart(6,'0');
  item.sending=true;
  item.otp=undefined;

  try {
    // Same gateway as every other SMS (Settings > Constants or TILIL_API_URL), so test runs can point at a local stand-in.
    const url=(process.env.TILIL_API_URL || setting('CONST_TILIL_API_URL') || 'https://api.tililtech.com/sms/v3/sendsms').trim();
    const response=await fetch(url,{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(12000),
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({api_key:apiKey,service_id:Number(process.env.TILIL_SERVICE_ID || setting('CONST_TILIL_SERVICE_ID') || 0),
        mobile:phone.slice(1),response_type:'json',shortcode:process.env.TILIL_SHORTCODE || setting('CONST_TILIL_SHORTCODE') || 'MKASH',
        message:(rescan?'MKASH Authenticator replacement code ':'MKASH login code ')+code+'. Valid for up to 5 minutes. Never share this code.'})
    });
    const body=await response.json();
    const result=Array.isArray(body)?body[0]:body;
    if (!response.ok || String(result?.status_code)!=='1000') throw Error('SMS declined');
    item.sentAt=Date.now();
    item.otp=createHmac('sha256',secret).update(code).digest();
  } finally {item.sending=false;}
}

export function checkSms(item:Challenge,code:string,method:'sms'|'email'='sms',rescan=false) {
  if (!!item.rescanOtp!==rescan || !item.otp || item.sending || !timingSafeEqual(item.otp,createHmac('sha256',secret).update(method==='email'?'email:'+code:code).digest())) return false;
  item.otp=undefined;
  return true;
}

function encryptionKey(db:DatabaseSync) {
  const key=process.env.MFA_ENCRYPTION_KEY || '';
  if (/^[0-9a-f]{64}$/i.test(key)) return Buffer.from(key,'hex');
  if (db.prepare('PRAGMA database_list').get()?.file==='' && process.env.NODE_ENV!=='production') return ephemeralKey;
  throw Error('Authenticator storage is unavailable.');
}

export function setupKey(db:DatabaseSync,item:Challenge) {
  encryptionKey(db);
  item.pending??=randomBytes(20);
  const bits=Array.from(item.pending,b=>b.toString(2).padStart(8,'0')).join('');
  return bits.match(/.{5}/g)!.map(v=>'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(v,2)]).join('');
}

// RFC 6238, SHA-1, six digits, 30-second period for Google Authenticator.
export function totp(key:Buffer,step:number) {
  const counter=Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac=createHmac('sha1',key).update(counter).digest();
  const value=mac.readUInt32BE(mac[19]&15)&0x7fffffff;
  return String(value%1000000).padStart(6,'0');
}

export function checkApp(db:DatabaseSync,item:Challenge,code:string) {
  const row=db.prepare('SELECT * FROM login_authenticators WHERE user_id=?').get(item.userId);
  if (item.replacingIv) {
    if (!row || !item.pending || !Buffer.from(item.replacingIv).equals(row.iv as Uint8Array)) return false;
  } else if ((!row && !item.pending) || (row && item.pending)) return false;
  const key=encryptionKey(db);
  let seed=item.pending;
  if (row && !item.replacingIv) {
    const decipher=createDecipheriv('aes-256-gcm',key,row.iv as Uint8Array);
    decipher.setAAD(Buffer.from(item.userId));
    decipher.setAuthTag(row.tag as Uint8Array);
    seed=Buffer.concat([decipher.update(row.ciphertext as Uint8Array),decipher.final()]);
  }
  const now=Math.floor(Date.now()/30000);
  const step=[now,now-1,now+1].find(t=>timingSafeEqual(Buffer.from(code),Buffer.from(totp(seed!,t))));
  if (step===undefined) return false;
  if (row && !item.replacingIv) return db.prepare('UPDATE login_authenticators SET last_step=? WHERE user_id=? AND last_step<?')
    .run(step,item.userId,step).changes===1;
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(Buffer.from(item.userId));
  const ciphertext=Buffer.concat([cipher.update(seed!),cipher.final()]);
  if(item.replacingIv) {
    return db.prepare('UPDATE login_authenticators SET iv=?,ciphertext=?,tag=?,last_step=? WHERE user_id=? AND iv=?')
      .run(iv,ciphertext,cipher.getAuthTag(),step,item.userId,item.replacingIv).changes===1;
  }
  db.prepare('INSERT INTO login_authenticators(user_id,iv,ciphertext,tag,last_step) VALUES(?,?,?,?,?)')
    .run(item.userId,iv,ciphertext,cipher.getAuthTag(),step);
  return true;
}
