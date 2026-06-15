// records-plane §2.4 — the record_event timeline summarizer: a human one-liner per event kind. The
// created/updated lines name the record (the `noun`, e.g. 'contact' / 'invoice' / 'ticket'), so the suite
// modules share ONE summarizer instead of three near-identical copies. Pure, no React.
export interface EventView { kind: string; text: string; isComment: boolean }

export function eventSummary(e: { kind: string; payload?: Record<string, unknown> }, noun: string): EventView {
  const p = e.payload ?? {}
  switch (e.kind) {
    case 'comment': return { kind: e.kind, text: String(p.body ?? ''), isComment: true }
    case 'created': return { kind: e.kind, text: `Created the ${noun}`, isComment: false }
    case 'updated': return { kind: e.kind, text: `Updated the ${noun}`, isComment: false }
    case 'status': return { kind: e.kind, text: `Status → ${p.status ?? p.to ?? '…'}`, isComment: false }
    case 'connector_sync': return { kind: e.kind, text: p.connector ? `Synced from ${p.connector}` : 'Synced', isComment: false }
    case 'agent_action': return { kind: e.kind, text: String(p.summary ?? 'Agent action'), isComment: false }
    default: return { kind: e.kind, text: e.kind, isComment: false }
  }
}
