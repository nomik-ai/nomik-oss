// Cross-tab refresh single-flight (G-SM-10). Without this, N open tabs that all
// hit a 401 (or all fire their proactive timer) race to POST /v1/auth/refresh.
// Under cookie rotation each call rotates again, so the tabs trip over each
// other (the server's 10s reuse grace forgives it, but it's wasteful).
//
// Two complementary 2026-standard mechanisms:
//   • Web Locks API — elect ONE tab to do the network call at a time.
//   • BroadcastChannel — share "just refreshed at T" so waiting tabs SKIP a
//     redundant refresh inside the lock (the cookie is already fresh for all
//     tabs, browser-managed). The re-check-inside-the-lock is the load-bearing
//     part that turns the lock into a true single-flight.
// Degrades gracefully where either API is missing (older browsers): just runs.

const LOCK_NAME = 'agentworkspace-auth-refresh';
const SKIP_WINDOW_MS = 5_000;

const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('agentworkspace-auth') : null;
let lastRefreshAt = 0;
channel?.addEventListener('message', (e: MessageEvent) => {
  if (e.data?.type === 'refreshed' && typeof e.data.at === 'number') {
    lastRefreshAt = Math.max(lastRefreshAt, e.data.at);
  }
});

export async function coordinatedRefresh(doRefresh: () => Promise<void>): Promise<void> {
  const run = async (): Promise<void> => {
    // Re-check inside the lock: another tab may have refreshed while we waited.
    if (Date.now() - lastRefreshAt < SKIP_WINDOW_MS) return;
    await doRefresh();
    lastRefreshAt = Date.now();
    channel?.postMessage({ type: 'refreshed', at: lastRefreshAt });
  };
  if (navigator.locks?.request) {
    await navigator.locks.request(LOCK_NAME, run);
    return;
  }
  await run();
}
