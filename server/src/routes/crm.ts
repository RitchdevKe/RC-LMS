import { MAX_UPLOAD_BYTES, MAX_UPLOAD_MB } from '../domain/uploadLimit.js';
import { compressUpload } from '../domain/compressUpload.js';
import { COMPANY_FEE_PREFIX, companyFeeError } from '../domain/advanceFee.js';
import {payrollEmployees,forPayroll} from '../domain/payrollDestinations.js';
import { productError } from '../domain/borrowerProducts.js';
import { clientOwner, ownsClientRecord } from '../domain/clientOwner.js';
import { safeUploadName } from '../domain/uploadNames.js';
import { ADVANCE_REMAINING_CENTS_SQL } from '../domain/payrollEngine.js';
import { createHash } from 'node:crypto';
import { newFirstPassword, requireFirstSignIn, sendSmeWelcome } from '../domain/smeWelcome.js';
import { validMailbox, emailEnabled } from '../domain/loginMfa.js';
import { validCrbFindings } from '../domain/crbEvidence.js';
import { BRANCH_SELECT, TEAM_SELECT } from '../domain/employerOrganisation.js';
import { approveRegistration } from '../domain/emailLinks.js';
import { approvalAccess } from '../middleware/approvalAccess.js';
import path from 'node:path';
import { Router } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { hashPassword } from '../db/seed.js';
import { PASSWORD_RULE, passwordPolicyError } from '../domain/passwords.js';
import { capabilityIn, hasCapability, isSubmoduleAllowed, resolveRoleIdForCode } from '../domain/rbac.js';
import { requireAuth, requireCapability, requirePortal, requireSubmodule } from '../middleware/auth.js';
import { addCalendarDaysISO, kesToCents, nowNairobiISO, todayNairobiISO, validateKenyanPhone } from '../domain/money.js';

export const crmRouter = Router();
crmRouter.use(requireAuth);

// National IDs are masked on the server for registration and KYC reads. The full value is
// returned only by the audited reveal endpoint below.
export function maskNationalId(value: unknown): unknown {
  if (typeof value !== 'string' || !value.trim()) return value;
  const v = value.trim();
  return '****' + v.slice(-Math.min(4, Math.max(1, v.length - 2)));
}
export function isMaskedNationalId(value: string): boolean {
  return value.includes('*');
}
function maskNationalIds(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(maskNationalIds);
  // Audit before/after payloads are JSON text and may carry the ID too.
  if (typeof body === 'string' && /national_?id/i.test(body) && /^[\[{]/.test(body.trim())) {
    try { return JSON.stringify(maskNationalIds(JSON.parse(body))); } catch { return body; }
  }
  if (!body || typeof body !== 'object') return body;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body as Record<string, unknown>))
    out[k] = k === 'national_id' || k === 'nationalId' ? maskNationalId(v)
      // IPRS check references embed the ID number itself.
      : k === 'reference_no' && typeof v === 'string' && /^IPRS-/i.test(v) ? 'IPRS-' + maskNationalId(v.slice(5))
      : maskNationalIds(v);
  return out;
}
const MASKED_ID_READS = [/^\/customers$/, /^\/kyc$/, /^\/smes\/[^/]+\/360$/, /^\/individuals\/[^/]+\/360$/];
crmRouter.use((req, res, next) => {
  if (req.method === 'GET' && MASKED_ID_READS.some(r => r.test(req.path))) {
    const json = res.json.bind(res);
    res.json = (body: unknown) => json(maskNationalIds(body));
  }
  next();
});

crmRouter.get('/national-id/:kind/:id', requirePortal('ADMIN'),
  requireSubmodule('registration:individuals', 'registration:smes', 'registration:branches', 'registration:customer360', 'kyc:verification'),
  (req, res) => {
    const kind = String(req.params.kind);
    const employee = kind === 'employee';
    if (employee && !isSubmoduleAllowed(req.auth!.access, 'registration:customer360', 'registration:smes')) {
      return void res.status(403).json({ error: 'Customer 360 access required.' });
    }
    const table = employee ? 'sme_employees' : kind === 'individual' ? 'individual_customers' : kind === 'director' ? 'directors_signatories' : null;
    if (!table) return void res.status(400).json({ error: 'Unknown record type.' });
    if (req.auth!.isPreview) return void res.status(403).json({ error: 'Persona preview cannot reveal national IDs.' });
    const db = getDb();
    const row = db.prepare(`SELECT id, national_id, ${kind !== 'individual' ? 'sme_id' : 'NULL AS sme_id'} FROM ${table} WHERE id = ?`)
      .get(String(req.params.id)) as { id: string; national_id: string; sme_id: string | null } | undefined;
    if (!row || (employee && row.sme_id !== req.query.smeId)) return void res.status(404).json({ error: 'Record not found.' });
    db.prepare(`INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, reason, created_at)
      VALUES (?, ?, ?, ?, 'ADMIN', ?, 'NATIONAL_ID_REVEALED', ?, ?, 'Revealed full national ID', ?)`)
      .run(newId('aud'), row.id, req.auth!.userId, req.auth!.role, row.sme_id, kind.toUpperCase(), row.id, nowNairobiISO());
    res.set('Cache-Control', 'no-store').json({ nationalId: row.national_id });
  });

// One row per request, even after a failed payout or a provider retry.
crmRouter.get('/advance-transactions',requirePortal('ADMIN'),requireSubmodule('loans:salary-advance'),(req,res)=>{
  const db=getDb();
  const rows=db.prepare(`SELECT a.*,s.legal_name,CASE WHEN e.national_id IS NULL OR e.national_id='' THEN NULL ELSE '****'||substr(e.national_id,-4) END AS national_id,p.channel AS rail,p.id AS instruction,
    p.status AS payment_status,p.provider_ref AS instruction_ref,
    (SELECT t.mpesa_receipt_no FROM mpesa_b2c_transactions t WHERE t.instruction_id=p.id AND t.status='COMPLETED'
      ORDER BY t.completed_at DESC LIMIT 1) AS receipt,
    (SELECT j.id FROM journals j WHERE j.source_module='SALARY_ADVANCE' AND j.source_event_id=a.id LIMIT 1) AS journal_id
    FROM salary_advances a JOIN smes s ON s.id=a.sme_id
    LEFT JOIN sme_employees e ON e.id=a.employee_id AND e.sme_id=a.sme_id
    LEFT JOIN payment_instructions p ON p.id=(SELECT i.id FROM payment_instructions i
      WHERE i.source_type='SALARY_ADVANCE' AND i.source_id=a.id AND i.direction='OUTBOUND'
      ORDER BY (i.status='SUCCESS') DESC,i.created_at DESC,i.rowid DESC LIMIT 1)
    ORDER BY a.requested_at DESC,a.id`).all();
  res.set('Cache-Control','private, no-store').json({rows});
});

// Marketing Leads & Campaigns (Admin)
crmRouter.get(
  '/leads',
  requirePortal('ADMIN'),
  requireSubmodule('crm:leads', 'crm:campaigns', 'crm:opportunities', 'crm:timeline'),
  (_req, res) => {
  const db = getDb();
  const leads = db
    .prepare(
      `SELECT l.*,
         c.name AS campaign_name,
         a.full_name AS affiliate_name,
         a.affiliate_code AS affiliate_code
       FROM leads l
       LEFT JOIN campaigns c ON c.id = l.campaign_id
       LEFT JOIN affiliates a ON a.id = l.affiliate_id
       ORDER BY l.created_at DESC`
    )
    .all();
  const campaigns = db.prepare(`SELECT * FROM campaigns ORDER BY created_at DESC`).all();
  const opportunities = db
    .prepare(
      `SELECT o.*,
         COALESCE(
           (SELECT s.trading_name FROM smes s WHERE s.id = o.sme_id),
           (SELECT l.business_or_name FROM leads l WHERE l.id = o.lead_id),
           o.title
         ) AS entity_name
       FROM opportunities o
       ORDER BY o.created_at DESC`
    )
    .all();
  const activities = db
    .prepare(
      `SELECT act.*,
         CASE
           WHEN act.entity_type = 'SME' THEN (SELECT s.legal_name FROM smes s WHERE s.id = act.entity_id)
           WHEN act.entity_type = 'INDIVIDUAL' THEN (SELECT ic.full_name FROM individual_customers ic WHERE ic.id = act.entity_id)
           WHEN act.entity_type = 'LEAD' THEN (SELECT l.business_or_name FROM leads l WHERE l.id = act.entity_id)
           ELSE act.entity_id
         END AS entity_name
       FROM crm_activities act
       ORDER BY act.created_at DESC LIMIT 250`
    )
    .all();
  const smes = db
    .prepare(`SELECT id, legal_name, trading_name, sector, relationship_manager FROM smes ORDER BY legal_name ASC`)
    .all();
  const individuals = db
    .prepare(`SELECT id, full_name, business_activity, relationship_manager FROM individual_customers ORDER BY full_name ASC`)
    .all();
  const affiliates = db
    .prepare(`SELECT id, affiliate_code, full_name, category, status FROM affiliates WHERE status = 'ACTIVE' ORDER BY full_name ASC`)
    .all();

  res.json({ leads, campaigns, opportunities, activities, smes, individuals, affiliates });
});

// CRM input rules shared by leads, opportunities, campaigns and the timeline.
const PRODUCT_FAMILIES = new Set(['SALARY_ADVANCE', 'PAYROLL_FINANCING', 'WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE']);
const LEAD_TYPES = new Set(['INDIVIDUAL', 'SME', 'EMPLOYER', 'ISP_TELECOM', 'INFRASTRUCTURE']);
const LEAD_SOURCES = new Set(['DIRECT', 'WEBSITE', 'WHATSAPP', 'AFFILIATE', 'EVENT']);
const ACTIVITY_TARGETS = new Set(['SME', 'INDIVIDUAL', 'LEAD']);
const isOptionalText = (v: unknown, max: number) => v === undefined || v === null || (typeof v === 'string' && v.trim().length <= max);
const isRequiredText = (v: unknown, max: number) => typeof v === 'string' && !!v.trim() && v.trim().length <= max;
const isIsoDate = (v: unknown) =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + 'T00:00:00Z')) && new Date(v + 'T00:00:00Z').toISOString().startsWith(v);
const validEmailAddress = (v: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) && v.length <= 254;

crmRouter.post('/activities', requirePortal('ADMIN'), requireSubmodule('crm:timeline'), requireCapability('canAdd'), (req, res) => {
  const b = req.body as {
    entityType?: string;
    entityId?: string;
    activityType: 'CALL' | 'MEETING' | 'EMAIL' | 'WHATSAPP' | 'NOTE' | 'FOLLOW_UP';
    subject: string;
    summary: string;
    dueDate?: string;
  };
  if (!isRequiredText(b.subject, 200) || !isRequiredText(b.summary, 4000) || !isRequiredText(b.entityId, 80)) {
    res.status(400).json({ error: 'entityId, subject (up to 200 characters) and summary (up to 4,000) are required' });
    return;
  }
  const entityType = b.entityType || 'SME';
  if (!ACTIVITY_TARGETS.has(entityType)) {
    res.status(400).json({ error: 'entityType must be SME, INDIVIDUAL or LEAD' });
    return;
  }
  if (b.dueDate !== undefined && b.dueDate !== null && b.dueDate !== '' && !isIsoDate(b.dueDate)) {
    res.status(400).json({ error: 'dueDate must be a date (YYYY-MM-DD)' });
    return;
  }
  const entityId = String(b.entityId).trim();
  const allowedActivityTypes = new Set(['CALL', 'MEETING', 'EMAIL', 'WHATSAPP', 'NOTE', 'FOLLOW_UP']);
  const activityType = b.activityType || 'CALL';
  if (!allowedActivityTypes.has(activityType)) {
    res.status(400).json({ error: 'Invalid activityType' });
    return;
  }
  const db = getDb();
  const exists =
    entityType === 'SME'
      ? db.prepare(`SELECT id FROM smes WHERE id = ?`).get(entityId)
      : entityType === 'INDIVIDUAL'
        ? db.prepare(`SELECT id FROM individual_customers WHERE id = ?`).get(entityId)
        : entityType === 'LEAD'
          ? db.prepare(`SELECT id FROM leads WHERE id = ?`).get(entityId)
          : null;
  if (!exists) {
    res.status(404).json({ error: `${entityType} target entity not found` });
    return;
  }
  const id = newId('act');
  const now = nowNairobiISO();
  db.prepare(
    `INSERT INTO crm_activities (id, entity_type, entity_id, activity_type, subject, summary, owner_name, due_date, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?)`
  ).run(
    id,
    entityType,
    entityId,
    activityType,
    b.subject.trim(),
    b.summary.trim(),
    req.auth!.fullName,
    b.dueDate || null,
    now
  );
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', ?, 'ACTIVITY_CREATED', 'CRM_ACTIVITY', ?, ?, ?, ?)`
  ).run(
    newId('aud'),
    entityId,
    req.auth!.userId,
    req.auth!.role,
    entityType === 'SME' ? entityId : null,
    id,
    JSON.stringify({ entityType, entityId, activityType, subject: b.subject.trim() }),
    'Logged CRM relationship activity',
    now
  );
  res.status(201).json({ activity: db.prepare(`SELECT * FROM crm_activities WHERE id = ?`).get(id) });
});

