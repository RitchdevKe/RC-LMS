import { createHash, randomBytes } from 'node:crypto';
import { approvalTasksFor } from '../domain/approvalTasks.js';
import { withProvenanceActor } from '../db/provenance.js';
import { isIP } from 'node:net';
import { Router, type Response, type Request } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { firstPasswordExpiry, startReplacement, sendAccountMail, passwordProof, portalHost, begin, current, end, limited, loginPortal, loginUser, mobile, emailEnabled, sendEmailCode, validMailbox, sendCode, checkSms, checkApp, setupKey, type LoginUser } from '../domain/loginMfa.js';
import { checkPassword, hashPassword } from '../db/seed.js';
import { passwordPolicyError } from '../domain/passwords.js';
import { previewWithinOwnerAccess, resolveUserAccess } from '../domain/rbac.js';
import { sessionKey, IDLE_LIMIT_MS, createSessionForUser, requireAuth, requirePortal, requireSubmodule } from '../middleware/auth.js';
import { nowNairobiISO, validateKenyanPhone } from '../domain/money.js';

import { passwordRecovery } from './passwordRecovery.js';
import { listApprovalControls } from '../domain/approvalControls.js';

export const authRouter = Router();

/** The company a login belongs to, shown at the top of the SME and Payroll portals. */
function companyName(smeId: string | null | undefined): string | null {
  const row = smeId ? getDb().prepare('SELECT trading_name, legal_name FROM smes WHERE id=?').get(smeId) : undefined;
  return row ? String(row.trading_name || '').trim() || String(row.legal_name || '').trim() || null : null;
}
authRouter.use('/recovery',passwordRecovery(clientIp));

// Pause setup and sign-in together without changing stored device keys.
const authenticatorEnabled = () => process.env.MKASH_AUTHENTICATOR_ENABLED === 'true';
const smsOnlyMessage = 'Please refresh and sign in with an SMS code.';

authRouter.get(
  '/personas',
  requireAuth,
  requirePortal('ADMIN'),
  requireSubmodule('testing-dashboard:preview'),
  (req, res) => {
    const db = getDb();
    if (req.auth!.isPreview) return void res.status(403).json({ error: 'Return to your workspace to select a persona.' });
    const isSuperAdmin = req.auth!.access.roleCode === 'SUPER_ADMIN';
    const users = db
      .prepare(
        `SELECT u.id, u.email, u.full_name, u.portal, u.role, u.sme_id, u.individual_id, u.employee_id, u.affiliate_id,
                s.trading_name AS sme_name
         FROM users u
         LEFT JOIN smes s ON s.id = u.sme_id
         LEFT JOIN system_roles sr ON sr.id=u.role_id
         WHERE u.status = 'ACTIVE'
           ${isSuperAdmin ? '' : `AND UPPER(COALESCE(sr.code,u.role)) != 'SUPER_ADMIN'`}
         ORDER BY CASE u.portal WHEN 'ADMIN' THEN 1 WHEN 'SME' THEN 2 WHEN 'EMPLOYEE' THEN 3 WHEN 'CLIENT' THEN 4 ELSE 5 END, u.full_name`
      )
      .all();
    res.json({ personas: users });
  }
);

let dummy: string | undefined;
function dummyHash(): string {
  return dummy ??= hashPassword(randomBytes(16).toString('hex'));
}

export function clientIp(req:Request) {
  const peer=req.socket.remoteAddress || '';
  const forwarded=req.get('x-real-ip') || '';
  return ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(peer) && isIP(forwarded) ? forwarded : peer;
}

function summarizeDevice(uaHeader: string | undefined): string {
  const ua = uaHeader || '';
  const os = ua.includes('Windows') ? 'Windows' : ua.includes('iPhone') ? 'iPhone' : ua.includes('iPad') ? 'iPad' : ua.includes('Android') ? 'Android' : ua.includes('Mac') ? 'macOS' : ua.includes('Linux') ? 'Linux' : 'API Client';
  const browser = /Edg(?:A|iOS)?\//.test(ua) ? 'Edge' : /(?:Chrome|CriOS)\//.test(ua) ? 'Chrome' : /(?:Firefox|FxiOS)\//.test(ua) ? 'Firefox' : ua.includes('Safari/') ? 'Safari' : 'Web';
  return `${os} (${browser})`;
}

