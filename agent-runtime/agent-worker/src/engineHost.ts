// Engine host bindings — the worker side of the @nomik/agent-engine extraction
// (docs/specs/AGENT-ENGINE-PACKAGE.md §2/§3). Side-effect module: importing it configures the
// shared engine package with this worker's host surface, exactly reproducing the pre-extraction
// hard imports. MUST be imported before the first openSession (agent-worker.ts imports it at the
// top; worker integration tests import it in their preamble).
//
//   builtinTools      → BUILT_IN_TOOLS (tool implementations stay in this package)
//   makeHooks         → defaultHooks (audit + path-guard + bash-sanity)
//   skills            → skills-context (workspace skills fetch + per-turn hints)
//   registerSpawner   → the Agent tool's setAgentSpawner sink
//   eagerPolicy       → the platform tier→eager projection (§8: src/eagerPolicy.ts, host-owned)
//   elicitConfig      → the inner-elicitation key/model (the package no longer reads platform env)
//   in-process MCP    → the 4 InMemoryTransport clients (P7a–P7d MCP-IN-PROCESS-COLLAPSE)

import { configureEngineHost, registerInProcessMcp } from '@nomik/agent-engine';
import { BUILT_IN_TOOLS, setAgentSpawner } from './tools';
import { defaultHooks } from './hooks';
import { buildTurnHints, refreshWorkspaceSkills } from './skills-context';
import { eagerPolicy } from './eagerPolicy';
import { inMemorySquadClient } from './mcp/inMemorySquad';
import { inMemoryFilesystemClient } from './mcp/inMemoryFilesystem';
import { inMemoryShellClient } from './mcp/inMemoryShell';
import { inMemorySkillsClient } from './mcp/inMemorySkills';

configureEngineHost({
  builtinTools: BUILT_IN_TOOLS,
  makeHooks: defaultHooks,
  skills: { buildTurnHints, refreshWorkspaceSkills },
  registerSpawner: setAgentSpawner,
  // §8 — the platform's tier→eager projection (oracle/specialist + squad tool lists + caps).
  eagerPolicy,
  // §8 — the inner-elicitation key/model the package used to read from process.env directly.
  elicitConfig: {
    apiKey: process.env.NOMIK_ORACLE_ANTHROPIC_KEY || process.env.ANTHROPIC_API_KEY,
    model: process.env.WORKER_ELICIT_MODEL || 'claude-haiku-4-5-20251001',
  },
});

// Same routing semantics as the pre-extraction hardcoded pool checks: squad (P7d),
// filesystem (P7c), shell (P7a — only consumed by non-Claude engines), skills (P7b).
// MCP_IN_PROCESS env override back to stdio is handled inside the pool.
registerInProcessMcp('squad', inMemorySquadClient);
registerInProcessMcp('filesystem', inMemoryFilesystemClient);
registerInProcessMcp('shell', inMemoryShellClient);
registerInProcessMcp('skills', inMemorySkillsClient);
