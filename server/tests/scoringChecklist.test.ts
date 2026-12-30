import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';

test('AI assessment lists which company papers are uploaded and which remain', async () => {
  const db = resetDbForTests(':memory:'), key = process.env.GROQ_API_KEY;
  delete process.env.GROQ_API_KEY; // Never send test papers to the review provider.
  seedDatabase(db);
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api';
  try {
    db.exec("DELETE FROM documents WHERE subject_id='sme_1'; UPDATE smes SET is_isp_telecom=0 WHERE id='sme_1'");
    db.exec("UPDATE users SET portal='CLIENT',role='CLIENT_ADMIN',role_id='rol_client_admin' WHERE id='usr_sme1_app'");
    const token = createSessionForUser('usr_sme1_app');
    const call = async (path: string, body?: object) => {
      const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
      return { status: r.status, json: await r.json() };
    };
    const state = async () => {
      const { json } = await call('/client-smart/scoring');
      const pillar = json.checklist.find((p: any) => p.key === 'companyCompliance');
      return { done: json.checklistCoverage.companyCompliance, all: json.checklist,
        items: Object.fromEntries(pillar.items.map((i: any) => [i.key, i.state])), detail: pillar.items };
    };
    const assessmentUpload = async (docCategory: string, fileName: string) => {
      const r = await call('/client-smart/scoring/documents', { docCategory, title: fileName, fileName, mimeType: 'image/jpeg', contentBase64: Buffer.from('test ' + fileName).toString('base64') });
      assert.equal(r.status, 201, r.json.error);
      return r.json.document;
    };
    const documentsUpload = async (docType: string, title: string, expiryDate?: string) => {
      const r = await call('/crm/kyc/documents', { docType, title, fileName: docType.toLowerCase() + '.pdf', expiryDate, contentBase64: Buffer.from(title).toString('base64') });
      assert.equal(r.status, 201, r.json.error);
      return r.json.document.id as string;
    };

    assert.deepEqual((await state()).items, { COMPANY_CR12: 'MISSING', CERT_INCORPORATION: 'MISSING', KRA_PIN: 'MISSING', KRA_TCC: 'MISSING', ISP_CAK_LICENCE: 'MISSING' });

    // One paper must not complete the whole group.
    const cr12 = await assessmentUpload('COMPANY_CR12', 'cr12.jpg');
    let now = await state();
    assert.equal(now.done, false);
    assert.equal(now.items.COMPANY_CR12, 'UPLOADED');
    assert.equal(now.items.KRA_TCC, 'MISSING');
    const original = await fetch(base + '/client-smart/scoring/documents/' + cr12.id + '/source', { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(original.status, 200);
    assert.equal(await original.text(), 'test cr12.jpg');
    assert.match(original.headers.get('content-disposition') || '', /attachment/);

    // Papers uploaded under Documents count too. A PIN certificate is not a tax compliance certificate.
    await documentsUpload('KRA_PIN', 'Company PIN');
    now = await state();
    assert.equal(now.items.KRA_PIN, 'UPLOADED');
    assert.equal(now.items.KRA_TCC, 'MISSING');
    assert.equal(now.detail.find((i: any) => i.key === 'KRA_PIN').source, 'DOCUMENTS');

    await documentsUpload('BUSINESS_CERTIFICATE', 'Registration');
    const tcc = await documentsUpload('KRA_TAX_COMPLIANCE', 'TCC', '2099-01-01');
    now = await state();
    assert.equal(now.done, true); // The sector licence is optional here.
    assert.equal(now.items.KRA_TCC, 'UPLOADED');

    db.prepare("UPDATE documents SET status='VERIFIED' WHERE id=?").run(tcc);
    assert.equal((await state()).items.KRA_TCC, 'VERIFIED');
    db.prepare("UPDATE documents SET expiry_date='2020-01-01' WHERE id=?").run(tcc);
    now = await state();
    assert.equal(now.items.KRA_TCC, 'REPLACE');
    assert.equal(now.done, false);
    db.prepare("UPDATE documents SET expiry_date=NULL,status='REJECTED',notes='Page two is missing' WHERE id=?").run(tcc);
    assert.match((await state()).detail.find((i: any) => i.key === 'KRA_TCC').note, /Page two is missing/);

    db.exec("UPDATE documents SET status='PENDING',notes=NULL WHERE subject_id='sme_1'; UPDATE smes SET is_isp_telecom=1 WHERE id='sme_1'");
    assert.equal((await state()).done, false); // An internet company needs its licence.

    // A CRB report counts only after MKASH checks it.
    await assessmentUpload('CRB_REPORT', 'crb.jpg');
    const crb = (await state()).all.find((p: any) => p.key === 'crb');
    assert.equal(crb.items[0].state, 'UPLOADED');
    assert.equal(crb.done, false);

    const run = await call('/client-smart/scoring/assess', { declaredMonthlyRevenueKes: 500000, declaredMonthlyExpenseKes: 200000 });
    assert.equal(run.status, 201, run.json.error);
    assert.ok(run.json.run.reasonCodes.source.checklist.some((i: any) => i.key === 'KRA_TCC' && i.state === 'UPLOADED'));
    assert.equal(run.json.run.qualifying_limit_cents, 0); // Papers and typed figures never create a limit.
  } finally {
    if (key !== undefined) process.env.GROQ_API_KEY = key;
    server.close();
  }
});
