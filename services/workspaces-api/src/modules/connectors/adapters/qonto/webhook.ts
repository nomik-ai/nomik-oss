// WS-CONNECTORS Phase E — Qonto inbound webhook stub.
//
// As of 2026-05, Qonto's public API does NOT expose inbound webhooks
// (transaction notifications etc. are only available via the operator's
// own polling of /transactions). This module ships the contract so the
// receiver-route dispatcher compiles uniformly across all kinds, but the
// verifier always returns false (no signature scheme to validate against)
// and the classifier always returns 'routine'.

import type { EventClass } from '@nomik/platform/events';

export function verifyQontoSignature(
  _rawBody: string | Buffer,
  _signatureHeader: string,
  _signingSecret: string,
): boolean {
  // No inbound webhook surface; refuse any incoming POST.
  return false;
}

export function classifyQontoEvent(_payload: Record<string, unknown>): { class: EventClass; reason: string } {
  return { class: 'routine', reason: 'qonto_inbound_not_supported' };
}
