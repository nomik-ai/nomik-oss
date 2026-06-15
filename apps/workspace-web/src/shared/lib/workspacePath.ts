// The bridge between the paths agents *speak* (container mounts like /workspace/projects/x or
// /workspace/agent/...) and the (scope, id, relPath) triple the /fs API consumes. This is what makes a
// path an agent writes in chat clickable, and what serializes a target into the ?ws= deep-link.
import type { FsScope } from './fs-provider'

export interface WsTarget {
  scope: FsScope
  id: string | null
  path: string
}

// Container mount → shared-scope relative root. Mirrors SharedWorkspaceConfig.getVolumeMounts():
// the host lays these out under <base>/shared/<root>, which the /fs `shared` scope is rooted at.
const SHARED_MOUNTS: Record<string, string> = {
  '/workspace/projects': 'projects',
  '/workspace/tools': 'tools',
  '/workspace/datasets': 'datasets',
  '/workspace/models': 'models',
  '/workspace/knowledge': 'knowledge',
}
// Every agent sees its own dir at this single mount; the host backs it with <base>/agents/<id>, so the
// owning agent id must come from context (who emitted the link) — it isn't in the path itself.
const AGENT_MOUNT = '/workspace/agent'

// Matches a workspace path token inside free chat text (for linkify). Stops at whitespace and the
// punctuation that usually trails a path in prose; the consumer can still trim a stray trailing dot.
const WORKSPACE_PATH_RE =
  /\/workspace\/(?:projects|tools|datasets|models|knowledge|agent)(?:\/[^\s`)<>"']*)?/g

function clean(p: string): string {
  return p.replace(/[.,;:)\]}'"]+$/, '').replace(/\/+$/, '')
}

/**
 * Map a container path (as agents write it) to a /fs target. `fromAgentId` is the agent that emitted
 * the path — it's the owner of any `/workspace/agent/...` reference. Returns null for non-workspace
 * paths so callers can leave them as plain text.
 */
export function resolveContainerPath(containerPath: string, fromAgentId?: string | null): WsTarget | null {
  const p = clean(String(containerPath || '').trim())
  if (!p) return null

  for (const [mount, root] of Object.entries(SHARED_MOUNTS)) {
    if (p === mount || p.startsWith(mount + '/')) {
      const rest = p.slice(mount.length).replace(/^\/+/, '')
      return { scope: 'shared', id: null, path: rest ? `${root}/${rest}` : root }
    }
  }
  if (p === AGENT_MOUNT || p.startsWith(AGENT_MOUNT + '/')) {
    if (!fromAgentId) return null // can't resolve an agent path without knowing whose it is
    const rest = p.slice(AGENT_MOUNT.length).replace(/^\/+/, '')
    return { scope: 'agent', id: fromAgentId, path: rest }
  }
  return null
}

// ?ws= serialization. scope (shared|agent) and id ([A-Za-z0-9._-]) never contain ':', so a 3-way split
// on the first two colons round-trips any path safely. The whole token is URI-encoded by the caller.
export function buildWsLink(t: WsTarget): string {
  return `${t.scope}:${t.id ?? ''}:${t.path}`
}

// Heuristic: does a path point at a directory rather than a file? A trailing slash is definitive; a last
// segment with no extension is *probably* a folder (e.g. /workspace/projects). Extensionless files
// (Dockerfile, README) get misread as dirs, but that only routes to the explorer — never an error.
export function looksLikeDir(path: string): boolean {
  if (!path || path.endsWith('/')) return true
  const base = path.split('/').pop() || ''
  return !base.includes('.')
}

export function parseWsParam(raw: string | null | undefined): WsTarget | null {
  if (!raw) return null
  const first = raw.indexOf(':')
  if (first < 0) return null
  const second = raw.indexOf(':', first + 1)
  if (second < 0) return null
  const scope = raw.slice(0, first)
  if (scope !== 'shared' && scope !== 'agent') return null
  const id = raw.slice(first + 1, second) || null
  const path = raw.slice(second + 1)
  if (scope === 'agent' && !id) return null
  return { scope, id, path }
}

// Fenced (``` / ~~~) multi-line blocks are real code samples — never linkify inside them. Inline
// `code` is split separately because a lone path in backticks is almost always a reference, not code.
const FENCED = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/g
const INLINE = /(`[^`\n]+`)/g

// Build the `[name](ws:token)` markdown link for one path token (preserving trailing sentence
// punctuation outside the link), or null if it isn't a workspace path.
function linkFor(token: string, fromAgentId?: string | null): string | null {
  const trail = token.match(/[.,;:]+$/)?.[0] ?? ''
  const core = trail ? token.slice(0, -trail.length) : token
  const target = resolveContainerPath(core, fromAgentId)
  if (!target) return null
  const name = target.path.split('/').pop() || target.path
  return `[${name}](ws:${encodeURIComponent(buildWsLink(target))})${trail}`
}

/**
 * Rewrites workspace paths in markdown text into `[name](ws:<token>)` links so ChatMarkdown renders them
 * as clickable FileCards. Works on bare paths in prose AND on a lone path wrapped in inline `backticks`
 * (LLMs habitually backtick paths); leaves fenced code blocks and backticked code *samples* untouched.
 * `fromAgentId` owns any /workspace/agent/... path.
 */
export function linkifyWorkspacePaths(text: string, fromAgentId?: string | null): string {
  return text
    .split(FENCED)
    .map((seg, i) => {
      if (i % 2 === 1) return seg // fenced code block — leave untouched
      return seg
        .split(INLINE)
        .map((part, j) => {
          if (j % 2 === 1) {
            // Inline `code`: linkify only when the whole span is a single path token (not a command).
            const inner = part.slice(1, -1).trim()
            if (!/\s/.test(inner)) return linkFor(inner, fromAgentId) ?? part
            return part
          }
          return part.replace(WORKSPACE_PATH_RE, (m) => linkFor(m, fromAgentId) ?? m)
        })
        .join('')
    })
    .join('')
}
