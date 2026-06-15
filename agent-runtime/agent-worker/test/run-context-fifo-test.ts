#!/usr/bin/env tsx
// R3 — acting-principal race regression (CONNECTOR-PRINCIPAL-BINDING §9.2 Alice/Bob run-snapshot).
//
// runContext is a FIFO queue of in-flight turns per thread; asTools reads the HEAD (the turn the
// engine is currently executing). The leak this closes: a shared thread (Alice + Bob both post) can
// have Bob's turn dispatched WHILE Alice's turn is still mid-flight making async connector calls. With
// the old single-slot Map, Bob's dispatch overwrote the acting principal and Alice's in-flight call
// resolved BOB's binding. With the FIFO, Bob's dispatch appends to the tail and the head stays Alice
// until her turn_result. This gate proves it WITHOUT the engine/fleet (pure runContext logic).
//
// Run: pnpm --filter @nomik/runtime-agent-worker run test:run-context-fifo

import {
  pushCurrentRun,
  completeCurrentRun,
  clearCurrentRuns,
  getCurrentRun,
  getCurrentWakerAssertion,
  getCurrentActingPrincipal,
  getCurrentChannel,
} from '@nomik/agent-engine';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`); else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

const THREAD = 'channel-acme:alice-bob';

console.log('\n▶ R3: a later turn dispatched on the same thread must NOT change the in-flight turn');
// Alice's turn dispatched and in-flight (the engine is executing it; her connector calls are pending).
pushCurrentRun(THREAD, 'run-alice', 'trace-alice', 'C-acme', undefined, 'assertion-ALICE', 'principal-alice');
check('head is Alice right after her dispatch — runId', getCurrentRun(THREAD) === 'run-alice');
check('head is Alice — waker assertion', getCurrentWakerAssertion(THREAD) === 'assertion-ALICE');
check('head is Alice — acting principal (provenance chip)', getCurrentActingPrincipal(THREAD) === 'principal-alice');
check('head is Alice — channel scope', getCurrentChannel(THREAD) === 'C-acme');

// Bob posts in the SAME thread while Alice's turn is STILL mid-flight → his turn is dispatched (queued).
pushCurrentRun(THREAD, 'run-bob', 'trace-bob', 'C-acme', undefined, 'assertion-BOB', 'principal-bob');
check('THE FIX — Alice still in flight: waker assertion stays ALICE, not Bob', getCurrentWakerAssertion(THREAD) === 'assertion-ALICE', getCurrentWakerAssertion(THREAD));
check('THE FIX — runId stays Alice', getCurrentRun(THREAD) === 'run-alice', getCurrentRun(THREAD));
check('THE FIX — acting principal stays Alice', getCurrentActingPrincipal(THREAD) === 'principal-alice');

console.log('\n▶ FIFO advances on turn_result — Bob becomes the in-flight turn only after Alice completes');
completeCurrentRun(THREAD); // Alice's turn_result
check('after Alice completes: head is Bob — waker assertion', getCurrentWakerAssertion(THREAD) === 'assertion-BOB');
check('after Alice completes: head is Bob — runId', getCurrentRun(THREAD) === 'run-bob');
completeCurrentRun(THREAD); // Bob's turn_result
check('after both complete: no in-flight turn (undefined)', getCurrentWakerAssertion(THREAD) === undefined && getCurrentRun(THREAD) === undefined);

console.log('\n▶ autonomous turn (no waker) fails closed; threads are independent');
pushCurrentRun('thread-x', 'run-x', undefined, undefined, undefined, undefined, undefined);
pushCurrentRun('thread-y', 'run-y', undefined, undefined, undefined, 'assertion-Y', 'principal-y');
check('thread-x autonomous → no assertion (personal bindings fail-closed)', getCurrentWakerAssertion('thread-x') === undefined);
check('thread-y unaffected by thread-x', getCurrentWakerAssertion('thread-y') === 'assertion-Y');
check('thread-x runId still readable', getCurrentRun('thread-x') === 'run-x');

console.log('\n▶ session teardown (clearCurrentRuns) drops EVERY queued turn — no stale head survives');
pushCurrentRun('thread-z', 'run-z1', undefined, undefined, undefined, 'assertion-Z1');
pushCurrentRun('thread-z', 'run-z2', undefined, undefined, undefined, 'assertion-Z2'); // two queued (crash before either drained)
clearCurrentRuns('thread-z');
check('after teardown: thread-z has no in-flight turn', getCurrentWakerAssertion('thread-z') === undefined && getCurrentRun('thread-z') === undefined);
// A recreated session re-enqueueing a pending turn without a run context → fail-closed (safe).
check('post-teardown read is undefined (re-enqueued pendings fail-closed)', getCurrentActingPrincipal('thread-z') === undefined);

// completeCurrentRun on an empty thread is a harmless no-op (defensive — turn_result with nothing queued).
completeCurrentRun('never-seen');
check('completeCurrentRun on unknown thread is a no-op', getCurrentRun('never-seen') === undefined);

console.log('\n▶ re-enqueue invariant — a completing turn must retire ONLY its own head, never a later dispatch');
// The clean-teardown re-enqueue desync the multi-agent review caught: a session is torn down
// mid-turn, its pending turn 'Bob' is re-enqueued into a fresh session, then a NEW turn 'Carol' is
// dispatched on the same thread. agent-worker.ts pushes a context-less run for the re-enqueued Bob
// so the FIFO stays 1:1 — otherwise Bob's turn_result would completeCurrentRun and steal Carol's head.
clearCurrentRuns('thread-reenq'); // session teardown clears the queue
pushCurrentRun('thread-reenq', 'run-bob-reenq'); // FIX: re-enqueued Bob gets a context-less head
pushCurrentRun('thread-reenq', 'run-carol', undefined, undefined, undefined, 'assertion-CAROL'); // fresh dispatch behind Bob
check('re-enqueued Bob is the in-flight head; Carol queued behind', getCurrentRun('thread-reenq') === 'run-bob-reenq');
completeCurrentRun('thread-reenq'); // Bob's turn_result retires ONLY Bob
check('after Bob completes: Carol is in-flight with HER assertion intact (not stolen)',
  getCurrentRun('thread-reenq') === 'run-carol' && getCurrentWakerAssertion('thread-reenq') === 'assertion-CAROL');

console.log(`\n${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
