#!/usr/bin/env bash
# full-reset — one command, zero → QA-ready dev floor.
#
# Replaces the manual 8-step chain (flush + 4 terminal pnpm-devs + pro-tier
# psql + seed + rebuild-recreate) with one idempotent invocation.
#
# DESIGN PRINCIPLES:
#   - Idempotent: re-running probes current state and skips done steps.
#   - Fails loud: every step has an explicit success criterion. On failure,
#     prints what to fix; exits non-zero. Never silently degrades.
#   - No terminal manipulation: services run via `setsid nohup` with logs at
#     /tmp/agent-v2-logs/<svc>.log and PIDs at /tmp/agent-v2-logs/<svc>.pid.
#   - Dry-run by default; requires `--yes` to destroy state.
#
# FLAGS:
#   --yes              consent to destroy local PG/NATS/Redis state
#   --skip-flush       reuse existing infra (only restart procs + seed)
#   --skip-fleet       don't rebuild + recreate agent fleet
#   --force-keys       rotate JWKS + NATS operator (sessions re-auth)
#
# PREREQ on host: docker, pnpm, node, curl, psql.

# Deliberately NOT using `set -u` — bash associative-array indirection with
# hyphenated keys (e.g. ${PORT_OF[accounts-api]}) interacts badly with
# nounset across bash versions. Errexit + pipefail are enough.
set -eo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

# Dev-host IPv6 quirk: this Mac has no IPv6 route but DNS still returns AAAA, and
# undici's autoSelectFamily races the dead v6 address — surfacing as intermittent
# bare "fetch failed" from node's fetch (the seed scripts + agentctl, which talk
# to the freshly-started services right after the curl health poll passes). The
# services already get this flag in start_service; exporting it HERE makes every
# node child in this script (seed.mjs, the token mint, the fleet's agentctl)
# inherit the working v4-fallback path too. Append-safe.
export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--no-network-family-autoselection --dns-result-order=ipv4first"

LOG_DIR="/tmp/agent-v2-logs"
mkdir -p "$LOG_DIR"

# Parallel arrays — same index = same service. Simpler than assoc arrays
# (no quoting surprises with hyphens) and works under all bash versions.
SERVICES=(accounts-api agents-api workspaces-api runtime-api backoffice-api)
PORTS=(3101 3102 3103 3104 3106)
QA_EMAIL="qa@agentworkspace.dev"
QA_PASSWORD="Qa123!Pass"
# seed.mjs seeds BOTH accounts (qa@ + admin@) from scripts/seed/accounts.mjs —
# the single source of truth. QA_EMAIL/PASSWORD are kept here for the post-seed
# token mint + fleet rebuild (steps 7-8), which target qa@'s Demo Project.

CONFIRMED=0
SKIP_FLUSH=0
SKIP_FLEET=0
FLUSH_FORWARD_ARGS=()
for arg in "$@"; do
  case "$arg" in
    --yes)         CONFIRMED=1 ;;
    --skip-flush)  SKIP_FLUSH=1 ;;
    --skip-fleet)  SKIP_FLEET=1 ;;
    --force-keys)  FLUSH_FORWARD_ARGS+=("--force-keys") ;;
    -h|--help)     sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "unknown arg: $arg (use --yes; see --help)" >&2; exit 1 ;;
  esac
done

step() { printf '\n\033[1;36m── %s ──\033[0m\n' "$*"; }
note() { printf '   %s\n' "$*"; }
ok()   { printf '\033[1;32m   ✓ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m   ⚠ %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[1;31m   ❌ %s\033[0m\n' "$*" >&2; exit 1; }

for cmd in docker pnpm node curl psql; do
  command -v "$cmd" >/dev/null || die "missing prereq: $cmd not in PATH"
done

if [ "$CONFIRMED" -ne 1 ]; then
  cat <<EOF
full-reset.sh — DRY RUN (no --yes passed).

