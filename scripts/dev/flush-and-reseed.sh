#!/usr/bin/env bash
# flush-and-reseed — destroy local state (PG + NATS + Redis + sandbox fleet) and
# re-bootstrap from zero. Use when an integration test, broken migration, or a
# protocol regression (e.g. the per-agent activity replay leaking into channels)
# has made the local stack unreliable enough that you want a known-clean floor
# before re-running QA.
#
# WHAT IT DOES (in order, destructive — requires --yes):
#   1. Kill every running `sandbox-*` container (the agent fleet). Their NATS
#      sessions die with the broker anyway; leaving them confuses the next
#      runtime-api boot (D-PERS roster reconciliation).
#   2. `docker compose down` for postgres + nats + redis + preview-proxy.
#   3. `docker volume rm` agent-v2_postgres_data + agent-v2_nats_data +
#      agent-v2_redis_data. This drops:
#        - PG    — every workspace, agent, member, connector, billing row +
#                  WS-ISO account JWTs + WS6 knowledge + audit log.
#        - NATS  — JetStream streams (AGENT_ACTIVITY, channel transcripts,
#                  board, approvals, drafts, workflows) AND KV buckets
#                  (sessions, presence, member-context, floor tokens).
#                  The operator JWT on disk (infra/nats/operator.jwt) survives —
#                  re-running setup-nats-operator is NOT required.
#        - Redis — WS11 §2.2 revocation denylist, WS3 metering windows,
#                  per-limiter rate-limit windows.
#      ollama_data is PRESERVED (multi-GB embedding model; nothing valuable
#      lives in there that needs a wipe to reset).
#   4. Chain into scripts/dev/bootstrap-dev.sh — recreates infra, regrants
#      D50 `agentworkspace_app` role, runs every service's migrations, seeds
#      the QA users into accounts-api. (We do NOT pass --reset-pg because we
#      already destroyed the volume above; bootstrap will find a fresh one.)
#
# WHAT IT DOES NOT DO:
#   - Does NOT touch host-running `pnpm dev` services. They will spew
#     connection errors during the flush and need a manual restart after this
#     script finishes (their pg/nats clients won't auto-reconnect across a
#     full broker restart). The "next step" footer reminds you.
#   - Does NOT run scripts/seed/seed.mjs (that needs the *-api services
#     running, which only you control). The footer prints the exact command.
#   - Does NOT regenerate the NATS operator keys or the JWT signing keypair.
#     Pass --force-keys (forwarded to bootstrap-dev.sh) if you also want a
#     fresh deployment root — every existing session has to re-auth.
#   - Does NOT remove the ollama, prometheus, grafana, minio, etc. volumes —
#     those aren't part of the current compose anyway.
#
# USAGE:
#   ./scripts/dev/flush-and-reseed.sh --yes              # the common case
#   ./scripts/dev/flush-and-reseed.sh --yes --force-keys # also rotate JWKS + NATS operator
#   ./scripts/dev/flush-and-reseed.sh                    # prints what would happen, exits 0
#
# Memory pointer: this is the canonical fresh-start procedure for
# AgentWorkspace local dev. See the auto-memory entry referencing this script.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

CONFIRMED=0
FORWARD_ARGS=()
for arg in "$@"; do
  case "$arg" in
    --yes)         CONFIRMED=1 ;;
    --force-keys)  FORWARD_ARGS+=("--force-keys") ;;
    -h|--help)     sed -n '2,50p' "$0"; exit 0 ;;
    *) echo "unknown arg: $arg (use --yes to confirm; --force-keys to rotate)" >&2; exit 1 ;;
  esac
done

step() { printf '\n\033[1;36m── %s ──\033[0m\n' "$*"; }
note() { printf '   %s\n' "$*"; }
warn() { printf '\033[1;33m   ⚠ %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[1;31m   ❌ %s\033[0m\n' "$*" >&2; exit 1; }

command -v docker >/dev/null || die "docker not in PATH"

VOLUMES=(agent-v2_postgres_data agent-v2_nats_data agent-v2_redis_data)

if [ "$CONFIRMED" -ne 1 ]; then
  cat <<EOF
