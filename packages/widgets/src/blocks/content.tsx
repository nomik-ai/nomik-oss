// WS-CONNECTORS-MARKETPLACE — content blocks (text / code_block / image / progress).
//
// Content blocks are non-interactive presentation primitives. `text` is
// intentionally plain — markdown is a v2 enhancement that needs an XSS audit
// before shipping (see types.ts:TextBlock.markdown).

import { clsx } from 'clsx';
import { safeHref } from '../safeHref';
import type { TextBlock, CodeBlock, ImageBlock, ProgressBlock, TableBlock, MarkdownBlock, FileBlock, ChartBlock, DiagramBlock, EmbedBlock, GraphBlock } from '../types';

export function TextBlockView({ block }: { block: TextBlock }) {
  // v1: plain text only. `whitespace-pre-wrap` preserves operator-formatted
  // multi-line bodies without enabling any markdown surface.
  return (
    <p className="widget-text text-sm leading-relaxed text-foreground whitespace-pre-wrap">
      {block.text}
    </p>
  );
}

export function CodeBlockView({ block }: { block: CodeBlock }) {
  return (
    <pre className="widget-code-block overflow-x-auto rounded-md bg-surface-2 px-3 py-2 text-xs leading-snug">
      <code data-language={block.language ?? 'plain'}>{block.code}</code>
    </pre>
  );
}

export function ImageBlockView({ block }: { block: ImageBlock }) {
  return (
    <img
      src={block.src}
      alt={block.alt}
      loading="lazy"
      className="widget-image max-h-72 w-auto rounded-md border border-border object-contain"
    />
  );
}

export function ProgressBlockView({ block }: { block: ProgressBlock }) {
  // Clamp into [0,1]; NaN becomes indeterminate via `aria-valuenow` omission.
  const raw = block.value;
  const pct = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) * 100 : null;
  return (
    <div className="widget-progress flex flex-col gap-1">
      {block.label ? (
        <div className="flex justify-between text-xs text-muted-foreground">
          <span>{block.label}</span>
          {pct !== null ? <span>{Math.round(pct)}%</span> : null}
        </div>
      ) : null}
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct ?? undefined}
        className="h-1.5 w-full overflow-hidden rounded-full bg-surface-2"
      >
        <div
          className={clsx(
            'h-full rounded-full bg-brand transition-[width] duration-300',
            pct === null && 'animate-pulse w-1/3',
          )}
          style={pct !== null ? { width: `${pct}%` } : undefined}
        />
      </div>
    </div>
  );
}

const TABLE_ALIGN = { left: 'text-left', right: 'text-right tabular-nums', center: 'text-center' } as const;

