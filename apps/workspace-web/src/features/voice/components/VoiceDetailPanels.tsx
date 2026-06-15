// Voice detail panels — the first-ever show/edit surface for a call and a phone number, built on the shared
// resource-view kit. A call peek is read-only (it surfaces the room/SIDs/timeline the table can't); a number
// peek inline-edits its label via PATCH /v1/voice/numbers/:id. Both are URL-addressable (useDetailParam) so
// the peek is shareable and Back closes it.
import { useMemo } from 'react'
import { toast } from 'sonner'
import { ResourceDetailSheet, type DetailParam } from '@/shared/resource-view'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import type { Agent } from '@/shared/types/agent'
import type { CallRow, VoiceNumber } from '../api/voiceApi'
import { useUpdateVoiceNumber } from '../hooks/useVoice'
import { callSchema, numberSchema, NUMBER_EDITABLE_KEYS } from '../lib/voiceSchemas'

export function VoiceCallDetail({ calls, agents, param, loading }: { calls: CallRow[]; agents: Agent[]; param: DetailParam; loading?: boolean }) {
  const schema = useMemo(() => callSchema(agents), [agents])
  if (!param.openId) return null
  const item = calls.find((c) => c.id === param.openId)
  return (
    <ResourceDetailSheet
      schema={schema}
      item={item}
      loading={loading}
      error={!loading && !item}
      onClose={param.close}
      fullscreen={param.fullscreen}
      onToggleFullscreen={param.toggleFullscreen}
      resizeStorageKey="voice-call"
    />
  )
}

export function VoiceNumberDetail({ numbers, agents, workspaceId, param, loading }: {
  numbers: VoiceNumber[]; agents: Agent[]; workspaceId: string; param: DetailParam; loading?: boolean
}) {
  const schema = useMemo(() => numberSchema(agents), [agents])
  const update = useUpdateVoiceNumber(workspaceId)
  if (!param.openId) return null
  const item = numbers.find((n) => n.id === param.openId)
  const onEditField = (id: string, fieldKey: string, value: unknown) => {
    if (fieldKey !== 'label') return
    update.mutate(
      { id, input: { label: String(value ?? '') } },
      { onError: (err) => toast.error('Couldn’t save', { description: extractApiErrorMessage(err) }) },
    )
  }
  return (
    <ResourceDetailSheet
      schema={schema}
      item={item}
      loading={loading}
      error={!loading && !item}
      onClose={param.close}
      onEditField={onEditField}
      canEdit={(f) => NUMBER_EDITABLE_KEYS.has(f.key)}
      fullscreen={param.fullscreen}
      onToggleFullscreen={param.toggleFullscreen}
      resizeStorageKey="voice-number"
    />
  )
}
