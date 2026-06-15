import { lazy } from 'react'
import type { ComponentType, LazyExoticComponent } from 'react'
import { STORAGE_KEYS } from './storageKeys'

// Self-healing wrapper around React.lazy for route/view code-split chunks.
//
// Every deploy emits fresh content-hashed chunk filenames and deletes the old
// ones. A tab left open across a deploy still holds the *old* hashes in memory,
// so the first not-yet-loaded lazy route it navigates to fails with "Failed to
// fetch dynamically imported module" — a 404 on a chunk the deploy removed.
// Without intervention that surfaces as the app-level ErrorBoundary ("something
// went wrong"), which is alarming for a transient, fully recoverable condition.
//
// index.html is served network-first (never precached — see vite.config.ts PWA
// `navigateFallback: null` + js-only `globPatterns`), so a full page reload
// re-fetches the current index, which references the current chunk hashes, and
// the import then succeeds. This wrapper does exactly that reload, once,
// automatically — turning the error screen into a transparent recovery.
//
// The guard is a timestamp, not a boolean: if a chunk is genuinely missing
// (incomplete deploy, offline) the import keeps failing *after* the reload, so
// we only reload when the previous reload was long enough ago to rule that out.
// Inside the debounce window we rethrow and let the ErrorBoundary surface the
// real error rather than reload-loop. The timestamp lives in sessionStorage so
// it is per-tab and clears with the tab.

const RELOAD_DEBOUNCE_MS = 10_000

// Browser-specific phrasings of "the dynamic import 404'd / failed to load".
// Chrome: "Failed to fetch dynamically imported module"
// Firefox: "error loading dynamically imported module"
// Safari: "Importing a module script failed"
// Vite preload helper: "Unable to preload …"
const CHUNK_LOAD_ERROR =
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload/i

function isChunkLoadError(err: unknown): boolean {
  return CHUNK_LOAD_ERROR.test(err instanceof Error ? err.message : String(err))
}

// Returns true at most once per debounce window, recording the attempt so a
// still-failing reload can't loop. Exported for unit testing; `now` is
// injectable for the same reason.
export function shouldReloadForChunkError(now: number = Date.now()): boolean {
  try {
    const last = Number(sessionStorage.getItem(STORAGE_KEYS.chunkReloadAt) ?? 0)
    if (now - last < RELOAD_DEBOUNCE_MS) return false
    sessionStorage.setItem(STORAGE_KEYS.chunkReloadAt, String(now))
    return true
  } catch {
    // sessionStorage unavailable (private mode / disabled) — never risk a loop.
    return false
  }
}

// In-memory, per-page-life flag (resets on reload — fresh JS context). The
// route wrapper and the global `vite:preloadError` handler can both fire for
// the SAME failed import; this lets the loser of that race know a reload is
// already in flight, so it hangs instead of flashing the error boundary —
// while still surfacing the error on a *subsequent* page life (where the flag
// starts false again) if the chunk is genuinely gone.
let reloadScheduled = false

function triggerReload(): void {
  reloadScheduled = true
  window.location.reload()
}

// Drop-in replacement for React.lazy. Same signature, so existing
// `lazy(() => import('…').then(m => ({ default: m.X })))` call sites work
// unchanged (import it aliased as `lazy`).
export function lazyWithReload<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
): LazyExoticComponent<T> {
  return lazy(() =>
    factory().catch((err: unknown) => {
      if (isChunkLoadError(err)) {
        if (shouldReloadForChunkError()) triggerReload()
        // Either we just scheduled the reload, or the global handler did for
        // this same error — hang so React keeps the Suspense fallback up
        // instead of flashing the error boundary mid-reload. If no reload is
        // in flight (debounced AND none scheduled this page life → the chunk
        // is genuinely gone), fall through and surface the real error.
        if (reloadScheduled) return new Promise<{ default: T }>(() => {})
      }
      throw err
    }),
  )
}

// Global net for dynamic imports NOT routed through lazyWithReload — CodeMirror
// language modes, mermaid, prism, livekit processors, etc. Vite fires
// `vite:preloadError` when its preload helper can't load a chunk; without
// preventDefault the rejection still throws, so we both stop the throw and
// reload (once, sharing the same debounce + reloadScheduled guard as the
// wrapper, so the two never double-reload). Call once at app boot.
export function installChunkReloadHandler(): void {
  window.addEventListener('vite:preloadError', (event: Event) => {
    if (shouldReloadForChunkError()) {
      event.preventDefault()
      triggerReload()
    }
  })
}
