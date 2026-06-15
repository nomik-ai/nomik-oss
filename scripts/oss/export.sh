#!/usr/bin/env bash
# Materialize the public OSS (Nomik Community) tree from a CLEAN, pinned checkout.
#
# NEVER touches the live repo: it git-archives a pinned ref (tracked files only) into a
# throwaway dir, applies the allowlist via rsync into the export dir, performs the Seam
# OSS-factory swaps + a belt-and-suspenders secret purge, and drops the OSS .gitignore +
# compose. It does NOT git-init or push — that's the operator's step (Phase 6 runbook).
#
# Usage:
#   EXPORT_DIR=~/nomik-oss scripts/oss/export.sh         # materialize to a dir
#   EXPORT_REF=<sha-or-tag> scripts/oss/export.sh        # pin a specific ref (default HEAD)
set -euo pipefail

SRC="$(git rev-parse --show-toplevel)"
REF="${EXPORT_REF:-$(git -C "$SRC" rev-parse HEAD)}"
EXPORT="${EXPORT_DIR:-/tmp/nomik-oss-export}"
ALLOW="$SRC/scripts/oss/oss-export.allowlist"
[ -f "$ALLOW" ] || { echo "FATAL: allowlist not found at $ALLOW" >&2; exit 1; }

CLEAN="$(mktemp -d "${TMPDIR:-/tmp}/nomik-oss-clean.XXXXXX")"
trap 'rm -rf "$CLEAN"' EXIT

echo "[export] ref=$REF  ->  $EXPORT"

# 1. clean tracked-only checkout (no node_modules/dist/untracked .env)
git -C "$SRC" archive --format=tar "$REF" | tar -x -C "$CLEAN"

# 2. allowlist filter — the export is an exact projection of the + rules
rm -rf "$EXPORT"; mkdir -p "$EXPORT"
rsync -a --delete --prune-empty-dirs --filter="merge $ALLOW" "$CLEAN"/ "$EXPORT"/

# 3. Seam OSS-factory swaps: rename the *.oss.ts variant over the (now-stripped) cloud
#    factory so the composition root's static import resolves to the OSS impl.
for base in \
  services/runtime-api/src/infrastructure/messaging/natsProviderFactory \
  services/runtime-api/src/infrastructure/messaging/gatewayOrchestrationFactory \
  services/accounts-api/src/presentation/routes/adminS2sRoutes \
  services/agents-api/src/presentation/routes/adminS2sRoutes \
  services/workspaces-api/src/presentation/routes/adminS2sRoutes \
  services/runtime-api/src/presentation/routes/adminS2sRoutes \
  services/runtime-api/src/presentation/routes/adminObservabilityRoutes ; do
  if [ -f "$EXPORT/$base.oss.ts" ]; then
    mv -f "$EXPORT/$base.oss.ts" "$EXPORT/$base.ts"
    echo "[export] swapped OSS factory: $base.ts"
  fi
done

# 4. belt-and-suspenders secret purge (anything the allowlist missed)
find "$EXPORT" -type f \( -name '*.pem' -o -name '*.key' -o -name '*.seed' \
  -o -name '*.jwt' -o -name '*.creds' -o -name '*.p12' -o -name '*.pfx' \) -delete
find "$EXPORT" -type f -name '.env' -delete

# 5. OSS-only top-level artifacts
cp "$SRC/scripts/oss/gitignore-for-oss" "$EXPORT/.gitignore"
[ -f "$SRC/docker-compose.oss.yml" ] && cp "$SRC/docker-compose.oss.yml" "$EXPORT/docker-compose.oss.yml"
[ -f "$SRC/LICENSE" ] && cp "$SRC/LICENSE" "$EXPORT/LICENSE"
# Public docs (README, SELF-HOSTING, CONTRIBUTING, SECURITY, SELF-HOSTING-SECURITY, LICENSE-RATIONALE)
if [ -d "$SRC/scripts/oss/docs" ]; then cp "$SRC"/scripts/oss/docs/*.md "$EXPORT"/; fi
# Operator publish runbook — local-only helper (gitignored below), never pushed into the public repo.
[ -f "$SRC/scripts/oss/PUBLISH-TO-GITHUB.md" ] && cp "$SRC/scripts/oss/PUBLISH-TO-GITHUB.md" "$EXPORT/PUBLISH-TO-GITHUB.md"
# Public .github — OSS CI (gitleaks + CodeQL) + governance (CODEOWNERS, dependabot, PR template).
if [ -d "$SRC/scripts/oss/github" ]; then
  mkdir -p "$EXPORT/.github"
  cp -R "$SRC"/scripts/oss/github/. "$EXPORT/.github/"
fi

echo "[export] done — $(find "$EXPORT" -type f | wc -l | tr -d ' ') files at $EXPORT"
echo "[export] NEXT: run scripts/oss/scan-export.sh \"$EXPORT\" before any publish."
