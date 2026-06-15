// P7a (MCP-IN-PROCESS-COLLAPSE) — shell MCP collapsed into the worker.
//
// Replaces the `node /app/mcp-shell-server/index.cjs` stdio child the worker
// used to spawn (only for non-Claude engines per agent-worker.ts:1013 — Claude
// uses the in-process Bash native tool). The mcp-shell-server package is
// deleted; its single `exec` tool is inlined here as a Pattern B InMemoryTransport
// peer.
//
// Why Pattern B (InMemoryTransport) and not Pattern A (lift into worker's
// native tool registry)? The worker's native registry is consumed by Claude's
// SDK. Non-Claude engines (Gemini, Codex without Responses, etc.) discover
// tools through MCP, so they need an MCP-shaped server. InMemoryTransport
// keeps the MCP wire shape while eliminating the subprocess.
//
// Rollback: MCP_IN_PROCESS=stdio:shell. Note that with the mcp-shell-server
// bundle deleted from the image, the stdio fallback will fail to spawn —
// only valid as a debug toggle on a custom-built image that re-includes the
// upstream bundle.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const pexec = promisify(exec);

// Verbatim from agent-runtime/mcp-shell-server/src/index.ts (deleted in P7a).
// JSON Schema for input — not Zod, to keep the wire shape byte-equivalent to
// the deleted bundle.
const EXEC_TOOL = {
  name: 'exec',
  description: 'Run a bash command in the workspace and return its combined stdout+stderr. Use for builds, tests, git, file ops, anything a shell does.',
  // Phase 5 (AGENT-TOOL-PLANE.md §3.5 + CONTRIBUTING-A-TOOL.md §3.5) — MCP tool annotations.
  // Shell exec is the highest-risk primitive: arbitrary commands can delete files, hit network,
  // burn resources. destructiveHint:true + openWorldHint:true so engines/UIs render confirmations
  // when wired (and cost-aware retry logic stays safe).
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'the bash command to run' },
      cwd: { type: 'string', description: 'working directory (default /workspace)' },
    },
    required: ['command'],
  },
};

async function runExec(args: any) {
  const cwd = (args && typeof args.cwd === 'string' && args.cwd) || '/workspace';
  try {
    const { stdout, stderr } = await pexec(String(args?.command ?? ''), {
      cwd, shell: '/bin/bash', timeout: 120_000, maxBuffer: 10 * 1024 * 1024,
    });
    const out = (stdout || '') + (stderr ? `\n[stderr]\n${stderr}` : '');
    return { content: [{ type: 'text', text: (out || '(no output)').slice(0, 60_000) }] };
  } catch (e: any) {
    const out = `[exit ${e?.code ?? '?'}]\n${e?.stdout || ''}${e?.stderr || ''}${e?.stdout || e?.stderr ? '' : (e?.message || '')}`;
    return { content: [{ type: 'text', text: out.slice(0, 60_000) }], isError: true };
  }
}

function createShellServer(): Server {
  const server = new Server(
    { name: 'shell', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [EXEC_TOOL] }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (req.params.name !== 'exec') {
      throw new Error(`unknown tool: ${req.params.name}`);
    }
    return await runExec(req.params.arguments);
  });
  return server;
}

let cached: Promise<Client> | null = null;

export function inMemoryShellClient(): Promise<Client> {
  if (cached) return cached;
  cached = (async () => {
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const server = createShellServer();
    await server.connect(serverT);
    const client = new Client({ name: 'shell-in-process', version: '1.0.0' });
    await client.connect(clientT);
    return client;
  })().catch((err) => {
    cached = null;
    throw err;
  });
  return cached;
}
