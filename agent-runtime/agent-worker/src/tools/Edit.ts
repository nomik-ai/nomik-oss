// Edit tool — surgical string replacement in an existing file. The Claude CLI built-in's
// semantics: exact-string match of `old_string` to `new_string`. Fails if 0 matches (file unchanged)
// OR if >1 matches and `replace_all` is not true (ambiguous — model should provide more context).

import { readFile, writeFile } from 'node:fs/promises';
import type { Tool, ToolCtx, ToolResult } from './types';
import { errorResult, textResult } from './types';
import { resolveJailedPath, JailEscapeError } from './jail';

interface EditInput {
  file_path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

export const EditTool: Tool = {
  name: 'Edit',  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  description: [
    'Replace an exact-string match in a file. Fails if `old_string` does not appear, or if it appears',
    'more than once and `replace_all` is not true (provide more surrounding context to disambiguate,',
    'or set `replace_all` to true). old_string and new_string must be different. For multiple changes',
    'to the same file, prefer MultiEdit (atomic across all edits).',
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      file_path: { type: 'string', description: 'Absolute path or relative-to-cwd path' },
      old_string: { type: 'string', description: 'Exact substring to replace (must match verbatim)' },
      new_string: { type: 'string', description: 'Replacement text' },
      replace_all: { type: 'boolean', description: 'Replace all occurrences; default false (errors on >1 match)' },
    },
    required: ['file_path', 'old_string', 'new_string'],
  },
  async execute(rawInput, ctx: ToolCtx): Promise<ToolResult> {
    const input = rawInput as EditInput;
    if (!input?.file_path) return errorResult('Edit: file_path is required');
    if (input.old_string === undefined) return errorResult('Edit: old_string is required');
    if (input.new_string === undefined) return errorResult('Edit: new_string is required');
    if (input.old_string === input.new_string) return errorResult('Edit: old_string and new_string must differ');

    let abs: string;
    try {
      abs = await resolveJailedPath(input.file_path, ctx.cwd);
    } catch (err) {
      if (err instanceof JailEscapeError) return errorResult(`Edit: ${err.message}`);
      throw err;
    }

    let raw: string;
    try {
      raw = await readFile(abs, 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return errorResult(`Edit: ${msg}`);
    }

    const matches = countOccurrences(raw, input.old_string);
    if (matches === 0) {
      return errorResult(`Edit: old_string not found in ${abs}`);
    }
    if (matches > 1 && !input.replace_all) {
      return errorResult(`Edit: old_string appears ${matches} times; provide more context or set replace_all: true`);
    }

    const next = input.replace_all
      ? raw.split(input.old_string).join(input.new_string)
      : raw.replace(input.old_string, input.new_string);

    try {
      await writeFile(abs, next, 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return errorResult(`Edit: write failed: ${msg}`);
    }

    return textResult(`Edited ${abs} (${matches} replacement${matches === 1 ? '' : 's'})`);
  },
};

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}
