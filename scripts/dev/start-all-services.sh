#!/bin/bash
# Start the AgentWorkspace control plane (backends + UI) for local dev/QA.
# Prereqs: docker compose up -d postgres + provisioned role/dbs, then ./scripts/db/migrate-all.sh
echo "🚀 Starting AgentWorkspace control plane..."
cd "$(dirname "$0")/../.."

start_service() {
  local service=$1 port=$2
  echo "Starting $service on port $port..."
  ( cd "services/$service" && PORT=$port pnpm dev & )
}

# Backends
start_service "accounts-api" 3101
start_service "agents-api" 3102
start_service "workspaces-api" 3103
start_service "runtime-api" 3104

# Control-plane UI (Vite serves on 3000)

echo "✅ Services starting..."
echo "🌐 Frontend:  http://localhost:3000"
echo "🔑 Auth:      http://localhost:3101/health"
echo "🤖 Agent:     http://localhost:3102/health"
echo "📁 Workspace: http://localhost:3103/health"
echo "🐳 Sandbox:   http://localhost:3104/health"
echo ""
echo "⏱️  Waiting 10s for initialization..."
sleep 10

echo "🔍 Health check:"
curl -fs http://localhost:3000 >/dev/null 2>&1 && echo "✅ Frontend (3000)" || echo "❌ Frontend (3000)"
for port in 3101 3102 3103 3104; do
  curl -fs "http://localhost:$port/health" >/dev/null 2>&1 && echo "✅ Port $port" || echo "❌ Port $port"
done

echo ""
echo "🏁 Control plane started. Ctrl+C to stop."
wait
