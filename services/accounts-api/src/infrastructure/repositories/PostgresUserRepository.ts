// 🟡 INFRASTRUCTURE LAYER - PostgreSQL User Repository Implementation

import { User, UserId, Email } from '@domain/entities/User';
import { UserRepository } from '@domain/repositories/UserRepository';
import { Database, QueryResult, invalidatePrincipalCache } from '@nomik/platform';
import type { Logger } from 'winston';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';

// At-rest protection for the single-use email-verification / password-reset
// tokens (mirrors PostgresSessionRepository.hashToken). The raw token is still
// what's emailed to the user; only the column value is the SHA-256 digest, so a
// DB read (backup leak, SQLi) can't be replayed against the confirm/reset
// endpoints. The plaintext is hashed before INSERT/UPDATE and before the WHERE
// lookup, so single-use + TTL semantics are unchanged.
function hashSecurityToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  display_name: string;
  avatar_url: string | null;
  role: 'user' | 'admin' | 'moderator';
  created_at: string;
  updated_at: string;
  last_login_at: string | null;
  is_active: boolean;
  is_email_verified: boolean;
  email_verification_token: string | null;
  email_verification_expires_at: string | null;
  password_reset_token: string | null;
  password_reset_expires_at: string | null;
  login_attempts: number;
  locked_until: string | null;
  metadata: any;
}

