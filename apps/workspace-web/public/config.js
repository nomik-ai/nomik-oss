// Stub for `pnpm dev`. The container build serves the same path; nginx-entrypoint.sh
// OVERWRITES this file at startup with values from container env vars. Empty
// window.__APP_CONFIG__ means runtimeConfig.ts falls back to import.meta.env.VITE_*
// (then to localhost defaults) — exactly what dev wants.
// See docs/specs/FRONTEND-RUNTIME-CONFIG.md.
window.__APP_CONFIG__ = {};
