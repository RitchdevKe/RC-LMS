import { companyClient, clientOwner } from '../domain/clientOwner.js';
import { Router } from 'express';
import type { Request, Response } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { hashPassword } from '../db/seed.js';
import { PASSWORD_RULE, passwordPolicyError } from '../domain/passwords.js';
import { resolveRoleIdForCode } from '../domain/rbac.js';
import { TEAM_SELECT } from '../domain/employerOrganisation.js';
import { requireAuth, requirePortal, requireSubmodule, requireCapability } from '../middleware/auth.js';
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

function resolveScopedBorrowerId(
  req: Request,
  res: Response,
  explicitId?: string
): string | null {
  const db = getDb();
  if (req.auth!.portal === 'CLIENT') {
    return clientOwner(req.auth!).id;
  }
  if (!explicitId) {
    res.status(400).json({error:'Select a borrower account.'});
    return null;
  }
  if (!db.prepare('SELECT id FROM individual_customers WHERE id=?').get(explicitId)) {
    res.status(404).json({error:'Borrower account not found.'});
    return null;
  }
  return explicitId;
}

// SQL column names come only from the authenticated scope.
function ownerColumn(req:Request) {
  return companyClient(req.auth!) ? 'sme_id' : 'individual_id';
}

function ownerAudit(req:Request,id:string) {
  return companyClient(req.auth!) ? {smeId:id} : {individualId:id};
}

function canAdminClientTeam(req: Request): boolean {
  return req.auth!.portal === 'ADMIN' ? req.auth!.access.capabilities.canEdit : CLIENT_ADMIN_ROLES.has(req.auth!.role);
}

clientTeamRouter.get('/', requirePortal('CLIENT', 'ADMIN'), requireSubmodule('settings:roles'), requireCapability('canView'), (req, res) => {
  const borrowerId = resolveScopedBorrowerId(req, res, req.query.individualId as string | undefined);
  if (!borrowerId) return;

  const db = getDb();
  const profile = db
    .prepare(companyClient(req.auth!)
      ? 'SELECT id,legal_name AS full_name,primary_contact_email AS email,primary_contact_phone AS phone,sector AS business_activity FROM smes WHERE id=?'
      : 'SELECT id,full_name,email,phone,business_activity FROM individual_customers WHERE id=?')
    .get(borrowerId);
  const users = db
    .prepare(
      `${TEAM_SELECT} WHERE u.portal='CLIENT' AND u.${ownerColumn(req)}=? ORDER BY u.created_at,u.id`
    )
    .all(borrowerId);

  res.json({
    profile,
    users,
    canManageTeam: canAdminClientTeam(req),
  });
});

function ownerOrStaff(req: any) {
  return req.auth!.portal === 'ADMIN' || req.auth!.role === 'INDIVIDUAL_BORROWER';
}

function teamFieldError(f: { fullName?: unknown; email?: unknown; phone?: unknown }) {
  if (f.fullName !== undefined && (typeof f.fullName !== 'string' || f.fullName.length > 120)) return 'Full name must be text of at most 120 characters.';
  if (f.email !== undefined && (typeof f.email !== 'string' || f.email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email.trim()))) return 'Enter a valid email address.';
  if (f.phone !== undefined && f.phone !== null && (typeof f.phone !== 'string' || !/^\+?[0-9 ]{0,20}$/.test(f.phone.trim()))) return 'Phone must be digits only, at most 20 characters.';
  return null;
}

