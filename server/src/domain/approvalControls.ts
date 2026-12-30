import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../db/index.js';
import { nowNairobiISO } from './money.js';

/**
 * Every action that needs approval, as listed in Settings → Approval Rules.
 * A Super Admin sets how many different approvers each one needs (1–3) and,
 * when only one is needed, whether the person who started it may approve it.
 * Defaults keep the stricter rule: one approver who is not the initiator.
 */
export const APPROVAL_ACTIONS = [
  { key: 'EMPLOYER_LIMIT', label: 'Employer and employee credit limits', module: 'Credit' },
  { key: 'PORTAL_REGISTRATION', label: 'Company registration and portal access', module: 'CRM' },
  { key: 'CREDIT_DECISION', label: 'Credit application approval', module: 'Credit' },
  { key: 'PRODUCT_PRICING', label: 'Product added, edited or deleted', module: 'Credit' },
  { key: 'PAYROLL_BATCH_RELEASE', label: 'Employer payroll batch release', module: 'External Payroll' },
  { key: 'CHEQUE_CLEAR', label: 'Cheque clearing', module: 'Payments' },
  { key: 'COMMISSION_APPROVAL', label: 'Affiliate commission approval and payout', module: 'Payments / Affiliates' },
  { key: 'REFERRAL_APPROVAL', label: 'Referral attribution approval', module: 'Affiliates' },
  { key: 'PARTNER_PAYOUT_CHANGE', label: 'Partner payout account or retainer change', module: 'Affiliates' },
  { key: 'KYC_VERIFY', label: 'KYC document verification', module: 'CRM' },
  { key: 'RISK_DOC_VERIFY', label: 'Credit risk document verification', module: 'Credit' },
  { key: 'COLLATERAL_EARLY_RELEASE', label: 'Early collateral release', module: 'Collateral' },
  { key: 'MANUAL_JOURNAL', label: 'Manual journal posting', module: 'Accounting' },
  { key: 'PERIOD_REOPEN', label: 'Reopening a closed accounting period', module: 'Accounting' },
  { key: 'STAFF_PAY_CHANGE', label: 'Staff salary or payout account change', module: 'Internal Payroll' },
  { key: 'BULK_MESSAGE', label: 'Bulk message to customers', module: 'Support' },
  // Defaults to one person (the initiator) so existing behaviour is kept until a Super Admin tightens it.
  { key: 'COLLATERAL_REVALUATION', label: 'Collateral revaluation', module: 'Collateral', defaultAllowInitiator: true },
  { key: 'RATES_RULES_CHANGE', label: 'Rates & Rules change (salary advance fee, CRB notice days, affiliate default)', module: 'Settings', defaultAllowInitiator: true },
] as const;
export type ApprovalActionKey = (typeof APPROVAL_ACTIONS)[number]['key'];
export const MAX_APPROVERS = 3;

export type ApprovalControl = { key: ApprovalActionKey; approvers: number; allowInitiator: boolean; changedBy: string | null; changedAt: string | null };

export function approvalControl(db: DatabaseSync, key: ApprovalActionKey): ApprovalControl {
  const row = db.prepare('SELECT approvers, allow_initiator, changed_by_name, changed_at FROM approval_controls WHERE action_key=?').get(key) as
    | { approvers: number; allow_initiator: number; changed_by_name: string; changed_at: string }
    | undefined;
  const approvers = Math.min(MAX_APPROVERS, Math.max(1, Number(row?.approvers ?? 1)));
  const action = APPROVAL_ACTIONS.find((a) => a.key === key) as { defaultAllowInitiator?: boolean } | undefined;
  const defaultAllow = action?.defaultAllowInitiator ? 1 : 0;
  return { key, approvers, allowInitiator: approvers === 1 && Number(row?.allow_initiator ?? defaultAllow) === 1, changedBy: row?.changed_by_name ?? null, changedAt: row?.changed_at ?? null };
}

/** Who may not send a payroll: the employer's approver, and its preparer unless Approval Rules lets them. */
export function payrollReleaseBlocked(db: DatabaseSync, batch: { prepared_by?: unknown; approved_by_sme?: unknown }, userId: string): string | null {
  if (batch.approved_by_sme === userId) return 'You approved this payroll for the employer. An independent checker in Main must send it.';
  if (batch.prepared_by === userId && !approvalControl(db, 'PAYROLL_BATCH_RELEASE').allowInitiator) return 'You prepared this payroll. An independent checker in Main must send it.';
  return null;
}

export function listApprovalControls(db: DatabaseSync) {
  return APPROVAL_ACTIONS.map((a) => ({ ...a, ...approvalControl(db, a.key) }));
}

type Actor = { userId: string; fullName: string; role?: string };
export type ApprovalOutcome =
  | { kind: 'forbidden'; error: string }
  | { kind: 'conflict'; error: string }
  | { kind: 'pending'; signed: number; required: number; message: string; commit: () => void }
  | { kind: 'final'; signed: number; required: number; commit: () => void };

const isMaker = (maker: string | null | undefined, a: Actor) => Boolean(maker) && (maker === a.userId || maker === a.fullName);

/**
 * Decides whether this approver's signature completes the approval.
 * `proposal` is what is being approved; every signer must approve the same thing.
 * Call `commit()` inside the same transaction that applies the change (final) or records the signature (pending).
 */
