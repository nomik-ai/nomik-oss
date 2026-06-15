#!/usr/bin/env bash
# One-command bootstrap for self-hosting Nomik (Community edition).
#
# Does everything between "infra is up" and "start the services":
#   databases + schemas → least-privilege app role → JWT/vault keys → per-service
#   .env → migrations. After this, start the services and sign up.
#
# Prereqs:
#   1. Infra running:  POSTGRES_PASSWORD=<pw> docker compose -f docker-compose.oss.yml up -d
#   2. Run this with the SAME password:  POSTGRES_PASSWORD=<pw> ./scripts/oss/bootstrap-oss.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
: "${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD to the same value you used for docker-compose.oss.yml}"
PG_CONTAINER="${PG_CONTAINER:-nomik-oss-postgres}"
POSTGRES_HOST="${POSTGRES_HOST:-localhost}"
POSTGRES_PORT="${POSTGRES_PORT:-15432}"
REDIS_URL="${REDIS_URL:-redis://localhost:6379}"
NATS_URL="${NATS_URL:-nats://localhost:4222}"
SERVICES=(accounts-api workspaces-api agents-api runtime-api)

echo "▸ [1/5] databases + schemas (agentworkspace_auth)…"
PG_CONTAINER="$PG_CONTAINER" bash "$ROOT/scripts/db/consolidate-db.sh" >/dev/null
echo "▸ [2/5] least-privilege app role (agentworkspace_app)…"
PG_CONTAINER="$PG_CONTAINER" bash "$ROOT/scripts/db/grant-app-role.sh" >/dev/null
# The services connect as agentworkspace_app using POSTGRES_PASSWORD — align the role's
# password to it (the grant script provisions the role; this sets its login password).
docker exec "$PG_CONTAINER" psql -U agentworkspace -d agentworkspace_auth \
  -c "ALTER ROLE agentworkspace_app WITH LOGIN PASSWORD '$POSTGRES_PASSWORD'" >/dev/null

echo "▸ [3/5] generating keys (JWT + service-to-service + vault)…"
eval "$(bash "$ROOT/scripts/setup/gen-jwt-keys.sh")"        # -> JWT_PRIVATE_KEY / JWT_PUBLIC_KEY
eval "$(bash "$ROOT/scripts/setup/gen-jwt-keys.sh" --s2s)"  # -> SERVICE_S2S_PRIVATE_KEY / _PUBLIC_KEY
VAULT_KEY="$(openssl rand -base64 32)"

echo "▸ [4/5] writing per-service .env (EDITION=oss)…"
for svc in "${SERVICES[@]}"; do
  d="$ROOT/services/$svc"; [ -d "$d" ] || continue
  cat > "$d/.env" <<EOF
NODE_ENV=development
EDITION=oss
POSTGRES_HOST=$POSTGRES_HOST
POSTGRES_PORT=$POSTGRES_PORT
POSTGRES_PASSWORD=$POSTGRES_PASSWORD
MIGRATION_DATABASE_URL=postgresql://agentworkspace:$POSTGRES_PASSWORD@$POSTGRES_HOST:$POSTGRES_PORT/agentworkspace_auth
SUPERUSER_DATABASE_URL=postgresql://agentworkspace:$POSTGRES_PASSWORD@$POSTGRES_HOST:$POSTGRES_PORT/agentworkspace_auth
REDIS_URL=$REDIS_URL
NATS_URL=$NATS_URL
PLATFORM_VAULT_KEY=$VAULT_KEY
EMAIL_PROVIDER=dev-console
NATS_OPERATOR_SEED=
JWT_PRIVATE_KEY=$JWT_PRIVATE_KEY
JWT_PUBLIC_KEY=$JWT_PUBLIC_KEY
SERVICE_S2S_PRIVATE_KEY=${SERVICE_S2S_PRIVATE_KEY:-}
SERVICE_S2S_PUBLIC_KEY=${SERVICE_S2S_PUBLIC_KEY:-}
EOF
done

echo "▸ [5/5] running migrations (each service, superuser)…"
for svc in "${SERVICES[@]}"; do
  d="$ROOT/services/$svc"; [ -d "$d" ] || continue
  echo "    • $svc"; ( cd "$d" && pnpm migrate >/dev/null )
done

cat <<DONE

✅ Bootstrap complete. Next:

   # start the backend services in OSS mode
   EDITION=oss ./scripts/dev/dev.sh restart api

   # start the web app
   VITE_EDITION=oss pnpm --filter ./apps/workspace-web dev

Then open http://localhost:3105 and sign up. (Verification links print to the
accounts-api log — EMAIL_PROVIDER=dev-console.)
DONE
