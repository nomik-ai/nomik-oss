// 🟢 next-UX P4 (frame 14) — the agent REACH matrix: what connectors an agent may call, derived
// from the workspace's real connector bindings + the ConnectionResolver fail-closed rule (the
// SINGLE source of truth, ConnectionResolver.ts §7.0 / D-CPB-4/12). NOT a parallel display:
//   - a workspace-shared binding (`bound_principal_id IS NULL`) is reachable by ANY agent;
//   - a personal binding (`bound_principal_id` set) is reachable ONLY on behalf of that human —
//     an autonomous agent (no waker) fail-closes to shared-only, so a kind with ONLY personal
//     bindings shows UNREACHABLE.
// The money/destructive gate floor (always-approval) is invariant and stated alongside.
// Pure — no DB, no I/O; unit-tested. The controller feeds it `listForWorkspace()` rows.

/** The minimal binding shape the matrix needs (a subset of ConnectorBindingRow). */
export interface ReachBinding {
  kind: string;
  status: string;
  boundPrincipalId: string | null;
}

export interface ReachRow {
  kind: string;
  /** A native agent may call this kind: true when a workspace-shared active binding exists. */
  reachable: boolean;
  /** 'workspace-shared' = at least one shared binding (reachable); 'personal-only' = only personal
   *  bindings exist → unreachable to autonomous agents (the fail-closed rule, made legible). */
  scope: 'workspace-shared' | 'personal-only';
  /** Active bindings of this kind (shared + personal), for the "N connected" hint. */
  bindingCount: number;
}

export interface ReachMatrix {
  rows: ReachRow[];
  /** The invariant floor — surfaced as the persistent footnote (frame 14). */
  gate: { moneyAlwaysApproval: true; destructiveAlwaysApproval: true };
  /** The fail-closed rule, restated for the UI's greyed personal rows. */
  autonomousPersonalUnreachable: true;
}

/** Build the reach matrix from the workspace's connector bindings. Only ACTIVE bindings count
 *  (a pending/revoked/broken connection isn't reachable). One row per kind, kinds sorted so the
 *  reachable (shared) ones lead, then alphabetical — the operator reads "what's usable" first. */
export function buildReachMatrix(bindings: ReachBinding[]): ReachMatrix {
  const byKind = new Map<string, { shared: boolean; count: number }>();
  for (const b of bindings) {
    if (b.status !== 'active') continue;
    const entry = byKind.get(b.kind) ?? { shared: false, count: 0 };
    entry.count += 1;
    if (b.boundPrincipalId === null) entry.shared = true;
    byKind.set(b.kind, entry);
  }
  const rows: ReachRow[] = [...byKind.entries()]
    .map(([kind, { shared, count }]) => ({
      kind,
      reachable: shared,
      scope: shared ? ('workspace-shared' as const) : ('personal-only' as const),
      bindingCount: count,
    }))
    .sort((a, b) => Number(b.reachable) - Number(a.reachable) || a.kind.localeCompare(b.kind));
  return {
    rows,
    gate: { moneyAlwaysApproval: true, destructiveAlwaysApproval: true },
    autonomousPersonalUnreachable: true,
  };
}