crmRouter.patch('/activities/:id/status', requirePortal('ADMIN'), requireSubmodule('crm:timeline'), requireCapability('canEdit'), (req, res) => {
  const actId = String(req.params.id);
  const { status } = req.body as { status?: 'OPEN' | 'DONE' | 'CANCELLED' };
  const nextStatus = status || 'DONE';
  if (!['OPEN', 'DONE', 'CANCELLED'].includes(nextStatus)) {
    res.status(400).json({ error: 'Invalid status. Must be OPEN, DONE, or CANCELLED.' });
    return;
  }
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM crm_activities WHERE id = ?`).get(actId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Activity not found' });
    return;
  }
  db.prepare(`UPDATE crm_activities SET status = ? WHERE id = ?`).run(nextStatus, actId);
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', ?, 'ACTIVITY_STATUS_UPDATED', 'CRM_ACTIVITY', ?, ?, ?, ?, ?)`
  ).run(
    newId('aud'),
    existing.entity_id,
    req.auth!.userId,
    req.auth!.role,
    existing.entity_type === 'SME' ? existing.entity_id : null,
    actId,
    JSON.stringify({ status: existing.status }),
    JSON.stringify({ status: nextStatus }),
    `Marked CRM activity ${nextStatus}`,
    nowNairobiISO()
  );
  res.json({ activity: db.prepare(`SELECT * FROM crm_activities WHERE id = ?`).get(actId) });
});

crmRouter.post('/campaigns', requirePortal('ADMIN'), requireSubmodule('crm:campaigns'), requireCapability('canAdd'), (req, res) => {
  const b = req.body as {
    name: string;
    channel: string;
    utmSource?: string;
    budgetKes?: number;
  };
  if (!isRequiredText(b.name, 120) || !isRequiredText(b.channel, 60) || !isOptionalText(b.utmSource, 120)) {
    res.status(400).json({ error: 'name (up to 120 characters) and channel (up to 60) are required' });
    return;
  }
  const budgetKes = Number(b.budgetKes || 0);
  if (!Number.isFinite(budgetKes) || budgetKes < 0) {
    res.status(400).json({ error: 'budgetKes must be a non-negative number' });
    return;
  }
  const db = getDb();
  const id = newId('cmp');
  const now = nowNairobiISO();
  db.prepare(
    `INSERT INTO campaigns (id, name, channel, utm_source, budget_cents, leads_count, conversions_count, status, created_at)
     VALUES (?, ?, ?, ?, ?, 0, 0, 'ACTIVE', ?)`
  ).run(
    id,
    b.name.trim(),
    b.channel.trim(),
    b.utmSource?.trim() || b.channel.trim().toLowerCase(),
    kesToCents(budgetKes),
    now
  );
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', 'CAMPAIGN_CREATED', 'CAMPAIGN', ?, ?, 'Launched marketing campaign', ?)`
  ).run(newId('aud'), id, req.auth!.userId, req.auth!.role, id, JSON.stringify({ name: b.name.trim(), channel: b.channel.trim(), budgetKes }), now);
  res.status(201).json({ campaign: db.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(id) });
});

crmRouter.patch('/campaigns/:id/status', requirePortal('ADMIN'), requireSubmodule('crm:campaigns'), requireCapability('canEdit'), (req, res) => {
  const cmpId = String(req.params.id);
  const { status } = req.body as { status: string };
  if (!status || !['ACTIVE', 'PAUSED', 'COMPLETED'].includes(status)) {
    res.status(400).json({ error: 'Invalid status. Must be ACTIVE, PAUSED, or COMPLETED.' });
    return;
  }
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(cmpId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Campaign not found' });
    return;
  }
  db.prepare(`UPDATE campaigns SET status = ? WHERE id = ?`).run(status, cmpId);
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', 'CAMPAIGN_STATUS_UPDATED', 'CAMPAIGN', ?, ?, ?, 'Updated campaign status', ?)`
  ).run(newId('aud'), cmpId, req.auth!.userId, req.auth!.role, cmpId, JSON.stringify({ status: existing.status }), JSON.stringify({ status }), nowNairobiISO());
  res.json({ campaign: db.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(cmpId) });
});

crmRouter.post('/opportunities', requirePortal('ADMIN'), requireSubmodule('crm:opportunities'), requireCapability('canAdd'), (req, res) => {
  const b = req.body as {
    smeId?: string;
    leadId?: string;
    title: string;
    productFamily: string;
    proposedAmountKes: number;
    stage?: 'DISCOVERY' | 'PROPOSAL' | 'UNDERWRITING' | 'NEGOTIATION' | 'WON' | 'LOST';
    probability?: number;
    expectedCloseDate?: string;
  };
  if (!isRequiredText(b.title, 200) || !b.productFamily || b.proposedAmountKes === undefined) {
    res.status(400).json({ error: 'title, productFamily, and proposedAmountKes are required' });
    return;
  }
  if (!PRODUCT_FAMILIES.has(b.productFamily)) {
    res.status(400).json({ error: 'productFamily must be one of the lending products' });
    return;
  }
  if (b.expectedCloseDate !== undefined && b.expectedCloseDate !== '' && !isIsoDate(b.expectedCloseDate)) {
    res.status(400).json({ error: 'expectedCloseDate must be a date (YYYY-MM-DD)' });
    return;
  }
  const amountKes = Number(b.proposedAmountKes);
  if (!Number.isFinite(amountKes) || amountKes <= 0) {
    res.status(400).json({ error: 'proposedAmountKes must be greater than zero' });
    return;
  }
  // WON is reached only through Convert, which raises the credit application.
  const allowedStages = new Set(['DISCOVERY', 'PROPOSAL', 'UNDERWRITING', 'NEGOTIATION', 'LOST']);
  const stage = b.stage || 'DISCOVERY';
  if (!allowedStages.has(stage)) {
    res.status(400).json({ error: stage === 'WON' ? 'Use Convert to Credit App to win an opportunity.' : 'Invalid opportunity stage' });
    return;
  }
  const prob = b.probability !== undefined ? Number(b.probability) : 40;
  if (!Number.isFinite(prob) || prob < 0 || prob > 100) {
    res.status(400).json({ error: 'probability must be between 0 and 100' });
    return;
  }
  const db = getDb();
  if (b.smeId && !db.prepare(`SELECT id FROM smes WHERE id = ?`).get(b.smeId)) {
    res.status(404).json({ error: 'Linked SME not found' });
    return;
  }
  if (b.leadId && !db.prepare(`SELECT id FROM leads WHERE id = ?`).get(b.leadId)) {
    res.status(404).json({ error: 'Linked Lead not found' });
    return;
  }
  const id = newId('opp');
  const now = nowNairobiISO();
  db.prepare(
    `INSERT INTO opportunities (id, sme_id, lead_id, title, product_family, proposed_amount_cents, stage, probability, expected_close_date, owner_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    b.smeId || null,
    b.leadId || null,
    b.title.trim(),
    b.productFamily,
    kesToCents(amountKes),
    stage,
    Math.round(prob),
    b.expectedCloseDate || addCalendarDaysISO(todayNairobiISO(), 90),
    req.auth!.fullName,
    now
  );
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', ?, 'OPPORTUNITY_CREATED', 'OPPORTUNITY', ?, ?, 'Created CRM business opportunity', ?)`
  ).run(newId('aud'), id, req.auth!.userId, req.auth!.role, b.smeId || null, id, JSON.stringify({ title: b.title.trim(), productFamily: b.productFamily, amountKes, stage }), now);
  res.status(201).json({ opportunity: db.prepare(`SELECT * FROM opportunities WHERE id = ?`).get(id) });
});

crmRouter.patch('/opportunities/:id', requirePortal('ADMIN'), requireSubmodule('crm:opportunities'), requireCapability('canEdit'), (req, res) => {
  const oppId = String(req.params.id);
  const b = req.body as {
    stage?: 'DISCOVERY' | 'PROPOSAL' | 'UNDERWRITING' | 'NEGOTIATION' | 'WON' | 'LOST';
    probability?: number;
    expectedCloseDate?: string;
  };
  const allowedStages = new Set(['DISCOVERY', 'PROPOSAL', 'UNDERWRITING', 'NEGOTIATION', 'WON', 'LOST']);
  if (b.stage !== undefined && !allowedStages.has(b.stage)) {
    res.status(400).json({ error: 'Invalid opportunity stage' });
    return;
  }
  if (b.stage === 'WON') {
    res.status(409).json({ error: 'Use Convert to Credit App to win an opportunity.' });
    return;
  }
  if (b.expectedCloseDate !== undefined && !isIsoDate(b.expectedCloseDate)) {
    res.status(400).json({ error: 'expectedCloseDate must be a date (YYYY-MM-DD)' });
    return;
  }
  if (b.probability !== undefined && (!Number.isFinite(Number(b.probability)) || Number(b.probability) < 0 || Number(b.probability) > 100)) {
    res.status(400).json({ error: 'probability must be between 0 and 100' });
    return;
  }
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM opportunities WHERE id = ?`).get(oppId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Opportunity not found' });
    return;
  }
  if (existing.stage === 'WON') {
    res.status(409).json({ error: 'This opportunity was converted to a credit application and is closed.' });
    return;
  }
  const defaultProbByStage: Record<string, number> = {
    DISCOVERY: 25,
    PROPOSAL: 50,
    UNDERWRITING: 75,
    NEGOTIATION: 90,
    WON: 100,
    LOST: 0,
  };
  const nextStage = b.stage || existing.stage;
  const nextProb =
    b.probability !== undefined
      ? Math.round(Number(b.probability))
      : b.stage && defaultProbByStage[b.stage] !== undefined
      ? defaultProbByStage[b.stage]
      : existing.probability;
  db.prepare(
    `UPDATE opportunities SET stage = ?, probability = ?, expected_close_date = ? WHERE id = ?`
  ).run(nextStage, nextProb, b.expectedCloseDate ?? existing.expected_close_date, oppId);
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', ?, 'OPPORTUNITY_UPDATED', 'OPPORTUNITY', ?, ?, ?, 'Updated CRM opportunity stage/forecast', ?)`
  ).run(newId('aud'), oppId, req.auth!.userId, req.auth!.role, existing.sme_id || null, oppId, JSON.stringify({ stage: existing.stage }), JSON.stringify({ stage: nextStage, probability: nextProb }), nowNairobiISO());
  res.json({ opportunity: db.prepare(`SELECT * FROM opportunities WHERE id = ?`).get(oppId) });
});

crmRouter.post('/opportunities/:id/convert', requirePortal('ADMIN'), requireSubmodule('crm:opportunities'), requireCapability('canApprove'), (req, res) => {
  const oppId = String(req.params.id);
  const db = getDb();
  const opp = db.prepare(`SELECT * FROM opportunities WHERE id = ?`).get(oppId) as any;
  if (!opp) {
    res.status(404).json({ error: 'Opportunity not found' });
    return;
  }
  if (opp.stage === 'WON' || opp.stage === 'LOST') {
    res.status(400).json({ error: `Cannot convert an opportunity already marked ${opp.stage}.` });
    return;
  }

  const now = nowNairobiISO();
  const result = runInTx(db, () => {
    const fresh = db.prepare('SELECT stage FROM opportunities WHERE id = ?').get(oppId);
    if (!fresh || fresh.stage === 'WON' || fresh.stage === 'LOST') return null;
    const lead = opp.lead_id ? db.prepare('SELECT * FROM leads WHERE id = ?').get(opp.lead_id) : undefined;
    const borrowerType = !opp.sme_id && lead?.lead_type === 'INDIVIDUAL' ? 'INDIVIDUAL' : 'SME';
    let candidates: ReturnType<ReturnType<typeof db.prepare>['all']> = [];
    if (opp.sme_id) {
      candidates = db.prepare('SELECT id, trading_name AS name FROM smes WHERE id = ?').all(opp.sme_id);
    } else if (lead && borrowerType === 'INDIVIDUAL') {
      candidates = db.prepare('SELECT id, full_name AS name FROM individual_customers WHERE phone = ? AND lower(trim(full_name)) = lower(trim(?))')
        .all(lead.phone, lead.business_or_name);
    } else if (lead) {
      candidates = db.prepare('SELECT id, trading_name AS name FROM smes WHERE primary_contact_phone = ? AND (lower(trim(legal_name)) = lower(trim(?)) OR lower(trim(trading_name)) = lower(trim(?)))')
        .all(lead.phone, lead.business_or_name, lead.business_or_name);
    }
    if (candidates.length !== 1 || !PRODUCT_FAMILIES.has(opp.product_family)) return null;
    const { id: borrowerId, name: borrowerName } = candidates[0];
    if (productError(db,borrowerType,String(borrowerId),String(opp.product_family)))return null;
    if (borrowerType === 'SME') db.prepare('UPDATE opportunities SET sme_id = ? WHERE id = ?').run(borrowerId, oppId);

    const cnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM credit_applications`).get() as { cnt: number }).cnt;
    const appId = newId('app');
    const appNo = `APP-${todayNairobiISO().slice(0, 4)}-${String(cnt + 104).padStart(4, '0')}`;

    db.prepare(
      `INSERT INTO credit_applications (
        id, application_no, product_family, product_subtype, structure, borrower_type, borrower_id, borrower_name,
        requested_amount_cents, tenor_days, purpose, risk_score, risk_grade, affordability_status, assigned_officer, status, created_at
      ) VALUES (?, ?, ?, 'STANDARD', 'TERM', ?, ?, ?, ?, 180, ?, NULL, NULL, 'PENDING', ?, 'SUBMITTED', ?)`
    ).run(
      appId,
      appNo,
      opp.product_family,
      borrowerType,
      borrowerId,
      borrowerName,
      opp.proposed_amount_cents,
      opp.title,
      req.auth!.userId,
      now
    );

    db.prepare(`UPDATE opportunities SET stage = 'WON', probability = 100 WHERE id = ?`).run(oppId);
    if (opp.lead_id && lead) {
      if (lead.status !== 'CONVERTED' && lead.campaign_id) {
        db.prepare(`UPDATE campaigns SET conversions_count = conversions_count + 1 WHERE id = ?`).run(lead.campaign_id);
      }
      db.prepare(`UPDATE leads SET status = 'CONVERTED' WHERE id = ?`).run(opp.lead_id);
    }

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', ?, 'OPPORTUNITY_CONVERTED', 'OPPORTUNITY', ?, ?, 'Converted CRM opportunity into Credit Application & registered obligor', ?)`
    ).run(
      newId('aud'),
      appNo,
      req.auth!.userId,
      req.auth!.role,
      borrowerType === 'SME' ? borrowerId : null,
      oppId,
      JSON.stringify({ appId, appNo, borrowerType, borrowerId, borrowerName }),
      now
    );

    return db.prepare(`SELECT * FROM credit_applications WHERE id = ?`).get(appId);
  });

  if (!result) {
    res.status(409).json({ error: 'Conversion requires an open opportunity and one identifiable registered borrower. Check Registration and the linked lead or SME.' });
    return;
  }
  res.status(201).json({ application: result });
});

