import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify } from '../src/classify.js';

test('reads are forwarded without approval', () => {
  for (const m of ['DOM.getDocument', 'DOM.querySelector', 'Page.captureScreenshot', 'Accessibility.getFullAXTree']) {
    assert.equal(classify(m), 'read', m);
  }
});

test('arbitrary-JS / network-control commands are dangerous (never permitted)', () => {
  for (const m of ['Runtime.evaluate', 'Runtime.callFunctionOn', 'Page.addScriptToEvaluateOnNewDocument',
    'Network.setRequestInterception', 'Fetch.enable', 'Page.setDownloadBehavior']) {
    assert.equal(classify(m), 'dangerous', m);
  }
});

test('dangerous prefixes (Browser./Target./Security./Fetch.) are dangerous', () => {
  for (const m of ['Browser.close', 'Target.createTarget', 'Security.disable', 'Fetch.continueRequest']) {
    assert.equal(classify(m), 'dangerous', m);
  }
});

test('input/DOM mutations are writes (need a gate token)', () => {
  for (const m of ['Input.dispatchMouseEvent', 'Input.insertText', 'DOM.setOuterHTML', 'Page.navigate']) {
    assert.equal(classify(m), 'write', m);
  }
});

test('domain enable/disable is harmless plumbing (read)', () => {
  assert.equal(classify('DOM.enable'), 'read');
  assert.equal(classify('Page.disable'), 'read');
});

test('an UNKNOWN method defaults to write (fail-closed, not silently forwarded)', () => {
  assert.equal(classify('Some.futureCommand'), 'write');
  assert.equal(classify('totally.madeUp'), 'write');
});
