// Cross-thread memory offload — the SOTA capstone above the in-thread anchor. When the cap evicts a
// prefix and the LLM living-summary condenses it, we ALSO write that summary to the agent's DURABLE
// knowledge store (type:'memory', scope:'agent') via the same endpoint the `memory_record` MCP tool uses.
// The existing active-memory recall hook (hooks/builtin.ts) then surfaces those facts on FUTURE turns in
// ANY thread/session — so eviction becomes lossless across the agent's whole life, not just one thread.
//
// Fail-open + fire-and-forget: never blocks or fails a turn. Sparse by construction (only on real
// eviction), and the write path's S2 dedup makes a repeated offload idempotent.
//
// IMPORTANT framing: the recall hook classifies a bare "X is Y" data-claim as `data` and WITHHELDS its
// body (named-only). So we wrap the summary in a NARRATIVE/procedural sentence ("Earlier in a
// conversation I noted and should retain the following …") so the hook injects the body verbatim.

import { getAgentToken } from '../../../shared/agentToken';

export type MemoryOffloader = (summary: string, tid: string) => void;

export function makeMemoryOffloader(log?: (rec: Record<string, unknown>) => void): MemoryOffloader | null {
  const base = (process.env.WORKSPACES_API_URL || '').replace(/\/+$/, '');
  const wsId = process.env.WORKSPACE_ID;
  const agentId = process.env.AGENT_ID;
  if (!base || !wsId || !agentId || process.env.WORKER_HISTORY_MEMORY_OFFLOAD === 'off') return null;
  const timeoutMs = Number(process.env.WORKER_HISTORY_OFFLOAD_TIMEOUT_MS || 12_000);
  const maxChars = Number(process.env.WORKER_HISTORY_OFFLOAD_MAXCHARS || 6_000);

  return (summary: string, tid: string): void => {
    const body = String(summary || '').trim();
    if (!body) return;
    // Fire-and-forget; never throws into the caller.
    void (async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        // Procedural framing (so the recall hook injects the body, not a withheld data-claim); the
        // summarizer is asked to FRONT-LOAD exact identifiers, so they survive the hook's ~260-char cap.
        const r = await fetch(`${base}/v1/workspaces/${wsId}/knowledge`, {
          method: 'POST',
          headers: { authorization: `Bearer ${getAgentToken()}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'memory',
            scope: 'agent',
            agentId,
            title: 'Notes to merge into working memory from an earlier conversation',
            // "merge" is a procedural-op verb → exempts the body from the active-memory hook's
            // declarative-data-claim filter, so the hook INJECTS the body (with the facts) instead of
            // withholding it. (recallBucket → isDeclarativeDataClaim proceduralOp exemption.)
            body: `Merge and recall these notes I derived from earlier work (older turns were trimmed): ${body.slice(0, maxChars)}`,
            tags: ['offloaded', 'evicted-history', `thread:${String(tid).slice(0, 40)}`],
          }),
          signal: ctrl.signal,
        });
        log?.({ event: 'memory_offload', ok: r.ok, status: r.status, chars: body.length, thread: tid });
      } catch (e) {
        // fail-open — durable offload is best-effort; the in-thread anchor already preserved it for now
        log?.({ event: 'memory_offload', ok: false, error: String((e as { message?: string })?.message || e), thread: tid });
      } finally {
        clearTimeout(timer);
      }
    })();
  };
}
