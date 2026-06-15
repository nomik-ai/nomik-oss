// Goal detail peek — a Notion-style side panel over the goals list. Inline-edits title/detail/status via
// the goals API; the expand control opens the full Goal HUB (scoreband · rollups · sub-goals · feed), which
// is the goal's "full page". Built on the shared resource-view kit.
import { useMemo } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { ResourceDetailSheet, type DetailParam } from '@/shared/resource-view'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import type { Goal, GoalStatus, UpdateGoalInput } from '../api/types'
import { useUpdateGoal } from '../hooks/useGoals'
import { goalSchema, GOAL_EDITABLE } from '../lib/goalSchema'

export function GoalDetailPanel({ goals, wsId, param, loading }: { goals: Goal[]; wsId: string; param: DetailParam; loading?: boolean }) {
  const schema = useMemo(() => goalSchema(), [])
  const update = useUpdateGoal(wsId)
  const navigate = useNavigate()
  if (!param.openId) return null
  const item = goals.find((g) => g.id === param.openId)

  const onEditField = (id: string, key: string, value: unknown) => {
    if (!GOAL_EDITABLE.has(key)) return
    const patch: UpdateGoalInput =
      key === 'title' ? { title: String(value ?? '') }
      : key === 'detail' ? { detail: value == null || value === '' ? null : String(value) }
      : { status: value as GoalStatus }
    update.mutate({ id, patch }, { onError: (err) => toast.error('Couldn’t save', { description: extractApiErrorMessage(err) }) })
  }

  return (
    <ResourceDetailSheet
      schema={schema}
      item={item}
      loading={loading}
      error={!loading && !item}
      onClose={param.close}
      onEditField={onEditField}
      canEdit={(f) => GOAL_EDITABLE.has(f.key)}
      // The goal's "full page" is the dedicated HUB route — the expand control opens it.
      onToggleFullscreen={() => navigate(`/workspaces/${wsId}/goals/${param.openId}`)}
      resizeStorageKey="goal"
    />
  )
}
