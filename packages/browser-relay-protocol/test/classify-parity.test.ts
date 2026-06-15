// Deny-list DRIFT GUARD (BROWSER-EXTENSION-RELAY §6, D-BXR-2).
//
// classifyCdp is enforced TWICE — server-side in the broker (infra/docker/browser-unit/src/classify.ts)
// and on-device in the extension (this package's src/classify.ts). The browser-unit is a standalone
// Docker package that can't import this workspace package, so the deny-list necessarily exists in two
// files. This test makes them PROVABLY identical: any divergence in the dangerous/write/read sets fails
// CI, so the "doubled enforcement" guarantee can never silently weaken. One behavioral contract, pinned.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyCdp,
  DANGEROUS_METHODS,
  WRITE_METHODS,
  READ_METHODS,
  DANGEROUS_PREFIXES,
} from '../src/classify.js';
// The OTHER copy — the server broker's. Type-only `./types.js` import inside is erased by tsx at runtime.
import { classify } from '../../../infra/docker/browser-unit/src/classify.js';

// The full method universe both files know about, plus prefix probes, enable/disable plumbing, and
// unknowns — so parity is checked across every classification branch, not just the happy path.
const METHODS: string[] = [
  ...DANGEROUS_METHODS,
  ...WRITE_METHODS,
  ...READ_METHODS,
  // dangerous-prefix probes
  'Browser.close',
  'Target.createTarget',
  'Security.disable',
  'Fetch.fulfillRequest',
  // domain bring-up/teardown plumbing (classified read)
  'Network.enable',
  'Runtime.disable',
  'Page.enable',
  // unknown → conservative write
  'Some.unknownMethod',
  'DOM.totallyMadeUp',
  'Animation.setPlaybackRate',
];

test('protocol classifyCdp matches the broker classify for every method (no deny-list drift)', () => {
  for (const method of METHODS) {
    assert.equal(
      classifyCdp(method),
      classify(method),
      `deny-list DRIFT on "${method}": protocol=${classifyCdp(method)} broker=${classify(method)}`,
    );
  }
});

test('every dangerous prefix is honored identically', () => {
  for (const prefix of DANGEROUS_PREFIXES) {
    const probe = `${prefix}somethingArbitrary`;
    assert.equal(classifyCdp(probe), 'dangerous', `protocol failed to block ${probe}`);
    assert.equal(classify(probe), 'dangerous', `broker failed to block ${probe}`);
  }
});

test('the canonical dangerous singletons stay blocked on both sides', () => {
  for (const method of ['Runtime.evaluate', 'Input.dispatchDragEvent', 'Page.setBypassCSP', 'Fetch.enable']) {
    assert.equal(classifyCdp(method), 'dangerous');
    assert.equal(classify(method), 'dangerous');
  }
});
