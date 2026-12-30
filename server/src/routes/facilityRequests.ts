import { Router } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { getDb, newId, runInTx } from '../db/index.js';
import { clientOwner, ownsClientRecord } from '../domain/clientOwner.js';
import { REPAYMENT_TABS } from '../domain/approvalTasks.js';
import { capabilityIn, isSubmoduleAllowed } from '../domain/rbac.js';
import { loanPlan } from '../domain/instalments.js';
import { formatKes, kesToCents, nowNairobiISO, todayNairobiISO } from '../domain/money.js';
import { requireAuth, requireCapability, requirePortal, type AuthContext } from '../middleware/auth.js';

/**
 * What a borrower asks MKASH to act on: a payment they have already sent, or money from an approved credit line.
 * Nothing here moves a balance. Finance still records the receipt or the drawdown against a bank statement.
 */
type Facility = { id: string; facility_no: string; obligor_type: string; obligor_id: string; obligor_name: string; product_family: string;
  structure: string; status: string; approved_limit_cents: number; outstanding_principal_cents: number; accrued_interest_fees_cents: number; maturity_date: string | null };

const BORROWER_ROLES = new Set(['INDIVIDUAL_BORROWER', 'PRIMARY_OWNER', 'CLIENT_ADMIN', 'DIRECTOR', 'FINANCE_MANAGER']);

const SELECT = `SELECT r.*, f.facility_no, f.product_family, f.obligor_name, u.full_name AS submitted_by,
  CASE WHEN r.status='PENDING' AND r.kind='PAYMENT' THEN (SELECT p.receipt_no FROM payment_receipts p
    WHERE p.facility_id=r.facility_id AND p.channel=r.channel AND upper(trim(p.external_ref))=upper(r.reference) LIMIT 1) END AS receipt_no,
  CASE WHEN r.kind='PAYMENT' AND EXISTS(SELECT 1 FROM reconciliation_entries s WHERE s.direction='INBOUND' AND s.channel=r.channel
    AND upper(trim(s.statement_ref))=upper(r.reference)) THEN 1 ELSE 0 END AS on_statement
  FROM facility_requests r JOIN facilities f ON f.id=r.facility_id JOIN users u ON u.id=r.created_by`;

const shown = (rows: Array<Record<string, any>>): Array<Record<string, any>> => rows.map((r) => ({ ...r, status: r.receipt_no ? 'DONE' : r.status }));

function audit(db: DatabaseSync, a: AuthContext, action: string, id: string, fac: { facility_no: string; obligor_type: string; obligor_id: string }, after: object, reason: string) {
  db.prepare(`INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, after_json, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'FACILITY_REQUEST', ?, ?, ?, ?)`)
    .run(newId('aud'), fac.facility_no, a.userId, a.role, a.portal, fac.obligor_type === 'SME' ? fac.obligor_id : null, action, id, JSON.stringify(after), reason, nowNairobiISO());
}

/** Tells Finance about a payment that is not on an imported statement yet. The caller has checked who owns the facility. */
export function reportPayment(db: DatabaseSync, a: AuthContext, fac: Facility, p: { channel: string; reference: string; cents: number; date: string; note?: string | null }) {
  const owed = loanPlan(db, fac.id, p.date)?.payoffCents ?? fac.outstanding_principal_cents + fac.accrued_interest_fees_cents;
  if (p.cents > owed) return { status: 400, body: { error: `This is more than the ${formatKes(owed)} owed on ${fac.facility_no}. Check the amount.` } };
  return runInTx(db, () => {
    if (db.prepare("SELECT 1 FROM facility_requests WHERE kind='PAYMENT' AND channel=? AND reference=? AND status='PENDING'").get(p.channel, p.reference))
      return { status: 409, body: { error: 'You have already told us about this payment. Finance is confirming it.' } };
    const id = newId('freq');
    db.prepare(`INSERT INTO facility_requests(id,kind,facility_id,amount_cents,channel,reference,value_date,note,created_by,created_at)
      VALUES(?,'PAYMENT',?,?,?,?,?,?,?,?)`).run(id, fac.id, p.cents, p.channel, p.reference, p.date, p.note?.trim() || null, a.userId, nowNairobiISO());
    audit(db, a, 'PAYMENT_REPORTED', id, fac, { channel: p.channel, reference: p.reference, amountCents: p.cents, valueDate: p.date }, 'Borrower reported a payment');
    return { status: 202, body: { request: db.prepare(SELECT + ' WHERE r.id=?').get(id),
      message: 'Thank you. Finance will match this payment to the bank statement, then your balance will update.' } };
  });
}

/** Closes the borrower's request once the money it asked for has been drawn. */
export function completeDrawdownRequest(db: DatabaseSync, facilityId: string, cents: number, actor: string) {
  db.prepare(`UPDATE facility_requests SET status='DONE', decided_by=?, decided_at=? WHERE id=(SELECT id FROM facility_requests
    WHERE kind='DRAWDOWN' AND facility_id=? AND amount_cents=? AND status='PENDING' ORDER BY created_at, id LIMIT 1)`)
    .run(actor, nowNairobiISO(), facilityId, cents);
}

export const facilityRequestsRouter = Router();
facilityRequestsRouter.use(requireAuth, requirePortal('ADMIN', 'CLIENT'), requireCapability('canView'));

const sees = (a: AuthContext, family: string) => isSubmoduleAllowed(a.access, 'payments:inbound', 'loans:register', REPAYMENT_TABS[family] || 'loans:register');
const decides = (a: AuthContext, family: string) => !a.isPreview && capabilityIn(a.access, 'canPay', 'payments:inbound', 'loans:register', REPAYMENT_TABS[family] || 'loans:register');

