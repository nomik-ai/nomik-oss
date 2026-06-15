// 🌱 Content pack: goals demo fixture.
//
// Seeds a rich set of goals via the live goals API so the Goals surface + HUB
// aren't empty. Creates one goal per lane:
//   • PROPOSED — the "needs your OK" activation lane
//   • ACTIVE   — a live metric (approvals ≥ 2), budget + deadline, 2 attributed
//                approvals, and a sub-goal
//   • CLOSED   — a recorded 2-D verdict (the "recently shipped" lane)
//
// HTTP-only (no runtime/sandbox dependency). Idempotent: every seeded goal is
// tagged charter.seed = 'goals-demo'; re-running is a no-op.

import { unwrap, wsHeader, URLS } from '../seedClient.mjs'

const SEED_TAG = 'goals-demo'
const isoDate = (offsetDays) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10)
const isoTs = (offsetDays) => new Date(Date.now() + offsetDays * 86_400_000).toISOString()

export async function seedGoals({ client, wsId, ws, log = console.log }) {
  const h = wsHeader(wsId)

  // Resolve an agent for approval attribution (the auto-spawned Nomik); optional.
  const agentsResp = unwrap((await client.get(`${URLS.agents}/v1/agents`, h)).body)
  const agentId = (agentsResp?.agents ?? agentsResp)?.[0]?.id ?? null
  log(`  agent=${agentId ?? '(none — approvals skipped)'}`)

  const goalsBase = `${ws}/v1/workspaces/${wsId}/goals`
  const reqJson = async (p) => {
    const r = await p
    if (r.status < 200 || r.status >= 300 || r.body?.success === false) {
      throw new Error(`${r.status} ${JSON.stringify(r.body?.detail ?? r.body?.error?.message ?? r.body).slice(0, 200)}`)
    }
    return unwrap(r.body)
  }
  const createGoal = (input) => reqJson(client.post(goalsBase, input, h)).then((d) => d.goal)
  const patchGoal = (id, patch) => reqJson(client.patch(`${goalsBase}/${id}`, patch, h)).then((d) => d.goal)
  const closeGoal = (id, body) => reqJson(client.post(`${goalsBase}/${id}/close`, body, h)).then((d) => d.goal)
  const seedApproval = (goalId, summary, riskCategory, gateLevel) =>
    agentId
      ? reqJson(client.post(`${ws}/v1/workspaces/${wsId}/approvals/seed`, { summary, requesterId: agentId, riskCategory, gateLevel, goalId }, h))
      : Promise.resolve(null)

  // Per-goal idempotency — keyed by title + charter.seed.
  const existing = unwrap((await client.get(goalsBase, h)).body)
  const seededTitles = new Set((existing.goals ?? []).filter((g) => g?.charter?.seed === SEED_TAG).map((g) => g.title))
  let created = 0
  const ensure = async (label, input, enrich) => {
    if (seededTitles.has(input.title)) { log(`  ${label.padEnd(9)} → exists, skipped`); return null }
    const goal = await createGoal(input)
    if (enrich) await enrich(goal)
    created++
    log(`  ${label.padEnd(9)} → ${goal.id}`)
    return goal
  }

  await ensure('proposed', {
    title: 'Launch the customer referral program',
    detail: 'Stand up a referral flow so existing customers can invite peers for a credit.',
    charter: { seed: SEED_TAG, objective: 'A live referral flow with tracked invites and a credit applied on signup.' },
  })

  await ensure('active', {
    title: 'Cut the support backlog in half',
    detail: 'Burn down the open ticket queue and keep it under control.',
    charter: { seed: SEED_TAG, objective: 'Open tickets at or below half of today’s queue, with no SLA breaches.', budgetUsd: 50, deadline: isoDate(14) },
    metric: { key: 'approvals_cleared', label: 'Approvals cleared', target: 2, comparator: '>=', source: 'approvals', unit: 'count', baseline: 0 },
    boundary: { budgetUsdCents: 5000, softPct: 80, deadline: isoTs(14), autonomy: null },
  }, async (active) => {
    await patchGoal(active.id, { status: 'active' })
    await seedApproval(active.id, 'Refund a duplicate charge for ticket #4821', 'money', 'approval')
    await seedApproval(active.id, 'Grant a goodwill credit on ticket #4904', 'money', 'approval')
    await createGoal({
      title: 'Triage and auto-close stale tickets',
      detail: 'Sub-goal: clear tickets with no customer reply in 30+ days.',
      parentGoalId: active.id,
      charter: { seed: SEED_TAG, objective: 'Stale tickets (30d+ no reply) closed with a courtesy note.' },
    })
  })

  await ensure('closed', {
    title: 'Ship the billing portal',
    detail: 'Self-serve invoices, payment methods, and plan changes.',
    charter: { seed: SEED_TAG, objective: 'Customers manage invoices + payment methods without contacting support.' },
  }, async (shipped) => {
    await patchGoal(shipped.id, { status: 'active' })
    await seedApproval(shipped.id, 'Enable live Stripe keys for the billing portal', 'money', 'approval')
    await closeGoal(shipped.id, { outcome: 'done', note: 'Portal shipped; self-serve invoices + payment methods live.' })
  })

  log(`  goals: ${created} created`)
  return { created }
}
