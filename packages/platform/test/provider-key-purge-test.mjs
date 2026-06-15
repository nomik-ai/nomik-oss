#!/usr/bin/env node
// WS-ISO acceptance bullet #4 — `No plaintext provider key on disk/in a
// container`. The legacy fleet-wide host-env injection
// (`process.env.<PROVIDER>_API_KEY` on the runtime-api host, broadcast to every
// container's env) was replaced by per-workspace vault reads in
// CreateSessionUseCase + WorkspaceVaultReader. This test fails CI if anyone
// reintroduces the host-env pattern anywhere in source — the container env
// must be sourced from `workspace.vault_secrets` (PR5), not the runtime host.
//
// Canonical provider-key names (SDK names — what each engine adapter consumes):
//   • ANTHROPIC_API_KEY → claude engine + Claude CLI
//   • OPENAI_API_KEY    → codex engine
//   • GOOGLE_API_KEY    → gemini engine
// Legacy aliases (CLAUDE_API_KEY / CODEX_API_KEY) were dead duplicates and are
// also caught by the regex so they can't sneak back in.
//
// In-container reads (engine adapters: claude.engine.mjs, codex.engine.mjs,
// gemini.engine.mjs) are EXPECTED — those `process.env.*` reads happen inside
// the sandbox where the env is per-workspace (set by CreateSessionUseCase from
// the vault). The leak surface is the runtime-api host injecting its own env;
// agent-runtime/ is exempt for that reason.
//
// Allowed exceptions:
//   • docs (history of the purge stays legitimate)
//   • this test file (greps for the symbols)
//   • agent-runtime/ (in-container SDK adapters, not the host leak surface)
//   • packages/agent-engine/ (the SAME in-container engine adapters after the
//     sandbox/engine convergence moved them out of agent-runtime/ — they run
//     inside the sandbox where the env is per-workspace, set by
//     CreateSessionUseCase from the vault; the exemption follows the code)
//   • runRetrievalEval.ts (maintainer-only embedding-fixture recorder, D-MEM-20 —
//     runs on a dev machine with no workspace context so a vault read is impossible;
//     key-free Ollama is the fallback. Never executed on the runtime host.)
//
// Usage: pnpm --filter @nomik/platform run test:provider-key-purge

import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');

const PATHSPEC = [
  'services/',
  'apps/',
  'packages/',
  ':!docs/',
  ':!*.md',
  ':!packages/platform/test/provider-key-purge-test.mjs',
  ':!packages/agent-engine/',
  ':!services/workspaces-api/src/modules/knowledge/eval/runRetrievalEval.ts'
];

let out = '';
try {
  out = execSync(
    `git grep -nE 'process\\.env\\.(ANTHROPIC|OPENAI|GOOGLE|CLAUDE|CODEX)_API_KEY' -- ${PATHSPEC.map((p) => `'${p}'`).join(' ')}`,
    { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
  );
} catch (e) {
  if (e.status !== 1) throw e; // exit 1 = no matches (success path)
  out = '';
}

if (out.trim()) {
  console.error('❌ Provider-key purge FAILED — host-env injection found:');
  console.error(out);
  console.error('Per-workspace provider keys must come from workspace.vault_secrets via');
  console.error('WorkspaceVaultReader.getProviderKey(workspaceId, "<NAME>_API_KEY")');
  console.error('and flow to the container through options.environment in CreateSessionUseCase.');
  console.error('See services/runtime-api/src/infrastructure/vault/WorkspaceVaultReader.ts.');
  process.exit(1);
}

console.log('✅ Provider-key purge holds: no host-env *_API_KEY injection on the runtime-api host');
