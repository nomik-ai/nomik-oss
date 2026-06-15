// 🟡 INFRASTRUCTURE — mention parsing + resolution (MENTIONS-PROTOCOL.md).
//
// A mention is a TYPED routing intent, not a substring. The resolver runs ONCE on the server,
// against the FULL workspace roster (not channel members), and returns AgentRef[] — the canonical
// form every downstream consumer reads (UI chip, worker situation header, wake decision, inbox
// routing). Reserved tokens (@nomik, @everyone, …) expand to concrete kind:'agent' / 'human'
// refs BEFORE publication; the wire never carries the parse-time 'reserved' kind.
//
// This module is pure (no NATS, no I/O); the gateway supplies the roster + alias map + isHuman
// classifier. Tests import resolveMentions directly with synthetic rosters.

import type { AgentRef, AgentRefKind } from '../../domain/messaging/AgentMessage'

// Single-token mention: `@alias` / `@id`. Captures alphanumerics + dot/underscore/hyphen. Multi-word
// names use the Slack id form (SLACK_ID_RE) — see D-MEN-7.
export const MENTION_RE = /@([A-Za-z0-9._-]+)/g

// Slack id-syntax: `<@cfo>` — immune to display-name drift. The capture is the id (or an alias the
// resolver can lookup); the angle-bracket form is the documented multi-word escape (D-MEN-7).
export const SLACK_ID_RE = /<@([A-Za-z0-9._-]+)>/g

// Reserved tokens — expanded server-side before publication. The resolver returns concrete refs;
// 'reserved' is a parse-time concept that never reaches the wire (D-MEN-11). Lowercased keys.
//
//   @all / @here / @channel  → all live AGENT members of THIS channel
//   @everyone                → all live agents in the WORKSPACE (cross-channel)
//   @operator / @humans      → every human member of the workspace
//   @you                     → the current operator only (1 human; agent-to-human shorthand)
//   @nomik | @oracle        → the workspace's Oracle agent (capability reflex, D-WAR-1).
//                              Both tokens resolve to the same agent. The UI picker surfaces
//                              `@oracle` as the role-name alias; `@nomik` is the character name.
export type ReservedToken = 'all' | 'here' | 'channel' | 'everyone' | 'operator' | 'humans' | 'you' | 'oracle' | 'nomik'
const RESERVED_TOKEN_SET = new Set<ReservedToken>(['all', 'here', 'channel', 'everyone', 'operator', 'humans', 'you', 'oracle', 'nomik'])
export const isReservedToken = (t: string): t is ReservedToken => RESERVED_TOKEN_SET.has(t.toLowerCase() as ReservedToken)

export interface MentionRoster {
  /** Every agent in the workspace (live + stuck/offline that may still be addressed). */
  readonly agents: ReadonlyArray<{ id: string; alias: string }>
  /** Every human member of the workspace. */
  readonly humans: ReadonlyArray<{ id: string; alias: string }>
  /** Agent members of the CURRENT channel — for @all/@here/@channel expansion. */
  readonly channelAgentIds: ReadonlySet<string>
  /** The workspace's Oracle id, if one exists. Resolved by alias='oracle' (case-insensitive). */
  readonly oracleId?: string
  /** The request-scope's current operator (one human). `@you` resolves to this id only. Undefined
   *  on background-loop paths (no request context). */
  readonly currentOperatorId?: string
}

export interface ResolveMentionsInput {
  readonly content: string
  /** Structured mentions from `send_message`'s optional `mentions: string[]` param (D-MEN-3). */
  readonly structured?: ReadonlyArray<string>
  readonly roster: MentionRoster
}

/**
 * Strip mention-irrelevant text BEFORE parsing the body (D-MEN-8 false-positive filter):
 *   1. Fenced code blocks (```…```). Never routing.
 *   2. Inline code spans (`…`). Never routing.
 * Email-prefix exclusion (a token preceded by [A-Za-z0-9]) is handled in the token loop because it
 * needs the match's preceding char, not a strip.
 */
function stripCodeBlocks(s: string): string {
  return s.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ')
}

interface ParsedToken {
  readonly token: string  // lowercased, no leading @
  readonly source: 'body'
}

function parseBodyTokens(content: string): ParsedToken[] {
  const stripped = stripCodeBlocks(content)
  const seen: ParsedToken[] = []
  const push = (token: string) => seen.push({ token: token.toLowerCase(), source: 'body' })

  // Slack id form first — these are unambiguous; the captured id is the routing target.
  for (const m of stripped.matchAll(SLACK_ID_RE)) push(m[1])

  // Plain @token — but skip email-shaped (preceded by alphanumeric: `alex@example.com`).
  for (const m of stripped.matchAll(MENTION_RE)) {
    const at = m.index ?? 0
    const prev = at > 0 ? stripped.charAt(at - 1) : ''
    if (/[A-Za-z0-9]/.test(prev)) continue
    push(m[1])
  }
  return seen
}

/**
 * Expand a single reserved token to concrete refs against the roster. Unknown tokens return [].
 * Each ref is tagged source:'body' by default — callers override to 'structured'/'merged' before
 * returning.
 */
