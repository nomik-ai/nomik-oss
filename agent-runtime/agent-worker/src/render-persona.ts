#!/usr/bin/env node
// Boot-time persona wiring (called from agent-entrypoint.sh phase 2):
//  1. If WORKSPACES_API_URL + AGENT_API_TOKEN + AGENT_ID are set → fetch this agent's persona
//     from agents-api via workspaces-api (D-PERS-1..3 of AGENT-RUNTIME-REFERENCE.md §17) and
//     write it to persona.json. agents-api is the single source of truth.
//  2. ELSE read whatever persona.json exists on the durable host bind (prior boot's cache).
//  3. Print the rendered agent context (renderAgentContext) to stdout so the entrypoint redirects
//     it into the agent's workspace as AGENTS.md (the canonical engine-agnostic context file).
//
// Identity-collapse Phase 2b: the AGENT_PERSONA env precedence was RETIRED here. The audit
// (AGENT-DEFINITION-DISCUSSION §4 #8, "AGENT_PERSONA env still WINS over API") flagged it as
// a load-bearing crack — the env path bypassed the audit + hot-reload chain. runtime-api's
// CreateSessionUseCase had already stopped injecting it (D-PERS-2 comment there); the only
// remaining wiring was this back-compat read, which is now gone. If the env is set, we log a
// stderr warning and ignore it (so external injectors that still rely on it fail loudly rather
// than silently overriding the live API source).
//
// Soft-fail throughout: any fetch/parse failure falls through to the next source. A worker that
// boots with empty persona still runs (renderAgentContext handles persona=null); operator sees
// the missing-persona blank-identity symptom and fixes the source.
import { writeFileSync, readFileSync } from 'node:fs';
import { renderAgentContext } from './persona';

const MEM = process.env.AGENT_MEMORY || '/workspace/agent/workspace/.memory';
const AGENT_ID = process.env.AGENT_ID || 'agent';
const WORKSPACE_ID = process.env.WORKSPACE_ID;
const WORKSPACES_API_URL = process.env.WORKSPACES_API_URL;
const AGENT_API_TOKEN = process.env.AGENT_API_TOKEN;

async function fetchPersonaFromApi(): Promise<Record<string, unknown> | null> {
  if (!WORKSPACES_API_URL || !AGENT_API_TOKEN || !WORKSPACE_ID || AGENT_ID === 'agent') return null;
  const url = `${WORKSPACES_API_URL}/v1/workspaces/${WORKSPACE_ID}/agents/${AGENT_ID}/persona`;
  try {
    const res = await fetch(url, {
      // Bound the boot-time persona fetch so a hung workspaces-api can't stall
      // container boot; soft-fails to the next persona source on timeout.
      signal: AbortSignal.timeout(Number(process.env.S2S_FETCH_TIMEOUT_MS || 10_000)),
      headers: { Authorization: `Bearer ${AGENT_API_TOKEN}`, 'Content-Type': 'application/json' },
    });
    if (!res.ok) {
      process.stderr.write(`render-persona: fetch ${url} → ${res.status}\n`);
      return null;
    }
    const body = (await res.json()) as { data?: { persona?: Record<string, unknown> } };
    const persona = body?.data?.persona;
    return persona && typeof persona === 'object' && Object.keys(persona).length > 0 ? persona : null;
  } catch (err) {
    process.stderr.write(`render-persona: fetch ${url} threw: ${err instanceof Error ? err.message : String(err)}\n`);
    return null;
  }
}

async function main(): Promise<void> {
  let persona: Record<string, unknown> | null = null;

  // Identity-collapse Phase 2b: warn-and-ignore AGENT_PERSONA env. Retired as a
  // load-bearing path (it used to win over the API and bypass audit/hot-reload).
  if (process.env.AGENT_PERSONA && process.env.AGENT_PERSONA.trim()) {
    process.stderr.write(
      'render-persona: AGENT_PERSONA env is set but IGNORED (retired in Phase 2b — agents-api is the single source of truth via workspaces-api).\n'
    );
  }

  // Source 1: live fetch from agents-api via workspaces-api (D-PERS-1..3).
  persona = await fetchPersonaFromApi();
  if (persona) {
    try { writeFileSync(`${MEM}/persona.json`, JSON.stringify(persona, null, 2)); }
    catch (e) { process.stderr.write(`render-persona: persona.json write failed: ${(e as Error).message}\n`); }
  }

  // Source 2: prior boot's cache on the durable host bind.
  if (!persona) {
    try { persona = JSON.parse(readFileSync(`${MEM}/persona.json`, 'utf8')); } catch { /* none */ }
  }

  // Emit the SAME shared context the autonomous worker runs with (persona + base rules + formatting
  // + workspace) so the interactive face and the worker never drift.
  // ORACLE-UNIFICATION (§5 P0+P3+P4): pass agentKind so an oracle (Oracle persona) CLI face
  // renders with the ORACLE_PLATFORM_PROMPT prepended into its shared base — same single-source-
  // of-truth path the autonomous worker uses (persona.renderSharedBase). The kind comes from
  // AGENT_KIND env (set by runtime-api CreateSessionUseCase).
  const agentKind: 'oracle' | 'specialist' = process.env.AGENT_KIND === 'oracle' ? 'oracle' : 'specialist';
  const ctx = renderAgentContext({ agentId: AGENT_ID, persona, agentKind });
  if (ctx) process.stdout.write(ctx + '\n');
}

main().catch((err) => {
  process.stderr.write(`render-persona: fatal: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
