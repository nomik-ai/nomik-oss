#!/bin/sh
# Backend container entrypoint — migrate-then-serve.
#
# Previously bootstrap-db.sh on the deploy host did `docker exec
# MIGRATE_CONTAINER bash -c "cd /repo/services/<svc> && tsx ${script}"` for
# every service. That broke when selective-COPY in Dockerfile.backend stopped
# bundling cross-service source: the workspaces-api container only has
# workspaces-api/ source, so it can't run accounts-api/ migrations.
#
# New pattern (P0 fix 2026-05-30): each backend container owns and runs its
# OWN migrations on startup. Every service uses the same entrypoint name —
# dist/infrastructure/database/run-migrations.js (compiled from
# run-migrations.ts, which delegates to @nomik/platform's runServiceMigrations;
# see docs/specs/PROVISIONING-LIFECYCLE.md §3). The CMD is now: this wrapper →
# migrate → exec server.
#
# Failure-mode: a failed migration exits non-zero → container exits → Coolify
# marks the deploy failed → deploy.sh sees `status: failed` → exit 7. No bad
# code reaches a healthy state with a stale schema.
#
# Ordering: deploy.sh respects APPS_ORDER (accounts → workspaces → agents →
# runtime), and Coolify deploys serially with healthcheck-gate per app. By
# the time agents-api starts its migration, workspaces-api has already
# finished its migration AND passed /health. FK dependencies between schemas
# are honored by deploy order; no advisory locks needed at single-replica scale.
#
# Idempotent: each migration's runner consults a `migrations` table (per
# packages/platform/src/migrations/MigrationRunner.ts) and skips already-applied
# ones. Re-running the wrapper on container restart is safe and fast.

set -e

MIGRATE_DIR="dist/infrastructure/database"

if [ -f "${MIGRATE_DIR}/run-migrations.js" ]; then
  echo "[entrypoint] running migrations: ${MIGRATE_DIR}/run-migrations.js"
  node "${MIGRATE_DIR}/run-migrations.js"
elif [ -d "${MIGRATE_DIR}" ]; then
  # The database/ dir exists but has no recognized entry — this is a
  # build-artifact bug (the runner file was renamed, deleted, or didn't
  # compile). The static CI gate (scripts/ci/test-migration-entrypoint.sh)
  # catches this at PR time; this is the runtime backstop for the case
  # where someone ships an image that bypassed the gate.
  echo "[entrypoint] ERROR: ${MIGRATE_DIR}/ exists but has no run-migrations.js" >&2
  echo "[entrypoint] ERROR: this is a build bug — refusing to start with potentially stale schema" >&2
  exit 1
else
  # The whole database/ tree is absent — service has no migrations by
  # design. Allowed only when explicitly opted in via env to prevent
  # accidental drift (a service that had migrations but lost them via a
  # bad commit would hit this branch silently).
  if [ "${ENTRYPOINT_ALLOW_NO_MIGRATIONS:-0}" = "1" ]; then
    echo "[entrypoint] no ${MIGRATE_DIR}/ in image; ENTRYPOINT_ALLOW_NO_MIGRATIONS=1 — proceeding without migrations"
  else
    echo "[entrypoint] ERROR: no ${MIGRATE_DIR}/ in image and ENTRYPOINT_ALLOW_NO_MIGRATIONS!=1" >&2
    echo "[entrypoint] ERROR: set ENTRYPOINT_ALLOW_NO_MIGRATIONS=1 if this service legitimately has no migrations" >&2
    exit 1
  fi
fi

echo "[entrypoint] migrations done; starting server"
exec node dist/server.js
