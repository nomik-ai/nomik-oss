// 🟢 DOMAIN — push-device registry port. Implemented by Postgres (infra).
//
// register is an UPSERT on (user_id, endpoint) so a re-subscribe on the same
// browser refreshes the keys + un-revokes rather than piling up rows. The
// delivery path reads `listLiveForUser`, then reports back per-device outcomes
// (markSuccess / revoke) so dead subscriptions self-prune.

import type { PushDevice, RegisterPushDeviceInput } from '../entities/PushDevice';

export interface PushDeviceRepository {
  /** Idempotent upsert keyed by (user_id, endpoint). Re-subscribe refreshes keys
   *  + clears any prior revoke/failure state. */
  register(input: RegisterPushDeviceInput): Promise<PushDevice>;

  /** All non-revoked devices for a user — the delivery fan-out set. */
  listLiveForUser(userId: string): Promise<PushDevice[]>;

  /** Owner-facing list (includes revoked=false only; newest first). */
  listForUser(userId: string): Promise<PushDevice[]>;

  /** Remove (hard-delete) one device the caller owns. Returns false if not theirs. */
  removeOwned(userId: string, id: string): Promise<boolean>;

  /** Remove by endpoint (used when the browser unsubscribes — it knows its
   *  endpoint, not the row id). Scoped to the owner. */
  removeOwnedByEndpoint(userId: string, endpoint: string): Promise<boolean>;

  /** Delivery succeeded — stamp last_success_at + zero the failure counter. */
  markSuccess(id: string): Promise<void>;

  /** Transient delivery failure — bump the counter; returns the new count so the
   *  caller can revoke after N consecutive failures. */
  markFailure(id: string): Promise<number>;

  /** Provider said the subscription is gone (404/410) — revoke so it drops out of
   *  the live set without losing the audit row. */
  revoke(id: string): Promise<void>;
}
