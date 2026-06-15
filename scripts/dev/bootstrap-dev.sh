#!/usr/bin/env bash
# FIX-1 — single-command dev environment bootstrap for a fresh clone.
#
# What this exists to fix: until now a fresh clone couldn't boot end-to-end.
# Three required env vars (NATS_OPERATOR_SEED, SERVICE_S2S_PRIVATE_KEY,
# SERVICE_S2S_PUBLIC_KEY) weren't templated, no script generated them, and the
# Postgres image drifted from pg15→pg16 so a re-pull silently kept the old
# volume + image. See:
#   docs/qa-reports/api/accounts-api.md F-HIGH-2
#   docs/qa-reports/api/agents-api.md   B2
#   docs/qa-reports/api/workspaces-api.md P1-3
#   docs/qa-reports/api/runtime-api.md  F-HIGH-2 / F-MED-2 / F-MED-4
#   docs/qa-reports/frontend/cross-app-integration.md F1 / F2 / F5 / F7
#
# What this does (in order — every step is idempotent unless --reset-pg is set):
#   1. Create the external docker network if missing.
#   2. (--reset-pg) Stop postgres + remove its volume so the pg16 image takes effect.
#   3. docker compose up -d  → postgres + redis + nats + preview-proxy.
#   4. Wait for postgres healthcheck.
#   5. scripts/db/consolidate-db.sh — add agent + sandbox schemas in agentworkspace_auth.
#   6. Generate the user JWKS keypair (gen-jwt-keys.sh) — once per deployment.
#   7. Generate the WS11 §2.3 s2s keypair (gen-jwt-keys.sh --s2s)  — once per deployment.
#   8. Generate the WS-ISO PR4 NATS operator (setup/setup-nats-operator.mjs) — once per
#      deployment; writes infra/nats/{operator.jwt,operator.seed,operator.pub.txt}.
#   9. For each service: copy .env.example → .env if missing, then fill in the
#      three new env vars (only if they're unset or empty). Existing values are
#      preserved.
#   9.5 scripts/backoffice/provision.sh — backoffice DB + cluster roles (P0c).
#  10. scripts/db/migrate-all.sh — runs every service's MigrationRunner in order
#      (including backoffice-api per docs/specs/BACKOFFICE.md §13 P0c).
#  10.5 scripts/backoffice/grant-tenant-reads.sh — applies SELECT-only grants
#      to backoffice_reader on tenant schemas (must run AFTER migrations).
#  11. scripts/seed/dev-backfill-workspace-rows.mjs — backfill nats_account_* for any
#      pre-PR4 workspaces (no-op on a fresh clone; matters on existing checkouts).
#  12. services/accounts-api `pnpm seed` — idempotent QA users (DB-direct).
#  13. Print "next step" pointer to start services + run scripts/seed/seed.mjs.
#
# Usage:
#   ./scripts/dev/bootstrap-dev.sh             # default — preserves existing state
#   ./scripts/dev/bootstrap-dev.sh --reset-pg  # WARNING: destroys the postgres volume
#                                          # (use to recover from pg15→pg16 drift)
#
# Out-of-scope on purpose:
#   - Does NOT start any *-api service. After this script exits, run each
#     `( cd services/<svc> && pnpm dev )` yourself (or via your process manager).
#   - Does NOT regenerate keypairs on re-run. Pass --force-keys to override
#     (this re-mints — every existing session has to re-auth + every NATS
#     account JWT gets re-signed with the new operator).

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

RESET_PG=0
FORCE_KEYS=0
for arg in "$@"; do
  case "$arg" in
    --reset-pg)   RESET_PG=1 ;;
    --force-keys) FORCE_KEYS=1 ;;
    -h|--help)    sed -n '2,40p' "$0"; exit 0 ;;
    *) echo "unknown arg: $arg" >&2; exit 1 ;;
  esac
done

step() { printf '\n\033[1;36m── %s ──\033[0m\n' "$*"; }
note() { printf '   %s\n' "$*"; }
warn() { printf '\033[1;33m   ⚠ %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[1;31m   ❌ %s\033[0m\n' "$*" >&2; exit 1; }

