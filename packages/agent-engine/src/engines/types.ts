// AgentEngine contract — the protocol every LLM/SDK engine implements so the worker host loop is
// engine-blind. See AGENT-MULTI-SDK-ENGINE-DESIGN.md §1/§4.4.
//
// An engine module's default export is `{ name, openSession(opts) }`.
//   openSession(opts) → EngineSession, where opts = {
//     threadId, systemPrompt, model?, mcp: McpServerSpec[], resumeId?, history?, maxTurns }
//   EngineSession = {
//     busy: boolean, lastUsed: number,
//     enqueue(turn),            // turn = { type:'user', message:{ role:'user', content:string } }
//                               //   WS5 voice PR2: `content` may ALSO be a content-block array
//                               //   (e.g. [{type:'image',source:…},{type:'text',text}]) for a
//                               //   voice_mode turn carrying a video frame. The string form is the
//                               //   unchanged common path; the array form is gated to voice+image.
//                               //   claude.engine consumes the array as multimodal input today;
//                               //   string-only engines (gemini/openai/codex) ignore
//                               //   the array form (they're only enqueued strings — voice's array
//                               //   path is reached only when the configured engine is claude).
//     interrupt(): Promise|void,
//     drainPending(): turn[],   // queued-but-unstarted turns, for the host's self-heal re-enqueue
//     events(): AsyncIterable<EngineEvent>,
//     getHistory?(): unknown,   // engines without native resume expose their transcript (host persists it)
//   }
//
// EngineEvent (what every engine MUST translate its SDK stream into — keeps the host loop + gateway
// + UI identical across engines):
//   { type:'session_init', sessionId?, model?, tools? }
//   { type:'compacted',    trigger?, preTokens? }
//   { type:'assistant_text', text }
//   { type:'thinking',     text, tokens? }   // extended-thinking/reasoning surfaced (AGENT-NATS-PROTOCOL §8)
//   { type:'tool_use',     tool, input }     // `tool` MUST be canonical (see normalizeToolName)
//   { type:'tool_result',  tool, toolUseId?, ok, content, spillRef? }   // tool OUTPUT (truncated; §8 / Q3)
//   { type:'turn_result',  subtype:'success'|'error'|'interrupt', costUsd }   // costUsd = THIS turn's $ (delta)

import { sliceGraphemes } from '@nomik/text';

/** Cap a tool-result/thinking body before it rides the activity event (Q3: truncate in the event,
 *  the full output stays in the engine transcript). 8 KB mirrors Anthropic's code-exec spill cap.
 *  Grapheme-safe so a CJK body cut at the cap never emits a U+FFFD into the UI activity trace. */
export function truncateForEvent(content: string, max = 8000): string {
  if (typeof content !== 'string') return '';
  return content.length > max ? sliceGraphemes(content, max) + `… [+${content.length - max} chars]` : content;
}

// Canonical coding-tool names the trace humanizer + persona guidance expect (ActivityTrace.humanizeTool).
// Squad coordination tools keep their `mcp__squad__<name>` form (commitment tracking keys off it).
export const SQUAD_PREFIX = 'mcp__squad__';

// Raw tool name (as a given MCP server / engine exposes it) → canonical name. Adapters call
// normalizeToolName() so a Gemini filesystem-MCP `read_file` and a Claude built-in `Read` both surface as
// `Read`. Extend as engines/servers are added. Unknown names pass through unchanged.
const TOOL_ALIASES = {
  // official @modelcontextprotocol/server-filesystem
  read_file: 'Read', read_text_file: 'Read', read_media_file: 'Read',
  write_file: 'Write', edit_file: 'Edit', create_directory: 'Write',
  list_directory: 'Glob', directory_tree: 'Glob', search_files: 'Grep', move_file: 'Edit',
  // self-built shell MCP
  exec: 'Bash', shell: 'Bash', run_command: 'Bash',
  // fetch / web — `web_search`/`web_fetch` are Anthropic server-tool names (ServerToolUseBlock.name);
  // mapping them to the canonical WebSearch/WebFetch lets the trace humanizer render a friendly line.
  fetch: 'WebFetch', web_fetch: 'WebFetch', web_search: 'WebSearch', google_search: 'WebSearch',
};

/** Normalize a raw tool name to the canonical name the trace + tracking expect.
 *  - squad coordination tools → ensure the `mcp__squad__` prefix (so commitment tracking matches)
 *  - coding tools → the TOOL_ALIASES canonical name
 *  - everything else → unchanged */
export function normalizeToolName(raw) {
  if (!raw) return raw;
  if (raw.startsWith(SQUAD_PREFIX)) return raw;
  // a squad tool reached us un-prefixed (some MCP clients drop the server prefix) → restore it
  if (/^(board_|raise_hand$|lower_hand$|send_message$|say$|broadcast$|request_|channel_create$|channel_member_add$|channel_member_remove$|join_channel$|leave_channel$|channel_archive$|channel_policy_set$|start_pipeline$|wake_agent$|kb_|memory_|knowledge_|retro$|query_oracle$|agent_list$|get_conversation$|read_channel$|resolve_approval$|delegate_task$)/.test(raw)) {
    return SQUAD_PREFIX + raw;
  }
  return TOOL_ALIASES[raw] || raw;
}
