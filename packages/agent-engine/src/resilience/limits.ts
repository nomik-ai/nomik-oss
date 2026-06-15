// Operating-limits prompt block — D-HEAL-11, AGENT-RESILIENCE-AND-SELF-HEALING.md §5 (P4).
//
// The agent can only ADAPT to a limit it knows about: told its output cap it writes long results to a
// file; told its turn budget it summarizes-and-continues instead of stalling; told its read cap it
// reads large files in ranges. Values come from the same constants the runtime enforces (single
// source of truth — a test asserts they appear, so the prompt can't silently drift from behavior).

import { DEFAULT_MAX_OUTPUT, MAX_OUTPUT_CAP } from './truncation';

// File caps live in services/runtime-api `WorkspaceFileService` (READ_CAP / RAW_CAP) — a different
// package the worker can't import. Mirrored here as stable, documented values.
const READ_CAP_MB = 2;
const RAW_CAP_MB = 16;

/** Render the operating-limits section for the system prompt. Reads the live env caps so it always
 *  reflects the runtime's actual MAX_TURNS / thread-rate config. */
export function renderOperatingLimits(): string {
  const maxTurns = Number(process.env.WORKER_MAX_TURNS || 100);
  return [
    '## Operating limits (plan within them)',
    `- Output: ~${DEFAULT_MAX_OUTPUT} tokens per reply (auto-extends toward ${MAX_OUTPUT_CAP} when a tool call is cut off). For anything longer, write to a file and reference its path instead of dumping it inline.`,
    `- Steps: up to ${maxTurns} tool-loops per message. As you approach that, summarize progress and continue on the next turn rather than stalling silently.`,
    '- Context: your context window is finite and degrades when overfull. Above ~70% you will be reminded to wrap up or summarize; near the limit, older tool outputs are automatically elided — so capture anything important in a file or your reply before then.',
    `- Files: reading a file returns up to ${READ_CAP_MB} MB (larger files come back as metadata only — read them in ranges). Inline image/PDF preview caps at ${RAW_CAP_MB} MB.`,
    '- Pace: rapid back-and-forth on one thread is rate-limited; space out collaboration.',
    '- Failures: when a tool keeps failing you will see a note in its result — switch tools, change the input, or ask for help instead of retrying the same call.',
  ].join('\n');
}
