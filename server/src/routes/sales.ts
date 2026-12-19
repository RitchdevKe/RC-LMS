import { Router } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { hashPassword } from '../db/seed.js';
import { passwordPolicyError } from '../domain/passwords.js';
import { requirePortal, requireSubmodule, requireCapability, type AuthContext } from '../middleware/auth.js';
import { resolveRoleIdForCode, isSubmoduleAllowed, hasCapability } from '../domain/rbac.js';
import { nowNairobiISO, todayNairobiISO, validateKenyanPhone } from '../domain/money.js';

export const salesRouter = Router();
salesRouter.use(requirePortal('ADMIN'), (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});
const team = requireSubmodule('affiliates:partners'),
  accounts = requireSubmodule('settings:roles');
const defaultRate = () =>
  Math.round(
    Number(
      getDb().prepare("SELECT value FROM config_register WHERE key='AFF_YEAR1_DEFAULT_PCT'").get()?.value ?? 0.5,
    ) * 100,
  );
const validEmail = (email: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) && email.length <= 254;
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
function audit(actor: AuthContext, id: string, action: string, changes: object) {
  getDb()
    .prepare(
      `INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,after_json,reason,created_at)
 VALUES(?,?,?,?,'ADMIN',?,'AFFILIATE',?,?,'Sales team administration',?)`,
    )
    .run(newId('aud'), id, actor.userId, actor.role, action, id, JSON.stringify(changes), nowNairobiISO());
}
function revoke(id: string) {
  getDb().prepare('DELETE FROM sessions WHERE user_id=? OR preview_owner_id=?').run(id, id);
}
const login = (id: string) =>
  getDb().prepare("SELECT id,email,status,phone FROM users WHERE portal='AFFILIATE' AND affiliate_id=?").get(id);
const duplicate = (email: string, id: string) =>
  getDb()
    .prepare(
      `SELECT 1 FROM users WHERE lower(trim(email))=? AND NOT (portal='AFFILIATE' AND COALESCE(affiliate_id,'')=?)
 UNION ALL SELECT 1 FROM affiliates WHERE lower(trim(email))=? AND id<>?`,
    )
    .get(email, id, email, id);

salesRouter.get('/', team, (req, res) => {
  const db = getDb();
  const people = db
    .prepare(
      `SELECT a.id,a.full_name,a.email,a.phone,a.affiliate_code,p.staff_number,a.status,
 u.email AS login_email,u.phone AS login_phone,u.status AS login_status FROM affiliates a
 LEFT JOIN sales_profiles p ON p.affiliate_id=a.id
 LEFT JOIN users u ON u.portal='AFFILIATE' AND u.affiliate_id=a.id
 WHERE a.status<>'TERMINATED' AND (a.category='BD_STAFF' OR u.id IS NOT NULL)
 ORDER BY a.full_name`,
    )
    .all();
  const companies = db
    .prepare(
      `SELECT s.id,s.legal_name,s.registration_number,s.referred_by_affiliate_id AS owner,
 (SELECT count(*) FROM sme_employees e WHERE e.sme_id=s.id) AS employees,
 COUNT(a.id) AS funded,COALESCE(SUM(a.requested_amount_cents),0) AS gross,
 SUM(CASE WHEN a.status IN ('SETTLED_BY_PAYROLL_NETTING','SETTLED_BY_EMPLOYER_REMITTANCE') THEN 1 ELSE 0 END) AS settled
 FROM smes s LEFT JOIN salary_advances a ON a.sme_id=s.id AND a.status IN ('DISBURSED','EMPLOYER_OVERDUE','SETTLED_BY_PAYROLL_NETTING','SETTLED_BY_EMPLOYER_REMITTANCE')
 WHERE s.referred_by_affiliate_id IS NOT NULL GROUP BY s.id ORDER BY s.legal_name`,
    )
    .all();
  if (!isSubmoduleAllowed(req.auth!.access, 'settings:roles')) {
    for (const person of people) {
      delete person.login_email;
      delete person.login_phone;
      delete person.login_status;
    }
  }
  res.json({ people, companies });
});

