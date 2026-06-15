// 🟣 PROVIDER-CLOUD — mutable per-workspace world store + token-derived tenancy.
//
// Writes (create_invoice, initiate_transfer, post_message…) mutate a per-workspace
// world, and reads see the mutation — exactly like the action-mock's mock/state.ts,
// but the world is keyed by the workspace DERIVED FROM THE WIRE (the bearer token),
// because the HTTP interceptor sees only the request, never the dispatch context.
//
// Tenancy: mock credentials embed the workspace as `~ws~<id>~` inside whatever the
// provider's token/secret is (the real adapter puts it on the wire verbatim; the
// provider would never care about the opaque token body). Absent ⇒ a shared
// `__default__` world (keeps single-tenant unit tests simple). This mirrors how a
// real multi-tenant API scopes data by the API key.

const STORE = new Map<string, unknown>();

// Canonical top-level key set per kind, captured the first time a world for that
// kind is built by its factory. Lets getWorld detect — cheaply, on the common
// path without rebuilding — a stored world that's missing a field (an older world
// that predates a factory key, or a partial seedWorld) and backfill it, so a
// simulator can never read `undefined.filter` off an under-shaped world and crash
// the process. The factory is the source of truth for the shape.
const SHAPE = new Map<string, string[]>();

function key(workspaceId: string, kind: string): string {
  return `${workspaceId}::${kind}`;
}

/** Lazily create + return the mutable world for (workspace, kind). A stored world
 *  missing any canonical factory key is self-healed IN PLACE — identity and any
 *  accumulated mutations are preserved, only absent keys are backfilled. */
export function getWorld<W>(workspaceId: string, kind: string, init: () => W): W {
  const k = key(workspaceId, kind);
  const w = STORE.get(k) as W | undefined;
  if (w === undefined) {
    const fresh = init();
    STORE.set(k, fresh);
    if (!SHAPE.has(kind) && fresh && typeof fresh === 'object') SHAPE.set(kind, Object.keys(fresh as object));
    return fresh;
  }
  const shape = SHAPE.get(kind);
  if (shape && w && typeof w === 'object') {
    const cur = w as Record<string, unknown>;
    const missing = shape.some((field) => !(field in cur));
    if (missing) {
      const fresh = init() as Record<string, unknown>;
      for (const field of shape) if (!(field in cur)) cur[field] = fresh[field];
    }
  }
  return w;
}

/** Pre-seed a workspace's world (the mock/seed + mock/bind parity hook). */
export function seedWorld<W>(workspaceId: string, kind: string, world: W): void {
  STORE.set(key(workspaceId, kind), world);
}

/** MOCK-CONNECT-PARITY P5a — merge a patch into a LIVE world without resetting
 *  it (day-2 simulation: "the client replied", "the invoice got paid"). Arrays
 *  APPEND; any other field REPLACES. Returns 'absent' when no world has
 *  materialized yet (nothing to patch — the caller surfaces a 409 instead of
 *  silently creating a partial world a simulator would crash on). */
export function patchWorld(
  workspaceId: string,
  kind: string,
  patch: Record<string, unknown>,
): 'patched' | 'absent' {
  const w = STORE.get(key(workspaceId, kind)) as Record<string, unknown> | undefined;
  if (w === undefined) return 'absent';
  for (const [field, v] of Object.entries(patch)) {
    const cur = w[field];
    w[field] = Array.isArray(v) && Array.isArray(cur) ? [...cur, ...v] : v;
  }
  return 'patched';
}

/** MOCK-QA-CONSOLE — read a materialized world back out for the operator's
 *  validation surface ("did the agent draft the right Gmail emails?"). Returns
 *  undefined when the world hasn't materialized yet (the agent/sim hasn't
 *  touched this kind in this workspace) — distinct from an empty world. The
 *  console treats undefined as "not exercised yet". Read-only: never mutates. */
export function readWorld(workspaceId: string, kind: string): unknown {
  return STORE.get(key(workspaceId, kind));
}

/** The kinds that have a materialized world for `workspaceId` (what the agent
 *  has actually exercised). Powers the console's per-workspace overview without
 *  N calls. */
export function listWorldKinds(workspaceId: string): string[] {
  const prefix = `${workspaceId}::`;
  const kinds: string[] = [];
  for (const k of STORE.keys()) if (k.startsWith(prefix)) kinds.push(k.slice(prefix.length));
  return kinds;
}

/** Reset all worlds (tests + workspace teardown). */
export function clearWorlds(): void {
  STORE.clear();
}

/** Derive the workspace id from any provider auth header/secret. Mock tokens carry
 *  `~ws~<id>~`; anything else falls back to the shared default world. */
export function workspaceFromAuth(authHeader: string | undefined): string {
  const m = /~ws~([^~\s]+)~/.exec(authHeader ?? '');
  return m ? m[1] : '__default__';
}

/** Build a mock token body that encodes the workspace (used by mock provisioning
 *  + tests). e.g. mockToken('sk_test', ws, 'stripe') → "sk_test~ws~<id>~stripe". */
export function mockToken(prefix: string, workspaceId: string, kind: string): string {
  return `${prefix}~ws~${workspaceId}~${kind}`;
}
