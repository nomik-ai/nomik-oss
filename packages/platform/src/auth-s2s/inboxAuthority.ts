// SECURITY — inbox-authority signature (anti-impersonation for the agent inbox wire).
//
// THE THREAT. A prompt-injected agent legitimately publishes to `t.<ws>.agents.inbox.>` (that is
// how it DMs peers), so it cannot be NATS-deny-listed off the inbox stream. Without a signature it
// could forge a PRIVILEGED inbox envelope to a dormant peer — `from: 'system.*'` (admin/board-turn
// classification + rate-limiter reset in the worker), `wakeAuthorized: true` (rouse a self-rested
// agent), or a typed `approval_resolved` / `approval_expired` / `user_answer` variant (fake an
// approval resolution / inject a forged operator answer). The worker today grants those privileges
// off UNVERIFIED envelope fields.
//
// THE FIX (clean cut, no unsigned-privilege path). Every producer of a privileged inbox envelope
// (workspaces-api ApprovalNotifier / MemberArrivalNotifier / ConnectorActionBroker; runtime-api
// DeliveryService / ConversationService / NatsAgentMessagingGateway) — all hold SERVICE_S2S_PRIVATE_KEY
// — mints a short-lived s2s JWT whose CLAIMS BIND the privileged envelope fields and attaches it as
// `authoritySig`. The consumer (the agent-worker, IN the sandbox) verifies the signature with the
// s2s PUBLIC key (safe to ship into the sandbox; the private key is NOT) and checks the bound claims
// MATCH the envelope. A forged/self-published envelope cannot produce a valid signature → the worker
// STRIPS the privilege (fail-closed to no-privilege: it's still delivered as untrusted prose, it
// just grants nothing). A missed producer degrades that flow's privilege (catchable in tests),
// never breaks delivery — secure by default.
//
// WHY A SEPARATE SIGNATURE FROM `wakerAssertion`. `wakerAssertion` (CONNECTOR-PRINCIPAL-BINDING)
// proves the connector-acting-principal hop (whose personal mailbox the agent may read). This
// signature proves a DIFFERENT thing: that a TRUSTED SERVICE — not the agent — asserted the
// privileged envelope fields. They are bound to disjoint claim sets and verified at different points
// (workspaces-api verifies wakerAssertion on the connector hop; the worker verifies authoritySig on
// inbox intake). Keep them separate.
//
// The verify side is a dependency-free RS256 verifier in `agent-runtime/shared/inboxAuthority.ts`
// (the sandbox worker bundle cannot import @nomik/platform — it would pull pg/express). This module
// is the SIGN side; both share the bound-claim contract below, pinned by a parity test.

import jwt, { SignOptions } from 'jsonwebtoken';
import { SERVICE_AUDIENCE, SERVICE_ISSUER } from './index';

/** The envelope fields the authority signature BINDS. The verifier re-checks each of these against
 *  the live envelope, so a signature minted for one privileged message can't be replayed onto a
 *  DIFFERENT one (different `from` / `approvalId` / `to`). Kept in lockstep with the verifier's
 *  `BOUND_FIELDS` (agent-runtime/shared/inboxAuthority.ts) by `inbox-authority-parity-test`. */
export interface InboxAuthorityClaimInput {
  /** Workspace ULID — the same value that namespaces the inbox subject. */
  workspaceId: string;
  /** The privileged sender (`system.*` / the operator principal id / a peer for a typed variant). */
  from: string;
  /** The recipient (the inbox `to` — `agent.<id>` / `<agentId>` / `channel.<id>`). */
  to: string;
  /** The typed-variant discriminator, when set (`approval_resolved` / `approval_expired` /
   *  `user_answer`). Bound so a `user_answer` signature can't be replayed as `approval_resolved`. */
  type?: string;
  /** Whether the envelope authorizes a wake-from-standby. Bound (as a string `'1'` / `'0'`) so a
   *  non-wake signature can't be reused to set `wakeAuthorized: true`. */
  wakeAuthorized?: boolean;
  /** For approval typed variants — the approval id the resolution pertains to. Bound so a
   *  resolution signature for approval A can't be replayed onto approval B (the A3 cross-approval
   *  replay). Omitted for non-approval envelopes. */
  approvalId?: string;
  /** For `user_answer` — the askId the answer resolves. Bound for the same replay reason. */
  askId?: string;
}

