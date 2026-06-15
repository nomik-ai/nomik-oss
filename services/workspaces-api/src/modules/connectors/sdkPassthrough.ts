// 🔵 APPLICATION — generic SDK passthrough for connector actions.
//
// Most connectors wrap an official SDK that already implements 100% of the
// provider's API. Hand-writing one action per method exposes a fraction of that
// surface and silently caps what the fleet can do. Instead, a connector backed
// by a `client.<resource>.<method>(params)`-shaped SDK exposes ONE passthrough
// action per product surface: the agent names the SDK method path + its request
// object, and the handler dispatches it. Full provider coverage, ~zero per-method
// code, self-maintaining (a new SDK method works the day it ships), and FEWER
// MCP tools than the curated approach — which is the right side of tool-fatigue.
//
// Two seams a connector overrides:
//   - getClient(ctx)  → the SDK root to dispatch against (built from ctx.credential).
//   - unwrap(raw)     → pull the payload out of the SDK's response envelope.
//                       googleapis returns { data, status, ... } → unwrap = r => r.data;
//                       most SDKs return the payload directly → omit (identity).
//
// Security: dispatch is confined to the single client object the connector hands
// us — there is no path from one surface's client to another, and prototype /
// internal keys ('__proto__', 'constructor', anything '_'-prefixed) are refused
// so the agent can't walk off the API onto SDK internals. The provider scopes
// granted at connect time remain the real capability cap; an out-of-scope method
// fails at the provider and surfaces as `external-error`.

import { z } from 'zod';
import type {
  ConnectorActionContext,
  ConnectorActionDefinition,
  ConnectorActionResult,
} from './types';

const RESERVED_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

/** Walk a dot-path ("users.messages.list") to the callable method on `root`,
 *  refusing prototype / internal segments. Throws (→ external-error 502) on a
 *  bad path so the agent sees the exact failing segment and can correct it. */
export function resolveSdkMethod(
  root: unknown,
  methodPath: string,
): { fn: (arg?: unknown) => unknown; thisArg: unknown } {
  const parts = methodPath.split('.').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error('method path is empty');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let cur: any = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (RESERVED_SEGMENTS.has(key) || key.startsWith('_')) throw new Error(`illegal path segment: '${key}'`);
    cur = cur?.[key];
    if (cur == null) throw new Error(`unknown method path '${methodPath}' (no '${key}')`);
  }
  const fnName = parts[parts.length - 1];
  if (RESERVED_SEGMENTS.has(fnName) || fnName.startsWith('_')) throw new Error(`illegal method '${fnName}'`);
  const fn = cur?.[fnName];
  if (typeof fn !== 'function') throw new Error(`'${methodPath}' is not a callable method on this client`);
  return { fn: fn as (arg?: unknown) => unknown, thisArg: cur };
}

/** Input every SDK-passthrough action accepts. Two call shapes cover both SDK
 *  conventions:
 *    - single request object (googleapis / slack / notion / octokit): pass `params`.
 *    - positional arguments (hubspot basicApi.getPage(limit, after, …), plaid,
 *      stripe x.retrieve(id, params)): pass `args` as the ordered argument list.
 *  When `args` is present it wins; otherwise the method is called with
 *  `params ?? {}`. */
// .strict() — REJECT unknown top-level keys instead of silently dropping them.
// An agent that put `userId` at the top level (instead of nested under
// `params: {userId: "me", ...}`) used to have its userId silently stripped by
// zod's default .strip() behavior — the call was then forwarded with an
// empty params object and the provider returned a vague "Missing required
// parameters" external-error. Strict rejects upfront with
// "Unrecognized key(s): 'userId'" so the agent self-corrects on retry.
export const sdkPassthroughInput = z.object({
  method: z
    .string()
    .min(1)
    .describe('SDK method path on the client, dot-separated (e.g. "users.messages.list", "files.create", "events.quickAdd").'),
  params: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Single-object call: the provider request object passed verbatim — query params plus an optional `requestBody` for writes. Use this for SDKs whose methods take one options object.'),
  args: z
    .array(z.unknown())
    .optional()
    .describe('Positional call: the ordered argument list, for SDK methods with positional parameters (e.g. retrieve(id, params)). When set, `params` is ignored.'),
}).strict();

export type SdkPassthroughInput = z.infer<typeof sdkPassthroughInput>;

