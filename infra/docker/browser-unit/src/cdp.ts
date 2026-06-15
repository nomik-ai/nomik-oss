import WebSocket from 'ws';
import type { Cdp, CdpEvent } from './types.js';

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

interface CdpMessage {
  id?: number;
  result?: unknown;
  error?: { message?: string };
  method?: string;
}

// Minimal CDP-over-WebSocket connection to a single Chrome target. Owns its own
// request-id space; callers never see ids. Emits CDP events to registered handlers.
export class CdpConnection implements Cdp {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly eventHandlers = new Set<(event: CdpEvent) => void>();

  constructor(private readonly wsUrl: string) {}

  connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl, { maxPayload: 256 * 1024 * 1024 });
      this.ws.once('open', () => resolve());
      this.ws.once('error', reject);
      this.ws.on('message', (data: WebSocket.RawData) => this._onMessage(data));
    });
  }

  private _onMessage(data: WebSocket.RawData): void {
    let msg: CdpMessage;
    try { msg = JSON.parse(data.toString()) as CdpMessage; } catch { return; }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message ?? 'cdp-error'), { cdp: msg.error }));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method) for (const h of this.eventHandlers) h(msg);
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.ws) return Promise.reject(new Error('cdp: not connected'));
    const id = this.nextId++;
    const ws = this.ws;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  onEvent(handler: (event: CdpEvent) => void): void { this.eventHandlers.add(handler); }
  close(): void { try { this.ws?.close(); } catch { /* already closed */ } }
}
