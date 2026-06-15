// BROWSER-CONTROL — shared types for the browser-unit Policy Broker.
//
// The broker is the SOLE speaker of CDP to Chrome. These types pin the contract
// between its pieces (CDP transport, gate, token store) so the security-critical
// classify/gate/token logic is type-checked, not just hoped-for.

/** The minimal CDP transport the broker speaks. Implemented by CdpConnection (real
 *  Chrome over a WebSocket) and by test mocks. Generic on the result so call sites
 *  declare the shape they read instead of leaking `any`. */
export interface Cdp {
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  onEvent(handler: (event: CdpEvent) => void): void;
  close(): void;
}

/** A CDP protocol event (has a `method`, unlike a command result). Broadcast to
 *  agents verbatim via JSON, so only the fields the broker reads are typed. */
export interface CdpEvent {
  method?: string;
  params?: unknown;
}

/** The consequential actions the broker gates. Each carries its own gate evidence +
 *  dispatch path. `click`/`type` are node-bound (TOCTOU-checked); `navigate` is url-bound;
 *  `scroll` is viewport-only (low-risk, like navigate). `capture` reads a field's value under
 *  gate approval and routes it OUT-OF-BAND to the capture sink (runtime-api → vault) — the
 *  value (a secret) NEVER returns on the agent RPC. */
export type ActionKind = 'click' | 'navigate' | 'type' | 'capture' | 'scroll' | 'fetch' | 'getDownload';

/** What the gate decides over. The superset of the mintable {@link ActionKind} plus `read`: a page
 *  read is gate-checked ONLY on the device path (the user's own authenticated browser) and mints no
 *  token (the read forwards as a normal CDP read once approved), so it is a gate kind but never a
 *  {@link TokenRecord}. */
export type GateActionKind = ActionKind | 'read';

/** Broker-DERIVED evidence about the action — what the gate decides over. Never the
 *  agent's self-description (the agent cannot forge this). Node fields for click/type;
 *  `url` for navigate; `text` for type; `dx`/`dy` for scroll. */
export interface ActionEvidence {
  selector?: string;
  backendNodeId?: number;
  html?: string;
  coords?: { x: number; y: number };
  url?: string;
  text?: string;
  dx?: number;
  dy?: number;
}

export interface GateInput {
  actionKind: GateActionKind;
  evidence: ActionEvidence;
}

export interface GateDecision {
  decision: 'approve' | 'deny';
  reason: string;
}

/** Models the platform's evaluateGate(): a decision over broker-derived evidence.
 *  In production this is an HTTP call to workspaces-api (+ the mandate cap + a human
 *  approval showing the element). Async so the HTTP impl is a drop-in. */
export interface Gate {
  decide(input: GateInput): Promise<GateDecision>;
}

/** BROWSER-CONTROL T1.1 — a captured credential, routed OUT-OF-BAND to runtime-api.
 *  The broker reads the field value (the secret) ONLY after the gate approves, then
 *  hands it to the sink. The secret NEVER returns to the agent's RPC and is NEVER
 *  logged: the agent only ever learns whether a binding was created. */
export interface CaptureRequest {
  /** The provider connector kind the secret should be persisted as (e.g. 'openai'). */
  kind: string;
  /** The auth mode of the resulting binding (e.g. 'api_key'). */
  authMode: string;
  /** The captured secret value — out-of-band only. */
  secret: string;
  /** Minimal, non-secret evidence (selector only — never the value). */
  evidence: ActionEvidence;
}

export interface CaptureResult {
  ok: boolean;
  bindingId?: string;
  /** A coarse failure reason — never the provider's error text (could echo the secret). */
  reason?: string;
}

/** The out-of-band channel the broker uses to persist a captured credential. In
 *  production this is an HTTP call to runtime-api's /internal/browser-capture, which
 *  forwards it to workspaces-api over s2s. The agent never holds this channel. */
export interface CaptureSink {
  send(req: CaptureRequest): Promise<CaptureResult>;
}

/** A minted, single-use capability token's stored record. Node-bound for click/type
 *  (selector + backendNodeId), url-bound for navigate (url), text-pinned for type. */
export interface TokenRecord {
  actionKind: ActionKind;
  selector?: string;
  backendNodeId?: number;
  url?: string;
  text?: string;
  dx?: number;
  dy?: number;
  evidence: ActionEvidence;
  expiresAt: number;
  used: boolean;
}

export type CommandClass = 'read' | 'write' | 'dangerous';