export interface SdkPassthroughOptions<TClient> {
  /** Action name; tool becomes `<kind>.<name>`. */
  name: string;
  /** Connector kind, for the default widget's `source.connector`. */
  kind: string;
  /** Description fed to the agent's tool catalog. MUST teach the method-path +
   *  params convention with concrete examples — it is the only thing steering
   *  the model across the raw provider API. */
  description: string;
  /** Build the SDK client to dispatch against from the action context. Receives
   *  the parsed input too, so a connector can vary the client per call — e.g.
   *  google_workspace reads `as_user` (added via `extraInput`) to impersonate a
   *  specific mailbox under domain-wide delegation. */
  getClient: (ctx: ConnectorActionContext, input: SdkPassthroughInput) => TClient;
  /** Pull the payload from the SDK's response envelope. Default: identity
   *  (the SDK returns the payload directly — stripe/slack/notion/…). googleapis
   *  passes `(r) => r.data`. A connector may also throw here to map a provider
   *  `{ ok: false }` envelope onto a dispatch failure. */
  unwrap?: (raw: unknown) => unknown;
  /** Override the default widget. Omit to get a generic `card.summary` naming
   *  the dispatched method (the leanest option — the data still streams to the
   *  agent regardless). */
  widget?: (method: string, data: unknown) => unknown;
  /** Connector-specific input fields merged into the passthrough schema. Kept
   *  OFF the shared `sdkPassthroughInput` so the other ~25 passthrough connectors'
   *  tools stay minimal; a connector that needs an extra knob (google_workspace's
   *  `as_user`) declares it here and reads it in `getClient`. */
  extraInput?: z.AnyZodObject;
  /** Per-call validation hook that runs AFTER zod parsing but BEFORE the SDK
   *  dispatch. Returns a non-null error message to reject the call upfront
   *  (the agent sees a clear platform-side validation error, not a vague
   *  provider error like Google's "Missing required parameters: userId").
   *  Use this for cross-field requirements zod's static schema can't express
   *  — e.g. "userId is required when method starts with users.*". */
  refineInput?: (input: SdkPassthroughInput) => string | null;
  /** Per-call risk classifier. Returns null for reads (gate bypass, no
   *  approval ever), or a RiskCategory for writes (subject to standing-grant
   *  check + approval if no grant). Wired into ConnectorActionDefinition. */
  classifyRisk?: (input: SdkPassthroughInput) => import('@nomik/platform').RiskCategory | null;
  /** Per-call VERB classifier — names the coarse intent ("read", "send",
   *  "write", "share", "admin"). The standing-grant table is keyed on
   *  (workspace, agent, connectorKind, actionName, verb), so this string is
   *  the grant scope: approve `gmail.api:send` once → all future sends free.
   *  Defaults to the universal `classifyVerbFromMethod` heuristic when
   *  omitted; override only when the SDK's verb convention is non-standard. */
  classifyVerb?: (input: SdkPassthroughInput) => string | null;
  /** Risk category for write-class methods (used by the DEFAULT classifyRisk
   *  when neither classifyRisk nor classifyVerb is provided). Reads always
   *  return null; writes return this. Most connectors' "writes" map cleanly
   *  to ONE of: 'outbound' (comms), 'release' (deploy/publish), 'data' (CRM
   *  /doc mutations), 'money' (spend). Aligns 1:1 with risk.ts's CONNECTOR_RISK
   *  map but resolved per-action so reads can opt out. */
  riskCategoryWrites?: import('@nomik/platform').RiskCategory;
}

/** Generic per-call widget: a one-line summary naming the dispatched method.
 *  Connectors get this for free so passthrough doesn't regress chat to raw JSON. */
function defaultMethodWidget(kind: string, method: string): unknown {
  return {
    schema: 'nomik.widget.v1',
    source: { connector: kind, ref: `${kind}.${method}` },
    blocks: [{ type: 'card.summary', title: method, body: '', footer: kind }],
  };
}

/** Build a single generic passthrough action for an SDK-backed connector
 *  surface. The handler resolves the named method on the client, invokes it
 *  with the agent-supplied params (single request-object arg — the convention
 *  googleapis and most resource SDKs follow), and returns the unwrapped data. */
// Universal read/write classifier — every SDK passthrough action inherits
// this unless `opts.classifyRisk` overrides. SDK method paths follow a
// near-universal verb convention: the LAST segment names the operation
// (list/get/search/create/update/delete/send/…). Reads return null (free —
// no gate, no approval, no grant); writes return the connector-kind's
// default risk category (resolved upstream in dispatcher via
// resolveRiskCategory's chain). This kills the over-gating of reads across
// ALL 25+ passthrough connectors in one place, not connector-by-connector.
export function classifyRiskFromMethodVerb(
  method: string,
  writesCategory: import('@nomik/platform').RiskCategory,
): import('@nomik/platform').RiskCategory | null {
  return isReadVerb(method) ? null : writesCategory;
}

// Universal verb classifier — extracts the coarse intent string used as the
// standing-grant scope. Same convention as above: SDK method tail names the
// op. Verbs are deliberately coarse — "read"/"write"/"send"/"admin"/etc.
// covers ~95% of use cases and matches the operator's mental model ("allow
// gmail SEND"). Override only when a connector has truly distinct verb
// categories the generic heuristic can't reach.
export function classifyVerbFromMethod(method: string): string {
  const m = method.toLowerCase();
  if (isReadVerb(method)) return 'read';
  // Send-class first (more specific): mail, sms, webhook, notification, message-as-output.
  if (/\.(send|post|publish|notify|broadcast|dispatch|email|message|tweet|sms)$/i.test(method)) return 'send';
  // Admin-class: ACL / permissions / settings / org-state.
  if (/\.(setiampolicy|setacl|grant|revoke|invite|kick|ban|archive|unarchive|setadmin)$/i.test(method) ||
      /^(acl|permissions|admin|orgs|members|teams|policies|webhooks)\./i.test(method)) return 'admin';
  // Default for non-reads: generic write.
  return 'write';
}

