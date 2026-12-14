import { randomBytes } from 'node:crypto';
import { withProvenanceActor } from '../db/provenance.js';
import type { Request, Response, NextFunction } from 'express';
import { getDb, newId } from '../db/index.js';
import { nowNairobiISO } from '../domain/money.js';
import {
  hasCapability,
  isSubmoduleAllowed,
  resolveUserAccess,
  type UserAccessContext,
  type UserCapabilities,
} from '../domain/rbac.js';

export interface AuthContext {
  userId: string;
  email: string;
  fullName: string;
  portal: 'ADMIN' | 'CLIENT' | 'SME' | 'EMPLOYEE' | 'AFFILIATE';
  role: string;
  roleId: string | null;
  smeId: string | null;
  individualId: string | null;
  employeeId: string | null;
  affiliateId: string | null;
  isPreview?: boolean;
  access: UserAccessContext;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!/^rc_mfa_[a-f0-9]{64}$/.test(token)) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const db = getDb();
  const row = db
    .prepare(
      `SELECT s.token, s.expires_at, s.preview_owner_id, u.id AS user_id, u.email, u.full_name, u.portal, u.role, u.role_id,
              u.sme_id, u.individual_id, u.employee_id, u.affiliate_id, u.status
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ?`
    )
    .get(token) as
    | {
        token: string;
        preview_owner_id: string | null;
        expires_at: string | null;
        user_id: string;
        email: string;
        full_name: string;
        portal: AuthContext['portal'];
        role: string;
        role_id: string | null;
        sme_id: string | null;
        individual_id: string | null;
        employee_id: string | null;
        affiliate_id: string | null;
        status: string;
      }
    | undefined;

  if (row?.expires_at) {
    const expMs = new Date(row.expires_at).getTime();
    if (!Number.isNaN(expMs) && expMs <= Date.now()) {
      db.prepare(`DELETE FROM sessions WHERE token = ?`).run(token);
      res.status(401).json({ error: 'Invalid or expired session' });
      return;
    }
  }

  if (!row || row.status !== 'ACTIVE' || (row.portal==='AFFILIATE' && (!row.affiliate_id || !db.prepare("SELECT 1 FROM affiliates WHERE id=? AND status='ACTIVE'").get(row.affiliate_id)))) {
    res.status(401).json({ error: 'Invalid or expired session' });
    return;
  }

  if (row.preview_owner_id) {
    const owner = db.prepare("SELECT id,role,role_id,portal FROM users WHERE id=? AND status='ACTIVE' AND portal='ADMIN'").get(row.preview_owner_id) as
      {id:string;role:string;role_id:string|null;portal:string} | undefined;
    const ownerAccess = owner && resolveUserAccess(db, owner);
    const targetAccess = resolveUserAccess(db, { id: row.user_id, role: row.role, role_id: row.role_id, portal: row.portal });
    if (!ownerAccess || !isSubmoduleAllowed(ownerAccess, 'testing-dashboard:preview') ||
        (targetAccess.roleCode === 'SUPER_ADMIN' && ownerAccess.roleCode !== 'SUPER_ADMIN')) {
      db.prepare('DELETE FROM sessions WHERE token=?').run(token);
      res.status(401).json({ error: 'Preview authorization has ended. Please sign in.' });
      return;
    }
    if (!['GET','HEAD','OPTIONS'].includes(req.method) && !(req.method === 'POST' && req.baseUrl === '/api/auth' && req.path === '/logout')) {
      res.status(403).json({ error: 'Persona preview is read-only.' });
      return;
    }
  }
  req.auth = {
    isPreview: Boolean(row.preview_owner_id),
    userId: row.user_id,
    email: row.email,
    fullName: row.full_name,
    portal: row.portal,
    role: row.role,
    roleId: row.role_id || null,
    smeId: row.sme_id,
    individualId: row.individual_id,
    employeeId: row.employee_id,
    affiliateId: row.affiliate_id,
    access: resolveUserAccess(db, {
      id: row.user_id,
      portal: row.portal,
      role: row.role,
      role_id: row.role_id,
    }),
  };
  const writes = !['GET','HEAD','OPTIONS'].includes(req.method);
  if (row.portal === 'CLIENT' && writes && req.baseUrl.toLowerCase() !== '/api/auth') {
    const route = (req.baseUrl + req.path).toLowerCase();
    const payment = /^\/api\/(mpesa|sme\/repayments|client-smart\/split-payments)(\/|$)/.test(route);
    if (row.role === 'VIEWER' || (row.role === 'OPERATIONS_OFFICER' && payment)) {
      res.status(403).json({error:'Your borrower role does not permit this action.'});
      return;
    }
  }
  withProvenanceActor(row.preview_owner_id || row.user_id, next);
}

