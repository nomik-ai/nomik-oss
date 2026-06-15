import { RUNTIME_API_URL } from '@/shared/api/client'
import { goalsApi } from '@/features/goals/api/goalsApi'

// Seeds the operator's first goal at the end of onboarding (D23: the seeded first-ship Aha). Two
// independent, soft-failing legs:
//   1. The DURABLE goal — a real goal row that lands on the Goals surface as a `proposed` goal (the
//      artifact the squad threads work/cost/learnings through). This is the PRIMARY outcome: before
//      this, onboarding's "first goal" was only a chat message and never appeared on the Goals board.
//   2. The CHAT triage — the same text dropped into #general so the Oracle picks it up in conversation
//      (and, with a connector bound, can formally re-propose it via project_propose → the needs-your-OK
//      activation lane). Best-effort.
// Onboarding completes even if either leg fails; the goal text is captured in OnboardingState regardless,
// so the operator never loses what they typed.
//
// Reuses existing wire clients (no new backend per the spec):
//   • goal row  → goalsApi.create (workspaces-api POST /v1/workspaces/:ws/goals)
//   • chat post → runtime-api  GET /api/sandbox/channels + POST /api/sandbox/channels/<id>/messages

// 5s per call — channels/list + post share the budget so a slow broker can't hang the wizard.
const PER_CALL_TIMEOUT_MS = 5000

export interface SeedFirstGoalResult {
  /** The durable goal row landed on the Goals surface (the primary artifact). */
  goalCreated: boolean
  goalId?: string
  /** The goal text also dropped into #general for the Oracle to triage (the chat Aha). */
  posted: boolean
  channelId?: string
  channelName?: string
  /** A leg that failed, if any (for an honest StepDone banner). */
  error?: string
}

interface ChannelSummary {
  id: string
  name?: string
}

// BFF: auth rides the httpOnly cookie (fetches set credentials:'include'); only the workspace scope
// header is needed here.
function headers(workspaceId: string): HeadersInit {
  return {
    'Content-Type': 'application/json',
    'X-Workspace-Id': workspaceId,
  }
}

// Prefer a channel literally named "general"; otherwise the first available.
function pickGeneral(channels: ChannelSummary[]): ChannelSummary | undefined {
  if (channels.length === 0) return undefined
  const named = channels.find(
    (c) => typeof c.name === 'string' && c.name.toLowerCase() === 'general'
  )
  return named ?? channels[0]
}

// The chat-triage leg — drop the goal text into #general. Soft-fails; never throws.
async function postToGeneral(
  workspaceId: string,
  text: string
): Promise<{ posted: boolean; channelId?: string; channelName?: string; error?: string }> {
  try {
    const listRes = await fetch(`${RUNTIME_API_URL}/api/sandbox/channels`, {
      headers: headers(workspaceId),
      credentials: 'include',
      signal: AbortSignal.timeout(PER_CALL_TIMEOUT_MS),
    })
    if (!listRes.ok) return { posted: false, error: `channels list HTTP ${listRes.status}` }
    const body = (await listRes.json()) as { success?: boolean; data?: { channels?: ChannelSummary[] } }
    const target = pickGeneral(body.data?.channels ?? [])
    if (!target) return { posted: false, error: 'no channels available — workspace not yet provisioned in runtime' }

    const postRes = await fetch(
      `${RUNTIME_API_URL}/api/sandbox/channels/${encodeURIComponent(target.id)}/messages`,
      {
        method: 'POST',
        headers: headers(workspaceId),
        credentials: 'include',
        body: JSON.stringify({ content: text, clientId: `onboarding-goal-${Date.now()}` }),
        signal: AbortSignal.timeout(PER_CALL_TIMEOUT_MS),
      }
    )
    if (!postRes.ok) return { posted: false, channelId: target.id, channelName: target.name, error: `post HTTP ${postRes.status}` }
    return { posted: true, channelId: target.id, channelName: target.name }
  } catch (e) {
    if (e instanceof DOMException && e.name === 'TimeoutError') {
      return { posted: false, error: `runtime-api timeout (>${PER_CALL_TIMEOUT_MS}ms)` }
    }
    return { posted: false, error: e instanceof Error ? e.message : 'fetch failed' }
  }
}

export async function seedFirstGoal(
  workspaceId: string,
  goal: string
): Promise<SeedFirstGoalResult> {
  const text = goal.trim()
  if (!text) return { goalCreated: false, posted: false, error: 'empty goal' }

  // 1) the durable goal row — lands on the Goals surface as a proposal (soft-fails independently).
  let goalCreated = false
  let goalId: string | undefined
  let goalError: string | undefined
  try {
    const g = await goalsApi.create(workspaceId, { title: text.slice(0, 255), charter: { objective: text.slice(0, 2000) } })
    goalCreated = true
    goalId = g.id
  } catch (e) {
    goalError = e instanceof Error ? e.message : 'goal create failed'
  }

  // 2) the chat triage — the existing #general drop (soft-fails independently).
  const chat = await postToGeneral(workspaceId, text)

  // Surface the chat error if the goal landed; else the goal error is the headline failure.
  return { goalCreated, goalId, ...chat, error: goalCreated ? chat.error : (goalError ?? chat.error) }
}
