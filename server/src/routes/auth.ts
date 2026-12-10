import { createHash, randomBytes } from 'node:crypto';
import { Router, type Request } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { hashPassword } from '../db/seed.js';
import { resolveUserAccess } from '../domain/rbac.js';
import { createSessionForUser, requireAuth, requirePortal, requireSubmodule } from '../middleware/auth.js';
import { nowNairobiISO } from '../domain/money.js';

export const authRouter = Router();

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

function summarizeDevice(uaHeader: string | undefined): string {
  const ua = uaHeader || '';
  const os = ua.includes('Windows') ? 'Windows' : ua.includes('iPhone') ? 'iPhone' : ua.includes('iPad') ? 'iPad' : ua.includes('Android') ? 'Android' : ua.includes('Mac') ? 'macOS' : ua.includes('Linux') ? 'Linux' : 'API Client';
  const browser = /Edg(?:A|iOS)?\//.test(ua) ? 'Edge' : /(?:Chrome|CriOS)\//.test(ua) ? 'Chrome' : /(?:Firefox|FxiOS)\//.test(ua) ? 'Firefox' : ua.includes('Safari/') ? 'Safari' : 'Web';
  return `${os} (${browser})`;
}

authRouter.post('/login', (req, res) => {
  const { email, identifier, password } = req.body as {
    email?: string;
    identifier?: string;
    password?: string;
  };
  const loginId = (identifier || email || '').trim();
  if (!loginId || !password) {
    res.status(400).json({ error: 'Email or phone number and password are required' });
    return;
  }
  const db = getDb();
  const ipAddr = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1').split(',')[0].trim();
  const deviceLabel = summarizeDevice(typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined);
  const now = nowNairobiISO();

  const user = db
    .prepare(`SELECT * FROM users WHERE (LOWER(email) = LOWER(?) OR phone = ?) AND status = 'ACTIVE'`)
    .get(loginId, loginId) as
    | {
        id: string;
        email: string;
        full_name: string;
        password_hash: string;
        portal: string;
        role: string;
        role_id: string | null;
        sme_id: string | null;
        individual_id: string | null;
        employee_id: string | null;
        affiliate_id: string | null;
      }
    | undefined;

  if (!user || user.password_hash !== hashPassword(password)) {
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
    res.status(401).json({ error: 'Invalid credentials' });
    return;
  }

  const activityId = newId('lgl');
  const token = runInTx(db, () => {
    const sessionToken = createSessionForUser(user.id);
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
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'USER_LOGIN', 'USER', ?, ?)`
    ).run(newId('aud'), activityId, user.id, user.role, user.portal, user.sme_id, user.id, now);
    return sessionToken;
  });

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
      individualId: user.individual_id,
      employeeId: user.employee_id,
      affiliateId: user.affiliate_id,
      access,
    },
  });
});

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
    const sourceToken = req.headers.authorization!.slice(7).trim();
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
        preview.slice(-8),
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
  const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  const proof = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith('mkash_preview_return='))?.split('=')[1];
  if (!token || !proof) return void res.status(401).json({ error: 'Return from the browser that opened this preview.' });
  const db = getDb();
  const result = runInTx(db, () => {
    const session = db.prepare('SELECT user_id,preview_owner_id,expires_at FROM sessions WHERE token=? AND preview_return_hash=?').get(token, hashProof(proof));
    if (!session || Date.parse(String(session.expires_at)) <= Date.now()) return null;
    const owner = db.prepare("SELECT id,email,full_name,portal,role,role_id,sme_id,individual_id,employee_id,affiliate_id FROM users WHERE id=? AND portal='ADMIN' AND status='ACTIVE'")
      .get(session.preview_owner_id) as { id:string;email:string;full_name:string;portal:string;role:string;role_id:string|null;sme_id:string|null;individual_id:string|null;employee_id:string|null;affiliate_id:string|null } | undefined;
    db.prepare('DELETE FROM sessions WHERE token=?').run(token);
    if (!owner) return null;
    const access = resolveUserAccess(db, owner);
    const restored = createSessionForUser(owner.id, { expiresAt: String(session.expires_at) });
    db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,reason,created_at)
      VALUES(?,?,?,?,'ADMIN','PERSONA_RETURNED','USER',?,'Returned to authenticated administrative workspace',?)`)
      .run(newId('aud'),token.slice(-8),owner.id,owner.role,session.user_id,nowNairobiISO());
    return { token: restored, user: { userId: owner.id,email: owner.email,fullName: owner.full_name,portal: owner.portal,role: owner.role,
      roleId:access.roleId,smeId:owner.sme_id,individualId:owner.individual_id,employeeId:owner.employee_id,affiliateId:owner.affiliate_id,isPreview:false,access } };
  });
  if (!result) return void res.status(401).json({ error: 'Preview has ended. Sign in again.' });
  res.clearCookie('mkash_preview_return', returnCookie(req));
  res.json(result);
});

authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.auth });
});

authRouter.post('/logout', requireAuth, (req, res) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (token) {
    getDb().prepare(`DELETE FROM sessions WHERE token = ?`).run(token);
  }
  if (req.auth?.isPreview) res.clearCookie('mkash_preview_return', returnCookie(req));
  res.json({ ok: true });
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
  res.json({ notifications: rows });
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
