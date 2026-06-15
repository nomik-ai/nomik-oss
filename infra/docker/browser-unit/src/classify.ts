import type { CommandClass } from './types.js';

// CDP command classification for the Policy Broker.
//   read      -> forwarded to Chrome with no approval
//   write     -> forwarded ONLY with a valid, single-use, node-bound gate token
//   dangerous -> always rejected for an agent (arbitrary JS, network control, etc.)
//
// Conservative default: an UNKNOWN method is treated as a write (must be approved),
// never silently forwarded. This is the heart of F1 — the gate is not bypassable by
// reaching for an un-enumerated command.

const DANGEROUS = new Set<string>([
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'Runtime.compileScript',
  'Runtime.runScript',
  'Page.addScriptToEvaluateOnNewDocument',
  'Page.setBypassCSP',
  'Page.setDownloadBehavior',
  'Storage.clearDataForOrigin',
  'Input.dispatchDragEvent',
]);

// The whole Network. and Fetch. domains are dangerous: Network.enable streams *ExtraInfo events that
// carry raw Cookie / Set-Cookie headers (cookie exfiltration), and request interception lets the agent
// rewrite traffic. The agent never needs the raw network domain — it reads via DOM/Page/Accessibility.
// (Browser./Target./Security. are full-browser / target / cert scope — also off-limits.)
const DANGEROUS_PREFIX = ['Browser.', 'Target.', 'Security.', 'Fetch.', 'Network.'];

const WRITE = new Set<string>([
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  'Input.dispatchTouchEvent',
  'DOM.setAttributeValue',
  'DOM.setOuterHTML',
  'DOM.removeNode',
  'Page.navigate',
]);

const READ_EXACT = new Set<string>([
  'DOM.getDocument', 'DOM.querySelector', 'DOM.querySelectorAll', 'DOM.describeNode',
  'DOM.getBoxModel', 'DOM.getContentQuads', 'DOM.getOuterHTML', 'DOM.getNodeForLocation',
  'DOM.resolveNode', 'DOM.getAttributes', 'DOM.requestNode',
  'Page.captureScreenshot', 'Page.getLayoutMetrics', 'Page.getFrameTree',
  'Runtime.getProperties',
  'Accessibility.getFullAXTree', 'Accessibility.getAXNodeAndAncestors',
]);

export function classify(method: string): CommandClass {
  if (DANGEROUS.has(method)) return 'dangerous';
  for (const p of DANGEROUS_PREFIX) if (method.startsWith(p)) return 'dangerous';
  if (WRITE.has(method)) return 'write';
  if (READ_EXACT.has(method)) return 'read';
  // Domain bring-up/teardown is harmless plumbing.
  if (method.endsWith('.enable') || method.endsWith('.disable')) return 'read';
  // Unknown -> conservative: require approval.
  return 'write';
}
