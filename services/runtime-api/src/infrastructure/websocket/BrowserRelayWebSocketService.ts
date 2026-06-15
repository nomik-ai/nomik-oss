// 🟡 INFRASTRUCTURE LAYER — Browser Extension Relay rendezvous (BROWSER-EXTENSION-RELAY §3/§4).
//
// The reverse-tunnel meeting point for the device browser path. Two authenticated WebSockets meet
// here and are bridged BLIND:
//   • DEVICE end — the user's Nomik Bridge extension. Rides the normal user-JWT upgrade auth
//     (authorizeWsUpgrade), exactly like the terminal/events sockets. Path: /ws/browser-relay/device
//   • UNIT end — the device-mode browser unit runtime-api spawned. Authenticated by the short-lived
//     pairing code + relay token minted in requestPairing() (NOT a user JWT). Path: /ws/browser-relay/unit
//
// This service carries NO policy and never parses CDP. Policy lives in the broker (server-side, above
// the unit's ExtensionRelayCdp transport) and on-device (the extension's classifyCdp deny-list). The
// rendezvous only authenticates the endpoints, matches the pairing the user explicitly accepted, and
// pipes frames. It is deliberately incapable of being a second decision point.
//
// ── WIRING (server.ts) ──────────────────────────────────────────────────────────────────────────
// The unit path must be handled BEFORE authorizeWsUpgrade (it has no user JWT); the device path rides
// the existing post-auth dispatch. In server.ts `this.server.on('upgrade', …)`:
//
//   const url = new URL(request.url!, `http://${request.headers.host}`);
//   if (BrowserRelayWebSocketService.matchesUnitPath(url.pathname)) {        // ← before authorizeWsUpgrade
//     browserRelayWebSocketService.handleUnitUpgrade(request, socket, head);
//     return;
//   }
//   const ctx = await authorizeWsUpgrade(request, db);
//   …operatorContext.run(…, () => {
//     } else if (BrowserRelayWebSocketService.matchesDevicePath(url.pathname)) {
//       browserRelayWebSocketService.handleDeviceUpgrade(request, socket, head, ctx);
//   });
//
// Plus: bind in the DI container (TYPES.BrowserRelayWebSocketService), call .initialize(this.server),
// and from the agent's device-backend HTTP path call requestPairing() to mint {pairingCode, relayToken}
// then spawn the device-mode unit with RELAY_URL/PAIRING_CODE/RELAY_TOKEN (DockerContainerService,
// MODE=device).

import { randomUUID } from 'crypto';
import type { IncomingMessage } from 'http';
import { URL } from 'url';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { Server } from 'http';
import type { Duplex } from 'stream';
import { createLogger, getMembership, isRevoked, verifyJwt, type Database } from '@nomik/platform';
import type { WsUpgradeContext } from './upgradeAuth';
import { installWsExpiryGuard } from './installWsExpiryGuard';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'BrowserRelayWebSocketService' });

const DEVICE_PATH = '/ws/browser-relay/device';
const UNIT_PATH = '/ws/browser-relay/unit';
const PAIRING_TTL_MS = 120_000;

interface DeviceSession {
  ws: WebSocket;
  /** The human principal that owns this browser. The extension is the USER's, so it's keyed
   *  cross-workspace by principal — NOT by the workspace it happened to authenticate with. */
  principalId: string;
  userId: string;
  /** Wall-clock connect time — used only to report how long a flapping socket held before closing. */
  connectedAt: number;
  /** The pairing this device is currently bridged to (one active at a time). */
  activeCode?: string;
}

interface Pairing {
  code: string;
  relayToken: string;
  workspaceId: string;
  agent: { id: string; name: string };
  allowlist: string[];
  /** Every member device the consent card was broadcast to — any of them may decide. */
  candidates: Set<DeviceSession>;
  /** Bound on accept: the FIRST device to accept wins; the others get a pair_cancel. */
  device?: DeviceSession;
  accepted: boolean;
  unitWs?: WebSocket;
  createdAt: number;
  timer: ReturnType<typeof setTimeout>;
}

