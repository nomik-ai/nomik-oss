// MultiEdit tool — atomic sequence of Edit-style replacements on a single file. Each edit applies
// to the RESULT of the previous edit (so later edits can target text introduced by earlier ones).
// Atomic: if any edit fails (0 or ambiguous matches), the file is NOT written — caller sees the
// failing index + reason, fixes it, retries the whole sequence.

import { readFile, writeFile } from 'node:fs/promises';
import type { Tool, ToolCtx, ToolResult } from './types';
import { errorResult, textResult } from './types';
import { resolveJailedPath, JailEscapeError } from './jail';

interface MultiEditOp {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

interface MultiEditInput {
  file_path: string;
  edits: MultiEditOp[];
}

export const MultiEditTool: Tool = {
  name: 'MultiEdit',  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  description: [
    'Apply a sequence of exact-string replacements to a file ATOMICALLY. Each edit operates on the',
    'result of the previous edit (so later edits can target text introduced by earlier ones). If ANY',
    'edit in the sequence fails (no match, or ambiguous match without replace_all), the file is NOT',
    'modified and you receive the failing index + reason. Prefer this over multiple Edit calls when',
    'you need atomicity (e.g. renaming a symbol + its import in one go).',
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      file_path: { type: 'string', description: 'Absolute path or relative-to-cwd path' },
      edits: {
        type: 'array',
        minItems: 1,
        description: 'Ordered list of edits applied left-to-right',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['old_string', 'new_string'],
          properties: {
            old_string: { type: 'string' },
            new_string: { type: 'string' },
            replace_all: { type: 'boolean' },
          },
        },
      },
    },
    required: ['file_path', 'edits'],
  },
  async execute(rawInput, ctx: ToolCtx): Promise<ToolResult> {
    const input = rawInput as MultiEditInput;
    if (!input?.file_path) return errorResult('MultiEdit: file_path is required');
    if (!Array.isArray(input.edits) || input.edits.length === 0) {
      return errorResult('MultiEdit: edits must be a non-empty array');
    }

    let abs: string;
    try {
      abs = await resolveJailedPath(input.file_path, ctx.cwd);
    } catch (err) {
      if (err instanceof JailEscapeError) return errorResult(`MultiEdit: ${err.message}`);
      throw err;
    }

    let current: string;
    try {
      current = await readFile(abs, 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return errorResult(`MultiEdit: ${msg}`);
    }

    let totalReplacements = 0;
    for (let i = 0; i < input.edits.length; i++) {
      const op = input.edits[i];
      if (op.old_string === op.new_string) {
        return errorResult(`MultiEdit: edits[${i}] old_string and new_string must differ`);
      }
      const matches = countOccurrences(current, op.old_string);
      if (matches === 0) {
        return errorResult(`MultiEdit: edits[${i}] old_string not found (sequence aborted; file unchanged)`);
      }
      if (matches > 1 && !op.replace_all) {
        return errorResult(`MultiEdit: edits[${i}] old_string appears ${matches} times; provide more context or set replace_all: true (sequence aborted; file unchanged)`);
      }
      current = op.replace_all
        ? current.split(op.old_string).join(op.new_string)
        : current.replace(op.old_string, op.new_string);
      totalReplacements += matches;
    }

    try {
      await writeFile(abs, current, 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return errorResult(`MultiEdit: write failed: ${msg}`);
    }

    return textResult(`Applied ${input.edits.length} edits to ${abs} (${totalReplacements} total replacements)`);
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
