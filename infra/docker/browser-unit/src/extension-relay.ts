// ExtensionRelayCdp — the DEVICE-PATH implementation of the broker's `Cdp` transport
// (BROWSER-EXTENSION-RELAY §3/§4, D-BXR-6).
//
// The cloud path implements `Cdp` with `CdpConnection` (a local headless Chrome over a loopback
// WebSocket). The device path implements the SAME interface here, but instead of talking to a
// Chrome we own, it tunnels each CDP command over the runtime-api rendezvous relay to the user's
// own browser, where the Nomik Bridge extension executes it via `chrome.debugger`.
//
// The PolicyBroker is unchanged: it only ever calls `send`/`onEvent`/`close`. Every security
// primitive (classify, single-use node-bound TOCTOU tokens, the human gate, capture→vault) runs
// in the broker ABOVE this transport, exactly as on the cloud path. This file adds NO policy — it
// is a dumb, authenticated tunnel. (The extension independently re-enforces the deny-list as the
// user's last line of defense; see @nomik/browser-relay-protocol classifyCdp.)

import WebSocket from 'ws';
import type { Cdp, CdpEvent } from './types.js';
import { encodeUnitFrame, parseUnitFrame } from './relay-frames.js';

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

export interface ExtensionRelayOptions {
  /** runtime-api rendezvous WS for the unit end, e.g. wss://runtime-api/ws/browser-relay/unit */
  relayUrl: string;
  /** The short-lived pairing code the user accepted in the extension popup. */
  pairingCode: string;
  /** s2s bearer the relay authenticates the unit with. */
  relayToken: string;
  /** How long to wait for the user to accept the pairing before giving up. */
  pairTimeoutMs?: number;
  /** Fired when the tunnel dies AFTER pairing (device left, pairing dropped). The pairing code is
   *  single-use, so this unit can never reconnect — the owner should exit so the container stops
   *  and the next ensure RECREATES it with fresh credentials instead of reusing a husk. */
  onTunnelClosed?: () => void;
}

const HEARTBEAT_MS = 20_000;

export class ExtensionRelayCdp implements Cdp {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private paired = false;
  private closed = false;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private readonly pending = new Map<number, Pending>();
  private readonly eventHandlers = new Set<(event: CdpEvent) => void>();
  /** Pending connect() settle — rejected the moment the tunnel dies pre-pairing, so the process
   *  reports the REAL cause ("peer closed (expired)") instead of waiting out the pair timeout. */
  private connectReject: ((reason: Error) => void) | null = null;
  /** The peer's `bye` reason, kept so a close that follows it is attributed correctly. */
  private byeReason: string | null = null;

  constructor(private readonly opts: ExtensionRelayOptions) {}

  /** Dial the relay, identify as the unit, and resolve once the user has accepted the pairing.
   *  Mirrors CdpConnection.connect(): called once before the broker is constructed. */
  connect(): Promise<void> {
    const url = `${this.opts.relayUrl}?pairing=${encodeURIComponent(this.opts.pairingCode)}`;
    const timeoutMs = this.opts.pairTimeoutMs ?? 120_000;
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, {
        maxPayload: 16 * 1024 * 1024,
        headers: { authorization: `Bearer ${this.opts.relayToken}` },
      });
      this.ws = ws;

      const settle = (err?: Error): void => {
        this.connectReject = null;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      this.connectReject = (err) => settle(err);

      const timer = setTimeout(() => {
        settle(new Error('extension-relay: pairing not accepted before timeout'));
        this.close();
      }, timeoutMs);

      ws.once('open', () => {
        this._send(encodeUnitFrame({ t: 'hello', role: 'unit', v: 1 }));
      });
      // PERSISTENT handler — `once` left every later error unhandled, and Node turns an unhandled
      // 'error' event into a crash. That was the EPIPE Exited(1): a write racing the peer's close.
      ws.on('error', (err: Error) => {
        if (this.connectReject) {
          this.connectReject(new Error(`extension-relay: tunnel error (${err.message})`));
          return;
        }
        this._fail(new Error(`extension-relay: tunnel error (${err.message})`));
      });
      ws.on('close', () => this._onClose());
      ws.on('message', (data: WebSocket.RawData) => {
        const frame = parseUnitFrame(data.toString());
        if (!frame) return;
        if (frame.t === 'paired') {
          this.paired = true;
          settle();
          this._startHeartbeat();
          return;
        }
        this._onFrame(frame);
      });
    });
  }

  private _onFrame(frame: ReturnType<typeof parseUnitFrame>): void {
    if (!frame) return;
    switch (frame.t) {
      case 'cdp_res': {
        const p = this.pending.get(frame.id);
        if (!p) return;
        this.pending.delete(frame.id);
        if (frame.error) p.reject(Object.assign(new Error(frame.error.message), { cdp: frame.error }));
        else p.resolve(frame.result);
        return;
      }
      case 'cdp_evt':
        for (const h of this.eventHandlers) h({ method: frame.method, params: frame.params });
        return;
      case 'ping':
        this._send(encodeUnitFrame({ t: 'pong' }));
        return;
      case 'bye':
        this.byeReason = frame.reason;
        if (this.connectReject) this.connectReject(new Error(`extension-relay: peer closed before pairing (${frame.reason})`));
        this._fail(new Error(`extension-relay: peer closed (${frame.reason})`));
        this.close();
        return;
      default:
        return;
    }
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error('extension-relay: closed'));
    if (!this.ws || !this.paired) return Promise.reject(new Error('extension-relay: not paired'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this._send(encodeUnitFrame({ t: 'cdp_cmd', id, method, params }));
    });
  }

  onEvent(handler: (event: CdpEvent) => void): void {
    this.eventHandlers.add(handler);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this._fail(new Error('extension-relay: closed'));
    this._send(encodeUnitFrame({ t: 'bye', reason: 'unit-shutdown' }));
    try {
      this.ws?.close();
    } catch {
      /* already closed */
    }
  }

  /** The ONLY write path. Skips a non-open socket and routes async write errors (EPIPE on a
   *  peer-closed socket) to the send callback — with a callback, `ws` does NOT emit them as
   *  'error' events, so a racing write can never crash the process. */
  private _send(data: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(data, () => { /* write errors surface via 'close' */ });
  }

  private _startHeartbeat(): void {
    this.heartbeat = setInterval(() => this._send(encodeUnitFrame({ t: 'ping' })), HEARTBEAT_MS);
  }

  private _onClose(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.connectReject) {
      this.connectReject(new Error(`extension-relay: tunnel closed before pairing${this.byeReason ? ` (${this.byeReason})` : ''}`));
    }
    this._fail(new Error('extension-relay: tunnel closed'));
    if (this.paired && !this.closed) this.opts.onTunnelClosed?.();
  }

  /** Reject every in-flight command — the tunnel is gone, so nothing will ever resolve. */
  private _fail(err: Error): void {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }
}
