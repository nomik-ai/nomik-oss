import type { ChannelMessage, ChatMessage, SystemMessage } from '../types'

export function mergeSystemMessage(list: readonly ChannelMessage[], message: SystemMessage): ChannelMessage[] {
  if (list.some((m) => m.id === message.id)) return list as ChannelMessage[]
  return [...list, message]
}

export function mergeChatMessage(list: readonly ChannelMessage[], message: ChatMessage): ChannelMessage[] {
  // Redelivery of a message already in the list → return as-is. This MUST run BEFORE the optimistic
  // reconcile below: otherwise a re-sent (or broadcast-echoed) committed message could reconcile a
  // DIFFERENT pending temp via the from+content fallback, cloning the committed id onto that temp's
  // slot — two rows sharing one id, which surfaces as React's "two children with the same key"
  // warning and lets the virtualizer drop/duplicate rows. (Repro: operator sends two identical-content
  // messages; the first's echo lands while the second's temp is still pending.)
  if (list.some((m) => m.id === message.id)) return list as ChannelMessage[]
  const tempIdx = list.findIndex(
    (m) =>
      m.kind !== 'system' &&
      m.pending &&
      ((message.clientId && m.clientId === message.clientId) || (m.from === message.from && m.content === message.content)),
  )
  if (tempIdx !== -1) {
    const next = list.slice()
    next[tempIdx] = message
    return next
  }
  return [...list, message]
}

/**
 * W-5 — overlay a living widget's latest doc onto the message that hosts it, matched by the widget's
 * stable id (`doc.id`, set by widget_post). Replaces ONLY `message.widget`; the message id, seq,
 * array position, content and threadSummary are untouched — the durable channel record is never
 * rewritten. No-op (returns the same reference) when no message carries this widget id, so an
 * unchanged overlay never triggers a re-render. Inline (MessageRow) and the docked WidgetPane both
 * read `message.widget`, so a single overlay updates both surfaces at once.
 */
export function overlayWidget(list: readonly ChannelMessage[], widgetId: string, doc: unknown): ChannelMessage[] {
  let changed = false
  const next = list.map((m) => {
    if (m.kind === 'system') return m
    const w = m.widget as { id?: unknown } | undefined
    if (!w || w.id !== widgetId) return m
    changed = true
    return { ...m, widget: doc }
  })
  return changed ? next : (list as ChannelMessage[])
}

export function bumpThreadSummary(
  list: readonly ChannelMessage[],
  rootId: string,
  reply: { from: string; timestamp: string },
): ChannelMessage[] {
  return list.map((m) => {
    if (m.id !== rootId || m.kind === 'system') return m
    const s = m.threadSummary ?? { rootId, replyCount: 0, replyUsers: [] as string[] }
    const replyUsers = s.replyUsers.includes(reply.from) ? s.replyUsers : [...s.replyUsers, reply.from]
    return {
      ...m,
      threadSummary: { rootId, replyCount: s.replyCount + 1, lastReplyAt: reply.timestamp, replyUsers },
    }
  })
}
