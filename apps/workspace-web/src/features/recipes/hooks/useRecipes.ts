// React Query hooks for the recipe catalog. Server-side search (debounce the
// term in the component before passing it here) keeps the payload small — the
// menu is search-driven, not a 1000-row client load. placeholderData keeps the
// previous results on screen while the next query resolves (no flicker).

import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useParams } from 'react-router'
import { recipesApi } from '../api/recipesApi'
import type { Recipe } from '../types'

export function useRecipes(search: string, group?: string) {
  const { wsId = '' } = useParams()
  return useQuery<Recipe[]>({
    queryKey: ['recipes', wsId, search, group ?? null],
    queryFn: () => recipesApi.list(wsId, { search: search || undefined, group, limit: 40 }),
    enabled: !!wsId,
    staleTime: 60_000,
    placeholderData: (prev) => prev,
  })
}

/** Top-level category groups (the prefix before "—"), derived once from the
 *  full category list. Drives the menu's filter chips. */
export function useRecipeGroups(): string[] {
  const { wsId = '' } = useParams()
  const { data } = useQuery<string[]>({
    queryKey: ['recipe-categories', wsId],
    queryFn: () => recipesApi.categories(wsId),
    enabled: !!wsId,
    staleTime: 5 * 60_000,
  })
  return useMemo(() => {
    const groups = new Set<string>()
    for (const c of data ?? []) groups.add(c.split('—')[0].trim())
    return Array.from(groups).sort()
  }, [data])
}