export class PostgresUserRepository implements UserRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  async create(userData: {
    email: string;
    password: string;
    displayName: string;
  }): Promise<User> {
    try {
      // Hash password
      const saltRounds = 12;
      const passwordHash = await bcrypt.hash(userData.password, saltRounds);

      const query = `
        INSERT INTO auth.users (
          email,
          password_hash,
          display_name,
          created_at,
          updated_at
        )
        VALUES ($1, $2, $3, NOW(), NOW())
        RETURNING
          id, email, display_name, avatar_url, role, created_at, updated_at,
          is_active, is_email_verified, last_login_at,
          login_attempts, locked_until, metadata
      `;

      const result: QueryResult<UserRow> = await this.db.query(query, [
        userData.email,
        passwordHash,
        userData.displayName
      ]);

      if (result.rowCount === 0) {
        throw new Error('Failed to create user');
      }

      const userRow = result.rows[0];
      return this.mapRowToUser(userRow);

    } catch (error: any) {
      this.logger.error('Failed to create user', {
        email: userData.email,
        error: error.message,
        code: error.code
      });

      if (error.code === 'DUPLICATE_KEY_ERROR') {
        const duplicateError = new Error('User with this email already exists');
        (duplicateError as any).code = 'EMAIL_EXISTS';
        (duplicateError as any).email = userData.email;
        throw duplicateError;
      }

      throw error;
    }
  }

  /** WS-SSO-V1 §3.5 — INSERT a user with no password (passwordHash=''); the
   *  IdP is the auth method. Caller (HandleCallbackUseCase) sets
   *  emailVerified directly from the IdP's signal. Throws EMAIL_EXISTS on
   *  unique-violation so the caller can fall back to auto-link. */
  async createSsoUser(input: {
    email: string;
    displayName: string;
    emailVerified: boolean;
    avatarUrl: string | null;
  }): Promise<User> {
    try {
      const result: QueryResult<UserRow> = await this.db.query(
        `INSERT INTO auth.users
           (email, password_hash, display_name, avatar_url, is_email_verified, created_at, updated_at)
         VALUES ($1, '', $2, $3, $4, NOW(), NOW())
         RETURNING id, email, display_name, avatar_url, role, created_at, updated_at,
                   is_active, is_email_verified, last_login_at,
                   login_attempts, locked_until, metadata`,
        [input.email, input.displayName, input.avatarUrl, input.emailVerified],
      );
      if (result.rowCount === 0) throw new Error('Failed to create SSO user');
      return this.mapRowToUser(result.rows[0]);
    } catch (error: any) {
      if (error.code === 'DUPLICATE_KEY_ERROR' || error.code === '23505') {
        const e = new Error('User with this email already exists');
        (e as any).code = 'EMAIL_EXISTS';
        throw e;
      }
      this.logger.error('Failed to create SSO user', {
        email: input.email,
        error: error.message,
        code: error.code,
      });
      throw error;
    }
  }

  async findById(id: string): Promise<User | null> {
    try {
      const query = `
        SELECT
          id, email, password_hash, display_name, avatar_url, role, created_at, updated_at,
          last_login_at, is_active, is_email_verified, email_verification_token,
          email_verification_expires_at, password_reset_token, password_reset_expires_at,
          login_attempts, locked_until, metadata
        FROM auth.users
        WHERE id = $1 AND is_active = true
      `;

      const result: QueryResult<UserRow> = await this.db.query(query, [id]);

      if (result.rowCount === 0) {
        return null;
      }

      return this.mapRowToUser(result.rows[0]);

    } catch (error: any) {
      this.logger.error('Failed to find user by ID', {
        userId: id,
        error: error.message
      });
      throw error;
    }
  }

  async findByEmail(email: string): Promise<User | null> {
    try {
      const query = `
        SELECT
          id, email, password_hash, display_name, avatar_url, role, created_at, updated_at,
          last_login_at, is_active, is_email_verified, email_verification_token,
          email_verification_expires_at, password_reset_token, password_reset_expires_at,
          login_attempts, locked_until, metadata
        FROM auth.users
        WHERE email = $1
      `;

      const result: QueryResult<UserRow> = await this.db.query(query, [email]);

      if (result.rowCount === 0) {
        return null;
      }

      return this.mapRowToUser(result.rows[0]);

    } catch (error: any) {
      this.logger.error('Failed to find user by email', {
        email,
        error: error.message
      });
      throw error;
    }
  }

  // Lookup that ignores is_active. Backoffice user.unblock starts from a
  // deactivated row, which findById hides; this is the operator-side door.
  async findByIdAny(id: string): Promise<User | null> {
    const result: QueryResult<UserRow> = await this.db.query(
      `SELECT
         id, email, password_hash, display_name, avatar_url, role, created_at, updated_at,
         last_login_at, is_active, is_email_verified, email_verification_token,
         email_verification_expires_at, password_reset_token, password_reset_expires_at,
         login_attempts, locked_until, metadata
       FROM auth.users
       WHERE id = $1`,
      [id]
    );
    if (result.rowCount === 0) return null;
    return this.mapRowToUser(result.rows[0]);
  }

  // Toggle is_active. Mirrors delete()'s cache invalidation so the
  // principal-by-userId cache (TTL 5m) doesn't keep a blocked operator
  // authenticated until expiry — every *-api drops the row on the
  // authz-invalidate fan-out.
  async setActive(id: string, isActive: boolean): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE auth.users SET is_active = $1, updated_at = NOW() WHERE id = $2`,
      [isActive, id]
    );
    if (result.rowCount > 0) {
      invalidatePrincipalCache(id);
      this.db.notifyAuthzInvalidate?.('principal', { userId: id });
    }
    return result.rowCount > 0;
  }

  async update(id: string, updates: Partial<{
    displayName: string;
    avatarUrl: string | null;
    lastLoginAt: Date;
    isEmailVerified: boolean;
    loginAttempts: number;
    lockedUntil: Date | null;
  }>): Promise<User> {
    try {
      const setClause: string[] = [];
      const values: any[] = [];
      let paramIndex = 1;

      if (updates.displayName !== undefined) {
        setClause.push(`display_name = $${paramIndex++}`);
        values.push(updates.displayName);
      }

      if (updates.avatarUrl !== undefined) {
        setClause.push(`avatar_url = $${paramIndex++}`);
        values.push(updates.avatarUrl);
      }

      if (updates.lastLoginAt !== undefined) {
        setClause.push(`last_login_at = $${paramIndex++}`);
        values.push(updates.lastLoginAt);
      }

      if (updates.isEmailVerified !== undefined) {
        setClause.push(`is_email_verified = $${paramIndex++}`);
        values.push(updates.isEmailVerified);
      }

      if (updates.loginAttempts !== undefined) {
        setClause.push(`login_attempts = $${paramIndex++}`);
        values.push(updates.loginAttempts);
      }

      if (updates.lockedUntil !== undefined) {
        setClause.push(`locked_until = $${paramIndex++}`);
        values.push(updates.lockedUntil);
      }

      setClause.push(`updated_at = NOW()`);
      values.push(id);

      const query = `
        UPDATE auth.users
        SET ${setClause.join(', ')}
        WHERE id = $${paramIndex}
        RETURNING
          id, email, display_name, avatar_url, role, created_at, updated_at,
          last_login_at, is_active, is_email_verified,
          login_attempts, locked_until, metadata
      `;

      const result: QueryResult<UserRow> = await this.db.query(query, values);

      if (result.rowCount === 0) {
        throw new Error('User not found or update failed');
      }

      // Keep the unified-identity mirror in sync: the human's display name also lives on
      // identity.principals (WS-ISO), read by runtime-api to label chat senders. Without this the
      // mirror drifts after a rename — the backfill copies once, but edits never propagated. Scoped
      // to the human principal; a no-op (0 rows) if the principal row doesn't exist yet.
      if (updates.displayName !== undefined) {
        await this.db.query(
          `UPDATE identity.principals SET display_name = $1 WHERE user_id = $2 AND type = 'human'`,
          [updates.displayName, id]
        );
      }

      return this.mapRowToUser(result.rows[0]);

    } catch (error: any) {
      this.logger.error('Failed to update user', {
        userId: id,
        updates,
        error: error.message
      });
      throw error;
    }
  }

  async verifyPassword(user: User, password: string): Promise<boolean> {
    try {
      const query = `
        SELECT password_hash
        FROM auth.users
        WHERE id = $1
      `;

      const result = await this.db.query(query, [user.id]);

      if (result.rowCount === 0) {
        return false;
      }

      const passwordHash = result.rows[0].password_hash;
      return await bcrypt.compare(password, passwordHash);

    } catch (error: any) {
      this.logger.error('Failed to verify password', {
        userId: user.id,
        error: error.message
      });
      return false;
    }
  }

  async hasPassword(userId: string): Promise<boolean> {
    const result = await this.db.query<{ has_password: boolean }>(
      `SELECT COALESCE(password_hash, '') <> '' AS has_password
         FROM auth.users WHERE id = $1`,
      [userId],
    );
    return result.rows[0]?.has_password === true;
  }

  async delete(id: string): Promise<boolean> {
    try {
      const query = `
        UPDATE auth.users
        SET is_active = false, updated_at = NOW()
        WHERE id = $1
      `;

      const result = await this.db.query(query, [id]);
      if (result.rowCount > 0) {
        // The principal-by-userId cache holds `{id, type, userId}` with no
        // is_active field, so a deactivated user keeps authing at the authz
        // layer for the full 5-min TTL otherwise. Invalidate locally + publish
        // a fleet-wide event so every *-api drops the cached row immediately.
        invalidatePrincipalCache(id);
        this.db.notifyAuthzInvalidate?.('principal', { userId: id });
      }
      return result.rowCount > 0;

    } catch (error: any) {
      this.logger.error('Failed to delete user', {
        userId: id,
        error: error.message
      });
      throw error;
    }
  }

  async setEmailVerificationToken(
    userId: string,
    token: string,
    expiresAt: Date
  ): Promise<void> {
    const result = await this.db.query(
      `UPDATE auth.users
       SET email_verification_token = $1,
           email_verification_expires_at = $2,
           updated_at = NOW()
       WHERE id = $3 AND is_active = true`,
      [hashSecurityToken(token), expiresAt, userId]
    );
    if (result.rowCount === 0) {
      throw new Error('User not found or inactive');
    }
  }

  async confirmEmailVerification(token: string): Promise<User | null> {
    const result: QueryResult<UserRow> = await this.db.query(
      `UPDATE auth.users
       SET is_email_verified = true,
           email_verification_token = NULL,
           email_verification_expires_at = NULL,
           updated_at = NOW()
       WHERE email_verification_token = $1
         AND email_verification_expires_at > NOW()
         AND is_active = true
       RETURNING
         id, email, display_name, role, created_at, updated_at,
         last_login_at, is_active, is_email_verified,
         login_attempts, locked_until, metadata`,
      [hashSecurityToken(token)]
    );
    if (result.rowCount === 0) return null;
    return this.mapRowToUser(result.rows[0]);
  }

  async setPasswordResetToken(
    userId: string,
    token: string,
    expiresAt: Date
  ): Promise<void> {
    const result = await this.db.query(
      `UPDATE auth.users
       SET password_reset_token = $1,
           password_reset_expires_at = $2,
           updated_at = NOW()
       WHERE id = $3 AND is_active = true`,
      [hashSecurityToken(token), expiresAt, userId]
    );
    if (result.rowCount === 0) {
      throw new Error('User not found or inactive');
    }
  }

  // Authenticated password change (G-SM-12). Sets a new hash for a known user id;
  // the caller (AuthController.changePassword) has already verified the current
  // password and revokes every session afterwards (RFC 9700: a credential change
  // tears down all tokens).
  async updatePassword(userId: string, newPassword: string): Promise<void> {
    const saltRounds = 12;
    const passwordHash = await bcrypt.hash(newPassword, saltRounds);
    const result = await this.db.query(
      `UPDATE auth.users SET password_hash = $1, updated_at = NOW() WHERE id = $2 AND is_active = true`,
      [passwordHash, userId]
    );
    if (result.rowCount === 0) throw new Error('User not found or inactive');
  }

  async resetPasswordWithToken(token: string, newPassword: string): Promise<User | null> {
    const saltRounds = 12;
    const passwordHash = await bcrypt.hash(newPassword, saltRounds);
    const result: QueryResult<UserRow> = await this.db.query(
      `UPDATE auth.users
       SET password_hash = $1,
           password_reset_token = NULL,
           password_reset_expires_at = NULL,
           login_attempts = 0,
           locked_until = NULL,
           updated_at = NOW()
       WHERE password_reset_token = $2
         AND password_reset_expires_at > NOW()
         AND is_active = true
       RETURNING
         id, email, display_name, role, created_at, updated_at,
         last_login_at, is_active, is_email_verified,
         login_attempts, locked_until, metadata`,
      [passwordHash, hashSecurityToken(token)]
    );
    if (result.rowCount === 0) return null;
    return this.mapRowToUser(result.rows[0]);
  }

  // Operator forensic action (BACKOFFICE.md §5.10 user.token_expire) — clear
  // a leaked-but-unused verification/reset token. WHERE requires a live token
  // so the rowCount distinguishes "expired" from "nothing to expire".
  async expireSecurityToken(
    userId: string,
    kind: 'email_verification' | 'password_reset'
  ): Promise<boolean> {
    const cols =
      kind === 'email_verification'
        ? ['email_verification_token', 'email_verification_expires_at']
        : ['password_reset_token', 'password_reset_expires_at'];
    const result = await this.db.query(
      `UPDATE auth.users
       SET ${cols[0]} = NULL, ${cols[1]} = NULL, updated_at = NOW()
       WHERE id = $1 AND ${cols[0]} IS NOT NULL`,
      [userId]
    );
    return (result.rowCount ?? 0) > 0;
  }

  // GDPR identity-facet erase (BACKOFFICE-360 B6). Keeps the row (FKs), kills
  // every PII column + login path. Tombstone email is unique per user id; the
  // password becomes a real bcrypt hash of discarded random bytes so every
  // verify path stays well-formed yet unmatchable.
  async anonymize(userId: string): Promise<boolean> {
    const unmatchable = await bcrypt.hash(
      require('crypto').randomBytes(32).toString('hex'),
      12
    );
    const result = await this.db.query(
      `UPDATE auth.users
       SET email = 'erased-' || id || '@erased.invalid',
           display_name = 'Erased user',
           full_name = NULL,
           avatar_url = NULL,
           password_hash = $2,
           is_active = false,
           is_email_verified = false,
           email_verification_token = NULL,
           email_verification_expires_at = NULL,
           password_reset_token = NULL,
           password_reset_expires_at = NULL,
           github_id = NULL,
           metadata = '{}'::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [userId, unmatchable]
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Map database row to User entity
   */
  private mapRowToUser(row: UserRow): User {
    return new User({
      id: row.id as UserId,
      email: row.email as Email,
      displayName: row.display_name,
      avatarUrl: row.avatar_url ?? undefined,
      role: row.role,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
      lastLoginAt: row.last_login_at ? new Date(row.last_login_at) : undefined,
      isActive: row.is_active,
      emailVerified: row.is_email_verified,
      loginAttempts: row.login_attempts || 0,
      lockedUntil: row.locked_until ? new Date(row.locked_until) : undefined
    });
  }
}