command -v docker >/dev/null || die "docker not in PATH"
command -v node >/dev/null || die "node not in PATH"
command -v pnpm >/dev/null || die "pnpm not in PATH"

# ── 1. external docker network ────────────────────────────────────────────────
step "ensuring docker network agent-v2-network"
if ! docker network inspect agent-v2-network >/dev/null 2>&1; then
  docker network create agent-v2-network >/dev/null
  note "created"
else
  note "already exists"
fi

# ── 2. (--reset-pg) destroy postgres volume to break out of pg15 drift ───────
if [ "$RESET_PG" -eq 1 ]; then
  step "--reset-pg: stopping postgres + removing its volume (DESTRUCTIVE)"
  warn "every workspace + agent + audit log in the local DB will be lost"
  docker compose stop postgres >/dev/null 2>&1 || true
  docker compose rm -f postgres >/dev/null 2>&1 || true
  docker volume rm agent-v2_postgres_data >/dev/null 2>&1 || true
  note "volume removed; next docker compose up will recreate on the pg16 image"
fi

# ── 3. infra up ──────────────────────────────────────────────────────────────
# nats is intentionally NOT started here. Its compose service bind-mounts
# infra/nats/{operator.jwt,sys.conf}, which step 8 generates BELOW. Starting nats
# before those files exist makes Docker create the bind targets as DIRECTORIES
# (root-owned), and nats-server then crash-loops forever on
# `error parsing include file 'sys.conf': is a directory` — the dir persists, so
# it never self-heals (this bit a CI runner sharing the staging Docker daemon and
# showed up as "NATS is down"). nats is brought up after keygen instead.
# ── 3.5. root .env (compose env layer) — create when missing ─────────────────
# docker-compose.yml publishes PG on ${POSTGRES_PORT:-5432}; the ENTIRE dev
# layout (service .envs, docs, scripts) assumes :15432. Dev machines have a
# hand-made root .env from way back; a FRESH checkout (or a CI runner) has
# none — compose then publishes :5432 and every later step dials :15432 into
# the void (browser-qa's bootstrap died exactly this way). Create the dev
# defaults once; never overwrite an existing file.
if [ ! -f .env ]; then
  step "creating root .env (compose env — fresh checkout)"
  cat > .env <<'ROOTENV'
# Root compose env — generated by scripts/dev/bootstrap-dev.sh (dev defaults).
# docker-compose.yml reads this for ${} substitution. Gitignored; per-machine.
POSTGRES_PORT=15432
POSTGRES_PASSWORD=postgres
ROOTENV
  note "root .env created (POSTGRES_PORT=15432)"
fi

step "docker compose up -d  (postgres + redis + preview-proxy)"
docker compose up -d postgres redis preview-proxy 2>&1 | sed 's/^/   /'

# ── 4. wait for postgres (real query, 6-in-a-row to survive initdb restart) ──
# pgvector's initdb starts PG briefly, shuts it down to apply final tuning,
# then starts again. `pg_isready` returns 0 in the brief first window, so we
# need a stronger check: an actual `SELECT 1` succeeding 6 consecutive times
# (3 was not enough on a cold volume + a loaded host — CI's browser-qa job
# landed all 3 wins inside the FIRST window and migrations then died on
# ECONNREFUSED during the internal restart). Without this, consolidate-db.sh
# races the second startup and bombs with "the database system is shutting down".
step "waiting for postgres (6 consecutive SELECT 1 wins)"
ready=0
for i in $(seq 1 120); do
  if docker exec agent-v2-postgres psql -U agentworkspace -d postgres -tAc 'SELECT 1' >/dev/null 2>&1; then
    ready=$((ready + 1))
    if [ "$ready" -ge 6 ]; then
      note "postgres stably ready (${i}s)"
      break
    fi
  else
    ready=0
  fi
  sleep 1
  if [ "$i" -eq 120 ]; then die "postgres never became stably ready (120s)"; fi
done

