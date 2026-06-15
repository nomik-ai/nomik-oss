// 🟢 APPLICATION LAYER — List + unlink external identities for the
// authenticated user.
//
// Spec: WS-SSO-V1-GOOGLE-GITHUB.md §3.5 (LAST_AUTH_METHOD guard).

import type { UserId } from '@domain/entities/User';
import type { ExternalIdentity, ExternalIdentityId } from '@domain/entities/ExternalIdentity';
import type { UserRepository } from '@domain/repositories/UserRepository';
import type { ExternalIdentityRepository } from '@domain/repositories/ExternalIdentityRepository';
import type { SsoAuditRepository } from '@domain/repositories/SsoAuditRepository';
import { SSOError } from '@domain/sso/SSOProvider';
import type { Logger } from 'winston';

export class ListIdentitiesUseCase {
  constructor(private readonly repo: ExternalIdentityRepository) {}

  async execute(userId: UserId): Promise<ExternalIdentity[]> {
    return this.repo.findByUserId(userId);
  }
}

export class UnlinkIdentityUseCase {
  constructor(
    private readonly userRepository: UserRepository,
    private readonly identityRepository: ExternalIdentityRepository,
    private readonly auditRepository: SsoAuditRepository,
    private readonly logger: Logger,
  ) {}

  async execute(input: {
    userId: UserId;
    identityId: ExternalIdentityId;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<void> {
    const identities = await this.identityRepository.findByUserId(input.userId);
    const target = identities.find((i) => i.id === input.identityId);
    if (!target) {
      const e = new Error('Identity not found');
      (e as any).code = 'NOT_FOUND';
      throw e;
    }
    // LAST_AUTH_METHOD guard — leaving the user with no password AND no other
    // linked identity would lock them out. PostgresUserRepository.mapRowToUser
    // intentionally drops password_hash (keeps the entity clean of secrets),
    // so we call hasPassword() which is a single-purpose existence check.
    const hasPassword = await this.userRepository.hasPassword(input.userId);
    if (!hasPassword && identities.length <= 1) {
      throw new SSOError(
        'LAST_AUTH_METHOD',
        'Cannot unlink the only remaining sign-in method',
      );
    }
    const deleted = await this.identityRepository.delete(input.identityId, input.userId);
    if (!deleted) {
      const e = new Error('Identity not found');
      (e as any).code = 'NOT_FOUND';
      throw e;
    }
    await this.auditRepository.append({
      userId: input.userId,
      provider: target.provider,
      kind: 'unlink',
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      detail: { identityId: input.identityId },
    }).catch((err: any) => this.logger.warn('audit append failed', { err: err?.message }));
    this.logger.info('sso.unlink', { userId: input.userId, identityId: input.identityId });
  }
}
