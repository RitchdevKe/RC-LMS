import type { RequestHandler } from 'express';
import { getDb, newId, runInTx } from '../db/index.js';
import { receivableAccountFor } from '../domain/invoiceSettlement.js';
import { ensureChartOfAccounts, postJournal } from '../domain/ledgerEngine.js';
import { nowNairobiISO, todayNairobiISO } from '../domain/money.js';

export const recordFacilityWriteOff: RequestHandler = (req, res) => {
  const facilityId = String(req.params.facilityId ?? req.params.id);
  const rationale = req.body.rationale ?? req.body.reason;
  if (typeof rationale !== 'string' || !rationale.trim() || rationale.length > 2000) {
    res.status(400).json({ error: 'Mandatory write-off approval rationale is required.' });
    return;
  }

  const db = getDb();
  ensureChartOfAccounts(db);
  const fac = db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(facilityId) as any;
  if (!fac) {
    res.status(404).json({ error: 'Facility not found.' });
    return;
  }
  if (fac.status === 'WRITTEN_OFF' || fac.status === 'SETTLED') {
    res.status(400).json({ error: `Facility is already ${fac.status}.` });
    return;
  }

  const colCase = db.prepare(`SELECT * FROM collection_cases WHERE facility_id = ?`).get(facilityId) as any;
  if (colCase?.crb_dispute_hold === 1) {
    res.status(400).json({
      error: 'Active CRB Dispute Hold (Kenya CBK CRB Reg 40) blocks adverse write-off escalation until the dispute is resolved.',
    });
    return;
  }

  // Only loans in real arrears can be written off; a performing loan must go through collections first.
  const minDpd = Number((db.prepare("SELECT value FROM config_register WHERE key='WRITE_OFF_MIN_DPD'").get() as { value?: string } | undefined)?.value ?? 90);
  if (Number(fac.days_past_due || 0) < (Number.isFinite(minDpd) ? minDpd : 90)) {
    res.status(409).json({ error: `Write-off needs at least ${Number.isFinite(minDpd) ? minDpd : 90} days past due; this facility is ${Number(fac.days_past_due || 0)}.` });
    return;
  }
  const writeOffCents = Number(fac.outstanding_principal_cents || 0);
  if (writeOffCents <= 0) {
    res.status(400).json({ error: 'Facility has no outstanding principal to write off.' });
    return;
  }
  const existingProvCents = Math.max(0, Number(colCase?.provision_cents || 0));
  const allowanceUsedCents = Math.min(writeOffCents, existingProvCents);
  const expenseRemainderCents = writeOffCents - allowanceUsedCents;
  const now = nowNairobiISO();
  const today = todayNairobiISO();

  return runInTx(db, () => {
    db.prepare(`UPDATE facilities SET status = 'WRITTEN_OFF', outstanding_principal_cents = 0 WHERE id = ?`).run(facilityId);

    if (colCase) {
      db.prepare(
        `UPDATE collection_cases SET stage = 'WRITTEN_OFF', provision_cents = ?, notes = ?, updated_by = ?, updated_at = ? WHERE id = ?`
      ).run(
        existingProvCents - allowanceUsedCents,
        rationale.trim(),
        req.auth!.fullName,
        now,
        colCase.id
      );
    } else {
      const cnt = (db.prepare(`SELECT COUNT(*) AS cnt FROM collection_cases`).get() as { cnt: number }).cnt;
      db.prepare(
        `INSERT INTO collection_cases (
          id, case_no, facility_id, stage, crb_dispute_hold, provision_cents, notes, updated_by, created_at, updated_at
        ) VALUES (?, ?, ?, 'WRITTEN_OFF', 0, 0, ?, ?, ?, ?)`
      ).run(
        newId('ccas'),
        `COL-${today.slice(0, 4)}-${String(cnt + 1).padStart(4, '0')}`,
        facilityId,
        rationale.trim(),
        req.auth!.fullName,
        now,
        now
      );
    }

    if (writeOffCents > 0) {
      const lines: Array<{ accountCode: string; debitCents?: number; creditCents?: number; subledgerRef: string; memo: string }> = [];
      if (allowanceUsedCents > 0) {
        lines.push({
          accountCode: '1290',
          debitCents: allowanceUsedCents,
          subledgerRef: `FAC:${fac.id}`,
          memo: 'Consume booked IFRS-9 credit loss allowance on write-off',
        });
      }
      if (expenseRemainderCents > 0) {
        lines.push({
          accountCode: '5030',
          debitCents: expenseRemainderCents,
          subledgerRef: `FAC:${fac.id}`,
          memo: rationale.trim(),
        });
      }
      lines.push({
        accountCode: receivableAccountFor(fac),
        creditCents: writeOffCents,
        subledgerRef: `FAC:${fac.id}`,
        memo: 'Derecognise written-off loan receivable',
      });

      postJournal(db, {
        sourceModule: 'COLLECTIONS_WRITEOFF',
        sourceEventId: `WO-${facilityId}`,
        description: `Controlled Credit Write-Off of ${fac.facility_no} (${fac.obligor_name})`,
        postedBy: req.auth!.userId,
        postingDate: today,
        lines,
      });
    }

    db.prepare(
      `INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action, entity_type, entity_id, before_json, after_json, reason, created_at)
       VALUES (?, ?, ?, ?, 'ADMIN', ?, 'FACILITY_WRITTEN_OFF', 'FACILITY', ?, ?, ?, ?, ?)`
    ).run(newId('aud'), fac.facility_no, req.auth!.userId, req.auth!.role, fac.obligor_type === 'SME' ? fac.obligor_id : null, facilityId, JSON.stringify({ status: fac.status, outstandingPrincipalCents: writeOffCents }),
      JSON.stringify({ status: 'WRITTEN_OFF', outstandingPrincipalCents: 0, allowanceUsedCents, expenseRemainderCents }), rationale.trim(), now);

    res.json({
      facility: db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(facilityId),
      caseItem: db.prepare(`SELECT * FROM collection_cases WHERE facility_id = ?`).get(facilityId),
    });
  });
};
