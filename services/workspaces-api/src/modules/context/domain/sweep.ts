// 🟢 DOMAIN LAYER — B0 Context Genesis sweep: the value types (CONTEXT-GENESIS §3).
//
// Pure data shapes for the metadata-first onboarding sweep + its staged-scope policy. No I/O.
// The sweep emits SweepEvents progressively (the SSE/event seam) and never warehouses bodies —
// it holds a MAP (senders, message-id pointers), per §7.2 data minimization.

/** Full Google OAuth scope URLs the staged Gmail grant ladders through (CONTEXT-GENESIS §7.1). */
export const GMAIL_METADATA_SCOPE = 'https://www.googleapis.com/auth/gmail.metadata';
export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

/** One message's METADATA — headers only, never a body. `headers` keys are lower-cased. */
export interface MessageMeta {
  id: string;
  threadId: string;
  internalDate?: number;     // ms since epoch (Gmail internalDate)
  headers: Record<string, string>;
  snippet?: string;          // Gmail returns a short snippet even at metadata scope
}

/** Per-statement sensitivity tier (CONTEXT-MODEL D5) — drives the re-ask + the owner-only floor. */
import type { InboundTrust } from './Graph';

export type SweepSensitivity = 'normal' | 'financial' | 'personal' | 'sensitive';

/** A PROPOSED relational role — what a sender is TO the owner, from structural signals only.
 *  `personal` = a personal-provider individual; `customer` = you billed them (they pay YOU — directional,
 *  the wedge); `vendor` = a money-IN relationship (their invoices/receipts you pay); `bulk` =
 *  newsletters/notifications; `contact` = a business two-way relationship not yet split into
 *  customer/partner/supplier (that finer split needs the comprehension tier). Never auto-confirmed. */
export type RelationRole = 'personal' | 'customer' | 'vendor' | 'contact' | 'bulk';

/** A classified sender — the collapsed unit the sweep reasons about (thousands, not 184k msgs). */
export interface SenderProfile {
  email: string;
  emails: string[];          // merged alias addresses (entity resolution)
  domain: string;
  name: string;
  inbound: number;
  outbound: number;
  replied: boolean;          // did the owner reply → a real relationship
  bulk: boolean;             // List-Id / List-Unsubscribe present
  firstSeen: number;
  lastSeen: number;
  role: 'person' | 'organization' | 'bulk';
  bucket: 'personal' | 'business';
  sensitivity: SweepSensitivity;
  relationRole: RelationRole; // PROPOSED — what they are to you (personal/vendor/contact/bulk)
  trust: InboundTrust;        // verify-origin: DKIM/SPF/DMARC verdict (verified-sender/known/unverified/suspected-spoof)
  language?: string;          // detected dominant language (ISO 639-1-ish, or 'und') — cheap-tier
  human: boolean;
  noise: boolean;
  priority: number;          // deep-read ordering score
}

export type SweepEventType =
  | 'shape'               // Phase 0 — mailbox size
  | 'listing'             // Phase 1 — ids listed so far
  | 'snapshot'            // Phase 2 — a progressive classified-senders reveal
  | 'reading_bodies'      // Phase 3 — body-read started (readonly granted)
  | 'bodies'              // Phase 3 — body-read progress
  | 'escalation_required' // staged scope — a wider grant must be re-asked before proceeding
  | 'saved'               // the resolved graph is PERSISTED (durable) — after the first window, before widening
  | 'widening'            // Phase 4 — a wider time window is being swept
  | 'comprehended'        // Phase 5 — the frontier read of the distilled few projected facts onto the graph
  | 'done'                // terminal — final classified set
  | 'error';

/** A progressive sweep event. `type` + `ms` (elapsed) are always present; the rest is per-type
 *  payload (kept loose, like the POC's onEvent, so the SSE seam forwards it verbatim). */
export interface SweepEvent {
  type: SweepEventType;
  ms: number;
  [k: string]: unknown;
}

/** A staged-scope re-ask. `deep-read` = the general metadata→readonly ask (no bodies without it);
 *  `sensitive` = an additional re-ask before deep-reading a personal/sensitive thread (§7.1). */
export interface EscalationRequest {
  reason: 'deep-read' | 'sensitive';
  scope: string;                 // the scope being requested (e.g. gmail.readonly)
  sensitivity?: SweepSensitivity;
  sender?: string;               // the sender whose body triggered a `sensitive` re-ask
}

export interface SweepSummary {
  email: string;
  messages: number;              // mailbox total (from the shape pass)
  fetched: number;               // metadata messages actually fetched
  totalSenders: number;
  senders: SenderProfile[];
  myName: string;                // owner display name (for the genesis-persist DiscoverInput)
  metas: MessageMeta[];          // swept message metadata — the genesis-persist producer's raw material
  ttfr: number;                  // time-to-first-reveal (ms)
  bodiesRead: number;            // FULL bodies actually read (0 at metadata scope — the §7.2 floor)
  escalations: EscalationRequest[];
}
