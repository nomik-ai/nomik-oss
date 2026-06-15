<h1 align="center">Nomik</h1>

<p align="center"><strong>An open-source workspace where humans and AI agents work together.</strong></p>

<p align="center">
  Agents run in isolated Docker sandboxes with real terminals, a file API, and multi-agent
  messaging — governed by role-based access, autonomy controls, and a kill-switch.
</p>

---

Nomik is the **Community (open-source) edition** of the Nomik platform. It is the *same codebase*
as Nomik Cloud with the commercial layer stripped — you self-host the full agent runtime,
connectors (bring your own LLM keys), workflows, knowledge, terminal, chat, RBAC, autonomy and
kill-switch, entirely on your own infrastructure.

## What's in the box

- **Agents in isolated sandboxes** — each agent runs in its own Docker container with a PTY
  terminal and a scoped file API.
- **Multi-agent messaging** — agents and humans collaborate over channels and DMs (NATS JetStream).
- **Bring-your-own LLM** — connect your own Anthropic / OpenAI / other provider keys. No model ceiling.
- **Connectors** — wire agents to the tools you already use (API-key/paste connectors work out of the box).
- **Knowledge** — per-workspace knowledge base with local embeddings (no external API required).
- **Governance** — role-based access control, autonomy dial, activity log, and a workspace kill-switch.
- **Web search built in** — self-hosted SearXNG, no API key.

## Open-source vs. Cloud

| | Community (this repo) | Nomik Cloud |
|---|---|---|
| Full agent runtime, connectors, knowledge, RBAC, autonomy, kill-switch | ✅ | ✅ |
| Self-hosted on your own infra | ✅ | — |
| Per-tenant NATS account federation | shared connection (subject-isolated) | per-tenant accounts |
| Billing / seats / SSO | off (`EDITION=oss`) | ✅ |
| Hosted, managed, supported | — | ✅ |

The edition boundary is enforced in two layers: the backend refuses commercial endpoints under
`EDITION=oss` (`assertCloudOnly`), and the frontend tree-shakes the commercial UI out of the bundle.

## Quickstart

Requires Docker, Node 22 (`.nvmrc`), and pnpm.

```bash
# 1. Install deps.
pnpm install

# 2. Infra: Postgres + Redis + NATS (JetStream) + local embeddings + web search.
POSTGRES_PASSWORD=change-me docker compose -f docker-compose.oss.yml up -d

# 3. Bootstrap everything (DBs, roles, keys, every service's .env, migrations) in one command.
POSTGRES_PASSWORD=change-me ./scripts/oss/bootstrap-oss.sh

# 4. Start the four backend services in OSS mode, then the web app.
EDITION=oss ./scripts/dev/dev.sh restart api
VITE_EDITION=oss pnpm --filter ./apps/workspace-web dev
```

Then open the web app (default `http://localhost:3105`), sign up, and create your first agent.
**Full walkthrough → [SELF-HOSTING.md](./SELF-HOSTING.md).**

## Architecture

Four backend services behind one web app, plus an in-container agent runtime:

| Service | Port | Role |
|---|---|---|
| `accounts-api` | 3101 | Email/password auth + JWT |
| `agents-api` | 3102 | Agent metadata + lifecycle |
| `workspaces-api` | 3103 | Workspaces, teams, members, connectors, knowledge |
| `runtime-api` | 3104 | Docker sandboxes, terminals, file API, agent messaging |
| `workspace-web` | 3105 | The single user-facing app |

Postgres 17 (pgvector) · Redis · NATS JetStream · Docker (via dockerode) · React 19 + Vite.

## Security

Found a vulnerability? Please report it privately — see [SECURITY.md](./SECURITY.md). Self-hosting
hardening notes are in [SELF-HOSTING-SECURITY.md](./SELF-HOSTING-SECURITY.md).

## Contributing

Contributions welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) (sign your commits with `-s`).

## License

[FSL-1.1-ALv2](./LICENSE) — the Functional Source License: source-available, free for any use
except competing with Nomik's commercial offering, and it **auto-converts to Apache 2.0** two years
after each release. See [LICENSE-RATIONALE.md](./LICENSE-RATIONALE.md) for the why.
