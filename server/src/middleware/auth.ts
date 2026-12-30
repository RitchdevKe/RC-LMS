import { portalGrant, portalHost } from '../domain/loginMfa.js';
import { randomBytes, createHash } from 'node:crypto';
import { withProvenanceActor } from '../db/provenance.js';
import type { Request, Response, NextFunction } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { nowNairobiISO } from '../domain/money.js';
import {
  hasCapability,
  isSubmoduleAllowed, accessWithin,
  resolveUserAccess,
  type UserAccessContext,
  type UserCapabilities,
  previewWithinOwnerAccess,
} from '../domain/rbac.js';

export const IDLE_LIMIT_MS = 10 * 60 * 1000;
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
  profileUserId?: string;
  access: UserAccessContext;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

export function sessionKey(token:string) {
  return createHash('sha256').update(token).digest('hex');
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!/^rc_mfa_[a-f0-9]{64}$/.test(bearer)) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const token = sessionKey(bearer);
  const db = getDb();
  const row = db
    .prepare(
      `SELECT s.token, s.last_activity_ms, s.expires_at, s.preview_owner_id, s.portal_grant_id, s.portal AS session_portal, u.id AS user_id, COALESCE(c.email,u.email) AS email, u.full_name, u.portal, u.role, u.role_id,
              u.sme_id, u.individual_id, u.employee_id, u.affiliate_id, u.status
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN verified_staff_contacts c ON c.user_id=u.id
       WHERE (u.email NOT LIKE 'staff:%' OR c.user_id IS NOT NULL) AND s.token = ? AND EXISTS (SELECT 1 FROM users owner WHERE owner.id=COALESCE(s.preview_owner_id,s.user_id) AND owner.must_change_password=0)`
    )
    .get(token) as
    | {
        token: string;
        portal_grant_id: string | null;
        last_activity_ms: number;
        session_portal: string;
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

  if (!row) {
    const replaced = db.prepare('SELECT device FROM replaced_sessions WHERE token=?').get(token) as { device: string } | undefined;
    if (replaced) {
      res.status(401).json({ reason: 'OTHER_DEVICE', error: `You were signed out because your account signed in on another device: ${replaced.device}. If this was not you, choose Forgot password and call MKASH.` });
      return;
    }
  }

  if (row) {
    const now = Date.now();
    const deadline = Math.min(Date.parse(row.expires_at || ''), row.last_activity_ms + IDLE_LIMIT_MS);
    res.locals.sessionRemainingMs = deadline - now;
    if (!Number.isFinite(deadline) || deadline <= now) {
      db.prepare(`DELETE FROM sessions WHERE token = ?`).run(token);
      res.status(401).json({ error: 'Invalid or expired session' });
      return;
    }
  }

  if (!row || row.status !== 'ACTIVE' || (row.portal==='AFFILIATE' && (!row.affiliate_id || !db.prepare("SELECT 1 FROM affiliates WHERE id=? AND status='ACTIVE'").get(row.affiliate_id)))) {
    res.status(401).json({ error: 'Invalid or expired session' });
    return;
  }

  const host = portalHost(req);
  const expected = row.preview_owner_id || row.session_portal==='AFFILIATE' ? 'ADMIN' : row.session_portal;
  if (host && host!==expected) {
    res.status(403).json({error:'Use the portal where you signed in.'});
    return;
  }
  if (!row.portal_grant_id && row.portal !== row.session_portal) {
    db.prepare('DELETE FROM sessions WHERE token=?').run(token);
    res.status(401).json({error:'Portal access has changed. Sign in again.'});
    return;
  }
  const grant = row.portal_grant_id ? portalGrant(db,row.user_id,row.session_portal) : undefined;
  if (row.portal_grant_id && (row.preview_owner_id || grant?.grant_id!==row.portal_grant_id)) {
    db.prepare('DELETE FROM sessions WHERE token=?').run(token);
    res.status(401).json({error:'Portal access has changed. Sign in again.'});
    return;
  }
  if (grant) Object.assign(row,grant);
  if (row.portal==='CLIENT' && Boolean(row.sme_id)===Boolean(row.individual_id)) {
    res.status(403).json({error:'Your SME login needs one linked borrower profile. Contact MKASH.'});
    return;
  }

  if (row.preview_owner_id) {
    const owner = db.prepare("SELECT id,role,role_id,portal FROM users WHERE id=? AND status='ACTIVE' AND portal='ADMIN'").get(row.preview_owner_id) as
      {id:string;role:string;role_id:string|null;portal:string} | undefined;
    const ownerAccess = owner && resolveUserAccess(db, owner);
    const targetAccess = resolveUserAccess(db, { id: row.user_id, role: row.role, role_id: row.role_id, portal: row.portal });
    if (!ownerAccess || !isSubmoduleAllowed(ownerAccess, 'testing-dashboard:preview') ||
        (targetAccess.roleCode === 'SUPER_ADMIN' && ownerAccess.roleCode !== 'SUPER_ADMIN') ||
        !previewWithinOwnerAccess(ownerAccess, targetAccess, row.portal)) {
      db.prepare('DELETE FROM sessions WHERE token=?').run(token);
      res.status(401).json({ error: 'Preview authorization has ended. Please sign in.' });
      return;
    }
    if (!['GET','HEAD','OPTIONS'].includes(req.method) && !(req.method === 'POST' && req.baseUrl === '/api/auth' && ['/logout','/activity'].includes(req.path))) {
      res.status(403).json({ error: 'Persona preview is read-only.' });
      return;
    }
  }
  req.auth = {
    isPreview: Boolean(row.preview_owner_id),
    profileUserId: grant?.profile_id,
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
  if (req.auth.access.roleCode==='INVALID' || (row.portal==='ADMIN' && !req.auth.access.roleId)) {
    logSecurityDenial(req,'Unrecognized portal role');
    res.status(403).json({error:'Ask your administrator to review your assigned role.'});
    return;
  }
  const writes = !['GET','HEAD','OPTIONS'].includes(req.method);
  if (row.portal==='ADMIN' && writes && req.auth.access.roleCode!=='SUPER_ADMIN' &&
      /^\/api\/(sme\/team|client-team)(\/|$)/i.test(req.baseUrl+req.path)) {
    logSecurityDenial(req,'Team administration requires a Super Admin in Main');
    res.status(403).json({error:'Only a Super Admin may administer portal logins in Main.'});
    return;
  }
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
    // Every action check after this point, here or in the handler, follows the features of this submodule.
    req.auth.access = accessWithin(req.auth.access, ...submoduleIds);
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
      logSecurityDenial(req, `Portal ${req.auth.portal} denied access to ${req.originalUrl.split('?')[0]}`);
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
      req.originalUrl.split('?')[0],
      req.auth?.userId || 'anonymous',
      req.auth?.role || 'UNKNOWN',
      req.auth?.portal || 'UNKNOWN',
      req.auth?.smeId || null,
      req.originalUrl.split('?')[0],
      reason,
      nowNairobiISO()
    );
  } catch {
    // non-fatal logging failure
  }
}

