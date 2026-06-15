// 🟡 OBSERVABILITY — Shared terminal-catch helper for long-running iterator loops.
//
// Every NATS subscriber + KV watch loop in any service runs as an IIFE detached from the bootstrap
// callback. If the iterator throws, the loop is DEAD until the next bootstrap reattaches — leaving
// the operator-visible surface (presence trace, board UI, jwt renewal, etc.) silently stale.
//
// Pre-2026-05 every such loop in runtime-api ended in `.catch(() => {})` which swallowed these
// terminal errors. `consumeJetStream` introduced fail-loud for JS-consumer loops in runtime-api T4;
// this helper extends that pattern to ALL long-running iterators across every service.
//
// Each service creates its own bound handler so the ERROR log line carries the right `service` tag:
//
//   // runtime-api / infrastructure/messaging/loopDeath.ts
//   export const onLoopDeath = createLoopDeathHandler('runtime-api');
//
//   // workspaces-api / infrastructure/messaging/loopDeath.ts
//   export const onLoopDeath = createLoopDeathHandler('workspaces-api');
//
// Then call sites:
//   })().catch(onLoopDeath('announceSubscriber', { wsId: ws.workspaceId }));

import * as Sentry from '@sentry/node';
import { createLogger } from './logger';

/** Returns a terminal-catch factory bound to a service name. The factory yields a (err) => void
 *  callback suitable for `.catch(...)` on a detached IIFE that runs a long-lived iterator. */
export function createLoopDeathHandler(service: string): (label: string, tags: Record<string, string>) => (err: unknown) => void {
  const logger = createLogger({ service }).child({ component: 'loopDeath' });
  return (label, tags) => (err) => {
    Sentry.captureException(err, { tags: { path: `${label}.loop`, ...tags } });
    logger.error(`${label} loop terminated`, {
      ...tags,
      err: err instanceof Error ? err.message : String(err),
    });
  };
}
