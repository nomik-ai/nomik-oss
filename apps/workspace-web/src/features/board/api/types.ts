// next-UX P3 (M3), frame f11 — the board read-model shapes. Mirrors workspaces-api BoardTaskView: a
// projection of the KV task (the system-of-record), lossy on log/artifacts. `state`/`priority` are
// free strings (they mirror KV, which has no CHECK) — the Kanban tolerates unknown values.

/** An owner resolved server-side from identity.principals — the card's ●/▢ crew marker. Board owners
 *  are agents, so `kind` is 'agent'; the FE never resolves the raw agent_id (it would mislabel an owner
 *  absent from the loaded roster as a "Member"). */
export interface BoardCrewActor {
  kind: 'human' | 'agent'
  label: string
  principalId?: string
}

export interface BoardTask {
  taskId: string
  channelId: string
  goalId: string | null
  workflowRunId: string | null
  parentTaskId: string | null
  title: string
  state: string
  priority: string | null
  owners: string[]
  /** Owners resolved server-side to {kind,label} — render via CrewStack, never useDirectory. */
  crew: BoardCrewActor[]
  createdBy: string | null
  /** `createdBy` resolved server-side to {kind,label} — the detail drawer's provenance (null if absent). */
  creator: BoardCrewActor | null
  createdAt: string | null
  updatedAt: string | null
}

export interface ListBoardTasksParams {
  /** 'none' → unattributed tasks; a uuid → that goal's tasks; omitted → all. */
  goal?: string
  /** A board scope: 'global' | 'grp.*' | 'dm.*'. */
  channel?: string
  state?: string
  limit?: number
}
