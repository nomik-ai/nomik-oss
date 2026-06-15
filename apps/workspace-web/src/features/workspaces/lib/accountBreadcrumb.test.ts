import { describe, it, expect } from 'vitest'
import { accountBreadcrumb } from './accountBreadcrumb'

// GATE — locks the account-shell topbar breadcrumb (SHELL-AND-NAVIGATION.md v1.4):
// when an org/account page renders inside the app shell, the topbar must say where
// you are. Pure deriver → node-env test, the repo's nav/breadcrumb convention.
describe('accountBreadcrumb — the account-shell topbar location read-out', () => {
  it('org detail (:orgId) → Organizations › <org name>, parent links up', () => {
    const c = accountBreadcrumb('/organizations/abc-123', 'abc-123', 'Acme Inc')
    expect(c).toEqual({
      kind: 'detail',
      parent: { label: 'Organizations', to: '/organizations' },
      current: 'Acme Inc',
    })
  })

  it('org detail before the name warms → neutral "Organization", never the bare id', () => {
    expect(accountBreadcrumb('/organizations/abc-123', 'abc-123', undefined)).toMatchObject({ kind: 'detail', current: 'Organization' })
    expect(accountBreadcrumb('/organizations/abc-123', 'abc-123', '   ')).toMatchObject({ current: 'Organization' })
  })

  it(':orgId always wins (detail), independent of the path shape', () => {
    expect(accountBreadcrumb('/anything', 'o1', 'Globex')).toMatchObject({ kind: 'detail', current: 'Globex' })
  })

  it('flat account pages → a single current crumb with the right area', () => {
    expect(accountBreadcrumb('/organizations', undefined, undefined)).toEqual({ kind: 'flat', area: 'organizations', label: 'Organizations' })
    expect(accountBreadcrumb('/members', undefined, undefined)).toEqual({ kind: 'flat', area: 'members', label: 'Members' })
    expect(accountBreadcrumb('/account', undefined, undefined)).toEqual({ kind: 'flat', area: 'account', label: 'Account' })
  })

  it('matches on path PREFIX so nested account routes still resolve', () => {
    expect(accountBreadcrumb('/account/security', undefined, undefined)).toMatchObject({ area: 'account' })
    expect(accountBreadcrumb('/members/anything', undefined, undefined)).toMatchObject({ area: 'members' })
  })

  it('a workspace surface (or any non-account route) → null, so nothing renders', () => {
    expect(accountBreadcrumb('/workspaces/w1/c/global', undefined, undefined)).toBeNull()
    expect(accountBreadcrumb('/', undefined, undefined)).toBeNull()
    expect(accountBreadcrumb('/onboarding', undefined, undefined)).toBeNull()
  })
})
