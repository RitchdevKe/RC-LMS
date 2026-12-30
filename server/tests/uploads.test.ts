import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_MB } from '../src/domain/uploadLimit.js';
import { compressUpload, pdfFromJpegs } from '../src/domain/compressUpload.js';

test('Documents of up to the full limit are accepted, and only from signed-in people', async () => {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/`;
  const send = async (path: string, body: unknown, token = createSessionForUser('usr_admin_1')) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  const paper = (size: number) => ({ subjectType: 'SME', subjectId: 'sme_1', docType: 'BANK_STATEMENT', title: 'Statement', fileName: 'statement.pdf', contentBase64: Buffer.alloc(size, 7).toString('base64') });
  try {
    const full = await send('crm/kyc/documents', paper(MAX_UPLOAD_BYTES));
    assert.equal(full.status, 201, full.body?.error);
    assert.equal((db.prepare('SELECT length(content) n FROM kyc_document_files WHERE document_id=?').get(full.body.document.id) as any).n, MAX_UPLOAD_BYTES);
    for (const extra of [1, 3 * 1024 * 1024]) {
      const over = await send('crm/kyc/documents', paper(MAX_UPLOAD_BYTES + extra));
      assert.ok([400, 413].includes(over.status));
      assert.match(over.body.error, new RegExp(`${MAX_UPLOAD_MB} MB`));
    }
    assert.equal((await send('crm/kyc/documents', paper(10), 'rc_mfa_' + '0'.repeat(64))).status, 401);
    assert.equal((await send('crm/kyc/documents', { ...paper(10), contentBase64: 'not*base64!' })).status, 400);
    // Every other address keeps the smaller limit.
    assert.equal((await send('credit/applications', { purpose: 'x'.repeat(21 * 1024 * 1024) })).status, 413);
  } finally { await new Promise<void>((ok) => server.close(() => ok())); }
});

test('Files that must stay as sent are never altered, and scans are rebuilt page by page', async () => {
  const big = (start: string) => Buffer.concat([Buffer.from(start), Buffer.alloc(3 * 1024 * 1024, 1)]);
  for (const bytes of [big('PK'), big('%PDF-1.4 /ByteRange [0 1]'), big('%PDF-1.4 damaged'), Buffer.from('%PDF-1.4')]) {
    const stored = await compressUpload(bytes);
    assert.ok(stored.bytes.equals(bytes));
    assert.equal(stored.compressedFrom, undefined);
  }
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 200, 0, 100, 1, 1, 0x11, 0, 0xff, 0xd9]);
  const pdf = pdfFromJpegs([jpeg, jpeg]).toString('latin1');
  assert.match(pdf, /\/Count 2/);
  assert.equal(pdf.match(/MediaBox \[0 0 421\.00 842\.00\]/g)?.length, 2);
  const table = Number(/startxref\n(\d+)/.exec(pdf)![1]);
  assert.equal(pdf.slice(table, table + 4), 'xref');
  assert.throws(() => pdfFromJpegs([Buffer.from('nothing')]));
});

test('The screens and the server agree on the largest file', () => {
  assert.match(fs.readFileSync(new URL('../../client/src/utils/uploads.ts', import.meta.url), 'utf8'), new RegExp(`MAX_UPLOAD_MB = ${MAX_UPLOAD_MB};`));
});
