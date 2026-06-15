// 🟡 INFRASTRUCTURE LAYER - JWT Token Service Implementation
// Production-ready JWT tokens with refresh token rotation

import jwt, { SignOptions } from 'jsonwebtoken';
import crypto from 'crypto';
import type { Logger } from 'winston';
import { revokeToken as denylistRevoke, DEFAULT_DENYLIST_TTL_SECONDS } from '@nomik/platform';
import { User } from '@domain/entities/User';
import { UserRepository } from '@domain/repositories/UserRepository';
import { PostgresSessionRepository } from '@infrastructure/repositories/PostgresSessionRepository';
import type { SessionData } from '@domain/repositories/SessionRepository';
import { tokens } from '@config/environment';

// RFC 9700 reuse-detection grace window (G-SM-2): a rotated refresh token
// replayed within this window is treated as a benign concurrency race (multi-tab
// / retry) and re-issued; replayed AFTER it, as theft → the whole family dies.
const REFRESH_REUSE_GRACE_MS = tokens.refreshReuseGraceMs;

export interface TokenPayload {
  userId: string;
  email: string;
  displayName: string;
  isEmailVerified: boolean;
  isActive: boolean;
  sessionId?: string;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number; // milliseconds
  expiresAt: Date;
}

export interface JwtConfig {
  // RS256 keypair — access tokens are signed asymmetrically so every other service can verify
  // with the public key alone (no shared HS256 secret). Both must be PEM-encoded.
  accessTokenPrivateKey: string;
  accessTokenPublicKey: string;
  accessTokenExpiresIn: string; // e.g., '15m', '1h'
  refreshTokenExpiresIn: string; // e.g., '7d', '30d' — the (sliding) idle window
  // Absolute session lifetime (G-SM-20): the hard ceiling a continuously-
  // refreshed family can slide to before a forced re-login. DECOUPLED from the
  // refresh TTL and set much wider, so an active session (kept alive by the
  // frontend's proactive refresh) slides instead of dying at the first refresh
  // window. Default '30d'. The rotation + reuse-detection + idle-expiry security
  // is independent of this value.
  sessionAbsoluteExpiresIn?: string; // e.g., '30d', '90d'
  issuer: string;
  audience: string;
}

export interface TokenService {
  // `clientId` STAMPS the minting flow onto the session (RFC 9700 client-binding):
  // the cookie/BFF flow passes WEB_BFF_CLIENT_ID, the OAuth public client passes
  // its registered id. There is no nullable path — every mint records its origin.
  generateTokenPair(
    user: User,
    clientId: string,
    deviceInfo?: DeviceInfo
  ): Promise<TokenPair & { sessionId: string }>;
  verifyAccessToken(token: string): Promise<TokenPayload | null>;
  // `refreshingClientId` is the client PRESENTING the refresh token. It MUST
  // equal the session's stamped client_id or the refresh is rejected and the
  // family revoked (cross-client refresh = treated as theft, like reuse).
  refreshTokens(
    refreshToken: string,
    refreshingClientId: string,
    deviceInfo?: DeviceInfo
  ): Promise<TokenPair & { sessionId: string }>;
  revokeToken(token: string): Promise<void>;
  revokeAllUserTokens(userId: string): Promise<number>;
  validateTokenPayload(payload: any): boolean;
}

export interface DeviceInfo {
  ipAddress?: string;
  userAgent?: string;
  deviceFingerprint?: string;
}

export class JwtTokenService implements TokenService {
  private readonly config: JwtConfig;
  // PR6 JWKS — the currently-active signing key (kid + PEMs). Loaded lazily on
  // first sign + cached for `signerTtlMs`. Rotation that flips the active row
  // in auth.jwt_keys is picked up after the TTL expires; no restart needed.
  private cachedSigner?: { kid: string; privatePem: string; publicPem: string; cachedAt: number };
  private readonly signerTtlMs: number;

