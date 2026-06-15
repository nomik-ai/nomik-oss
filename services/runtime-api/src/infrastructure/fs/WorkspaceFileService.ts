// 🟡 INFRASTRUCTURE LAYER - Workspace file access (host bind), scoped + traversal-guarded.
//
// Backs the Workspace IDE's /fs API over the host-visible workspace, ALL scoped to the
// caller's workspaceId (resolved via operatorContext, set by the auth middleware):
//   - 'agent'  scope → <base>/<wsId>/agents/<agentId>/…  (per-agent, the agent's private dir)
//   - 'shared' scope → <base>/<wsId>/…                   (the workspace's projects/knowledge/…
//                                                         roots, matching the container mounts)
// Per docs/specs/SHARED-FOLDER-TENANT-ISOLATION.md (D-SFI-1) the shared root is per-workspace,
// not fleet-global. Every request is realpath-guarded so it can never escape (no `..`, no symlink
// break-out, no cross-tenant read). See AGENT-WORKSPACE-IDE-DESIGN.md §3.1/§4. runtime-api runs
// on the host, so this is direct fs.

import { promises as fs, createReadStream, ReadStream } from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { SHARED_WORKSPACE_CONFIG } from '../../config/SharedWorkspaceConfig';
import { AGENT_WORKSPACE_RESOLVER } from '../../config/AgentWorkspaceResolver';
import { assertCallerOwnsAgentWorkspace, currentOperator } from '../messaging/operatorContext';

const execFileP = promisify(execFile);

export type FsScope = 'shared' | 'agent';
export interface DirEntry { name: string; type: 'dir' | 'file'; size: number; mtime: number; }
export interface ListResult { scope: FsScope; id: string | null; path: string; entries: DirEntry[]; }
export interface ReadResult { name: string; path: string; size: number; mtime: number; binary: boolean; truncated: boolean; text?: string; }
export interface WriteResult { path: string; size: number; mtime: number; }
export interface SearchHit { path: string; line: number; text: string; }
export interface RawResult { stream: ReadStream; size: number; mime: string; }

export class ForbiddenPathError extends Error {}
/** Differentiated kinds so the controller envelope can name the actual missing thing.
 *   - 'agent'          : the agent isn't in agent.agents (resolver miss)
 *   - 'agent-workspace': the agent exists but its workspace dir hasn't been provisioned on disk
 *   - 'file'           : the path under a valid agent/shared dir doesn't exist
 *  Without this, every 404 reads as "file with ID '…' not found" and ops can't tell which
 *  layer is broken. */
export type NotFoundKind = 'agent' | 'agent-workspace' | 'file';
export class NotFoundError extends Error {
  constructor(public readonly kind: NotFoundKind, public readonly subjectId: string) {
    super(`${kind} ${subjectId} not found`);
  }
}

const READ_CAP = 2 * 1024 * 1024;             // 2 MB → larger files return metadata only
const RAW_CAP = 16 * 1024 * 1024;             // 16 MB → cap for raw image streaming
// Per-workspace shared folder (under /workspace/projects within the workspace's sandbox)
// where chat-shared uploads land. Tenant-scoped via operatorContext (D-SFI-1).
// (Upload size is capped by the route's express.raw limit; empty bodies are rejected by the controller.)
const UPLOADS_REL = 'projects/uploads';
// Entries hidden from the shared-scope ROOT listing — `agents/` is browsed via scope='agent'
// (which routes through AGENT_WORKSPACE_RESOLVER + the cross-workspace guard); exposing it
// under shared would let a viewer enumerate the workspace's agents bypassing those guards.
// Other internal markers (.provisioning/.provisioned dotfiles from D-SFI-11) are already
// hidden by the default !showHidden filter.
const SHARED_ROOT_HIDE = new Set(['agents']);
const SEARCH_CAP = 200;                        // max hits returned
const AGENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
// Only these extensions are served by /fs/raw (rendered via <img>). Restricting to images keeps the
// raw streamer from serving arbitrary HTML/JS as same-origin content.
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
};
// What /fs/raw streams same-origin: images (via <img>) + PDF (via <iframe>, the browser's sandboxed viewer).
// Restricted to inert content — no HTML/JS — so the raw streamer can never serve active same-origin content.
const RAW_MIME: Record<string, string> = { ...IMAGE_MIME, '.pdf': 'application/pdf' };
// Never listed/served (secrets + bulky/no-value). NOTE: legacy DENY_PREFIX entries
// for `_nats-backups`/`_volume-backup*` removed — those operator backup dirs never
// belonged inside SHARED_WORKSPACE_PATH in the first place (D-SFI-1 per-workspace
// layout means base-level dirs aren't reachable from any sandbox anyway).
const DENY_NAME = new Set(['.env', '.DS_Store']);
const DENY_PREFIX = ['.git'];
const DENY_EXT = new Set(['.key', '.pem', '.p12']);

