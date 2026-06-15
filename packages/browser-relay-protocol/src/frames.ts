// BROWSER-EXTENSION-RELAY — the RelayFrame wire union (BROWSER-EXTENSION-RELAY §4).
//
// All frames are JSON. The runtime-api rendezvous bridges them BLIND — it authenticates
// the endpoints and matches the pairing, but never parses CDP (it cannot, by design, be a
// second policy point; policy lives in the broker + on-device classify). Validation here is
// hand-rolled and dependency-free so the same code runs in a browser service worker and in
// Node with zero install footprint.

import { RELAY_PROTOCOL_VERSION } from './constants.js';

export type EndpointRole = 'device' | 'unit';

/** First frame after the authenticated WS upgrade — identifies which end this is. */
export interface HelloFrame {
  t: 'hello';
  role: EndpointRole;
  v: number;
  /** Stable per-install id for the extension (audit + multi-device disambiguation). */
  deviceId?: string;
  ua?: string;
}

/** relay → device: an agent wants to drive this browser. The popup renders consent from this. */
export interface PairRequestFrame {
  t: 'pair_request';
  pairingCode: string;
  agent: { id: string; name: string };
  /** Origins the agent may touch this session (e.g. ['https://app.stripe.com']). */
  allowlist: string[];
  scopes?: string[];
}

/** device → relay: the user accepted or rejected the pairing in the popup. */
export interface PairDecisionFrame {
  t: 'pair_decision';
  pairingCode: string;
  accept: boolean;
}

/** device → relay: a freshly-minted access token to extend the OPEN socket's auth horizon in
 *  place (G-SM-5 without the drop). The rendezvous re-verifies it exactly like the upgrade
 *  (signature, revocation, same user) and updates the expiry guard's context — so a healthy
 *  extension that renews proactively never hits the 4401 close, even mid-drive. Consumed by
 *  the relay; never forwarded to the unit. */
export interface AuthFrame {
  t: 'auth';
  token: string;
}

/** relay → device: this pairing is no longer decidable (accepted on another device, rejected,
 *  or expired) — clear the consent card. Connection-scoped `bye` is NOT used for this: the
 *  device socket itself stays healthy. */
export interface PairCancelFrame {
  t: 'pair_cancel';
  pairingCode: string;
}

/** relay → both: the tunnel is live. */
export interface PairedFrame {
  t: 'paired';
  sessionId: string;
}

/** unit → device: a single CDP command the broker already classified + gated. */
export interface CdpCmdFrame {
  t: 'cdp_cmd';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

/** device → unit: the result (or error) for a `cdp_cmd` id. */
export interface CdpResFrame {
  t: 'cdp_res';
  id: number;
  result?: unknown;
  error?: { message: string };
}

/** device → unit: a CDP protocol event (`chrome.debugger.onEvent`). */
export interface CdpEvtFrame {
  t: 'cdp_evt';
  method: string;
  params?: unknown;
}

/** unit → device: switch the attached tab to a (allowlisted) target before driving it. */
export interface AttachFrame {
  t: 'attach';
  target: { url: string };
}

/** device → unit: the debugger detached (user navigated off the allowlist, closed the tab, hit Stop). */
export interface DetachedFrame {
  t: 'detached';
  reason: string;
}

export interface PingFrame { t: 'ping' }
export interface PongFrame { t: 'pong' }
export interface ByeFrame { t: 'bye'; reason: string }

export type RelayFrame =
  | HelloFrame
  | PairRequestFrame
  | PairDecisionFrame
  | PairCancelFrame
  | AuthFrame
  | PairedFrame
  | CdpCmdFrame
  | CdpResFrame
  | CdpEvtFrame
  | AttachFrame
  | DetachedFrame
  | PingFrame
  | PongFrame
  | ByeFrame;

export type RelayFrameType = RelayFrame['t'];

// ── validation ──────────────────────────────────────────────────────────────────────────

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null;
}
function isStr(x: unknown): x is string {
  return typeof x === 'string';
}
function isStrArray(x: unknown): x is string[] {
  return Array.isArray(x) && x.every(isStr);
}

/** Structural validation of a parsed object as a RelayFrame. Strict on the security-critical
 *  fields (the discriminant, `cdp_cmd.method`, `pair_decision.accept`), permissive on opaque
 *  CDP payloads (`params`/`result`) which are forwarded verbatim. */
export function isRelayFrame(x: unknown): x is RelayFrame {
  if (!isObj(x) || !isStr(x.t)) return false;
  switch (x.t) {
    case 'hello':
      return (x.role === 'device' || x.role === 'unit') && typeof x.v === 'number';
    case 'pair_request':
      return isStr(x.pairingCode) && isObj(x.agent) && isStr(x.agent.id) && isStr(x.agent.name) && isStrArray(x.allowlist);
    case 'pair_decision':
      return isStr(x.pairingCode) && typeof x.accept === 'boolean';
    case 'auth':
      return isStr(x.token);
    case 'pair_cancel':
      return isStr(x.pairingCode);
    case 'paired':
      return isStr(x.sessionId);
    case 'cdp_cmd':
      return typeof x.id === 'number' && isStr(x.method);
    case 'cdp_res':
      return typeof x.id === 'number';
    case 'cdp_evt':
      return isStr(x.method);
    case 'attach':
      return isObj(x.target) && isStr(x.target.url);
    case 'detached':
      return isStr(x.reason);
    case 'ping':
    case 'pong':
      return true;
    case 'bye':
      return isStr(x.reason);
    default:
      return false;
  }
}

/** Parse a raw WS message into a validated RelayFrame, or null if malformed/unknown. Never throws.
 *  Callers pass a UTF-8 string — the WS layer (Node `ws` → `data.toString()`, browser `WebSocket`
 *  text frame → `event.data`) owns the bytes→string step so this module stays environment-agnostic. */
export function parseFrame(raw: string): RelayFrame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return isRelayFrame(parsed) ? parsed : null;
}

export function encodeFrame(frame: RelayFrame): string {
  return JSON.stringify(frame);
}

export function hello(role: EndpointRole, extra: Omit<HelloFrame, 't' | 'role' | 'v'> = {}): HelloFrame {
  return { t: 'hello', role, v: RELAY_PROTOCOL_VERSION, ...extra };
}
