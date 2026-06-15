// Shared MCP client pool — one connected stdio client per server name, reused across every
// session in the worker process. The MCP SDK multiplexes concurrent JSON-RPC by request id, so
// sharing a client across concurrent threads is safe (same pattern gemini.engine has used since
// AGENT-MULTI-SDK-ENGINE-DESIGN). Pool is module-singleton so all engines (claude/codex/gemini)
// in this worker share the same connections — half the subprocess footprint vs per-engine pools.
//
// Eviction: when a client's transport drops (server died, OOM, etc.) we remove it from the pool
// so the next `pooledClient` call transparently reconnects. The pool never holds dead clients.
//
// Phase 11 elicitation (MCP 2025-06-18) — clients declare elicitation:{} capability and register
// a handler for server-initiated `elicitation/create` requests. In our architecture the MCP client
// IS the LLM agent (not a human UI), so the handler runs a tight inner Haiku call to fill the
// requested schema. Soft-fails to action:'decline' on any error — server then falls back to its
// soft-elicit `[needs_input]` envelope and the parent agent's next turn handles via full context.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { registerElicitHandler } from './elicit';

export interface McpServerSpec {
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}

// P7d (MCP-IN-PROCESS-COLLAPSE) — MCP_IN_PROCESS=stdio[:server,...] env override.
//   unset/empty                → in-process for every supported server (default ON)
//   'stdio'                    → fall back to StdioClientTransport for every supported server
//   'stdio:squad,filesystem'   → fall back ONLY for the listed server names
// Servers not on the in-process supported list (codegraph, sentry) always run stdio.
function shouldUseStdio(serverName: string): boolean {
  const flag = process.env.MCP_IN_PROCESS;
  if (!flag) return false;
  if (flag === 'stdio') return true;
  if (flag.startsWith('stdio:')) {
    return flag.slice(6).split(',').map((s) => s.trim()).filter(Boolean).includes(serverName);
  }
  return false;
}

const pool = new Map<string, Promise<Client>>();

// P7a–P7d (MCP-IN-PROCESS-COLLAPSE) — host-registered in-process MCP factories. The worker
// registers its 4 InMemoryTransport clients (squad/filesystem/shell/skills) at boot via
// registerInProcessMcp; hosts without in-process servers register none and every spec routes
// stdio. Same routing semantics as the pre-extraction hardcoded checks, with the host supplying
// the factory instead of the pool importing it.
const inProcess = new Map<string, () => Promise<Client>>();

/** Register an in-process MCP client factory for a server name. The factory is consulted by
 *  pooledClient() before falling back to StdioClientTransport, unless MCP_IN_PROCESS overrides
 *  that server back to stdio. Factories own their own caching (the pre-move in-memory clients
 *  were already module-singletons). */
export function registerInProcessMcp(name: string, factory: () => Promise<Client>): void {
  inProcess.set(name, factory);
}

export function pooledClient(spec: McpServerSpec): Promise<Client> {
  // In-process route (P7a–P7d) — unless MCP_IN_PROCESS overrides this server back to stdio.
  const inProc = inProcess.get(spec.name);
  if (inProc && !shouldUseStdio(spec.name)) {
    return inProc();
  }

  const cached = pool.get(spec.name);
  if (cached) return cached;

  const p = (async () => {
    // Phase 11 — declare elicitation capability so MCP servers know we accept elicitation/create
    // requests. The handler below answers via inner Haiku call.
    const client = new Client(
      { name: spec.name || 'mcp', version: '1.0.0' },
      { capabilities: { elicitation: {} } },
    );
    // Register the elicitation handler so server `elicitation/create` requests get answered.
    registerElicitHandler(client);
    const transport = new StdioClientTransport({
      command: spec.command,
      args: spec.args ? [...spec.args] : undefined,
      env: { ...process.env, ...(spec.env || {}) } as Record<string, string>,
    });
    // B1a — observed 2026-05-30: an MCP child sometimes throws an unhandled
    // EPIPE/'error' from its own socket teardown; the SDK forwards that via transport.onerror.
    // Without a handler, the rejection propagates and kills agent-worker (s6 restarts it, but the
    // ~1s outage stalls the inbox queue and downstream messages settle as `stale:true`). Logging
    // the error + evicting the client lets the next callTool reconnect cleanly with no worker
    // restart. Both onerror and onclose must do the eviction — onerror does NOT imply onclose.
    transport.onerror = (err: Error) => {
      console.error(`[mcp-pool] transport.onerror server=${spec.name}: ${err?.message || err}`);
      if (pool.get(spec.name) === p) pool.delete(spec.name);
    };
    await client.connect(transport);
    try {
      (client as unknown as { onclose?: () => void }).onclose = () => {
        if (pool.get(spec.name) === p) pool.delete(spec.name);
      };
    } catch {
      // SDK may not expose onclose on every version — pool eviction also happens on connect failure below.
    }
    return client;
  })().catch((err) => {
    // Don't cache a failed connect — the next call should retry.
    if (pool.get(spec.name) === p) pool.delete(spec.name);
    throw err;
  });

  pool.set(spec.name, p);
  return p;
}

export function poolSize(): number {
  return pool.size;
}

/** Drop a pooled client by server name (e.g. after a connect/listTools timeout) so the next
 *  pooledClient() call reconnects from scratch. Best-effort close of the underlying client. */
export function evictClient(serverName: string): void {
  const p = pool.get(serverName);
  if (!p) return;
  pool.delete(serverName);
  p.then((c) => c.close().catch(() => { /* */ })).catch(() => { /* connect already failed */ });
}

/** Close every pooled client + clear the pool. Used by the worker on graceful shutdown.
 *  Best-effort: a failing close on one client doesn't stop the rest. */
export async function shutdownPool(): Promise<void> {
  const entries = Array.from(pool.entries());
  pool.clear();
  await Promise.all(entries.map(async ([, p]) => {
    try {
      const c = await p;
      await c.close();
    } catch {
      // best effort
    }
  }));
}

/** TEST helper — wipe pool state without closing (tests use mocks). */
export function _resetForTests(): void {
  pool.clear();
}
