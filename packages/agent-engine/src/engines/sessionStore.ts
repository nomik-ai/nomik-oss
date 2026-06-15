// Durable per-thread session store with STALENESS GUARDS. Both claude.engine and codex.engine
// persist their conversation history here so a recreated container resumes mid-thread. The naive
// "always resume whatever's on disk" approach (the original) has a sharp edge: if the agent's
// TOOL SURFACE changed between the saved turn and now (a renamed/added/removed tool, a new image),
// the resumed history contains the model's reasoning about a DIFFERENT tool set — including, in the
// worst case, the model's own past conclusions like "those tools aren't available" — which the
// model then parrots even though the tools are present now. Real incident: a debugging session
// renamed MCP tools across rebuilds (mcp__oracle__ → mcp__squad__ → bare), and the resumed history
// made a fresh container's agent insist its collaboration tools were missing.
//
// Guards (resume is DISCARDED — fresh start — if any fail):
//   • format version mismatch  (the on-disk shape changed)
//   • engine mismatch          (claude history must not feed a codex session, or vice-versa)
//   • toolset fingerprint changed  (the available tools differ → past reasoning is stale)
//   • too old                  (default 24h — beyond that, resume value is low + risk is high)
// Plus a trailing-orphan trim: a saved turn that ended on an assistant tool_use WITHOUT its
// tool_result (e.g. the turn 400'd mid-flight) is invalid to resume — Anthropic/OpenAI reject an
// orphaned tool call. We trim back to the last clean user/assistant-text boundary.

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { boundAnthropicHistory } from '../resilience/historyBudget';

const FORMAT_VERSION = 2;
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24h
// Backstop budget for the rare claude path that resumes from the session store rather than the
// host transcript (loadHist). The host transcript is the primary, model-correctly bounded source;
// this conservative default just prevents a stale oversized .claude.session.json from re-bricking.
const CLAUDE_SESSION_BUDGET_TOKENS = Number(process.env.WORKER_HISTORY_BUDGET_TOKENS || 700_000);

export interface SessionKey {
  readonly memDir: string;
  readonly threadId: string;
  /** 'claude' | 'codex' — keeps the two engines' histories from cross-feeding (different shapes). */
  readonly engine: string;
}

interface Envelope<T> {
  v: number;
  engine: string;
  toolsetHash: string;
  savedAt: number;
  messages: T[];
}

/** Stable fingerprint of the available tool surface — order-independent. A change here means the
 *  agent's capabilities changed, so prior reasoning about "what tools exist" is no longer valid. */
export function toolsetHash(toolNames: readonly string[]): string {
  const sorted = [...toolNames].sort();
  return createHash('sha256').update(sorted.join('\0')).digest('hex').slice(0, 16);
}

function filePath(key: SessionKey): string {
  const safe = key.threadId.replace(/[^A-Za-z0-9_.-]/g, '_');
  // engine in the filename so claude + codex never collide on the same thread.
  return join(key.memDir, 'sessions', `${safe}.${key.engine}.session.json`);
}

export async function saveSession<T>(key: SessionKey, toolNames: readonly string[], messages: T[]): Promise<void> {
  const envelope: Envelope<T> = {
    v: FORMAT_VERSION,
    engine: key.engine,
    toolsetHash: toolsetHash(toolNames),
    savedAt: Date.now(),
    messages,
  };
  const path = filePath(key);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(envelope));
}

export interface LoadOpts {
  /** Override the staleness window. Default 24h. */
  readonly maxAgeMs?: number;
  /** Trim a trailing orphaned tool-call turn (engine-specific predicate). Returns the messages to
   *  keep. If omitted, no trimming. */
  readonly trimTrailingOrphan?: <T>(messages: T[]) => T[];
  /** For tests / observability — called with the reason a resume was discarded. */
  readonly onDiscard?: (reason: string) => void;
}

/** Load a persisted session, applying the staleness guards. Returns undefined (→ fresh session)
 *  when the history is absent, malformed, stale, or for a different engine/tool-surface. */
export async function loadSession<T>(key: SessionKey, toolNames: readonly string[], opts: LoadOpts = {}): Promise<T[] | undefined> {
  let raw: string;
  try {
    raw = await readFile(filePath(key), 'utf8');
  } catch {
    return undefined; // no prior session
  }

  let env: Envelope<T>;
  try {
    env = JSON.parse(raw) as Envelope<T>;
  } catch {
    opts.onDiscard?.('corrupt JSON');
    return undefined;
  }

  if (env.v !== FORMAT_VERSION) { opts.onDiscard?.(`format v${env.v} != v${FORMAT_VERSION}`); return undefined; }
  if (env.engine !== key.engine) { opts.onDiscard?.(`engine '${env.engine}' != '${key.engine}'`); return undefined; }
  if (env.toolsetHash !== toolsetHash(toolNames)) { opts.onDiscard?.('tool surface changed since save'); return undefined; }
  const age = Date.now() - (env.savedAt ?? 0);
  if (age > (opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS)) { opts.onDiscard?.(`stale (${Math.round(age / 3_600_000)}h old)`); return undefined; }
  if (!Array.isArray(env.messages) || env.messages.length === 0) return undefined;

  // CLAUDE: strip prior-turn thinking + token-cap so a stale oversized session never re-bricks the
  // thread on resume (no-op for codex/other engines + when already under budget).
  const msgs = key.engine === 'claude'
    ? boundAnthropicHistory(env.messages, CLAUDE_SESSION_BUDGET_TOKENS)
    : env.messages;
  return opts.trimTrailingOrphan ? opts.trimTrailingOrphan(msgs) : msgs;
}

export { FORMAT_VERSION, DEFAULT_MAX_AGE_MS };
