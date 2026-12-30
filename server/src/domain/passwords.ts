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

export const PASSWORD_RULE = 'Use at least 8 characters with an uppercase letter, a lowercase letter, a number and a special character. Avoid your email address, repeated characters, and spaces at the start or end.';

// One policy for every new password, on every portal. The value is checked
// and stored exactly as typed: it is never trimmed. Admin-set passwords must still be changed
// at first sign-in (users.must_change_password).
export function passwordPolicyError(value: unknown, email?: string | null): string | null {
  if (typeof value !== 'string' || value.length < 8 || value.length > 128 || value.trim() !== value ||
      ![/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9\s]/].every((kind) => kind.test(value)) || new Set(value).size < 5 || (email && value.toLowerCase() === String(email).trim().toLowerCase()))
    return PASSWORD_RULE;
  return null;
}