crmRouter.post('/leads', requirePortal('ADMIN'), requireSubmodule('crm:leads'), requireCapability('canAdd'), (req, res) => {
  const b = req.body as {
    leadType: string;
    businessOrName: string;
    contactName: string;
    phone: string;
    email?: string;
    location?: string;
    productInterest: string;
    source?: string;
    campaignId?: string;
    referralCode?: string;
    affiliateId?: string;
    estimatedValueKes?: number;
    notes?: string;
  };
  if (!isRequiredText(b.businessOrName, 200) || !isRequiredText(b.contactName, 120) || typeof b.phone !== 'string' || !b.phone.trim()) {
    res.status(400).json({ error: 'businessOrName, contactName, and phone are required' });
    return;
  }
  const leadPhone = validateKenyanPhone(b.phone.trim());
  if (!leadPhone) {
    res.status(400).json({ error: 'phone must be a valid Kenyan mobile number' });
    return;
  }
  const leadEmail = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
  if ((b.email !== undefined && b.email !== null && typeof b.email !== 'string') || (leadEmail && !validEmailAddress(leadEmail))) {
    res.status(400).json({ error: 'email is not a valid address' });
    return;
  }
  if (!LEAD_TYPES.has(b.leadType || 'SME') || !PRODUCT_FAMILIES.has(b.productInterest || 'WORKING_CAPITAL') || !LEAD_SOURCES.has(b.source || 'DIRECT')) {
    res.status(400).json({ error: 'leadType, productInterest or source is not a recognised option' });
    return;
  }
  if (!isOptionalText(b.location, 120) || !isOptionalText(b.notes, 4000) || !isOptionalText(b.referralCode, 40) ||
      (b.affiliateId !== undefined && b.affiliateId !== null && typeof b.affiliateId !== 'string') ||
      (b.campaignId !== undefined && b.campaignId !== null && typeof b.campaignId !== 'string')) {
    res.status(400).json({ error: 'location, notes, referralCode, affiliateId or campaignId is not valid' });
    return;
  }
  const estKes = Number(b.estimatedValueKes || 0);
  if (!Number.isFinite(estKes) || estKes < 0) {
    res.status(400).json({ error: 'estimatedValueKes must be zero or positive' });
    return;
  }
  const db = getDb();
  if (b.campaignId && !db.prepare(`SELECT id FROM campaigns WHERE id = ? AND status = 'ACTIVE'`).get(b.campaignId)) {
    res.status(404).json({ error: 'Active campaign not found' });
    return;
  }
  let resolvedAffiliateId = b.affiliateId || null;
  if (!resolvedAffiliateId && b.referralCode?.trim()) {
    resolvedAffiliateId =
      ((db.prepare(`SELECT id FROM affiliates WHERE UPPER(affiliate_code) = UPPER(?) AND status = 'ACTIVE'`).get(b.referralCode.trim()) as any)?.id) || null;
  }
  // Only active partners can be credited with a referral.
  if (resolvedAffiliateId && !db.prepare(`SELECT id FROM affiliates WHERE id = ? AND status = 'ACTIVE'`).get(resolvedAffiliateId)) {
    res.status(404).json({ error: 'Active affiliate partner not found' });
    return;
  }

  const id = newId('ld');
  const now = nowNairobiISO();
  db.prepare(
    `INSERT INTO leads (id, lead_type, business_or_name, contact_name, phone, email, location, product_interest, source, campaign_id, referral_code, affiliate_id, assigned_owner, status, estimated_value_cents, notes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NEW', ?, ?, ?)`
  ).run(
    id,
    b.leadType || 'SME',
    b.businessOrName.trim(),
    b.contactName.trim(),
    leadPhone,
    leadEmail || null,
    b.location?.trim() || 'Nairobi',
    b.productInterest || 'WORKING_CAPITAL',
    b.source || 'DIRECT',
    b.campaignId || null,
    b.referralCode?.trim() || null,
    resolvedAffiliateId,
    req.auth!.fullName,
    kesToCents(estKes),
    b.notes?.trim() || null,
    now
  );
  if (b.campaignId) {
    db.prepare(`UPDATE campaigns SET leads_count = leads_count + 1 WHERE id = ?`).run(b.campaignId);
  }
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', 'LEAD_CAPTURED', 'LEAD', ?, ?, 'Captured prospect lead', ?)`
  ).run(newId('aud'), id, req.auth!.userId, req.auth!.role, id, JSON.stringify({ businessOrName: b.businessOrName.trim(), source: b.source || 'DIRECT', affiliateId: resolvedAffiliateId }), now);
  res.status(201).json({ lead: db.prepare(`SELECT * FROM leads WHERE id = ?`).get(id) });
});

crmRouter.post('/leads/:id/promote', requirePortal('ADMIN'), requireSubmodule('crm:leads', 'crm:opportunities'), requireCapability('canAdd'), (req, res) => {
  const leadId = String(req.params.id);
  const db = getDb();
  const lead = db.prepare(`SELECT * FROM leads WHERE id = ?`).get(leadId) as any;
  if (!lead) {
    res.status(404).json({ error: 'Lead not found' });
    return;
  }
  if (['CONVERTED', 'LOST'].includes(lead.status) || db.prepare(`SELECT id FROM opportunities WHERE lead_id = ?`).get(lead.id)) {
    res.status(400).json({ error: 'Lead has already been promoted or closed.' });
    return;
  }
  if (!PRODUCT_FAMILIES.has(lead.product_interest)) {
    res.status(409).json({ error: 'Set a lending product on this lead before promoting it.' });
    return;
  }
  const oppId = newId('opp');
  const now = nowNairobiISO();
  db.prepare(
    `INSERT INTO opportunities (id, sme_id, lead_id, title, product_family, proposed_amount_cents, stage, probability, expected_close_date, owner_name, created_at)
     VALUES (?, NULL, ?, ?, ?, ?, 'PROPOSAL', 55, ?, ?, ?)`
  ).run(
    oppId,
    lead.id,
    `${lead.business_or_name} — ${lead.product_interest}`,
    lead.product_interest,
    lead.estimated_value_cents || kesToCents(1000000),
    addCalendarDaysISO(todayNairobiISO(), 90),
    lead.assigned_owner || req.auth!.fullName,
    now
  );
  db.prepare(`UPDATE leads SET status = 'QUALIFIED' WHERE id = ?`).run(lead.id);
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', 'LEAD_PROMOTED', 'LEAD', ?, ?, 'Promoted lead to CRM Opportunity', ?)`
  ).run(newId('aud'), leadId, req.auth!.userId, req.auth!.role, leadId, JSON.stringify({ opportunityId: oppId }), now);
  res.status(201).json({ opportunity: db.prepare(`SELECT * FROM opportunities WHERE id = ?`).get(oppId) });
});

crmRouter.patch('/leads/:id/status', requirePortal('ADMIN'), requireSubmodule('crm:leads'), requireCapability('canEdit'), (req, res) => {
  const leadId = String(req.params.id);
  const { status } = req.body as { status: string };
  const allowedLeadStatuses = new Set(['NEW', 'CONTACTED', 'QUALIFIED', 'INVITED', 'CONVERTED', 'NURTURE', 'LOST']);
  if (!status || !allowedLeadStatuses.has(status)) {
    res.status(400).json({ error: 'Invalid lead status' });
    return;
  }
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM leads WHERE id = ?`).get(leadId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Lead not found' });
    return;
  }
  if (existing.status === 'CONVERTED' && status !== 'CONVERTED') {
    res.status(409).json({ error: 'A converted lead is closed and cannot be moved back.' });
    return;
  }
  db.prepare(`UPDATE leads SET status = ? WHERE id = ?`).run(status, leadId);
  if (status === 'CONVERTED' && existing.status !== 'CONVERTED' && existing.campaign_id) {
    db.prepare(`UPDATE campaigns SET conversions_count = conversions_count + 1 WHERE id = ?`).run(existing.campaign_id);
  }
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', 'LEAD_STATUS_UPDATED', 'LEAD', ?, ?, ?, 'Updated lead qualification stage', ?)`
  ).run(newId('aud'), leadId, req.auth!.userId, req.auth!.role, leadId, JSON.stringify({ status: existing.status }), JSON.stringify({ status }), nowNairobiISO());
  res.json({ lead: db.prepare(`SELECT * FROM leads WHERE id = ?`).get(leadId) });
});

// Registration & Customer Registry (Individuals, SMEs, Branches, Directors, 360)
crmRouter.get(
  '/customers',
  requirePortal('ADMIN'),
  requireSubmodule(
    'registration:smes',
    'registration:individuals',
    'registration:branches',
    'registration:customer360',
    'crm:leads',
    'credit:applications'
  ),
  (_req, res) => {
  const db = getDb();
  const individuals = db
    .prepare(
      `SELECT ic.*,
         a.full_name AS affiliate_name,
         (SELECT COUNT(*) FROM users u WHERE u.individual_id = ic.id) AS portal_user_count,
         (SELECT COUNT(*) FROM facilities f WHERE f.obligor_type = 'INDIVIDUAL' AND f.obligor_id = ic.id) AS facility_count,
         (SELECT COALESCE(SUM(f.outstanding_principal_cents), 0) FROM facilities f WHERE f.obligor_type = 'INDIVIDUAL' AND f.obligor_id = ic.id) AS outstanding_principal_cents,
         (SELECT COALESCE(SUM(f.approved_limit_cents), 0) FROM facilities f WHERE f.obligor_type = 'INDIVIDUAL' AND f.obligor_id = ic.id) AS approved_limit_cents,
         (SELECT COUNT(*) FROM credit_applications ca WHERE ca.borrower_type = 'INDIVIDUAL' AND ca.borrower_id = ic.id) AS app_count,
         (SELECT COUNT(*) FROM documents d WHERE d.subject_type = 'INDIVIDUAL' AND d.subject_id = ic.id) AS doc_count,
         (SELECT COUNT(*) FROM documents d WHERE d.subject_type = 'INDIVIDUAL' AND d.subject_id = ic.id AND d.status = 'VERIFIED') AS verified_doc_count
       FROM individual_customers ic
       LEFT JOIN affiliates a ON a.id = ic.referred_by_affiliate_id
       ORDER BY ic.created_at DESC`
    )
    .all();

  const smes = db
    .prepare(
      `SELECT s.*,
         a.full_name AS affiliate_name,
         (SELECT COALESCE(SUM(sa.requested_amount_cents),0) FROM salary_advances sa WHERE sa.sme_id=s.id AND sa.status IN ('DISBURSED','EMPLOYER_OVERDUE','SETTLED_BY_PAYROLL_NETTING','SETTLED_BY_EMPLOYER_REMITTANCE')) AS disbursed_cents,
         (SELECT COUNT(*) FROM users u WHERE u.sme_id = s.id AND u.portal = 'SME') AS portal_user_count,
         (SELECT COUNT(*) FROM facilities f WHERE f.obligor_id = s.id) AS facility_count,
         (SELECT COALESCE(SUM(f.approved_limit_cents), 0) FROM facilities f WHERE f.obligor_id = s.id) AS approved_limit_cents,
         (SELECT COALESCE(SUM(f.outstanding_principal_cents), 0) FROM facilities f WHERE f.obligor_id = s.id) AS outstanding_principal_cents,
         (SELECT COUNT(*) FROM sme_employees e WHERE e.sme_id = s.id AND e.status = 'ACTIVE') AS employee_count,
         (SELECT COUNT(*) FROM sme_branches b WHERE b.sme_id = s.id) AS branch_count,
         (SELECT COUNT(*) FROM directors_signatories ds WHERE ds.sme_id = s.id) AS director_count,
         (SELECT COUNT(*) FROM documents d WHERE d.subject_type = 'SME' AND d.subject_id = s.id) AS doc_count,
         (SELECT COUNT(*) FROM documents d WHERE d.subject_type = 'SME' AND d.subject_id = s.id AND d.status = 'VERIFIED') AS verified_doc_count
       FROM smes s
       LEFT JOIN affiliates a ON a.id = s.referred_by_affiliate_id
       ORDER BY s.created_at DESC`
    )
    .all();

  const branches = db
    .prepare(
      `${BRANCH_SELECT}
       ORDER BY s.legal_name ASC, b.branch_name ASC`
    )
    .all();
  const directors = db
    .prepare(
      `SELECT d.*, s.legal_name AS sme_name
       FROM directors_signatories d
       LEFT JOIN smes s ON s.id = d.sme_id
       ORDER BY s.legal_name ASC, d.ownership_pct DESC`
    )
    .all();
  const affiliates = db
    .prepare(`SELECT id, affiliate_code, full_name, category FROM affiliates WHERE status = 'ACTIVE' ORDER BY full_name ASC`)
    .all();
  res.json({ individuals, smes, branches, directors, affiliates });
});

