import { WebSocketServer } from 'ws';
import type WebSocket from 'ws';
import { classify } from './classify.js';
import type { TokenStore } from './tokens.js';
import type { ActionEvidence, CaptureSink, Cdp, CdpEvent, Gate } from './types.js';

// The Policy Broker — the SOLE speaker of CDP to Chrome. Agents connect to it,
// never to Chrome (whose CDP port is loopback-only in production). It classifies
// every command, passes reads, rejects dangerous commands outright, and makes a
// write physically impossible without a valid, single-use, node-bound gate token
// whose binding it re-checks against the live DOM at dispatch time.
//
// NOTE: the 'admin' role is a harness/test affordance (to set up a page and read
// state). In production only agents connect; the gate is a service call.

type Role = 'agent' | 'admin';

interface BrokerClient {
  ws: WebSocket;
  role: Role;
}

interface BrokerMessage {
  id?: number | string;
  __broker?: string;
  role?: string;
  method?: string;
  params?: Record<string, unknown>;
  _gate?: string;
  action?: { type?: string; selector?: string; backendNodeId?: number; url?: string; text?: string; dx?: number; dy?: number };
  // capture (__broker:'capture') — persist a minted credential out-of-band.
  kind?: string;
  authMode?: string;
}

interface ResolvedNode {
  nodeId: number;
  backendNodeId: number;
  contentQuad: number[];
  center: { x: number; y: number };
  html: string;
}

interface AuditEntry {
  method: string;
  klass: ReturnType<typeof classify>;
}

export class PolicyBroker {
  private wss: WebSocketServer | null = null;
  private readonly clients = new Set<BrokerClient>();
  readonly audit: AuditEntry[] = [];

  constructor(
    private readonly cdp: Cdp,
    private readonly opts: { gate: Gate; tokens: TokenStore; sink?: CaptureSink },
  ) {}

  async start(port = 0): Promise<number> {
    await this.cdp.send('DOM.enable').catch(() => {});
    await this.cdp.send('Page.enable').catch(() => {});
    await this.cdp.send('Runtime.enable').catch(() => {});
    // Accessibility domain powers browser_snapshot (the SOTA observe-by-AX-tree path). Read-class;
    // best-effort so a browser without it still serves the selector/DOM paths.
    await this.cdp.send('Accessibility.enable').catch(() => {});
    this.cdp.onEvent((evt) => this._broadcast(evt));
    this.wss = new WebSocketServer({ port });
    await new Promise<void>((r) => this.wss!.once('listening', r));
    this.wss.on('connection', (ws) => this._onConnection(ws));
    const addr = this.wss.address();
    if (!addr || typeof addr === 'string') throw new Error('broker: could not determine listen port');
    return addr.port;
  }

  close(): void {
    try { this.wss?.close(); } catch { /* already closed */ }
  }

  private _broadcast(msg: CdpEvent): void {
    // Defense-in-depth: even though Network.* is classified `dangerous` (so an agent can never
    // enable the domain), strip Cookie / Set-Cookie / associatedCookies out of any forwarded
    // *ExtraInfo event before it leaves the broker — a raw cookie value must never reach an agent
    // through the event firehose, regardless of how the domain got enabled.
    const s = JSON.stringify(redactCookieEvent(msg));
    for (const c of this.clients) { try { c.ws.send(s); } catch { /* dropped */ } }
  }

  private _onConnection(ws: WebSocket): void {
    const client: BrokerClient = { ws, role: 'agent' };
    this.clients.add(client);
    ws.on('close', () => this.clients.delete(client));
    ws.on('message', (data: WebSocket.RawData) => { void this._onMessage(client, data); });
  }