  constructor(
    config: JwtConfig,
    private readonly sessionRepository: PostgresSessionRepository,
    private readonly userRepository: UserRepository,
    private readonly keyRepository: import('../repositories/PostgresJwtKeyRepository').PostgresJwtKeyRepository | null,
    private readonly logger: Logger
  ) {
    this.config = {
      ...config,
      // BUG-FIX (2026-05-25): normalize PEMs at config-build time. bootstrap-
      // dev.sh writes base64-encoded PEMs into JWT_{PRIVATE,PUBLIC}_KEY env vars
      // (the .env.template documents this format). The validator below allows
      // base64 but the rest of the service (jwt.sign + jwt.verify + the JWKS
      // seed) passes the raw config value through — so when env is base64, the
      // first jwt.sign call throws "secretOrPrivateKey must be an asymmetric
      // key when using RS256". The original code only worked because
      // auth.jwt_keys had a previously-seeded raw-PEM row that took precedence
      // via keyRepository.getActive() — any environment where the table was
      // cleared (fresh CI / dev-DB nuke) hit this same crash. Decode here once
      // so every downstream consumer (signer cache fallback, jwt.verify
      // fallback, JWKS seeder) gets raw PEM regardless of env format.
      accessTokenPrivateKey: this.normalizePem(config.accessTokenPrivateKey),
      accessTokenPublicKey: this.normalizePem(config.accessTokenPublicKey),
      // Default values for production security
      accessTokenExpiresIn: config.accessTokenExpiresIn || '15m',
      refreshTokenExpiresIn: config.refreshTokenExpiresIn || '7d',
      sessionAbsoluteExpiresIn: config.sessionAbsoluteExpiresIn || '30d'
    };
    this.signerTtlMs = tokens.signerTtlMs;

    // Validate configuration
    this.validateConfig();
  }

  /** Return the active signer (kid + private PEM + public PEM), preferring the
   *  database-backed keyring (PR6 JWKS). Falls back to the env-supplied static
   *  PEM when no keyRepository was injected (transitional support during the
   *  first boot before migration 005 has been applied). */
  private async getActiveSigner(): Promise<{ kid: string; privatePem: string; publicPem: string }> {
    if (this.cachedSigner && Date.now() - this.cachedSigner.cachedAt < this.signerTtlMs) {
      return this.cachedSigner;
    }
    if (this.keyRepository) {
      const active = await this.keyRepository.getActive();
      const signer = { kid: active.kid, privatePem: active.privatePem, publicPem: active.publicPem, cachedAt: Date.now() };
      this.cachedSigner = signer;
      return signer;
    }
    // No keyRepository — preserve pre-PR6-JWKS behavior using the static env PEMs.
    // The kid is a deterministic fingerprint of the public key so verifiers can
    // still match a token's `kid` header against the JWKS endpoint once it lands.
    const kid = require('crypto')
      .createHash('sha256')
      .update(this.config.accessTokenPublicKey)
      .digest('hex')
      .slice(0, 16);
    const signer = {
      kid,
      privatePem: this.config.accessTokenPrivateKey,
      publicPem: this.config.accessTokenPublicKey,
      cachedAt: Date.now(),
    };
    this.cachedSigner = signer;
    return signer;
  }

  /** Resolve the public PEM to verify a token: look up by the token's `kid`
   *  header in the keyring (active OR previous). Falls back to the static env
   *  public key when there's no keyRepository (transitional) OR when the kid
   *  doesn't resolve (e.g. tokens minted before migration 005 seeded the row). */
  private async resolveVerifyKey(token: string): Promise<string> {
    if (!this.keyRepository) return this.config.accessTokenPublicKey;
    const header = jwt.decode(token, { complete: true })?.header as any;
    const kid = header?.kid;
    if (!kid) return this.config.accessTokenPublicKey;
    const publishable = await this.keyRepository.listPublishable();
    const match = publishable.find((k) => k.kid === kid);
    return match?.publicPem ?? this.config.accessTokenPublicKey;
  }

