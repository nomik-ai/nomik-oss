// 🟡 INFRASTRUCTURE LAYER - Docker PTY Service (Container Shell Integration)

import * as pty from 'node-pty';
import { execFileSync } from 'child_process';
import { appEnv } from '../config/environment';
import { v4 as uuidv4 } from 'uuid';
import type { Logger } from 'winston';
import { PtyService, PtyProcess } from './PtyService';
import { TerminalDimensions } from '../../domain/entities/SandboxSession';

export class DockerPtyProcess implements PtyProcess {
  public readonly pid: number;
  public readonly ptyId: string;
  public readonly sessionId: string;
  private ptyProcess: pty.IPty;
  private dataCallbacks: ((data: string) => void)[] = [];
  private exitCallbacks: ((exitCode: number, signal?: string) => void)[] = [];
  public isAlive: boolean = true;
  private escapeSequenceBuffer: string = '';
  private tuiMode: boolean = false;
  private lastDataTime: number = 0;
  private initialPromptSeen: boolean = false;
  private lastPrompt: string = '';

  constructor(
    ptyId: string,
    sessionId: string,
    ptyProcess: pty.IPty,
    private readonly logger: Logger
  ) {
    this.ptyId = ptyId;
    this.sessionId = sessionId;
    this.ptyProcess = ptyProcess;
    this.pid = ptyProcess.pid;

    // Setup event handlers for PTY process with escape sequence buffering
    this.ptyProcess.onData((data: string) => {
      const now = Date.now();
      const timeSinceLastData = now - this.lastDataTime;
      this.lastDataTime = now;

      // Filter duplicate initial prompt
      if (!this.initialPromptSeen && data.includes('root@') && data.includes(':/workspace#')) {
        this.initialPromptSeen = true;
        this.lastPrompt = data;
        // Skip the first prompt to avoid duplication
        return;
      } else if (this.initialPromptSeen && data === this.lastPrompt && timeSinceLastData < 100) {
        // Skip duplicate prompt if it arrives within 100ms
        return;
      }

      // Buffer escape sequences for better handling
      if (data.includes('\x1b') || this.escapeSequenceBuffer) {
        this.escapeSequenceBuffer += data;

        // Process buffer if complete or timeout
        if (timeSinceLastData > 50 || this.escapeSequenceBuffer.length > 1000) {
          const processedData = this.processEscapeBuffer();
          this.dataCallbacks.forEach(callback => callback(processedData));
          this.escapeSequenceBuffer = '';
        } else {
          // Wait for more data
          setTimeout(() => {
            if (this.escapeSequenceBuffer) {
              const processedData = this.processEscapeBuffer();
              this.dataCallbacks.forEach(callback => callback(processedData));
              this.escapeSequenceBuffer = '';
            }
          }, 10);
        }
      } else {
        // No escape sequences, send immediately
        this.dataCallbacks.forEach(callback => callback(data));
      }
    });

    this.ptyProcess.onExit(({ exitCode, signal }) => {
      this.isAlive = false;
      this.logger.info('pty.process.exited', {
        ptyId,
        exitCode,
        signal: signal?.toString(),
      });
      this.exitCallbacks.forEach(callback => callback(exitCode, signal?.toString() || undefined));
    });
  }

