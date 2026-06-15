#!/usr/bin/env bash
# Local GitHub-Actions runner wrapper. Uses `act` to execute
# .github/workflows/ci.yml inside Docker — same runner image, same env,
# same job graph as remote CI. Lower-friction than memorizing act flags.
#
# Defaults live in /Users/uto/agent-v2/.actrc (image, arch, docker-mount).
#
# Usage:
#   ./scripts/local-ci.sh                  # list every available job
#   ./scripts/local-ci.sh <job>            # run one job (e.g. build, widgets,
#                                            db-isolation, connectors, billing)
#   ./scripts/local-ci.sh all              # run every job sequentially
#                                            (stops at first failure)
#   ./scripts/local-ci.sh all --keep-going # run every job even if one fails
#   ./scripts/local-ci.sh <job> -- <flags> # pass extra flags to act
#
# Examples:
#   ./scripts/local-ci.sh build
#   ./scripts/local-ci.sh db-isolation -- --reuse  # keep containers between runs
#   ./scripts/local-ci.sh all --keep-going

set -euo pipefail

if ! command -v act >/dev/null 2>&1; then
  echo "act not installed. Install: brew install act" >&2
  exit 2
fi

cd "$(dirname "$0")/../.."

ALL_JOBS=(
  build
  frontend-lint
  widgets
  mcp-agent-server-tools
  agent-runtime-layer-a
  billing
  connectors
  db-isolation
  runtime-vault-container-e2e
)

case "${1:-}" in
  "" | -l | --list | list)
    echo "Available CI jobs (run with: ./scripts/local-ci.sh <job>):"
    printf '  %s\n' "${ALL_JOBS[@]}"
    echo
    echo "Special: ./scripts/local-ci.sh all [--keep-going]"
    exit 0
    ;;

  all)
    shift || true
    keep_going=false
    [[ "${1:-}" == "--keep-going" ]] && keep_going=true && shift
    passed=()
    failed=()
    for job in "${ALL_JOBS[@]}"; do
      printf '\n══════════════════════════════════════════════════════════════════\n'
      printf '▶ %s\n' "$job"
      printf '══════════════════════════════════════════════════════════════════\n'
      if act -j "$job" "$@"; then
        passed+=("$job")
      else
        failed+=("$job")
        if ! $keep_going; then
          echo
          echo "FAIL on $job — stopping (re-run with --keep-going to continue)."
          break
        fi
      fi
    done
    echo
    echo "─── Summary ───"
    echo "  PASS (${#passed[@]}): ${passed[*]:-none}"
    echo "  FAIL (${#failed[@]}): ${failed[*]:-none}"
    [[ ${#failed[@]} -eq 0 ]] && exit 0 || exit 1
    ;;

  *)
    job="$1"
    shift
    # Strip optional "--" separator before extra flags.
    [[ "${1:-}" == "--" ]] && shift
    # Validate job name.
    if ! printf '%s\n' "${ALL_JOBS[@]}" | grep -qx "$job"; then
      echo "Unknown job: $job" >&2
      echo "Run ./scripts/local-ci.sh to list available jobs." >&2
      exit 2
    fi
    exec act -j "$job" "$@"
    ;;
esac
