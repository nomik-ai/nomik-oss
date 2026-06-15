import { useQuery } from '@tanstack/react-query'
import { useFsProvider } from '@/shared/lib/fs-provider'
import type { FsScope } from '@/shared/lib/fs-provider'

// One directory listing. Keyed by provider id so multiple backends never collide in the cache; the
// `hidden` flag is part of the key because the backend returns a different set for each.
export function useDir(scope: FsScope, id: string | null, path: string, opts?: { hidden?: boolean; enabled?: boolean }) {
  const provider = useFsProvider()
  const hidden = opts?.hidden ?? false
  return useQuery({
    queryKey: ['fs', provider.id, 'list', scope, id, path, hidden],
    queryFn: () => provider.list(scope, id, path, { hidden }),
    enabled: opts?.enabled ?? true,
    staleTime: 5000,
    retry: 2, // ride out a brief backend reload (dev proxy 500s while :3104 restarts)
  })
}