  private async _onMessage(client: BrokerClient, data: WebSocket.RawData): Promise<void> {
    let msg: BrokerMessage;
    try { msg = JSON.parse(data.toString()) as BrokerMessage; } catch { return; }
    const reply = (obj: unknown): void => { try { client.ws.send(JSON.stringify(obj)); } catch { /* dropped */ } };
    try {
      if (msg.__broker === 'hello') {
        client.role = msg.role === 'admin' ? 'admin' : 'agent';
        return reply({ id: msg.id, __broker: 'hello', ok: true, role: client.role });
      }
      if (msg.__broker === 'mintToken') return reply(await this._mint(msg));
      if (msg.__broker === 'capture') return reply(await this._capture(msg));
      return reply(await this._handleCdp(client, msg));
    } catch (err) {
      return reply({ id: msg?.id, error: { code: 'broker-exception', message: String((err as Error)?.message ?? err) } });
    }
  }

  private async _handleCdp(client: BrokerClient, msg: BrokerMessage): Promise<unknown> {
    const { id, method = '', params = {}, _gate } = msg;
    // Admin (harness) is unrestricted: it sets up the page and reads state.
    if (client.role === 'admin') return { id, result: await this.cdp.send(method, params) };

    const klass = classify(method);
    this.audit.push({ method, klass });
    if (klass === 'read') return { id, result: await this.cdp.send(method, params) };
    if (klass === 'dangerous') {
      return { id, error: { code: 'broker-dangerous', message: `[BROKER] '${method}' is dangerous and is never permitted for an agent (arbitrary JS / cookie exfiltration / network control).` } };
    }
    return this._handleWrite(id, method, params, _gate);
  }

