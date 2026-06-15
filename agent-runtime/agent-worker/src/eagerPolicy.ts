// Eager-tool POLICY — the platform's tier→eager projection (§8 decoupling: moved here from the
// shared @nomik/agent-engine package so the engine stays host-agnostic). The engine owns the
// defer MECHANISM (defer_loading / Tool Search Tool); THIS file owns which named tools ride eager
// vs defer — a Nomik-platform concern (oracle/specialist tiers + the squad tool catalog). It is
// bound into the engine via EngineHost.eagerPolicy in engineHost.ts.
//
// Why this exists: every agent rides ~50 eager tool schemas (built-ins + squad MCP) on every
// request — past Anthropic's accuracy-drop threshold, which degrades tool selection AND the
// model's self-knowledge of its own tools. The cap is ≤32 eager (CI: test:tool-count-cap).
// Built-ins stay eager (highest-frequency, lowest-token, guarantees the ≥1-non-deferred rule);
// the long tail of MCP tools defers behind the Tool Search Tool.
//
// MIRROR: agent-runtime/mcp-agent-server/oracle-tools.js is a plain-JS mirror of the four arrays
// below (mcp-agent-server can't import this TS). test:toolplane-mirror-sync reads BOTH files as
// text and asserts the arrays are set-equal — so KEEP comments OUTSIDE the array literals (the
// scraper reads quoted tokens between [ ]).

import { estimateTokens } from '@nomik/text';

/** Agent kind. Not an engine — a role/altitude. 'oracle' = workspace capability oracle (the
 *  Oracle character — gets the oracle data surfaces eager). 'specialist' = domain specialists
 *  (get the query_oracle reflex eager so capability questions terminate at the oracle, not in
 *  prose). Both share the SAME underlying surface (full parity, ASK-23) — only the EAGER projection
 *  differs. Canonical 'oracle'|'specialist'; wire-format env AGENT_KIND is the canonical sandbox env. */
export type AgentKind = 'oracle' | 'specialist';

/** Always eager, every tier: in-process built-ins + the server tools. Built-ins are the
 *  highest-frequency / lowest-token tools and keeping them eager preserves the warm cache prefix
 *  and guarantees ≥1 non-deferred tool. The Tool Search Tool itself (`tool_search`) is eager by
 *  definition — it can never be deferred. */
const ALWAYS_EAGER: readonly string[] = [
  'Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep',
  'Bash', 'BashOutput', 'KillShell', 'TaskCreate', 'TaskUpdate', 'Agent',
  'tool_search', 'web_search', 'web_fetch',
];

/** Collaboration hot-set surfaced eager for EVERY tier — the tools an agent reaches for on almost
 *  every turn. The long tail (board_list/get, kb_*, group/channel admin, workflow_*, threading,
 *  membership) defers behind Tool Search. Bare names match the squad MCP's exposed (sanitized)
 *  tool names — see mcp/asTools.ts.
 *  S5: goal_list joined the hot-set — it is the goal-portfolio entry point (the layer above the board
 *  an agent ALIGNS to), so "where do we stand on <goal>?" reaches the goal surface instead of guessing
 *  from the board/memory. goal_get/goal_hub stay DEFERRED — the agent drills into them directly once
 *  goal_list reveals a goalId (their `goalId` query param now survives — asTools no longer strips it
 *  on read-only tools).
 *  (Keep this array comment-free inside the brackets — the mirror-sync gate parses the literal.) */
const HOT_COLLAB: readonly string[] = [
  'send_message', 'say', 'read_channel', 'read_thread', 'agent_list',
  'board_task_claim', 'board_task_create', 'board_task_update', 'approval_request',
  'memory_search', 'knowledge_search', 'memory_record', 'goal_list',
];

/** Fleet-only eager: the single capability-discovery primitive (D-WARD-2). When a fleet agent hits
 *  "platform-capability uncertainty" it `query_oracle(...)`. `app_serve` lets builders show a running
 *  app in one call. */
const SPECIALIST_EAGER: readonly string[] = [
  'query_oracle',
  'app_serve',
];

