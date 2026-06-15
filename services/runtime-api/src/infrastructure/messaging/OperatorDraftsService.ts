// 🟡 INFRASTRUCTURE LAYER — Operator-drafts read/write surface.
//
// Small post-R12 follow-up extraction (WS-CONTAINER PR8g). The operator's
// per-scope text drafts (compose-box auto-save: channels, DMs, threads,
// board) live in a per-workspace `drafts` KV bucket. Three public methods
// + two private helpers, ~65 LOC of pure KV plumbing. No NATS messaging
// involved — just KV reads/writes.
//
// Pure extraction; zero behavior change.

import { StringCodec } from 'nats';
import { kvKey, kvPrefix, isAliveKvEntry } from '@nomik/platform';
import type { KvBucketFactory } from './KvBucketFactory';
import { Draft } from '../../domain/messaging/Draft';

export interface OperatorDraftsDeps {
  wsId: () => string;
}

export class OperatorDraftsService {
  private readonly sc = StringCodec();

  constructor(
    private readonly kv: KvBucketFactory,
    private readonly deps: OperatorDraftsDeps,
  ) {}

  // Scope can contain ':' (thread keys) which NATS KV keys disallow, so the per-row
  // id is `${operatorId}_${base64url(scope)}` — '_' separator (NOT '.', since '.' is
  // the wsId boundary). kvKey then prefixes with the active workspace.
  private draftId(operatorId: string, scope: string): string {
    return `${operatorId}_${Buffer.from(scope, 'utf8').toString('base64url')}`;
  }
  private scopeFromDraftId(operatorId: string, id: string): string | null {
    const prefix = `${operatorId}_`;
    if (!id.startsWith(prefix)) return null;
    try { return Buffer.from(id.slice(prefix.length), 'base64url').toString('utf8'); } catch { return null; }
  }

  async listDrafts(operatorId: string): Promise<Draft[]> {
    const sc = this.sc;
    const wsId = this.deps.wsId();
    const draftsKv = await this.kv.drafts(wsId);
    const wsPrefix = kvPrefix(wsId);
    const out: Draft[] = [];
    try {
      const iter = await draftsKv.keys();
      for await (const k of iter) {
        if (!k.startsWith(wsPrefix)) continue;
        const scope = this.scopeFromDraftId(operatorId, k.slice(wsPrefix.length));
        if (!scope) continue;
        try {
          const e = await draftsKv.get(k);
          if (isAliveKvEntry(e)) {
            const d = JSON.parse(sc.decode(e.value)) as Draft;
            if (d.text) out.push({ scope, text: d.text, updatedAt: d.updatedAt });
          }
        } catch { /* skip bad/removed entry */ }
      }
    } catch { return []; }
    return out;
  }

  async putDraft(operatorId: string, scope: string, text: string, updatedAt: number): Promise<Draft> {
    const wsId = this.deps.wsId();
    const draftsKv = await this.kv.drafts(wsId);
    const draft: Draft = { scope, text, updatedAt: updatedAt || Date.now() };
    await draftsKv.put(kvKey(wsId, this.draftId(operatorId, scope)), this.sc.encode(JSON.stringify(draft)));
    return draft;
  }

  async deleteDraft(operatorId: string, scope: string): Promise<void> {
    const wsId = this.deps.wsId();
    const draftsKv = await this.kv.drafts(wsId);
    try { await draftsKv.delete(kvKey(wsId, this.draftId(operatorId, scope))); } catch { /* idempotent */ }
  }
}
