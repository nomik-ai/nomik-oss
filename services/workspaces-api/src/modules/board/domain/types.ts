// 🟢 DOMAIN LAYER — next-UX P3 board read-model view (from TASK RECORDS — workspace.record,
// object_type='task'; BOARD-ON-RECORDS Stage A). A projection of the KV task (system-of-record);
// lossy on log/artifacts (those stay in KV).

import type { FeedActor } from '../../../domain/actor';

export interface BoardTaskView {
  readonly taskId: string;
  readonly channelId: string;
  readonly goalId: string | null;
  readonly workflowRunId: string | null;
  readonly parentTaskId: string | null;
  readonly title: string;
  readonly state: string;
  readonly priority: string | null;
  /** Raw owner agent ids (kept for counts/empty checks). */
  readonly owners: string[];
  /** Owners resolved server-side to {kind,label} — the card's ●/▢ crew marker (frame f10). */
  readonly crew: ReadonlyArray<FeedActor>;
  readonly createdBy: string | null;
  /** `createdBy` resolved server-side to {kind,label} — the detail drawer's provenance line (null if the
   *  creator can't be resolved to a real human/agent). The FE can't resolve a principal id to agent-vs-human. */
  readonly creator: FeedActor | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}

export interface ListBoardTasksOptions {
  // `goalId: null` → tasks NOT attributed to any goal; a value → that goal's tasks; omitted → all.
  readonly goalId?: string | null;
  readonly channelId?: string; // a board scope (global | grp.* | dm.*)
  readonly state?: string;
  readonly limit?: number;
}
