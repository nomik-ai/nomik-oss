import { useQuery } from '@tanstack/react-query'
import { useFsProvider } from '@/shared/lib/fs-provider'
import type { FsScope } from '@/shared/lib/fs-provider'

// Content/filename search over the current scope (ripgrep on the backend). Gated on a ≥2-char query and
// a provider that advertises search; keyed by query so React Query caches each term.
export function useSearch(scope: FsScope, id: string | null, query: string) {
  const provider = useFsProvider()
  const q = query.trim()
  return useQuery({
    queryKey: ['fs', provider.id, 'search', scope, id, q],
    queryFn: () => provider.search!(scope, id, q),
    enabled: !!provider.search && q.length >= 2,
    staleTime: 10000,
    retry: 1,
  })
}
