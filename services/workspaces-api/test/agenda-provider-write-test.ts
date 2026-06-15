// Agenda A3 — PROVIDER write-back test (AGENDA-SURFACE.md §3 + §4, edge cases W1/W3/G1).
// Pure unit test, NO live Google: (1) the spec→Google request-body mapper, (2) the
// AgendaProviderEventWriter outcome mapping with an INJECTED fake dispatch — proving ok→mirrored,
// approval-required→pending, principal-mismatch→403, etag-412→409 (W1), no-binding→404, and the
// §4 escalation (agent + external attendees ⇒ autonomy withheld ⇒ the gate falls back to hold).
//
//   tsx test/agenda-provider-write-test.ts   (or: pnpm test:agenda-provider)

let pass = 0, fail = 0
const ok = (c: boolean, m: string) => { if (c) { pass++; console.log('  ✓ ' + m) } else { fail++; console.log('  ✗ ' + m) } }
const logger = { info() {}, warn() {}, error() {}, debug() {} } as never
const fakeDb = { query: async () => ({ rows: [] }) } as never

;(async () => {
  const { toGoogleEventResource, addDays, plusHour } = await import('../src/modules/agenda/infrastructure/googleEventWrite')
  const { AgendaProviderEventWriter } = await import('../src/modules/agenda/infrastructure/AgendaProviderEventWriter')

  // ── pure write mapper ───────────────────────────────────────────────────────
  const timed = toGoogleEventResource({ title: 'Sync', startsAt: '2026-07-01T15:00:00.000Z', endsAt: '2026-07-01T16:00:00.000Z', startsOn: null, allDay: false, busy: true, attendees: [] })
  ok((timed.start as { dateTime?: string }).dateTime === '2026-07-01T15:00:00.000Z', 'timed → start.dateTime')
  ok((timed.end as { dateTime?: string }).dateTime === '2026-07-01T16:00:00.000Z', 'timed → end.dateTime')
  ok(!('transparency' in timed), 'busy=true → no transparency (busy is the Google default)')

  const noEnd = toGoogleEventResource({ title: 'x', startsAt: '2026-07-01T15:00:00.000Z', endsAt: null, startsOn: null, allDay: false, busy: false, attendees: ['a@x.com', { email: 'b@y.com' } as never] })
  ok((noEnd.end as { dateTime?: string }).dateTime === '2026-07-01T16:00:00.000Z', 'no end → +1h default')
  ok(noEnd.transparency === 'transparent', 'busy=false → transparency:transparent (does not block free/busy)')
  ok(Array.isArray(noEnd.attendees) && (noEnd.attendees as { email: string }[])[0].email === 'a@x.com', 'attendees → [{email}]')

  const allday = toGoogleEventResource({ title: 'Trip', startsAt: null, endsAt: null, startsOn: '2026-07-01', allDay: true, busy: true, attendees: [] })
  ok((allday.start as { date?: string }).date === '2026-07-01', 'all-day → start.date')
  ok((allday.end as { date?: string }).date === '2026-07-02', 'all-day → end.date EXCLUSIVE (+1 day)')
  ok(addDays('2026-12-31', 1) === '2027-01-01', 'addDays crosses year boundary')
  ok(plusHour('2026-07-01T23:30:00.000Z') === '2026-07-02T00:30:00.000Z', 'plusHour crosses midnight')

  // ── writer outcome mapping (injected fake dispatch) ───────────────────────────
  const mirror = {
    upserts: [] as { provider: string; bindingId: string; row: { providerEventId: string } }[],
    overlays: [] as { bindingId: string; cal: string; eventId: string; overlay: { kind: string; startsAt?: string | null; approvalId: string } | null }[],
    async upsertSyncedEvent(provider: string, bindingId: string, row: { providerEventId: string }) { this.upserts.push({ provider, bindingId, row }) },
    async setEventOverlay(bindingId: string, cal: string, eventId: string, overlay: { kind: string; startsAt?: string | null; approvalId: string } | null) { this.overlays.push({ bindingId, cal, eventId, overlay }) },
  }
  const resolver = { async resolveProviderBinding(acting: string | null) { return acting === null ? { bindingId: 'wb', boundPrincipalId: null } : { bindingId: 'pb', boundPrincipalId: acting } } }
  let lastParams: Record<string, unknown> | null = null
  const mkWriter = (dispatchResult: unknown) => {
    const dispatch = (async (_deps: unknown, params: Record<string, unknown>) => { lastParams = params; return dispatchResult }) as never
    const loadAutonomy = (async () => ({ outbound: 'auto' })) as never
    return new AgendaProviderEventWriter(fakeDb, mirror as never, resolver as never, logger, dispatch, loadAutonomy)
  }
  const gateOf = () => (lastParams?.gate ?? {}) as { autonomy?: unknown; principalType?: string }
  const humanCtx = { workspaceId: 'ws', principalId: 'h1', principalType: 'human', actingPrincipalId: 'h1', calendarId: 'primary' } as never
  const agentCtx = { workspaceId: 'ws', principalId: 'a1', principalType: 'agent', actingPrincipalId: null, calendarId: 'primary' } as never
  const spec = (attendees: string[]) => ({ title: 'M', startsAt: '2026-07-01T15:00:00.000Z', endsAt: null, startsOn: null, allDay: false, busy: true, attendees })

  const okResult = { ok: true, data: { id: 'g1', iCalUID: 'ical@g', summary: 'M', start: { dateTime: '2026-07-01T15:00:00.000Z' }, end: { dateTime: '2026-07-01T16:00:00.000Z' } }, widget: null, durationMs: 1, kind: 'google_workspace' }

  mirror.upserts.length = 0
  const r1 = await mkWriter(okResult).createEvent(humanCtx, spec([]))
  ok(r1.kind === 'ok' && r1.item?.id === 'g1' && r1.item?.icalUid === 'ical@g', 'create ok → item built from the provider event')
  ok(mirror.upserts.length === 1 && mirror.upserts[0].row.providerEventId === 'g1', 'create ok → mirrored back instantly')
  ok(lastParams?.actionName === 'calendar_api' && (lastParams?.input as { method?: string })?.method === 'events.insert', 'dispatch → calendar_api events.insert')

  const r2 = await mkWriter({ ok: false, code: 'approval-required', message: 'held', durationMs: 1, approvalId: 'ap1' }).createEvent(agentCtx, spec([]))
  ok(r2.kind === 'pending' && (r2 as { approvalId?: string }).approvalId === 'ap1', 'approval-required → pending + approvalId (agent leaves the loop)')

  const r3 = await mkWriter({ ok: false, code: 'principal-binding-mismatch', message: 'mismatch', durationMs: 1 }).createEvent(agentCtx, spec([]))
  ok(r3.kind === 'error' && (r3 as { status?: number }).status === 403, 'principal-binding-mismatch → 403 (G1)')

  const r4 = await mkWriter({ ok: false, code: 'external-error', message: '412 Precondition Failed (etag stale)', durationMs: 1 }).createEvent(humanCtx, spec([]))
  ok(r4.kind === 'error' && (r4 as { status?: number }).status === 409 && (r4 as { code?: string }).code === 'conflict', 'etag 412 external-error → 409 conflict (W1, no silent overwrite)')

  const r5 = await mkWriter({ ok: false, code: 'external-error', message: 'boom', durationMs: 1 }).createEvent(humanCtx, spec([]))
  ok(r5.kind === 'error' && (r5 as { status?: number }).status === 502, 'generic external-error → 502')

  const noBind = new AgendaProviderEventWriter(fakeDb, mirror as never, { async resolveProviderBinding() { return null } } as never, logger, (async () => okResult) as never, (async () => ({})) as never)
  const r6 = await noBind.createEvent(humanCtx, spec([]))
  ok(r6.kind === 'error' && (r6 as { status?: number }).status === 404 && (r6 as { code?: string }).code === 'binding-not-found', 'no active binding → 404')

  // §4 escalation — agent + external attendees ⇒ autonomy withheld ⇒ gate holds (never auto-fires)
  await mkWriter(okResult).createEvent(agentCtx, spec(['client@ext.com']))
  ok(gateOf().autonomy === undefined, '§4: agent + external attendees → autonomy WITHHELD (gate falls back to hold)')
  await mkWriter(okResult).createEvent(agentCtx, spec([]))
  ok((gateOf().autonomy as { outbound?: string })?.outbound === 'auto', 'agent no-attendee → posture passed (normal outbound gate)')
  await mkWriter(okResult).createEvent(humanCtx, spec(['client@ext.com']))
  ok(gateOf().principalType === 'human', 'human → gate.principalType=human (self-authorizing, never held)')

  // reschedule → events.patch ; cancel → events.delete (no body → no item)
  await mkWriter(okResult).rescheduleEvent(humanCtx, 'g1', '2026-07-02T10:00:00.000Z', null)
  ok((lastParams?.input as { method?: string })?.method === 'events.patch' && ((lastParams?.input as { params?: { eventId?: string } })?.params?.eventId) === 'g1', 'reschedule → events.patch with eventId')
  const rc = await mkWriter({ ok: true, data: '', widget: null, durationMs: 1, kind: 'google_workspace' }).cancelEvent(humanCtx, 'g1')
  ok((lastParams?.input as { method?: string })?.method === 'events.delete', 'cancel → events.delete')
  ok(rc.kind === 'ok' && rc.item === null, 'cancel ok → no item (delete returns no body; poll tombstones)')

  // §2.1/§3 — a HELD reschedule/cancel stamps an intent-preview overlay (approvalId-linked); an
  // executed (ok) write stamps none.
  mirror.overlays.length = 0
  const heldR = await mkWriter({ ok: false, code: 'approval-required', message: 'held', durationMs: 1, approvalId: 'apX' }).rescheduleEvent(humanCtx, 'g9', '2026-07-02T10:00:00.000Z', null)
  ok(heldR.kind === 'pending', 'held reschedule → pending')
  ok(mirror.overlays.length === 1 && mirror.overlays[0].eventId === 'g9' && mirror.overlays[0].overlay?.kind === 'reschedule' &&
     mirror.overlays[0].overlay?.startsAt === '2026-07-02T10:00:00.000Z' && mirror.overlays[0].overlay?.approvalId === 'apX',
    'held reschedule stamps a reschedule overlay (approvalId-linked, proposed start)')
  mirror.overlays.length = 0
  await mkWriter({ ok: false, code: 'approval-required', message: 'held', durationMs: 1, approvalId: 'apY' }).cancelEvent(humanCtx, 'g9')
  ok(mirror.overlays.length === 1 && mirror.overlays[0].overlay?.kind === 'cancel' && mirror.overlays[0].overlay?.approvalId === 'apY',
    'held cancel stamps a cancel overlay')
  mirror.overlays.length = 0
  await mkWriter(okResult).rescheduleEvent(humanCtx, 'g9', '2026-07-02T10:00:00.000Z', null)
  ok(mirror.overlays.length === 0, 'an executed (ok) reschedule stamps NO overlay (it applied)')

  console.log(`\n${fail === 0 ? '✓ PASS' : '✗ FAIL'} — ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
})()
