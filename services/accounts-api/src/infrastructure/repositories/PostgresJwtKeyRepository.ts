// 🟡 INFRASTRUCTURE LAYER - PR6 RS256 keyring repo (JWKS-backing).
//
// One row per RS256 keypair the issuer has ever held. At most ONE row has
// status='active' at any time (enforced by partial unique index from migration
// 005). The active key signs; previous keys are still valid for verify during
// rollover; retired keys are gone from the JWKS payload.
//
// Private PEMs are encrypted at rest via PR5 vault crypto; the AAD is the kid
// so a row copied to a different kid fails to decrypt.

import { Database } from '@nomik/platform';
import { decryptSecret, encryptSecret } from '@nomik/platform';
import type { Logger } from 'winston';
import type { JwtKeyRepository, JwtKeyRow, PublishableKey } from '@domain/repositories/JwtKeyRepository';

export class PostgresJwtKeyRepository implements JwtKeyRepository {
  constructor(private readonly db: Database, private readonly logger: Logger) {}

  /** Get the one active key — every minted token uses this row's private PEM
   *  and stamps `kid` in the JWS header. Throws if zero (caller should have
   *  seeded). */
  async getActive(): Promise<JwtKeyRow> {
    const result = await this.db.query<{
      id: string;
      kid: string;
      algorithm: string;
      public_key: string;
      private_key_ciphertext: string;
      status: 'active';
      created_at: Date;
      rotated_in_at: Date | null;
      retired_at: Date | null;
    }>(
      `SELECT id, kid, algorithm, public_key, private_key_ciphertext, status,
              created_at, rotated_in_at, retired_at
         FROM auth.jwt_keys
         WHERE status = 'active'
         LIMIT 1`,
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('auth.jwt_keys has no active row — accounts-api boot must seed one before minting tokens');
    }
    return {
      id: row.id,
      kid: row.kid,
      algorithm: row.algorithm,
      publicPem: row.public_key,
      privatePem: decryptSecret(row.private_key_ciphertext, row.kid),
      status: row.status,
      createdAt: row.created_at,
      rotatedInAt: row.rotated_in_at,
      retiredAt: row.retired_at,
    };
  }

  /** Every non-retired key (active + previous). Source of truth for the JWKS
   *  endpoint — verifiers fetch this list and match by kid. */
  async listPublishable(): Promise<PublishableKey[]> {
    const result = await this.db.query<{
      kid: string;
      algorithm: string;
      public_key: string;
      status: 'active' | 'previous';
    }>(
      `SELECT kid, algorithm, public_key, status
         FROM auth.jwt_keys
         WHERE status IN ('active', 'previous')
         ORDER BY status, created_at DESC`,
    );
    return result.rows.map((r) => ({
      kid: r.kid,
      algorithm: r.algorithm,
      publicPem: r.public_key,
      status: r.status,
    }));
  }

  /** First-boot seed: if no active row exists, insert one with the supplied
   *  PEMs. Returns the kid that's now active. Used by accounts-api boot to
   *  bring the existing static env-PEM into the keyring on the first run after
   *  migration 005 — no manual provisioning needed. Idempotent. */
  async seedActiveFromPem(kid: string, publicPem: string, privatePem: string): Promise<string> {
    if (!kid || !publicPem || !privatePem) {
      throw new Error('seedActiveFromPem requires kid + publicPem + privatePem');
    }
    const existing = await this.db.query<{ kid: string }>(
      `SELECT kid FROM auth.jwt_keys WHERE status = 'active' LIMIT 1`,
    );
    if (existing.rows[0]) {
      this.logger.info('auth.jwt_keys already has an active key — skipping seed', {
        existing_kid: existing.rows[0].kid,
      });
      return existing.rows[0].kid;
    }
    const ciphertext = encryptSecret(privatePem, kid);
    await this.db.query(
      `INSERT INTO auth.jwt_keys (kid, algorithm, public_key, private_key_ciphertext,
                                  status, rotated_in_at)
         VALUES ($1, 'RS256', $2, $3, 'active', now())`,
      [kid, publicPem, ciphertext],
    );
    this.logger.info('Seeded initial active RS256 key into auth.jwt_keys', { kid });
    return kid;
  }

  // Operator-initiated rotation (BACKOFFICE.md §5.10 jwt.key_rotate). One
  // transaction so the partial-unique "one active" index never sees two
  // active rows: retire any 'previous', demote 'active' → 'previous', insert
  // the new key as 'active'. Verify keeps working for in-flight tokens — the
  // demoted key stays in the JWKS payload until its tokens age out.
  async rotate(
    kid: string,
    publicPem: string,
    privatePem: string,
  ): Promise<{ previousKid: string | null; newKid: string }> {
    if (!kid || !publicPem || !privatePem) {
      throw new Error('rotate requires kid + publicPem + privatePem');
    }
    const ciphertext = encryptSecret(privatePem, kid);
    const previousKid = await this.db.transaction(async (client) => {
      await client.query(
        `UPDATE auth.jwt_keys SET status = 'retired', retired_at = now() WHERE status = 'previous'`,
      );
      const demoted = await client.query<{ kid: string }>(
        `UPDATE auth.jwt_keys SET status = 'previous' WHERE status = 'active' RETURNING kid`,
      );
      await client.query(
        `INSERT INTO auth.jwt_keys (kid, algorithm, public_key, private_key_ciphertext,
                                    status, rotated_in_at)
           VALUES ($1, 'RS256', $2, $3, 'active', now())`,
        [kid, publicPem, ciphertext],
      );
      return demoted.rows[0]?.kid ?? null;
    });
    this.logger.info('Rotated active RS256 signing key', { newKid: kid, previousKid });
    return { previousKid, newKid: kid };
  }
}
