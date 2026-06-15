// 🌱 Real-connector wiring — point PROVIDER_CLOUD_REAL_WORKSPACES at one workspace.
//
// MOCK_PROVIDER_CLOUD installs a process-global wire interceptor (every connector
// call simulated, fail-closed). PROVIDER_CLOUD_REAL_WORKSPACES carves ONE
// workspace out of that mock so it hits REAL providers (real OAuth + egress)
// while every other workspace stays mocked — provider-cloud/egressContext.ts.
//
// The seed designates admin@'s "Demo Project" (manifest connectors:'real') and
// writes its freshly-minted UUID into the workspaces-api .env here. Workspace
// UUIDs are random per reset, so this MUST be re-wired on every seed.
//
// LOCAL-ONLY: the .env file is the dev source of truth for env vars; staging
// manages env out-of-band (Coolify), so deploy/seed-demo.sh sets SEED_SKIP_ENV_WIRE.
// A workspaces-api RESTART is required to apply (env is read at boot, not watched).

import { readFileSync, writeFileSync, existsSync } from 'node:fs'

const KEY = 'PROVIDER_CLOUD_REAL_WORKSPACES'

/** Idempotently set `KEY=<uuid>` in `envPath` (replacing a commented or live line,
 *  else appending). Returns true if the file changed. */
export function wireRealWorkspace(envPath, uuid) {
  if (!uuid || !existsSync(envPath)) return false
  const src = readFileSync(envPath, 'utf8')
  const line = `${KEY}=${uuid}`
  const re = new RegExp(`^#?\\s*${KEY}=.*$`, 'm')
  const next = re.test(src)
    ? src.replace(re, line)
    : `${src.replace(/\n*$/, '')}\n${line}\n`
  if (next === src) return false
  writeFileSync(envPath, next)
  return true
}