crmRouter.post('/individuals', requirePortal('ADMIN'), requireSubmodule('registration:individuals'), requireCapability('canAdd'), (req, res) => {
  const b = req.body as {
    fullName: string;
    nationalId: string;
    phone: string;
    email?: string;
    kraPin?: string;
    county?: string;
    address?: string;
    businessActivity?: string;
    referredByAffiliateId?: string;
    createPortalUser?: boolean;
    portalPassword?: string;
  };
  if (![b.fullName, b.nationalId, b.phone].every(v => typeof v === 'string' && v.trim()) ||
      !['email', 'kraPin', 'county', 'address', 'businessActivity', 'referredByAffiliateId', 'portalPassword']
        .every(k => (b as any)[k] == null || typeof (b as any)[k] === 'string')) {
    res.status(400).json({ error: 'fullName, nationalId, and phone are required' });
    return;
  }
  // The phone receives sign-in codes, so it must be a reachable Kenyan mobile number.
  if (!validateKenyanPhone(b.phone)) {
    res.status(400).json({ error: 'Enter a valid Kenyan mobile number, e.g. 0712345678 or +254712345678.' });
    return;
  }
  if (b.createPortalUser) {
    if (!b.email?.trim()) {
      res.status(400).json({ error: 'Email is required to create a linked Client Portal login.' });
      return;
    }
    if (passwordPolicyError(b.portalPassword, b.email)) {
      res.status(400).json({ error: PASSWORD_RULE });
      return;
    }
  }
  const db = getDb();
  const cleanEmail = b.email?.trim().toLowerCase() || null;
  if (b.createPortalUser && cleanEmail && db.prepare(`SELECT id FROM users WHERE LOWER(email) = ?`).get(cleanEmail)) {
    res.status(409).json({ error: 'A portal user with this email already exists.' });
    return;
  }

  if (db.prepare('SELECT 1 FROM individual_customers WHERE lower(trim(national_id)) = lower(?)').get(b.nationalId.trim())) {
    res.status(409).json({ error: 'A customer with this national ID is already registered.' });
    return;
  }
  if (b.referredByAffiliateId && !db.prepare('SELECT id FROM affiliates WHERE id = ?').get(b.referredByAffiliateId)) {
    res.status(400).json({ error: 'Selected affiliate does not exist' });
    return;
  }
  const result = runInTx(db, () => {
    const id = newId('ind');
    const now = nowNairobiISO();
    db.prepare(
      `INSERT INTO individual_customers (id, full_name, national_id, phone, email, kra_pin, county, address, business_activity, referred_by_affiliate_id, created_by, kyc_status, risk_rating, relationship_manager, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 'STANDARD', ?, 'ACTIVE', ?)`
    ).run(
      id,
      b.fullName.trim(),
      b.nationalId.trim(),
      b.phone.trim(),
      cleanEmail,
      b.kraPin?.trim() || null,
      b.county?.trim() || null,
      b.address?.trim() || null,
      b.businessActivity?.trim() || null,
      b.referredByAffiliateId || null,
      req.auth!.userId,
      req.auth!.fullName,
      now
    );

    let portalUser: any = null;
    if (b.createPortalUser && cleanEmail && b.portalPassword) {
      const uid = newId('usr');
      const roleId = resolveRoleIdForCode(db, 'CLIENT_ADMIN');
      db.prepare(
        `INSERT INTO users (id, email, phone, full_name, password_hash, portal, role, role_id, individual_id, mfa_enabled, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'CLIENT', 'CLIENT_ADMIN', ?, ?, 1, 'ACTIVE', ?)`
      ).run(uid, cleanEmail, b.phone.trim(), b.fullName.trim(), hashPassword(b.portalPassword), roleId, id, now);
      portalUser = db.prepare(`SELECT id, email, full_name, portal, role, status FROM users WHERE id = ?`).get(uid);
    }

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', 'INDIVIDUAL_REGISTERED', 'INDIVIDUAL', ?, ?, 'Registered individual/sole-proprietor customer', ?)`
    ).run(newId('aud'), id, req.auth!.userId, req.auth!.role, id, JSON.stringify({ fullName: b.fullName, portalUser: portalUser?.email || null }), now);

    return { individual: db.prepare(`SELECT * FROM individual_customers WHERE id = ?`).get(id), portalUser };
  });
  res.status(201).json(result);
});