authRouter.use(['/login','/mfa'],(_req,res,next)=>{res.set('Cache-Control','private, no-store');next();});

// Public capabilities only. Do not disclose which accounts are enrolled.
authRouter.get('/mfa/methods', (_req, res) => {
  res.json({ sms: true, app: authenticatorEnabled(), email: emailEnabled() });
});

authRouter.post('/login', (req, res) => {
  const { email, identifier, password } = (req.body || {}) as {
    email?: string;
    identifier?: string;
    password?: string;
  };
  const input = identifier || email || req.body?.phone;
  const loginId = typeof input==='string' ? input.trim() : '';
  if (!loginId || loginId.length>254 || typeof password!=='string' || !password || password.length>1024) {
    res.status(400).json({ error: 'Email or phone number and password are required' });
    return;
  }
  const db = getDb();
  const ipAddr = clientIp(req);
  const deviceLabel = summarizeDevice(typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined);
  const now = nowNairobiISO();

  const portal=loginPortal(req);
  const user=loginUser(db,loginId,portal);
  const key='pw:'+(user?.id || validateKenyanPhone(loginId) || loginId.toLowerCase());
  if (limited(db,key,10,900000,false) || limited(db,'ip:'+ipAddr,100,60000)) {
    return void res.status(429).json({error:'Too many attempts. Please try again later.'});
  }
  // Unknown accounts are checked against a dummy hash so both paths cost the same.
  const passwordOk = checkPassword(password, user?.password_hash || dummyHash());
  if (!user || !passwordOk) {
    limited(db,key,10,900000);
    db.prepare(
      `INSERT INTO login_activity_logs (id, user_id, full_name, email, role_name, portal, action, details, device, ip_address, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'Failed Login', ?, ?, ?, 'FAILED', ?)`
    ).run(
      newId('lgl'),
      user?.id || null,
      user?.full_name || 'Unauthenticated Attempt',
      user?.email || loginId,
      user?.role || 'UNKNOWN',
      user?.portal || 'PUBLIC',
      'Invalid credentials submitted during authentication',
      deviceLabel,
      ipAddr,
      now
    );
    res.status(401).json({ error: portal==='EMPLOYEE'
      ? 'The Staff email or phone number and password do not match. Use the password you set from your Staff invitation.'
      : 'Invalid credentials' });
    return;
  }

  const expiry=firstPasswordExpiry(db,user);
  if (expiry!==undefined && expiry<=Date.now())
    return void res.status(401).json({error:'Your first SME password expired. Choose Forgot password on the SME portal to set a new one.'});
  if (expiry!==undefined && !mobile(user))
    return void res.status(409).json({error:'Contact MKASH to confirm your registered mobile number.'});
  const challenge=begin(db,user,user.must_change_password || user.password_hash.startsWith('scrypt:')?undefined:hashPassword(password));
  const appEnabled=authenticatorEnabled();
  res.json({...challenge,firstPassword:expiry!==undefined,passwordRequired:!!user.must_change_password,appEnabled,enrolled:appEnabled && challenge.enrolled,account:user.email,portal:user.portal});
});