export function requireSubmodule(...submoduleIds: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.auth) {
      res.status(401).json({ error: 'Unauthenticated' });
      return;
    }
    if (req.auth.portal !== 'ADMIN') {
      next();
      return;
    }
    if (!isSubmoduleAllowed(req.auth.access, ...submoduleIds)) {
      logSecurityDenial(
        req,
        `RBAC submodule denied (${submoduleIds.join(' | ')}) for role ${req.auth.role}`
      );
      res.status(403).json({
        error: `Role permission denied: ${req.auth.role} lacks access to ${submoduleIds.join(' or ')}.`,
      });
      return;
    }
    next();
  };
}

export function requireCapability(capability: keyof UserCapabilities) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.auth) {
      res.status(401).json({ error: 'Unauthenticated' });
      return;
    }
    if (req.auth.portal !== 'ADMIN' && req.auth.portal !== 'SME') {
      next();
      return;
    }
    if (!hasCapability(req.auth.access, capability)) {
      logSecurityDenial(
        req,
        `RBAC capability denied (${capability}) for role ${req.auth.role}`
      );
      res.status(403).json({
        error: `Role capability denied: ${req.auth.role} does not have '${capability}' permission.`,
      });
      return;
    }
    next();
  };
}

export function requirePortal(...allowedPortals: AuthContext['portal'][]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.auth) {
      res.status(401).json({ error: 'Unauthenticated' });
      return;
    }
    if (!allowedPortals.includes(req.auth.portal)) {
      logSecurityDenial(req, `Portal ${req.auth.portal} denied access to ${req.originalUrl}`);
      res.status(403).json({
        error: `Access denied: ${req.auth.portal} portal cannot access this resource.`,
      });
      return;
    }
    next();
  };
}

/**
 * Enforces strict SME tenant isolation at the API/service layer (TEN-01).
 * Logs cross-tenant access attempts to audit_events.
 */
export function resolveScopedSmeId(req: Request, res: Response, requestedSmeId?: string): string | null {
  if (!req.auth) {
    res.status(401).json({ error: 'Unauthenticated' });
    return null;
  }
  if (req.auth.portal === 'ADMIN') {
    if (!requestedSmeId) {
      res.status(400).json({ error: 'smeId is required for admin request' });
      return null;
    }
    return requestedSmeId;
  }
  if (req.auth.portal === 'SME') {
    if (!req.auth.smeId) {
      res.status(403).json({ error: 'No SME organisation linked to account' });
      return null;
    }
    if (requestedSmeId && requestedSmeId !== req.auth.smeId) {
      logSecurityDenial(
        req,
        `TEN-01 Cross-tenant access attempt by SME ${req.auth.smeId} targeting SME ${requestedSmeId}`
      );
      res.status(403).json({
        error: 'Tenant isolation violation: cannot access another SME organisation record.',
      });
      return null;
    }
    return req.auth.smeId;
  }

  logSecurityDenial(req, `Portal ${req.auth.portal} attempted SME tenant access`);
  res.status(403).json({ error: 'Access denied for this portal.' });
  return null;
}

export function logSecurityDenial(req: Request, reason: string): void {
  try {
    const db = getDb();
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ACCESS_DENIED', 'SECURITY', ?, ?, ?)`
    ).run(
      newId('aud'),
      req.originalUrl,
      req.auth?.userId || 'anonymous',
      req.auth?.role || 'UNKNOWN',
      req.auth?.portal || 'UNKNOWN',
      req.auth?.smeId || null,
      req.originalUrl,
      reason,
      nowNairobiISO()
    );
  } catch {
    // non-fatal logging failure
  }
}

export function createSessionForUser(userId: string, options?: { expiresAt: string; ownerId?: string; returnHash?: string }): string {
  const db = getDb();
  const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId) as
    | { id: string; portal: string; role: string; sme_id: string | null }
    | undefined;
  if (!user) throw new Error('User not found');

  const token = 'rc_mfa_' + randomBytes(32).toString('hex');
  const now = nowNairobiISO();
  const expiresAt = options?.expiresAt || new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  db.prepare(
    `INSERT INTO sessions (token, user_id, portal, role, sme_id, created_at, expires_at, preview_owner_id, preview_return_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(token, user.id, user.portal, user.role, user.sme_id, now, expiresAt, options?.ownerId || null, options?.returnHash || null);
  return token;
}
