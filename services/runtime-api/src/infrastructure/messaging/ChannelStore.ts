// 🟡 INFRASTRUCTURE LAYER - Per-workspace chat metadata (groups + aliases).
//
// Storage: a CHAT_META NATS KV bucket per workspace, inside that workspace's
// own NATS account. Symmetric with the other chat-fabric KV buckets
// (AGENT_TASKS / AGENT_APPROVALS / AGENT_FLOOR / AGENT_WORKFLOWS / AGENT_DRAFTS)
// — each workspace's account holds its own copy and the broker-level account
// boundary makes cross-tenant access structurally impossible.
//
// Pre-refactor (CHAT-LEAK): a single process-global `Map<string, Channel>`
// persisted to `.agent-chat-meta.json` in runtime-api's cwd. listGroups
// returned every group across every workspace; getGroupForCaller's NULL-
// workspaceId pass-through admitted legacy entries; the 2026-05-21 throwaway
// fleet seed (product / platform / agent / leads / Gmail / AWS Ctrl / …)
// leaked into every workspace's listChannels. See
// docs/qa-reports/post-fix/CHAT-LEAK-validation.md.
//
// Key shape:
//   group.<channelId>        — JSON-encoded Channel
//   alias.<agentId>          — UTF-8 string (display name)
//
// Aliases additionally maintain a process-global in-memory cache so the
// hot-path `aliasOf(id)` stays synchronous (it's called from dozens of
// render sites). The cache is hydrated per-workspace on first KV open
// (bootstrapWorkspace at the gateway) and updated on every setAlias write.
// Worst-case staleness: a peer process writes an alias; the local process
// returns the agentId slice until that workspace's bootstrap re-hydrates.
// In dev (single runtime-api process) this is invisible.

import { StringCodec, type Codec } from 'nats';
import { createLogger } from '@nomik/platform';
import { Channel, GLOBAL_CHANNEL_ID } from '../../domain/messaging/Channel';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'ChannelStore' });
import type { NatsConnectionProvider, WorkspaceNats } from './NatsConnectionProvider';

// Two purpose-named buckets keep the key shape simple: keys inside each bucket
// are just the entity id, with no dotted prefix. Iterating a single-bucket
// `kv.keys()` returns only this type of entry (groups vs aliases), so we never
// need a wildcard filter that NATS KV rejects with AUTHORIZATION_VIOLATION on
// account-scoped consumers. Exported for the gateway's bootstrapWorkspace
// pre-provisioning + tests.
export const CHAT_GROUPS_BUCKET = 'CHAT_GROUPS';
export const CHAT_ALIASES_BUCKET = 'CHAT_ALIASES';

interface Kv {
  // `operation` is the KV entry kind: PUT (normal value) / DEL (tombstone) /
  // PURGE (compacted tombstone). The nats client surfaces it on every get(),
  // including for deleted keys (their value is empty rather than null).
  get(key: string): Promise<{ value: Uint8Array; operation: 'PUT' | 'DEL' | 'PURGE' } | null>;
  put(key: string, value: Uint8Array): Promise<number>;
  delete(key: string): Promise<void>;
  keys(): Promise<AsyncIterable<string>>;
}

export class ChannelStore {
  private readonly sc: Codec<string> = StringCodec();
  // Process-global alias cache — flat because agent ids are UUIDs (no collision
  // risk across workspaces). Cache misses fall through to the per-workspace KV
  // via hydrateAliasesForWorkspace, which the gateway's bootstrapWorkspace
  // calls on first open of each workspace's NATS account.
  private readonly aliases = new Map<string, string>();

  constructor(private readonly pool: NatsConnectionProvider) {}

  // Per-key dedup so a permanently malformed entry doesn't spam the log on every
  // sidebar refresh (listGroups runs on every workspace-web poll). One line per
  // (wsId, key) per process lifetime; we re-warn if the process restarts (the
  // entry might've been fixed in the meantime, worth one new log line).
  private readonly malformedSeen = new Set<string>();

  // ── KV access ───────────────────────────────────────────────────────────
  /** Per-workspace groups bucket inside the workspace's own NATS account. */
  private async groupsKv(wsId: string): Promise<Kv> {
    if (!wsId) throw new Error('ChannelStore: wsId required');
    const ws = await this.pool.get(wsId);
    return ws.jetstream().views.kv(CHAT_GROUPS_BUCKET, { history: 1 }) as unknown as Kv;
  }
  /** Per-workspace aliases bucket inside the workspace's own NATS account. */
  private async aliasesKv(wsId: string): Promise<Kv> {
    if (!wsId) throw new Error('ChannelStore: wsId required');
    const ws = await this.pool.get(wsId);
    return ws.jetstream().views.kv(CHAT_ALIASES_BUCKET, { history: 1 }) as unknown as Kv;
  }

