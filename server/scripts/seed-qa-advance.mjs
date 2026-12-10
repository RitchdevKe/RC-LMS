import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { installRecordProvenance, withProvenanceActor } from '../dist/db/provenance.js';

export function seedQaAdvance(db, userId, snapshotId, reference) {
  assert.match(reference, /^QA-SA-[A-Z0-9-]+$/);
  db.exec('BEGIN IMMEDIATE');
  try {
    const source = db.prepare(`SELECT u.employee_id, e.sme_id, s.id, r.id AS roster
      FROM users u JOIN sme_employees e ON e.id=u.employee_id
      JOIN net_salary_snapshots s ON s.employee_id=e.id AND s.sme_id=e.sme_id
      JOIN employee_roster_periods r ON r.id=s.roster_period_id AND r.sme_id=s.sme_id AND r.period_label=s.period_label
      WHERE u.id=? AND u.portal='EMPLOYEE' AND s.id=? AND r.status='CONFIRMED' AND r.approved_by IS NOT NULL`).get(userId,snapshotId);
    assert(source,'Missing confirmed roster for this employee and snapshot');
    const accounting = () => db.prepare(`SELECT (SELECT count(*) FROM payment_instructions) AS payment_instructions,
      (SELECT count(*) FROM salary_advances) AS advances, (SELECT count(*) FROM journals) AS journals,
      (SELECT count(*) FROM reconciliation_entries) AS reconciliations`).get();
    const balances = () => db.prepare('SELECT account_code,sum(debit_cents) AS debits,sum(credit_cents) AS credits FROM journal_lines GROUP BY account_code ORDER BY account_code').all();
    const before=accounting(), priorBalances=balances();
    const existing=db.prepare('SELECT * FROM qa_staff_advances WHERE id=?').get(reference);
    const lines=[
      ['PAYOUT','QA_ADVANCE_RECEIVABLE',240000,0], ['PAYOUT','QA_CASH',0,222000], ['PAYOUT','QA_FEE_INCOME',0,18000],
      ['REPAYMENT','QA_ADVANCE_RECEIVABLE',0,240000], ['REPAYMENT','QA_CASH',240000,0]
    ];
    if(existing) {
      assert.equal(existing.owner_user_id,userId);
      assert.equal(existing.employee_id,source.employee_id);
      assert.equal(existing.sme_id,source.sme_id);
      assert.equal(existing.snapshot_id,snapshotId);
    } else {
      db.prepare('INSERT INTO qa_staff_advances(id,owner_user_id,employee_id,sme_id,snapshot_id,created_at) VALUES (?,?,?,?,?,?)')
        .run(reference,userId,source.employee_id,source.sme_id,snapshotId,new Date().toISOString());
      const insert=db.prepare('INSERT INTO qa_staff_journal_lines(advance_id,posting,account,debit_cents,credit_cents) VALUES(?,?,?,?,?)');
      for(const line of lines) insert.run(reference,...line);
    }
    const actual=db.prepare('SELECT posting,account,debit_cents,credit_cents FROM qa_staff_journal_lines WHERE advance_id=? ORDER BY posting,account').all(reference);
    assert.deepEqual(actual.map(row=>Object.values(row)),lines);
    assert.deepEqual(accounting(),before);
    assert.deepEqual(balances(),priorBalances);
    db.exec('COMMIT');
    return {reference,userId,employee:source.employee_id,employer:source.sme_id,roster:source.roster,snapshotId,inserted:!existing,productionBalancesUnchanged:true,productionCounts:before};
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [dbPath,userId,snapshotId,reference]=process.argv.slice(2);
  assert(dbPath && userId && snapshotId && reference,'Expected database, staff user, salary snapshot and QA reference');
  const db=new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
    installRecordProvenance(db);
    console.log(JSON.stringify(withProvenanceActor('SYSTEM:qa-staff-seed',()=>seedQaAdvance(db,userId,snapshotId,reference))));
  } finally {db.close();}
}
