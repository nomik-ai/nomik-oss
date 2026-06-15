// Capability / parity registry — single source of truth for the action primitives
// in `PRODUCT-ACTION-PRIMITIVES.md`. Imported by *-api + mcp-agent-server + WS7's
// Oracle tools + the UI's permission projection.
//
// Why a SEPARATE module (not buried in authz/): WS7 needs it for capability-set
// projection, WS6 registers `knowledge:*` here, the UI reads it to project
// permissions, and `can(...)` reads it to gate calls. One catalog, many consumers.
//
// Shape: TS const + zod (per WS-DECISIONS-LOG R8.Q2/R9.Q4) so producers get
// compile-time safety and consumers (NATS, HTTP, untrusted boundaries) can parse
// runtime payloads against the same schema.

import { z } from 'zod';
import type { Role } from '../authz';

// Role hierarchy mirror — repeated here (not imported as a value) so capabilities/
// stays cycle-free. authz/ imports FROM capabilities/, not the other way around.
const ROLES = ['member', 'admin', 'owner'] as const;

/** Actor types that can carry out a primitive. `human` = a webapp/UI mutation;
 *  `oracle` = the dedicated chief-of-staff persona (kind='oracle', the Nomik
 *  character — D3); `specialist` = a generic workspace agent (kind='specialist').
 *  ORACLE-UNIFICATION P2 (2026-06-03): renamed from ['human','warden','agent'].
 *  WS7 projects the catalog by actor to bound each surface's capability set. */
const ACTORS = ['human', 'oracle', 'specialist'] as const;
export type Actor = (typeof ACTORS)[number];

/** Gate classes per `PRODUCT-ACTION-PRIMITIVES.md`. Resolved against the
 *  approval engine (WS11) on every consequential call.
 *    - `free`         — no gate; runs immediately.
 *    - `approval`     — needs human approval (Org-change / Access / Spend / Delete classes).
 *    - `human-only`   — D4/D16 floor; never delegable. Overrides everything else. */
const GATE_CLASSES = ['free', 'approval', 'human-only'] as const;
export type GateClass = (typeof GATE_CLASSES)[number];

/** Where a primitive projects. `ui` = webapp action; `oracle` = Oracle (Nomik)
 *  MCP tool; `specialist` = generic specialist agent MCP tool (filtered by
 *  per-agent toolset). ORACLE-UNIFICATION P2: renamed from ['ui','warden','agent']. */
const SURFACES = ['ui', 'oracle', 'specialist'] as const;
export type Surface = (typeof SURFACES)[number];

// Per-primitive policy slots. Most primitives are free for any member and require
// the capability in an agent's toolset; this map records only the EXCEPTIONS.
export const PrimitiveMetaSchema = z
  .object({
    // Never delegable to an agent/Nomik by nature (D4/D16 human-only floor).
    humanOnly: z.boolean().optional(),
    // Minimum human role required to perform it.
    minRole: z.enum(ROLES).optional(),
    // Gate class (WS11) — defaults to `free` when omitted.
    gateClass: z.enum(GATE_CLASSES).optional(),
    // Which actor types can invoke. Omitted = all (subject to other flags).
    actors: z.array(z.enum(ACTORS)).optional(),
    // Which surfaces project this primitive. Omitted = all surfaces.
    surface: z.array(z.enum(SURFACES)).optional(),
    // Free-text area marker for grouping in UI / docs (`workspace`, `fleet`, …).
    area: z.string().optional()
  })
  .strict();

export type PrimitiveMeta = z.infer<typeof PrimitiveMetaSchema>;

