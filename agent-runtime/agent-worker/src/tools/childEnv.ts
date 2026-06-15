// SECURITY-SWEEP — sanitized environment for child processes the agent's SHELL tools spawn.
//
// The agent's Bash / serve tools run UNTRUSTED model output as `/bin/bash -c <cmd>`. They used to
// pass `env: process.env`, so any command (`env`, `printenv`, `cat /proc/self/environ`) could read
// the worker's long-lived secrets and use them to forge NATS messages, call provider APIs on the
// tenant's dime, or hit runtime-api as the agent's service identity. The worker PROCESS still needs
// those secrets (it connects to NATS, renews its token, etc.) — only the CHILD shell gets a copy
// with them removed.
//
// DENYLIST, not allowlist: the agent legitimately depends on a broad, open-ended set of env vars
// (PATH/HOME/PYTHONPATH/NODE_PATH/AGENT_MODEL/PREVIEW_* plus anything it `export`s itself within a
// session). An allowlist would silently break legitimate commands; a denylist strips the known
// secrets and lets everything else through. The matchers below are intentionally broad (any
// *_API_KEY / *_TOKEN / *_SECRET / *CREDS* / NATS_* etc.) so a newly-introduced secret env var is
// stripped by default rather than leaking until someone remembers to add it.

/** Exact env keys to strip — the long-lived secrets injected into the sandbox container env
 *  (DockerContainerService: NATS creds, the per-workspace provider keys, the agent's service token,
 *  the oracle keys, Sentry's auth token). */
const SECRET_ENV_KEYS: ReadonlySet<string> = new Set([
  // NATS broker credentials — the forge-messages key (approval/control/peer-inbox).
  'NATS_CREDS',
  // The agent's runtime-api service identity (Bearer token). The worker reads the LIVE value from
  // the tmpfs file (agent-token.ts); the env var is only a boot seed, so the worker is unaffected.
  'AGENT_API_TOKEN',
  // Per-workspace LLM provider keys (BYOK / platform). Spend + data-exfil surface.
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  // Oracle (platform-side) provider keys.
  'NOMIK_ORACLE_ANTHROPIC_KEY',
  'NOMIK_ORACLE_DEEPSEEK_KEY',
  // Observability auth token (lets a holder write to the Sentry org).
  'SENTRY_USER_AUTH_TOKEN',
]);

/** Pattern matchers — strip ANY env var whose name looks secret, so a future secret is stripped by
 *  default. Deliberately broad; the few non-secret names that match (none known today) are not
 *  needed by a shell command. */
const SECRET_ENV_PATTERNS: readonly RegExp[] = [
  /_API_KEY$/,
  /_SECRET$/,
  /_TOKEN$/,
  /CREDS/,
  /PASSWORD/,
  /PRIVATE_KEY/,
];

/** True if an env key names a secret that must NOT reach a spawned shell. */
export function isSecretEnvKey(key: string): boolean {
  if (SECRET_ENV_KEYS.has(key)) return true;
  return SECRET_ENV_PATTERNS.some((re) => re.test(key));
}

/** A copy of the worker's environment with the secret keys removed — what the agent's shell tools
 *  pass as `env` when spawning a child. The worker process keeps its own (full) `process.env`;
 *  this only affects the child. Computed per call (cheap) so a secret rotated/added at runtime is
 *  reflected. */
export function sanitizedChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (isSecretEnvKey(key)) continue;
    out[key] = value;
  }
  return out;
}
