import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { withProvenanceActor } from '../db/provenance.js';
import { approvalControl, approvalSignatures, canSignApproval, clearApprovalSignatures, gateDecision } from '../domain/approvalControls.js';
import { limited, portalHost, sendAccountMail, validMailbox, type LoginUser } from '../domain/loginMfa.js';
import { nowNairobiISO, todayNairobiISO, validateKenyanPhone } from '../domain/money.js';
import { sendPasswordSetupLink } from '../domain/passwordSetup.js';
import { hashPassword } from '../domain/passwords.js';
import { capabilityIn, resolveRoleIdForCode } from '../domain/rbac.js';
import { requireAuth, requireCapability, requirePortal, requireSubmodule, type AuthContext } from '../middleware/auth.js';

/** Version of the documents shown on the Register screen. Change it whenever their text changes. */
export const REGISTRATION_POLICY_VERSION = '2026-12-21';
const ENQUIRY_TYPES = ['INFRASTRUCTURE', 'OVERDRAFT', 'SALARY_ADVANCE', 'WORKING_CAPITAL', 'OTHER'];
const SOURCES = ['WEBSITE', 'PHONE', 'EMAIL', 'WALK_IN', 'REFERRAL', 'OTHER'];
const KEY = 'PORTAL_REGISTRATION';
type Row = Record<string, any>;

class Invalid extends Error {
  constructor(message: string, public status = 400, public extra: Row = {}) { super(message); }
}

function text(value: unknown, label: string, max: number, required = true): string {
  if (value === undefined || value === null || value === '') {
    if (required) throw new Invalid(`Enter the ${label}.`);
    return '';
  }
  if (typeof value !== 'string' || value.trim().length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) throw new Invalid(`Check the ${label}.`);
  if (required && !value.trim()) throw new Invalid(`Enter the ${label}.`);
  return value.trim();
}
function phoneOf(value: unknown, required = true): string {
  if (!required && !value) return '';
  const phone = typeof value === 'string' ? validateKenyanPhone(value.trim()) : null;
  if (!phone) throw new Invalid('Enter a valid Kenyan mobile number, e.g. 0712345678.');
  return phone;
}
function emailOf(value: unknown, required = true): string {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!email && !required) return '';
  if (!validMailbox(email) || email.includes('..')) throw new Invalid('Enter a valid email address.');
  return email;
}

/** Everything needed to create the company, so nothing is typed again on approval. */
function companyDetails(b: Row) {
  const portal = b.portal === 'SME' || b.portal === 'CLIENT' ? b.portal : null;
  if (!portal) throw new Invalid('Choose the SME or Payroll portal.');
  const companyName = text(b.companyName, 'registered company name', 160);
  const registrationNumber = text(b.registrationNumber, 'registration number', 40).toUpperCase();
  const kraPin = text(b.kraPin, 'company KRA PIN', 11).toUpperCase();
  if (!/^[AP]\d{9}[A-Z]$/.test(kraPin)) throw new Invalid('Enter a valid KRA PIN, e.g. P051234567A.');
  const payday = portal === 'SME' ? Number(b.payday || 28) : 28;
  if (!Number.isInteger(payday) || payday < 1 || payday > 31) throw new Invalid('Enter a payday from 1 to 31.');
  const employees = b.employees === undefined || b.employees === null || b.employees === '' ? null : Number(b.employees);
  if (employees !== null && (!Number.isInteger(employees) || employees < 0 || employees > 1000000)) throw new Invalid('Enter the number of employees.');
  return {
    portal, companyName, registrationNumber, kraPin,
    sector: text(b.sector, 'type of business', 80), county: text(b.county, 'county', 60), address: text(b.address, 'physical address', 200),
    contactName: text(b.contactName, 'contact person', 120), email: emailOf(b.email), phone: phoneOf(b.phone), payday, employees,
  };
}
type Details = ReturnType<typeof companyDetails>;
const DETAIL_COLUMNS = 'portal=?,company_name=?,registration_number=?,kra_pin=?,sector=?,county=?,address=?,contact_name=?,email=?,phone=?,payday=?,employees=?';
const detailValues = (d: Details) => [d.portal, d.companyName, d.registrationNumber, d.kraPin, d.sector, d.county, d.address,
  d.contactName, d.email, d.phone, d.payday, d.employees];

