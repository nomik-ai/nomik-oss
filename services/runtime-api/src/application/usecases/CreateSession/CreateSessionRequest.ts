// 🟢 APPLICATION LAYER - Create Session Request DTO

import { TerminalDimensions } from '../../../domain/entities/SandboxSession';

export interface CreateSessionRequest {
  readonly agentId: string;
  readonly userId: string;        // control-plane principal (the human's id), from the verified JWT — required
  readonly userName: string;      // control-plane principal display name, from the verified JWT — required
  readonly workspaceId: string;   // the active workspace the session runs in — required
  // ORACLE-UNIFICATION (2026-06-03 — docs/specs/ORACLE-UNIFICATION.md §5 P3+P4): canonical
  // classification. Drives the gate at session-create:
  //   'specialist' (default) → enforce workspace.fleet_status='active' (≥1 active LLM
  //                  connector_binding). 412 'fleet-dormant' when the workspace hasn't connected
  //                  an LLM provider yet.
  //   'oracle'     → enforce oracle_quota.status != 'hard_capped'. 429 'quota-exhausted' on the
  //                  hard cap. Skips the fleet gate (Oracle runs on Nomik-hosted LLM via
  //                  oraclePrep + NOMIK_ORACLE_ENGINE; no BYO key needed).
  // The caller (agents-api StartAgentUseCase) decides based on agent.kind. Callers that don't
  // pass `kind` default to 'specialist'.
  readonly kind?: 'oracle' | 'specialist';
  readonly sandboxId?: string;  // Now optional - backend will generate if not provided
  readonly cliType?: 'claude-code' | 'gemini' | 'openai';  // Multi-CLI support
  readonly autonomous?: boolean;  // Run the autonomous agent worker in the container
  readonly persona?: Record<string, unknown>;  // Agent persona (identity/skills/org) → workspace/.memory/persona.json
  readonly model?: string;  // model for both CLI and worker (cost/capability choice)
  readonly engine?: string; // autonomous worker engine: 'claude' (default) | 'codex' | 'gemini' | 'external' | … (AGENT-MULTI-SDK-ENGINE-DESIGN.md)
  // next-UX P4 frame 22 (A3c) — external-brain endpoint, resolved by agents-api from the binding
  // (only present for engine='external'). Injected as EXTERNAL_AGENT_URL; an external session bypasses
  // the fleet_status LLM-connector gate (its brain is the external endpoint, not a workspace LLM connector).
  readonly externalAgentEndpoint?: string;
  // Make-before-break (AGENT-GRACEFUL-LIFECYCLE.md §8.2): 'gated' boots the worker hot (NATS up,
  // durable consumer bound, persona loaded) but NOT consuming the inbox until an `activate` control.
  // Lets a replacement boot + prove healthy alongside the running old worker without two pullers on
  // the single durable consumer. Unset = consume immediately (the fresh-create default; zero change).
  readonly workerActivation?: 'gated';
  readonly configuration?: Partial<SessionConfigurationDto>;
}

export interface SessionConfigurationDto {
  readonly shell?: string; // '/bin/bash', '/bin/zsh', etc.
  readonly workingDirectory?: string; // '/workspace', '/home/agent', etc.
  readonly dimensions?: TerminalDimensions; // { cols: 120, rows: 30 }
  readonly environment?: Record<string, string>; // Custom env vars
}