salesRouter.get('/payments', requireSubmodule('payments:commissions'), (_req, res) => {
  const db = getDb();
  const people = db
    .prepare(
      `SELECT a.id,a.full_name,a.email,a.commission_rate_bps,a.status,COALESCE(p.follow_default,0) AS follows
 FROM affiliates a LEFT JOIN sales_profiles p ON p.affiliate_id=a.id ORDER BY a.full_name`,
    )
    .all();
  const items = db
    .prepare(
      `SELECT c.*,s.legal_name,
 (SELECT pi.provider_ref FROM payment_instructions pi WHERE pi.source_type='AFFILIATE_COMMISSION' AND pi.source_id=c.id AND pi.status='SUCCESS' ORDER BY pi.created_at DESC LIMIT 1) AS payment_ref,
 (SELECT j.posting_date FROM journals j WHERE j.source_module='AFFILIATE_PAYOUT' AND j.source_event_id=c.id AND j.status='POSTED' LIMIT 1) AS paid_on,
 (SELECT j.journal_no FROM journals j WHERE j.source_module='AFFILIATE_PAYOUT' AND j.source_event_id=c.id AND j.status='POSTED' LIMIT 1) AS journal
 FROM commission_accruals c LEFT JOIN smes s ON s.id=c.sme_id ORDER BY c.disbursement_date DESC,c.id`,
    )
    .all();
  res.json({ people, items, defaultBps: defaultRate(), today: todayNairobiISO() });
});

salesRouter.post('/', team, accounts, requireCapability('canAdd'), (req, res) => {
  const db = getDb(),
    b = req.body;
  const name = text(b.name),
    email = text(b.email).toLowerCase(),
    phone = validateKenyanPhone(text(b.phone)),
    staff = text(b.staff);
  if (
    !name ||
    !validEmail(email) ||
    !phone ||
    staff.length > 60 ||
    !!passwordPolicyError(b.password, email)
  )
    return void res
      .status(400)
      .json({ error: 'Check the name, email, Kenyan phone, staff number and password (12–128 characters, at least five different).' });
  if (
    duplicate(email, 'new') ||
    (staff && db.prepare('SELECT 1 FROM sales_profiles WHERE staff_number=?').get(staff))
  )
    return void res.status(409).json({ error: 'Email or staff number is already in use.' });
  const rate = defaultRate();
  if (!Number.isInteger(rate) || rate < 25 || rate > 100)
    return void res.status(409).json({ error: 'Correct the commission default in Settings.' });
  const id = newId('aff'),
    uid = newId('usr'),
    now = nowNairobiISO(),
    hash = hashPassword(b.password);
  runInTx(db, () => {
    db.prepare(
      `INSERT INTO affiliates(id,affiliate_code,full_name,category,phone,email,commission_rate_bps,payout_channel,payout_account,agreement_start,created_at)
  VALUES(?,?,?,'BD_STAFF',?,?,?,'MPESA',?,?,?)`,
    ).run(id, 'BD-' + id.slice(-10).toUpperCase(), name, phone, email, rate, phone, todayNairobiISO(), now);
    db.prepare('INSERT INTO sales_profiles VALUES(?,?,1)').run(id, staff || null);
    db.prepare(
      `INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,role_id,affiliate_id,created_at)
   VALUES(?,?,?,?,?,'AFFILIATE','AFFILIATE_PARTNER',?,?,?)`,
    ).run(uid, email, phone, name, hash, resolveRoleIdForCode(db, 'AFFILIATE_PARTNER'), id, now);
    audit(req.auth!, id, 'SALES_PERSON_CREATED', { userId: uid, rate });
  });
  res.status(201).json({ id });
});

salesRouter.patch('/:id', team, requireCapability('canEdit'), (req, res) => {
  const db = getDb(),
    id = String(req.params.id),
    b = req.body,
    actor = req.auth!;
  const a = db.prepare("SELECT * FROM affiliates WHERE id=? AND status<>'TERMINATED'").get(id);
  if (!a || (a.category !== 'BD_STAFF' && !login(id)))
    return void res.status(404).json({ error: 'Salesperson not found.' });
  const name = text(b.name),
    email = text(b.email).toLowerCase(),
    phone = validateKenyanPhone(text(b.phone)),
    staff = text(b.staff);
  if (!name || !validEmail(email) || !phone || staff.length > 60)
    return void res.status(400).json({ error: 'Check the name, email, Kenyan phone and staff number.' });
  if (
    duplicate(email, id) ||
    (staff && db.prepare('SELECT 1 FROM sales_profiles WHERE staff_number=? AND affiliate_id<>?').get(staff, id))
  )
    return void res.status(409).json({ error: 'Email or staff number is already in use.' });
  runInTx(db, () => {
    db.prepare('UPDATE affiliates SET full_name=?,email=?,phone=? WHERE id=?').run(name, email, phone, id);
    db.prepare(
      'INSERT INTO sales_profiles(affiliate_id,staff_number) VALUES(?,?) ON CONFLICT(affiliate_id) DO UPDATE SET staff_number=excluded.staff_number',
    ).run(id, staff || null);
    db.prepare("UPDATE users SET full_name=? WHERE portal='AFFILIATE' AND affiliate_id=?").run(name, id);
    audit(actor, id, 'SALES_PERSON_EDITED', { name, email, phone, staffChanged: true });
  });
  res.json({ id });
});

