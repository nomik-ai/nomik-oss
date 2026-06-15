// 🟡 INFRASTRUCTURE LAYER - Composition root (plain constructor injection)
// Wires the accounts-api object graph with plain `new` + a Map keyed by TYPES
// symbols (matches the agents/runtime DI style). No Inversify, no decorators.

import type { Logger } from 'winston';
import type { RequestHandler } from 'express';

import { Database, bindAuthzInvalidateListener, createAuthMiddleware, createS2sFetch, type DbConfig } from '@nomik/platform';
import { ErasePersonalDataUseCase } from '@application/usecases/ErasePersonalDataUseCase';
import { JwtTokenService, JwtConfig } from '@infrastructure/services/JwtTokenService';
import { PostgresJwtKeyRepository } from '@infrastructure/repositories/PostgresJwtKeyRepository';
import { PostgresUserRepository } from '@infrastructure/repositories/PostgresUserRepository';
import { PostgresSessionRepository } from '@infrastructure/repositories/PostgresSessionRepository';
import { PostgresPrincipalRepository } from '@infrastructure/repositories/PostgresPrincipalRepository';
import { PostgresExternalIdentityRepository } from '@infrastructure/repositories/PostgresExternalIdentityRepository';
import { PostgresSsoAuditRepository } from '@infrastructure/repositories/PostgresSsoAuditRepository';
import { RegisterUserUseCase } from '@application/usecases/RegisterUserUseCase';
import { LoginUserUseCase } from '@application/usecases/LoginUserUseCase';
import { SsoStartFlowUseCase } from '@application/usecases/sso/SsoStartFlowUseCase';
import { SsoHandleCallbackUseCase } from '@application/usecases/sso/SsoHandleCallbackUseCase';
import { ListIdentitiesUseCase, UnlinkIdentityUseCase } from '@application/usecases/sso/SsoIdentitiesUseCase';
import { SSOProviderRegistry } from '@infrastructure/sso/SSOProviderRegistry';
import { AuthController } from '@presentation/controllers/AuthController';
import { MeContextController } from '@presentation/controllers/MeContextController';
import { SsoController } from '@presentation/controllers/SsoController';
import { PostgresOrganizationRepository } from '@infrastructure/repositories/PostgresOrganizationRepository';
import { OrganizationController } from '@presentation/controllers/OrganizationController';
import { PostgresPushDeviceRepository } from '@infrastructure/repositories/PostgresPushDeviceRepository';
import { WebPushSender } from '@infrastructure/services/WebPushSender';
import { DeliverNotificationUseCase } from '@application/usecases/DeliverNotificationUseCase';
import type { SsoConfig } from '../../config/environment';

export const TYPES = {
  Logger: Symbol.for('Logger'),
  Database: Symbol.for('Database'),
  JwtKeyRepository: Symbol.for('JwtKeyRepository'),
  JwtTokenService: Symbol.for('JwtTokenService'),
  UserRepository: Symbol.for('UserRepository'),
  PostgresSessionRepository: Symbol.for('PostgresSessionRepository'),
  RegisterUserUseCase: Symbol.for('RegisterUserUseCase'),
  LoginUserUseCase: Symbol.for('LoginUserUseCase'),
  AuthController: Symbol.for('AuthController'),
  AuthMiddleware: Symbol.for('AuthMiddleware'),
  PostgresPrincipalRepository: Symbol.for('PostgresPrincipalRepository'),
  MeContextController: Symbol.for('MeContextController'),
  SsoController: Symbol.for('SsoController'),
  OrganizationRepository: Symbol.for('OrganizationRepository'),
  OrganizationController: Symbol.for('OrganizationController'),
  PushDeviceRepository: Symbol.for('PushDeviceRepository'),
  DeliverNotificationUseCase: Symbol.for('DeliverNotificationUseCase')
};

export interface AppConfig {
  database: DbConfig;
  jwt: JwtConfig;
  server: {
    port: number;
    host: string;
  };
  sso?: SsoConfig;
  /** workspaces-api base URL — target of the GDPR personal-data erase s2s call. */
  workspacesApiUrl: string;
  /** App origin — base for notification deep links in push/email. */
  appUrl: string;
  /** Reply-To for out-of-band notification email fallback. */
  emailReplyTo: string;
  /** Web Push VAPID keys (empty ⇒ push channel disabled). */
  push: { vapidPublicKey: string; vapidPrivateKey: string; vapidSubject: string };
}

export class DIContainer {
  private readonly deps = new Map<symbol, unknown>();
  private readonly db: Database;
  private readonly config: AppConfig;

