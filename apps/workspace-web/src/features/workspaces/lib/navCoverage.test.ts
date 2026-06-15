import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import {
  SURFACES,
  SURFACE_GROUPS,
  SEGMENT_ALIASES,
  surfaceLabelFromPath,
} from '../components/surfaces'
import { SECTIONS } from '@/features/manage/sections'

// next-UX foundation (01-foundation frame 02/03) — the navigation contract:
// EVERY workspace route the user can land on must resolve to a breadcrumb. The
// breadcrumb + the lit sidebar row both derive from ONE registry (surfaces.ts:
// SURFACES ∪ SEGMENT_ALIASES). The historical bug this gate prevents: a route
// added to App.tsx with NO registry entry ships "dark" — no breadcrumb, no
// sidebar light (e.g. `genesis` did exactly this). This statically asserts the
// route table (App.tsx) and the nav registry can never drift apart again.

const here = dirname(fileURLToPath(import.meta.url))
const appSource = readFileSync(resolve(here, '../../../App.tsx'), 'utf8')

// Every `path: '...'` literal in the router. \b excludes `subpath:`; both quote
// styles handled. Absolute paths (top-level routes, account shell) start with
// '/' and are filtered out — we only contract the workspace-scoped subtree.
const declaredPaths = [...appSource.matchAll(/\bpath:\s*['"]([^'"]+)['"]/g)].map((m) => m[1])

// Manage subsections (`manage/connectors`, …) are NOT direct children of the
// workspace route — they live under the `manage` surface, whose own first
// segment (`manage`) is what the breadcrumb reads. Exclude them (sourced from
// the Manage registry so this auto-syncs) + the structural redirect segments.
const manageSubsegments = new Set(SECTIONS.map((s) => s.to.replace(/^manage\//, '').split('/')[0]))
const STRUCTURAL_EXCLUDES = new Set([
  '*', // splat catch-alls (LegacyConsoleWorkspaceRedirect + the 404)
  'workspace', // legacy redirect → ../files (not a surface)
  'billing', // manage subsection, edition-gated out of SECTIONS in OSS test runs
  'embed', // chromeless embed (embed/chat/:channelId) — renders with NO shell, so no breadcrumb by design (BROWSER-EXTENSION-RELAY §14)
])

// First segment after /workspaces/:wsId for every relative (workspace-scoped)
// route declared in App.tsx, minus manage grandchildren + structural redirects.
const workspaceSegments = [
  ...new Set(
    declaredPaths
      .filter((p) => !p.startsWith('/'))
      .map((p) => p.split('/')[0])
      .filter((seg) => seg && !seg.startsWith(':')),
  ),
].filter((seg) => !manageSubsegments.has(seg) && !STRUCTURAL_EXCLUDES.has(seg))

describe('nav coverage — every workspace route has a breadcrumb', () => {
  it('extracted a sane set of route segments from App.tsx', () => {
    // Guards the regex itself: if App.tsx restructures and we stop matching
    // paths, this trips instead of vacuously passing.
    expect(workspaceSegments.length).toBeGreaterThan(10)
    expect(workspaceSegments).toContain('genesis')
    expect(workspaceSegments).toContain('manage')
  })

  it.each(workspaceSegments)('route segment "%s" resolves to a breadcrumb label', (segment) => {
    const label = surfaceLabelFromPath(`/workspaces/ws_test/${segment}`)
    expect(
      label,
      `Route "/workspaces/:wsId/${segment}" is defined in App.tsx but has no entry in SURFACES or SEGMENT_ALIASES (surfaces.ts) — it would render with no breadcrumb. Add a surface or an alias.`,
    ).not.toBeNull()
  })
})

describe('nav registry — internal integrity', () => {
  const surfaceKeys = new Set(SURFACES.map((s) => s.key))

  it('every alias lights a real surface (or null)', () => {
    for (const [seg, { lights }] of Object.entries(SEGMENT_ALIASES)) {
      if (lights !== null) {
        expect(surfaceKeys.has(lights), `alias "${seg}" lights "${lights}", which is not a SurfaceKey`).toBe(true)
      }
    }
  })

  it('surface keys are unique', () => {
    expect(surfaceKeys.size).toBe(SURFACES.length)
  })

  it('every surface belongs to a declared group', () => {
    const groupIds = new Set(SURFACE_GROUPS.map((g) => g.id))
    for (const s of SURFACES) {
      expect(groupIds.has(s.group), `surface "${s.key}" is in group "${s.group}", which is not in SURFACE_GROUPS`).toBe(true)
    }
  })
})