Would execute, in order:
  1. Kill anything on ports 3101-3104 + 3106 + every sandbox-* container.
  2. flush-and-reseed.sh --yes ${FLUSH_FORWARD_ARGS[*]-}  (unless --skip-flush)
  3. Start the 5 *-api services in a fully-detached session (logs+PIDs at $LOG_DIR/).
  4. Poll /health on all 5 (45s budget).
  5. seed.mjs — both accounts end-to-end from scripts/seed/accounts.mjs:
     users, workspaces, teams, context, admin@'s "Acme Inc" org, BILLING
     (tiers + org enterprise floor), demo content (modules · CRM · goals),
     + designate admin@'s Demo Project as the real-connector workspace.
  6. Restart workspaces-api so PROVIDER_CLOUD_REAL_WORKSPACES takes effect.
  7. Mint qa@ token + look up Demo Project workspace UUID.
  8. rebuild-recreate.sh against qa@/Demo Project (unless --skip-fleet).
  9. Final health + state summary.

Re-run with --yes to actually do it.
EOF
  exit 0
fi

# ── 1. nuke any prior service + fleet state ──────────────────────────────────
# `lsof` returns exit 1 when no process is listening, which combined with
# `set -eo pipefail` would silently exit the whole script. `|| true` on the
# pipe neutralizes that so an idle port is fine.
step "killing dev processes on ports 3101-3104 + 3106"
for port in "${PORTS[@]}"; do
  pid=$(lsof -nP -iTCP:"$port" -sTCP:LISTEN 2>/dev/null | awk 'NR==2{print $2}' || true)
  [ -n "$pid" ] && { kill -9 "$pid" 2>/dev/null || true; note "killed PID $pid on :$port"; }
done
# Mop up any zombie tsx --watch wrappers (don't pkill on "full-reset.sh" — that
# pattern matches THIS script's own process; pkill -9 would kill us mid-run).
pkill -9 -f "services/.*-api.*src/server.ts" 2>/dev/null || true
pkill -9 -f "services/.*-api.*tsx.*watch" 2>/dev/null || true
sleep 1
for port in "${PORTS[@]}"; do
  lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1 && die ":$port still occupied"
done
ok "all ${#PORTS[@]} *-api ports free"

step "removing sandbox-* containers"
fleet=$(docker ps -a --filter "name=sandbox-" --format "{{.Names}}" || true)
if [ -n "$fleet" ]; then
  echo "$fleet" | xargs docker rm -f >/dev/null
  ok "removed $(echo "$fleet" | wc -l | tr -d ' ') sandbox container(s)"
else
  note "no sandbox containers to remove"
fi

# ── 2. flush + bootstrap infra (unless --skip-flush) ──────────────────────────
if [ "$SKIP_FLUSH" -eq 1 ]; then
  step "--skip-flush: leaving PG/NATS/Redis state intact"
  docker compose up -d postgres redis nats preview-proxy >/dev/null 2>&1 || true
  for i in $(seq 1 30); do
    docker exec agent-v2-postgres pg_isready -U agentworkspace >/dev/null 2>&1 && break
    sleep 1
    [ "$i" -eq 30 ] && die "postgres not ready after 30s"
  done
  ok "infra is up"
