// Sentry preload — imported as the FIRST line of server.ts so Sentry.init runs
// before any other module is evaluated. Required for @sentry/node's
// auto-instrumentation (http/express/pg) to patch modules at require time.
//
// Delegates the full init (PII scrubbing, sample matrix, production-DSN gate,
// env enum check) to @nomik/platform's shared module — single source of truth
// across the 4 backends + agent-worker. Per docs/specs/OBSERVABILITY-AND-LOG-HYGIENE.md
// §6 P1.3 + D-OBS-15.

import 'dotenv/config';
import { initSentry } from '@nomik/platform';

initSentry({ service: 'workspaces-api' });
