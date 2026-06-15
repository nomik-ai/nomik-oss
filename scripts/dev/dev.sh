#!/usr/bin/env bash
# dev.sh — one reliable verb for local service control.
#
#   ./scripts/dev/dev.sh status              # what's up, on what port, healthy?
#   ./scripts/dev/dev.sh restart runtime-api # stop+start a single service, cleanly
#   ./scripts/dev/dev.sh restart api         # the 4 *-api backends
#   ./scripts/dev/dev.sh restart all         # 4 backends + 2 web apps
#   ./scripts/dev/dev.sh stop workspace-web
#   ./scripts/dev/dev.sh start all
#
# Why this exists: ad-hoc `kill $(cat pid)` loops leave zombies. The `.pid`
# file tracks the `pnpm dev` wrapper, which forks tsx, which forks the actual
# server — three levels of indirection. Killing the wrapper orphans the
# grandchild, which keeps holding the port → the next start hits EADDRINUSE and
# the watcher parks. This script encodes the full-reset.sh hygiene for per-service
# ops: lsof-kill the REAL listener + pkill -f the orphan watchers + verify the
# port is actually free + poll health. See docs/specs/SERVICE-LIFECYCLE.md.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LOG_DIR="/tmp/agent-v2-logs"
mkdir -p "$LOG_DIR"

# name|dir|port|healthpath  — backends expose /health, Vite apps answer on /.
# port "-" marks a WORKER (no port, no /health): a long-lived process that dials
# OUT (e.g. the voice-worker registers with LiveKit). Worker lifecycle is
# PID-based and delegated to its own runner — see worker_runner().
SERVICES=(
  "accounts-api|services/accounts-api|3101|/health"
  "agents-api|services/agents-api|3102|/health"
  "workspaces-api|services/workspaces-api|3103|/health"
  "runtime-api|services/runtime-api|3104|/health"
  "backoffice-api|services/backoffice-api|3106|/health"
  "workspace-web|apps/workspace-web|3105|/"
  "backoffice-web|apps/backoffice-web|3107|/"
  "nomik-desktop|nomik-desktop|4319|/health"
  "voice-worker|workers/voice-worker|-|-"
)
API_SET=(accounts-api agents-api workspaces-api runtime-api backoffice-api)
WEB_SET=(workspace-web backoffice-web)
# The standalone desktop agent (@nomik/desktop). Isolated package (own node_modules, NOT a workspace member),
# so it joins dev.sh purely via `pnpm dev` in its dir — no lockfile/workspace coupling.
DESKTOP_SET=(nomik-desktop)
WORKER_SET=(voice-worker)

# A worker row carries port "-" and is driven by a dedicated runner script that
# owns its specifics (arm64 node, build, creds). dev.sh delegates start/stop to it.
is_worker() { [ "$(field "$(row_for "$1")" 3)" = "-" ]; }
worker_runner() {
  case "$1" in
    voice-worker) echo "${ROOT}/scripts/dev/voice-worker.sh" ;;
    *) return 1 ;;
  esac
}

c_dim=$'\033[2m'; c_grn=$'\033[32m'; c_red=$'\033[31m'; c_yel=$'\033[33m'; c_rst=$'\033[0m'
note() { echo "${c_dim}   $*${c_rst}"; }
ok()   { echo "${c_grn}✓ $*${c_rst}"; }
warn() { echo "${c_yel}⚠ $*${c_rst}" >&2; }
die()  { echo "${c_red}✗ $*${c_rst}" >&2; exit 1; }

field() { echo "$1" | cut -d'|' -f"$2"; }

# macOS ships bash 3.2 — no `mapfile`. Portable line→array reader.
read_into() {
  # usage: read_into ARRAYNAME < <(producer)
  local __name="$1" __line
  eval "$__name=()"
  while IFS= read -r __line; do
    [ -n "$__line" ] && eval "$__name+=(\"\$__line\")"
  done
}

row_for() {
  # echo the registry row for a service name, or empty
  local name="$1" row
  for row in "${SERVICES[@]}"; do
    [ "$(field "$row" 1)" = "$name" ] && { echo "$row"; return 0; }
  done
  return 1
}

