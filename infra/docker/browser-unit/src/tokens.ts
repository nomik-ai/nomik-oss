import { randomUUID } from 'node:crypto';
import type { ActionEvidence, ActionKind, TokenRecord } from './types.js';

/** Input to mint(): the facts the broker captured at approval time — node-bound for
 *  click/type, url-bound for navigate, text-pinned for type. */
export interface MintInput {
  actionKind: ActionKind;
  selector?: string;
  backendNodeId?: number;
  url?: string;
  text?: string;
  dx?: number;
  dy?: number;
  evidence: ActionEvidence;
}

// Single-use, TTL-bounded capability tokens. A token authorizes exactly one write,
// against exactly the node the gate approved. The broker (not the token store) does
// the live node re-resolution at dispatch time — see broker._handleWrite — so the
// binding is checked against the page's CURRENT state (closes the TOCTOU window).
export class TokenStore {
  private readonly ttlMs: number;
  private readonly map = new Map<string, TokenRecord>();

  constructor({ ttlMs = 60_000 }: { ttlMs?: number } = {}) {
    this.ttlMs = ttlMs;
  }

  mint(rec: MintInput): string {
    const token = randomUUID();
    this.map.set(token, { ...rec, expiresAt: Date.now() + this.ttlMs, used: false });
    return token;
  }

  get(token: string): TokenRecord | undefined {
    return this.map.get(token);
  }

  consume(token: string): void {
    const rec = this.map.get(token);
    if (rec) rec.used = true;
  }
}