  /**
   * Generate access token and refresh token pair with session tracking
   */
  async generateTokenPair(
    user: User,
    // RFC 9700 client-binding: the client minting this session. Stamped on
    // auth.sessions.client_id and enforced on refresh (a cross-client refresh is
    // rejected). REQUIRED — no nullable path. Cookie/BFF flow passes
    // WEB_BFF_CLIENT_ID; the OAuth public client passes its registered id.
    clientId: string,
    deviceInfo: DeviceInfo = {},
    // Rotation passes the existing family + its absolute cap so the new session
    // stays in the family and can't slide past the cap (G-SM-2, G-SM-20). Login
    // omits both: a fresh family is generated and the cap = now +
    // sessionAbsoluteExpiresIn (default 30d, DECOUPLED from the refresh TTL so an
    // actively-refreshed session slides up to the ceiling instead of dying at 24h).
    opts: { familyId?: string; absoluteExpiresAt?: Date } = {}
  ): Promise<TokenPair & { sessionId: string }> {
    try {
      const now = new Date();
      const accessTokenExpiresAt = this.calculateExpirationTime(this.config.accessTokenExpiresIn);
      let refreshTokenExpiresAt = this.calculateExpirationTime(this.config.refreshTokenExpiresIn);
      // Absolute cap: the family's hard lifetime (G-SM-20). On login it's
      // now + sessionAbsoluteExpiresIn (30d default — wider than the refresh TTL,
      // so an actively-refreshed session slides up to this ceiling instead of
      // dying at the first 24h window); on rotation it's carried. The (sliding)
      // idle expiry is clamped to it so a continuously-refreshed family still
      // dies on schedule — just a much longer, configurable schedule.
      const absoluteExpiresAt = opts.absoluteExpiresAt
        ?? this.calculateExpirationTime(this.config.sessionAbsoluteExpiresIn || '30d');
      if (refreshTokenExpiresAt.getTime() > absoluteExpiresAt.getTime()) {
        refreshTokenExpiresAt = absoluteExpiresAt;
      }

      // Generate secure refresh token
      const refreshToken = this.generateSecureRefreshToken();

      // Create session in database first to get session ID
      const sessionData: SessionData = {
        userId: user.id,
        accessToken: '', // Will be updated after token creation
        refreshToken,
        expiresAt: refreshTokenExpiresAt,
        ipAddress: deviceInfo.ipAddress,
        userAgent: deviceInfo.userAgent,
        deviceFingerprint: deviceInfo.deviceFingerprint,
        familyId: opts.familyId,
        absoluteExpiresAt,
        clientId
      };

      const sessionId = await this.sessionRepository.create(sessionData);

      // Generate access token with session ID
      const tokenPayload: TokenPayload = {
        userId: user.id,
        email: user.email,
        displayName: user.displayName,
        isEmailVerified: user.emailVerified,
        isActive: user.isActive,
        sessionId
      };

      const signer = await this.getActiveSigner();
      const signOptions = {
        algorithm: 'RS256',
        expiresIn: this.config.accessTokenExpiresIn,
        issuer: this.config.issuer,
        audience: this.config.audience,
        subject: user.id as string,
        jwtid: sessionId,
        // PR6 JWKS: stamp `kid` so verifiers fetching JWKS can pick the right key.
        keyid: signer.kid,
      } as SignOptions;

      const accessToken = jwt.sign(
        tokenPayload,
        signer.privatePem,
        signOptions
      );

      // Update session with actual access token
      await this.sessionRepository.updateSessionTokens(
        sessionId,
        accessToken,
        refreshToken,
        refreshTokenExpiresAt
      );

      const expiresIn = accessTokenExpiresAt.getTime() - now.getTime();

      this.logger.info('Token pair generated successfully', {
        userId: user.id,
        sessionId,
        accessTokenExpiresAt,
        refreshTokenExpiresAt,
        ipAddress: deviceInfo.ipAddress
      });

      return {
        accessToken,
        refreshToken,
        expiresIn,
        expiresAt: accessTokenExpiresAt,
        sessionId
      };

    } catch (error: any) {
      this.logger.error('Failed to generate token pair', {
        userId: user.id,
        error: error.message,
        stack: error.stack
      });
      throw new Error(`Token generation failed: ${error.message}`);
    }
  }

  /**
   * Verify access token and return payload
   */
  async verifyAccessToken(token: string): Promise<TokenPayload | null> {
    try {
      // PR6 JWKS: resolve the verifying key by the token's `kid` header when the
      // keyring is available. During rotation the active key flips but the
      // previous key keeps verifying older tokens until they expire — the
      // keyring's publishable list (active + previous) covers exactly that window.
      const verifyPem = await this.resolveVerifyKey(token);
      const decoded = jwt.verify(
        token,
        verifyPem,
        {
          algorithms: ['RS256'],
          issuer: this.config.issuer,
          audience: this.config.audience
        }
      ) as any;

      if (!this.validateTokenPayload(decoded)) {
        this.logger.warn('Invalid token payload structure', { decoded });
        return null;
      }

      // Verify session is still active
      const session = await this.sessionRepository.findByAccessToken(token);
      if (!session || session.is_revoked) {
        this.logger.warn('Token session not found or revoked', {
          sessionId: decoded.jti,
          userId: decoded.userId
        });
        return null;
      }

      // Update last used timestamp
      if (session.id) {
        await this.sessionRepository.updateLastUsed(session.id);
      }

      return {
        userId: decoded.userId,
        email: decoded.email,
        displayName: decoded.displayName,
        isEmailVerified: decoded.isEmailVerified,
        isActive: decoded.isActive,
        sessionId: decoded.jti
      };

    } catch (error: any) {
      if (error.name === 'TokenExpiredError') {
        this.logger.debug('Access token expired', { error: error.message });
        return null;
      }

      if (error.name === 'JsonWebTokenError') {
        this.logger.warn('Invalid access token', { error: error.message });
        return null;
      }

      this.logger.error('Access token verification failed', {
        error: error.message,
        name: error.name
      });
      return null;
    }
  }