function recordFactor(user:LoginUser,action:string,method:string) {
  getDb().prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,reason,created_at)
    VALUES(?,?,?,?,?,?,?,'USER',?,?,?)`).run(newId('aud'),newId('mfa'),user.id,user.role,user.portal,user.sme_id,action,user.id,method,nowNairobiISO());
}

// Enrollment requires a password challenge and proof of the pending TOTP key.
authRouter.post('/mfa/qr',(req,res)=>{
  if (!authenticatorEnabled()) return void res.status(403).json({error:smsOnlyMessage});
  const db=getDb();
  const state=current(db,req);
  if (!state) return void res.status(401).json({error:'This sign-in expired. Start again.'});
  const {item,user}=state;
  if (user.must_change_password)
    return void res.status(403).json({error:'First use Email or SMS to set your private password. Then choose AUTH to link Google Authenticator.'});
  if (db.prepare('SELECT 1 FROM login_authenticators WHERE user_id=?').get(user.id))
    return void res.status(409).json({error:'New Authenticator enrollment is unavailable.'});
  try {
    if (!item.pending) recordFactor(user,'MFA_SETUP_STARTED','APP');
    res.json({setupSecret:setupKey(db,item)});
  } catch {
    res.status(503).json({error:'Authenticator setup unavailable. Try SMS sign-in.'});
  }
});

authRouter.post('/mfa/send',async(req,res)=>{
  const db=getDb();
  const state=current(db,req);
  if (!state) return void res.status(401).json({error:'This sign-in expired. Start again.'});
  const {item,user}=state;
  if(state.firstPassword && req.body.method!=='sms')
    return void res.status(400).json({error:'Choose SMS to verify your first SME sign-in.'});
  const rescan=req.body.rescan===true;
  if(item.replacingIv || (rescan && (!authenticatorEnabled() || user.must_change_password ||
      !['sms','email'].includes(req.body.method) || !db.prepare('SELECT 1 FROM login_authenticators WHERE user_id=?').get(user.id))))
    return void res.status(409).json({error:'Start a new sign-in to replace an existing Authenticator.'});
  // Legacy clients omit method. An unavailable method must never trigger a paid SMS.
  if (req.body.method==='email' && emailEnabled() && !req.body.setup) {
    if (!validMailbox(user.email)) return void res.status(400).json({error:'No valid email on this account. Choose SMS.'});
    if (item.sending || limited(db,'email-resend:'+user.id,1,60000) ||
        limited(db,'mailbox:'+user.email.toLowerCase(),8,900000) || limited(db,'email-total',90,86400000))
      return void res.status(429).json({error:'Email limit reached. Wait a minute or choose SMS.'});
    try {
      await sendEmailCode(user,item,rescan);
      recordFactor(user,'MFA_EMAIL_ACCEPTED','EMAIL');
      res.json({sent:true});
    } catch {
      recordFactor(user,'MFA_EMAIL_FAILED','EMAIL');
      res.status(503).json({error:'Email delivery could not be confirmed. Try SMS or retry later.'});
    }
    return;
  }
  if (req.body.method !== undefined && req.body.method !== 'sms')
    return void res.status(400).json({error:'That delivery method is unavailable. Please choose SMS.'});
  const phone=mobile(user);
  if(req.body.setup===true)return void res.status(409).json({error:authenticatorEnabled()?'Refresh this page to finish setup with your Authenticator code.':smsOnlyMessage});
  if (!phone) return void res.status(400).json({error:'Contact your administrator to register a valid mobile number.'});
  if (item.sending || limited(db,'resend:'+user.id,1,60000) || limited(db,'texts:'+phone,8,900000))
    return void res.status(429).json({error:'Please wait before requesting another SMS. Resends are limited to once a minute.'});
  try {
    await sendCode(db,phone,item,rescan);
    recordFactor(user,'MFA_SMS_ACCEPTED','SMS');
    res.json({sent:true});
  } catch {
    recordFactor(user,'MFA_SMS_FAILED','SMS');
    res.status(503).json({error:'SMS delivery could not be confirmed. Please try again later.'});
  }
});

authRouter.post('/mfa/verify',(req,res)=>{
  const db=getDb();
  const state=current(db,req);
  if (!state) return void res.status(401).json({error:'This sign-in expired. Start again.'});
  const {user,item,id}=state;
  const {code,method}=req.body;
  if(state.firstPassword && method!=='sms')
    return void res.status(400).json({error:'Verify your first SME sign-in by SMS.'});
  const rescan=req.body.rescan===true;
  if ((rescan && (method==='app'||user.must_change_password)) || (item.replacingIv && method!=='app'))
    return void res.status(400).json({error:'Use the requested verification method.'});
  if ((method==='app'||rescan) && !authenticatorEnabled()) return void res.status(403).json({error:smsOnlyMessage});
  if ((method!=='sms' && method!=='app' && !(method==='email' && emailEnabled())) || typeof code!=='string' || !/^[0-9]{6}$/.test(code))
    return void res.status(400).json({error:'Enter six digits.'});
  const bucket='factor:'+user.id;
  if (limited(db,bucket,5,900000,false))
    return void res.status(429).json({error:'Too many incorrect codes. Try again in 15 minutes.'});
  const linking=!!item.pending && method==='app';
  try {
    const valid=method==='app' ? withProvenanceActor(user.id,()=>runInTx(db,()=>{
      if(!checkApp(db,item,code))return false;
      if(item.replacingIv){
        db.prepare('DELETE FROM sessions WHERE user_id=? OR preview_owner_id=?').run(user.id,user.id);
        recordFactor(user,'MFA_AUTHENTICATOR_REPLACED','APP');
      }
      return true;
    })) : checkSms(item,code,method,rescan);
    if (!valid) {
      limited(db,bucket,5,900000);
      recordFactor(user,'MFA_FAILED',method);
      return void res.status(401).json({error:'Invalid or already used code. Check it and try again.'});
    }
  } catch {
    return void res.status(503).json({error:'Authenticator unavailable. Start again and choose SMS.'});
  }
  if(rescan){
    // Consume the recovery proof and issue a distinct challenge for the new device.
    const old=db.prepare('SELECT iv FROM login_authenticators WHERE user_id=?').get(user.id);
    if(!old)return void res.status(409).json({error:'Authenticator changed. Start again.'});
    try {
      const setup=startReplacement(db,user,item,old.iv as Uint8Array);
      recordFactor(user,'MFA_AUTHENTICATOR_RESCAN_STARTED',method);
      return void res.json(setup);
    } catch {
      return void res.status(503).json({error:'Setup unavailable. Your existing Authenticator still works.'});
    }
  }
  if (linking && !item.replacingIv) recordFactor(user,'MFA_AUTHENTICATOR_LINKED','APP');
  if (item.replacingIv && emailEnabled()) {
    void sendAccountMail(user,'Your MKASH Authenticator has changed',
      'A new Authenticator was linked to your MKASH login. The previous device no longer works. If this was not you, call 0722 592 592 immediately.')
      .catch(()=>console.error('Authenticator replacement notice failed'));
  }
  if (user.must_change_password) {
    recordFactor(user,'MFA_PASSWORD_CHANGE_REQUIRED',method);
    return void res.json(passwordProof(db,id,item,method));
  }
  end(db,id);
  completeLogin(req,res,user,method,item.upgraded);
});

authRouter.post('/mfa/password',(req,res)=>{
  const db=getDb();
  const state=current(db,req,true);
  if (!state?.user.must_change_password) return void res.status(401).json({error:'Sign in again to set your password.'});
  const {item,user,id}=state;
  const value=req.body.newPassword;
  const weak=passwordPolicyError(value,user.email);
  if (weak) return void res.status(400).json({error:weak});
  if (limited(db,'reset:'+user.id,10,300000)) return void res.status(429).json({error:'Too many attempts. Please try later.'});
  if (checkPassword(value,user.password_hash))
    return void res.status(400).json({error:'Choose a different password from your previous one.'});
  end(db,id);
  completeLogin(req,res,user,item.verifiedMethod!,hashPassword(value));
});

function completeLogin(req:Request,res:Response,user:LoginUser,method:string,updatedHash?:string) {
  const db=getDb();
  const now=nowNairobiISO();
  const ipAddr=clientIp(req);
  const deviceLabel=summarizeDevice(req.headers['user-agent']);
  const activityId = newId('lgl');
  const token = withProvenanceActor(user.id,()=>runInTx(db, () => {
    if (updatedHash) {
      db.prepare('UPDATE users SET password_hash=?,must_change_password=0 WHERE id=?').run(updatedHash,user.id);
      recordFactor(user,user.must_change_password?'USER_PASSWORD_CHANGED':'PASSWORD_HASH_UPGRADED',method);
    }
    // One device at a time: this sign-in ends the earlier one, which is told why.
    db.prepare('DELETE FROM replaced_sessions WHERE replaced_ms<?').run(Date.now()-86400000);
    db.prepare(`INSERT OR REPLACE INTO replaced_sessions(token,device,replaced_ms)
      SELECT token,?,? FROM sessions WHERE COALESCE(preview_owner_id,user_id)=? AND last_activity_ms>?`).run(deviceLabel,Date.now(),user.id,Date.now()-IDLE_LIMIT_MS);
    const sessionToken = createSessionForUser(user.id,undefined,user.grant_id ? {id:user.grant_id,portal:user.portal} : undefined);
    const roleRow = db.prepare(`SELECT name FROM system_roles WHERE code = ?`).get(user.role) as { name?: string } | undefined;
    db.prepare(
      `INSERT INTO login_activity_logs (id, user_id, full_name, email, role_name, portal, action, details, device, ip_address, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'Login', ?, ?, ?, 'SUCCESS', ?)`
    ).run(
      activityId,
      user.id,
      user.full_name,
      user.email,
      roleRow?.name || user.role,
      user.portal,
      `User authenticated into MKASH ${user.portal} Portal`,
      deviceLabel,
      ipAddr,
      now
    );
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'USER_LOGIN', 'USER', ?, ?, ?)`
    ).run(newId('aud'), activityId, user.id, user.role, user.portal, user.sme_id, user.id, (method==='sms'?'Password + SMS':method==='email'?'Password + Email':'Password + Authenticator') +
        (user.grant_id ? ' via '+user.grant_id+' for profile '+user.profile_id : ''), now);
    db.prepare('UPDATE sessions SET login_activity_id=? WHERE token=?').run(activityId,sessionKey(sessionToken));
    return sessionToken;
  }));

  const access = resolveUserAccess(db, user);
  res.json({
    token,
    user: {
      userId: user.id,
      email: user.email,
      fullName: user.full_name,
      portal: user.portal,
      role: user.role,
      roleId: access.roleId,
      smeId: user.sme_id,
      companyName: companyName(user.sme_id),
      individualId: user.individual_id,
      employeeId: user.employee_id,
      affiliateId: user.affiliate_id,
      access,
    },
  });
}