// Request validation
export function validateCreateSessionRequest(request: CreateSessionRequest): void {
  // Validate agent ID
  if (!request.agentId || typeof request.agentId !== 'string') {
    throw new Error('Agent ID is required and must be a string');
  }

  if (request.agentId.trim().length === 0) {
    throw new Error('Agent ID cannot be empty');
  }

  // WS-ISO: every session carries a real {principal, workspaceId}; no anonymous create.
  if (!request.userId || typeof request.userId !== 'string' || !request.userId.trim()) {
    throw new Error('userId is required (authenticated principal)');
  }
  if (!request.userName || typeof request.userName !== 'string' || !request.userName.trim()) {
    throw new Error('userName is required (authenticated principal display name)');
  }
  if (!request.workspaceId || typeof request.workspaceId !== 'string' || !request.workspaceId.trim()) {
    throw new Error('workspaceId is required (the active workspace for this session)');
  }

  // UUID validation — strict, no dev-test escape.
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!uuidRegex.test(request.agentId.trim())) {
    throw new Error('agentId must be a valid UUID');
  }

  // Validate sandbox ID if provided (it's now optional)
  if (request.sandboxId) {
    if (typeof request.sandboxId !== 'string') {
      throw new Error('Sandbox ID must be a string if provided');
    }

    if (request.sandboxId.trim().length === 0) {
      throw new Error('Sandbox ID cannot be empty if provided');
    }

    // UUID validation for sandbox ID — strict, no dev-test escape.
    if (!uuidRegex.test(request.sandboxId.trim())) {
      throw new Error('sandboxId must be a valid UUID');
    }
  }

  // Validate CLI type if provided
  if (request.cliType !== undefined) {
    const validCliTypes = ['claude-code', 'gemini', 'openai'];
    if (!validCliTypes.includes(request.cliType)) {
      throw new Error(`CLI type must be one of: ${validCliTypes.join(', ')}`);
    }
  }

  // Validate configuration if provided
  if (request.configuration) {
    validateSessionConfiguration(request.configuration);
  }
}

function validateSessionConfiguration(config: Partial<SessionConfigurationDto>): void {
  // Validate shell
  if (config.shell !== undefined) {
    if (typeof config.shell !== 'string' || config.shell.trim().length === 0) {
      throw new Error('Shell must be a non-empty string');
    }

    // Only paths that actually exist in the image (Dockerfile installs claude-code +
    // codex globally to /usr/local/bin). Gemini and gpt4 CLIs were never installed
    // (F4, WS-CONTAINER PR2). zsh is in the image today; the broader image-trim
    // (D-CT-2) removes it in PR3, which will prune this allowlist further.
    const allowedShells = [
      '/bin/bash',
      '/bin/zsh',
      '/usr/local/bin/claude',
      '/usr/local/bin/codex',
    ];
    if (!allowedShells.includes(config.shell)) {
      throw new Error(`Shell must be one of: ${allowedShells.join(', ')}`);
    }
  }

  // Validate working directory
  if (config.workingDirectory !== undefined) {
    if (typeof config.workingDirectory !== 'string' || config.workingDirectory.trim().length === 0) {
      throw new Error('Working directory must be a non-empty string');
    }

    if (!config.workingDirectory.startsWith('/')) {
      throw new Error('Working directory must be an absolute path');
    }
  }

  // Validate dimensions
  if (config.dimensions) {
    const { cols, rows } = config.dimensions;

    if (typeof cols !== 'number' || cols < 10 || cols > 500) {
      throw new Error('Terminal columns must be a number between 10 and 500');
    }

    if (typeof rows !== 'number' || rows < 5 || rows > 100) {
      throw new Error('Terminal rows must be a number between 5 and 100');
    }
  }

  // Validate environment variables
  if (config.environment) {
    if (typeof config.environment !== 'object' || config.environment === null) {
      throw new Error('Environment must be an object');
    }

    Object.entries(config.environment).forEach(([key, value]) => {
      if (typeof key !== 'string' || key.trim().length === 0) {
        throw new Error('Environment variable names must be non-empty strings');
      }

      if (typeof value !== 'string') {
        throw new Error('Environment variable values must be strings');
      }

      // Validate environment variable name format
      const envNameRegex = /^[A-Z_][A-Z0-9_]*$/;
      if (!envNameRegex.test(key)) {
        throw new Error(`Invalid environment variable name: ${key}. Must contain only uppercase letters, numbers, and underscores, starting with a letter or underscore.`);
      }
    });

    // Check for reserved environment variables
    const reservedVars = ['PATH', 'HOME', 'USER', 'SHELL'];
    const providedVars = Object.keys(config.environment);
    const conflicts = providedVars.filter(v => reservedVars.includes(v));

    if (conflicts.length > 0) {
      throw new Error(`Cannot override reserved environment variables: ${conflicts.join(', ')}`);
    }
  }
}