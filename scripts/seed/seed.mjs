#!/usr/bin/env node
// 🌱 THE seed — provisions both accounts end-to-end from the manifest.
//
// Replaces the old seed-qa.mjs + seed-browser-qa.mjs + the billing/plan SQL that
// used to live in full-reset.sh's bash heredocs. Reads scripts/seed/accounts.mjs
// (the single source of truth) and, per account, ensures:
//   user → personal context default → workspaces → teams (+ teammate invite) →
//   per-workspace context override → org (create/promote/attach) → BILLING
//   (tier + org plan floor) → demo CONTENT packs.
// Then it designates the real-connector workspace (admin@'s Demo Project) by
// writing PROVIDER_CLOUD_REAL_WORKSPACES into the workspaces-api .env (local only;
// requires a workspaces-api restart to apply).
//
// Failure-loud (reports every non-2xx, exits 1 on any failure) AND idempotent
// (existing rows classify as "exists", every lift is an upsert) — safe to re-run.
//
// Prereqs: accounts/agents/workspaces APIs up (:3101/:3102/:3103) + psql for the
// billing lifts. Env: AUTH_URL/AGENT_URL/WORKSPACE_URL, PG* (see lib/billing.mjs),
// SEED_SKIP_ENV_WIRE=1 to skip the .env real-connector write (deploy/staging).

import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ACCOUNTS, TEAMMATE_EMAIL, realWorkspaceTarget } from './accounts.mjs'
import { URLS, ensureAccount, classify, unwrap, wsHeader } from './lib/seedClient.mjs'
import { liftAccountTier, liftOrgPlan, resolveWorkspaceId } from './lib/billing.mjs'
import { wireRealWorkspace } from './lib/realConnectors.mjs'
import { CONTENT_PACKS } from './lib/content/index.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const D45_DEFAULT = { detail_level: 'medium', altitude: 'auto', modality: 'summary', autonomy_dial: 'tuned', nudges_opt_in: false }

function reporter() {
  let failures = 0
  return {
    report(name, r) {
      const c = classify(r)
      if (c.ok) { console.log(`  ${c.kind === 'exists' ? '↷ exists' : '✅ created'}: ${name}`); return true }
      console.error(`  ❌ ${name} — ${c.detail}`); failures++; return false
    },
    get failures() { return failures },
  }
}

async function listWorkspaces(client) {
  return (await client.get(`${URLS.ws}/v1/workspaces`)).body?.data?.workspaces || []
}

async function seedWorkspaces(account, client, rep) {
  console.log('\nworkspaces:')
  const have = new Set((await listWorkspaces(client)).map((w) => w.name))
  for (const w of account.workspaces) {
    if (have.has(w.name)) { console.log(`  ↷ exists: "${w.name}"`); continue }
    const r = await client.post(`${URLS.ws}/v1/workspaces`, { name: w.name, type: w.type, visibility: w.visibility })
    if (!rep.report(`workspace "${w.name}"`, r) && r.status === 402) {
      // Defensive: only reachable if tier ceilings are retightened (today every
      // tier allows 100k workspaces). Lift this account's tier, then retry once.
      console.error('     ↳ 402 plan-limit — lifting tier + retrying')
      liftAccountTier(account.email, account.tier)
      rep.report(`workspace "${w.name}" (retry)`, await client.post(`${URLS.ws}/v1/workspaces`, { name: w.name, type: w.type, visibility: w.visibility }))
    }
  }
}

async function seedTeams(account, client, rep) {
  console.log('\nteams:')
  const existing = new Map(((await client.get(`${URLS.ws}/v1/teams`)).body?.data?.teams || []).map((t) => [t.name, t.id]))
  for (const t of account.teams) {
    let teamId = existing.get(t.name)
    if (teamId) console.log(`  ↷ exists: team "${t.name}"`)
    else {
      const r = await client.post(`${URLS.ws}/v1/teams`, { name: t.name })
      if (!rep.report(`team "${t.name}"`, r)) continue
      teamId = r.body?.data?.team?.id
    }
    if (teamId) rep.report(`  ↳ invited ${TEAMMATE_EMAIL}`, await client.post(`${URLS.ws}/v1/teams/${teamId}/members`, { email: TEAMMATE_EMAIL, role: 'member' }))
  }
}

