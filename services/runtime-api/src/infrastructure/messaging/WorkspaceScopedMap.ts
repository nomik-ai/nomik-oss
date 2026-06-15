// 🟡 INFRASTRUCTURE LAYER — Workspace-scoped Map<id, T>.
//
// Two-level Map<wsId, Map<id, T>> hiding the partition behind a contract that
// REQUIRES wsId on every access. Replaces process-global `Map<string, T>`
// instances in the messaging layer that previously leaked cross-workspace
// state via key collision (`'global'`) or unfiltered enumeration of agent
// ids across all workspaces.
//
// See docs/incidents/INCIDENT-2026-05-29-CROSS-WORKSPACE-AGENT-LEAK.md §11
// (hardening). The point of the abstraction is exactly that the type system
// makes the cross-tenant read impossible to express: you can't `.keys()` the
// whole thing without a wsId.

export class WorkspaceScopedMap<T> {
  private readonly outer = new Map<string, Map<string, T>>();

  get(wsId: string, id: string): T | undefined {
    return this.outer.get(wsId)?.get(id);
  }

  set(wsId: string, id: string, value: T): void {
    let inner = this.outer.get(wsId);
    if (!inner) {
      inner = new Map<string, T>();
      this.outer.set(wsId, inner);
    }
    inner.set(id, value);
  }

  delete(wsId: string, id: string): boolean {
    const inner = this.outer.get(wsId);
    if (!inner) return false;
    const had = inner.delete(id);
    if (had && inner.size === 0) this.outer.delete(wsId);
    return had;
  }

  has(wsId: string, id: string): boolean {
    return this.outer.get(wsId)?.has(id) ?? false;
  }

  /** Ids in this workspace only. Returns an empty Set for unknown workspaces. */
  ids(wsId: string): Set<string> {
    const inner = this.outer.get(wsId);
    return inner ? new Set(inner.keys()) : new Set();
  }

  /** Workspace-scoped iteration of (id, value) pairs. Empty for unknown workspaces. */
  entries(wsId: string): IterableIterator<[string, T]> {
    const inner = this.outer.get(wsId);
    return (inner ?? new Map<string, T>()).entries();
  }

  /** Number of entries in the workspace (0 if unknown). */
  size(wsId: string): number {
    return this.outer.get(wsId)?.size ?? 0;
  }
}
