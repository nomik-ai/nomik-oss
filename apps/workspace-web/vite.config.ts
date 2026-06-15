import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import { VitePWA } from 'vite-plugin-pwa'
import { sentryVitePlugin } from '@sentry/vite-plugin'
import { visualizer } from 'rollup-plugin-visualizer'
import path from 'path'
import fs from 'fs'
import { API_ROUTES, type BackendService } from './src/shared/api/apiRoutes'

// Unconditional source-map cleanup. `build.sourcemap: 'hidden'` already keeps the
// `//# sourceMappingURL=` comment out of the bundle, but we ALSO strip the emitted
// `.map` files from the shipped dist so a misconfigured static host can't serve them
// at all. The Sentry plugin only deletes maps when SENTRY_AUTH_TOKEN is set (after
// upload); this runs regardless, closing the source-disclosure gap on token-less
// builds. Idempotent — if Sentry already removed a map, the unlink simply no-ops.
function stripSourceMaps(): { name: string; closeBundle: () => void } {
  return {
    name: 'nomik-strip-source-maps',
    closeBundle() {
      const outDir = path.resolve(__dirname, 'dist')
      const walk = (dir: string): void => {
        let entries: fs.Dirent[]
        try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const e of entries) {
          const full = path.join(dir, e.name)
          if (e.isDirectory()) walk(full)
          else if (e.name.endsWith('.map')) { try { fs.unlinkSync(full) } catch { /* already gone */ } }
        }
      }
      walk(outDir)
    },
  }
}

