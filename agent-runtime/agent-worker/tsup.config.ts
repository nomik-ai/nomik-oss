import { defineConfig } from 'tsup';

// Two bundles:
//
// 1. agent-worker.cjs + render-persona.cjs — `noExternal: [/.*/]`. Single-file bundles for boot speed
//    and image-COPY simplicity (no node_modules at /app/agent-worker).
//
// 2. instrument.cjs — Sentry + OpenTelemetry stay EXTERNAL. Preloaded via `node --require` BEFORE the
//    worker bundle. `require-in-the-middle` can only patch modules going through Node's `require()`;
//    inlining Sentry/OTel into the worker bundle bypasses that and silently breaks auto-instrumentation
//    (opentelemetry-js#2708, sentry-javascript#12009). The instrument bundle ships its own node_modules
//    subtree at /app/agent-worker/node_modules in the sandbox image (see Dockerfile).
export default defineConfig([
  {
    entry: {
      'agent-worker': 'src/agent-worker.ts',
      'render-persona': 'src/render-persona.ts',
    },
    format: ['cjs'],
    target: 'node20',
    platform: 'node',
    outDir: 'dist',
    bundle: true,
    // External resolution at runtime via /app/agent-worker/node_modules/. Two reasons:
    //   1. @sentry/node — instrument.cjs initialized the hub against the resolved package; the
    //      worker bundle's captureException calls MUST hit that same hub instance.
    //   2. AI SDKs (@anthropic-ai/sdk · openai · @google/genai) — Sentry v10.28+ auto-instruments
    //      them via require-in-the-middle, which can ONLY patch modules going through Node's
    //      require() at load time. Bundling them = silent no-op (zero gen_ai.* spans, empty
    //      AI Agents dashboard). See SENTRY-INTEGRATION.md D-SEN-12.
    //
    // tsup's `noExternal: [/.*/]` would force-INLINE every dep — explicit `external` loses to it.
    // We need a NEGATIVE-LOOKAHEAD regex that matches everything EXCEPT the 4 packages.
    // CI gate `test/sentry-ai-sdk-external-test.ts` asserts the result is correct after every build.
    external: ['@sentry/node', '@anthropic-ai/sdk', 'openai', '@google/genai'],
    noExternal: [/^(?!@sentry\/node$|@anthropic-ai\/sdk$|openai$|@google\/genai$).+/],
    splitting: false,
    sourcemap: true,
    clean: true,
    shims: false,
    treeshake: true,
    outExtension: () => ({ js: '.cjs' }),
  },
  {
    entry: { instrument: 'src/instrument.ts' },
    format: ['cjs'],
    target: 'node20',
    platform: 'node',
    outDir: 'dist',
    bundle: true,
    external: ['@sentry/node', '@sentry/core', /^@opentelemetry\//, 'require-in-the-middle', 'import-in-the-middle'],
    splitting: false,
    sourcemap: true,
    clean: false,
    shims: false,
    treeshake: true,
    outExtension: () => ({ js: '.cjs' }),
  },
]);
