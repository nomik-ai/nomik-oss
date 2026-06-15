// Public exports for the in-process tools layer — the worker's one tools surface. The tool
// IMPLEMENTATIONS live here (host side); the MACHINERY (ToolRegistry, Tool types, server tools,
// eager-plane policy) moved to @nomik/agent-engine in the engine-package extraction and is
// re-exported below so existing import sites keep working. The engines receive BUILT_IN_TOOLS
// via the EngineHost binding (src/engineHost.ts), not by importing this barrel.

export { ToolRegistry, sanitizeSchemaForAnthropic } from '@nomik/agent-engine';
export type { Tool, ToolCtx, ToolResult, ToolContent, ApiToolDefinition, JsonSchema } from '@nomik/agent-engine';
export { textResult, errorResult } from '@nomik/agent-engine';
export { SERVER_TOOLS, ToolSearchTool } from '@nomik/agent-engine';
export { WebSearchTool } from './WebSearch';
export { WebFetchTool } from './WebFetch';
export { recordUrls, recordUrlsFromText, isProvenanced, dropThread } from './urlProvenance';
// Eager-tool policy is host-owned (§8 — moved out of @nomik/agent-engine into the worker).
export { eagerToolNames, EAGER_TOOL_CAP, type AgentKind } from '../eagerPolicy';

import { ReadTool } from './Read';
import { WriteTool } from './Write';
import { EditTool } from './Edit';
import { MultiEditTool } from './MultiEdit';
import { GlobTool } from './Glob';
import { GrepTool } from './Grep';
import { BashTool } from './Bash';
import { BashOutputTool } from './BashOutput';
import { KillShellTool } from './KillShell';
import { ServeTool } from './serve';
import { TodoWriteTool } from './TodoWrite';
import { AgentTool } from './Agent';
import { TaskStopTool, TaskOutputTool } from './Task';
import { TaskCreateTool, TaskUpdateTool, TaskListTool, TaskGetTool } from './PrivateTasks';
import { WebSearchTool } from './WebSearch';
import { WebFetchTool } from './WebFetch';

export { readTodos } from './TodoWrite';
export { AgentTool, setAgentSpawner, type AgentSpawner, type AgentSpawnRequest } from './Agent';
export { TaskStopTool, TaskOutputTool } from './Task';
export { TaskCreateTool, TaskUpdateTool, TaskListTool, TaskGetTool } from './PrivateTasks';
export {
  createSubagentTask, getSubagentTask, stopSubagentTask, markDone, markFailed,
  type SubagentTask, type SubagentTaskStatus,
} from './subagentTaskRegistry';
export {
  setPreviewPublisher, buildPreviewWidget,
  type PreviewCard, type PreviewScope, type PreviewPublisher,
} from './previews';

/** In-process built-in tools, in registration order. The LAST entry's cache_control breakpoint
 *  caches the tools prefix up to that point (D-CLI-6), so put the most stable/load-bearing tools
 *  first. File ops first (Read/Write/Edit/MultiEdit/Glob/Grep), then shell ops (Bash/BashOutput/
 *  KillShell), then private state (TodoWrite). The most-frequently-called tools (Read/Bash) lead
 *  so they hit the warm cache prefix. */
export const BUILT_IN_TOOLS = [
  ReadTool,
  WriteTool,
  EditTool,
  MultiEditTool,
  GlobTool,
  GrepTool,
  BashTool,
  BashOutputTool,
  KillShellTool,
  ServeTool,
  WebSearchTool,   // AGNOSTIC web search (self-hosted SearXNG) — every engine, in-process
  WebFetchTool,    // AGNOSTIC web fetch (SSRF-pinned + readability extraction) — every engine
  TodoWriteTool,                        // Bulk-replace shortcut (legacy); TaskCreate is canonical
  TaskCreateTool, TaskUpdateTool, TaskListTool, TaskGetTool, // Phase 9 §3.6 (operator pick) — Claude's canonical private-task surface
  AgentTool,
  TaskStopTool,    // Phase 9 — sub-agent lifecycle (stop a running async Agent spawn)
  TaskOutputTool,  // Phase 9 — read accumulated/final output of an async Agent spawn
  // AskUserQuestion deferred — proxies via send_message MCP, lands with the engine in PR2.2.
] as const;
