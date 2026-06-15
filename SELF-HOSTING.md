# Self-hosting Nomik (Community edition)

This is the full walkthrough. The Community edition runs the same code as Nomik Cloud with the
commercial layer off (`EDITION=oss` / `VITE_EDITION=oss`).

## Prerequisites

- **Docker** (with the daemon running — `runtime-api` spawns agent sandbox containers via the
  Docker socket)
- **Node 22** (see `.nvmrc`) and **pnpm**
- ~4 GB free RAM for the infra containers + agent sandboxes

## Quickstart — four commands

```bash
# 1. Install dependencies (plain install — it respects the lockfile).
pnpm install

# 2. Start the infrastructure (Postgres, Redis, NATS JetStream, local embeddings + web search).
#    Choose any password; you reuse it in step 3.
POSTGRES_PASSWORD=choose-a-password docker compose -f docker-compose.oss.yml up -d

# 3. Bootstrap EVERYTHING in one command — databases, the least-privilege DB role,
#    JWT/vault keys, every service's .env, and migrations (same password as step 2).
POSTGRES_PASSWORD=choose-a-password ./scripts/oss/bootstrap-oss.sh

# 4. Start the backend services + the web app, in OSS mode.
EDITION=oss ./scripts/dev/dev.sh restart api
VITE_EDITION=oss pnpm --filter ./apps/workspace-web dev
```

Then open **http://localhost:3105**, sign up, and create your first agent. Email verification
links print to the accounts-api log (`EMAIL_PROVIDER=dev-console`).

> **Note on NATS.** The Community edition uses a single shared NATS connection with subject-level
> isolation between workspaces (`t.<workspace>.*`). Per-tenant NATS *account* federation is a Cloud
> feature — see [SELF-HOSTING-SECURITY.md](./SELF-HOSTING-SECURITY.md).

## What the bootstrap does

`scripts/oss/bootstrap-oss.sh` is idempotent and, against the running infra:

1. Creates the `agentworkspace_auth` database + per-domain schemas.
2. Creates the least-privilege `agentworkspace_app` role (FORCE RLS — the tenant fence) and sets
   its login password to your `POSTGRES_PASSWORD`.
3. Generates a JWT keypair, a service-to-service keypair, and a vault key.
4. Writes each backend's `.env` (`EDITION=oss`, the Postgres/Redis/NATS settings, the keys).
5. Runs every service's migrations.

`STRIPE_*` and `SSO_*` are left unset — billing and SSO are Cloud-only and refuse under `EDITION=oss`.

**Custom ports?** Pass the same overrides to BOTH step 2 and step 3, e.g. `POSTGRES_PORT=25432`.
Everything binds to `127.0.0.1` only.

## 5. Agent sandboxes

`runtime-api` builds + runs each agent in a Docker container. Make sure the Docker socket is
reachable by the runtime-api process, and build the sandbox image once (see `infra/docker/`).

## Troubleshooting

- **Verification email** — with `EMAIL_PROVIDER=dev-console` the link prints to the accounts-api
  log; copy it from there.
- **Connectors needing hosted OAuth apps** — register your own OAuth credentials (BYO);
  API-key/paste connectors work out of the box.
- **Health** — every service exposes `/health`; `./scripts/dev/dev.sh status` summarizes.
