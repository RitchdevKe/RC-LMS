import type { DatabaseSync } from 'node:sqlite';
import { newId, runInTx } from '../db/index.js';
import { clearApprovalSignatures } from './approvalControls.js';
import { formatKes, nowNairobiISO } from './money.js';
import { getPayrollBatchDetails } from './payrollEngine.js';

/**
 * Lowers what an approved payroll pays, for example to test M-Pesa with a small amount.
 * Never above what the employer approved, and only while nobody has been paid. The rest of a salary
 * can be paid from another payroll, because a payroll may pay less than the confirmed salary.
 */
export function changePayrollAmounts(db: DatabaseSync, id: string, actor: { userId: string; role: string; portal: string }, input: { version?: unknown; amounts?: unknown }) {
  return runInTx(db, () => {
    const { batch: b, lines } = getPayrollBatchDetails(db, id);
    if (!b || !b.approved_by_sme || !['SME_APPROVED', 'RELEASE_PENDING'].includes(String(b.status))) throw Error('Amounts can be changed only after the employer approves and before anyone is paid.');
    if (b.version !== input.version) throw Error('This payroll changed. Close this window, open it again and check the amounts.');
    if (lines.some((l) => l.payout_status === 'PAID') || db.prepare(`SELECT 1 FROM payment_instructions p JOIN payroll_lines l ON l.id=p.source_id
        WHERE p.source_type='PAYROLL_LINE' AND l.batch_id=? AND p.status<>'FAILED'`).get(id)) throw Error('A salary in this payroll is already paid or being sent, so its amounts cannot change.');
    const amounts = input.amounts as Record<string, unknown>;
    if (!amounts || typeof amounts !== 'object' || Object.keys(amounts).length !== lines.length) throw Error('Enter an amount for each employee.');
    const changes: Array<{ line: string; from: number; to: number }> = [];
    for (const l of lines) {
      const cents = amounts[String(l.id)], approved = Number(l.approved_payout_cents ?? l.net_payout_cents);
      if (!Number.isSafeInteger(cents) || Number(cents) < 1000) throw Error(`Enter at least KES 10 for ${l.employee_name}.`);
      if (Number(cents) > approved) throw Error(`The employer approved ${formatKes(approved)} for ${l.employee_name}. The amount cannot be higher.`);
      if (cents === l.net_payout_cents) continue;
      db.prepare('UPDATE payroll_lines SET approved_payout_cents=?, net_payout_cents=?, net_salary_cents=sa_deduction_cents+? WHERE id=?').run(approved, Number(cents), Number(cents), String(l.id));
      changes.push({ line: String(l.id), from: Number(l.net_payout_cents), to: Number(cents) });
    }
    if (!changes.length) throw Error('No amounts were changed.');
    db.prepare(`UPDATE payroll_batches SET version=version+1,
      total_net_salary_cents=(SELECT SUM(net_salary_cents) FROM payroll_lines WHERE batch_id=payroll_batches.id),
      total_payout_cents=(SELECT SUM(net_payout_cents) FROM payroll_lines WHERE batch_id=payroll_batches.id) WHERE id=?`).run(id);
    // Anyone who already signed the release signed different amounts.
    clearApprovalSignatures(db, 'PAYROLL_BATCH_RELEASE', id);
    db.prepare(`INSERT INTO audit_events (id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,before_json,after_json,reason,created_at)
      VALUES (?,?,?,?,?,?,'PAYROLL_AMOUNTS_CHANGED','PAYROLL_BATCH',?,?,?,?,?)`).run(newId('aud'), String(b.batch_no), actor.userId, actor.role, actor.portal, String(b.sme_id), id,
      JSON.stringify({ total: b.total_payout_cents }), JSON.stringify({ changes }), `Payout amounts changed on ${b.batch_no}, within what the employer approved.`, nowNairobiISO());
    return getPayrollBatchDetails(db, id);
  });
}
