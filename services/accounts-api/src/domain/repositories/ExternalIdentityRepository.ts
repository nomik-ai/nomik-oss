// 🔵 DOMAIN LAYER — External identity repository interface.
// Implementation in src/infrastructure/repositories/PostgresExternalIdentityRepository.ts.

import type { ExternalIdentity, ExternalIdentityId, ProviderKind } from '@domain/entities/ExternalIdentity';
import type { UserId } from '@domain/entities/User';

export interface CreateExternalIdentityInput {
  userId: UserId;
  provider: ProviderKind;
  providerSubject: string;
  emailAtLink: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  rawClaims: Record<string, unknown>;
}

export interface ExternalIdentityRepository {
  /** Resolve by (provider, sub) — the canonical lookup on SSO callback. */
  findByProviderSubject(provider: ProviderKind, subject: string): Promise<ExternalIdentity | null>;

  /** List a user's linked identities — drives /v1/auth/sso/identities + the
   *  LAST_AUTH_METHOD guard (count check before unlink). */
  findByUserId(userId: UserId): Promise<ExternalIdentity[]>;

  findById(id: ExternalIdentityId): Promise<ExternalIdentity | null>;

  /** Insert a fresh link row. Throws { code: 'PROVIDER_ALREADY_LINKED' } on
   *  uq_external_identity_provider_subject conflict (the (provider, sub) is
   *  already attached to a different user). */
  create(input: CreateExternalIdentityInput): Promise<ExternalIdentity>;

  /** Bump last_login_at on successful sign-in. Idempotent. */
  touchLastLogin(id: ExternalIdentityId): Promise<void>;

  /** Unlink. Caller enforces the LAST_AUTH_METHOD guard. Returns true if a
   *  row was deleted. */
  delete(id: ExternalIdentityId, userId: UserId): Promise<boolean>;
}
