import type { DatabaseSync } from 'node:sqlite';

export function findOutboundEvidence(db: DatabaseSync, ref: string, rail: string, cents: number, payee: string, account?: string) {
  const rows = db.prepare(
    `SELECT id, statement_ref FROM reconciliation_entries
     WHERE direction='OUTBOUND' AND channel=? AND amount_cents=? AND UPPER(statement_ref)=UPPER(?)
       AND match_status='UNMATCHED' AND matched_entity_id IS NULL
       AND (LOWER(TRIM(counterparty))=LOWER(TRIM(?)) OR LOWER(TRIM(counterparty))=LOWER(TRIM(?)))
       AND NOT EXISTS (SELECT 1 FROM payment_instructions p WHERE p.direction='OUTBOUND' AND p.channel=?
                       AND UPPER(p.provider_ref)=UPPER(reconciliation_entries.statement_ref))`
  ).all(rail, cents, ref.trim(), payee, account || payee, rail === 'MPESA' ? 'MPESA_B2C' : rail);
  return rows.length === 1 ? rows[0] as { id: string; statement_ref: string } : null;
}

export function matchOutboundEvidence(db: DatabaseSync, entryId: string, instructionId: string, checkerId: string) {
  const changed = db.prepare(
    `UPDATE reconciliation_entries SET match_status='MATCHED', matched_entity_type='PAYMENT_INSTRUCTION',
      matched_entity_id=?, matched_ref=?, variance_cents=0, reconciled_by=?
      WHERE id=? AND match_status='UNMATCHED' AND matched_entity_id IS NULL`
  ).run(instructionId, instructionId, checkerId, entryId);
  if (changed.changes !== 1) throw new Error('Statement evidence is already allocated.');
}
