// 🟡 INFRASTRUCTURE LAYER - Agent Service Dependency Injection Container

import type { Logger } from 'winston';

// Infrastructure
import { Database, bindAuthzInvalidateListener, bindKillswitchInvalidateListener, wireEntitlementProvider, type DbConfig } from '@nomik/platform';
import { PostgresAgentRepository } from '@infrastructure/repositories/PostgresAgentRepository';
import { RuntimeApiClient } from '@infrastructure/http/RuntimeApiClient';
import { TemplatesApiClient } from '@infrastructure/http/TemplatesApiClient';

// Domain

// Application
import { CreateAgentUseCase } from '@application/usecases/CreateAgentUseCase';
import { StartAgentUseCase } from '@application/usecases/StartAgentUseCase';
import { StopAgentUseCase } from '@application/usecases/StopAgentUseCase';
import { RestAgentUseCase } from '@application/usecases/RestAgentUseCase';
import { WakeAgentUseCase } from '@application/usecases/WakeAgentUseCase';
import { RetireAgentUseCase } from '@application/usecases/RetireAgentUseCase';

// Presentation
import { AgentController } from '@presentation/controllers/AgentController';

export interface AppConfig {
  database: DbConfig;
  server: {
    port: number;
    host: string;
  };
}

// Typed resolution keys (spec §3 — no string keys, no getService escape hatch).
// Symbol.for keeps one shared symbol per id within the process.
export const TYPES = {
  Logger: Symbol.for('Logger'),
  Database: Symbol.for('Database'),
  AgentRepository: Symbol.for('AgentRepository'),
  RuntimeApiClient: Symbol.for('RuntimeApiClient'),
  TemplatesApiClient: Symbol.for('TemplatesApiClient'),
  CreateAgentUseCase: Symbol.for('CreateAgentUseCase'),
  StartAgentUseCase: Symbol.for('StartAgentUseCase'),
  StopAgentUseCase: Symbol.for('StopAgentUseCase'),
  RestAgentUseCase: Symbol.for('RestAgentUseCase'),
  WakeAgentUseCase: Symbol.for('WakeAgentUseCase'),
  RetireAgentUseCase: Symbol.for('RetireAgentUseCase'),
  AgentController: Symbol.for('AgentController'),
} as const;

// Simple dependency injection without Inversify (avoiding complexity)
export class DIContainer {
  private dependencies: Map<symbol, unknown> = new Map();
  private config: AppConfig;
  private readonly logger: Logger;
  private isSetup: boolean = false;

  constructor(config: AppConfig, logger: Logger) {
    this.config = config;
    this.logger = logger;
    this.setupDependencies();
  }

  private setupDependencies(): void {
    const logger = this.logger;

    // Database Connection
    // D50: primary (request-path) pool — assert least-privilege so FORCE RLS engages.
    const dbConnection = new Database({ ...this.config.database, assertLeastPrivilege: true }, logger);

    // Repository - Updated to pass dbConnection correctly
    const agentRepository = new PostgresAgentRepository(dbConnection, logger);

    // External integrations
    const runtimeApiClient = new RuntimeApiClient();
    const templatesApiClient = new TemplatesApiClient();

    // Use Cases
    const createAgentUseCase = new CreateAgentUseCase(
      agentRepository,
      runtimeApiClient,
      templatesApiClient,
      dbConnection,
      logger,
    );
    const startAgentUseCase = new StartAgentUseCase(agentRepository, runtimeApiClient, logger);
    const stopAgentUseCase = new StopAgentUseCase(agentRepository, runtimeApiClient, logger);
    const restAgentUseCase = new RestAgentUseCase(agentRepository, logger);
    const wakeAgentUseCase = new WakeAgentUseCase(agentRepository, logger);
    const retireAgentUseCase = new RetireAgentUseCase(agentRepository, runtimeApiClient, logger);

    // Controllers
    const agentController = new AgentController(
      createAgentUseCase,
      startAgentUseCase,
      stopAgentUseCase,
      restAgentUseCase,
      wakeAgentUseCase,
      retireAgentUseCase,
      agentRepository,
      logger,
      runtimeApiClient
    );

    // Store dependencies
    this.dependencies.set(TYPES.Logger, logger);
    this.dependencies.set(TYPES.Database, dbConnection);
    this.dependencies.set(TYPES.AgentRepository, agentRepository);
    this.dependencies.set(TYPES.RuntimeApiClient, runtimeApiClient);
    this.dependencies.set(TYPES.TemplatesApiClient, templatesApiClient);
    this.dependencies.set(TYPES.CreateAgentUseCase, createAgentUseCase);
    this.dependencies.set(TYPES.StartAgentUseCase, startAgentUseCase);
    this.dependencies.set(TYPES.StopAgentUseCase, stopAgentUseCase);
    this.dependencies.set(TYPES.RestAgentUseCase, restAgentUseCase);
    this.dependencies.set(TYPES.WakeAgentUseCase, wakeAgentUseCase);
    this.dependencies.set(TYPES.RetireAgentUseCase, retireAgentUseCase);
    this.dependencies.set(TYPES.AgentController, agentController);

    this.isSetup = true;
  }

  get<T>(id: symbol): T {
    if (!this.isSetup) {
      throw new Error('Container not yet set up. Call initialize() first.');
    }

    const dependency = this.dependencies.get(id);
    if (!dependency) {
      throw new Error(`Dependency '${id.description ?? String(id)}' not found`);
    }
    return dependency as T;
  }

  async initialize(): Promise<void> {
    const logger = this.get<Logger>(TYPES.Logger);
    const dbConnection = this.get<Database>(TYPES.Database);

    try {
      await dbConnection.connect();
      // Seam A — install the quota tier authority. OSS: no-op (unlimited default);
      // Cloud: billing-backed StripeEntitlementProvider from ee/entitlements.
      await wireEntitlementProvider();
      // Cross-process authz + killswitch cache invalidation — see Database.subscribeAuthzInvalidate.
      await bindAuthzInvalidateListener(dbConnection).catch((err: any) => {
        logger.warn?.('authz invalidate LISTEN bind failed (non-fatal — falls back to TTL)', { error: String(err?.message || err) });
      });
      await bindKillswitchInvalidateListener(dbConnection).catch((err: any) => {
        logger.warn?.('killswitch invalidate LISTEN bind failed (non-fatal — falls back to TTL)', { error: String(err?.message || err) });
      });
      logger.info('Dependency injection container initialized successfully');
    } catch (error) {
      logger.error('Failed to initialize dependency injection container', { error });
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    const logger = this.get<Logger>(TYPES.Logger);
    const dbConnection = this.get<Database>(TYPES.Database);

    try {
      await dbConnection.close();
      logger.info('Dependency injection container closed successfully');
    } catch (error) {
      logger.error('Failed to close dependency injection container', { error });
      throw error;
    }
  }
}

// Factory function for creating container
export const createContainer = (config: AppConfig, logger: Logger): DIContainer => {
  return new DIContainer(config, logger);
};