// 🟡 INFRASTRUCTURE — live widget DRAFT store (two-way binding Phase 1).
//
// Holds the operator's IN-PROGRESS input for a widget (a form/stepper being filled), captured from
// the FE as a debounced field stream and read by the agent on its next turn (the `widget_draft_get`
// MCP tool reads the SAME per-workspace AGENT_WIDGET_DRAFTS bucket). This is a deliberately small,
// single-responsibility store so the draft path never piles onto the (already large) messaging
// gateway. The durable answer still rides the ask/answer submit path — this is only the live peek.
//
// Merge semantics: `upsert` MERGES the incoming field deltas over the stored fields (the FE may send
// one field at a time as the operator types), bumping `updatedAt`. Last-write-wins per field.

import type { KvBucketFactory } from './KvBucketFactory';

export interface WidgetDraft {
  widgetId: string;
  fields: Record<string, unknown>;
  updatedAt: number;
}

export class WidgetDraftStore {
  private readonly enc = new TextEncoder();
  private readonly dec = new TextDecoder();

  constructor(private readonly kv: KvBucketFactory) {}

  /** Merge the incoming field deltas over any stored draft for this widget. `now` is injected so the
   *  store stays clock-pure (the caller stamps it). Returns the merged draft. */
  async upsert(wsId: string, widgetId: string, fields: Record<string, unknown>, now: number): Promise<WidgetDraft> {
    const bucket = await this.kv.widgetDrafts(wsId);
    const key = this.key(widgetId);
    const prev = await this.read(bucket, key);
    const merged: WidgetDraft = {
      widgetId,
      fields: { ...(prev?.fields ?? {}), ...fields },
      updatedAt: now,
    };
    await bucket.put(key, this.enc.encode(JSON.stringify(merged)));
    return merged;
  }

  async get(wsId: string, widgetId: string): Promise<WidgetDraft | null> {
    const bucket = await this.kv.widgetDrafts(wsId);
    return this.read(bucket, this.key(widgetId));
  }

  /** Clear a draft once it's been submitted/abandoned (best-effort; the TTL also reaps it). */
  async clear(wsId: string, widgetId: string): Promise<void> {
    const bucket = await this.kv.widgetDrafts(wsId);
    await bucket.delete(this.key(widgetId));
  }

  private key(widgetId: string): string {
    // NATS KV keys can't contain '.', and widget ids are uuid/slug-safe already; guard anyway.
    return widgetId.replace(/[^A-Za-z0-9_-]/g, '_');
  }

  private async read(
    bucket: Awaited<ReturnType<KvBucketFactory['widgetDrafts']>>,
    key: string,
  ): Promise<WidgetDraft | null> {
    const entry = await bucket.get(key);
    if (!entry) return null;
    try {
      const parsed = JSON.parse(this.dec.decode(entry.value)) as WidgetDraft;
      return parsed && typeof parsed === 'object' && parsed.fields ? parsed : null;
    } catch {
      return null;
    }
  }
}
