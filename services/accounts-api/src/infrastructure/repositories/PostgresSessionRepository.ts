// 🟡 INFRASTRUCTURE LAYER - PostgreSQL Session Repository Implementation
// Real JWT refresh token management with database persistence

import { Database, QueryResult } from '@nomik/platform';
import type { Logger } from 'winston';
import crypto from 'crypto';

import type { SessionData, SessionRow, SessionRepository } from '@domain/repositories/SessionRepository';

// Columns selected for a full SessionRow — kept in one place so every lookup
// returns the same shape (incl. the family/rotation/absolute-cap fields).
const SESSION_COLUMNS = `
  id, user_id, token_hash, refresh_token_hash, expires_at,
  created_at, last_used_at, ip_address, user_agent,
  device_fingerprint, is_revoked, family_id, rotated_at, absolute_expires_at,
  client_id
`;

export class PostgresSessionRepository implements SessionRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  /**
   * Create a new session with hashed tokens
   */
  async create(sessionData: SessionData): Promise<string> {
    try {
      const tokenHash = this.hashToken(sessionData.accessToken);
      const refreshTokenHash = this.hashToken(sessionData.refreshToken);

      // family_id: COALESCE($8, gen_random_uuid()) — rotation passes the existing
      // family; login/register pass null and get a fresh one. absolute_expires_at
      // is the hard cap carried across rotations (defaults to this session's own
      // expiry when not supplied). client_id ($10) is the minting client's id —
      // REQUIRED (NOT NULL column, no DB default): the cookie flow stamps
      // 'web_bff', the OAuth public client stamps 'browser_extension'. Refresh
      // rotation pins the family to this id (RFC 9700 client-binding).
      const query = `
        INSERT INTO auth.sessions (
          user_id,
          token_hash,
          refresh_token_hash,
          expires_at,
          ip_address,
          user_agent,
          device_fingerprint,
          family_id,
          absolute_expires_at,
          client_id,
          created_at,
          last_used_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8, gen_random_uuid()), $9, $10, NOW(), NOW())
        RETURNING id
      `;

      const result: QueryResult<{ id: string }> = await this.db.query(query, [
        sessionData.userId,
        tokenHash,
        refreshTokenHash,
        sessionData.expiresAt.toISOString(),
        sessionData.ipAddress || null,
        sessionData.userAgent || null,
        sessionData.deviceFingerprint || null,
        sessionData.familyId || null,
        (sessionData.absoluteExpiresAt ?? sessionData.expiresAt).toISOString(),
        sessionData.clientId
      ]);

      if (result.rowCount === 0) {
        throw new Error('Failed to create session');
      }

      const sessionId = result.rows[0].id;

      this.logger.info('Session created successfully', {
        sessionId,
        userId: sessionData.userId,
        expiresAt: sessionData.expiresAt,
        ipAddress: sessionData.ipAddress
      });

      return sessionId;

    } catch (error: any) {
      this.logger.error('Failed to create session', {
        userId: sessionData.userId,
        error: error.message,
        code: error.code
      });
      throw error;
    }
  }

  /**
   * Find session by refresh token
   */
  async findByRefreshToken(refreshToken: string): Promise<SessionRow | null> {
    try {
      const refreshTokenHash = this.hashToken(refreshToken);

      const query = `
        SELECT ${SESSION_COLUMNS}
        FROM auth.sessions
        WHERE refresh_token_hash = $1
          AND is_revoked = false
          AND expires_at > NOW()
      `;

      const result: QueryResult<SessionRow> = await this.db.query(query, [refreshTokenHash]);

      if (result.rowCount === 0) {
        return null;
      }

      return result.rows[0];

    } catch (error: any) {
      this.logger.error('Failed to find session by refresh token', {
        error: error.message
      });
      throw error;
    }
  }

  /**
   * Find a session by refresh-token hash REGARDLESS of revoked/expiry state.
   * Reuse-detection (RFC 9700) needs to distinguish three cases the live lookup
   * collapses into "null": (a) truly unknown token, (b) already-rotated token
   * being replayed, (c) logout-revoked token. The caller inspects is_revoked +
   * rotated_at to decide between benign-retry, family-kill, and plain-reject.
   */
  async findByRefreshTokenAnyState(refreshToken: string): Promise<SessionRow | null> {
    const refreshTokenHash = this.hashToken(refreshToken);
    const result: QueryResult<SessionRow> = await this.db.query(
      `SELECT ${SESSION_COLUMNS} FROM auth.sessions WHERE refresh_token_hash = $1 LIMIT 1`,
      [refreshTokenHash]
    );
    return result.rows[0] ?? null;
  }

  /**
   * Find session by access token
   */
  async findByAccessToken(accessToken: string): Promise<SessionRow | null> {
    try {
      const tokenHash = this.hashToken(accessToken);

      const query = `
        SELECT ${SESSION_COLUMNS}
        FROM auth.sessions
        WHERE token_hash = $1
          AND is_revoked = false
          AND expires_at > NOW()
      `;

      const result: QueryResult<SessionRow> = await this.db.query(query, [tokenHash]);

      if (result.rowCount === 0) {
        return null;
      }

      return result.rows[0];

    } catch (error: any) {
      this.logger.error('Failed to find session by access token', {
        error: error.message
      });
      throw error;
    }
  }

  /**
   * Update session last used timestamp
   */
  async updateLastUsed(sessionId: string): Promise<void> {
    try {
      const query = `
        UPDATE auth.sessions
        SET last_used_at = NOW()
        WHERE id = $1 AND is_revoked = false
      `;

      await this.db.query(query, [sessionId]);

    } catch (error: any) {
      this.logger.error('Failed to update session last used', {
        sessionId,
        error: error.message
      });
      // Don't throw error for last used update failures
    }
  }

  /**
   * Revoke a specific session
   */
  async revokeSession(sessionId: string, rotated = false): Promise<void> {
    try {
      // `rotated` stamps rotated_at so reuse-detection can tell a rotation-revoked
      // token (replay = theft) from a logout-revoked one (replay = dead session).
      const query = rotated
        ? `UPDATE auth.sessions SET is_revoked = true, rotated_at = NOW() WHERE id = $1`
        : `UPDATE auth.sessions SET is_revoked = true WHERE id = $1`;

      const result = await this.db.query(query, [sessionId]);

      if (result.rowCount > 0) {
        this.logger.info('Session revoked successfully', { sessionId, rotated });
      }

    } catch (error: any) {
      this.logger.error('Failed to revoke session', {
        sessionId,
        error: error.message
      });
      throw error;
    }
  }

  /**
   * Revoke every still-live session in a family — the RFC 9700 reuse-detection
   * kill-switch. Returns the revoked rows so the caller fans their jtis to the
   * Redis denylist (same contract as revokeAllUserSessions).
   */
  async revokeFamily(familyId: string): Promise<Array<{ id: string; expiresAt: Date }>> {
    const result = await this.db.query<{ id: string; expires_at: string }>(
      `UPDATE auth.sessions
         SET is_revoked = true
       WHERE family_id = $1 AND is_revoked = false
       RETURNING id, expires_at`,
      [familyId]
    );
    const revoked = (result.rows ?? []).map((r) => ({ id: r.id, expiresAt: new Date(r.expires_at) }));
    this.logger.warn('Refresh-token family revoked (reuse detected)', { familyId, revokedCount: revoked.length });
    return revoked;
  }

  /**
   * Revoke all sessions for a user. Returns the revoked rows so the caller
   * (JwtTokenService.revokeAllUserTokens) can fan out to the WS11 denylist
   * — without that fan-out, OTHER services keep accepting these tokens until
   * expiry. RETURNING gives us {sessionId (=jti), expires_at} for the TTL clamp.
   */
  async revokeAllUserSessions(userId: string): Promise<Array<{ id: string; expiresAt: Date }>> {
    try {
      const query = `
        UPDATE auth.sessions
        SET is_revoked = true
        WHERE user_id = $1 AND is_revoked = false
        RETURNING id, expires_at
      `;

      const result = await this.db.query<{ id: string; expires_at: string }>(query, [userId]);
      const revoked = (result.rows ?? []).map((r) => ({ id: r.id, expiresAt: new Date(r.expires_at) }));

      this.logger.info('User sessions revoked', {
        userId,
        revokedCount: revoked.length
      });

      return revoked;

    } catch (error: any) {
      this.logger.error('Failed to revoke user sessions', {
        userId,
        error: error.message
      });
      throw error;
    }
  }

  /**
   * Probe whether a specific session is currently revoked. Used by
   * JwtTokenService.refreshTokens to detect the N3 race where a
   * concurrent logout-all's `UPDATE … WHERE is_revoked=false RETURNING id`
   * picked up the just-minted session and denylisted its jti before the
   * client could use the new tokens. Missing row counts as revoked
   * (defensive — only sessions we know to be live are treated as live).
   */
  async isRevoked(sessionId: string): Promise<boolean> {
    const result = await this.db.query<{ is_revoked: boolean }>(
      'SELECT is_revoked FROM auth.sessions WHERE id = $1',
      [sessionId]
    );
    if (!result.rows || result.rows.length === 0) return true;
    return result.rows[0].is_revoked === true;
  }

  /**
   * Clean up expired sessions
   */
  async cleanupExpiredSessions(): Promise<number> {
    try {
      const query = `
        DELETE FROM auth.sessions
        WHERE expires_at < NOW()
          OR (created_at < NOW() - INTERVAL '30 days' AND is_revoked = true)
      `;

      const result = await this.db.query(query);
      const deletedCount = result.rowCount || 0;

      if (deletedCount > 0) {
        this.logger.info('Expired sessions cleaned up', { deletedCount });
      }

      return deletedCount;

    } catch (error: any) {
      this.logger.error('Failed to cleanup expired sessions', {
        error: error.message
      });
      throw error;
    }
  }

  /**
   * Get all active sessions for a user
   */
  async getUserActiveSessions(userId: string): Promise<SessionRow[]> {
    try {
      const query = `
        SELECT ${SESSION_COLUMNS}
        FROM auth.sessions
        WHERE user_id = $1
          AND is_revoked = false
          AND expires_at > NOW()
        ORDER BY last_used_at DESC
      `;

      const result: QueryResult<SessionRow> = await this.db.query(query, [userId]);
      return result.rows;

    } catch (error: any) {
      this.logger.error('Failed to get user active sessions', {
        userId,
        error: error.message
      });
      throw error;
    }
  }

  /**
   * Update session tokens (for token refresh)
   */
  async updateSessionTokens(
    sessionId: string,
    newAccessToken: string,
    newRefreshToken: string,
    newExpiresAt: Date
  ): Promise<void> {
    try {
      const tokenHash = this.hashToken(newAccessToken);
      const refreshTokenHash = this.hashToken(newRefreshToken);

      const query = `
        UPDATE auth.sessions
        SET token_hash = $1,
            refresh_token_hash = $2,
            expires_at = $3,
            last_used_at = NOW()
        WHERE id = $4 AND is_revoked = false
      `;

      const result = await this.db.query(query, [
        tokenHash,
        refreshTokenHash,
        newExpiresAt,
        sessionId
      ]);

      if (result.rowCount === 0) {
        throw new Error('Session not found or already revoked');
      }

      this.logger.info('Session tokens updated successfully', {
        sessionId,
        newExpiresAt
      });

    } catch (error: any) {
      this.logger.error('Failed to update session tokens', {
        sessionId,
        error: error.message
      });
      throw error;
    }
  }

  /**
   * Get session statistics for monitoring
   */
  async getSessionStats(): Promise<{
    totalSessions: number;
    activeSessions: number;
    expiredSessions: number;
    revokedSessions: number;
  }> {
    try {
      const query = `
        SELECT
          COUNT(*) as total_sessions,
          COUNT(CASE WHEN is_revoked = false AND expires_at > NOW() THEN 1 END) as active_sessions,
          COUNT(CASE WHEN expires_at <= NOW() THEN 1 END) as expired_sessions,
          COUNT(CASE WHEN is_revoked = true THEN 1 END) as revoked_sessions
        FROM auth.sessions
      `;

      const result = await this.db.query(query);
      const row = result.rows[0];

      return {
        totalSessions: parseInt(row.total_sessions),
        activeSessions: parseInt(row.active_sessions),
        expiredSessions: parseInt(row.expired_sessions),
        revokedSessions: parseInt(row.revoked_sessions)
      };

    } catch (error: any) {
      this.logger.error('Failed to get session statistics', {
        error: error.message
      });
      throw error;
    }
  }

  /**
   * Hash token for secure storage (SHA-256)
   */
  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }
}