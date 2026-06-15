// Runtime configuration for the workspace-web SPA.
//
// See docs/specs/FRONTEND-RUNTIME-CONFIG.md.
//
// URLs (API endpoints, web URLs, Sentry DSN) are injected at container start
// by nginx-entrypoint.sh into /config.js, which index.html loads BEFORE the
// main bundle. Same image works for staging AND prod — only the container
// env differs.
//
// Resolution per field:
//   1. window.__APP_CONFIG__.<field>       runtime (containerized deploys)
//   2. import.meta.env.VITE_<FIELD>         build-time (local `pnpm dev`)
//   3. localhost default                    last-resort dev fallback

declare global {
  interface Window {
    __APP_CONFIG__?: Partial<Record<
      | 'accountsApiUrl'
      | 'agentsApiUrl'
      | 'workspacesApiUrl'
      | 'runtimeApiUrl'
      | 'workspaceWebUrl'
      | 'sentryDsn'
      | 'sentryEnvironment',
      string
    >>;
  }
}

const rc: NonNullable<Window['__APP_CONFIG__']> =
  (typeof window !== 'undefined' && window.__APP_CONFIG__) || {};
const env = import.meta.env;

export const runtimeConfig = {
  accountsApiUrl:   rc.accountsApiUrl   ?? env.VITE_ACCOUNTS_API_URL   ?? 'http://localhost:3101',
  agentsApiUrl:     rc.agentsApiUrl     ?? env.VITE_AGENTS_API_URL     ?? 'http://localhost:3102',
  workspacesApiUrl: rc.workspacesApiUrl ?? env.VITE_WORKSPACES_API_URL ?? 'http://localhost:3103',
  runtimeApiUrl:    rc.runtimeApiUrl    ?? env.VITE_RUNTIME_API_URL    ?? 'http://localhost:3104',
  workspaceWebUrl:  rc.workspaceWebUrl  ?? env.VITE_WORKSPACE_WEB_URL  ?? 'http://localhost:3105',
  sentryDsn:        rc.sentryDsn        ?? env.VITE_SENTRY_DSN         ?? '',
  // Sentry environment tag — splits events between staging/production in the
  // SAME Sentry project. ONE DSN per app; events filter by environment in the
  // Sentry UI. Falls back to Vite's MODE for local dev (development).
  sentryEnvironment: rc.sentryEnvironment ?? env.MODE,
} as const;
