// 🔵 APPLICATION LAYER — built-in workflow provisioner.
//
// Loads JSON workflow templates from agent-runtime/templates/workflows/ and
// installs missing ones into a target workspace. Called from
// CreateWorkspaceUseCase.execute() post-commit so every new workspace ships
// with the standard set (feature-pipeline + connector-bundled templates).
//
// Idempotent by spec.id: if the workflow already exists in the workspace,
// the installer skips it (no version churn). On parse / install failure,
// each template is independent — one bad apple doesn't sink the others.
//
// Best-effort by design: install failures log + are surfaced as the return
// value, but never throw to the caller. Workspace creation must NOT roll
// back because a template install hiccup — the workflows can be installed
// later (manually or by a backfill script that calls this same installer).

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Logger } from 'winston';
import type { WorkflowRepository } from '../domain/WorkflowRepository';
import { safeParseSpec, lintSpec, type WorkflowSpec } from '../domain/types';

// Resolves to the agent-runtime templates dir from any service that imports
// us. The path walk is intentional — workspaces-api lives in
// services/workspaces-api/src/modules/workflows/, so up 5 to repo root,
// then into agent-runtime/templates/workflows.
function defaultTemplatesRoot(): string {
  return path.resolve(__dirname, '..', '..', '..', '..', '..', 'agent-runtime', 'templates', 'workflows');
}

export interface InstallResult {
  installed: string[];    // workflow ids successfully created
  skipped: string[];      // workflow ids that already existed
  failed: Array<{ id: string; reason: string }>;
}

/** Load + validate ONE built-in template spec by its `id` (e.g.
 *  'wf_stripe_dunning_recovery'). Standalone (no repo/logger) so the HTTP
 *  template-spec endpoint and the recipes "Start → instantiate workflow" flow
 *  can reuse the exact same discover+parse+validate path the installer uses.
 *  Returns null when no template declares that id. */
export async function loadBuiltInTemplateSpec(
  templateId: string,
  templatesRoot: string = defaultTemplatesRoot(),
): Promise<WorkflowSpec | null> {
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile() && e.name.endsWith('.json')) files.push(full);
    }
  };
  await walk(templatesRoot);
  for (const file of files.sort()) {
    let parsed: unknown;
    try { parsed = JSON.parse(await fs.readFile(file, 'utf8')); } catch { continue; }
    const safe = safeParseSpec(parsed);
    if (safe.ok && safe.spec.id === templateId) return safe.spec;
  }
  return null;
}

export class BuiltInWorkflowInstaller {
  constructor(
    private readonly workflowRepo: WorkflowRepository,
    private readonly logger: Logger,
    private readonly templatesRoot: string = defaultTemplatesRoot(),
  ) {}

  /** Discover every `*.json` template under templatesRoot (recursive). */
  private async discoverTemplates(): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries: import('node:fs').Dirent[];
      try { entries = await fs.readdir(dir, { withFileTypes: true }); }
      catch { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await walk(full);
        else if (e.isFile() && e.name.endsWith('.json')) out.push(full);
      }
    };
    await walk(this.templatesRoot);
    return out.sort();
  }

  /** Install every discovered template into the workspace. Skip if a row
   *  with the same spec.id already exists (idempotent on workspace re-bootstrap). */
  async installToWorkspace(workspaceId: string, authorId: string): Promise<InstallResult> {
    const result: InstallResult = { installed: [], skipped: [], failed: [] };
    const files = await this.discoverTemplates();

    for (const file of files) {
      let raw: string;
      try { raw = await fs.readFile(file, 'utf8'); }
      catch (err) {
        result.failed.push({ id: path.basename(file), reason: `read failed: ${(err as Error).message}` });
        continue;
      }

      let parsed: unknown;
      try { parsed = JSON.parse(raw); }
      catch (err) {
        result.failed.push({ id: path.basename(file), reason: `JSON parse failed: ${(err as Error).message}` });
        continue;
      }

      const safe = safeParseSpec(parsed);
      if (!safe.ok) {
        result.failed.push({ id: path.basename(file), reason: `spec validation failed: ${safe.errors.join('; ')}` });
        continue;
      }
      const spec: WorkflowSpec = safe.spec;
      // Built-ins ship from files and MUST declare a stable `id` — the skip-if-exists
      // idempotency below keys on it. A missing id is a packaging defect; unlike an
      // agent-proposed workflow (where the server mints one), we surface it as failed.
      if (!spec.id) {
        result.failed.push({ id: path.basename(file), reason: 'built-in spec must declare a stable `id` (wf_<slug>) for idempotent install' });
        continue;
      }
      const id = spec.id;
      const lintErrs = lintSpec(spec);
      if (lintErrs.length > 0) {
        result.failed.push({ id, reason: `lint failed: ${lintErrs.join('; ')}` });
        continue;
      }

      // Idempotent: skip if already installed (any version).
      try {
        const existing = await this.workflowRepo.getById(workspaceId, id);
        if (existing) {
          result.skipped.push(id);
          continue;
        }
      } catch (err) {
        result.failed.push({ id, reason: `getById failed: ${(err as Error).message}` });
        continue;
      }

      try {
        await this.workflowRepo.create({
          workspaceId,
          spec,
          authorKind: 'human',                              // synthetic "human:system" provenance
          authorId,
          approved: true,                                   // system templates are live on install
        });
        result.installed.push(id);
      } catch (err) {
        result.failed.push({ id, reason: `create failed: ${(err as Error).message}` });
      }
    }

    return result;
  }
}
