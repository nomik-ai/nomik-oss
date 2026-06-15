#!/usr/bin/env -S npx tsx --test
// @nomik/agent-engine external-brain engine config gate (next-UX P4 frame 22, slice A2). The external
// engine is a thin config of the battle-tested makeOpenAICompatEngine factory (live via openai/codex).
// What's NEW + security-relevant is the CONFIG — this locks it so a regression can't silently weaken
// the posture (operator decision: Lane A brain-model, unauthenticated v1):
//   • requireBaseURL → a missing EXTERNAL_AGENT_URL is a clear per-turn error, NEVER a silent fallback
//     to api.openai.com (an external agent must never quietly run on Nomik's OpenAI lane).
//   • priced:false → COST_MODE=byo (the external brain bills itself; cost_usd=0).
//   • baseURLEnvVar = EXTERNAL_AGENT_URL (the env runtime-api injects on provision, A3).
//   • apiKeyFallback is a DUMMY the unauthenticated endpoint ignores — NOT a Nomik secret on the wire.
//     (The no-credential-leak invariant: the platform never presents its JWT/NATS/vault to the brain.)
// Usage: pnpm --filter @nomik/agent-engine run test:external-engine-config
import { test } from 'node:test';
import assert from 'node:assert/strict';
import externalEngine, { EXTERNAL_ENGINE_CONFIG } from '../src/engines/external.engine';

test('the engine is named "external" (drives cost-enum / sessionStore / log prefix / the worker switch)', () => {
  assert.equal(externalEngine.name, 'external');
  assert.equal(typeof externalEngine.openSession, 'function');
});

test('endpoint is REQUIRED — no silent fallback to api.openai.com', () => {
  assert.equal(EXTERNAL_ENGINE_CONFIG.requireBaseURL, true);
  assert.equal(EXTERNAL_ENGINE_CONFIG.baseURLEnvVar, 'EXTERNAL_AGENT_URL');
});

test('BYO cost — external turns are not billed by the platform', () => {
  assert.equal(EXTERNAL_ENGINE_CONFIG.priced, false);
});

test('no Nomik secret on the wire — the apiKeyFallback is a dummy, not a credential', () => {
  // The unauthenticated-v1 posture: a placeholder the endpoint ignores. It must not look like a real
  // secret (no JWT dots, no long random token) — a guard against someone wiring a real credential here.
  const k = EXTERNAL_ENGINE_CONFIG.apiKeyFallback ?? '';
  assert.equal(k, 'external-no-key');
  assert.ok(!k.includes('.'), 'apiKeyFallback must not be a JWT-shaped token');
  assert.ok(k.length < 24, 'apiKeyFallback must not look like a real secret');
});
