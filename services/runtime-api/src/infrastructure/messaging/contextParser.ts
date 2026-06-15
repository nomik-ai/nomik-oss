// 🟡 INFRASTRUCTURE - Transcript → ContextModel parser (pure host-side reader).
//
// Reads a Claude Agent SDK transcript (.jsonl) and produces the analyzable ContextModel
// (token attribution + turn timeline) plus the accumulated token totals. Token counts are
// estimated as chars/4 per block; the live window total is taken from the authoritative latest
// `usage` (cache_creation + cache_read + input). See AGENT-PROFILE-AND-SESSIONS-DESIGN.md §3.

import { promises as fs } from 'fs';
import { join } from 'path';
import { ContextModel, ContextTurn, TokenTotals } from '../../domain/messaging/AgentProfile';

const est = (s: string | undefined): number => Math.ceil((s?.length ?? 0) / 4);
const preview = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(0, 200);
const BODY_CAP = 6000;
const body = (s: string): string => (s.length > BODY_CAP ? `${s.slice(0, BODY_CAP)}\n\n…[${s.length - BODY_CAP} more chars truncated]` : s);

export interface ParsedTranscript {
  model: ContextModel;
  accumulated: TokenTotals;
  bytes: number;
}

/**
 * Locate a session's transcript. Claude writes a native .jsonl under <mem>/claude-projects/** (keyed by
 * sessionId); non-Claude engines (codex/gemini) have the worker write a normalized .jsonl in the SAME shape
 * at <mem>/sessions/<tid>.transcript.jsonl, so the context-explorer works uniformly across all engines.
 */
export async function findTranscript(memDir: string, sessionId: string, tid?: string): Promise<string | null> {
  const root = join(memDir, 'claude-projects');
  let projectDirs: string[] = [];
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    projectDirs = entries.filter((e) => e.isDirectory()).map((e) => join(root, e.name));
  } catch { /* no claude transcripts (non-Claude engine) — fall through to the normalized one */ }
  for (const dir of projectDirs) {
    const candidate = join(dir, `${sessionId}.jsonl`);
    try { await fs.access(candidate); return candidate; } catch { /* keep looking */ }
  }
  if (tid) {
    const norm = join(memDir, 'sessions', `${tid.replace(/[^A-Za-z0-9_.-]/g, '_')}.transcript.jsonl`);
    try { await fs.access(norm); return norm; } catch { /* none */ }
  }
  return null;
}

