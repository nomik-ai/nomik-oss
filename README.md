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

Requires **Docker** (daemon running), **Node 22** (`.nvmrc`), and **pnpm**.

```bash
pnpm install
POSTGRES_PASSWORD=change-me ./scripts/oss/run-oss-local.sh
```

That single command brings up the whole stack — infrastructure (Postgres · Redis · NATS · local
embeddings · web search), the agent sandbox image, the databases/keys/`.env`, all four backends,
the web app, and a demo workspace. The **first** run takes a few minutes (it builds the ~2 GB
sandbox image and pulls embedding models); later runs are fast.

When it finishes it prints the URL. Open it, log in with the demo account it created (or sign up),
then go to **Manage → AI providers** and add your own LLM key — Nomik needs a model to think, so
agents stay idle until a provider is set.

Stop everything with `./scripts/oss/run-oss-local.sh stop`. Prefer to run the steps yourself? The
manual walkthrough, ports, updating and troubleshooting are in **[SELF-HOSTING.md](./SELF-HOSTING.md)**.

## Architecture

Four backend services behind one web app, plus a per-agent runtime that executes in its own
container:

| Service | Port | Role |
|---|---|---|
| `accounts-api` | 3101 | Email/password auth + JWT |
| `agents-api` | 3102 | Agent metadata + lifecycle |
| `workspaces-api` | 3103 | Workspaces, teams, members, connectors, knowledge, web search |
| `runtime-api` | 3104 | Docker sandboxes, terminals, file API, agent messaging |
| `workspace-web` | 3105 | The single user-facing app |

Backed by the infrastructure in `docker-compose.oss.yml`:

| Container | Role |
|---|---|
| Postgres 17 (pgvector) | data + vector store for knowledge |
| Redis | cache / ephemeral state |
| NATS (JetStream) | multi-agent messaging (channels, DMs, board) |
| Ollama | local embeddings (`bge-m3`, `nomic-embed-text`) — no external API |
| SearXNG | self-hosted web search for agent `web` tools |
| preview-proxy | reach any port an agent opens (`<port>.<agent>.localhost`) |

Each agent runs in a one-per-session **sandbox container** (built from
`infra/docker/Dockerfile.sandbox`) with a PTY terminal, a scoped file API, and the in-container
agent runtime. Stack: TypeScript · Express · React 19 + Vite · Docker (via dockerode).

## Security

Found a vulnerability? Please report it privately — see [SECURITY.md](./SECURITY.md). Self-hosting
hardening notes are in [SELF-HOSTING-SECURITY.md](./SELF-HOSTING-SECURITY.md).

## Contributing

Contributions welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) (sign your commits with `-s`).

## License

[FSL-1.1-ALv2](./LICENSE) — the Functional Source License: source-available, free for any use
except competing with Nomik's commercial offering, and it **auto-converts to Apache 2.0** two years
after each release. See [LICENSE-RATIONALE.md](./LICENSE-RATIONALE.md) for the why.
