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

/** The reference the app gives a loan payout when no bank line is supplied. */
export const autoPayoutRef = (facilityNo: string) => 'PAY-' + facilityNo;

const daysApart = "ABS(julianday(?) - julianday(r.value_date)) <= 7";

/** A bank line already imported for this loan payout, so it cannot also be used for another payment. */
export function bankLineForPayout(db: DatabaseSync, cents: number, payee: string, date: string, actorId: string) {
  const rows = db.prepare(`SELECT r.id FROM reconciliation_entries r WHERE r.direction='OUTBOUND' AND r.channel='BANK_TRANSFER'
    AND r.amount_cents=? AND r.match_status='UNMATCHED' AND r.matched_entity_id IS NULL AND (r.imported_by IS NULL OR r.imported_by<>?)
    AND LOWER(TRIM(r.counterparty))=LOWER(TRIM(?)) AND ${daysApart} LIMIT 2`).all(cents, actorId, payee, date);
  return rows.length === 1 ? String(rows[0].id) : null;
}

/** The loan payout a newly imported bank line belongs to, when the app made its reference. */
export function payoutForBankLine(db: DatabaseSync, cents: number, payee: string, date: string) {
  const rows = db.prepare(`SELECT p.id FROM payment_instructions p JOIN facilities f ON f.id=p.source_id
    WHERE p.source_type='FACILITY_DISBURSEMENT' AND p.direction='OUTBOUND' AND p.channel='BANK_TRANSFER' AND p.status='SUCCESS'
      AND p.provider_ref='PAY-'||f.facility_no AND p.amount_cents=? AND LOWER(TRIM(p.counterparty_name))=LOWER(TRIM(?))
      AND ABS(julianday(?) - julianday(COALESCE(f.start_date,substr(f.created_at,1,10)))) <= 7
      AND NOT EXISTS (SELECT 1 FROM reconciliation_entries e WHERE e.matched_entity_type='PAYMENT_INSTRUCTION' AND e.matched_entity_id=p.id)
    LIMIT 2`).all(cents, payee, date);
  return rows.length === 1 ? String(rows[0].id) : null;
}

export function matchOutboundEvidence(db: DatabaseSync, entryId: string, instructionId: string, checkerId: string) {
  const changed = db.prepare(
    `UPDATE reconciliation_entries SET match_status='MATCHED', matched_entity_type='PAYMENT_INSTRUCTION',
      matched_entity_id=?, matched_ref=?, variance_cents=0, reconciled_by=?
      WHERE id=? AND match_status='UNMATCHED' AND matched_entity_id IS NULL`
  ).run(instructionId, instructionId, checkerId, entryId);
  if (changed.changes !== 1) throw new Error('Statement evidence is already allocated.');
}