// Read-verb detector — used by BOTH the risk and verb classifiers. Covers
// the near-universal verb tail SDKs ship with. Tested patterns from a sweep
// of @octokit/rest, googleapis, @slack/web-api, @notionhq/client, stripe,
// twilio, hubspot. The trailing $ matches end-of-string so a method
// containing "list" as part of a longer verb (e.g. "watchAndList") is NOT
// matched — only the final segment counts.
function isReadVerb(method: string): boolean {
  return /\.(list|listall|get|getall|getmany|batchget|retrieve|search|query|find|findone|findmany|fetch|read|download|export|count|exists|head|aggregate|history|info|describe|getprofile|getstatus|getcurrent|getmetadata|getattachment|me|whoami|self|introspect|peek|instances|freebusy|getactiveelement|getschema|tokenstatus|listmembers|listinvitees|getsignature|version|about)$/i.test(method)
    // Also: methods that ARE the read (search.messages, freebusy.query already covered above, etc).
    || /^(search|find|read|list|get|describe|introspect)/i.test(method);
}

export function makeSdkPassthroughAction<TClient>(
  opts: SdkPassthroughOptions<TClient>,
): ConnectorActionDefinition<SdkPassthroughInput> {
  // Merge any connector-specific fields. The merged object parses to a SUPERSET
  // of SdkPassthroughInput (extras are optional), so at runtime the handler's
  // method/params/args are always present and getClient reads the extras. The
  // cast bridges zod's AnyZodObject.merge() (which widens to an index signature
  // and loses the precise shape) back to the action's declared input contract.
  // .strict() on the merged result preserves the unknown-keys rejection from
  // sdkPassthroughInput (zod's merge() lets the second object's unknownKeys
  // policy win, so extraInput's default-strip would otherwise un-do the
  // strictness — a silently-stripped `userId` at the top level was the bug
  // class that produced "Missing required parameters" provider errors).
  const inputSchema = (opts.extraInput
    ? sdkPassthroughInput.merge(opts.extraInput).strict()
    : sdkPassthroughInput) as z.ZodType<SdkPassthroughInput>;
  // classifyRisk is INTENTIONALLY only set when the adapter provides one —
  // the universal read/write split lives in resolveRiskCategory (risk.ts)
  // and walks: action.classifyRisk → universal read-verb check → static
  // action.riskCategory → CONNECTOR_RISK[kind] → null. Adding a default
  // classifier here would short-circuit the kind-default fallback for
  // writes (return null when no writes-category was specified), unintentionally
  // freeing writes that the kind classifier would otherwise gate. Adapters
  // that need custom classification override via opts.classifyRisk; everyone
  // else gets the universal split + kind-default chain for free.
  const defaultClassifyVerb = opts.classifyVerb ?? ((input: SdkPassthroughInput) => classifyVerbFromMethod(input.method));
  return {
    name: opts.name,
    description: opts.description,
    inputSchema,
    // Expose on the definition so the dispatcher can call it BEFORE the gate
    // creates an approval row. Catching upfront avoids the
    // queue-then-approve-then-fail cycle that hides the real "wrong input
    // shape" cause behind a stale "approval pending" UX state.
    refineInput: opts.refineInput,
    ...(opts.classifyRisk ? { classifyRisk: opts.classifyRisk } : {}),
    classifyVerb: defaultClassifyVerb,
    handler: async (input, ctx: ConnectorActionContext): Promise<ConnectorActionResult> => {
      // Defense in depth: even though the dispatcher runs refineInput, the
      // handler runs it too so a direct-handler-invocation path (tests,
      // future system-execute paths) is also validated.
      if (opts.refineInput) {
        const err = opts.refineInput(input);
        if (err) throw new Error(err);
      }
      const client = opts.getClient(ctx, input);
      const { fn, thisArg } = resolveSdkMethod(client, input.method);
      // Positional call (args[]) wins over the single-object call (params) so
      // positional-signature SDKs dispatch correctly; default is one request object.
      const raw = await (input.args
        ? (fn as (...a: unknown[]) => unknown).apply(thisArg, input.args)
        : fn.call(thisArg, input.params ?? {}));
      const data = opts.unwrap ? opts.unwrap(raw) : raw;
      const widget = opts.widget ? opts.widget(input.method, data) : defaultMethodWidget(opts.kind, input.method);
      return { data, widget };
    },
  };
}
