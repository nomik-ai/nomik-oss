// 🟢 APPLICATION LAYER — SSO callback orchestration.
//
// Verifies the state envelope + nonce (single-use), exchanges the IdP code
// for verified claims, resolves the user (signup / signin / auto-link / 409),
// and mints the Nomik JWT pair. The controller sets HttpOnly cookies and
// 302-redirects to state.returnTo with NO token in the URL.
//
// Per WS-SSO-V1-GOOGLE-GITHUB.md §3.3 + §3.5.

import {
  consumeNonce,
  ensureHumanPrincipal,
  loadOAuthSecret,
  verifyState,
  type Database,
} from '@nomik/platform';
import { User, type UserId } from '@domain/entities/User';
import type { UserRepository } from '@domain/repositories/UserRepository';
import type {
  CreateExternalIdentityInput,
  ExternalIdentityRepository,
} from '@domain/repositories/ExternalIdentityRepository';
import type { IdPIdentity, ProviderKind, SSOProvider } from '@domain/sso/SSOProvider';
import { SSOError } from '@domain/sso/SSOProvider';
import type { SSOProviderRegistry } from '@infrastructure/sso/SSOProviderRegistry';
import type { SsoAuditRepository } from '@domain/repositories/SsoAuditRepository';
import {
  buildCallbackUri,
} from './SsoStartFlowUseCase';
import type { SsoStatePayload } from './SsoState';
import { JwtTokenService } from '@infrastructure/services/JwtTokenService';
import { WEB_BFF_CLIENT_ID } from '@infrastructure/oauth/oauthClients';
import type { Logger } from 'winston';

export interface SsoHandleCallbackInput {
  provider: ProviderKind;
  code: string;
  state: string;
  /** The full URL the IdP redirected the browser to (with all echoed query
   *  parameters intact). Required so the provider can honor RFC 9207
   *  issuer validation in openid-client v6. */
  fullCallbackUrl: URL;
  callbackBaseUrl: string;
  /** Browser-presented headers for session creation (audit + lockout). */
  deviceInfo: { ipAddress?: string; userAgent?: string };
  /** When non-null, the call is authed; we cross-check link flows against
   *  the embedded state.userId. Public sign-in callbacks pass null. */
  authedUserId: string | null;
}

export type SsoOutcomeKind = 'signin' | 'signup' | 'link';

export interface SsoHandleCallbackResult {
  outcome: SsoOutcomeKind;
  user: User;
  accessToken: string;
  refreshToken: string;
  sessionId: string;
  /** Validated `returnTo` from the state envelope. Controller redirects here. */
  returnTo: string;
}

export class SsoHandleCallbackUseCase {
  constructor(
    private readonly db: Database,
    private readonly registry: SSOProviderRegistry,
    private readonly userRepository: UserRepository,
    private readonly externalIdentityRepository: ExternalIdentityRepository,
    private readonly tokenService: JwtTokenService,
    private readonly auditRepository: SsoAuditRepository,
    private readonly logger: Logger,
  ) {}

