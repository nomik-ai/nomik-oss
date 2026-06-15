// The browser UNIT entrypoint: launch headless Chrome behind a forced egress proxy
// (CDP loopback-only) + start the Policy Broker as the ONLY externally-reachable
// surface. This is what runs per-agent inside the gVisor-wrapped container. The agent
// connects to the broker port; it never reaches Chrome's CDP directly, and Chrome can
// only reach the network through the proxy (which always blocks SSRF/metadata/private
// IPs, even before any per-task allowlist lock).
import { launchChrome } from './chrome.js';
import { CdpConnection } from './cdp.js';
import { PolicyBroker } from './broker.js';
import { TokenStore } from './tokens.js';
import { AutoApproveGate, HttpGate } from './gate.js';
import { HttpCaptureSink } from './capture.js';
import { EgressPolicy } from './egress.js';
import { ForwardProxy } from './proxy.js';
import type { CaptureSink, Gate } from './types.js';

const PORT = Number(process.env.UNIT_PORT || 9300);

function buildGate(): Gate {
  const url = process.env.GATE_URL;
  const token = process.env.GATE_TOKEN;
  if (url && token) return new HttpGate(url, token);
  console.warn('[browser-unit] WARNING: no GATE_URL/GATE_TOKEN — using AUTO-APPROVE gate (dev/test only). Every action is approved.');
  return new AutoApproveGate();
}

// The out-of-band capture channel (T1.1): present only when runtime-api injected a
// CAPTURE_URL + the per-session GATE_TOKEN. Absent in dev/test → capture fails closed
// (the broker returns "capture sink not configured"; no secret is ever read or returned).
function buildCaptureSink(): CaptureSink | undefined {
  const url = process.env.CAPTURE_URL;
  const token = process.env.GATE_TOKEN;
  if (url && token) return new HttpCaptureSink(url, token);
  return undefined;
}

async function main(): Promise<void> {
  const egress = new EgressPolicy({ allowlist: null }); // OPEN; SSRF/metadata block always on
  const proxy = new ForwardProxy(egress);
  const proxyPort = await proxy.start(0);

  const chrome = await launchChrome({ proxyServer: `http://127.0.0.1:${proxyPort}` });
  const cdp = new CdpConnection(chrome.pageWsUrl);
  await cdp.connect();

  const broker = new PolicyBroker(cdp, { gate: buildGate(), tokens: new TokenStore(), sink: buildCaptureSink() });
  const port = await broker.start(PORT);

  if (process.env.START_URL) {
    await cdp.send('Page.navigate', { url: process.env.START_URL }).catch(() => {});
  }

  // runtime-api greps this line to learn the broker port.
  console.log(`UNIT-READY port=${port} chrome=${chrome.chromePath} proxy=${proxyPort}`);

  const shutdown = (): void => {
    try { broker.close(); } catch { /* */ }
    try { cdp.close(); } catch { /* */ }
    try { proxy.close(); } catch { /* */ }
    try { chrome.kill(); } catch { /* */ }
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  await new Promise<never>(() => { /* run until killed */ });
}

void main().catch((err: unknown) => { console.error('[browser-unit] fatal:', err); process.exit(1); });
