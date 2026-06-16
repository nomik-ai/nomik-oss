#!/usr/bin/env bash
# Run the FULL Nomik (Community) stack locally in OSS mode — infra, backends, web app.
#
# Defaults to the STANDARD ports (backends 3101-3105, web 3105, pg 15432 / redis 6379 /
# nats 4222) — what a fresh self-host box expects. If those ports are already taken (e.g. a
# Nomik Cloud dev stack is running on the same machine), it AUTO-ISOLATES with a +1000 offset
# so both stacks coexist (backends 41xx, web 4105, pg 25432 / redis 16379 / nats 14222).
# Force it with OSS_PORT_OFFSET=<n> (0 = always standard).
#   POSTGRES_PASSWORD=mypass ./scripts/oss/run-oss-local.sh
#
# Stop everything:  ./scripts/oss/run-oss-local.sh stop
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; cd "$ROOT"
LOGDIR="${TMPDIR:-/tmp}/nomik-oss-run"; PIDFILE="$LOGDIR/pids"; mkdir -p "$LOGDIR"

if [ "${1:-}" = "stop" ]; then
  [ -f "$PIDFILE" ] && { kill $(cat "$PIDFILE") 2>/dev/null; rm -f "$PIDFILE"; }
  POSTGRES_PASSWORD=x docker compose -f docker-compose.oss.yml down >/dev/null 2>&1 || true
  echo "stopped."; exit 0
fi

: "${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD (the same value for every run)}"
# Port selection: STANDARD by default; AUTO-ISOLATE (+1000) when the standard ports are already
# taken (so it coexists with a Nomik Cloud dev stack). Force with OSS_PORT_OFFSET (0 = standard).
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") >/dev/null 2>&1; }
if [ -n "${OSS_PORT_OFFSET:-}" ]; then OFF="$OSS_PORT_OFFSET"
elif port_busy 4222 || port_busy 3101; then OFF=1000; echo "▸ standard ports busy → auto-isolating with +1000 (set OSS_PORT_OFFSET=0 to force standard)"
else OFF=0; fi
A=$((3101+OFF)); G=$((3102+OFF)); W=$((3103+OFF)); R=$((3104+OFF)); WEB=$((3105+OFF))
if [ "$OFF" -ne 0 ]; then PGPORT="${POSTGRES_PORT:-25432}"; RDPORT="${REDIS_PORT:-16379}"; NPORT="${NATS_PORT:-14222}"
else PGPORT="${POSTGRES_PORT:-15432}"; RDPORT="${REDIS_PORT:-6379}"; NPORT="${NATS_PORT:-4222}"; fi
# Optional services (offset-aware so the full stack never clashes with another stack):
#   ollama = local embeddings · searxng = web search · preview-proxy = reach agent-opened ports
OLPORT="${OLLAMA_PORT:-$((11434+OFF))}"; SXPORT="${SEARXNG_PORT:-$((18080+OFF))}"; PPPORT="${PREVIEW_PROXY_PORT:-$((8088+OFF))}"
# Backends read these by URL (host processes → localhost is correct); wire them so the config
# defaults (which assume the STANDARD ports) still resolve when running offset.
OLLAMA_URL="${OLLAMA_URL:-http://localhost:$OLPORT/api/embeddings}"
SEARXNG_URL="${SEARXNG_URL:-http://127.0.0.1:$SXPORT}"
SANDBOX_IMAGE="${AGENT_RUNTIME_IMAGE:-nomik/sandbox:latest}"
: > "$PIDFILE"

echo "▸ infra (postgres:$PGPORT redis:$RDPORT nats:$NPORT ollama:$OLPORT searxng:$SXPORT preview:$PPPORT)…"
POSTGRES_PASSWORD="$POSTGRES_PASSWORD" POSTGRES_PORT="$PGPORT" REDIS_PORT="$RDPORT" NATS_PORT="$NPORT" \
  NATS_MONITOR_PORT="$((NPORT+4000))" OLLAMA_PORT="$OLPORT" SEARXNG_PORT="$SXPORT" PREVIEW_PROXY_PORT="$PPPORT" \
  docker compose -f docker-compose.oss.yml up -d >/dev/null
for i in $(seq 1 30); do docker exec nomik-oss-postgres pg_isready -U agentworkspace >/dev/null 2>&1 && break; sleep 2; done

# NATS readiness gate. The agent-messaging layer (channels/threads/board) is dead
# without NATS, but the backend /health checks below DON'T cover it (services boot
# "healthy" and connect lazily). A `down -v` → `up` race can also leave nats
# uncreated while pg/redis come up. Poll the monitor /healthz and retry the `up` so
# the launcher never reports success with NATS down.
NATS_MON="$((NPORT+4000))"
nats_ready() { curl -sf "http://localhost:$NATS_MON/healthz" >/dev/null 2>&1; }
for attempt in 1 2 3; do
  for i in $(seq 1 15); do nats_ready && break; sleep 1; done
  nats_ready && break
  echo "  ⚠️  NATS not ready (attempt $attempt/3) — re-running compose up nats…"
  POSTGRES_PASSWORD="$POSTGRES_PASSWORD" NATS_PORT="$NPORT" NATS_MONITOR_PORT="$NATS_MON" \
    docker compose -f docker-compose.oss.yml up -d nats >/dev/null 2>&1 || true
done
nats_ready && echo "  ✅ nats ready (:$NPORT)" \
  || echo "  ❌ NATS NOT ready — chat/board endpoints will 500. Check: docker logs nomik-oss-broker"

# Agent sandbox image — runtime-api spawns ONE container per agent FROM this image; without it,
# agents can't execute. Build once if missing (~5-10 min, ~2GB). Skip with OSS_BUILD_SANDBOX=0.
if docker image inspect "$SANDBOX_IMAGE" >/dev/null 2>&1; then
  echo "  ✅ sandbox image present ($SANDBOX_IMAGE)"
