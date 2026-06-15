// Agenda A3 — PG-backed native write path (AGENDA-SURFACE.md §3). Exercises the REAL write SQL
// (createNativeBlock / rescheduleNative / cancelEvent) + the read-model round-trip under the app
// role (FORCE RLS) via runInWorkspace. The outbound gate decisions are covered by test:agenda-gate
// (pure); this proves the write SQL + that a native block flows create → query → move → tombstone.
//
//   tsx test/agenda-write-test.ts   (or: pnpm test:agenda-write)
import pg from 'pg'
import crypto from 'node:crypto'

process.env.DATABASE_URL = process.env.AGENDA_TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth'
const SUPER = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth'
const TAG = 'agwrite_' // title namespace for self-cleanup
const logger = { info() {}, warn() {}, error() {}, debug() {} } as never

let pass = 0, fail = 0
const ok = (c: boolean, m: string, x?: string) => { if (c) { pass++; console.log('  ✓ ' + m) } else { fail++; console.log('  ✗ ' + m + (x ? '  — ' + x : '')) } }

;(async () => {
  const { Database } = await import('@nomik/platform')
  const { AgendaReadModel } = await import('../src/modules/agenda/application/AgendaReadModel')
  const { PostgresAgendaRepository } = await import('../src/modules/agenda/infrastructure/PostgresAgendaRepository')

  const su = new pg.Client({ connectionString: SUPER })
  await su.connect()
  const cleanup = async () => { await su.query(`DELETE FROM workspace.calendar_event WHERE title LIKE $1`, [TAG + '%']) }

  let ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows
  if (ws.length < 2) {
    const owner = (await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash) VALUES ('agenda-write@test.local','Agenda Write','x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`)).rows[0]
    for (let i = ws.length; i < 2; i++) {
      const id = crypto.randomUUID()
      await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [id])
      await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`, [id, `agenda-write-${i}`, owner.id])
    }
    await su.query(`SELECT set_config('app.current_workspace', '', false)`)
    ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows
  }
  const wsA = ws[0].id as string, wsB = ws[1].id as string
  await cleanup()

  const db = new Database(undefined, logger)
  const repo = new PostgresAgendaRepository(db, logger)
  const rm = new AgendaReadModel(repo)
  const FROM = '2026-06-08T00:00:00.000Z', TO = '2026-06-15T00:00:00.000Z'
  const viewer = { principalId: crypto.randomUUID(), userId: null }
  const titleOf = async (wsId: string) => (await (async () => {
    let items: any[] = []
    await db.runInWorkspace({ workspaceId: wsId }, async () => { items = [...(await rm.timeline({ from: FROM, to: TO, kinds: ['event'] as never }, viewer)).items] })
    return items
  })())

  try {
    let id = ''
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const r = await repo.createNativeBlock({ principalId: crypto.randomUUID(), title: TAG + 'Focus', startsAt: '2026-06-10T09:00:00.000Z', endsAt: '2026-06-10T10:00:00.000Z', startsOn: null, allDay: false, busy: true })
      id = r.id
    })
    ok(!!id, 'createNativeBlock inserts a native block (RLS-bound) and returns its id')

    let items = await titleOf(wsA)
    const created = items.find((i) => i.source.refId === id)
    ok(!!created && created.title === TAG + 'Focus' && created.kind === 'event' && created.masked === false && created.startsAt === '2026-06-10T09:00:00.000Z',
      'the native block appears in the read-model (full, unmasked) at its start time')

    // wsB cannot see wsA's native block (RLS)
    ok(!(await titleOf(wsB)).some((i) => i.source.refId === id), 'RLS: the native block is invisible in another workspace')

    // reschedule
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      ok(await repo.rescheduleNative(id, '2026-06-11T14:00:00.000Z', '2026-06-11T15:00:00.000Z') === true, 'rescheduleNative moves the event (found + updated)')
      ok(await repo.rescheduleNative(crypto.randomUUID(), '2026-06-11T14:00:00.000Z', null) === false, 'rescheduleNative on a missing id → false (not found)')
    })
    items = await titleOf(wsA)
    ok(items.find((i) => i.source.refId === id)?.startsAt === '2026-06-11T14:00:00.000Z', 'the read-model reflects the new start time after reschedule')

    // cancel (soft tombstone) → drops from the read-model
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      ok(await repo.cancelEvent(id) === true, 'cancelEvent soft-tombstones the native block (found)')
    })
    ok(!(await titleOf(wsA)).some((i) => i.source.refId === id), 'the cancelled (tombstoned) event is dropped from the read-model')
  } finally {
    await cleanup()
    await su.end()
  }

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
})().catch((e) => { console.error('agenda-write harness error:', e); process.exit(1) })
