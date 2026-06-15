// B1 Records Plane — P0.3 write-gate test (RECORDS-PLANE-SPEC §8, data-risk model).
//
// Pure unit test of RecordsGate (stubbed autonomy + audit). Proves the data-risk policy:
//   • a human write is self-authorizing → free, no audit;
//   • an agent write under non-auto data-autonomy → review (execute + audit);
//   • an agent write under data-autonomy=auto → free, no audit;
//   • auditWrite leaves a workspace_audit_log row attributing the agent.
//
//   node --import tsx test/records-gate-test.ts   (or: pnpm test:records-gate)

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
let pass = 0, fail = 0;
const ok = (c: boolean, m: string) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

(async () => {
  const { RecordsGate } = await import('../src/modules/records/application/RecordsGate');

  const mkGate = (dataPosture: string, auditCalls: Array<Record<string, unknown>>) => {
    const autonomy = { get: async () => ({ posture: { data: dataPosture } }) } as never;
    const audit = { emit: async (input: Record<string, unknown>) => { auditCalls.push(input); return null; } } as never;
    return new RecordsGate(autonomy, audit, logger);
  };
  const human = { type: 'human', id: 'h1' } as never;
  const agent = { type: 'agent', id: 'a1', capabilities: [] } as never;

  ok((await mkGate('one_click', []).guardWrite(human, 'ws1', 'create x')).review === false,
    'human write is free (review=false, self-authorizing)');

  ok((await mkGate('one_click', []).guardWrite(agent, 'ws1', 'create x')).review === true,
    'agent write under non-auto data-autonomy → review (execute + audit)');

  ok((await mkGate('auto', []).guardWrite(agent, 'ws1', 'create x')).review === false,
    'agent write under data-autonomy=auto → free (no audit)');

  const calls: Array<Record<string, unknown>> = [];
  await mkGate('one_click', calls).auditWrite(agent, 'ws1', 'record.create', { objectType: 'contact', recordId: 'r1' });
  ok(calls.length === 1 && calls[0].primitive === 'record.create' && calls[0].principalId === 'a1' && calls[0].workspaceId === 'ws1',
    'auditWrite emits a workspace_audit_log row attributing the agent');

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