// Dev-only Sentry tunnel: forwards POST /_sentry_tunnel to the ingest endpoint
// parsed from VITE_SENTRY_DSN, so client-side ad-blockers (which match the
// `*.ingest.*.sentry.io` host) never see Sentry traffic. Prod is untouched.
// Mirrors apps/console-web/vite.config.ts.
function buildSentryProxy(dsn: string | undefined): Record<string, unknown> {
  if (!dsn) return {}
  try {
    const u = new URL(dsn)
    const projectId = u.pathname.replace(/^\//, '')
    if (!projectId) return {}
    return {
      '/_sentry_tunnel': {
        target: `${u.protocol}//${u.host}`,
        changeOrigin: true,
        secure: true,
        rewrite: () => `/api/${projectId}/envelope/`,
      },
    }
  } catch {
    return {}
  }
}

// Dev-server ports for each backend. (Prod origins live in runtimeConfig, injected per-tier at
// container start.) The dev proxy entries are DERIVED from API_ROUTES — the SAME single source of
// truth the prod fetch shim (src/shared/api/fetchAuthed.ts) uses to rewrite relative paths to
// backend origins. Deriving both sides means a new API prefix can never route in dev but 404 in
// prod (the Suite/Cost "couldn't load" outage). To add/route a prefix, edit src/shared/api/apiRoutes.ts.
// Default to the standard dev ports; override per service via VITE_DEV_PORT_* so the
// whole stack can run on alternate ports (e.g. self-hosting alongside another stack).
const DEV_PORTS: Record<BackendService, number> = {
  accounts: Number(process.env.VITE_DEV_PORT_ACCOUNTS) || 3101,
  agents: Number(process.env.VITE_DEV_PORT_AGENTS) || 3102,
  workspaces: Number(process.env.VITE_DEV_PORT_WORKSPACES) || 3103,
  runtime: Number(process.env.VITE_DEV_PORT_RUNTIME) || 3104,
}

type DevProxyEntry = { target: string; changeOrigin: true; ws?: boolean }

function buildApiProxy(): Record<string, DevProxyEntry> {
  const proxy: Record<string, DevProxyEntry> = {}
  for (const route of API_ROUTES) {
    proxy[route.prefix] = {
      target: `http://localhost:${DEV_PORTS[route.service]}`,
      changeOrigin: true,
      ...(route.ws ? { ws: true } : {}),
    }
  }
  return proxy
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    // React Compiler 1.0 — auto-memoizes components/hooks at build time, so
    // the codebase doesn't need to hand-roll useCallback/useMemo/React.memo
    // around every leaf component. `@vitejs/plugin-react@6` dropped the
    // internal Babel pipeline (Vite 8 uses oxc + Rolldown), so we re-add a
    // narrow Babel pass via `@rolldown/plugin-babel` scoped to OUR source
    // (`src/**` only — never node_modules). Per
    // `docs/specs/WORKSPACE-WEB-PERFORMANCE.md` D-PERF-1 / B1.
    babel({
      // PluginOptions reads `plugins`/`include`/`exclude` at the top level
      // (verified against @rolldown/plugin-babel@0.2.3 .d.mts). The earlier
      // `babelConfig: { plugins }` + `filter:` form was silently ignored:
      // Babel ran as an identity transform and React Compiler never saw a
      // single file — `grep _c\( dist/assets/` returned zero matches.
      plugins: ['babel-plugin-react-compiler'],
      include: /src\/.*\.(?:tsx|ts|jsx|js)$/,
    }),
    // Bundle treemap (Wave C / C3). Generated only when `pnpm build` is run
    // with `--mode analyze` (or `ANALYZE=1`). Open dist/bundle-stats.html
    // before/after every change to confirm chunk-size assumptions.
    (mode === 'analyze' || process.env.ANALYZE) && visualizer({
      filename: 'dist/bundle-stats.html',
      open: false,
      gzipSize: true,
      brotliSize: true,
      template: 'treemap',
    }),
    // PWA / service worker. `registerType: 'prompt'` means the SW waits for
    // an explicit click on the inline "New version" banner before activating
    // — no silent reloads (per P6 inline-over-notifications). Workbox
    // generates the precache manifest at build time. HTML is intentionally
    // network-first to avoid the classic "stale shell after deploy" footgun.
    VitePWA({
      registerType: 'prompt',
      strategies: 'generateSW',
      injectRegister: null, // App.tsx wires registration via useRegisterSW
      workbox: {
        globPatterns: ['**/*.{js,css,woff2,svg,png,ico}'],
        navigateFallback: null, // never cache index.html
        cleanupOutdatedCaches: true,
        // NOTIFICATION-ENGINE — layer the Web Push + notificationclick handlers
        // (public/push-sw.js) into the generated SW. Kept as a separate hand-written
        // file so the precache strategy stays Workbox-owned while push logic is ours.
        importScripts: ['/push-sw.js'],
      },
      // Manifest in /public is already authoritative; let it pass through
      // unchanged so iOS PWA meta tags from index.html stay paired with it.
      manifest: false,
      // Dev-server SW is off by default; tests + lint don't touch it. Web Push +
      // the permission prompt need the real generated SW, so QA them against a
      // `pnpm build && pnpm preview` build (see qa/flows/09b) — generateSW can't
      // run in the dev server (nothing to precache). Per-origin CORS for the
      // preview port is the only setup.
      devOptions: { enabled: false },
    }),
    // Sentry source-map upload — gated on SENTRY_AUTH_TOKEN so local dev +
    // CI without the secret skip the upload entirely (the build still
    // emits maps; they just don't ship to Sentry). filesToDeleteAfterUpload
    // strips .map files from the final dist so the shipped JS doesn't
    // expose source (S10 / D-SEN-8). Per OBSERVABILITY §6 P1.6 / D-OBS-17d.
    process.env.SENTRY_AUTH_TOKEN && sentryVitePlugin({
      org: process.env.SENTRY_ORG,
      project: 'workspace-web',
      authToken: process.env.SENTRY_AUTH_TOKEN,
      release: { name: process.env.VITE_GIT_SHA },
      sourcemaps: { filesToDeleteAfterUpload: ['**/*.map'] },
    }),
    // Strip .map files from dist on every prod build regardless of SENTRY_AUTH_TOKEN.
    // Skipped in `--mode analyze` so a local treemap build can keep its maps.
    mode !== 'analyze' && !process.env.ANALYZE && stripSourceMaps(),
  ].filter(Boolean),
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // Dev-only: alias lucide-react to its ESM entry so esbuild's pre-bundle
      // tree-shakes the icon barrel (otherwise dev-mode pulls EVERY icon).
      // Build mode tree-shakes correctly on its own. Wave C / C7.
      ...(mode === 'development' && {
        'lucide-react': 'lucide-react/dist/esm/lucide-react.js',
      }),
    },
    // Force a single React instance — the monorepo has both react@18 and
    // react@19, and Radix providers (TooltipProvider, etc.) otherwise
    // resolve a different copy than the app, causing "Cannot read
    // properties of null (reading 'useRef')" at provider render time.
    // (Mirrors apps/console-web/vite.config.ts.)
    dedupe: ['react', 'react-dom'],
  },
  server: {
    port: 3105,
    host: true,
    // Allow the `*.dev.nomik.ai` cloudflared dev tunnel; add your own dev hosts (e.g. a
    // Tailscale magic-DNS name) via VITE_DEV_ALLOWED_HOSTS=".host1,.host2" — no hardcoded
    // private infra. Leading dot = wildcard subdomain in Vite.
    allowedHosts: ['.dev.nomik.ai', ...(process.env.VITE_DEV_ALLOWED_HOSTS?.split(',').map((h) => h.trim()).filter(Boolean) ?? [])],
    proxy: {
      ...buildSentryProxy(loadEnv(mode, process.cwd(), '').VITE_SENTRY_DSN),
      // Every API prefix → backend port, derived from src/shared/api/apiRoutes.ts (the same
      // table the prod fetch shim uses). See DEV_PORTS / buildApiProxy above.
      ...buildApiProxy(),
    },
  },
  // `vite preview` serves the built bundle on its own port. Unlike `pnpm dev` it does NOT
  // proxy: the prod fetch shim (fetchAuthed.ts) rewrites /v1/* to ABSOLUTE backend origins
  // (localhost:3101/3103/…), so calls are cross-origin and the backends must CORS-allow this
  // origin. Web Push QA needs the real generated SW (the dev server disables it), so the only
  // way to exercise the prompt locally is this build — pinned to a fixed port so the dev CORS
  // allowlist (config/development.yaml) can name it. See qa/flows/09b.
  preview: { port: 4173, strictPort: true },
  build: {
    target: 'esnext',
    minify: 'esbuild',
    // 'hidden' — emit source maps (so sentryVitePlugin can still upload them)
    // but DON'T write the `//# sourceMappingURL=` comment into the bundle, so a
    // browser never auto-fetches the map and the deployed JS doesn't disclose
    // source even if a stray .map is served. When SENTRY_AUTH_TOKEN is set the
    // plugin's filesToDeleteAfterUpload additionally strips the .map files from
    // dist after upload; without the token the maps stay un-referenced (hidden)
    // and are cleaned by the unconditional pass below. Per OBSERVABILITY §6 P1.6.
    sourcemap: 'hidden',
    // Lift the chunk-size warning ceiling — the chunks over 500KB
    // (mermaid+wardley, cytoscape, codemirror, xterm, katex) are all
    // lazy-loaded via React dynamic imports, not in the initial bundle.
    // Splitting them further (manualChunks) makes things worse because
    // Mermaid auto-splits by diagram type and forcing a single chunk
    // balloons it to 2MB+.
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      output: {
        // Vite 8 uses Rolldown under the hood, which requires manualChunks
        // to be a function (the object form was a Rollup convenience).
        // Split stable, long-cache-friendly libs into named chunks so they
        // don't bust the hash on every app-code change. Leave mermaid,
        // codemirror, cytoscape, katex alone — Mermaid auto-splits by
        // diagram type and forcing it into a single chunk balloons it to
        // 2MB+. The auto-derived chunks are already lazy-loaded via React
        // dynamic imports (MermaidDiagram, WorkspaceIDE, TerminalRoute), so
        // route-time fetch cost is fine.
        // Wave C / C5.
        manualChunks: (id: string) => {
          if (id.includes('node_modules/react') || id.includes('node_modules/react-dom')) return 'vendor'
          if (id.includes('@xterm/')) return 'terminal'
          if (id.includes('@tanstack/react-query')) return 'query'
          if (id.includes('react-router')) return 'router'
          if (id.includes('@radix-ui/') || id.includes('node_modules/radix-ui/')) return 'radix'
          return undefined
        },
      },
    },
  },
  optimizeDeps: {
    // `@nomik/platform/events` is the browser-safe leaf (zod schemas + parsers, zero Node deps —
    // grep verified). Without explicit pre-bundling Vite serves the raw CJS dist via `/@fs/...`
    // and the browser's native ESM parser doesn't see `Object.defineProperty(exports, …)` as
    // named exports, so any new export added by a parallel session breaks with "does not provide
    // an export named X" even when dist contains it. Pre-bundling routes through esbuild's CJS
    // analyzer which correctly catalogs every re-export.
    // 'react/compiler-runtime' — the React Compiler's memo-cache runtime. Pinned into the
    // initial optimize pass so the (rolldown-)Vite dep optimizer never discovers it late →
    // re-optimizes → leaves a STALE runtime that breaks the memo cache and freezes EVERY
    // compiled component's re-render (symptom: a workspace switch changed the URL but not the
    // screen, until a hard reload). Root-caused 2026-06-04.
    include: ['@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-search', '@nomik/platform/events', 'react/compiler-runtime'],
  },
}))