// When a workspace-scoped query keeps the previous scope's rows on screen via
// `placeholderData: keepPreviousData` (the global default — see shared/lib/
// queryClient.ts), `isPlaceholderData` is true for the brief window between a
// scope/filter switch and the new page landing. Without a signal that reads as
// "refreshing," showing the previous workspace's board/goals under the new
// header can look like the switch silently failed.
//
// scopePendingClass() is the shared affordance: a subtle fade the content region
// merges into its className (via `cn`) while the transition is in flight. Pair
// it with `aria-busy={isPlaceholderData}` on the same element so assistive tech
// announces the pending state. Deliberately interaction-preserving (no
// pointer-events:none) — the rows shown are the user's own prior-scope data and
// the window is sub-second; blocking clicks would feel laggier than it helps.
export function scopePendingClass(isPending: boolean): string {
  return isPending
    ? 'opacity-60 transition-opacity duration-200'
    : 'transition-opacity duration-200'
}

// The inverse choice for SENSITIVE, actionable workspace-scoped queries — pending
// approvals, money balances/payments, standing grants. These OPT OUT of the global
// `keepPreviousData` default (see shared/lib/queryClient.ts): on a workspace switch
// we must not show the prior tenant's approvals/figures for even a frame. A misread
// "$4,200 pending" or a stale resolve button under the new workspace header is worse
// than a sub-second skeleton — for money and security gates, a clean load is the
// honest default. Pass as `placeholderData: noScopeBleed`. A placeholderData
// FUNCTION that returns undefined unambiguously disables placeholder reuse (clearer
// and safer than relying on `placeholderData: undefined` winning the options merge
// against the inherited default).
export const noScopeBleed = (): undefined => undefined