export class WorkspaceFileService {
  /** Absolute root for a scope. agent → <base>/<wsId>/agents/<id>; shared → <base>/<wsId>/.
   *
   *  FIX-2 F-HIGH-1: async because the agent scope resolves agentId→workspaceId
   *  via the PG-backed resolver (cache-first; 60s TTL; throws on miss). The
   *  legacy flat layout fallback is gone — a missing mapping surfaces as a
   *  ForbiddenPathError rather than silently exposing another tenant's files.
   *
   *  D-SFI-1 (docs/specs/SHARED-FOLDER-TENANT-ISOLATION.md): the shared root is
   *  per-workspace, sourced from operatorContext. A request without a workspace
   *  context (e.g. a background loop misrouted here) fails closed with a
   *  ForbiddenPathError rather than silently reading another tenant's files. */
  private async root(scope: FsScope, id: string | null): Promise<string> {
    const base = SHARED_WORKSPACE_CONFIG.getHostPath();
    if (scope === 'shared') {
      const callerWs = currentOperator()?.workspaceId;
      if (!callerWs) throw new ForbiddenPathError('workspace context required for shared scope');
      return path.join(base, callerWs);
    }
    if (scope === 'agent') {
      if (!id || !AGENT_ID_RE.test(id)) throw new ForbiddenPathError('invalid agent id');
      let workspaceId: string;
      try {
        workspaceId = await AGENT_WORKSPACE_RESOLVER.getOrLoad(id);
      } catch {
        // Neither cache nor PG knows the agent — 404 'agent'.
        throw new NotFoundError('agent', id);
      }
      // R2-HIGH-1 — assertCallerOwnsAgentWorkspace throws CrossWorkspaceAccessError;
      // re-throw as ForbiddenPathError so the fs controller's existing mapping emits 403.
      try {
        assertCallerOwnsAgentWorkspace(id, workspaceId);
      } catch {
        throw new ForbiddenPathError(`agent ${id} belongs to a different workspace`);
      }
      const agentPath = SHARED_WORKSPACE_CONFIG.getAgentPath(id, workspaceId);
      // R2-LOW-1 — the agent exists in PG but its workspace dir isn't on disk yet
      // (docker mount provisions it at session-spawn time). Distinguish this from a
      // missing file-path so ops can tell "agent never spawned" from "file deleted".
      try {
        await fs.access(agentPath);
      } catch {
        throw new NotFoundError('agent-workspace', id);
      }
      return agentPath;
    }
    throw new ForbiddenPathError('invalid scope');
  }

  private denied(name: string): boolean {
    if (DENY_NAME.has(name)) return true;
    if (DENY_EXT.has(path.extname(name).toLowerCase())) return true;
    return DENY_PREFIX.some((p) => name === p || name.startsWith(p));
  }

  // D-SFI-1 scope-aware safe(): forbids scope='shared' callers from reaching the workspace's
  // agents/ subtree by path-laundering (`rel='agents/<id>/…'`). Agent dirs are scope='agent'
  // territory only — that branch routes through AGENT_WORKSPACE_RESOLVER + the cross-workspace
  // guard; the shared scope is for projects/knowledge/tools/datasets/models. The lexical check
  // runs BEFORE safe()'s existence probe so an attempt always fails ForbiddenPathError, never
  // leaks NotFound (which would reveal whether the target exists).
  private async safeScoped(scope: FsScope, root: string, rel: string, mustExist = true): Promise<string> {
    if (scope === 'shared') {
      const absLexical = path.resolve(root, String(rel || '').replace(/^[/\\]+/, '') || '.');
      const agentsRoot = path.join(root, 'agents');
      if (absLexical === agentsRoot || absLexical.startsWith(agentsRoot + path.sep)) {
        throw new ForbiddenPathError(rel);
      }
    }
    return this.safe(root, rel, mustExist);
  }

