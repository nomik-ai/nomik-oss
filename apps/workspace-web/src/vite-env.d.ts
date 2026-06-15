/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ImportMetaEnv {
  // /api/sandbox/* (runtime-api) prefix — empty in local dev (Vite proxy).
  readonly VITE_API_BASE_URL?: string
  // Cross-origin escape hatches for the /v1/* surfaces.
  readonly VITE_ACCOUNTS_API_URL?: string
  readonly VITE_AGENTS_API_URL?: string
  readonly VITE_WORKSPACES_API_URL?: string
  readonly VITE_RUNTIME_API_URL?: string
  // Fallback model when a new session is created without an explicit pick.
  readonly VITE_SQUAD_DEFAULT_MODEL?: string
  // 'true' switches the xterm WebSocket to binary frames.
  readonly VITE_TERMINAL_BINARY_MODE?: string
  // CreateSessionDialog seeds this agent id when none is picked.
  readonly VITE_DEFAULT_AGENT_ID?: string
  // Open-core edition: 'oss' strips the ee/ (cloud-only) layer at build; unset
  // or 'cloud' keeps it. See src/lib/edition.ts.
  readonly VITE_EDITION?: 'oss' | 'cloud'
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