# The in-container check proves PG itself; migrations connect from the HOST
# through the published port (compose: ${POSTGRES_PORT:-5432}). When a host
# psql exists (CI runners have it; dev Macs may not), confirm that exact path
# too before anything migrates — same creds/port resolution as compose.
if command -v psql >/dev/null 2>&1; then
  # Resolve port/password the same way compose does: shell env wins, else the
  # root .env (compose auto-loads it; step 3.5 guarantees it exists), else the
  # compose-file defaults. `|| true` so a missing/odd .env can't abort under
  # set -e — grep's status would otherwise ride through the pipeline.
  ENV_PG_PORT=$( (grep -E '^POSTGRES_PORT=' .env 2>/dev/null || true) | tail -1 | cut -d= -f2)
  ENV_PG_PASSWORD=$( (grep -E '^POSTGRES_PASSWORD=' .env 2>/dev/null || true) | tail -1 | cut -d= -f2)
  HOST_PG_PORT="${POSTGRES_PORT:-${ENV_PG_PORT:-5432}}"
  HOST_PG_PASSWORD="${POSTGRES_PASSWORD:-${ENV_PG_PASSWORD:-agentworkspace_secure_password}}"
  step "waiting for postgres via host port :${HOST_PG_PORT} (3 consecutive wins)"
  ready=0
  healed=0
  for i in $(seq 1 60); do
    HOST_PG_ERR=$(PGPASSWORD="$HOST_PG_PASSWORD" psql -h 127.0.0.1 -p "$HOST_PG_PORT" -U agentworkspace -d postgres -tAc 'SELECT 1' 2>&1 >/dev/null) && {
      ready=$((ready + 1))
      if [ "$ready" -ge 3 ]; then
        note "host-port path ready (${i}s)"
        break
      fi
    } || {
      ready=0
      # Password-era drift self-heal (CI browser-qa lived this): the compose
      # VOLUME persists across runs, so a cluster initialized under an older
      # POSTGRES_PASSWORD keeps it forever — the in-container probe passes
      # (unix-socket trust) while this TCP+password probe auth-fails for the
      # full 60s. The unix socket gives us superuser regardless, so when the
      # error is an auth failure, align the role's password to the env once
      # and keep probing. Idempotent; dev/CI tooling only.
      if [ "$healed" -eq 0 ] && printf '%s' "$HOST_PG_ERR" | grep -qi 'password authentication failed'; then
        warn "host-port auth failed but the in-container path works — old volume password era;"
        warn "aligning 'agentworkspace' password to the current env via the unix socket."
        docker exec agent-v2-postgres psql -U agentworkspace -d postgres \
          -c "ALTER USER agentworkspace PASSWORD '${HOST_PG_PASSWORD}'" >/dev/null 2>&1 || true
        healed=1
      fi
    }
    sleep 1
    if [ "$i" -eq 60 ]; then
      warn "last psql error: ${HOST_PG_ERR:-<none captured>}"
      die "postgres host port :${HOST_PG_PORT} never became ready (60s)"
    fi
  done
fi

PG_IMAGE=$(docker inspect agent-v2-postgres -f '{{.Config.Image}}' 2>/dev/null || echo unknown)
case "$PG_IMAGE" in
  pgvector/pgvector:pg17|*:pg17)
    note "postgres image: $PG_IMAGE (pg17, correct)"
    ;;
  *)
    warn "postgres image is $PG_IMAGE — docker-compose.yml declares pgvector/pgvector:pg17."
    warn "An old volume from before the image bump may still be mounted."
    warn "Re-run this script with --reset-pg to destroy the volume and recreate on pg17."
    warn "See docs/deployment/local-dev.md §postgres-drift."
    ;;
esac

# ── 5. schemas (idempotent) ──────────────────────────────────────────────────
# Must run BEFORE the D50 step below: consolidate-db.sh is what creates the
# `agentworkspace_auth` database in the first place (initdb only makes the
# `agentworkspace` bootstrap DB from POSTGRES_DB). Running the role+grant
# step against agentworkspace_auth before this script exits with
# `database "agentworkspace_auth" does not exist` on a truly fresh volume.
step "consolidating agent + sandbox schemas"
"${ROOT}/scripts/db/consolidate-db.sh" 2>&1 | sed 's/^/   /'

