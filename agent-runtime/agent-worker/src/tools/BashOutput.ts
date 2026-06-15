// BashOutput tool — tail a background Bash job by its run_id. Returns the DELTA since the last
// BashOutput call (cumulative offset tracked in the job) so the agent doesn't re-see the same
// bytes turn after turn. On the first call, returns everything currently buffered.

import type { Tool, ToolCtx, ToolResult } from './types';
import { errorResult, textResult } from './types';
import { getJob } from './bashJobs';

interface BashOutputInput {
  run_id: string;
  /** Optional rg-style filter — only return lines that match this regex. Useful for tailing a
   *  noisy server log + watching for a specific event. */
  filter?: string;
}

export const BashOutputTool: Tool = {
  name: 'BashOutput',  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: [
    'Read NEW output (since the last call) from a background Bash job. Returns "(no new output)"',
    'if nothing accumulated since the previous read. Includes the job status (running / exited).',
    'Optional `filter` regex narrows lines (useful for noisy logs).',
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      run_id: { type: 'string', description: 'The run_id returned by Bash with run_in_background=true' },
      filter: { type: 'string', description: 'Optional regex filter (JavaScript syntax)' },
    },
    required: ['run_id'],
  },
  async execute(rawInput, _ctx: ToolCtx): Promise<ToolResult> {
    const input = rawInput as BashOutputInput;
    if (!input?.run_id) return errorResult('BashOutput: run_id is required');

    const job = getJob(input.run_id);
    if (!job) return errorResult(`BashOutput: no job with run_id=${input.run_id}`);

    // 🚨 Validate the filter regex FIRST — before the no-new-output early return. A bad input
    // shape (e.g. `filter: '('`) is the agent's mistake and must surface regardless of whether
    // the buffer happens to be empty at this instant; otherwise the failure mode is
    // race-condition flaky (works when output has accumulated, silently ignores invalid regex
    // when it hasn't).
    let re: RegExp | undefined;
    if (input.filter) {
      try {
        re = new RegExp(input.filter);
      } catch (err) {
        return errorResult(`BashOutput: invalid filter regex: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Compute the delta: bytes written since lastReadTotal. If the buffer's been ring-dropped
    // past that offset, we surface that gap clearly so the agent knows it missed some output.
    const newBytes = job.totalWritten - job.lastReadTotal;
    const buffered = Buffer.concat(job.buffer).toString('utf8');
    const droppedAhead = Math.max(0, newBytes - job.bufferBytes);

    job.lastReadTotal = job.totalWritten;

    const status = job.exitCode !== null
      ? `[exit code ${job.exitCode}]`
      : job.signal !== null
        ? `[exited with signal ${job.signal}]`
        : '[running]';

    if (newBytes === 0) {
      return textResult(`(no new output) ${status}`);
    }

    let body = buffered;
    if (re) {
      body = body.split('\n').filter((l) => re!.test(l)).join('\n');
      if (!body) body = '(no lines matched filter)';
    }

    const dropNote = droppedAhead > 0
      ? `\n\n[output buffer overflow: ${droppedAhead} bytes were dropped from the ring before this read. Use KillShell + a fresh foreground Bash with redirection to a file for very chatty processes.]`
      : '';

    return textResult(`${body}\n${status}${dropNote}`);
  },
};
