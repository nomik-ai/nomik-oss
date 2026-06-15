// `serve` — expose a web server the agent runs so the operator can open it, and post an
// "Open preview" card into the current channel. Engine-blind (BUILT_IN_TOOLS) so every engine gets
// it. Reuses the background-job machinery (bashJobs) for command-started servers — it NEVER
// foregrounds a server (that deadlocks the turn; see Bash.ts:89-94). Resolves the channel scope from
// runContext (the same defaults asTools injects into widget tools), so the card lands where the
// operator addressed. Spec: docs/specs/AGENT-RUNTIME/AGENT-PREVIEW-AND-SERVICE-EXPOSURE.md.

import { spawn, execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import type { Tool, ToolCtx, ToolResult } from './types';
import { errorResult, textResult } from './types';
import { createJob, killJob } from './bashJobs';
import { sanitizedChildEnv } from './childEnv';
import { getCurrentChannel, getCurrentThread } from '@nomik/agent-engine';
import {
  putPreview, getPreview, listPreviews, removePreview, publishPreviewCard,
  type PreviewEntry,
} from './previews';

const DEFAULT_WAIT_MS = 15_000;
const MAX_WAIT_MS = 60_000;

interface ServeInput {
  action?: 'open' | 'list' | 'stop';
  port?: number;
  command?: string;
  name?: string;
  wait_ms?: number;
}

/** Resolve the preview URL. PREVIEW_URL_TEMPLATE has {port} as the only placeholder (agentId is
 *  substituted at container create). Falls back to the legacy PREVIEW_BASE, then bare localhost.
 *  // TODO(D-PREVIEW-4): remove the PREVIEW_BASE fallback after 2026-07-01 — all three tiers'
 *  // runtime-api Coolify envs ship PREVIEW_URL_TEMPLATE_HOST since 2026-05-28; the alias was
 *  // kept for "one release" of transition and is no longer load-bearing. Verify with
 *  // `git grep PREVIEW_BASE` returning only this file before deleting. */
export function urlForPort(port: number): string {
  const tmpl = process.env.PREVIEW_URL_TEMPLATE;
  if (tmpl && tmpl.includes('{port}')) return tmpl.replace('{port}', String(port));
  const base = process.env.PREVIEW_BASE; // legacy: "<agentId>.localhost:8088"
  if (base) return `http://${port}.${base}`;
  return `http://localhost:${port}`;
}

/** TCP connect to 127.0.0.1:port — succeeds for a 0.0.0.0 OR 127.0.0.1 bind. Liveness only. */
function probePort(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* */ }
      resolve(ok);
    };
    const sock = createConnection({ host: '127.0.0.1', port });
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

async function waitForPort(port: number, budgetMs: number, signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    if (signal?.aborted) return false;
    if (await probePort(port, 1000)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 400));
  }
}

/** Classify a set of `ss` Local-Address columns. 'all' if ANY listener is on a wildcard interface
 *  (the proxy can reach it); 'loopback' only if EVERY listener is loopback; null when undecidable
 *  (no rows). Pure + exported so it's unit-tested without depending on a live `ss`. */
export function classifyBind(locals: readonly string[]): 'all' | 'loopback' | null {
  if (locals.length === 0) return null;
  const anyAll = locals.some(
    (a) => a.startsWith('0.0.0.0:') || a.startsWith('*:') || a.startsWith('[::]:') || a.startsWith(':::'),
  );
  if (anyAll) return 'all';
  const allLoopback = locals.every((a) => a.startsWith('127.') || a.startsWith('[::1]'));
  return allLoopback ? 'loopback' : 'all';
}

/** /proc/net/tcp + /proc/net/tcp6 fallback when `ss` isn't on PATH (minimal images).
 *  Format: each line after the header has `sl local_address rem_address st tx_queue …`.
 *  `local_address` is hex `IP:PORT`. State `0A` = LISTEN (the only state we care about).
 *  IPv4 wildcard = `00000000`; IPv4 loopback = `0100007F` (little-endian 127.0.0.1).
 *  IPv6 wildcard = `00000000000000000000000000000000`; loopback = `…0100`.
 *  Pure + exported so it's unit-tested without depending on /proc. */
export function classifyProcNetTcp(ipv4: string, ipv6: string, port: number): 'all' | 'loopback' | null {
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  const matched: string[] = [];
  for (const text of [ipv4, ipv6]) {
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4) continue;
      const local = cols[1]; const state = cols[3];
      if (!local || state !== '0A' || !local.endsWith(':' + hexPort)) continue;
      const addrHex = local.slice(0, -5);
      if (addrHex === '00000000' || addrHex === '00000000000000000000000000000000') {
        matched.push('0.0.0.0:' + port);
      } else if (addrHex === '0100007F') {
        matched.push('127.0.0.1:' + port);
      } else if (addrHex.endsWith('00000000000000000000000001000000') || addrHex === '00000000000000000000000000000001') {
        matched.push('[::1]:' + port);
      } else {
        matched.push('other:' + port);
      }
    }
  }
  return classifyBind(matched);
}