export function createSessionForUser(userId: string, options?: { expiresAt: string; ownerId?: string; returnHash?: string }, linked?: {id:string;portal:string}): string {
  const db = getDb();
  const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId) as
    | { id: string; portal: string; role: string; sme_id: string | null }
    | undefined;
  if (!user) throw new Error('User not found');

  if (linked) {
    const grant=portalGrant(db,userId,linked.portal);
    if (!grant || grant.grant_id!==linked.id || options?.ownerId) throw new Error('Portal authorization expired.');
    Object.assign(user, grant);
  }
  const token = 'rc_mfa_' + randomBytes(32).toString('hex');
  const now = nowNairobiISO();
  const expiresAt = options?.expiresAt || new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  // A preview belongs to the administrator. Leave the target's own session intact.
  return runInTx(db, () => {
    db.prepare('DELETE FROM sessions WHERE COALESCE(preview_owner_id,user_id)=?').run(options?.ownerId || userId);
    db.prepare(
      `INSERT INTO sessions (token, user_id, portal, role, sme_id, created_at, expires_at, preview_owner_id, preview_return_hash, portal_grant_id, last_activity_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(sessionKey(token), userId, user.portal, user.role, user.sme_id, now, expiresAt, options?.ownerId || null, options?.returnHash || null, linked?.id || null, Date.now());
    return token;
  });
}
