#!/usr/bin/env bash
# Run every service's DB migrations (idempotent). Safe to re-run.
#
# Prereqs: the agent-v2-postgres container is up and the `agentworkspace` role + the
# consolidated `agentworkspace_auth` DB with its agent/sandbox schemas exist
# (run scripts/consolidate-db.sh once — see CONTROL-PLANE.md / provisioning).
#
# Each service owns its own migration runner (`pnpm migrate`). This just orchestrates them
# in dependency order. WS-ISO: accounts (auth.users + identity.principals) -> workspaces
# (workspace.* + workspace_members, backfilled from principals) -> agents (agent.agents
# FK -> workspace.workspaces + agent principals) -> runtime (sandbox.*). A cross-entity FK
# needs its referenced schema to already exist.
#
# Fail-fast: a fresh clone with missing keypair / NATS operator can boot the four
# services, run migrations, and silently leave the deployment broken (workspace-
# create 500, agent-start 502 — see docs/qa-reports/api/*.md F-HIGH/F-MED env-var
# findings). Refuse to run when any of the boot-time secrets are absent; point at
# the bootstrap script that fills them.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# Backoffice-api added per docs/specs/BACKOFFICE.md §13 P0c + §18.1 (D-BO-26).
# This is the minimum dev-side hookup so migrations run; the full P5 deploy
# bundle (env keys, CF Access, Sentry bootstrap, gen-jwt-keys flag, etc.) is
# still all-or-none and lands together in P5.
SERVICES=(accounts-api workspaces-api agents-api runtime-api backoffice-api)

# Verify the bootstrap-written vars exist in EACH service's .env, but DON'T
# export them into this shell — dotenv's default is non-override, so any var
# we leak here (e.g. DB_SEARCH_PATH=sandbox from runtime-api, last-sourced)
# would shadow the value `pnpm migrate` reads from the service's own .env.
# That's exactly the bug that landed agents-api migrations in the `sandbox`
# schema instead of `agent` — agents-api saw the leaked DB_SEARCH_PATH.
#
# Grep each .env file in isolation; mark a var as missing only when every
# checked service is missing it (the boot-time secrets are deployment-wide,
# not per-service, so any one .env carrying them is enough proof bootstrap ran).
has_var_in_any_env() {
  local var="$1"
  for svc in "${SERVICES[@]}"; do
    local cand="${ROOT}/services/${svc}/.env"
    [ -f "$cand" ] || cand="${ROOT}/services/${svc}/.env.template"
    if [ -f "$cand" ] && grep -qE "^${var}=.+" "$cand"; then
      return 0
    fi
  done
  return 1
}

missing=()
has_var_in_any_env NATS_OPERATOR_SEED      || missing+=("NATS_OPERATOR_SEED")
has_var_in_any_env SERVICE_S2S_PRIVATE_KEY || missing+=("SERVICE_S2S_PRIVATE_KEY")
has_var_in_any_env SERVICE_S2S_PUBLIC_KEY  || missing+=("SERVICE_S2S_PUBLIC_KEY")

if [ ${#missing[@]} -gt 0 ]; then
  echo "❌ refusing to migrate — these env vars are unset across services/*/.env:" >&2
  for v in "${missing[@]}"; do echo "   - $v" >&2; done
  echo "" >&2
  echo "Run ./scripts/bootstrap-dev.sh to generate keypairs + the NATS operator" >&2
  echo "seed and write them into every service's .env, then re-run this script." >&2
  echo "(Or set the vars by hand using gen-jwt-keys.sh + setup-nats-operator.mjs.)" >&2
  exit 1
fi

# Migrations must run as the BOOTSTRAP SUPERUSER, not the runtime app role.
# Why: the migrations metadata table (CREATE TABLE IF NOT EXISTS migrations)
# lands in schema `public` for accounts-api / agents-api / runtime-api, and
# the D50 `agentworkspace_app` role has no CREATE on public (that's the whole
# point of D50). The runtime DATABASE_URL in each .env points at the app
# role; we override it for the migrate command only.
#
# Two env vars cover both runner patterns:
#   - workspaces-api/migrate.ts reads MIGRATION_DATABASE_URL || DATABASE_URL
#   - the other three read DATABASE_URL directly
# Setting both makes the migrate phase work without touching any service code.
#
# Subshell scope (the `( ... )` below) prevents bleed into the next service —
# DB_SEARCH_PATH etc. stay per-service via each .env, exactly per the warning
# at the top of this script.
SUPERUSER_BASE="postgresql://agentworkspace:postgres@localhost:15432"

# Per-service DB selection. backoffice-api targets its own DB per D-BO-2; the
# other four share agentworkspace_auth (with auth/workspace/identity/agent/
# sandbox schemas all consolidated there).
db_for_service() {
  case "$1" in
    backoffice-api) echo "${SUPERUSER_BASE}/agentworkspace_backoffice" ;;
    *)              echo "${SUPERUSER_BASE}/agentworkspace_auth" ;;
  esac
}

for svc in "${SERVICES[@]}"; do
  # Skip services not present in this tree (e.g. backoffice-api is stripped from the OSS edition).
  [ -d "${ROOT}/services/${svc}" ] || { echo "── skipping ${svc} (not present) ──"; continue; }
  URL="$(db_for_service "$svc")"
  echo "── migrating ${svc} ──"
  ( cd "${ROOT}/services/${svc}" && \
    MIGRATION_DATABASE_URL="$URL" \
    DATABASE_URL="$URL" \
    pnpm migrate )
done

echo "✅ all service migrations applied"
