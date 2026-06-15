import { memo, useMemo, useState } from 'react'
import { ChevronRight, ChevronDown, Hash } from 'lucide-react'
import { Card, cn, Icon } from '@nomik/ui'
import { Avatar } from '@/shared/components/ui/avatar'
import { ChatMarkdown } from './ChatMarkdown'
import { openWorkspaceFile } from '@/features/workspace/stores/workspacePanelStore'
import { ToolDetail } from './ToolDetail'
import { safeJson } from '../lib/json'
import { eventMeta } from '../lib/eventMeta'
import { humanizeTool, isMessagingTool } from '../lib/humanizeTool'
import { timeAgo } from '@/shared/lib/time'
import { useFormatters } from '@/shared/intl'
import type { AgentEvent } from '../types'
import { formatEventLabel } from '../types'

// The tool's input object — comes from the server's `detail` field for tool events.
function toolInput(e: AgentEvent): unknown {
  if (e.detail != null && typeof e.detail === 'object') return e.detail
  return undefined
}

function toolName(e: AgentEvent): string {
  return e.event === 'tool_use' ? (typeof (e.detail as { tool?: string })?.tool === 'string' ? (e.detail as { tool: string }).tool : 'tool') : 'tool'
}

function toolLabel(e: AgentEvent): string {
  const name = toolName(e)
  if (isMessagingTool(name)) return 'sent a message'
  return humanizeTool(name, toolInput(e), { full: true })
}

// One-line text for non-tool/non-prose events — rendered against the viewer's roster.
function eventText(e: AgentEvent, labelOf: (id: string) => string): string {
  if (e.event === 'turn_result') return 'completed'
  return formatEventLabel(e, labelOf)
}

interface EventRowProps {
  e: AgentEvent
  labelOf: (id: string) => string
  onOpenAgentTrace?: (agentId: string) => void
  onOpenChannel?: (channelId: string) => void
}