resolve_targets() {
  # expand a target token into a list of service names
  case "${1:-all}" in
    all)     printf '%s\n' "${API_SET[@]}" "${WEB_SET[@]}" "${DESKTOP_SET[@]}" "${WORKER_SET[@]}" ;;
    api)     printf '%s\n' "${API_SET[@]}" ;;
    web)     printf '%s\n' "${WEB_SET[@]}" ;;
    desktop) printf '%s\n' "${DESKTOP_SET[@]}" ;;
    workers) printf '%s\n' "${WORKER_SET[@]}" ;;
    *)   row_for "$1" >/dev/null || die "unknown service '$1' (try: all | api | web | desktop | workers | <name>)"
         echo "$1" ;;
  esac
}

port_pid() { lsof -nP -iTCP:"$1" -sTCP:LISTEN 2>/dev/null | awk 'NR==2{print $2}' || true; }

# A PID + all its descendants (macOS-portable; pgrep -P walks one level, recurse).
# This is how we scope a kill to ONE service: the recorded wrapper PID owns the
# whole tree (pnpm dev → tsx --watch → server, or pnpm → vite). Cmdline patterns
# are NOT reliable — hoisted vs local tsx differ, and vite's argv has no dir.
pids_in_tree() {
  local p="$1" c
  echo "$p"
  for c in $(pgrep -P "$p" 2>/dev/null); do pids_in_tree "$c"; done
}

# Walk the parent chain of $1 upward until PID 0/1, emit each pid. Mirror of
# pids_in_tree but going up — the recorded pidfile points at a wrapper that may
# have been re-parented to init (PPID=1 orphan), while the LIVE listener's tree
# is rooted elsewhere. We need both directions to define "the safe set" per service.
chain_to_root() {
  local p="$1" pp
  while [ -n "$p" ] && [ "$p" != "0" ] && [ "$p" != "1" ]; do
    echo "$p"
    pp="$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ' || true)"
    [ -z "$pp" ] && break
    p="$pp"
  done
}

# Sweep orphan watchers for a single service. Definition: any `tsx --watch
# src/server.ts` or `node --import=tsx --watch src/server.ts` process whose
# cwd is the service's dir AND whose pid is NOT in the safe set for that
# service. The safe set = the live listener's ancestor chain ∪ the pidfile
# wrapper's descendant tree. Kills with TERM, waits 2s, then KILL.
#
# Why this exists: tsx-watch wrappers detach from `pnpm dev` and are re-parented
# to init when their parent dies. They survive Ctrl-C, terminal close, even
# `dev.sh stop` (which only kills the recorded pidfile tree). Each one keeps
# stdout/stderr open on /tmp/agent-v2-logs/<svc>.log AND keeps the tsx watcher
# alive — meaning a single file save in src/ can re-spawn a worker that races
# the live listener for the port (EADDRINUSE) OR double-runs durable consumers
# (silent split-brain). The mop pass runs on every start/stop.
sweep_orphans() {
  local name="$1" row dir port pidfile wrapper lpid safe cand cwd p kids
  row="$(row_for "$name")" || return 0
  dir="$(field "$row" 2)"; port="$(field "$row" 3)"
  [ "$port" = "-" ] && return 0   # workers don't have tsx-watch trees

  # Build the safe set.
  safe=""
  pidfile="$LOG_DIR/${name}.pid"
  if [ -f "$pidfile" ]; then
    wrapper="$(cat "$pidfile" 2>/dev/null || true)"
    if [ -n "$wrapper" ] && kill -0 "$wrapper" 2>/dev/null; then
      safe="$safe $(pids_in_tree "$wrapper" | tr '\n' ' ')"
    fi
  fi
  lpid="$(port_pid "$port")"
  if [ -n "$lpid" ]; then
    safe="$safe $(chain_to_root "$lpid" | tr '\n' ' ')"
    safe="$safe $(pids_in_tree "$lpid" | tr '\n' ' ')"
  fi
  # Normalize. awk 'NF' (not grep -v '^$') because grep returns 1 on no-match,
  # which trips set -e via the command substitution.
  safe=" $(echo "$safe" | tr ' ' '\n' | sort -u | awk 'NF' | tr '\n' ' ')"

  # Candidates: tsx-watch wrappers whose cwd is this service's dir. `|| true`
  # because pgrep returns 1 when there are no matches, which under set -e
  # would short-circuit before we even check for orphans.
  for cand in $(pgrep -f 'tsx.*--watch src/server\.ts|node --import=tsx --watch src/server\.ts' 2>/dev/null || true); do
    case "$safe" in *" $cand "*) continue;; esac
    cwd="$(lsof -p "$cand" 2>/dev/null | awk '/cwd/{print $NF; exit}')"
    case "$cwd" in *"/$dir") ;; *) continue;; esac

    # Found an orphan. Get its descendants (the inner node worker), TERM all.
    kids="$(pids_in_tree "$cand" | tr '\n' ' ')"
    for p in $kids; do kill -TERM "$p" 2>/dev/null || true; done
    note "$name: TERM orphan wrapper $cand (tree: $(echo $kids))"
  done

  # Best-effort KILL survivors after 1s. `|| true` — set -e safety, same as above.
  sleep 1
  for cand in $(pgrep -f 'tsx.*--watch src/server\.ts|node --import=tsx --watch src/server\.ts' 2>/dev/null || true); do
    case "$safe" in *" $cand "*) continue;; esac
    cwd="$(lsof -p "$cand" 2>/dev/null | awk '/cwd/{print $NF; exit}')"
    case "$cwd" in *"/$dir") ;; *) continue;; esac
    kids="$(pids_in_tree "$cand" | tr '\n' ' ')"
    for p in $kids; do kill -9 "$p" 2>/dev/null || true; done
  done
}

