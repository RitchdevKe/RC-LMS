import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDbForTests } from '../src/db/index.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/app.js';

test('A user stays signed in on one device: the newest sign-in ends the earlier one and says why', async () => {
  const db = resetDbForTests(':memory:');
  seedDatabase(db);
  const server = createApp({ skipSeed: true }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/auth/`;
  const real = globalThis.fetch, key = process.env.TILIL_API_KEY, clock = Date.now;
  let code = '', ahead = 0;
  try {
    process.env.TILIL_API_KEY = 'test-only';
    Date.now = () => clock() + ahead;
    globalThis.fetch = (async (_url: unknown, init: any) => { code = JSON.parse(String(init.body)).message.match(/code (\d{6})/)[1]; return Response.json([{ status_code: 1000 }]); }) as typeof fetch;
    const signIn = async (device: string) => {
      const post = async (path: string, data: object) => (await real(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': device }, body: JSON.stringify(data) })).json() as any;
      const { challenge } = await post('login', { identifier: 'admin@ritchcapital.co.ke', password: 'Ritch@2026!' });
      await post('mfa/send', { challenge, method: 'sms' });
      const done = await post('mfa/verify', { challenge, method: 'sms', code });
      assert.ok(done.token, JSON.stringify(done));
      return String(done.token);
    };
    const me = async (token: string) => { const r = await real(base + 'session', { headers: { Authorization: 'Bearer ' + token } }); return { status: r.status, body: await r.json() as any }; };

    const laptop = await signIn('Mozilla/5.0 (Windows NT 10.0) Chrome/130.0');
    assert.equal((await me(laptop)).status, 200);
    ahead = 61_000; // one text a minute
    const phone = await signIn('Mozilla/5.0 (Linux; Android 14) Chrome/130.0');
    assert.equal((await me(phone)).status, 200);
    const ended = await me(laptop);
    assert.equal(ended.status, 401);
    assert.equal(ended.body.reason, 'OTHER_DEVICE');
    assert.match(ended.body.error, /another device: Android \(Chrome\)/);
    assert.equal(db.prepare("SELECT count(*) n FROM sessions WHERE user_id='usr_admin_1'").get()!.n, 1);
    // Signing out normally is not blamed on another device.
    await real(base + 'logout', { method: 'POST', headers: { Authorization: 'Bearer ' + phone } });
    assert.equal((await me(phone)).body.reason, undefined);
  } finally {
    globalThis.fetch = real; Date.now = clock;
    if (key === undefined) delete process.env.TILIL_API_KEY; else process.env.TILIL_API_KEY = key;
    server.close();
  }
});
