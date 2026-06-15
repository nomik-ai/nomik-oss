# @nomik/agent-engine

One shared agent engine, two consumers. The provider engines (Claude / OpenAI-compat / Gemini /
Codex), the production-hardened resilience suite (history repair, truncation escalation,
compaction, failure classification, retry/circuit-breaker, tool adaptation), and the generic
tool/hook/MCP machinery — extracted from `agent-runtime/agent-worker` and decoupled from any host
through the `EngineDeps` injection contract.

- **Design + migration spec:** `docs/specs/AGENT-ENGINE-PACKAGE.md` (the contract is §2/§5c).
- **Consumers:** `agent-runtime/agent-worker` (cloud sandbox fleet — supplies squad tools, NATS-side
  session store, workspace skills, Sentry tracing) and `nomik-local` (on-machine agent — supplies
  gate-wrapped tools via `runGated`, sqlite session store, no telemetry).
- **Consumption:** both consumers link via `file:` protocol (agent-runtime is its own nested pnpm
  workspace; nomik-local is an isolated package — `workspace:*` cannot reach either). The package
  builds with tsup to `dist/` (ESM + d.ts); build it before building a consumer.
- **Host-specific things deliberately NOT here:** tool implementations, persona/prompt assembly
  (`oraclePrep`), session-store backends, workspace skills fetching, in-memory MCP servers,
  Sentry (injected as an optional trace hook).

```bash
pnpm build        # tsup → dist/
pnpm type-check   # tsc --noEmit (strict:false until the WS-RUNTIME strict pass)
pnpm test         # tsx --test test/*-test.ts (the moved engine + resilience suites)
```
