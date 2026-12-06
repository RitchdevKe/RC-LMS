import { Router } from 'express';
import { getDb, newId } from '../db/index.js';
import { hashPassword } from '../db/seed.js';
import { resolveUserAccess } from '../domain/rbac.js';
import { createSessionForUser, requireAuth, requirePortal, requireSubmodule } from '../middleware/auth.js';
import { nowNairobiISO } from '../domain/money.js';

export const authRouter = Router();

authRouter.get(
  '/personas',
  requireAuth,
  requirePortal('ADMIN'),
  requireSubmodule('testing-hub:overview'),
  (req, res) => {
    const db = getDb();
    const isSuperAdmin = req.auth!.access.roleCode === 'SUPER_ADMIN';
    const users = db
      .prepare(
        `SELECT u.id, u.email, u.full_name, u.portal, u.role, u.sme_id, u.individual_id, u.employee_id, u.affiliate_id,
                s.trading_name AS sme_name
         FROM users u
         LEFT JOIN smes s ON s.id = u.sme_id
         WHERE u.status = 'ACTIVE'
           ${isSuperAdmin ? '' : `AND UPPER(u.role) != 'SUPER_ADMIN'`}
         ORDER BY CASE u.portal WHEN 'ADMIN' THEN 1 WHEN 'SME' THEN 2 WHEN 'EMPLOYEE' THEN 3 WHEN 'CLIENT' THEN 4 ELSE 5 END, u.full_name`
      )
      .all();
    res.json({ personas: users });
  }
);

function summarizeDevice(uaHeader: string | undefined): string {
  const ua = uaHeader || '';
  const os = ua.includes('Windows') ? 'Windows' : ua.includes('Mac') ? 'macOS' : ua.includes('Android') ? 'Android' : ua.includes('iPhone') ? 'iPhone' : ua.includes('Linux') ? 'Linux' : 'API Client';
  const browser = ua.includes('Edg/') ? 'Edge' : ua.includes('Chrome/') ? 'Chrome' : ua.includes('Safari/') ? 'Safari' : ua.includes('Firefox/') ? 'Firefox' : 'Web';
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

  const token = createSessionForUser(user.id);
  const roleRow = db.prepare(`SELECT name FROM system_roles WHERE code = ?`).get(user.role) as { name?: string } | undefined;
  db.prepare(
    `INSERT INTO login_activity_logs (id, user_id, full_name, email, role_name, portal, action, details, device, ip_address, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'Login', ?, ?, ?, 'SUCCESS', ?)`
  ).run(
    newId('lgl'),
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
  ).run(newId('aud'), token.slice(-8), user.id, user.role, user.portal, user.sme_id, user.id, now);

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
  requireSubmodule('testing-hub:overview'),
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
    if (user.role.toUpperCase() === 'SUPER_ADMIN' && req.auth!.access.roleCode !== 'SUPER_ADMIN') {
      res.status(403).json({ error: 'Only SUPER_ADMIN may switch into a SUPER_ADMIN persona.' });
      return;
    }
    const token = createSessionForUser(user.id);
    const access = resolveUserAccess(db, user);
    const now = nowNairobiISO();
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', ?, 'PERSONA_SWITCHED', 'USER', ?, ?, ?, ?)`
    ).run(
      newId('aud'),
      token.slice(-8),
      req.auth!.userId,
      req.auth!.role,
      user.sme_id,
      user.id,
      JSON.stringify({ targetUserId: user.id, targetEmail: user.email, targetPortal: user.portal, targetRole: user.role }),
      `Testing Hub persona switch by ${req.auth!.email}`,
      now
    );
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
  }
);

authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.auth });
});

authRouter.post('/logout', requireAuth, (req, res) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (token) {
    getDb().prepare(`DELETE FROM sessions WHERE token = ?`).run(token);
  }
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
