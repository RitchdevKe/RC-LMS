import type { DatabaseSync } from 'node:sqlite';
import { runInTx } from '../db/index.js';
import { closedPeriodError, pastDateError } from './loanDates.js';
import { matchOutboundEvidence } from './outboundEvidence.js';
import { getPayrollBatchDetails, releasePayrollBatch } from './payrollEngine.js';

type Payout = { method: 'BANK' | 'CHEQUE'; version: number; amount: number; datePaid: string; reference?: string; references?: Record<string, string> };

const clean = (v: unknown) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').toUpperCase() : '');
const valid = (v: string) => /^[A-Z0-9][A-Z0-9 ._/-]{2,39}$/.test(v);

/** The payment details to record, or why they cannot be used. */
export function payoutRequest(b: any): Payout | string {
  if (b?.confirm !== true || !Number.isSafeInteger(b.version) || !Number.isSafeInteger(b.amount)) return 'Review the payroll and confirm it was paid.';
  if (b.method !== 'BANK' && b.method !== 'CHEQUE') return 'Choose bank transfer or cheque.';
  const name = b.method === 'BANK' ? 'bank reference code' : 'cheque number';
  const dateIssue = pastDateError(b.datePaid, 'payment date');
  if (dateIssue) return dateIssue;
  const base = { method: b.method, version: b.version, amount: b.amount, datePaid: b.datePaid } as Payout;
  if (b.references === undefined) {
    const reference = clean(b.reference);
    return valid(reference) ? { ...base, reference } : `Enter the ${name}, 3 to 40 letters or numbers.`;
  }
  if (!b.references || typeof b.references !== 'object' || Array.isArray(b.references)) return `Enter the ${name} for each employee.`;
  // Sorted, so two approvers entering the same details always sign the same thing.
  const references = Object.fromEntries(Object.entries(b.references).map(([id, v]) => [id, clean(v)]).sort(([x], [y]) => (x < y ? -1 : 1)));
  const all = Object.values(references) as string[];
  if (!all.length || !all.every(valid)) return `Enter the ${name} for each employee, 3 to 40 letters or numbers.`;
  if (new Set(all).size !== all.length) return `Two employees have the same ${name}. If one payment covered everyone, choose one ${name} for all.`;
  return { ...base, references };
}

/** Marks every unpaid salary in the batch as paid by bank or cheque, with the same books as any other payout. */
export function recordPayrollPayout(db: DatabaseSync, id: string, actorId: string, pay: Payout) {
  return runInTx(db, () => {
    const { batch: b, lines } = getPayrollBatchDetails(db, id);
    if (!b || !b.approved_by_sme || !b.locked_at) throw Error('The employer must approve and lock the payroll first.');
    const unpaid = lines.filter((l) => l.payout_status !== 'PAID');
    if (!unpaid.length || b.version !== pay.version || unpaid.reduce((n, l) => n + Number(l.net_payout_cents), 0) !== pay.amount)
      throw Error('This payroll changed. Close this window, open it again and review the unpaid salaries.');
    if (pay.datePaid < String(b.created_at).slice(0, 10)) throw Error(`This payroll was prepared on ${String(b.created_at).slice(0, 10)}. The payment date cannot be earlier.`);
    const closed = closedPeriodError(db, pay.datePaid);
    if (closed) throw Error(closed);
    if (db.prepare(`SELECT 1 FROM manual_repayments p JOIN json_each(p.summary_json,'$.revisions') c
        WHERE p.borrower_id=? AND p.status='PENDING' AND json_extract(c.value,'$.batch')=?`).get(b.sme_id, b.batch_no))
      throw Error('Resolve the pending salary advance payment before paying salaries.');
    const due = unpaid.filter((l) => Number(l.net_payout_cents) > 0);
    if (pay.references && (Object.keys(pay.references).length !== due.length || due.some((l) => !pay.references![String(l.id)])))
      throw Error('Enter a reference for each unpaid employee.');
    const channel = pay.method === 'CHEQUE' ? 'CHEQUE' as const : 'BANK_TRANSFER' as const;
    const refs = new Map(due.map((l) => [String(l.id), pay.references?.[String(l.id)] || pay.reference!]));
    const name = pay.method === 'CHEQUE' ? 'Cheque number' : 'Bank reference';
    const links: Array<{ entry: string; line: string }> = [];
    for (const ref of new Set(refs.values())) {
      if (db.prepare(`SELECT 1 FROM payment_instructions WHERE direction='OUTBOUND' AND channel=? AND UPPER(TRIM(provider_ref))=? AND status<>'FAILED'`).get(channel, ref))
        throw Error(`${name} ${ref} is already recorded on another payment.`);
      const own = due.filter((l) => refs.get(String(l.id)) === ref);
      const entry = db.prepare(`SELECT id,amount_cents,match_status,matched_entity_id FROM reconciliation_entries
        WHERE direction='OUTBOUND' AND channel=? AND UPPER(TRIM(statement_ref))=?`).get(channel, ref);
      if (!entry) continue;
      if (entry.match_status !== 'UNMATCHED' || entry.matched_entity_id || entry.amount_cents !== own.reduce((n, l) => n + Number(l.net_payout_cents), 0))
        throw Error(`${name} ${ref} is on an imported statement with a different amount, or is already used. Check it.`);
      links.push({ entry: String(entry.id), line: String(own[0].id) });
    }
    const result = releasePayrollBatch(db, { batchId: id, siscomApproverUserId: actorId, disbursementDateISO: pay.datePaid, recorded: { channel, refs } });
    for (const link of links) {
      const paid = db.prepare("SELECT id FROM payment_instructions WHERE source_type='PAYROLL_LINE' AND source_id=? AND status='SUCCESS'").get(link.line)!;
      matchOutboundEvidence(db, link.entry, String(paid.id), actorId);
    }
    return result;
  });
}