/** Is the port bound to all interfaces (the proxy can reach it) or loopback-only (invisible to it)?
 *  Tries `ss` first; falls back to /proc/net/tcp{,6} if `ss` isn't installed. Returns null only
 *  when BOTH probes fail — at which point we don't block (the liveness probe already passed),
 *  but a healthy sandbox image (with iproute2) and a Linux /proc make 'null' essentially never. */
async function bindScope(port: number): Promise<'all' | 'loopback' | null> {
  const ss = await new Promise<string | null>((resolve) => {
    execFile('ss', ['-ltnH', `sport = :${port}`], { timeout: 3000 }, (err, stdout) =>
      resolve(err ? null : stdout),
    );
  });
  if (ss !== null) {
    const locals = ss
      .split('\n')
      .map((l) => l.trim().split(/\s+/)[3])
      .filter((a): a is string => Boolean(a));
    const scope = classifyBind(locals);
    if (scope !== null) return scope;
  }
  // ss missing or returned nothing — try /proc/net/tcp (Linux only; harmless elsewhere).
  try {
    const [ipv4, ipv6] = await Promise.all([
      readFile('/proc/net/tcp', 'utf8').catch(() => ''),
      readFile('/proc/net/tcp6', 'utf8').catch(() => ''),
    ]);
    return classifyProcNetTcp(ipv4, ipv6, port);
  } catch {
    return null;
  }
}

export const ServeTool: Tool = {
  name: 'app_serve',  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  description: [
    'Expose a web server (webapp OR API) so the operator can open it; posts an "Open preview" card.',
    'Pass `port`; optionally `command` (runs in BACKGROUND — never foreground a server). MUST bind',
    "0.0.0.0 not localhost (vite --host / next dev -H 0.0.0.0 / uvicorn --host 0.0.0.0 / fastify",
    "{host:'0.0.0.0'} / python3 -m http.server --bind 0.0.0.0). Tool refuses loopback-only binds.",
    'Distinct port per server. CORS (APIs across preview origins): send Allow-Origin + handle',
    'preflight OPTIONS; or use dev-server proxy (vite server.proxy, next rewrites) for same-origin.',
    'action:"list"/"stop" manage previews; restart-durable services: $AGENT_MEMORY/bootstrap.sh.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['open', 'list', 'stop'], description: 'open (default) | list | stop' },
      port: { type: 'integer', minimum: 1, maximum: 65535, description: 'Port the server listens on (required for open/stop)' },
      command: { type: 'string', description: 'Optional shell command to START the server (runs in the background)' },
      name: { type: 'string', description: 'Optional label shown on the preview card' },
      wait_ms: { type: 'integer', minimum: 1000, maximum: MAX_WAIT_MS, description: `Liveness wait budget in ms (default ${DEFAULT_WAIT_MS})` },
    },
    required: [],
  },
  async execute(rawInput, ctx: ToolCtx): Promise<ToolResult> {
    const input = (rawInput ?? {}) as ServeInput;
    switch (input.action ?? 'open') {
      case 'list': return listAction();
      case 'stop': return stopAction(input, ctx);
      default: return openAction(input, ctx);
    }
  },
};

/** Build the PreviewScope from a ToolCtx — single source of truth so open/stop both target the same channel. */
function scopeFromCtx(ctx: ToolCtx) {
  return {
    workspaceId: ctx.workspaceId,
    agentId: ctx.agentId,
    channelId: getCurrentChannel(ctx.threadId),
    thread: getCurrentThread(ctx.threadId),
  };
}