  constructor(config: AppConfig, logger: Logger) {
    this.config = config;

    // D50: primary (request-path) pool — assert least-privilege so FORCE RLS engages.
    const db = new Database({ ...config.database, assertLeastPrivilege: true }, logger);
    const sessionRepository = new PostgresSessionRepository(db, logger);
    // PR6 JWKS: keyring repo for the RS256 active+previous keys. The token
    // service uses it to mint with the active `kid` + verify by kid; the JWKS
    // endpoint serves the publishable set. Container.initialize() seeds the
    // active row from the env PEMs on the first boot after migration 005.
    const jwtKeyRepository = new PostgresJwtKeyRepository(db, logger);
    const userRepository = new PostgresUserRepository(db, logger);
    const tokenService = new JwtTokenService(config.jwt, sessionRepository, userRepository, jwtKeyRepository, logger);
    const registerUserUseCase = new RegisterUserUseCase(userRepository, tokenService, logger);
    const loginUserUseCase = new LoginUserUseCase(userRepository, tokenService, logger);
    const authController = new AuthController(
      registerUserUseCase,
      loginUserUseCase,
      tokenService,
      userRepository,
      logger
    );

    // Shared verifier + injected session-revocation check. accounts is the only
    // service that checks DB revocation: a logged-out (revoked) session is filtered
    // out by findByAccessToken, so "no session" => reject.
    const authMiddleware: RequestHandler = createAuthMiddleware({
      requireActive: true,
      checkRevoked: async (_claims, token) => {
        const session = await sessionRepository.findByAccessToken(token);
        if (!session || session.is_revoked) return true;
        if (session.id) await sessionRepository.updateLastUsed(session.id);
        return false;
      }
    });

    this.db = db;
    this.deps.set(TYPES.Logger, logger);
    this.deps.set(TYPES.Database, db);
    this.deps.set(TYPES.PostgresSessionRepository, sessionRepository);
    this.deps.set(TYPES.JwtKeyRepository, jwtKeyRepository);
    this.deps.set(TYPES.JwtTokenService, tokenService);
    this.deps.set(TYPES.UserRepository, userRepository);
    this.deps.set(TYPES.RegisterUserUseCase, registerUserUseCase);
    this.deps.set(TYPES.LoginUserUseCase, loginUserUseCase);
    this.deps.set(TYPES.AuthController, authController);
    this.deps.set(TYPES.AuthMiddleware, authMiddleware);

    // D45 — personal context default on identity.principals (humans only).
    // SECURITY-FIXES Ticket 1 — erase ACTUALLY erases: the use-case calls
    // workspaces-api over s2s to destroy connector credentials + notification PII,
    // then clears context_default. s2sFetch auto-mints the accounts-api service token.
    const principalRepository = new PostgresPrincipalRepository(db, logger);
    const s2sFetch = createS2sFetch({ callerService: 'accounts-api' });
    const erasePersonalDataUseCase = new ErasePersonalDataUseCase(
      principalRepository, s2sFetch, config.workspacesApiUrl, logger,
    );
    const meContextController = new MeContextController(principalRepository, erasePersonalDataUseCase, logger);
    this.deps.set(TYPES.PostgresPrincipalRepository, principalRepository);
    this.deps.set(TYPES.MeContextController, meContextController);

    // NOTIFICATION-ENGINE — identity-scoped push-device registry + the delivery
    // plane (web-push + email fallback). The workspaces-api DeliveryDispatcher
    // drives `deliverNotificationUseCase` over s2s; the owner manages devices via
    // /v1/me/push-*. VAPID-less deploys construct a no-op sender (push disabled).
    const pushDeviceRepository = new PostgresPushDeviceRepository(db, logger);
    const webPushSender = new WebPushSender(
      {
        publicKey: config.push.vapidPublicKey,
        privateKey: config.push.vapidPrivateKey,
        subject: config.push.vapidSubject,
      },
      logger,
    );
    const deliverNotificationUseCase = new DeliverNotificationUseCase(
      pushDeviceRepository,
      webPushSender,
      userRepository,
      config.appUrl,
      config.emailReplyTo,
      logger,
    );
    this.deps.set(TYPES.PushDeviceRepository, pushDeviceRepository);
    this.deps.set(TYPES.DeliverNotificationUseCase, deliverNotificationUseCase);

    // next-UX P5 — organization tier (mig 015). Membership-scoped (no RLS); org_id is metadata only.
    const organizationRepository = new PostgresOrganizationRepository(db, logger);
    const organizationController = new OrganizationController(organizationRepository, logger);
    this.deps.set(TYPES.OrganizationRepository, organizationRepository);
    this.deps.set(TYPES.OrganizationController, organizationController);

    // WS-SSO-V1 — Google + GitHub OAuth at sign-in / sign-up.
    if (config.sso) {
      const ssoRegistry = new SSOProviderRegistry({
        google: config.sso.google.enabled
          ? {
              enabled: true,
              clientId: config.sso.google.clientId,
              clientSecret: config.sso.google.clientSecret,
            }
          : undefined,
      });
      const externalIdentityRepository = new PostgresExternalIdentityRepository(db, logger);
      const ssoAuditRepository = new PostgresSsoAuditRepository(db, logger);
      const startFlow = new SsoStartFlowUseCase(ssoRegistry, logger);
      const handleCallback = new SsoHandleCallbackUseCase(
        db,
        ssoRegistry,
        userRepository,
        externalIdentityRepository,
        tokenService,
        ssoAuditRepository,
        logger,
      );
      const listIdentities = new ListIdentitiesUseCase(externalIdentityRepository);
      const unlinkIdentity = new UnlinkIdentityUseCase(
        userRepository,
        externalIdentityRepository,
        ssoAuditRepository,
        logger,
      );
      const ssoController = new SsoController(
        ssoRegistry,
        startFlow,
        handleCallback,
        listIdentities,
        unlinkIdentity,
        {
          allowedReturnOrigins: config.sso.allowedReturnOrigins,
          defaultReturnUrl: config.sso.defaultReturnUrl,
          callbackBaseUrl: config.sso.callbackBaseUrl,
          errorPageUrl: config.sso.errorPageUrl,
        },
        logger,
      );
      this.deps.set(TYPES.SsoController, ssoController);
    }
  }

