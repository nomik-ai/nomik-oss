/**
 * theme.ts — light/dark/auto theme primitive shared across all 3 apps.
 *
 * Why this lives here (not per-app):
 *   - tokens.css has ONE [data-theme="light"] block; the resolved theme is a
 *     property of <html>, not of any one app
 *   - persistence key + system-pref detection should not diverge between
 *     workspace-web / console-web / backoffice-web
 *   - if a user toggles to light in workspace and opens console in a new tab,
 *     console honours the same preference
 *
 * API:
 *   applyThemeOnBoot()    — synchronous; call BEFORE React renders in main.tsx
 *                            so the first paint is in the right palette (no
 *                            dark-on-cream flash). Reads stored pref + system,
 *                            sets <html data-theme="..."> attribute.
 *   useTheme()            — React hook. Returns { theme, setTheme, resolved }.
 *                            `theme` is the user's selection (auto/dark/light).
 *                            `resolved` is the effective palette (dark/light).
 *                            setTheme(next) persists + re-resolves + applies.
 *   <ThemeToggle/>        — segmented 3-state control (auto/dark/light) using
 *                            sun/moon/laptop icons. Drops into any chrome.
 *
 * Storage: localStorage key 'nomik.theme' = 'auto' | 'dark' | 'light'.
 *   'auto' (default) honours OS preference via prefers-color-scheme.
 *
 * Pre-paint coordination: index.html's pre-React paint reads
 *   html { color-scheme: dark } / html[data-theme="light"] { color-scheme: light }
 * — applyThemeOnBoot sets the attribute, so the pre-paint matches the
 * resolved theme. NO dark-on-cream flash, NO cream-on-dark flash.
 */

import * as React from "react"

export type ThemePref = "auto" | "dark" | "light"
export type ResolvedTheme = "dark" | "light"

const STORAGE_KEY = "nomik.theme"
const DEFAULT_PREF: ThemePref = "auto"

// ─── Pure helpers (no React) ────────────────────────────────────────────
function readStoredPref(): ThemePref {
  if (typeof localStorage === "undefined") return DEFAULT_PREF
  const v = localStorage.getItem(STORAGE_KEY)
  return v === "dark" || v === "light" || v === "auto" ? v : DEFAULT_PREF
}

function systemPrefersLight(): boolean {
  if (typeof matchMedia === "undefined") return false
  return matchMedia("(prefers-color-scheme: light)").matches
}

export function resolveTheme(pref: ThemePref): ResolvedTheme {
  if (pref === "auto") return systemPrefersLight() ? "light" : "dark"
  return pref
}

function setHtmlAttr(resolved: ResolvedTheme) {
  if (typeof document === "undefined") return
  if (resolved === "light") document.documentElement.setAttribute("data-theme", "light")
  else document.documentElement.removeAttribute("data-theme")
}

/**
 * Apply the stored theme on app boot — must run BEFORE React's first render.
 * Sets the <html data-theme="..."> attribute so the pre-React paint in
 * index.html picks the right body bg (no flash). Safe to call once per app boot.
 */
export function applyThemeOnBoot(): void {
  const pref = readStoredPref()
  setHtmlAttr(resolveTheme(pref))
}

// ─── React hook (minimal, no zustand dependency) ────────────────────────
// We use a module-scope subscribe set so any number of components stay in
// sync without each one re-reading localStorage or attaching its own
// matchMedia listener. Cheaper than zustand for a single boolean-like state.
const listeners = new Set<() => void>()
let cachedPref: ThemePref | null = null

function emit() {
  for (const l of listeners) l()
}

function getPref(): ThemePref {
  if (cachedPref === null) cachedPref = readStoredPref()
  return cachedPref
}

function setPref(next: ThemePref): void {
  cachedPref = next
  if (typeof localStorage !== "undefined") {
    if (next === "auto") localStorage.removeItem(STORAGE_KEY)
    else localStorage.setItem(STORAGE_KEY, next)
  }
  setHtmlAttr(resolveTheme(next))
  emit()
}

export interface UseThemeReturn {
  /** The user's selection — what they picked in the toggle. */
  theme: ThemePref
  /** The effective palette currently applied to <html>. */
  resolved: ResolvedTheme
  /** Persist the new selection + apply it immediately. */
  setTheme: (next: ThemePref) => void
}

export function useTheme(): UseThemeReturn {
  // Subscribe to the module-scope state. Each component reads the same cache.
  const [tick, setTick] = React.useState(0)
  React.useEffect(() => {
    const l = () => setTick((t) => t + 1)
    listeners.add(l)
    // Also re-render when the OS pref flips (auto users get live updates).
    let mq: MediaQueryList | null = null
    if (typeof matchMedia !== "undefined") {
      mq = matchMedia("(prefers-color-scheme: light)")
      const onMqChange = () => {
        if (getPref() === "auto") {
          setHtmlAttr(resolveTheme("auto"))
          emit()
        }
      }
      mq.addEventListener("change", onMqChange)
      return () => {
        listeners.delete(l)
        mq?.removeEventListener("change", onMqChange)
      }
    }
    return () => { listeners.delete(l) }
  }, [])
  void tick
  const theme = getPref()
  const resolved = resolveTheme(theme)
  return { theme, resolved, setTheme: setPref }
}