salesRouter.patch('/:id/login', team, accounts, (req, res) => {
  const id = String(req.params.id),
    db = getDb(),
    b = req.body,
    actor = req.auth!,
    u = login(id);
  if (!hasCapability(actor.access, u ? 'canEdit' : 'canAdd'))
    return void res.status(403).json({ error: 'Login management permission required.' });
  const a = db.prepare("SELECT * FROM affiliates WHERE id=? AND status='ACTIVE'").get(id);
  if (!a || (!u && a.category !== 'BD_STAFF') || u?.status === 'LOCKED')
    return void res.status(409).json({ error: 'Resolve the account restriction in Settings.' });
  const email = text(b.email ?? u?.email).toLowerCase(),
    phone = validateKenyanPhone(text(b.phone ?? u?.phone)),
    password = b.password;
  const status = b.status ?? u?.status ?? 'ACTIVE';
  if (
    !['ACTIVE', 'SUSPENDED'].includes(status) ||
    !validEmail(email) ||
    !phone ||
    (!u && !password) ||
    (password !== undefined && !!passwordPolicyError(password, email))
  )
    return void res
      .status(400)
      .json({ error: 'Check the login email, mobile and password (12+ characters, at least five different).' });
  if (duplicate(email, id)) return void res.status(409).json({ error: 'Login email is already in use.' });
  const uid = String(u?.id || newId('usr')),
    hash = password ? hashPassword(password) : null;
  runInTx(db, () => {
    if (u) {
      db.prepare('UPDATE users SET email=?,phone=?,password_hash=COALESCE(?,password_hash),status=? WHERE id=?').run(
        email,
        phone,
        hash,
        status,
        uid,
      );
      revoke(uid);
    } else {
      db.prepare(
        `INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,role_id,affiliate_id,status,created_at)
   VALUES(?,?,?,?,?,'AFFILIATE','AFFILIATE_PARTNER',?,?,?,?)`,
      ).run(
        uid,
        email,
        phone,
        a.full_name,
        hash,
        resolveRoleIdForCode(db, 'AFFILIATE_PARTNER'),
        id,
        status,
        nowNairobiISO(),
      );
    }
    audit(actor, id, 'SALES_LOGIN_UPDATED', { userId: uid, email, phone, status, passwordChanged: !!hash });
  });
  res.json({ id });
});

salesRouter.delete('/:id', team, accounts, requireCapability('canDelete'), (req, res) => {
  const db = getDb(),
    id = String(req.params.id);
  if (
    !db
      .prepare(
        "SELECT 1 FROM affiliates WHERE id=? AND status<>'TERMINATED' AND (category='BD_STAFF' OR EXISTS(SELECT 1 FROM users WHERE portal='AFFILIATE' AND affiliate_id=affiliates.id))",
      )
      .get(id)
  )
    return void res.status(404).json({ error: 'Salesperson not found.' });
  const users = db.prepare("SELECT id FROM users WHERE portal='AFFILIATE' AND affiliate_id=?").all(id);
  runInTx(db, () => {
    db.prepare("UPDATE affiliates SET status='TERMINATED' WHERE id=?").run(id);
    for (const u of users) {
      db.prepare("UPDATE users SET status='SUSPENDED' WHERE id=?").run(u.id);
      revoke(String(u.id));
    }
    audit(req.auth!, id, 'SALES_PERSON_ARCHIVED', { userIds: users.map((u) => u.id) });
  });
  res.json({ id });
});

salesRouter.post(
  '/:id/default',
  requireSubmodule('payments:commissions'),
  requireCapability('canEdit'),
  (req, res) => {
    const db = getDb(),
      id = String(req.params.id),
      rate = defaultRate();
    if (
      !Number.isInteger(rate) ||
      rate < 25 ||
      rate > 100 ||
      !db.prepare("SELECT 1 FROM affiliates WHERE id=? AND status='ACTIVE'").get(id)
    )
      return void res.status(409).json({ error: 'Check the default and salesperson status.' });
    runInTx(db, () => {
      db.prepare('UPDATE affiliates SET commission_rate_bps=? WHERE id=?').run(rate, id);
      db.prepare(
        "DELETE FROM rate_overrides WHERE entity_type='AFFILIATE' AND entity_id=? AND rule_key='AFF_YEAR1_RATE_PCT'",
      ).run(id);
      db.prepare(
        'INSERT INTO sales_profiles(affiliate_id,follow_default) VALUES(?,1) ON CONFLICT(affiliate_id) DO UPDATE SET follow_default=1',
      ).run(id);
      audit(req.auth!, id, 'SALES_RATE_DEFAULT_RESTORED', { rate });
    });
    res.json({ id });
  },
);