function audit(db: DatabaseSync, id: string, actor: string, role: string, portal: string, action: string, reason: string, after: Row = {}, sme: string | null = null) {
  db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,after_json,reason,created_at)
    VALUES(?,?,?,?,?,?,?,'ENQUIRY',?,?,?,?)`).run(newId('aud'), id, actor, role, portal, sme, action, id, JSON.stringify(after), reason, nowNairobiISO());
}

/** The Register form on the SME and Payroll sites. It only records a request: no login or company exists until MKASH approves it. */
export const registerCompany = (clientIp: (req: Request) => string): RequestHandler => (req, res) => {
  const b = req.body || {};
  const host = portalHost(req) || (process.env.NODE_ENV !== 'production' ? String(b.portal || '') : '');
  if (host !== 'SME' && host !== 'CLIENT') return void res.status(404).json({ error: 'Registration is not available here.' });
  const db = getDb();
  if (limited(db, 'register:' + clientIp(req), 20, 3600000))
    return void res.status(429).json({ error: 'Too many registrations from this connection. Try again in an hour or call 0722 592 592.' });
  if (b.terms !== true || b.privacy !== true || b.dataPolicy !== true)
    return void res.status(400).json({ error: 'Accept the Terms and Conditions, Privacy Policy and Data Policy to continue.' });
  if (b.version !== REGISTRATION_POLICY_VERSION)
    return void res.status(400).json({ error: 'The policies were updated. Refresh the page and accept them again.' });
  let d: Details;
  try { d = companyDetails({ ...b, portal: host }); }
  catch (e) {
    if (e instanceof Invalid) return void res.status(e.status).json({ error: e.message });
    throw e;
  }
  // The same answer is given whether or not this company or email is already known.
  const open = db.prepare(`SELECT 1 FROM enquiries WHERE kind='REGISTRATION' AND status='PENDING' AND portal=? AND registration_number=? AND email=?`)
    .get(d.portal, d.registrationNumber, d.email);
  if (!open) {
    const id = newId('enq'), now = nowNairobiISO(), actor = 'APPLICANT:' + id;
    withProvenanceActor(actor, () => runInTx(db, () => {
      db.prepare(`INSERT INTO enquiries(id,kind,status,source,enquiry_type,contact_name,consent_json,created_at,updated_at)
        VALUES(?,'REGISTRATION','PENDING',?,?,?,?,?,?)`)
        .run(id, d.portal === 'SME' ? 'PAYROLL_PORTAL' : 'SME_PORTAL', d.portal === 'SME' ? 'SALARY_ADVANCE' : 'WORKING_CAPITAL', d.contactName,
          JSON.stringify({ terms: true, privacy: true, dataPolicy: true, version: REGISTRATION_POLICY_VERSION, acceptedAt: now }), now, now);
      db.prepare(`UPDATE enquiries SET ${DETAIL_COLUMNS} WHERE id=?`).run(...detailValues(d), id);
      audit(db, id, actor, 'APPLICANT', d.portal, 'PORTAL_REGISTRATION_RECEIVED', 'Company registered on the portal and accepted the policies',
        { portal: d.portal, company: d.companyName, policies: REGISTRATION_POLICY_VERSION });
    }));
  }
  res.status(201).json({ received: true });
};

export const enquiriesRouter = Router();
enquiriesRouter.use(requireAuth, requirePortal('ADMIN'));

const handle = (fn: (db: DatabaseSync, a: AuthContext, req: Request, res: Response) => unknown): RequestHandler => async (req, res, next) => {
  try {
    if (req.auth!.isPreview && req.method !== 'GET') throw new Invalid('Return to your own workspace to make changes.', 403);
    await fn(getDb(), req.auth!, req, res);
  } catch (e) {
    if (e instanceof Invalid) return void res.status(e.status).json({ error: e.message, ...e.extra });
    next(e);
  }
};
function find(db: DatabaseSync, id: unknown): Row {
  const row = db.prepare('SELECT * FROM enquiries WHERE id=?').get(String(id)) as Row | undefined;
  if (!row) throw new Invalid('This enquiry no longer exists.', 404);
  return row;
}
const companyFor = (db: DatabaseSync, registration: unknown) => registration
  ? db.prepare('SELECT id, legal_name FROM smes WHERE lower(trim(registration_number))=lower(?)').get(String(registration)) as Row | undefined : undefined;
const loginFor = (db: DatabaseSync, email: unknown) => email
  ? db.prepare('SELECT id, portal FROM users WHERE lower(email)=?').get(String(email)) as Row | undefined : undefined;

enquiriesRouter.get('/', requireSubmodule('crm:enquiries'), handle((db, a, _req, res) => {
  const rows = (db.prepare(`SELECT e.*, s.legal_name AS linked_company, u.full_name AS decided_by_name, p.full_name AS prepared_by_name,
      (SELECT max(used_at) FROM password_setup_links WHERE user_id=e.user_id) AS password_set_at
    FROM enquiries e LEFT JOIN smes s ON s.id=e.sme_id LEFT JOIN users u ON u.id=e.decided_by LEFT JOIN users p ON p.id=e.prepared_by
    ORDER BY e.created_at DESC, e.rowid DESC`).all() as Row[]).map(({ consent_json, import_key: _key, ...e }) => {
    const pending = e.kind === 'REGISTRATION' && e.status === 'PENDING';
    return {
      ...e, consent: consent_json ? JSON.parse(consent_json) : null,
      signed: pending ? approvalSignatures(db, KEY, e.id).length : 0,
      can_decide: pending && capabilityIn(a.access, 'canApprove', 'crm:enquiries') && canSignApproval(db, KEY, e.id, a.userId, e.prepared_by, a.fullName),
      existing_company: pending ? companyFor(db, e.registration_number)?.legal_name ?? null : null,
      email_in_use: pending ? Boolean(loginFor(db, e.email)) : false,
    };
  });
  res.json({ enquiries: rows, approvers: approvalControl(db, KEY).approvers });
}));

type NewEnquiry = { type: string; source: string; name: string; company: string; email: string; phone: string; message: string; at: string; key?: string };
function insertEnquiry(db: DatabaseSync, e: NewEnquiry) {
  const id = newId('enq');
  const done = db.prepare(`INSERT OR IGNORE INTO enquiries(id,kind,status,source,enquiry_type,contact_name,company_name,email,phone,message,import_key,created_at,updated_at)
    VALUES(?,'ENQUIRY','NEW',?,?,?,?,?,?,?,?,?,?)`)
    .run(id, e.source, e.type, e.name, e.company || null, e.email || null, e.phone || null, e.message, e.key ?? null, e.at, nowNairobiISO());
  return done.changes ? id : null;
}

enquiriesRouter.post('/', requireSubmodule('crm:enquiries'), requireCapability('canAdd'), handle((db, a, req, res) => {
  const b = req.body || {};
  if (!ENQUIRY_TYPES.includes(b.type)) throw new Invalid('Choose what the enquiry is about.');
  if (!SOURCES.includes(b.source)) throw new Invalid('Choose where the enquiry came from.');
  const e: NewEnquiry = { type: b.type, source: b.source, name: text(b.contactName, 'name', 120), company: text(b.companyName, 'company', 160, false),
    email: emailOf(b.email, false), phone: phoneOf(b.phone, false), message: text(b.message, 'message', 4000, false), at: nowNairobiISO() };
  if (!e.email && !e.phone) throw new Invalid('Enter an email address or phone number.');
  const id = runInTx(db, () => {
    const added = insertEnquiry(db, e)!;
    audit(db, added, a.userId, a.role, 'ADMIN', 'ENQUIRY_ADDED', 'Enquiry recorded', { type: e.type, source: e.source });
    return added;
  });
  res.status(201).json({ id });
}));

function typeFrom(label: string) {
  const v = label.toUpperCase();
  if (v.includes('INFRA')) return 'INFRASTRUCTURE';
  if (v.includes('OVERDRAFT')) return 'OVERDRAFT';
  if (v.includes('SALARY')) return 'SALARY_ADVANCE';
  return v.includes('CAPITAL') ? 'WORKING_CAPITAL' : 'OTHER';
}

/** Brings in the website's exported list. A row already brought in is skipped, so the same file can be used again. */
enquiriesRouter.post('/import', requireSubmodule('crm:enquiries'), requireCapability('canAdd'), handle((db, a, req, res) => {
  const rows = req.body?.rows;
  if (!Array.isArray(rows) || !rows.length || rows.length > 2000) throw new Invalid('Choose a file with 1 to 2,000 enquiries.');
  const skipped: Array<{ row: number; reason: string }> = [];
  let added = 0, duplicates = 0;
  runInTx(db, () => {
    rows.forEach((r: Row, i: number) => {
      try {
        const when = new Date(String(r?.when || ''));
        if (!Number.isFinite(when.getTime()) || when.getTime() > Date.now() + 86400000) throw new Invalid('The date is missing or not readable.');
        const type = typeFrom(String(r.type || ''));
        const email = String(r.email || '').trim().toLowerCase(), phone = String(r.phone || '').trim();
        const e: NewEnquiry = { type, source: 'WEBSITE', name: text(r.name, 'name', 120), company: text(r.company, 'company', 160, false),
          email: validMailbox(email) ? email : '', phone: (phone && validateKenyanPhone(phone)) || phone.slice(0, 30), message: text(r.message, 'message', 4000, false),
          at: new Date(when.getTime() + 3 * 3600000).toISOString().slice(0, 19) + '+03:00' };
        if (!e.email && !e.phone) throw new Invalid('There is no email or phone number.');
        const key = createHash('sha256').update([e.at, e.email, e.phone, e.name.toLowerCase(), type].join('|')).digest('hex');
        if (insertEnquiry(db, { ...e, key })) added++; else duplicates++;
      } catch (err) {
        if (!(err instanceof Invalid)) throw err;
        skipped.push({ row: i + 1, reason: err.message });
      }
    });
    if (added) audit(db, 'import', a.userId, a.role, 'ADMIN', 'ENQUIRIES_IMPORTED', 'Website enquiries imported', { added, duplicates, skipped: skipped.length });
  });
  res.json({ added, duplicates, skipped });
}));

enquiriesRouter.patch('/:id', requireSubmodule('crm:enquiries'), requireCapability('canEdit'), handle((db, a, req, res) => {
  const row = find(db, req.params.id), b = req.body || {};
  const notes = b.notes === undefined ? row.notes : text(b.notes, 'notes', 4000, false);
  const status = b.status ?? row.status;
  if (status !== row.status && (row.kind !== 'ENQUIRY' || !['NEW', 'CONTACTED', 'CLOSED'].includes(status)))
    throw new Invalid('A registration is decided with Approve or Decline.', 409);
  runInTx(db, () => {
    db.prepare('UPDATE enquiries SET status=?,notes=?,updated_at=? WHERE id=?').run(status, notes || null, nowNairobiISO(), row.id);
    audit(db, row.id, a.userId, a.role, 'ADMIN', 'ENQUIRY_UPDATED', 'Enquiry updated', { from: row.status, to: status });
  });
  res.json({ ok: true });
}));

/** Turns an enquiry into a registration, or corrects one before it is approved. The same record is kept, so nothing is entered twice. */
enquiriesRouter.post('/:id/registration', requireSubmodule('crm:enquiries'), requireCapability('canAdd'), handle((db, a, req, res) => {
  const d = companyDetails(req.body || {});
  runInTx(db, () => {
    const row = find(db, req.params.id);
    if (row.status === 'APPROVED') throw new Invalid('This company is already registered.', 409);
    clearApprovalSignatures(db, KEY, row.id);
    // Whoever last changed the details counts as the person who started it.
    db.prepare(`UPDATE enquiries SET kind='REGISTRATION',status='PENDING',prepared_by=?,decision_note=NULL,decided_by=NULL,decided_at=NULL,updated_at=?,${DETAIL_COLUMNS} WHERE id=?`)
      .run(a.userId, nowNairobiISO(), ...detailValues(d), row.id);
    const upgraded = row.kind === 'ENQUIRY';
    audit(db, row.id, a.userId, a.role, 'ADMIN', upgraded ? 'ENQUIRY_UPGRADED' : 'REGISTRATION_CORRECTED',
      upgraded ? 'Enquiry upgraded to a registration' : 'Registration details updated before approval',
      { portal: d.portal, company: d.companyName, registration: d.registrationNumber });
  });
  res.json({ ok: true });
}));

function nextPayday(day: number) {
  const today = todayNairobiISO();
  let [y, m] = today.split('-').map(Number);
  for (;;) {
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const date = `${y}-${String(m).padStart(2, '0')}-${String(Math.min(day, last)).padStart(2, '0')}`;
    if (date >= today) return date;
    if (++m > 12) { m = 1; y++; }
  }
}

function createCompany(db: DatabaseSync, row: Row, a: AuthContext, now: string) {
  const id = newId('sme'), payroll = row.portal === 'SME';
  db.prepare(`INSERT INTO smes(id,legal_name,trading_name,registration_number,kra_pin,sector,is_isp_telecom,county,address,
      primary_contact_name,primary_contact_phone,primary_contact_email,payroll_day_of_month,next_payroll_date,
      salary_advance_enabled,payroll_financing_enabled,working_capital_enabled,kyb_status,risk_grade,relationship_manager,created_by,status,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'PENDING','B',?,?,'ACTIVE',?)`)
    .run(id, row.company_name, row.company_name, row.registration_number, row.kra_pin, row.sector, /\bisp\b|telecom|internet/i.test(row.sector) ? 1 : 0,
      row.county, row.address, row.contact_name, row.phone, row.email, row.payday, nextPayday(Number(row.payday)),
      Number(payroll), Number(payroll), Number(!payroll), a.fullName, a.userId, now);
  db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,after_json,reason,created_at)
    VALUES(?,?,?,?,'ADMIN',?,'SME_REGISTERED','SME',?,?,'Registered from an approved portal registration',?)`)
    .run(newId('aud'), row.id, a.userId, a.role, id, id, JSON.stringify({ legalName: row.company_name, enquiry: row.id }), now);
  return id;
}

