// Sentry preload — MUST be first, before any React module (auto-instruments
// fetch, history, the React reconciler at load-time). No-op when
// VITE_SENTRY_DSN unset. Per OBSERVABILITY §6 P1.6 / D-OBS-16 / S1.
import './sentry'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import * as Sentry from '@sentry/react'
import { applyThemeOnBoot } from '@nomik/ui'
import { enableMapSet } from 'immer'
import { installChunkReloadHandler } from '@/shared/lib/lazyWithReload'
import App from './App.tsx'

// Apply persisted theme (or system preference if 'auto') BEFORE React renders
// so the first paint is in the right palette — no dark-on-cream flash for
// light-mode users. Reads localStorage 'nomik.theme' + prefers-color-scheme,
// sets <html data-theme="..."> attribute. Pre-paint CSS in index.html keys
// off that attribute, so the body bg flips synchronously with the attr.
applyThemeOnBoot()

// Enable Immer MapSet plugin for zustand stores that use Maps/Sets
enableMapSet()

// Auto-reload (once, debounced) when a dynamic-import chunk 404s because a
// newer deploy deleted the hashed file this tab still references. Covers the
// dynamic imports not routed through lazyWithReload. See lazyWithReload.ts.
installChunkReloadHandler()

// Find root element
const rootElement = document.getElementById('root')

if (!rootElement) {
  throw new Error('Root element not found. Make sure you have a div with id="root" in your HTML.')
}

// Create React root and render app
const root = createRoot(rootElement)

root.render(
  <StrictMode>
    {/* Sentry.ErrorBoundary catches uncaught React errors + reports to Sentry +
        renders a fallback. Per OBSERVABILITY §6 P1.6 / D-OBS-16. */}
    <Sentry.ErrorBoundary fallback={<div style={{ padding: 16 }}>Something went wrong. The team has been notified.</div>}>
      <App />
    </Sentry.ErrorBoundary>
  </StrictMode>
)

// Hot module replacement for development
if (import.meta.hot) {
  import.meta.hot.accept()
}