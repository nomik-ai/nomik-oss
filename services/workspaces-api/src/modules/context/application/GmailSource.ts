// 🔵 APPLICATION LAYER — B0 Context Genesis: the Gmail read PORT (CONTEXT-GENESIS §3 / §7.1).
//
// The sweep job depends on THIS interface, never on googleapis or a binding directly — so it is
// fully unit-testable with a fake (the 100k-message gate fixture) and the real implementation
// (`infrastructure/GmailConnectorSource`) is swappable. The port is the staged-scope boundary:
// `grantedScopes()` is the truth the job clamps against, and `getBody` MUST throw
// `ScopeEscalationRequired` if the source lacks `gmail.readonly` — a body can never be read on a
// metadata-only grant, by construction (the §7.2 "map, not a copy" floor enforced at the seam).

import type { MessageMeta } from '../domain/sweep';

export interface GmailProfile {
  emailAddress: string;
  messagesTotal: number;
  threadsTotal: number;
}

export interface MessageIdPage {
  ids: string[];
  nextPageToken?: string;
}

/** Thrown by `getBody` (or any privileged read) when the binding's scope is insufficient. The
 *  job catches it, emits an `escalation_required` event, and proceeds without the body. */
export class ScopeEscalationRequired extends Error {
  constructor(public readonly scope: string) {
    super(`scope escalation required: ${scope}`);
    this.name = 'ScopeEscalationRequired';
  }
}

export interface GmailSource {
  /** The full OAuth scopes the binding actually holds (from the binding's `installed_for`). */
  grantedScopes(): readonly string[];
  /** Phase 0 — mailbox size (users.getProfile). */
  getProfile(): Promise<GmailProfile>;
  /** Phase 1 — list message ids for a window (metadata scope can list, never read bodies). */
  listMessageIds(opts: { query?: string; pageSize?: number; pageToken?: string }): Promise<MessageIdPage>;
  /** Phase 1 — headers only, batched. NEVER returns a body. */
  getMetadata(ids: readonly string[]): Promise<MessageMeta[]>;
  /** Phase 3 — a FULL body for one message. MUST throw ScopeEscalationRequired without readonly. */
  getBody(id: string): Promise<string>;
}