// TTL — a privileged inbox envelope is consumed within seconds of publish (the worker fetches its
// inbox continuously). 10m absorbs a dormant-fleet hold (JetStream File storage holds the envelope
// until the agent next wakes) + clock skew + redelivery, without widening the window further. Past
// it the signature expires and the worker fail-closes to no-privilege (the message still delivers
// as prose). Mirrors the s2s posture: TTL is the only bound (no denylist for s2s tokens).
export const INBOX_AUTHORITY_TTL = '10m';

// The bound claims live under a single namespaced key so they never collide with reserved JWT
// claims (sub/aud/iss/exp/…) and the verifier reads exactly one object. The string-coerced shape
// keeps the wire deterministic (booleans → '1'/'0', omitted optionals absent).
export const INBOX_AUTHORITY_CLAIM = 'inbox';

/** Build the bound-claim object from the privileged envelope fields. Pure + shared between sign
 *  (here) and the parity test; the verifier reconstructs the SAME object from the live envelope and
 *  compares field-by-field. Omitted optionals stay absent (not `undefined`) so the sign-side and the
 *  verify-side reconstruct an identical object. */
export function buildInboxAuthorityClaims(input: InboxAuthorityClaimInput): Record<string, string> {
  const claims: Record<string, string> = {
    w: input.workspaceId,
    f: input.from,
    t: input.to,
    wake: input.wakeAuthorized ? '1' : '0',
  };
  if (input.type) claims.ty = input.type;
  if (input.approvalId) claims.ap = input.approvalId;
  if (input.askId) claims.ak = input.askId;
  return claims;
}

/** Mint an inbox-authority signature for a privileged envelope. Returns the signed RS256 s2s JWT
 *  (same issuer/audience as `mintServiceToken`, so the verifier's pins line up) bound to the given
 *  envelope fields. The caller (`callerService` → `sub`) is recorded for audit but NOT pinned by the
 *  worker (the worker has no per-route caller expectation — any trusted service may sign a privileged
 *  inbox envelope); the signature itself + the bound-claim match is the authority.
 *
 *  Throws synchronously when the private key is missing — a boot misconfiguration that should crash
 *  loudly, NOT a runtime soft-fail (an unsigned privileged envelope is exactly what we're closing).
 *  Producers that mint best-effort should wrap their own try/catch only around the surrounding NATS
 *  publish, never swallow a missing-key here. */
export function signInboxAuthority(
  callerService: string,
  input: InboxAuthorityClaimInput,
  opts: { privateKey?: string; ttl?: string } = {},
): string {
  if (!callerService) throw new Error('signInboxAuthority requires a callerService (the minting service name)');
  const privateKey = opts.privateKey ?? loadPrivateKey();
  const signOptions = {
    algorithm: 'RS256',
    issuer: SERVICE_ISSUER,
    audience: SERVICE_AUDIENCE,
    subject: callerService,
    expiresIn: opts.ttl ?? INBOX_AUTHORITY_TTL,
  } as SignOptions;
  return jwt.sign({ [INBOX_AUTHORITY_CLAIM]: buildInboxAuthorityClaims(input) }, privateKey, signOptions);
}

/** Best-effort variant for producers that publish a privileged envelope on a fail-soft path. Returns
 *  the signature, or `undefined` if signing can't happen (no S2S key configured / sign error). The
 *  producer then publishes UNSIGNED → the worker fail-closes that envelope to NO-PRIVILEGE (still
 *  delivered as untrusted prose). This honors the design's "fail-closed to no-privilege, NOT to a
 *  dropped message": a missing key removes a privilege, it never breaks delivery. Use this at every
 *  best-effort inbox producer; reserve the throwing `signInboxAuthority` for callers that WANT a
 *  boot-misconfig to surface loudly. */
export function trySignInboxAuthority(
  callerService: string,
  input: InboxAuthorityClaimInput,
  opts: { privateKey?: string; ttl?: string } = {},
): string | undefined {
  try {
    return signInboxAuthority(callerService, input, opts);
  } catch {
    return undefined;
  }
}

// PEM normalize — mirrors auth-s2s/index.ts (env transports may collapse a PEM to one base64 line).
function loadPrivateKey(): string {
  const raw = process.env.SERVICE_S2S_PRIVATE_KEY;
  if (!raw) {
    throw new Error(
      'SERVICE_S2S_PRIVATE_KEY is not set — every service that signs a privileged inbox envelope requires the shared RS256 signing key in its environment',
    );
  }
  if (raw.includes('-----BEGIN')) return raw;
  try {
    const decoded = Buffer.from(raw, 'base64').toString('utf8');
    if (decoded.includes('-----BEGIN')) return decoded;
  } catch {
    // fall through
  }
  return raw;
}