export function TableBlockView({ block }: { block: TableBlock }) {
  // Semantic table — column scope for AT, per-column alignment, x-scroll on
  // overflow. Cells are plain strings (no markdown/HTML), matching TextBlock.
  const alignOf = (i: number) => TABLE_ALIGN[block.align?.[i] ?? 'left'];
  return (
    <div className="widget-table overflow-x-auto rounded-md border border-border">
      <table className="w-full border-collapse text-xs">
        {block.caption ? (
          <caption className="px-3 pt-2 text-left text-xs text-muted-foreground">{block.caption}</caption>
        ) : null}
        <thead>
          <tr className="border-b border-border bg-surface-2">
            {block.columns.map((col, i) => (
              <th key={i} scope="col" className={clsx('px-3 py-1.5 font-medium text-muted-foreground', alignOf(i))}>
                {col}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row, r) => (
            <tr key={r} className="border-b border-border/50 last:border-0">
              {row.map((cell, c) => (
                <td key={c} className={clsx('px-3 py-1.5 text-foreground', alignOf(c))}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function MarkdownBlockView({ block }: { block: MarkdownBlock }) {
  // ENGINE FALLBACK: plain text only (no markdown parsing → no XSS surface).
  // The host app overrides via `blockViews.markdown` with its audited rich
  // renderer (ChatMarkdown). This keeps the shared engine dependency-light.
  return (
    <div className="widget-markdown text-sm leading-relaxed text-foreground whitespace-pre-wrap">
      {block.markdown}
    </div>
  );
}

function formatBytes(n?: number): string | null {
  if (n == null || !Number.isFinite(n) || n < 0) return null;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

export function FileBlockView({ block }: { block: FileBlock }) {
  const size = formatBytes(block.size);
  const badge = (block.mime?.split('/')[1] || block.name.split('.').pop() || 'file').slice(0, 4).toUpperCase();
  const inner = (
    <>
      <span className="widget-file-icon shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-label-xs uppercase text-muted-foreground">
        {badge}
      </span>
      <span className="flex-1 truncate text-sm text-foreground">{block.name}</span>
      {size ? <span className="shrink-0 text-xs text-muted-foreground">{size}</span> : null}
    </>
  );
  const base = 'widget-file flex items-center gap-2 rounded-md border border-border px-3 py-2';
  return block.href ? (
    <a href={safeHref(block.href)} target="_blank" rel="noopener noreferrer" className={clsx(base, 'transition-colors hover:bg-accent')}>
      {inner}
    </a>
  ) : (
    <div className={base}>{inner}</div>
  );
}

function fmtNum(v: number | undefined, unit?: string): string {
  if (v == null || !Number.isFinite(v)) return '—';
  const s = Number.isInteger(v) ? String(v) : v.toFixed(2);
  if (!unit) return s;
  return unit === '%' ? `${s}%` : `${unit}${s}`;
}

export function ChartBlockView({ block }: { block: ChartBlock }) {
  // ENGINE FALLBACK: the chart's data as an accessible table (categories down
  // the rows, series across the columns) — also the data-table a chart should
  // always carry for AT. The host app registers a rich recharts renderer via
  // `blockViews.chart` to upgrade in place.
  return (
    <figure className="widget-chart m-0 flex flex-col gap-1">
      <div className="overflow-x-auto rounded-md border border-border">
        <table className="w-full border-collapse text-xs">
          {block.caption ? (
            <caption className="px-3 pt-2 text-left text-xs text-muted-foreground">{block.caption}</caption>
          ) : null}
          <thead>
            <tr className="border-b border-border bg-surface-2">
              <th scope="col" className="px-3 py-1.5 text-left font-medium text-muted-foreground">
                <span className="sr-only">Category</span>
              </th>
              {block.series.map((s, i) => (
                <th key={i} scope="col" className="px-3 py-1.5 text-right font-medium text-muted-foreground">
                  {s.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.categories.map((cat, r) => (
              <tr key={r} className="border-b border-border/50 last:border-0">
                <th scope="row" className="px-3 py-1.5 text-left font-normal text-foreground">{cat}</th>
                {block.series.map((s, c) => (
                  <td key={c} className="px-3 py-1.5 text-right tabular-nums text-foreground">
                    {fmtNum(s.values[r], block.unit)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </figure>
  );
}

export function DiagramBlockView({ block }: { block: DiagramBlock }) {
  // ENGINE FALLBACK: render the source as code (always readable). The host app
  // registers a rich renderer (MermaidDiagram) via `blockViews.diagram`.
  return (
    <figure className="widget-diagram m-0 flex flex-col gap-1">
      <pre className="overflow-x-auto rounded-md bg-surface-2 px-3 py-2 text-xs leading-snug">
        <code data-language={block.format}>{block.source}</code>
      </pre>
      {block.caption ? <figcaption className="text-xs text-muted-foreground">{block.caption}</figcaption> : null}
    </figure>
  );
}

export function EmbedBlockView({ block }: { block: EmbedBlock }) {
  // ENGINE FALLBACK: a SAFE link card — NEVER an iframe. The engine carries no
  // framing/CSP surface, so it can't embed; it opens the resource in a new tab.
  // The host app registers the audited sandboxed-iframe renderer via
  // `blockViews.embed`.
  //
  // INLINE (`html`) mode — and a url-less doc — have nothing the engine can safely
  // surface (the engine refuses to frame untrusted markup). Show a neutral tile so
  // the block is never silently dropped; the rich host view renders the canvas.
  if (!block.url) {
    return (
      <div className="widget-embed flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm text-muted-foreground">
        <span className="widget-embed-badge shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-label-xs uppercase">
          {(block.provider || (block.html ? 'canvas' : 'embed')).slice(0, 6)}
        </span>
        <span className="flex-1 truncate">{block.title || 'Interactive content'}</span>
      </div>
    );
  }
  // `url` is schema-validated (safe https), so the host derivation below can't
  // throw; the try/catch is belt-and-braces for SSR.
  let host: string = block.url;
  try { host = new URL(block.url).host || block.url; } catch { /* keep raw url */ }
  const label = block.title || host;
  const badge = (block.provider || 'link').slice(0, 6);
  return (
    <a
      href={safeHref(block.url)}
      target="_blank"
      rel="noopener noreferrer"
      className="widget-embed flex items-center gap-2 rounded-md border border-border px-3 py-2 transition-colors hover:bg-accent"
    >
      <span className="widget-embed-badge shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-label-xs uppercase text-muted-foreground">
        {badge}
      </span>
      <span className="flex-1 truncate text-sm text-foreground">{label}</span>
      <span className="shrink-0 text-xs text-muted-foreground" aria-hidden="true">↗</span>
    </a>
  );
}

export function GraphBlockView({ block }: { block: GraphBlock }) {
  // ENGINE FALLBACK: an accessible node + directed-edge list (the structure a
  // graph should always carry in text). The host app registers a rich renderer
  // (@xyflow + dagre) via `blockViews.graph`. Orphan nodes (in no edge) are
  // listed explicitly so the fallback never silently drops a node.
  const labelOf = (id: string) => block.nodes.find((n) => n.id === id)?.label ?? id;
  const inEdge = new Set(block.edges.flatMap((e) => [e.from, e.to]));
  const orphans = block.nodes.filter((n) => !inEdge.has(n.id));
  return (
    <figure className="widget-graph m-0 flex flex-col gap-1.5">
      <ul className="flex flex-col gap-0.5 text-xs">
        {block.edges.map((e, i) => (
          <li key={i} className="text-foreground">
            {labelOf(e.from)} <span className="text-muted-foreground" aria-hidden="true">→</span> {labelOf(e.to)}
            {e.label ? <span className="text-muted-foreground"> ({e.label})</span> : null}
          </li>
        ))}
        {orphans.map((n) => (
          <li key={`orphan-${n.id}`} className="text-muted-foreground">{n.label}</li>
        ))}
      </ul>
      {block.caption ? <figcaption className="text-xs text-muted-foreground">{block.caption}</figcaption> : null}
    </figure>
  );
}
