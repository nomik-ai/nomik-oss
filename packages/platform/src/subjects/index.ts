// WS-ISO PR4 P2 — workspace-scoped NATS subject layout.
//
// Every subject the agent fleet publishes/consumes lives under a stable tenant root:
//
//     t.<workspaceId>.agents.<type>.<...>
//
// Why this exact shape:
//   - `t.<wsId>.>` filters everything for one workspace in a single NATS wildcard;
//     PR4 P3 (account-per-tenant) will collapse this into the account boundary
//     itself, but until then the prefix is the isolation gate.
//   - `agents.` infix leaves room for non-agent siblings later (`t.<ws>.files.>`,
//     `t.<ws>.audit.>`) without re-shaping anything we already publish.
//   - `<type>` (dm | inbox | channel | activity) keeps the four streams cleanly
//     separable by subject filter inside the shared account.
//
// Helpers are pure string builders — no NATS deps, callable from gateway / worker /
// mcp / migrations alike.

export const TENANT_ROOT = 't';
export const AGENTS_INFIX = 'agents';

// Types that always carry a trailing id (or more) — `t.<ws>.agents.<type>.<...>` (5+ tokens).
// dm: sorted pair · inbox: recipient · channel: channelId (+ optional `.t.<rootId>` thread suffix)
// activity / control: agentId · channelctl carries the action in the payload, not the subject.
// Bare (no-suffix) types — `t.<ws>.agents.<type>` (4 tokens) — are heartbeat/announce/discovery/
// channelctl/jwtctl. jwtctl is the G-SM-11 agent-token renewal request/reply subject.
export type AgentSubjectType =
  | 'dm' | 'inbox' | 'channel' | 'activity'
  | 'control' | 'heartbeat' | 'announce' | 'channelctl' | 'jwtctl' | 'discovery';

const KNOWN_TYPES: ReadonlySet<AgentSubjectType> = new Set<AgentSubjectType>([
  'dm', 'inbox', 'channel', 'activity', 'control', 'heartbeat', 'announce', 'channelctl', 'jwtctl', 'discovery',
]);

/** `t.<wsId>.agents.<type>.<...parts>` — the canonical workspace-scoped subject. */
export function subj(wsId: string, type: AgentSubjectType, ...parts: string[]): string {
  if (!wsId) throw new Error('subj() requires a workspaceId');
  return [TENANT_ROOT, wsId, AGENTS_INFIX, type, ...parts].join('.');
}

/** Wildcard across all workspaces for one type — used by stream subjects and
 *  cross-tenant taps (e.g. the gateway's activity tap reads from every workspace).
 *  For bare types (heartbeat/announce/discovery/channelctl) the trailing `.>` matches the
 *  4-token form too because NATS treats the wildcard `>` as "one or more tokens"; pair it
 *  with `subjAnyWsBare` when you only want the exact 4-token shape. */
export function subjAnyWs(type: AgentSubjectType): string {
  return `${TENANT_ROOT}.*.${AGENTS_INFIX}.${type}.>`;
}

/** Cross-workspace wildcard for a bare (no-suffix) subject — `t.*.agents.<type>` (exactly 4 tokens). */
export function subjAnyWsBare(type: AgentSubjectType): string {
  return `${TENANT_ROOT}.*.${AGENTS_INFIX}.${type}`;
}

/** Wildcard for everything in one workspace — `t.<wsId>.>`. */
export function subjAllForWs(wsId: string): string {
  if (!wsId) throw new Error('subjAllForWs() requires a workspaceId');
  return `${TENANT_ROOT}.${wsId}.>`;
}

/** Parse `t.<wsId>.agents.<type>[.<rest…>]` → `{ wsId, type, rest }`. Returns null if
 *  the subject doesn't match the tenant-root shape. `rest` is empty for bare types
 *  (heartbeat/announce/discovery/channelctl). */
