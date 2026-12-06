import { Router } from 'express';
import type { Request, Response } from 'express';
import { getDb, newId } from '../db/index.js';
import { hashPassword } from '../db/seed.js';
import { resolveRoleIdForCode } from '../domain/rbac.js';
import { requireAuth, requirePortal } from '../middleware/auth.js';
import { nowNairobiISO } from '../domain/money.js';

export const clientTeamRouter = Router();
clientTeamRouter.use(requireAuth);

const CLIENT_ADMIN_ROLES = new Set([
  'CLIENT_ADMIN',
  'PRIMARY_OWNER',
  'INDIVIDUAL_BORROWER',
  'DIRECTOR',
]);

const ALLOWED_CLIENT_ROLES = new Set([
  'CLIENT_ADMIN',
  'INDIVIDUAL_BORROWER',
  'FINANCE_MANAGER',
  'OPERATIONS_OFFICER',
  'VIEWER',
]);

function resolveScopedIndividualId(
  req: Request,
  res: Response,
  explicitId?: string
): string | null {
  const db = getDb();
  if (req.auth!.portal === 'CLIENT') {
    const indId = req.auth!.individualId;
    if (!indId) {
      res.status(403).json({ error: 'No client profile linked to your session.' });
      return null;
    }
    return indId;
  }
  if (explicitId) return explicitId;
  const first = db
    .prepare(`SELECT id FROM individual_customers ORDER BY created_at ASC LIMIT 1`)
    .get() as { id: string } | undefined;
  if (!first) {
    res.status(404).json({ error: 'No client account found.' });
    return null;
  }
  return first.id;
}

function canAdminClientTeam(req: Request): boolean {
  return req.auth!.portal === 'ADMIN' || CLIENT_ADMIN_ROLES.has(req.auth!.role);
}

clientTeamRouter.get('/', requirePortal('CLIENT', 'ADMIN'), (req, res) => {
  const indId = resolveScopedIndividualId(req, res, req.query.individualId as string | undefined);
  if (!indId) return;

  const db = getDb();
  const profile = db
    .prepare(`SELECT id, full_name, email, phone, business_activity FROM individual_customers WHERE id = ?`)
    .get(indId);
  const users = db
    .prepare(
      `SELECT id, email, phone, full_name, role, mfa_enabled, status, created_at
       FROM users
       WHERE portal = 'CLIENT' AND individual_id = ?
       ORDER BY created_at ASC`
    )
    .all(indId);

  res.json({
    profile,
    users,
    canManageTeam: canAdminClientTeam(req),
  });
});

