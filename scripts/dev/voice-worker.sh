#!/usr/bin/env bash
# voice-worker.sh — one reliable verb for the WS5 voice-worker (the `workers/` tier).
#
#   ./scripts/voice-worker.sh setup     # install arm64 node + arm64 native deps + build (idempotent)
#   ./scripts/voice-worker.sh build      # rebuild the dist bundle (arm64)
#   ./scripts/voice-worker.sh start      # run the built worker in the background
#   ./scripts/voice-worker.sh dev        # tsx --watch in the foreground (Ctrl-C to stop)
#   ./scripts/voice-worker.sh stop
#   ./scripts/voice-worker.sh status
#   ./scripts/voice-worker.sh logs [N]   # last N lines (default 40)
#
# Why this is SEPARATE from scripts/dev.sh:
#   The voice-worker is NOT a *-api HTTP service. It has no port and no /health —
#   it's a LiveKit Agents worker that dials OUT to LiveKit Cloud and registers as
#   available for call jobs (see docs/specs/WS5-VOICE-ARCHITECTURE-MAP.md §2.5).
#   dev.sh's whole contract (kill the listener on the port, poll /health) does not
#   apply, so forcing it in would only risk the four working backends.
#
# Why arm64 node is baked in (WS5 "G4"):
#   The native deps (onnxruntime for Silero VAD, sharp) ship NO darwin-x64 binary,
#   and this Mac's default shell node is x64-under-Rosetta. So we run the worker on
#   an arm64 node (installed via fnm, isolated from your default node + the running
#   services). CRITICAL: arm64 node must be FIRST on PATH so child processes (tsx /
#   tsup / rollup) resolve arm64 too — otherwise tsup picks the x64 node and rollup
#   demands the x64 binary.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORKERS_DIR="$ROOT/workers"
WORKER_DIR="$WORKERS_DIR/voice-worker"
PKG="@nomik/voice-worker"
LOG_DIR="/tmp/agent-v2-logs"; mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/voice-worker.log"
PIDFILE="$LOG_DIR/voice-worker.pid"
NODE_MAJOR=20

c_dim=$'\033[2m'; c_grn=$'\033[32m'; c_red=$'\033[31m'; c_yel=$'\033[33m'; c_rst=$'\033[0m'
note() { echo "${c_dim}   $*${c_rst}"; }
ok()   { echo "${c_grn}✓ $*${c_rst}"; }
warn() { echo "${c_yel}⚠ $*${c_rst}" >&2; }
die()  { echo "${c_red}✗ $*${c_rst}" >&2; exit 1; }

ARM_BIN=""

# Ensure an arm64 node <NODE_MAJOR> exists (install via fnm if absent), then put it
# FIRST on PATH so this process AND its children run arm64.
ensure_arm_node() {
  local bin
  bin="$(ls -d "$HOME/.local/share/fnm/node-versions/v${NODE_MAJOR}".*/installation/bin 2>/dev/null | sort -V | tail -1)"
  if [ -z "$bin" ] || [ ! -x "$bin/node" ]; then
    command -v fnm >/dev/null || die "fnm not found — needed to manage the arm64 node (brew install fnm)"
    note "installing arm64 node ${NODE_MAJOR} via fnm…"
    fnm install --arch arm64 "$NODE_MAJOR"
    bin="$(ls -d "$HOME/.local/share/fnm/node-versions/v${NODE_MAJOR}".*/installation/bin 2>/dev/null | sort -V | tail -1)"
  fi
  [ -n "$bin" ] && [ -x "$bin/node" ] || die "arm64 node ${NODE_MAJOR} unavailable — run: fnm install --arch arm64 ${NODE_MAJOR}"
  local arch; arch="$("$bin/node" -p process.arch 2>/dev/null || echo '?')"
  [ "$arch" = "arm64" ] || die "node v${NODE_MAJOR} at $bin is '$arch', not arm64 — reinstall: fnm uninstall <ver> && fnm install --arch arm64 ${NODE_MAJOR}"
  ARM_BIN="$bin"
  export PATH="$ARM_BIN:$PATH"
}

# pnpm pinned by workers/package.json, run on arm64 via corepack (node bundles it).
pnpm_arm() { ( cd "$WORKERS_DIR" && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm "$@" ); }