authRouter.post(
  '/switch-persona',
  requireAuth,
  requirePortal('ADMIN'),
  requireSubmodule('testing-dashboard:preview'),
  (req, res) => {
    const { userId } = req.body as { userId?: string };
    if (!userId) {
      res.status(400).json({ error: 'userId is required' });
      return;
    }
    const db = getDb();
    const user = db
      .prepare(`SELECT * FROM users WHERE id = ? AND status = 'ACTIVE'`)
      .get(userId) as
      | {
          id: string;
          email: string;
          full_name: string;
          portal: string;
          role: string;
          role_id: string | null;
          sme_id: string | null;
          individual_id: string | null;
          employee_id: string | null;
          affiliate_id: string | null;
        }
      | undefined;
    if (!user) {
      res.status(404).json({ error: 'Persona not found' });
      return;
    }
    const access = resolveUserAccess(db, user);
    if (access.roleCode === 'SUPER_ADMIN' && req.auth!.access.roleCode !== 'SUPER_ADMIN') {
      res.status(403).json({ error: 'Only SUPER_ADMIN may switch into a SUPER_ADMIN persona.' });
      return;
    }
    if (!previewWithinOwnerAccess(req.auth!.access, access, user.portal)) {
      res.status(403).json({ error: 'You can only preview staff whose access is within your own.' });
      return;
    }
    const sourceToken = sessionKey(req.headers.authorization!.slice(7).trim());
    const proof = randomBytes(32).toString('hex');
    const session = db.prepare('SELECT expires_at FROM sessions WHERE token=? AND preview_owner_id IS NULL').get(sourceToken);
    if (!session) return void res.status(401).json({ error: 'Administrative session has ended.' });
    const token = runInTx(db, () => {
      const consumed = db.prepare('DELETE FROM sessions WHERE token=? AND preview_owner_id IS NULL').run(sourceToken);
      if (consumed.changes !== 1) return null;
      const preview = createSessionForUser(user.id, { expiresAt: String(session.expires_at), ownerId: req.auth!.userId, returnHash: hashProof(proof) });
      const now = nowNairobiISO();
      db.prepare(
        `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
         VALUES (?, ?, ?, ?, 'ADMIN', ?, 'PERSONA_SWITCHED', 'USER', ?, ?, ?, ?)`
      ).run(
        newId('aud'),
        newId('prv'),
        req.auth!.userId,
        req.auth!.role,
        user.sme_id,
        user.id,
        JSON.stringify({ targetUserId: user.id, targetEmail: user.email, targetPortal: user.portal, targetRole: user.role }),
        `Read-only persona preview by ${req.auth!.email}`,
        now
      );
      return preview;
    });
    if (!token) return void res.status(401).json({ error: 'Administrative session has ended.' });
    res.cookie('mkash_preview_return', proof, { ...returnCookie(req), maxAge: Math.max(0, Date.parse(String(session.expires_at)) - Date.now()) });
    res.json({
      token,
      user: {
        isPreview: true,
        userId: user.id,
        email: user.email,
        fullName: user.full_name,
        portal: user.portal,
        role: user.role,
        roleId: access.roleId,
        smeId: user.sme_id,
        companyName: companyName(user.sme_id),
        individualId: user.individual_id,
        employeeId: user.employee_id,
        affiliateId: user.affiliate_id,
        access,
      },
    });
  }
);

