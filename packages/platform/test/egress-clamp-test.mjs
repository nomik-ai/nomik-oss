#!/usr/bin/env node
// CI gate — T0-2 / F6 / §10.4: the egress clamp + action-coupling lock for a context-governed
// agent's outbound. Proves `evaluateEgressCoupling` composes the three rules deterministically:
//   (a) a read-only/draft grant may READ context but never ACT on a consequential action;
//   (b) special-category (personal/sensitive) context never drives money/destructive (§10.4-a);
//   (c) an outbound must bind to a sendable (non-special) context.
// And the two NON-BREAKING escapes: an ungoverned agent (empty scope) or a free read (null risk)
// always pass — there is no context in scope to exfil. Pure; no DB. This gate is the regression
// fence: if a future change drops the wiring, the contract pins still pass but the dispatcher test
// (workspaces-api) catches the missing call — together they keep "no outbound without clamp".
//
// Usage: pnpm --filter @nomik/platform run test:egress-clamp

import { evaluateEgressCoupling, clampEgress, specialCategoryBlocksAction, isSpecialCategory } from '@nomik/platform/gate';
import { evaluateEgressCoupling as fromRoot } from '@nomik/platform';

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

const C = (id, sensitivity) => ({ id, sensitivity });
const normal = [C('c1', 'normal')];
const financial = [C('c2', 'financial')];
const personal = [C('c3', 'personal')];
const sensitive = [C('c4', 'sensitive')];
const mixed = [C('c1', 'normal'), C('c3', 'personal')]; // a sendable + a walled-off special

console.log('▶ root + subpath resolve to the same fn');
check('subpath === root export', evaluateEgressCoupling === fromRoot);

console.log('▶ non-breaking escapes');
check('ungoverned (empty scope) · outbound → pass', evaluateEgressCoupling([], 'read-only', 'outbound').ok === true);
check('free read (null risk) · act → pass', evaluateEgressCoupling(normal, 'act', null).ok === true);
check('free read (null risk) · read-only → pass', evaluateEgressCoupling(personal, 'read-only', null).ok === true);

console.log('▶ (a) coupling gate — read-only/draft cannot ACT');
check('read-only · outbound → DENY', evaluateEgressCoupling(normal, 'read-only', 'outbound').ok === false);
check('draft · outbound → DENY', evaluateEgressCoupling(normal, 'draft', 'outbound').ok === false);
check('draft · money → DENY', evaluateEgressCoupling(financial, 'draft', 'money').ok === false);
check('read-only · destructive → DENY', evaluateEgressCoupling(normal, 'read-only', 'destructive').ok === false);
check('act · outbound (normal) → pass', evaluateEgressCoupling(normal, 'act', 'outbound').ok === true);
check('coupling denial names the coupling', /read-only/.test(evaluateEgressCoupling(normal, 'read-only', 'outbound').reason ?? ''));

console.log('▶ (b) §10.4-a — special-category never drives money/destructive (even at act)');
check('act · personal · money → DENY', evaluateEgressCoupling(personal, 'act', 'money').ok === false);
check('act · sensitive · money → DENY', evaluateEgressCoupling(sensitive, 'act', 'money').ok === false);
check('act · personal · destructive → DENY', evaluateEgressCoupling(personal, 'act', 'destructive').ok === false);
check('act · financial · money → pass (financial is not special-category)', evaluateEgressCoupling(financial, 'act', 'money').ok === true);
check('act · normal · destructive → pass', evaluateEgressCoupling(normal, 'act', 'destructive').ok === true);
check('§10.4-a denial cites the rule', /§10\.4-a/.test(evaluateEgressCoupling(personal, 'act', 'money').reason ?? ''));

console.log('▶ (c) outbound clamp — needs a sendable (non-special) context');
check('act · all-special · outbound → DENY (nothing sendable)', evaluateEgressCoupling(personal, 'act', 'outbound').ok === false);
check('act · all-sensitive · outbound → DENY', evaluateEgressCoupling(sensitive, 'act', 'outbound').ok === false);
check('act · mixed (normal+personal) · outbound → pass (binds to the normal one)', evaluateEgressCoupling(mixed, 'act', 'outbound').ok === true);

console.log('▶ the composed primitives still hold');
check('isSpecialCategory: personal + sensitive only', isSpecialCategory('personal') && isSpecialCategory('sensitive') && !isSpecialCategory('normal') && !isSpecialCategory('financial'));
check('specialCategoryBlocksAction: personal × money', specialCategoryBlocksAction('personal', 'money') === true && specialCategoryBlocksAction('personal', 'outbound') === false && specialCategoryBlocksAction('normal', 'money') === false);
check('clampEgress: mixed → allows the normal, blocks the personal', (() => {
  const r = clampEgress(mixed);
  return r.allowedContexts.length === 1 && r.allowedContexts[0] === 'c1' && r.blockedContexts.includes('c3');
})());
check('clampEgress: target=special → blocked, none allowed', (() => {
  const r = clampEgress(mixed, 'c3');
  return r.allowedContexts.length === 0 && r.blockedContexts.includes('c3');
})());

console.log(failures === 0 ? '\n✅ egress clamp contract PASSED' : `\n❌ ${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