export function evaluateApproval(db: DatabaseSync, key: ApprovalActionKey, recordId: string, a: Actor, maker: string | null | undefined, proposal: unknown = {}): ApprovalOutcome {
  const control = approvalControl(db, key);
  const fingerprint = createHash('sha256').update(JSON.stringify(proposal ?? {})).digest('hex');
  if (isMaker(maker, a) && !control.allowInitiator) {
    return { kind: 'forbidden', error: 'You started this yourself. A different approver must approve it.' };
  }
  const prior = db.prepare('SELECT actor, fingerprint FROM approval_signatures WHERE action_key=? AND record_id=? ORDER BY signed_at, rowid').all(key, recordId) as
    Array<{ actor: string; fingerprint: string }>;
  if (prior.some((s) => s.actor === a.userId)) return { kind: 'forbidden', error: 'You already approved this. Another approver must sign next.' };
  if (prior.some((s) => s.fingerprint !== fingerprint)) return { kind: 'conflict', error: 'This differs from what earlier approvers signed. Reject it and start again, or approve the same details.' };
  const signed = prior.length + 1;
  const commit = () => {
    db.prepare('INSERT INTO approval_signatures (id, action_key, record_id, actor, actor_name, fingerprint, signed_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(newId('asig'), key, recordId, a.userId, a.fullName, fingerprint, nowNairobiISO());
  };
  if (signed < control.approvers) {
    return { kind: 'pending', signed, required: control.approvers, commit,
      message: `Approval ${signed} of ${control.approvers} recorded. ${control.approvers - signed} more approver${control.approvers - signed === 1 ? '' : 's'} needed.` };
  }
  return { kind: 'final', signed, required: control.approvers, commit };
}

/** Drops partial signatures once a record is decided, rejected or withdrawn. */
export function clearApprovalSignatures(db: DatabaseSync, key: ApprovalActionKey, recordId: string) {
  db.prepare('DELETE FROM approval_signatures WHERE action_key=? AND record_id=?').run(key, recordId);
}

export function approvalSignatures(db: DatabaseSync, key: ApprovalActionKey, recordId: string) {
  return db.prepare('SELECT actor, actor_name, signed_at FROM approval_signatures WHERE action_key=? AND record_id=? ORDER BY signed_at, rowid').all(key, recordId) as
    Array<{ actor: string; actor_name: string; signed_at: string }>;
}

/** True when this user may still sign: not already signed, and not the initiator unless the rule allows it. */
export function canSignApproval(db: DatabaseSync, key: ApprovalActionKey, recordId: string, userId: string, maker: string | null | undefined, fullName = '') {
  const control = approvalControl(db, key);
  if (!control.allowInitiator && Boolean(maker) && (maker === userId || maker === fullName)) return false;
  return !db.prepare('SELECT 1 FROM approval_signatures WHERE action_key=? AND record_id=? AND actor=?').get(key, recordId, userId);
}

export type DecisionGate =
  | { respond: { status: number; body: Record<string, unknown> } }
  | { proceed: () => void; signers: string[] };

/**
 * One call for request-style approvals (APPROVE / REJECT on a pending request).
 * - REJECT: refused for the initiator unless the rule lets them approve; clears partial signatures.
 * - APPROVE short of the required count: records this signature and answers 202.
 * - Final APPROVE: `proceed()` clears signatures; call it inside the transaction that applies the change.
 * `signers` lists earlier approvers' names for the audit trail.
 */
export function gateDecision(db: DatabaseSync, key: ApprovalActionKey, recordId: string, a: Actor & { role?: string },
    maker: string | null | undefined, decision: 'APPROVE' | 'REJECT', proposal: unknown = {}): DecisionGate {
  const control = approvalControl(db, key);
  if (decision === 'REJECT') {
    if (isMaker(maker, a) && !control.allowInitiator) return { respond: { status: 403, body: { error: 'You started this yourself. A different approver must decide it.' } } };
    return { proceed: () => clearApprovalSignatures(db, key, recordId), signers: [] };
  }
  const outcome = evaluateApproval(db, key, recordId, a, maker, proposal);
  if (outcome.kind === 'forbidden') return { respond: { status: 403, body: { error: outcome.error } } };
  if (outcome.kind === 'conflict') return { respond: { status: 409, body: { error: outcome.error } } };
  if (outcome.kind === 'pending') {
    outcome.commit();
    db.prepare(`INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, action, entity_type, entity_id, after_json, reason, created_at)
      VALUES (?, ?, ?, ?, 'ADMIN', 'APPROVAL_SIGNED', 'APPROVAL_CONTROL', ?, ?, ?, ?)`).run(newId('aud'), recordId, a.userId, a.role || 'ADMIN', recordId,
      JSON.stringify({ action: key, signed: outcome.signed, required: outcome.required }), outcome.message, nowNairobiISO());
    return { respond: { status: 202, body: { pendingApproval: true, signed: outcome.signed, required: outcome.required, message: outcome.message } } };
  }
  const signers = approvalSignatures(db, key, recordId).map((s) => s.actor_name);
  return { proceed: () => clearApprovalSignatures(db, key, recordId), signers };
}
