import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { CapWindowSnapshot, CostStreamEvent, CostTurnEvent } from '../api/types'

// next-UX P3 (frame f16) — the LIVE leg of the cost dashboard. Consumes
// GET /v1/api/usage/stream (SSE) and, per event:
//   · 'turn' → expose it as the live tick AND invalidate every cost-rollup query for this
//     workspace, so the tiles/bars refresh the moment a turn bills (the 60s poll is now
//     just the safety net).
//   · 'cap'  → expose the per-window classification so the gauges move in real time.
//
// fetch + ReadableStream rather than EventSource: the app authenticates with a Bearer
// header (installAuthedFetch wraps global fetch), and EventSource cannot carry headers.
// Reconnects with capped exponential backoff; tears down on unmount via AbortController.
const MAX_BACKOFF_MS = 30_000
/** Max turns kept in the live-stream ring buffer (frame f16 annotation 2). */
const RING_SIZE = 8

export function useCostStream(wsId: string): { lastTurn: CostTurnEvent | null; recentTurns: CostTurnEvent[]; capWindows: CapWindowSnapshot[] | null } {
  const queryClient = useQueryClient()
  const [lastTurn, setLastTurn] = useState<CostTurnEvent | null>(null)
  const [recentTurns, setRecentTurns] = useState<CostTurnEvent[]>([])
  const [capWindows, setCapWindows] = useState<CapWindowSnapshot[] | null>(null)

  useEffect(() => {
    if (!wsId) return
    const ac = new AbortController()

    const handle = (evt: CostStreamEvent): void => {
      if (evt.kind === 'turn') {
        setLastTurn(evt)
        setRecentTurns((prev) => [evt, ...prev].slice(0, RING_SIZE))
        void queryClient.invalidateQueries({ queryKey: ['cost-rollup', wsId] })
      } else if (evt.kind === 'cap') {
        setCapWindows(evt.perWindow)
        void queryClient.invalidateQueries({ queryKey: ['cost-caps', wsId] })
      }
    }

    const run = async (): Promise<void> => {
      let attempt = 0
      while (!ac.signal.aborted) {
        try {
          const res = await fetch('/v1/api/usage/stream', {
            headers: { 'X-Workspace-Id': wsId, Accept: 'text/event-stream' },
            credentials: 'include',
            signal: ac.signal,
          })
          if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
          attempt = 0 // connected — reset the backoff ladder
          const reader = res.body.getReader()
          const decoder = new TextDecoder()
          let buf = ''
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            buf += decoder.decode(value, { stream: true })
            let sep: number
            while ((sep = buf.indexOf('\n\n')) >= 0) {
              const frame = buf.slice(0, sep)
              buf = buf.slice(sep + 2)
              const data = frame.split('\n').find((l) => l.startsWith('data: '))?.slice(6)
              if (!data) continue // heartbeat / comment frame
              try { handle(JSON.parse(data) as CostStreamEvent) } catch { /* malformed frame — skip */ }
            }
          }
          // Server closed cleanly (restart/deploy) — fall through to reconnect.
        } catch {
          if (ac.signal.aborted) return
        }
        await new Promise((r) => setTimeout(r, Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** attempt++)))
      }
    }

    void run()
    return () => ac.abort()
  }, [wsId, queryClient])

  return { lastTurn, recentTurns, capWindows }
}
