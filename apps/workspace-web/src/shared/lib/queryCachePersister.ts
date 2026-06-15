import { openDB, type IDBPDatabase } from 'idb'

// Async-storage adapter for @tanstack/query-async-storage-persister, backed by
// IndexedDB via the same `idb` library the outbox already uses (no new deps).
// One key, one record — the persister stringifies the entire cache snapshot
// into a single value and reads/writes it atomically; we don't need a keyed
// store. This makes cold-start instant: the persister rehydrates the cache
// before React first renders, so already-fetched data is on screen at frame 1
// (Linear-style local-first feel) and the network fetch becomes a background
// reconcile.

const DB_NAME = 'agentworkspace.query-cache'
const STORE = 'cache'

let dbPromise: Promise<IDBPDatabase> | null = null
function db(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, 1, {
      upgrade(d) {
        if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE)
      },
    })
  }
  return dbPromise
}

// @tanstack/query-async-storage-persister consumes any object that matches
// AsyncStorage — three string-typed methods. Keep the shape minimal; the
// persister itself owns the serde + the throttling.
export const idbAsyncStorage = {
  getItem: async (key: string): Promise<string | null> => {
    const d = await db()
    const value = await d.get(STORE, key)
    return typeof value === 'string' ? value : null
  },
  setItem: async (key: string, value: string): Promise<void> => {
    const d = await db()
    await d.put(STORE, value, key)
  },
  removeItem: async (key: string): Promise<void> => {
    const d = await db()
    await d.delete(STORE, key)
  },
}