elif [ "${OSS_BUILD_SANDBOX:-1}" = 1 ]; then
  echo "▸ building agent sandbox image $SANDBOX_IMAGE (one-time, ~5-10 min)…"
  docker build -f infra/docker/Dockerfile.sandbox -t "$SANDBOX_IMAGE" . \
    && echo "  ✅ sandbox image built" \
    || echo "  ❌ sandbox build FAILED — agents won't run until: docker build -f infra/docker/Dockerfile.sandbox -t $SANDBOX_IMAGE ."
else
  echo "  ⚠️  sandbox image $SANDBOX_IMAGE missing (OSS_BUILD_SANDBOX=0) — agents won't run until you build it"
fi

# Ollama readiness (best-effort — the bge-m3 + nomic-embed-text model PULLS continue in the
# background via the compose entrypoint; we only gate on the HTTP API being up).
for i in $(seq 1 20); do curl -sf "http://localhost:$OLPORT/api/tags" >/dev/null 2>&1 && break; sleep 1; done
curl -sf "http://localhost:$OLPORT/api/tags" >/dev/null 2>&1 \
  && echo "  ✅ ollama serving (:$OLPORT) — embedding models pull in background" \
  || echo "  ⚠️  ollama not ready (:$OLPORT) — knowledge/embeddings degrade until it is"

echo "▸ bootstrap (DBs, role, keys, .env, migrations)…"
POSTGRES_PASSWORD="$POSTGRES_PASSWORD" PG_CONTAINER=nomik-oss-postgres POSTGRES_PORT="$PGPORT" \
  REDIS_URL="redis://localhost:$RDPORT" NATS_URL="nats://localhost:$NPORT" \
  OLLAMA_URL="$OLLAMA_URL" SEARXNG_URL="$SEARXNG_URL" AGENT_RUNTIME_IMAGE="$SANDBOX_IMAGE" \
  bash scripts/oss/bootstrap-oss.sh >/dev/null

# peer URLs for the chosen backend ports (services call each other over s2s)
export EDITION=oss \
  ACCOUNTS_API_URL="http://localhost:$A" AGENTS_API_URL="http://localhost:$G" \
  WORKSPACES_API_URL="http://localhost:$W" RUNTIME_API_URL="http://localhost:$R"
start_svc() {
  local svc="$1" port="$2"
  ( cd "services/$svc" && PORT="$port" nohup pnpm exec tsx src/server.ts > "$LOGDIR/$svc.log" 2>&1 & echo $! >> "$PIDFILE" )
  echo "▸ $svc → :$port"
}
start_svc accounts-api "$A"; start_svc workspaces-api "$W"; start_svc agents-api "$G"; start_svc runtime-api "$R"

echo "▸ web app → :$WEB"
# Empty *_API_URL -> the web app uses RELATIVE paths -> the same-origin vite dev proxy
# routes /v1/* to the backends (VITE_DEV_PORT_* below). This avoids cross-origin/CORS
# between the web app and the APIs (which would otherwise need ALLOWED_ORIGINS per backend).
cat > apps/workspace-web/.env.local <<EOF
VITE_EDITION=oss
VITE_ACCOUNTS_API_URL=
VITE_AGENTS_API_URL=
VITE_WORKSPACES_API_URL=
VITE_RUNTIME_API_URL=
EOF
( cd apps/workspace-web && \
    VITE_DEV_PORT_ACCOUNTS="$A" VITE_DEV_PORT_AGENTS="$G" VITE_DEV_PORT_WORKSPACES="$W" VITE_DEV_PORT_RUNTIME="$R" \
    nohup pnpm exec vite --port "$WEB" --strictPort --host > "$LOGDIR/web.log" 2>&1 & echo $! >> "$PIDFILE" )

echo "▸ waiting for health…"
for pair in "accounts-api:$A" "workspaces-api:$W" "agents-api:$G" "runtime-api:$R"; do
  n="${pair%%:*}"; p="${pair##*:}"
  ok=no; for i in $(seq 1 40); do curl -sf "http://localhost:$p/health" >/dev/null 2>&1 && { ok=yes; break; }; sleep 2; done
  [ "$ok" = yes ] && echo "  ✅ $n :$p" || echo "  ⚠️  $n :$p not healthy — see $LOGDIR/$n.log"
done
for i in $(seq 1 40); do curl -sf "http://localhost:$WEB/" >/dev/null 2>&1 && break; sleep 2; done

# Seed a demo account + workspace + two example agents (idempotent). The agents
# are metadata-only — no AI provider is configured yet, so nothing is started.
# Opt out with OSS_SEED=0 for a pristine sign-up-yourself start.
if [ "${OSS_SEED:-1}" = 1 ]; then
  echo "▸ seeding demo data…"
  AUTH_URL="http://localhost:$A" AGENT_URL="http://localhost:$G" WORKSPACE_URL="http://localhost:$W" APP_URL="http://localhost:$WEB" \
    node scripts/seed/seed-oss.mjs || echo "  ⚠️  seed reported a problem (the app still runs — you can sign up manually)"
fi

cat <<DONE

✅ Nomik (Community edition) is running.

   👉  Open  http://localhost:$WEB
       • Log in with the demo account:  demo@nomik.dev / Demo123!Pass
       • …or sign up fresh (no email server in dev — the verification link
         prints to $LOGDIR/accounts-api.log)

   ⚙️  First thing inside: Manage → AI providers → add your own API key.
       Nomik needs a model to think — agents can't start until a provider is set.

   Logs:  $LOGDIR/*.log
   Stop:  ./scripts/oss/run-oss-local.sh stop
DONE
