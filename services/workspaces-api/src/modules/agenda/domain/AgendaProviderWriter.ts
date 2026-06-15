// 🟢 DOMAIN LAYER — Agenda A3 provider write-back port (AGENDA-SURFACE.md §3 + §4).
//
// The controller pushes a real provider calendar event (events.insert/patch/delete) through
// this port. The infrastructure impl rides the connector dispatch — the AUTHORITATIVE outbound
// Action Gate + the personal-binding scope check (CONNECTOR-PRINCIPAL-BINDING §7) — and mirrors
// the provider's response back into calendar_event so the write shows up instantly. Kept a domain
// port so the controller never imports the connector dispatcher (clean layering, ISP).

export interface ProviderWriteContext {
  readonly workspaceId: string;
  /** The principal raising the write (req.principal.id) — the gate's requesterId. */
  readonly principalId: string;
  readonly principalType: 'human' | 'agent';
  /** Server-trusted human-on-whose-behalf. Humans → self; agent → the threaded assertion or
   *  null. Null ⇒ personal bindings are unreachable (the dispatch scope check fails closed). */
  readonly actingPrincipalId: string | null;
  /** The provider calendar id — 'primary' or a calendar address. */
  readonly calendarId: string;
}

export interface ProviderEventSpec {
  readonly title: string;
  readonly startsAt: string | null;   // ISO — timed events
  readonly endsAt: string | null;
  readonly startsOn: string | null;   // YYYY-MM-DD — all-day events
  readonly allDay: boolean;
  readonly busy: boolean;
  readonly location?: string | null;
  readonly description?: string | null;
  readonly attendees: ReadonlyArray<string>;  // attendee emails (external → §4 gate escalation)
}

export interface ProviderWriteItem {
  readonly id: string;            // provider event id
  readonly icalUid: string | null;
  readonly title: string | null;
  readonly startsAt: string | null;
  readonly startsOn: string | null;
  readonly allDay: boolean;
}

/** Three terminal shapes the controller maps to HTTP:
 *  - `ok`    → 201/200 (+ the mirrored item; `item` is null for a delete with no provider body)
 *  - `pending` → 202 (held for human approval; the agent leaves the loop, the platform executes)
 *  - `error` → the mapped status (404/403/409/410/502 …) + the provider/dispatch detail */
export type ProviderWriteOutcome =
  | { readonly kind: 'ok'; readonly item: ProviderWriteItem | null }
  | { readonly kind: 'pending'; readonly approvalId: string | null }
  | { readonly kind: 'error'; readonly status: number; readonly code: string; readonly message: string };

export interface AgendaProviderWriter {
  createEvent(ctx: ProviderWriteContext, spec: ProviderEventSpec): Promise<ProviderWriteOutcome>;
  /** Move a provider event (events.patch start/end). Timed move; eventId is the provider id. */
  rescheduleEvent(ctx: ProviderWriteContext, eventId: string, startsAt: string, endsAt: string | null): Promise<ProviderWriteOutcome>;
  /** Delete a provider event (events.delete). The mirror tombstone reconciles on the next poll. */
  cancelEvent(ctx: ProviderWriteContext, eventId: string): Promise<ProviderWriteOutcome>;
}
