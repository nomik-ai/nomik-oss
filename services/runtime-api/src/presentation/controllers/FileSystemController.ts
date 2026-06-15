// 🔴 PRESENTATION LAYER - Workspace file-system controller (the IDE /fs API).
//
// Thin HTTP layer over WorkspaceFileService: validates {scope,id,path}, maps errors to status codes.
// Read-first; write is enabled (operator edit). See AGENT-WORKSPACE-IDE-DESIGN.md.

import { Request, Response } from 'express';
import { ApiResponse, createLogger } from '@nomik/platform';
import {
  WorkspaceFileService,
  FsScope,
  ForbiddenPathError,
  NotFoundError,
} from '../../infrastructure/fs/WorkspaceFileService';
import { ContainerFileService } from '../../infrastructure/fs/ContainerFileService';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'FileSystemController' });

const SCOPES: FsScope[] = ['shared', 'agent'];

export class FileSystemController {
  constructor(
    private readonly files: WorkspaceFileService,
    private readonly container: ContainerFileService,
  ) {}

  private parse(req: Request): { scope: FsScope; id: string | null; path: string } | null {
    const scope = String(req.query.scope || '') as FsScope;
    if (!SCOPES.includes(scope)) return null;
    const id = scope === 'agent' ? String(req.query.id || '') : null;
    if (scope === 'agent' && !id) return null;
    const reqPath = typeof req.query.path === 'string' ? req.query.path : '';
    return { scope, id, path: reqPath };
  }

  private fail(res: Response, e: unknown): void {
    if (e instanceof ForbiddenPathError) { res.status(403).json(ApiResponse.forbiddenProblem('You do not have permission to access this resource', res.req.path)); return; }
    // R2-LOW-1 — name the actual missing layer (agent / agent-workspace / file) so ops
    // can tell "wrong id" from "agent never spawned" from "file deleted" at a glance.
    if (e instanceof NotFoundError) { res.status(404).json(ApiResponse.notFoundProblem(e.kind, e.subjectId, res.req.path)); return; }
    // Routine fs errno conditions are not server faults — the workspace is written concurrently by
    // agents, so a dir can vanish (ENOENT) or turn out to be a file (ENOTDIR) between the guard and the
    // read, and perms can deny (EACCES/EPERM). Map them to 4xx so the IDE shows a clean state, not a 500.
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') { res.status(404).json(ApiResponse.notFoundProblem('file', '', res.req.path)); return; }
    if (code === 'EACCES' || code === 'EPERM') { res.status(403).json(ApiResponse.forbiddenProblem('You do not have permission to access this resource', res.req.path)); return; }
    logger.error('fs.error', { err: e instanceof Error ? e.message : String(e) });
    res.status(500).json(ApiResponse.internalServerProblem('Filesystem error', res.req.path));
  }

