import { useQuery } from '@tanstack/react-query'
import type { StatusKind } from '@nomik/ui'
import { useWorkspaceStore } from '@/features/workspaces/stores/workspaceStore'
import { useMandates } from '@/features/mandates/hooks/useMandates'
import { useAutonomy } from '@/features/autonomy/hooks/useAutonomy'
import { AUTONOMY_CLASSES } from '@/features/autonomy/types'
import { killswitchApi } from '@/features/killswitch/api/killswitchApi'
import { connectionsApi, type ConnectorBinding } from '@/features/connectors/manage/api/connectionsApi'

/** A one-glance posture pill for a Manage hub card — the live state behind a
 *  section, surfaced where it deep-links. */
export interface PosturePill {
  status: StatusKind
  label: string
}

/** Composes the cheap, already-cached governance signals the Manage hub shows
 *  next to each card, keyed by the SECTIONS `to` path so the hub looks each card
 *  up by its route. Reuses the SAME React Query keys the section pages use
 *  (`['killswitch', ws]`, `['connectors', ws, 'bindings']`) and the same
 *  `useMandates`/`useAutonomy` hooks, so the hub shares their cache — visiting a
 *  section after the hub is instant, with no duplicate fetch. A section with no
 *  signal (or one still loading) is simply absent from the map, so its card
 *  renders exactly as before.
 *
 *  Pending approvals are intentionally NOT surfaced here: that count depends on
 *  the board provider (`useSharedBoard`), which isn't mounted under the Manage
 *  layout, and it already has its own nav badge where the board lives. */
export function useManagePosture(): Record<string, PosturePill | undefined> {
  const { currentWorkspace } = useWorkspaceStore()
  const wsId = currentWorkspace?.id

  const killswitch = useQuery({
    queryKey: ['killswitch', wsId],
    queryFn: () => killswitchApi.get(wsId as string),
    enabled: !!wsId,
  })
  const bindings = useQuery({
    queryKey: ['connectors', wsId, 'bindings'],
    queryFn: () => connectionsApi.listBindings(wsId as string),
    enabled: !!wsId,
  })
  const { mandates, isLoading: mandatesLoading } = useMandates()
  const { posture, loading: autonomyLoading } = useAutonomy(wsId)

  const out: Record<string, PosturePill | undefined> = {}

  // Kill-switch — the one binary state that decides whether agents can act at all.
  if (killswitch.data) {
    out['manage/killswitch'] = killswitch.data.active
      ? { status: 'error', label: 'Halted' }
      : { status: 'ok', label: 'Armed' }
  }

  // Connectors — active count, escalated to a warning when any binding is broken.
  if (bindings.data) {
    const active = bindings.data.filter((b: ConnectorBinding) => b.status === 'active').length
    const broken = bindings.data.filter((b: ConnectorBinding) => b.status === 'broken').length
    out['manage/connectors'] = broken
      ? { status: 'warning', label: `${broken} need${broken === 1 ? 's' : ''} attention` }
      : active
        ? { status: 'ok', label: `${active} connected` }
        : { status: 'resting', label: 'None yet' }
  }

  // Grants & mandates — how many standing spend grants are signed.
  if (!mandatesLoading) {
    out['manage/mandates'] = mandates.length
      ? { status: 'ok', label: `${mandates.length} active` }
      : { status: 'resting', label: 'None yet' }
  }

  // Autonomy — how many action classes run hands-off (level 'auto').
  if (!autonomyLoading) {
    const onAuto = AUTONOMY_CLASSES.filter((c) => posture[c.id] === 'auto').length
    out['manage/autonomy'] = { status: 'resting', label: `${onAuto}/${AUTONOMY_CLASSES.length} on auto` }
  }

  return out
}