  // ── Groups ──────────────────────────────────────────────────────────────
  async listGroups(wsId: string): Promise<Channel[]> {
    // BUG-FIX 2026-05-25 — nats@2.29.3 `kv.keys()` silently drops keys that
    // contain dots (its watcher-based iterator hits `pending=0` on the first
    // single-token key and unsubscribes, so multi-token subjects never get
    // emitted). Every group key is `grp.<uuid>` — i.e. always dotted —
    // so the old `for await (const k of await kv.keys())` walk returned only
    // the workspace's bucket-mate `"global"` record and silently dropped every
    // real group. Symptoms: created groups never appearing in the sidebar +
    // the duplicate "general" row (the leaked "global" record got pushed by
    // listChannels on top of the explicit globalChannel() entry). The KV data
    // itself is fine: put(), get(), AND the underlying stream's subject map
    // all see every key — only `keys()` is broken.
    //
    // Enumerate via the bucket's underlying JetStream stream subject map
    // (the same source the watcher reads from); kv.get() each key by name to
    // pull the value. Account-scoped, dot-safe, no extra round-trips beyond
    // what kv.keys() would have done.
    const ws = await this.pool.get(wsId);
    const jsm = ws.manager();
    const streamName = `KV_${CHAT_GROUPS_BUCKET}`;
    const prefix = `$KV.${CHAT_GROUPS_BUCKET}.`;
    const info = await jsm.streams.info(streamName, { subjects_filter: `${prefix}>` } as never)
      .catch((err) => { logger.warn('ChannelStore.listGroups: stream info failed', { wsId, err }); return null });
    const subjects = (info?.state as { subjects?: Record<string, number> } | undefined)?.subjects ?? {};
    const keys = Object.keys(subjects)
      .filter((s) => s.startsWith(prefix))
      .map((s) => s.slice(prefix.length))
      // Skip the bucket-mate "global" record: globalChannel() owns it, and
      // including it here is what produced the duplicate "#general" row.
      .filter((k) => k !== GLOBAL_CHANNEL_ID);
    if (keys.length === 0) return [];

    const kv = await this.groupsKv(wsId);
    const out: Channel[] = [];
    for (const k of keys) {
      const entry = await kv.get(k);
      if (!entry) continue;
      // KV tombstones: a deleted key still appears in the bucket's underlying stream
      // subject map (the source we enumerate above), but `kv.get()` returns an entry
      // with `operation: 'DEL'` and `value: Uint8Array(0)`. Before this guard,
      // JSON.parse on the empty body fell into the catch as "malformed entry" and
      // spammed the warn log on every sidebar poll. Tombstones are a legitimate
      // state — treat them as absent. (`PURGE` is the other non-`PUT` op; same intent.)
      if (entry.operation === 'DEL' || entry.operation === 'PURGE') continue;
      try {
        const ch = JSON.parse(this.sc.decode(entry.value)) as Channel;
        if (ch.kind !== 'group') continue; // defense — the global record sits in the same bucket
        // Account-scoped bucket already isolates by tenant; re-assert anyway.
        if (ch.workspaceId && ch.workspaceId !== wsId) continue;
        out.push(ch);
      } catch (err) {
        const seenKey = `${wsId}|${k}`;
        if (!this.malformedSeen.has(seenKey)) {
          this.malformedSeen.add(seenKey);
          // Useful diagnostics: actual error message + first 200 bytes of the payload
          // (hex when non-printable, ascii when printable). Previously the meta was
          // `err: {}` because winston doesn't unpack Error instances by default.
          const bytes = entry.value;
          const preview = bytes.length > 200 ? bytes.subarray(0, 200) : bytes;
          const asAscii = new TextDecoder('utf-8', { fatal: false }).decode(preview);
          logger.warn('ChannelStore.listGroups: skipping malformed entry', {
            wsId,
            key: k,
            err: err instanceof Error ? err.message : String(err),
            byteLen: bytes.length,
            asciiPreview: asAscii,
            hexPreview: Buffer.from(preview).toString('hex'),
          });
        }
      }
    }
    return out;
  }