crmRouter.post('/smes', requirePortal('ADMIN'), requireSubmodule('registration:smes'), requireCapability('canAdd'), async (req, res) => {
  const b = req.body as {
    legalName: string;
    tradingName: string;
    registrationNumber: string;
    kraPin: string;
    sector: string;
    isIspTelecom?: boolean;
    county: string;
    address: string;
    primaryContactName: string;
    primaryContactPhone: string;
    primaryContactEmail: string;
    payrollDayOfMonth?: number;
    nextPayrollDate?: string;
    relationshipManager?: string;
    referredByAffiliateId?: string;
    createPortalUser?: boolean;
    portalPassword?: string;
  };
  if(req.auth!.isPreview) return void res.sendStatus(403);
  const category=req.body.borrowerCategory??'BOTH';
  const rate=category==='SME'?'':String(req.body.advanceFeePct??'').trim();
  if(category!=='SME' && (!rate || companyFeeError(rate) || !(Number(rate)>0)))
    return void res.status(400).json({error:'Enter the agreed salary advance fee from 0.01% to 50%.'});
  if(!['SME','EMPLOYER','BOTH'].includes(category))return void res.status(400).json({error:'Invalid borrower type.'});
  const nextPayroll=category==='SME'?'':String(b.nextPayrollDate??'').trim();
  if(category!=='SME' && (!/^\d{4}-\d{2}-\d{2}$/.test(nextPayroll) || !Number.isFinite(Date.parse(nextPayroll)) || new Date(nextPayroll).toISOString().slice(0,10)!==nextPayroll))
    return void res.status(400).json({error:'Enter a valid next payroll date for this employer.'});
  if (![b.legalName, b.registrationNumber, b.kraPin, b.county, b.address, b.sector, b.primaryContactName, b.primaryContactPhone, b.primaryContactEmail].every(v => typeof v === 'string' && v.trim())) {
    res.status(400).json({ error: 'Enter legal name, registration number, KRA PIN, sector, county, physical address, contact details' });
    return;
  }
  if (!validateKenyanPhone(b.primaryContactPhone)) {
    res.status(400).json({ error: 'Enter a valid Kenyan mobile number for the primary contact.' });
    return;
  }
  if (b.createPortalUser) {
    if (!validMailbox(b.primaryContactEmail.trim()))
      return void res.status(400).json({error:'Enter a valid primary contact email for portal access.'});
    if (category==='SME' && !emailEnabled())
      return void res.status(503).json({error:'Welcome emails are unavailable. Retry later or uncheck portal login to register the company without access.'});
    if (category!=='SME' && passwordPolicyError(b.portalPassword, b.primaryContactEmail)) {
      res.status(400).json({ error: PASSWORD_RULE });
      return;
    }
  }
  const db = getDb();
  if(db.prepare('SELECT 1 FROM smes WHERE lower(registration_number)=lower(?)').get(b.registrationNumber.trim()))
    return void res.status(409).json({error:'Registration number already in use.'});
  // CLIENT is the SME website. The internal SME portal code belongs to Payroll.
  const firstPassword = category==='SME' && b.createPortalUser ? newFirstPassword() : undefined;
  const contactEmail = b.primaryContactEmail?.trim().toLowerCase();
  if (b.createPortalUser && contactEmail && db.prepare(`SELECT id FROM users WHERE LOWER(email) = ?`).get(contactEmail)) {
    res.status(409).json({ error: 'A portal user with this email already exists.' });
    return;
  }

  if (b.referredByAffiliateId && !db.prepare('SELECT id FROM affiliates WHERE id = ?').get(b.referredByAffiliateId)) {
    res.status(400).json({ error: 'Selected affiliate does not exist' });
    return;
  }
  const result = runInTx(db, () => {
    const id = newId('sme');
    const now = nowNairobiISO();
    db.prepare(
      `INSERT INTO smes (
        id, legal_name, trading_name, registration_number, kra_pin, sector, is_isp_telecom,
        county, address, primary_contact_name, primary_contact_phone, primary_contact_email,
        payroll_day_of_month, next_payroll_date, salary_advance_enabled, payroll_financing_enabled, working_capital_enabled,
        kyb_status, risk_grade, relationship_manager, referred_by_affiliate_id, created_by, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 'B', ?, ?, ?, 'ACTIVE', ?)`
    ).run(
      id,
      b.legalName.trim(),
      (b.tradingName || b.legalName).trim(),
      b.registrationNumber.trim(),
      b.kraPin.trim(),
      b.sector.trim(),
      b.isIspTelecom ? 1 : 0,
      b.county.trim(),
      b.address.trim(),
      b.primaryContactName,
      b.primaryContactPhone,
      contactEmail,
      category==='SME'?28:(b.payrollDayOfMonth || Number(nextPayroll.slice(-2))),
      nextPayroll,
      Number(category!=='SME'),Number(category!=='SME'),Number(category!=='EMPLOYER'),
      b.relationshipManager?.trim() || req.auth!.fullName,
      b.referredByAffiliateId || null,
      req.auth!.userId,
      now
    );

    if(rate){
      const key=COMPANY_FEE_PREFIX+id,requestId=newId('scr');
      const summary=[{key,label:'Salary advance rate for '+b.legalName.trim(),from:'Pending registration',to:rate+'%'}];
      // Company registration proposes pricing. The existing approval queue owns the decision.
      db.prepare(`INSERT INTO settings_change_requests(id,kind,payload_json,summary_json,reason,status,requested_by,requested_by_name,requested_at)
        VALUES(?,'RATES_RULES',?,?,?,'PENDING',?,?,?)`).run(requestId,JSON.stringify([{key,value:rate}]),JSON.stringify(summary),
        'Employer registration fee for '+b.legalName.trim(),req.auth!.userId,req.auth!.fullName,now);
      db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,after_json,reason,created_at)
        VALUES(?,?,?,?,'ADMIN',?,'RATES_RULES_CHANGE_REQUESTED','SETTINGS_CHANGE_REQUEST',?,?,'Employer registration',?)`)
        .run(newId('aud'),id,req.auth!.userId,req.auth!.role,id,requestId,JSON.stringify(summary),now);
    }
    let portalUser: any = null;
    if (b.createPortalUser && contactEmail && (firstPassword || b.portalPassword)) {
      const uid = newId('usr');
      const role = category==='SME' ? 'CLIENT_ADMIN' : 'PRIMARY_OWNER';
      const portal = category==='SME' ? 'CLIENT' : 'SME';
      const roleId = resolveRoleIdForCode(db, role);
      db.prepare(
        `INSERT INTO users (id, email, phone, full_name, password_hash, portal, role, role_id, sme_id, mfa_enabled, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'ACTIVE', ?)`
      ).run(uid, contactEmail, b.primaryContactPhone, b.primaryContactName, hashPassword(firstPassword ?? b.portalPassword!), portal, role, roleId, id, now);
      if (firstPassword) requireFirstSignIn(db,uid);
      portalUser = db.prepare(`SELECT id, email, full_name, portal, role, status FROM users WHERE id = ?`).get(uid);
    }

    // Auto-link Registration affiliate attribution into Affiliate Referrals pipeline (Year-1 starts on first disbursement)
    if (b.referredByAffiliateId) {
      const affExists = db.prepare(`SELECT id FROM affiliates WHERE id = ?`).get(b.referredByAffiliateId);
      if (affExists) {
        db.prepare(
          `INSERT INTO affiliate_referrals (id, affiliate_id, sme_id, business_name, contact_person, contact_phone, attribution_status, approved_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'APPROVED', ?, ?)`
        ).run(
          newId('ref'),
          b.referredByAffiliateId,
          id,
          b.legalName.trim(),
          b.primaryContactName || b.legalName.trim(),
          b.primaryContactPhone.trim(),
          req.auth!.userId,
          now
        );
      }
    }

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', ?, 'SME_REGISTERED', 'SME', ?, ?, 'Registered corporate SME / Employer', ?)`
    ).run(newId('aud'), id, req.auth!.userId, req.auth!.role, id, id, JSON.stringify({ legalName: b.legalName, borrowerCategory:category, advanceFeePct:rate||null, portal:portalUser?.portal, portalUser: portalUser?.email || null }), now);

    return { sme: db.prepare(`SELECT * FROM smes WHERE id = ?`).get(id), portalUser };
  });
  // Send only after the company and owner have committed. Never include credentials in the API response or audit.
  let welcomeEmail: 'accepted'|'failed'|undefined;
  if (firstPassword && result.portalUser) {
    try {
      await sendSmeWelcome(contactEmail,firstPassword);
      welcomeEmail='accepted';
    } catch {
      welcomeEmail='failed';
    }
    db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,reason,created_at)
      VALUES(?,?,?,?,'ADMIN',?,?,'USER',?,'SME owner welcome email',?)`)
      .run(newId('aud'),result.sme!.id,req.auth!.userId,req.auth!.role,result.sme!.id,
        welcomeEmail==='accepted'?'SME_WELCOME_EMAIL_ACCEPTED':'SME_WELCOME_EMAIL_UNCONFIRMED',result.portalUser.id,nowNairobiISO());
  }
  res.status(201).json({...result,welcomeEmail});
});

crmRouter.patch('/smes/:id/employees/:employeeId/branch', requirePortal('ADMIN'),
  requireSubmodule('registration:customer360'), requireCapability('canEdit'), (req, res) => {
    const auth = req.auth!;
    if (auth.isPreview) return void res.status(403).json({ error: 'Branch changes are disabled in preview.' });
    const db = getDb();
    const smeId = String(req.params.id);
    const employeeId = String(req.params.employeeId);
    const branchId = req.body?.branchId;
    if (branchId !== null && (typeof branchId !== 'string' || !branchId.trim())) {
      return void res.status(400).json({ error: 'Select a branch or choose Unassigned.' });
    }
    const current = db.prepare(`SELECT a.branch_id FROM sme_employees e
      LEFT JOIN employee_branch_assignments a ON a.employee_id=e.id AND a.sme_id=e.sme_id
      WHERE e.sme_id=? AND e.id=?`).get(smeId, employeeId);
    if (!current) return void res.status(404).json({ error: 'Employee not found for this employer.' });
    if (current.branch_id !== req.body.previousBranchId) {
      return void res.status(409).json({ error: 'The branch has changed. Refresh the employee record and try again.' });
    }
    if (branchId && !db.prepare("SELECT 1 FROM sme_branches WHERE sme_id=? AND id=? AND status='ACTIVE'").get(smeId, branchId)) {
      return void res.status(400).json({ error: 'Select an active branch for this employer.' });
    }
    if (branchId !== current.branch_id) runInTx(db, () => {
      if (branchId) {
        db.prepare(`INSERT INTO employee_branch_assignments(sme_id,employee_id,branch_id) VALUES (?,?,?)
          ON CONFLICT(employee_id) DO UPDATE SET branch_id=excluded.branch_id`).run(smeId,employeeId,branchId);
      } else {
        db.prepare('DELETE FROM employee_branch_assignments WHERE sme_id=? AND employee_id=?').run(smeId,employeeId);
      }
      db.prepare(`INSERT INTO audit_events (id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,before_json,after_json,reason,created_at)
        VALUES (?,?,?,?,'ADMIN',?,'EMPLOYEE_BRANCH_CHANGED','EMPLOYEE',?,?,?,?,?)`)
        .run(newId('aud'),employeeId,auth.userId,auth.role,smeId,employeeId,JSON.stringify({branchId:current.branch_id}),
          JSON.stringify({branchId}),'Updated branch in Customer 360',nowNairobiISO());
    });
    res.json({branchId});
  });

crmRouter.get('/smes/:id/360', requirePortal('ADMIN'), requireSubmodule('registration:customer360', 'registration:smes'), (req, res) => {
  const smeId = String(req.params.id);
  const db = getDb();
  const sme = db.prepare(`SELECT * FROM smes WHERE id = ?`).get(smeId);
  if (!sme) {
    res.status(404).json({ error: 'SME not found' });
    return;
  }
  const branches = db.prepare(`${BRANCH_SELECT} WHERE b.sme_id=?`).all(smeId);
  const directors = db.prepare(`SELECT d.*,p.kra_pin FROM directors_signatories d LEFT JOIN director_tax_pins p ON p.director_id=d.id WHERE d.sme_id = ?`).all(smeId);
  const facilities = db.prepare(`SELECT * FROM facilities WHERE obligor_id = ? ORDER BY created_at DESC`).all(smeId);
  const applications = db
    .prepare(`SELECT * FROM credit_applications WHERE borrower_type = 'SME' AND borrower_id = ? ORDER BY created_at DESC`)
    .all(smeId);
  const documents = db
    .prepare(`SELECT d.*,EXISTS(SELECT 1 FROM kyc_document_files f WHERE f.document_id=d.id) AS has_original FROM documents d WHERE subject_type = 'SME' AND subject_id = ? ORDER BY created_at DESC,d.rowid DESC`)
    .all(smeId);
  const checks = db
    .prepare(`SELECT * FROM verification_checks WHERE subject_type = 'SME' AND subject_id = ? ORDER BY checked_at DESC`)
    .all(smeId);
  const employees = db.prepare(`SELECT e.*, b.id AS branch_id, b.branch_name
    FROM ${payrollEmployees} e
    LEFT JOIN employee_branch_assignments a ON a.employee_id=e.id AND a.sme_id=e.sme_id
    LEFT JOIN sme_branches b ON b.id=a.branch_id AND b.sme_id=e.sme_id
    WHERE e.sme_id=? ORDER BY e.full_name COLLATE NOCASE,e.id`).all(smeId).map(forPayroll);
  const salaryAdvances = db
    .prepare(`SELECT a.*,${ADVANCE_REMAINING_CENTS_SQL} AS remaining_cents,
       (SELECT MIN(i.due_date) FROM invoices i WHERE i.salary_advance_id=a.id AND i.status<>'VOID') AS due_date
       FROM salary_advances a WHERE a.sme_id = ? ORDER BY a.requested_at DESC`)
    .all(smeId);
  const assets = db.prepare(`SELECT * FROM assets_collateral WHERE sme_id = ? ORDER BY created_at DESC`).all(smeId);
  const cases = db
    .prepare(`SELECT * FROM support_cases WHERE requester_type = 'SME' AND requester_id = ? ORDER BY created_at DESC`)
    .all(smeId);
  const activities = db
    .prepare(`SELECT * FROM crm_activities WHERE entity_type = 'SME' AND entity_id = ? ORDER BY created_at DESC`)
    .all(smeId);
  const portalUsers = db
    .prepare(`${TEAM_SELECT} WHERE u.sme_id=? ORDER BY u.created_at,u.id`)
    .all(smeId);
  const receipts = db
    .prepare(
      `SELECT pr.*, f.facility_no
       FROM payment_receipts pr
       JOIN facilities f ON f.id = pr.facility_id
       WHERE f.obligor_id = ?
       ORDER BY pr.created_at DESC LIMIT 25`
    )
    .all(smeId);
  const auditTrail = db
    .prepare(`SELECT * FROM audit_events WHERE sme_id = ? OR entity_id = ? ORDER BY created_at DESC LIMIT 30`)
    .all(smeId, smeId);

  res.json({
    sme,
    payrollRegistration:db.prepare(`SELECT id,accepted_at,approved_at,notice_id FROM financing_invitations
      WHERE owner_id=? AND purpose='PAYROLL' AND accepted_at IS NOT NULL ORDER BY accepted_at DESC,rowid DESC LIMIT 1`).get(smeId),
    branches,
    directors,
    facilities,
    applications,
    documents,
    checks,
    employees,
    salaryAdvances,
    assets,
    cases,
    activities,
    portalUsers,
    receipts,
    auditTrail,
  });
});

crmRouter.get('/individuals/:id/360', requirePortal('ADMIN'), requireSubmodule('registration:customer360', 'registration:individuals'), (req, res) => {
  const indId = String(req.params.id);
  const db = getDb();
  const individual = db.prepare(`SELECT * FROM individual_customers WHERE id = ?`).get(indId);
  if (!individual) {
    res.status(404).json({ error: 'Individual customer not found' });
    return;
  }
  const facilities = db
    .prepare(`SELECT * FROM facilities WHERE obligor_type = 'INDIVIDUAL' AND obligor_id = ? ORDER BY created_at DESC`)
    .all(indId);
  const applications = db
    .prepare(`SELECT * FROM credit_applications WHERE borrower_type = 'INDIVIDUAL' AND borrower_id = ? ORDER BY created_at DESC`)
    .all(indId);
  const documents = db
    .prepare(`SELECT * FROM documents WHERE subject_type = 'INDIVIDUAL' AND subject_id = ? ORDER BY created_at DESC`)
    .all(indId);
  const checks = db
    .prepare(`SELECT * FROM verification_checks WHERE subject_type = 'INDIVIDUAL' AND subject_id = ? ORDER BY checked_at DESC`)
    .all(indId);
  const cases = db
    .prepare(`SELECT * FROM support_cases WHERE requester_type = 'INDIVIDUAL' AND requester_id = ? ORDER BY created_at DESC`)
    .all(indId);
  const activities = db
    .prepare(`SELECT * FROM crm_activities WHERE entity_type = 'INDIVIDUAL' AND entity_id = ? ORDER BY created_at DESC`)
    .all(indId);
  const portalUsers = db
    .prepare(`${TEAM_SELECT} WHERE u.portal='CLIENT' AND u.individual_id=? ORDER BY u.created_at,u.id`)
    .all(indId);
  const receipts = db
    .prepare(
      `SELECT pr.*, f.facility_no
       FROM payment_receipts pr
       JOIN facilities f ON f.id = pr.facility_id
       WHERE f.obligor_type = 'INDIVIDUAL' AND f.obligor_id = ?
       ORDER BY pr.created_at DESC LIMIT 25`
    )
    .all(indId);
  const auditTrail = db
    .prepare(`SELECT * FROM audit_events WHERE entity_id = ? OR (entity_type='DOCUMENT' AND entity_id IN
      (SELECT id FROM documents WHERE subject_type='INDIVIDUAL' AND subject_id=?)) OR (entity_type='USER' AND (
        json_extract(CASE WHEN json_valid(after_json) THEN after_json END,'$.individualId')=? OR
        json_extract(CASE WHEN json_valid(before_json) THEN before_json END,'$.individualId')=?))
      ORDER BY created_at DESC, rowid DESC LIMIT 30`)
    .all(indId, indId, indId, indId);

  const assessments = isSubmoduleAllowed(req.auth!.access,'credit:affordability','credit:applications') ?
    db.prepare(`SELECT id,assessment_no,version,decision_status,is_provisional,qualifying_limit_cents,created_at,
      json_extract(reason_codes_json,'$.source.actorId') AS actor_id,
      json_extract(reason_codes_json,'$.source.bureauId') AS bureau_id,
      json_extract(reason_codes_json,'$.source.documents') AS sources
      FROM client_ai_scoring_runs WHERE owner_type='CLIENT' AND owner_id=? ORDER BY version DESC`).all(indId) : undefined;
  res.json({ individual, facilities, applications, documents, checks, cases, activities, portalUsers, receipts, auditTrail, assessments });
});

crmRouter.patch('/smes/:id', requirePortal('ADMIN'), requireSubmodule('registration:smes', 'registration:customer360', 'kyc:verification'), requireCapability('canEdit'), (req, res) => {
  const smeId = String(req.params.id);
  const b = req.body as {
    legalName?: string;
    registrationNumber?: string;
    kraPin?: string;
    tradingName?: string;
    sector?: string;
    county?: string;
    address?: string;
    primaryContactName?: string;
    primaryContactPhone?: string;
    primaryContactEmail?: string;
    referredByAffiliateId?: string | null;
    payrollDayOfMonth?: number;
    nextPayrollDate?: string;
    salaryAdvanceEnabled?: boolean;
    workingCapitalEnabled?: boolean;
    payrollFinancingEnabled?: boolean;
    kybStatus?: string;
    riskGrade?: string;
    relationshipManager?: string;
    status?: string;
  };
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM smes WHERE id = ?`).get(smeId) as any;
  if (!existing) {
    res.status(404).json({ error: 'SME not found' });
    return;
  }
  const now = nowNairobiISO();
  if((b.registrationNumber!==undefined&&typeof b.registrationNumber!=='string')||(b.kraPin!==undefined&&typeof b.kraPin!=='string'))
    return void res.status(400).json({error:'Company identifiers must be text.'});
  const registration=b.registrationNumber===undefined?existing.registration_number:String(b.registrationNumber??'').trim().toUpperCase();
  const pin=b.kraPin===undefined?existing.kra_pin:String(b.kraPin??'').trim().toUpperCase();
  if(registration!==existing.registration_number||pin!==existing.kra_pin){
    if(!hasCapability(req.auth!.access,'canApprove')||req.auth!.isPreview)
      return void res.status(403).json({error:'Updating employer identifiers requires an authorised MKASH approver.'});
    if(!/^[A-Z0-9][A-Z0-9 .\\/-]{2,59}$/.test(registration)||!/^P\d{9}[A-Z]$/.test(pin))
      return void res.status(400).json({error:'Enter the registration number and company KRA PIN exactly as shown on the certificates.'});
    if(db.prepare('SELECT 1 FROM smes WHERE id<>? AND (upper(trim(registration_number))=? OR upper(trim(kra_pin))=?)').get(smeId,registration,pin))
      return void res.status(409).json({error:'The company registration number or KRA PIN belongs to another employer.'});
    if(existing.kyb_status==='VERIFIED' && (existing.registration_number&&registration!==existing.registration_number||existing.kra_pin&&pin!==existing.kra_pin))
      return void res.status(409).json({error:'Reopen KYB verification before replacing an existing verified identifier.'});
  }
  if(b.county!==undefined && (typeof b.county!=='string'||!b.county.trim()||b.county.length>80))
    return void res.status(400).json({error:'Enter the company county.'});
  const nextKyb = b.kybStatus ?? existing.kyb_status;
  if (b.kybStatus !== undefined && b.kybStatus !== existing.kyb_status && !hasCapability(req.auth!.access, 'canApprove')) {
    res.status(403).json({ error: 'Permission denied: your role lacks Approve capability to update KYB verification status.' });
    return;
  }
  const payrollReview=b.kybStatus==='VERIFIED' && db.prepare(`SELECT approved_at FROM financing_invitations WHERE owner_id=?
    AND purpose='PAYROLL' AND accepted_at IS NOT NULL ORDER BY accepted_at DESC,rowid DESC LIMIT 1`).get(smeId)?.approved_at===null;
  if(payrollReview && (!hasCapability(req.auth!.access,'canApprove')||req.auth!.isPreview||req.auth!.profileUserId))
    return void res.status(403).json({error:'A MKASH approver must review the payroll registration.'});
  const approving=nextKyb==='VERIFIED' && existing.kyb_status!=='VERIFIED';
  if(approving||payrollReview) {
    const today=todayNairobiISO();
    for(const kind of ['BUSINESS_CERTIFICATE','CR12_OWNERSHIP','OWNER_ID']) {
      const doc=db.prepare(`SELECT d.status,d.expiry_date,f.content,f.sha256 FROM documents d
        LEFT JOIN kyc_document_files f ON f.document_id=d.id
        WHERE d.subject_type='SME' AND d.subject_id=? AND d.doc_type=? ORDER BY d.version DESC,d.rowid DESC LIMIT 1`).get(smeId,kind);
      if(!doc?.content || doc.status!=='VERIFIED' || (doc.expiry_date && String(doc.expiry_date)<today)
         || (kind==='CR12_OWNERSHIP' && !doc.expiry_date)
         || createHash('sha256').update(doc.content as Uint8Array).digest('hex')!==doc.sha256)
        return void res.status(409).json({error:'Company approval requires a current verified original for '+kind.replaceAll('_',' ')+'.'});
    }
  }
  const verifiedBy = approving ? req.auth!.userId : existing.verified_by || null;
  const verifiedAt = approving ? now : existing.verified_at || null;
  const nextEmail = b.primaryContactEmail !== undefined ? b.primaryContactEmail.trim().toLowerCase() : existing.primary_contact_email;
  const nextPhone = b.primaryContactPhone ?? existing.primary_contact_phone;
  const nextStatus = b.status ?? existing.status;
  if (nextStatus==='CLOSED' && existing.status!=='CLOSED') {
    if(!hasCapability(req.auth!.access,'canDelete'))return void res.status(403).json({error:'Company closure requires delete permission.'});
    if(db.prepare("SELECT 1 FROM facilities WHERE obligor_id=? AND outstanding_principal_cents>0").get(smeId) ||
       db.prepare("SELECT 1 FROM salary_advances WHERE sme_id=? AND status IN ('REQUESTED','APPROVED','DISBURSED','EMPLOYER_OVERDUE')").get(smeId))
      return void res.status(409).json({error:'Settle outstanding facilities and salary advances before closing.'});
  }

  if(!(b.workingCapitalEnabled??existing.working_capital_enabled)&&!(b.payrollFinancingEnabled??existing.payroll_financing_enabled)&&!(b.salaryAdvanceEnabled??existing.salary_advance_enabled))
    return void res.status(400).json({error:'Choose at least one borrower programme.'});
  db.prepare(
    `UPDATE smes SET
      registration_number = ?, kra_pin = ?,
      legal_name = ?,
      trading_name = ?,
      sector = ?,
      county = ?,
      address = ?,
      primary_contact_name = ?,
      primary_contact_phone = ?,
      primary_contact_email = ?,
      referred_by_affiliate_id = ?,
      payroll_day_of_month = ?,
      next_payroll_date = ?,
      salary_advance_enabled = ?,
      working_capital_enabled = ?,
      payroll_financing_enabled = ?,
      kyb_status = ?,
      risk_grade = ?,
      relationship_manager = ?,
      status = ?,
      verified_by = ?,
      verified_at = ?
     WHERE id = ?`
  ).run(
    registration,pin,
    b.legalName?.trim() || existing.legal_name,
    b.tradingName?.trim() || existing.trading_name,
    b.sector ?? existing.sector,
    b.county ?? existing.county,
    b.address ?? existing.address,
    b.primaryContactName ?? existing.primary_contact_name,
    nextPhone,
    nextEmail,
    b.referredByAffiliateId !== undefined ? b.referredByAffiliateId : existing.referred_by_affiliate_id,
    b.payrollDayOfMonth ?? existing.payroll_day_of_month,
    b.nextPayrollDate ?? existing.next_payroll_date,
    b.salaryAdvanceEnabled !== undefined ? (b.salaryAdvanceEnabled ? 1 : 0) : existing.salary_advance_enabled,
    b.workingCapitalEnabled !== undefined ? (b.workingCapitalEnabled ? 1 : 0) : existing.working_capital_enabled,
    b.payrollFinancingEnabled !== undefined ? (b.payrollFinancingEnabled ? 1 : 0) : existing.payroll_financing_enabled,
    nextKyb,
    b.riskGrade ?? existing.risk_grade,
    b.relationshipManager ?? existing.relationship_manager,
    nextStatus,
    verifiedBy,
    verifiedAt,
    smeId
  );

  // The employer login and OTP destination are maintained separately via the protected team routes.
  if (nextStatus === 'SUSPENDED' || nextStatus === 'CLOSED') {
    db.prepare(`UPDATE users SET status = 'SUSPENDED' WHERE sme_id = ? AND portal = 'SME'`).run(smeId);
    db.prepare(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE sme_id = ? AND portal = 'SME')`).run(smeId);
  } else if (nextStatus === 'ACTIVE' && (existing.status === 'SUSPENDED' || existing.status === 'CLOSED')) {
    db.prepare(`UPDATE users SET status = 'ACTIVE' WHERE sme_id = ? AND portal = 'SME'`).run(smeId);
  }

  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', ?, 'SME_UPDATED', 'SME', ?, ?, ?, 'Updated SME profile, payroll rules, or KYB status', ?)`
  ).run(
    newId('aud'),
    smeId,
    req.auth!.userId,
    req.auth!.role,
    smeId,
    smeId,
    JSON.stringify({ registration:existing.registration_number,pinSuffix:existing.kra_pin?.slice(-4),county:existing.county,kybStatus: existing.kyb_status, status: existing.status, riskGrade: existing.risk_grade, name:existing.legal_name,contact:existing.primary_contact_name,email:existing.primary_contact_email,phone:existing.primary_contact_phone,address:existing.address,manager:existing.relationship_manager }),
    JSON.stringify({ registration,pinSuffix:pin?.slice(-4),county:b.county??existing.county,kybStatus: nextKyb, status: nextStatus, riskGrade: b.riskGrade ?? existing.risk_grade,name:b.legalName??existing.legal_name,contact:b.primaryContactName??existing.primary_contact_name,email:nextEmail,phone:nextPhone,address:b.address??existing.address,manager:b.relationshipManager??existing.relationship_manager }),
    now
  );

  if(payrollReview)approveRegistration(db,smeId,req.auth!.userId);
  res.json({ sme: db.prepare(`SELECT * FROM smes WHERE id = ?`).get(smeId) });
});

