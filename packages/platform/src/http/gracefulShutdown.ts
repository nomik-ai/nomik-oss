// Shared graceful-shutdown contract for every *-api service.
//
// Before this existed, each service hand-rolled its own SIGTERM handler and they
// diverged badly: one had a 3s hard-exit + closeAllConnections (correct), one
// called server.close() with no timeout (hung forever on open EventSource/WS
// keep-alives → zombie holding the port), one closed the HTTP listener LAST after
// a 10s NATS/PTY/DB drain (port held the whole time → the watcher's replacement
// child hit EADDRINUSE and parked), and one had no handler at all (unclean exit).
// Under `tsx --watch`, a slow or hung shutdown means the old process never frees
// the port, the restarted child can't bind, and the service is dead until a
// manual `kill -9`. See docs/specs/SERVICE-LIFECYCLE.md.
//
// The fix is one rule applied identically everywhere: FREE THE PORT FIRST, then
// drain dependencies under an absolute deadline.

import type { Server } from 'node:http';

export interface ShutdownLogger {
  info?: (msg: string, meta?: unknown) => void;
  warn?: (msg: string, meta?: unknown) => void;
  error?: (msg: string, meta?: unknown) => void;
}

export interface GracefulShutdownOptions {
  /** The HTTP server whose listening socket holds the port. */
  server: Server;
  /**
   * Close dependencies that keep the event loop alive (NATS pools, PTY sessions,
   * DB pools, Redis). Runs AFTER the port is already released, under `timeoutMs`.
   * Throwing here exits non-zero; hanging here is bounded by the hard deadline.
   */
  onDrain?: () => Promise<void> | void;
  /** Absolute deadline. The process always exits within this many ms. Default 5000. */
  timeoutMs?: number;
  /** Signals that trigger shutdown. Default ['SIGTERM', 'SIGINT']. */
  signals?: NodeJS.Signals[];
  logger?: ShutdownLogger;
  /** Test seam — defaults to process.exit. Injected in unit tests so they can
   *  assert exit codes without killing the test runner. */
  exit?: (code: number) => void;
}

/**
 * Build the shutdown routine without registering any signal handlers. Exposed so
 * unit tests can drive `shutdown(signal)` directly with an injected `exit`.
 */
export function createGracefulShutdown(opts: GracefulShutdownOptions): {
  shutdown: (signal: string) => void;
} {
  const {
    server,
    onDrain,
    timeoutMs = 5000,
    logger = console,
    exit = (code: number) => process.exit(code),
  } = opts;

  let shuttingDown = false;

  const shutdown = (signal: string): void => {
    // Re-entrant guard: a second SIGTERM/SIGINT mid-shutdown is a no-op, never a
    // double-exit or double-drain.
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info?.(`🛑 ${signal} received — graceful shutdown (port-first)`);

    // Exit exactly once. The deadline timer and the drain can race (a drain that
    // completes the same tick the timeout fires); whichever wins, the other is a
    // no-op. With real process.exit this is moot, but it keeps the contract clean.
    let finished = false;
    const finish = (code: number) => {
      if (finished) return;
      finished = true;
      clearTimeout(hardExit);
      exit(code);
    };

    // Absolute deadline. Whatever hangs (a wedged NATS drain, a stuck PTY), the
    // process leaves within timeoutMs so the port can't stay zombie-held.
    const hardExit = setTimeout(() => {
      logger.warn?.(`graceful shutdown exceeded ${timeoutMs}ms — forcing exit`);
      finish(1);
    }, timeoutMs);
    // Don't let the deadline timer itself keep the loop alive.
    hardExit.unref?.();

    // 1 — Release the PORT immediately. server.close() stops the listener
    //     synchronously (the bind is freed now, not when the callback fires);
    //     closeAllConnections() (Node ≥18.2) destroys idle keep-alive sockets
    //     (EventSource / WebSocket) so the listener teardown doesn't wait on them.
    try {
      server.close();
      server.closeAllConnections?.();
    } catch (err) {
      logger.warn?.('server.close() threw (already closed?)', err);
    }

    // 2 — Drain dependencies AFTER the port is free, under the same deadline.
    Promise.resolve()
      .then(() => onDrain?.())
      .then(() => {
        logger.info?.('✅ graceful shutdown complete');
        finish(0);
      })
      .catch((err) => {
        logger.error?.('graceful shutdown drain failed', err);
        finish(1);
      });
  };

  return { shutdown };
}

/**
 * Register SIGTERM/SIGINT handlers that gracefully shut the service down,
 * freeing the port first. Returns a disposer that removes the listeners (useful
 * in tests and hot-reload scenarios).
 */
export function installGracefulShutdown(opts: GracefulShutdownOptions): () => void {
  const { shutdown } = createGracefulShutdown(opts);
  const signals = opts.signals ?? (['SIGTERM', 'SIGINT'] as NodeJS.Signals[]);

  const registered = signals.map((sig) => {
    const handler = () => shutdown(sig);
    process.on(sig, handler);
    return [sig, handler] as const;
  });

  return () => {
    for (const [sig, handler] of registered) process.off(sig, handler);
  };
}
