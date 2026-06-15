import { memo, useCallback, useMemo } from 'react'
import * as Sentry from '@sentry/react'
import { MessagesSquare, Mic, Pencil, CornerDownRight, Lock, PanelRight, BookOpen, ScanSearch } from 'lucide-react'
import { toast } from 'sonner'
import { cn, Icon, Spinner, TooltipHint } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { BlockKitRenderer } from '@nomik/widgets/renderer'
import { BlockKitDocSchema } from '@nomik/widgets/types'
import { useWidgetDraftPoster } from '../hooks/useWidgetDraftPoster'
import type { ActionContext, BlockKitDoc, HireWidgetState } from '@nomik/widgets/types'
import { widgetBlockViews } from './widgets/widgetBlockViews'
import { widgetWantsPanel } from './widgets/widgetSurface'
import { RolePill } from '@nomik/ui/patterns'
import { MessageAvatar } from './MessageAvatar'
import { ChatAvatarSlot } from './ChatAvatarSlot'
import { ChatMarkdown } from './ChatMarkdown'
import { ThreadFooter } from './ThreadFooter'
import { openWorkspaceFile, openAgentWorkspace } from '@/features/workspace/stores/workspacePanelStore'
import { MessageActions, MessagePendingActions } from './MessageActions'
import { BoundTrace, type TraceView } from './MessageTrace'
import { type ChatMessage } from '../types'
import type { AgentLimit, Turn } from '../hooks/useChannelTimeline'
import { getOperatorId } from '@/features/auth/operator'
import { isScoped, isScopedHidden, scopedLockLabel } from '../lib/messageAudience'
import { blockForAction, routeWidgetAction } from '../lib/widgetActionRouter'
import { deriveConnectCardDoc, type ConnectOptimistic } from '../lib/connectCardState'
import { useActionApprovalRecord, useResolveApproval } from '../hooks/useApprovals'
import { useConnectorActionStore } from '@/features/connectors/stores/connectorActionStore'
import { useConnectCardStore } from '@/features/connectors/stores/connectCardStore'
import { useConnectorBindings } from '@/features/connectors/hooks/useConnectorBindings'
import { agentConnectNeedsWorkspaceConsent } from '@/features/connectors/manage/catalog/bindingScope'
import type { ConnectorKind } from '@/features/connectors/manage/api/connectionsApi'
import { startOauth } from '@/features/connectors/api/connectorActionsApi'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { useFormatters } from '@/shared/intl'

// PERF-DEEP §5.12 — stable module-level reference so ChatMarkdown's useMemo on `mentions`
// hits during streaming (was: inline `mentions={[]}` produced a fresh array per render,
// busting the markdown memo and re-running mention/regex resolution on every delta).
// Do NOT mutate. Do NOT re-export — uniqueness of reference is the whole point.
const EMPTY_MENTIONS: { id: string; label: string; alias?: string }[] = []

// Stable empty reference for the common case (a row whose widget has no card.connect block), so the
// connect-card derive memo + the bindings-query `enabled` flag don't churn on every render.
const NO_CONNECT_KINDS: string[] = []

// 🧭 AUTO MODEL ROUTING — humanize a wire model id for the per-message badge. Prefix-match so dated /
// [1m] variants ('claude-opus-4-8-20260101') still resolve. Falls back to the raw id.
const MODEL_LABELS: Array<[RegExp, string]> = [
  [/^claude-opus-4-8/i, 'Opus 4.8'], [/^claude-opus-4-7/i, 'Opus 4.7'], [/^claude-opus/i, 'Opus'],
  [/^claude-sonnet-4-6/i, 'Sonnet 4.6'], [/^claude-sonnet/i, 'Sonnet'],
  [/^claude-haiku-4-5/i, 'Haiku 4.5'], [/^claude-haiku/i, 'Haiku'],
  [/^claude-fable-5/i, 'Fable 5'],
  [/^deepseek-v4-pro/i, 'DeepSeek V4 Pro'], [/^deepseek-v4-flash/i, 'DeepSeek V4 Flash'], [/^deepseek/i, 'DeepSeek'],
  [/^gpt-5\.5-pro/i, 'GPT-5.5 Pro'], [/^gpt-5\.5/i, 'GPT-5.5'], [/^gpt-5-codex/i, 'GPT-5 Codex'], [/^gpt-5/i, 'GPT-5'],
  [/^gemini-3\.1-pro/i, 'Gemini 3.1 Pro'], [/^gemini-3\.5-flash/i, 'Gemini 3.5 Flash'], [/^gemini/i, 'Gemini'],
  [/^grok-4-fast/i, 'Grok 4 Fast'], [/^grok-4/i, 'Grok 4'],
]
// INTERACTION-TRACE — the in-chat 🔍 affordance deep-links to /__inspect, which is dev-gated and
// tree-shaken out of production. Gate the affordance identically so it never shows a dead link.
const INSPECT_ENABLED = import.meta.env.DEV || import.meta.env.VITE_ENABLE_PREVIEW === '1'

function humanizeModel(model: string): string {
  for (const [re, label] of MODEL_LABELS) if (re.test(model)) return label
  return model
}