stop_one() {
  local name="$1" row port
  row="$(row_for "$name")" || die "unknown service '$name'"
  port="$(field "$row" 3)"
  # Worker: no port to free — delegate to its runner (PID-based stop).
  if [ "$port" = "-" ]; then "$(worker_runner "$name")" stop; return; fi
  local pidfile="$LOG_DIR/${name}.pid" wrapper="" tree="" p lpid i

  [ -f "$pidfile" ] && wrapper="$(cat "$pidfile" 2>/dev/null || true)"

  # 1. Graceful: TERM the wrapper's whole tree so the server's port-first SIGTERM
  #    handler runs (clean drain). pnpm forwards the signal down to tsx → server.
  if [ -n "$wrapper" ] && kill -0 "$wrapper" 2>/dev/null; then
    tree="$(pids_in_tree "$wrapper")"
    for p in $tree; do kill -TERM "$p" 2>/dev/null || true; done
  fi
  # Also TERM the listener directly — covers a stale/missing .pid file.
  lpid="$(port_pid "$port")"
  [ -n "$lpid" ] && kill -TERM "$lpid" 2>/dev/null || true

  # 2. Wait up to 3s for the port to free via graceful shutdown (port-first ≈0.2s).
  local freed=0
  for i in $(seq 1 15); do
    [ -z "$(port_pid "$port")" ] && { freed=1; break; }
    sleep 0.2
  done

  # 3. Backstop: force-kill the tree + any lingering listener if graceful didn't
  #    free the port (wedged drain, or an orphan watcher that would respawn it).
  if [ "$freed" -ne 1 ]; then
    for p in $tree; do kill -9 "$p" 2>/dev/null || true; done
    lpid="$(port_pid "$port")"
    [ -n "$lpid" ] && { kill -9 "$lpid" 2>/dev/null || true; note "$name: force-killed listener $lpid on :$port"; }
  fi
  # 4. Mop any orphan tsx-watch wrappers that survived the recorded-tree kill.
  #    These are re-parented to PID 1 and won't show up in pids_in_tree, but
  #    they hold log FDs and can re-spawn workers on file save.
  sweep_orphans "$name"
  rm -f "$pidfile"
}

verify_free() {
  local port="$1" name="$2"
  [ "$port" = "-" ] && return 0   # workers have no port to free
  for _ in 1 2 3 4 5; do
    [ -z "$(port_pid "$port")" ] && return 0
    sleep 0.4
  done
  die "$name: :$port still occupied after stop"
}

