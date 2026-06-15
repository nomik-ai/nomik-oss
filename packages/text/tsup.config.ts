import { defineConfig } from 'tsup';

// Single-barrel library build, mirrors @nomik/agent-engine. Zero runtime deps, so nothing is
// external. ESM-only: bundled consumers (agent-worker tsup) re-bundle it; native-ESM consumers
// (services via tsx, nomik-local) and Vite (frontend) consume dist directly.
export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'node20',
});
