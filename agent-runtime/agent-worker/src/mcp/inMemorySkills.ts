// P7b (MCP-IN-PROCESS-COLLAPSE) — skills MCP collapsed into the worker.
//
// Replaces the `node /app/mcp-skills-server/index.cjs` stdio child (always
// spawned for every engine per agent-worker.ts:1013 — SKILLS_MCP is in the
// non-conditional part of mcpServers, unlike WORKSPACE_MCP). The
// mcp-skills-server package is deleted; its two tools (skill_list +
// skill_load) inlined here.
//
// Same Pattern B as P7a (shell): SDK Server class + InMemoryTransport pair.
// Rollback: MCP_IN_PROCESS=stdio:skills (bin is gone post-P7b — only valid
// against a custom-built image that re-includes the bundle).
//
// Win realized for EVERY engine since SKILLS_MCP isn't engine-gated.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Verbatim from agent-runtime/mcp-skills-server/src/index.ts (deleted in P7b).

const MEM = process.env.AGENT_MEMORY || '/workspace/agent/workspace/.memory';
const SKILL_DIRS = (process.env.SKILLS_DIRS
  || `/workspace/knowledge/skills:/workspace/knowledge/standards:${MEM}/skills`
).split(':').filter(Boolean);

function meta(skillMd: string, fallbackName: string): { name: string; description: string } {
  let name = fallbackName, description = '';
  const fm = skillMd.match(/^---\s*\n([\s\S]*?)\n---/);
  if (fm) {
    const n = fm[1].match(/^name:\s*(.+)$/m); if (n) name = n[1].trim().replace(/^["']|["']$/g, '');
    const d = fm[1].match(/^description:\s*(.+)$/m); if (d) description = d[1].trim().replace(/^["']|["']$/g, '');
  }
  if (!description) {
    const body = skillMd.replace(/^---\s*\n[\s\S]*?\n---\s*\n/, '');
    const h = body.match(/^#\s+(.+)$/m); if (h && name === fallbackName) name = h[1].trim();
    const line = body.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    if (line) description = line.slice(0, 200);
  }
  return { name, description };
}

/** Normalize a skill reference for tolerant matching: lowercase, alphanumerics only. So
 *  "Cold-Open onboarding — Nomik runs the perfect first session" and the slug
 *  "cold-open-onboarding-nomik-runs-the-perfect-first-session" collapse to the same key. */
function normalizeRef(s: string): string {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** Resolve a user-supplied skill reference to its canonical directory entry. Agents routinely pass
 *  the human TITLE (the SKILL.md `name:` / heading, as surfaced by knowledge_search or memory) or a
 *  slug variant rather than the exact directory slug — so `found.get(name)` alone misses on a
 *  perfectly reasonable reference and the agent eats an "unknown skill" + a wasted skill_list round
 *  trip. Match tolerantly: exact slug (fast path, no file reads) → normalized slug/title (unambiguous)
 *  → otherwise an error naming the closest candidates. */
export function resolveSkill(
  rawName: string,
  found: Map<string, { dir: string; file: string }>,
): { hit: { dir: string; file: string }; slug: string } | { error: string } {
  const exact = found.get(rawName);
  if (exact) return { hit: exact, slug: rawName };
  const want = normalizeRef(rawName);
  if (!want) return { error: 'skill_load: name is required — pass a name from skill_list.' };
  // Miss path only: read each SKILL.md to index its title for normalized matching.
  const index: { slug: string; info: { dir: string; file: string }; title: string }[] = [];
  for (const [slug, info] of found) {
    let md = ''; try { md = readFileSync(info.file, 'utf8'); } catch { /* */ }
    index.push({ slug, info, title: meta(md, slug).name });
  }
  const matches = index.filter((s) => normalizeRef(s.slug) === want || normalizeRef(s.title) === want);
  if (matches.length === 1) return { hit: matches[0].info, slug: matches[0].slug };
  if (matches.length > 1) return { error: `skill_load: "${rawName}" is ambiguous — matches ${matches.map((m) => m.slug).join(', ')}. Use the exact name from skill_list.` };
  const near = index.filter((s) => normalizeRef(s.slug).includes(want) || want.includes(normalizeRef(s.slug)) || normalizeRef(s.title).includes(want));
  const suggest = near.length ? ` Closest: ${near.slice(0, 3).map((s) => s.slug).join(', ')}.` : '';
  return { error: `unknown skill: ${rawName}.${suggest} Call skill_list to see what's available.` };
}

function discover(): Map<string, { dir: string; file: string }> {
  const out = new Map<string, { dir: string; file: string }>();
  for (const base of SKILL_DIRS) {
    let entries; try { entries = readdirSync(base); } catch { continue; }
    for (const ent of entries) {
      const dir = join(base, ent);
      let st; try { st = statSync(dir); } catch { continue; }
      if (!st.isDirectory()) continue;
      const file = join(dir, 'SKILL.md');
      try { statSync(file); } catch { continue; }
      out.set(ent, { dir, file });
    }
  }
  return out;
}

const TOOLS = [
  {
    name: 'skill_list',
    description: 'List the skills available to you (reusable procedures/playbooks). Each has a name + summary; call skill_load to read one before doing the work it covers.',
    // Phase 5 — pure read; idempotent across the SKILL.md filesystem (stable within session).
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'skill_load',
    description: 'Load a skill by name and return its full SKILL.md instructions. Call this before performing a task a skill covers.',
    // Phase 5 — pure read; same SKILL.md content for the same name within a session.
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'the skill name from skill_list' } }, required: ['name'] },
  },
];

function listSkills() {
  const found = discover();
  const skills: { name: string; title: string; description: string }[] = [];
  for (const [key, { file }] of found) {
    let md = ''; try { md = readFileSync(file, 'utf8'); } catch { /* */ }
    const m = meta(md, key);
    skills.push({ name: key, title: m.name, description: m.description });
  }
  const text = skills.length
    ? skills.map((s) => `- ${s.name}: ${s.description || s.title}`).join('\n')
    : '(no skills available yet)';
  return { content: [{ type: 'text', text }] };
}

function loadSkill(args: any) {
  const name = String(args?.name ?? '').trim();
  const found = discover();
  const resolved = resolveSkill(name, found);
  if ('error' in resolved) return { content: [{ type: 'text', text: resolved.error }], isError: true };
  const hit = resolved.hit;
  let md = '';
  try { md = readFileSync(hit.file, 'utf8'); }
  catch (e: any) { return { content: [{ type: 'text', text: `failed to read skill ${name}: ${e?.message || e}` }], isError: true }; }
  let extras: string[] = [];
  try { extras = readdirSync(hit.dir).filter((f) => f !== 'SKILL.md'); } catch { /* */ }
  const footer = extras.length ? `\n\n[skill files in ${hit.dir}: ${extras.join(', ')}]` : '';
  return { content: [{ type: 'text', text: md.slice(0, 100_000) + footer }] };
}

function createSkillsServer(): Server {
  const server = new Server(
    { name: 'skills', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    if (name === 'skill_list') return listSkills();
    if (name === 'skill_load') return loadSkill(req.params.arguments);
    throw new Error(`unknown tool: ${name}`);
  });
  return server;
}

let cached: Promise<Client> | null = null;

export function inMemorySkillsClient(): Promise<Client> {
  if (cached) return cached;
  cached = (async () => {
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const server = createSkillsServer();
    await server.connect(serverT);
    const client = new Client({ name: 'skills-in-process', version: '1.0.0' });
    await client.connect(clientT);
    return client;
  })().catch((err) => {
    cached = null;
    throw err;
  });
  return cached;
}
