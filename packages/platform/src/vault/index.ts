// WS-ISO PR5 — encryption-at-rest for per-workspace credential vault.
//
// AES-256-GCM (Node built-in crypto — no new deps), with workspaceId as Additional
// Authenticated Data (AAD): a ciphertext minted for workspace A cannot be decrypted
// under workspace B's context (tampering with the bound id makes auth tag verification
// fail), so even a hypothetical row-copy attack between tenants can't recover
// plaintext. Master key from PLATFORM_VAULT_KEY (32-byte base64); fails loud in prod
// when unset.
//
// Wire format (single base64 string, no version prefix needed yet):
//   iv (12 bytes) || authTag (16 bytes) || ciphertext

import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;

let cachedKey: Buffer | null = null;

// Resolve and cache the 32-byte master key from PLATFORM_VAULT_KEY (base64). In
// development we synthesize a stable 32-byte key from a known string if unset, so
// dev environments work without explicit configuration; production must set a real
// key (fails loud if NODE_ENV=production && unset).
function getMasterKey(): Buffer {
  if (cachedKey) return cachedKey;
  const raw = process.env.PLATFORM_VAULT_KEY;
  if (raw) {
    const buf = Buffer.from(raw, 'base64');
    if (buf.length !== KEY_LEN) {
      throw new Error(`PLATFORM_VAULT_KEY must decode to ${KEY_LEN} bytes (got ${buf.length})`);
    }
    cachedKey = buf;
    return buf;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('PLATFORM_VAULT_KEY is required in production (32-byte base64)');
  }
  // Dev fallback: deterministic synthesized key so dev round-trips work without config.
  cachedKey = Buffer.alloc(KEY_LEN, 'agentworkspace-dev-vault-key-do-not-use-in-prod-32b');
  return cachedKey;
}

// Encrypt a plaintext for a given workspace. The workspaceId becomes AAD so the
// resulting ciphertext is bound to that tenant — moving the row to another tenant
// makes decryption fail. Returns a single base64 wire string.
export function encryptSecret(plaintext: string, workspaceId: string): string {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, getMasterKey(), iv);
  cipher.setAAD(Buffer.from(workspaceId, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ct]).toString('base64');
}

/**
 * Dual-read decrypt: try each AAD candidate in order, returning the first that
 * authenticates. Enables a zero-downtime AAD migration — a caller passes
 * `[tightenedAad, legacyAad]` so already-re-encrypted AND not-yet-migrated ciphertexts
 * both decrypt (the auth tag simply fails on the wrong AAD, so we fall through). Throws
 * the last error if NONE verify (fail-closed, same as decryptSecret). Used by the
 * connector-credential AAD tightening (BROWSER-CONTROL PR6 / CPB F2a) — see
 * modules/connectors/vaultAad.ts.
 */
export function decryptSecretMulti(wire: string, aads: string[]): string {
  if (aads.length === 0) throw new Error('vault: decryptSecretMulti requires at least one AAD candidate');
  let lastErr: unknown;
  for (const aad of aads) {
    try {
      return decryptSecret(wire, aad);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('vault: decryptSecretMulti failed (no AAD candidate verified)');
}

export function decryptSecret(wire: string, workspaceId: string): string {
  const buf = Buffer.from(wire, 'base64');
  if (buf.length < IV_LEN + TAG_LEN + 1) {
    throw new Error('vault: ciphertext too short');
  }
  const iv = buf.subarray(0, IV_LEN);
  const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ct = buf.subarray(IV_LEN + TAG_LEN);
  const decipher = createDecipheriv(ALGO, getMasterKey(), iv);
  decipher.setAAD(Buffer.from(workspaceId, 'utf8'));
  decipher.setAuthTag(tag);
  // .final() throws if the auth tag (or AAD) doesn't verify — i.e. a cross-tenant
  // attempt to decrypt fails closed, not silently with garbage.
  const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  return pt.toString('utf8');
}
