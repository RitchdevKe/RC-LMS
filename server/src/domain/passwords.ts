import crypto from 'node:crypto';

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  return 'scrypt:' + salt + ':' + crypto.scryptSync(password, salt, 32, {N:32768,r:8,p:3,maxmem:67108864}).toString('hex');
}

export function checkPassword(password: string, stored: string): boolean {
  // Existing digests were wrapped without requiring plaintext. Retire this
  // intermediate representation on the next successful verification.
  if (stored.startsWith('legacy-scrypt:')) {
    password = crypto.createHash('sha256').update('ritch_salt_' + password).digest('hex');
    stored = stored.slice('legacy-'.length);
  }
  if (/^[0-9a-f]{64}$/.test(stored)) {
    const legacy = crypto.createHash('sha256').update('ritch_salt_' + password).digest();
    return crypto.timingSafeEqual(legacy,Buffer.from(stored,'hex'));
  }
  if (!/^scrypt:[a-f0-9]{32}:[a-f0-9]{64}$/.test(stored)) return false;
  const [,salt,digest] = stored.split(':');
  return crypto.timingSafeEqual(crypto.scryptSync(password,salt,32,{N:32768,r:8,p:3,maxmem:67108864}),Buffer.from(digest,'hex'));
}