function hashProof(proof: string): string {
  return createHash('sha256').update(proof).digest('hex');
}

function returnCookie(req: Request) {
  return { httpOnly: true, sameSite: 'strict' as const, path: '/api/auth', secure: req.secure || req.headers['x-forwarded-proto'] === 'https' };
}

authRouter.post('/return-persona', (req, res) => {
  const host=portalHost(req);
  if (host && host!=='ADMIN') return void res.status(403).json({error:'Return to Main to end preview.'});
  const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  const proof = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith('mkash_preview_return='))?.split('=')[1];
  if (!token || !/^rc_mfa_[a-f0-9]{64}$/.test(token) || !proof) return void res.status(401).json({ error: 'Return from the browser that opened this preview.' });
  const db = getDb();
  const result = runInTx(db, () => {
    const session = db.prepare('SELECT user_id,preview_owner_id,expires_at,last_activity_ms FROM sessions WHERE token=? AND preview_return_hash=?').get(sessionKey(token), hashProof(proof));
    if (!session || !(Date.parse(String(session.expires_at)) > Date.now()) ||
        !(Number(session.last_activity_ms) + IDLE_LIMIT_MS > Date.now())) return null;
    const owner = db.prepare("SELECT id,email,full_name,portal,role,role_id,sme_id,individual_id,employee_id,affiliate_id FROM users WHERE id=? AND portal='ADMIN' AND status='ACTIVE' AND must_change_password=0")
      .get(session.preview_owner_id) as { id:string;email:string;full_name:string;portal:string;role:string;role_id:string|null;sme_id:string|null;individual_id:string|null;employee_id:string|null;affiliate_id:string|null } | undefined;
    db.prepare('DELETE FROM sessions WHERE token=?').run(sessionKey(token));
    if (!owner) return null;
    const access = resolveUserAccess(db, owner);
    const restored = createSessionForUser(owner.id, { expiresAt: String(session.expires_at) });
    db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,reason,created_at)
      VALUES(?,?,?,?,'ADMIN','PERSONA_RETURNED','USER',?,'Returned to authenticated administrative workspace',?)`)
      .run(newId('aud'),newId('prv'),owner.id,owner.role,session.user_id,nowNairobiISO());
    return { token: restored, user: { userId: owner.id,email: owner.email,fullName: owner.full_name,portal: owner.portal,role: owner.role,
      roleId:access.roleId,smeId:owner.sme_id,individualId:owner.individual_id,employeeId:owner.employee_id,affiliateId:owner.affiliate_id,isPreview:false,access } };
  });
  if (!result) return void res.status(401).json({ error: 'Preview has ended. Sign in again.' });
  res.clearCookie('mkash_preview_return', returnCookie(req));
  res.json(result);
});

authRouter.use('/sessions',requireAuth,requirePortal('ADMIN'),requireSubmodule('settings:audit-trail'),(req,res,next)=>{
  if (req.auth!.isPreview || req.auth!.access.roleCode!=='SUPER_ADMIN')
    return void res.status(403).json({error:'Only a signed-in Super Admin can manage sessions.'});
  next();
});

function activeSessions() {
  const now=Date.now();
  const rows=getDb().prepare(`SELECT s.token,s.portal,s.role,s.last_activity_ms,s.expires_at,
    s.preview_owner_id,s.portal_grant_id,owner.id,owner.full_name,l.device
    FROM sessions s JOIN users owner ON owner.id=coalesce(s.preview_owner_id,s.user_id)
    LEFT JOIN login_activity_logs l ON l.id=s.login_activity_id
    WHERE owner.status='ACTIVE' AND owner.must_change_password=0 AND s.last_activity_ms>?
    ORDER BY s.last_activity_ms DESC`).all(now-IDLE_LIMIT_MS) as Array<{
      token:string;portal:string;role:string;last_activity_ms:number;expires_at:string;
      preview_owner_id:string|null;portal_grant_id:string|null;id:string;full_name:string;device:string|null;
    }>;
  return rows.filter(row=>Date.parse(String(row.expires_at))>now).map(row=>({
    ...row,ref:hashProof('manage-session:'+row.token)
  }));
}

authRouter.get('/sessions',(req,res)=>{
  const own=sessionKey(req.headers.authorization!.slice(7).trim());
  res.json({sessions:activeSessions().map(row=>({
    ref:row.ref, name:row.full_name,portal:row.portal,role:row.role,device:row.device,
    lastActivity:row.last_activity_ms,current:own===row.token,
    mode:row.preview_owner_id?'Preview':row.portal_grant_id?'Linked':'Direct'
  }))});
});

authRouter.delete('/sessions/:ref',(req,res)=>{
  const db=getDb();
  const session=activeSessions().find(row=>row.ref===req.params.ref);
  if (!session) return void res.status(404).json({error:'That session has already ended.'});
  if (session.id===req.auth!.userId) return void res.status(409).json({error:'Use Sign out to end your own session.'});
  runInTx(db,()=>{
    db.prepare('DELETE FROM sessions WHERE token=?').run(session.token);
    db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,reason,created_at)
      VALUES(?,?,?,?,'ADMIN','SESSION_REVOKED','USER',?,?,?)`)
      .run(newId('aud'),session.ref,req.auth!.userId,req.auth!.role,session.id,'Ended '+session.portal+' session',nowNairobiISO());
  });
  res.json({revoked:true});
});

