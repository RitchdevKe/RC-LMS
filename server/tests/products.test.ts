import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { createSessionForUser } from '../src/middleware/auth.js';
import { installProductLinks } from '../src/domain/products.js';

test('Products can be registered, edited and deleted, each loan keeps its own product, and used products cannot be deleted', async () => {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const root = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/credit/';
  const maker = createSessionForUser('usr_admin_1'), checker = createSessionForUser('usr_credit_1');
  const api = async (method: string, path: string, body: object | undefined, status: number, token = maker) => {
    const res = await fetch(root + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json() as any;
    assert.equal(res.status, status, `${method} ${path}: ${data.error || ''}`);
    return data;
  };
  const approve = (id: string, status = 200) => api('POST', `products/pricing-requests/${id}/decide`, { decision: 'APPROVE' }, status, checker);
  const standard = (family: string) => db.prepare('SELECT id FROM products WHERE family=? AND is_default=1').all(family).map((p) => p.id);
  const fresh = { family: 'WORKING_CAPITAL', code: 'wc-boda', name: 'Boda Fleet Loan', structure: 'TERM', interestRateBps: 450, feeBps: 100,
    minAmountKes: 5000, maxAmountKes: 900000, reason: 'New market segment' };
  try {
    // Every seeded loan and application is linked, with exactly one standard product per loan type.
    assert.equal(db.prepare('SELECT count(*) n FROM facilities WHERE product_id IS NULL').get()!.n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM credit_applications WHERE product_id IS NULL').get()!.n, 0);
    assert.deepEqual(standard('WORKING_CAPITAL'), ['prd_wc']);

    // Registration is validated, needs permission, and waits for approval.
    await api('POST', 'products', { ...fresh, family: 'OTHER' }, 400);
    await api('POST', 'products', { ...fresh, family: 'toString' }, 400);
    await api('POST', 'products', { ...fresh, code: 'WC-ISP-V1' }, 400);
    await api('POST', 'products', { ...fresh, structure: 'ADVANCE' }, 400);
    await api('POST', 'products', { ...fresh, family: 'PAYROLL_FINANCING', structure: 'REVOLVING', minAmountKes: 1000000 }, 400);
    await api('POST', 'products', { ...fresh, reason: '' }, 400);
    await api('POST', 'products', { ...fresh, family: 'SALARY_ADVANCE', structure: 'ADVANCE' }, 400);
    await api('POST', 'products', fresh, 403, createSessionForUser('usr_sme1_app'));
    const { request } = await api('POST', 'products', fresh, 202);
    await api('POST', 'products', fresh, 409);
    assert.equal(db.prepare("SELECT 1 FROM products WHERE code='WC-BODA'").get(), undefined);
    await api('POST', `products/pricing-requests/${request.id}/decide`, { decision: 'APPROVE' }, 403);
    const { product } = await approve(request.id);
    assert.equal(product.code, 'WC-BODA');
    assert.deepEqual(standard('WORKING_CAPITAL'), ['prd_wc'], 'a new product does not replace the standard one');

    // An application and its loan take the chosen product's price and limits, not the standard one's.
    db.exec("UPDATE smes SET kyb_status='VERIFIED',status='ACTIVE',working_capital_enabled=1 WHERE id='sme_1'");
    const ask = { productFamily: 'WORKING_CAPITAL', productId: product.id, borrowerType: 'SME', borrowerId: 'sme_1', structure: 'TERM',
      requestedAmountKes: 6000, tenorDays: 60, purpose: 'Two motorcycles' };
    await api('POST', 'applications', { ...ask, productId: 'prd_pf' }, 400);
    await api('POST', 'applications', { ...ask, structure: 'REVOLVING' }, 400);
    await api('POST', 'applications', { ...ask, productId: 'prd_wc', requestedAmountKes: 60000000 }, 400); // above the standard product's maximum
    const { application } = await api('POST', 'applications', ask, 201);
    assert.equal(application.product_id, product.id);
    assert.match((await api('DELETE', `products/${product.id}`, { reason: 'Not needed' }, 409)).error, /open application/);
    const { facility } = await api('POST', `applications/${application.id}/decide`,
      { decision: 'APPROVE', rationale: 'Verified', disburseImmediately: false }, 200, checker);
    assert.deepEqual([facility.product_id, facility.interest_rate_bps, facility.fee_bps], [product.id, 450, 100]);

    // Editing changes the name and future pricing only; it can also become the standard product.
    const edit = await api('PATCH', `products/${product.id}/pricing`, { name: 'Boda Loan', interestRateBps: 500, isDefault: true, reason: 'Rename' }, 202);
    const edited = (await approve(edit.request.id)).product;
    assert.deepEqual([edited.name, edited.interest_rate_bps, edited.version], ['Boda Loan', 500, 2]);
    assert.deepEqual(standard('WORKING_CAPITAL'), [product.id]);
    assert.equal(db.prepare('SELECT interest_rate_bps r FROM facilities WHERE id=?').get(facility.id)!.r, 450);
    await api('PATCH', `products/${product.id}/pricing`, { isDefault: false, reason: 'x' }, 400);

    // A product with any loan, even a settled one, cannot be deleted.
    db.prepare("UPDATE facilities SET status='SETTLED' WHERE id=?").run(facility.id);
    assert.match((await api('DELETE', `products/${product.id}`, { reason: 'Not needed' }, 409)).error, /1 loan attached/);
    await api('DELETE', 'products/prd_sa', { reason: 'Not needed' }, 409);

    // An unused one can. Deletion is refused if a loan arrives before approval.
    const second = await api('POST', 'products', { ...fresh, code: 'WC-TEMP', name: 'Temporary', isDefault: true }, 202);
    const temp = (await approve(second.request.id)).product;
    assert.deepEqual(standard('WORKING_CAPITAL'), [temp.id]);
    const late = await api('DELETE', `products/${temp.id}`, { reason: 'Unused' }, 202);
    db.prepare('UPDATE facilities SET product_id=? WHERE id=?').run(temp.id, facility.id);
    await approve(late.request.id, 409);
    db.prepare('UPDATE facilities SET product_id=? WHERE id=?').run(product.id, facility.id);
    const drop = await api('DELETE', `products/${temp.id}`, { reason: 'Unused' }, 202);
    await approve(drop.request.id);
    assert.equal(db.prepare('SELECT 1 FROM products WHERE id=?').get(temp.id), undefined);
    assert.equal(standard('WORKING_CAPITAL').length, 1, 'another product becomes the standard one');
    assert.ok(db.prepare("SELECT 1 FROM audit_events WHERE action='PRODUCT_DELETED' AND entity_id=?").get(temp.id));
    assert.ok((await api('GET', 'products', undefined, 200)).pricingRequests.some((r: any) => r.product_code === 'WC-TEMP'));

    // Running the upgrade again changes nothing.
    const state = () => JSON.stringify(db.prepare('SELECT id,is_default,version FROM products ORDER BY id').all());
    const before = state();
    installProductLinks(db);
    assert.equal(state(), before);
  } finally {
    server.close();
  }
});
