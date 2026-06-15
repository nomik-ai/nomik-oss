# `runtime-api` — the Docker-host service (the runtime stateful exception)

**Port `:3104`.** The one stateful service in the platform — every other backend
(accounts/agents/workspaces) is stateless behind Postgres+NATS, but `runtime-api`
spawns Docker containers via the host Docker socket and bind-mounts host paths.
That's why it's the "Docker-host exception" in `production.md`.

> **What this is NOT.** It is NOT a multi-runtime orchestrator. It is NOT
> Firecracker-capable. It is NOT a sandbox of Docker + Firecracker + Node.js
> runtimes. (A pre-WS-CONTAINER version of this README described all of those —
> that was speculative content from very early in the project that never matched
> reality. Rewritten 2026-05-28.)

## What it actually does

| Surface | Where | What |
|---|---|---|
| HTTP API | `:3104` | Sessions (CreateSession/RecreateAgent), file ops, agent messaging dispatch, channel store reads, hire flow, agent-dashboard streams |
| WebSocket | `:3104/ws/*` | PTY terminal, agent-channel live feed, agent-events stream, workspace-watch |
| Docker | host socket | Spawns per-agent containers from `agentworkspace/sandbox:latest` (the [sandbox image](../../infra/docker/Dockerfile.sandbox)); supervises lifecycle via `DockerContainerService`; graceful drain-on-stop per [AGENT-GRACEFUL-LIFECYCLE](../../docs/specs/AGENT-RUNTIME/AGENT-GRACEFUL-LIFECYCLE.md) |
| NATS | per-workspace operator-mode | Routes inbox messages to per-agent durable consumers, publishes activity events, channel store |
| Postgres | `agentworkspace_auth.runtime` schema | Sandbox session state + provider key vault + hire ledger |

## Source layout (the 4-layer architecture, project standard)

Per `standards/architecture/universal-service-architecture.md`:

```
services/runtime-api/src/
├── domain/              entities, repository interfaces, domain services (no external deps)
├── application/         use cases + application services (orchestration)
│   ├── useCases/        CreateSession, RecreateAgent, hire flow, etc.
│   ├── services/        cross-cutting application logic
│   └── hire/            hire orchestration
├── infrastructure/      adapters to external systems
│   ├── auth/            JWT verify, S2S, Vertex WIF
│   ├── database/        Postgres + migration runner
│   ├── docker/          DockerContainerService — spawns sandbox containers
│   ├── fs/              workspace file ops (with tenant isolation)
│   ├── http/            HTTP clients (workspaces-api, etc.)
│   ├── messaging/       NATS (durable consumers, ChannelStore, ChannelService, RosterRepository, etc.)
│   ├── pty/             DockerPtyService — terminal streaming
│   ├── repositories/    Postgres-backed repos
│   └── websocket/       WS services (terminal, agent-channel, agent-events, workspace-watch)
├── presentation/        HTTP entry layer
│   ├── controllers/     thin HTTP controllers
│   ├── routes/          Express route bindings
│   └── middleware/      auth, error mapping, etc.
├── config/              DependencyContainer, AgentWorkspaceResolver, SharedWorkspaceConfig
├── instrument.ts        Sentry preload (loaded via --require)
└── server.ts            HTTP server bootstrap
```

## How it connects to the rest of the platform

- **agents-api** (`:3102`) — canonical agent CRUD + roster source-of-truth (WS7).
  `runtime-api` reads the per-workspace agent list to know who to spawn.
- **workspaces-api** (`:3103`) — workspaces / teams / connectors / billing / vault.
  `runtime-api` calls workspaces-api at session-create to fetch the workspace's
  provider keys (`WorkspaceVaultReader`); per-WS-ISO they're never injected from
  host env.
- **accounts-api** (`:3101`) — auth source. `runtime-api` verifies JWTs via the
  shared `@nomik/platform` middleware.
- **NATS** (operator-mode account-per-tenant) — every per-workspace NATS account
  is created on-demand; `runtime-api` mints per-agent user creds via the
  operator key and injects them as container env (NATS_CREDS).

## The sandbox image (what runtime-api spawns)

`agentworkspace/sandbox:latest`, built from
[`infra/docker/Dockerfile.sandbox`](../../infra/docker/Dockerfile.sandbox)
post-D-DEB migration:

- Debian 12 (bookworm) + Node 22 LTS
- s6-overlay PID-1 supervising `agent-worker` + persistent-daemon longruns
- Elevated agent toolbelt — see [`infra/docker/sandbox/agent-tools.md`](../../infra/docker/sandbox/agent-tools.md)
- The agent-worker runs the engine loop **in-process** via raw
  `@anthropic-ai/sdk` / `openai` / `@google/genai` (the Claude Code + Codex CLI
  binaries were dropped by the cli-less rewrite in March 2026)

Per-agent identity is baked into the image at build time via OCI labels +
in-container env vars — see [AGENT-RUNTIME-IMAGE-VERSIONING.md](../../docs/specs/AGENT-RUNTIME/AGENT-RUNTIME-IMAGE-VERSIONING.md).

## Local dev

```bash
( cd services/runtime-api && pnpm install && pnpm dev )
# server :3104 — auto-restarts on src/ changes via tsx --watch
```

Required env (see `.env.example`):
- `JWT_PUBLIC_KEY`, `S2S_PUBLIC_KEY` (verify-side of platform JWTs/S2S)
- `DB_HOST`, `DB_PORT=15432`, `DB_NAME=agentworkspace_auth`, `DB_SEARCH_PATH=runtime`
- `REDIS_URL`, `WORKSPACES_API_URL`, `AGENTS_API_URL`, `ACCOUNTS_API_URL`
- `HOST_DOCKER_GID` (so the in-process Docker client can talk to the host socket)

## Tests

```bash
pnpm --filter @nomik/runtime-api run test
pnpm --filter @nomik/runtime-api run type-check
```

E2E tests live under `services/runtime-api/test/*-e2e-test.ts` and require the
real sandbox image present locally (see `agent-roundtrip-e2e-test.ts` header).

## Canonical references

- [`CLAUDE.md`](../../CLAUDE.md) — project-wide architecture + workflow rules
- [`TECHNICAL-SPECIFICATION.md`](../../TECHNICAL-SPECIFICATION.md) — target stack + workstreams
- [`INTEGRATION.md`](../../INTEGRATION.md) — how control-plane connects to runtime-api
- [`docs/specs/AGENT-RUNTIME/`](../../docs/specs/AGENT-RUNTIME/) — runtime-api + agent-worker specs
  (graceful lifecycle, NATS protocol, image versioning, interaction protocol, …)
- [`docs/services/runtime-api.md`](../../docs/services/runtime-api.md) — deeper service doc
  (covered the cli-less rewrite history + the Docker-host exception in detail)

## What this README replaced

The prior version was a 400-line fictional spec describing:
- **Firecracker VM support** + a `src/orchestrators/firecracker/` folder
- **Node.js sandbox runtime** + a `src/orchestrators/nodejs/` folder
- **Multi-runtime orchestration** + a "Bridge Agent" + `src/bridge/{agent,protocol,security}.ts`
- A fictional folder layout (`src/{sessions,monitoring,api,utils}/` with files
  like `manager.ts`, `metrics.ts`, etc.)
- Generic `setup.sh` + `docker-build.sh` scripts in `scripts/`

**None of that ever existed.** The README was speculative content from very
early in the project and never matched the actual 4-layer architecture
implemented under `src/`. Replaced 2026-05-28 to match reality.
