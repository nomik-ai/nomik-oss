// 🟢 DOMAIN — shared actor normalization + resolution (the ●/▢ accountability marker, frame f10).
//
// Across the workspace surfaces, "who acted" is stored in MANY shapes (the records-U3 trap, generalized):
// a board task's `created_by`/`owners` are AGENT ids; an approval's requester/approver are PRINCIPAL
// ids; a workflow run's `trigger_source` is a PREFIXED, drifted string; a knowledge item carries either
// an agent_id or a principal id. Resolving any of them raw against the client directory mislabels — the
// directory keys agents by agent_id, while half of these shapes carry a principal id. So the shape is
// absorbed HERE (pure, exhaustively tested), resolved ONCE server-side against identity.principals (see
// infrastructure/repositories/principalActorResolver), and the FE renders the marker from `kind` alone.
//
//   source                                          normalizes to
//   ─────────────────────────────────────────────── ─────────────────────────
//   board_task.created_by / owners (= agentId)       {via:'agent'}
//   action_approval requester/approver               {via:'principal'}
//   knowledge_item agent_id ?? created_by_principal   {via:'agent' | 'principal'}
//   goal.created_by_principal_id                      {via:'principal'}
//   workflow_run.trigger_source (PREFIXED)            parsed below
//
// trigger_source has DRIFTED from its migration-120 comment: the live writer (WorkflowsController)
// emits `${principal.type}:${principal.id}` — a PRINCIPAL id behind BOTH `human:` and `agent:` — while
// the comment / older rows use `agent:<agentId>` and `manual:<userId>`. So `human:`/`agent:`/`replay:`
// → a principal id (resolve by id, fall back to agent_id for legacy rows), `manual:` → a user id, and
// `schedule:`/`webhook:`/`hook:`/`sub_workflow:` → a non-human ORIGIN (no principal).

/** What column a normalized actor value resolves BY. `system` carries no principal. */
export type ActorVia = 'principal' | 'agent' | 'user' | 'system';

/** A normalized, resolve-by-key reference to an actor. */
export interface ActorRef {
  readonly via: ActorVia;
  /** The uuid to resolve by (principal/agent/user), or null for system. */
  readonly id: string | null;
  /** Display origin for system actors ('Schedule', 'Webhook', 'Workflow'). */
  readonly origin?: string;
}

/** A resolved actor for the wire — `kind` drives the ●/▢/system marker; the FE never resolves ids. */
export interface FeedActor {
  readonly kind: 'human' | 'agent' | 'system';
  readonly label: string;
  /** The resolved principal id (a deep-link handle); absent for system / unresolved. */
  readonly principalId?: string;
}

/** One identity.principals row as the resolver reads it (the only columns the marker needs). */
export interface PrincipalRow {
  readonly id: string;
  readonly agentId: string | null;
  readonly userId: string | null;
  readonly type: 'human' | 'agent';
  readonly displayName: string | null;
}

/** The resolved batch, keyed three ways so a ref resolves by whichever column carries its id. */
export interface PrincipalMaps {
  readonly byId: ReadonlyMap<string, PrincipalRow>;
  readonly byAgent: ReadonlyMap<string, PrincipalRow>;
  readonly byUser: ReadonlyMap<string, PrincipalRow>;
}

/** How a SQL leg tags the raw actor value — `trigger` means parse the prefixed trigger_source. */
export type LegVia = 'agent' | 'principal' | 'trigger';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SYSTEM: ActorRef = { via: 'system', id: null, origin: 'System' };
const sys = (origin: string): ActorRef => ({ via: 'system', id: null, origin });

/** Absorb one source's raw actor value into a resolve-by-key ref. Pure + total — any missing or
 *  non-uuid value degrades to a system ref, never throws (the marker must always render). */
export function normalizeActorRef(legVia: LegVia, raw: string | null): ActorRef {
  if (!raw) return SYSTEM;
  if (legVia === 'trigger') return normalizeTrigger(raw);
  return UUID_RE.test(raw) ? { via: legVia, id: raw } : SYSTEM;
}

function normalizeTrigger(raw: string): ActorRef {
  const colon = raw.indexOf(':');
  const prefix = colon === -1 ? raw : raw.slice(0, colon);
  const rest = colon === -1 ? '' : raw.slice(colon + 1);
  switch (prefix) {
    case 'human':
    case 'agent': // live writer: a principal id; legacy: an agent id — toFeedActor tries both columns
    case 'replay':
      return UUID_RE.test(rest) ? { via: 'principal', id: rest } : SYSTEM;
    case 'manual': // legacy design — manual:<userId>
      return UUID_RE.test(rest) ? { via: 'user', id: rest } : SYSTEM;
    case 'schedule':
      return sys('Schedule');
    case 'webhook':
    case 'hook':
      return sys('Webhook');
    case 'sub_workflow':
      return sys('Workflow');
    default:
      // Unknown/bare value — a bare uuid is best-effort a principal; anything else is system.
      return UUID_RE.test(prefix) ? { via: 'principal', id: prefix } : SYSTEM;
  }
}

/** The distinct uuids a batch of refs must look up, split by the column that resolves them. The id
 *  set covers BOTH principal and agent refs — the resolver query matches it against id OR agent_id,
 *  so the trigger_source drift (agent:<principalId> vs agent:<agentId>) resolves either way. */
export function actorLookupKeys(refs: readonly ActorRef[]): { idKeys: string[]; userKeys: string[] } {
  const idKeys = new Set<string>();
  const userKeys = new Set<string>();
  for (const r of refs) {
    if (r.id == null) continue;
    if (r.via === 'user') userKeys.add(r.id);
    else if (r.via === 'principal' || r.via === 'agent') idKeys.add(r.id);
  }
  return { idKeys: [...idKeys], userKeys: [...userKeys] };
}

/** Resolve a normalized ref against the principal maps → a wire FeedActor. The principal/agent legs
 *  cross-check BOTH key columns so the trigger_source drift resolves either way. An unresolvable
 *  non-system ref degrades to a NEUTRAL system marker — it never guesses 'human' (a false ▢ would
 *  misattribute an agent's action, the exact bug this closes). */
export function toFeedActor(ref: ActorRef, maps: PrincipalMaps): FeedActor {
  if (ref.via === 'system' || ref.id == null) return { kind: 'system', label: ref.origin ?? 'System' };
  const row =
    ref.via === 'user' ? maps.byUser.get(ref.id)
    : ref.via === 'agent' ? maps.byAgent.get(ref.id) ?? maps.byId.get(ref.id)
    : maps.byId.get(ref.id) ?? maps.byAgent.get(ref.id);
  if (!row) return { kind: 'system', label: 'Someone' };
  return {
    kind: row.type,
    label: row.displayName?.trim() || (row.type === 'agent' ? 'Agent' : 'Member'),
    principalId: row.id,
  };
}