interface MessageRowProps {
  // MessageRow only renders chat — channel-mutation system rows go through SystemRow.
  msg: ChatMessage
  groupHead: boolean
  trace?: TraceView
  focused?: boolean
  // The open thread's root is highlighted in the channel (Slack-style).
  active?: boolean
  labelOf: (id: string, fallbackAlias?: string) => string
  resolveMention: (token: string) => string | null
  resolveChannel: (token: string) => string | null
  onNavigateAgent: (id: string) => void
  onChannelClick: (id: string) => void
  onOpenAgentTrace?: (id: string) => void
  onOpenMessage?: (id: string) => void
  // Start a thread on this message (hover action). Omitted inside the thread panel.
  onReplyInThread?: (id: string) => void
  // Open a thread by root id (used by a broadcast-ref row "↳ replied in thread").
  onOpenThread?: (rootId: string) => void
  // Open this message's widget in the docked WidgetPane (panel-surface widgets only).
  onOpenWidget?: (messageId: string) => void
  // Slack-style: click the author avatar → open that agent's profile/dashboard.
  onOpenProfile?: (id: string) => void
  // In-flight / thought-only placeholder backing this row. When set, `msg` is a synthesized
  // pending shell and the body renders the live turn (working… / trace) instead of msg.content.
  // Keyed by runId so this row IS the real reply once it commits (no vanish-and-reappear).
  pendingTurn?: Turn
  pendingLimit?: AgentLimit
  // R8 — primitive signal that ticks during this row's active stream so MessageRow's default memo
  // re-renders and PendingBody picks up the in-place-mutated `pendingTurn.streamedText`. Rows
  // without an active stream get `undefined` (stable across renders) → memo continues to skip.
  streamingTick?: number
  // Cancel an in-flight agent turn (interrupt — not a container stop). Used by the pending toolbar.
  onCancelAgent?: (id: string) => void
  // MESSAGE-CORRECTION-SPEC — pure render-derived flags (computed by MessageList from the loaded
  // array). `isCorrected`: a later message corrects THIS one → show a subtle "✎ corrected" chip.
  // `correctsPreview`: when THIS message is a correction (`msg.correctsId` set), the target's snippet
  // for the "↳ Correction to …" header (undefined → target not loaded → generic header).
  isCorrected?: boolean
  correctsPreview?: string
  // Per-message hover "Correct" action — wired only for own, non-pending messages (gated by caller).
  onCorrect?: (id: string, content: string) => void
  // P5 — this row is in a PRIVATE channel: every message carries the channel-wide member audience,
  // so the per-message lock chrome (recipient lockbar / "Private message" stub) is redundant noise —
  // the channel header's 🔒 already says it. Suppress it; the body renders normally for the member.
  isPrivateChannel?: boolean
}

// The live body of an in-flight turn — lifted out of the old LiveRow. Shows the spinner + optional
// per-thread rate counter; the per-step trace is intentionally NOT rendered here — raw tool calls
// never dump into the feed. The steps surface only after the turn commits, behind the durable
// BoundTrace's collapsed "thought · N tools" disclosure. Once the reply starts streaming (D-RFS-1:
// streamedText accumulated from assistant_delta) the status word gives way to the reply itself
// typing out with a caret. On turn end the same runId-keyed row swaps to the committed message in place.
//
// Memo discipline (R5 / A4): the `Turn` object behind a pending row is MUTATED IN PLACE by
// `useChannelTimeline` — passing it directly would defeat memo (same ref every render). We flatten
// the relevant fields to primitive props and use a custom comparator that intentionally ignores the
// callback identities (ChatMarkdown reads them through `clickRef` at click time, so identity churn
// is correctness-safe). Net: a RAF tick on an UNRELATED agent's activity no longer re-renders this
// row's PendingBody.
interface PendingBodyProps {
  streamedText: string
  linesCount: number       // primitive proxy for trace growth — distinguishes "working…" (tools ran) from "thinking…"
  limitTurn: number | undefined
  limitMax: number | undefined
  fromAgentId: string
  resolveMention: (token: string) => string | null
  onMentionClick: (id: string) => void
  resolveChannel: (token: string) => string | null
  onChannelClick: (id: string) => void
}

const PendingBody = memo(function PendingBody({
  streamedText, linesCount, limitTurn, limitMax,
  fromAgentId, resolveMention, onMentionClick, resolveChannel, onChannelClick,
}: PendingBodyProps) {
  const hasLines = linesCount > 0
  const streamed = streamedText.length > 0
  return (
    <div className="text-code-xs text-muted-foreground">
      {!streamed && (
        <div className="flex items-center gap-1">
          <Spinner size="xs" /> {hasLines ? 'working…' : 'thinking…'}
          {limitMax !== undefined && limitMax > 0 && (
            <TooltipHint label="turns in the last minute / rate cap">
              <span className="ml-2">{limitTurn ?? 0}/{limitMax} /min</span>
            </TooltipHint>
          )}
        </div>
      )}
      {streamed && (
        // Progressive markdown (SOTA): the live reply renders through the SAME ChatMarkdown the
        // committed message uses, so it formats as it streams and the swap to the committed bubble
        // (same runId-keyed row) is seamless — no plain→markdown snap. The `streaming-md` class
        // attaches the typing indicator (DESIGN_SYSTEM.md §5 motion: a calm pulsing `· · ·`) as a
        // ::after on the LAST text block, so it rides the baseline inline exactly where tokens
        // appear — a sibling element after the markdown root is block-level and always wrapped to
        // its own line (the old lone-caret-on-an-empty-line bug).
        // ChatMarkdown is block-memoized (A4 in WORKSPACE-WEB-PERFORMANCE.md) so only the LAST
        // growing block re-parses per delta — old blocks stay cached.
        // T5 SPACING_AND_LAYOUT_SPEC.md §5: body text is 13px --ink-2 with line-height 1.55.
        // <b> emphasis lifts to --ink-1 (one ink step, no color) so amounts/names pop without
        // competing with the role pill or avatar. The [&_b]/[&_strong] selectors apply the lift.
        <div className="text-base text-ink-2 leading-[1.55] [&_b]:text-ink-1 [&_strong]:text-ink-1">
          <ChatMarkdown
            className="streaming-md"
            mentions={EMPTY_MENTIONS}
            resolveMention={resolveMention}
            onMentionClick={onMentionClick}
            resolveChannel={resolveChannel}
            onChannelClick={onChannelClick}
            fromAgentId={fromAgentId}
            onFileOpen={openWorkspaceFile}
          >
            {streamedText}
          </ChatMarkdown>
        </div>
      )}
    </div>
  )
}, (prev, next) =>
  // Skip re-render when the visible state hasn't changed. We compare primitives;
  // callbacks are deliberately not in the equality check — see PendingBodyProps comment.
  prev.streamedText === next.streamedText &&
  prev.linesCount === next.linesCount &&
  prev.limitTurn === next.limitTurn &&
  prev.limitMax === next.limitMax &&
  prev.fromAgentId === next.fromAgentId
)

