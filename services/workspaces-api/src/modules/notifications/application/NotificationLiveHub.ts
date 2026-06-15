// 🔵 APPLICATION — in-process live hub for the notification stream (NOTIFICATION-ENGINE §8).
//
// `ingestEvent` fires `notify(workspaceId, userIds)` right after it persists rows;
// the SSE handler (`/v1/notifications/stream`) subscribes per (workspace, user) and
// pushes a "refetch" ping to that operator's open connections. Result: the inbox is
// live for EVERY user (not just push-subscribed), so the 30s poll drops to a
// reconnect/safety fallback.
//
// Cross-instance: the WS8 NATS subscriber runs pool-mode on every instance and
// receives every workspace's notification events (core fan-out reaches all account
// connections), so each instance calls `ingestEvent` → fires its OWN hub → pings its
// OWN locally-connected operators. A client connected to any instance is therefore
// reached for the NATS-driven producers. (The one in-process producer —
// connector.needs_auth at dispatch — only pings the instance it ran on; the poll
// fallback + the SW-push path cover that edge.)
//
// Keyed by `${workspaceId}:${userId}`; an operator with two tabs has two listeners.
// No payload rides the ping — it's a pure "something changed, refetch" signal, so it
// can't leak content to a mis-keyed listener and stays RLS-safe (the refetch is the
// authorized read).

type Listener = () => void;

export class NotificationLiveHub {
  private readonly listeners = new Map<string, Set<Listener>>();

  private key(workspaceId: string, userId: string): string {
    return `${workspaceId}:${userId}`;
  }

  /** Current open stream connections for one (workspace, user) — the controller caps
   *  on this so a many-tab client or a reconnect loop can't grow listeners + heartbeat
   *  timers without bound. */
  countForUser(workspaceId: string, userId: string): number {
    return this.listeners.get(this.key(workspaceId, userId))?.size ?? 0;
  }

  /** Register an operator connection. Returns an unsubscribe handle. */
  subscribe(workspaceId: string, userId: string, fn: Listener): () => void {
    const k = this.key(workspaceId, userId);
    let set = this.listeners.get(k);
    if (!set) { set = new Set(); this.listeners.set(k, set); }
    set.add(fn);
    return () => {
      const s = this.listeners.get(k);
      if (!s) return;
      s.delete(fn);
      if (s.size === 0) this.listeners.delete(k);
    };
  }

  /** Fire a refetch ping to every open connection of the given users (after an
   *  insert). Best-effort + isolated — one throwing listener can't silence others. */
  notify(workspaceId: string, userIds: string[]): void {
    for (const userId of userIds) {
      const set = this.listeners.get(this.key(workspaceId, userId));
      if (!set) continue;
      for (const fn of set) {
        try { fn(); } catch { /* a dead connection must not break the fan */ }
      }
    }
  }
}
