import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { addCalendarDaysISO, todayNairobiISO } from '../src/domain/money.js';
import { recoveryBalance } from '../src/domain/payrollEngine.js';

test('Bank repayments need a reference and a second approver; the slip and statement line are optional', async () => {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/finance/`;
  const call = async (who: string, path: string, body?: object) => {
    const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + createSessionForUser(who) }, body: body && JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, text, json: (() => { try { return JSON.parse(text); } catch { return {}; } })() as any };
  };
  try {
    db.exec("UPDATE accounting_periods SET status='OPEN'");
    const maker = 'usr_finance_1', checker = 'usr_admin_1', today = todayNairobiISO();
    const fac = db.prepare("SELECT * FROM facilities WHERE id='fac_ind_1'").get() as any;
    const owed = () => Number(db.prepare("SELECT outstanding_principal_cents c FROM facilities WHERE id='fac_ind_1'").get()!.c);
    const pay = (ref: string, over = {}) => call(maker, 'payments/inbound', { facilityId: fac.id, channel: 'BANK_TRANSFER', externalRef: ref, amountKes: 1000, valueDate: today, ...over });
    const decide = (id: string, who = checker) => call(who, 'repayments/' + id, { decision: 'APPROVE', note: 'Seen in the bank account' });
    const bankLine = (ref: string, kes: number, name: string) => call(maker, 'reconciliations/import', { statementRef: ref, channel: 'BANK_TRANSFER', direction: 'INBOUND', valueDate: today, counterparty: name, amountKes: kes });
    const slip = 'data:application/pdf;base64,' + Buffer.from('%PDF-1.6\n%Example payment\n%%EOF').toString('base64');

    // Reference is mandatory, slips are checked, and M-Pesa keeps its own evidence rule.
    assert.equal((await pay(' ')).status, 400);
    assert.equal((await pay('KCB-1', { bankSlip: 'nonsense' })).status, 400);
    assert.equal((await pay('KCB-1', { valueDate: addCalendarDaysISO(today, 1) })).status, 400);
    assert.equal((await pay('MPESA-1', { channel: 'MPESA' })).status, 409);

    // No slip, no statement: held for someone else, then posted once.
    const before = owed();
    const plain = await pay('KCB-1');
    assert.equal(plain.status, 202, plain.text);
    assert.equal((await pay('kcb-1')).status, 409);
    assert.equal((await decide(plain.json.id, maker)).status, 403);
    assert.equal(owed(), before);
    const posted = await decide(plain.json.id);
    assert.equal(posted.status, 201, posted.text);
    assert.equal(owed(), before - 100000);
    assert.equal((await pay('KCB-1')).status, 409);
    const later = await bankLine('KCB-1', 1000, fac.obligor_name); // the real line then matches it
    assert.equal(later.json.entry.match_status, 'MATCHED');

    // With a slip, and with the statement imported by the approver while it waits.
    const withSlip = await pay('KCB-2', { bankSlip: slip });
    assert.equal(withSlip.status, 202, withSlip.text);
    assert.match((await call(checker, `repayments/${withSlip.json.id}/slip`)).text, /^%PDF/);
    assert.equal((await call(checker, 'reconciliations/import', { statementRef: 'KCB-2', channel: 'BANK_TRANSFER', direction: 'INBOUND', valueDate: today, counterparty: fac.obligor_name, amountKes: 1000 })).status, 201);
    const second = await decide(withSlip.json.id);
    assert.equal(second.status, 201, second.text);
    assert.equal(db.prepare("SELECT match_status m FROM reconciliation_entries WHERE statement_ref='KCB-2'").get()!.m, 'MATCHED');

    // An imported line that disagrees is never ignored.
    await bankLine('KCB-3', 999, fac.obligor_name);
    assert.match((await pay('KCB-3')).json.error, /already imported/);

    // Salary advances follow the same rule.
    const company = String(db.prepare("SELECT legal_name n FROM smes WHERE id='sme_1'").get()!.n);
    const due = () => recoveryBalance(db, 'sa_seed_1', 1000000);
    const advance = (ref: string, over = {}) => call(maker, 'salary-advance-remittance', { smeId: 'sme_1', channel: 'BANK_TRANSFER', externalRef: ref, valueDate: today,
      advanceIds: ['sa_seed_1'], allocations: [{ advanceId: 'sa_seed_1', amountCents: 200000, balanceCents: due() }], ...over });
    assert.equal((await advance('KCB-1')).status, 409); // used on the loan
    assert.equal((await advance('SA-1', { valueDate: undefined })).status, 400);
    assert.equal((await advance('SA-1', { channel: 'MPESA' })).status, 400);
    const held = await advance('SA-1');
    assert.equal(held.status, 202, held.text);
    assert.equal(db.prepare("SELECT count(*) n FROM reconciliation_entries WHERE statement_ref='SA-1'").get()!.n, 0);
    const settled = await decide(held.json.id);
    assert.equal(settled.status, 200, settled.text);
    assert.equal(due(), 800000);
    assert.match(String(db.prepare("SELECT notes FROM reconciliation_entries WHERE statement_ref='SA-1'").get()!.notes), /Not yet on an imported/);
    assert.equal((await advance('SA-1')).status, 409);
    assert.equal((await pay('SA-1')).status, 409);
    assert.equal((await bankLine('SA-1', 1999, company)).status, 409);
    assert.equal((await bankLine('SA-1', 2000, company)).status, 201);
    assert.equal((await bankLine('SA-1', 2000, company)).status, 409);
    assert.equal(db.prepare("SELECT count(*) n FROM reconciliation_entries WHERE statement_ref='SA-1' AND match_status='MATCHED'").get()!.n, 1);
    assert.equal(db.prepare('SELECT count(*) n FROM (SELECT journal_id FROM journal_lines GROUP BY journal_id HAVING SUM(debit_cents)<>SUM(credit_cents))').get()!.n, 0);
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
  } finally { await new Promise<void>((ok) => server.close(() => ok())); }
});
