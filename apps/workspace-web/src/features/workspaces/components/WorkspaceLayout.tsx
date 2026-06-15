import { useEffect, useRef } from 'react'
import { Outlet, useNavigate, useParams } from 'react-router'

import { Spinner } from '@nomik/ui'
import { toast } from 'sonner'
import { useMyWorkspaces } from '@/features/member-context/hooks/useMemberContext'
import { setActiveWorkspaceId, useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { BoardProvider } from '@/features/agents/hooks/boardContext'

// Every workspace-scoped route mounts under this layout. The :wsId path param
// is the source of truth for the active workspace; it's mirrored into
// localStorage so the (non-React) `withAuth()` header builder keeps working.
// If the id isn't in the user's list, drop to the picker with a toast — same
// model as console-web.
export function WorkspaceLayout() {
  const { wsId = '' } = useParams()
  const navigate = useNavigate()
  // Reactive mirror of the active workspace id. Drives the cold-load guard below.
  const activeWorkspaceId = useActiveWorkspaceId()

  const { data: workspaces, isLoading, isError, isFetching, refetch } = useMyWorkspaces()

  // A workspace missing from the list may be one the operator just created in
  // the console — the cached list can predate it. Confirm the miss against a
  // fresh fetch (once per wsId) before denying, so we never bounce on a stale
  // snapshot. A ref, not state: this gates an effect, it doesn't drive render.
  const revalidatedFor = useRef<string | null>(null)

  // True once we've painted children at least once this session. Lets us tell a
  // COLD load / deep-link (false — block until the active id matches the URL so
  // we never flash the previous workspace's persisted cache under this URL) from
  // an IN-APP switch (true — the prior workspace's shell is already mounted, so
  // we keep it and let keepPreviousData bridge the data instead of blanking).
  const hasRenderedRef = useRef(false)

  useEffect(() => {
    if (!workspaces) return
    const match = workspaces.find((w) => w.id === wsId)
    if (match) {
      setActiveWorkspaceId(match.id)
      return
    }
    // Not found. Don't decide mid-flight; wait for the fetch to settle.
    if (isFetching) return
    // First miss for this id → force one server revalidation, then re-evaluate.
    if (revalidatedFor.current !== wsId) {
      revalidatedFor.current = wsId
      void refetch()
      return
    }
    // Confirmed absent against a fresh fetch — genuinely no access.
    toast.error("You don't have access to that workspace.")
    navigate('/workspaces', { replace: true })
  }, [wsId, workspaces, isFetching, refetch, navigate])

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center text-muted-foreground">
        <Spinner size="md" />
      </div>
    )
  }

  if (isError || !workspaces) {
    return (
      <div className="min-h-screen flex items-center justify-center text-destructive text-sm">
        Could not load your workspaces. Try refreshing.
      </div>
    )
  }

  // Wait for the membership effect to fire before painting children — keeps
  // the first request that goes out from a child from carrying a stale (or
  // missing) X-Workspace-Id. If the id isn't in the list yet, the effect above
  // is revalidating against the server (the list can predate a just-created
  // workspace); hold a spinner while that's in flight rather than flashing blank.
  const match = workspaces.find((w) => w.id === wsId)
  if (!match) {
    return isFetching ? (
      <div className="min-h-screen flex items-center justify-center text-muted-foreground">
        <Spinner size="md" />
      </div>
    ) : null
  }

  // Cold-load guard: on the FIRST paint of the session (deep-link / hard reload),
  // hold a spinner until the active-workspace mirror catches up to the URL. The
  // effect above sets it one tick after :wsId resolves; painting children before
  // then would key their queries on the stale localStorage id and serve the
  // PREVIOUS workspace's persisted (IndexedDB) cache under this URL for a beat.
  // On an IN-APP switch hasRenderedRef is already true, so we fall through and
  // keep the mounted shell — every workspace-scoped query re-keys to the new id
  // and keepPreviousData bridges the data, instead of blanking the whole app.
  if (activeWorkspaceId !== wsId && !hasRenderedRef.current) {
    return (
      <div className="min-h-screen flex items-center justify-center text-muted-foreground">
        <Spinner size="md" />
      </div>
    )
  }
  hasRenderedRef.current = true

  // One board subscription for the whole workspace session — drives the live
  // Board/Approvals badges in every surface's top bar (see [[boardContext]]).
  // NO key={wsId}: remounting here blanked the shell on every switch and threw
  // away keepPreviousData. useBoard re-keys on the active workspace internally
  // (re-backfills /board, re-points the events WS), so the badge stays correct
  // without the remount.
  return (
    <BoardProvider>
      <Outlet />
    </BoardProvider>
  )
}
