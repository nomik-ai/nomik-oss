// Context Genesis (B2 · G2/G3) — the dual-world tree, derived PURELY from the live sweep stream.
//
// The sweep (B0) emits progressive `snapshot` events, each carrying the FULL classified-sender set
// so far (cumulative). This module folds those senders into two worlds (D1: personal vs professional),
// each a tree of branches, with HONEST depth dots (●○○ coarse → ●●● deep) reflecting how far the read
// has actually progressed — never a fake-complete spinner (§5.4 depth cues). It also derives the live
// find-ticker (G3): each newly-classified notable sender is a real "found X" tick with its evidence.
//
// Pure + deterministic — no I/O, no time, no randomness. The single source of the hero's data.

import type {
  SweepEvent, SenderProfile, World, WorldBranch, WorldModel, DualWorldModel, TickerFind, DepthLevel,
} from './types'

const MAX_ENTITIES_PER_BRANCH = 5
const MAX_TICKER = 24

/** D1 colouring: a sender's `bucket` maps to one of the two worlds. */
export function worldOfBucket(bucket: SenderProfile['bucket']): World {
  return bucket === 'personal' ? 'personal' : 'professional'
}

interface BranchDef { key: string; label: string }

/** Honest branch taxonomy — derived only from real classification fields (role · bulk · sensitivity).
 *  Order is load-bearing: the most specific tier wins (a sensitive sender is Private, not People). */
export function branchOf(s: SenderProfile): BranchDef {
  if (s.sensitivity === 'sensitive') return { key: 'private', label: 'Private' }
  if (s.bulk) return { key: 'subscriptions', label: 'Subscriptions & tools' }
  if (s.sensitivity === 'financial') return { key: 'finance', label: 'Finance' }
  if (s.role === 'person') return { key: 'people', label: 'People' }
  if (s.role === 'organization') return { key: 'providers', label: 'Providers' }
  return { key: 'other', label: 'Other' }
}

// A branch's depth is honest about how much inference has actually been spent on it:
//   1 coarse     — only metadata listed (senders not yet classified into this branch)
//   2 deepening  — classified from headers (we know who, roughly what)
//   3 deep       — bodies read (we know the details) AND the branch has a real two-way relationship
function branchDepth(senders: SenderProfile[], bodiesRead: number): DepthLevel {
  if (senders.length === 0) return 1
  if (bodiesRead > 0 && senders.some((s) => s.replied)) return 3
  return 2
}

function buildWorld(world: World, senders: SenderProfile[], bodiesRead: number): WorldModel {
  const byBranch = new Map<string, { def: BranchDef; senders: SenderProfile[] }>()
  for (const s of senders) {
    const def = branchOf(s)
    let bucket = byBranch.get(def.key)
    if (!bucket) { bucket = { def, senders: [] }; byBranch.set(def.key, bucket) }
    bucket.senders.push(s)
  }

  const branches: WorldBranch[] = [...byBranch.values()]
    .map(({ def, senders: bs }): WorldBranch => {
      const ranked = [...bs].sort(
        (a, b) => b.priority - a.priority || (b.inbound + b.outbound) - (a.inbound + a.outbound),
      )
      const entities = dedupe(ranked.map((s) => s.name || s.domain || s.email).filter(Boolean))
        .slice(0, MAX_ENTITIES_PER_BRANCH)
      return { key: def.key, label: def.label, depth: branchDepth(bs, bodiesRead), count: bs.length, entities }
    })
    // Densest, most-engaged branches first (then alphabetical for a stable order).
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))

  return { world, total: senders.length, branches }
}

/** The last event that actually carries a classified-sender set (snapshots are cumulative). */
function latestSenders(events: SweepEvent[]): { senders: SenderProfile[]; fetched: number; total: number } {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if ((e.type === 'snapshot' || e.type === 'done') && Array.isArray(e.senders)) {
      return { senders: e.senders, fetched: e.fetched ?? e.senders.length, total: e.totalSenders ?? e.senders.length }
    }
  }
  return { senders: [], fetched: 0, total: 0 }
}

/** Fold the whole event stream into the two-world model. Senders flagged `noise` are dropped from
 *  the tree (still counted upstream) — the tree shows the world that matters, not every newsletter. */
export function buildWorlds(events: SweepEvent[]): DualWorldModel {
  const { senders, fetched, total } = latestSenders(events)
  const bodiesRead = lastNumber(events, 'bodiesRead')
  const signal = senders.filter((s) => !s.noise)

  const personal: SenderProfile[] = []
  const professional: SenderProfile[] = []
  for (const s of signal) (worldOfBucket(s.bucket) === 'personal' ? personal : professional).push(s)

  const done = events.some((e) => e.type === 'done')
  return {
    personal: buildWorld('personal', personal, bodiesRead),
    professional: buildWorld('professional', professional, bodiesRead),
    reading: !done,
    sendersRead: fetched,
    totalSenders: total,
  }
}

/** The live find-ticker (G3): each newly-appeared notable sender becomes a real, cited tick. */
export function buildTicker(events: SweepEvent[], max = MAX_TICKER): TickerFind[] {
  const seen = new Set<string>()
  const finds: TickerFind[] = []
  for (const e of events) {
    if (e.type !== 'snapshot' && e.type !== 'done') continue
    if (!Array.isArray(e.senders)) continue
    for (const s of e.senders) {
      if (s.noise) continue
      const id = s.email || s.domain
      if (!id || seen.has(id)) continue
      seen.add(id)
      finds.push({
        id,
        name: s.name || s.domain || s.email,
        detail: tickerDetail(s),
        world: worldOfBucket(s.bucket),
      })
    }
  }
  // Most-recent finds first, capped — the ticker is a tail, not a log.
  return finds.slice(-max).reverse()
}

function tickerDetail(s: SenderProfile): string {
  const bits: string[] = []
  if (s.role === 'organization') bits.push(s.domain)
  if (s.replied) bits.push('two-way')
  else if (s.inbound > 0 && s.outbound === 0) bits.push('inbound only')
  if (s.sensitivity === 'financial') bits.push('financial')
  if (s.sensitivity === 'sensitive') bits.push('sensitive')
  if (s.bulk) bits.push('bulk sender')
  return bits.join(' · ') || s.domain || 'new contact'
}

function dedupe(xs: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const x of xs) { const k = x.toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(x) } }
  return out
}

function lastNumber(events: SweepEvent[], key: 'bodiesRead'): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const v = events[i][key]
    if (typeof v === 'number') return v
  }
  return 0
}