  /**
   * Refresh tokens using refresh token (with rotation for security)
   */
  async refreshTokens(
    refreshToken: string,
    // RFC 9700 client-binding: the client PRESENTING this refresh token. Must
    // equal the session's stamped client_id (web-cookie flow → 'web_bff'; OAuth
    // public client → 'browser_extension'). A mismatch means the refresh token is
    // being used by a client other than the one it was issued to — a stolen-RT
    // signal — so it's treated exactly like reuse: kill the family + reject.
    refreshingClientId: string,
    deviceInfo: DeviceInfo = {}
  ): Promise<TokenPair & { sessionId: string }> {
    try {
      // Reuse-detection (RFC 9700, G-SM-2). Look up REGARDLESS of state so we can
      // tell apart: unknown token · already-rotated replay · logout-revoked · live.
      const session = await this.sessionRepository.findByRefreshTokenAnyState(refreshToken);
      if (!session) {
        throw new Error('Invalid or revoked refresh token');
      }

      // Client-binding enforcement (RFC 9700). The session is pinned to the client
      // that minted it; a refresh from a DIFFERENT client (extension RT presented
      // by the web flow, or vice-versa) is an exfiltration signal — revoke the
      // whole family + fan to the denylist, same kill-switch as reuse-detection.
      // Checked BEFORE the revoked/expiry branches so a cross-client replay of an
      // already-rotated OR live token both trip the family-kill.
      if (session.client_id !== refreshingClientId) {
        const revoked = await this.sessionRepository.revokeFamily(session.family_id);
        await this.fanToDenylist(revoked);
        this.logger.warn('Refresh-token client mismatch — family revoked', {
          familyId: session.family_id,
          sessionId: session.id,
          boundClientId: session.client_id,
          presentingClientId: refreshingClientId,
          revokedCount: revoked.length,
        });
        throw new Error('Invalid or revoked refresh: client binding mismatch — all sessions revoked');
      }

      if (session.is_revoked) {
        if (session.rotated_at) {
          const sinceRotationMs = Date.now() - new Date(session.rotated_at).getTime();
          if (sinceRotationMs > REFRESH_REUSE_GRACE_MS) {
            // Replay of an already-rotated token outside the grace window = theft.
            // Kill the ENTIRE family + fan every jti to the denylist, then fail.
            const revoked = await this.sessionRepository.revokeFamily(session.family_id);
            await this.fanToDenylist(revoked);
            this.logger.warn('Refresh-token reuse detected — family revoked', {
              familyId: session.family_id, oldSessionId: session.id, revokedCount: revoked.length
            });
            throw new Error('Invalid or revoked refresh: token reuse detected — all sessions revoked');
          }
          // Within grace: benign concurrency (multi-tab / retry). Fall through and
          // re-issue a fresh pair in the same family without nuking.
        } else {
          // Revoked by logout / logout-all / password-reset — intentionally dead.
          throw new Error('Invalid or revoked refresh token');
        }
      } else if (new Date(session.expires_at).getTime() <= Date.now()) {
        throw new Error('Invalid or revoked refresh token'); // idle-expired
      }

      // Absolute lifetime cap (G-SM-20) — a continuously-refreshed family still dies.
      const absoluteCap = session.absolute_expires_at ? new Date(session.absolute_expires_at) : null;
      if (absoluteCap && Date.now() >= absoluteCap.getTime()) {
        throw new Error('Invalid or revoked refresh: session reached absolute lifetime');
      }

      // Re-read user data so every refresh carries the CURRENT display_name
      // (the prior version omitted display_name from the SELECT, defaulted to
      // 'User', and silently wiped the real name from every token claim —
      // F-HIGH-1). Source the full user row through the repository so the
      // shape stays bound to the canonical column list.
      const user = await this.userRepository.findById(session.user_id);
      if (!user) {
        throw new Error('User not found or inactive');
      }
      // G-SM-14 — a deactivated account must not be able to keep refreshing.
      // findById returns the row regardless of is_active; reject + kill the
      // family so the (≤30m) access token is the only remaining exposure.
      if (user.isActive === false) {
        const revoked = await this.sessionRepository.revokeFamily(session.family_id);
        await this.fanToDenylist(revoked);
        throw new Error('Invalid or revoked refresh: account is inactive');
      }

      // Generate new token pair in the SAME family + SAME client binding (the
      // rotated session stays pinned to its origin client), clamped to the cap.
      const newTokenPair = await this.generateTokenPair(user, session.client_id, deviceInfo, {
        familyId: session.family_id,
        absoluteExpiresAt: absoluteCap ?? undefined,
      });

      // N3 — race detector. If a concurrent logout-all flipped the row we
      // just inserted (its `UPDATE … WHERE is_revoked=false RETURNING id`
      // included our new session), the new tokens are dead-on-arrival:
      // logout-all has already fanned the new jti to the Redis denylist.
      // Surface that as a refresh failure so the client doesn't think it
      // has a working session. Also write the new jti to the denylist
      // defensively (best-effort) in case logout-all's loop hasn't reached
      // this row yet.
      const revokedAfterInsert = await this.sessionRepository.isRevoked(newTokenPair.sessionId);
      if (revokedAfterInsert) {
        try {
          await denylistRevoke(newTokenPair.sessionId, DEFAULT_DENYLIST_TTL_SECONDS);
        } catch {/* best-effort */}
        this.logger.warn('Refresh raced a logout-all — new session was revoked before return', {
          userId: session.user_id,
          oldSessionId: session.id,
          newSessionId: newTokenPair.sessionId
        });
        // Phrase begins with "Invalid or revoked" so the controller's existing
        // refresh-error mapper surfaces it as 401, not 500.
        throw new Error('Invalid or revoked refresh: session was revoked by a concurrent logout-all');
      }

      // Revoke the old session AS A ROTATION (rotated_at set → reuse-detection
      // can distinguish a future replay from a logout). Skipped on the
      // within-grace re-issue path, where the old session is ALREADY revoked.
      if (!session.is_revoked) {
        await this.sessionRepository.revokeSession(session.id, true);

        // ...AND fan the rotated-out jti to the shared Redis denylist (WS11
        // §2.2 + F-MED-2): the DB flip is only consulted by accounts-api; every
        // other verifier relies on the denylist, so without this write the old
        // access token stays valid cross-service until natural expiry (up to
        // the access TTL). Best-effort — a Redis outage doesn't fail the
        // refresh (the user already has a fresh pair); subsequent verifies on
        // the rotated token fail-CLOSED so the security invariant holds.
        // TTL: token's remaining life, clamped to the denylist default.
        const remainingSec = Math.max(
          1,
          Math.floor((new Date(session.expires_at).getTime() - Date.now()) / 1000)
        );
        await denylistRevoke(session.id, Math.min(remainingSec, DEFAULT_DENYLIST_TTL_SECONDS));
      }

      this.logger.info('Tokens refreshed successfully', {
        userId: session.user_id,
        oldSessionId: session.id,
        newSessionId: newTokenPair.sessionId,
        ipAddress: deviceInfo.ipAddress
      });

      return newTokenPair;

    } catch (error: any) {
      this.logger.error('Failed to refresh tokens', {
        error: error.message,
        stack: error.stack
      });
      throw new Error(`Token refresh failed: ${error.message}`);
    }
  }

