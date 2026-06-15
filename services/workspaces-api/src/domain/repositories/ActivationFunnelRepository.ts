// 🟢 DOMAIN LAYER - the activation funnel (gaps/12 A2, PRODUCT-ONBOARDING.md §5).
//
// The five signals that say onboarding WORKED, computed from the live tables that
// already record them — the tables ARE the instrumentation (no double-write into
// the audit log to drift from ground truth, no new tables):
//   squadStaffed       — first non-Oracle agent staffed (template instantiate)
//   firstGoal          — first goal stated (the goal spine, mig 207 family)
//   firstValue         — first board task reaching `done` OR first approval resolved
//                        toward execution, whichever came first ("first value")
//   connectorBound     — first integration connected (connector_binding)
//   returnedWithin24h  — the owner came BACK: a NEW login-session family within
//                        24h after workspace creation (rotations stay in-family,
//                        so a new family is a genuine return, not a token refresh)

export interface ActivationSignal {
  reached: boolean;
  /** ISO timestamp of the moment the signal first fired; null while unreached. */
  at: string | null;
}

export interface ActivationFunnel {
  workspaceCreatedAt: string;
  signals: {
    squadStaffed: ActivationSignal;
    firstGoal: ActivationSignal;
    firstValue: ActivationSignal;
    connectorBound: ActivationSignal;
    returnedWithin24h: ActivationSignal;
  };
}

export interface ActivationFunnelRepository {
  /** One snapshot per workspace; null when the workspace doesn't exist (404 signal). */
  snapshot(workspaceId: string): Promise<ActivationFunnel | null>;
}