export async function parseTranscript(
  filePath: string,
  meta: { tid: string; sessionId: string; label: string }
): Promise<ParsedTranscript | null> {
  let raw: string;
  let bytes = 0;
  try {
    const stat = await fs.stat(filePath);
    bytes = stat.size;
    raw = await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }

  const timeline: ContextTurn[] = [];
  const bySource = { overhead: 0, messages: 0, toolResults: 0, thinking: 0 };
  const files = new Set<string>();
  const tools = new Set<string>();
  const acc: TokenTotals = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  let turns = 0;
  let toolCalls = 0;
  let title: string | undefined;
  let model: string | undefined;
  let createdAt: string | undefined;
  let lastAt: string | undefined;
  let lastUsage: Record<string, number> | null = null;
  let n = 0;
  let prevMs: number | null = null;
  const push = (t: Omit<ContextTurn, 'id' | 'durationMs'>) => {
    const ms = t.ts ? Date.parse(t.ts) : NaN;
    const durationMs = prevMs != null && Number.isFinite(ms) ? Math.max(0, ms - prevMs) : undefined;
    if (Number.isFinite(ms)) prevMs = ms;
    timeline.push({ id: String(n++), durationMs, ...t });
  };

  for (const ln of raw.split('\n')) {
    if (!ln) continue;
    let o: Record<string, unknown>;
    try { o = JSON.parse(ln); } catch { continue; }
    if (o.type === 'ai-title' && typeof o.aiTitle === 'string') { title = o.aiTitle; continue; }
    if (typeof o.timestamp === 'string') { if (!createdAt) createdAt = o.timestamp; lastAt = o.timestamp; }
    // Compaction boundary: the SDK summarized earlier turns to free the window. Surface it as a divider
    // so the live window vs. the full history is visible (the summary record / compact_boundary event).
    if (o.isCompactSummary === true || o.type === 'summary' || (o.type === 'system' && o.subtype === 'compact_boundary')) {
      const sum = (o.summary as string) || (typeof (o.message as { content?: unknown })?.content === 'string' ? (o.message as { content: string }).content : '') || 'context compacted — earlier turns summarized';
      const pre = (o.compact_metadata as { pre_tokens?: number } | undefined)?.pre_tokens ?? 0;
      push({ ts: o.timestamp as string, role: 'user', kind: 'compact', tokens: pre, preview: preview(sum), body: body(sum) });
      continue;
    }
    const msg = o.message as { role?: string; model?: string; usage?: Record<string, number>; content?: unknown } | undefined;
    if (!msg) continue;

    if (o.type === 'assistant') {
      turns++;
      if (!model && msg.model) model = msg.model;
      if (msg.usage) {
        lastUsage = msg.usage;
        acc.input += msg.usage.input_tokens || 0;
        acc.output += msg.usage.output_tokens || 0;
        acc.cacheRead += msg.usage.cache_read_input_tokens || 0;
        acc.cacheCreation += msg.usage.cache_creation_input_tokens || 0;
      }
      const blocks = Array.isArray(msg.content) ? (msg.content as Array<Record<string, unknown>>) : [];
      for (const b of blocks) {
        if (b.type === 'text' && typeof b.text === 'string') {
          const t = est(b.text); bySource.messages += t;
          push({ ts: o.timestamp as string, role: 'assistant', kind: 'text', tokens: t, preview: preview(b.text), body: body(b.text) });
        } else if (b.type === 'thinking') {
          const txt = (b.thinking as string) || (b.text as string) || '';
          const t = est(txt); bySource.thinking += t;
          push({ ts: o.timestamp as string, role: 'assistant', kind: 'thinking', tokens: t, preview: preview(txt), body: body(txt) });
        } else if (b.type === 'tool_use') {
          toolCalls++;
          if (typeof b.name === 'string') tools.add(b.name); // the active tool surface
          const inObj = (b.input ?? {}) as Record<string, unknown>;
          const fp = inObj.file_path ?? inObj.path ?? inObj.notebook_path;
          if (typeof fp === 'string') files.add(fp); // a file loaded into context (Read/Write/Edit)
          const inp = typeof b.input === 'string' ? b.input : JSON.stringify(b.input ?? {}, null, 2);
          const t = est(inp); bySource.messages += t;
          push({ ts: o.timestamp as string, role: 'assistant', kind: 'tool_use', tokens: t, toolName: b.name as string, preview: preview(inp), body: body(inp) });
        }
      }
    } else if (o.type === 'user') {
      if (typeof msg.content === 'string') {
        const t = est(msg.content); bySource.messages += t;
        push({ ts: o.timestamp as string, role: 'user', kind: 'text', tokens: t, preview: preview(msg.content), body: body(msg.content) });
        continue;
      }
      const blocks = Array.isArray(msg.content) ? (msg.content as Array<Record<string, unknown>>) : [];
      for (const b of blocks) {
        if (b.type === 'tool_result') {
          const txt = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '', null, 2);
          const t = est(txt); bySource.toolResults += t;
          push({ ts: o.timestamp as string, role: 'user', kind: 'tool_result', tokens: t, preview: preview(txt), body: body(txt) });
        } else if (b.type === 'text' && typeof b.text === 'string') {
          const t = est(b.text); bySource.messages += t;
          push({ ts: o.timestamp as string, role: 'user', kind: 'text', tokens: t, preview: preview(b.text), body: body(b.text) });
        }
      }
    }
  }

  const known = bySource.messages + bySource.toolResults + bySource.thinking;
  const lastWindow = lastUsage
    ? (lastUsage.cache_creation_input_tokens || 0) + (lastUsage.cache_read_input_tokens || 0) + (lastUsage.input_tokens || 0)
    : 0;
  // The resident context is at least the content we counted; the authoritative `usage` window can be
  // larger (system + tool schema overhead) but never smaller in practice — take the max so a trivial
  // final turn never makes a content-heavy session report ~0.
  const windowTotal = Math.max(lastWindow, known);
  bySource.overhead = Math.max(0, windowTotal - known);

  return {
    model: {
      sessionId: meta.sessionId, tid: meta.tid, label: meta.label, title, model,
      createdAt, lastAt, turns, toolCalls,
      window: { tokensTotal: windowTotal, bySource },
      timeline,
      files: [...files],
      tools: [...tools].sort(),
    },
    accumulated: acc,
    bytes,
  };
}

/** Recursive byte size of a directory (bounded; best-effort). */
export async function dirSize(path: string): Promise<number> {
  let total = 0;
  let entries: import('fs').Dirent[];
  try { entries = await fs.readdir(path, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = join(path, e.name);
    try {
      if (e.isDirectory()) total += await dirSize(p);
      else { const s = await fs.stat(p); total += s.size; }
    } catch { /* skip */ }
  }
  return total;
}