// One grouped chat row. The avatar + name/time header render only on a group head; follow-up
// messages from the same author show the time in the left gutter on hover.
// Memoized: with the callback props stabilized upstream, a row only re-renders when its own message,
// trace, grouping or focus changes — not on every activity tick or roster poll elsewhere.
export const MessageRow = memo(function MessageRow({
  msg, groupHead, trace, focused, active, labelOf, resolveMention, resolveChannel,
  onNavigateAgent, onChannelClick, onOpenAgentTrace, onOpenMessage, onReplyInThread, onOpenThread, onOpenWidget, onOpenProfile,
  pendingTurn, pendingLimit, onCancelAgent, isCorrected, correctsPreview, onCorrect, isPrivateChannel,
}: MessageRowProps) {
  const fromOperator = msg.from === getOperatorId()
  // next-UX P1 (S7) — scoped-message render branch. The server already redacted any row this
  // viewer can't see (empty body, blanked audience), so `scopedHidden` ⇒ render the collapsed
  // lock placeholder (no body/widget/actions). A recipient/author sees the full row + a lockbar.
  // P5 — inside a PRIVATE channel every row is member-scoped by construction, so the per-row lock
  // chrome is redundant with the channel's own 🔒; suppress it (the body still renders for the
  // member). A non-member never receives a private-channel row, so scopedHidden is moot there too.
  const scoped = !isPrivateChannel && isScoped(msg)
  const scopedHidden = !isPrivateChannel && isScopedHidden(getOperatorId(), msg)
  // Pass the server-stamped fromAlias so OTHER human operators render by name (not a raw id-slice) —
  // they have no roster entry for labelOf to resolve. Agents/self are unaffected (resolved first).
  const label = labelOf(msg.from, msg.fromAlias)
  // Authoritative mention targets for the body — server-resolved refs (id + stored alias) labelled
  // with the CURRENT display name, so pills are deterministic + rename-safe (see ChatMarkdown).
  const mentionTargets = useMemo(
    () => (msg.mentions ?? []).map((r) => ({ id: r.id, label: labelOf(r.id), alias: r.alias })),
    [msg.mentions, labelOf],
  )
  const fmt = useFormatters()
  const time = fmt.instant(msg.timestamp, { hour: '2-digit', minute: '2-digit' })
  // 📋 Team skills this turn followed — the influence path (auto-applied RULES) + skill_load. Read from
  // the live turn while pending, the durable trace once committed; rendered as chips by the model badge.
  const appliedSkills = (msg.pending && pendingTurn ? pendingTurn.skills : trace?.skills) ?? []
  // T5 (DESIGN_SYSTEM.md §7): in chat rows the brand collapses around the agent —
  // brand-tinted avatar + brand-ink role pill carry the identity signal; the
  // display name reads as plain --foreground. This unifies the row visually
  // and frees persona colour to differentiate in roster/sidebar/profile surfaces.
  // A broadcast reply surfaced in the channel (Slack reply_broadcast) → shows a "replied in thread" ref.
  const isBroadcastRef = !!msg.threadRootId && msg.threadRootId !== msg.id

  // Block Kit widget envelope. The renderer's Zod-validated parse catches
  // malformed producers + renders an inline error panel (renderer prop
  // `permissive=true` by default). We narrow here so the renderer + the
  // action router receive a typed doc. Memoized on `msg.widget` identity so
  // the Zod safeParse + the block scan don't re-run on every parent re-render
  // (per-liveTick activity event during streaming — would re-parse the whole
  // widget envelope for every row in view).
  const parsedDoc: BlockKitDoc | null = useMemo(() => {
    if (msg.widget === undefined || msg.widget === null) return null
    const parsed = BlockKitDocSchema.safeParse(msg.widget)
    if (!parsed.success) {
      // AGENT-TOOL-PLANE.md §12 Phase 14d (D-WIDG-7) — shape-drift Sentry breadcrumb. A producer
      // (MCP tool, connector, workflow) shipped a widget envelope the renderer can't parse —
      // operators see the fallback text, but we want to KNOW so the producer can be fixed before
      // it spreads. Tag `widget-shape-drift`; ship the kind so the dashboard groups by producer.
      const firstBlockKind = (() => {
        try {
          const blocks = (msg.widget as { blocks?: Array<{ type?: unknown }> })?.blocks
          return Array.isArray(blocks) && typeof blocks[0]?.type === 'string' ? String(blocks[0].type) : 'unknown'
        } catch { return 'unknown' }
      })()
      Sentry.captureMessage('widget shape drift — BlockKitDocSchema rejected', {
        level: 'warning',
        tags: { kind: 'widget-shape-drift', block_kind: firstBlockKind },
        extra: { messageId: msg.id, parseError: parsed.error.message.slice(0, 500) },
      })
      return null
    }
    return parsed.data
  }, [msg.widget, msg.id])

  // Connector Plane — TRUTH-DERIVED connect card. A `card.connect` block's state is recomputed from
  // the workspace's connector bindings (source of truth: an ACTIVE binding for the kind ⇒ 'connected')
  // plus an optimistic 'connecting'/'failed' hint from connectCardStore while a connect is in flight.
  // The card no longer reads a state the agent flipped into the widget doc — truth is computed here,
  // reconciled by useConnectorActivationSync, so it's correct regardless of agent/sandbox state and
  // can't stick on "connecting…". See lib/connectCardState.ts.
  const connectKinds = useMemo(() => {
    if (!parsedDoc) return NO_CONNECT_KINDS
    const kinds = parsedDoc.blocks.flatMap((b) => (b.type === 'card.connect' ? [b.connector] : []))
    return kinds.length ? kinds : NO_CONNECT_KINDS
  }, [parsedDoc])
  const workspaceId = useActiveWorkspaceId()
  const { activeKinds } = useConnectorBindings(workspaceId, connectKinds.length > 0)
  const connectOptimistic = useConnectCardStore((s) => s.optimistic)
  const widgetDoc: BlockKitDoc | null = useMemo(() => {
    if (!parsedDoc || connectKinds.length === 0) return parsedDoc
    const optMap = new Map<string, ConnectOptimistic>()
    for (const k of connectKinds) {
      const v = connectOptimistic[k]
      if (v) optMap.set(k, v)
    }
    return deriveConnectCardDoc(parsedDoc, activeKinds, optMap)
  }, [parsedDoc, connectKinds, activeKinds, connectOptimistic])
  // PR2 — for any card.approval block in this widget, read the live approval
  // state so the renderer can show resolved + hire lifecycle instead of
  // "Approve/Deny forever". One approval per message is the realistic ceiling
  // (the gateway emits one card.approval per request_approval call); we
  // extract the first card.approval block. A CONNECTOR-gate card carries
  // `risk_category` and resolves against workspaces-api (PG); a legacy/KV card
  // (request_approval / hire) resolves against runtime-api. They live in
  // different stores, so liveState must come from the matching source — else the
  // card shows "Approve/Deny forever" (ACTION-APPROVAL-GATE.md UX fix).
  const approvalCard = useMemo(() => {
    if (!widgetDoc) return undefined
    for (const b of widgetDoc.blocks) {
      if (b.type === 'card.approval') return b
    }
    return undefined
  }, [widgetDoc])
  const approvalId = approvalCard?.approval_id
  // Two-way binding Phase 1 — stream the operator's in-progress form/stepper input to the widget
  // draft (debounced) so the agent can read it on its next turn. Keyed by the widget's stable id:
  // a living widget's `doc.id` (widget_post), else the `ask_id` of a `card.elicit` (ask_user) — the
  // agent knows that same id, so `widget_draft_get(<id>)` reads the matching draft. No id ⇒ no-op.
  const draftKey = useMemo(() => {
    if (!widgetDoc) return undefined
    if (widgetDoc.id) return widgetDoc.id
    for (const b of widgetDoc.blocks) if (b.type === 'card.elicit') return b.ask_id
    return undefined
  }, [widgetDoc])
  const widgetDraft = useWidgetDraftPoster(draftKey)
  // APPROVAL-SOTA ⑤ — ONE ledger. Every approval (connector gates AND hire/adhoc/workflow)
  // lives in the workspaces-api PG action_approval table; the card reads it live via
  // useActionApprovalRecord (the board-fed freshest-merge + poll). The legacy runtime-api
  // KV read path (useApprovalState → GET /api/sandbox/approvals/:id) is deleted.
  const connectorApprovalRecord = useActionApprovalRecord(approvalId)
  // SOTA hire lifecycle — agent.hire lives in PG (workspaces-api owns + drives it synchronously
  // on Approve), so the card renders the provisioning → joined | blocked arc from the SAME PG
  // record the connector cards use, mapping the canonical approval status onto the hire widget state.
  const hireLifecycle = connectorApprovalRecord && connectorApprovalRecord.action.kind === 'agent.hire'
    ? {
        state: ((): HireWidgetState => {
          switch (connectorApprovalRecord.status) {
            case 'pending': return 'AWAITING_APPROVAL'
            case 'approved': return 'APPROVED'
            case 'carrying-out': return 'PROVISIONING'
            case 'executed': return 'ACTIVE'
            case 'denied': return 'DENIED'
            default: return 'FAILED' // failed | expired | cancelled → failed tile
          }
        })(),
        role: connectorApprovalRecord.hire?.role
          ?? (connectorApprovalRecord.result as { role?: string } | undefined)?.role
          ?? 'agent',
        agentId: (connectorApprovalRecord.result as { agentId?: string } | undefined)?.agentId,
        runtimeSessionId: (connectorApprovalRecord.result as { runtimeSessionId?: string } | undefined)?.runtimeSessionId,
        errorMessage: connectorApprovalRecord.failureDetail,
      }
    : undefined
  const approvalLiveState = connectorApprovalRecord
    ? {
        status: connectorApprovalRecord.status,
        reason: connectorApprovalRecord.audit.find((e) => e.event === 'denied' || e.event === 'failed' || e.event === 'cancelled')?.detail,
        resolvedAt: connectorApprovalRecord.decidedAt
          ?? connectorApprovalRecord.executedAt
          ?? connectorApprovalRecord.failedAt
          ?? connectorApprovalRecord.expiredAt
          ?? connectorApprovalRecord.cancelledAt,
        approverLabel:
          connectorApprovalRecord.status === 'pending' || !connectorApprovalRecord.approverId
            ? undefined
            : labelOf(connectorApprovalRecord.approverId),
        result: connectorApprovalRecord.result,
        failureDetail: connectorApprovalRecord.failureDetail,
        hire: hireLifecycle,
      }
    : undefined
  // SOTA — the inline card.approval resolves through the SAME optimistic mutation the
  // global Approvals views use (one resolve path): the click flips the cached record
  // instantly, the transition push confirms within ~100ms, the 20s poll is the net.
  const { resolve: resolveApproval } = useResolveApproval()
  const handleWidgetAction = useCallback(
    async (ctx: ActionContext) => {
      if (!widgetDoc) return

      // `card.connect` is the one widget the chat surface OWNS — per the
      // @nomik/widgets contract, the producer declares the route but the
      // host renders the UX shell (paste modal for api_key, popup for oauth).
      // Without this intercept, routeWidgetAction would POST an empty body
      // to /connectors/:kind/connections and the server rejects with a 400
      // ("authMode required" / "payload required").
      const block = blockForAction(widgetDoc.blocks, ctx.actionId)
      const target = widgetDoc.actions?.[ctx.actionId]
      if (block?.type === 'card.connect' && target && ctx.actionId === block.cta.action_id) {
        // Connector Plane — optimistic hint. The instant the operator clicks Connect, mark the kind
        // 'connecting' in the shared store so the card shows 'connecting…' (CTA disabled, amber tint)
        // without waiting for a roundtrip. The authoritative flip to 'connected' comes from the
        // bindings query (source of truth), reconciled by useConnectorActivationSync — which clears
        // this hint the instant the binding goes active. If the click aborts, we clear it below.
        useConnectCardStore.getState().markConnecting(block.connector)
        if (block.cta.mode === 'api_key') {
          useConnectorActionStore.getState().openPaste({
            connector: block.connector,
            displayName: block.displayName,
            target: { path: target.path },
          })
          return
        }
        if (block.cta.mode === 'oauth') {
          // This card was raised by an AGENT (card.connect from connector_suggest),
          // so the agent intends to USE the connector — incl. in an unattended
          // workflow, which can only use a SHARED workspace binding (D-CPB-19).
          // For `either` user-token kinds (Gmail/GitHub/Slack), route through the
          // workspace-scope CONSENT dialog (which then starts OAuth workspace-
          // shared) instead of the default personal OAuth. Without this, an
          // agent-suggested Gmail connected personal → the recipe's scheduled run
          // fails with binding-not-found.
          if (agentConnectNeedsWorkspaceConsent(block.connector as ConnectorKind)) {
            useConnectorActionStore.getState().openWorkspaceConsent({
              connector: block.connector,
              displayName: block.displayName,
              target: { path: target.path },
            })
            return
          }
          // OAuth start returns { redirectUrl } — open the provider's authorize page in a popup; the
          // workspaces-api callback page posts a `nomik-oauth-callback` message back to window.opener
          // (handled by useConnectorActivationSync → invalidates the bindings query → the card flips
          // to 'connected' from the source of truth). The bounded poll covers the case the popup never
          // posts (closed early). We don't await the popup here.
          try {
            const { redirectUrl } = await startOauth(target.path)
            window.open(redirectUrl, 'nomik-oauth', 'popup,width=560,height=720')
          } catch (err) {
            // Roll back the optimistic hint — the click never reached OAuth start.
            useConnectCardStore.getState().clear(block.connector)
            toast.error(extractApiErrorMessage(err))
          }
          return
        }
        if (block.cta.mode === 'wif') {
          // Workload Identity Federation is multi-step (admin-mint or
          // gcloud-provisioned) — no inline UX is feasible. Send the user
          // to Console where the dedicated WIF setup modal lives.
          // Roll back the optimistic hint — no in-chat connect is possible here.
          useConnectCardStore.getState().clear(block.connector)
          toast.message('Open Integrations in Console to set up workload identity federation for this connector.')
          return
        }
      }

      // card.approval — the host OWNS the resolve (D64): route the click through the
      // shared optimistic mutation instead of a raw POST, so the card flips the instant
      // the operator clicks (one source of truth) rather than after the next poll.
      // Approve/Deny derive from the block's action ids.
      if (block?.type === 'card.approval' && approvalId) {
        const decision =
          ctx.actionId === block.approve_action_id ? 'approve'
          : ctx.actionId === block.deny_action_id ? 'deny'
          : null
        if (decision) {
          resolveApproval(approvalId, decision)
          return
        }
      }

      // Default path: every other block type (card.workflow_diff, button, …) composes
      // its body from block-level context and POSTs to the producer-declared path.
      try {
        const result = await routeWidgetAction(widgetDoc, ctx, { blocks: widgetDoc.blocks })
        // Form submitted/dismissed → clear the in-progress draft (lifecycle DELETE; TTL is the net).
        if (result.ok && block?.type === 'card.elicit'
          && (ctx.actionId === block.submit_action_id || ctx.actionId === block.skip_action_id)) {
          widgetDraft.clear()
        }
        if (!result.ok) {
          const detail = (result.body as { detail?: string; error?: { message?: string } } | null)
          const msgText = detail?.detail || detail?.error?.message || `${result.status}`
          toast.error(`Widget action failed: ${msgText}`)
          // Return the outcome so a card can settle its own in-flight state
          // (card.workflow_diff flips its buttons to an error tile / done state).
          // Cards that ignore the return are unaffected.
          return { ok: false, status: result.status, message: msgText }
        }
        return { ok: true, status: result.status }
      } catch (err) {
        const message = extractApiErrorMessage(err)
        toast.error(message)
        return { ok: false, message }
      }
    },
    [widgetDoc, approvalId, resolveApproval, widgetDraft],
  )

  return (
    <div
      data-mid={msg.id}
      className={cn(
        // T5 SPACING_AND_LAYOUT_SPEC.md §5 — avatar↔body gap 11px (off-grid,
        // optically lands the text at 44px rhythm given the avatar's 9px
        // corner radius). px-[17px] matches the feed's spec'd 17H padding and
        // the channel header's 17H padding, so the title above and the first
        // message avatar share a vertical line (§10 law 2).
        // (avatar→panel edge ≈22px) — Slack's gutter: text hugs the avatar, the rail breathes.
        'group relative flex gap-[11px] px-[17px] hover:bg-accent/60',
        // Hovers tile CONTIGUOUSLY — no margin between rows, so each row's highlight
        // meets the next with no dead strip. The room between DIFFERENT speakers lives
        // in the group head's TOP PADDING (pt-3), which is part of its hover, so a new
        // author's block gets clear separation above it while the hover stays continuous.
        // Same-author followers are tight + symmetric (py-1). (A group head = a new
        // author, OR the same author after a 5-min+ lull — Slack treats both as fresh.)
        groupHead ? 'pt-3 pb-1' : 'py-1',
        // Your own messages: a single thin left-rail accent — no background tint, so the
        // attribution stays present but the row reads like prose, not a chat bubble.
        // pl absorbs the 2px rail (2+15=17) so content stays on the base px-[17px] gutter —
        // otherwise operator rows drift 3px right of agent rows.
        fromOperator && 'border-l-2 border-primary/50 pl-[15px]',
        // The open thread's root is highlighted while its panel is open. Same 2+15=17 math.
        active && 'bg-signature-tint border-l-2 border-signature pl-[15px]',
        focused && 'bg-signature-tint',
        // Operator's own pending message is dimmed (waiting for ack). An agent's in-flight
        // placeholder stays full-opacity — the spinner + live trace already signal it's working,
        // and dimming would only make the trace harder to read.
        msg.pending && fromOperator && 'opacity-60'
      )}
    >
      {!msg.pending && !scopedHidden ? (
        <MessageActions
          onReplyInThread={onReplyInThread ? () => onReplyInThread(msg.id) : undefined}
          onOpenWorkspace={fromOperator ? undefined : () => openAgentWorkspace(msg.from)}
          onCopyLink={() => onOpenMessage?.(msg.id)}
          // MESSAGE-CORRECTION-SPEC — only your OWN messages are correctable (and only committed
          // ones — this branch is already gated on !msg.pending). Drives the composer via onCorrect.
          onCorrect={fromOperator && onCorrect ? () => onCorrect(msg.id, msg.content) : undefined}
        />
      ) : pendingTurn && !fromOperator && !pendingTurn.done && onCancelAgent ? (
        <MessagePendingActions onCancel={() => onCancelAgent(msg.from)} />
      ) : null}
      <ChatAvatarSlot>
        {groupHead ? (
          // T5 §7: message-row avatars use a brand-tinted backplate (cyan 16% bg
          // + 30% ring) for agents and ink-2 22% for operators — semantically
          // unified, not solid persona color. The Nomik renders the inline
          // NomikMark (the brand-aligned chief-of-staff). Status dot is omitted
          // here; status surfaces in the sidebar/members/profile where it's
          // actionable. `mt-0.5` (2px) aligns the avatar with the display name's
          // glyph top — see ChatAvatarSlot comment for why this offset matters.
          !fromOperator && onOpenProfile ? (
            <button onClick={() => onOpenProfile(msg.from)} title={`Open ${label}'s profile`} className="mt-1 block leading-none rounded-md hover:ring-2 hover:ring-primary/50 transition-shadow">
              <MessageAvatar label={label} fromOperator={false} />
            </button>
          ) : (
            // mt-1 (4px) aligns the avatar top with the body's first-line glyph top.
            // Body line-height 1.55 × 13px = 20.15px line box; half-leading above
            // the glyph ≈ (20.15−13)/2 ≈ 3.6px → mt-1 (4px) is the closest grid step.
            // Was mt-0.5 (2px) tuned for the old text-chat 22px line box.
            <MessageAvatar label={label} fromOperator={fromOperator} className="mt-1" />
          )
        ) : (
          // Gutter timestamp on follow-up rows — line box must share the body's
          // new 13px × 1.55 = ~20px line height so the small timestamp glyph
          // vertically centers on the body's first line (was leading-chat 22px
          // under the prior 15px body — now 2px taller than body, mis-centers).
          <span className="block text-label-xs text-muted-foreground text-right pr-0.5 opacity-0 group-hover:opacity-100 leading-[20px]">{time}</span>
        )}
      </ChatAvatarSlot>

      <div className="min-w-0 flex-1">
        {groupHead && (
          // The name keeps `text-chat`'s full 22px line box (NO leading-none) on purpose:
          // its half-leading ABOVE the glyph mirrors the body's half-leading BELOW its last
          // line, so the row's hover highlight reads balanced top vs bottom. (With
          // leading-none the top was tight while the body's trailing leading made the
          // bottom heavier.) Spec §5: 4px gap below name row (name↔body is one
          // labeled unit — 4px binds tighter than the 16px paragraph rhythm).
          // gap-2 between name + role pill matches the 8px label↔pill ladder rung.
          <div className="flex items-baseline gap-2 flex-wrap mb-1">
            {/* Name — spec §5: 13px, 700, --ink-1. Was text-chat (15px) under
                the prior Slack-rhythm doctrine; T5 spec wants 13px to match the
                role pill's typography rung and free 2px of vertical space per
                row in dense feeds. */}
            <button
              onClick={() => !fromOperator && onNavigateAgent(msg.from)}
              className={cn('font-bold text-base capitalize text-ink-1', !fromOperator && 'hover:text-brand-ink hover:underline')}
            >
              {label}
            </button>
            {/* T5 §7 role pill — 9.5px uppercase chip showing operator/agent.
                Brand-encoded: agent reads cyan (--brand-ink) at 5.8:1 on cream;
                operator reads neutral --ink-3 so it never competes with brand. */}
            <RolePill role={fromOperator ? 'operator' : 'agent'} />
            <button onClick={() => onOpenMessage?.(msg.id)} className="text-code-xs text-muted-foreground hover:underline leading-none" title="Copy link to this message">
              {time}
            </button>
            {/* WS5 D-VOICE-32 — this turn was spoken (STT) in a voice/video room, not typed. */}
            {msg.via === 'voice' && (
              <TooltipHint label="Spoken in a voice room">
                <span className="inline-flex text-muted-foreground"><Icon icon={Mic} size="xs" aria-label="Voice message" /></span>
              </TooltipHint>
            )}
            {/* 🧭 AUTO MODEL ROUTING — which model wrote this reply (auto mode). Absent on human
                posts + pinned/legacy rows. The effort tier rides the tooltip. */}
            {!fromOperator && msg.model && (
              <TooltipHint label={`Auto-routed to ${msg.model}${msg.effort ? ` · ${msg.effort} effort` : ''}`}>
                <span className="inline-flex items-center rounded-full border border-border bg-muted/40 px-1.5 leading-[16px] text-code-xs text-muted-foreground" aria-label={`Model: ${msg.model}`}>
                  {humanizeModel(msg.model)}
                </span>
              </TooltipHint>
            )}
            {/* 📋 Team skills this turn followed — the auto-applied team procedure (influence path) and any
                skill_load. Brand-tinted pill so "skill used" reads as a first-class signal next to the model. */}
            {!fromOperator && appliedSkills.map((sk) => (
              <TooltipHint key={sk.name} label={`Followed the team skill "${sk.title}"`}>
                <span className="inline-flex items-center gap-1 rounded-full border border-brand/30 bg-brand-tint px-1.5 leading-[16px] text-xs text-brand-ink" aria-label={`Skill used: ${sk.title}`}>
                  <Icon icon={BookOpen} size="xs" /> {sk.title}
                </span>
              </TooltipHint>
            ))}
            {/* INTERACTION-TRACE — 🔍 deep-link this message's turn into the Inspector (dev-only,
                same gate as /__inspect). Opens the full human↔agent saga DAG in a new tab so you
                can debug it side-by-side with the chat. Only on agent messages that carry a runId. */}
            {!fromOperator && msg.runId && INSPECT_ENABLED && (
              <TooltipHint label={`Inspect interaction · run ${msg.runId.slice(0, 8)}… · msg ${msg.id.slice(0, 8)}…`}>
                <a
                  href={`/__inspect?key=${encodeURIComponent(msg.runId)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center rounded-full border border-border bg-muted/40 px-1.5 leading-[16px] text-code-xs text-muted-foreground hover:text-foreground"
                  aria-label="Inspect this interaction"
                >
                  <Icon icon={ScanSearch} size="xs" />
                </a>
              </TooltipHint>
            )}
          </div>
        )}
        {isBroadcastRef && onOpenThread && (
          <button
            onClick={() => onOpenThread(msg.threadRootId as string)}
            className="mb-0.5 inline-flex items-center gap-1 text-code-xs text-primary hover:underline"
            title="View thread"
          >
            <Icon icon={MessagesSquare} size="xs" /> replied in thread
          </button>
        )}
        {/* MESSAGE-CORRECTION-SPEC — this message corrects an earlier one. Subtle, non-interactive
            header (muted tokens, no hex). Falls back to a generic label when the target isn't loaded. */}
        {msg.correctsId && (
          <TooltipHint label="This message corrects an earlier one">
            <div className="mb-0.5 inline-flex items-center gap-1 text-code-xs text-muted-foreground" aria-label="This message corrects an earlier one">
              <Icon icon={CornerDownRight} size="xs" />
              {correctsPreview ? <span className="truncate italic max-w-[28rem]">Correction to “{correctsPreview}”</span> : <span>Correction</span>}
            </div>
          </TooltipHint>
        )}
        {msg.pending && pendingTurn ? (
          // A finished turn renders its durable-style trace summary — plus, for a SENT turn still
          // awaiting its committed message (cross-socket race / commit hold, see pendingRows.ts),
          // the FROZEN streamed body in the exact layout the committed message will use (trace chip
          // above ChatMarkdown). That makes the turn-end → commit swap pixel-stable instead of
          // collapsing the bubble to a bare chip for a beat (the per-stage "blink"). A thought-only
          // turn has no streamedText → trace summary only, as before. An in-flight turn renders the
          // live "working…" body. When the turn ends this same MessageRow node (same runId key in
          // the virtualizer) becomes the real reply — the body updates in place, no
          // vanishing-and-reappearing.
          pendingTurn.done
            ? <>
                <BoundTrace turn={pendingTurn} actorName={labelOf} />
                {(pendingTurn.streamedText?.length ?? 0) > 0 && (
                  <div className="text-base text-ink-2 leading-[1.55] [&_b]:text-ink-1 [&_strong]:text-ink-1">
                    <ChatMarkdown
                      mentions={EMPTY_MENTIONS}
                      resolveMention={resolveMention}
                      onMentionClick={onNavigateAgent}
                      resolveChannel={resolveChannel}
                      onChannelClick={onChannelClick}
                      fromAgentId={msg.from}
                      onFileOpen={openWorkspaceFile}
                    >
                      {pendingTurn.streamedText as string}
                    </ChatMarkdown>
                  </div>
                )}
              </>
            : <PendingBody
                streamedText={pendingTurn.streamedText ?? ''}
                linesCount={pendingTurn.lines.length}
                limitTurn={pendingLimit?.turn}
                limitMax={pendingLimit?.max}
                fromAgentId={msg.from}
                resolveMention={resolveMention}
                onMentionClick={onNavigateAgent}
                resolveChannel={resolveChannel}
                onChannelClick={onChannelClick}
              />
        ) : scopedHidden ? (
          // next-UX P1 (S7) — a scoped message addressed to someone else. The server stripped the
          // body before it ever reached this client; we render a non-interactive collapsed lock row
          // so the timeline stays honest (a message happened here) without leaking what or to whom.
          <div className="inline-flex items-center gap-1.5 text-base italic text-muted-foreground" aria-label="A private message you don't have access to">
            <Icon icon={Lock} size="xs" /> Private message
          </div>
        ) : (
          <>
            {/* Recipient lockbar — names no one (privacy); just signals the row is scoped to you. */}
            {scoped && (
              <div className="mb-1 inline-flex items-center gap-1 text-code-xs text-muted-foreground" aria-label={scopedLockLabel(getOperatorId(), msg)}>
                <Icon icon={Lock} size="xs" /> {scopedLockLabel(getOperatorId(), msg)}
              </div>
            )}
            {trace && <BoundTrace turn={trace} onFull={!fromOperator && onOpenAgentTrace ? () => onOpenAgentTrace(msg.from) : undefined} actorName={labelOf} />}
            <ChatMarkdown mentions={mentionTargets} resolveMention={resolveMention} onMentionClick={onNavigateAgent} resolveChannel={resolveChannel} onChannelClick={onChannelClick} fromAgentId={msg.from} onFileOpen={openWorkspaceFile}>
              {msg.content}
            </ChatMarkdown>
            {widgetDoc && (
              <div className="mt-2">
                {/* Panel-surface widgets (charts/graphs/embeds) read better in the docked
                    WidgetPane than crammed inline — offer to pop them out. Inline preview stays. */}
                {onOpenWidget && widgetWantsPanel(widgetDoc) && (
                  <div className="mb-1 flex justify-end">
                    <button
                      type="button"
                      onClick={() => onOpenWidget(msg.id)}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-code-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      title="Open this widget in a side panel"
                    >
                      <Icon icon={PanelRight} size="xs" /> Open in panel
                    </button>
                  </div>
                )}
                <BlockKitRenderer doc={widgetDoc} onAction={handleWidgetAction} approvalState={approvalLiveState} blockViews={widgetBlockViews} onFieldChange={widgetDraft.onFieldChange} />
              </div>
            )}
            {/* MESSAGE-CORRECTION-SPEC — a later message corrects this one. Subtle metadata chip
                (muted token, no hex); the correction itself renders below as a normal message. */}
            {isCorrected && (
              <TooltipHint label="A later message corrects this one">
                <div className="mt-0.5 inline-flex items-center gap-1 text-label-xs text-muted-foreground" aria-label="A later message corrects this one">
                  <Icon icon={Pencil} size="xs" /> corrected
                </div>
              </TooltipHint>
            )}
            {/* Thread chip lives INSIDE the message that owns it — same hover/active/
                scroll/measurement unit. Only renders for roots with at least one reply. */}
            {msg.threadSummary && msg.threadSummary.replyCount > 0 && onOpenThread && (
              <ThreadFooter
                summary={msg.threadSummary}
                labelOf={labelOf}
                active={!!active}
                onOpen={() => onOpenThread(msg.id)}
              />
            )}
          </>
        )}
      </div>
    </div>
  )
})
