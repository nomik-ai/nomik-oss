import { describe, it, expect, vi } from 'vitest'
import { QueryClient, QueryObserver, keepPreviousData } from '@tanstack/react-query'
import { scopePendingClass, noScopeBleed } from './scopeTransition'

// Gate for the scope-transition primitives (cache-refactor F7 + the sensitive-data
// opt-out). The behavioural half drives a real QueryObserver against a client whose
// GLOBAL default is `placeholderData: keepPreviousData` (exactly shared/lib/
// queryClient.ts) — so we prove, not assert by construction, that:
//   - a normal query keeps the prior scope's data across a key change (the snappy
//     default the whole app relies on), and
//   - a query using `noScopeBleed` OPTS OUT — it drops to a clean loading state with
//     NO prior-scope data, which is what approvals/money/grants need so a workspace
//     switch never flashes the previous tenant's actionable rows or figures.

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { placeholderData: keepPreviousData, retry: false, gcTime: Infinity, staleTime: 0 },
    },
  })
}

describe('scopePendingClass', () => {
  it('adds the fade only while pending; always carries the transition', () => {
    expect(scopePendingClass(true)).toContain('opacity-60')
    expect(scopePendingClass(true)).toContain('transition-opacity')
    expect(scopePendingClass(false)).not.toContain('opacity-60')
    expect(scopePendingClass(false)).toContain('transition-opacity')
  })
})

describe('noScopeBleed — sensitive-data opt-out from the global keepPreviousData default', () => {
  it('is a placeholderData function that yields no placeholder', () => {
    expect(noScopeBleed()).toBeUndefined()
  })

  it('a DEFAULT query keeps the prior scope on screen across a key change (the global behaviour)', async () => {
    const qc = makeClient()
    const observer = new QueryObserver<string>(qc, {
      queryKey: ['scoped', 'A'],
      queryFn: () => Promise.resolve('A-data'),
    })
    const unsub = observer.subscribe(() => {})
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe('A-data'))

    // Switch scope to B; B never resolves so we can inspect the in-flight window.
    observer.setOptions({ queryKey: ['scoped', 'B'], queryFn: () => new Promise<string>(() => {}) })
    const r = observer.getCurrentResult()
    expect(r.data).toBe('A-data')          // prior scope STILL shown…
    expect(r.isPlaceholderData).toBe(true) // …flagged as a placeholder

    unsub()
    qc.clear()
  })

  it('a noScopeBleed query DROPS the prior scope on a key change (clean load, no bleed)', async () => {
    const qc = makeClient()
    const observer = new QueryObserver<string>(qc, {
      queryKey: ['scoped', 'A'],
      queryFn: () => Promise.resolve('A-data'),
      placeholderData: noScopeBleed,
    })
    const unsub = observer.subscribe(() => {})
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe('A-data'))

    observer.setOptions({
      queryKey: ['scoped', 'B'],
      queryFn: () => new Promise<string>(() => {}),
      placeholderData: noScopeBleed,
    })
    const r = observer.getCurrentResult()
    expect(r.data).toBeUndefined()          // prior scope GONE — no cross-tenant bleed
    expect(r.isPlaceholderData).toBe(false) // no placeholder
    expect(r.isLoading).toBe(true)          // a clean loading state for the new scope

    unsub()
    qc.clear()
  })
})
