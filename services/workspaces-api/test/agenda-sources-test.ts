// Agenda A5 — PG-backed calendar_source registration (AGENDA-SURFACE.md §2.2). Exercises the REAL
// registerCalendarSource / listCalendarSources SQL under the app role (FORCE RLS) via runInWorkspace:
// register on a successful poll → list → ON CONFLICT refresh (no dup, detail_scope flips, status='ok')
// → cross-workspace RLS = 0. Migrations 230/231 ran in the migrate step.
//
//   tsx test/agenda-sources-test.ts   (or: pnpm test:agenda-sources)
import pg from 'pg'
import crypto from 'node:crypto'

process.env.DATABASE_URL = process.env.AGENDA_TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth'
const SUPER = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth'
const logger = { info() {}, warn() {}, error() {}, debug() {} } as never

let pass = 0, fail = 0
const ok = (c: boolean, m: string, x?: string) => { if (c) { pass++; console.log('  ✓ ' + m) } else { fail++; console.log('  ✗ ' + m + (x ? '  — ' + x : '')) } }

;(async () => {
  const { Database } = await import('@nomik/platform')
  const { PostgresAgendaRepository } = await import('../src/modules/agenda/infrastructure/PostgresAgendaRepository')

  const su = new pg.Client({ connectionString: SUPER })
  await su.connect()

  // 2 workspaces + an owner principal (FK created_by_principal_id) + a google binding in wsA.
  let ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows
  let owner = (await su.query(`SELECT id FROM identity.principals LIMIT 1`)).rows[0]
  if (!owner) {
    const u = (await su.query(`INSERT INTO auth.users (email, display_name, password_hash) VALUES ('agenda-src@test.local','Agenda Src','x') ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`)).rows[0]
    owner = (await su.query(`INSERT INTO identity.principals (type, user_id) VALUES ('human', $1) RETURNING id`, [u.id])).rows[0]
  }
  if (ws.length < 2) {
    const u = (await su.query(`INSERT INTO auth.users (email, display_name, password_hash) VALUES ('agenda-src-owner@test.local','Agenda Src Owner','x') ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`)).rows[0]
    for (let i = ws.length; i < 2; i++) {
      const id = crypto.randomUUID()
      await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [id])
      await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`, [id, `agenda-src-${i}`, u.id])
    }
    await su.query(`SELECT set_config('app.current_workspace', '', false)`)
    ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows
  }
  const wsA = ws[0].id as string, wsB = ws[1].id as string

  // a google_workspace binding in wsA (FK target for calendar_source.binding_id)
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsA])
  const binding = (await su.query(
    `INSERT INTO workspace.connector_binding (workspace_id, kind, status, created_by_principal_id, auth_mode, label)
     VALUES ($1, 'google_workspace', 'active', $2, 'oauth', 'agenda-src-test')
     RETURNING id`, [wsA, owner.id])).rows[0]
  const bindingId = binding.id as string
  const cleanup = async () => { await su.query(`DELETE FROM workspace.calendar_source WHERE binding_id = $1`, [bindingId]) }
  await cleanup()
  await su.query(`SELECT set_config('app.current_workspace', '', false)`)

  const db = new Database(undefined, logger)
  const repo = new PostgresAgendaRepository(db, logger)

  try {
    // register on a successful poll (detail scope granted)
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      await repo.registerCalendarSource(bindingId, { provider: 'google_workspace', providerCalendarId: 'primary', detailScope: true })
    })
    let rows = await db.runInWorkspace({ workspaceId: wsA }, async () => repo.listCalendarSources())
    const src = rows.find((r) => r.bindingId === bindingId && r.providerCalendarId === 'primary')
    ok(!!src, 'registerCalendarSource inserts a calendar_source row (RLS-bound)')
    ok(src?.syncStatus === 'ok' && src?.detailScope === true && !!src?.lastPolledAt,
      'a successful poll registers sync_status=ok, detail_scope=true, last_polled_at set', JSON.stringify(src))
    ok(src?.selected === true && src?.provider === 'google_workspace', 'defaults: selected=true, provider carried')

    // re-register (next poll) — ON CONFLICT refresh, NO duplicate, detail_scope flips to free/busy-only
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      await repo.registerCalendarSource(bindingId, { provider: 'google_workspace', providerCalendarId: 'primary', detailScope: false })
    })
    rows = await db.runInWorkspace({ workspaceId: wsA }, async () => repo.listCalendarSources())
    const dup = rows.filter((r) => r.bindingId === bindingId && r.providerCalendarId === 'primary')
    ok(dup.length === 1, 'ON CONFLICT (binding_id, provider_calendar_id) → exactly one row, never duplicated')
    ok(dup[0]?.detailScope === false, 're-register flips detail_scope (free/busy-only calendar, V4)')

    // RLS — wsB cannot see wsA's source
    const bRows = await db.runInWorkspace({ workspaceId: wsB }, async () => repo.listCalendarSources())
    ok(!bRows.some((r) => r.bindingId === bindingId), 'RLS: wsA calendar_source is invisible in another workspace')

    // ── S3/S5 — pure error → sync_status classification ──
    const { calendarSyncStatusFromError } = await import('../src/modules/agenda/domain/syncStatus')
    ok(calendarSyncStatusFromError({ code: 429 }) === 'delayed', 'S3: 429 → delayed (transient)')
    ok(calendarSyncStatusFromError({ code: 503 }) === 'delayed', 'S3: 5xx → delayed')
    ok(calendarSyncStatusFromError({ response: { status: 403 } }) === 'reauth_required', 'S5: 403 (scope) → reauth_required')
    ok(calendarSyncStatusFromError({ code: 401 }) === 'reauth_required', 'S4: 401 → reauth_required')
    ok(calendarSyncStatusFromError(new Error('invalid_grant: token expired')) === 'reauth_required', 'invalid_grant → reauth_required')
    ok(calendarSyncStatusFromError(new Error('socket hang up')) === 'delayed', 'network error → delayed (retry)')

    // ── S3 — failure status preserves last_polled_at + detail_scope (not a successful poll) ──
    const mine = (rs: { bindingId: string; providerCalendarId: string }[], cal: string) => rs.find((r) => r.bindingId === bindingId && r.providerCalendarId === cal)
    const before = mine(await db.runInWorkspace({ workspaceId: wsA }, async () => repo.listCalendarSources()), 'primary')
    await db.runInWorkspace({ workspaceId: wsA }, async () => repo.markCalendarSourceStatus(bindingId, 'primary', 'delayed'))
    const afterDelayed = mine(await db.runInWorkspace({ workspaceId: wsA }, async () => repo.listCalendarSources()), 'primary')
    ok(afterDelayed?.syncStatus === 'delayed', 'markCalendarSourceStatus sets the failure status', JSON.stringify(afterDelayed))
    ok(afterDelayed?.lastPolledAt === before?.lastPolledAt && afterDelayed?.detailScope === before?.detailScope,
      'failure status does NOT advance last_polled_at or touch detail_scope')

    // ── markCalendarSourceStatus UPSERTS a never-registered calendar (only-ever-failed) ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => repo.markCalendarSourceStatus(bindingId, 'work@x.com', 'reauth_required'))
    const neverSynced = mine(await db.runInWorkspace({ workspaceId: wsA }, async () => repo.listCalendarSources()), 'work@x.com')
    ok(neverSynced?.syncStatus === 'reauth_required' && neverSynced?.lastPolledAt === null,
      'a calendar that only ever failed still gets a row (no last_polled_at)')

    // ── S4 — credential failure marks ALL the binding's sources reauth_required ──
    await db.runInWorkspace({ workspaceId: wsA }, async () => repo.markBindingSourcesStatus(bindingId, 'reauth_required'))
    const all = (await db.runInWorkspace({ workspaceId: wsA }, async () => repo.listCalendarSources())).filter((r) => r.bindingId === bindingId)
    ok(all.length === 2 && all.every((r) => r.syncStatus === 'reauth_required'), 'S4: markBindingSourcesStatus marks every source of the binding')
  } finally {
    await cleanup()
    await su.query(`DELETE FROM workspace.connector_binding WHERE id = $1`, [bindingId])
    await su.end()
    await db.close?.()
  }

  console.log(`\n${fail === 0 ? '✓ PASS' : '✗ FAIL'} — ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
})()
