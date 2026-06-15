import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'
import { API_ROUTES, serviceForPath, isApiPath } from './apiRoutes'

describe('API_ROUTES table', () => {
  it('every declared prefix resolves to its own service', () => {
    for (const route of API_ROUTES) {
      // a child path under the prefix must resolve to the same owning service
      expect(serviceForPath(`${route.prefix}/x`)).toBe(route.service)
    }
  })

  it('routes the two prefixes that caused the prod outage (Suite + Cost)', () => {
    // /v1/modules → Suite "Couldn't load the suite"; /v1/api/usage → Cost dashboard.
    // Both were in the Vite dev proxy but missing from the prod shim → 200 text/html.
    expect(serviceForPath('/v1/modules/available')).toBe('workspaces')
    expect(serviceForPath('/v1/api/usage/rollup')).toBe('workspaces')
    expect(serviceForPath('/v1/api/usage/stream')).toBe('workspaces')
  })

  it('matches at a word boundary so /v1/me never swallows /v1/members', () => {
    expect(serviceForPath('/v1/me')).toBe('accounts')
    expect(serviceForPath('/v1/me/profile')).toBe('accounts')
    expect(serviceForPath('/v1/members')).toBe('workspaces')
    expect(serviceForPath('/v1/members/123')).toBe('workspaces')
  })

  it('returns null for unrouted paths (caller leaves them untouched)', () => {
    expect(serviceForPath('/v1/__nope__/x')).toBeNull()
    expect(serviceForPath('/healthz')).toBeNull()
    expect(isApiPath('/v1/workspaces')).toBe(true)
    expect(isApiPath('/static/logo.svg')).toBe(false)
  })
})

// DRIFT GUARD — the reason this whole table exists. Scan the source tree for every API path that is
// written as a string/template literal (`'/v1/...'` or `` `/api/sandbox...` ``) and assert the table
// knows how to route it. If someone adds a raw-relative fetch to a NEW prefix and forgets to register
// it here, this fails in CI — instead of in production, the way /v1/modules and /v1/api/usage did.
describe('API_ROUTES covers every API path literal in src/', () => {
  const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  // A path that BEGINS a string/template literal: a quote/backtick immediately followed by the path.
  // This is exactly how API calls are written (`fetch('/v1/...')`, `client.get('/v1/...')`) and it
  // skips base-prepended absolutes (`${BASE}/v1/...`) and prose, keeping false positives near zero.
  const LITERAL = /['"`]((?:\/v1\/|\/api\/sandbox)[A-Za-z0-9_/-]*)/g

  function walk(dir: string): string[] {
    const out: string[] = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { out.push(...walk(full)); continue }
      if (!/\.(ts|tsx)$/.test(entry.name)) continue
      if (/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) continue // tests carry intentional non-routes
      out.push(full)
    }
    return out
  }

  it('has a route for each /v1 and /api/sandbox literal used in app code', () => {
    const offenders: string[] = []
    for (const file of walk(SRC)) {
      const text = readFileSync(file, 'utf8')
      for (const m of text.matchAll(LITERAL)) {
        const apiPath = m[1]
        if (apiPath === '/v1/' || apiPath === '/v1') continue // fully-dynamic prefix — can't classify
        if (!isApiPath(apiPath)) {
          offenders.push(`${path.relative(SRC, file)} → ${apiPath}`)
        }
      }
    }
    expect(
      offenders,
      `Unrouted API path literal(s) found. Add the prefix to src/shared/api/apiRoutes.ts:\n  ${offenders.join('\n  ')}`,
    ).toEqual([])
  })
})
