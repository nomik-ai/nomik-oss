// Preview registry + card publisher — worker-process singletons.
//
// The `serve` tool registers each exposed port here (so list/stop work) and asks the worker —
// which owns the NATS connection — to post an "Open preview" card into the channel. The publisher
// is injected once at worker boot via setPreviewPublisher, mirroring how the sub-agent spawner is
// injected (tools/Agent.ts setAgentSpawner): a Tool can't reach the worker's NATS handle through
// ToolCtx, so the worker hands it in. Spec: docs/specs/AGENT-RUNTIME/AGENT-PREVIEW-AND-SERVICE-EXPOSURE.md.

export interface PreviewEntry {
  readonly port: number;
  url: string;
  name?: string;
  /** bashJobs run_id when `serve` STARTED the server; absent when it adopted an already-listening port. */
  runId?: string;
  status: 'ready' | 'closed';
  startedAt: number;
}

const previews = new Map<number, PreviewEntry>();

export function putPreview(entry: PreviewEntry): void { previews.set(entry.port, entry); }
export function getPreview(port: number): PreviewEntry | undefined { return previews.get(port); }
export function listPreviews(): PreviewEntry[] { return [...previews.values()]; }
export function removePreview(port: number): boolean { return previews.delete(port); }

// ── card publish (worker-injected; the closure holds the NATS connection) ───────────────────────

export interface PreviewCard {
  port: number;
  url: string;
  name?: string;
  status: 'ready' | 'closed';
}

/** Conversation scope resolved from runContext at call time (raw channel id + optional thread). */
export interface PreviewScope {
  workspaceId: string;
  agentId: string;
  channelId?: string;
  thread?: string;
}

export type PreviewPublisher = (card: PreviewCard, scope: PreviewScope) => void;

let publisher: PreviewPublisher | null = null;

/** Injected once at worker boot. null disables card emission (tests / pre-NATS). */
export function setPreviewPublisher(fn: PreviewPublisher | null): void { publisher = fn; }

/** Soft-fail: a card-publish drop must never break the tool or the turn. */
export function publishPreviewCard(card: PreviewCard, scope: PreviewScope): void {
  try { publisher?.(card, scope); } catch { /* never throw out of a tool on a card drop */ }
}

// ── widget builder (plain BlockKitDoc — the frontend @nomik/widgets zod schema validates it) ─────

/** Build the `card.preview` BlockKitDoc the worker attaches to the channel message. Kept as a plain
 *  object (no @nomik/widgets import) so the worker bundle stays dep-free; packages/widgets owns the
 *  canonical type + zod schema the renderer validates against. */
export function buildPreviewWidget(card: PreviewCard): Record<string, unknown> {
  return {
    schema: 'nomik.widget.v1',
    source: { app: 'preview', ref: `preview.${card.port}` },
    blocks: [
      {
        type: 'card.preview',
        url: card.url,
        port: card.port,
        ...(card.name ? { name: card.name } : {}),
        status: card.status,
      },
    ],
  };
}
