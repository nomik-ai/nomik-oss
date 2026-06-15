import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { SURFACES, SEGMENT_ALIASES } from '../components/surfaces'
import { SECTIONS } from '@/features/manage/sections'

// CONFORMANCE GATE (ratchet) — asserts the live nav registries match the
// canonical contract in docs/design/next-ux/nav-manifest.json (the structured
// form of SHELL-AND-NAVIGATION.md + shell-interaction.html). Unlike
// `navCoverage.test.ts` (which only proves every route HAS a breadcrumb), this
// proves the app's surfaces/sections EQUAL the wireframe: right set, right
// labels, right groups, retired rows gone.
//
// It is SKIPPED unless NAV_CONFORMANCE=1 (run via `pnpm test:nav-conformance`)
// so it never breaks the default `vitest run` / CI while the app is mid-
// conformance. Its failures ARE the structural audit. The LOCK step (once the
// app conforms): add a `NAV_CONFORMANCE=1` step to ci.yml so drift can't return.

const here = dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(
  readFileSync(resolve(here, '../../../../../../docs/design/next-ux/nav-manifest.json'), 'utf8'),
) as {
  surfaces: { key: string; label: string; route: string; placement: string }[]
  retiredStandingRows: { key: string; movedTo: string }[]
  manageSections: { to: string; label: string; group: string; edition?: string }[]
  aliases: string[]
}

const ON = process.env.NAV_CONFORMANCE === '1'
const suite = ON ? describe : describe.skip

suite('nav conformance — app registries == docs/design/next-ux/nav-manifest.json', () => {
  const surfaceByKey = new Map(SURFACES.map((s) => [s.key, s]))
  const sectionByTo = new Map(SECTIONS.map((s) => [s.to, s]))

  describe('surfaces — the manifest set exists with the right labels', () => {
    it.each(manifest.surfaces)('surface "$key" present, label "$label"', (m) => {
      const s = surfaceByKey.get(m.key as never)
      expect(s, `surfaces.ts is missing surface "${m.key}"`).toBeTruthy()
      expect(s!.label, `surface "${m.key}" label drifted from the manifest`).toBe(m.label)
    })
  })

  describe('retired rows — must NOT be standing surfaces anymore', () => {
    it.each(manifest.retiredStandingRows)('"$key" retired → $movedTo', (r) => {
      expect(
        surfaceByKey.has(r.key as never),
        `"${r.key}" is still a standing surface in surfaces.ts; per the manifest it moves to: ${r.movedTo}`,
      ).toBe(false)
    })
  })

  describe('manage sections — set, labels, and groups match the manifest', () => {
    const expected = manifest.manageSections.filter((m) => m.edition !== 'cloud')
    it.each(expected)('section "$to" = "$label" in group "$group"', (m) => {
      const s = sectionByTo.get(m.to)
      expect(s, `manage/sections.ts is missing "${m.to}" ("${m.label}")`).toBeTruthy()
      expect(s!.label, `manage section "${m.to}" label drifted`).toBe(m.label)
      expect(s!.group, `manage section "${m.to}" is in group "${s!.group}" but the manifest wants "${m.group}"`).toBe(
        m.group,
      )
    })
  })

  describe('aliases — every breadcrumb-only route registered', () => {
    it.each(manifest.aliases)('alias "%s" in SEGMENT_ALIASES', (a) => {
      expect(a in SEGMENT_ALIASES, `alias "${a}" missing from SEGMENT_ALIASES`).toBe(true)
    })
  })

  // Coverage delta summary — prints the gap headline once, for the audit.
  it('reports the conformance delta', () => {
    const retiredStillPresent = manifest.retiredStandingRows.filter((r) => surfaceByKey.has(r.key as never)).map((r) => r.key)
    const sectionsMissing = manifest.manageSections
      .filter((m) => m.edition !== 'cloud' && !sectionByTo.has(m.to))
      .map((m) => m.to)
    // eslint-disable-next-line no-console
    console.log('[nav-conformance] retired-rows-still-present:', retiredStillPresent, '| manage-sections-missing:', sectionsMissing)
    expect(true).toBe(true)
  })
})
