#!/usr/bin/env node
// WS6 Phase 2F rollout — one-shot migration: legacy on-disk agent memory →
// workspace.knowledge_item rows. After the MCP cutover (Phase 2D+2E), agents
// write knowledge through workspaces-api HTTP only; this script reclaims any
// pre-cutover .memory/ content so the migration isn't lossy.
//
// Layout it walks (shared-workspace bind-mount convention from
// services/runtime-api/src/config/SharedWorkspaceConfig.ts):
//
//   <SHARED_WORKSPACE_PATH or ~/agent-workspace-shared>/
//     <workspaceId>/agents/<agentId>/workspace/.memory/    ← workspace-scoped
//       skills/<name>/SKILL.md                  → type='skill'
//       agent-memory/<kind>/<slug>.md           → type='learning' (kind tag)
//       retros/<ts>-<slug>.md                   → type='retro'
//       memories.ndjson                         → type='memory' (one per line)
//     agents/<agentId>/workspace/.memory/                  ← legacy unscoped
//       (skipped — no workspace id to attribute to; warn)
//
// Idempotency: each insert sets the `migrated-from-disk` tag + a `path:<rel>`
// tag (the original file path). Re-running skips items whose path tag already
// exists in workspace.knowledge_item for that workspace.
//
// Embeddings are NOT written (the EmbeddingService runs in workspaces-api).
// Keyword/FTS search works immediately (the trigger populates `fts` on insert);
// semantic search picks up these rows once a backfill writes embeddings, OR
// when an agent edits the row through the HTTP API.
//
// Usage:
//   DATABASE_URL=postgresql://… node scripts/migrate-workspace-memory.mjs           # dry-run
//   DATABASE_URL=postgresql://… node scripts/migrate-workspace-memory.mjs --apply   # write
//   --source=/path/to/shared overrides $SHARED_WORKSPACE_PATH
//   --workspace=<uuid> restricts to a single workspace

import { readdir, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { homedir } from 'node:os';
import pg from 'pg';

const args = new Map();
for (const a of process.argv.slice(2)) {
  if (a === '--apply') args.set('apply', true);
  else if (a.startsWith('--source=')) args.set('source', a.slice(9));
  else if (a.startsWith('--workspace=')) args.set('workspace', a.slice(12));
}
const APPLY = !!args.get('apply');
const SOURCE = args.get('source') || process.env.SHARED_WORKSPACE_PATH || join(homedir(), 'agent-workspace-shared');
const ONLY_WS = args.get('workspace') || null;

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required (point at the consolidated agentworkspace_auth DB).');
  process.exit(1);
}
if (!existsSync(SOURCE)) {
  console.error(`source not found: ${SOURCE} — set --source or SHARED_WORKSPACE_PATH`);
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

function uuidLooking(s) { return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s); }
async function isDir(p) { try { return (await stat(p)).isDirectory(); } catch { return false; } }
async function read(p) { try { return await readFile(p, 'utf8'); } catch { return null; } }
async function entries(p) { try { return await readdir(p, { withFileTypes: true }); } catch { return []; } }

// One scan pass over each agent's .memory/, yielding {type,title,body,tags,agentId,relPath}.
async function* discoverItems(memDir, agentId) {
  // Skills: dirs under skills/<name>/SKILL.md
  for (const e of await entries(join(memDir, 'skills'))) {
    if (!e.isDirectory()) continue;
    const skillBody = await read(join(memDir, 'skills', e.name, 'SKILL.md'));
    if (!skillBody) continue;
    yield {
      type: 'skill',
      title: e.name,
      body: skillBody,
      tags: ['migrated-from-disk', `name:${e.name}`],
      agentId,
      scope: 'agent',
      relPath: `skills/${e.name}/SKILL.md`,
    };
  }
  // Learnings: agent-memory/<kind>/<slug>.md
  for (const k of await entries(join(memDir, 'agent-memory'))) {
    if (!k.isDirectory()) continue;
    if (k.name.startsWith('_') || k.name.startsWith('.')) continue;
    for (const f of await entries(join(memDir, 'agent-memory', k.name))) {
      if (!f.isFile() || !f.name.endsWith('.md')) continue;
      const body = await read(join(memDir, 'agent-memory', k.name, f.name));
      if (!body) continue;
      yield {
        type: 'learning',
        title: null,
        body,
        tags: ['migrated-from-disk', `kind:${k.name}`],
        agentId,
        scope: 'agent',
        relPath: `agent-memory/${k.name}/${f.name}`,
      };
    }
  }
  // Retros: retros/<ts>-<slug>.md
  for (const f of await entries(join(memDir, 'retros'))) {
    if (!f.isFile() || !f.name.endsWith('.md')) continue;
    const body = await read(join(memDir, 'retros', f.name));
    if (!body) continue;
    yield {
      type: 'retro',
      title: f.name.replace(/\.md$/, ''),
      body,
      tags: ['migrated-from-disk'],
      agentId,
      scope: 'agent',
      relPath: `retros/${f.name}`,
    };
  }
  // Memories: memories.ndjson (the old mem0 file)
  const ndjson = await read(join(memDir, 'memories.ndjson'));
  if (ndjson) {
    let idx = 0;
    for (const line of ndjson.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let row; try { row = JSON.parse(trimmed); } catch { continue; }
      const text = row?.text;
      if (!text || typeof text !== 'string') continue;
      yield {
        type: 'memory',
        title: null,
        body: text,
        tags: ['migrated-from-disk', `ts:${row.ts || ''}`],
        agentId,
        scope: 'agent',
        relPath: `memories.ndjson#${idx++}`,
      };
    }
  }
}