/** Oracle-only eager: the capability oracle surfaces (D-WARD-1, D-WARD-4). connector_suggest emits
 *  the connect card; connector_list reads the canonical registry; agent_describe joins persona+tier;
 *  channel_list returns the workspace channel map; ask_user is the operator-facing question primitive
 *  (D-ASK-5 — Nomik is the only agent that surfaces structured questions to the operator).
 *  widget_post (2026-06-13): surfacing STRUCTURED data to the team (table/chart/dashboard/metric) is a
 *  core chief-of-staff act — as central as ask_user. It was DEFERRED, so on "post a table" the agent
 *  took the frictionless path (an inline markdown table) and only tool_searched widget_post ~1/3 of the
 *  time (T-oracle-posts-a-deals-widget; TL-widget-post-loses-to-prose-table). Eager removes the
 *  discovery friction so the prompt's "widget_post IS the deliverable" rule can win. */
const ORACLE_EAGER: readonly string[] = [
  'connector_suggest', 'connector_list', 'agent_describe', 'channel_list', 'ask_user', 'widget_post',
];

/** Browser eager: the entry-points for driving a REAL browser (the user's device extension, or the
 *  cloud unit). Eager for EVERY agent so "open <url> and …" reaches the browser instead of silently
 *  falling back to web_fetch (which can't log into authenticated sites). navigate opens a page;
 *  read_page reads it to find selectors. click/type/provision stay DEFERRED — reached via Tool Search
 *  once the agent is mid-flow. (Keep this array comment-free inside the brackets — the mirror gate parses it.) */
const BROWSER_EAGER: readonly string[] = [
  'browser_navigate', 'browser_read_page',
];

/** Soft cap on eager schemas per request — COUNT axis (Anthropic's empirical "tool-selection
 *  accuracy drops past ~25-30 tools"; CI gate test:tool-count-cap). Oracle eager = 15 always +
 *  13 collab + 2 browser + 6 oracle = 36; Fleet = 15 + 13 + 2 + 2 = 32. (S5 added goal_list to collab;
 *  the 2 browser entry-points joined so "open <url> and …" reaches the real browser, not web_fetch.
 *  2026-06-13: cap 35→36 to seat widget_post in ORACLE_EAGER — structured-data surfacing is a core
 *  chief-of-staff capability that was being lost to inline-prose tables while deferred; see ORACLE_EAGER.) */
export const EAGER_TOOL_CAP = 36;

/** Soft cap on eager TOOL DESCRIPTION TOKENS (the cost driver the COUNT cap misses; CI gate
 *  test:eager-token-budget). Per-tool description budget ≤200 tokens (CONTRIBUTING-A-TOOL.md §3.4). */
export const EAGER_TOOL_BUDGET_TOK = 4500;

/** Cheap, script-aware token-count estimate for a tool description (@nomik/text — byte-identical to
 *  the legacy chars/4 on English, but no longer under-counting a localized/CJK tool catalogue). */
export function estimateToolDescriptionTokens(description: string): number {
  return estimateTokens(description);
}

/** Compute the eager tool set for a kind, intersected with the tools actually registered this
 *  session. Names not in the registry are silently dropped. SMALL-SURFACE PASS-THROUGH: a surface
 *  already at-or-under EAGER_TOOL_CAP needs no projection (allowlisting would HIDE tools the lists
 *  have never heard of) — return everything. */
export function eagerToolNames(kind: AgentKind, available: readonly string[]): Set<string> {
  if (available.length <= EAGER_TOOL_CAP) return new Set(available);
  const want = new Set<string>([...ALWAYS_EAGER, ...HOT_COLLAB, ...BROWSER_EAGER]);
  if (kind === 'oracle') for (const n of ORACLE_EAGER) want.add(n);
  else for (const n of SPECIALIST_EAGER) want.add(n);
  return new Set(available.filter((n) => want.has(n)));
}

/** The EngineHost.eagerPolicy adapter (the seam shape: available-first, opaque string kind hint).
 *  Maps the hint onto AgentKind (unknown/undefined ⇒ specialist — the conservative narrower set). */
export function eagerPolicy(available: readonly string[], kindHint?: string): Set<string> {
  return eagerToolNames(kindHint === 'oracle' ? 'oracle' : 'specialist', available);
}
