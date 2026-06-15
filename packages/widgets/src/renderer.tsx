// WS-CONNECTORS-MARKETPLACE — pure renderer.
//
// <BlockKitRenderer /> walks `doc.blocks[]` and renders each via its mapped
// React component. The renderer has zero connector awareness — it knows
// nothing about Stripe vs. Slack vs. Anthropic. New connectors plug into the
// dialect by emitting documents; new blocks expand by adding to the block
// union in types.ts and the switch in this file.
//
// Action callbacks (D64): button/select/input clicks call `onAction(context)`.
// The caller is responsible for posting to /v1/connections/:connId/actions/...
// — the renderer doesn't fetch on its own. This keeps the renderer pure (no
// network coupling) and lets the host app handle loading/error states with
// its existing UX language.

import { useMemo, type ReactNode } from 'react';
import { clsx } from 'clsx';
import type { BlockKitDoc, Block, ActionHandler, ApprovalLiveState } from './types';
import { BlockKitDocSchema } from './types';
import {
  HeaderBlockView,
  SectionBlockView,
  DividerBlockView,
  ContextBlockView,
} from './blocks/layout';
import {
  TextBlockView,
  CodeBlockView,
  ImageBlockView,
  ProgressBlockView,
  TableBlockView,
  MarkdownBlockView,
  FileBlockView,
  ChartBlockView,
  DiagramBlockView,
  EmbedBlockView,
  GraphBlockView,
} from './blocks/content';
import {
  ButtonBlockView,
  ButtonGroupBlockView,
  SelectBlockView,
  InputBlockView,
  ConfirmActionBlockView,
} from './blocks/interactive';
import {
  CardSummaryView,
  CardStatusView,
  CardListView,
  CardMetricView,
  CardDiffView,
  CardNoticeView,
  CardReceiptView,
  CardConnectView,
  CardApprovalView,
  CardPreviewView,
  CardProfileView,
  CardElicitView,
  CardWorkflowDiffView,
  CardWorkflowRunView,
  CardWorkflowTemplateInstallView,
  WorkflowStepRowView,
} from './blocks/cards';

// ── Injected-renderer seam ──────────────────────────────────────────────────
//
// The engine is deliberately dependency-light (clsx + zod only). HEAVY rich
// views — chart (recharts), diagram (mermaid), rich markdown (the app's audited
// ChatMarkdown) — are NOT bundled here; the host app (workspace-web) supplies
// them via `blockViews` at the mount boundary. Any block type absent from the
// registry falls back to the engine's built-in pure view, so the engine renders
// safely on its own (tests, SSR, audit logs) and the app upgrades specific
// types in place.
export type BlockView<B extends Block = Block> = (props: {
  block: B;
  onAction: ActionHandler;
  source: BlockKitDoc['source'];
}) => ReactNode;
export type BlockViewRegistry = Partial<{
  [K in Block['type']]: BlockView<Extract<Block, { type: K }>>;
}>;

// Default no-op handler so consumers can pass a doc without an interactive
// surface (read-only widgets in audit logs, etc.).
const noopAction: ActionHandler = () => {};

export interface BlockKitRendererProps {
  doc: BlockKitDoc;
  onAction?: ActionHandler;
  className?: string;
  /** When true (default), invalid documents render as an inline error panel
   *  instead of throwing. False is for tests that want strict validation. */
  permissive?: boolean;
  /** PR2 — live approval state for the (at most one) card.approval block in
   *  this doc. Threaded into CardApprovalView so it can render the resolved
   *  state + hire lifecycle instead of "Approve/Deny forever". When omitted
   *  the card falls back to legacy buttons. */
  approvalState?: ApprovalLiveState;
  /** App-injected views for heavy/rich block types (see BlockViewRegistry).
   *  A type present here overrides the engine's built-in; absent types use the
   *  built-in pure view. */
  blockViews?: BlockViewRegistry;
  /** Two-way binding Phase 1 — called as the operator edits a form control (per change), with the
   *  field's name + current value. The app debounces these to the widget-draft endpoint so the
   *  agent can read the in-progress input on its next turn. Optional; omit to disable capture. */
  onFieldChange?: (field: string, value: unknown) => void;
}

export function BlockKitRenderer({
  doc,
  onAction = noopAction,
  className,
  permissive = true,
  approvalState,
  blockViews,
  onFieldChange,
}: BlockKitRendererProps) {
  const parsed = useMemo(() => BlockKitDocSchema.safeParse(doc), [doc]);

  if (!parsed.success) {
    if (!permissive) {
      // Surface a hard error so tests/dev mode catch malformed producers.
      throw new Error(`BlockKitRenderer: invalid document — ${parsed.error.message}`);
    }
    // Production fallback: a text block containing the error, per spec §8
    // ("Renderer falls back to a text block containing the raw JSON + warning;
    // better than a blank chat bubble").
    return (
      <div
        className={clsx(
          'widget-error rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive',
          className,
        )}
      >
        <div className="font-medium">Malformed widget</div>
        <pre className="mt-1 whitespace-pre-wrap break-all opacity-80">{parsed.error.message}</pre>
      </div>
    );
  }

  return (
    <div className={clsx('widget-root flex flex-col gap-2', className)} data-widget-source={doc.source.connector ?? doc.source.app ?? doc.source.workflow}>
      {doc.blocks.map((block, i) => (
        <BlockSwitch key={i} block={block} onAction={onAction} source={doc.source} approvalState={approvalState} blockViews={blockViews} onFieldChange={onFieldChange} />
      ))}
    </div>
  );
}