crmRouter.patch('/individuals/:id', requirePortal('ADMIN'), requireSubmodule('registration:individuals', 'registration:customer360', 'kyc:verification'), requireCapability('canEdit'), (req, res) => {
  const indId = String(req.params.id);
  const b = req.body as {
    fullName?: string;
    phone?: string;
    email?: string;
    kraPin?: string;
    county?: string;
    kycStatus?: string;
    riskRating?: string;
    relationshipManager?: string;
    status?: string;
    businessActivity?: string;
    address?: string;
    referredByAffiliateId?: string | null;
  };
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM individual_customers WHERE id = ?`).get(indId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Individual customer not found' });
    return;
  }
  if (b.kycStatus !== undefined && b.kycStatus !== existing.kyc_status && !hasCapability(req.auth!.access, 'canApprove')) {
    res.status(403).json({ error: 'Permission denied: your role lacks Approve capability to update KYC verification status.' });
    return;
  }
  const now = nowNairobiISO();
  const nextEmail = b.email !== undefined ? (b.email?.trim().toLowerCase() || null) : existing.email;
  const nextPhone = b.phone?.trim() || existing.phone;
  const nextStatus = b.status ?? existing.status;
  const nextKyc = b.kycStatus ?? existing.kyc_status;

  db.prepare(
    `UPDATE individual_customers SET
      full_name = ?,
      phone = ?,
      email = ?,
      kra_pin = ?,
      county = ?,
      kyc_status = ?,
      risk_rating = ?,
      relationship_manager = ?,
      status = ?,
      business_activity = ?,
      address = ?,
      referred_by_affiliate_id = ?
     WHERE id = ?`
  ).run(
    b.fullName?.trim() || existing.full_name,
    nextPhone,
    nextEmail,
    b.kraPin !== undefined ? b.kraPin : existing.kra_pin,
    b.county ?? existing.county,
    nextKyc,
    b.riskRating ?? existing.risk_rating,
    b.relationshipManager ?? existing.relationship_manager,
    nextStatus,
    b.businessActivity ?? existing.business_activity,
    b.address ?? existing.address,
    b.referredByAffiliateId !== undefined ? b.referredByAffiliateId : existing.referred_by_affiliate_id,
    indId
  );

  // Sync contact / lifecycle status to linked Client Portal login(s)
  if (nextEmail && nextEmail !== existing.email && !db.prepare(`SELECT id FROM users WHERE LOWER(email) = ? AND (individual_id IS NULL OR individual_id != ?)`).get(nextEmail, indId)) {
    db.prepare(`UPDATE users SET email = ?, phone = COALESCE(?, phone) WHERE individual_id = ? AND portal = 'CLIENT'`).run(nextEmail, nextPhone, indId);
  } else if (nextPhone !== existing.phone) {
    db.prepare(`UPDATE users SET phone = ? WHERE individual_id = ? AND portal = 'CLIENT'`).run(nextPhone, indId);
  }
  if (nextStatus === 'SUSPENDED' || nextStatus === 'CLOSED') {
    db.prepare(`UPDATE users SET status = 'SUSPENDED' WHERE individual_id = ? AND portal = 'CLIENT'`).run(indId);
    db.prepare(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE individual_id = ? AND portal = 'CLIENT')`).run(indId);
  } else if (nextStatus === 'ACTIVE' && (existing.status === 'SUSPENDED' || existing.status === 'CLOSED')) {
    db.prepare(`UPDATE users SET status = 'ACTIVE' WHERE individual_id = ? AND portal = 'CLIENT'`).run(indId);
  }

  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, before_json, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', 'INDIVIDUAL_UPDATED', 'INDIVIDUAL', ?, ?, ?, 'Updated individual borrower profile or KYC status', ?)`
  ).run(
    newId('aud'),
    indId,
    req.auth!.userId,
    req.auth!.role,
    indId,
    JSON.stringify({ kycStatus: existing.kyc_status, status: existing.status, riskRating: existing.risk_rating }),
    JSON.stringify({ kycStatus: nextKyc, status: nextStatus, riskRating: b.riskRating ?? existing.risk_rating }),
    now
  );

  res.json({ individual: db.prepare(`SELECT * FROM individual_customers WHERE id = ?`).get(indId) });
});

crmRouter.post('/smes/:id/branches', requirePortal('ADMIN'), requireSubmodule('registration:branches', 'registration:smes'), requireCapability('canAdd'), (req, res) => {
  const smeId = String(req.params.id);
  const b = req.body as {
    branchName: string;
    branchType?: string;
    county: string;
    address: string;
    gpsCoords?: string;
    contactPerson?: string;
    phone?: string;
    email?: string;
  };
  if ([b.branchName,b.county,b.address].some(v => typeof v !== 'string' || !v.trim()) || [b.branchType,b.gpsCoords,b.contactPerson,b.phone,b.email].some(v => v != null && typeof v !== 'string')) {
    res.status(400).json({ error: 'branchName, county, and address are required' });
    return;
  }
  const db = getDb();
  if (!db.prepare(`SELECT id FROM smes WHERE id = ?`).get(smeId)) {
    res.status(404).json({ error: 'SME not found' });
    return;
  }
  const id = newId('br');
  runInTx(db, () => {
    db.prepare(
      `INSERT INTO sme_branches (id, sme_id, branch_name, branch_type, county, address, gps_coords, contact_person, phone, email, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`
    ).run(
      id,
      smeId,
      b.branchName.trim(),
      b.branchType || 'BRANCH',
      b.county.trim(),
      b.address.trim(),
      b.gpsCoords || null,
      b.contactPerson || null,
      b.phone || null,
      b.email || null
    );
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', ?, 'BRANCH_CREATED', 'SME_BRANCH', ?, ?, 'Added SME branch / operating site', ?)`
    ).run(newId('aud'), smeId, req.auth!.userId, req.auth!.role, smeId, id, JSON.stringify({ branchName: b.branchName, county: b.county }), nowNairobiISO());
  });
  res.status(201).json({ branch: db.prepare(`${BRANCH_SELECT} WHERE b.id=?`).get(id) });
});