  // Resolve `rel` under `root` with symlink-escape protection. When mustExist is false (writes),
  // the deepest EXISTING ancestor must still resolve inside the root. Assumes root() already
  // verified `root` itself exists (root()'s agent-scope branch does so explicitly).
  private async safe(root: string, rel: string, mustExist = true): Promise<string> {
    const abs = path.resolve(root, String(rel || '').replace(/^[/\\]+/, '') || '.');
    // 1) Lexical containment first — rejects `..` escapes as Forbidden regardless of existence,
    //    and before we touch the filesystem.
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new ForbiddenPathError(rel);
    // 2) Realpath containment — also catches symlink break-outs (and resolves existence below).
    const rootReal = await fs.realpath(root);
    let probe = abs;
    let real: string | null = null;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      try { real = await fs.realpath(probe); break; }
      catch {
        if (mustExist) throw new NotFoundError('file', rel);
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }
    if (!real || (real !== rootReal && !real.startsWith(rootReal + path.sep))) {
      throw new ForbiddenPathError(rel);
    }
    return abs;
  }

  // The agent ids that have a workspace dir — powers the explorer's scope switcher.
  // Scoped to the caller's workspace per D-SFI-1: only the agents under
  // <base>/<callerWs>/agents/ are returned. The legacy flat layout (<base>/agents/<id>) was
  // retired in commit 2cdabcf3 (F-HIGH-1) — no enumeration path remains. A request without
  // a workspace context fails closed with a ForbiddenPathError.
  async listAgents(): Promise<string[]> {
    const callerWs = currentOperator()?.workspaceId;
    if (!callerWs) throw new ForbiddenPathError('workspace context required for listAgents');
    const base = SHARED_WORKSPACE_CONFIG.getHostPath();
    const agentsDir = path.join(base, callerWs, 'agents');
    const ids: string[] = [];
    try {
      const dirents = await fs.readdir(agentsDir, { withFileTypes: true });
      for (const d of dirents) if (d.isDirectory() && AGENT_ID_RE.test(d.name)) ids.push(d.name);
    } catch { /* no such dir — workspace has no agents yet, return empty */ }
    return ids.sort((a, b) => a.localeCompare(b));
  }

  async list(scope: FsScope, id: string | null, rel: string, showHidden = false): Promise<ListResult> {
    const abs = await this.safeScoped(scope, await this.root(scope, id), rel || '.');
    const dirents = await fs.readdir(abs, { withFileTypes: true });
    // D-SFI-1: at the shared scope ROOT (workspace root), hide entries that aren't
    // user-browsable (agents/ has its own scope; see SHARED_ROOT_HIDE).
    const atSharedRoot = scope === 'shared' && (!rel || rel === '.' || rel === '/');
    const entries: DirEntry[] = [];
    for (const d of dirents) {
      if (this.denied(d.name)) continue;
      if (!showHidden && d.name.startsWith('.')) continue;
      if (atSharedRoot && SHARED_ROOT_HIDE.has(d.name)) continue;
      try {
        const st = await fs.stat(path.join(abs, d.name)); // follows symlinks; dir/file resolved
        entries.push({ name: d.name, type: st.isDirectory() ? 'dir' : 'file', size: st.size, mtime: st.mtimeMs });
      } catch { /* unreadable entry — skip */ }
    }
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    return { scope, id, path: rel || '', entries };
  }

