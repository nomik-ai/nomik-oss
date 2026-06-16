// Single-instance guard for runtime-api.
//
// WHY: orphaned `pnpm dev` / `node --watch` runtime-api processes (a child that lost the :3104
// bind but stayed connected to NATS) silently compete for NATS consumers and starve the live
// activity feed — the root cause behind the recurring "agent thinking placeholder never shows".
//
// HOW: an O_EXCL pid lockfile (no dependency). On boot, if a DIFFERENT live process already holds
// the lock we wait up to ~2.5s for it to clear (handles tsx-watch reload overlap, where the old
// child briefly co-exists with the new one), then exit non-zero. SINGLE_INSTANCE=enforce skips
// the wait and exits immediately (prod/staging stricter semantics). Previous behavior
// (`warn-and-continue` in dev) caused split-brain NATS consumers under accumulated orphan
// wrappers — see INCIDENT 2026-05-30 runtime-api orphan watchers.

import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createLogger } from '@nomik/platform';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'singleInstanceGuard' });

// Keyed by PORT so the same-port orphan/duplicate is still caught, but a second
// intentional stack on a different port (e.g. a Community deploy alongside another) runs.
const LOCK_FILE = join(tmpdir(), `agent-v2-runtime-api-${process.env.PORT || 'default'}.lock`);

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 = existence check, no actual signal sent
    return true;
  } catch {
    return false;
  }
}

function liveHolder(): number | null {
  if (!existsSync(LOCK_FILE)) return null;
  try {
    const holder = Number(readFileSync(LOCK_FILE, 'utf8').trim());
    if (!holder || holder === process.pid || !isAlive(holder)) return null;
    return holder;
  } catch {
    return null;
  }
}

function sleepSync(ms: number): void {
  const deadline = Date.now() + ms;
  // eslint-disable-next-line no-empty -- intentional busy-wait at boot
  while (Date.now() < deadline) {}
}

/** Detect a competing runtime-api instance. In enforce mode, exit immediately. Otherwise wait up
 *  to ~2.5s for a reloading sibling to clear, then exit. Idempotent and best-effort: any
 *  filesystem error is logged and ignored rather than blocking startup. */
export function guardSingleInstance(): void {
  try {
    let holder = liveHolder();
    if (holder !== null) {
      const enforce = process.env.SINGLE_INSTANCE === 'enforce';
      const msg =
        `runtime-api: another live instance (pid ${holder}) is already running. ` +
        `Duplicate instances compete for NATS consumers and starve the live activity feed.`;

      if (enforce) {
        logger.error(`${msg} Refusing to start (SINGLE_INSTANCE=enforce).`);
        process.exit(1);
      }

      // Dev: retry 5 × 500ms. Covers tsx-watch reload overlap (old child should
      // SIGTERM-release the lock within ~200-800ms) without permanently hanging.
      for (let attempt = 1; attempt <= 5; attempt++) {
        sleepSync(500);
        holder = liveHolder();
        if (holder === null) break;
      }
      if (holder !== null) {
        logger.error(`${msg} Persistent after 2.5s retry — refusing to start. Likely cause: an orphan tsx-watch wrapper (run \`scripts/dev/dev.sh restart runtime-api\` to mop).`);
        process.exit(1);
      }
      logger.info(`runtime-api: prior instance released lock during reload window — continuing.`);
    }
    writeFileSync(LOCK_FILE, String(process.pid));

    const release = () => {
      try {
        if (existsSync(LOCK_FILE) && Number(readFileSync(LOCK_FILE, 'utf8').trim()) === process.pid) {
          unlinkSync(LOCK_FILE);
        }
      } catch {
        /* exiting anyway */
      }
    };
    process.once('exit', release);
    process.once('SIGTERM', release);
    process.once('SIGINT', release);
  } catch (e) {
    logger.warn('runtime-api: single-instance guard error (ignored)', e);
  }
}
