// 🟡 INFRASTRUCTURE LAYER — PostgreSQL external_identities repository.

import { ExternalIdentity, ExternalIdentityId, ProviderKind } from '@domain/entities/ExternalIdentity';
import type { UserId } from '@domain/entities/User';
import type {
  CreateExternalIdentityInput,
  ExternalIdentityRepository,
} from '@domain/repositories/ExternalIdentityRepository';
import { Database, QueryResult } from '@nomik/platform';
import type { Logger } from 'winston';

interface ExternalIdentityRow {
  id: string;
  user_id: string;
  provider: ProviderKind;
  provider_subject: string;
  email_at_link: string | null;
  display_name: string | null;
  avatar_url: string | null;
  raw_claims: Record<string, unknown>;
  linked_at: string;
  last_login_at: string | null;
}

const COLUMNS = `
  id, user_id, provider, provider_subject, email_at_link,
  display_name, avatar_url, raw_claims, linked_at, last_login_at
`;

export class PostgresExternalIdentityRepository implements ExternalIdentityRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
  ) {}

  async findByProviderSubject(
    provider: ProviderKind,
    subject: string,
  ): Promise<ExternalIdentity | null> {
    const result: QueryResult<ExternalIdentityRow> = await this.db.query(
      `SELECT ${COLUMNS}
         FROM auth.external_identities
        WHERE provider = $1 AND provider_subject = $2`,
      [provider, subject],
    );
    return result.rowCount && result.rowCount > 0 ? this.mapRow(result.rows[0]) : null;
  }

  async findByUserId(userId: UserId): Promise<ExternalIdentity[]> {
    const result: QueryResult<ExternalIdentityRow> = await this.db.query(
      `SELECT ${COLUMNS}
         FROM auth.external_identities
        WHERE user_id = $1
        ORDER BY linked_at ASC`,
      [userId],
    );
    return result.rows.map((r) => this.mapRow(r));
  }

  async findById(id: ExternalIdentityId): Promise<ExternalIdentity | null> {
    const result: QueryResult<ExternalIdentityRow> = await this.db.query(
      `SELECT ${COLUMNS}
         FROM auth.external_identities
        WHERE id = $1`,
      [id],
    );
    return result.rowCount && result.rowCount > 0 ? this.mapRow(result.rows[0]) : null;
  }

  async create(input: CreateExternalIdentityInput): Promise<ExternalIdentity> {
    try {
      const result: QueryResult<ExternalIdentityRow> = await this.db.query(
        `INSERT INTO auth.external_identities
           (user_id, provider, provider_subject, email_at_link, display_name, avatar_url, raw_claims)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
         RETURNING ${COLUMNS}`,
        [
          input.userId,
          input.provider,
          input.providerSubject,
          input.emailAtLink,
          input.displayName,
          input.avatarUrl,
          JSON.stringify(input.rawClaims ?? {}),
        ],
      );
      return this.mapRow(result.rows[0]);
    } catch (err: any) {
      // pg unique_violation OR Database.mapDatabaseError-flattened code.
      if (err?.code === '23505' || err?.code === 'DUPLICATE_KEY_ERROR') {
        const e = new Error('External identity already linked');
        (e as any).code = 'PROVIDER_ALREADY_LINKED';
        throw e;
      }
      this.logger.error('external_identities insert failed', {
        provider: input.provider,
        error: err?.message,
        code: err?.code,
      });
      throw err;
    }
  }

  async touchLastLogin(id: ExternalIdentityId): Promise<void> {
    await this.db.query(
      `UPDATE auth.external_identities SET last_login_at = now() WHERE id = $1`,
      [id],
    );
  }

  async delete(id: ExternalIdentityId, userId: UserId): Promise<boolean> {
    // user_id in the WHERE clause so a leaked id can't be unlinked from a
    // different account — defense in depth above the controller's principal
    // check.
    const result = await this.db.query(
      `DELETE FROM auth.external_identities WHERE id = $1 AND user_id = $2`,
      [id, userId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  private mapRow(row: ExternalIdentityRow): ExternalIdentity {
    return new ExternalIdentity({
      id: row.id as ExternalIdentityId,
      userId: row.user_id as UserId,
      provider: row.provider,
      providerSubject: row.provider_subject,
      emailAtLink: row.email_at_link,
      displayName: row.display_name,
      avatarUrl: row.avatar_url,
      rawClaims: row.raw_claims ?? {},
      linkedAt: new Date(row.linked_at),
      lastLoginAt: row.last_login_at ? new Date(row.last_login_at) : null,
    });
  }
}