// The catalog. Each key is a primitive id (`<domain>.<verb>`). Keep this aligned
// with PRODUCT-ACTION-PRIMITIVES.md — the doc is the design source, this is the
// machine-readable contract that gates code.
export const PRIMITIVES = {
  // Workspace lifecycle (D7)
  'workspace.update': { minRole: 'admin' },
  'workspace.delete': { humanOnly: true, minRole: 'owner' },

  // Billing identity (D16 human-only floor)
  'billing.manage': { humanOnly: true, minRole: 'owner' },

  // Gate engine (D4 — approving gated actions is the human-only floor)
  'approval.resolve': { humanOnly: true },

  // Credentials/vault (D16 human-only floor on grant)
  'credential.grant': { humanOnly: true, minRole: 'admin' },
  'credential.revoke': { minRole: 'admin' },

  // Membership (D7 multi-owner)
  'member.invite': { minRole: 'admin' },
  'member.change_role': { minRole: 'admin' },
  'member.remove': { minRole: 'admin' },

  // Teams
  'team.delete': { minRole: 'admin' },

  // Knowledge (WS6) — workspace-scoped memory/learnings/skills/standards.
  // `search` is reading; any member can search the workspace's knowledge.
  // `write` covers memory_add / memory_record / knowledge_skill_create / retro /
  // kb_retire — any member contributes (every write is glass-box auditable).
  // `promote` is the safety control: turning a learning into a fleet-binding
  // standard. Owner-only stub until WS11's gate engine lands; the swap site
  // is the one `// TODO(WS11)` in modules/knowledge/.
  'knowledge.search': {
    area: 'knowledge', gateClass: 'free',
    actors: ['human', 'oracle', 'specialist'], surface: ['ui', 'oracle', 'specialist']
  },
  'knowledge.write': {
    area: 'knowledge', gateClass: 'free',
    actors: ['human', 'oracle', 'specialist'], surface: ['ui', 'oracle', 'specialist']
  },
  'knowledge.promote': {
    area: 'knowledge', minRole: 'owner', gateClass: 'approval',
    actors: ['human', 'oracle'], surface: ['ui', 'oracle']
  },

  // ── WS7 — Agent lifecycle (Org-change class, gated) ─────────────────────
  // Self-grow guardrails consume these — every hire/retire is an approval.
  'agent.create': {
    area: 'fleet', minRole: 'admin', gateClass: 'approval',
    actors: ['human', 'oracle'], surface: ['ui', 'oracle']
  },
  'agent.configure': {
    area: 'fleet', minRole: 'admin', gateClass: 'approval',
    actors: ['human', 'oracle'], surface: ['ui', 'oracle']
  },
  'agent.retire': {
    area: 'fleet', minRole: 'admin', gateClass: 'approval',
    actors: ['human', 'oracle'], surface: ['ui', 'oracle']
  },
  // Start/stop/wake are lifecycle, not Org-change — free for any member of the
  // workspace once the agent exists.
  'agent.start': {
    area: 'fleet', minRole: 'member', gateClass: 'free',
    actors: ['human', 'oracle', 'specialist'], surface: ['ui', 'oracle', 'specialist']
  },
  'agent.stop': {
    area: 'fleet', minRole: 'member', gateClass: 'free',
    actors: ['human', 'oracle', 'specialist'], surface: ['ui', 'oracle', 'specialist']
  },
  'agent.wake': {
    area: 'fleet', minRole: 'member', gateClass: 'free',
    actors: ['human', 'oracle', 'specialist'], surface: ['ui', 'oracle', 'specialist']
  },

  // ── WS7 — Squads as data (workspace-scoped roster grouping) ─────────────
  'squad.create': {
    area: 'fleet', minRole: 'admin', gateClass: 'free',
    actors: ['human', 'oracle'], surface: ['ui', 'oracle']
  },
  'squad.update': {
    area: 'fleet', minRole: 'admin', gateClass: 'free',
    actors: ['human', 'oracle'], surface: ['ui', 'oracle']
  },
  'squad.delete': {
    area: 'fleet', minRole: 'admin', gateClass: 'approval',
    actors: ['human', 'oracle'], surface: ['ui', 'oracle']
  },

  // ── WS7 — Member-context (D44/D46/D47) ──────────────────────────────────
  // Reading another member's context is owner-only + audited (governance floor
  // of PRODUCT-MEMBER-CONTEXT.md §5). The Nomik writes the model-of-you via
  // member_context.update_model — every inference is a row in the versioned
  // table (glass-box transparency). `nudge` refuses if the member's dial/opt-in
  // doesn't permit push (D44).
  'member_context.get_own': {
    area: 'member_context', minRole: 'member', gateClass: 'free',
    actors: ['human', 'oracle'], surface: ['ui', 'oracle']
  },
  'member_context.get_other': {
    area: 'member_context', minRole: 'owner', gateClass: 'free',
    actors: ['human', 'oracle'], surface: ['ui', 'oracle']
  },
  'member_context.update_prefs': {
    area: 'member_context', minRole: 'member', gateClass: 'free',
    actors: ['human', 'oracle'], surface: ['ui', 'oracle']
  },
  'member_context.update_model': {
    area: 'member_context', minRole: 'member', gateClass: 'free',
    actors: ['oracle'], surface: ['oracle']
  },
  'member_context.assemble_starter': {
    area: 'member_context', minRole: 'member', gateClass: 'free',
    actors: ['oracle'], surface: ['oracle']
  },
  'member_context.nudge': {
    area: 'member_context', minRole: 'member', gateClass: 'free',
    actors: ['oracle'], surface: ['oracle']
  },

  // ── WS-WORKFLOWS — Workflow primitive (6th integration primitive) ───────
  // The orchestration layer above Board (live coordination) and Connectors
  // (integration plane). Authoring is symmetric (D-WF-1): humans via the
  // workspace-web DAG editor, agents via `workflow_propose` MCP tool +
  // human approval. Runs are durable; the standard-runtime is in-process,
  // the long_running arm dispatches to Temporal (deferred — D-WF-2).
  //
  // Default role bundles:
  //   member (human) → read + run
  //   admin  (human) → + write
  //   agent  (any)   → read + propose + run  (write is lead-agent only — applied at MCP layer)
  'workflows.read': {
    area: 'workflows', gateClass: 'free',
    actors: ['human', 'oracle', 'specialist'], surface: ['ui', 'oracle', 'specialist']
  },
  'workflows.write': {
    area: 'workflows', minRole: 'admin', gateClass: 'free',
    actors: ['human', 'oracle'], surface: ['ui', 'oracle']
  },
  'workflows.propose': {
    area: 'workflows', gateClass: 'approval',
    actors: ['oracle', 'specialist'], surface: ['oracle', 'specialist']
  },
  'workflows.run': {
    area: 'workflows', gateClass: 'free',
    actors: ['human', 'oracle', 'specialist'], surface: ['ui', 'oracle', 'specialist']
  }
} as const satisfies Record<string, PrimitiveMeta>;