  // GET /fs/list?scope=shared|agent[&id=<agentId>][&path=<rel>][&hidden=true]
  async list(req: Request, res: Response): Promise<void> {
    const a = this.parse(req);
    if (!a) { res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', req.path, { errors: [{ field: 'scope', message: 'scope (shared|agent) [+id for agent]', value: req.query.scope }] })); return; }
    try { res.json(ApiResponse.success(await this.files.list(a.scope, a.id, a.path, req.query.hidden === 'true'))); }
    catch (e) { this.fail(res, e); }
  }

  // GET /fs/read?scope&id&path
  async read(req: Request, res: Response): Promise<void> {
    const a = this.parse(req);
    if (!a || !a.path) { res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', req.path, { errors: [{ field: 'path', message: 'scope + path required', value: req.query.path }] })); return; }
    try { res.json(ApiResponse.success(await this.files.read(a.scope, a.id, a.path))); }
    catch (e) { this.fail(res, e); }
  }

  // GET /fs/container/list?agentId&path — list a dir in the agent's LIVE container (beyond the bind).
  async containerList(req: Request, res: Response): Promise<void> {
    const agentId = String(req.query.agentId || '');
    if (!agentId) { res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', req.path, { errors: [{ field: 'agentId', message: 'agentId required', value: req.query.agentId }] })); return; }
    const reqPath = typeof req.query.path === 'string' ? req.query.path : '';
    try { res.json(ApiResponse.success(await this.container.list(agentId, reqPath))); }
    catch (e) { this.fail(res, e); }
  }

  // GET /fs/container/read?agentId&path — read a file from the agent's LIVE container.
  async containerRead(req: Request, res: Response): Promise<void> {
    const agentId = String(req.query.agentId || '');
    const reqPath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!agentId || !reqPath) { res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', req.path, { errors: [{ field: 'path', message: 'agentId + path required', value: req.query.path }] })); return; }
    try { res.json(ApiResponse.success(await this.container.read(agentId, reqPath))); }
    catch (e) { this.fail(res, e); }
  }

  // GET /fs/agents — agent ids that have a workspace dir (for the explorer scope switcher).
  async agents(_req: Request, res: Response): Promise<void> {
    try { res.json(ApiResponse.success(await this.files.listAgents())); }
    catch (e) { this.fail(res, e); }
  }

  // GET /fs/raw?scope&id&path — stream raw image bytes (rendered via <img> in the IDE).
  async raw(req: Request, res: Response): Promise<void> {
    const a = this.parse(req);
    if (!a || !a.path) { res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', req.path, { errors: [{ field: 'path', message: 'scope + path required', value: req.query.path }] })); return; }
    try {
      // ?download=1 → serve ANY non-denied file as an attachment (the IDE's universal fallback for
      // formats it can't render). Otherwise stream inline as image/PDF.
      if (req.query.download) {
        const { stream, size, name } = await this.files.rawDownload(a.scope, a.id, a.path);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', String(size));
        res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/["\\]/g, '')}"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        stream.on('error', () => { if (!res.headersSent) res.status(500).end(); else res.end(); });
        stream.pipe(res);
        return;
      }
      const { stream, size, mime } = await this.files.rawFile(a.scope, a.id, a.path);
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Length', String(size));
      res.setHeader('Content-Disposition', 'inline');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=30');
      stream.on('error', () => { if (!res.headersSent) res.status(500).end(); else res.end(); });
      stream.pipe(res);
    } catch (e) { this.fail(res, e); }
  }

  // GET /fs/search?scope&id&q
  async search(req: Request, res: Response): Promise<void> {
    const a = this.parse(req);
    if (!a) { res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', req.path, { errors: [{ field: 'scope', message: 'scope required', value: req.query.scope }] })); return; }
    try { res.json(ApiResponse.success(await this.files.search(a.scope, a.id, String(req.query.q || '')))); }
    catch (e) { this.fail(res, e); }
  }

  // PUT /fs/write?scope&id&path   body: { content: string }
  async write(req: Request, res: Response): Promise<void> {
    const a = this.parse(req);
    if (!a || !a.path) { res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', req.path, { errors: [{ field: 'path', message: 'scope + path required', value: req.query.path }] })); return; }
    if (typeof req.body?.content !== 'string') { res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', req.path, { errors: [{ field: 'content', message: 'content (string) required', value: typeof req.body?.content }] })); return; }
    try { res.json(ApiResponse.success(await this.files.write(a.scope, a.id, a.path, req.body.content))); }
    catch (e) { this.fail(res, e); }
  }

  // POST /fs/upload?name=<filename>   body: raw file bytes (express.raw). Lands in shared projects/uploads/.
  async upload(req: Request, res: Response): Promise<void> {
    const name = typeof req.query.name === 'string' ? req.query.name : '';
    const data = req.body;
    if (!name) { res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', req.path, { errors: [{ field: 'name', message: 'name (query) required', value: req.query.name }] })); return; }
    // Strip traversal sequences, leading slashes and NUL before the name reaches the fs layer
    // (defense-in-depth at the boundary — uploadToShared also basenames it). Reject if nothing safe remains.
    const safeName = name.replace(/\.\.\//g, '').replace(/^\/+/, '').replace(/\0/g, '');
    if (!safeName || safeName.includes('..')) { res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', req.path, { errors: [{ field: 'name', message: 'invalid file name', value: req.query.name }] })); return; }
    if (!Buffer.isBuffer(data) || data.length === 0) { res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', req.path, { errors: [{ field: 'body', message: 'file bytes required', value: typeof data }] })); return; }
    try { res.status(201).json(ApiResponse.success(await this.files.uploadToShared(safeName, data))); }
    catch (e) { this.fail(res, e); }
  }

  // POST /fs/copy   body: { scope, id?, path }   → copy a (possibly private) file into shared projects/uploads/.
  async copy(req: Request, res: Response): Promise<void> {
    const scope = String(req.body?.scope || '') as FsScope;
    if (!SCOPES.includes(scope)) { res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', req.path, { errors: [{ field: 'scope', message: 'scope (shared|agent) required', value: req.body?.scope }] })); return; }
    const id = scope === 'agent' ? String(req.body?.id || '') : null;
    const reqPath = typeof req.body?.path === 'string' ? req.body.path : '';
    if ((scope === 'agent' && !id) || !reqPath) { res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Validation failed', req.path, { errors: [{ field: 'path', message: 'scope + path (+id for agent) required', value: req.body?.path }] })); return; }
    try { res.status(201).json(ApiResponse.success(await this.files.copyToShared(scope, id, reqPath))); }
    catch (e) { this.fail(res, e); }
  }
}