  async execute(input: SsoHandleCallbackInput): Promise<SsoHandleCallbackResult> {
    // 1. Verify HMAC state envelope.
    const secret = loadOAuthSecret('SSO_OAUTH_STATE_SECRET');
    const payload = verifyState<SsoStatePayload>(input.state, { secret });
    if (!payload) {
      throw new SSOError('OAUTH_STATE_INVALID', 'state envelope verify failed');
    }
    // Provider sanity check: the URL the IdP redirected to MUST match the
    // provider sealed in the state. Mismatch → tampering.
    if (payload.provider !== input.provider) {
      throw new SSOError('OAUTH_STATE_INVALID', 'state provider mismatch');
    }

    // 2. Consume the single-use nonce. Throws STATE_STORE_UNAVAILABLE on
    //    Redis outage (fail-CLOSED per WS11 denylist parity).
    const consumed = await consumeNonce(payload.nonce);
    if (!consumed) {
      throw new SSOError('OAUTH_STATE_INVALID', 'state nonce replay or unknown');
    }

    // 3. Link flow defense-in-depth: state.userId must match the cookie
    //    principal at callback time.
    if (payload.intent === 'link') {
      if (!input.authedUserId || input.authedUserId !== payload.userId) {
        throw new SSOError('OAUTH_STATE_INVALID', 'link intent without matching session');
      }
    }

    // 4. Exchange code with the IdP — extract a verified IdPIdentity.
    const provider: SSOProvider = this.registry.get(input.provider);
    const redirectUri = buildCallbackUri(input.callbackBaseUrl, input.provider);
    let identity: IdPIdentity;
    try {
      identity = await provider.handleCallback({
        code: input.code,
        redirectUri,
        fullCallbackUrl: input.fullCallbackUrl,
        expectedState: input.state,
        pkceVerifier: payload.pkceVerifier,
        expectedNonce: payload.oidcNonce,
      });
    } catch (err) {
      await this.appendAudit({
        userId: null,
        provider: payload.provider,
        kind: 'callback_error',
        ipAddress: input.deviceInfo.ipAddress ?? null,
        userAgent: input.deviceInfo.userAgent ?? null,
        detail: {
          code: err instanceof SSOError ? err.code : 'OAUTH_PROVIDER_ERROR',
          message: (err as any)?.message,
        },
      });
      if (err instanceof SSOError) throw err;
      throw new SSOError('OAUTH_PROVIDER_ERROR', 'IdP callback handler crashed', err);
    }

    // 5. Resolve the user per D-SSO-V1-4 (auto-link rules).
    let resolution: { user: User; outcome: SsoOutcomeKind };
    try {
      resolution = await this.resolveUser(payload, identity, input.authedUserId);
    } catch (err) {
      await this.appendAudit({
        userId: null,
        provider: payload.provider,
        kind: 'callback_error',
        ipAddress: input.deviceInfo.ipAddress ?? null,
        userAgent: input.deviceInfo.userAgent ?? null,
        detail: {
          code: err instanceof SSOError ? err.code : 'OAUTH_PROVIDER_ERROR',
          message: (err as any)?.message,
          providerSubject: identity.providerSubject,
        },
      });
      throw err;
    }

    // 6. Mint the Nomik session (same path as password login → first-party
    //    web/BFF flow, stamp WEB_BFF_CLIENT_ID for refresh client-binding).
    const tokenPair = await this.tokenService.generateTokenPair(resolution.user, WEB_BFF_CLIENT_ID, {
      ipAddress: input.deviceInfo.ipAddress,
      userAgent: input.deviceInfo.userAgent,
    });

    // 7. Audit the success.
    await this.appendAudit({
      userId: resolution.user.id,
      provider: payload.provider,
      kind: resolution.outcome,
      ipAddress: input.deviceInfo.ipAddress ?? null,
      userAgent: input.deviceInfo.userAgent ?? null,
      detail: {
        providerSubject: identity.providerSubject,
        emailAtLink: identity.email,
      },
    });

    this.logger.info('sso.callback.success', {
      provider: input.provider,
      outcome: resolution.outcome,
      userId: resolution.user.id,
    });

    return {
      outcome: resolution.outcome,
      user: resolution.user,
      accessToken: tokenPair.accessToken,
      refreshToken: tokenPair.refreshToken,
      sessionId: tokenPair.sessionId,
      returnTo: payload.returnTo,
    };
  }

  private async appendAudit(
    record: Parameters<SsoAuditRepository['append']>[0],
  ): Promise<void> {
    try {
      await this.auditRepository.append(record);
    } catch (err: any) {
      this.logger.warn('sso audit append failed (non-fatal)', { error: err?.message });
    }
  }

