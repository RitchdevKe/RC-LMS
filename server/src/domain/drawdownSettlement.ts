import type { DatabaseSync } from 'node:sqlite';

export function drawdownPaymentError(db: DatabaseSync, facilityId: string, drawdownId: string | undefined | null, amountCents: number) {
  if (!amountCents) return null;
  if (!drawdownId) {
    const facility = db.prepare(`SELECT outstanding_principal_cents - COALESCE(
      (SELECT SUM(outstanding_cents) FROM facility_drawdowns WHERE facility_id=f.id), 0) AS unassigned
      FROM facilities f WHERE id=?`).get(facilityId);
    return amountCents > Math.max(0, Number(facility?.unassigned || 0)) ? 'Select the drawdown to which this payment applies.' : null;
  }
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
    AND NOT EXISTS (SELECT 1 FROM payroll_batch_terms t WHERE t.batch_id=payroll_batches.id)
    AND NOT EXISTS (SELECT 1 FROM facility_drawdowns d WHERE d.payroll_batch_id = payroll_batches.id AND d.outstanding_cents > 0)`).run(drawdownId);
}

export const FACILITY_COUNTERPARTY_SQL = `lower(trim(r.counterparty)) IN (
        SELECT lower(trim(f.obligor_name))
        UNION SELECT lower(trim(legal_name)) FROM smes WHERE f.obligor_type='SME' AND id=f.obligor_id
        UNION SELECT lower(trim(trading_name)) FROM smes WHERE f.obligor_type='SME' AND id=f.obligor_id)
      AND NOT EXISTS (SELECT 1 FROM smes WHERE (f.obligor_type<>'SME' OR id<>f.obligor_id)
        AND lower(trim(r.counterparty)) IN (lower(trim(legal_name)),lower(trim(trading_name))))
      AND NOT EXISTS (SELECT 1 FROM individual_customers WHERE (f.obligor_type<>'INDIVIDUAL' OR id<>f.obligor_id)
        AND lower(trim(full_name))=lower(trim(r.counterparty)))`;

// actorId: whoever is using the evidence. A statement line they keyed in themselves never counts as evidence for them.
export function facilityStatement(db: DatabaseSync, facilityId: string, direction: 'INBOUND' | 'OUTBOUND', channel: string, ref: string, cents: number, date: string, pendingCheque?: { id: string; latestDate: string }, actorId?: string) {
  const entries = db.prepare(`SELECT r.id, r.statement_ref, r.value_date FROM reconciliation_entries r
    JOIN facilities f ON f.id=?
    WHERE upper(trim(r.statement_ref))=upper(trim(?)) AND r.direction=? AND r.channel=?
      AND r.amount_cents=? AND r.value_date BETWEEN ? AND ?
      AND (r.imported_by IS NULL OR r.imported_by <> ?)
      AND NOT EXISTS (SELECT 1 FROM payment_instructions p WHERE r.direction='OUTBOUND' AND p.direction=r.direction AND p.channel=r.channel AND upper(trim(p.provider_ref))=upper(trim(r.statement_ref)))
      AND NOT EXISTS (SELECT 1 FROM journal_lines l JOIN journals j ON j.id=l.journal_id WHERE r.direction='INBOUND' AND j.status='POSTED' AND l.account_code=CASE WHEN r.channel='MPESA' THEN '1020' ELSE '1010' END AND l.debit_cents>0 AND upper(trim(l.subledger_ref))=upper(trim(r.statement_ref))) AND ((r.match_status='UNMATCHED' AND r.matched_entity_id IS NULL) OR
        (r.matched_entity_type='PAYMENT_RECEIPT' AND r.matched_entity_id=? AND r.match_status='VARIANCE'))
      AND ${FACILITY_COUNTERPARTY_SQL}`)
    .all(facilityId,ref,direction,channel,cents,date,pendingCheque?.latestDate ?? date,actorId ?? '',pendingCheque?.id ?? null);
  return entries.length===1 ? entries[0] : undefined;
}

/** Why a bank reference with no matching statement line cannot be used, or null. */
export function bankReferenceError(db: DatabaseSync, ref: string): string | null {
  if (db.prepare("SELECT 1 FROM reconciliation_entries WHERE direction='INBOUND' AND channel='BANK_TRANSFER' AND upper(trim(statement_ref))=upper(trim(?))").get(ref))
    return 'A bank line with this reference was already imported, but its borrower, amount or date is different, or it is already used. Check the details.';
  if (db.prepare(`SELECT 1 FROM journal_lines l JOIN journals j ON j.id=l.journal_id WHERE j.status='POSTED' AND l.account_code='1010'
      AND l.debit_cents>0 AND upper(trim(l.subledger_ref))=upper(trim(?))`).get(ref)) return 'This bank reference is already recorded on another payment.';
  return null;
}

/** Marks a salary advance payment recorded from its bank reference, until the bank's own line is imported. */
export const REFERENCE_ONLY = 'Recorded from the bank reference. Not yet on an imported statement.';

export function matchFacilityStatement(db: DatabaseSync, statementId: string, entity: 'PAYMENT_INSTRUCTION' | 'PAYMENT_RECEIPT', id: string, ref: string, actor: string) {
  const changed = db.prepare(`UPDATE reconciliation_entries SET match_status='MATCHED', matched_entity_type=?,
    matched_entity_id=?, matched_ref=?, variance_cents=0, reconciled_by=? WHERE id=? AND match_status='UNMATCHED' AND matched_entity_id IS NULL`)
    .run(entity,id,ref,actor,statementId);
  if (changed.changes!==1) throw new Error('Statement has already been matched.');
}
