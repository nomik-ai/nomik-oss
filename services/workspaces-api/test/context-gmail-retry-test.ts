// test:context-gmail-retry — the sweep must SURVIVE Gmail's "Queries per minute per user" quota (429),
// not hard-fail the whole scan. Proves: isRetryableGmailError classifies rate/quota/5xx (but NOT auth/404),
// and withGmailRetry backs off + retries a transient 429 to success while giving up on a real 403 denial.
// Hermetic — baseMs:0 so it never actually waits; no network.
//
//   tsx test/context-gmail-retry-test.ts

import { isRetryableGmailError, withGmailRetry } from '../src/modules/context/infrastructure/GmailConnectorSource';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); }
};

// ── classification ──
console.log('\n# isRetryableGmailError — rate/quota/5xx retry; auth/not-found do not');
ok(isRetryableGmailError({ code: 429 }), '429 (rateLimitExceeded) is retryable');
ok(isRetryableGmailError({ response: { status: 429 } }), '429 via response.status is retryable');
ok(isRetryableGmailError({ response: { status: 503 } }), '5xx is retryable');
ok(isRetryableGmailError({ response: { status: 403, data: { error: { errors: [{ reason: 'userRateLimitExceeded' }] } } } }), 'a 403 USER-RATE-LIMIT is retryable');
ok(isRetryableGmailError({ message: "Quota exceeded for quota metric 'Queries' and limit 'Queries per minute per user'" }), 'the real per-minute quota message (no status) is retryable');
ok(!isRetryableGmailError({ response: { status: 403, data: { error: { errors: [{ reason: 'insufficientPermissions' }] } } } }), 'a 403 PERMISSION denial is NOT retryable (no infinite retry on auth)');
ok(!isRetryableGmailError({ response: { status: 404 } }), '404 is NOT retryable');
ok(!isRetryableGmailError({ response: { status: 401 } }), '401 (auth) is NOT retryable');

// ── retry loop ──
void (async () => {
  console.log('\n# withGmailRetry — rides out a transient 429, gives up on a denial');
  let calls = 0;
  const flaky = async (): Promise<string> => { calls += 1; if (calls < 3) throw { response: { status: 429 } }; return 'ok'; };
  const r = await withGmailRetry(flaky, { tries: 6, baseMs: 0 });
  ok(r === 'ok' && calls === 3, 'a 429 that clears on the 3rd try → success (the sweep survives the quota)', `calls=${calls}`);

  let denialCalls = 0;
  let threw = false;
  try { await withGmailRetry(async () => { denialCalls += 1; throw { response: { status: 403, data: { error: { errors: [{ reason: 'insufficientPermissions' }] } } } }; }, { tries: 6, baseMs: 0 }); }
  catch { threw = true; }
  ok(threw && denialCalls === 1, 'a permission denial throws immediately (NOT retried)', `calls=${denialCalls}`);

  let exhaustCalls = 0;
  let exhausted = false;
  try { await withGmailRetry(async () => { exhaustCalls += 1; throw { code: 429 }; }, { tries: 3, baseMs: 0 }); }
  catch { exhausted = true; }
  ok(exhausted && exhaustCalls === 3, 'a persistent 429 gives up after `tries` (bounded, never infinite)', `calls=${exhaustCalls}`);

  console.log(`\n# results: ${pass} pass, ${fail} fail`);
  process.exit(fail > 0 ? 1 : 0);
})();