interface BlockSwitchProps {
  block: Block;
  onAction: ActionHandler;
  source: BlockKitDoc['source'];
  approvalState?: ApprovalLiveState;
  blockViews?: BlockViewRegistry;
  onFieldChange?: (field: string, value: unknown) => void;
}

function BlockSwitch({ block, onAction, source, approvalState, blockViews, onFieldChange }: BlockSwitchProps) {
  // An app-injected view wins over the built-in for this block type. The
  // registry is typed per-type and block.type IS the key, so narrowing to the
  // general BlockView is sound.
  const injected = blockViews?.[block.type];
  if (injected) return (injected as BlockView)({ block, onAction, source });
  switch (block.type) {
    // Layout
    case 'header':
      return <HeaderBlockView block={block} />;
    case 'section': {
      // Resolve the accessory if present — only button + image allowed in v1.
      let accessoryNode = undefined;
      if (block.accessory) {
        accessoryNode =
          block.accessory.type === 'button' ? (
            <ButtonBlockView block={block.accessory} onAction={onAction} source={source} />
          ) : (
            <ImageBlockView block={block.accessory} />
          );
      }
      return <SectionBlockView block={block} accessoryNode={accessoryNode} />;
    }
    case 'divider':
      return <DividerBlockView block={block} />;
    case 'context':
      return <ContextBlockView block={block} />;

    // Content
    case 'text':
      return <TextBlockView block={block} />;
    case 'code_block':
      return <CodeBlockView block={block} />;
    case 'image':
      return <ImageBlockView block={block} />;
    case 'progress':
      return <ProgressBlockView block={block} />;
    case 'table':
      return <TableBlockView block={block} />;
    case 'markdown':
      return <MarkdownBlockView block={block} />;
    case 'file':
      return <FileBlockView block={block} />;
    case 'chart':
      return <ChartBlockView block={block} />;
    case 'diagram':
      return <DiagramBlockView block={block} />;
    case 'embed':
      return <EmbedBlockView block={block} />;
    case 'graph':
      return <GraphBlockView block={block} />;

    // Interactive
    case 'button':
      return <ButtonBlockView block={block} onAction={onAction} source={source} />;
    case 'button_group':
      return <ButtonGroupBlockView block={block} onAction={onAction} source={source} />;
    case 'select':
      return <SelectBlockView block={block} onAction={onAction} source={source} onFieldChange={onFieldChange} />;
    case 'input':
      return <InputBlockView block={block} onAction={onAction} source={source} onFieldChange={onFieldChange} />;
    case 'confirm_action':
      return <ConfirmActionBlockView block={block} onAction={onAction} source={source} />;

    // Cards
    case 'card.summary':
      return <CardSummaryView block={block} />;
    case 'card.status':
      return <CardStatusView block={block} />;
    case 'card.list':
      return <CardListView block={block} />;
    case 'card.metric':
      return <CardMetricView block={block} />;
    case 'card.diff':
      return <CardDiffView block={block} />;
    // WIDGET-SURFACES §6.9 Conv-2 — generic content cards (notice + receipt).
    case 'card.notice':
      return <CardNoticeView block={block} onAction={onAction} source={source} />;
    case 'card.receipt':
      return <CardReceiptView block={block} />;
    case 'card.connect':
      return <CardConnectView block={block} onAction={onAction} source={source} />;
    // D-APPROVAL-INLINE — PR2 stateful render: approvalState is threaded
    // from the chat surface (useApprovalState hook) so the widget reflects
    // pending → resolved + hire lifecycle in real time.
    case 'card.approval':
      return <CardApprovalView block={block} onAction={onAction} source={source} liveState={approvalState} />;
    // AGENT-PREVIEW-AND-SERVICE-EXPOSURE — open-in-new-tab preview link (no backend action).
    case 'card.preview':
      return <CardPreviewView block={block} />;
    // AGENT-TOOL-PLANE.md §12 Phase 14a — agent profile card (default render for agent_describe).
    case 'card.profile':
      return <CardProfileView block={block} />;
    // AGENT-TOOL-PLANE.md §13 Phase 15 — adaptive elicitation card (ask_user).
    case 'card.elicit':
      return <CardElicitView block={block} onAction={onAction} source={source} onFieldChange={onFieldChange} />;

    // WS-WORKFLOWS Phase 3
    case 'block.workflow_step':
      return <WorkflowStepRowView block={block} />;
    case 'card.workflow_diff':
      return <CardWorkflowDiffView block={block} onAction={onAction} source={source} />;
    case 'card.workflow_run':
      return <CardWorkflowRunView block={block} onAction={onAction} source={source} />;
    case 'card.workflow_template_install':
      return <CardWorkflowTemplateInstallView block={block} onAction={onAction} source={source} />;
  }
  // Exhaustiveness check — if a new block type is added to the union without
  // a case here, TypeScript flags this assignment. Defense-in-depth at
  // runtime: render nothing rather than crash the chat surface.
  const _exhaustive: never = block;
  void _exhaustive;
  return null;
}

// Re-export for callers that want the type-level surface in one import.
export type { BlockKitDoc, Block, ActionHandler } from './types';