flush-and-reseed.sh — DRY RUN (no --yes passed).

Would do:
  1. Kill every running sandbox-* container (the agent fleet).
  2. \`docker compose down\` (postgres + nats + redis + preview-proxy).
  3. \`docker volume rm\` ${VOLUMES[*]}
  4. Chain into scripts/dev/bootstrap-dev.sh ${FORWARD_ARGS[*]:-}.

Re-run with --yes to actually destroy local state.
EOF
  exit 0
fi

# ── 1. kill the agent fleet ───────────────────────────────────────────────────
step "killing sandbox-* containers (the agent fleet)"
fleet=$(docker ps -a --filter "name=sandbox-" --format "{{.Names}}" || true)
if [ -z "$fleet" ]; then
  note "no sandbox containers running"
else
  # `docker rm -f` stops + removes in one shot; safe on running OR stopped.
  echo "$fleet" | xargs docker rm -f >/dev/null
  note "removed $(echo "$fleet" | wc -l | tr -d ' ') container(s)"
fi

# ── 2. compose down ──────────────────────────────────────────────────────────
step "docker compose down (infra)"
# `down` only removes containers + the default network; named volumes survive
# regardless (no -v flag passed). We remove the specific volumes by name in
# step 3 to leave ollama_data intact.
docker compose down 2>&1 | sed 's/^/   /' || true

# ── 3. wipe the three stateful volumes ───────────────────────────────────────
step "removing volumes: ${VOLUMES[*]}"
for vol in "${VOLUMES[@]}"; do
  if docker volume inspect "$vol" >/dev/null 2>&1; then
    docker volume rm "$vol" >/dev/null
    note "removed $vol"
  else
    note "$vol not present (already clean)"
  fi
done

# Sanity: ollama_data MUST survive (multi-GB embedding model download).
if ! docker volume inspect agent-v2_ollama_data >/dev/null 2>&1; then
  warn "agent-v2_ollama_data is gone — first knowledge call will re-pull the embedding model (~280MB)"
fi

# ── 4. bootstrap from zero ───────────────────────────────────────────────────
# `${arr[@]+"${arr[@]}"}` is the only safe way to pass an empty array under
# `set -u`: it expands to nothing (no empty-string arg) when the array is unset,
# and to the array's contents otherwise. `${arr[@]:-}` would pass an empty
# string and trip bootstrap-dev.sh's unknown-arg guard.
step "chaining into scripts/dev/bootstrap-dev.sh ${FORWARD_ARGS[*]:-}"
"${ROOT}/scripts/dev/bootstrap-dev.sh" ${FORWARD_ARGS[@]+"${FORWARD_ARGS[@]}"}

# ── 5. footer ────────────────────────────────────────────────────────────────
cat <<EOF

✅ flush-and-reseed complete. Local state is at the bootstrap floor.

Next (you must run these — the script intentionally does not touch your terminals):

  # 1. Restart your *-api services. They held connections to the OLD postgres /
  #    nats containers and won't auto-reconnect across a broker recycle.
  (cd services/accounts-api   && pnpm dev)
  (cd services/agents-api     && pnpm dev)
  (cd services/workspaces-api && pnpm dev)
  (cd services/runtime-api    && pnpm dev)

  # 2. Seed BOTH accounts (qa@ + admin@) end-to-end — workspaces, teams, context,
  #    org, billing tiers, demo content, real-connector designation. Idempotent;
  #    needs the four services above to be up + psql. Single source of truth is
  #    scripts/seed/accounts.mjs.
  node scripts/seed/seed.mjs

  # 3. (optional) Recreate the agent fleet on the current image.
  scripts/agents/rebuild-recreate.sh

scripts/seed/seed.mjs now produces the FULL floor on its own (the org enterprise
plan lift + suite modules + CRM deal pipeline + goals are all part of it). For a
one-command zero→QA-ready reset (flush + start + seed + fleet), use
scripts/dev/full-reset.sh --yes.

QA login:    qa@agentworkspace.dev    / Qa123!Pass     (lean floor · MOCKED connectors).
Admin login: admin@agentworkspace.dev / Admin123!Pass  (full demo floor · REAL connectors).

EOF