authRouter.get('/me', requireAuth, (req, res) => {
  res.set('Cache-Control','no-store').json({ user: { ...req.auth, companyName: companyName(req.auth!.smeId) }, remainingMs: res.locals.sessionRemainingMs });
});

// Polling, dashboards and other API requests must never extend a session.
authRouter.get('/session', requireAuth, (_req, res) => {
  res.set('Cache-Control','no-store').json({ remainingMs: res.locals.sessionRemainingMs });
});

authRouter.post('/activity', requireAuth, (req, res) => {
  const now = Date.now();
  // A coalesced event can only move the reported activity back in time.
  const age = Number.isSafeInteger(req.body?.ageMs) ? Math.max(0, req.body.ageMs) : 0;
  const result = getDb().prepare('UPDATE sessions SET last_activity_ms=max(last_activity_ms,?) WHERE token=? AND last_activity_ms>?')
    .run(now-age, sessionKey(req.headers.authorization!.slice(7).trim()), now - IDLE_LIMIT_MS);
  if (!result.changes) return void res.status(401).json({ error: 'Session ended. Please sign in again.' });
  res.status(204).end();
});

authRouter.post('/logout', requireAuth, (req, res) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (token) {
    getDb().prepare(`DELETE FROM sessions WHERE token = ?`).run(sessionKey(token));
  }
  if (req.auth?.isPreview) res.clearCookie('mkash_preview_return', returnCookie(req));
  res.json({ ok: true });
});