  async read(scope: FsScope, id: string | null, rel: string): Promise<ReadResult> {
    const abs = await this.safeScoped(scope, await this.root(scope, id), rel);
    if (this.denied(path.basename(abs))) throw new ForbiddenPathError(rel);
    const st = await fs.stat(abs);
    if (!st.isFile()) throw new NotFoundError('file', rel);
    const meta = { name: path.basename(abs), path: rel, size: st.size, mtime: st.mtimeMs };
    if (st.size > READ_CAP) return { ...meta, binary: false, truncated: true };
    const buf = await fs.readFile(abs);
    if (buf.subarray(0, 8000).includes(0)) return { ...meta, binary: true, truncated: false };
    return { ...meta, binary: false, truncated: false, text: buf.toString('utf8') };
  }

  async write(scope: FsScope, id: string | null, rel: string, content: string): Promise<WriteResult> {
    const abs = await this.safeScoped(scope, await this.root(scope, id), rel, false);
    if (this.denied(path.basename(abs))) throw new ForbiddenPathError(rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
    const st = await fs.stat(abs);
    return { path: rel, size: st.size, mtime: st.mtimeMs };
  }

  // Write raw bytes (binary-safe — used by uploads). Same scope/traversal/deny guards as write().
  async writeBinary(scope: FsScope, id: string | null, rel: string, data: Buffer): Promise<WriteResult> {
    const abs = await this.safeScoped(scope, await this.root(scope, id), rel, false);
    if (this.denied(path.basename(abs))) throw new ForbiddenPathError(rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, data);
    const st = await fs.stat(abs);
    return { path: rel, size: st.size, mtime: st.mtimeMs };
  }

  // A collision-safe rel path under shared projects/uploads for `filename` ("foo.pdf" → "foo (1).pdf"…).
  private async uniqueUploadRel(filename: string): Promise<string> {
    const clean = path.basename(String(filename || 'file')).replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 120) || 'file';
    if (this.denied(clean)) throw new ForbiddenPathError(clean);
    const dirAbs = path.join(await this.root('shared', null), UPLOADS_REL);
    await fs.mkdir(dirAbs, { recursive: true });
    const ext = path.extname(clean);
    const stem = clean.slice(0, clean.length - ext.length) || 'file';
    let name = clean;
    for (let i = 1; ; i++) {
      try { await fs.access(path.join(dirAbs, name)); name = `${stem} (${i})${ext}`; } catch { break; }
    }
    return `${UPLOADS_REL}/${name}`;
  }

  // Save uploaded bytes into the shared uploads folder (readable by ALL agents). Returns the WORKSPACE
  // path (/workspace/projects/uploads/<name>) so the caller can drop it straight into a chat message.
  async uploadToShared(filename: string, data: Buffer): Promise<WriteResult> {
    const rel = await this.uniqueUploadRel(filename);
    const r = await this.writeBinary('shared', null, rel, data);
    return { ...r, path: `/workspace/${rel}` };
  }

  // Copy an existing (possibly agent-private) file into the shared uploads folder so peers can read it.
  // Returns the new shared WORKSPACE path. Same-workspace only: copyToShared targets the caller's
  // workspace uploads dir (via shared root → operatorContext.workspaceId); a cross-workspace
  // 'agent' source resolves via AGENT_WORKSPACE_RESOLVER + assertCallerOwnsAgentWorkspace and
  // therefore can't cross tenant lines.
  //
  // FIX-3 (audit 2026-05-28) — belt-and-suspenders: explicit srcWorkspaceId == destWorkspaceId
  // assertion before the copyFile. The existing safeScoped + assertCallerOwnsAgentWorkspace
  // SHOULD prevent cross-workspace already (and does today), but a future regression in the
  // resolver or operatorContext middleware would otherwise be silent. This explicit check
  // fails closed regardless of resolver state.
  async copyToShared(srcScope: FsScope, srcId: string | null, srcRel: string): Promise<WriteResult> {
    const srcRoot = await this.root(srcScope, srcId);
    const srcAbs = await this.safeScoped(srcScope, srcRoot, srcRel);
    if (this.denied(path.basename(srcAbs))) throw new ForbiddenPathError(srcRel);
    const sst = await fs.stat(srcAbs);
    if (!sst.isFile()) throw new NotFoundError('file', srcRel);
    const destRoot = await this.root('shared', null);
    // FIX-3: both roots are <base>/<wsId>/... for in-workspace ops. Source and destination
    // workspaceIds MUST share the same parent under SHARED_WORKSPACE_PATH. If they ever diverge,
    // either the agent resolver returned wrong data or operatorContext was hijacked — either way,
    // fail closed before any tenant data crosses.
    const base = SHARED_WORKSPACE_CONFIG.getHostPath();
    const srcWsId = path.relative(base, srcRoot).split(path.sep)[0];
    const destWsId = path.relative(base, destRoot).split(path.sep)[0];
    if (!srcWsId || !destWsId || srcWsId !== destWsId) {
      throw new ForbiddenPathError(`cross-workspace copy denied (src=${srcWsId} dest=${destWsId})`);
    }
    const rel = await this.uniqueUploadRel(path.basename(srcAbs));
    const destAbs = await this.safeScoped('shared', destRoot, rel, false);
    await fs.copyFile(srcAbs, destAbs);
    const st = await fs.stat(destAbs);
    return { path: `/workspace/${rel}`, size: st.size, mtime: st.mtimeMs };
  }