  private async _handleWrite(
    id: BrokerMessage['id'],
    method: string,
    params: Record<string, unknown>,
    gateToken: string | undefined,
  ): Promise<unknown> {
    if (!gateToken) {
      return { id, error: { code: 'broker-no-token', message: `[BROKER] '${method}' is a write and requires a gate token; mint one (__broker:mintToken) first.` } };
    }
    const rec = this.opts.tokens.get(gateToken);
    const bad = (reason: string): unknown => ({ id, error: { code: 'broker-token-rejected', message: `[BROKER] token rejected: ${reason}` } });
    if (!rec) return bad('unknown-token');
    if (rec.used) return bad('token-already-used');
    if (Date.now() > rec.expiresAt) return bad('token-expired');

    // ── scroll — viewport mouseWheel at the viewport center, no node binding. The agent
    // controls only the (already gate-approved) delta; the broker fills in coordinates so a
    // scroll can never be repurposed into a click on an arbitrary point. ──
    if (rec.actionKind === 'scroll') {
      this.opts.tokens.consume(gateToken);
      const m = await this.cdp.send<{ layoutViewport?: { clientWidth?: number; clientHeight?: number } }>('Page.getLayoutMetrics').catch(() => null);
      const cx = (m?.layoutViewport?.clientWidth ?? 800) / 2;
      const cy = (m?.layoutViewport?.clientHeight ?? 600) / 2;
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: cx, y: cy, deltaX: rec.dx ?? 0, deltaY: rec.dy ?? 0 });
      return { id, result: { dispatched: 'scroll', dx: rec.dx ?? 0, dy: rec.dy ?? 0 } };
    }

    // ── click — Input.dispatchMouseEvent. Re-resolve the APPROVED node against the
    // LIVE DOM + verify the click lands ON it (closes the TOCTOU / wrong-node window). ──
    if (method === 'Input.dispatchMouseEvent') {
      if (rec.actionKind !== 'click') return bad(`action-mismatch (token is '${rec.actionKind}', not click)`);
      const x = Number(params.x);
      const y = Number(params.y);
      const cur = await this._resolveRec(rec).catch(() => null);
      if (!cur) return bad('approved-element-gone');
      if (cur.backendNodeId !== rec.backendNodeId) return bad(`node-changed (approved ${rec.backendNodeId}, now ${cur.backendNodeId})`);
      if (!pointInQuad(x, y, cur.contentQuad)) {
        return bad(`click off-target — token bound to ${rec.selector ? `'${rec.selector}'` : `node ${rec.backendNodeId}`}, point (${Math.round(x)},${Math.round(y)}) is not on it (wrong-node / TOCTOU)`);
      }
      this.opts.tokens.consume(gateToken);
      // One token = one click. Fire the FULL, faithful gesture: move the pointer onto the element
      // first (establishes hover + pointer position), THEN press + release. A bare press+release
      // misses handlers that gate on pointermove/hover — common in Material/SPA buttons (e.g. the
      // click that visibly "did nothing" on hardened sites).
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 });
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
      return { id, result: { dispatched: 'click', node: rec.backendNodeId } };
    }

    // ── fetch — Nomik.fetch (a synthetic verb the device unit implements as a credentialed
    // fetch); url-bound to the approved url. The body comes back as the result. ──
    if (method === 'Nomik.fetch') {
      if (rec.actionKind !== 'fetch') return bad(`action-mismatch (token is '${rec.actionKind}', not fetch)`);
      if (String(params.url ?? '') !== rec.url) return bad(`fetch url mismatch — token bound to '${rec.url}'`);
      this.opts.tokens.consume(gateToken);
      const res = await this.cdp.send<Record<string, unknown>>('Nomik.fetch', { url: rec.url });
      return { id, result: { dispatched: 'fetch', ...res } };
    }

    // ── getDownload — Nomik.getDownload (the device returns the captured download's bytes). ──
    if (method === 'Nomik.getDownload') {
      if (rec.actionKind !== 'getDownload') return bad(`action-mismatch (token is '${rec.actionKind}', not getDownload)`);
      this.opts.tokens.consume(gateToken);
      const res = await this.cdp.send<Record<string, unknown>>('Nomik.getDownload', {});
      return { id, result: { dispatched: 'getDownload', ...res } };
    }

    // ── navigate — Page.navigate, url-bound (exact match to the approved url). ──
    if (method === 'Page.navigate') {
      if (rec.actionKind !== 'navigate') return bad(`action-mismatch (token is '${rec.actionKind}', not navigate)`);
      if (String(params.url ?? '') !== rec.url) return bad(`navigate url mismatch — token bound to '${rec.url}'`);
      this.opts.tokens.consume(gateToken);
      await this.cdp.send('Page.navigate', { url: rec.url });
      return { id, result: { dispatched: 'navigate', url: rec.url } };
    }

    // ── type — Input.insertText, node-bound + text-pinned. Focus the approved field
    // (click its center), then insert exactly the approved text. ──
    if (method === 'Input.insertText') {
      if (rec.actionKind !== 'type') return bad(`action-mismatch (token is '${rec.actionKind}', not type)`);
      if (String(params.text ?? '') !== String(rec.text ?? '')) return bad('type text mismatch — token bound to a different string');
      const cur = await this._resolveRec(rec).catch(() => null);
      if (!cur) return bad('approved-element-gone');
      if (cur.backendNodeId !== rec.backendNodeId) return bad(`node-changed (approved ${rec.backendNodeId}, now ${cur.backendNodeId})`);
      this.opts.tokens.consume(gateToken);
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cur.center.x, y: cur.center.y, buttons: 0 });
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cur.center.x, y: cur.center.y, button: 'left', buttons: 1, clickCount: 1 });
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cur.center.x, y: cur.center.y, button: 'left', buttons: 0, clickCount: 1 });
      await this.cdp.send('Input.insertText', { text: rec.text });
      return { id, result: { dispatched: 'type', chars: (rec.text ?? '').length } };
    }

    return { id, error: { code: 'broker-unimpl', message: `[BROKER] write '${method}' is not implemented` } };
  }

  private async _mint(msg: BrokerMessage): Promise<unknown> {
    const { id, action } = msg;
    const fail = (error: string): unknown => ({ id, __broker: 'mintToken', ok: false, error });
    if (!action || typeof action.type !== 'string') return fail('action {type,...} required');

    // read — gate-only, no token issued. On the DEVICE path (the user's OWN authenticated browser)
    // a page read exfiltrates the user's logged-in DOM, so the agent must hold operator attendance
    // FIRST — exactly like a write. The gate derives attendance from the lease; we only relay the
    // verdict. The cloud path never mints this (its DOM is the agent's own ephemeral page), so its
    // reads stay ungated. No token is minted: the read itself is forwarded as a normal `read` CDP
    // call once the verdict is `approve`.
    if (action.type === 'read') {
      const decision = await this.opts.gate.decide({ actionKind: 'read', evidence: {} });
      if (decision.decision !== 'approve') return fail(`gate denied: ${decision.reason}`);
      return { id, __broker: 'mintToken', ok: true, gated: 'read' };
    }

    // navigate — url-bound (no DOM node). The gate decides over the destination URL.
    if (action.type === 'navigate') {
      if (!action.url) return fail('navigate requires {url}');
      const evidence: ActionEvidence = { url: action.url };
      const decision = await this.opts.gate.decide({ actionKind: 'navigate', evidence });
      if (decision.decision !== 'approve') return fail(`gate denied: ${decision.reason}`);
      const token = this.opts.tokens.mint({ actionKind: 'navigate', url: action.url, evidence });
      return { id, __broker: 'mintToken', ok: true, token, url: action.url, evidence };
    }

    // fetch — credentialed GET in the USER's browser (their cookies), url-bound. Consequential
    // (reads authenticated content → attended-only at the gate). Returns the body to the agent.
    if (action.type === 'fetch') {
      if (!action.url) return fail('fetch requires {url}');
      const evidence: ActionEvidence = { url: action.url };
      const decision = await this.opts.gate.decide({ actionKind: 'fetch', evidence });
      if (decision.decision !== 'approve') return fail(`gate denied: ${decision.reason}`);
      const token = this.opts.tokens.mint({ actionKind: 'fetch', url: action.url, evidence });
      return { id, __broker: 'mintToken', ok: true, token, url: action.url, evidence };
    }

    // getDownload — retrieve the file the page downloaded (captured on-device). No url to bind (the
    // URL is whatever the page produced, observed on-device); consequential → attended-only.
    if (action.type === 'getDownload') {
      const evidence: ActionEvidence = {};
      const decision = await this.opts.gate.decide({ actionKind: 'getDownload', evidence });
      if (decision.decision !== 'approve') return fail(`gate denied: ${decision.reason}`);
      const token = this.opts.tokens.mint({ actionKind: 'getDownload', evidence });
      return { id, __broker: 'mintToken', ok: true, token, evidence };
    }

    // scroll — viewport-only, no node. Low-risk (like navigate); the broker pins the coordinates
    // at dispatch so an approved scroll can't be turned into a click.
    if (action.type === 'scroll') {
      const dx = Number(action.dx ?? 0);
      const dy = Number(action.dy ?? 0);
      if (!dx && !dy) return fail('scroll requires a non-zero {dx|dy}');
      const evidence: ActionEvidence = { dx, dy };
      const decision = await this.opts.gate.decide({ actionKind: 'scroll', evidence });
      if (decision.decision !== 'approve') return fail(`gate denied: ${decision.reason}`);
      const token = this.opts.tokens.mint({ actionKind: 'scroll', dx, dy, evidence });
      return { id, __broker: 'mintToken', ok: true, token, evidence };
    }

    // click / type — node-bound, addressed by an AX/snapshot ref (backendNodeId — the stable node
    // handle) OR a CSS selector. The gate sees broker-DERIVED evidence (the real node), never the
    // agent's claim. `type` also pins the exact text.
    if (action.type === 'click' || action.type === 'type') {
      const byBackend = typeof action.backendNodeId === 'number';
      if (!action.selector && !byBackend) return fail(`${action.type} requires {ref} (backendNodeId) or {selector}`);
      if (action.type === 'type' && typeof action.text !== 'string') return fail('type requires {text}');
      const cur = byBackend
        ? await this._resolveByBackend(action.backendNodeId as number).catch(() => null)
        : await this._resolve(action.selector as string).catch(() => null);
      if (!cur) return fail(byBackend ? `element ref ${action.backendNodeId} not found on the live page` : `selector not found: ${action.selector}`);
      const evidence: ActionEvidence = { selector: action.selector, backendNodeId: cur.backendNodeId, html: (cur.html || '').slice(0, 200), coords: cur.center };
      if (action.type === 'type') evidence.text = action.text;
      const decision = await this.opts.gate.decide({ actionKind: action.type, evidence });
      if (decision.decision !== 'approve') return fail(`gate denied: ${decision.reason}`);
      const token = this.opts.tokens.mint({
        actionKind: action.type, selector: action.selector, backendNodeId: cur.backendNodeId, evidence,
        ...(action.type === 'type' ? { text: action.text } : {}),
      });
      return { id, __broker: 'mintToken', ok: true, token, coords: cur.center, backendNodeId: cur.backendNodeId, evidence };
    }

    return fail(`unsupported action type: ${action.type}`);
  }

  // ── capture — BROWSER-CONTROL T1.1 ────────────────────────────────────────────────
  // Persist a minted credential WITHOUT the secret ever returning to the agent. The agent
  // says only WHERE the credential is ({selector}) + what kind to bind it as; the broker:
  //   1. gates it as a CONSEQUENTIAL action ('capture' → attended-only, host-side policy),
  //      over MINIMAL evidence (selector only — never the value, which is the secret);
  //   2. reads the field value via a privileged, node-scoped CDP read (the agent can never
  //      do this — Runtime.* is classified `dangerous` and rejected for agent traffic);
  //   3. hands the secret to the out-of-band sink (→ runtime-api → workspaces-api vault).
  // The reply carries ONLY a coarse status (ok + bindingId, or a reason). The secret is
  // never in the reply and is never logged. This is the one place the broker reads a value
  // the agent must not see, which is exactly why it leaves on the sink, not the RPC.
  private async _capture(msg: BrokerMessage): Promise<unknown> {
    const { id } = msg;
    const fail = (reason: string): unknown => ({ id, __broker: 'capture', ok: false, error: reason });
    const selector = msg.action?.selector;
    const kind = msg.kind;
    const authMode = msg.authMode ?? 'api_key';
    if (!selector) return fail('capture requires action.{selector}');
    if (!kind) return fail('capture requires {kind} (the connector to bind the secret as)');
    if (!this.opts.sink) return fail('capture sink not configured (no runtime-api capture URL)');

    // Gate over selector-only evidence — the field value (the secret) is NEVER sent to the
    // gate (it is logged host-side). 'capture' is consequential → attended-only, fail-closed.
    const evidence: ActionEvidence = { selector };
    const decision = await this.opts.gate.decide({ actionKind: 'capture', evidence });
    if (decision.decision !== 'approve') return fail(`gate denied: ${decision.reason}`);

    const secret = await this._captureValue(selector).catch(() => null);
    if (!secret) return fail('no value found at selector');

    const result = await this.opts.sink.send({ kind, authMode, secret, evidence });
    if (!result.ok) return { id, __broker: 'capture', ok: false, error: result.reason ?? 'capture rejected' };
    return { id, __broker: 'capture', ok: true, kind, bindingId: result.bindingId };
  }

  /** Privileged, node-scoped value read for capture. Resolves the selector to a remote
   *  object and reads its value with a FIXED extraction function — the agent cannot
   *  influence the function body, and the result leaves only via the sink. The returned
   *  string is the secret: callers must route it out-of-band, never log it, never reply it. */
  private async _captureValue(selector: string): Promise<string | null> {
    const doc = await this.cdp.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 0 });
    const q = await this.cdp.send<{ nodeId?: number }>('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
    if (!q.nodeId) return null;
    const resolved = await this.cdp.send<{ object?: { objectId?: string } }>('DOM.resolveNode', { nodeId: q.nodeId });
    const objectId = resolved.object?.objectId;
    if (!objectId) return null;
    const r = await this.cdp.send<{ result?: { value?: unknown } }>('Runtime.callFunctionOn', {
      objectId,
      // Read the live value (input.value), falling back to text content / the value attribute.
      functionDeclaration:
        'function(){ var v = (this && (this.value != null ? this.value : (this.textContent != null ? this.textContent : (this.getAttribute ? this.getAttribute("value") : null)))); return v == null ? "" : String(v); }',
      returnByValue: true,
    });
    const val = r.result?.value;
    if (typeof val !== 'string') return null;
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private async _resolve(selector: string): Promise<ResolvedNode | null> {
    const doc = await this.cdp.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 0 });
    const q = await this.cdp.send<{ nodeId?: number }>('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
    if (!q.nodeId) return null;
    const desc = await this.cdp.send<{ node: { backendNodeId: number } }>('DOM.describeNode', { nodeId: q.nodeId });
    const box = await this.cdp.send<{ model: { content: number[] } }>('DOM.getBoxModel', { nodeId: q.nodeId });
    let html = '';
    try { html = (await this.cdp.send<{ outerHTML: string }>('DOM.getOuterHTML', { nodeId: q.nodeId })).outerHTML; } catch { /* optional */ }
    return {
      nodeId: q.nodeId,
      backendNodeId: desc.node.backendNodeId,
      contentQuad: box.model.content,
      center: quadCenter(box.model.content),
      html,
    };
  }

  /** Resolve by backendNodeId — the stable node handle a snapshot ref carries. STRONGER TOCTOU
   *  than a selector: the handle IS the node, so it can't re-resolve to a different element; if
   *  the node was removed, getBoxModel throws and the caller reports approved-element-gone. */
  private async _resolveByBackend(backendNodeId: number): Promise<ResolvedNode | null> {
    const box = await this.cdp.send<{ model: { content: number[] } }>('DOM.getBoxModel', { backendNodeId });
    let html = '';
    try { html = (await this.cdp.send<{ outerHTML: string }>('DOM.getOuterHTML', { backendNodeId })).outerHTML; } catch { /* optional */ }
    return {
      nodeId: 0, // unused on the backendNodeId path
      backendNodeId,
      contentQuad: box.model.content,
      center: quadCenter(box.model.content),
      html,
    };
  }

  /** Re-resolve a token's bound node the same way it was minted (ref or selector) — used at
   *  dispatch time for the TOCTOU re-check. */
  private _resolveRec(rec: { selector?: string; backendNodeId?: number }): Promise<ResolvedNode | null> {
    if (typeof rec.backendNodeId === 'number' && !rec.selector) return this._resolveByBackend(rec.backendNodeId);
    return this._resolve(rec.selector ?? '');
  }
}