  write(data: string): void {
    if (this.ptyProcess && this.isAlive) {
      try {
        // Handle special sequences for TUI applications
        if (this.tuiMode) {
          // Ensure proper escape sequence handling
          if (data === '\x1b[A' || data === '\x1b[B' || data === '\x1b[C' || data === '\x1b[D') {
            // Arrow keys - send with proper timing
            this.ptyProcess.write(data);
            return;
          }
        }
        this.ptyProcess.write(data);
      } catch (error) {
        this.logger.error('pty.write.error', {
          ptyId: this.ptyId,
          err: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  resize(dimensions: TerminalDimensions): void {
    this.logger.debug('pty.terminal.resized', {
      ptyId: this.ptyId,
      cols: dimensions.cols,
      rows: dimensions.rows,
    });
    if (this.ptyProcess && this.isAlive) {
      try {
        this.ptyProcess.resize(dimensions.cols, dimensions.rows);
        // Direct PTY resize without tmux
      } catch (error) {
        this.logger.error('pty.resize.error', {
          ptyId: this.ptyId,
          err: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  kill(signal: string = 'SIGTERM'): void {
    if (this.ptyProcess && this.isAlive) {
      try {
        this.ptyProcess.kill(signal as any);
        this.isAlive = false;
      } catch (error) {
        this.logger.error('pty.kill.error', {
          ptyId: this.ptyId,
          err: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  onData(callback: (data: string) => void): void {
    this.dataCallbacks.push(callback);
  }

  onExit(callback: (exitCode: number, signal?: string) => void): void {
    this.exitCallbacks.push(callback);
  }

  removeDataListener(callback: (data: string) => void): void {
    const index = this.dataCallbacks.indexOf(callback);
    if (index > -1) {
      this.dataCallbacks.splice(index, 1);
    }
  }

  removeExitListener(callback: (exitCode: number, signal?: string) => void): void {
    const index = this.exitCallbacks.indexOf(callback);
    if (index > -1) {
      this.exitCallbacks.splice(index, 1);
    }
  }

  /**
   * Process buffered escape sequences
   */
  private processEscapeBuffer(): string {
    let buffer = this.escapeSequenceBuffer;

    // Detect TUI mode activation
    if (!this.tuiMode) {
      if (buffer.includes('\x1b[?1049h') || buffer.includes('Choose the text style')) {
        this.tuiMode = true;
        this.logger.debug('pty.tui.activated', { ptyId: this.ptyId });
      }
    } else {
      // Detect TUI mode deactivation
      if (buffer.includes('\x1b[?1049l') || (buffer.includes('$') && !buffer.includes('claude'))) {
        this.tuiMode = false;
        this.logger.debug('pty.tui.deactivated', { ptyId: this.ptyId });
      }
    }

    // Clean up duplicate sequences in TUI mode. ANSI CSI (`\x1b[…`) sequences
    // are legit control characters here — we MATCH them to dedupe. no-control-regex
    // disabled by design.
    if (this.tuiMode) {
      // Remove duplicate screen clears
      // eslint-disable-next-line no-control-regex
      buffer = buffer.replace(/(\x1b\[2J){2,}/g, '\x1b[2J');
      // Remove duplicate cursor positioning
      // eslint-disable-next-line no-control-regex
      buffer = buffer.replace(/(\x1b\[\d+;\d+H)\1+/g, '$1');
    }

    return buffer;
  }
}

export class DockerPtyService implements PtyService {
  private activePtys = new Map<string, DockerPtyProcess>();
  private sessionLocks = new Map<string, Promise<PtyProcess>>();  // Prevent concurrent creation
  private stats = {
    totalCreated: 0,
    memoryUsage: 0
  };

  constructor(private readonly logger: Logger) {}

  async createPty(options: {
    containerId: string;
    sessionId: string;
    agentId: string;
    shell: string;
    dimensions: TerminalDimensions;
    environment?: Record<string, string>;
    workingDirectory?: string;
  }): Promise<PtyProcess> {
    // Check if we already have an alive PTY for this session
    const existingPty = this.activePtys.get(options.sessionId);
    if (existingPty && existingPty.isAlive) {
      this.logger.info('pty.session.reused', { sessionId: options.sessionId });
      // Update dimensions if changed
      if (options.dimensions) {
        existingPty.resize(options.dimensions);
      }
      return existingPty;
    }

    // Prevent concurrent creation race condition
    const existingLock = this.sessionLocks.get(options.sessionId);
    if (existingLock) {
      this.logger.debug('pty.session.lock.wait', { sessionId: options.sessionId });
      return existingLock;
    }

    // Create promise for PTY creation
    const createPromise = this.doCreatePty(options);
    this.sessionLocks.set(options.sessionId, createPromise);

    try {
      const pty = await createPromise;
      return pty;
    } finally {
      this.sessionLocks.delete(options.sessionId);
    }
  }

  private async doCreatePty(options: {
    containerId: string;
    sessionId: string;
    agentId: string;
    shell: string;
    dimensions: TerminalDimensions;
    environment?: Record<string, string>;
    workingDirectory?: string;
  }): Promise<PtyProcess> {
    const ptyId = uuidv4();

    try {
      // Build docker exec command for proper terminal emulation
      // IMPORTANT: We use -t flag for proper TTY allocation needed by Claude CLI
      // The terminal escape sequences require a real TTY to work properly
      const dockerCommand = '/usr/local/bin/docker';
      // Open the shell in the agent's durable, host-visible workspace (per-agent bind →
      // …/agent-workspace-shared/agents/<agentId>/workspace) so work persists and is visible on the
      // host, instead of the ephemeral image WORKDIR. See AGENT-SANDBOX-WORKSPACE.md.
      const workdir = options.workingDirectory || '/workspace/agent/workspace';
      const dockerArgs = [
        'exec',
        '-it',  // CRITICAL: Both interactive (-i) and TTY (-t) flags required for input to work
        '--user', 'agent',  // Connect as agent user instead of root for better security
        '-w', workdir  // Start in the per-agent durable workspace (not the ephemeral /workspace root)
      ];

      // Add environment variables
      const env: Record<string, string> = {
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        LANG: 'en_US.UTF-8',
        LC_ALL: 'en_US.UTF-8',
        // ANTHROPIC_API_KEY comes from the container env (set per-workspace by
        // CreateSessionUseCase from the vault; WS-ISO #4) — docker exec inherits,
        // so no host-env re-injection here.
        // Sandbox-reachable broker URL (tenant-network service alias) — the
        // docker-bridge gateway in dev (the host's localhost is unreachable from
        // inside the container); same value the container's main process gets at
        // create (DockerContainerService). See config/environment.ts nats.containerUrl.
        NATS_URL: appEnv.nats.containerUrl,
        // PR4 P3 phase 2c: NATS_CREDS is set on the container itself (per-agent user
        // JWT signed by the workspace's account) — docker exec inherits container env,
        // so the PTY child process picks it up without an explicit re-injection here.
        CLI_INSTANCE_ID: `${options.sessionId}-agent`,
        CLI_TYPE: 'claude-code',
        AGENT_ID: options.agentId,
        AGENT_TYPE: 'claude-code',
        SESSION_ID: options.sessionId,
        SANDBOX_ID: options.containerId
      };

      // Add all environment variables to docker exec command
      Object.entries(env).forEach(([key, value]) => {
        dockerArgs.push('-e', `${key}=${value}`);
      });

      if (options.environment) {
        Object.entries(options.environment).forEach(([key, value]) => {
          dockerArgs.push('-e', `${key}=${value}`);
        });
      }

      // Get the SANDBOX_ID from container name (format: sandbox-{SANDBOX_ID})
      let sandboxId: string = options.containerId;
      try {
        // Get container name which contains the sandbox ID. Argument-array form (no shell) so
        // options.containerId can never break out into shell metacharacters.
        const containerName = execFileSync('docker', ['inspect', options.containerId, '--format={{.Name}}'], { encoding: 'utf8' }).trim();
        if (containerName.startsWith('/sandbox-')) {
          sandboxId = containerName.substring('/sandbox-'.length);
          this.logger.debug('pty.sandbox_id.extracted', { sandboxId, containerName });
        } else if (containerName.startsWith('sandbox-')) {
          sandboxId = containerName.substring('sandbox-'.length);
        }
      } catch (error) {
        this.logger.warn('pty.sandbox_id.extract.failed', {
          containerId: options.containerId,
          err: error instanceof Error ? error.message : String(error),
        });
      }

      // Start a bash shell instead of Claude CLI directly
      // This allows users to interact with the terminal and run Claude when needed
      dockerArgs.push(
        options.containerId,
        '/bin/bash'
        // Removed '-l' flag to avoid login shell issues that cause double prompt
      );

      this.logger.info('pty.session.creating', {
        containerId: options.containerId,
        cols: options.dimensions.cols,
        rows: options.dimensions.rows,
        shell: 'bash',
      });
      // Redact `-e KEY=VALUE` pairs for secret-looking keys before logging.
      // The PTY launcher currently injects no secrets (ANTHROPIC_API_KEY rides
      // through the container env at `docker run` time, not via this code), but
      // defense-in-depth: any future caller that passes a secret via
      // options.environment must not leak it into world-readable stdout/logs.
      const SECRET_KEY_RE = /(KEY|TOKEN|SECRET|PASSWORD|CREDS|API_KEY)$|^(ANTHROPIC|OPENAI|GOOGLE|GEMINI)_/;
      const redacted = dockerArgs.map((arg, i) => {
        if (i === 0 || dockerArgs[i - 1] !== '-e' || !arg.includes('=')) return arg;
        const eq = arg.indexOf('=');
        const key = arg.slice(0, eq);
        return SECRET_KEY_RE.test(key) ? `${key}=***` : arg;
      });
      this.logger.debug('pty.docker.command', {
        cmd: dockerCommand,
        args: redacted,
      });

      // Create PTY process using node-pty
      // node-pty creates a real pseudo-terminal which Docker can interact with
      const ptyProcess = pty.spawn(dockerCommand, dockerArgs, {
        name: 'xterm-256color',
        cols: options.dimensions.cols,
        rows: options.dimensions.rows,
        cwd: process.cwd(),
        env: {
          ...process.env,
          PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'  // Ensure docker is in PATH
        } as any
      });

      const dockerPtyProcess = new DockerPtyProcess(ptyId, options.sessionId, ptyProcess, this.logger);

      this.activePtys.set(options.sessionId, dockerPtyProcess);
      this.stats.totalCreated++;

      // Setup comprehensive cleanup and monitoring on exit
      dockerPtyProcess.onExit((exitCode, signal) => {
        this.activePtys.delete(options.sessionId);
        this.logger.info('pty.session.terminated', {
          sessionId: options.sessionId,
          exitCode,
          signal,
        });

        // Log for debugging session termination patterns
        if (exitCode !== 0 && exitCode !== null) {
          this.logger.warn('pty.session.unexpected_exit', {
            sessionId: options.sessionId,
            exitCode,
            signal,
          });
        }
      });

      // Add process monitoring for stability
      const startTime = Date.now();
      this.logger.info('pty.session.started', {
        sessionId: options.sessionId,
        pid: ptyProcess.pid,
      });

      // Monitor session health every 30 seconds
      const healthMonitor = setInterval(() => {
        const uptime = Math.floor((Date.now() - startTime) / 1000);
        this.logger.debug('pty.session.health', {
          sessionId: options.sessionId,
          uptimeSec: uptime,
          pid: ptyProcess.pid,
        });

        // Check if process is still alive
        try {
          process.kill(ptyProcess.pid, 0); // Signal 0 checks if process exists
        } catch (error) {
          this.logger.warn('pty.process.dead', {
            sessionId: options.sessionId,
            pid: ptyProcess.pid,
          });
          clearInterval(healthMonitor);
          this.activePtys.delete(options.sessionId);
        }
      }, 30000);

      // Clear health monitor on exit
      dockerPtyProcess.onExit(() => {
        clearInterval(healthMonitor);
      });

      this.logger.info('pty.session.created', {
        sessionId: options.sessionId,
        pid: ptyProcess.pid,
      });
      return dockerPtyProcess;

    } catch (error) {
      this.logger.error('pty.session.create.failed', {
        containerId: options.containerId,
        err: error instanceof Error ? error.message : String(error),
      });
      throw new Error(`Failed to create PTY for container ${options.containerId}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  getPty(sessionId: string): PtyProcess | null {
    return this.activePtys.get(sessionId) || null;
  }

  async killPty(sessionId: string): Promise<void> {
    const pty = this.activePtys.get(sessionId);
    if (pty) {
      // Direct PTY kill without tmux detach
      this.logger.info('pty.session.terminating', { sessionId });

      // Now kill the PTY process
      pty.kill();
      this.activePtys.delete(sessionId);
      this.logger.info('pty.session.killed', { sessionId });
    }
  }

  getActivePtys(): PtyProcess[] {
    return Array.from(this.activePtys.values());
  }

  async shutdown(): Promise<void> {
    // Kill all active PTY processes
    const killPromises = Array.from(this.activePtys.values()).map(async (pty) => {
      try {
        pty.kill();
      } catch (error) {
        this.logger.error('pty.kill.shutdown.error', {
          ptyId: pty.ptyId,
          err: error instanceof Error ? error.message : String(error),
        });
      }
    });

    await Promise.all(killPromises);
    this.activePtys.clear();
  }

  getStats() {
    return {
      activePtys: this.activePtys.size,
      totalCreated: this.stats.totalCreated,
      memoryUsage: process.memoryUsage().heapUsed
    };
  }

}