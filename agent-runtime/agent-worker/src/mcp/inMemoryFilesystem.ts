// P7c (MCP-IN-PROCESS-COLLAPSE) — filesystem MCP via InMemoryTransport.
//
// Replaces the `npx -y @modelcontextprotocol/server-filesystem /workspace`
// stdio child the worker used to spawn. The vendored filesystem server (pinned
// in agent-runtime/mcp-server-filesystem/UPSTREAM.md to upstream 2026.1.14)
// exposes a createFilesystemServer(allowedDirs) factory we can pair with the
// SDK's InMemoryTransport.
//
// Memory win measured per `docs/specs/MCP-IN-PROCESS-COLLAPSE.md` §P7c.
//
// Rollback: set MCP_IN_PROCESS=stdio:filesystem (or =stdio for all) to fall
// back to the existing StdioClientTransport branch in pool.ts. The vendored
// package's stdio bin remains shipped + installable for ad-hoc use.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
// @ts-ignore -- the vendored package is JS-only; types field points at the .js
// itself which is valid for our consumer (we only need the factory's runtime
// shape, not its compile-time type).
import { createFilesystemServer } from '@nomik/runtime-mcp-server-filesystem';

const ALLOWED_DIRS = ['/workspace'];

let cached: Promise<Client> | null = null;

/** Open the in-process filesystem server and return a connected Client. Idempotent —
 *  re-calling returns the same Promise<Client>. The server stays alive for the
 *  worker's lifetime; on transport close the pool will evict and re-call here. */
export function inMemoryFilesystemClient(): Promise<Client> {
  if (cached) return cached;
  cached = (async () => {
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const server = createFilesystemServer(ALLOWED_DIRS);
    await server.connect(serverT);
    const client = new Client({ name: 'filesystem-in-process', version: '1.0.0' });
    await client.connect(clientT);
    return client;
  })().catch((err) => {
    cached = null;   // don't cache a failed connect
    throw err;
  });
  return cached;
}