  /**
   * Revoke a specific token (access or refresh)
   */
  async revokeToken(token: string): Promise<void> {
    try {
      // Try to find session by access token first
      let session = await this.sessionRepository.findByAccessToken(token);

      // If not found, try refresh token
      if (!session) {
        session = await this.sessionRepository.findByRefreshToken(token);
      }

      if (session) {
        await this.sessionRepository.revokeSession(session.id);

        this.logger.info('Token revoked successfully', {
          sessionId: session.id,
          userId: session.user_id
        });
      }

    } catch (error: any) {
      this.logger.error('Failed to revoke token', {
        error: error.message
      });
      throw error;
    }
  }

  /**
   * Revoke all tokens for a user (logout from all devices)
   */
  async revokeAllUserTokens(userId: string): Promise<number> {
    try {
      const revoked = await this.sessionRepository.revokeAllUserSessions(userId);

      // WS11 §2.2 fan-out — write each revoked jti to the shared Redis denylist
      // so EVERY service honors the force-logout within one access-TTL window.
      await this.fanToDenylist(revoked);

      this.logger.info('All user tokens revoked', {
        userId,
        revokedCount: revoked.length
      });

      return revoked.length;

    } catch (error: any) {
      this.logger.error('Failed to revoke all user tokens', {
        userId,
        error: error.message
      });
      throw error;
    }
  }