crmRouter.patch('/branches/:branchId', requirePortal('ADMIN'), requireSubmodule('registration:branches', 'registration:smes'), requireCapability('canEdit'), (req, res) => {
  const branchId = String(req.params.branchId);
  const b = req.body as {
    branchName?: string;
    branchType?: string;
    county?: string;
    address?: string;
    gpsCoords?: string;
    contactPerson?: string;
    phone?: string;
    email?: string;
    status?: string;
  };
  const db = getDb();
  const existing = db.prepare(`${BRANCH_SELECT} WHERE b.id=?`).get(branchId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Branch not found' });
    return;
  }
  if ([b.branchName,b.county,b.address].some(v => v !== undefined && (typeof v !== 'string' || !v.trim())) ||
      [b.branchType,b.gpsCoords,b.contactPerson,b.phone,b.email,b.status].some(v => v != null && typeof v !== 'string')) {
    return void res.status(400).json({ error: 'Invalid branch details.' });
  }
  runInTx(db, () => {
    db.prepare(
      `UPDATE sme_branches SET branch_name = ?, branch_type = ?, county = ?, address = ?, gps_coords = ?, contact_person = ?, phone = ?, email = ?, status = ? WHERE id = ?`
    ).run(
      b.branchName?.trim() ?? existing.branch_name,
      b.branchType ?? existing.branch_type,
      b.county?.trim() ?? existing.county,
      b.address?.trim() ?? existing.address,
      b.gpsCoords !== undefined ? b.gpsCoords : existing.gps_coords,
      b.contactPerson !== undefined ? b.contactPerson : existing.contact_person,
      b.phone !== undefined ? b.phone : existing.phone,
      b.email !== undefined ? b.email : existing.email,
      b.status ?? existing.status ?? 'ACTIVE',
      branchId
    );
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', ?, 'BRANCH_UPDATED', 'SME_BRANCH', ?, ?, 'Updated SME branch / operating site', ?)`
    ).run(newId('aud'), existing.sme_id, req.auth!.userId, req.auth!.role, existing.sme_id, branchId, JSON.stringify(b), nowNairobiISO());
  });
  res.json({ branch: db.prepare(`${BRANCH_SELECT} WHERE b.id=?`).get(branchId) });
});

crmRouter.delete('/branches/:branchId', requirePortal('ADMIN'), requireSubmodule('registration:branches', 'registration:smes'), requireCapability('canDelete'), (req, res) => {
  const branchId = String(req.params.branchId);
  const db = getDb();
  const existing = db.prepare(`${BRANCH_SELECT} WHERE b.id=?`).get(branchId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Branch not found' });
    return;
  }
  if (db.prepare('SELECT 1 FROM employee_branch_assignments WHERE branch_id=?').get(branchId)) {
    return void res.status(409).json({ error: 'Reassign employees in Customer 360 before deleting this branch.' });
  }
  runInTx(db, () => {
    db.prepare(`DELETE FROM sme_branches WHERE id = ?`).run(branchId);
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', ?, 'BRANCH_DELETED', 'SME_BRANCH', ?, ?, 'Removed SME branch / operating site', ?)`
    ).run(newId('aud'), existing.sme_id, req.auth!.userId, req.auth!.role, existing.sme_id, branchId, JSON.stringify({ branchName: existing.branch_name }), nowNairobiISO());
  });
  res.json({ deleted: true });
});

crmRouter.post('/smes/:id/directors', requirePortal('ADMIN'), requireSubmodule('registration:branches', 'registration:smes'), requireCapability('canAdd'), (req, res) => {
  const smeId = String(req.params.id);
  const b = req.body as {
    fullName: string;
    nationalId: string;
    capacity: 'DIRECTOR' | 'BENEFICIAL_OWNER' | 'SIGNATORY' | 'GUARANTOR';
    ownershipPct?: number;
    phone?: string;
    email?: string;
    verified?: boolean;
  };
  if (!b.fullName || !b.nationalId || !b.capacity) {
    res.status(400).json({ error: 'fullName, nationalId, and capacity are required' });
    return;
  }
  const db = getDb();
  if (!db.prepare(`SELECT id FROM smes WHERE id = ?`).get(smeId)) {
    res.status(404).json({ error: 'SME not found' });
    return;
  }
  const id = newId('dir');
  db.prepare(
    `INSERT INTO directors_signatories (id, sme_id, full_name, national_id, capacity, ownership_pct, phone, email, status, verified)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`
  ).run(id, smeId, b.fullName, b.nationalId, b.capacity, b.ownershipPct ?? 0, b.phone || null, b.email || null, b.verified ? 1 : 0);
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', ?, 'DIRECTOR_ADDED', 'DIRECTOR_SIGNATORY', ?, ?, 'Added SME director / signatory', ?)`
  ).run(newId('aud'), smeId, req.auth!.userId, req.auth!.role, smeId, id, JSON.stringify({ fullName: b.fullName, capacity: b.capacity }), nowNairobiISO());
  res.status(201).json({ director: db.prepare(`SELECT * FROM directors_signatories WHERE id = ?`).get(id) });
});

crmRouter.patch('/directors/:directorId/pin', requirePortal('ADMIN'), requireSubmodule('registration:smes'), requireCapability('canEdit'),(req,res)=>{
  const db=getDb(),id=String(req.params.directorId);
  const director=db.prepare("SELECT sme_id FROM directors_signatories WHERE id=? AND capacity='DIRECTOR'").get(id);
  if(!director)return void res.status(404).json({error:'Director not found.'});
  const pin=String(req.body.kraPin||'').trim().toUpperCase();
  if(!/^[A-Z][0-9]{9}[A-Z]$/.test(pin))return void res.status(400).json({error:'Check the director KRA PIN.'});
  const actor=req.auth!,now=nowNairobiISO();
  runInTx(db,()=>{
    db.prepare('INSERT OR REPLACE INTO director_tax_pins(director_id,kra_pin,recorded_by,recorded_at) VALUES(?,?,?,?)').run(id,pin,actor.userId,now);
    db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,reason,created_at)
      VALUES(?,?,?,?,'ADMIN',?,'DIRECTOR_PIN_UPDATED','DIRECTOR_SIGNATORY',?,'Recorded director tax identifier',?)`)
      .run(newId('aud'),director.sme_id,actor.userId,actor.role,director.sme_id,id,now);
  });
  res.json({saved:true});
});

crmRouter.patch('/directors/:directorId', requirePortal('ADMIN'), requireSubmodule('registration:branches', 'registration:smes'), requireCapability('canEdit'), (req, res) => {
  const directorId = String(req.params.directorId);
  const b = req.body as {
    fullName?: string;
    nationalId?: string;
    capacity?: string;
    ownershipPct?: number;
    phone?: string;
    email?: string;
    verified?: boolean;
    status?: string;
  };
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM directors_signatories WHERE id = ?`).get(directorId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Director / signatory not found' });
    return;
  }
  db.prepare(
    `UPDATE directors_signatories SET full_name = ?, national_id = ?, capacity = ?, ownership_pct = ?, phone = ?, email = ?, verified = ?, status = ? WHERE id = ?`
  ).run(
    b.fullName ?? existing.full_name,
    // A masked value echoed back by the UI must never replace the stored ID.
    typeof b.nationalId === 'string' && b.nationalId.trim() && !isMaskedNationalId(b.nationalId) ? b.nationalId.trim() : existing.national_id,
    b.capacity ?? existing.capacity,
    b.ownershipPct ?? existing.ownership_pct,
    b.phone !== undefined ? b.phone : existing.phone,
    b.email !== undefined ? b.email : existing.email,
    b.verified !== undefined ? (b.verified ? 1 : 0) : existing.verified,
    b.status ?? existing.status ?? 'ACTIVE',
    directorId
  );
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', ?, 'DIRECTOR_UPDATED', 'DIRECTOR_SIGNATORY', ?, ?, 'Updated SME director / signatory', ?)`
  ).run(newId('aud'), existing.sme_id, req.auth!.userId, req.auth!.role, existing.sme_id, directorId, JSON.stringify(b), nowNairobiISO());
  res.json({ director: db.prepare(`SELECT * FROM directors_signatories WHERE id = ?`).get(directorId) });
});

