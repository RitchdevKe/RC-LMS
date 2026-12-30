import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { newId, runInTx } from '../db/index.js';
import { withProvenanceActor } from '../db/provenance.js';
import { clearPasswordAttempts, sendAccountMail, type LoginUser } from './loginMfa.js';
import { nowNairobiISO } from './money.js';
import { hashPassword, passwordPolicyError } from './passwords.js';

// One-time emailed links that let a portal user choose their own password.
// The link only sets the password: signing in still needs the usual verification code.
export const SETUP_LINK_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const setupDigest = (token: string) => createHash('sha256').update(token).digest('hex');

const portalSites: Record<string, { name: string; base: string }> = {
  SME: { name: 'Payroll', base: 'https://payroll.mkash.co.ke' },
  CLIENT: { name: 'SME', base: 'https://sme.mkash.co.ke' },
  ADMIN: { name: 'Main', base: 'https://app.mkash.co.ke' },
  // Sales logins sign in on the Main site with the Sales portal button.
  AFFILIATE: { name: 'Sales', base: 'https://app.mkash.co.ke' },
};

export function setupSite(portal: string) {
  return portalSites[portal] || null;
}

function audit(db: DatabaseSync, actor: string, actorRole: string, user: LoginUser, action: string, reason: string) {
  db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,reason,created_at)
    VALUES(?,?,?,?,?,?,?,'USER',?,?,?)`)
    .run(newId('aud'), newId('setup'), actor, actorRole, user.portal, user.sme_id ?? null, action, user.id, reason, nowNairobiISO());
}

type Mailer = (user: LoginUser, subject: string, text: string) => Promise<void | string>;

/** Emails a new one-time setup link. Earlier unused links for the same login stop working. */
export async function sendPasswordSetupLink(db: DatabaseSync, userId: string, actor: { id: string; role: string },
  mailer: Mailer = sendAccountMail) {
  const user = db.prepare("SELECT * FROM users WHERE id=? AND status='ACTIVE'").get(userId) as LoginUser | undefined;
  if (!user) throw Error('Active login not found.');
  const site = setupSite(user.portal);
  if (!site) throw Error('Staff logins use the Staff registration invitation instead.');
  const token = randomBytes(32).toString('hex');
  const id = newId('pwsetup');
  const now = nowNairobiISO();
  runInTx(db, () => {
    db.prepare('UPDATE password_setup_links SET token_hash=NULL WHERE user_id=? AND used_at IS NULL').run(user.id);
    db.prepare(`INSERT INTO password_setup_links(id,user_id,email,token_hash,expires_ms,created_by,created_at)
      VALUES(?,?,?,?,?,?,?)`).run(id, user.id, user.email.toLowerCase(), setupDigest(token), Date.now() + SETUP_LINK_LIFETIME_MS, actor.id, now);
  });
  const link = site.base + '/setup-password#' + token;
  try {
    await mailer(user, 'Set up your MKASH ' + site.name + ' password', [
      'Hello ' + user.full_name + ',',
      'Your MKASH ' + site.name + ' login is ready for ' + user.email + '. Open this private link to choose your password:',
      link,
      'You will enter your new password twice to confirm it. The link works once and expires in 24 hours.',
      'Afterwards, sign in at ' + site.base + (user.portal === 'AFFILIATE' ? ' (choose Sales portal)' : '') + ' with this email and the verification code we send you.',
      'If you did not expect this email, ignore it or call MKASH on 0722 592 592.',
    ].join('\n\n'));
  } catch (error) {
    db.prepare('UPDATE password_setup_links SET token_hash=NULL WHERE id=?').run(id);
    audit(db, actor.id, actor.role, user, 'PASSWORD_SETUP_EMAIL_FAILED', 'Password setup email could not be sent');
    throw error;
  }
  db.prepare('UPDATE password_setup_links SET sent_at=? WHERE id=?').run(nowNairobiISO(), id);
  audit(db, actor.id, actor.role, user, 'PASSWORD_SETUP_EMAIL_SENT', 'Password setup link emailed to ' + user.email);
  return { id, email: user.email, expiresMs: Date.now() + SETUP_LINK_LIFETIME_MS };
}

/** The pending link and login for a token, or null if it is unknown, used, expired or the login changed. */
export function pendingSetup(db: DatabaseSync, token: unknown) {
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return null;
  const row = db.prepare(`SELECT l.id link_id,l.email link_email,u.* FROM password_setup_links l JOIN users u ON u.id=l.user_id
    WHERE l.token_hash=? AND l.used_at IS NULL AND l.expires_ms>? AND u.status='ACTIVE'`).get(setupDigest(token), Date.now()) as any;
  if (!row || String(row.email).toLowerCase() !== row.link_email) return null;
  return row as LoginUser & { link_id: string };
}

export function completePasswordSetup(db: DatabaseSync, token: string, password: unknown, confirm: unknown) {
  const row = pendingSetup(db, token);
  if (!row) return { status: 410, error: 'This setup link is invalid, expired or already used. Ask MKASH to send a new one.' };
  const rule = passwordPolicyError(password, row.email);
  if (rule) return { status: 400, error: rule };
  if (password !== confirm) return { status: 400, error: 'The passwords do not match. Re-enter the confirmation.' };
  const hash = hashPassword(password as string);
  const ok = withProvenanceActor(row.id, () => runInTx(db, () => {
    const used = db.prepare('UPDATE password_setup_links SET used_at=?,token_hash=NULL WHERE id=? AND used_at IS NULL')
      .run(nowNairobiISO(), row.link_id);
    if (used.changes !== 1) return false;
    db.prepare("UPDATE users SET password_hash=? WHERE id=? AND status='ACTIVE'").run(hash, row.id);
    // The owner chose this password themselves, so no further change is required.
    db.prepare('UPDATE users SET must_change_password=0 WHERE id=?').run(row.id);
    db.prepare('DELETE FROM sessions WHERE user_id=? OR preview_owner_id=?').run(row.id, row.id);
    db.prepare('UPDATE password_setup_links SET token_hash=NULL WHERE user_id=? AND used_at IS NULL').run(row.id);
    audit(db, row.id, row.role, row, 'PASSWORD_SETUP_COMPLETED', 'Password set through emailed setup link');
    return true;
  }));
  if (!ok) return { status: 410, error: 'This setup link is invalid, expired or already used. Ask MKASH to send a new one.' };
  clearPasswordAttempts(db, row.id);
  return { status: 200, email: row.email, portal: row.portal };
}
