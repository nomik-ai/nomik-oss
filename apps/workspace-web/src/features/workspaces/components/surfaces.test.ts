import { describe, it, expect } from 'vitest'
import { activeSurfaceFromPath, surfaceLabelFromPath } from './surfaces'

// navCoverage.test.ts already proves every App.tsx route resolves to *a* breadcrumb
// label + the registry's internal integrity. This locks the two path MATCHERS' branchy
// behaviour: which sidebar row lights (activeSurfaceFromPath) and the exact alias labels
// (surfaceLabelFromPath) — the logic that drives the sidebar highlight + the breadcrumb tail.

const p = (seg: string) => `/workspaces/ws_abc/${seg}`

describe('activeSurfaceFromPath', () => {
  it('lights a sidebar surface by its own key', () => {
    expect(activeSurfaceFromPath(p('goals'))).toBe('goals')
    expect(activeSurfaceFromPath(p('board'))).toBe('board')
    expect(activeSurfaceFromPath(p('manage'))).toBe('manage')
    expect(activeSurfaceFromPath(p('cost'))).toBe('cost')
    // Recipes is a ⋯ More surface (nav-manifest.json §more), so it lights its own row.
    expect(activeSurfaceFromPath(p('recipes'))).toBe('recipes')
  })
  it('chat + its sibling views all light Chat', () => {
    expect(activeSurfaceFromPath(p('c/global'))).toBe('chat')
    for (const seg of ['events', 'threads', 'agents', 'me']) {
      expect(activeSurfaceFromPath(p(seg))).toBe('chat')
    }
  })
  it('workflow-runs lights Workflows; CRM/Analytics light Suite', () => {
    expect(activeSurfaceFromPath(p('workflow-runs/run_1'))).toBe('workflows')
    expect(activeSurfaceFromPath(p('crm'))).toBe('suite')
    expect(activeSurfaceFromPath(p('analytics'))).toBe('suite')
  })
  it('real surfaces with no sidebar peer light nothing', () => {
    for (const seg of ['records', 'external-agents']) {
      expect(activeSurfaceFromPath(p(seg))).toBeNull()
    }
  })
  it('the bare workspace root lights nothing', () => {
    expect(activeSurfaceFromPath('/workspaces/ws_abc')).toBeNull()
    expect(activeSurfaceFromPath('/workspaces/ws_abc/')).toBeNull()
  })
  it('sub-routes still light the parent surface (first segment wins)', () => {
    expect(activeSurfaceFromPath(p('c/global/t/root_1'))).toBe('chat')
    expect(activeSurfaceFromPath(p('goals/goal_1'))).toBe('goals')
  })
  it('ignores a trailing query / hash', () => {
    expect(activeSurfaceFromPath(p('cost?range=7d'))).toBe('cost')
    expect(activeSurfaceFromPath(p('board#top'))).toBe('board')
  })
})

describe('surfaceLabelFromPath', () => {
  it('labels aliases distinctly (the tail differs from the lit row)', () => {
    expect(surfaceLabelFromPath(p('c/global'))).toBe('Chat')
    expect(surfaceLabelFromPath(p('me'))).toBe('Profile')
    expect(surfaceLabelFromPath(p('events'))).toBe('Activity')
    expect(surfaceLabelFromPath(p('crm'))).toBe('CRM')
    expect(surfaceLabelFromPath(p('external-agents'))).toBe('External agents')
  })
  it('derives a sidebar surface label from the registry', () => {
    expect(surfaceLabelFromPath(p('goals'))).toBe('Goals')
    expect(surfaceLabelFromPath(p('knowledge'))).toBe('Knowledge')
  })
  it('the bare root has no label', () => {
    expect(surfaceLabelFromPath('/workspaces/ws_abc')).toBeNull()
  })
})