  // WS11 §2.2 — fan a set of revoked sessions' jtis to the shared Redis denylist
  // so EVERY verifier (not just accounts-api's DB check) rejects them within one
  // access-TTL window. TTL = remaining life clamped to the denylist default.
  // Best-effort: a Redis outage doesn't fail the caller; verifies fail-CLOSED.
  private async fanToDenylist(rows: Array<{ id: string; expiresAt: Date }>): Promise<void> {
    const nowMs = Date.now();
    await Promise.all(
      rows.map((r) => {
        const remainingSec = Math.max(1, Math.floor((r.expiresAt.getTime() - nowMs) / 1000));
        return denylistRevoke(r.id, Math.min(remainingSec, DEFAULT_DENYLIST_TTL_SECONDS));
      })
    );
  }

  // G-SM-13 — list the caller's active sessions for a "devices" UI. Safe shape
  // only (never the token hashes).
  async listUserSessions(userId: string): Promise<Array<{
    id: string; ipAddress: string | null; userAgent: string | null; createdAt: string; lastUsedAt: string;
  }>> {
    const rows = await this.sessionRepository.getUserActiveSessions(userId);
    return rows.map((r) => ({
      id: r.id,
      ipAddress: r.ip_address,
      userAgent: r.user_agent,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    }));
  }

  // G-SM-13 — revoke ONE of the caller's own sessions ("log out other device").
  // Ownership-checked: only sessions belonging to userId are revocable. Returns
  // false when the session isn't an active session of this user.
  async revokeUserSession(userId: string, sessionId: string): Promise<boolean> {
    const rows = await this.sessionRepository.getUserActiveSessions(userId);
    const target = rows.find((r) => r.id === sessionId);
    if (!target) return false;
    await this.sessionRepository.revokeSession(sessionId);
    const remainingSec = Math.max(1, Math.floor((new Date(target.expires_at).getTime() - Date.now()) / 1000));
    await denylistRevoke(sessionId, Math.min(remainingSec, DEFAULT_DENYLIST_TTL_SECONDS));
    return true;
  }

  // Operator-initiated signing-key rotation (BACKOFFICE.md §5.10
  // jwt.key_rotate). Mints a fresh RSA-2048 pair (same parameters as
  // scripts/setup/gen-jwt-keys.sh), kid = first 16 hex chars of
  // sha256(publicPem) (same derivation as the transitional env-PEM path),
  // rotates the keyring in one transaction, and drops the signer cache so
  // THIS instance signs with the new key immediately. Other instances pick
  // it up within signerTtlMs; verifiers resolve old tokens by kid against
  // the demoted-but-published 'previous' key.
  async rotateSigningKey(): Promise<{ previousKid: string | null; newKid: string }> {
    if (!this.keyRepository) {
      throw new Error('jwt.key_rotate requires the DB keyring (auth.jwt_keys) — env-PEM mode cannot rotate');
    }
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const kid = crypto.createHash('sha256').update(publicKey).digest('hex').slice(0, 16);
    const result = await this.keyRepository.rotate(kid, publicKey, privateKey);
    this.cachedSigner = undefined;
    return result;
  }

  // Operator forensic action (BACKOFFICE.md §5.10 session.family_expire) —
  // kill ONE refresh family (a suspicious device chain) without ending the
  // user's other devices. Ownership-checked: the family must contain at
  // least one of the user's active sessions (family_id is per-user by
  // construction, G-SM-2). Returns the number of sessions revoked; 0 means
  // "no such active family for this user" (caller maps to 404).
  async revokeSessionFamily(userId: string, familyId: string): Promise<number> {
    const rows = await this.sessionRepository.getUserActiveSessions(userId);
    if (!rows.some((r) => r.family_id === familyId)) return 0;
    const revoked = await this.sessionRepository.revokeFamily(familyId);
    await this.fanToDenylist(revoked);
    return revoked.length;
  }

