// 🟡 INFRASTRUCTURE LAYER — per-workspace canon provisioner (D-SFI-2 + D-SFI-5 + D-SFI-11).
//
// Lazily copies the fleet canon ({base}/fleet/{knowledge,tools,datasets,models}/) into each
// workspace's per-ws root ({base}/<wsId>/{knowledge,tools,datasets,models}/). The canon is
// mounted RO into each sandbox; per D-SFI-1/2 the source must be per-workspace so two
// tenants never share a host inode for a file the agent could enumerate.
//
// Concurrency:
//   - Idempotent: re-running on an already-provisioned workspace is a no-op (D-SFI-5).
//   - Race-safe (D-SFI-11): two sandboxes for a freshly-created workspace can boot
//     simultaneously and BOTH call provision(); the first wins the mkdir-as-lock, the
//     second observes the lock and polls for the .provisioned marker.
//
// Symlink preservation (D-SFI-12): we use `cp -a` (NOT `-al` hardlinks) so python venv
// symlinks under {fleet}/tools/python-env/bin survive the copy. Modern FSes (XFS/Btrfs/APFS)
// reflink-dedup the file blocks transparently, so the disk cost is comparable.
//
// Fault tolerance: a missing fleet/<sub>/ dir is logged + skipped (some hosts won't ship
// every canon subtree). The provisioner ALWAYS writes the .provisioned marker on success
// so subsequent boots short-circuit.

import { promises as fs, existsSync } from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { createLogger } from '@nomik/platform';
import { SHARED_WORKSPACE_CONFIG } from '../../config/SharedWorkspaceConfig';

const execFileP = promisify(execFile);
const logger = createLogger({ service: 'runtime-api' }).child({ component: 'WorkspaceCanonProvisioner' });

// Sub-trees copied from fleet → per-workspace. Phase 2 covers all four; per D-SFI-2 they
// stay isolated even though today most hold only operator-curated content (the per-ws
// shape future-proofs tenant uploads + provides defense-in-depth against accidental
// shared mounts).
const CANON_SUBS = ['knowledge', 'tools', 'datasets', 'models'] as const;

const POLL_INTERVAL_MS = 200;
const POLL_TIMEOUT_MS = 60_000; // 60s: long enough for a large canon copy, short enough to surface stuck locks

export interface ProvisionResult {
  workspaceId: string;
  alreadyProvisioned: boolean;
  subsCopied: string[];
  subsSkipped: string[];
  durationMs: number;
}

export class WorkspaceCanonProvisioner {
  /**
   * Ensure {base}/<workspaceId>/{knowledge,tools,datasets,models}/ exist + are populated
   * from the fleet canon. Idempotent + race-safe. Returns counts for logging/observability.
   */
  async provision(workspaceId: string): Promise<ProvisionResult> {
    if (!workspaceId) throw new Error('WorkspaceCanonProvisioner.provision requires a workspaceId');

    const t0 = Date.now();
    const wsRoot = SHARED_WORKSPACE_CONFIG.getWorkspaceRoot(workspaceId);
    const fleet = SHARED_WORKSPACE_CONFIG.getFleetCanonPath();
    const lockDir = path.join(wsRoot, '.provisioning');
    const doneMarker = path.join(wsRoot, '.provisioned');

    // Fast path — already provisioned (idempotent re-call).
    if (existsSync(doneMarker)) {
      return { workspaceId, alreadyProvisioned: true, subsCopied: [], subsSkipped: [], durationMs: Date.now() - t0 };
    }

    await fs.mkdir(wsRoot, { recursive: true, mode: 0o755 });

    // Atomic lock acquisition (mkdir-as-lock). On a parallel call, exactly one wins and
    // proceeds; the loser polls for the doneMarker.
    let weHoldLock = false;
    try {
      await fs.mkdir(lockDir, { mode: 0o755 });
      weHoldLock = true;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
      // Lock held by another caller — poll for completion.
      const waited = await this.waitForProvisioning(doneMarker, lockDir);
      if (waited) {
        return { workspaceId, alreadyProvisioned: true, subsCopied: [], subsSkipped: [], durationMs: Date.now() - t0 };
      }
      // Stale lock (the holder crashed). Take over by removing it + acquiring fresh.
      logger.warn('canon.provision.stale_lock_takeover', { workspaceId, lockDir });
      await fs.rmdir(lockDir).catch(() => { /* tolerate concurrent removal */ });
      await fs.mkdir(lockDir, { mode: 0o755 });
      weHoldLock = true;
    }

    const subsCopied: string[] = [];
    const subsSkipped: string[] = [];
    try {
      for (const sub of CANON_SUBS) {
        const src = path.join(fleet, sub);
        const dst = path.join(wsRoot, sub);
        if (!existsSync(src)) {
          // Source not provisioned by the operator yet — create an empty dir so the
          // mount target exists, mark as skipped.
          await fs.mkdir(dst, { recursive: true, mode: 0o755 });
          subsSkipped.push(sub);
          continue;
        }
        // cp -a: preserves mode + ownership + timestamps + symlinks (critical for venvs).
        // Trailing slash on src copies CONTENTS not the dir itself so dst stays the
        // workspace-scoped name (matches the bind-mount source).
        await fs.mkdir(dst, { recursive: true, mode: 0o755 });
        await execFileP('cp', ['-a', `${src}/.`, dst]);
        subsCopied.push(sub);
      }
      // Write doneMarker BEFORE removing lockDir — concurrent pollers see the marker
      // first and exit fast without observing a half-completed state.
      await fs.writeFile(doneMarker, `provisioned_at=${new Date().toISOString()}\n`, { mode: 0o644 });
    } finally {
      if (weHoldLock) {
        await fs.rmdir(lockDir).catch((err) => {
          // Best-effort lock release. A stale lockDir on the next call falls through
          // to the stale-lock-takeover path; not a hard failure.
          logger.warn('canon.provision.lock_release.failed', { workspaceId, err: String((err as Error)?.message || err) });
        });
      }
    }

    const durationMs = Date.now() - t0;
    logger.info('canon.provision.complete', { workspaceId, subsCopied, subsSkipped, durationMs });
    return { workspaceId, alreadyProvisioned: false, subsCopied, subsSkipped, durationMs };
  }

  /** Poll for the doneMarker while another caller holds the lock. Returns true if the
   *  marker appeared (success). Returns false on timeout — caller should treat the lock
   *  as stale and take over. */
  private async waitForProvisioning(doneMarker: string, lockDir: string): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < POLL_TIMEOUT_MS) {
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
      if (existsSync(doneMarker)) return true;
      if (!existsSync(lockDir)) {
        // Holder removed the lock without writing doneMarker — likely a failure mid-copy.
        // Treat as stale; caller will take over.
        return false;
      }
    }
    return false;
  }
}

export const WORKSPACE_CANON_PROVISIONER = new WorkspaceCanonProvisioner();
