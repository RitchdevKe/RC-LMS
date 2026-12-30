import type { DatabaseSync } from 'node:sqlite';

// actorId: whoever is using the evidence. A statement line they keyed in themselves never counts as evidence for them.
export function findOutboundEvidence(db: DatabaseSync, ref: string, rail: string, cents: number, payee: string, account?: string, actorId?: string) {
  const rows = db.prepare(
    `SELECT id, statement_ref, value_date FROM reconciliation_entries
     WHERE direction='OUTBOUND' AND channel=? AND amount_cents=? AND UPPER(statement_ref)=UPPER(?)
       AND match_status='UNMATCHED' AND matched_entity_id IS NULL
       AND (imported_by IS NULL OR imported_by <> ?)
       AND (LOWER(TRIM(counterparty))=LOWER(TRIM(?)) OR LOWER(TRIM(counterparty))=LOWER(TRIM(?)))
       AND NOT EXISTS (SELECT 1 FROM payment_instructions p WHERE p.direction='OUTBOUND' AND p.channel=?
                       AND UPPER(p.provider_ref)=UPPER(reconciliation_entries.statement_ref))`
  ).all(rail, cents, ref.trim(), actorId ?? '', payee, account || payee, rail === 'MPESA' ? 'MPESA_B2C' : rail);
  return rows.length === 1 ? rows[0] as { id: string; statement_ref: string; value_date: string } : null;
}

/** The refusal to show when the only matching line was keyed in by the person now trying to use it. */
/** Why a statement line may not be closed by this user, or null. Closing a break hides it from review, so it needs a second person. */
export function reconResolveError(entry: { imported_by?: unknown; matched_entity_type?:unknown }, actorId: string, notes: unknown, matchedRef?: unknown): string | null {
  if (entry.matched_entity_type==='MPESA_C2B')return 'Match the paybill receipt to the employer account in Payments. Closing the exception does not allocate a payment.';
  if (typeof notes !== 'string' || !notes.trim()) return 'Enter the resolution reason and supporting reference.';
  if (notes.length > 2000 || (matchedRef !== undefined && matchedRef !== null && (typeof matchedRef !== 'string' || matchedRef.length > 120))) {
    return 'Resolution notes are limited to 2,000 characters and the matched reference to 120.';
  }
  if (entry.imported_by && entry.imported_by === actorId) {
    return 'You imported this statement line yourself. Another team member must resolve it.';
  }
  return null;
}

export function selfImportedEvidence(db: DatabaseSync, ref: string, actorId: string): string | null {
  const own = db.prepare(`SELECT 1 FROM reconciliation_entries WHERE UPPER(TRIM(statement_ref))=UPPER(TRIM(?)) AND imported_by=?
    AND match_status='UNMATCHED' AND matched_entity_id IS NULL`).get(ref, actorId);
  return own ? 'You imported this statement line yourself. Another team member must record the payment against it.' : null;
}

export function matchOutboundEvidence(db: DatabaseSync, entryId: string, instructionId: string, checkerId: string) {
  const changed = db.prepare(
    `UPDATE reconciliation_entries SET match_status='MATCHED', matched_entity_type='PAYMENT_INSTRUCTION',
      matched_entity_id=?, matched_ref=?, variance_cents=0, reconciled_by=?
      WHERE id=? AND match_status='UNMATCHED' AND matched_entity_id IS NULL`
  ).run(instructionId, instructionId, checkerId, entryId);
  if (changed.changes !== 1) throw new Error('Statement evidence is already allocated.');
}
