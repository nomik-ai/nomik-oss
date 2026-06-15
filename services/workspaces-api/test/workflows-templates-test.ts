#!/usr/bin/env tsx
// WS-WORKFLOWS Phase 5 follow-up — built-in template validation CI gate.
//
// Catches the gap we shipped Phase 5 with: connector_action steps inside the
// 5 built-in templates referenced action names that didn't exist in the
// connector registry (stripe.refund_invoice → stripe.refund, etc). Without
// this gate, drift between templates + connectors silently breaks
// `start_pipeline` + the connector-bundled flows at runtime.
//
// What it checks for every *.json under agent-runtime/templates/workflows/:
//   1. JSON parses.
//   2. WorkflowSpecSchema validates (catches schema drift).
//   3. lintSpec is clean (no dup ids / bad gotos / parallel.any_n without n).
//   4. Every connector_action step's (connector, action) pair resolves to
//      a real ConnectorActionDefinition in the registry.
//   5. Every sub_workflow workflow_id references another template in the set
//      (workspace-installed workflows aren't checked here; this catches
//      typos in the built-in set).
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:workflow-templates

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { safeParseSpec, lintSpec, type WorkflowSpec } from '../src/modules/workflows/domain/types';
import { getConnector } from '../src/modules/connectors/registry';

const TEMPLATES_ROOT = path.resolve(
  __dirname, '..', '..', '..', 'agent-runtime', 'templates', 'workflows',
);

// Synchronous discovery — keeps the test file free of top-level await
// (tsx-cjs doesn't support it). The template set is small; sync I/O at
// suite-launch is fine.
function discoverTemplatesSync(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.endsWith('.json')) out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

function collectStepKinds(spec: WorkflowSpec): Array<{ kind: string; step: Record<string, unknown> }> {
  const out: Array<{ kind: string; step: Record<string, unknown> }> = [];
  const walk = (steps: unknown[]): void => {
    for (const s of steps) {
      const step = s as { kind: string; children?: unknown[][] };
      out.push({ kind: step.kind, step: step as Record<string, unknown> });
      if (step.kind === 'parallel' && Array.isArray(step.children)) {
        for (const branch of step.children) walk(branch);
      }
    }
  };
  walk(spec.steps);
  return out;
}

const files = discoverTemplatesSync(TEMPLATES_ROOT);

test('at least one built-in template exists', () => {
  assert.ok(files.length > 0, `No *.json templates found under ${TEMPLATES_ROOT}`);
});

for (const file of files) {
  const rel = path.relative(TEMPLATES_ROOT, file);

  test(`${rel}: valid JSON + schema + lint`, () => {
    const raw = fs.readFileSync(file, 'utf8');
    let parsed: unknown;
    try { parsed = JSON.parse(raw); }
    catch (err) { assert.fail(`JSON parse failed: ${(err as Error).message}`); }

    const safe = safeParseSpec(parsed);
    assert.equal(safe.ok, true, !safe.ok ? `schema errors:\n${safe.errors.join('\n')}` : '');
    if (!safe.ok) return;

    const lintErrors = lintSpec(safe.spec);
    assert.deepEqual(lintErrors, [], `lint failed:\n${lintErrors.join('\n')}`);
  });
}

test('every connector_action step references a real (connector, action) pair', () => {
  let checked = 0;
  const failures: string[] = [];
  for (const file of files) {
    const raw = fs.readFileSync(file, 'utf8');
    const safe = safeParseSpec(JSON.parse(raw));
    if (!safe.ok) continue;
    for (const { kind, step } of collectStepKinds(safe.spec)) {
      if (kind !== 'connector_action') continue;
      checked++;
      const connectorKind = step.connector as string;
      const actionName = step.action as string;
      const connector = getConnector(connectorKind as never);
      if (!connector) {
        failures.push(`${path.relative(TEMPLATES_ROOT, file)} step ${step.id}: unknown connector kind '${connectorKind}'`);
        continue;
      }
      const action = (connector.actions ?? []).find((a) => a.name === actionName);
      if (!action) {
        const available = (connector.actions ?? []).map((a) => a.name).join(', ') || '(none)';
        failures.push(
          `${path.relative(TEMPLATES_ROOT, file)} step ${step.id}: ` +
          `connector '${connectorKind}' has no action '${actionName}'. Available: ${available}`,
        );
      }
    }
  }
  assert.ok(checked > 0, 'expected at least one connector_action across the templates');
  assert.deepEqual(failures, [], `\n${failures.join('\n')}`);
});

test('every sub_workflow step references a template in the built-in set', () => {
  const ids = new Set<string>();
  for (const file of files) {
    const raw = fs.readFileSync(file, 'utf8');
    const safe = safeParseSpec(JSON.parse(raw));
    if (safe.ok) ids.add(safe.spec.id);
  }
  const failures: string[] = [];
  for (const file of files) {
    const raw = fs.readFileSync(file, 'utf8');
    const safe = safeParseSpec(JSON.parse(raw));
    if (!safe.ok) continue;
    for (const { kind, step } of collectStepKinds(safe.spec)) {
      if (kind !== 'sub_workflow') continue;
      const targetId = step.workflow_id as string;
      if (!ids.has(targetId)) {
        failures.push(
          `${path.relative(TEMPLATES_ROOT, file)} step ${step.id}: ` +
          `sub_workflow references '${targetId}' which is not in the built-in template set`,
        );
      }
    }
  }
  assert.deepEqual(failures, [], `\n${failures.join('\n')}`);
});