# ── 4b. D50 — provision the least-privilege APP role + verify (FORCE RLS pre-req) ──
# Architecture (see docs/qa-reports/post-fix/NEXT-1-pre-qa.md §R1a):
#   - agentworkspace     — bootstrap superuser (created by initdb); postgres
#                          won't let it drop SUPERUSER. Used by migrations +
#                          admin tasks only.
#   - agentworkspace_app — sibling NOSUPERUSER NOBYPASSRLS role; the
#                          connection every service uses at runtime so FORCEd
#                          RLS is actually effective at the SQL layer.
# This step is idempotent: creates the role if missing, runs grant-app-role.sh
# to (re-)apply privileges, then asserts the D50 attribute contract.
# (Backticks intentionally avoided in the step label — bash would evaluate
# anything quoted in backticks as a command, which broke fresh-volume boots.)
step "ensuring D50 app role agentworkspace_app exists + is least-privilege"
docker exec agent-v2-postgres psql -U agentworkspace -d agentworkspace_auth -v ON_ERROR_STOP=1 <<'SQL' 2>&1 | sed 's/^/   /'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
    CREATE ROLE agentworkspace_app LOGIN PASSWORD 'postgres'
      NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION;
    RAISE NOTICE 'created agentworkspace_app';
  ELSE
    -- Idempotent re-assert: drop any elevated attribute the role may have grown
    ALTER ROLE agentworkspace_app NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION;
  END IF;
END $$;
SQL
"${ROOT}/scripts/db/grant-app-role.sh" 2>&1 | sed 's/^/   /'

# Also drop the unrelated elevated attributes from the bootstrap super — these
# CAN be removed even when SUPERUSER itself cannot, and reduce blast radius if
# a migration script ever accidentally calls CREATE ROLE / CREATE DATABASE.
note "tightening agentworkspace (bootstrap super) — drop bypassrls/createrole/createdb"
docker exec agent-v2-postgres psql -U agentworkspace -d agentworkspace_auth -v ON_ERROR_STOP=1 \
  -c "ALTER ROLE agentworkspace NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION;" 2>&1 | sed 's/^/   /'

# ── 6/7/8. keypairs + operator (cached on disk) ───────────────────────────────
mkdir -p "${ROOT}/infra/nats" "${ROOT}/infra/secrets/keys"
USER_KEY_FILE="${ROOT}/infra/secrets/keys/user-jwks.env"
S2S_KEY_FILE="${ROOT}/infra/secrets/keys/service-s2s.env"
BACKOFFICE_KEY_FILE="${ROOT}/infra/secrets/keys/backoffice-jwks.env"
OPERATOR_JWT_FILE="${ROOT}/infra/nats/operator.jwt"
OPERATOR_SEED_FILE="${ROOT}/infra/nats/operator.seed"
chmod 700 "${ROOT}/infra/secrets" "${ROOT}/infra/secrets/keys" 2>/dev/null || true

step "user JWKS keypair"
if [ ! -f "$USER_KEY_FILE" ] || [ "$FORCE_KEYS" -eq 1 ]; then
  "${ROOT}/scripts/setup/gen-jwt-keys.sh" > "$USER_KEY_FILE"
  chmod 600 "$USER_KEY_FILE"
  note "generated $USER_KEY_FILE"
else
  note "$USER_KEY_FILE already present (re-run with --force-keys to regenerate)"
fi

step "service-to-service keypair (WS11 §2.3)"
if [ ! -f "$S2S_KEY_FILE" ] || [ "$FORCE_KEYS" -eq 1 ]; then
  "${ROOT}/scripts/setup/gen-jwt-keys.sh" --s2s > "$S2S_KEY_FILE"
  chmod 600 "$S2S_KEY_FILE"
  note "generated $S2S_KEY_FILE"
else
  note "$S2S_KEY_FILE already present"
fi

step "backoffice keypair (BACKOFFICE.md D-BO-3/D-BO-4)"
if [ ! -f "$BACKOFFICE_KEY_FILE" ] || [ "$FORCE_KEYS" -eq 1 ]; then
  "${ROOT}/scripts/setup/gen-jwt-keys.sh" --backoffice > "$BACKOFFICE_KEY_FILE"
  chmod 600 "$BACKOFFICE_KEY_FILE"
  note "generated $BACKOFFICE_KEY_FILE"