// PERF (PERF-HOT-PATH §5.5): events flow in from useEventStream as deserialized WS
// frames whose identity is preserved across renders (the array is replaced, individual
// events are not — useEventStream.ts:27-34). So `prev.e === next.e` is a reliable skip
// signal. The two onOpen* callbacks ARE useCallback-wrapped upstream
// (AgentMessagingLayout.tsx:276-279 + nav.openChannel at :99), so default shallow memo
// would also work today; the custom comparator is defensive insurance against future
// upstream regression and mirrors PendingBody at MessageRow.tsx:140-150.
export const EventRow = memo(function EventRow({ e, labelOf, onOpenAgentTrace, onOpenChannel }: EventRowProps) {
  const fmt = useFormatters()
  const [open, setOpen] = useState(true) // detail unfolded by default; click the row to collapse
  const meta = eventMeta(e)
  const cost = e.costUsd

  const isTool = e.event === 'tool_use'
  const isProse = e.event === 'assistant_text' || e.kind === 'message'
  const toolInputObj = isTool ? toolInput(e) : undefined
  const toolInputIsObj = toolInputObj != null && typeof toolInputObj === 'object'

  // Prose events render their FULL text inline. `detail` carries the complete text for
  // assistant_text; for chat messages, `detail.content` is the (truncated) preview.
  const messageDetail = (e.kind === 'message' && e.detail && typeof e.detail === 'object') ? (e.detail as { content?: string }) : null
  const proseFull = isProse
    ? (typeof e.detail === 'string' && e.detail.trim() ? e.detail : messageDetail?.content ?? '')
    : ''

  // Non-tool, non-prose detail (objects → JSON, strings → markdown) shown on expand.
  // PERF: safeJson runs JSON.stringify over potentially large tool-result payloads (tens
  // of KB during connector bursts). Cache against e.detail identity — stable per
  // useEventStream — so an in-place re-render (e.g. an unrelated parent update before
  // the custom comparator skips it) doesn't re-stringify the same payload.
  const detailIsObject = e.detail != null && typeof e.detail === 'object'
  const detailStr = useMemo(
    () => (e.detail == null || e.detail === '' ? null : detailIsObject ? safeJson(e.detail) : String(e.detail)),
    [e.detail, detailIsObject],
  )
  const hasDetail = isTool ? toolInputIsObj : isProse ? false : !!detailStr

  return (
    <div className="group border-b border-border">
      <div
        className={cn('flex items-start gap-2.5 px-3 py-2 hover:bg-accent', hasDetail && 'cursor-pointer')}
        onClick={hasDetail ? () => setOpen((o) => !o) : undefined}
        role={hasDetail ? 'button' : undefined}
        aria-expanded={hasDetail ? open : undefined}
      >
        <time className="text-code-xs text-muted-foreground tabular-nums w-11 shrink-0 text-right pt-1" title={fmt.instant(e.ts)}>
          {timeAgo(e.ts, fmt.ctx)}
        </time>

        {e.agentId ? (
          <Avatar id={e.agentId} label={labelOf(e.agentId)} size="sm" className="mt-0.5" />
        ) : (
          <span className="mt-0.5 h-6 w-6 rounded-md bg-muted flex items-center justify-center text-muted-foreground text-xs shrink-0">•</span>
        )}

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            {e.agentId && (
              <button onClick={(ev) => { ev.stopPropagation(); onOpenAgentTrace?.(e.agentId as string) }} className="font-bold text-sm hover:underline">
                {labelOf(e.agentId)}
              </button>
            )}
            <span className={cn('text-label-xs font-bold uppercase tracking-wide rounded px-1.5 py-0.5', meta.cls)}>{meta.label}</span>
            {cost != null && cost > 0 && <span className="text-label-xs text-muted-foreground font-mono">${cost.toFixed(4)}</span>}
            {e.kind === 'message' && e.channelId && onOpenChannel && (
              <button onClick={(ev) => { ev.stopPropagation(); onOpenChannel(e.channelId as string) }} className="inline-flex items-center gap-0.5 text-code-xs text-link hover:underline">
                <Icon icon={Hash} size="xs" />{e.channelId}
              </button>
            )}
          </div>

          {/* Main line: humanized tool step, prose-as-markdown, or plain summary. */}
          {isTool ? (
            <div className="text-sm font-mono text-foreground/90 break-words whitespace-pre-wrap mt-0.5 leading-snug">{toolLabel(e)}</div>
          ) : isProse ? (
            <ChatMarkdown className="text-sm mt-0.5" fromAgentId={e.agentId} onFileOpen={openWorkspaceFile}>{proseFull}</ChatMarkdown>
          ) : (
            <div className="text-sm text-foreground/90 break-words mt-0.5 leading-snug">{eventText(e, labelOf)}</div>
          )}

          {hasDetail && open && (
            <div onClick={(ev) => ev.stopPropagation()} className="cursor-text">
              {isTool && toolInputIsObj ? (
                <ToolDetail name={toolName(e)} input={toolInputObj as Record<string, unknown>} />
              ) : detailIsObject ? (
                <pre className="mt-1.5 text-code-xs font-mono bg-card border border-border rounded-md p-2 overflow-auto whitespace-pre-wrap break-words max-h-72">{detailStr}</pre>
              ) : (
                <Card padding="compact" className="mt-1.5 p-2">
                  <ChatMarkdown className="text-xs" fromAgentId={e.agentId} onFileOpen={openWorkspaceFile}>{detailStr as string}</ChatMarkdown>
                </Card>
              )}
            </div>
          )}
        </div>

        {hasDetail && (
          <button
            onClick={(ev) => { ev.stopPropagation(); setOpen((o) => !o) }}
            className="text-muted-foreground hover:text-foreground shrink-0 pt-1 opacity-0 group-hover:opacity-100 data-[open=true]:opacity-100"
            data-open={open}
            aria-label={open ? 'Collapse detail' : 'Expand detail'}
          >
            {open ? <Icon icon={ChevronDown} /> : <Icon icon={ChevronRight} />}
          </button>
        )}
      </div>
    </div>
  )
}, (prev, next) =>
  // Callback identity intentionally excluded — they're click-time only, never read
  // during render. See export header comment.
  prev.e === next.e &&
  prev.labelOf === next.labelOf,
)