  private async resolveUser(
    payload: SsoStatePayload,
    identity: IdPIdentity,
    authedUserId: string | null,
  ): Promise<{ user: User; outcome: SsoOutcomeKind }> {
    // Link flow: state.userId is authoritative; insert a row pointing at it.
    if (payload.intent === 'link') {
      const user = await this.userRepository.findById(payload.userId!);
      if (!user) throw new SSOError('OAUTH_STATE_INVALID', 'link state references missing user');
      const existing = await this.externalIdentityRepository.findByProviderSubject(
        identity.providerSubject ? payload.provider : payload.provider,
        identity.providerSubject,
      );
      if (existing) {
        // Already linked — either to this user (idempotent) or another
        // (steal attempt). Both surface the same code; UI shows whether
        // the row already exists in /settings/security.
        throw new SSOError('PROVIDER_ALREADY_LINKED', 'identity already linked');
      }
      await this.createLinkRow(user.id, payload.provider, identity);
      return { user, outcome: 'link' };
    }

    // Sign-in flow: the (provider, sub) tuple is the canonical lookup.
    const existingLink = await this.externalIdentityRepository.findByProviderSubject(
      payload.provider,
      identity.providerSubject,
    );
    if (existingLink) {
      const user = await this.userRepository.findById(existingLink.userId);
      if (!user) {
        // Identity row points at a deleted user — orphan. The CASCADE
        // should have removed it; surface as state-invalid to avoid
        // an internal-error leak.
        throw new SSOError('OAUTH_STATE_INVALID', 'identity orphaned');
      }
      await this.externalIdentityRepository.touchLastLogin(existingLink.id);
      return { user, outcome: 'signin' };
    }

    // No link row. The next branch depends on the IdP's email verification.
    if (!identity.email) {
      // No email at all — extremely rare for Google; possible for some
      // future IdPs. Treat as unverified.
      throw new SSOError('IDP_EMAIL_UNVERIFIED', 'IdP did not return an email');
    }
    if (!identity.emailVerifiedByIdP) {
      const collision = await this.userRepository.findByEmail(identity.email.toLowerCase());
      if (collision) {
        throw new SSOError(
          'EMAIL_REQUIRES_PASSWORD_LINK',
          'IdP did not verify the email; sign in with password and link from Settings',
        );
      }
      throw new SSOError(
        'IDP_EMAIL_UNVERIFIED',
        'IdP did not verify the email; cannot sign up',
      );
    }

    // Auto-link: existing user with verified-matching email.
    const existingUser = await this.userRepository.findByEmail(identity.email.toLowerCase());
    if (existingUser) {
      await this.createLinkRow(existingUser.id, payload.provider, identity);
      return { user: existingUser, outcome: 'link' };
    }

    // Fresh signup.
    const created = await this.userRepository.createSsoUser({
      email: identity.email.toLowerCase().trim(),
      displayName: identity.displayName?.trim() || identity.email.split('@')[0],
      emailVerified: true,
      avatarUrl: identity.avatarUrl,
    });
    // Idempotent principal lift — required for downstream workspace flows.
    await ensureHumanPrincipal(this.db, created.id);
    await this.createLinkRow(created.id, payload.provider, identity);
    return { user: created, outcome: 'signup' };
  }

  private async createLinkRow(
    userId: UserId,
    provider: ProviderKind,
    identity: IdPIdentity,
  ): Promise<void> {
    const input: CreateExternalIdentityInput = {
      userId,
      provider,
      providerSubject: identity.providerSubject,
      emailAtLink: identity.email,
      displayName: identity.displayName,
      avatarUrl: identity.avatarUrl,
      rawClaims: identity.rawClaims,
    };
    try {
      await this.externalIdentityRepository.create(input);
    } catch (err: any) {
      if (err?.code === 'PROVIDER_ALREADY_LINKED') {
        throw new SSOError('PROVIDER_ALREADY_LINKED', 'identity already linked', err);
      }
      throw err;
    }
  }
}
