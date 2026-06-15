// Single client-side mirror of accounts-api's password policy
// (services/accounts-api/src/domain/entities/User.ts → isValidPassword):
// ≥8 chars with an upper-case letter, a lower-case letter, a number, and a
// special character (!@#$%^&*). accounts-api is the authority — this exists so
// the user gets specific, instant feedback BEFORE the round-trip instead of a
// generic 422 dead-end. The special set MUST match the server regex.
const SPECIAL = /[!@#$%^&*]/

// Human-readable statement of the rule — render it as the field hint so the
// requirement is visible up front, not discovered on rejection.
export const PASSWORD_REQUIREMENT =
  'At least 8 characters with an upper- and lower-case letter, a number, and a special character (!@#$%^&*).'

// The first unmet requirement as a specific message, or null when the password
// satisfies the policy. Order mirrors how a user builds a password up.
export function passwordIssue(pw: string): string | null {
  if (pw.length < 8) return 'Use at least 8 characters.'
  if (!/[a-z]/.test(pw) || !/[A-Z]/.test(pw)) return 'Mix upper- and lower-case letters.'
  if (!/\d/.test(pw)) return 'Include a number.'
  if (!SPECIAL.test(pw)) return 'Include a special character (!@#$%^&*).'
  return null
}

export const isValidPassword = (pw: string): boolean => passwordIssue(pw) === null
