// Bash tool — run a shell command in /bin/bash. Two modes:
//   • Foreground (default): execute, wait for exit, return captured output. Honors AbortSignal +
//     timeout. The CLI default is 120s; max 600s. Use for short commands and tests.
//   • Background (run_in_background: true): spawn detached, register in bashJobs, return a run_id
//     IMMEDIATELY. Agent tails output with BashOutput and terminates with KillShell. Use for
//     long-running tasks (dev servers, watchers, big builds, integration tests).

import { spawn } from 'node:child_process';
import type { Tool, ToolCtx, ToolResult } from './types';
import { errorResult, textResult } from './types';
import { createJob } from './bashJobs';
import { sanitizedChildEnv } from './childEnv';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_INLINE_OUTPUT_BYTES = 32 * 1024; // 32 KB foreground cap; agent should redirect to a file otherwise

interface BashInput {
  command: string;
  description?: string;
  timeout?: number;
  run_in_background?: boolean;
}

export const BashTool: Tool = {
  name: 'Bash',  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  description: [
    'Run a shell command in /bin/bash. Streams output, captures stdout+stderr together. Default',
    'timeout 120s, max 600s. For long-running tasks (servers/watchers/builds), set run_in_background',
    'to true — returns a run_id immediately; tail with BashOutput, terminate with KillShell. The',
    'cwd is the agent\'s workspace. Use quoting carefully (the command is passed to `bash -c`).',
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      command: { type: 'string', description: 'Shell command (passed to bash -c)' },
      description: { type: 'string', description: 'Optional one-line description for activity log' },
      timeout: { type: 'integer', minimum: 1, maximum: MAX_TIMEOUT_MS, description: `ms; default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}` },
      run_in_background: { type: 'boolean', description: 'Spawn + return immediately; tail with BashOutput' },
    },
    required: ['command'],
  },
  async execute(rawInput, ctx: ToolCtx): Promise<ToolResult> {
    const input = rawInput as BashInput;
    if (!input?.command || typeof input.command !== 'string') {
      return errorResult('Bash: command is required (non-empty string)');
    }

    if (input.run_in_background) {
      return runBackground(input, ctx);
    }
    return runForeground(input, ctx);
  },
};

async function runForeground(input: BashInput, ctx: ToolCtx): Promise<ToolResult> {
  const timeout = Math.min(MAX_TIMEOUT_MS, Math.max(1, input.timeout ?? DEFAULT_TIMEOUT_MS));

  return new Promise<ToolResult>((resolve) => {
    const proc = spawn('/bin/bash', ['-c', input.command], {
      cwd: ctx.cwd,
      // SECURITY-SWEEP: strip the worker's long-lived secrets (NATS_CREDS, provider keys,
      // AGENT_API_TOKEN, …) from the shell's env — the command is untrusted model output and could
      // otherwise `env`/`cat /proc/self/environ` them out. The worker process keeps its own env.
      env: sanitizedChildEnv(),
      signal: ctx.signal,
    });

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let done = false;
    let timedOut = false;
    const append = (b: Buffer) => {
      totalBytes += b.byteLength;
      if (truncated) return;
      const remaining = MAX_INLINE_OUTPUT_BYTES - chunks.reduce((n, c) => n + c.byteLength, 0);
      if (remaining <= 0) {
        truncated = true;
        return;
      }
      if (b.byteLength <= remaining) {
        chunks.push(b);
      } else {
        chunks.push(b.subarray(0, remaining));
        truncated = true;
      }
    };
    proc.stdout.on('data', append);
    proc.stderr.on('data', append);

    // Resolve on EXIT (the bash process ended) — NOT on 'close' (which also waits for the child's
    // stdio streams to hit EOF). A command that backgrounds a long-lived child — e.g.
    // `python3 -m http.server 3030 & sleep 2; curl …` — leaves that child holding the inherited
    // stdout/stderr pipe open indefinitely; 'close' would then NEVER fire and the tool (and so the
    // whole agent turn) would deadlock. We return as soon as the command itself completes; if the
    // agent wants a durable server it should use run_in_background instead of foregrounding it.
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // Stop accumulating + release our read-ends so a surviving backgrounded child can't keep this
      // promise (or the worker's FDs) alive. destroy() is idempotent + safe.
      proc.stdout?.removeListener('data', append);
      proc.stderr?.removeListener('data', append);
      proc.stdout?.destroy();
      proc.stderr?.destroy();
      proc.unref();
      const out = Buffer.concat(chunks).toString('utf8');
      const note = truncated
        ? `\n\n[output truncated at ${MAX_INLINE_OUTPUT_BYTES} bytes; ${totalBytes} total. Redirect to a file + Read with a limit for large outputs.]`
        : '';
      const exitInfo = timedOut
        ? `[killed after ${timeout}ms timeout — for a server/watcher/long build, use run_in_background:true instead]`
        : signal
          ? `[exited with signal ${signal}]`
          : code === 0
            ? ''
            : `[exit code ${code}]`;
      const body = [out + note, exitInfo].filter(Boolean).join('\n');
      // Timeout / non-zero exit / signal → isError = true, so Claude treats the output as a tool
      // failure and can act (re-run differently, inspect logs, give up). Empty stdout on success is
      // fine — emit "(no output)" to avoid an empty content block (Anthropic API rejects those).
      // Convention: omit `isError` on success (don't set it to false) — matches Read/Write/Edit/etc.
      const isError = timedOut || code !== 0 || signal !== null;
      const text = body.trim() ? body : '(no output)';
      resolve({
        content: [{ type: 'text', text }],
        ...(isError ? { isError: true } : {}),
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill('SIGTERM'); } catch { /* already gone */ }
      // Escalate to SIGKILL, then force-resolve even if neither 'exit' nor 'error' ever fires (the
      // original hang: bash already exited but a backgrounded child wedged the stdio streams).
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* */ } }, 2_000).unref();
      setTimeout(() => finish(null, 'SIGKILL'), 3_000).unref();
    }, timeout);
    timer.unref();

    proc.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(errorResult(`Bash: spawn failed: ${err.message}`));
    });
    proc.on('exit', (code, signal) => finish(code, signal));
  });
}

async function runBackground(input: BashInput, ctx: ToolCtx): Promise<ToolResult> {
  try {
    const proc = spawn('/bin/bash', ['-c', input.command], {
      cwd: ctx.cwd,
      // SECURITY-SWEEP: same secret-stripped env as the foreground path.
      env: sanitizedChildEnv(),
      // Background jobs are NOT tied to the parent turn's signal — that signal cancels the turn,
      // not the background process. The agent terminates via KillShell.
    });
    const job = createJob(input.command, proc);
    return textResult(`Started background Bash job: run_id=${job.id}\nCommand: ${input.command}\nTail with BashOutput, terminate with KillShell.`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorResult(`Bash: background spawn failed: ${msg}`);
  }
}
