import { describe, it, expect } from 'vitest'
import { resolveContainerPath, buildWsLink, parseWsParam, linkifyWorkspacePaths, looksLikeDir } from './workspacePath'

describe('looksLikeDir', () => {
  it('treats trailing slash and extensionless segments as directories', () => {
    expect(looksLikeDir('projects')).toBe(true)
    expect(looksLikeDir('projects/ingest')).toBe(true)
    expect(looksLikeDir('projects/')).toBe(true)
  })
  it('treats segments with an extension as files', () => {
    expect(looksLikeDir('projects/spec.md')).toBe(false)
    expect(looksLikeDir('a/b/c.tsx')).toBe(false)
    expect(looksLikeDir('.gitignore')).toBe(false) // dotfile has a "." → file
  })
})

describe('resolveContainerPath', () => {
  it('maps shared mounts to scope=shared with the mount root prefixed', () => {
    expect(resolveContainerPath('/workspace/projects/ingest/spec.md')).toEqual({ scope: 'shared', id: null, path: 'projects/ingest/spec.md' })
    expect(resolveContainerPath('/workspace/knowledge/a.md')).toEqual({ scope: 'shared', id: null, path: 'knowledge/a.md' })
    expect(resolveContainerPath('/workspace/tools')).toEqual({ scope: 'shared', id: null, path: 'tools' })
  })

  it('maps the agent mount to scope=agent owned by the emitting agent', () => {
    expect(resolveContainerPath('/workspace/agent/workspace/notes.md', 'atlas')).toEqual({ scope: 'agent', id: 'atlas', path: 'workspace/notes.md' })
  })

  it('returns null for an agent path with no owner (a peer can’t resolve it)', () => {
    expect(resolveContainerPath('/workspace/agent/workspace/notes.md')).toBeNull()
  })

  it('returns null for non-workspace paths', () => {
    expect(resolveContainerPath('/etc/passwd')).toBeNull()
    expect(resolveContainerPath('just some text')).toBeNull()
    expect(resolveContainerPath('')).toBeNull()
  })

  it('strips trailing sentence punctuation', () => {
    expect(resolveContainerPath('/workspace/projects/x.md.')).toEqual({ scope: 'shared', id: null, path: 'projects/x.md' })
  })
})

describe('buildWsLink / parseWsParam round-trip', () => {
  it('round-trips a shared target', () => {
    const t = { scope: 'shared' as const, id: null, path: 'projects/x.md' }
    expect(parseWsParam(buildWsLink(t))).toEqual(t)
  })

  it('round-trips an agent target', () => {
    const t = { scope: 'agent' as const, id: 'atlas', path: 'workspace/n.md' }
    expect(parseWsParam(buildWsLink(t))).toEqual(t)
  })

  it('preserves a path that itself contains colons (split on the first two only)', () => {
    const t = { scope: 'shared' as const, id: null, path: 'a:b/c.md' }
    expect(parseWsParam(buildWsLink(t))).toEqual(t)
  })

  it('rejects malformed params', () => {
    expect(parseWsParam('bogus')).toBeNull()
    expect(parseWsParam('shared')).toBeNull()       // no colons
    expect(parseWsParam('weird:x:y')).toBeNull()    // bad scope
    expect(parseWsParam('agent::p')).toBeNull()     // agent with no id
    expect(parseWsParam(null)).toBeNull()
  })
})

describe('linkifyWorkspacePaths', () => {
  it('linkifies a bare path in prose', () => {
    const out = linkifyWorkspacePaths('see /workspace/projects/x/spec.md now')
    expect(out).toContain('[spec.md](ws:')
    expect(out).toContain(' now') // surrounding text preserved
  })

  it('linkifies a lone path wrapped in inline backticks', () => {
    const out = linkifyWorkspacePaths('see `/workspace/projects/x/spec.md`')
    expect(out).toContain('[spec.md](ws:')
  })

  it('does NOT linkify inside a fenced code block', () => {
    const src = 'before\n```\n/workspace/projects/x/spec.md\n```\nafter'
    const out = linkifyWorkspacePaths(src)
    expect(out).toBe(src)
  })

  it('does NOT linkify a backticked command containing a path', () => {
    const src = 'run `cat /workspace/projects/x/spec.md`'
    expect(linkifyWorkspacePaths(src)).toBe(src)
  })

  it('keeps trailing punctuation outside the link', () => {
    const out = linkifyWorkspacePaths('open /workspace/projects/x.md.')
    expect(out).toContain('[x.md](ws:')
    expect(out.endsWith(').')).toBe(true) // the period stays after the link
  })

  it('resolves an agent path against the emitting agent', () => {
    const out = linkifyWorkspacePaths('mine: /workspace/agent/workspace/n.md', 'atlas')
    expect(out).toContain('[n.md](ws:')
  })

  it('leaves an agent path untouched when the owner is unknown', () => {
    const src = 'mine: /workspace/agent/workspace/n.md'
    expect(linkifyWorkspacePaths(src)).toBe(src)
  })

  it('leaves non-workspace paths untouched', () => {
    const src = 'config at /etc/passwd and ./relative/thing'
    expect(linkifyWorkspacePaths(src)).toBe(src)
  })
})
