// Grep tool — file-content search backed by ripgrep (`rg`). The CLI built-in's surface: a regex
// pattern + optional path/glob filter + three output modes (content lines, files-with-matches,
// match count). Same binary as Glob. Multiline + case-insensitive flags map to rg's -U/-i.

import { spawn } from 'node:child_process';
import type { Tool, ToolCtx, ToolResult } from './types';
import { errorResult, textResult } from './types';
import { resolveJailedPath, JailEscapeError } from './jail';

const MAX_LINES_DEFAULT = 200;

type OutputMode = 'content' | 'files_with_matches' | 'count';

interface GrepInput {
  pattern: string;
  path?: string;
  glob?: string;
  type?: string;
  output_mode?: OutputMode;
  '-i'?: boolean;
  '-n'?: boolean;
  '-A'?: number;
  '-B'?: number;
  '-C'?: number;
  multiline?: boolean;
  head_limit?: number;
}

export const GrepTool: Tool = {
  name: 'Grep',  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: [
    'Search file contents with a regex pattern. Backed by ripgrep (`rg`). Three output modes:',
    '`content` (matching lines, default), `files_with_matches` (paths only — cheap), `count` (count',
    'per file). Filter by `glob` (e.g. `*.ts`) or `type` (e.g. `js`, `py`). Multiline mode (`-U`)',
    'lets the pattern span newlines. Pattern is rg regex syntax (Rust regex, similar to Perl/PCRE).',
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      pattern: { type: 'string', description: 'Regex pattern (rg syntax)' },
      path: { type: 'string', description: 'Search root; default = agent cwd' },
      glob: { type: 'string', description: 'Glob filter (e.g. *.ts)' },
      type: { type: 'string', description: 'File type filter (e.g. js, py)' },
      output_mode: {
        type: 'string',
        enum: ['content', 'files_with_matches', 'count'],
        description: 'Default: content',
      },
      '-i': { type: 'boolean', description: 'Case-insensitive' },
      '-n': { type: 'boolean', description: 'Show line numbers (content mode)' },
      '-A': { type: 'integer', minimum: 0, description: 'Lines AFTER each match' },
      '-B': { type: 'integer', minimum: 0, description: 'Lines BEFORE each match' },
      '-C': { type: 'integer', minimum: 0, description: 'Lines AROUND each match' },
      multiline: { type: 'boolean', description: 'Enable multi-line mode (-U)' },
      head_limit: { type: 'integer', minimum: 1, description: 'Cap on output lines; default 200' },
    },
    required: ['pattern'],
  },
  async execute(rawInput, ctx: ToolCtx): Promise<ToolResult> {
    const input = rawInput as GrepInput;
    if (!input?.pattern) return errorResult('Grep: pattern is required');

    const mode: OutputMode = input.output_mode ?? 'content';
    // Jail the search ROOT to the workspace. ripgrep does not follow symlinks (no -L), so matches
    // stay inside the jailed root once the root itself is contained.
    let root: string;
    try {
      root = await resolveJailedPath(input.path ?? '.', ctx.cwd);
    } catch (err) {
      if (err instanceof JailEscapeError) return errorResult(`Grep: ${err.message}`);
      throw err;
    }
    const limit = Math.max(1, input.head_limit ?? MAX_LINES_DEFAULT);

    const args: string[] = [];
    if (mode === 'files_with_matches') args.push('-l');
    else if (mode === 'count') args.push('-c');
    else if (input['-n']) args.push('-n');

    if (input['-i']) args.push('-i');
    if (input.multiline) args.push('-U', '--multiline-dotall');
    if (input.glob) args.push('-g', input.glob);
    if (input.type) args.push('-t', input.type);
    if (mode === 'content') {
      if (input['-A'] !== undefined) args.push('-A', String(input['-A']));
      if (input['-B'] !== undefined) args.push('-B', String(input['-B']));
      if (input['-C'] !== undefined) args.push('-C', String(input['-C']));
    }
    args.push('--', input.pattern, root);

    const result = await new Promise<{ lines: string[]; err?: string }>((res) => {
      const proc = spawn('rg', args, { signal: ctx.signal });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      proc.stdout.on('data', (b) => out.push(b));
      proc.stderr.on('data', (b) => err.push(b));
      proc.on('error', (e) => res({ lines: [], err: e.message }));
      proc.on('close', (code) => {
        // rg exit codes: 0 = matches found, 1 = no matches (NOT an error), 2 = error.
        if (code === 1) return res({ lines: [] });
        if (code !== 0) {
          return res({ lines: [], err: Buffer.concat(err).toString('utf8') || `rg exited ${code}` });
        }
        const lines = Buffer.concat(out).toString('utf8').split('\n').filter((l) => l.length > 0);
        res({ lines });
      });
    });

    if (result.err) return errorResult(`Grep: ${result.err}`);
    if (result.lines.length === 0) return textResult('(no matches)');

    const truncated = result.lines.length > limit;
    const slice = result.lines.slice(0, limit);
    const note = truncated ? `\n\n[${result.lines.length} total lines; showing first ${limit}]` : '';
    return textResult(slice.join('\n') + note);
  },
};