/** Minimal frame peek — we forward raw strings and only inspect the discriminant for the few control
 *  frames the rendezvous itself acts on. The full union lives in @nomik/browser-relay-protocol. */
function peek(raw: string): { t?: string; pairingCode?: string; accept?: boolean; token?: string } {
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    return {
      t: typeof o.t === 'string' ? o.t : undefined,
      pairingCode: typeof o.pairingCode === 'string' ? o.pairingCode : undefined,
      accept: typeof o.accept === 'boolean' ? o.accept : undefined,
      token: typeof o.token === 'string' ? o.token : undefined,
    };
  } catch {
    return {};
  }
}

export class BrowserRelayWebSocketService {
  private deviceWss?: WebSocketServer;
  private unitWss?: WebSocketServer;
  /** principalId → the user's live device sessions (their connected extensions). ONE extension serves
   *  ALL of that user's workspaces; the per-workspace fence is the membership check in requestPairing. */
  private readonly devices = new Map<string, Set<DeviceSession>>();
  private readonly pairings = new Map<string, Pairing>();

  constructor(private readonly db: Database) {}

  initialize(_server: Server): void {
    if (this.deviceWss) return;
    this.deviceWss = new WebSocketServer({ noServer: true });
    this.unitWss = new WebSocketServer({ noServer: true });
    logger.info('ws.browser-relay.initialized');
  }

  static matchesDevicePath(pathname: string): boolean {
    return pathname === DEVICE_PATH;
  }
  static matchesUnitPath(pathname: string): boolean {
    return pathname === UNIT_PATH;
  }

  // ── DEVICE end (user extension) — rides the standard user-JWT upgrade auth ──────────────────────

  handleDeviceUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, ctx: WsUpgradeContext): void {
    try {
      this.deviceWss?.handleUpgrade(request, socket, head, (ws) => {
        installWsExpiryGuard(ws, ctx);
        this.onDeviceConnected(ws, ctx);
      });
    } catch (err) {
      logger.error('ws.browser-relay.device.upgrade.error', { err: err instanceof Error ? err.message : String(err) });
      socket.destroy();
    }
  }

  private onDeviceConnected(ws: WebSocket, ctx: WsUpgradeContext): void {
    const session: DeviceSession = { ws, principalId: ctx.principalId, userId: ctx.userId ?? ctx.principalId, connectedAt: Date.now() };
    const set = this.devices.get(ctx.principalId) ?? new Set<DeviceSession>();
    set.add(session);
    this.devices.set(ctx.principalId, set);
    logger.info('ws.browser-relay.device.connected', {
      principalId: ctx.principalId,
      userId: session.userId,
      workspaceId: ctx.workspaceId,
      onlinePrincipals: this.devices.size,
    });

    ws.on('message', (data: RawData) => {
      const raw = data.toString();
      const f = peek(raw);
      if (f.t === 'pair_decision' && f.pairingCode) {
        this.onPairDecision(session, f.pairingCode, f.accept === true);
        return;
      }
      // In-place reauth: the extension renews its token BEFORE expiry so the expiry guard never
      // has to 4401 a healthy socket (which would tear down an active drive). Consumed here —
      // never forwarded to the unit.
      if (f.t === 'auth' && f.token) {
        void this.onDeviceReauth(ws, ctx, session, f.token);
        return;
      }
      // Bridged: forward device → unit verbatim (cdp_res / cdp_evt / pong / bye).
      const pairing = session.activeCode ? this.pairings.get(session.activeCode) : undefined;
      if (pairing?.unitWs?.readyState === WebSocket.OPEN) pairing.unitWs.send(raw);
    });
    ws.on('close', (code: number, reason: Buffer) => {
      // Log WHY a device dropped — a flapping extension (connect → close seconds later) is otherwise
      // invisible. 4401 = token expired/revoked (the expiry guard); 1006 = abnormal (network); 1000/1001
      // = clean. A tight connect→4401 loop means the extension can't refresh its token (re-sign-in needed).
      const heldMs = Date.now() - session.connectedAt;
      logger.info('ws.browser-relay.device.closed', {
        principalId: session.principalId,
        code,
        reason: reason?.toString() || undefined,
        heldMs,
      });
      this.onDeviceClosed(session);
    });
    ws.on('error', () => this.onDeviceClosed(session));
  }

  /** Verify a renewed token exactly like the upgrade did (signature + revocation + SAME user) and
   *  extend the expiry guard's horizon in place. Fail-CLOSED: any mismatch closes with 4401 so the
   *  client falls back to its refresh-and-redial path. */
  private async onDeviceReauth(ws: WebSocket, ctx: WsUpgradeContext, session: DeviceSession, token: string): Promise<void> {
    try {
      const claims = await verifyJwt(token);
      const sameUser = claims?.userId !== undefined && claims.userId === session.userId;
      if (!claims || !sameUser || (await isRevoked(claims.sessionId))) {
        logger.warn('ws.browser-relay.device.reauth.rejected', {
          principalId: session.principalId,
          reason: !claims ? 'invalid-token' : !sameUser ? 'user-mismatch' : 'revoked',
        });
        try { ws.close(4401, 'reauth rejected'); } catch { /* already closing */ }
        return;
      }
      // The expiry guard reads ctx.exp / ctx.sessionId on every tick — mutating the shared upgrade
      // context IS the renewal. No socket churn, no pairing teardown.
      ctx.exp = claims.exp;
      ctx.sessionId = claims.sessionId;
      logger.info('ws.browser-relay.device.reauthed', {
        principalId: session.principalId,
        expiresAt: claims.exp ? new Date(claims.exp * 1000).toISOString() : undefined,
      });
    } catch (err) {
      logger.warn('ws.browser-relay.device.reauth.error', { err: err instanceof Error ? err.message : String(err) });
      try { ws.close(4401, 'reauth rejected'); } catch { /* already closing */ }
    }
  }

  private onPairDecision(device: DeviceSession, code: string, accept: boolean): void {
    const pairing = this.pairings.get(code);
    // Only a device the card was broadcast to may decide, and only while unclaimed.
    if (!pairing || !pairing.candidates.has(device) || pairing.device) return;
    if (!accept) {
      this.dropPairing(code, 'rejected');
      return;
    }
    pairing.device = device; // first accept wins
    pairing.accepted = true;
    this.cancelOtherCandidates(pairing, device);
    logger.info('ws.browser-relay.pairing.accepted', { workspaceId: pairing.workspaceId });
    if (pairing.unitWs) this.bridge(pairing); // unit already dialed in (spawned before accept) → bridge now
  }

  /** Clear the consent card on every candidate that didn't win — pairing-scoped, the socket lives on. */
  private cancelOtherCandidates(pairing: Pairing, except?: DeviceSession): void {
    const cancel = JSON.stringify({ t: 'pair_cancel', pairingCode: pairing.code });
    for (const c of pairing.candidates) {
      if (c === except) continue;
      try { if (c.ws.readyState === WebSocket.OPEN) c.ws.send(cancel); } catch { /* gone */ }
    }
  }

  // ── UNIT end (device-mode browser unit) — authenticated by pairing code + relay token ───────────

  handleUnitUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    try {
      const url = new URL(request.url!, `http://${request.headers.host}`);
      const code = url.searchParams.get('pairing') ?? '';
      const token = bearer(request.headers.authorization) ?? url.searchParams.get('token') ?? '';
      const pairing = this.pairings.get(code);
      // Fail-closed: unknown/expired code, token mismatch, or already bridged. The unit may dial in
      // BEFORE the user accepts (the controller spawns it right after requesting the pairing) — accept
      // the connection and HOLD it; bridging happens on the user's accept (onPairDecision → bridge).
      if (!pairing || pairing.relayToken !== token || pairing.unitWs) {
        logger.warn('ws.browser-relay.unit.rejected', { reason: !pairing ? 'no-pairing' : 'auth-or-state' });
        socket.destroy();
        return;
      }
      this.unitWss?.handleUpgrade(request, socket, head, (ws) => this.onUnitConnected(ws, pairing));
    } catch (err) {
      logger.error('ws.browser-relay.unit.upgrade.error', { err: err instanceof Error ? err.message : String(err) });
      socket.destroy();
    }
  }

  private onUnitConnected(ws: WebSocket, pairing: Pairing): void {
    pairing.unitWs = ws;
    // Forward unit → device verbatim (cdp_cmd / ping / bye). Wired now; frames only matter
    // post-bridge (pairing.device is bound by the accepting device before any bridge).
    ws.on('message', (data: RawData) => {
      if (pairing.device?.ws.readyState === WebSocket.OPEN) pairing.device.ws.send(data.toString());
    });
    ws.on('close', () => this.dropPairing(pairing.code, 'unit-closed'));
    ws.on('error', () => this.dropPairing(pairing.code, 'unit-error'));
    // The unit can dial in before the user accepts; bridge now if already accepted, else wait for accept.
    if (pairing.accepted) this.bridge(pairing);
  }

  /** Send `paired` to both ends + open the device→unit path (via activeCode). Called once per pairing —
   *  on accept (if the unit already dialed in) or on unit-connect (if already accepted). */
  private bridge(pairing: Pairing): void {
    if (!pairing.unitWs || !pairing.device) return;
    // The TTL timer was the "accept before timeout" guard — now that we're bridged it must NOT keep
    // running, or it fires mid-drive and drops a live session (the ~120s `peer:expired`). The unit's
    // TTL lease + the device socket lifetime bound the drive from here.
    clearTimeout(pairing.timer);
    pairing.device.activeCode = pairing.code;
    const paired = JSON.stringify({ t: 'paired', sessionId: randomUUID() });
    if (pairing.device.ws.readyState === WebSocket.OPEN) pairing.device.ws.send(paired);
    if (pairing.unitWs.readyState === WebSocket.OPEN) pairing.unitWs.send(paired);
    logger.info('ws.browser-relay.bridged', { workspaceId: pairing.workspaceId });
  }

  // ── pairing lifecycle (called from the agent's device-backend HTTP path) ────────────────────────

  /** Mint a pairing for an agent that wants the device backend, and push a pair_request to a connected
   *  extension whose owner is a MEMBER of the requesting workspace (the tenant fence — an agent can only
   *  reach the browser of a user actually in its workspace, even though the extension is cross-workspace).
   *  Returns the credentials the caller injects into the device-mode unit, or null (→ cloud-unit fallback). */
  async requestPairing(opts: {
    workspaceId: string;
    agent: { id: string; name: string };
    allowlist: string[];
  }): Promise<{ pairingCode: string; relayToken: string } | null> {
    // IDEMPOTENT per (agent, workspace): every browser_* tool call re-runs ensure, and the agent
    // retries after "user did not accept in time" — both must converge on the SAME pairing (the
    // running unit holds its pairing code in env, so a fresh code would never bridge). Pending →
    // return it (the card is already up); accepted/bridged → return it (the drive is live).
    for (const p of this.pairings.values()) {
      if (p.agent.id === opts.agent.id && p.workspaceId === opts.workspaceId) {
        logger.info('ws.browser-relay.pairing.reused', { workspaceId: opts.workspaceId, agent: opts.agent.name, accepted: p.accepted });
        return { pairingCode: p.code, relayToken: p.relayToken };
      }
    }
    // BROADCAST to every member device (a user can have several browsers open — picking the
    // "first" one sent the consent card to a browser nobody was looking at). First accept wins;
    // the rest get a pair_cancel.
    const members = new Set<DeviceSession>();
    const probed: Array<{ principalId: string; member: boolean }> = [];
    for (const set of this.devices.values()) {
      for (const session of set) {
        const member = Boolean(await getMembership(this.db, opts.workspaceId, session.principalId));
        probed.push({ principalId: session.principalId, member });
        if (member) members.add(session);
      }
    }
    if (members.size === 0) {
      // no in-workspace device online → cloud unit instead. Log WHY so a failed pairing is diagnosable:
      // either no extension is connected at all (probed empty), or one is but its owner isn't a member.
      logger.warn('ws.browser-relay.pairing.no-device', {
        workspaceId: opts.workspaceId,
        agent: opts.agent.name,
        onlineDevices: probed.length,
        candidates: probed,
      });
      return null;
    }

    const code = randomUUID();
    const relayToken = randomUUID();
    const timer = setTimeout(() => this.dropPairing(code, 'expired'), PAIRING_TTL_MS);
    const pairing: Pairing = {
      code,
      relayToken,
      workspaceId: opts.workspaceId,
      agent: opts.agent,
      allowlist: opts.allowlist,
      candidates: members,
      accepted: false,
      createdAt: Date.now(),
      timer,
    };
    this.pairings.set(code, pairing);
    const request = JSON.stringify({ t: 'pair_request', pairingCode: code, agent: opts.agent, allowlist: opts.allowlist });
    for (const session of members) {
      try { if (session.ws.readyState === WebSocket.OPEN) session.ws.send(request); } catch { /* gone */ }
    }
    logger.info('ws.browser-relay.pairing.requested', { workspaceId: opts.workspaceId, agent: opts.agent.name, devices: members.size });
    return { pairingCode: code, relayToken };
  }

  private dropPairing(code: string, reason: string): void {
    const pairing = this.pairings.get(code);
    if (!pairing) return;
    clearTimeout(pairing.timer);
    this.pairings.delete(code);
    if (pairing.device?.activeCode === code) pairing.device.activeCode = undefined;
    // The UNIT is single-pairing → bye + close it (its job is done).
    try { if (pairing.unitWs?.readyState === WebSocket.OPEN) { pairing.unitWs.send(JSON.stringify({ t: 'bye', reason })); pairing.unitWs.close(); } } catch { /* */ }
    // The DEVICE socket is LONG-LIVED — one extension serves EVERY pairing, so a pairing ending must
    // NOT tear it down. Send a pairing-scoped `pair_cancel` (clears a pending card / ends an active
    // drive); the socket survives for the next request. Sending `bye` to the device here was the
    // `peer:expired` disconnect — `bye` is connection-scoped and the extension closed the tunnel.
    this.cancelOtherCandidates(pairing); // → pair_cancel to every candidate device
    logger.info('ws.browser-relay.pairing.dropped', { reason });
  }

  private onDeviceClosed(session: DeviceSession): void {
    const set = this.devices.get(session.principalId);
    set?.delete(session);
    if (set && set.size === 0) this.devices.delete(session.principalId);
    if (session.activeCode) this.dropPairing(session.activeCode, 'device-closed');
  }

  close(): void {
    for (const code of [...this.pairings.keys()]) this.dropPairing(code, 'shutdown');
    this.devices.clear();
    this.deviceWss?.close();
    this.unitWss?.close();
  }
}

// Module singleton so a controller (constructed via DI) can reach the rendezvous WITHOUT editing the
// DI container — server.ts calls setBrowserRelayService() after constructing + initializing it. The
// device-backend HTTP trigger reads it via getBrowserRelayService() to mint a pairing.
let _instance: BrowserRelayWebSocketService | null = null;
export function setBrowserRelayService(svc: BrowserRelayWebSocketService): void {
  _instance = svc;
}
export function getBrowserRelayService(): BrowserRelayWebSocketService | null {
  return _instance;
}

function bearer(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(.+)$/i.exec(header);
  return m && m[1] ? m[1] : null;
}
