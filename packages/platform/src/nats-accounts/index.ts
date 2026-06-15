// WS-ISO PR4 P3 — NATS operator/account/user JWT tree.
//
// Tenant isolation at the NATS broker layer. Three-level identity hierarchy:
//
//   Operator (root, one per deployment)
//      ↓ signs
//   Account (one per workspace — the tenant boundary)
//      ↓ signs
//   User    (one per principal/session — the client identity)
//
// Each account owns its OWN subject namespace at the broker level: subjects
// inside account A are reachable only to clients with account-A creds, so the
// `t.<wsId>.` prefix from PR4 P2 becomes redundant *inside* the account (kept
// today for graceful rollout; removable in a follow-up). JetStream streams +
// KV buckets are likewise account-scoped — wsB cannot subscribe to wsA's
// AGENT_MESSAGES because the stream doesn't exist in wsB's account.
//
// This module is the **pure crypto** layer: deterministic key + JWT generation,
// no IO. The lifecycle (when to mint, where to store) lives in workspaces-api
// (account-per-workspace) and runtime-api (user-per-session).
//
// Built on `@nats-io/jwt`. The `.creds` format is the canonical NATS client
// credential file: JWT block followed by NKey-SEED block — what
// `connect({ authenticator: credsAuthenticator(creds) })` expects.

import {
  Algorithms,
  createOperator,
  createAccount,
  createUser,
  encodeOperator,
  encodeAccount,
  encodeUser,
  encodeGeneric,
  fromSeed,
  fmtCreds,
  parseCreds,
} from '@nats-io/jwt';
import type { KeyPair } from '@nats-io/jwt';
import type { Account, Operator, Permissions } from '@nats-io/jwt';

/** A generated NATS identity. `seed` is the secret (NKey seed — keep secret).
 *  `publicKey` identifies this entity in JWTs + audit logs. `jwt` is the signed
 *  claim. */
export interface NatsIdentity {
  /** Human-readable name (e.g. workspace id, operator name). */
  name: string;
  /** NKey public key — safe to log, used as the account/user ID. */
  publicKey: string;
  /** NKey seed (secret). Encrypt at rest. */
  seed: string;
  /** Signed JWT — distributable, the bearer asserts identity. */
  jwt: string;
}

/** A user identity plus its `.creds` file body — what NATS clients pass to
 *  `credsAuthenticator()`. */
export interface NatsUserCreds extends NatsIdentity {
  /** Canonical NATS .creds file (JWT + NKey-SEED blocks). */
  creds: string;
}

/** Tier-driven NATS account limits — accepted by generateAccount(). Each
 *  field overrides the default -1 (unlimited). Resolve from a billing plan
 *  via `getTierLimits(plan)` in ./limits.ts. */
export interface NatsAccountLimitsInput {
  data?: number;
  payload?: number;
  subs?: number;
  conn?: number;
  leaf?: number;
}

