import { useEffect, useRef, useState } from 'react'
import { runtimeConfig } from '@/lib/runtimeConfig'
import type { SweepEvent, EscalationRequest } from '../lib/types'

// Context Genesis (B2 · G2/G3) — the LIVE leg of the dual-world. Consumes
// GET /v1/workspaces/:id/context/sweep (SSE) and accumulates the event stream; the page derives the
// two worlds + the find-ticker from `events` (buildWorlds/buildTicker). Honest progress: the worlds are
// navigable from the first `snapshot`, and the stream says "still reading" until `done` — never a fake
// spinner (§5.4). fetch + ReadableStream (not EventSource): the app authenticates via the httpOnly
// session cookie through the global authed-fetch shim, and EventSource can't carry it.
//
// The sweep is a durable background job (G8a "returning mid-scan"): a dropped socket reconnects with
// capped backoff and resumes (cumulative snapshots make the UI idempotent). Terminal states do NOT
// reconnect: `done` (complete), `no-binding` (409 — connect Gmail first), `error` (server-reported).

const MAX_BACKOFF_MS = 30_000

export type SweepStatus = 'idle' | 'connecting' | 'streaming' | 'done' | 'no-binding' | 'error'

export interface SweepOpts {
  window?: string // '90d' | '1y' | 'all'
  allowSensitive?: boolean
}

export interface SweepStreamState {
  events: SweepEvent[]
  status: SweepStatus
  ttfr: number | null
  escalation: EscalationRequest | null
  error: string | null
  /** The durable checkpoint: the resolved graph was persisted (or failed to). Arrives after the first
   *  window, before the widen completes — so it precedes `status === 'done'`. */
  saved: { ok: boolean; message: string | null } | null
}

export function useSweepStream(wsId: string, enabled: boolean, opts: SweepOpts = {}): SweepStreamState {
  const [events, setEvents] = useState<SweepEvent[]>([])
  const [status, setStatus] = useState<SweepStatus>('idle')
  const [ttfr, setTtfr] = useState<number | null>(null)
  const [escalation, setEscalation] = useState<EscalationRequest | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<{ ok: boolean; message: string | null } | null>(null)
  const ttfrRef = useRef(false)

  const { window: win = '90d', allowSensitive = false } = opts

  useEffect(() => {
    if (!enabled || !wsId) return
    setSaved(null) // a fresh sweep starts without a stale durable-checkpoint outcome
    const ac = new AbortController()
    let stopped = false

    const url = () => {
      const qs = new URLSearchParams({ window: win })
      if (allowSensitive) qs.set('allowSensitive', '1')
      return `${runtimeConfig.workspacesApiUrl}/v1/workspaces/${encodeURIComponent(wsId)}/context/sweep?${qs}`
    }

    const ingest = (e: SweepEvent): void => {
      setEvents((prev) => [...prev, e])
      if (!ttfrRef.current && (e.type === 'snapshot' || e.type === 'done')) {
        ttfrRef.current = true
        setTtfr(typeof e.ttfr === 'number' ? e.ttfr : e.ms)
      }
      if (e.type === 'escalation_required') {
        setEscalation({ reason: (e.reason ?? 'deep-read'), scope: e.scope ?? '', sensitivity: e.sensitivity, sender: e.sender })
      }
      // Durable checkpoint — NOT terminal: the widen keeps streaming after it.
      if (e.type === 'saved') setSaved({ ok: !!e.ok, message: typeof e.message === 'string' ? e.message : null })
      if (e.type === 'done') { stopped = true; setStatus('done') }
      if (e.type === 'error') { stopped = true; setStatus('error'); setError(e.message ?? 'sweep failed') }
    }

    const run = async (): Promise<void> => {
      let attempt = 0
      while (!ac.signal.aborted && !stopped) {
        setStatus((s) => (s === 'streaming' ? s : 'connecting'))
        try {
          const res = await fetch(url(), { headers: { Accept: 'text/event-stream' }, credentials: 'include', signal: ac.signal })
          if (res.status === 409) { setStatus('no-binding'); return } // connect Gmail before the sweep
          if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
          attempt = 0
          setStatus('streaming')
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
              const data = frame.split('\n').find((l) => l.startsWith('data:'))?.slice(5).trim()
              if (!data) continue // heartbeat / comment frame
              try { ingest(JSON.parse(data) as SweepEvent) } catch { /* malformed frame — skip */ }
            }
            if (stopped) return
          }
          if (stopped) return // server closed after `done` — finished cleanly
        } catch {
          if (ac.signal.aborted) return
        }
        if (stopped || ac.signal.aborted) return
        await new Promise((r) => setTimeout(r, Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** attempt++)))
      }
    }

    void run()
    return () => ac.abort()
  }, [wsId, enabled, win, allowSensitive])

  return { events, status, ttfr, escalation, error, saved }
}
