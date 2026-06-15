import type { BlockKitDoc } from '@nomik/widgets/types'

// Convergence (D-WGT-6): the chat-prose ```status / ```card fences are a TRAINED agent contract,
// but they rendered through a bespoke shadow engine (StructuredBlocks). This maps that same fence
// JSON onto a widget BlockKitDoc so the ONE @nomik/widgets engine renders it — no agent retraining,
// and the same shapes become first-class blocks agents can emit directly (card.status / card.summary
// with fields). Returns null for an unknown lang or malformed/empty JSON → the caller falls back to a
// plain code block, preserving StructuredBlocks' old "never throw on agent output" behaviour.

// Agent live-state word → semantic dot tone. Mirrors the old STATUS_DOT mapping (working/online →
// success, connecting → warning, standby → neutral, offline → offline); unknown words stay neutral.
const STATE_TONE: Record<string, 'success' | 'warning' | 'danger' | 'offline' | 'neutral'> = {
  working: 'success',
  online: 'success',
  standby: 'neutral',
  connecting: 'warning',
  offline: 'offline',
}

function parseObject(raw: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(raw)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export function fenceWidgetDoc(lang: string, raw: string): BlockKitDoc | null {
  const data = parseObject(raw)
  if (!data) return null

  if (lang === 'status') {
    if (!Array.isArray(data.rows)) return null
    return {
      schema: 'nomik.widget.v1',
      source: { app: 'fence-status' },
      blocks: [
        {
          type: 'card.status',
          ...(typeof data.title === 'string' ? { title: data.title } : {}),
          rows: data.rows.map((r) => {
            const row = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>
            const state = typeof row.state === 'string' ? row.state : undefined
            return {
              label: typeof row.agent === 'string' ? row.agent : '—',
              ...(typeof row.role === 'string' ? { sublabel: row.role } : {}),
              ...(state ? { state } : {}),
              tone: STATE_TONE[(state ?? '').toLowerCase()] ?? 'neutral',
            }
          }),
        },
      ],
    }
  }

  if (lang === 'card') {
    // Parity with the old CardBlock: a fence with none of title/body/fields falls back to code.
    if (!data.title && !data.body && !Array.isArray(data.fields)) return null
    return {
      schema: 'nomik.widget.v1',
      source: { app: 'fence-card' },
      blocks: [
        {
          type: 'card.summary',
          title: typeof data.title === 'string' ? data.title : '',
          body: typeof data.body === 'string' ? data.body : '',
          ...(Array.isArray(data.fields)
            ? {
                fields: data.fields
                  .filter((f): f is Record<string, unknown> => !!f && typeof f === 'object')
                  .map((f) => ({ label: String(f.label ?? ''), value: String(f.value ?? '') })),
              }
            : {}),
        },
      ],
    }
  }

  return null
}