type Decided = { row: Row; respond?: { status: number; body: Row }; userId?: string; smeId?: string };
enquiriesRouter.post('/:id/decision', requireSubmodule('crm:enquiries'), requireCapability('canApprove'), handle(async (db, a, req, res) => {
  const { decision, linkCompany, reason } = req.body || {};
  if (decision !== 'APPROVE' && decision !== 'DECLINE') throw new Invalid('Choose Approve or Decline.');
  const note = text(reason, 'reason', 1000, decision === 'DECLINE');
  const result = runInTx(db, (): Decided => {
    const row = find(db, req.params.id);
    if (row.kind !== 'REGISTRATION' || row.status !== 'PENDING') throw new Invalid('This registration is no longer waiting for a decision.', 409);
    const existing = companyFor(db, row.registration_number);
    if (decision === 'APPROVE') {
      if (loginFor(db, row.email)) throw new Invalid('This email already has a portal login. Edit the registration and use a different email.', 409);
      if (existing && linkCompany !== true)
        throw new Invalid(`${existing.legal_name} is already registered with this number. Confirm that this contact works there before giving them access.`, 409, { existingCompany: existing.legal_name });
    }
    const proposal = [row.portal, row.company_name, row.registration_number, row.kra_pin, row.sector, row.county, row.address, row.contact_name,
      row.email, row.phone, row.payday, existing?.id ?? null];
    const gate = gateDecision(db, KEY, row.id, a, row.prepared_by, decision === 'APPROVE' ? 'APPROVE' : 'REJECT', proposal);
    if ('respond' in gate) return { row, respond: gate.respond };
    gate.proceed();
    const now = nowNairobiISO();
    if (decision === 'DECLINE') {
      db.prepare("UPDATE enquiries SET status='DECLINED',decision_note=?,decided_by=?,decided_at=?,updated_at=? WHERE id=?").run(note, a.userId, now, now, row.id);
      audit(db, row.id, a.userId, a.role, 'ADMIN', 'PORTAL_REGISTRATION_DECLINED', note, { company: row.company_name });
      return { row };
    }
    const payroll = row.portal === 'SME', role = payroll ? 'PRIMARY_OWNER' : 'CLIENT_ADMIN';
    const smeId = existing ? String(existing.id) : createCompany(db, row, a, now);
    if (existing) db.prepare(payroll ? 'UPDATE smes SET salary_advance_enabled=1,payroll_financing_enabled=1 WHERE id=?'
      : 'UPDATE smes SET working_capital_enabled=1 WHERE id=?').run(smeId);
    const userId = newId('usr');
    // The random password is never shown: the owner chooses their own from the emailed link.
    db.prepare(`INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,role_id,sme_id,mfa_enabled,status,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,1,'ACTIVE',?)`)
      .run(userId, row.email, row.phone, row.contact_name, hashPassword(randomBytes(32).toString('hex')), row.portal, role, resolveRoleIdForCode(db, role), smeId, now);
    db.prepare("UPDATE enquiries SET status='APPROVED',decision_note=?,decided_by=?,decided_at=?,updated_at=?,sme_id=?,user_id=? WHERE id=?")
      .run(note || null, a.userId, now, now, smeId, userId, row.id);
    audit(db, row.id, a.userId, a.role, 'ADMIN', 'PORTAL_REGISTRATION_APPROVED', note || 'Registration approved',
      { portal: row.portal, userId, linkedExisting: Boolean(existing), signers: gate.signers }, smeId);
    return { row, userId, smeId };
  });
  if (result.respond) return void res.status(result.respond.status).json(result.respond.body);
  let emailSent = true;
  try {
    if (result.userId) await sendPasswordSetupLink(db, result.userId, { id: a.userId, role: a.role });
    // Only someone who registered on a portal is told: a staff-prepared registration was never sent by the contact.
    else if (result.row.consent_json) await sendAccountMail({ email: result.row.email } as LoginUser, 'Your MKASH registration', [
      `Hello ${result.row.contact_name},`,
      `Thank you for registering ${result.row.company_name}. We are not able to approve the registration at this time.`,
      'To find out more or to register again, call MKASH on 0722 592 592.'].join('\n\n'));
    else emailSent = false;
  } catch { emailSent = false; }
  res.json({ status: decision === 'APPROVE' ? 'APPROVED' : 'DECLINED', emailSent, smeId: result.smeId ?? null });
}));