clientTeamRouter.post('/', requirePortal('CLIENT', 'ADMIN'), (req, res) => {
  const indId = resolveScopedIndividualId(req, res, req.body?.individualId as string | undefined);
  if (!indId) return;

  if (!canAdminClientTeam(req)) {
    res.status(403).json({ error: 'Only Account Admin or Account Owner can add SME/Client portal users.' });
    return;
  }

  const { fullName, email, phone, role, password } = req.body as {
    fullName?: string;
    email?: string;
    phone?: string;
    role?: string;
    password?: string;
  };

  if (!fullName?.trim() || !email?.trim() || !role?.trim() || !password?.trim()) {
    res.status(400).json({ error: 'fullName, email, role, and password are required.' });
    return;
  }
  if (password.trim().length < 6) {
    res.status(400).json({ error: 'Password must be at least 6 characters long.' });
    return;
  }
  if (!ALLOWED_CLIENT_ROLES.has(role)) {
    res.status(400).json({ error: `Invalid client portal role: ${role}` });
    return;
  }

  const db = getDb();
  const cleanEmail = email.trim().toLowerCase();
  if (db.prepare(`SELECT id FROM users WHERE LOWER(email) = ?`).get(cleanEmail)) {
    res.status(409).json({ error: 'A user with this email already exists.' });
    return;
  }

  const id = newId('usr');
  const now = nowNairobiISO();
  const roleId = resolveRoleIdForCode(db, role);
  db.prepare(
    `INSERT INTO users (id, email, phone, full_name, password_hash, portal, role, role_id, individual_id, mfa_enabled, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'CLIENT', ?, ?, ?, 1, 'ACTIVE', ?)`
  ).run(id, cleanEmail, phone?.trim() || '+254700000000', fullName.trim(), hashPassword(password.trim()), role, roleId, indId, now);

  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'CLIENT', 'USER_CREATED', 'USER', ?, ?, 'Provisioned SME/Client Portal user', ?)`
  ).run(newId('aud'), cleanEmail, req.auth!.userId, req.auth!.role, id, JSON.stringify({ email: cleanEmail, role, individualId: indId }), now);

  res.status(201).json({
    user: db
      .prepare(`SELECT id, email, phone, full_name, role, mfa_enabled, status, created_at FROM users WHERE id = ?`)
      .get(id),
  });
});

clientTeamRouter.patch('/:userId', requirePortal('CLIENT', 'ADMIN'), (req, res) => {
  const indId = resolveScopedIndividualId(req, res, req.body?.individualId as string | undefined);
  if (!indId) return;

  if (!canAdminClientTeam(req)) {
    res.status(403).json({ error: 'Only Account Admin or Account Owner can modify SME/Client portal users.' });
    return;
  }

  const userId = String(req.params.userId);
  const { role, status, password, fullName, phone } = req.body as {
    role?: string;
    status?: 'ACTIVE' | 'SUSPENDED';
    password?: string;
    fullName?: string;
    phone?: string;
  };

  const db = getDb();
  const target = db
    .prepare(`SELECT * FROM users WHERE id = ? AND individual_id = ? AND portal = 'CLIENT'`)
    .get(userId, indId) as any;

  if (!target) {
    res.status(404).json({ error: 'Client portal team user not found.' });
    return;
  }
  if (role !== undefined && !ALLOWED_CLIENT_ROLES.has(role)) {
    res.status(400).json({ error: `Invalid client portal role: ${role}` });
    return;
  }
  if (status !== undefined && !['ACTIVE', 'SUSPENDED'].includes(status)) {
    res.status(400).json({ error: 'Status must be ACTIVE or SUSPENDED.' });
    return;
  }
  if (password !== undefined && password.trim().length < 6) {
    res.status(400).json({ error: 'Password must be at least 6 characters long.' });
    return;
  }
  if (target.id === req.auth!.userId && status === 'SUSPENDED') {
    res.status(400).json({ error: 'You cannot suspend your own active session.' });
    return;
  }

  const nextRole = role ?? target.role;
  const nextRoleId = role !== undefined ? resolveRoleIdForCode(db, nextRole) : target.role_id || resolveRoleIdForCode(db, nextRole);
  const nextStatus = status ?? target.status;
  const nextHash = password !== undefined ? hashPassword(password.trim()) : target.password_hash;
  const nextName = fullName?.trim() || target.full_name;
  const nextPhone = phone !== undefined ? phone.trim() : target.phone;

  db.prepare(
    `UPDATE users SET role = ?, role_id = ?, status = ?, password_hash = ?, full_name = ?, phone = ? WHERE id = ?`
  ).run(nextRole, nextRoleId, nextStatus, nextHash, nextName, nextPhone, userId);

  if (nextStatus === 'SUSPENDED') {
    db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId);
  }

  res.json({
    user: db
      .prepare(`SELECT id, email, phone, full_name, role, mfa_enabled, status, created_at FROM users WHERE id = ?`)
      .get(userId),
  });
});

clientTeamRouter.delete('/:userId', requirePortal('CLIENT', 'ADMIN'), (req, res) => {
  const indId = resolveScopedIndividualId(req, res, req.query.individualId as string | undefined);
  if (!indId) return;

  if (!canAdminClientTeam(req)) {
    res.status(403).json({ error: 'Only Account Admin or Account Owner can delete SME/Client portal users.' });
    return;
  }

  const userId = String(req.params.userId);
  if (userId === req.auth!.userId) {
    res.status(400).json({ error: 'You cannot delete your own currently logged-in account.' });
    return;
  }

  const db = getDb();
  const target = db
    .prepare(`SELECT id, email, role FROM users WHERE id = ? AND individual_id = ? AND portal = 'CLIENT'`)
    .get(userId, indId) as { id: string; email: string; role: string } | undefined;

  if (!target) {
    res.status(404).json({ error: 'Client portal team user not found.' });
    return;
  }

  db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId);
  db.prepare(`DELETE FROM users WHERE id = ?`).run(userId);
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'CLIENT', 'USER_DELETED', 'USER', ?, ?, 'Deleted SME/Client Portal user', ?)`
  ).run(newId('aud'), target.email, req.auth!.userId, req.auth!.role, userId, JSON.stringify(target), nowNairobiISO());

  res.json({ deleted: true });
});
