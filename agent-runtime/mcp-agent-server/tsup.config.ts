import { defineConfig } from 'tsup';

// Squad MCP server only — the standalone persistent-daemon entrypoint was retired in
// SANDBOX-MEMORY-DIET Phase 1 (2026-05-30). The registry heartbeat + JWT renewal moved
// into agent-worker.ts (rides its existing NATS connection on the libuv I/O thread).
export default defineConfig({
  entry: {
    index: 'src/index.ts',
  },
  format: ['cjs'],
  target: 'node20',
  platform: 'node',
  outDir: 'dist',
  bundle: true,
  noExternal: [/.*/],
  splitting: false,
  sourcemap: true,
  clean: true,
  shims: false,
  treeshake: true,
  outExtension: () => ({ js: '.cjs' }),
});