function expandReserved(token: ReservedToken, roster: MentionRoster): AgentRef[] {
  switch (token) {
    case 'all':
    case 'here':
    case 'channel': {
      const out: AgentRef[] = []
      for (const a of roster.agents) if (roster.channelAgentIds.has(a.id)) out.push(asAgent(a, 'body'))
      return out
    }
    case 'everyone':
      return roster.agents.map((a) => asAgent(a, 'body'))
    case 'operator':
    case 'humans':
      return roster.humans.map((h) => asHuman(h, 'body'))
    case 'you': {
      // @you = THIS conversation's operator (one human). Distinct from @operator (every human).
      // Falls back to undefined on background-loop paths — silently drops the mention rather than
      // resolving to "some random human" which would be a routing bug.
      if (!roster.currentOperatorId) return []
      const me = roster.humans.find((h) => h.id === roster.currentOperatorId)
      return me ? [asHuman(me, 'body')] : []
    }
    case 'oracle':
    case 'nomik': {
      if (!roster.oracleId) return []
      const oracle = roster.agents.find((a) => a.id === roster.oracleId)
      return oracle ? [asAgent(oracle, 'body')] : []
    }
  }
}

const asAgent = (m: { id: string; alias: string }, source: AgentRef['source']): AgentRef =>
  ({ kind: 'agent', id: m.id, alias: m.alias, source })
const asHuman = (m: { id: string; alias: string }, source: AgentRef['source']): AgentRef =>
  ({ kind: 'human', id: m.id, alias: m.alias, source })

/** Normalize a handle for comparison: lowercase + collapse any run of non-alphanumerics to a
 *  single hyphen, trimmed. So a display alias "Frontend Eng" and a typed token "frontend-eng"
 *  (or "frontend_eng") both reduce to "frontend-eng". Fixes INCIDENT-2026-06-02 F-a: a specialist
 *  named "Frontend Eng" was mentionable only by its id-prefix, so humans typing @frontend-eng
 *  did not resolve. The id-prefix branch is preserved for back-compat. */
const normalizeHandle = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

/**
 * Resolve a single non-reserved token against the roster. Matches the token against (a) the
 * humanly-typed alias (exact or kebab-normalized), (b) the id (exact), and (c) the id with a
 * >=4-char prefix (preserves the historical "id-prefix" UX). Case-insensitive. Returns the first
 * match or undefined.
 */
function resolveRosterToken(token: string, roster: MentionRoster): AgentRef | undefined {
  const t = token.toLowerCase()
  const tNorm = normalizeHandle(token)
  const normMatch = (alias: string) => tNorm.length > 0 && normalizeHandle(alias) === tNorm
  for (const a of roster.agents) {
    const aliasLow = a.alias.toLowerCase()
    const idLow = a.id.toLowerCase()
    if (aliasLow === t || normMatch(a.alias) || idLow === t || (t.length >= 4 && idLow.startsWith(t))) {
      return asAgent(a, 'body')
    }
  }
  for (const h of roster.humans) {
    const aliasLow = h.alias.toLowerCase()
    const idLow = h.id.toLowerCase()
    if (aliasLow === t || normMatch(h.alias) || idLow === t || (t.length >= 4 && idLow.startsWith(t))) {
      return asHuman(h, 'body')
    }
  }
  return undefined
}

/** Pattern + cap for the HTTP body's `mentions: string[]` field (D-MEN-3). Tokens may carry a
 *  leading `@`; we strip it. Non-strings, over-length, or malformed entries are dropped silently. */
const MENTION_TOKEN_RE = /^[A-Za-z0-9._-]{1,128}$/
export const MAX_STRUCTURED_MENTIONS = 32

/**
 * MENTIONS-PROTOCOL D-MEN-3 — sanitize the HTTP / tool-arg `mentions` array. Returns `undefined`
 * when no valid entries (so the gateway falls through to body-only parsing); returns a bounded
 * `string[]` of normalized tokens otherwise. Pure — no roster dependency, safe to call at any
 * boundary (HTTP controller, MCP handler, agent SDK).
 */
export function sanitizeStructuredMentions(raw: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  for (const t of raw) {
    if (typeof t !== 'string') continue
    const stripped = t.startsWith('@') ? t.slice(1) : t
    if (MENTION_TOKEN_RE.test(stripped)) out.push(stripped)
    if (out.length >= MAX_STRUCTURED_MENTIONS) break
  }
  return out.length ? out : undefined
}

/**
 * Canonical mention resolver — the ONE place server-side mention computation happens. Returns the
 * deduped, source-attributed AgentRef[] that rides the message envelope.
 *
 *   Body parse → resolve against full workspace roster + reserved tokens
 *                + filter email-shaped + strip code blocks
 *   Structured (from the tool param) → resolve same way, marked source:'structured'
 *   Merge → dedupe by id, structured beats body (source becomes 'merged' on overlap)
 *
 * The publish path emits this array verbatim; downstream consumers (worker situation header,
 * UI chip, wake/inbox routing, channel notice for non-member) never re-parse.
 */
export function resolveMentions({ content, structured, roster }: ResolveMentionsInput): AgentRef[] {
  const byId = new Map<string, AgentRef>()

  const add = (ref: AgentRef, source: AgentRef['source']) => {
    const prev = byId.get(ref.id)
    if (!prev) { byId.set(ref.id, { ...ref, source }); return }
    // Merge: if prior and new sources differ, mark merged; structured wins on conflict.
    if (prev.source === source) return
    byId.set(ref.id, { ...ref, source: 'merged' })
  }

  const ingest = (token: string, source: AgentRef['source']) => {
    if (isReservedToken(token)) {
      for (const ref of expandReserved(token.toLowerCase() as ReservedToken, roster)) add(ref, source)
      return
    }
    const ref = resolveRosterToken(token, roster)
    if (ref) add(ref, source)
  }

  for (const { token } of parseBodyTokens(content)) ingest(token, 'body')
  if (structured) for (const token of structured) ingest(token, 'structured')

  return [...byId.values()]
}