else
  note "$BACKOFFICE_KEY_FILE already present"
fi

# Clear directory artifacts a prior (buggy) run may have left at the nats
# bind-mount paths — Docker mkdir's a missing bind source, so an early `compose
# up nats` turns operator.jwt/sys.conf into root-owned DIRS. Must run BEFORE
# generation so setup-nats-operator can write real files there (a dir would make
# its writeFile fail with EISDIR). Docker-created dirs are root-owned, so fall
# back to a root container when the plain rm can't remove them.
for _natsf in operator.jwt sys.conf operator.seed; do
  if [ -d "${ROOT}/infra/nats/${_natsf}" ]; then
    rm -rf "${ROOT}/infra/nats/${_natsf}" 2>/dev/null \
      || docker run --rm -v "${ROOT}/infra/nats:/n" alpine rm -rf "/n/${_natsf}" 2>/dev/null \
      || true
  fi
done

step "NATS deployment operator (WS-ISO PR4 phase 2)"
if [ ! -f "$OPERATOR_JWT_FILE" ] || [ "$FORCE_KEYS" -eq 1 ]; then
  # setup-nats-operator.mjs prints its own paths; --force-keys propagates as --force
  if [ "$FORCE_KEYS" -eq 1 ]; then
    node "${ROOT}/scripts/setup/setup-nats-operator.mjs" --force 2>&1 | sed 's/^/   /'
  else
    node "${ROOT}/scripts/setup/setup-nats-operator.mjs" 2>&1 | sed 's/^/   /'
  fi
else
  note "$OPERATOR_JWT_FILE already present"
fi

# nats can start now — operator.jwt + sys.conf exist as FILES (generated above),
# so the compose bind mounts resolve to real files instead of Docker-mkdir'd dirs.
step "docker compose up -d nats  (deferred until operator.jwt + sys.conf exist)"
docker compose up -d nats 2>&1 | sed 's/^/   /'

# ── 9. write into per-service .env (only fill in missing vars) ────────────────
JWT_PRIVATE_KEY_VALUE=$(grep '^JWT_PRIVATE_KEY=' "$USER_KEY_FILE" | sed 's/^JWT_PRIVATE_KEY=//')
JWT_PUBLIC_KEY_VALUE=$(grep '^JWT_PUBLIC_KEY='  "$USER_KEY_FILE" | sed 's/^JWT_PUBLIC_KEY=//')
S2S_PRIVATE_KEY_VALUE=$(grep '^SERVICE_S2S_PRIVATE_KEY=' "$S2S_KEY_FILE" | sed 's/^SERVICE_S2S_PRIVATE_KEY=//')
S2S_PUBLIC_KEY_VALUE=$(grep '^SERVICE_S2S_PUBLIC_KEY='  "$S2S_KEY_FILE" | sed 's/^SERVICE_S2S_PUBLIC_KEY=//')
BACKOFFICE_JWT_PRIVATE_KEY_VALUE=$(grep '^BACKOFFICE_JWT_PRIVATE_KEY=' "$BACKOFFICE_KEY_FILE" | sed 's/^BACKOFFICE_JWT_PRIVATE_KEY=//')
BACKOFFICE_JWT_PUBLIC_KEY_VALUE=$(grep '^BACKOFFICE_JWT_PUBLIC_KEY='  "$BACKOFFICE_KEY_FILE" | sed 's/^BACKOFFICE_JWT_PUBLIC_KEY=//')
OPERATOR_SEED_VALUE=$(tr -d '\n' < "$OPERATOR_SEED_FILE")

# Returns 0 (true) if VAR is unset OR set to an empty value in the file.
needs_var() {
  local file="$1" var="$2"
  if ! grep -qE "^${var}=" "$file"; then return 0; fi
  # Trailing whitespace stripped; treat `VAR=` as empty.
  local val
  val=$(grep "^${var}=" "$file" | head -1 | sed "s/^${var}=//" | tr -d '\r')
  [ -z "$val" ]
}

