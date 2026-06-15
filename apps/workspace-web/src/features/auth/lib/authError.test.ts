import { describe, it, expect } from 'vitest'
import { describeAuthError } from './authError'
import { AuthApiError } from '../api/authApi'

describe('describeAuthError', () => {
  it('treats a 400 on a token flow as an expired/invalid link (recoverable)', () => {
    const v = describeAuthError(new AuthApiError('This password reset link is invalid or has expired.', 400))
    expect(v.kind).toBe('expired')
    expect(v.message).toMatch(/expired/i)
  })

  it('maps 429 to a calm rate-limit message, not the raw server text', () => {
    expect(describeAuthError(new AuthApiError('rate limited', 429)).kind).toBe('rate-limited')
  })

  it('maps 5xx and network failures to "unavailable"', () => {
    expect(describeAuthError(new AuthApiError('boom', 503)).kind).toBe('unavailable')
    expect(describeAuthError(new TypeError('Failed to fetch')).kind).toBe('unavailable') // no status
  })

  it('surfaces the server reason for 401/403/422', () => {
    const v = describeAuthError(new AuthApiError('Password must be ≥8 chars with upper, lower, number, and special', 422))
    expect(v.kind).toBe('invalid')
    expect(v.message).toMatch(/special/)
  })
})