  // Stream raw bytes for an image (<img>) or PDF (<iframe>). Same scope/traversal/deny guards as read;
  // only inert image/PDF extensions are allowed, and the size is capped.
  async rawFile(scope: FsScope, id: string | null, rel: string): Promise<RawResult> {
    const abs = await this.safeScoped(scope, await this.root(scope, id), rel);
    if (this.denied(path.basename(abs))) throw new ForbiddenPathError(rel);
    const mime = RAW_MIME[path.extname(abs).toLowerCase()];
    if (!mime) throw new NotFoundError('file', rel); // raw only serves images + pdf
    const st = await fs.stat(abs);
    if (!st.isFile()) throw new NotFoundError('file', rel);
    if (st.size > RAW_CAP) throw new ForbiddenPathError(rel);
    return { stream: createReadStream(abs), size: st.size, mime };
  }

  // Stream ANY non-denied file as a download (served attachment, never rendered → safe for any type) so the
  // IDE is never a dead-end on a format it can't preview (Office docs, archives, video/audio, …).
  async rawDownload(scope: FsScope, id: string | null, rel: string): Promise<{ stream: ReadStream; size: number; name: string }> {
    const abs = await this.safeScoped(scope, await this.root(scope, id), rel);
    if (this.denied(path.basename(abs))) throw new ForbiddenPathError(rel);
    const st = await fs.stat(abs);
    if (!st.isFile()) throw new NotFoundError('file', rel);
    return { stream: createReadStream(abs), size: st.size, name: path.basename(abs) };
  }

  async search(scope: FsScope, id: string | null, query: string): Promise<SearchHit[]> {
    if (!query || query.length < 2) return [];
    const rootReal = await fs.realpath(await this.root(scope, id));
    // D-SFI-1: shared scope root is the workspace root (<base>/<wsId>/) — exclude agents/
    // from ripgrep so a shared search can't path-launder into per-agent dirs (which are
    // their own scope, gated by AGENT_WORKSPACE_RESOLVER + cross-workspace assert).
    const sharedExcludes = scope === 'shared' ? ['-g', '!agents/**'] : [];
    try {
      const { stdout } = await execFileP(
        'rg',
        ['--line-number', '--no-heading', '--color=never', '--max-count', '5', '-S', '--hidden',
          '-g', '!.git', '-g', '!*.env',
          ...sharedExcludes,
          '--', query, '.'],
        { cwd: rootReal, timeout: 8000, maxBuffer: 4 * 1024 * 1024 }
      );
      const hits: SearchHit[] = [];
      for (const line of stdout.split('\n')) {
        const m = line.match(/^(.+?):(\d+):(.*)$/);
        if (m) hits.push({ path: m[1].replace(/^\.\//, ''), line: Number(m[2]), text: m[3].slice(0, 240) });
        if (hits.length >= SEARCH_CAP) break;
      }
      return hits;
    } catch (e: any) {
      if (e && e.code === 1) return []; // ripgrep exit 1 = no matches
      throw e;
    }
  }
}