  /**
   * Validate token payload structure
   */
  validateTokenPayload(payload: any): boolean {
    return (
      typeof payload === 'object' &&
      typeof payload.userId === 'string' &&
      typeof payload.email === 'string' &&
      typeof payload.displayName === 'string' &&
      typeof payload.isEmailVerified === 'boolean' &&
      typeof payload.isActive === 'boolean' &&
      payload.iss === this.config.issuer &&
      payload.aud === this.config.audience
    );
  }

  /**
   * Get token statistics for monitoring
   */
  async getTokenStats() {
    try {
      const sessionStats = await this.sessionRepository.getSessionStats();

      return {
        ...sessionStats,
        tokenRotationEnabled: true,
        accessTokenTTL: this.config.accessTokenExpiresIn,
        refreshTokenTTL: this.config.refreshTokenExpiresIn
      };

    } catch (error: any) {
      this.logger.error('Failed to get token statistics', {
        error: error.message
      });
      throw error;
    }
  }

  /**
   * Cleanup expired sessions (should be run periodically)
   */
  async cleanupExpiredTokens(): Promise<number> {
    try {
      const cleanedCount = await this.sessionRepository.cleanupExpiredSessions();

      if (cleanedCount > 0) {
        this.logger.info('Expired tokens cleaned up', { cleanedCount });
      }

      return cleanedCount;

    } catch (error: any) {
      this.logger.error('Failed to cleanup expired tokens', {
        error: error.message
      });
      throw error;
    }
  }

  /**
   * Generate cryptographically secure refresh token
   */
  private generateSecureRefreshToken(): string {
    return crypto.randomBytes(64).toString('hex');
  }

  /**
   * Calculate expiration time from string (e.g., '15m', '7d')
   */
  private calculateExpirationTime(expiresIn: string): Date {
    const now = new Date();
    const match = expiresIn.match(/^(\d+)([smhdw])$/);

    if (!match) {
      throw new Error(`Invalid expiration format: ${expiresIn}`);
    }

    const [, value, unit] = match;
    const num = parseInt(value);

    switch (unit) {
      case 's': return new Date(now.getTime() + num * 1000);
      case 'm': return new Date(now.getTime() + num * 60 * 1000);
      case 'h': return new Date(now.getTime() + num * 60 * 60 * 1000);
      case 'd': return new Date(now.getTime() + num * 24 * 60 * 60 * 1000);
      case 'w': return new Date(now.getTime() + num * 7 * 24 * 60 * 60 * 1000);
      default:
        throw new Error(`Invalid time unit: ${unit}`);
    }
  }

  /**
   * Validate JWT configuration
   */
  private validateConfig(): void {
    const required = [
      'accessTokenPrivateKey',
      'accessTokenPublicKey',
      'issuer',
      'audience'
    ] as const;

    for (const field of required) {
      if (!this.config[field]) {
        throw new Error(`JWT configuration missing required field: ${field}`);
      }
    }

    if (!this.config.accessTokenPrivateKey.includes('-----BEGIN') && !this.tryDecodeBase64Pem(this.config.accessTokenPrivateKey)) {
      throw new Error('accessTokenPrivateKey must be a PEM (or base64-encoded PEM)');
    }
    if (!this.config.accessTokenPublicKey.includes('-----BEGIN') && !this.tryDecodeBase64Pem(this.config.accessTokenPublicKey)) {
      throw new Error('accessTokenPublicKey must be a PEM (or base64-encoded PEM)');
    }
  }

  private tryDecodeBase64Pem(raw: string): boolean {
    try {
      const decoded = Buffer.from(raw, 'base64').toString('utf8');
      return decoded.includes('-----BEGIN');
    } catch {
      return false;
    }
  }

  /** Normalize a PEM env value to raw PEM. Accepts raw (`-----BEGIN ...`) OR
   *  base64-encoded PEM. The platform's auth-verifier `normalizePem` does the
   *  same job for the verifier side; this mirrors it for the signer side. */
  private normalizePem(raw: string): string {
    if (!raw) return raw;
    if (raw.includes('-----BEGIN')) return raw;
    try {
      const decoded = Buffer.from(raw, 'base64').toString('utf8');
      if (decoded.includes('-----BEGIN')) return decoded;
    } catch { /* fall through */ }
    return raw;
  }
}