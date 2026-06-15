import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { bounceToConsoleLogin } from './consoleBounce'

// consoleBounce reads window.location + sessionStorage directly; the vitest env
// here is `node` (no jsdom), so stub both with minimal in-memory fakes.
function stubWindow(pathname: string, search = '') {
  const replace = vi.fn()
  const store = new Map<string, string>()
  vi.stubGlobal('window', {
    location: { pathname, search, replace },
    dispatchEvent: vi.fn(),
  })
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  })
  return { replace }
}

describe('bounceToConsoleLogin', () => {
  beforeEach(() => vi.unstubAllGlobals())
  afterEach(() => vi.unstubAllGlobals())

  it('does NOT redirect from a public auth route (a reset-password / verify / invite link)', () => {
    // Regression: a background authed probe (push-config) 401s on the reset-
    // password page and its refresh fails — that must not yank the user to /login.
    for (const path of ['/auth/reset-password', '/reset-password', '/verify-email', '/register', '/invites/abc']) {
      const { replace } = stubWindow(path, '?token=xyz')
      expect(bounceToConsoleLogin()).toBe(false)
      expect(replace).not.toHaveBeenCalled()
    }
  })

  it('no-ops when already on the login page', () => {
    const { replace } = stubWindow('/login')
    expect(bounceToConsoleLogin()).toBe(true)
    expect(replace).not.toHaveBeenCalled()
  })

  it('redirects a signed-out visitor on a PROTECTED route to /login, preserving where they were', () => {
    const { replace } = stubWindow('/workspaces/ws_1/c/global', '?x=1')
    expect(bounceToConsoleLogin()).toBe(true)
    expect(replace).toHaveBeenCalledWith('/login?from=%2Fworkspaces%2Fws_1%2Fc%2Fglobal%3Fx%3D1')
  })
})
