// Write tool — in-process filesystem write. Overwrites if the file exists; creates the parent
// directory tree as needed. Mirrors the Claude CLI built-in's semantics: no `append` flag, no
// partial writes, no implicit trailing newline normalization.

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Tool, ToolCtx, ToolResult } from './types';
import { errorResult, textResult } from './types';
import { resolveJailedPath, JailEscapeError } from './jail';

interface WriteInput {
  file_path: string;
  content: string;
}

export const WriteTool: Tool = {
  name: 'Write',  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  description: [
    'Write a file to the local filesystem. Overwrites the file if it already exists; creates parent',
    'directories as needed. file_path must be absolute OR relative to the agent\'s working directory.',
    'Prefer Edit for surgical changes to existing files — Write replaces the entire content.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      file_path: { type: 'string', description: 'Absolute path or relative-to-cwd path' },
      content: { type: 'string', description: 'Full file content to write' },
    },
    required: ['file_path', 'content'],
  },
  async execute(rawInput, ctx: ToolCtx): Promise<ToolResult> {
    const input = rawInput as WriteInput;
    if (!input?.file_path) return errorResult('Write: file_path is required');
    if (input.content === undefined) return errorResult('Write: content is required');

    let abs: string;
    try {
      abs = await resolveJailedPath(input.file_path, ctx.cwd);
    } catch (err) {
      if (err instanceof JailEscapeError) return errorResult(`Write: ${err.message}`);
      throw err;
    }

    try {
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, input.content, 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return errorResult(`Write: ${msg}`);
    }

    return textResult(`Wrote ${input.content.length} bytes to ${abs}`);
  },
};
