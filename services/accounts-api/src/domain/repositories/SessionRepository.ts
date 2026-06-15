// 🔵 DOMAIN LAYER - SessionRepository interface + session DTOs (JWT refresh
// token management). NO IMPLEMENTATION.

export interface SessionData {
  userId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  ipAddress?: string;
  userAgent?: string;
  deviceFingerprint?: string;
  // Refresh-token family (G-SM-2). Omitted on login/register (a fresh family is
  // generated); passed on rotation so the new session stays in the same family.
  familyId?: string;
  // Hard cap carried across rotations so a session can't slide forever (G-SM-20).
  absoluteExpiresAt?: Date;
  // Client that minted this session ('web_bff' for the first-party cookie flow,
  // 'browser_extension' for the OAuth public client). REQUIRED — there is no
  // nullable path: refresh rotation enforces that the presenting client matches
  // this stamp (BROWSER-EXTENSION-RELAY §5, RFC 9700 client-binding).
  clientId: string;
}

export interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  refresh_token_hash: string;
  expires_at: string;
  created_at: string;
  last_used_at: string;
  ip_address: string | null;
  user_agent: string | null;
  device_fingerprint: string | null;
  is_revoked: boolean;
  family_id: string;
  rotated_at: string | null;
  absolute_expires_at: string | null;
  client_id: string;
}

export interface SessionRepository {
  create(sessionData: SessionData): Promise<string>;
  findByRefreshToken(refreshToken: string): Promise<SessionRow | null>;
  // Reuse-detection (RFC 9700): find by refresh-token hash REGARDLESS of revoked
  // / expiry so the service can tell "unknown token" from "already-rotated token".
  findByRefreshTokenAnyState(refreshToken: string): Promise<SessionRow | null>;
  findByAccessToken(accessToken: string): Promise<SessionRow | null>;
  updateLastUsed(sessionId: string): Promise<void>;
  revokeSession(sessionId: string, rotated?: boolean): Promise<void>;
  revokeAllUserSessions(userId: string): Promise<Array<{ id: string; expiresAt: Date }>>;
  // Kill an entire family on detected reuse; returns rows for denylist fan-out.
  revokeFamily(familyId: string): Promise<Array<{ id: string; expiresAt: Date }>>;
  cleanupExpiredSessions(): Promise<number>;
  getUserActiveSessions(userId: string): Promise<SessionRow[]>;
  isRevoked(sessionId: string): Promise<boolean>;
}