upsert_var() {
  local file="$1" var="$2" value="$3"
  if grep -qE "^${var}=" "$file"; then
    # Replace the line in place (escape forward slashes + ampersands in the value).
    local esc
    esc=$(printf '%s\n' "$value" | sed -e 's/[\/&|]/\\&/g')
    sed -i.bak -E "s|^${var}=.*|${var}=${esc}|" "$file"
    rm -f "${file}.bak"
  else
    printf '%s=%s\n' "$var" "$value" >> "$file"
  fi
}

write_service_env() {
  local svc="$1" example="$2"
  local envfile="${ROOT}/services/${svc}/.env"
  if [ ! -f "$envfile" ]; then
    if [ -f "$example" ]; then
      cp "$example" "$envfile"
      note "${svc}: created .env from $(basename "$example")"
    else
      die "${svc}: no .env and no ${example}"
    fi
  else
    note "${svc}: .env exists (filling in missing vars only)"
  fi
  if needs_var "$envfile" "SERVICE_S2S_PRIVATE_KEY"; then
    upsert_var "$envfile" "SERVICE_S2S_PRIVATE_KEY" "$S2S_PRIVATE_KEY_VALUE"
  fi
  if needs_var "$envfile" "SERVICE_S2S_PUBLIC_KEY"; then
    upsert_var "$envfile" "SERVICE_S2S_PUBLIC_KEY" "$S2S_PUBLIC_KEY_VALUE"
  fi
  if needs_var "$envfile" "NATS_OPERATOR_SEED"; then
    upsert_var "$envfile" "NATS_OPERATOR_SEED" "$OPERATOR_SEED_VALUE"
  fi
}

step "writing per-service .env files"
write_service_env accounts-api    "${ROOT}/services/accounts-api/.env.template"
write_service_env agents-api      "${ROOT}/services/agents-api/.env.example"
write_service_env workspaces-api  "${ROOT}/services/workspaces-api/.env.example"
write_service_env runtime-api     "${ROOT}/services/runtime-api/.env.example"
write_service_env backoffice-api  "${ROOT}/services/backoffice-api/.env.template"

# accounts-api also needs the JWT signing keypair filled in if the .env still
# carries empty placeholders (a fresh clone from --reset-pg would).
if needs_var "${ROOT}/services/accounts-api/.env" "JWT_PRIVATE_KEY"; then
  upsert_var "${ROOT}/services/accounts-api/.env" "JWT_PRIVATE_KEY" "$JWT_PRIVATE_KEY_VALUE"
fi
if needs_var "${ROOT}/services/accounts-api/.env" "JWT_PUBLIC_KEY"; then
  upsert_var "${ROOT}/services/accounts-api/.env" "JWT_PUBLIC_KEY" "$JWT_PUBLIC_KEY_VALUE"
fi

# Every other (user-facing) service uses the public half for user-JWT verify.
for svc in agents-api workspaces-api runtime-api; do
  if needs_var "${ROOT}/services/${svc}/.env" "JWT_PUBLIC_KEY"; then
    upsert_var "${ROOT}/services/${svc}/.env" "JWT_PUBLIC_KEY" "$JWT_PUBLIC_KEY_VALUE"
  fi
done

