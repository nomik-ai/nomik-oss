#!/usr/bin/env node
// 🚀 Bring every seeded agent online.
//
// Runs AFTER seed.mjs. The seed stops at PG row creation (fast, survives Docker
// being down); this triggers POST /api/agents/:id/start on each agent so the
// runtime container actually exists and the first /workspaces visit shows
// "Active" instead of "Booting…". Reads the account list from accounts.mjs.
//
// Cost: each Nomik start spawns a ~150 MB Docker container — that's why seed.mjs
// skips it. Run this when you want a live fleet.
//
// Filters:
//   --oracle        only role='oracle' agents (default: all)
//   --workspace=ID  only this workspace
//   --account=qa    only this account key/email prefix (else: every account)
//   --force         force-restart even if PG carries a runtime_session_id
//
// Stale-session truth: a runtime-api restart can leave PG with a dead session id
// while the container is gone. We check `docker ps` directly: a session is LIVE
// only when its `sandbox-<id>` container is running; a stale one is stop+recreate.
//
// Prereqs: accounts/agents/workspaces/runtime up + Docker. Run: node scripts/seed/seed-start.mjs

import { spawnSync } from 'node:child_process'
import { ACCOUNTS } from './accounts.mjs'
import { URLS, authenticate, wsHeader, unwrap } from './lib/seedClient.mjs'

const args = process.argv.slice(2)
const ONLY_ORACLE = args.includes('--oracle')
const FORCE = args.includes('--force')
const WS_FILTER = args.find((a) => a.startsWith('--workspace='))?.slice('--workspace='.length)
const ACCOUNT_FILTER = args.find((a) => a.startsWith('--account='))?.slice('--account='.length)

/** Session ids with a running `sandbox-<id>` container — live vs stale PG state. */
function liveSessionIds() {
  const out = spawnSync('docker', ['ps', '--filter', 'name=sandbox-', '--format', '{{.Names}}'], { encoding: 'utf8' }).stdout || ''
  return new Set(out.split('\n').map((l) => l.trim().replace(/^sandbox-/, '')).filter(Boolean))
}
const LIVE_SESSIONS = liveSessionIds()

async function listAgents(client, workspaceId) {
  const r = await client.get(`${URLS.agents}/api/agents`, wsHeader(workspaceId))
  if (r.status !== 200) throw new Error(`listAgents(${workspaceId}) → ${r.status}`)
  return unwrap(r.body)?.agents ?? r.body?.agents ?? []
}

async function main() {
  let started = 0, skipped = 0, failed = 0

  for (const acct of ACCOUNTS) {
    if (ACCOUNT_FILTER && !(acct.key === ACCOUNT_FILTER || acct.email.startsWith(ACCOUNT_FILTER))) continue
    console.log(`\n── ${acct.email} ──`)
    let client, workspaces
    try {
      client = await authenticate(acct.email, acct.password)
      workspaces = (await client.get(`${URLS.ws}/v1/workspaces`)).body?.data?.workspaces ?? []
    } catch (err) { console.error(`  ❌ ${err.message}`); failed++; continue }

    for (const ws of workspaces) {
      if (WS_FILTER && ws.id !== WS_FILTER) continue
      let agents
      try { agents = await listAgents(client, ws.id) }
      catch (err) { console.error(`  ❌ ws "${ws.name}": ${err.message}`); failed++; continue }
      const eligible = ONLY_ORACLE ? agents.filter((a) => a.role === 'oracle') : agents
      if (eligible.length === 0) continue
      console.log(`  ws "${ws.name}" (${ws.id.slice(0, 8)}…): ${eligible.length} agent(s)`)

      for (const a of eligible) {
        const isLive = a.runtimeSessionId && LIVE_SESSIONS.has(a.runtimeSessionId)
        if (isLive && !FORCE) { console.log(`    ↷ ${a.name} (${a.role ?? 'fleet'}) — live container`); skipped++; continue }
        if (a.runtimeSessionId && !isLive) {
          // Stale: clear the dead session so StartAgentUseCase falls through to createSession.
          const reset = await client.post(`${URLS.agents}/api/agents/${a.id}/stop`, {}, wsHeader(ws.id))
          if (reset.status >= 500) { console.error(`    ❌ ${a.name} — stale reset ${reset.status}; skipping`); failed++; continue }
          console.log(`    🔄 ${a.name} — stale session, recreating`)
        }
        const r = await client.post(`${URLS.agents}/api/agents/${a.id}/start`, {}, wsHeader(ws.id))
        if (r.status === 200) { console.log(`    ✅ started ${a.name} (${a.role ?? 'fleet'})`); started++ }
        else { console.error(`    ❌ ${a.name} → ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`); failed++ }
      }
    }
  }

  console.log(`\nstarted=${started} skipped=${skipped} failed=${failed}`)
  if (failed > 0) process.exit(1)
}

main().catch((err) => { console.error('seed-start crashed:', err?.stack || err); process.exit(2) })
