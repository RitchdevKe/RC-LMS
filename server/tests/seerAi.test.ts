import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { askSeer, figuresMatch, SeerDenied } from '../src/domain/seerAi.js';

const every = () => true;
type Sent = { system: string; user: string };
/** Runs a question with a stand-in for Groq and returns everything that would have been sent. */
async function ask(db: any, question: string, replies: Array<unknown | ((s: Sent) => unknown)>, can = every as (id: string) => boolean) {
  const sent: Sent[] = [], key = process.env.GROQ_API_KEY, real = globalThis.fetch;
  process.env.GROQ_API_KEY = 'test-only';
  globalThis.fetch = (async (_url: unknown, options: any) => {
    const m = JSON.parse(options.body).messages, s = { system: m[0].content, user: m[1].content };
    sent.push(s);
    const r = replies[sent.length - 1];
    if (r === undefined) return new Response(null, { status: 503 });
    return Response.json({ choices: [{ message: { content: JSON.stringify(typeof r === 'function' ? r(s) : r) } }] });
  }) as typeof fetch;
  try { return { reply: await askSeer(db, can, question), sent }; }
  finally { globalThis.fetch = real; if (key === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = key; }
}

test('Seer AI sends Groq no names, contacts, identity, bank or record numbers', async () => {
  const db = resetDbForTests(':memory:'); seedDatabase(db);
  const all = (sql: string) => db.prepare(sql).all().flatMap((r) => Object.values(r)).filter((v) => v !== null && String(v).length > 3).map(String);
  const secrets = [...new Set([
    ...all('SELECT legal_name,trading_name,registration_number,kra_pin,address,primary_contact_name,primary_contact_phone,primary_contact_email FROM smes'),
    ...all('SELECT full_name,national_id,phone,email,kra_pin FROM individual_customers'),
    ...all('SELECT full_name,national_id,phone,payout_account FROM sme_employees'),
    ...all('SELECT id,facility_no,obligor_name,obligor_id FROM facilities'), ...all('SELECT receipt_no,external_ref FROM payment_receipts'),
    ...all('SELECT advance_no,payout_destination FROM salary_advances'), ...all('SELECT application_no FROM credit_applications'), ...all('SELECT batch_no FROM payroll_batches'),
    ...all('SELECT CAST(account_no AS TEXT) FROM facility_payment_accounts'),
  ])];
  const clean = (sent: Sent[]) => { const text = sent.map((s) => s.user).join('\n').toLowerCase(); for (const s of secrets) assert.ok(!text.includes(s.toLowerCase()), 'sent to Groq: ' + s); };
  for (const lookup of ['loans', 'instalments', 'payments', 'applications', 'advances', 'payroll', 'companies']) {
    const { reply, sent } = await ask(db, 'Show everything', [{ lookups: [{ name: lookup, args: {} }] }, { answer: 'Here are the records.' }]);
    assert.equal(sent.length, 2); clean(sent); assert.equal(reply.source, 'GROQ');
  }
  // Everything a person might type.
  const sme = db.prepare('SELECT * FROM smes LIMIT 1').get() as any, person = db.prepare('SELECT * FROM sme_employees LIMIT 1').get() as any, loan = db.prepare("SELECT * FROM facilities WHERE product_family<>'SALARY_ADVANCE' LIMIT 1").get() as any;
  const typed = `Has ${sme.trading_name} or ${person.full_name.toLowerCase()} ID ${person.national_id} phone ${person.phone} or 0732 487 096 or +254-732-487-096, account 1102998811, PIN ${sme.kra_pin}, M-Pesa SLK4H7X9QP, jane.doe@example.com, zebedayo paid ${loan.facility_no} KES 250,000 by 2026-12-31?`;
  const { reply, sent } = await ask(db, typed, [{ lookups: [{ name: 'loans', args: {} }] }, { answer: 'Yes.' }]);
  clean(sent);
  assert.doesNotMatch(sent.map((s) => s.user).join(), /0732|487|1102998811|SLK4|jane|example|zebedayo/i);
  assert.match(sent[0].user, /KES 250,000 by 2026-12-31/, 'amounts and dates still go');
  assert.match(sent[0].user, /\bQ\d+\b/); assert.match(sent[0].user, /\bR\d+\b/);
  assert.match(reply.basis, /not sent to the AI: .*zebedayo/);
});

test('Seer AI puts names back, checks figures, follows the role and survives an outage', async () => {
  const db = resetDbForTests(':memory:'); seedDatabase(db);
  const loan = db.prepare("SELECT * FROM facilities WHERE product_family<>'SALARY_ADVANCE' AND outstanding_principal_cents>0 LIMIT 1").get() as any;
  const plan = (s: Sent) => ({ lookups: [{ name: 'loans', args: { ref: s.user.match(/R\d+/)![0] } }] });
  const row = (s: Sent) => JSON.parse(s.user.slice(s.user.indexOf('\n') + 1)).records[0].rows[0];
  const good = await ask(db, `What is the balance on ${loan.facility_no}?`, [plan, (s: Sent) => ({ answer: `${row(s).who} owes KES ${row(s).wholeLoanBalance.toLocaleString('en-KE')} on ${row(s).loan}.` })]);
  assert.equal(good.reply.source, 'GROQ');
  assert.ok(good.reply.answer.startsWith(loan.obligor_name + ' owes') && good.reply.answer.endsWith(loan.facility_no + '.'), good.reply.answer);
  assert.equal(good.reply.tables[0].count, 1);
  // A made-up figure or ID is never shown.
  for (const answer of ['The balance is KES 987,654,321.', 'R999 owes money.']) {
    const { reply } = await ask(db, `What is the balance on ${loan.facility_no}?`, [plan, { answer }]);
    assert.equal(reply.source, 'RECORDS'); assert.ok(!reply.answer.includes('987') && !reply.answer.includes('R999'));
  }
  assert.ok(figuresMatch('KES 24,384 due 13/11/2026', '{"a":24384,"d":"2026-11-13"}')); assert.ok(!figuresMatch('KES 24,385', '{"a":24384}'));
  // A name the app does not know finds nothing, rather than everybody.
  assert.equal((await ask(db, 'What does Zebedayo owe?', [{ lookups: [{ name: 'loans', args: { who: 'unknown' } }] }, { answer: 'No records were found.' }])).reply.tables[0].count, 0);
  const down = await ask(db, 'Which loans are overdue?', []);
  assert.equal(down.reply.source, 'STANDARD'); assert.equal(down.reply.tables[0].title, 'Overdue loans');
  await assert.rejects(ask(db, 'Show loans', [{ lookups: [{ name: 'loans', args: {} }] }], (id) => id === 'payments:inbound'), SeerDenied);
  const part = await ask(db, 'Show digital loans', [{ lookups: [{ name: 'loans', args: {} }] }, { answer: 'Done.' }], (id) => id === 'loans:digital-infra');
  assert.ok(part.reply.tables[0].rows.every((r) => r[2] === 'Digital infrastructure'));
});