# NATS operator drift guard — the fill-missing-only path above silently keeps a
# PRE-EXISTING NATS_OPERATOR_PUBLIC_KEY, so a pasted/copied .env can carry a
# DIFFERENT operator than the operator.jwt the broker mounts. That mismatch only
# surfaces at runtime as opaque `Authorization Violation` on every account push
# (SYS included) → all messaging surfaces 500. Fail HERE instead, with the fix.
# (2026-06-06 incident: worktree broker on a fresh bootstrap operator, .envs
# pasted from the main checkout's older operator — cost a full debug cycle.)
step "verifying service .env NATS operator keys match infra/nats/operator.jwt"
# 2>&1 inside the substitution: a parse failure lands node's exception text in
# the VARIABLE instead of dying invisibly — the bare `VAR=$(node …)` form was a
# silent set -e abort (CI browser-qa died 1ms after this header with zero
# output; the next triage starts from the actual error, not a blank log).
read_operator_sub() {
  node -e "
    const fs = require('fs');
    const payload = fs.readFileSync('${OPERATOR_JWT_FILE}', 'utf8').trim().split('.')[1];
    process.stdout.write(JSON.parse(Buffer.from(payload, 'base64url').toString()).sub || '');
  " 2>&1
}
if ! OPERATOR_JWT_SUB=$(read_operator_sub) || [ -z "$OPERATOR_JWT_SUB" ]; then
  # Self-heal — ONLY when no service .env pins an operator key (fresh-template
  # .envs): with nothing to drift against, re-minting is provably safe. When a
  # .env DOES carry an operator, fall through to the loud die — silently
  # re-minting there would recreate the exact 2026-06-06 incident this guard
  # exists to catch.
  envs_pin_operator=0
  for svc in workspaces-api runtime-api; do
    v=$(grep -E '^NATS_OPERATOR_PUBLIC_KEY=' "${ROOT}/services/${svc}/.env" | head -1 | cut -d= -f2)
    if [ -n "$v" ]; then envs_pin_operator=1; fi
  done
  if [ "$envs_pin_operator" -eq 0 ]; then
    warn "operator.jwt unreadable (node said: ${OPERATOR_JWT_SUB:-<empty>}) and no .env pins an operator —"
    warn "re-minting the deployment operator (--force) and restarting nats."
    node "${ROOT}/scripts/setup/setup-nats-operator.mjs" --force 2>&1 | sed 's/^/   /'
    docker compose restart nats 2>&1 | sed 's/^/   /'
    if ! OPERATOR_JWT_SUB=$(read_operator_sub) || [ -z "$OPERATOR_JWT_SUB" ]; then
      die "operator.jwt still unreadable after re-mint — node said: ${OPERATOR_JWT_SUB:-<empty>}"
    fi
  else
    die "could not read operator subject from ${OPERATOR_JWT_FILE} — node said: ${OPERATOR_JWT_SUB:-<empty>}
   (a service .env pins an operator key, so refusing to re-mint; fix infra/nats/* to the
    operator your .envs were minted under, or clear the .env keys and re-run.)"
  fi
fi
for svc in workspaces-api runtime-api; do
  envfile="${ROOT}/services/${svc}/.env"
  env_op=$(grep -E '^NATS_OPERATOR_PUBLIC_KEY=' "$envfile" | head -1 | cut -d= -f2)
  if [ -n "$env_op" ] && [ "$env_op" != "$OPERATOR_JWT_SUB" ]; then
    die "${svc}/.env NATS_OPERATOR_PUBLIC_KEY (${env_op}) != operator.jwt subject (${OPERATOR_JWT_SUB}).
   The broker will reject every account push as 'Authorization Violation'.
   Fix ONE side: (a) update infra/nats/{operator.jwt,operator.seed,sys.conf,sys.jwt}
   to the operator your .envs were minted under, or (b) paste the env block from
   infra/nats/.env-snippet into ${svc}/.env, then restart nats + ${svc}."
  fi
  note "${svc}: operator key matches (${OPERATOR_JWT_SUB})"
done

# backoffice-api needs its OWN keypair — separate issuer/audience (D-BO-3/D-BO-4)
# so an operator token can never be mistaken for a public user token. The
# .env.template ships the keys commented out; upsert_var creates the var if
# absent, so we don't depend on template-format edits.
if needs_var "${ROOT}/services/backoffice-api/.env" "BACKOFFICE_JWT_PRIVATE_KEY"; then
  upsert_var "${ROOT}/services/backoffice-api/.env" "BACKOFFICE_JWT_PRIVATE_KEY" "$BACKOFFICE_JWT_PRIVATE_KEY_VALUE"
fi
if needs_var "${ROOT}/services/backoffice-api/.env" "BACKOFFICE_JWT_PUBLIC_KEY"; then
  upsert_var "${ROOT}/services/backoffice-api/.env" "BACKOFFICE_JWT_PUBLIC_KEY" "$BACKOFFICE_JWT_PUBLIC_KEY_VALUE"
fi

# ── 9.5. backoffice DB + roles (docs/specs/BACKOFFICE.md P0c) ────────────────
# Must run BEFORE migrate-all so the backoffice migrations have somewhere to
# land. Idempotent — re-run safe. Creates agentworkspace_backoffice DB plus
# the two cluster-level roles (backoffice_app + backoffice_reader, both
# NOSUPERUSER per D50 lesson).
step "provisioning backoffice DB + roles"
"${ROOT}/scripts/backoffice/provision.sh" 2>&1 | sed 's/^/   /'

# ── 10. migrations ────────────────────────────────────────────────────────────
step "running migrations (per-service @nomik/platform MigrationRunner)"
"${ROOT}/scripts/db/migrate-all.sh" 2>&1 | sed 's/^/   /'

# ── 10.5. backoffice_reader tenant grants (docs/specs/BACKOFFICE.md P0c) ─────
# Must run AFTER migrate-all: tenant tables must exist before USAGE/SELECT
# can be granted on them. ALTER DEFAULT PRIVILEGES keeps the role accurate as
# later migrations add tables. Idempotent — re-run safe.
step "applying backoffice_reader tenant grants (read-only cross-schema)"
"${ROOT}/scripts/backoffice/grant-tenant-reads.sh" 2>&1 | sed 's/^/   /'

# ── 11. seed system templates (DB-direct, idempotent) ────────────────────────
# System templates (workspace_id IS NULL) back the onboarding Template step and
# the Oracle's S2S catalog. They can't be written through the runtime app role
# (D50: NOSUPERUSER NOBYPASSRLS + RLS blocks NULL-workspace inserts), so seed
# with the same superuser URL migrate-all.sh uses. ON CONFLICT makes it a no-op
# on re-run.
step "seeding system templates (squad + agent catalog)"
( cd "${ROOT}/services/workspaces-api" \
  && MIGRATION_DATABASE_URL="postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth" pnpm seed:templates ) 2>&1 | sed 's/^/   /'

# System recipes (workspace_id=NULL) — the 1000-recipe catalog the topbar
# "Recipe" menu searches + the Oracle reads. Same superuser path + ON CONFLICT
# as templates (the runtime app role can't write NULL-workspace rows).
step "seeding recipe catalog (1000 automation recipes)"
( cd "${ROOT}/services/workspaces-api" \
  && MIGRATION_DATABASE_URL="postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth" pnpm seed:recipes ) 2>&1 | sed 's/^/   /'

# ── 12. backfill pre-PR4 workspaces (idempotent, no-op on fresh clone) ────────
step "backfilling pre-PR4 workspaces (NATS account + quota defaults)"
NATS_OPERATOR_SEED="$OPERATOR_SEED_VALUE" \
  node "${ROOT}/scripts/seed/dev-backfill-workspace-rows.mjs" 2>&1 | sed 's/^/   /'

# ── 13. QA user seed (DB-direct, idempotent) ─────────────────────────────────
step "seeding QA users (admin@ + qa@agentworkspace.dev)"
( cd "${ROOT}/services/accounts-api" && pnpm seed ) 2>&1 | sed 's/^/   /'

# ── 13.5. backoffice operator seed (DB-direct, idempotent) ──────────────────
# Argon2id-hashed first operator so an operator can log in to backoffice-web
# immediately after bootstrap. Lives in the separate agentworkspace_backoffice
# DB (D-BO-2) and uses the same ARGON2_PARAMS the live LoginOperator verifies.
step "seeding backoffice operator (ops@agentworkspace.dev)"
( cd "${ROOT}/services/backoffice-api" && pnpm seed:operator ) 2>&1 | sed 's/^/   /'

# ── 14. done ─────────────────────────────────────────────────────────────────
cat <<EOF

✅ dev environment bootstrap complete.

Next:
  # in 4 terminals (or via your process manager):
  ( cd services/accounts-api   && pnpm dev )
  ( cd services/agents-api     && pnpm dev )
  ( cd services/workspaces-api && pnpm dev )
  ( cd services/runtime-api    && pnpm dev )

  # then seed both accounts (qa@ + admin@) — workspaces, teams, billing, org,
  # demo content, real-connector designation (HTTP + psql, idempotent):
  node scripts/seed/seed.mjs

Reference:
  docs/deployment/local-dev.md — full local-dev runbook
  infra/nats/operator.seed     — the deployment-root NATS seed (chmod 600, .gitignored)
  infra/secrets/keys/*.env     — generated keypairs (chmod 600, .gitignored)

EOF
