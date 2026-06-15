#!/usr/bin/env node
// Pre-B2 acceptance — proves the two new shared modules behave:
//   @nomik/platform/events       — envelope + 3 WS3 events (cost.recorded,
//                                  cost.cap.soft, cost.cap.hard) parse via zod;
//                                  malformed payloads rejected at the boundary.
//   @nomik/platform/capabilities — PRIMITIVES catalog is the single source of
//                                  truth (authz/can() reads from here, not a
//                                  duplicate). Every entry validates against
//                                  PrimitiveMetaSchema.
// No DB; pure contract tests. Fast.
//
// Usage: pnpm --filter @nomik/platform run test:events-capabilities

// Import via SUBPATH (`@nomik/platform/events` / `@nomik/platform/capabilities`)
// — the path B2 consumers (WS3/4/6/7/8) will use. Self-reference works because
// node honors the `exports` field. If this resolution fails CI, the package.json
// exports map is broken and every B2 import would fail downstream. This is the
// belt-and-suspenders for that class of bug.
import {
  EventEnvelopeSchema,
  CostRecordedSchema,
  CostCapSoftSchema,
  CostCapHardSchema,
  EventSchema,
  parseEvent,
  safeParseEvent,
  subjectFor,
  EVENT_CLASSES,
  EVENT_PRIORITIES,
  InboxMessageSchema,
  ChannelMessageSchema,
  ControlMessageSchema,
  ActivityEventSchema,
  CONTROL_ACTIONS
} from '@nomik/platform/events';
import {
  PRIMITIVES,
  PrimitiveMetaSchema,
  PrimitivesCatalogSchema,
  getPrimitiveMeta
} from '@nomik/platform/capabilities';
import { PRIMITIVES as PrimitivesViaAuthz, can } from '@nomik/platform';

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

// ── events ──────────────────────────────────────────────────────────────────────
console.log('▶ @nomik/platform/events');

const WS = '11111111-1111-1111-1111-111111111111';
const AGENT = '22222222-2222-2222-2222-222222222222';
const SESSION = '33333333-3333-3333-3333-333333333333';
const EVENT_ID = '44444444-4444-4444-4444-444444444444';
const NOW = '2026-05-23T08:00:00.000Z';

const goodEnvelope = {
  type: 'cost.recorded',
  class: 'routine',
  workspaceId: WS,
  actor: { type: 'agent', id: AGENT },
  needs_judgment: false,
  priority: 'low',
  emittedAt: NOW
};

// Threshold envelope variant for cap events.
const thresholdEnvelope = { ...goodEnvelope, type: 'cost.cap.soft', class: 'threshold', priority: 'normal' };

check('envelope accepts valid payload', EventEnvelopeSchema.safeParse(goodEnvelope).success);
check(
  'envelope rejects bad class',
  !EventEnvelopeSchema.safeParse({ ...goodEnvelope, class: 'galactic' }).success
);
check(
  'envelope rejects bad priority',
  !EventEnvelopeSchema.safeParse({ ...goodEnvelope, priority: 'urgent' }).success
);
check(
  'envelope rejects non-uuid workspaceId',
  !EventEnvelopeSchema.safeParse({ ...goodEnvelope, workspaceId: 'not-uuid' }).success
);
check(
  'envelope rejects non-ISO emittedAt',
  !EventEnvelopeSchema.safeParse({ ...goodEnvelope, emittedAt: 'yesterday' }).success
);
check(
  'envelope rejects unknown field (strict)',
  !EventEnvelopeSchema.safeParse({ ...goodEnvelope, sneaky: 1 }).success
);

const costRecorded = {
  ...goodEnvelope,
  type: 'cost.recorded',
  class: 'routine',
  needs_judgment: false,
  payload: {
    eventId: EVENT_ID,
    agentId: AGENT,
    sessionId: SESSION,
    threadId: 'thread-1',
    engine: 'claude',
    model: 'claude-sonnet-4-6',
    mode: 'managed',
    tokensIn: 1024,
    tokensOut: 512,
    costUsd: 0.0123
  }
};