export function parseSubject(subject: string): { wsId: string; type: AgentSubjectType; rest: string[] } | null {
  const tokens = subject.split('.');
  if (tokens.length < 4) return null;
  if (tokens[0] !== TENANT_ROOT) return null;
  if (tokens[2] !== AGENTS_INFIX) return null;
  const wsId = tokens[1];
  const type = tokens[3] as AgentSubjectType;
  if (!KNOWN_TYPES.has(type)) return null;
  return { wsId, type, rest: tokens.slice(4) };
}

/** DM pair subject — agent IDs sorted so both ends produce the same value. */
export function dmSubject(wsId: string, a: string, b: string): string {
  return subj(wsId, 'dm', ...[a, b].sort());
}

/** Per-recipient inbox. */
export function inboxSubject(wsId: string, to: string): string {
  return subj(wsId, 'inbox', to);
}

/** Channel transcript root. */
export function channelSubject(wsId: string, channelId: string): string {
  return subj(wsId, 'channel', channelId);
}

/** Slack-style thread sub-subject. `t.<wsId>.agents.channel.<cid>.t.<rootId>` — the
 *  inner `.t.` is the thread separator (positional, unambiguous given the outer
 *  shape). */
export function threadSubject(wsId: string, channelId: string, rootId: string): string {
  return subj(wsId, 'channel', channelId, 't', rootId);
}

/** Activity feed for one agent. */
export function activitySubject(wsId: string, agentId: string): string {
  return subj(wsId, 'activity', agentId);
}

// ── KV keys (shared-bucket era) ─────────────────────────────────────────────
// Buckets are shared across all workspaces (one AGENT_TASKS / AGENT_APPROVALS / …
// for the whole cluster); keys carry the workspace prefix `<wsId>.<id>` so reads
// and writes for one workspace can never collide with another's. PR4 P3 (per-tenant
// NATS accounts) collapses the prefix into the account boundary; until then this
// prefix IS the isolation.

/** Build a workspace-scoped KV key. */
export function kvKey(wsId: string, id: string): string {
  if (!wsId) throw new Error('kvKey() requires a workspaceId');
  if (!id) throw new Error('kvKey() requires an id');
  return `${wsId}.${id}`;
}

/** The prefix `kv.keys()` callers iterate against to filter to one workspace. */
export function kvPrefix(wsId: string): string {
  if (!wsId) throw new Error('kvPrefix() requires a workspaceId');
  return `${wsId}.`;
}

/** Parse a workspace-scoped KV key back into `{ wsId, id }`. Returns null if the
 *  key doesn't carry the `<wsId>.<id>` shape (e.g. legacy global keys from before
 *  the cutover). */
export function parseKvKey(key: string): { wsId: string; id: string } | null {
  const dot = key.indexOf('.');
  if (dot <= 0 || dot === key.length - 1) return null;
  return { wsId: key.slice(0, dot), id: key.slice(dot + 1) };
}

// ── KV entry liveness predicate ──────────────────────────────────────────────────────────────────
// `kv.get(key)` returns `KvEntry | null`. `kv.watch()` yields `KvEntry` (DEL/PURGE included so
// consumers can react to deletions). This predicate discriminates a live PUT from a tombstone or
// null, and narrows `e` to a non-null `KvEntry` whose `value: Uint8Array` is non-empty.
//
// Lifted from runtime-api/infrastructure/messaging/kvEntry.ts per Doctrine §2 LEAN — 4+ duplicate
// implementations across runtime-api (Board / Drafts / Hire), workspaces-api (Connectors /
// Workflows / GeneralChannel), and platform's own MigrationRunner.

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
import type { KvEntry } from 'nats';

/** True when `e` is a present, non-empty PUT entry — narrows to KvEntry on the truthy branch. */
export function isAliveKvEntry(e: KvEntry | null | undefined): e is KvEntry {
  return !!(e && e.value && e.value.length > 0 && e.operation === 'PUT');
}
