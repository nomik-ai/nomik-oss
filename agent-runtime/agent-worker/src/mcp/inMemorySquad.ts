// P7d (MCP-IN-PROCESS-COLLAPSE) — squad MCP via InMemoryTransport.
//
// Replaces the stdio child-process the worker used to spawn for the squad MCP.
// The squad's AgentMCPServer class is imported directly and connected to the
// worker's Client via InMemoryTransport.createLinkedPair() — same wire protocol
// (JSON-RPC), zero serialization, zero subprocess.
//
// Memory win measured per `docs/specs/MCP-IN-PROCESS-COLLAPSE.md` Phase 7d.
//
// Rollback: set MCP_IN_PROCESS=stdio:squad (or =stdio for all) to fall back
// to the existing StdioClientTransport branch in pool.ts.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerElicitHandler } from '@nomik/agent-engine';
// Workspace import — the bundled .cjs would skip the connectTransport entry
// because tsup bundles by `main`; we import the source TS file directly so
// the worker tsup picks up the class at compile time.
import { AgentMCPServer } from '@nomik/runtime-mcp-agent';

let cached: Promise<Client> | null = null;

/** Open the in-process squad server and return a connected Client. Idempotent —
 *  re-calling returns the same Promise<Client>. The server stays alive for the
 *  worker's lifetime; on transport close the pool will evict and re-call here. */
export function inMemorySquadClient(): Promise<Client> {
  if (cached) return cached;
  cached = (async () => {
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const server = new AgentMCPServer();
    await server.connectTransport(serverT);
    const client = new Client(
      { name: 'squad-in-process', version: '1.0.0' },
      { capabilities: { elicitation: {} } },
    );
    // P7d — register the elicitation handler (parity with the stdio pool path) so the squad's
    // server-initiated `elicitation/create` (connector_suggest with no kind) is answered by the
    // inner-Haiku handler in-process too, instead of silently declining.
    registerElicitHandler(client);
    await client.connect(clientT);
    return client;
  })().catch((err) => {
    cached = null;   // don't cache a failed connect
    throw err;
  });
  return cached;
}