start_worker() {
  local name="$1" runner; runner="$(worker_runner "$name")" || die "no runner for worker '$name'"
  # Optional + provider-cred-gated: skip cleanly in `all` when LiveKit creds
  # aren't configured, so `restart all` stays quiet on non-voice setups. Once
  # creds exist, it starts with the rest. Explicit `dev.sh start voice-worker`
  # still goes through here (and will surface the missing-creds note).
  if [ "$name" = "voice-worker" ] && ! grep -qE '^LIVEKIT_URL=.+' "${ROOT}/workers/voice-worker/.env" 2>/dev/null; then
    note "$name: skipped — no LiveKit creds (set workers/voice-worker/.env, then: dev.sh start voice-worker)"
    return 0
  fi
  "$runner" start
}

start_one() {
  local name="$1" row dir port
  row="$(row_for "$name")" || die "unknown service '$name'"
  dir="$(field "$row" 2)"; port="$(field "$row" 3)"
  # Worker: delegate to its runner (arm64 node, build, creds live there).
  if [ "$port" = "-" ]; then start_worker "$name"; return; fi
  # Idempotent: if something is already serving this port, don't spawn a
  # competing launcher (it would race the bind → EADDRINUSE → parked watcher).
  # Use `restart` to replace a running service.
  if [ -n "$(port_pid "$port")" ]; then
    note "$name: already listening on :$port — skipping (use 'restart' to replace)"
    return 0
  fi
  # Mop any stale tsx-watch wrappers BEFORE binding. Bare `start` may run after
  # an earlier session left orphans behind (PPID=1, holding log FDs); without
  # this sweep the new process competes with re-parented watchers on file save.
  sweep_orphans "$name"
  local pidfile="$LOG_DIR/${name}.pid" logfile="$LOG_DIR/${name}.log"
  # Rotate, don't truncate. Stale writers from killed orphans may still hold
  # FDs to the previous inode; truncating leaves them scribbling at offset 0
  # into the new log. `mv` to a timestamped file gives the new boot a clean
  # inode and lets dangling FDs grow the unlinked file invisibly until the OS
  # reclaims them at process exit.
  [ -f "$logfile" ] && mv "$logfile" "${logfile}.$(date +%Y%m%d-%H%M%S)" 2>/dev/null || true
  : > "$logfile"
  # Portable detach (macOS lacks setsid): nohup + & + disown inside a function
  # (not a `( … & )` subshell, which empirically blocks waiting on the child).
  pushd "${ROOT}/${dir}" >/dev/null
  # Dev-host IPv6 quirk: this Mac has no IPv6 route but DNS still returns AAAA
  # records, and undici's autoSelectFamily hangs on the dead v6 address until
  # ETIMEDOUT instead of falling back to v4 — surfacing as a bare "fetch failed"
  # on real provider egress (Google OAuth token exchange, Gmail, LLM passthrough).
  # The flag forces the working v4-fallback path. Append-safe so it never clobbers
  # an inherited NODE_OPTIONS.
  # --dns-result-order=ipv4first: with autoselection OFF, node uses the FIRST resolved
  # address and macOS getaddrinfo returns ::1 first for `localhost` — so without this
  # the *-api services hit ECONNREFUSED ::1 against the IPv4-only PG/Redis/NATS. v4-first
  # makes localhost resolve to 127.0.0.1 (matches the "use 127.0.0.1 in dev" config convention).
  NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--no-network-family-autoselection --dns-result-order=ipv4first" \
    nohup pnpm dev </dev/null >"$logfile" 2>&1 &
  local pid=$!
  disown "$pid" 2>/dev/null || true
  echo "$pid" > "$pidfile"
  popd >/dev/null
  note "$name: started PID $pid on :$port · log $logfile"
}

health_ok() {
  local row="$1" port path
  port="$(field "$row" 3)"; path="$(field "$row" 4)"
  curl -fsS -m 1 "http://localhost:${port}${path}" >/dev/null 2>&1
}