const cr = CostRecordedSchema.safeParse(costRecorded);
check('cost.recorded valid payload accepted', cr.success, cr.success ? '' : cr.error?.issues);
check(
  'cost.recorded rejects unknown engine',
  !CostRecordedSchema.safeParse({ ...costRecorded, payload: { ...costRecorded.payload, engine: 'wat' } }).success
);
check(
  'cost.recorded rejects negative tokens',
  !CostRecordedSchema.safeParse({ ...costRecorded, payload: { ...costRecorded.payload, tokensIn: -1 } }).success
);
check(
  'cost.recorded rejects needs_judgment=true (forbidden literal)',
  !CostRecordedSchema.safeParse({ ...costRecorded, needs_judgment: true }).success
);
// Cache + reasoning token volume (M3 cache hit ratio). Optional with a 0
// default so legacy producers round-trip, validated + carried when present.
check(
  'cost.recorded defaults cache/reasoning tokens to 0 when omitted',
  (() => {
    const r = CostRecordedSchema.safeParse(costRecorded);
    return r.success &&
      r.data.payload.tokensCacheRead === 0 &&
      r.data.payload.tokensCacheWrite === 0 &&
      r.data.payload.tokensReasoning === 0;
  })()
);
check(
  'cost.recorded carries cache/reasoning tokens when present',
  (() => {
    const r = CostRecordedSchema.safeParse({
      ...costRecorded,
      payload: { ...costRecorded.payload, tokensCacheRead: 9000, tokensCacheWrite: 400, tokensReasoning: 64 }
    });
    return r.success &&
      r.data.payload.tokensCacheRead === 9000 &&
      r.data.payload.tokensCacheWrite === 400 &&
      r.data.payload.tokensReasoning === 64;
  })()
);
check(
  'cost.recorded rejects negative cache tokens',
  !CostRecordedSchema.safeParse({ ...costRecorded, payload: { ...costRecorded.payload, tokensCacheRead: -1 } }).success
);

const capSoft = {
  ...goodEnvelope,
  type: 'cost.cap.soft',
  class: 'threshold',
  needs_judgment: false,
  priority: 'normal',
  payload: { scope: 'workspace', scopeId: WS, window: 'day', limitUsd: 10, actualUsd: 8.5, percentage: 85 }
};
const capSoftRes = CostCapSoftSchema.safeParse(capSoft);
check('cost.cap.soft valid', capSoftRes.success, capSoftRes.success ? '' : capSoftRes.error?.issues);

const capHard = {
  ...goodEnvelope,
  type: 'cost.cap.hard',
  class: 'threshold',
  needs_judgment: true,
  priority: 'high',
  payload: { scope: 'workspace', scopeId: WS, window: 'day', limitUsd: 10, actualUsd: 10.42 }
};
const capHardRes = CostCapHardSchema.safeParse(capHard);
check('cost.cap.hard valid', capHardRes.success, capHardRes.success ? '' : capHardRes.error?.issues);
check(
  'cost.cap.hard rejects priority=low (forbidden literal)',
  !CostCapHardSchema.safeParse({ ...capHard, priority: 'low' }).success
);
check(
  "cost.cap.hard rejects class='routine' (must be 'threshold' per WS3 §7)",
  !CostCapHardSchema.safeParse({ ...capHard, class: 'routine' }).success
);

// Discriminated union — parseEvent routes by `type` and returns the typed shape.
const parsed = parseEvent(costRecorded);
check('parseEvent → typed cost.recorded', parsed.type === 'cost.recorded' && parsed.payload.costUsd === 0.0123);
check('parseEvent throws on malformed', (() => { try { parseEvent({ bad: true }); return false; } catch { return true; } })());
const safe = safeParseEvent({ bad: true });
check('safeParseEvent returns {success:false} on malformed', safe.success === false);

// Subject helper — never compose subjects ad-hoc.
check(
  'subjectFor builds cost.recorded.<workspaceId>',
  subjectFor({ type: 'cost.recorded', workspaceId: WS }) === `cost.recorded.${WS}`
);

// Exported constants are non-empty + match the schemas.
check(
  "EVENT_CLASSES is locked 4-set per WS8 §144 (approval/mention/threshold/routine)",
  EVENT_CLASSES.length === 4 &&
    EVENT_CLASSES.includes('approval') &&
    EVENT_CLASSES.includes('mention') &&
    EVENT_CLASSES.includes('threshold') &&
    EVENT_CLASSES.includes('routine')
);
check('EVENT_PRIORITIES non-empty and matches schema', EVENT_PRIORITIES.length === 4 && EVENT_PRIORITIES.includes('critical'));

// ── agent messaging wire envelopes (AGENT-NATS-PROTOCOL §3 + Appendix A) ──────────
// These MUST accept the REAL shapes the code emits, so the schemas can be the trust
// boundary without rejecting live traffic. Payloads mirror the verified producers:
// squad MCP deliverToInbox, gateway emitChannelMessage, MessagingControl, worker log().
console.log('▶ @nomik/platform/events — messaging envelopes');

