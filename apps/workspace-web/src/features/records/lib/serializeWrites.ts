// next-UX records-plane #9 (concurrency) — per-key serialization of async writes.
//
// Inline cell edits are read-merge-write (getRecord → spread → updateRecord) because PATCH replaces the
// whole `fields` doc. Two concurrent edits to the SAME record would otherwise lost-update: A reads, B
// reads (both see the old doc), A writes {…, f1:new}, B writes {…, f2:new} OVER A — A's change is gone.
// Funnelling same-record writes through one chain makes each read-merge-write see the previous write's
// result, so both fields survive. Different records still run in parallel (distinct keys, distinct chains).
//
// The chain tail is stored non-rejecting, so one failed write never wedges the next; the chain self-cleans
// when it drains, so the Map can't grow unbounded over a session.
const chains = new Map<string, Promise<unknown>>()

export function serializeByKey<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve()
  const run = prev.then(task, task)                 // run after prev SETTLES (success or failure)
  const tail = run.then(() => undefined, () => undefined) // non-rejecting tail — failures don't wedge the chain
  chains.set(key, tail)
  void tail.then(() => { if (chains.get(key) === tail) chains.delete(key) }) // drop drained chains
  return run
}

/** Test-only: drop all in-flight chain bookkeeping. */
export function __resetWriteChains(): void {
  chains.clear()
}
