// Svix webhook signature verification. Resend (and several other ESPs that
// outsource their webhook layer to Svix) sends three headers:
//
//   svix-id        — unique message id
//   svix-timestamp — Unix seconds the message was minted (anti-replay)
//   svix-signature — one or more space-separated "v1,<base64-hmac>" tuples
//
// The signing input is exactly `${svix-id}.${svix-timestamp}.${rawBody}`,
// HMAC-SHA256'd with the webhook signing secret (which itself starts with
// `whsec_` — we strip that prefix before decoding). Multiple signatures can
// appear in one header during key rotation; any one matching is acceptance.
//
// We verify ourselves rather than adding the `svix` npm package because the
// crypto is trivial and this avoids pulling another dep into the platform.

import { createHmac, timingSafeEqual } from 'node:crypto';

export interface SvixVerifyInput {
  readonly id: string;
  readonly timestamp: string;
  readonly signature: string; // raw svix-signature header (may contain multiple)
  readonly rawBody: string | Buffer;
  readonly secret: string; // whsec_… or raw base64
  readonly toleranceSeconds?: number; // default 5 min — Svix's own default
}

export class SvixVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SvixVerificationError';
  }
}

function decodeSecret(secret: string): Buffer {
  const stripped = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret;
  return Buffer.from(stripped, 'base64');
}

export function verifySvixSignature(input: SvixVerifyInput): void {
  if (!input.id || !input.timestamp || !input.signature) {
    throw new SvixVerificationError('Missing svix-id, svix-timestamp, or svix-signature');
  }
  const tolerance = input.toleranceSeconds ?? 5 * 60;
  const ts = Number(input.timestamp);
  if (!Number.isFinite(ts)) throw new SvixVerificationError('Invalid svix-timestamp');
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > tolerance) {
    throw new SvixVerificationError(`svix-timestamp outside ${tolerance}s tolerance window`);
  }

  const bodyStr = typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf8');
  const signedPayload = `${input.id}.${input.timestamp}.${bodyStr}`;
  const expected = createHmac('sha256', decodeSecret(input.secret)).update(signedPayload).digest();

  // Header format: "v1,<sig> v1,<sig>" — split on space and accept any matching v1.
  const tuples = input.signature.split(' ');
  for (const tuple of tuples) {
    const [version, sig] = tuple.split(',');
    if (version !== 'v1' || !sig) continue;
    let provided: Buffer;
    try {
      provided = Buffer.from(sig, 'base64');
    } catch {
      continue;
    }
    if (provided.length === expected.length && timingSafeEqual(provided, expected)) return;
  }
  throw new SvixVerificationError('No valid signature in svix-signature header');
}
