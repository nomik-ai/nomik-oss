// Background Bash job registry — worker-process singleton. Bash.run_in_background spawns a
// detached process and stashes it here keyed by run_id. BashOutput tails it (delta-since-last-read).
// KillShell SIGTERMs it. The registry caps total + per-job buffer size so a runaway background
// job can't OOM the worker.

import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export interface BashJob {
  readonly id: string;
  readonly command: string;
  readonly startedAt: number;
  readonly proc: ChildProcess;
  /** Per-job ring buffer: keep the last MAX_BUFFER_BYTES of output. Older bytes are dropped. */
  buffer: Buffer[];
  bufferBytes: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Bytes consumed by the latest BashOutput call — next call returns the delta after this offset.
   *  Tracks total cumulative bytes WRITTEN, not buffered (some may have been dropped from the ring). */
  totalWritten: number;
  /** Total bytes the last BashOutput read consumed (cumulative, monotonic). */
  lastReadTotal: number;
}

const MAX_BUFFER_BYTES = 1024 * 1024; // 1 MB per job
const MAX_JOBS = 32;

const jobs = new Map<string, BashJob>();

export function createJob(command: string, proc: ChildProcess): BashJob {
  if (jobs.size >= MAX_JOBS) {
    // Evict the OLDEST finished job to make room. If all are running, refuse.
    for (const [id, j] of jobs) {
      if (j.exitCode !== null || j.signal !== null) {
        jobs.delete(id);
        break;
      }
    }
    if (jobs.size >= MAX_JOBS) {
      throw new Error(`background Bash registry full (${MAX_JOBS} jobs; kill or wait for finished)`);
    }
  }

  const job: BashJob = {
    id: randomUUID(),
    command,
    startedAt: Date.now(),
    proc,
    buffer: [],
    bufferBytes: 0,
    exitCode: null,
    signal: null,
    totalWritten: 0,
    lastReadTotal: 0,
  };

  const appendChunk = (chunk: Buffer) => {
    job.buffer.push(chunk);
    job.bufferBytes += chunk.byteLength;
    job.totalWritten += chunk.byteLength;
    while (job.bufferBytes > MAX_BUFFER_BYTES && job.buffer.length > 0) {
      const dropped = job.buffer.shift()!;
      job.bufferBytes -= dropped.byteLength;
    }
  };
  proc.stdout?.on('data', appendChunk);
  proc.stderr?.on('data', appendChunk);
  proc.on('exit', (code, sig) => {
    job.exitCode = code;
    job.signal = sig;
  });

  jobs.set(job.id, job);
  return job;
}

export function getJob(id: string): BashJob | undefined {
  return jobs.get(id);
}

export function listJobs(): BashJob[] {
  return Array.from(jobs.values());
}

export function killJob(id: string, signal: NodeJS.Signals = 'SIGTERM'): boolean {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.exitCode !== null || job.signal !== null) return false;
  job.proc.kill(signal);
  return true;
}

export function removeJob(id: string): boolean {
  return jobs.delete(id);
}

/** TEST helper — wipe the registry. Production code should never touch this. */
export function _resetForTests(): void {
  for (const [, j] of jobs) {
    if (j.exitCode === null && j.signal === null) {
      try { j.proc.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }
  jobs.clear();
}