// InboxMessage as the squad MCP stamps it for an authorized-sender DM (PR2).
const inbox = {
  id: EVENT_ID, from: AGENT, to: '55555555-5555-5555-5555-555555555555',
  threadId: `${AGENT}.55555555-5555-5555-5555-555555555555`,
  content: 'on it', timestamp: NOW, wakeAuthorized: true,
};
check('InboxMessage accepts a wake-authorized DM', InboxMessageSchema.safeParse(inbox).success);
check(
  'InboxMessage accepts a board notification (system.<kind> sender, no wake flag)',
  InboxMessageSchema.safeParse({ id: EVENT_ID, from: 'system.board', to: AGENT, threadId: `system.board.${AGENT}`, content: 'claim it', timestamp: NOW }).success
);
check('InboxMessage rejects a missing recipient', !InboxMessageSchema.safeParse({ ...inbox, to: undefined }).success);

// ChannelMessage as the gateway emits for an agent→human reply (with embedded trace + widget).
const chan = {
  id: EVENT_ID, channelId: 'global', from: AGENT, fromAlias: 'Tess',
  mentions: [WS], content: 'done — see card', timestamp: NOW,
  widget: { schema: 'nomik.widget.v1', source: { connector: 'automation' }, blocks: [{ type: 'header', text: 'Build' }] },
};
check('ChannelMessage accepts an agent post with a widget', ChannelMessageSchema.safeParse(chan).success);
check('ChannelMessage accepts op:update (edit-in-place)', ChannelMessageSchema.safeParse({ ...chan, op: 'update' }).success);
check('ChannelMessage rejects op other than update', !ChannelMessageSchema.safeParse({ ...chan, op: 'delete' }).success);

// ControlMessage as MessagingControl.publishControl emits.
check('ControlMessage accepts wake', ControlMessageSchema.safeParse({ from: WS, ts: Date.now(), action: 'wake' }).success);
check('ControlMessage accepts set_thread_budget with value', ControlMessageSchema.safeParse({ from: WS, ts: Date.now(), action: 'set_thread_budget', value: 5 }).success);
check('ControlMessage rejects an unknown verb', !ControlMessageSchema.safeParse({ from: WS, ts: Date.now(), action: 'explode' }).success);
check('CONTROL_ACTIONS is the locked 5-verb set', CONTROL_ACTIONS.length === 5 && CONTROL_ACTIONS.includes('wake') && CONTROL_ACTIONS.includes('set_thread_budget'));

// ActivityEvent as the worker log() emits — base fields normative, extras passthrough.
check(
  'ActivityEvent accepts a tool_result line (new §8 event) with passthrough fields',
  (() => {
    const r = ActivityEventSchema.safeParse({ t: NOW, agent: AGENT, event: 'tool_result', thread: 't1', tool: 'Read', ok: true, content: '…' });
    return r.success && r.data.tool === 'Read' && r.data.ok === true;
  })()
);
check('ActivityEvent accepts a thinking line', ActivityEventSchema.safeParse({ t: NOW, agent: AGENT, event: 'thinking', thread: 't1', text: 'reasoning' }).success);
check('ActivityEvent rejects a line with no event name', !ActivityEventSchema.safeParse({ t: NOW, agent: AGENT }).success);

// ── capabilities ────────────────────────────────────────────────────────────────
console.log('▶ @nomik/platform/capabilities');

check('PRIMITIVES catalog non-empty', Object.keys(PRIMITIVES).length >= 10);
const catalogParse = PrimitivesCatalogSchema.safeParse(PRIMITIVES);
check('PRIMITIVES catalog validates via zod', catalogParse.success, catalogParse.success ? '' : catalogParse.error?.issues);

// Every entry independently passes PrimitiveMetaSchema.
let perEntryOk = true;
const offenders = [];
for (const [id, meta] of Object.entries(PRIMITIVES)) {
  const r = PrimitiveMetaSchema.safeParse(meta);
  if (!r.success) {
    perEntryOk = false;
    offenders.push({ id, error: r.error.issues });
  }
}
check('every PRIMITIVES entry passes PrimitiveMetaSchema', perEntryOk, offenders);

check(
  "getPrimitiveMeta('workspace.delete') returns the human-only floor entry",
  getPrimitiveMeta('workspace.delete').humanOnly === true && getPrimitiveMeta('workspace.delete').minRole === 'owner'
);
check("getPrimitiveMeta('unknown.thing') returns empty meta", Object.keys(getPrimitiveMeta('unknown.thing')).length === 0);

// PRIMITIVES via the authz/ re-export is the SAME object (no duplicate registry).
check('PRIMITIVES via authz/ is the same identity as capabilities/', PrimitivesViaAuthz === PRIMITIVES);

// Strict shape — unknown fields rejected.
check(
  'PrimitiveMetaSchema rejects unknown field (strict)',
  !PrimitiveMetaSchema.safeParse({ humanOnly: true, sneaky: 1 }).success
);

// can() exists + the unified gate still loads (smoke-only; no DB calls here).
check('can() exported from @nomik/platform', typeof can === 'function');

console.log(failures === 0 ? '\n✅ events + capabilities contracts PASSED' : `\n❌ ${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
