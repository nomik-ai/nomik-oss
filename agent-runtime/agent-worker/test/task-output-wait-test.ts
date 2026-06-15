// TaskOutput wait:true lock — L-taskoutput-polling-churn.
//
// Without wait, the agent busy-polls TaskOutput while a sub-agent runs (measured 36-62 calls for 17
// tasks). wait:true blocks (bounded) until the task is terminal so ONE call collects the final output.
//
// Run: tsx --test test/task-output-wait-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TaskOutputTool } from '../src/tools/Task';
import { createSubagentTask, markDone, _resetSubagentRegistryForTests } from '../src/tools/subagentTaskRegistry';

const ctx: any = { signal: undefined };

test('wait:true blocks until the task is done, returning the final output in one call', async () => {
  _resetSubagentRegistryForTests();
  const task = createSubagentTask('general-purpose', 'tool-use-1');
  // Finish it shortly after the call starts (simulating the async drive).
  setTimeout(() => markDone(task.id, 'THE FINAL ANSWER', 0.01), 120);
  const t0 = Date.now();
  const res = await TaskOutputTool.execute({ taskId: task.id, wait: true, timeout_ms: 5000 }, ctx);
  const text = (res.content?.[0] as { text: string }).text;
  assert.match(text, /Status: done/, 'should have waited for the terminal state');
  assert.match(text, /THE FINAL ANSWER/, 'should return the final output');
  assert.ok(Date.now() - t0 >= 100, 'should have actually blocked (not returned immediately running)');
});

test('wait:false (default) returns immediately with the running state', async () => {
  _resetSubagentRegistryForTests();
  const task = createSubagentTask('general-purpose', 'tool-use-2');
  const res = await TaskOutputTool.execute({ taskId: task.id }, ctx);
  const text = (res.content?.[0] as { text: string }).text;
  assert.match(text, /Status: running/);
  assert.match(text, /still running/);
});

test('wait:true returns instantly when the task is already terminal', async () => {
  _resetSubagentRegistryForTests();
  const task = createSubagentTask('general-purpose', 'tool-use-3');
  markDone(task.id, 'already done', null);
  const t0 = Date.now();
  const res = await TaskOutputTool.execute({ taskId: task.id, wait: true }, ctx);
  assert.ok(Date.now() - t0 < 100, 'no wait when already terminal');
  assert.match((res.content?.[0] as { text: string }).text, /Status: done/);
});

test('wait:true honors timeout_ms and returns the still-running state', async () => {
  _resetSubagentRegistryForTests();
  const task = createSubagentTask('general-purpose', 'tool-use-4');
  const t0 = Date.now();
  const res = await TaskOutputTool.execute({ taskId: task.id, wait: true, timeout_ms: 1000 }, ctx);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 1000 && elapsed < 2500, `should wait ~timeout (was ${elapsed}ms)`);
  assert.match((res.content?.[0] as { text: string }).text, /Status: running/);
});

test('wait:true bails early when the parent turn is aborted', async () => {
  _resetSubagentRegistryForTests();
  const task = createSubagentTask('general-purpose', 'tool-use-5');
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 150);
  const t0 = Date.now();
  await TaskOutputTool.execute({ taskId: task.id, wait: true, timeout_ms: 10000 }, { signal: ac.signal } as any);
  assert.ok(Date.now() - t0 < 2000, 'should stop waiting once the parent signal aborts');
});
