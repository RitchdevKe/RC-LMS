import type { DatabaseSync } from 'node:sqlite';

export function drawdownPaymentError(db: DatabaseSync, facilityId: string, drawdownId: string, amountCents: number) {
  const row = db.prepare('SELECT outstanding_cents, status FROM facility_drawdowns WHERE id = ? AND facility_id = ?').get(drawdownId, facilityId);
  if (!row) return 'Referenced drawdown does not belong to the selected facility.';
  if (row.status === 'SETTLED' || amountCents > Number(row.outstanding_cents)) return 'Payment exceeds the selected drawdown balance.';
  return null;
}

export function applyDrawdownPayment(db: DatabaseSync, facilityId: string, drawdownId: string, amountCents: number) {
  db.prepare(`UPDATE facility_drawdowns SET outstanding_cents = outstanding_cents - ?,
    status = CASE WHEN outstanding_cents = ? THEN 'SETTLED' WHEN status = 'OVERDUE' THEN status ELSE 'PARTIALLY_PAID' END
    WHERE id = ? AND facility_id = ?`).run(amountCents, amountCents, drawdownId, facilityId);
  db.prepare(`UPDATE payroll_batches SET status = 'SETTLED' WHERE status = 'DISBURSED'
    AND id = (SELECT payroll_batch_id FROM facility_drawdowns WHERE id = ?)
    AND NOT EXISTS (SELECT 1 FROM facility_drawdowns d WHERE d.payroll_batch_id = payroll_batches.id AND d.outstanding_cents > 0)`).run(drawdownId);
}
