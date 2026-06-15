#!/usr/bin/env bash
# Install a systemd timer that runs the post-deploy disk-reclaim hook on a
# schedule — so disk is reclaimed on a cadence, not only after a deploy.
#
# WHY ──────────────────────────────────────────────────────────────────────────
# The reclaim logic lives in ONE place — the post-deploy hook
# (scripts/deploy/hooks/post-deploy.d/30-prune-build-artifacts.sh) — which only
# fires after a successful deploy. But the CI host (utop) churns disk CONTINUOUSLY
# between deploys: `act` (the local GitHub-Actions runner) plus per-job service
# containers leak anonymous + `act-*` volumes and unused images. On utop this
# reached 2,489 volumes / 64 GB before anyone noticed. A daily timer running the
# SAME hook with PRUNE_ALWAYS=1 closes that gap without duplicating any pruning
# logic — the hook stays the single source of truth for "what is safe to drop".
#
# Usage (from your Mac), once per host:
#   ssh uto@utop "bash -s" < scripts/ci/install-prune-timer.sh    # staging / CI host
#   ssh oracle   "bash -s" < scripts/ci/install-prune-timer.sh    # production host
#
# Idempotent: re-running rewrites the units and re-enables the timer.
#
# Optional env:
#   REPO_DIR       repo clone path                 (default: $HOME/agent-v2)
#   PRUNE_ON_CAL   systemd OnCalendar expression    (default: daily)
#   PRUNE_IMAGE_AGE / PRUNE_BUILDCACHE_GB / PRUNE_DISK_FLOOR_GB / PRUNE_REGISTRY
#                  forwarded verbatim to the hook   (see the hook for defaults)

set -euo pipefail

REPO_DIR="${REPO_DIR:-$HOME/agent-v2}"
HOOK="$REPO_DIR/scripts/deploy/hooks/post-deploy.d/30-prune-build-artifacts.sh"
PRUNE_ON_CAL="${PRUNE_ON_CAL:-daily}"
UNIT="agentworkspace-prune"

[ -f "$HOOK" ] || { echo "ERROR: reclaim hook not found at $HOOK — set REPO_DIR=<repo clone>" >&2; exit 2; }
command -v docker      >/dev/null || { echo "ERROR: docker not found"  >&2; exit 2; }
command -v systemctl   >/dev/null || { echo "ERROR: systemd not found" >&2; exit 2; }

# Unit files live under /etc → need root; re-exec each privileged step via sudo.
SUDO=""; [ "$(id -u)" -eq 0 ] || SUDO="sudo"

# Forward any PRUNE_* overrides set in this shell into the service environment so
# the timer honours the same knobs as a hand-run hook.
_prune_env="Environment=PRUNE_ALWAYS=1
Environment=REPO_DIR=$REPO_DIR"
for k in PRUNE_IMAGE_AGE PRUNE_BUILDCACHE_GB PRUNE_DISK_FLOOR_GB PRUNE_REGISTRY PRUNE_REGISTRY_KEEP; do
  v="${!k:-}"; [ -n "$v" ] && _prune_env+="
Environment=$k=$v"
done

echo "==> installing ${UNIT}.timer  (hook=$HOOK · schedule=$PRUNE_ON_CAL)"

$SUDO tee /etc/systemd/system/${UNIT}.service >/dev/null <<EOF
[Unit]
Description=AgentWorkspace disk reclaim (build cache + images + anonymous/act volumes)
Documentation=file://$HOOK
Wants=docker.service
After=docker.service

[Service]
Type=oneshot
$_prune_env
ExecStart=/usr/bin/env bash $HOOK
# Be a good citizen on a shared CI host — never compete with a live build/deploy.
Nice=10
IOSchedulingClass=idle
EOF

$SUDO tee /etc/systemd/system/${UNIT}.timer >/dev/null <<EOF
[Unit]
Description=Schedule AgentWorkspace disk reclaim

[Timer]
OnCalendar=$PRUNE_ON_CAL
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
EOF

$SUDO systemctl daemon-reload
$SUDO systemctl enable --now "${UNIT}.timer"

echo "==> installed. schedule:"
$SUDO systemctl list-timers "${UNIT}.timer" --no-pager 2>/dev/null | head -3 || true
echo "==> run now:  $SUDO systemctl start ${UNIT}.service && journalctl -u ${UNIT}.service -n 40 --no-pager"
