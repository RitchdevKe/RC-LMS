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

export const PASSWORD_RULE = 'Use 12 to 128 characters, at least five different characters, and no leading or trailing spaces.';

// One policy for every password an administrator or team manager sets. The value is checked
// and stored exactly as typed: it is never trimmed. Admin-set passwords must still be changed
// at first sign-in (users.must_change_password).
export function passwordPolicyError(value: unknown, email?: string | null): string | null {
  if (typeof value !== 'string' || value.length < 12 || value.length > 128 || value.trim() !== value ||
      new Set(value).size < 5 || (email && value.toLowerCase() === String(email).trim().toLowerCase()))
    return PASSWORD_RULE;
  return null;
}
