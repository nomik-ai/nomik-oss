// 🟢 DOMAIN — BROWSER-CONTROL gate policy (pure, total → unit-tested).
//
// The decision the browser unit's broker (HttpGate) receives for a CONSEQUENTIAL action.
// On the CLOUD path reads are forwarded by the broker WITHOUT a gate call (the DOM is the agent's
// own ephemeral page), so this normally only sees writes. On the DEVICE/relay path (the agent
// drives the USER'S OWN authenticated browser) a page read exfiltrates the user's logged-in DOM,
// so the broker mints a `read` gate decision first — that is the one read this policy sees.
//
//   - navigate   → allow. Low-risk: the forced egress proxy + DNS-pin already bound where
//                  the page can go; per-site policy (§7, live) refines it later.
//   - scroll     → allow. Viewport motion only — changes NO page/server state and submits
//                  nothing. The motor skill for reading long/lazy-loaded pages like a human.
//   - read/click/type/capture/fetch → consequential. Allowed ONLY in an ATTENDED session — a human is
//                  present (live-view + takeover), the spec's "attended, consent-walking
//                  assistant" model. UNATTENDED → deny (fail-closed, matching the honest
//                  unattended-success reality). A session becomes attended ONLY via an operator
//                  action (the live-view authorize path), NEVER by the agent's own assertion.
//                  `capture` (T1.1) reads a minted credential into the vault out-of-band — it
//                  persists a secret, so it is gated at least as strictly as a write. `read` is
//                  consequential ONLY on the device path (see above) — the broker decides which
//                  path requests it; the policy just enforces attendance for whatever asks.
//                  `fetch` reads AUTHENTICATED content from the user's session (their cookies) — an
//                  export/exfiltration vector, so it is gated as strictly as a write.
//   - anything else → deny (fail-closed).
//
// This is the SAFE DEFAULT + the seam. The richer policy (per-site allow/needs-consent/
// block + the mandate cap for money + async human-approval cards) layers on in the live
// session (BROWSER-CONTROL §7/§14) — it can only TIGHTEN, never widen, this.

export type BrowserGateMode = 'unattended' | 'attended';

export interface BrowserGateDecision {
  decision: 'approve' | 'deny';
  reason: string;
}

const CONSEQUENTIAL: ReadonlySet<string> = new Set<string>(['read', 'click', 'type', 'capture', 'fetch', 'getDownload']);

export function browserGatePolicy(actionKind: string, mode: BrowserGateMode): BrowserGateDecision {
  if (actionKind === 'navigate') {
    return { decision: 'approve', reason: 'navigate is low-risk (forced-egress + per-site policy bound)' };
  }
  if (actionKind === 'scroll') {
    return { decision: 'approve', reason: 'scroll is low-risk (viewport motion only — no state change)' };
  }
  if (CONSEQUENTIAL.has(actionKind)) {
    if (mode === 'attended') {
      return { decision: 'approve', reason: `${actionKind} approved — attended session (human present via live-view)` };
    }
    return { decision: 'deny', reason: `${actionKind} is consequential; requires an attended session (live-view) or explicit approval` };
  }
  return { decision: 'deny', reason: `unknown action kind '${actionKind}' — denied (fail-closed)` };
}