enquiriesRouter.post('/:id/resend', requireSubmodule('crm:enquiries'), requireCapability('canApprove'), handle(async (db, a, req, res) => {
  const row = find(db, req.params.id);
  if (row.status !== 'APPROVED' || !row.user_id) throw new Invalid('Approve the registration first.', 409);
  if (db.prepare('SELECT 1 FROM password_setup_links WHERE user_id=? AND used_at IS NOT NULL').get(row.user_id))
    throw new Invalid('This person has already set their password. They can use Forgot password.', 409);
  if (limited(db, 'setup-send:' + row.user_id, 3, 900000)) throw new Invalid('Three links were already sent in 15 minutes. Try again later.', 429);
  try { await sendPasswordSetupLink(db, row.user_id, { id: a.userId, role: a.role }); }
  catch { throw new Invalid('The email could not be sent. Try again in a few minutes.', 503); }
  res.json({ sent: true });
}));

enquiriesRouter.delete('/:id', requireSubmodule('crm:enquiries'), requireCapability('canDelete'), handle((db, a, req, res) => {
  runInTx(db, () => {
    const row = find(db, req.params.id);
    if (row.status === 'APPROVED') throw new Invalid('An approved registration is part of the company record and cannot be deleted.', 409);
    clearApprovalSignatures(db, KEY, row.id);
    audit(db, row.id, a.userId, a.role, 'ADMIN', 'ENQUIRY_DELETED', 'Enquiry deleted', { kind: row.kind, status: row.status, name: row.contact_name, company: row.company_name });
    db.prepare('DELETE FROM enquiries WHERE id=?').run(row.id);
  });
  res.json({ deleted: true });
}));
