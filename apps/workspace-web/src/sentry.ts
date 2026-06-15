// Sentry preload for workspace-web — imported FIRST in main.tsx (before any
// React module) so @sentry/react auto-instruments fetch, history, and the
// React reconciler at module-load time.
//
// Per docs/specs/OBSERVABILITY-AND-LOG-HYGIENE.md §6 P1.6 (D-OBS-16 + S8 + T3).
// No-op when VITE_SENTRY_DSN is unset — local dev + CI behave as if Sentry
// wasn't wired (matching the backend D-SEN-2 contract).

import * as Sentry from '@sentry/react';
import { runtimeConfig } from './lib/runtimeConfig';

const dsn = runtimeConfig.sentryDsn || undefined;

if (dsn) {
  Sentry.init({
    dsn,
    // Same-origin tunnel: route EVERY envelope through /_sentry_tunnel so
    // client-side ad-blockers (which match the `*.ingest.*.sentry.io` host)
    // never see Sentry traffic. Dev: the Vite server proxies it (vite.config.ts
    // buildSentryProxy). Prod: nginx proxies it to the ingest endpoint parsed
    // from SENTRY_DSN at container start (infra/docker/frontend-entrypoint.sh
    // writes the `location = /_sentry_tunnel` block). No-op when that location
    // is absent (no DSN ⇒ Sentry isn't initialized anyway).
    tunnel: '/_sentry_tunnel',
    environment: runtimeConfig.sentryEnvironment,
    release: import.meta.env.VITE_GIT_SHA || 'unknown',
    integrations: [
      // Error-only replay (deployed envs only): records the DOM continuously via
      // rrweb in a rolling buffer so it can flush the seconds before a crash, and
      // uploads ONLY when an error fires. That continuous recording is a main-thread
      // tax during token streaming (the chat feed mutates ~60fps), so we don't load
      // replay in local dev (devtools cover repro there).
      // No browserTracing → no performance transactions stream to Sentry.
      // S8 — never record text or media (maskAllText/blockAllMedia): the PII
      // contract; replay is for visual layout repro only, not typed content.
      ...(import.meta.env.DEV ? [] : [Sentry.replayIntegration({ maskAllText: true, blockAllMedia: true })]),
    ],
    // Error-only: Sentry is touched on failures, not on a continuous trace /
    // session-replay / log stream. No performance transactions; no session-replay
    // sampling; replay captured only on error.
    tracesSampleRate: 0,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 1.0,
    enableLogs: false,
  });
}
