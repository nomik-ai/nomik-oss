#!/usr/bin/env bash
# Opt-in installer for the repo's git hooks.
#
# Run once after clone:
#   ./scripts/dev/install-git-hooks.sh
#
# Installs:
#   pre-push  — runs the same fast typecheck the build CI job runs.
#               Catches the "I forgot to typecheck before pushing" class
#               before the push reaches CI (saves a ~10min CI cycle on
#               trivial misses like a missing dep declaration).
#
# Bypass for one push:
#   git push --no-verify
#
# Spec: AUDIT-2026-05-30 follow-up notes.

set -euo pipefail

ROOT=$(git rev-parse --show-toplevel)
HOOKS="$ROOT/.git/hooks"

if [ ! -d "$HOOKS" ]; then
  echo "[install-git-hooks] no .git/hooks dir at $HOOKS — not a git checkout?" >&2
  exit 1
fi

cat > "$HOOKS/pre-push" <<'HOOK'
#!/usr/bin/env bash
# AgentWorkspace pre-push hook.
# Runs the same workspace-wide typecheck the build CI job runs. Bypass
# with --no-verify when you know what you're doing.

set -euo pipefail

ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"

# Skip on rebase-induced ref deletes (no commits to verify) — git pushes
# a single line "(delete)" to stdin in this case.
if ! read -r local_ref local_sha remote_ref remote_sha; then
  exit 0
fi
if [ "$local_sha" = "0000000000000000000000000000000000000000" ]; then
  exit 0
fi

echo "[pre-push] pnpm -r --if-present run type-check (set GIT_PUSH_SKIP_TYPECHECK=1 to skip)"
if [ "${GIT_PUSH_SKIP_TYPECHECK:-0}" = "1" ]; then
  echo "[pre-push] skipped via GIT_PUSH_SKIP_TYPECHECK=1"
  exit 0
fi

NODE_OPTIONS="--max-old-space-size=4096" pnpm -r --if-present run type-check
HOOK

chmod +x "$HOOKS/pre-push"
echo "[install-git-hooks] installed $HOOKS/pre-push"
echo "[install-git-hooks] bypass with: git push --no-verify  OR  GIT_PUSH_SKIP_TYPECHECK=1 git push"