async function existingPathTags(client, workspaceId) {
  // RLS-bound by app.current_workspace; jsonb @> filter is index-eligible.
  const r = await client.query(
    `SELECT tag_value
       FROM workspace.knowledge_item, jsonb_array_elements_text(tags) AS tag_value
      WHERE tags @> '["migrated-from-disk"]'::jsonb
        AND tag_value LIKE 'path:%'`
  );
  return new Set(r.rows.map((row) => row.tag_value));
}

async function insertItem(client, workspaceId, item) {
  await client.query(
    `INSERT INTO workspace.knowledge_item
       (workspace_id, type, scope, agent_id, title, body, tags)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      workspaceId,
      item.type,
      item.scope,
      uuidLooking(item.agentId) ? item.agentId : null,
      item.title,
      item.body,
      JSON.stringify([...item.tags, `path:${item.relPath}`]),
    ]
  );
}

async function migrateAgent(client, workspaceId, agentDir, agentId, alreadyDone) {
  const memDir = join(agentDir, 'workspace', '.memory');
  if (!(await isDir(memDir))) return { scanned: 0, inserted: 0, skipped: 0 };
  let scanned = 0, inserted = 0, skipped = 0;
  for await (const item of discoverItems(memDir, agentId)) {
    scanned++;
    const tag = `path:${item.relPath}`;
    if (alreadyDone.has(tag)) { skipped++; continue; }
    if (APPLY) await insertItem(client, workspaceId, item);
    inserted++;
  }
  return { scanned, inserted, skipped };
}

async function migrateWorkspace(workspaceId) {
  const client = await pool.connect();
  try {
    // Bind the RLS context for the workspace. SELECTs + INSERTs go through the
    // same FORCEd policies the HTTP path uses; cross-tenant rows are invisible.
    await client.query(`SELECT set_config('app.current_workspace', $1, false)`, [workspaceId]);
    const alreadyDone = await existingPathTags(client, workspaceId);

    const wsDir = join(SOURCE, workspaceId, 'agents');
    if (!(await isDir(wsDir))) return { agents: 0, totals: { scanned: 0, inserted: 0, skipped: 0 } };

    let agents = 0;
    const totals = { scanned: 0, inserted: 0, skipped: 0 };
    for (const e of await entries(wsDir)) {
      if (!e.isDirectory()) continue;
      const agentId = e.name;
      agents++;
      const t = await migrateAgent(client, workspaceId, join(wsDir, agentId), agentId, alreadyDone);
      totals.scanned += t.scanned;
      totals.inserted += t.inserted;
      totals.skipped += t.skipped;
      console.log(`  · agent ${agentId}: scanned=${t.scanned} inserted=${t.inserted} skipped=${t.skipped}`);
    }
    return { agents, totals };
  } finally {
    await client.query(`SELECT set_config('app.current_workspace', '', false)`).catch(() => {});
    client.release();
  }
}

async function main() {
  console.log(`migrate-workspace-memory: source=${SOURCE} apply=${APPLY ? 'YES' : 'NO (dry-run)'}`);
  if (ONLY_WS) console.log(`  · restricted to workspace ${ONLY_WS}`);

  // Discover workspace ids by scanning <source>/<wsId>/agents.
  const candidates = [];
  for (const e of await entries(SOURCE)) {
    if (!e.isDirectory() || !uuidLooking(e.name)) continue;
    if (ONLY_WS && e.name !== ONLY_WS) continue;
    if (await isDir(join(SOURCE, e.name, 'agents'))) candidates.push(e.name);
  }
  if (!candidates.length) {
    console.log('No workspace-scoped agent dirs found. Nothing to migrate.');
    // Surface the legacy flat layout so the operator knows what's being left behind.
    const flat = join(SOURCE, 'agents');
    if (await isDir(flat)) {
      const flatAgents = (await entries(flat)).filter((e) => e.isDirectory()).length;
      console.log(`  · note: ${flatAgents} agent dir(s) under the legacy flat <source>/agents/ layout`);
      console.log('    (unscoped — no workspace id to attribute; skipped).');
    }
    await pool.end();
    return;
  }

  let grandAgents = 0, grandScanned = 0, grandInserted = 0, grandSkipped = 0;
  for (const wsId of candidates) {
    console.log(`workspace ${wsId}:`);
    const { agents, totals } = await migrateWorkspace(wsId);
    grandAgents += agents;
    grandScanned += totals.scanned;
    grandInserted += totals.inserted;
    grandSkipped += totals.skipped;
  }

  console.log('');
  console.log(`summary: workspaces=${candidates.length} agents=${grandAgents} scanned=${grandScanned} inserted=${grandInserted} skipped=${grandSkipped}`);
  if (!APPLY) console.log('(dry-run — re-run with --apply to write)');
  console.log('');
  console.log('next steps:');
  console.log('  · embeddings are NOT written; semantic recall is keyword-only until an');
  console.log('    embedding backfill runs (the FTS leg works immediately).');
  console.log('  · once verified, the on-disk .memory/ trees under', SOURCE, 'can be deleted (Phase 2F-4).');

  await pool.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
