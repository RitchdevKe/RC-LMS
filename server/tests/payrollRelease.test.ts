import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { preparePayrollBatch } from '../src/domain/payrollEngine.js';

test('A payroll prepared in Main waits for the employer, then follows the Approval Rules choice for its preparer', async () => {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/sme/payroll-batches/`;
  const call = async (who: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + createSessionForUser(who) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() as any };
  };
  try {
    const batch = preparePayrollBatch(db, { smeId: 'sme_1', periodLabel: '2026-11', facilityId: 'fac_pf_1', preparedBy: 'usr_admin_1',
      lines: [{ employeeId: 'emp_1', netSalaryCents: 2955900 }] }).batch!;
    const send = { version: batch.version, amount: batch.total_payout_cents, attempts: [null], confirm: true };
    const rule = (allow: number) => db.prepare(`INSERT INTO approval_controls(action_key,approvers,allow_initiator,changed_by,changed_by_name,changed_at) VALUES('PAYROLL_BATCH_RELEASE',1,?,'usr_admin_1','Admin','2026-12-30')
      ON CONFLICT(action_key) DO UPDATE SET allow_initiator=excluded.allow_initiator`).run(allow);

    const waiting = await call('usr_admin_1', String(batch.id));
    const owner = db.prepare("SELECT full_name FROM users WHERE id='usr_sme1_app'").get() as { full_name: string };
    assert.ok(waiting.body.employerApprovers.includes(owner.full_name));
    // The setting never stands in for the employer's own approval.
    rule(1);
    assert.equal((await call('usr_admin_1', `${batch.id}/disburse-mpesa`, send)).status, 409);
    assert.equal((await call('usr_admin_1', `${batch.id}/sme-approve`, { smeId: 'sme_1', version: batch.version })).status, 403);

    const approved = await call('usr_sme1_app', `${batch.id}/sme-approve`, { version: batch.version });
    assert.equal(approved.status, 200, approved.body.error);
    assert.equal((await call('usr_sme1_app', String(batch.id))).body.employerApprovers, undefined);

    rule(0);
    // The preparer is told who else can send it, and is not on the list until the rule allows it.
    const admin = String((db.prepare("SELECT full_name FROM users WHERE id='usr_admin_1'").get() as { full_name: string }).full_name);
    db.exec(`INSERT INTO users(id,email,phone,full_name,password_hash,portal,role,role_id,status,created_at) SELECT 'usr_second','second@example.test','+254711111112','Second Sender',password_hash,portal,role,role_id,status,created_at FROM users WHERE id='usr_admin_1'`);
    const asked = (await call('usr_admin_1', String(batch.id))).body.senders;
    assert.ok(asked.includes('Second Sender') && !asked.includes(admin));
    assert.equal((await call('usr_admin_1', `${batch.id}/disburse-mpesa`, send)).status, 403);
    assert.equal((await call('usr_admin_1', `${batch.id}/release`, {})).status, 403);
    assert.equal(db.prepare("SELECT count(*) n FROM payment_instructions WHERE source_type='PAYROLL_LINE' AND source_id IN (SELECT id FROM payroll_lines WHERE batch_id=?)").get(batch.id)!.n, 0);

    rule(1);
    assert.ok((await call('usr_admin_1', String(batch.id))).body.senders.includes(admin));
    const sent = await call('usr_admin_1', `${batch.id}/disburse-mpesa`, send);
    assert.equal(sent.status, 200, sent.body.error);
    assert.equal((await call('usr_admin_1', `${batch.id}/disburse-mpesa`, send)).status, 409);
  } finally { await new Promise<void>((ok) => server.close(() => ok())); }
});
