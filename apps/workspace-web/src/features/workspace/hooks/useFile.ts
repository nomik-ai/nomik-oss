import { useQuery } from '@tanstack/react-query'
import { useFsProvider } from '@/shared/lib/fs-provider'
import type { FsScope } from '@/shared/lib/fs-provider'

// One file's contents + metadata. `mtime` from the cached blob is what the editor compares against on
// save to detect a conflicting on-disk change (see IDE-5). path === '' or null disables the query.
export function useFile(scope: FsScope, id: string | null, path: string | null, opts?: { enabled?: boolean }) {
  const provider = useFsProvider()
  return useQuery({
    queryKey: ['fs', provider.id, 'read', scope, id, path],
    queryFn: () => provider.read(scope, id, path as string),
    enabled: (opts?.enabled ?? true) && !!path,
    // Ride out a brief backend reload (dev proxy 500s while :3104 restarts), but a definitive 4xx
    // (e.g. 404 for a file that doesn't exist / a directory) is final — don't retry-storm it.
    retry: (count, err) => {
      const status = (err as Error & { status?: number }).status
      if (status !== undefined && status >= 400 && status < 500) return false
      return count < 2
    },
  })
}
