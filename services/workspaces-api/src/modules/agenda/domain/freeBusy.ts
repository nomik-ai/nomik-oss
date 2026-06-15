// 🟢 DOMAIN LAYER — Agenda free/busy (AGENDA-SURFACE.md §3 `agenda_find_free`).
//
// PURE interval-subtraction: given a [from,to] window, a meeting duration, and the busy intervals
// (from the local mirror — provider free/busy is an A5 optimization, not required), return the free
// gaps ≥ duration. Optional `withinHours` restricts to a daily working window (UTC minutes-from-
// midnight) — full timezone-aware hours are A5. No I/O → unit-tested without a DB.

export interface BusyInterval { readonly startsAt: string; readonly endsAt: string }
export interface FreeSlot { readonly startsAt: string; readonly endsAt: string }

export interface FindFreeOpts {
  readonly from: string;
  readonly to: string;
  readonly durationMins: number;
  readonly busy: readonly BusyInterval[];
  readonly withinHours?: { readonly startMin: number; readonly endMin: number }; // per-UTC-day window, minutes from midnight
  readonly maxSlots?: number;
}

const DAY_MS = 86_400_000;

/** Free gaps ≥ duration within [from,to], minus busy, optionally clamped to a daily working window. */
export function findFreeSlots(opts: FindFreeOpts): FreeSlot[] {
  const winStart = Date.parse(opts.from);
  const winEnd = Date.parse(opts.to);
  const durMs = Math.max(0, Math.floor(opts.durationMins)) * 60_000;
  if (Number.isNaN(winStart) || Number.isNaN(winEnd) || winStart >= winEnd || durMs <= 0) return [];
  const cap = opts.maxSlots && opts.maxSlots > 0 ? Math.floor(opts.maxSlots) : 20;

  // 1. candidate windows = [from,to], optionally split per UTC day by working hours.
  const candidates: Array<[number, number]> = [];
  if (opts.withinHours && opts.withinHours.endMin > opts.withinHours.startMin) {
    const { startMin, endMin } = opts.withinHours;
    const first = new Date(winStart);
    let dayStart = Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), first.getUTCDate());
    for (; dayStart < winEnd; dayStart += DAY_MS) {
      const s = Math.max(dayStart + startMin * 60_000, winStart);
      const e = Math.min(dayStart + endMin * 60_000, winEnd);
      if (e > s) candidates.push([s, e]);
    }
  } else {
    candidates.push([winStart, winEnd]);
  }

  // 2. merge busy intervals.
  const merged: Array<[number, number]> = [];
  for (const [s, e] of opts.busy
    .map((b) => [Date.parse(b.startsAt), Date.parse(b.endsAt)] as [number, number])
    .filter(([s, e]) => !Number.isNaN(s) && !Number.isNaN(e) && e > s)
    .sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }

  // 3. subtract busy from each candidate → free gaps ≥ duration.
  const out: FreeSlot[] = [];
  const iso = (t: number) => new Date(t).toISOString();
  for (const [cs, ce] of candidates) {
    let cursor = cs;
    for (const [bs, be] of merged) {
      if (be <= cursor || bs >= ce) continue; // busy outside this candidate
      const gapEnd = Math.min(bs, ce);
      if (gapEnd - cursor >= durMs) { out.push({ startsAt: iso(cursor), endsAt: iso(gapEnd) }); if (out.length >= cap) return out; }
      cursor = Math.max(cursor, be);
      if (cursor >= ce) break;
    }
    if (ce - cursor >= durMs) { out.push({ startsAt: iso(cursor), endsAt: iso(ce) }); if (out.length >= cap) return out; }
  }
  return out;
}
