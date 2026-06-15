#!/usr/bin/env tsx
// Pure planTwinReap gate — locks the twin-container decision so it can't
// silently regress.
//
// THE BUG THIS PINS (dev, 2026-06-08): agents accumulated TWO sandbox
// containers each. The OrphanSessionSweeper's session→container pass couldn't
// see it (it only marks a session terminated when its container vanished); the
// twins were DUPLICATE ACTIVE SESSIONS (a recreate/session-create that didn't
// terminate the prior session) + occasionally true orphan containers (a
// recreate whose removeContainer silently failed). planTwinReap is the pure
// decision the sweeper now runs: keep the newest active session per agent,
// supersede the rest, and reap every sandbox container not backed by a
// surviving session (past a grace window).
//
// Run: pnpm --filter @agentworkspace/runtime-api run test:orphan-twin-reap

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planTwinReap, type ReapSession, type ReapContainer } from '../src/application/services/OrphanSessionSweeper'

const NOW = Date.parse('2026-06-08T10:00:00Z')
const GRACE = 5 * 60 * 1000
const old = (mins: number) => NOW - mins * 60_000          // ms timestamp
const oldSec = (mins: number) => Math.floor((NOW - mins * 60_000) / 1000) // unix sec

test('duplicate active sessions: keep newest per agent, supersede + reap the older twin', () => {
  const sessions: ReapSession[] = [
    { id: 's-new', containerId: 'c-new', agentId: 'agent-1', createdAtMs: old(2) },   // newer → keep
    { id: 's-old', containerId: 'c-old', agentId: 'agent-1', createdAtMs: old(60) },  // older → supersede
  ]
  const sandboxes: ReapContainer[] = [
    { containerId: 'c-new', createdSec: oldSec(2) },
    { containerId: 'c-old', createdSec: oldSec(60) },
  ]
  const plan = planTwinReap(sessions, sandboxes, NOW, GRACE)
  assert.deepEqual(plan.supersededSessionIds, ['s-old'], 'the older session is superseded')
  assert.deepEqual(plan.reapContainerIds, ['c-old'], 'the older twin container is reaped')
  assert.ok(!plan.reapContainerIds.includes('c-new'), 'the live (newest) container is NEVER reaped')
})

test('orphan container (no session at all) is reaped past the grace window', () => {
  const sessions: ReapSession[] = [{ id: 's1', containerId: 'c-live', agentId: 'agent-1', createdAtMs: old(30) }]
  const sandboxes: ReapContainer[] = [
    { containerId: 'c-live', createdSec: oldSec(30) },   // backed by a session → keep
    { containerId: 'c-orphan', createdSec: oldSec(30) }, // no session → reap
  ]
  const plan = planTwinReap(sessions, sandboxes, NOW, GRACE)
  assert.deepEqual(plan.reapContainerIds, ['c-orphan'])
  assert.equal(plan.supersededSessionIds.length, 0, 'no duplicates → nothing superseded')
})

test('young orphan within grace is spared (mid-provisioning guard)', () => {
  const sessions: ReapSession[] = []
  const sandboxes: ReapContainer[] = [{ containerId: 'c-booting', createdSec: oldSec(1) }] // 1 min old < 5 min grace
  const plan = planTwinReap(sessions, sandboxes, NOW, GRACE)
  assert.deepEqual(plan.reapContainerIds, [], 'a just-created container is not reaped before its session row lands')
  assert.equal(plan.skippedYoung, 1)
})

test('healthy fleet (one session+container per agent) reaps nothing', () => {
  const sessions: ReapSession[] = [
    { id: 'a', containerId: 'ca', agentId: 'agent-1', createdAtMs: old(10) },
    { id: 'b', containerId: 'cb', agentId: 'agent-2', createdAtMs: old(10) },
  ]
  const sandboxes: ReapContainer[] = [
    { containerId: 'ca', createdSec: oldSec(10) },
    { containerId: 'cb', createdSec: oldSec(10) },
  ]
  const plan = planTwinReap(sessions, sandboxes, NOW, GRACE)
  assert.equal(plan.supersededSessionIds.length, 0)
  assert.equal(plan.reapContainerIds.length, 0, 'no twins, no orphans → no reap; live agents untouched')
})

test('three-way duplicate: keep newest, supersede the two older', () => {
  const sessions: ReapSession[] = [
    { id: 's1', containerId: 'c1', agentId: 'agent-1', createdAtMs: old(90) },
    { id: 's2', containerId: 'c2', agentId: 'agent-1', createdAtMs: old(5) },   // newest → keep
    { id: 's3', containerId: 'c3', agentId: 'agent-1', createdAtMs: old(40) },
  ]
  const sandboxes: ReapContainer[] = [
    { containerId: 'c1', createdSec: oldSec(90) },
    { containerId: 'c2', createdSec: oldSec(5) },
    { containerId: 'c3', createdSec: oldSec(40) },
  ]
  const plan = planTwinReap(sessions, sandboxes, NOW, GRACE)
  assert.deepEqual(plan.supersededSessionIds.sort(), ['s1', 's3'])
  assert.deepEqual(plan.reapContainerIds.sort(), ['c1', 'c3'])
  assert.ok(!plan.reapContainerIds.includes('c2'), 'newest container survives')
})
