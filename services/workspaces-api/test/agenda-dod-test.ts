// Agenda A0/A1 — PG-backed DoD gate (AGENDA-SURFACE.md §12). The pure gates use a fake repo;
// THIS executes the REAL read-model UNION SQL + the masking projection + cross-workspace RLS
// against Postgres, under the app role (FORCE RLS) via db.runInWorkspace. Mirrors the
// records-links harness. CI runs it with SUPERUSER_DATABASE_URL after the migrate step.
//
//   tsx test/agenda-dod-test.ts   (or: pnpm test:agenda-dod)
import pg from 'pg'
import crypto from 'node:crypto'

process.env.DATABASE_URL = process.env.AGENDA_TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth'
const SUPER = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth'
const TAG = 'agdod_' // provider_event_id namespace for self-cleanup
const logger = { info() {}, warn() {}, error() {}, debug() {} } as never

let pass = 0, fail = 0
const ok = (c: boolean, m: string, x?: string) => { if (c) { pass++; console.log('  ✓ ' + m) } else { fail++; console.log('  ✗ ' + m + (x ? '  — ' + x : '')) } }

;(async () => {
  const { Database } = await import('@nomik/platform')
  const { AgendaReadModel } = await import('../src/modules/agenda/application/AgendaReadModel')
  const { PostgresAgendaRepository } = await import('../src/modules/agenda/infrastructure/PostgresAgendaRepository')

  const su = new pg.Client({ connectionString: SUPER })
  await su.connect()
  const cleanup = async () => { await su.query(`DELETE FROM workspace.calendar_event WHERE provider_event_id LIKE $1`, [TAG + '%']) }

  // Two workspaces — reuse existing or self-seed (mirrors records-links / goal-spine).
  let ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows
  if (ws.length < 2) {
    const owner = (await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash) VALUES ('agenda-dod@test.local','Agenda DoD','x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`)).rows[0]
    for (let i = ws.length; i < 2; i++) {
      const id = crypto.randomUUID()
      await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [id])
      await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`, [id, `agenda-dod-${i}`, owner.id])
    }
    await su.query(`SELECT set_config('app.current_workspace', '', false)`)
    ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows
  }
  const wsA = ws[0].id as string, wsB = ws[1].id as string
  const ownerP = crypto.randomUUID() // the personal-calendar owner principal

  await cleanup()
  // Seed via super (FORCE RLS bypassed by superuser) — binding_id NULL native rows, audience set manually.
  const seed = async (wsId: string, eid: string, startsAt: string, endsAt: string | null, audience: unknown, sourceP: string | null, title: string): Promise<string> => {
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsId])
    const r = await su.query(
      `INSERT INTO workspace.calendar_event
         (workspace_id, provider, provider_calendar_id, provider_event_id, title, starts_at, ends_at, all_day, busy, status, audience, source_principal_id, sync_state)
       VALUES ($1,'native','primary',$2,$3,$4::timestamptz,$5::timestamptz,false,true,'confirmed',$6::jsonb,$7,'synced') RETURNING id`,
      [wsId, eid, title, startsAt, endsAt, audience ? JSON.stringify(audience) : null, sourceP])
    return r.rows[0].id as string
  }
  const FROM = '2026-06-08T00:00:00.000Z', TO = '2026-06-15T00:00:00.000Z'
  const pubId = await seed(wsA, TAG + 'pub', '2026-06-10T09:00:00.000Z', '2026-06-10T09:30:00.000Z', null, null, 'Team standup')
  const persoId = await seed(wsA, TAG + 'perso', '2026-06-10T11:00:00.000Z', '2026-06-10T12:00:00.000Z', { mode: 'scoped', visibleTo: [ownerP] }, ownerP, 'Dentist')
  await seed(wsB, TAG + 'other', '2026-06-10T10:00:00.000Z', null, null, null, 'WsB event')
  await su.query(`SELECT set_config('app.current_workspace', '', false)`)

  const db = new Database(undefined, logger)
  const repo = new PostgresAgendaRepository(db, logger)
  const rm = new AgendaReadModel(repo)
  const win = (kinds?: string[]) => ({ from: FROM, to: TO, kinds: kinds as never })

  try {
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const page = await rm.timeline(win(['event']), { principalId: ownerP, userId: null })
      // Present-by-refId (NOT exact count) — a real workspace may hold synced provider events too.
      ok(!!page.items.find((i) => i.source.refId === pubId) && !!page.items.find((i) => i.source.refId === persoId),
        'wsA owner: both seeded events present in the real read-model UNION', JSON.stringify(page.items.map((i) => i.title)))
      const perso = page.items.find((i) => i.source.refId === persoId)
      ok(!!perso && perso.title === 'Dentist' && perso.masked === false && perso.endsAt !== null, 'owner sees their personal event in FULL (title + end intact)')
      ok(!page.items.some((i) => i.title === 'WsB event'), 'RLS: wsB event ABSENT from wsA (cross-workspace read = 0)')
    })

    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const page = await rm.timeline(win(['event']), { principalId: crypto.randomUUID(), userId: null })
      const perso = page.items.find((i) => i.source.refId === persoId)
      ok(!!perso && perso.title === '(busy)' && perso.masked === true && perso.endsAt === null, 'non-owner: personal event MASKED to (busy) server-side (title + end stripped)')
      ok(page.items.some((i) => i.title === 'Team standup'), 'public (workspace) event stays FULL for the non-owner')
    })

    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const page = await rm.timeline(win(['event']), { principalId: null, userId: null })
      const perso = page.items.find((i) => i.source.refId === persoId)
      ok(!!perso && perso.masked === true, 'autonomous agent (null principal): personal event MASKED — fail-closed')
    })

    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      // No kinds filter → the FULL multi-source UNION (workflow/run/approval/notification + goal-deadline)
      // executes. Proves the union SQL is valid even when the internal sources are empty.
      const page = await rm.timeline({ from: FROM, to: TO }, { principalId: ownerP, userId: crypto.randomUUID() })
      ok(page.items.length >= 2, 'full multi-source read-model executes without SQL error (UNION + goal-deadline)')
    })
  } finally {
    await cleanup()
    await su.end()
  }

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
})().catch((e) => { console.error('agenda-dod harness error:', e); process.exit(1) })