crmRouter.delete('/directors/:directorId', requirePortal('ADMIN'), requireSubmodule('registration:branches', 'registration:smes'), requireCapability('canDelete'), (req, res) => {
  const directorId = String(req.params.directorId);
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM directors_signatories WHERE id = ?`).get(directorId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Director / signatory not found' });
    return;
  }
  db.prepare(`DELETE FROM directors_signatories WHERE id = ?`).run(directorId);
  db.prepare(
    `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, reason, created_at)
     VALUES (?, ?, ?, ?, 'ADMIN', ?, 'DIRECTOR_DELETED', 'DIRECTOR_SIGNATORY', ?, ?, 'Removed SME director / signatory', ?)`
  ).run(newId('aud'), existing.sme_id, req.auth!.userId, req.auth!.role, existing.sme_id, directorId, JSON.stringify({ fullName: existing.full_name }), nowNairobiISO());
  res.json({ deleted: true });
});

// KYC & Documents
crmRouter.get('/kyc', requirePortal('ADMIN', 'CLIENT', 'SME'), (req, res) => {
  const db = getDb();
  if (req.auth!.portal === 'CLIENT') {
    const owner = clientOwner(req.auth!);
    const docs = db
      .prepare(`SELECT d.*, f.sha256 FROM documents d LEFT JOIN kyc_document_files f ON f.document_id=d.id WHERE d.subject_type = ? AND d.subject_id = ? ORDER BY d.created_at DESC, d.version DESC`)
      .all(owner.type, owner.id);
    const checks = db
      .prepare(`SELECT * FROM verification_checks WHERE subject_type = ? AND subject_id = ? AND provider <> 'SANCTIONS'`)
      .all(owner.type, owner.id);
    const profile = owner.type==='SME'
      ? db.prepare(`SELECT id,legal_name AS full_name,trading_name,registration_number,sector AS business_activity,
          primary_contact_phone AS phone,kra_pin,kyb_status AS kyc_status,risk_grade AS risk_rating
          FROM smes WHERE id=?`).get(owner.id)
      : db.prepare('SELECT * FROM individual_customers WHERE id=?').get(owner.id);
    res.json({ profile, documents: docs, checks });
    return;
  }
  if (req.auth!.portal === 'SME') {
    const docs = db
      .prepare(`SELECT * FROM documents WHERE subject_type = 'SME' AND subject_id = ?`)
      .all(req.auth!.smeId || '');
    const checks = db
      .prepare(`SELECT * FROM verification_checks WHERE subject_type = 'SME' AND subject_id = ? AND provider <> 'SANCTIONS'`)
      .all(req.auth!.smeId || '');
    res.json({ documents: docs, checks });
    return;
  }
  if (!isSubmoduleAllowed(req.auth!.access, 'kyc:verification', 'kyc:documents', 'kyc:compliance', 'registration:customer360')) {
    res.status(403).json({ error: 'Access denied: your role is not permitted to access KYC & Compliance submodules.' });
    return;
  }
  const documents = db
    .prepare(
      `SELECT d.*, (SELECT f.sha256 FROM kyc_document_files f WHERE f.document_id=d.id) AS sha256,
         CASE
           WHEN d.subject_type = 'SME' THEN (SELECT s.legal_name FROM smes s WHERE s.id = d.subject_id)
           WHEN d.subject_type = 'INDIVIDUAL' THEN (SELECT ic.full_name FROM individual_customers ic WHERE ic.id = d.subject_id)
           ELSE d.subject_id
         END AS subject_name
       FROM documents d
       ORDER BY d.created_at DESC`
    )
    .all();
  const checks = db
    .prepare(
      `SELECT vc.*,
         CASE
           WHEN vc.subject_type = 'SME' THEN (SELECT s.legal_name FROM smes s WHERE s.id = vc.subject_id)
           WHEN vc.subject_type = 'INDIVIDUAL' THEN (SELECT ic.full_name FROM individual_customers ic WHERE ic.id = vc.subject_id)
           ELSE vc.subject_id
         END AS subject_name
       FROM verification_checks vc
       ORDER BY vc.checked_at DESC`
    )
    .all();
  const smes = db
    .prepare(
      `SELECT id, legal_name, registration_number, kra_pin, sector, is_isp_telecom, kyb_status, risk_grade, relationship_manager, status
       FROM smes ORDER BY legal_name ASC`
    )
    .all();
  const individuals = db
    .prepare(
      `SELECT id, full_name, national_id, phone, kra_pin, business_activity, kyc_status, risk_rating, relationship_manager, status
       FROM individual_customers ORDER BY full_name ASC`
    )
    .all();
  res.json({ documents, checks, smes, individuals });
});

crmRouter.get('/kyc/documents/:id/original', requirePortal('ADMIN', 'CLIENT', 'SME'), (req, res) => {
  const db = getDb();
  const doc = db.prepare('SELECT subject_type, subject_id FROM documents WHERE id=?').get(String(req.params.id));
  if (req.auth!.portal === 'ADMIN' && !isSubmoduleAllowed(req.auth!.access, 'kyc:documents', 'kyc:verification', 'registration:customer360')) {
    return void res.status(403).json({error: 'Document access denied.'});
  }
  if (!doc || (req.auth!.portal === 'SME' && (!req.auth!.access.capabilities.canView || doc.subject_type !== 'SME' || doc.subject_id !== req.auth!.smeId)) ||
      (req.auth!.portal === 'CLIENT' && (!ownsClientRecord(req.auth!, doc.subject_type, doc.subject_id)))) {
    return void res.status(404).json({error: 'Document unavailable.'});
  }
  const original = db.prepare('SELECT content, sha256 FROM kyc_document_files WHERE document_id=?').get(String(req.params.id));
  if (!original) return void res.status(404).json({error: 'No original file is recorded.'});
  const bytes = Buffer.from(original.content as Uint8Array);
  if (createHash('sha256').update(bytes).digest('hex') !== original.sha256) return void res.status(409).json({error:'Original file integrity check failed.'});
  res.set({'Cache-Control':'private, no-store','Content-Disposition':'attachment','X-Content-Type-Options':'nosniff'}).type('application/octet-stream').send(bytes);
});

crmRouter.post('/kyc/documents', requirePortal('ADMIN', 'CLIENT', 'SME'), async (req, res) => {
  if (req.auth!.portal === 'SME' && !req.auth!.access.capabilities.canAdd) return void res.status(403).json({ error: 'Your role cannot upload documents.' });
  if (
    req.auth!.portal === 'ADMIN' &&
    !capabilityIn(req.auth!.access, 'canAdd', 'kyc:documents', 'kyc:verification', 'registration:customer360')
  ) {
    res.status(403).json({ error: 'Access denied: your role is not permitted to upload KYC documents.' });
    return;
  }
  const { subjectType, subjectId, docType, title, fileName, expiryDate } = req.body as {
    subjectType?: string;
    subjectId?: string;
    docType: string;
    title: string;
    fileName: string;
    expiryDate?: string;
  };
  if (typeof docType !== 'string' || !docType.trim() || typeof title !== 'string' || !title.trim() || typeof fileName !== 'string' || !fileName.trim()) {
    res.status(400).json({ error: 'docType, title, and fileName are required' });
    return;
  }
  if (!/^[A-Z0-9_]{2,60}$/.test(docType) || title.length > 200) return void res.status(400).json({ error: 'Choose a document type and a title of up to 200 characters.' });
  if (!/\.(pdf|docx?|xlsx?|csv|txt|jpe?g|png|webp)$/i.test(fileName.trim())) return void res.status(400).json({ error: 'Upload a PDF, Word, Excel, CSV, JPG or PNG file.' });
  if (expiryDate) {
    const day = typeof expiryDate === 'string' && /^\d{4}-\d\d-\d\d$/.test(expiryDate) ? new Date(expiryDate + 'T00:00:00Z') : null;
    if (!day || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== expiryDate) return void res.status(400).json({ error: 'Enter a valid expiry date.' });
    if (req.auth!.portal !== 'ADMIN' && expiryDate < todayNairobiISO()) return void res.status(400).json({ error: 'This document has expired. Upload a current one.' });
  } else if (req.auth!.portal === 'CLIENT' && docType === 'CR12_OWNERSHIP') {
    return void res.status(400).json({ error: 'Enter the date the CR12 was issued.' });
  }
  const resolvedType =
    req.auth!.portal === 'CLIENT' ? clientOwner(req.auth!).type : req.auth!.portal === 'SME' ? 'SME' : subjectType || 'SME';
  const resolvedId =
    req.auth!.portal === 'CLIENT'
      ? clientOwner(req.auth!).id
      : req.auth!.portal === 'SME'
      ? req.auth!.smeId!
      : subjectId?.trim();
  if (!resolvedId) {
    res.status(400).json({ error: 'subjectId is required' });
    return;
  }

  const db = getDb();
  if (resolvedType === 'SME' && !db.prepare(`SELECT id FROM smes WHERE id = ?`).get(resolvedId)) {
    res.status(404).json({ error: 'SME customer not found' });
    return;
  }
  if (resolvedType === 'INDIVIDUAL' && !db.prepare(`SELECT id FROM individual_customers WHERE id = ?`).get(resolvedId)) {
    res.status(404).json({ error: 'Individual customer not found' });
    return;
  }

  const encoded = req.body.contentBase64;
  const maxBytes = MAX_UPLOAD_BYTES;
  let bytes: Buffer | null = null;
  let compressedFrom: { bytes: number; sha256: string } | undefined;
  // Every portal must attach the original: a document nobody can open cannot be verified.
  {
    if (typeof encoded !== 'string' || !encoded || Buffer.byteLength(encoded, 'base64') > maxBytes) {
      return void res.status(400).json({error:`Select a non-empty original file of up to ${MAX_UPLOAD_MB} MB.`});
    }
    bytes = Buffer.from(encoded,'base64');
    if (!bytes.length || encoded.length % 4 || Buffer.byteLength(encoded, 'base64') !== bytes.length) {
      return void res.status(400).json({error:'Invalid original file content.'});
    }
    ({ bytes, compressedFrom } = await compressUpload(bytes));
  }
  const sha256 = bytes ? createHash('sha256').update(bytes).digest('hex') : null;
  const document = runInTx(db, () => {
    const safeFileName = safeUploadName(fileName, 'document.pdf');
    const id = newId('doc');
    const prev = db
      .prepare(
        `SELECT COALESCE(MAX(version), 0) AS max_ver FROM documents WHERE subject_type = ? AND subject_id = ? AND doc_type = ?`
      )
      .get(resolvedType, resolvedId, docType) as { max_ver: number };
    const nextVersion = Number(prev?.max_ver || 0) + 1;
    const now = nowNairobiISO();

    db.prepare(
      `INSERT INTO documents (id, subject_type, subject_id, doc_type, title, file_name, status, expiry_date, version, uploaded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?)`
    ).run(
      id,
      resolvedType,
      resolvedId,
      docType,
      title.trim(),
      safeFileName,
      expiryDate || null,
      nextVersion,
      req.auth!.userId,
      now
    );
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'KYC_DOCUMENT_UPLOADED', 'DOCUMENT', ?, ?, 'Uploaded versioned KYC/KYB evidence', ?)`
    ).run(
      newId('aud'),
      resolvedId,
      req.auth!.userId,
      req.auth!.role,
      req.auth!.portal,
      resolvedType === 'SME' ? resolvedId : null,
      id,
      JSON.stringify({ subjectType: resolvedType, subjectId: resolvedId, sha256, docType, fileName: safeFileName, version: nextVersion, compressedFrom }),
      now
    );
    if (bytes) db.prepare('INSERT INTO kyc_document_files(document_id, sha256, content) VALUES(?,?,?)').run(id,sha256,bytes);
    return {...db.prepare('SELECT * FROM documents WHERE id=?').get(id), sha256};
  });
  res.status(201).json({document});
});

crmRouter.post('/kyc/documents/:id/verify', requirePortal('ADMIN'), approvalAccess('kyc', 'canApprove', 'kyc:documents', 'kyc:verification', 'registration:customer360'), (req, res) => {
  const docId = String(req.params.id);
  const { status, notes } = req.body as { status?: string; notes?: string };
  const allowedStatuses = new Set(['VERIFIED', 'REJECTED', 'EXPIRED', 'PENDING']);
  if (!status || !allowedStatuses.has(status)) {
    res.status(400).json({ error: 'Valid status (VERIFIED, REJECTED, EXPIRED, PENDING) is required' });
    return;
  }
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM documents WHERE id = ?`).get(docId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Document not found' });
    return;
  }
  if ((existing.subject_type === 'SME' || existing.subject_type === 'INDIVIDUAL') && status === 'VERIFIED') {
    const file = db.prepare('SELECT content, sha256 FROM kyc_document_files WHERE document_id=?').get(docId);
    if (!file || createHash('sha256').update(file.content as Uint8Array).digest('hex') !== file.sha256) {
      return void res.status(409).json({error:'Attach an intact original file before verifying this document.'});
    }
  }
  if (existing.subject_type === 'COLLATERAL' && status === 'VERIFIED' &&
      !db.prepare('SELECT 1 FROM collateral_document_files WHERE document_id=?').get(docId)) {
    res.status(400).json({ error: 'This is a filename record. Attach the evidence file for verification.' });
    return;
  }
  if (status === 'REJECTED' && notes !== undefined && !notes.trim()) {
    res.status(400).json({ error: 'Rejection reason notes cannot be blank when rejecting a document' });
    return;
  }
  const now = nowNairobiISO();
  runInTx(db, () => {
    db.prepare(`UPDATE documents SET status = ?, verified_by = ?, notes = COALESCE(?, notes) WHERE id = ?`).run(
      status,
      req.auth!.userId,
      notes?.trim() || null,
      docId
    );
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', ?, 'KYC_DOCUMENT_VERIFIED', 'DOCUMENT', ?, ?, ?, ?, ?)`
    ).run(
      newId('aud'),
      existing.subject_id,
      req.auth!.userId,
      req.auth!.role,
      existing.subject_type === 'SME' ? existing.subject_id : null,
      docId,
      JSON.stringify({ status: existing.status }),
      JSON.stringify({ status, notes: notes?.trim() || existing.notes || null }),
      notes?.trim() || `Marked document ${status}`,
      now
    );
  });
  res.json({ document: db.prepare(`SELECT * FROM documents WHERE id = ?`).get(docId) });
});

crmRouter.post('/kyc/verify-external', requirePortal('ADMIN'), requireSubmodule('kyc:verification', 'kyc:compliance'), requireCapability('canApprove'), (req, res) => {
  const { subjectType, subjectId, provider, referenceNo, resultStatus, summary } = req.body as {
    subjectType: 'INDIVIDUAL' | 'SME';
    subjectId: string;
    provider: 'IPRS_ID' | 'KRA_PIN' | 'BRS_CR12' | 'CRB_METROPOLE' | 'SANCTIONS';
    referenceNo?: string;
    resultStatus?: 'MATCHED' | 'MISMATCH' | 'PENDING' | 'UNAVAILABLE';
    summary?: string;
  };
  if (!subjectType || !subjectId || !provider) {
    res.status(400).json({ error: 'subjectType, subjectId, and provider are required' });
    return;
  }
  const db = getDb();
  if (subjectType === 'SME' && !db.prepare(`SELECT id FROM smes WHERE id = ?`).get(subjectId)) {
    res.status(404).json({ error: 'SME customer not found' });
    return;
  }
  if (subjectType === 'INDIVIDUAL' && !db.prepare(`SELECT id FROM individual_customers WHERE id = ?`).get(subjectId)) {
    res.status(404).json({ error: 'Individual customer not found' });
    return;
  }
  const id = newId('chk');
  const finalStatus = resultStatus ?? 'PENDING';
  if (!['SME', 'INDIVIDUAL'].includes(subjectType) || !['IPRS_ID','KRA_PIN','BRS_CR12','CRB_METROPOLE','SANCTIONS'].includes(provider)
      || !['MATCHED','MISMATCH','PENDING','UNAVAILABLE'].includes(finalStatus)) {
    res.status(400).json({ error: 'Invalid subject, provider or verification result' });
    return;
  }
  if (finalStatus !== 'PENDING' && !(typeof referenceNo === 'string' && referenceNo.trim() && typeof summary === 'string' && summary.trim())) {
    res.status(400).json({ error: 'A provider reference and evidence summary are required to record a result' });
    return;
  }
  const findings = req.body.crbFindings;
  if (findings !== undefined && (provider !== 'CRB_METROPOLE' || finalStatus !== 'MATCHED' || !validCrbFindings(findings))) {
    res.status(400).json({ error: 'Verified CRB findings require a matched bureau check and all six report findings.' });
    return;
  }
  const ref = referenceNo || `${provider.slice(0, 3)}-${Date.now().toString(36).toUpperCase()}`;
  const defaultSummary = 'Awaiting external evidence.';
  const now = nowNairobiISO();
  runInTx(db, () => {
    db.prepare(
      `INSERT INTO verification_checks (id, subject_type, subject_id, provider, reference_no, result_status, summary, checked_by, checked_at, findings_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      subjectType,
      subjectId,
      provider,
      ref,
      finalStatus,
      summary || defaultSummary,
      req.auth!.userId,
      now,
      findings ? JSON.stringify(findings) : null
    );
    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', ?, 'KYC_EXTERNAL_CHECK', 'VERIFICATION_CHECK', ?, ?, ?, ?)`
    ).run(
      newId('aud'),
      subjectId,
      req.auth!.userId,
      req.auth!.role,
      subjectType === 'SME' ? subjectId : null,
      id,
      JSON.stringify({ subjectType, subjectId, provider, resultStatus: finalStatus, referenceNo: ref }),
      `Recorded ${provider} verification status: ${finalStatus}`,
      now
    );
  });
  res.status(201).json({ check: db.prepare(`SELECT * FROM verification_checks WHERE id = ?`).get(id) });
});
