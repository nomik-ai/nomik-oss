import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve, relative } from 'node:path'

// CACHE-SCOPING GATE (WORKSPACE-WEB-PERFORMANCE.md / cache-refactor F4).
//
// Almost every cache in this app is tenant-scoped: the query key leads with a
// stable head string and carries the active workspace id as a later segment,
// e.g. `['agents', wsId]`, `['channel-messages', wsId, channelId]`. React Query
// matches `invalidateQueries`/`setQueryData` by PREFIX, so a bare single-segment
// key like `['agents']` matches that head in EVERY workspace — needlessly marking
// other tenants' caches stale (extra refetches when the operator returns) and,
// historically, masking real cross-tenant scoping regressions.
//
// This gate fails CI the moment a NEW single-segment string-literal query key
// appears that isn't an explicitly-blessed, genuinely-NON-workspace-scoped head.
// To add a head here you must justify (in the comment) why it carries no
// workspace id — i.e. it is account-global or keyed by a globally-unique id.

// Heads that are legitimately NOT workspace-scoped, so a single-segment key is
// correct. Every entry is load-bearing — keep the reason next to it.
const NON_WORKSPACE_HEADS = new Set<string>([
  // Account / cross-tenant scope — these list things that span all of the
  // signed-in human's workspaces (or are the access-control roster itself).
  'orgs', // the human's organizations (account level)
  'my-workspaces', // the workspace roster — the access gate for every ws route
  'me-connections', // the human's personal connector bindings (account level)
  'member-directory', // the caller's CROSS-space people directory (by design)
  'teams', // the human's teams (account/org level, not a workspace child)
  // Globally-unique-id scope — keyed by an id that never collides across
  // workspaces, so a bare prefix is an intentional all-of-that-entity sweep,
  // never a cross-TENANT leak.
  'agent-profile', // `['agent-profile', agentId]`; bare = fleet-wide image-drift refresh
])

const here = dirname(fileURLToPath(import.meta.url))
const SRC_ROOT = resolve(here, '../../../') // .../apps/workspace-web/src

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      walk(full, out)
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

// Matches a single-element string-literal query key: `queryKey: ['head']`.
// A multi-element key (`['head', wsId]`) has a comma after the string, so the
// `'\s*]` tail won't match it — exactly the keys we WANT to leave alone.
const SINGLE_SEGMENT_KEY = /queryKey:\s*\[\s*'([^']+)'\s*\]/g

describe('query key cache-scoping gate', () => {
  it('every single-segment query key is a blessed non-workspace-scoped head', () => {
    const offenders: string[] = []
    for (const file of walk(SRC_ROOT)) {
      const src = readFileSync(file, 'utf8')
      for (const m of src.matchAll(SINGLE_SEGMENT_KEY)) {
        const head = m[1]
        if (NON_WORKSPACE_HEADS.has(head)) continue
        offenders.push(`${relative(SRC_ROOT, file)} → ['${head}']`)
      }
    }
    expect(
      offenders,
      `Single-segment query key(s) found that are not blessed as non-workspace-scoped.\n` +
        `If the data IS workspace-scoped, add the workspace id to the key (e.g. ['${'<head>'}', wsId]) ` +
        `and invalidate that scoped key. If it is genuinely account-global or keyed by a globally-unique ` +
        `id, add the head to NON_WORKSPACE_HEADS in this file with a justification.\n\n` +
        offenders.map((o) => `  - ${o}`).join('\n'),
    ).toEqual([])
  })
})
