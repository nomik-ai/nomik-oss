// Wire client for the recipe catalog (workspaces-api recipes module). Same
// envelope + authed-fetch pattern as workflowsApi.ts: `{ success, data, error }`,
// the global authed-fetch shim handles Authorization + silent refresh, and we
// add X-Workspace-Id defense-in-depth even though wsId is already in the URL.

import type { Recipe } from '../types'

class RecipesApiError extends Error {
  constructor(public readonly status: number, message: string, public readonly body?: unknown) {
    super(message)
  }
}

async function call<T>(path: string, workspaceId: string): Promise<T> {
  const headers = new Headers()
  headers.set('X-Workspace-Id', workspaceId)
  const res = await fetch(path, { headers, credentials: 'include' })
  let body: unknown = null
  try { body = await res.json() } catch { /* tolerate empty / non-JSON */ }
  const envelope = body as { success?: boolean; data?: T; detail?: string; error?: { message?: string } } | null
  if (!res.ok || !envelope?.success) {
    const message = envelope?.detail || envelope?.error?.message || `HTTP ${res.status}: ${res.statusText}`
    throw new RecipesApiError(res.status, message, body)
  }
  return envelope.data as T
}

const base = (wsId: string) => `/v1/workspaces/${encodeURIComponent(wsId)}`

export interface RecipeListOpts {
  search?: string
  category?: string
  group?: string
  limit?: number
}

export const recipesApi = {
  list: (wsId: string, opts?: RecipeListOpts) => {
    const q = new URLSearchParams()
    if (opts?.search) q.set('search', opts.search)
    if (opts?.category) q.set('category', opts.category)
    if (opts?.group) q.set('group', opts.group)
    if (opts?.limit) q.set('limit', String(opts.limit))
    const qs = q.toString() ? `?${q.toString()}` : ''
    return call<{ recipes: Recipe[] }>(`${base(wsId)}/recipes${qs}`, wsId).then((d) => d.recipes)
  },

  categories: (wsId: string) =>
    call<{ categories: string[] }>(`${base(wsId)}/recipes/categories`, wsId).then((d) => d.categories),
}

export { RecipesApiError }
