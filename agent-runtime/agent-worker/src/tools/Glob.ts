// Glob tool — file discovery by glob pattern. Backed by `rg --files -g <pattern>` (ripgrep is in
// the sandbox image per Dockerfile § Tier-1 toolbelt). Returns paths sorted by modification time
// DESCENDING — freshest first — matching the Claude CLI built-in's behavior. Same binary as Grep,
// so behavior + glob semantics are consistent.

import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import type { Tool, ToolCtx, ToolResult } from './types';
import { errorResult, textResult } from './types';
import { resolveJailedPath, JailEscapeError } from './jail';

const MAX_RESULTS_DEFAULT = 200;

interface GlobInput {
  pattern: string;
  path?: string;
  limit?: number;
}

export const GlobTool: Tool = {
  name: 'Glob',  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: [
    'Find files matching a glob pattern. Examples: `**/*.ts`, `src/**/*.py`, `*.md`. Returns paths',
    'sorted by modification time (newest first), capped at 200 results by default. Searches under',
    '`path` (default: agent cwd). Use Grep when you need to search file CONTENTS, not names.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      pattern: { type: 'string', description: 'Glob pattern (e.g. **/*.ts)' },
      path: { type: 'string', description: 'Root directory; default = agent cwd' },
      limit: { type: 'integer', minimum: 1, description: 'Max results; default 200' },
    },
    required: ['pattern'],
  },
  async execute(rawInput, ctx: ToolCtx): Promise<ToolResult> {
    const input = rawInput as GlobInput;
    if (!input?.pattern) return errorResult('Glob: pattern is required');

    // Jail the search ROOT to the workspace. ripgrep does not follow symlinks (no -L), so matches
    // stay inside the jailed root once the root itself is contained.
    let root: string;
    try {
      root = await resolveJailedPath(input.path ?? '.', ctx.cwd);
    } catch (err) {
      if (err instanceof JailEscapeError) return errorResult(`Glob: ${err.message}`);
      throw err;
    }
    const limit = Math.max(1, input.limit ?? MAX_RESULTS_DEFAULT);

    const paths = await new Promise<{ files: string[]; err?: string }>((res) => {
      const proc = spawn('rg', ['--files', '-g', input.pattern, root], { signal: ctx.signal });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      proc.stdout.on('data', (b) => out.push(b));
      proc.stderr.on('data', (b) => err.push(b));
      proc.on('error', (e) => res({ files: [], err: e.message }));
      proc.on('close', (code) => {
        if (code !== 0 && code !== 1) {
          return res({ files: [], err: Buffer.concat(err).toString('utf8') || `rg exited ${code}` });
        }
        const lines = Buffer.concat(out).toString('utf8').split('\n').filter(Boolean);
        res({ files: lines });
      });
    });

    if (paths.err) return errorResult(`Glob: ${paths.err}`);

    const stamped = await Promise.all(
      paths.files.map(async (f) => {
        try {
          const s = await stat(f);
          return { file: f, mtime: s.mtimeMs };
        } catch {
          return { file: f, mtime: 0 };
        }
      }),
    );
    stamped.sort((a, b) => b.mtime - a.mtime);

    const truncated = stamped.length > limit;
    const slice = stamped.slice(0, limit);
    const body = slice.map((s) => s.file).join('\n');
    const note = truncated ? `\n\n[${stamped.length} total matches; showing newest ${limit}]` : '';

    if (slice.length === 0) return textResult('(no matches)');
    return textResult(body + note);
  },
};
