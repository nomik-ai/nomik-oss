#!/usr/bin/env node
/**
 * verify-threads.mjs — regression harness for Slack-style threading (AGENT-THREADING-DESIGN.md).
 *
 * Exercises the live runtime-api HTTP bridge (default http://localhost:3104) end to end for BOTH a
 * channel (#general) and a DM, asserting the core contract:
 *   • a thread reply is stored on the thread (getThread returns root + reply),
 *   • it does NOT leak into the main transcript,
 *   • the root message gains a threadSummary (the "N replies" footer the UI renders).
 *
 * Usage:  node services/runtime-api/verify-threads.mjs [API_BASE] [AGENT_ID]
 * Exits 0 on all-pass, 1 on any failure.
 */

const BASE = (process.argv[2] || process.env.API_BASE || 'http://localhost:3104') + '/api/sandbox'
const AGENT_ID = process.argv[3] || process.env.AGENT_ID

let pass = 0
let fail = 0
const ok = (cond, msg) => { if (cond) { pass++; console.log(`  ✅ ${msg}`) } else { fail++; console.log(`  ❌ ${msg}`) } }

async function api(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => null)
  if (!res.ok || !json?.success) throw new Error(`${method} ${path} → HTTP ${res.status}: ${json?.error?.message || res.statusText}`)
  return json.data
}

async function scenario(name, channelId) {
  console.log(`\n▶ ${name} (${channelId})`)
  const tag = `verify-thread-${Date.now()}`

  const { message: root } = await api('POST', `/channels/${encodeURIComponent(channelId)}/messages`, { content: `${tag} ROOT` })
  ok(!!root?.id, `posted root (${root.id})`)

  const { message: reply } = await api('POST', `/channels/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(root.id)}/messages`, { content: `${tag} REPLY` })
  ok(reply?.threadRootId === root.id, 'reply carries threadRootId === root.id')

  const thread = await api('GET', `/channels/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(root.id)}`)
  ok(thread.root?.id === root.id, 'getThread returns the root')
  ok(thread.messages.some((m) => m.content === `${tag} REPLY`), 'getThread returns the reply')

  const page = await api('GET', `/channels/${encodeURIComponent(channelId)}/messages?limit=80`)
  const rootInPage = page.messages.find((m) => m.id === root.id)
  ok(rootInPage?.threadSummary?.replyCount >= 1, 'root in main transcript has threadSummary.replyCount ≥ 1')
  ok(!page.messages.some((m) => m.content === `${tag} REPLY`), 'thread reply does NOT leak into the main transcript')
}

async function main() {
  console.log(`verify-threads → ${BASE}`)
  await scenario('CHANNEL', 'global')
  if (AGENT_ID) {
    const OPERATOR_USER_ID = process.env.OPERATOR_USER_ID
    if (!OPERATOR_USER_ID) throw new Error('verify-threads: OPERATOR_USER_ID env is required for the DM scenario')
    const dm = `dm.${[AGENT_ID, OPERATOR_USER_ID].sort().join('.')}`
    await scenario('DM', dm)
  } else {
    console.log('\n(skipping DM scenario — pass an AGENT_ID arg/env to include it)')
  }
  console.log(`\n${fail === 0 ? '✅ ALL PASS' : '❌ FAILURES'} — ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => { console.error('\n💥 harness error:', e.message); process.exit(1) })
