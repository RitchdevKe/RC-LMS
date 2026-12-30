// Same rule as the API (server/src/domain/passwords.ts), so forms explain a weak password before it is sent.
export const PASSWORD_HINT = 'At least 8 characters, with an uppercase letter, a lowercase letter, a number and a special character such as # or @.';

/** Attributes for every field where a new password is chosen. */
export const PASSWORD_INPUT = {
  minLength: 8,
  maxLength: 128,
  pattern: '(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])(?=.*[^A-Za-z0-9\\s]).{8,128}',
  title: PASSWORD_HINT,
};
