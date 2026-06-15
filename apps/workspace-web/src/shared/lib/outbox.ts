import { openDB, type IDBPDatabase } from 'idb'

// IDB-backed send outbox. When a postToChannel mutation fails (offline,
// 5xx, lid closed mid-flight) the pending payload is parked here keyed by
// clientId. On the next `online` event OR on app mount we replay each
// entry; a 200 clears it, a 4xx error drops it (server says no), a 5xx /
// network error leaves it queued for the next attempt.
//
// TTL = 1h (per ASK-11 locked). Entries older than that are dropped on
// the next drain without retry; the operator can re-send if they care.

interface OutboxEntry {
  clientId: string         // primary key — matches the optimistic temp on the wire
  channelId: string
  content: string
  mentions: readonly string[]
  enqueuedAt: number       // Date.now() — for TTL
}

const DB_NAME = 'agentworkspace.outbox'
const STORE = 'sends'
const TTL_MS = 60 * 60 * 1000 // 1h per ASK-11

let dbPromise: Promise<IDBPDatabase> | null = null

function db(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, 1, {
      upgrade(d) {
        if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { keyPath: 'clientId' })
      },
    })
  }
  return dbPromise
}

export async function enqueue(entry: Omit<OutboxEntry, 'enqueuedAt'>): Promise<void> {
  const d = await db()
  await d.put(STORE, { ...entry, enqueuedAt: Date.now() } satisfies OutboxEntry)
}

export async function remove(clientId: string): Promise<void> {
  const d = await db()
  await d.delete(STORE, clientId)
}

export async function all(): Promise<OutboxEntry[]> {
  const d = await db()
  return (await d.getAll(STORE)) as OutboxEntry[]
}

// Replay every queued send via the given `send` function. Each entry's
// fate (drop / keep) is determined by what `send` returns:
//   - resolves       → entry removed (server accepted, or 4xx-rejected)
//   - rejects        → entry kept (transient — retry next drain)
// Entries older than TTL_MS are dropped before any send attempt.
export async function drain(send: (e: OutboxEntry) => Promise<void>): Promise<void> {
  const entries = await all()
  const now = Date.now()
  for (const e of entries) {
    if (now - e.enqueuedAt > TTL_MS) {
      await remove(e.clientId)
      continue
    }
    try {
      await send(e)
      await remove(e.clientId)
    } catch {
      // keep — try again next time
    }
  }
}

// Test helper: wipe the IDB. Production code never calls this; it's used
// by vitest to isolate test runs.
export async function _clearAll(): Promise<void> {
  const d = await db()
  await d.clear(STORE)
}

export type { OutboxEntry }
