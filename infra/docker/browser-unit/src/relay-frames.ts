// Minimal LOCAL mirror of the RelayFrame wire contract for the device-mode unit.
//
// The canonical source is `@nomik/browser-relay-protocol` (packages/browser-relay-protocol),
// used by the extension + runtime-api. The browser-unit is a STANDALONE Docker package (not a
// pnpm-workspace member, only depends on `ws`), so it cannot import the workspace package — it
// mirrors only the subset of frames the UNIT end produces/consumes. Keep in sync with the
// canonical union if the protocol changes (the wire is simple, deliberately).

export type UnitFrame =
  | { t: 'hello'; role: 'unit'; v: number; deviceId?: string }
  | { t: 'paired'; sessionId: string }
  | { t: 'cdp_cmd'; id: number; method: string; params?: Record<string, unknown> }
  | { t: 'cdp_res'; id: number; result?: unknown; error?: { message: string } }
  | { t: 'cdp_evt'; method: string; params?: unknown }
  | { t: 'ping' }
  | { t: 'pong' }
  | { t: 'bye'; reason: string };

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null;
}

/** Parse + structurally validate an inbound frame. Never throws; returns null on garbage. */
export function parseUnitFrame(raw: string): UnitFrame | null {
  let x: unknown;
  try {
    x = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(x) || typeof x.t !== 'string') return null;
  switch (x.t) {
    case 'paired':
      return typeof x.sessionId === 'string' ? (x as UnitFrame) : null;
    case 'cdp_res':
      return typeof x.id === 'number' ? (x as UnitFrame) : null;
    case 'cdp_evt':
      return typeof x.method === 'string' ? (x as UnitFrame) : null;
    case 'ping':
    case 'pong':
      return x as UnitFrame;
    case 'bye':
      return typeof x.reason === 'string' ? (x as UnitFrame) : null;
    default:
      return null; // hello/cdp_cmd are produced BY the unit, never received
  }
}

export function encodeUnitFrame(f: UnitFrame): string {
  return JSON.stringify(f);
}
