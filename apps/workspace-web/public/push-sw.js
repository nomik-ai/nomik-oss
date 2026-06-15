/* NOTIFICATION-ENGINE — Web Push service-worker handlers.
 *
 * importScript'd into the workbox-generated service worker (vite.config.ts →
 * VitePWA workbox.importScripts), so `self` here IS the SW global. Two jobs:
 *   • 'push'            → render the OS notification from the encrypted payload.
 *   • 'notificationclick' → Approve/Deny inline via the single-use action token,
 *                           or focus/open the app at the deep link.
 *
 * The payload shape is produced by accounts-api WebPushSender.PushPayload:
 *   { title, body?, url, notificationId, workspaceId, class, priority, tag?,
 *     actions?: [{action,title}], actionToken?, requireInteraction? }
 */

self.addEventListener('push', (event) => {
  if (!event.data) return;
  let p;
  try {
    p = event.data.json();
  } catch (_e) {
    p = { title: event.data.text() || 'Nomik' };
  }
  const title = p.title || 'Nomik';
  const options = {
    body: p.body || '',
    tag: p.tag || undefined,
    // A newer notification with the same tag replaces + re-alerts (coalescing).
    renotify: Boolean(p.tag),
    requireInteraction: Boolean(p.requireInteraction),
    icon: '/brand/icons/app-icon-192.png',
    badge: '/brand/icons/app-icon-192.png',
    timestamp: Date.now(),
    // Carry the whole payload so notificationclick can route + resolve.
    data: p,
    actions: Array.isArray(p.actions)
      ? p.actions.slice(0, 2).map((a) => ({ action: a.action, title: a.title }))
      : [],
  };
  // Show the OS notification AND nudge any open tab to refresh its inbox live —
  // the same push that wakes a closed tab also makes an open one instant, so the
  // 30s inbox poll is only a reconnect safety net (NOTIFICATION-ENGINE.md §8).
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(title, options),
      self.clients
        .matchAll({ type: 'window', includeUncontrolled: true })
        .then((clients) =>
          clients.forEach((c) => c.postMessage({ type: 'nomik-notification', workspaceId: p.workspaceId })),
        ),
    ]),
  );
});

self.addEventListener('notificationclick', (event) => {
  const data = (event.notification && event.notification.data) || {};
  const action = event.action; // '' for body click; 'approve'|'deny' for buttons
  event.notification.close();

  // Inline resolve — approve/deny straight from the notification. We do NOT POST
  // /v1/notifications/act from here: in production the SPA and workspaces-api are
  // different origins, and only the app bundle knows the API base + carries the auth
  // shim — a relative fetch from the SW would hit the SPA host (index.html) and
  // silently no-op. Instead we deep-link the app (same origin as data.url) with the
  // token + action; the app's NotificationActionHandler resolves it via the real,
  // correctly-configured API client and surfaces success/failure. Still "resolve from
  // the notification" — one focus, auto-resolved.
  if ((action === 'approve' || action === 'deny') && data.actionToken && data.workspaceId) {
    let target = data.url || '/';
    try {
      const u = new URL(data.url || self.location.origin, self.location.origin);
      // SECURITY — the single-use action token is a CAPABILITY: it must NEVER ride a
      // cross-origin URL. data.url is agent/server-supplied; only stamp the token (+ action
      // + ws) onto it when it resolves to OUR origin. A foreign-origin deep link still opens,
      // just stripped of the capability params (the app's NotificationActionHandler then
      // simply has nothing to resolve — no leak).
      if (u.origin === self.location.origin) {
        u.searchParams.set('notif_act', data.actionToken);
        u.searchParams.set('notif_action', action);
        u.searchParams.set('notif_ws', data.workspaceId);
      }
      target = u.toString();
    } catch (_e) { /* fall back to the raw deep link */ }
    event.waitUntil(openOrFocus(target));
    return;
  }

  event.waitUntil(openOrFocus(data.url || '/'));
});

// Focus an existing app tab (navigating it to the deep link) or open a new one.
function openOrFocus(url) {
  return self.clients
    .matchAll({ type: 'window', includeUncontrolled: true })
    .then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          if (url && 'navigate' in client) {
            try { client.navigate(url); } catch (_e) { /* cross-origin guard */ }
          }
          return client.focus();
        }
      }
      return self.clients.openWindow(url || '/');
    });
}
