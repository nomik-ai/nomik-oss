#!/usr/bin/env node
// OracleAutoStart cookie-forwarding test.
//
// Covers the BFF (topology B2) gap that left every cookie-session user
// stranded after workspace-create: the auto-start path required
// `Authorization: Bearer …` and never fired when the session lived in
// HttpOnly cookies. OracleAutoStart now accepts a `userCookieHeader` and
// forwards it; this test pins each branch:
//
//   T1 — Bearer-only callers still send Authorization (legacy path).
//   T2 — Cookie-only callers (the new BFF case) send Cookie, NO Authorization.
//   T3 — Both provided → both forwarded (defensive case).
//   T4 — Neither provided → CreateWorkspaceUseCase's caller-side guard
//        means startAsync still attempts the call (it doesn't gate itself);
//        verify the request fires without auth headers (boundary, not
//        OracleAutoStart's contract — but the assertion locks behavior).
//
// No HTTP boot. Stubs global fetch to capture the outbound request.
//
// Run: tsx --test test/oracle-autostart-cookie-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, transports } from 'winston';
import { OracleAutoStart } from '../src/infrastructure/http/OracleAutoStart';

const silentLogger = createLogger({ silent: true, transports: [new transports.Console({ silent: true })] });

function stubFetch() {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ ok: true }), {
      status: 202,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return {
    calls,
    restore() { globalThis.fetch = original; },
  };
}

const COMMON = {
  workspaceId: '11111111-1111-1111-1111-111111111111',
  oracleAgentId: '22222222-2222-2222-2222-222222222222',
};

test('T1 — Bearer-only: outgoing request carries Authorization, no Cookie', async () => {
  const { calls, restore } = stubFetch();
  try {
    const helper = new OracleAutoStart(silentLogger);
    await helper.startAsync({
      ...COMMON,
      userAuthorizationHeader: 'Bearer ey.test.bearer',
    });
    assert.equal(calls.length, 1);
    const headers = calls[0].init.headers;
    assert.equal(headers.Authorization, 'Bearer ey.test.bearer');
    assert.equal(headers.Cookie, undefined);
    assert.equal(headers['X-Workspace-Id'], COMMON.workspaceId);
  } finally {
    restore();
  }
});

test('T2 — Cookie-only (BFF): outgoing request carries Cookie, no Authorization', async () => {
  const { calls, restore } = stubFetch();
  try {
    const helper = new OracleAutoStart(silentLogger);
    await helper.startAsync({
      ...COMMON,
      userCookieHeader: 'aw_at=ey.test.access; aw_rt=ey.test.refresh',
    });
    assert.equal(calls.length, 1);
    const headers = calls[0].init.headers;
    assert.equal(headers.Cookie, 'aw_at=ey.test.access; aw_rt=ey.test.refresh');
    assert.equal(headers.Authorization, undefined);
    assert.equal(headers['X-Workspace-Id'], COMMON.workspaceId);
  } finally {
    restore();
  }
});

test('T3 — Both Bearer + Cookie: both forwarded verbatim', async () => {
  const { calls, restore } = stubFetch();
  try {
    const helper = new OracleAutoStart(silentLogger);
    await helper.startAsync({
      ...COMMON,
      userAuthorizationHeader: 'Bearer ey.test.bearer',
      userCookieHeader: 'aw_at=ey.test.access',
    });
    assert.equal(calls.length, 1);
    const headers = calls[0].init.headers;
    assert.equal(headers.Authorization, 'Bearer ey.test.bearer');
    assert.equal(headers.Cookie, 'aw_at=ey.test.access');
  } finally {
    restore();
  }
});

test('T4 — neither auth provided: request still fires (no headers omitted by guard)', async () => {
  const { calls, restore } = stubFetch();
  try {
    const helper = new OracleAutoStart(silentLogger);
    await helper.startAsync({ ...COMMON });
    assert.equal(calls.length, 1);
    const headers = calls[0].init.headers;
    assert.equal(headers.Authorization, undefined);
    assert.equal(headers.Cookie, undefined);
    // Workspace context still attached so agents-api can scope the call.
    assert.equal(headers['X-Workspace-Id'], COMMON.workspaceId);
  } finally {
    restore();
  }
});

test('T5 — POSTs JSON body + targets the agents-api start endpoint', async () => {
  const { calls, restore } = stubFetch();
  try {
    const helper = new OracleAutoStart(silentLogger);
    await helper.startAsync({
      ...COMMON,
      userCookieHeader: 'aw_at=stub',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.method, 'POST');
    assert.match(
      calls[0].url,
      new RegExp(`/v1/agents/${COMMON.oracleAgentId}/start$`),
    );
    assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
    assert.equal(typeof calls[0].init.body, 'string');
  } finally {
    restore();
  }
});
