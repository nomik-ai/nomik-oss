#!/usr/bin/env -S npx tsx --test
// workspaces-api Oracle token-quota metering (DEEP-AUDIT-2026-06-15 §re-verify, FULLSTACK P0-2). The
// free-tier hard cap reads oracle_quota.tokens_used >= hard_cap, but NOTHING ever incremented
// tokens_used (incrementTokens had zero callers) → unlimited Nomik-hosted inference on free tier.
// CostModule now meters managed-mode turns; this locks the pure decision of HOW MANY tokens to charge:
// managed-mode billable tokens on a FRESH insert only; 0 for BYOK/local, a deduped redelivery, or a
// zero-token turn. Pure, no DB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { managedQuotaDelta } from '../src/modules/cost/application/CostModule';

test('a fresh managed turn charges input+output tokens', () => {
  assert.equal(managedQuotaDelta({ mode: 'managed', tokensInput: 100, tokensOutput: 50 }, true), 150);
  assert.equal(managedQuotaDelta({ mode: 'managed', tokensInput: 4000, tokensOutput: 0 }, true), 4000);
});

test('BYOK / local turns are the customer\'s own spend → never charged to the Oracle quota', () => {
  assert.equal(managedQuotaDelta({ mode: 'byok', tokensInput: 100, tokensOutput: 50 }, true), 0);
  assert.equal(managedQuotaDelta({ mode: 'local', tokensInput: 100, tokensOutput: 50 }, true), 0);
});

test('a deduped redelivery (inserted=false) must not double-count', () => {
  assert.equal(managedQuotaDelta({ mode: 'managed', tokensInput: 100, tokensOutput: 50 }, false), 0);
});

test('a zero-token managed turn charges nothing', () => {
  assert.equal(managedQuotaDelta({ mode: 'managed', tokensInput: 0, tokensOutput: 0 }, true), 0);
  assert.equal(managedQuotaDelta({ mode: 'managed' }, true), 0);
});
