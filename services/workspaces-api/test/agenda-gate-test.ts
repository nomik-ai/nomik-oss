// Agenda A3 — write-gate test (AGENDA-SURFACE.md §4, outbound model). Pure unit test of AgendaGate
// (stubbed autonomy + audit), proving: human self-authorizes; agent native-block = data risk
// (review/free); agent provider write = outbound (auto→free, else hold); and provider write WITH
// external attendees NEVER silently auto-fires (holds even under autonomy=auto).
//
//   tsx test/agenda-gate-test.ts   (or: pnpm test:agenda-gate)

let pass = 0, fail = 0
const ok = (c: boolean, m: string) => { if (c) { pass++; console.log('  ✓ ' + m) } else { fail++; console.log('  ✗ ' + m) } }
const logger = { info() {}, warn() {}, error() {}, debug() {} } as never

;(async () => {
  const { AgendaGate } = await import('../src/modules/agenda/application/AgendaGate')
  const mk = (posture: Record<string, string>, calls: Array<Record<string, unknown>> = []) => {
    const autonomy = { get: async () => ({ posture }) } as never
    const audit = { emit: async (i: Record<string, unknown>) => { calls.push(i); return null } } as never
    return new AgendaGate(autonomy, audit, logger)
  }
  const human = { type: 'human', id: 'h1' } as never
  const agent = { type: 'agent', id: 'a1', capabilities: [] } as never
  const eff = async (g: any, p: any, opts: any) => (await g.guardWrite(p, 'ws1', opts)).effect

  // human is self-authorizing for everything
  ok(await eff(mk({}), human, { target: 'provider', externalAttendees: true, summary: 'invite' }) === 'allow',
    'human provider write (even with external attendees) → allow (self-authorizing)')

  // native block = data risk
  ok(await eff(mk({ data: 'one_click' }), agent, { target: 'native', summary: 'block' }) === 'review',
    'agent native block under non-auto data → review (execute + audit)')
  ok(await eff(mk({ data: 'auto' }), agent, { target: 'native', summary: 'block' }) === 'allow',
    'agent native block under data=auto → allow (free)')

  // provider write, NO external attendees = outbound
  ok(await eff(mk({ outbound: 'auto' }), agent, { target: 'provider', externalAttendees: false, summary: 'self event' }) === 'allow',
    'agent provider write (no external attendees) under outbound=auto → allow')
  ok(await eff(mk({ outbound: 'confirm' }), agent, { target: 'provider', externalAttendees: false, summary: 'self event' }) === 'hold',
    'agent provider write under outbound=confirm → hold (approval)')

  // provider write WITH external attendees — escalated, never silent
  ok(await eff(mk({ outbound: 'auto' }), agent, { target: 'provider', externalAttendees: true, summary: 'invite client' }) === 'hold',
    'agent provider write WITH external attendees → HOLD even under outbound=auto (no silent invite)')
  ok(await eff(mk({ outbound: 'one_click' }), agent, { target: 'provider', externalAttendees: true, summary: 'invite client' }) === 'hold',
    'agent provider write WITH external attendees under non-auto → hold')

  // audit emission on a reviewed write
  const calls: Array<Record<string, unknown>> = []
  await mk({ data: 'one_click' }, calls).auditWrite(agent, 'ws1', 'agenda.event.create', { eventId: 'e1' })
  ok(calls.length === 1 && calls[0].primitive === 'agenda.event.create' && calls[0].principalId === 'a1' && calls[0].workspaceId === 'ws1',
    'auditWrite emits a revocable audit row attributing the agent')

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
})().catch((e) => { console.error('agenda-gate harness error:', e); process.exit(1) })