wait_health() {
  # poll HTTP health for the given service names (45s budget total). Workers have
  # no /health — they're excluded here; their runner reports success at start.
  # Per-service tick fires the first time each one returns healthy so the user
  # sees progress instead of a silent 45s wait (was misread as "script hung").
  # Uses a space-delimited "healthy" string instead of array reassignment
  # because macOS bash 3.2 + `set -u` trips on empty-array re-expansion.
  local names=("$@") i name row http=() healthy=" "
  for name in "${names[@]}"; do is_worker "$name" || http+=("$name"); done
  [ "${#http[@]}" -eq 0 ] && return 0
  note "waiting for health (up to 45s)..."
  for i in $(seq 1 45); do
    for name in "${http[@]}"; do
      case "$healthy" in *" $name "*) continue;; esac
      row="$(row_for "$name")"
      if health_ok "$row"; then
        echo "${c_grn}  ✓ ${name} healthy (${i}s)${c_rst}"
        healthy="$healthy$name "
      fi
    done
    local done_count=0 n
    for n in "${http[@]}"; do case "$healthy" in *" $n "*) done_count=$((done_count+1));; esac; done
    [ "$done_count" -eq "${#http[@]}" ] && { ok "all targets healthy (after ${i}s)"; return 0; }
    sleep 1
  done
  warn "not all targets healthy after 45s — recent logs:"
  for name in "${http[@]}"; do
    case "$healthy" in *" $name "*) continue;; esac
    warn "$name never came up. Last 15 log lines:"
    tail -15 "$LOG_DIR/${name}.log" 2>&1 | sed 's/^/      /' >&2
  done
  return 1
}

cmd_status() {
  printf '%-16s %-6s %-10s %s\n' SERVICE PORT LISTENING HEALTH
  local row name port path lpid health
  for row in "${SERVICES[@]}"; do
    name="$(field "$row" 1)"; port="$(field "$row" 3)"
    # Worker: PID-based (no port / no HTTP health).
    if [ "$port" = "-" ]; then
      local wpidfile="$LOG_DIR/${name}.pid" wpid=""
      [ -f "$wpidfile" ] && kill -0 "$(cat "$wpidfile" 2>/dev/null)" 2>/dev/null && wpid="$(cat "$wpidfile")"
      if [ -n "$wpid" ]; then printf '%-16s %-6s %-10s %b\n' "$name" "-" "pid $wpid" "${c_grn}running${c_rst}"
      else printf '%-16s %-6s %-10s %b\n' "$name" "-" "-" "${c_red}down${c_rst}"; fi
      continue
    fi
    lpid="$(port_pid "$port")"
    if [ -n "$lpid" ]; then
      health_ok "$row" && health="${c_grn}ok${c_rst}" || health="${c_yel}listening,unhealthy${c_rst}"
      printf '%-16s %-6s %-10s %b\n' "$name" "$port" "pid $lpid" "$health"
    else
      printf '%-16s %-6s %-10s %b\n' "$name" "$port" "-" "${c_red}down${c_rst}"
    fi
  done
}

main() {
  local cmd="${1:-status}" target="${2:-all}"
  case "$cmd" in
    status) cmd_status; return ;;
    start|stop|restart) ;;
    *) die "usage: dev.sh {status|start|stop|restart} [all|api|web|workers|<service>]" ;;
  esac

  # Resolve + validate in the MAIN shell. `resolve_targets` calls `die` on an
  # unknown name; if that runs inside `< <(…)` process substitution it only
  # exits the subshell, leaving an empty array that `set -u` then trips over.
  # Command substitution + `|| exit` keeps the failure in the main shell.
  local targets_raw
  targets_raw="$(resolve_targets "$target")" || exit 1
  local names=()
  read_into names <<< "$targets_raw"
  [ "${#names[@]}" -eq 0 ] && die "no targets resolved for '$target'"

  case "$cmd" in
    stop)
      for n in "${names[@]}"; do stop_one "$n"; done
      for n in "${names[@]}"; do verify_free "$(field "$(row_for "$n")" 3)" "$n"; done
      ok "stopped: ${names[*]}"
      ;;
    start)
      for n in "${names[@]}"; do start_one "$n"; done
      wait_health "${names[@]}" || exit 1
      ;;
    restart)
      for n in "${names[@]}"; do stop_one "$n"; done
      for n in "${names[@]}"; do verify_free "$(field "$(row_for "$n")" 3)" "$n"; done
      for n in "${names[@]}"; do start_one "$n"; done
      wait_health "${names[@]}" || exit 1
      ;;
  esac
}

main "$@"
