import { describe, it, expect, vi, afterEach } from 'vitest'
import { withViewTransition } from './viewTransition'

const originalDocument = globalThis.document

afterEach(() => {
  if (originalDocument) (globalThis as { document?: unknown }).document = originalDocument
  else delete (globalThis as { document?: unknown }).document
})

describe('withViewTransition', () => {
  it('calls the callback immediately when document is undefined (node/SSR)', () => {
    delete (globalThis as { document?: unknown }).document
    const fn = vi.fn()
    withViewTransition(fn)
    expect(fn).toHaveBeenCalledOnce()
  })

  it('calls the callback synchronously when startViewTransition is missing (older browser)', () => {
    ;(globalThis as { document?: unknown }).document = {} as Document
    const fn = vi.fn()
    withViewTransition(fn)
    expect(fn).toHaveBeenCalledOnce()
  })

  it('delegates to startViewTransition when available', () => {
    const start = vi.fn((cb: () => void) => { cb() })
    ;(globalThis as { document?: unknown }).document = { startViewTransition: start } as unknown as Document
    const fn = vi.fn()
    withViewTransition(fn)
    expect(start).toHaveBeenCalledOnce()
    expect(fn).toHaveBeenCalledOnce()
  })

  it('does not throw if startViewTransition itself defers the callback', () => {
    const start = vi.fn() // never invokes the callback
    ;(globalThis as { document?: unknown }).document = { startViewTransition: start } as unknown as Document
    expect(() => withViewTransition(() => {})).not.toThrow()
    expect(start).toHaveBeenCalledOnce()
  })
})
