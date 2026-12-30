import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { sendAccountMail } from './loginMfa.js';

export function newFirstPassword() {
  // Keep the entire random portion and ensure all four character classes.
  return randomBytes(15).toString('base64url') + 'Az4!';
}

// Called in the same transaction as the password hash update.
export function requireFirstSignIn(db: DatabaseSync, userId: string) {
  db.prepare('UPDATE users SET must_change_password=1 WHERE id=?').run(userId);
  db.prepare('INSERT INTO sme_first_passwords(user_id,expires_ms) VALUES (?,?)').run(userId,Date.now()+86400000);
}

export async function sendSmeWelcome(contactEmail: string, firstPassword: string) {
  await sendAccountMail({email:contactEmail}, 'Welcome to the MKASH SME portal', [
    'Your MKASH SME account is ready.',
    'Sign in at https://sme.mkash.co.ke/',
    'Email: '+contactEmail,
    'Temporary password: '+firstPassword,
    'This first password expires in 24 hours. Choose SMS, enter the code sent to your registered phone, then set your own password before accessing your account.',
    'If the password has expired, select Forgot password on the SME sign-in page.',
    'Keep your password and codes private. If you did not expect this email, call MKASH on 0722 592 592.'
  ].join('\n\n'));
}
