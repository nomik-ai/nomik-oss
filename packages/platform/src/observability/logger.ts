// 🟡 INFRASTRUCTURE — Shared structured logger for all backend services.
//
// NEXT-4B observability foundation. Before this module, each service used
// either raw `console.*` (198 call sites across services) or constructed an
// ad-hoc winston logger inline (e.g. Database.ts's defaultLogger()). The
// production deploy needs:
//   1. Structured JSON output (one log = one parseable line) so a log shipper
//      can route by service / level / correlation id without regex.
//   2. Level filtering via LOG_LEVEL env (default 'info'; 'debug' for local).
//   3. Request-scoped context (workspaceId / principalId / requestId) bound
//      via AsyncLocalStorage so every log inside a request handler carries
//      the same correlation breadcrumb without the caller passing it.
//   4. Child-logger pattern (`logger.child({ component: 'broker' })`) so
//      sub-systems can tag their lines without re-deriving the service name.
//
// Built on winston (already a transitive dependency via the in-tree Database).
// Backend services import `createLogger({ service })` once at boot; sub-
// modules accept the Logger as a constructor arg (winston's `Logger` type).
//
// Frontend / CLI scripts are out of scope — those keep console.* (build
// outputs differ; loggers add bytes to bundles for no benefit).

import { AsyncLocalStorage } from 'node:async_hooks';
import { createLogger as winstonCreateLogger, format, transports, type Logger } from 'winston';

/** Per-request context propagated via AsyncLocalStorage. Bind via
 *  `withLogContext(ctx, fn)` at the request edge (Express middleware) and
 *  every `logger.info(...)` inside `fn` automatically merges ctx into the
 *  log line. */
export interface LogContext {
  /** RFC 4122 UUID assigned per inbound HTTP request. */
  requestId?: string;
  /** Workspace bound by the workspaceContext middleware. */
  workspaceId?: string;
  /** Principal making the request (human or agent). */
  principalId?: string;
  /** Free-form key=value metadata — useful for ad-hoc trace breadcrumbs. */
  [k: string]: string | undefined;
}

const logContextStore = new AsyncLocalStorage<LogContext>();

/** Run `fn` with `ctx` bound to AsyncLocalStorage so every log emitted
 *  inside (including downstream async functions) carries the ctx fields. */
export function withLogContext<T>(ctx: LogContext, fn: () => T): T {
  return logContextStore.run(ctx, fn);
}

/** Read the current log context (or empty object when unbound). The winston
 *  format hook uses it for log-line merging. Public so cross-cutting helpers
 *  (e.g. `createS2sFetch` in `auth-s2s/fetch.ts`) can read the inbound
 *  `requestId` to forward as `X-Request-Id` on outbound HTTP without the
 *  caller plumbing it through every call site. */
export function getCurrentLogContext(): LogContext {
  return logContextStore.getStore() ?? {};
}

export interface CreateLoggerOptions {
  /** Service name — written as `service` on every log line. Required so a
   *  multi-service log stream can be filtered by source. */
  service: string;
  /** Override the LOG_LEVEL env. */
  level?: string;
  /** Run in "silent" mode — no transport writes. Tests use this. */
  silent?: boolean;
}

/** Winston format that merges AsyncLocalStorage context into every log line.
 *  Runs BEFORE the JSON serializer so the ctx fields end up at the top
 *  level (queryable in log aggregators without nested-field reach). */
const mergeContextFormat = format((info) => {
  const ctx = getCurrentLogContext();
  for (const [k, v] of Object.entries(ctx)) {
    if (v !== undefined && info[k] === undefined) {
      info[k] = v;
    }
  }
  return info;
});

/** Pretty TTY output for local dev only. Gated on NODE_ENV=development +
 *  process.stdout.isTTY so containers and CI (no TTY attached) keep the
 *  pure JSON contract. The colorize() + printf are deliberately confined
 *  to this module — L3 of the observability standards bans both from
 *  service code. */
const prettyTimestampFormat = format.timestamp({ format: 'HH:mm:ss.SSS' });
const prettyPrintf = format.printf((info) => {
  const { timestamp, level, message, service, ...rest } = info as Record<string, unknown>;
  const meta = Object.keys(rest).length > 0 ? ` ${JSON.stringify(rest)}` : '';
  return `${String(timestamp)} ${String(level)} [${String(service)}] ${String(message)}${meta}`;
});

function isDevTty(): boolean {
  return process.env.NODE_ENV === 'development' && process.stdout.isTTY === true;
}

/** Construct the shared logger for a service. Called ONCE at boot;
 *  sub-systems take the returned Logger as a constructor dep + may call
 *  `.child({ component })` to tag their own lines.
 *
 *  Wire example (workspaces-api/src/server.ts):
 *    const logger = createLogger({ service: 'workspaces-api' });
 *    const dbLogger = logger.child({ component: 'database' });
 *    const db = new Database(undefined, dbLogger);
 *
 *  Env-driven defaults:
 *    LOG_LEVEL=info (override per service)
 *    NODE_ENV=test → silent transport
 */
export function createLogger(opts: CreateLoggerOptions): Logger {
  const level = opts.level ?? process.env.LOG_LEVEL ?? 'info';
  const silent = opts.silent ?? process.env.NODE_ENV === 'test';

  const outputFormat = isDevTty()
    ? format.combine(
        prettyTimestampFormat,
        mergeContextFormat(),
        format.errors({ stack: true }),
        format.colorize({ level: true }),
        prettyPrintf,
      )
    : format.combine(
        format.timestamp(),
        mergeContextFormat(),
        format.errors({ stack: true }),
        format.json(),
      );

  return winstonCreateLogger({
    level,
    defaultMeta: { service: opts.service },
    format: outputFormat,
    transports: [new transports.Console({ silent })],
  });
}

/** Re-export the winston Logger type so consumers don't need a winston
 *  import (one fewer dep surface to track in service-level code). */
export type { Logger } from 'winston';

/** Construct a logger whose Console transport is silent — every log call
 *  is dropped. Useful in tests + the rare production path where a Logger
 *  is required by signature but no output is wanted. */
export function silentLogger(): Logger {
  return createLogger({ service: 'silent', silent: true });
}
