import { useCallback, useEffect, useState } from 'react'
import { autonomyClient } from '../api/autonomyClient'
import { extractApiErrorMessage, extractApiProblem } from '@/shared/api/extractError'
import { DEFAULT_AUTONOMY, type AutonomyClass, type AutonomyLevel, type AutonomyPosture } from '../types'

// Loads the workspace posture from the backend (PostgresAutonomyRepository →
// /v1/workspaces/:id/autonomy), tracks edits, and persists via PUT. Missing row
// on the server renders as DEFAULT_AUTONOMY (auto-unless-money; money + other
// consequential classes stay gate-floored per D4/D16).
export function useAutonomy(workspaceId: string | undefined) {
  const [posture, setPosture] = useState<AutonomyPosture>({ ...DEFAULT_AUTONOMY })
  const [dirty, setDirty] = useState(false)
  const [saved, setSaved] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    if (!workspaceId) return
    setLoading(true)
    setError(null)
    autonomyClient
      .get(workspaceId)
      .then((p) => {
        if (cancelled) return
        setPosture(p)
        setDirty(false)
        setSaved(false)
      })
      .catch((e) => { if (!cancelled) setError(e?.message || 'Failed to load posture') })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [workspaceId])

  const setLevel = useCallback((cls: AutonomyClass, level: AutonomyLevel) => {
    setPosture((p) => ({ ...p, [cls]: level }))
    setDirty(true)
    setSaved(false)
  }, [])

  const save = useCallback(async () => {
    if (!workspaceId) return
    setLoading(true)
    setError(null)
    try {
      const written = await autonomyClient.save(workspaceId, posture)
      setPosture(written)
      setDirty(false)
      setSaved(true)
    } catch (e: unknown) {
      // 403 = non-owner (D14: only the owner sets the dial). Surface a clear
      // error rather than silently dropping the save.
      const { status } = extractApiProblem(e, 'Failed to save')
      setError(status === 403 ? 'Only workspace owners can change autonomy.' : extractApiErrorMessage(e))
    } finally {
      setLoading(false)
    }
  }, [workspaceId, posture])

  return { posture, setLevel, save, dirty, saved, loading, error }
}