async function seedOrg(account, client, rep) {
  if (!account.org) return
  console.log('\norganization:')
  const orgs = (await client.get(`${URLS.auth}/v1/organizations`)).body?.data?.organizations || []
  let orgId = orgs.find((o) => o.name === account.org.name)?.id
  if (orgId) console.log(`  ↷ exists: org "${account.org.name}"`)
  else {
    const created = await client.post(`${URLS.auth}/v1/organizations`, { name: account.org.name })
    if (!rep.report(`org "${account.org.name}"`, created)) return
    orgId = created.body?.data?.organization?.id
    rep.report(`  ↳ promoted "${account.org.name}"`, await client.post(`${URLS.auth}/v1/organizations/${orgId}/promote`, {}))
  }
  if (!orgId) return
  for (const w of await listWorkspaces(client)) {
    if (w.kind === 'personal' || w.orgId === orgId) continue
    rep.report(`  ↳ grouped "${w.name}"`, await client.post(`${URLS.auth}/v1/organizations/${orgId}/workspaces`, { workspaceId: w.id }))
  }
}

async function seedContent(account, client, rep) {
  if (!account.content.length) return
  const target = account.workspaces.find((w) => w.real) ?? account.workspaces[0]
  const wsId = resolveWorkspaceId(account.email, target.name)
  if (!wsId) { console.error(`  ❌ content: workspace "${target.name}" not found`); return }
  console.log(`\ncontent → "${target.name}" (${wsId}):`)
  for (const key of account.content) {
    const pack = CONTENT_PACKS[key]
    if (!pack) { console.error(`  ❌ unknown content pack "${key}"`); continue }
    try { await pack({ client, wsId, ws: URLS.ws, log: console.log }) }
    catch (e) { console.error(`  ⚠ content "${key}" — ${e.message} (floor still usable)`) }
  }
}

async function seedAccount(account) {
  console.log(`\n══════ ${account.email} (${account.key}) ══════`)
  const rep = reporter()
  const { client, created } = await ensureAccount(account)
  console.log(created ? `🌱 created ${account.email}` : `↷ ${account.email} exists, logged in`)

  // D45 personal default BEFORE workspaces (owner-members auto-seed from it).
  rep.report('personal context_default (D45)', await client.put(`${URLS.auth}/v1/me/context-default`, { context_default: D45_DEFAULT }))

  await seedWorkspaces(account, client, rep)
  await seedTeams(account, client, rep)

  // Per-workspace context override on Enterprise Space (D45, best-effort).
  const ent = (await listWorkspaces(client)).find((w) => w.name === 'Enterprise Space')
  if (ent) rep.report('context_prefs override on "Enterprise Space"', await client.put(`${URLS.ws}/v1/workspaces/${ent.id}/members/me/context-prefs`, { context_prefs: { detail_level: 'low', altitude: 'task', modality: 'skim', autonomy_dial: 'high', nudges_opt_in: true } }))

  await seedOrg(account, client, rep)

  // BILLING — after workspaces + org exist. Tier is entitlements; org plan is the floor.
  liftAccountTier(account.email, account.tier)
  if (account.org) liftOrgPlan(account.email, account.org.name, account.org.plan)
  console.log(`\n💳 billing: ${account.email} → ${account.tier}${account.org ? ` · org "${account.org.name}" → ${account.org.plan}` : ''}`)

  await seedContent(account, client, rep)
  return rep.failures
}

function wireRealConnectors() {
  if (process.env.SEED_SKIP_ENV_WIRE === '1') { console.log('\n🔌 real-connector wiring skipped (SEED_SKIP_ENV_WIRE=1)'); return }
  const target = realWorkspaceTarget()
  if (!target) return
  const uuid = resolveWorkspaceId(target.email, target.workspaceName)
  if (!uuid) { console.error(`\n🔌 real-connector: "${target.workspaceName}" not found for ${target.email}`); return }
  const envPath = resolve(ROOT, 'services/workspaces-api/.env')
  const changed = wireRealWorkspace(envPath, uuid)
  console.log(`\n🔌 real connectors → ${target.email}'s "${target.workspaceName}" (${uuid})`)
  console.log(changed
    ? `   PROVIDER_CLOUD_REAL_WORKSPACES written to services/workspaces-api/.env — RESTART workspaces-api to apply.`
    : `   PROVIDER_CLOUD_REAL_WORKSPACES already set — no change.`)
}

async function main() {
  let failures = 0
  for (const account of ACCOUNTS) failures += await seedAccount(account)
  wireRealConnectors()

  console.log(`\n${failures === 0 ? '✅' : '⚠️ '} seed ${failures === 0 ? 'complete' : `done with ${failures} failure(s)`} across ${ACCOUNTS.length} accounts.`)
  for (const a of ACCOUNTS) console.log(`   ${a.email} / ${a.password}  —  ${a.connectors} connectors, ${a.tier}${a.org ? `, org "${a.org.name}" (${a.org.plan})` : ''}`)
  console.log(`   App: ${process.env.APP_URL || 'http://localhost:3105'}`)
  if (failures > 0) process.exit(1)
}

main().catch((e) => { console.error('❌ seed failed:', e); process.exit(1) })
