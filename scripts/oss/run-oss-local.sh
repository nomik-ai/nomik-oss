#!/usr/bin/env bash
# Run the FULL Nomik (Community) stack locally in OSS mode — infra, backends, web app.
#
#   POSTGRES_PASSWORD=mypass ./scripts/oss/run-oss-local.sh
#
# Run ISOLATED (alongside another stack on the standard ports) with an offset — backends
# shift to 41xx, the web app to the offset port, infra to alternate ports:
#   OSS_PORT_OFFSET=1000 POSTGRES_PASSWORD=mypass ./scripts/oss/run-oss-local.sh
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
OFF="${OSS_PORT_OFFSET:-0}"
A=$((3101+OFF)); G=$((3102+OFF)); W=$((3103+OFF)); R=$((3104+OFF)); WEB=$((3105+OFF))
if [ "$OFF" -ne 0 ]; then PGPORT="${POSTGRES_PORT:-25432}"; RDPORT="${REDIS_PORT:-16379}"; NPORT="${NATS_PORT:-14222}"
else PGPORT="${POSTGRES_PORT:-15432}"; RDPORT="${REDIS_PORT:-6379}"; NPORT="${NATS_PORT:-4222}"; fi
: > "$PIDFILE"

echo "▸ infra (postgres:$PGPORT redis:$RDPORT nats:$NPORT)…"
POSTGRES_PASSWORD="$POSTGRES_PASSWORD" POSTGRES_PORT="$PGPORT" REDIS_PORT="$RDPORT" NATS_PORT="$NPORT" \
  NATS_MONITOR_PORT="$((NPORT+4000))" docker compose -f docker-compose.oss.yml up -d postgres redis nats >/dev/null
for i in $(seq 1 30); do docker exec nomik-oss-postgres pg_isready -U agentworkspace >/dev/null 2>&1 && break; sleep 2; done

echo "▸ bootstrap (DBs, role, keys, .env, migrations)…"
POSTGRES_PASSWORD="$POSTGRES_PASSWORD" PG_CONTAINER=nomik-oss-postgres POSTGRES_PORT="$PGPORT" \
  REDIS_URL="redis://localhost:$RDPORT" NATS_URL="nats://localhost:$NPORT" \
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
( cd apps/workspace-web && VITE_EDITION=oss \
    VITE_DEV_PORT_ACCOUNTS="$A" VITE_DEV_PORT_AGENTS="$G" VITE_DEV_PORT_WORKSPACES="$W" VITE_DEV_PORT_RUNTIME="$R" \
    nohup pnpm exec vite --port "$WEB" --host > "$LOGDIR/web.log" 2>&1 & echo $! >> "$PIDFILE" )

echo "▸ waiting for health…"
for pair in "accounts-api:$A" "workspaces-api:$W" "agents-api:$G" "runtime-api:$R"; do
  n="${pair%%:*}"; p="${pair##*:}"
  ok=no; for i in $(seq 1 40); do curl -sf "http://localhost:$p/health" >/dev/null 2>&1 && { ok=yes; break; }; sleep 2; done
  [ "$ok" = yes ] && echo "  ✅ $n :$p" || echo "  ⚠️  $n :$p not healthy — see $LOGDIR/$n.log"
done
for i in $(seq 1 40); do curl -sf "http://localhost:$WEB/" >/dev/null 2>&1 && break; sleep 2; done

cat <<DONE

✅ Nomik (Community edition) is running.

   👉  Open  http://localhost:$WEB   and sign up.
       (No email server in dev — the verification link prints to $LOGDIR/accounts-api.log)

   Logs:  $LOGDIR/*.log
   Stop:  ./scripts/oss/run-oss-local.sh stop
DONE