check_env() {
  [ -f "$WORKER_DIR/.env" ] || warn "no ${WORKER_DIR#$ROOT/}/.env — copy .env.example and set LIVEKIT_URL/API_KEY/API_SECRET (+ DEEPGRAM/CARTESIA), or the worker exits at LiveKit connect (expected, not a build failure)."
}

pids_in_tree() { local p="$1" c; echo "$p"; for c in $(pgrep -P "$p" 2>/dev/null); do pids_in_tree "$c"; done; }
running_pid() { [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null && cat "$PIDFILE" || true; }

cmd_setup() {
  ensure_arm_node
  note "arm64 node: $ARM_BIN ($("$ARM_BIN/node" -v))"
  pnpm_arm install
  pnpm_arm rebuild onnxruntime-node sharp
  pnpm_arm --filter "$PKG" build
  ok "setup complete — arm64 native deps + dist bundle ready"
}

cmd_build() { ensure_arm_node; pnpm_arm --filter "$PKG" build; ok "built dist/voice-worker.cjs"; }

cmd_start() {
  ensure_arm_node
  local pid; pid="$(running_pid)"
  [ -n "$pid" ] && { note "already running (pid $pid) — use 'restart'"; return 0; }
  [ -f "$WORKER_DIR/dist/voice-worker.cjs" ] || { note "no build yet — building first"; pnpm_arm --filter "$PKG" build; }
  check_env
  : > "$LOG"
  # Load the worker's .env (LIVEKIT_*/DEEPGRAM/CARTESIA/SERVICE_S2S_PRIVATE_KEY/
  # RUNTIME_API_URL) via Node's built-in --env-file — the worker reads process.env
  # directly (no dotenv). node errors if the file is missing, so guard it.
  local envflag=""; [ -f "$WORKER_DIR/.env" ] && envflag="--env-file=.env"
  # Sentry preload — --import runs instrument.cjs BEFORE voice-worker.cjs,
  # so @sentry/node's require-in-the-middle hooks land at the right moment
  # (Sentry.init must run before any HTTP / fetch / express module loads).
  # Per docs/specs/OBSERVABILITY-AND-LOG-HYGIENE.md §6 P1.13 / D-OBS-33.
  # No-op when SENTRY_DSN is unset (instrument.cjs gates internally).
  ( cd "$WORKER_DIR" && nohup "$ARM_BIN/node" $envflag --import ./dist/instrument.cjs dist/voice-worker.cjs start </dev/null >"$LOG" 2>&1 & echo $! > "$PIDFILE"; disown 2>/dev/null || true )
  sleep 1.5
  pid="$(running_pid)"
  if [ -n "$pid" ]; then ok "voice-worker started (pid $pid) · log $LOG"
  else warn "exited immediately (most often: missing LiveKit creds). Last log lines:"; tail -15 "$LOG" 2>&1 | sed 's/^/      /' >&2; return 1; fi
}

cmd_dev() { ensure_arm_node; check_env; note "foreground tsx --watch — Ctrl-C to stop"; pnpm_arm --filter "$PKG" dev; }

cmd_stop() {
  local pid p; pid="$(running_pid)"
  if [ -n "$pid" ]; then
    for p in $(pids_in_tree "$pid"); do kill -TERM "$p" 2>/dev/null || true; done
    sleep 1
    for p in $(pids_in_tree "$pid"); do kill -9 "$p" 2>/dev/null || true; done
    rm -f "$PIDFILE"; ok "stopped (was pid $pid)"
  else
    pkill -f "voice-worker.cjs start" 2>/dev/null && ok "stopped untracked instance" || note "not running"
    rm -f "$PIDFILE"
  fi
}

cmd_status() {
  local pid; pid="$(running_pid)"
  if [ -n "$pid" ]; then ok "voice-worker: running (pid $pid) · log $LOG"
  else echo "${c_red}voice-worker: down${c_rst}"; fi
}

cmd_logs() { tail -n "${1:-40}" "$LOG" 2>/dev/null || note "no log yet ($LOG)"; }

case "${1:-status}" in
  setup)   cmd_setup ;;
  build)   cmd_build ;;
  start)   cmd_start ;;
  dev)     cmd_dev ;;
  stop)    cmd_stop ;;
  restart) cmd_stop; cmd_start ;;
  status)  cmd_status ;;
  logs)    cmd_logs "${2:-40}" ;;
  *) die "usage: voice-worker.sh {setup|build|start|dev|stop|restart|status|logs}" ;;
esac
