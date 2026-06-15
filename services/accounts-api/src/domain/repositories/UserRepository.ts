// 🔵 DOMAIN LAYER - User Repository Interface
// NO implementation details - pure interface

import { User } from '@domain/entities/User';

export interface UserRepository {
  create(userData: {
    email: string;
    password: string;
    displayName: string;
  }): Promise<User>;

  findById(id: string): Promise<User | null>;
  findByEmail(email: string): Promise<User | null>;
  /** Lookup that does NOT filter is_active. Backoffice `user.unblock` needs
   *  this — the public findById hides deactivated rows so the operator
   *  couldn't observe the user to flip them back. */
  findByIdAny(id: string): Promise<User | null>;
  /** Toggle is_active. Returns true if a row was updated. Fans out the same
   *  principal-cache invalidation as delete() so every *-api drops the
   *  cached principal immediately on block/unblock. */
  setActive(id: string, isActive: boolean): Promise<boolean>;

  /** SSO signup path (WS-SSO-V1-GOOGLE-GITHUB.md §3.5). Creates a user with
   *  passwordHash='' so external-only login still works (User entity already
   *  allows the empty default). Caller is responsible for verifying the IdP
   *  actually certified email + display_name. */
  createSsoUser(input: {
    email: string;
    displayName: string;
    emailVerified: boolean;
    avatarUrl: string | null;
  }): Promise<User>;

  update(id: string, updates: Partial<{
    displayName: string;
    avatarUrl: string | null;
    lastLoginAt: Date;
    isEmailVerified: boolean;
    loginAttempts: number;
    lockedUntil: Date | null;
  }>): Promise<User>;

  verifyPassword(user: User, password: string): Promise<boolean>;

  /** WS-SSO-V1 LAST_AUTH_METHOD guard. Returns true iff the user has a
   *  non-empty password hash (vs an SSO-only signup which sets ''). */
  hasPassword(userId: string): Promise<boolean>;
  // Authenticated password change (G-SM-12) — caller verifies the current
  // password + tears down sessions afterwards.
  updatePassword(userId: string, newPassword: string): Promise<void>;
  delete(id: string): Promise<boolean>;

  // Email verification flow — mint a token tied to a user; the email link
  // posts the token back to /v1/auth/verify-email/confirm which flips
  // is_email_verified true via confirmEmailVerification.
  setEmailVerificationToken(
    userId: string,
    token: string,
    expiresAt: Date
  ): Promise<void>;
  confirmEmailVerification(token: string): Promise<User | null>;

  // Password reset flow — mint a token tied to a user; the link posts the
  // token + new password back to /v1/auth/password-reset/confirm which
  // rehashes the password and clears the token (single-use).
  setPasswordResetToken(
    userId: string,
    token: string,
    expiresAt: Date
  ): Promise<void>;
  resetPasswordWithToken(token: string, newPassword: string): Promise<User | null>;

  // Operator forensic action (BACKOFFICE.md §5.10 user.token_expire) — clear
  // an outstanding verification or reset token that leaked before it was
  // used. Returns false when the user had no live token of that kind.
  expireSecurityToken(
    userId: string,
    kind: 'email_verification' | 'password_reset'
  ): Promise<boolean>;

  // GDPR right-to-erasure, identity facet (BACKOFFICE-360 B6 user.erase) —
  // strip every PII column but KEEP the row (id is referenced by principals /
  // memberships / audit). Login becomes impossible (is_active=false +
  // unguessable password hash + unique tombstone email). Cross-workspace
  // credential/notification PII is erased separately via the workspaces-api
  // internal erase route; the caller orchestrates both.
  anonymize(userId: string): Promise<boolean>;
}