  get<T>(serviceIdentifier: symbol): T {
    const dep = this.deps.get(serviceIdentifier);
    if (dep === undefined) {
      throw new Error(`Dependency not found: ${String(serviceIdentifier)}`);
    }
    return dep as T;
  }

  async initialize(): Promise<void> {
    await this.db.connect();
    const logger = this.get<Logger>(TYPES.Logger);
    // Cross-process authz-cache invalidation listener — see Database.subscribeAuthzInvalidate.
    await bindAuthzInvalidateListener(this.db).catch((err: any) => {
      logger.warn?.('authz invalidate LISTEN bind failed (non-fatal — falls back to TTL)', { error: String(err?.message || err) });
    });
    // PR6 JWKS — first-boot seed: if no active key exists, insert one with the
    // env-provided PEMs (so existing deployments keep minting/verifying with
    // their pre-PR6 keypair while the keyring takes over). kid = SHA-256 of
    // the public PEM truncated to 16 hex; stable across restarts.
    try {
      const jwtKeyRepo = this.get<PostgresJwtKeyRepository>(TYPES.JwtKeyRepository);
      // BUG-FIX (2026-05-25): seed with NORMALIZED PEM. bootstrap-dev.sh writes
      // base64-encoded PEMs into JWT_{PRIVATE,PUBLIC}_KEY env vars; un-normalized
      // seed wrote base64 to auth.jwt_keys, then JwtTokenService.getActiveSigner
      // read base64 from DB and passed it to jwt.sign which threw "must be an
      // asymmetric key when using RS256". Same normalizer as JwtTokenService +
      // the platform's auth-verifier — accepts raw PEM AND base64-encoded PEM.
      const normalize = (raw: string): string => {
        if (!raw) return raw;
        if (raw.includes('-----BEGIN')) return raw;
        try { const d = Buffer.from(raw, 'base64').toString('utf8'); if (d.includes('-----BEGIN')) return d; } catch { /* fall through */ }
        return raw;
      };
      const pubPem = normalize(this.config.jwt.accessTokenPublicKey);
      const privPem = normalize(this.config.jwt.accessTokenPrivateKey);
      const kid = require('crypto')
        .createHash('sha256')
        .update(pubPem)
        .digest('hex')
        .slice(0, 16);
      await jwtKeyRepo.seedActiveFromPem(kid, pubPem, privPem);
    } catch (err) {
      logger.warn('JWKS keyring seed skipped (continuing with env-PEMs only)', { err: (err as Error).message });
    }
    logger.info('Composition root initialized successfully');
  }

  async shutdown(): Promise<void> {
    const logger = this.get<Logger>(TYPES.Logger);
    try {
      await this.db.close();
      logger.info('Application shutdown complete');
    } catch (error) {
      logger.error('Error during shutdown', { error });
      throw error;
    }
  }
}

export function createContainer(config: AppConfig, logger: Logger): DIContainer {
  return new DIContainer(config, logger);
}