async function openAction(input: ServeInput, ctx: ToolCtx): Promise<ToolResult> {
  const port = input.port;
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) {
    return errorResult('serve: a valid `port` (1–65535) is required for action "open".');
  }
  const p = port as number;
  const budget = Math.min(MAX_WAIT_MS, Math.max(1000, input.wait_ms ?? DEFAULT_WAIT_MS));

  // 🚨 Re-announce path (D-PREVIEW-10 + concurrent-serve safety). If the port is ALREADY listening
  // — either because a prior `serve` call started it, or `$AGENT_MEMORY/bootstrap.sh` relaunched it
  // post-container-restart, or any other process bound it — DON'T spawn a duplicate. Spawning would
  // immediately fail with EADDRINUSE, but the original liveness probe (which doesn't care which
  // process is listening) would still succeed, leaving an orphan dead bashJob in the registry. Instead
  // we adopt the existing listener: validate its bind address, re-publish the card, return success.
  if (await probePort(p, 800)) {
    if ((await bindScope(p)) === 'loopback') {
      return errorResult(`serve: port ${p} is bound to localhost only — the preview proxy can't reach it. Re-bind to 0.0.0.0 (e.g. --host 0.0.0.0 / -H 0.0.0.0 / HOST=0.0.0.0) and call serve again.`);
    }
    const existing = getPreview(p);
    const url = urlForPort(p);
    const name = input.name ?? existing?.name;
    const adopted: PreviewEntry = {
      port: p, url, name,
      runId: existing?.runId, // keep prior runId if we owned the process; null if pre-existing/adopted
      status: 'ready',
      startedAt: existing?.startedAt ?? Date.now(),
    };
    putPreview(adopted);
    publishPreviewCard({ port: p, url, name, status: 'ready' }, scopeFromCtx(ctx));
    const note = input.command
      ? ' (note: port was already listening; skipped spawn to avoid EADDRINUSE — adopting existing process)'
      : '';
    return textResult(`Preview ready${name ? ` — "${name}"` : ''}: ${url}${note}. An "Open preview" card was posted to the channel.`);
  }

  // Port not currently listening. If we have a stale registry entry (server died since last serve),
  // best-effort reap its bashJob so we don't accumulate dead entries silently.
  const stale = getPreview(p);
  if (stale?.runId) { try { killJob(stale.runId); } catch { /* job already gone */ } }
  if (stale) removePreview(p);

  let runId: string | undefined;
  if (input.command) {
    try {
      // SECURITY-SWEEP: strip the worker's long-lived secrets from the spawned server's env (the
      // command is untrusted model output). The server keeps the non-secret env it needs (PORT,
      // HOST, PATH, NODE_*, etc.); a BYOK app that genuinely needs a provider key should read it
      // from a file/arg, not inherit the worker's fleet creds.
      const proc = spawn('/bin/bash', ['-c', input.command], { cwd: ctx.cwd, env: sanitizedChildEnv() });
      runId = createJob(input.command, proc).id;
    } catch (e) {
      return errorResult(`serve: failed to start command: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (!(await waitForPort(p, budget, ctx.signal))) {
    const tail = runId ? ` Tail the server log with BashOutput run_id=${runId}.` : '';
    return errorResult(`serve: nothing is listening on port ${p} after ${budget}ms.${tail} Confirm the server started and binds 0.0.0.0:${p}.`);
  }

  if ((await bindScope(p)) === 'loopback') {
    return errorResult(`serve: port ${p} is bound to localhost only — the preview proxy can't reach it. Re-bind to 0.0.0.0 (e.g. --host 0.0.0.0 / -H 0.0.0.0 / HOST=0.0.0.0) and call serve again.`);
  }

  const url = urlForPort(p);
  const entry: PreviewEntry = { port: p, url, name: input.name, runId, status: 'ready', startedAt: Date.now() };
  putPreview(entry);
  publishPreviewCard({ port: p, url, name: input.name, status: 'ready' }, scopeFromCtx(ctx));

  const tail = runId ? ` (server run_id=${runId} — BashOutput to tail, \`serve action:"stop" port:${p}\` to stop)` : '';
  return textResult(`Preview ready${input.name ? ` — "${input.name}"` : ''}: ${url}${tail}. An "Open preview" card was posted to the channel.`);
}

function listAction(): ToolResult {
  const items = listPreviews();
  if (items.length === 0) return textResult('No active previews.');
  const lines = items.map(
    (e) => `- port ${e.port}: ${e.url}${e.name ? ` ("${e.name}")` : ''} [${e.status}]${e.runId ? ` run_id=${e.runId}` : ''}`,
  );
  return textResult(`Active previews:\n${lines.join('\n')}`);
}

function stopAction(input: ServeInput, ctx: ToolCtx): ToolResult {
  const port = input.port;
  if (!Number.isInteger(port)) return errorResult('serve: `port` is required for action "stop".');
  const p = port as number;
  const entry = getPreview(p);
  if (!entry) return errorResult(`serve: no preview registered on port ${p} (use action:"list" to see what's exposed).`);
  const killed = entry.runId ? killJob(entry.runId) : false;
  // 🚨 Emit a `status:'closed'` card so the channel's "Open preview" button flips to the greyed
  // "Closed" tag (CardPreviewView in packages/widgets handles the status branch). Without this,
  // the operator still sees a clickable Open button that 502s — bad UX. Publish BEFORE removing
  // the registry entry so the URL/name on the card matches what they saw.
  publishPreviewCard({ port: p, url: entry.url, name: entry.name, status: 'closed' }, scopeFromCtx(ctx));
  removePreview(p);
  return textResult(
    `Preview on port ${p} stopped${killed
      ? ' — server process terminated.'
      : " — note: serve didn't start this server, so the process (if any) is still running; stop it via KillShell or your shell."}; the channel card is now marked closed.`,
  );
}
