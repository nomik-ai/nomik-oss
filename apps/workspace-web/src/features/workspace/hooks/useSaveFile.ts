// Saving with last-writer protection. The /fs write API has no optimistic-concurrency check, so we
// re-read the file first and compare mtime against the version the editor loaded; if it changed under
// us, we report a conflict instead of silently clobbering. On success we patch the read cache so a
// reopen reflects the saved bytes without a refetch.
import { useCallback } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useFsProvider } from '@/shared/lib/fs-provider'
import type { FsScope, FileBlob } from '@/shared/lib/fs-provider'

export type SaveOutcome =
  | { status: 'saved'; mtime: number; size: number }
  | { status: 'conflict'; serverMtime: number }
  | { status: 'error'; message: string }

export function useSaveFile(scope: FsScope, id: string | null, path: string) {
  const provider = useFsProvider()
  const qc = useQueryClient()

  return useCallback(
    async (content: string, baseMtime: number, force = false): Promise<SaveOutcome> => {
      if (!provider.write) return { status: 'error', message: 'This workspace is read-only' }
      try {
        if (!force) {
          const current = await provider.read(scope, id, path)
          if (current.mtime !== baseMtime) return { status: 'conflict', serverMtime: current.mtime }
        }
        const res = await provider.write(scope, id, path, content)
        qc.setQueryData<FileBlob>(['fs', provider.id, 'read', scope, id, path], (old) =>
          old ? { ...old, text: content, size: res.size, mtime: res.mtime, binary: false, truncated: false } : old,
        )
        return { status: 'saved', mtime: res.mtime, size: res.size }
      } catch (e) {
        return { status: 'error', message: e instanceof Error ? e.message : 'Save failed' }
      }
    },
    [provider, qc, scope, id, path],
  )
}
