import { describe, it, expect, beforeEach } from 'vitest'
import { serializeByKey, __resetWriteChains } from './serializeWrites'

beforeEach(() => __resetWriteChains())

// A deferred promise + a shared log to observe interleaving deterministically.
function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('serializeByKey', () => {
  it('runs same-key tasks strictly sequentially (read-merge-write cannot interleave)', async () => {
    const order: string[] = []
    const dA = deferred<void>()
    const dB = deferred<void>()

    const a = serializeByKey('rec1', async () => { order.push('A:start'); await dA.promise; order.push('A:end'); return 'a' })
    const b = serializeByKey('rec1', async () => { order.push('B:start'); await dB.promise; order.push('B:end'); return 'b' })

    // B must not even START until A settles — the whole point (no concurrent read-merge-write on rec1).
    await Promise.resolve()
    expect(order).toEqual(['A:start'])

    dA.resolve(); await a
    dB.resolve()
    await expect(b).resolves.toBe('b')
    expect(order).toEqual(['A:start', 'A:end', 'B:start', 'B:end'])
  })

  it('runs different-key tasks concurrently', async () => {
    const order: string[] = []
    const d1 = deferred<void>()
    const d2 = deferred<void>()
    const p1 = serializeByKey('rec1', async () => { order.push('1:start'); await d1.promise; return 1 })
    const p2 = serializeByKey('rec2', async () => { order.push('2:start'); await d2.promise; return 2 })

    await Promise.resolve()
    expect(order).toEqual(['1:start', '2:start'])   // both started — distinct chains
    d1.resolve(); d2.resolve()
    expect(await Promise.all([p1, p2])).toEqual([1, 2])
  })

  it('a failed task does not wedge the next same-key task', async () => {
    const a = serializeByKey('rec1', async () => { throw new Error('boom') })
    await expect(a).rejects.toThrow('boom')
    const b = serializeByKey('rec1', async () => 'ok')
    await expect(b).resolves.toBe('ok')
  })

  it('preserves submission order across a burst', async () => {
    const seen: number[] = []
    const tasks = Array.from({ length: 5 }, (_, i) =>
      serializeByKey('rec1', async () => { await Promise.resolve(); seen.push(i); return i }))
    await Promise.all(tasks)
    expect(seen).toEqual([0, 1, 2, 3, 4])
  })
})
