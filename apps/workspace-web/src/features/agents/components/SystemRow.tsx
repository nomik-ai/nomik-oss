// Channel-mutation system row: a centered, faded one-liner between regular chat bubbles
// (Slack/Discord-style). Renders the display text from the structured `event` + actor + target
// ids resolved against the viewer's own roster — multi-tenant + alias-rename correct.
//
// Spec: docs/specs/AGENT-RUNTIME/CHANNEL-SYSTEM-MESSAGES.md §3.
//
// Variant choices (locked 2026-05-26):
//  - Self-events (joined/left) render identical to ops-driven (added/removed) — matches Slack/Discord.
//  - No avatar — pure centered text only (cleanest visual rhythm).

import { useFormatters } from '@/shared/intl'
import type { SystemMessage } from '../types'

interface SystemRowProps {
  msg: SystemMessage
  labelOf: (id: string) => string
}

function renderTargets(ids: string[] | undefined, labelOf: (id: string) => string): string {
  if (!ids || ids.length === 0) return ''
  return ids.map((id) => `@${labelOf(id)}`).join(', ')
}

function renderSystem(msg: SystemMessage, labelOf: (id: string) => string): string {
  const actor = `@${labelOf(msg.actorId)}`
  const targets = renderTargets(msg.targetIds, labelOf)
  switch (msg.event) {
    case 'member_added':
      return `${actor} added ${targets}`
    case 'member_removed':
      return `${actor} removed ${targets}`
    case 'member_joined':
      return `${actor} joined`
    case 'member_left':
      return `${actor} left`
    case 'title_changed': {
      const title = msg.detail?.title?.trim()
      return title ? `${actor} renamed the channel to "${title}"` : `${actor} renamed the channel`
    }
    case 'policy_changed':
      return `${actor} updated channel settings`
    case 'archived':
      return `${actor} archived the channel`
    case 'channel_created':
      return targets ? `${actor} created the channel with ${targets}` : `${actor} created the channel`
    case 'mention_pulled_in':
      // MENTIONS-PROTOCOL D-MEN-4: non-member @mention under `mentionPolicy: 'deliver-only'`.
      return targets ? `${actor} pulled in ${targets}` : `${actor} pulled in a guest`
    case 'delivery_failed':
      // SOTA delivery reliability — surfaced by DlqDrainConsumer ONLY after self-heal re-injection is
      // exhausted (genuine poison), so the loss is visible instead of silent. `detail.reason` (debug)
      // carries the cause + the self-heal attempt count.
      return `⚠️ ${actor}'s message couldn't be delivered after several retries`
    default: {
      // Compile-time exhaustiveness: adding a new SystemEvent without a case here is a TS error.
      // Run-time fallback covers wire-format forward-compat (an older client meeting a newer event).
      const _exhaustive: never = msg.event
      void _exhaustive
      return `${actor} updated the channel`
    }
  }
}

export function SystemRow({ msg, labelOf }: SystemRowProps) {
  const fmt = useFormatters()
  const time = fmt.instant(msg.timestamp, { hour: '2-digit', minute: '2-digit' })
  return (
    <div role="status" className="my-2 flex items-center justify-center gap-2 px-4 text-xs text-muted-foreground">
      <span>{renderSystem(msg, labelOf)}</span>
      <span className="opacity-60">·</span>
      <time dateTime={msg.timestamp} className="opacity-60">{time}</time>
    </div>
  )
}
