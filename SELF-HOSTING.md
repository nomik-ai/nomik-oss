# Self-hosting Nomik (Community edition)

The full walkthrough. The Community edition runs the same code as Nomik Cloud with the commercial
layer off (`EDITION=oss` / `VITE_EDITION=oss`) — self-host the entire agent runtime on your own box.

## Prerequisites

- **Docker**, daemon running — `runtime-api` spawns one sandbox container per agent over the Docker socket.
- **Node 22** (see `.nvmrc`) and **pnpm**.
- **~8 GB free disk** (the agent sandbox image is ~2 GB; Postgres/Redis/NATS/Ollama/SearXNG add a few more) and **~4 GB free RAM**.

## Quickstart — one command

```bash
pnpm install
POSTGRES_PASSWORD=choose-a-password ./scripts/oss/run-oss-local.sh
```

This brings the whole stack up and prints the URL when it's ready. The **first** run takes a few
minutes — it builds the ~2 GB agent sandbox image and pulls the embedding models; later runs are
fast. Then [add an AI provider](#first-run--add-an-ai-provider).

Stop everything: `./scripts/oss/run-oss-local.sh stop`.

### What that one command does

1. **Infra** — `docker compose -f docker-compose.oss.yml up -d` (Postgres, Redis, NATS JetStream, Ollama, SearXNG, preview-proxy), with a NATS readiness gate.
2. **Sandbox image** — builds `nomik/sandbox:latest` from `infra/docker/Dockerfile.sandbox` if it isn't present (skip with `OSS_BUILD_SANDBOX=0`).
3. **Bootstrap** — runs `scripts/oss/bootstrap-oss.sh` (databases, the least-privilege DB role, JWT/vault keys, every service's `.env`, migrations).
4. **Services** — starts the four backends + the web app in `EDITION=oss` mode.
5. **Seed** — a demo account + workspace (skip with `OSS_SEED=0`).

## Manual install

Prefer to run each step yourself:

```bash
# 1. Dependencies (plain install respects the lockfile).
pnpm install

# 2. Infrastructure — Postgres, Redis, NATS, Ollama (embeddings), SearXNG (web search),
#    preview-proxy. Pick a password; reuse it in step 3.
POSTGRES_PASSWORD=choose-a-password docker compose -f docker-compose.oss.yml up -d

# 3. Build the agent sandbox image (one-time, ~2 GB). runtime-api spawns this per agent;
#    without it agents can't execute.
docker build -f infra/docker/Dockerfile.sandbox -t nomik/sandbox:latest .

# 4. Bootstrap — databases, least-privilege DB role, JWT/vault keys, every service's .env,
#    migrations. Same password as step 2.
POSTGRES_PASSWORD=choose-a-password ./scripts/oss/bootstrap-oss.sh

# 5. Start the backends + the web app, in OSS mode.
EDITION=oss ./scripts/dev/dev.sh restart api
VITE_EDITION=oss pnpm --filter ./apps/workspace-web dev
```

Then open **http://localhost:3105** and sign up. Email-verification links print to the accounts-api
log (`EMAIL_PROVIDER=dev-console` — there's no mail server in self-host by default).

> **NATS.** The Community edition uses one shared NATS connection with subject-level isolation
> between workspaces (`t.<workspace>.*`). Per-tenant NATS *account* federation is a Cloud feature —
> see [SELF-HOSTING-SECURITY.md](./SELF-HOSTING-SECURITY.md).

### What the bootstrap does

`scripts/oss/bootstrap-oss.sh` is idempotent and, against the running infra:

1. Creates the `agentworkspace_auth` database + per-domain schemas.
2. Creates the least-privilege `agentworkspace_app` role (FORCE RLS — the tenant fence) and sets its login password to your `POSTGRES_PASSWORD`.
3. Generates a JWT keypair, a service-to-service keypair, and a vault key.
4. Writes each backend's `.env` (`EDITION=oss`, the Postgres/Redis/NATS/Ollama/SearXNG settings, the keys, the sandbox image).
5. Runs every service's migrations.

`STRIPE_*` and `SSO_*` are left unset — billing and SSO are Cloud-only and refuse under `EDITION=oss`.

## First run — add an AI provider

Nomik needs a model to think; agents stay idle until you give it one. After signing in:

**Manage → AI providers → add a key** (Anthropic, OpenAI, or another supported provider). No model
ceiling, you pay your provider directly. The moment a provider is active, the built-in **Nomik**
assistant and any agents you create come online.

Connectors that paste an API key work out of the box. Connectors that need a hosted OAuth app
(e.g. Google, Slack OAuth flows) require you to register your own OAuth credentials.

## Ports & running alongside another stack

By default everything binds the **standard ports** (backends `3101-3104`, web `3105`, Postgres
`15432`, Redis `6379`, NATS `4222`, Ollama `11434`, SearXNG `18080`), all on `127.0.0.1` only.

If those ports are already taken — e.g. you also run a Nomik Cloud dev stack on the same machine —
`run-oss-local.sh` **auto-isolates** with a `+1000` offset (backends `41xx`, web `4105`, Postgres
`25432`, Redis `16379`, NATS `14222`, …) so the two coexist. Force it either way with
`OSS_PORT_OFFSET=<n>` (`0` = always standard). The infra compose is project-isolated (`nomik-oss`),
so it never touches another Compose project's containers.

## Updating

```bash
git pull
pnpm install
docker build -f infra/docker/Dockerfile.sandbox -t nomik/sandbox:latest .   # only if agent-runtime changed
POSTGRES_PASSWORD=… ./scripts/oss/run-oss-local.sh                            # re-runs migrations + restarts
```

`bootstrap-oss.sh` reuses existing keys, so re-running is safe.

## Troubleshooting

- **Agents do nothing / sandbox errors** — the sandbox image is missing. Build it:
  `docker build -f infra/docker/Dockerfile.sandbox -t nomik/sandbox:latest .`
- **Chat / channels / board return 500** — NATS is down. `docker ps` should show the NATS container
  healthy; if not, `docker compose -f docker-compose.oss.yml up -d nats` and restart the backends
  (their NATS clients exhaust reconnects). `/health` does **not** cover NATS, so a service can look
  "healthy" while messaging is dead.
- **Knowledge / embeddings degraded** — Ollama isn't ready or hasn't finished pulling models.
  `docker logs <ollama-container>` shows the `bge-m3` / `nomic-embed-text` pull; it runs in the
  background on first boot.
- **Web search returns nothing** — the SearXNG container isn't up, or `SEARXNG_URL` points at the
  wrong port. It defaults to `search.searxngUrl` in `config/default.yaml` (`http://127.0.0.1:18080`).
- **Verification email** — with `EMAIL_PROVIDER=dev-console` the link prints to the accounts-api log.
- **Port already in use** — see [Ports](#ports--running-alongside-another-stack); set `OSS_PORT_OFFSET`.
- **Health** — every service exposes `/health`; `./scripts/dev/dev.sh status` summarizes them.
