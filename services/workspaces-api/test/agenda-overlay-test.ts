// Agenda A3 — PG-backed intent-preview overlay (AGENDA-SURFACE.md §2.1/§3). A held agent proposal
// stored on calendar_event.local_overlay surfaces in the read-model as `item.proposed` — but ONLY
// while its approvalId is still a PENDING action_approval. Resolved/denied/expired ⇒ auto-hidden,
// with NO clear-hook (the read-model gates display on the approval's live status). Under the app role
// (FORCE RLS) via runInWorkspace.
//   tsx test/agenda-overlay-test.ts   (or: pnpm test:agenda-overlay)
import pg from 'pg'
import crypto from 'node:crypto'

process.env.DATABASE_URL = process.env.AGENDA_TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth'
const SUPER = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth'
const TAG = 'agovl_'
const logger = { info() {}, warn() {}, error() {}, debug() {} } as never

let pass = 0, fail = 0
const ok = (c: boolean, m: string, x?: string) => { if (c) { pass++; console.log('  ✓ ' + m) } else { fail++; console.log('  ✗ ' + m + (x ? '  — ' + x : '')) } }

;(async () => {
  const { Database } = await import('@nomik/platform')
  const { AgendaReadModel } = await import('../src/modules/agenda/application/AgendaReadModel')
  const { PostgresAgendaRepository } = await import('../src/modules/agenda/infrastructure/PostgresAgendaRepository')

  const su = new pg.Client({ connectionString: SUPER })
  await su.connect()

  let ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 1`)).rows[0]
  if (!ws) {
    const u = (await su.query(`INSERT INTO auth.users (email, display_name, password_hash) VALUES ('agenda-ovl@test.local','Agenda Ovl','x') ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`)).rows[0]
    const id = crypto.randomUUID()
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [id])
    await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'agenda-ovl', $2)`, [id, u.id])
    ws = { id }
  }
  const wsA = ws.id as string
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsA])

  const cleanup = async () => {
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsA])
    await su.query(`DELETE FROM workspace.calendar_event WHERE title LIKE $1`, [TAG + '%'])
    await su.query(`DELETE FROM workspace.action_approval WHERE requester_id = $1`, [TAG + 'agent'])
  }
  await cleanup()

  // a PENDING approval (the gate the proposal hangs on)
  const ap = (await su.query(
    `INSERT INTO workspace.action_approval (id, workspace_id, requester_id, action, risk_category, gate_level, expires_at, status)
     VALUES (gen_random_uuid(), $1, $2, '{}'::jsonb, 'outbound', 'approval', now() + interval '1 hour', 'pending')
     RETURNING id`, [wsA, TAG + 'agent'])).rows[0]
  const approvalId = ap.id as string

  // an in-window event carrying a reschedule overlay pinned to that approval (public → entitled viewer)
  const FROM = '2026-07-01T00:00:00.000Z', TO = '2026-07-08T00:00:00.000Z'
  const overlay = JSON.stringify({ kind: 'reschedule', startsAt: '2026-07-03T15:00:00.000Z', approvalId })
  const ev = (await su.query(
    `INSERT INTO workspace.calendar_event
       (workspace_id, provider, title, starts_at, ends_at, all_day, busy, status, sync_state, local_overlay)
     VALUES ($1, 'native', $2, '2026-07-02T09:00:00.000Z', '2026-07-02T10:00:00.000Z', false, true, 'confirmed', 'pushing', $3::jsonb)
     RETURNING id`, [wsA, TAG + 'Standup', overlay])).rows[0]
  const eventId = ev.id as string

  // a MASKED event (audience scoped to an owner the viewer is NOT) carrying the SAME pending overlay —
  // the proposal must NOT leak to a non-owner even while the approval is pending (security gate).
  const owner = crypto.randomUUID()
  const maskedAud = JSON.stringify({ mode: 'scoped', visibleTo: [owner] })
  const maskedEv = (await su.query(
    `INSERT INTO workspace.calendar_event
       (workspace_id, provider, title, starts_at, ends_at, all_day, busy, status, sync_state, audience, source_principal_id, local_overlay)
     VALUES ($1, 'native', $2, '2026-07-02T14:00:00.000Z', '2026-07-02T15:00:00.000Z', false, true, 'confirmed', 'pushing', $3::jsonb, $4::uuid, $5::jsonb)
     RETURNING id`, [wsA, TAG + 'Private', maskedAud, owner, overlay])).rows[0]
  const maskedId = maskedEv.id as string
  await su.query(`SELECT set_config('app.current_workspace', '', false)`)

  const db = new Database(undefined, logger)
  const rm = new AgendaReadModel(new PostgresAgendaRepository(db, logger))
  const viewer = { principalId: crypto.randomUUID(), userId: null } // NOT the owner → masked event is masked; public event entitled
  const itemFor = async (id: string) => {
    let found: { masked?: boolean; proposed?: { kind: string; startsAt?: string | null; approvalId: string } | null } | undefined
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const page = await rm.timeline({ from: FROM, to: TO, kinds: ['event'] as never }, viewer)
      found = page.items.find((i) => i.source.refId === id) as never
    })
    return found
  }

  try {
    const a = await itemFor(eventId)
    ok(!!a, 'the event surfaces in the read-model window')
    ok(a?.proposed?.kind === 'reschedule' && a?.proposed?.startsAt === '2026-07-03T15:00:00.000Z' && a?.proposed?.approvalId === approvalId,
      'a held proposal surfaces as item.proposed WHILE its approval is pending', JSON.stringify(a?.proposed))

    // SECURITY — a masked event's pending proposal does NOT leak to a non-owner (entitlement-gated)
    const m = await itemFor(maskedId)
    ok(m?.masked === true, 'the personal event is masked for the non-owner viewer')
    ok(m?.proposed == null, 'a masked event NEVER leaks its pending proposal (even with the approval pending)', JSON.stringify(m?.proposed))

    // resolve the approval → the overlay AUTO-HIDES (no clear-hook; read-model gates on pending status)
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsA])
    await su.query(`UPDATE workspace.action_approval SET status = 'denied' WHERE id = $1`, [approvalId])
    await su.query(`SELECT set_config('app.current_workspace', '', false)`)
    const b = await itemFor(eventId)
    ok(!!b, 'the event still surfaces after the proposal is resolved')
    ok(b?.proposed == null, 'a RESOLVED (denied) proposal is auto-hidden — proposed is null, no clear-hook needed', JSON.stringify(b?.proposed))
  } finally {
    await cleanup()
    await su.end()
    await (db as { close?: () => Promise<void> }).close?.()
  }

  console.log(`\n${fail === 0 ? '✓ PASS' : '✗ FAIL'} — ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
})().catch((e) => { console.error('overlay test FAILED:', e?.message || e); process.exit(1) })