else
  step "flushing PG/NATS/Redis + re-bootstrapping (flush-and-reseed.sh --yes)"
  if [ ${#FLUSH_FORWARD_ARGS[@]} -gt 0 ]; then
    "${ROOT}/scripts/dev/flush-and-reseed.sh" --yes "${FLUSH_FORWARD_ARGS[@]}" 2>&1 | sed 's/^/   /'
  else
    "${ROOT}/scripts/dev/flush-and-reseed.sh" --yes 2>&1 | sed 's/^/   /'
  fi
  ok "flush + bootstrap complete"
fi

# ── 3. start 5 services with proper detachment ───────────────────────────────
# Portable detach (macOS lacks `setsid`): `nohup … & disown` inside a function
# (not a subshell — `( cmd & )` empirically holds the subshell alive waiting
# on the bg child until its parent reaps it). `nohup` survives SIGHUP, `&`
# backgrounds, `disown` removes from the shell's job table so the script can
# return / exit without sending SIGHUP to the child.
start_service() {
  local svc="$1"
  local pidfile="$LOG_DIR/${svc}.pid"
  local logfile="$LOG_DIR/${svc}.log"
  rm -f "$pidfile"
  pushd "${ROOT}/services/${svc}" >/dev/null
  # NODE_OPTIONS (incl. the IPv6 --no-network-family-autoselection workaround) is
  # exported once at the top of this script, so `pnpm dev` inherits it here.
  nohup pnpm dev </dev/null >"$logfile" 2>&1 &
  local pid=$!
  disown "$pid" 2>/dev/null || true
  echo "$pid" > "$pidfile"
  popd >/dev/null
  note "${svc}: started PID $pid · log $logfile"
}

step "starting ${#SERVICES[@]} *-api services (nohup + disown)"
for svc in "${SERVICES[@]}"; do
  start_service "$svc"
done

# ── 4. wait for /health on all 4 (45s budget) ────────────────────────────────
step "polling /health on all ${#SERVICES[@]} services (45s budget)"
for i in $(seq 1 45); do
  all_ok=1
  for p in "${PORTS[@]}"; do
    curl -fsS -m 1 "http://localhost:$p/health" >/dev/null 2>&1 || { all_ok=0; break; }
  done
  if [ "$all_ok" -eq 1 ]; then
    ok "all ${#SERVICES[@]} /health endpoints returning 200 (after ${i}s)"
    break
  fi
  sleep 1
  if [ "$i" -eq 45 ]; then
    echo "" >&2
    for j in "${!SERVICES[@]}"; do
      svc="${SERVICES[$j]}"; p="${PORTS[$j]}"
      curl -fsS -m 1 "http://localhost:$p/health" >/dev/null 2>&1 \
        || { warn "${svc} (:$p) never came up. Last 15 log lines:"; tail -15 "$LOG_DIR/${svc}.log" 2>&1 | sed 's/^/      /' >&2; }
    done
    die "service(s) failed to start; full logs in $LOG_DIR/"
  fi
done

# ── 5. seed both accounts end-to-end (scripts/seed/seed.mjs) ─────────────────
# Users · workspaces · teams · context · admin@'s "Acme Inc" org · BILLING
# (tiers + org enterprise floor) · demo content (modules · CRM · goals) · and
# the real-connector designation — ALL of it now lives in scripts/seed/seed.mjs,
# driven by scripts/seed/accounts.mjs (the single source of truth). The seed is
# idempotent (existing rows skip; every billing lift is an upsert) and
# failure-loud, so it runs every time — no more "only when 0 workspaces" guard,
# free-tier-wall retry, or dup dedupe (every tier now allows 100k workspaces, so
# the wall those guarded no longer exists).
ws_count() {
  PGPASSWORD=postgres psql -h localhost -p 15432 -U agentworkspace -d agentworkspace_auth -tAc \
    "SELECT COUNT(*) FROM workspace.workspaces WHERE owner_id=(SELECT id FROM auth.users WHERE email='${QA_EMAIL}');"
}
step "seeding both accounts (scripts/seed/seed.mjs)"
node "${ROOT}/scripts/seed/seed.mjs" 2>&1 | sed 's/^/   /' || die "seed.mjs failed (see output above)"
ok "seed complete (qa@: $(ws_count) workspace(s))"

# ── 6. restart workspaces-api so PROVIDER_CLOUD_REAL_WORKSPACES takes effect ──
# seed.mjs wrote admin@'s Demo Project UUID into services/workspaces-api/.env.
# Env is read at boot (loadServiceConfig → process.env), NOT watched, so the
# service must be bounced for admin@'s connectors to go REAL while every other
# workspace stays mocked. Restart with full-reset's own start_service so the
# pidfile/log stay consistent (don't mix in dev.sh's separate lifecycle here).
step "restarting workspaces-api (apply real-connector designation)"
ws_pid=$(cat "$LOG_DIR/workspaces-api.pid" 2>/dev/null || true)
[ -n "$ws_pid" ] && { kill -9 "$ws_pid" 2>/dev/null || true; }
ws_lp=$(lsof -nP -iTCP:3103 -sTCP:LISTEN 2>/dev/null | awk 'NR==2{print $2}' || true)
[ -n "$ws_lp" ] && { kill -9 "$ws_lp" 2>/dev/null || true; }
sleep 1
start_service workspaces-api
for i in $(seq 1 30); do
  if curl -fsS -m 1 "http://localhost:3103/health" >/dev/null 2>&1; then
    ok "workspaces-api back up (admin@ real connectors active; all else mocked)"
    break
  fi
  sleep 1
  [ "$i" -eq 30 ] && warn "workspaces-api did not return /health after restart — real connectors may be inactive"
done

# ── 7. mint qa@ token + look up Demo Project workspace UUID ──────────────────
step "minting qa@ token + locating Demo Project workspace"
TOKEN=$(curl -fsS -X POST http://localhost:3101/v1/auth/login \
  -H 'content-type: application/json' \
  -H 'X-Client-Type: api' \
  -d "{\"email\":\"${QA_EMAIL}\",\"password\":\"${QA_PASSWORD}\"}" \
  | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{process.stdout.write(JSON.parse(d).data.tokens.accessToken)}catch(e){process.exit(2)}})') \
  || die "could not mint qa@ token (accounts-api login failed)"
WS_ID=$(PGPASSWORD=postgres psql -h localhost -p 15432 -U agentworkspace -d agentworkspace_auth -tAc \
  "SELECT id FROM workspace.workspaces WHERE owner_id=(SELECT id FROM auth.users WHERE email='${QA_EMAIL}') AND name='Demo Project' LIMIT 1;")
[ -n "$WS_ID" ] || die "Demo Project workspace not found for qa@"
ok "token minted; Demo Project = $WS_ID"

# ── 8. rebuild sandbox image + recreate fleet ────────────────────────────────
if [ "$SKIP_FLEET" -eq 1 ]; then
  step "--skip-fleet: skipping sandbox image build + agent recreate"
else
  step "rebuilding sandbox image + recreating fleet (against qa@/Demo Project)"
  AGENT_V2_LOGIN_EMAIL="${QA_EMAIL}" \
  AGENT_V2_LOGIN_PASSWORD="${QA_PASSWORD}" \
  AGENT_V2_WORKSPACE_ID="$WS_ID" \
  AGENT_V2_TOKEN="$TOKEN" \
  "${ROOT}/scripts/agents/rebuild-recreate.sh" 2>&1 | sed 's/^/   /'
  ok "fleet rebuild + recreate complete"
fi

# ── 9. final summary ─────────────────────────────────────────────────────────
step "final state"
for j in "${!SERVICES[@]}"; do
  svc="${SERVICES[$j]}"; p="${PORTS[$j]}"
  if curl -fsS -m 2 "http://localhost:$p/health" >/dev/null 2>&1; then
    ok "$svc (:$p) healthy"
  else
    warn "$svc (:$p) NOT healthy"
  fi
done
SANDBOX_COUNT=$(docker ps --filter "name=sandbox-" --format "{{.Names}}" | wc -l | tr -d ' ')
WS_FINAL=$(ws_count)
AGENT_FINAL=$(PGPASSWORD=postgres psql -h localhost -p 15432 -U agentworkspace -d agentworkspace_auth -tAc \
  "SELECT COUNT(*) FROM agent.agents WHERE workspace_id IN (SELECT id FROM workspace.workspaces WHERE owner_id=(SELECT id FROM auth.users WHERE email='${QA_EMAIL}'));")
ok "qa@ workspaces: $WS_FINAL · agent rows: $AGENT_FINAL · sandbox containers: $SANDBOX_COUNT"

cat <<EOF

✅ full-reset complete.

  Login (lean QA floor · MOCKED connectors):
                           $QA_EMAIL / $QA_PASSWORD
      → deterministic floor for /qa + browser-QA + agents-training.
  Login (FULL ACCESS · REAL connectors):
                           admin@agentworkspace.dev / Admin123!Pass
      → org "Acme Inc" groups Demo Project + Enterprise Space on the ENTERPRISE
        plan (sso/audit/onPrem + crm/finance/support/analytics — the full floor);
        suite modules installed; CRM deal pipeline + goals populated.
      → admin@'s "Demo Project" hits REAL providers (PROVIDER_CLOUD_REAL_WORKSPACES);
        every other workspace stays mocked.
  Workspace UI: http://localhost:3105
  Demo Project workspace (qa@): $WS_ID

  Service logs: $LOG_DIR/{accounts,agents,workspaces,runtime}-api.log
  Service PIDs: $LOG_DIR/<svc>.pid

  Tail one log:  tail -f $LOG_DIR/runtime-api.log
  Stop everything:
    kill \$(cat $LOG_DIR/*.pid 2>/dev/null) 2>/dev/null
    docker ps --filter "name=sandbox-" -q | xargs docker rm -f

EOF
