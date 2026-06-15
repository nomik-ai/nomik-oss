#!/usr/bin/env node
// CI gate — proves the Action Gate policy (ACTION-APPROVAL-GATE.md P0):
//   @nomik/platform/gate — evaluateGate() resolves (riskCategory, principal,
//   autonomy) → a decision deterministically; the unified taxonomy + the
//   structured ApprovalRecord shape parse via zod and reject malformed input.
// Pure; no DB; fast. Table-driven so the dev-phase policy is pinned by example.
//
// Usage: pnpm --filter @nomik/platform run test:gate-policy

// Import via SUBPATH (`@nomik/platform/gate`) — the path consumers use. If this
// resolution fails CI, the package.json exports map for ./gate is broken.
import {
  evaluateGate,
  DEFAULT_GATE_POLICY,
  ACTION_KIND_RISK,
  ACTION_KINDS,
  riskCategoryForActionKind,
  approvalExpiry,
  DEFAULT_APPROVAL_TTL_MS,
  RISK_CATEGORIES,
  GATE_LEVELS,
  TypedActionSchema,
  ApprovalRecordSchema,
  ApprovalStatusSchema,
} from '@nomik/platform/gate';
// Belt-and-suspenders: the same symbols must also resolve at the package root.
import { evaluateGate as evaluateGateRoot } from '@nomik/platform';

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

const AGENT = { type: 'agent', id: 'agent-1' };
const HUMAN = { type: 'human', id: 'human-1' };
const ACTION = { kind: 'connector.action', connectorKind: 'slack', actionName: 'api' };
const ctx = (autonomy) => ({ workspaceId: 'ws-1', channelId: 'global', autonomy });

function decide(principal, riskCategory, autonomy) {
  return evaluateGate({ principal, action: ACTION, riskCategory, ctx: ctx(autonomy) }).effect;
}

console.log('▶ @nomik/platform/gate — taxonomy');
check('RISK_CATEGORIES is the unified 7-set', RISK_CATEGORIES.length === 7 &&
  ['money', 'outbound', 'destructive', 'access', 'org', 'release', 'data'].every((c) => RISK_CATEGORIES.includes(c)));
check('GATE_LEVELS adds review to the capabilities trio', GATE_LEVELS.length === 4 &&
  ['free', 'review', 'approval', 'human-only'].every((l) => GATE_LEVELS.includes(l)));
check('every risk category has a default policy entry (no ungated category)',
  RISK_CATEGORIES.every((c) => typeof DEFAULT_GATE_POLICY[c] === 'string'));
check('root re-export resolves', typeof evaluateGateRoot === 'function');

console.log('▶ evaluateGate — agent, no autonomy (dev-phase defaults)');
// The consequential five + access + org hold; data reviews; uncategorized free.
check('agent · outbound → hold', decide(AGENT, 'outbound') === 'hold');
check('agent · money → hold', decide(AGENT, 'money') === 'hold');
check('agent · destructive → hold', decide(AGENT, 'destructive') === 'hold');
check('agent · release → hold', decide(AGENT, 'release') === 'hold');
check('agent · access → hold', decide(AGENT, 'access') === 'hold');
check('agent · org → hold', decide(AGENT, 'org') === 'hold');
check('agent · data → review', decide(AGENT, 'data') === 'review');
check('agent · null (uncategorized) → allow', decide(AGENT, null) === 'allow');

console.log('▶ evaluateGate — humans are self-authorizing');
for (const cat of RISK_CATEGORIES) {
  check(`human · ${cat} → allow`, decide(HUMAN, cat) === 'allow');
}

console.log('▶ evaluateGate — AutonomyDial modulation (only `auto` relaxes)');
check('agent · outbound + outbound=auto → allow (relaxed)', decide(AGENT, 'outbound', { outbound: 'auto' }) === 'allow');
check('agent · release + releases=auto → allow (relaxed)', decide(AGENT, 'release', { releases: 'auto' }) === 'allow');
check('agent · data + data=auto → allow (relaxed)', decide(AGENT, 'data', { data: 'auto' }) === 'allow');
check('agent · outbound + outbound=one-click → hold (only auto relaxes)', decide(AGENT, 'outbound', { outbound: 'one-click' }) === 'hold');
check('agent · outbound + outbound=suggest → hold', decide(AGENT, 'outbound', { outbound: 'suggest' }) === 'hold');

console.log('▶ evaluateGate — the floor: money/destructive never relax');
check('agent · money + money=auto → STILL hold (floor)', decide(AGENT, 'money', { money: 'auto' }) === 'hold');
check('agent · destructive + code=auto → STILL hold (floor)', decide(AGENT, 'destructive', { code: 'auto' }) === 'hold');
check('agent · access + (no posture axis) → hold even with full auto',
  decide(AGENT, 'access', { money: 'auto', outbound: 'auto', releases: 'auto', code: 'auto', data: 'auto', routine: 'auto' }) === 'hold');
