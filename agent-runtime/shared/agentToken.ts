// G-SM-11 — current agent API token accessor. Shared by both in-container bundles
// (agent-worker + mcp-agent-server), which build as separate .cjs outputs that each
// inline this source. The token is renewed in place by the agent-worker (it re-mints
// over NATS and atomically rewrites the token file — renewal moved out of the retired
// persistent-daemon in SANDBOX-MEMORY-DIET Phase 1, 2026-05-30), so EVERY outbound
// `Authorization: Bearer …` must read the CURRENT value, not a process-load constant.
// Reads the shared tmpfs file (atomic rename by the writer) with a short cache; falls
// back to the boot-seed env var when the file isn't present (tests / pre-refresher boot).
// See docs/specs/SESSION-MANAGEMENT.md §11.
import { readFileSync } from 'fs';

const TOKEN_FILE = process.env.AGENT_API_TOKEN_FILE || '/run/agent/api-token';
const CACHE_MS = 5_000;

let cache: { token: string; at: number } | null = null;

export function getAgentToken(): string {
  const now = Date.now();
  if (cache && now - cache.at < CACHE_MS) return cache.token;
  try {
    const token = readFileSync(TOKEN_FILE, 'utf8').trim();
    if (token) {
      cache = { token, at: now };
      return token;
    }
  } catch {
    /* file absent — fall back to the boot env seed */
  }
  const env = process.env.AGENT_API_TOKEN || '';
  cache = { token: env, at: now };
  return env;
}
