// next-UX records-plane B2 · U3 §7.4 — the "an agent did this" provenance marker. Shown ONLY for agent
// actors (human writes get no badge, per UX-D4, to avoid clutter + the 2-glow rule). T5: agent/routine
// identity = cyan. The actor is resolved server-side (api/types EventActor) — the FE can't resolve a
// principal id to human-vs-agent on its own (the agent roster is keyed by agent_id, not the principal id).
import { Bot } from 'lucide-react'
import type { EventActor } from '../api/types'

export function ProvenanceBadge({ actor, showLabel = false }: { actor: EventActor | null | undefined; showLabel?: boolean }) {
  if (!actor || actor.kind !== 'agent') return null
  return (
    <span
      className="inline-flex items-center gap-1 text-signature"
      title={`Last edited by ${actor.label} (agent)`}
      aria-label={`Last edited by ${actor.label}, an agent`}
    >
      <Bot className="size-3.5 shrink-0" aria-hidden />
      {showLabel && <span className="min-w-0 truncate text-code-xs">{actor.label}</span>}
    </span>
  )
}
