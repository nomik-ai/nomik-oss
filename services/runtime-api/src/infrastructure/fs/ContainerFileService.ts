// 🟡 INFRASTRUCTURE LAYER — live container filesystem (read-only), beyond the host bind.
//
// Browses an agent's RUNNING container rootfs via `docker exec` (ls/head), so the IDE can show what's
// inside the container — packages, /etc, /tmp, logs — not just the host-bind workspace. Read-only by
// design. Commands are passed as argv arrays (never a shell string) so a path can't inject. Paths are
// interpreted relative to the container root `/` (the whole rootfs is intentionally browsable).
//
// D-SFI-1 audit FIX-1 (2026-05-28): cross-workspace guard. Previously this service only validated the
// agentId shape — a caller authenticated to workspace A could read workspace B's container by knowing
// its agentId (CRITICAL leak — bypassed everything the host-side WorkspaceFileService isolation closed).
// Now: resolve the agent's workspace via AGENT_WORKSPACE_RESOLVER and assertCallerOwnsAgentWorkspace
// (operatorContext guard) before any docker exec. Same shape as the R2-HIGH-1 guard in WorkspaceFileService.root.
import * as path from 'path';
import { DockerContainerService } from '../docker/DockerContainerService';
import { DirEntry, ReadResult, ForbiddenPathError, NotFoundError } from './WorkspaceFileService';
import { AGENT_WORKSPACE_RESOLVER } from '../../config/AgentWorkspaceResolver';
import { assertCallerOwnsAgentWorkspace } from '../messaging/operatorContext';

const AGENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const READ_CAP = 2 * 1024 * 1024; // 2 MB → larger files reported as truncated

export interface ContainerListResult { agentId: string; path: string; entries: DirEntry[]; }

export class ContainerFileService {
  constructor(private readonly docker: DockerContainerService) {}

  private async containerId(agentId: string): Promise<string> {
    if (!AGENT_ID_RE.test(agentId)) throw new ForbiddenPathError('invalid agent id');
    // FIX-1: enforce that the caller's workspace owns this agent BEFORE touching the
    // container. Without this, any authenticated workspace could docker-exec into any
    // other workspace's running sandbox by knowing the agentId — the host-side file
    // isolation (D-SFI-1) is irrelevant once you can shell into the container.
    let agentWorkspaceId: string;
    try {
      agentWorkspaceId = await AGENT_WORKSPACE_RESOLVER.getOrLoad(agentId);
    } catch {
      // Resolver can't find the agent → 404 (same shape as WorkspaceFileService.root agent branch).
      throw new NotFoundError('agent', agentId);
    }
    try {
      assertCallerOwnsAgentWorkspace(agentId, agentWorkspaceId);
    } catch {
      // Cross-workspace probe — fail closed as 403 (ForbiddenPathError → controller maps to 403).
      throw new ForbiddenPathError(`agent ${agentId} belongs to a different workspace`);
    }
    const id = await this.docker.findContainerIdByAgentId(agentId);
    if (!id) throw new NotFoundError('agent-workspace', agentId);
    return id;
  }

  // Requested path is relative to the container root; reject control chars, then absolutize.
  private abs(rel: string): string {
    const r = String(rel || '');
    if (/[\0\n\r]/.test(r)) throw new ForbiddenPathError('invalid path');
    return path.posix.resolve('/', r);
  }

  async list(agentId: string, rel: string): Promise<ContainerListResult> {
    const cid = await this.containerId(agentId);
    const abs = this.abs(rel);
    const { stdout, exitCode } = await this.docker.execCapture(cid, ['ls', '-Ap', '--', abs]);
    if (exitCode !== 0) throw new NotFoundError('file', rel);
    const entries: DirEntry[] = stdout
      .toString('utf8')
      .split('\n')
      .filter(Boolean)
      .map((name) => {
        const isDir = name.endsWith('/');
        return { name: isDir ? name.slice(0, -1) : name, type: isDir ? 'dir' : 'file', size: 0, mtime: 0 } as DirEntry;
      })
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    return { agentId, path: rel, entries };
  }

  async read(agentId: string, rel: string): Promise<ReadResult> {
    const cid = await this.containerId(agentId);
    const abs = this.abs(rel);
    // head -c (CAP+1) so we can tell "exactly at cap" from "over cap" (→ truncated).
    const { stdout, exitCode } = await this.docker.execCapture(cid, ['head', '-c', String(READ_CAP + 1), '--', abs]);
    if (exitCode !== 0) throw new NotFoundError('file', rel);
    const name = path.posix.basename(abs);
    const meta = { name, path: rel, size: stdout.length, mtime: 0 };
    if (stdout.length > READ_CAP) return { ...meta, binary: false, truncated: true };
    if (stdout.subarray(0, 8000).includes(0)) return { ...meta, binary: true, truncated: false };
    return { ...meta, binary: false, truncated: false, text: stdout.toString('utf8') };
  }
}
