import { describe, it, expect } from 'vitest'
import { passwordIssue, isValidPassword } from './passwordPolicy'

// Locks the FE policy to accounts-api's User.isValidPassword. If the server rule
// changes, this test must change with it — otherwise the FE under/over-guides
// and users hit a generic 422 (the original "reset doesn't work" report).
describe('passwordIssue', () => {
  it('accepts a password meeting every requirement', () => {
    expect(passwordIssue('Passw0rd!')).toBeNull()
    expect(isValidPassword('Passw0rd!')).toBe(true)
  })

  it('flags the first unmet requirement, in build-up order', () => {
    expect(passwordIssue('aB1!')).toBe('Use at least 8 characters.')          // too short
    expect(passwordIssue('password1!')).toBe('Mix upper- and lower-case letters.') // no upper
    expect(passwordIssue('PASSWORD1!')).toBe('Mix upper- and lower-case letters.') // no lower
    expect(passwordIssue('Password!')).toBe('Include a number.')              // no digit
    expect(passwordIssue('Password1')).toBe('Include a special character (!@#$%^&*).') // no special
  })

  it('rejects the common 8-char-but-simple password that motivated the fix', () => {
    // The page used to say "At least 8 characters" and gate only on length, so
    // this passed the client and 422'd on the server.
    expect(isValidPassword('password')).toBe(false)
  })
})