  async getGroup(wsId: string, id: string): Promise<Channel | undefined> {
    const kv = await this.groupsKv(wsId);
    const entry = await kv.get(id);
    if (!entry) return undefined;
    // Tombstone — same reasoning as listGroups above. A deleted key returns
    // an entry with op=DEL/PURGE and empty value; treat as absent.
    if (entry.operation === 'DEL' || entry.operation === 'PURGE') return undefined;
    try {
      const ch = JSON.parse(this.sc.decode(entry.value)) as Channel;
      if (ch.workspaceId && ch.workspaceId !== wsId) return undefined;
      return ch;
    } catch (err) {
      logger.warn('ChannelStore.getGroup: malformed entry', {
        wsId,
        id,
        err: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /** Persist a group. The caller MUST set channel.workspaceId === wsId (or
   *  leave it unset and we stamp it). Out-of-bounds writes throw loudly so
   *  the contract failure surfaces here rather than silently creating an
   *  orphaned record. */
  async upsertGroup(wsId: string, channel: Channel): Promise<void> {
    if (!wsId) throw new Error('ChannelStore.upsertGroup: wsId required');
    if (channel.workspaceId && channel.workspaceId !== wsId) {
      throw new Error(
        `ChannelStore.upsertGroup: channel.workspaceId=${channel.workspaceId} does not match wsId=${wsId}`,
      );
    }
    const stamped: Channel = { ...channel, workspaceId: wsId };
    const kv = await this.groupsKv(wsId);
    await kv.put(channel.id, this.sc.encode(JSON.stringify(stamped)));
  }

  async deleteGroup(wsId: string, id: string): Promise<boolean> {
    const kv = await this.groupsKv(wsId);
    const entry = await kv.get(id);
    if (!entry) return false;
    await kv.delete(id);
    return true;
  }

  // ── Aliases ─────────────────────────────────────────────────────────────
  // Sync read path — backed by an in-memory cache populated on workspace
  // bootstrap (hydrateAliasesForWorkspace) and on every setAlias write.
  getAlias(agentId: string): string | undefined {
    return this.aliases.get(agentId);
  }

  getAliases(): Record<string, string> {
    return Object.fromEntries(this.aliases.entries());
  }

  /** Persist an alias under the caller's workspace. Empty string clears it. */
  async setAlias(wsId: string, agentId: string, alias: string): Promise<void> {
    const trimmed = alias.trim();
    const kv = await this.aliasesKv(wsId);
    if (trimmed) {
      await kv.put(agentId, this.sc.encode(trimmed));
      this.aliases.set(agentId, trimmed);
    } else {
      await kv.delete(agentId).catch(() => { /* idempotent */ });
      this.aliases.delete(agentId);
    }
  }

  /** Called by the gateway's bootstrapWorkspace on first open of each
   *  workspace's NATS account. Walks the aliases bucket + populates the
   *  in-memory cache so aliasOf(id) reads stay sync.
   *
   *  Takes the `WorkspaceNats` handle DIRECTLY (not via pool.get(wsId)) to
   *  avoid a re-entrant deadlock: the pool stores the in-flight open
   *  promise in its cache before bootstrap runs, so a recursive pool.get
   *  from inside the bootstrap returns the SAME pending promise we're
   *  currently resolving (and never completes). */
  async hydrateAliasesForWorkspace(wsId: string, ws: WorkspaceNats): Promise<void> {
    let kv: Kv;
    try {
      // BUG-FIX (2026-05-24): views.kv() returns Promise<KV>, not KV. Without
      // await, `kv` was the unresolved promise and `kv.keys()` threw
      // "kv.keys is not a function" — silently warned, so chat metadata
      // hydration never ran and `/api/sandbox/channels` later 500'd. The
      // sister sites in groupsKv/aliasesKv work only because their return
      // value flows through `async return`, which auto-flattens
      // Promise<Promise<KV>>; this inline assignment doesn't.
      kv = (await ws.jetstream().views.kv(CHAT_ALIASES_BUCKET, { history: 1 })) as unknown as Kv;
    } catch (err) {
      logger.debug('ChannelStore.hydrateAliasesForWorkspace: kv open failed', { wsId, err });
      return;
    }
    for await (const agentId of await kv.keys()) {
      const entry = await kv.get(agentId);
      if (!entry) continue;
      this.aliases.set(agentId, this.sc.decode(entry.value));
    }
  }
}
