#!/usr/bin/env bash
# Migrate the legacy fleet-global ${SHARED_WORKSPACE_PATH}/shared/{knowledge,tools,datasets,models}/
# layout to the per-workspace layout (D-SFI-1+D-SFI-2 in docs/specs/SHARED-FOLDER-TENANT-ISOLATION.md).
#
# The old layout mounted the same shared/ dir into every sandbox from every workspace (cross-tenant
# read+write bleed). The new layout has:
#   - {base}/fleet/{knowledge,tools,datasets,models}/  ← operator canon (host-only; never mounted)
#   - {base}/{workspaceId}/{knowledge,tools,...}/      ← per-workspace, seeded from fleet by
#                                                       WorkspaceCanonProvisioner on first sandbox boot
#
# This script performs the one-shot migration of the legacy fleet-shared dirs to the new fleet/
# location. Per-workspace seeding happens automatically on next sandbox boot (lazy provisioner).
#
# Idempotent: re-running is safe (mv skips already-moved sources; existing fleet/ dirs are left alone).
# Pre-launch: dev + staging only (D-SFI-6 "wipe and reseed"). Not for production with real tenants
# (those would need data preservation per ws, out of scope for v1).
set -euo pipefail

BASE="${SHARED_WORKSPACE_PATH:-$HOME/agent-workspace-shared}"
LEGACY="$BASE/shared"
FLEET="$BASE/fleet"

if [[ ! -d "$LEGACY" ]]; then
  echo "✅ No legacy ${LEGACY}/ — nothing to migrate."
  exit 0
fi

mkdir -p "$FLEET"

for sub in knowledge tools datasets models; do
  src="$LEGACY/$sub"
  dst="$FLEET/$sub"
  if [[ ! -d "$src" ]]; then
    echo "⏭️  $src missing — skipping."
    continue
  fi
  if [[ -d "$dst" ]]; then
    echo "⏭️  $dst already populated — leaving fleet copy in place, removing legacy $src."
    rm -rf "$src"
    continue
  fi
  echo "📦 Moving $src → $dst"
  mv "$src" "$dst"
done

# Drop the legacy /shared/projects entirely (was the cross-tenant rw bleed). Pre-launch wipe per
# D-SFI-6: no real customer data, no migration needed; new sandboxes get per-workspace projects/.
if [[ -d "$LEGACY/projects" ]]; then
  echo "🗑️  Removing legacy fleet-shared projects/ (D-SFI-3 kills cross-workspace handoff)."
  rm -rf "$LEGACY/projects"
fi

# Remove the legacy shared/ root if it's empty. If anything's left (operator backups landed there
# by mistake, etc.) keep it and warn — don't silently delete operator data.
if [[ -d "$LEGACY" ]]; then
  remaining="$(find "$LEGACY" -mindepth 1 -maxdepth 1 2>/dev/null | wc -l | tr -d '[:space:]' || echo 0)"
  if [[ "$remaining" == "0" ]]; then
    rmdir "$LEGACY"
    echo "🧹 Removed empty $LEGACY/."
  else
    echo "⚠️  $LEGACY/ still has $remaining entries — leaving in place for operator review:"
    ls -la "$LEGACY"/ 2>/dev/null || true
  fi
fi

echo "✅ Migration complete. Per-workspace canon seeds on first sandbox boot (WorkspaceCanonProvisioner)."
echo "ℹ️  To populate {base}/fleet/knowledge/ from the repo standards/ tree, run:"
echo "    node scripts/sync-standards-to-skills.mjs"