authRouter.get('/approval-controls', requireAuth, (req, res) => {
  if (req.auth!.portal !== 'ADMIN') return void res.json({ controls: {} });
  const db = getDb();
  res.json({ controls: Object.fromEntries(listApprovalControls(db).map((c) => [c.key, { approvers: c.approvers, allowInitiator: c.allowInitiator }])) });
});

authRouter.get('/notifications', requireAuth, (req, res) => {
  const db = getDb();
  const portal = req.auth!.portal;
  const rows = db
    .prepare(
      `SELECT * FROM notifications
       WHERE target_portal = ?
         AND (target_sme_id IS NULL OR target_sme_id = ?)
         AND (target_user_id IS NULL OR target_user_id = ?)
       ORDER BY created_at DESC LIMIT 20`
    )
    .all(portal, req.auth!.smeId || '', req.auth!.userId);
  // Approval tasks come first and stay until the item is decided, each with a link to the screen that decides it.
  res.json({ notifications: [...approvalTasksFor(db, req.auth!), ...rows] });
});

authRouter.post('/notifications/:id/read', requireAuth, (req, res) => {
  const info = getDb()
    .prepare(
      `UPDATE notifications
       SET is_read = 1
       WHERE id = ?
         AND target_portal = ?
         AND (target_sme_id IS NULL OR target_sme_id = ?)
         AND (target_user_id IS NULL OR target_user_id = ?)`
    )
    .run(String(req.params.id), req.auth!.portal, req.auth!.smeId || '', req.auth!.userId);
  if (info.changes === 0) {
    res.status(404).json({ error: 'Notification not found' });
    return;
  }
  res.json({ ok: true });
});
