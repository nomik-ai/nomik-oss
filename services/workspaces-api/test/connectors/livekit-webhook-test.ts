#!/usr/bin/env tsx
// WS5 voice PR1 — livekit_voice connector webhook unit test.
//
// Pure unit-level (no DB / no HTTP server): asserts the HS256 signature
// verifier accepts a well-signed token + rejects a tampered one, and the event
// classifier maps the 3 lifecycle events to the right EventClass.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connectors:livekit-webhook

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  verifyLiveKitSignature,
  classifyLiveKitEvent,
} from '../../src/modules/connectors/adapters/livekit_voice/webhook';

const SECRET = 'test-livekit-api-secret';

// Build a LiveKit-style HS256 JWT: base64url(header).base64url(payload).sig
function signToken(secret: string, payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

const BODY = JSON.stringify({ event: 'participant_joined', room: { name: 'ch-x' } });
const bodyHash = (b: string) => crypto.createHash('sha256').update(b).digest('base64');
const future = () => Math.floor(Date.now() / 1000) + 3600;

test('verifyLiveKitSignature accepts a correctly-signed token bound to the body', () => {
  const token = signToken(SECRET, { sha256: bodyHash(BODY), exp: future() });
  assert.equal(verifyLiveKitSignature(SECRET, `Bearer ${token}`, BODY), true);
});

test('verifyLiveKitSignature rejects a token signed with a different secret', () => {
  const token = signToken('wrong-secret', { sha256: bodyHash(BODY), exp: future() });
  assert.equal(verifyLiveKitSignature(SECRET, `Bearer ${token}`, BODY), false);
});

test('verifyLiveKitSignature rejects a tampered payload', () => {
  const token = signToken(SECRET, { sha256: bodyHash(BODY), exp: future() });
  const [h, , s] = token.split('.');
  const tampered = `${h}.${Buffer.from(JSON.stringify({ sha256: 'tampered' })).toString('base64url')}.${s}`;
  assert.equal(verifyLiveKitSignature(SECRET, `Bearer ${tampered}`, BODY), false);
});

// V-18: a captured valid token replayed against a DIFFERENT (forged) body is rejected.
test('verifyLiveKitSignature rejects a valid token replayed against a forged body', () => {
  const token = signToken(SECRET, { sha256: bodyHash(BODY), exp: future() });
  assert.equal(verifyLiveKitSignature(SECRET, `Bearer ${token}`, '{"event":"forged"}'), false);
});

// V-18: an expired token is rejected (bounds the replay window).
test('verifyLiveKitSignature rejects an expired token', () => {
  const token = signToken(SECRET, { sha256: bodyHash(BODY), exp: Math.floor(Date.now() / 1000) - 10 });
  assert.equal(verifyLiveKitSignature(SECRET, `Bearer ${token}`, BODY), false);
});

// V-18: a well-signed token missing the body-hash / exp claims is rejected.
test('verifyLiveKitSignature rejects a token missing sha256/exp claims', () => {
  assert.equal(verifyLiveKitSignature(SECRET, `Bearer ${signToken(SECRET, {})}`, BODY), false);
  assert.equal(verifyLiveKitSignature(SECRET, `Bearer ${signToken(SECRET, { exp: future() })}`, BODY), false);
  assert.equal(verifyLiveKitSignature(SECRET, `Bearer ${signToken(SECRET, { sha256: bodyHash(BODY) })}`, BODY), false);
});

test('verifyLiveKitSignature rejects a non-Bearer / malformed header', () => {
  assert.equal(verifyLiveKitSignature(SECRET, '', BODY), false);
  assert.equal(verifyLiveKitSignature(SECRET, 'Bearer not.a.jwt.too.many', BODY), false);
  assert.equal(verifyLiveKitSignature(SECRET, 'Basic xxx', BODY), false);
});

test('classifyLiveKitEvent maps presence events → mention', () => {
  assert.deepEqual(classifyLiveKitEvent({ event: 'room_started' }), {
    class: 'mention',
    reason: 'livekit:room_started',
  });
  assert.deepEqual(classifyLiveKitEvent({ event: 'participant_joined' }), {
    class: 'mention',
    reason: 'livekit:participant_joined',
  });
});

test('classifyLiveKitEvent maps teardown events → routine', () => {
  assert.deepEqual(classifyLiveKitEvent({ event: 'room_finished' }), {
    class: 'routine',
    reason: 'livekit:room_finished',
  });
  assert.deepEqual(classifyLiveKitEvent({ event: 'participant_left' }), {
    class: 'routine',
    reason: 'livekit:participant_left',
  });
});

test('classifyLiveKitEvent maps unknown events → routine (unmapped)', () => {
  assert.deepEqual(classifyLiveKitEvent({ event: 'track_published' }), {
    class: 'routine',
    reason: 'livekit:unmapped:track_published',
  });
});
