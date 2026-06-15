// CDP command classification — the SHARED deny-list (BROWSER-EXTENSION-RELAY §6, D-BXR-2).
//
// This is byte-for-byte the same policy as the server broker's
// `infra/docker/browser-unit/src/classify.ts`. It is duplicated here ON PURPOSE so the
// extension can enforce it INDEPENDENTLY inside the user's browser: even if the relay or
// the device-mode unit were compromised, a `dangerous` command can never reach the user's
// `chrome.debugger`. The on-device classify is the user's last line of defense.
//
//   read      -> forwarded with no approval
//   write     -> forwarded ONLY behind the broker's single-use, node-bound gate token
//   dangerous -> ALWAYS rejected (arbitrary JS, network control, target/browser scope)
//
// Conservative default: an UNKNOWN method is treated as a write (must be approved), never
// silently forwarded — the gate is not bypassable by reaching for an un-enumerated command.

export type CommandClass = 'read' | 'write' | 'dangerous';

export const DANGEROUS_METHODS: ReadonlySet<string> = new Set<string>([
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
export const DANGEROUS_PREFIXES: readonly string[] = ['Browser.', 'Target.', 'Security.', 'Fetch.', 'Network.'];

export const WRITE_METHODS: ReadonlySet<string> = new Set<string>([
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  'Input.dispatchTouchEvent',
  'DOM.setAttributeValue',
  'DOM.setOuterHTML',
  'DOM.removeNode',
  'Page.navigate',
]);

export const READ_METHODS: ReadonlySet<string> = new Set<string>([
  'DOM.getDocument', 'DOM.querySelector', 'DOM.querySelectorAll', 'DOM.describeNode',
  'DOM.getBoxModel', 'DOM.getContentQuads', 'DOM.getOuterHTML', 'DOM.getNodeForLocation',
  'DOM.resolveNode', 'DOM.getAttributes', 'DOM.requestNode',
  'Page.captureScreenshot', 'Page.getLayoutMetrics', 'Page.getFrameTree',
  'Runtime.getProperties',
  'Accessibility.getFullAXTree', 'Accessibility.getAXNodeAndAncestors',
]);

export function classifyCdp(method: string): CommandClass {
  if (DANGEROUS_METHODS.has(method)) return 'dangerous';
  for (const p of DANGEROUS_PREFIXES) if (method.startsWith(p)) return 'dangerous';
  if (WRITE_METHODS.has(method)) return 'write';
  if (READ_METHODS.has(method)) return 'read';
  // Domain bring-up/teardown is harmless plumbing.
  if (method.endsWith('.enable') || method.endsWith('.disable')) return 'read';
  // Unknown -> conservative: require approval.
  return 'write';
}

/** True iff this method must NEVER be dispatched to a browser, on either side of the relay. */
export function isDangerousCdp(method: string): boolean {
  return classifyCdp(method) === 'dangerous';
}
