import { keepPreviousData, MutationCache, QueryClient } from '@tanstack/react-query'
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister'
import type { PersistQueryClientOptions } from '@tanstack/react-query-persist-client'
import { toast } from 'sonner'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { idbAsyncStorage } from '@/shared/lib/queryCachePersister'
import { setActiveWorkspaceId } from '@/features/auth/activeWorkspace'

// The single React Query client + persistence config for the whole app. Lives in
// its own module (not App.tsx) so non-React code — the auth store's logout, the
// SSO identity-mismatch guard — can import `purgeIdentityCache()` directly,
// instead of reaching through a `window.__rqClient` global.

export const queryClient = new QueryClient({
  mutationCache: new MutationCache({
    onError: (error, _variables, _context, mutation) => {
      if (mutation.meta?.silentError) return
      toast.error(extractApiErrorMessage(error))
    },
  }),
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
      staleTime: 1000 * 60 * 5,
      // gcTime must outlive the persist `maxAge` below — otherwise React Query
      // GCs cache entries the persister was about to re-hydrate, leaving us
      // with the worst of both (a full IDB blob the runtime ignores). 24h
      // mirrors the persist horizon. Anything not refetched in 24h is stale
      // enough that the operator probably wants the network round-trip anyway.
      gcTime: 24 * 60 * 60 * 1000,
      // SOTA scope-transition default: when a query's KEY changes within a
      // mounted observer (switch workspace/channel/object-type, change a
      // filter/sort/date-range), keep the previous result on screen and flag
      // `isPlaceholderData` until the new page lands — instead of flashing to a
      // spinner/blank on every switch. The chat transcript pioneered this
      // (useChannelMessages); making it the default lifts every list/table
      // surface to the same Linear-style feel. Brand-new mounts (no previous
      // data) still go through `isLoading` as usual. Per WORKSPACE-WEB-
      // PERFORMANCE.md. Individual queries can still override placeholderData.
      placeholderData: keepPreviousData,
    },
    mutations: {
      retry: 1,
    },
  },
})

// Local-first cache. PersistQueryClientProvider rehydrates the React Query
// cache from IndexedDB BEFORE the first render — so a cold reload shows the
// last-seen channel transcript, sidebar, agent roster, etc immediately and
// the network fetch becomes a background reconcile. Linear/Notion-style feel
// without a full sync engine. Buster bumps to drop the cache across schema
// changes (anything that would break in-flight decoding of a persisted snap).
export const persister = createAsyncStoragePersister({
  storage: idbAsyncStorage,
  key: 'agentworkspace.query-cache',
  // Coalesce writes so a streaming burst doesn't thrash IDB.
  throttleTime: 1000,
})

// Only persist queries that are SAFE to surface on cold reload — transcripts,
// sidebar metadata, board state. Skips ledger / token / approval keys that
// carry auth context the operator might have rotated since last visit. The
// runtime fetch will rehydrate them within milliseconds; what we save here is
// the *first-paint* gap. Every entry here is a workspace-scoped queryKey HEAD
// (the full key carries the workspace id), so persisted data never bleeds
// across tenants — and `purgeIdentityCache()` drops the whole snapshot the
// moment the signed-in identity changes.
export const PERSIST_KEYS = new Set<string>([
  'channel-messages',
  'channels',
  'agents',
  // NOT 'my-workspaces': it's the access-control gate for every workspace-scoped
  // route. Rehydrating it from disk lets a stale snapshot lock the operator out
  // of a workspace they just created (the list predates it). Always fetch fresh.
  'fleetRoster',
  'threads',
])

export const persistOptions: Omit<PersistQueryClientOptions, 'queryClient'> = {
  persister,
  maxAge: 24 * 60 * 60 * 1000, // matches queryClient.defaultOptions.gcTime
  // Bump this string when the cache shape changes (response payloads
  // gain/lose fields the renderer reads). A mismatch wipes the IDB
  // snap on next mount — safer than letting a stale shape render.
  // v2: agents/channels/threads queryKeys gained the workspace id; this
  // orphaned the old unscoped persisted entries. Bumping wipes that stale
  // snapshot so no one is briefly served a prior workspace's data from a
  // pre-fix IndexedDB cache (the "switch workspace shows old content,
  // survives reload" bug).
  // v3: channel-messages keys also gained the workspace id (the global
  // channel is the shared literal 'global', so its transcript collided
  // across workspaces — the same bug, just for chat history). Wipe again.
  // v4: pre-fix IndexedDB snapshots held agent objects from an older
  // payload shape (missing tags/name/description the renderer reads),
  // which crashed AgentsList/AgentCard on render and survived reloads
  // (IDB persists). Wipe so no one is served a stale-shape agent roster.
  buster: 'v4',
  dehydrateOptions: {
    shouldDehydrateQuery: (q) => {
      if (q.state.status !== 'success') return false
      const head = q.queryKey[0]
      return typeof head === 'string' && PERSIST_KEYS.has(head)
    },
  },
}

// Drop EVERY cached response when the signed-in identity changes (logout, or an
// SSO handoff that swaps users on the same browser). The persisted IndexedDB
// snapshot is keyed by query shape, not by user — without this purge the next
// person to sign in on this browser is served the previous user's transcripts,
// roster, records, etc. at frame 1 (until the network reconcile lands). Clearing
// the in-memory cache AND removing the IDB snapshot closes that window. The
// buster only bumps on schema changes, so it cannot stand in for an identity
// boundary. Idempotent and safe to call on every session-clear.
export async function purgeIdentityCache(): Promise<void> {
  // The active-workspace id is identity-scoped client state too: it's a localStorage
  // pointer to ONE workspace the SIGNED-IN user belongs to. Logout/clearSession and
  // the user-switch guards all funnel through here, but they only dropped the query
  // cache — leaving the prior user's workspace id behind. The next user then inherits
  // it, and every workspace-scoped call (runtime-api board/events, …) 403s because
  // they aren't a member. Clearing it here makes this the COMPLETE identity boundary;
  // the new user re-seeds it from their own roster / the URL :wsId on first nav.
  setActiveWorkspaceId(null)
  queryClient.clear()
  try {
    await persister.removeClient()
  } catch {
    // IDB unavailable (private mode / quota) — the in-memory clear above is the
    // part that matters for the current tab; a missing snapshot just means the
    // next reload starts cold.
  }
}