check('agent · org + (no posture axis) → hold even with full auto',
  decide(AGENT, 'org', { money: 'auto', outbound: 'auto', releases: 'auto', code: 'auto', data: 'auto', routine: 'auto' }) === 'hold');

console.log('▶ evaluateGate — decision payload shape');
const holdDecision = evaluateGate({ principal: AGENT, action: ACTION, riskCategory: 'outbound', ctx: ctx() });
check('hold decision carries riskCategory + gateLevel', holdDecision.effect === 'hold' &&
  holdDecision.riskCategory === 'outbound' && holdDecision.gateLevel === 'approval');
const reviewDecision = evaluateGate({ principal: AGENT, action: ACTION, riskCategory: 'data', ctx: ctx() });
check('review decision carries riskCategory', reviewDecision.effect === 'review' && reviewDecision.riskCategory === 'data');

console.log('▶ TypedAction + ApprovalRecord schemas');
check('TypedActionSchema accepts a connector.action', TypedActionSchema.safeParse(ACTION).success);
check('TypedActionSchema rejects an unknown kind', !TypedActionSchema.safeParse({ kind: 'mystery' }).success);
check('TypedActionSchema rejects unknown field (strict)', !TypedActionSchema.safeParse({ ...ACTION, sneaky: 1 }).success);

const NOW = '2026-05-27T08:00:00.000Z';
const goodRecord = {
  id: 'a-1', workspaceId: 'ws-1', requesterId: 'agent-1',
  action: ACTION, riskCategory: 'outbound', gateLevel: 'approval',
  evidence: { summary: 'To: ceo@acme.com · Subject: Q3 numbers' },
  channelId: 'global', status: 'pending', expiresAt: NOW,
  audit: [{ at: NOW, event: 'requested', by: 'agent-1' }],
  createdAt: NOW,
};
check('ApprovalRecordSchema accepts a valid pending record', ApprovalRecordSchema.safeParse(goodRecord).success,
  ApprovalRecordSchema.safeParse(goodRecord).success ? '' : ApprovalRecordSchema.safeParse(goodRecord).error?.issues);
check('ApprovalRecordSchema rejects gateLevel=free (free never persists)',
  !ApprovalRecordSchema.safeParse({ ...goodRecord, gateLevel: 'free' }).success);
check('ApprovalRecordSchema rejects an unknown risk category',
  !ApprovalRecordSchema.safeParse({ ...goodRecord, riskCategory: 'vibes' }).success);
check('ApprovalRecordSchema rejects unknown field (strict)',
  !ApprovalRecordSchema.safeParse({ ...goodRecord, sneaky: 1 }).success);
check('ApprovalStatusSchema covers the executed terminal state', ApprovalStatusSchema.safeParse('executed').success);

console.log('▶ per-tool fold-in — request_agent (org) + workflow-activate (release) are policy instances');
check('agent.hire → org', riskCategoryForActionKind('agent.hire') === 'org');
check('workflow.activate → release', riskCategoryForActionKind('workflow.activate') === 'release');
check('connector.action → null (resolved per-connector)', riskCategoryForActionKind('connector.action') === null);
check('adhoc → null (uncategorized)', riskCategoryForActionKind('adhoc') === null);
// Structural: every catalog kind has a (possibly-null) risk mapping and nothing
// extra — a count literal here went stale the moment records.action landed.
check('ACTION_KIND_RISK covers every ACTION_KIND',
  ACTION_KINDS.every((k) => k in ACTION_KIND_RISK)
  && Object.keys(ACTION_KIND_RISK).length === ACTION_KINDS.length);
// And the folded-in kinds gate to a hold for an agent via the unified policy.
check('agent · agent.hire → hold (org)', evaluateGate({
  principal: AGENT, action: { kind: 'agent.hire' }, riskCategory: riskCategoryForActionKind('agent.hire'), ctx: ctx(),
}).effect === 'hold');
check('agent · workflow.activate → hold (release)', evaluateGate({
  principal: AGENT, action: { kind: 'workflow.activate' }, riskCategory: riskCategoryForActionKind('workflow.activate'), ctx: ctx(),
}).effect === 'hold');

console.log('▶ expiry helper');
const base = new Date('2026-05-27T00:00:00.000Z');
check('approvalExpiry advances by the TTL', approvalExpiry(base) === new Date(base.getTime() + DEFAULT_APPROVAL_TTL_MS).toISOString());

console.log(failures === 0 ? '\n✅ gate policy contract PASSED' : `\n❌ ${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