function decodeText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function encodeText(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function exportKeyPair(kp: KeyPair): { publicKey: string; seed: string } {
  return {
    publicKey: kp.getPublicKey(),
    seed: decodeText(kp.getSeed()),
  };
}

/** Generate the deployment-root operator. One per deployment. The seed signs
 *  every account; keep it secret. The JWT distributes the operator's public
 *  identity to the NATS server (resolver config).
 *
 *  Pass `opts.systemAccountPublicKey` to embed the operator's `system_account`
 *  claim. NATS operator-mode REQUIRES a designated system account at boot —
 *  without it the broker probes the resolver endlessly looking for one and
 *  exits 1 (see WS-ISO-NATS-ACCOUNTS.md §"Updated Phase 2a config"). The
 *  bootstrap script generates the SYS account first, then passes its pubkey
 *  here so the operator JWT carries the right claim. */
export async function generateOperator(
  name: string,
  opts: { systemAccountPublicKey?: string } = {}
): Promise<NatsIdentity> {
  if (!name) throw new Error('generateOperator() requires a name');
  const okp = createOperator();
  const operatorClaim: Partial<Operator> = opts.systemAccountPublicKey
    ? { system_account: opts.systemAccountPublicKey }
    : {};
  // Operators are SELF-signed (signer = okp itself).
  const jwt = await encodeOperator(name, okp, operatorClaim, {
    algorithm: Algorithms.v2,
    signer: okp,
  });
  return { name, ...exportKeyPair(okp), jwt };
}

/** Generate operator + SYS account together. NATS operator-mode broker boot
 *  requires a SYS account whose pubkey is declared in BOTH the operator JWT
 *  (`system_account` claim) AND the broker config (`system_account:` directive
 *  + `resolver_preload` entry). This helper produces both keypairs/JWTs in the
 *  correct order so the operator JWT can embed the SYS pubkey. Returns:
 *    - operator: { seed, publicKey, jwt }
 *    - system:   { seed, publicKey, jwt } — pre-signed SYS account JWT,
 *                drop into nats.conf's resolver_preload + use the seed to
 *                mint a SYS user for $SYS.REQ.CLAIMS.UPDATE pushes. */
export async function generateOperatorWithSystem(
  operatorName: string
): Promise<{ operator: NatsIdentity; system: NatsIdentity }> {
  if (!operatorName) throw new Error('generateOperatorWithSystem() requires an operatorName');
  // Step 1: a throwaway operator seed to sign the SYS account. We need the SYS
  // pubkey before we can encode the final operator JWT (which has to embed
  // system_account). We mint a temp operator just to sign SYS, then mint the
  // real operator whose seed will sign all WORKSPACE accounts.
  //
  // NATS validates `system_account` is a well-formed account pubkey; it does
  // NOT require the SYS account JWT to be signed by the same operator that
  // declares it as system_account in production multi-operator setups. But
  // the strict default is "everything signed by the same operator." So we use
  // a two-pass approach: generate the operator seed first (no JWT yet), then
  // sign SYS with that seed, then encode the operator JWT with system_account.
  const okp = createOperator();
  const operatorKeyPair = exportKeyPair(okp);
  // SYS account: signed by the real operator. jetstream:false because SYS is
  // for $SYS.> control-plane traffic only; never stores user data.
  const sys = await generateAccount(operatorKeyPair.seed, 'SYS', {
    name: 'SYS',
    jetstream: false,
  });
  // Operator JWT: now we can embed system_account. Self-signed by okp.
  const operatorJwt = await encodeOperator(
    operatorName,
    okp,
    { system_account: sys.publicKey } as Partial<Operator>,
    { algorithm: Algorithms.v2, signer: okp }
  );
  return {
    operator: { name: operatorName, ...operatorKeyPair, jwt: operatorJwt },
    system: sys,
  };
}

/** Mint a workspace-scoped account JWT signed by the operator. Returns the
 *  account NKey seed (encrypt + store in `workspace.workspaces.nats_account_seed`)
 *  + the JWT (write to the NATS resolver directory so the server admits the
 *  account on next connect).
 *
 *  Re-mint mode: pass `opts.accountSeed` (the existing stored seed) to reuse
 *  the same account keypair — the returned pubkey/seed are identical to the
 *  prior call; only the JWT changes. Use this when bumping per-tier limits on
 *  an already-provisioned workspace (existing user JWTs were signed by this
 *  account seed and would be rejected if we minted a new keypair). */
export async function generateAccount(
  operatorSeed: string,
  workspaceId: string,
  opts: { name?: string; jetstream?: boolean; limits?: Partial<NatsAccountLimitsInput>; accountSeed?: string } = {}
): Promise<NatsIdentity> {
  if (!operatorSeed) throw new Error('generateAccount() requires the operator seed');
  if (!workspaceId) throw new Error('generateAccount() requires a workspaceId');
  const okp = fromSeed(encodeText(operatorSeed));
  const akp = opts.accountSeed ? fromSeed(encodeText(opts.accountSeed)) : createAccount();
  const name = opts.name ?? `ws-${workspaceId}`;
  // Default to unlimited everywhere — every workspace needs streams + KVs (the
  // agent fleet's primary storage). For per-tier ceilings on the NATS-side
  // wire budget (conn/subs/payload), callers pass opts.limits — typically
  // resolved via `getTierLimits(plan)` from ./limits.ts.
  const jsLimits = opts.jetstream === false ? {} : {
    mem_storage: -1,
    disk_storage: -1,
    streams: -1,
    consumer: -1,
    mem_max_stream_bytes: -1,
    disk_max_stream_bytes: -1,
    max_ack_pending: -1,
    max_bytes_required: false,
  };
  // Tier-driven overrides (data/payload/subs/conn/leaf). Anything not
  // provided stays at -1 (unlimited) — the historical default.
  const tierLimits = opts.limits ?? {};
  const accountClaim: Partial<Account> = {
    limits: {
      // NatsLimits (per-account total wire budget).
      data: tierLimits.data ?? -1,
      payload: tierLimits.payload ?? -1,
      subs: tierLimits.subs ?? -1,
      // AccountLimits (per-account connection + import/export ceilings).
      imports: -1,
      exports: -1,
      wildcards: true,
      conn: tierLimits.conn ?? -1,
      leaf: tierLimits.leaf ?? -1,
      disallow_bearer: false,
      ...jsLimits,
    } as any,
  };
  const jwt = await encodeAccount(name, akp, accountClaim, {
    algorithm: Algorithms.v2,
    signer: okp,
  });
  return { name, ...exportKeyPair(akp), jwt };
}

/** Least-privilege permission set for a per-workspace SERVICE user — one that
 *  is the ONLY principal of its kind in the workspace's NATS account
 *  (events-bus, cost-consumer, eraser, runtime-api pool, general-channel).
 *  Scopes pub/sub to the workspace's own data namespace `t.<wsId>.>` plus the
 *  JetStream / KV / request-reply plumbing those services need.
 *
 *  The account boundary already isolates tenants from each other; this narrows
 *  a *leaked* user JWT to its workspace's subjects + the JetStream API within
 *  its own account (defense-in-depth — WORKFLOW-RUNNER-NATS-ISOLATION §7.2 /
 *  AUDIT-3). For accounts with MULTIPLE principals (agent sandboxes) use a
 *  tighter per-principal set instead — this helper is for singletons.
 *
 *  `$JS.API.*` (stream/consumer/KV management) and `$JS.ACK.*` live OUTSIDE the
 *  `t.<wsId>.>` tree, so they MUST be granted explicitly or every JetStream
 *  call silently fails. KV buckets are JS streams addressed via `$KV.*`.
 *  `extraPub` / `extraSub` admit subjects outside `t.<wsId>.>` (e.g. the bare
 *  `cost.recorded.<wsId>` ledger subject). */
export function workspaceScopedUserPermissions(
  workspaceId: string,
  opts: { extraPub?: readonly string[]; extraSub?: readonly string[] } = {}
): Permissions {
  const wsTree = `t.${workspaceId}.>`;
  const inbox = '_INBOX.>';
  // JetStream / KV control plane. `$JS.API.*` (stream/consumer/KV mgmt) + `$JS.ACK.*`
  // are PUBLISH subjects; `$KV.*` is needed on BOTH sides — PUT publishes to
  // `$KV.<bucket>.<key>`, and a KV WATCH may subscribe those subjects directly
  // (e.g. the agent mcp-server's AGENT_REGISTRY watcher). Granting `$KV.>` on
  // sub too keeps watchers working regardless of nats.js's delivery path.
  // `$JS.FC.*` is the flow-control PUBLISH subject: a KV `.watch()` opens an
  // ordered PUSH consumer with flow control + idle heartbeats, and the client
  // must publish FC acks to `$JS.FC.<stream>.<consumer>.<token>`. Without it the
  // broker logs a "Publish Violation" for every FC token and retries forever
  // (the prod `$JS.FC.KV_AGENT_REGISTRY.*` flood). Cheap + required for watchers.
  return {
    pub: { allow: [wsTree, '$JS.API.>', '$JS.ACK.>', '$JS.FC.>', '$KV.>', inbox, ...(opts.extraPub ?? [])] },
    sub: { allow: [wsTree, '$KV.>', inbox, ...(opts.extraSub ?? [])] },
  };
}

/** Control-plane subjects an AGENT-SANDBOX container must NEVER publish — the
 *  forge targets behind the "prompt-injected agent bypasses the human-approval
 *  gate / impersonates the control plane" finding (SECURITY-SWEEP). The agent
 *  worker SUBSCRIBES to `control.*` (cancel/drain/wake/standby) but never
 *  publishes it, and never publishes `approval.transition` (that bus is produced
 *  server-side by workspaces-api's ApprovalNotifier and consumed by runtime-api's
 *  HireMaterializer, which provisions agents with NO further human check). A
 *  leaked sandbox JWT carries `pub.allow: t.<ws>.>`, so without an explicit deny
 *  it could forge either subject. NATS evaluates DENY before ALLOW, so listing
 *  these here carves them out of the broad workspace-tree allow.
 *
 *  NOT denied (verified legit agent publishes — agent→agent / agent→channel
 *  messaging goes DIRECTLY over NATS from the sandbox, NOT via runtime-api HTTP):
 *    - `t.<ws>.agents.inbox.>` (peer/channel/user delivery)
 *    - `t.<ws>.agents.dm.>` (DM transcript copy)
 *    - `t.<ws>.agents.channel.>`, `.activity.>`, `.board.>`, `.jwtctl`, `.channelctl`
 *  Forged inbox/dm messages (impersonating a peer or "system") are NOT closed by
 *  this deny — they need the producer-signed envelope backstop (see the
 *  `wakerAssertion` pattern in agent-runtime/shared/inboxEnvelope.ts; flagged as
 *  the follow-up to this control). */
const AGENT_CONTAINER_PUB_DENY = (workspaceId: string): readonly string[] => [
  `t.${workspaceId}.agents.approval.transition`,
  `t.${workspaceId}.agents.control.>`,
];

/** Least-privilege permission set for an AGENT-SANDBOX container user. The
 *  sandbox runs UNTRUSTED model output (the worker + mcp-agent-server + daemon
 *  share these creds, and the agent's Bash tool can read them), so unlike the
 *  SINGLETON service users above this principal is hostile-by-assumption.
 *
 *  Starts from `workspaceScopedUserPermissions` (workspace-tree allow + JS/KV
 *  plumbing) and:
 *    1. DENIES the control-plane forge targets (approval.transition, control.>)
 *       — see `AGENT_CONTAINER_PUB_DENY`. The agent's legit subscribe set
 *       (control.<self>/control.all/persona/inbox) is UNAFFECTED — deny is on
 *       PUBLISH only.
 *    2. Narrows the cost ledger publish from the broad `cost.recorded.>` (every
 *       workspace's ledger) to this workspace's `cost.recorded.<wsId>` only.
 *
 *  `extraPub`/`extraSub` still admit per-caller subjects; any extra publish is
 *  also subject to the deny (deny wins), which is the intended fail-safe. */
export function agentPrincipalScopedUserPermissions(
  workspaceId: string,
  opts: { extraPub?: readonly string[]; extraSub?: readonly string[] } = {}
): Permissions {
  const base = workspaceScopedUserPermissions(workspaceId, {
    // Scope the cost ledger to THIS workspace's subject (was `cost.recorded.>`,
    // which let a leaked sandbox JWT publish another tenant's ledger subject).
    extraPub: ['cost.recorded.' + workspaceId, ...(opts.extraPub ?? [])],
    extraSub: opts.extraSub,
  });
  return {
    pub: {
      allow: base.pub?.allow ?? [],
      deny: [...AGENT_CONTAINER_PUB_DENY(workspaceId)],
    },
    sub: base.sub,
  };
}

/** Least-privilege permission set for a SYSTEM-ACCOUNT operations user — used
 *  to push (`$SYS.REQ.CLAIMS.UPDATE`) or evict (`$SYS.REQ.CLAIMS.DELETE`)
 *  account JWTs. Scopes to the $SYS claims API + its request-reply inbox only;
 *  no data-subject access. (NatsAccountPusher, GDPR eraser pass-2 — AUDIT-3.) */
export function systemClaimsUserPermissions(): Permissions {
  return {
    pub: { allow: ['$SYS.REQ.CLAIMS.>'] },
    sub: { allow: ['_INBOX.>'] },
  };
}

/** Mint a per-principal user JWT + a ready-to-use .creds file body. The user is
 *  bound to the account (signer = accountSeed). Optional pub/sub permissions
 *  narrow the user's authority inside the account (e.g. an agent worker that
 *  only listens to its own inbox). Returns the seed for any client-side caching
 *  decisions; the .creds string is what `connect({ authenticator: credsAuthenticator(...) })`
 *  takes. */
export async function generateUser(
  accountSeed: string,
  principalId: string,
  opts: { name?: string; permissions?: Permissions } = {}
): Promise<NatsUserCreds> {
  if (!accountSeed) throw new Error('generateUser() requires the account seed');
  if (!principalId) throw new Error('generateUser() requires a principalId');
  const akp = fromSeed(encodeText(accountSeed));
  const ukp = createUser();
  const name = opts.name ?? principalId;
  const userClaim = opts.permissions ? { ...opts.permissions } : {};
  const jwt = await encodeUser(name, ukp, akp, userClaim, {
    algorithm: Algorithms.v2,
    signer: akp,
  });
  const creds = decodeText(fmtCreds(jwt, ukp));
  return { name, ...exportKeyPair(ukp), jwt, creds };
}

/** Mint an operator-signed delete claim for `$SYS.REQ.CLAIMS.DELETE`. The
 *  `full` resolver (with `allow_delete: true`) accepts a generic JWT issued by
 *  the operator listing the account pubkeys to evict; it removes each from the
 *  in-memory store + on-disk dir AND boots every live connection signed by
 *  those accounts. This is GDPR-erase's NATS plane: drop the workspace's
 *  account entirely, not just the streams inside it. */
export async function encodeDeleteRequest(
  operatorSeed: string,
  accountPubkeys: readonly string[]
): Promise<string> {
  if (!operatorSeed) throw new Error('encodeDeleteRequest() requires the operator seed');
  if (accountPubkeys.length === 0) throw new Error('encodeDeleteRequest() requires at least one account');
  const okp = fromSeed(encodeText(operatorSeed));
  return encodeGeneric(
    `delete-${Date.now()}`,
    okp,
    'generic',
    { accounts: [...accountPubkeys] },
    { algorithm: Algorithms.v2, signer: okp }
  );
}

/** Public key for any NKey seed (operator `SO…`, account `SA…`, user `SU…`).
 *  Used wherever we need to identify a seed's owner without storing the
 *  matching `.pub` separately — e.g. excluding the SYS account from a
 *  $SYS.REQ.CLAIMS.DELETE batch when we only have the seed in env. */
export function publicKeyFromSeed(seed: string): string {
  if (!seed) throw new Error('publicKeyFromSeed() requires a non-empty seed');
  return fromSeed(encodeText(seed)).getPublicKey();
}

/** Read back a .creds string. Useful for verification + display; the runtime
 *  passes the .creds directly to `credsAuthenticator()`. */
export async function inspectCreds(creds: string): Promise<{ userPublicKey: string; accountId: string; jwt: string }> {
  if (!creds) throw new Error('inspectCreds() requires non-empty creds');
  const parsed = await parseCreds(encodeText(creds));
  return {
    userPublicKey: parsed.uc.sub,
    accountId: parsed.aid,
    jwt: parsed.jwt,
  };
}