export type PrimitiveId = keyof typeof PRIMITIVES;

// Strict zod schema for the whole catalog — used by the events/capabilities test
// to prove every entry passes PrimitiveMetaSchema. Producers add new entries by
// editing PRIMITIVES; the `satisfies` clause above + this assertion catch drift.
export const PrimitivesCatalogSchema = z.record(z.string(), PrimitiveMetaSchema);

export function getPrimitiveMeta(id: string): PrimitiveMeta {
  return (PRIMITIVES as Record<string, PrimitiveMeta>)[id] ?? {};
}

/** Project the catalog onto a surface — what a webapp page should render as
 *  permission-gated actions, what the Oracle's MCP server should advertise as
 *  tools, what an agent-MCP should expose to a scoped agent. Omitting `surface`
 *  on a primitive means "all surfaces" (the conservative default — keeps
 *  legacy rows safe). WS7 §2.2 — this is the single-projection mechanism. */
export function listPrimitivesForSurface(surface: Surface): PrimitiveId[] {
  return (Object.keys(PRIMITIVES) as PrimitiveId[]).filter((id) => {
    const meta = getPrimitiveMeta(id);
    if (!meta.surface) return true;
    return meta.surface.includes(surface);
  });
}

/** Project the catalog onto an actor — what a specific actor type can do
 *  (subject to RBAC + gate-class enforcement at call time). Omitting `actors`
 *  means "any actor type" (the conservative default). */
export function listPrimitivesForActor(actor: Actor): PrimitiveId[] {
  return (Object.keys(PRIMITIVES) as PrimitiveId[]).filter((id) => {
    const meta = getPrimitiveMeta(id);
    if (!meta.actors) return true;
    return meta.actors.includes(actor);
  });
}

/** IDENTITY-UNIFICATION.md §4 Phase D — derive the capability set for an
 *  agent's JWT. Stricter than `listPrimitivesForActor`: filters OUT primitives
 *  flagged `humanOnly: true` (humans-only floor, D4/D16). Use when minting an
 *  agent token's `capabilities[]` claim so `can(principal, primitive, ctx)`
 *  returns true only for primitives the agent type is permitted AND not
 *  human-restricted.
 *
 *  Pass `'oracle'` for the chief-of-staff persona (broader set — workflow
 *  authoring, member-context curation, etc.). Pass `'specialist'` for a generic
 *  workspace agent. */
export function listCapabilitiesForActor(actor: 'specialist' | 'oracle'): PrimitiveId[] {
  return (Object.keys(PRIMITIVES) as PrimitiveId[]).filter((id) => {
    const meta = getPrimitiveMeta(id);
    if (meta.humanOnly) return false;
    if (!meta.actors) return false; // safe default — explicit actor opt-in required
    return meta.actors.includes(actor);
  });
}

// Re-export the role type for consumers that only want capabilities/ and not
// authz/ (e.g. UI permission projection).
export type { Role };

// F5 — ContextGrant: the context-scoped, attenuable, revocable Mandate (CONTEXT-MODEL §5).
export { attenuateGrant, isGrantEffective, grantWithin } from './contextGrant';
export type { ContextGrant, GrantDepth, GrantSensitivity, ActionCoupling, GrantScopeKind, AttenuateRequest } from './contextGrant';