clientTeamRouter.post('/', requirePortal('CLIENT', 'ADMIN'), requireSubmodule('settings:roles'), requireCapability('canAdd'), (req, res) => {
  const borrowerId = resolveScopedBorrowerId(req, res, req.body?.individualId as string | undefined);
  if (!borrowerId) return;

  if (req.auth!.portal === 'CLIENT' && !canAdminClientTeam(req)) {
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

  if (typeof fullName !== 'string' || typeof email !== 'string' || typeof role !== 'string' || !fullName.trim() || !email.trim() || !role.trim() || typeof password !== 'string' || !password) {
    res.status(400).json({ error: 'fullName, email, role, and password are required.' });
    return;
  }
  if (passwordPolicyError(password, email)) {
    res.status(400).json({ error: PASSWORD_RULE });
    return;
  }
  if (!ALLOWED_CLIENT_ROLES.has(role)) {
    res.status(400).json({ error: `Invalid client portal role: ${role}` });
    return;
  }
  const fieldError = teamFieldError({ fullName, email, phone });
  if (fieldError) return void res.status(400).json({ error: fieldError });
  if (role === 'INDIVIDUAL_BORROWER' && !ownerOrStaff(req))
    return void res.status(403).json({ error: 'Only the account owner can add another account owner.' });

  const db = getDb();
  const cleanEmail = email.trim().toLowerCase();
  if (db.prepare(`SELECT id FROM users WHERE LOWER(email) = ?`).get(cleanEmail)) {
    res.status(409).json({ error: 'A user with this email already exists.' });
    return;
  }

  const id = newId('usr');
  const now = nowNairobiISO();
  const roleId = resolveRoleIdForCode(db, role);
  runInTx(db, () => {
    db.prepare(
      `INSERT INTO users (id, email, phone, full_name, password_hash, portal, role, role_id, ${ownerColumn(req)}, mfa_enabled, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'CLIENT', ?, ?, ?, 1, 'ACTIVE', ?)`
    ).run(id, cleanEmail, phone?.trim() || null, fullName.trim(), hashPassword(password), role, roleId, borrowerId, now);

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, ?, 'USER_CREATED', 'USER', ?, ?, 'Provisioned SME/Client Portal user', ?)`
    ).run(newId('aud'), cleanEmail, req.auth!.userId, req.auth!.role, req.auth!.portal, id, JSON.stringify({ email: cleanEmail, role, ...ownerAudit(req,borrowerId) }), now);
  });
  res.status(201).json({
    user: db
      .prepare(`${TEAM_SELECT} WHERE u.id=?`)
      .get(id),
  });
});

clientTeamRouter.patch('/:userId', requirePortal('CLIENT', 'ADMIN'), requireSubmodule('settings:roles'), requireCapability('canEdit'), (req, res) => {
  const borrowerId = resolveScopedBorrowerId(req, res, req.body?.individualId as string | undefined);
  if (!borrowerId) return;

  if (req.auth!.portal === 'CLIENT' && !canAdminClientTeam(req)) {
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
    .prepare(`SELECT * FROM users WHERE id = ? AND ${ownerColumn(req)} = ? AND portal = 'CLIENT'`)
    .get(userId, borrowerId) as any;

  if (!target) {
    res.status(404).json({ error: 'Client portal team user not found.' });
    return;
  }
  if (role !== undefined && !ALLOWED_CLIENT_ROLES.has(role)) {
    res.status(400).json({ error: `Invalid client portal role: ${role}` });
    return;
  }
  const fieldError = teamFieldError({ fullName, phone });
  if (fieldError) return void res.status(400).json({ error: fieldError });
  if (!ownerOrStaff(req) && (target.role === 'INDIVIDUAL_BORROWER' || role === 'INDIVIDUAL_BORROWER')
    && (status === 'SUSPENDED' || (role !== undefined && role !== target.role)))
    return void res.status(403).json({ error: 'Only the account owner can suspend, demote or appoint an account owner.' });
  if (!ownerOrStaff(req) && target.role === 'INDIVIDUAL_BORROWER' && target.id !== req.auth!.userId && (password !== undefined || phone !== undefined))
    return void res.status(403).json({ error: 'Only the account owner can change the account owner\'s password or phone.' });
  if (status !== undefined && !['ACTIVE', 'SUSPENDED'].includes(status)) {
    res.status(400).json({ error: 'Status must be ACTIVE or SUSPENDED.' });
    return;
  }
  if (password !== undefined && passwordPolicyError(password, target.email)) {
    res.status(400).json({ error: PASSWORD_RULE });
    return;
  }
  if (target.id === req.auth!.userId && (status === 'SUSPENDED' || (role && role !== target.role))) {
    res.status(400).json({ error: 'You cannot suspend or change the role of your own account.' });
    return;
  }

  const nextRole = role ?? target.role;
  const nextRoleId = role !== undefined ? resolveRoleIdForCode(db, nextRole) : target.role_id || resolveRoleIdForCode(db, nextRole);
  const nextStatus = status ?? target.status;
  const nextHash = password !== undefined ? hashPassword(password) : target.password_hash;
  const nextName = fullName?.trim() || target.full_name;
  const nextPhone = phone !== undefined ? phone.trim() : target.phone;

  runInTx(db, () => {
    db.prepare(
      `UPDATE users SET role = ?, role_id = ?, status = ?, password_hash = ?, full_name = ?, phone = ? WHERE id = ?`
    ).run(nextRole, nextRoleId, nextStatus, nextHash, nextName, nextPhone, userId);

    if (nextStatus === 'SUSPENDED' || password !== undefined) {
      db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId);
    }

    db.prepare("INSERT INTO audit_events (id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,before_json,after_json,reason,created_at) VALUES (?,?,?,?,?,'USER_UPDATED','USER',?,?,?,?,?)")
      .run(newId('aud'),borrowerId,req.auth!.userId,req.auth!.role,req.auth!.portal,userId,
        JSON.stringify({role:target.role,status:target.status}),JSON.stringify({...ownerAudit(req,borrowerId),role:nextRole,status:nextStatus,passwordReset:password !== undefined}),'Updated borrower team account',nowNairobiISO());
  });
  res.json({
    user: db
      .prepare(`${TEAM_SELECT} WHERE u.id=?`)
      .get(userId),
  });
});

clientTeamRouter.delete('/:userId', requirePortal('CLIENT', 'ADMIN'), requireSubmodule('settings:roles'), requireCapability('canDelete'), (req, res) => {
  const borrowerId = resolveScopedBorrowerId(req, res, req.query.individualId as string | undefined);
  if (!borrowerId) return;

  if (req.auth!.portal === 'CLIENT' && !canAdminClientTeam(req)) {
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
    .prepare(`SELECT id, email, role FROM users WHERE id = ? AND ${ownerColumn(req)} = ? AND portal = 'CLIENT'`)
    .get(userId, borrowerId) as { id: string; email: string; role: string } | undefined;

  if (!target) {
    res.status(404).json({ error: 'Client portal team user not found.' });
    return;
  }
  if (target.role === 'INDIVIDUAL_BORROWER' && !ownerOrStaff(req))
    return void res.status(403).json({ error: 'Only the account owner can remove an account owner.' });

  runInTx(db, () => {
    db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId);
    db.prepare('DELETE FROM role_permissions WHERE user_id=?').run(userId);
    db.prepare(`DELETE FROM users WHERE id = ?`).run(userId);
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, reason, created_at)
       VALUES (?, ?, ?, ?, ?, 'USER_DELETED', 'USER', ?, ?, 'Deleted SME/Client Portal user', ?)`
    ).run(newId('aud'), target.email, req.auth!.userId, req.auth!.role, req.auth!.portal, userId, JSON.stringify({...target, ...ownerAudit(req,borrowerId)}), nowNairobiISO());
  });
  res.json({ deleted: true });
});
