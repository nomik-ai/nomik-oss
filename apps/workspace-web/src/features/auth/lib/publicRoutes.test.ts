import { describe, it, expect } from 'vitest'
import { isPublicAuthPath } from './publicRoutes'

describe('isPublicAuthPath', () => {
  it('matches the public auth routes in both top-level and /auth/* shapes', () => {
    for (const p of ['/login', '/register', '/forgot-password', '/reset-password', '/verify-email', '/verify-email/confirm', '/sso/error']) {
      expect(isPublicAuthPath(p)).toBe(true)
      expect(isPublicAuthPath(`/auth${p}`)).toBe(true)
    }
  })

  it('tolerates a trailing slash', () => {
    expect(isPublicAuthPath('/auth/reset-password/')).toBe(true)
  })

  it('matches the token-bearing invite-accept route', () => {
    expect(isPublicAuthPath('/invites/abc123')).toBe(true)
  })

  it('does NOT match protected app routes (they still bootstrap the session)', () => {
    expect(isPublicAuthPath('/')).toBe(false)
    expect(isPublicAuthPath('/workspaces/ws_1')).toBe(false)
    expect(isPublicAuthPath('/account')).toBe(false)
    expect(isPublicAuthPath('/manage/connectors')).toBe(false)
    expect(isPublicAuthPath('/loginhelp')).toBe(false) // not a prefix match
  })
})
