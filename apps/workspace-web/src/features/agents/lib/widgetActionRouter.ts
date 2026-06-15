// Routes Block Kit widget action clicks to the right backend endpoint.
//
// The renderer (<BlockKitRenderer />) calls `onAction({actionId, value, source})`
// when the user clicks a button or submits an input. The chat surface uses
// THIS module's `routeWidgetAction` to look up the action target in
// `doc.actions[actionId]` and POST to the path the producer declared. Per
// the @nomik/widgets v1 contract (`packages/widgets/src/types.ts`),
// ActionTarget is `{ method, path }` only — the request BODY is composed
// from block-level context here, NOT from the action target. This keeps
// connectors out of the agent's view (D64 — Nomik vs agent tool parity
// memory) while still letting producers declare the route.

import type { ActionContext, BlockKitDoc, Block } from '@nomik/widgets/types'
import { withAuth } from '@/shared/api/auth-headers'

interface RouteOptions {
  /** All blocks from the rendered doc so we can resolve block-level fields
   *  (e.g. card.workflow_diff.workflow_id) without re-walking the structure. */
  blocks: ReadonlyArray<Block>
  /** Fetch implementation override for tests. Defaults to the global authed
   *  fetch (which the app installs at boot — see installAuthedFetch). */
  fetcher?: typeof fetch
}

export interface ActionResult {
  ok: boolean
  status: number
  body: unknown
}

/** Build the JSON body the chat surface POSTs for a given (block, actionId).
 *  - card.approval Approve/Deny  → `{ decision: 'approve' | 'deny' }`
 *  Everything else encodes the resource in the URL and posts empty body —
 *  including card.workflow_diff, whose Approve→promote / Reject→reject targets
 *  carry the workflow id + version in the path (governance gate, migration 194).
 *  New block types add their own case here. */
function composeBody(block: Block | undefined, actionId: string, value: unknown): Record<string, unknown> | undefined {
  if (!block) return undefined
  if (block.type === 'card.approval') {
    // D-APPROVAL-INLINE: same path for both buttons; decision derived from action_id.
    if (actionId === block.approve_action_id) return { decision: 'approve' }
    if (actionId === block.deny_action_id) return { decision: 'deny' }
  }
  if (block.type === 'card.elicit') {
    // AGENT-TOOL-PLANE.md §13 Phase 15 — submit forwards the typed value (string | string[] |
    // composite-object). Skip posts `{declined: true}`. The runtime-api endpoint reads the
    // discriminator off the body shape (`declined` flag vs `value`).
    if (actionId === block.submit_action_id) {
      return { value: value ?? null }
    }
    if (block.skip_action_id && actionId === block.skip_action_id) {
      return { declined: true }
    }
  }
  return undefined
}

/** Find the block this action originated from. For widgets with one card the
 *  answer is unambiguous; for stacks we match on the action_id appearing on
 *  the block (approve/reject/cancel/install/cta/alt_cta).
 *
 *  Exported so the chat surface can branch on block type BEFORE routing —
 *  card.connect with mode === 'api_key' needs to open a paste modal instead
 *  of POSTing blindly (the connection endpoint requires { authMode, payload },
 *  not the empty body the producer's declared action target would receive). */
export function blockForAction(blocks: ReadonlyArray<Block>, actionId: string): Block | undefined {
  for (const b of blocks) {
    if (b.type === 'card.workflow_diff' && (b.approve_action_id === actionId || b.reject_action_id === actionId)) return b
    if (b.type === 'card.workflow_run' && b.cancel_action_id === actionId) return b
    if (b.type === 'card.workflow_template_install' && b.install_action_id === actionId) return b
    if (b.type === 'card.approval' && (b.approve_action_id === actionId || b.deny_action_id === actionId)) return b
    if (b.type === 'card.elicit' && (b.submit_action_id === actionId || b.skip_action_id === actionId)) return b
    if (b.type === 'card.connect') {
      if (b.cta?.action_id === actionId) return b
      if (b.alt_cta?.action_id === actionId) return b
    }
    if (b.type === 'button' && b.action_id === actionId) return b
    if (b.type === 'button_group') {
      // Return the parent block when any inner button matches — composeBody
      // only branches on block.type today, so the parent is sufficient.
      for (const sub of b.buttons) if (sub.action_id === actionId) return b
    }
  }
  return undefined
}

/**
 * Route a widget action to the backend.
 *
 * Looks up the action target in `doc.actions[actionId]`, composes a body
 * if the block type calls for one, and POSTs. Returns the parsed response
 * so callers can decide whether to navigate, toast, refetch, etc. Errors
 * bubble as thrown exceptions — the renderer surfaces them via its
 * existing error UX.
 */
export async function routeWidgetAction(
  doc: BlockKitDoc,
  ctx: ActionContext,
  opts: RouteOptions,
): Promise<ActionResult> {
  const target = doc.actions?.[ctx.actionId]
  if (!target) {
    throw new Error(`widget action "${ctx.actionId}" has no target in doc.actions`)
  }
  const block = blockForAction(opts.blocks, ctx.actionId)
  const body = composeBody(block, ctx.actionId, ctx.value)
  // Always send auth + active-workspace headers — runtime-api's auth middleware (WS-AUTH 2026-05-24)
  // requires X-Workspace-Id on every authenticated route, and connector handlers on workspaces-api
  // need the bearer token. Without `withAuth()` here the click 401/400'd silently ("workspace
  // context is required"), which made approvals look broken even though the widget rendered.
  const headers: Record<string, string> = withAuth() as Record<string, string>
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const fetcher = opts.fetcher ?? fetch
  const res = await fetcher(target.path, {
    method: target.method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'include',
  })
  let parsed: unknown = null
  try { parsed = await res.json() } catch { /* tolerate empty / non-JSON */ }
  return { ok: res.ok, status: res.status, body: parsed }
}
