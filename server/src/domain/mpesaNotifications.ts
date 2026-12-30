import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../db/index.js';
import { kesToCents, nowNairobiISO } from './money.js';

/** An all-number account typed as "8000 0015" or "8000-0015" is still account 80000015. */
export function typedAccount(ref: unknown): string {
  const text = String(ref ?? '').trim();
  return /^\d[\d\s.-]*$/.test(text) ? text.replace(/\D/g, '') : text;
}

/** Safaricom reports a prompt payment twice: as the prompt's result and as a Paybill payment. True when the first already recorded it. */
export function paidByPrompt(db: DatabaseSync, code: string, amountKes: number): boolean {
  return !!db.prepare("SELECT 1 FROM mpesa_stk_requests WHERE status='COMPLETED' AND upper(trim(mpesa_receipt_no))=? AND amount_cents=?")
    .get(code.trim().toUpperCase(), Math.round(amountKes * 100));
}

/**
 * Keeps a short record of every Paybill notification that reaches the site, so a refused or failed one can be
 * seen. Anyone can call a public address, so nothing they sent is kept unless the secret code was right.
 */
export function logPaybillNotification(db: DatabaseSync, kind: 'VALIDATION' | 'CONFIRMATION', status: number, answer: any, body: any) {
  const genuine = ![403, 503].includes(status);
  const code = String(body?.TransID || '').trim().toUpperCase().slice(0, 40);
  let outcome = 'REFUSED', reason = '';
  if (!genuine) reason = status === 403 ? 'The secret code in the address was missing or wrong.' : 'Paybill notifications are not switched on.';
  else if (status !== 200 || answer?.ResultCode !== 0) { outcome = 'FAILED'; reason = String(answer?.error || answer?.ResultDesc || 'Not accepted.').slice(0, 200); }
  else if (kind === 'VALIDATION') outcome = 'CHECKED';
  else {
    const row = db.prepare('SELECT allocation_status FROM mpesa_c2b_transactions WHERE UPPER(trans_id)=?').get(code);
    outcome = row?.allocation_status === 'ALLOCATED' || (!row && paidByPrompt(db, code, Number(body?.TransAmount))) ? 'CREDITED' : 'WAITING';
  }
  const amount = Number(body?.TransAmount);
  db.prepare('INSERT INTO mpesa_notifications(id,kind,outcome,reason,trans_id,amount_cents,account_ref,created_at) VALUES(?,?,?,?,?,?,?,?)').run(
    newId('mpn'), kind, outcome, reason || null, genuine ? code || null : null,
    genuine && Number.isFinite(amount) && amount > 0 && amount < 1e9 ? kesToCents(amount) : null,
    genuine ? String(body?.BillRefNumber || '').slice(0, 40) || null : null, nowNairobiISO());
  // Strangers' calls are limited separately, so they can never push out real ones.
  const same = genuine ? "outcome<>'REFUSED'" : "outcome='REFUSED'";
  db.prepare(`DELETE FROM mpesa_notifications WHERE ${same} AND rowid NOT IN (SELECT rowid FROM mpesa_notifications WHERE ${same} ORDER BY rowid DESC LIMIT ${genuine ? 1000 : 50})`).run();
}

export function paybillNotifications(db: DatabaseSync) {
  return {
    last: db.prepare("SELECT max(created_at) at FROM mpesa_notifications WHERE outcome<>'REFUSED'").get()!.at as string | null,
    lastRefused: db.prepare("SELECT max(created_at) at FROM mpesa_notifications WHERE outcome='REFUSED'").get()!.at as string | null,
    recent: db.prepare("SELECT kind,outcome,reason,trans_id,amount_cents,account_ref,created_at FROM mpesa_notifications WHERE outcome<>'REFUSED' ORDER BY rowid DESC LIMIT 10").all(),
  };
}
