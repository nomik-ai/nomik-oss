// Sentry preload — imported as the FIRST line of server.ts so Sentry.init runs
// before any other module is evaluated. Required for @sentry/node's
// auto-instrumentation (http/express/pg) to patch modules at require time.
//
// Behavior (per docs/specs/OBSERVABILITY-AND-LOG-HYGIENE.md §6 P0.5.3 +
// D-OBS-14): delegates the full init (PII scrubbing, sample matrix,
// production-DSN gate, env enum check) to @nomik/platform's shared module.
// The 4 sibling backends do the same — single source of truth.

// Root-import form because runtime-api's tsconfig moduleResolution doesn't
// resolve subpath exports without `node16`/`nodenext`/`bundler` modes; the
// platform's root index.ts re-exports initSentry from observability/.
import { initSentry } from '@nomik/platform';

initSentry({ service: 'runtime-api' });
