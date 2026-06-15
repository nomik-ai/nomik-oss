// Agenda — PG-backed single-event detail (AGENDA-SURFACE.md §13 detail panel). The full detail the
// lean timeline list omits (attendees · etag · sync_state · location · organizer), masked server-side
// (§6): an entitled viewer gets everything; a non-owner of a personal event gets ONLY {busy,start,end}
// — no title/attendees/location leak. Under the app role (FORCE RLS) via runInWorkspace.
//   tsx test/agenda-detail-test.ts   (or: pnpm test:agenda-detail)
import pg from 'pg'
import crypto from 'node:crypto'

process.env.DATABASE_URL = process.env.AGENDA_TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth'
const SUPER = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth'
const TAG = 'agdet_'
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
    const u = (await su.query(`INSERT INTO auth.users (email, display_name, password_hash) VALUES ('agenda-det@test.local','Agenda Det','x') ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`)).rows[0]
    const id = crypto.randomUUID(); await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [id])
    await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'agenda-det', $2)`, [id, u.id]); ws = { id }
  }
  const wsA = ws.id as string
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsA])
  const cleanup = async () => { await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsA]); await su.query(`DELETE FROM workspace.calendar_event WHERE title LIKE $1`, [TAG + '%']) }
  await cleanup()

  const attendees = JSON.stringify([{ email: 'guest@acme.com', name: 'Guest', response: 'accepted' }])
  const pub = (await su.query(
    `INSERT INTO workspace.calendar_event
       (workspace_id, provider, title, starts_at, ends_at, all_day, busy, status, sync_state, etag, location, organizer_email, tz, attendees)
     VALUES ($1, 'native', $2, '2026-07-02T09:00:00.000Z', '2026-07-02T10:00:00.000Z', false, true, 'confirmed', 'synced', 'a1f9', 'Room 4', 'host@acme.com', 'UTC', $3::jsonb)
     RETURNING id`, [wsA, TAG + 'Sync', attendees])).rows[0]
  const owner = crypto.randomUUID()
  const maskedAud = JSON.stringify({ mode: 'scoped', visibleTo: [owner] })
  const priv = (await su.query(
    `INSERT INTO workspace.calendar_event
       (workspace_id, provider, title, starts_at, ends_at, all_day, busy, status, sync_state, etag, location, organizer_email, audience, source_principal_id, attendees)
     VALUES ($1, 'native', $2, '2026-07-02T14:00:00.000Z', '2026-07-02T15:00:00.000Z', false, true, 'confirmed', 'synced', 'b2e0', 'Therapist', 'me@perso.com', $3::jsonb, $4::uuid, $5::jsonb)
     RETURNING id`, [wsA, TAG + 'Private', maskedAud, owner, attendees])).rows[0]
  await su.query(`SELECT set_config('app.current_workspace', '', false)`)

  const db = new Database(undefined, logger)
  const rm = new AgendaReadModel(new PostgresAgendaRepository(db, logger))
  const viewer = { principalId: crypto.randomUUID(), userId: null } // NOT the masked event's owner
  const detail = (id: string) => db.runInWorkspace({ workspaceId: wsA }, async () => rm.eventDetail(id, viewer))

  try {
    const d = await detail(pub.id)
    ok(d?.title === TAG + 'Sync' && d?.masked === false, 'entitled viewer gets the full event (title, unmasked)')
    ok(d?.etag === 'a1f9' && d?.syncState === 'synced' && d?.location === 'Room 4' && d?.organizerEmail === 'host@acme.com',
      'detail carries etag · sync_state · location · organizer (the fields the list omits)', JSON.stringify(d))
    ok(Array.isArray(d?.attendees) && d?.attendees[0]?.email === 'guest@acme.com' && d?.attendees[0]?.response === 'accepted',
      'detail carries attendees + RSVP')

    const m = await detail(priv.id)
    ok(m?.masked === true && m?.title === '(busy)', 'non-owner of a personal event → masked, title (busy)')
    ok((m?.attendees?.length ?? 0) === 0 && m?.location === null && m?.organizerEmail === null && m?.etag === null,
      'masked detail leaks NOTHING — no attendees/location/organizer/etag (§6)', JSON.stringify(m))
    ok(m?.startsAt === '2026-07-02T14:00:00.000Z' && m?.busy === true, 'masked detail still exposes {busy,start} (free/busy)')

    const none = await detail(crypto.randomUUID())
    ok(none === null, 'a missing/cross-workspace event → null (controller maps to 404)')
  } finally {
    await cleanup(); await su.end(); await (db as { close?: () => Promise<void> }).close?.()
  }

  console.log(`\n${fail === 0 ? '✓ PASS' : '✗ FAIL'} — ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
})().catch((e) => { console.error('detail test FAILED:', e?.message || e); process.exit(1) })
