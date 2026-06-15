// KillShell tool — SIGTERM a background Bash job by its run_id. The job record stays in the
// registry (so BashOutput can still tail any final output + see the exit) until evicted by the
// registry's LRU pressure or a worker restart.

import type { Tool, ToolCtx, ToolResult } from './types';
import { errorResult, textResult } from './types';
import { getJob, killJob } from './bashJobs';

interface KillShellInput {
  run_id: string;
}

export const KillShellTool: Tool = {
  name: 'KillShell',  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: [
    'Terminate a background Bash job (SIGTERM, then SIGKILL after 2s if it ignores). The job',
    'record stays so you can still BashOutput any final output. Returns isError if the job',
    'doesn\'t exist or has already exited.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      run_id: { type: 'string', description: 'The run_id from Bash(run_in_background:true)' },
    },
    required: ['run_id'],
  },
  async execute(rawInput, _ctx: ToolCtx): Promise<ToolResult> {
    const input = rawInput as KillShellInput;
    if (!input?.run_id) return errorResult('KillShell: run_id is required');

    const job = getJob(input.run_id);
    if (!job) return errorResult(`KillShell: no job with run_id=${input.run_id}`);
    if (job.exitCode !== null || job.signal !== null) {
      return errorResult(`KillShell: job ${input.run_id} has already exited (code=${job.exitCode}, signal=${job.signal})`);
    }

    const killed = killJob(input.run_id, 'SIGTERM');
    if (!killed) return errorResult(`KillShell: job ${input.run_id} could not be terminated`);

    // SIGKILL escalation after 2s grace — same pattern as foreground Bash timeout.
    setTimeout(() => {
      const j = getJob(input.run_id);
      if (j && j.exitCode === null && j.signal === null) {
        try { j.proc.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }, 2_000).unref();

    return textResult(`Sent SIGTERM to background job ${input.run_id}. Use BashOutput to see any final output.`);
  },
};