facilityRequestsRouter.get('/', (req, res) => {
  const a = req.auth!, db = getDb();
  if (a.portal === 'CLIENT') {
    const owner = clientOwner(a);
    return void res.json({ requests: shown(db.prepare(SELECT + ' WHERE f.obligor_type=? AND f.obligor_id=? ORDER BY r.created_at DESC, r.rowid DESC LIMIT 100').all(owner.type, owner.id)) });
  }
  const rows = shown(db.prepare(SELECT + " WHERE r.status='PENDING' ORDER BY r.created_at, r.rowid").all());
  res.json({ requests: rows.filter((r) => r.status === 'PENDING' && sees(a, String(r.product_family))).map((r) => ({ ...r, canDecide: decides(a, String(r.product_family)) })) });
});

facilityRequestsRouter.post('/drawdown', requirePortal('CLIENT'), requireCapability('canAdd'), (req, res) => {
  const a = req.auth!, db = getDb();
  if (a.isPreview || !BORROWER_ROLES.has(a.role)) return void res.status(403).json({ error: 'Only the account owner, a client admin or the Finance Manager can request funds.' });
  const { facilityId, amountKes, note } = (req.body || {}) as { facilityId?: unknown; amountKes?: unknown; note?: unknown };
  if (typeof facilityId !== 'string' || typeof amountKes !== 'number' || !Number.isFinite(amountKes) || amountKes <= 0 ||
      (note !== undefined && (typeof note !== 'string' || note.length > 500))) return void res.status(400).json({ error: 'Enter an amount and, if you like, a note of up to 500 characters.' });
  const cents = kesToCents(amountKes);
  if (!Number.isSafeInteger(cents) || cents / 100 !== amountKes) return void res.status(400).json({ error: 'Enter an amount with at most two decimal places.' });
  const out = runInTx(db, () => {
    const fac = db.prepare('SELECT * FROM facilities WHERE id=?').get(facilityId) as Facility | undefined;
    if (!fac || !ownsClientRecord(a, fac.obligor_type, fac.obligor_id)) return { status: 404, body: { error: 'Facility not found.' } };
    if (fac.structure !== 'REVOLVING' || fac.product_family === 'PAYROLL_FINANCING') return { status: 400, body: { error: 'Only a revolving credit line can be drawn again. Apply for a new facility instead.' } };
    if (fac.status !== 'ACTIVE' || (fac.maturity_date && fac.maturity_date < todayNairobiISO()))
      return { status: 400, body: { error: 'This credit line is not open for new funds. Contact MKASH to renew it.' } };
    const asked = Number(db.prepare("SELECT COALESCE(SUM(amount_cents),0) n FROM facility_requests WHERE kind='DRAWDOWN' AND facility_id=? AND status='PENDING'").get(fac.id)!.n);
    const left = fac.approved_limit_cents - fac.outstanding_principal_cents - asked;
    if (cents > left) return { status: 400, body: { error: `You can request up to ${formatKes(Math.max(0, left))} on ${fac.facility_no}${asked ? ', after your pending requests' : ''}.` } };
    const id = newId('freq');
    db.prepare(`INSERT INTO facility_requests(id,kind,facility_id,amount_cents,note,created_by,created_at) VALUES(?,'DRAWDOWN',?,?,?,?,?)`)
      .run(id, fac.id, cents, typeof note === 'string' && note.trim() ? note.trim() : null, a.userId, nowNairobiISO());
    audit(db, a, 'DRAWDOWN_REQUESTED', id, fac, { amountCents: cents }, 'Borrower requested funds from an approved line');
    return { status: 201, body: { request: db.prepare(SELECT + ' WHERE r.id=?').get(id) } };
  });
  res.status(out.status).json(out.body);
});

// The borrower may take back a request; MKASH may decline it with a reason the borrower sees.
facilityRequestsRouter.post('/:id/close', (req, res) => {
  const a = req.auth!, db = getDb();
  const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
  if (a.isPreview) return void res.status(403).json({ error: 'Preview cannot change requests.' });
  if (note.length > 500) return void res.status(400).json({ error: 'Keep the reason under 500 characters.' });
  const out = runInTx(db, () => {
    const r = shown(db.prepare(SELECT + ' WHERE r.id=?').all(String(req.params.id)))[0] as Record<string, any> | undefined;
    const fac = r && (db.prepare('SELECT * FROM facilities WHERE id=?').get(String(r.facility_id)) as Facility);
    const mine = a.portal === 'CLIENT';
    if (!r || !fac || (mine ? !ownsClientRecord(a, fac.obligor_type, fac.obligor_id) : !sees(a, fac.product_family))) return { status: 404, body: { error: 'Request not found.' } };
    if (mine ? !BORROWER_ROLES.has(a.role) : !decides(a, fac.product_family)) return { status: 403, body: { error: 'Your role cannot change this request.' } };
    if (r.status !== 'PENDING') return { status: 409, body: { error: 'This request is already closed.' } };
    if (!mine && !note) return { status: 400, body: { error: 'Give a reason. The borrower will see it.' } };
    const status = mine ? 'WITHDRAWN' : 'DECLINED';
    db.prepare('UPDATE facility_requests SET status=?, decision_note=?, decided_by=?, decided_at=? WHERE id=?').run(status, note || null, a.userId, nowNairobiISO(), String(r.id));
    audit(db, a, 'FACILITY_REQUEST_' + status, String(r.id), fac, { status, note }, note || 'Taken back by the borrower');
    return { status: 200, body: { status } };
  });
  res.status(out.status).json(out.body);
});
