import { defineConfig } from 'tsup';

// Single-barrel library build. The 4 LLM SDKs stay external (they're dependencies — consumers
// resolve their own copies; agent-worker's tsup bundles them into agent-worker.cjs as before).
// ESM-only: agent-worker consumes via its own tsup bundle (esbuild handles ESM→CJS), nomik-local
// is native ESM (NodeNext) and consumes dist directly.
export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'node20',
});
