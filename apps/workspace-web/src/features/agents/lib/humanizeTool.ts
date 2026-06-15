import type { SkillRef, TraceLine } from '../types'
import { safeJson } from './json'

// Render a skill slug (`catch-up-on-the-inbox`) as a human title. Keep in sync with the runtime-api
// mirror in ActivityTrace.ts (titleizeSkill).
export function titleizeSkill(slug: string): string {
  const s = (slug || '').replace(/[-_]+/g, ' ').trim()
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : ''
}

// Bare tool name (strip the mcp__<server>__ prefix) — used to single out the skill_* tools.
function bareTool(tool: string): string {
  return tool.includes('__') ? (tool.split('__').pop() as string) : tool
}

/** The skill a skill_load tool_use loaded (drives the "skill used" chip), or null. The influence path
 *  (`skill_applied`) carries its skill/title on the event directly, so it's handled at the call site. */
export function skillRefFromTool(tool: string, input: unknown): SkillRef | null {
  if (bareTool(tool) !== 'skill_load') return null
  const name = input && typeof input === 'object' && typeof (input as Record<string, unknown>).name === 'string'
    ? ((input as Record<string, unknown>).name as string) : ''
  return name ? { name, title: titleizeSkill(name) } : null
}

/** Append a skill to a turn's skill list, deduped by slug (first-wins). The influence push
 *  (`skill_applied`, real title) always precedes the agent's `skill_load` (slug-only) within a turn, so
 *  the real title is recorded first and a later skill_load for the same skill collapses into it. */
export function recordSkill(skills: SkillRef[] | undefined, ref: SkillRef): SkillRef[] {
  const arr = skills ?? []
  if (!arr.some((s) => s.name === ref.name)) arr.push(ref)
  return arr
}

// Frontend mirror of runtime-api `src/infrastructure/messaging/ActivityTrace.ts`
// (humanizeTool / lineFor) — KEEP IN SYNC. Turns a raw tool call into one short,
// human-readable step so the live trace reads identically to the durable trace
// (no raw JSON, no escaped newlines).

const MESSAGING_TOOLS = /(?:^|__)(send_message|broadcast|delegate_task)$/

// Messaging-send tools ARE the chat message — they must not appear as a trace step.
export function isMessagingTool(tool: string): boolean {
  return MESSAGING_TOOLS.test(tool)
}

function baseName(p: string): string {
  return p.split(/[\\/]/).pop() || p
}

function trunc(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + '…' : s
}

// +added/−removed line delta for Edit/Write, from old_string/new_string/content.
function delta(inp: Record<string, unknown>): string {
  const before = typeof inp.old_string === 'string' ? inp.old_string : ''
  const after =
    typeof inp.new_string === 'string' ? inp.new_string : typeof inp.content === 'string' ? inp.content : ''
  if (!before && !after) return ''
  const add = after ? after.split('\n').length : 0
  const del = before ? before.split('\n').length : 0
  return add || del ? ` (+${add}/−${del})` : ''
}

// `full` keeps long args (commands/patterns/queries) intact — used by the event trace, which
// wants the whole command; the compact chat trace leaves it off so steps stay one-liners.
export function humanizeTool(tool: string, input: unknown, opts: { full?: boolean } = {}): string {
  const t = tool.includes('__') ? (tool.split('__').pop() as string) : tool
  const inp = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const str = (v: unknown) => (typeof v === 'string' ? v : '')
  const cut = (s: string, n: number) => (opts.full ? s : trunc(s, n))
  switch (t) {
    case 'Read': return `Read ${baseName(str(inp.file_path)) || 'a file'}`
    case 'Edit': case 'MultiEdit': return `Edited ${baseName(str(inp.file_path)) || 'a file'}${delta(inp)}`
    case 'Write': return `Wrote ${baseName(str(inp.file_path)) || 'a file'}${delta(inp)}`
    case 'Bash': return `Ran: ${cut(str(inp.command), 80)}`
    case 'Grep': return `Searched for "${cut(str(inp.pattern), 60)}"`
    case 'Glob': return `Listed files ${cut(str(inp.pattern), 60)}`
    case 'WebSearch': return `Searched the web: "${cut(str(inp.query), 60)}"`
    case 'WebFetch': { try { return `Fetched ${new URL(str(inp.url)).host}` } catch { return 'Fetched a page' } }
    case 'TodoWrite': return 'Updated the task list'
    case 'Task': return 'Ran a subtask'
    case 'list_agents': return 'Checked who is online'
    case 'get_conversation': return 'Read the conversation history'
    case 'skill_load': return `Loaded skill "${titleizeSkill(str(inp.name))}"`
    case 'skill_list': return 'Browsed available skills'
    default: {
      // When `full`, generic-tool inputs render as indented JSON so the operator can read
      // multi-key payloads. Render point sets `whitespace-pre-wrap` to keep the newlines.
      const raw =
        input == null ? '' :
        typeof input === 'string' ? input :
        opts.full ? safeJson(input) : JSON.stringify(input)
      return raw ? `${t} · ${cut(raw, 80)}` : t
    }
  }
}

// A trace line for a tool_use, or null if it's a messaging-send (rendered as the bubble, not a step).
// CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — `actingPrincipalId` (when the
// worker stamped it on the tool_use event) rides onto the line so the render can show the "acting
// as {name}" provenance chip on connector actions. Set only when present (keeps the line shape
// unchanged for the common no-provenance case + the toolLine unit test).
export function toolLine(tool: string, input: unknown, actingPrincipalId?: string): TraceLine | null {
  if (isMessagingTool(tool)) return null
  // skill_load loads a full team skill — a 'skill' line (distinct dot color), not a generic tool step.
  const kind: TraceLine['kind'] = bareTool(tool) === 'skill_load' ? 'skill' : 'tool'
  return { kind, label: humanizeTool(tool, input, { full: true }), ...(actingPrincipalId ? { actingPrincipalId } : {}) }
}

/** A trace line for a tool_result, or null if it's a messaging-send (no separate reply line — the bubble IS the reply).
 *  Prefers structuredContent (typed MCP payload) over content text.
 *  Mirror of runtime-api ActivityTrace.ts resultLabel — KEEP IN SYNC. */
export function resultLine(tool: string, ok: boolean | undefined, content: unknown, structuredContent: unknown): TraceLine | null {
  if (isMessagingTool(tool)) return null
  const t = tool.includes('__') ? (tool.split('__').pop() as string) : tool
  const src = structuredContent !== undefined ? structuredContent : content
  const body = src == null || src === '' ? '' : typeof src === 'string' ? src : safeJson(src)
  const arrow = ok === false ? '✗' : '↳'
  return { kind: 'result', label: body ? `${arrow} ${t} · ${body}` : `${arrow} ${t}`, ok }
}
