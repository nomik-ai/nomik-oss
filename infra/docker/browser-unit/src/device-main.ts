// DEVICE-MODE unit entrypoint (BROWSER-EXTENSION-RELAY §3). Started with MODE=device.
//
// Unlike the cloud entrypoint (index.ts), this launches NO Chrome and NO ForwardProxy: on the
// device path the browser is the USER'S own, reached through the relay. Nothing untrusted runs in
// this process, so there is nothing here to gVisor-isolate — it is just the Policy Broker speaking
// to the user's browser over an authenticated tunnel. The agent connects to the broker on the same
// port and speaks the same protocol as the cloud path; it cannot tell the difference.
//
// index.ts (the cloud path) is intentionally left untouched — the two modes are separate
// entrypoints, so the proven cloud path carries zero regression risk from device support.

import { PolicyBroker } from './broker.js';
import { TokenStore } from './tokens.js';
import { AutoApproveGate, HttpGate } from './gate.js';
import { HttpCaptureSink } from './capture.js';
import { ExtensionRelayCdp } from './extension-relay.js';
import type { CaptureSink, Gate } from './types.js';

const PORT = Number(process.env.UNIT_PORT || 9300);

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`[browser-unit:device] missing required env ${name}`);
  return v;
}

// Same gate wiring as the cloud path: the human approval call to runtime-api. Absent GATE_URL /
// GATE_TOKEN we fall back to AUTO-APPROVE (dev/test only) — loud, never in production.
function buildGate(): Gate {
  const url = process.env.GATE_URL;
  const token = process.env.GATE_TOKEN;
  if (url && token) return new HttpGate(url, token);
  console.warn('[browser-unit:device] WARNING: no GATE_URL/GATE_TOKEN — using AUTO-APPROVE gate (dev/test only).');
  return new AutoApproveGate();
}

// Out-of-band capture sink (T1.1): present only when runtime-api injected CAPTURE_URL + GATE_TOKEN.
function buildCaptureSink(): CaptureSink | undefined {
  const url = process.env.CAPTURE_URL;
  const token = process.env.GATE_TOKEN;
  if (url && token) return new HttpCaptureSink(url, token);
  return undefined;
}

async function main(): Promise<void> {
  const cdp = new ExtensionRelayCdp({
    relayUrl: required('RELAY_URL'),
    pairingCode: required('PAIRING_CODE'),
    relayToken: required('RELAY_TOKEN'),
    // The pairing code is single-use: once the tunnel dies this process can never serve again.
    // Exit cleanly so the container STOPS — a running husk would be "reused" by the next ensure
    // and silently never bridge (the new pairing's code isn't ours).
    onTunnelClosed: () => {
      console.log('[browser-unit:device] tunnel closed after pairing — exiting so the next ensure re-pairs fresh');
      process.exit(0);
    },
  });
  // Resolves only once the user accepts the pairing in the extension popup.
  await cdp.connect();

  const broker = new PolicyBroker(cdp, { gate: buildGate(), tokens: new TokenStore(), sink: buildCaptureSink() });
  const port = await broker.start(PORT);

  // runtime-api greps this line (same contract as the cloud path) to learn the broker port.
  console.log(`UNIT-READY mode=device port=${port} relay=${process.env.RELAY_URL}`);

  const shutdown = (): void => {
    try { broker.close(); } catch { /* */ }
    try { cdp.close(); } catch { /* */ }
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  await new Promise<never>(() => { /* run until killed */ });
}

void main().catch((err: unknown) => {
  // Pairing that ends without a user accept (declined / 120s TTL / device went offline) is an
  // EXPECTED lifecycle end, not a fault — exit 0 with a clean line so ops never chases a ghost
  // "Exited (1)". Anything else is a genuine boot failure.
  const msg = err instanceof Error ? err.message : String(err);
  if (/pairing|peer closed|tunnel closed/i.test(msg)) {
    console.log(`[browser-unit:device] ended without pairing: ${msg}`);
    process.exit(0);
  }
  console.error('[browser-unit:device] fatal:', err);
  process.exit(1);
});
