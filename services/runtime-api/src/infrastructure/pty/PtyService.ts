// 🟡 INFRASTRUCTURE LAYER - PTY Service Interface (Backend Container Integration)

import { TerminalDimensions } from '../../domain/entities/SandboxSession';

export interface PtyProcess {
  readonly pid: number;
  readonly ptyId: string;
  readonly sessionId: string;
  write(data: string): void;
  resize(dimensions: TerminalDimensions): void;
  kill(signal?: string): void;
  onData(callback: (data: string) => void): void;
  onExit(callback: (exitCode: number, signal?: string) => void): void;
  removeDataListener(callback: (data: string) => void): void;
  removeExitListener(callback: (exitCode: number, signal?: string) => void): void;
}

export interface PtyService {
  // Create PTY process for container shell
  createPty(options: {
    containerId: string;
    sessionId: string;
    agentId: string;  // Agent ID for memory persistence
    shell: string;
    dimensions: TerminalDimensions;
    environment?: Record<string, string>;
    workingDirectory?: string;  // Container cwd for the shell (defaults to per-agent workspace)
  }): Promise<PtyProcess>;

  // Get existing PTY process
  getPty(sessionId: string): PtyProcess | null;

  // Kill PTY process
  killPty(sessionId: string): Promise<void>;

  // Get all active PTY processes
  getActivePtys(): PtyProcess[];

  // Cleanup and shutdown
  shutdown(): Promise<void>;

  // Service health and stats
  getStats(): {
    activePtys: number;
    totalCreated: number;
    memoryUsage: number;
  };
}