// Strip cookie-bearing fields from a forwarded CDP event. Network.requestWillBeSentExtraInfo /
// responseReceivedExtraInfo carry raw Cookie / Set-Cookie request/response headers plus an
// `associatedCookies` array — the cookie-exfiltration surface this relay must never expose to an
// agent. We blank those fields (and any header keyed cookie/set-cookie, case-insensitively) while
// preserving the rest of the event shape. Returns the input untouched for non-cookie events.
function redactCookieEvent(msg: CdpEvent): CdpEvent {
  const method = msg.method;
  if (method !== 'Network.requestWillBeSentExtraInfo' && method !== 'Network.responseReceivedExtraInfo') {
    return msg;
  }
  const params = msg.params;
  if (!params || typeof params !== 'object') return msg;
  const p = { ...(params as Record<string, unknown>) };
  delete p.associatedCookies;
  if (p.headers && typeof p.headers === 'object') {
    const headers: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(p.headers as Record<string, unknown>)) {
      const lk = k.toLowerCase();
      if (lk === 'cookie' || lk === 'set-cookie') continue;
      headers[k] = v;
    }
    p.headers = headers;
  }
  return { ...msg, params: p };
}

function quadCenter(q: number[]): { x: number; y: number } {
  return { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4 };
}

function pointInQuad(x: number, y: number, q: number[]): boolean {
  const xs = [q[0], q[2], q[4], q[6]];
  const ys = [q[1], q[3], q[5], q[7]];
  return x >= Math.min(...xs) && x <= Math.max(...xs) && y >= Math.min(...ys) && y <= Math.max(...ys);
}
