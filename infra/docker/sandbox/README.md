# Agent sandbox — build context

This directory holds the **build context** for `infra/docker/Dockerfile.sandbox`:
the s6-overlay service tree, init scripts, and the baked-in toolbelt manifest.
The Dockerfile itself lives at the parent (`infra/docker/Dockerfile.sandbox`).

For the **canonical Docker home overview** see [`infra/docker/README.md`](../README.md).
For the **full migration history + locked decisions** see
[`docs/specs/AGENT-RUNTIME/AGENT-IMAGE-DEBIAN-BOOKWORM-MIGRATION.md`](../../../docs/specs/AGENT-RUNTIME/AGENT-IMAGE-DEBIAN-BOOKWORM-MIGRATION.md).

## What this image actually is

The **per-agent container the runtime-api spawns** — one container per agent in
a workspace, long-lived. Inside it: a single `agent-worker` Node process supervised
by s6-overlay. Everything else (LLM providers, NATS, Postgres, Redis) is reached
out OVER the network via the workspace's shared connectors — the sandbox bakes
**clients**, never servers.

Per the operator-locked principle (D-DEB-19): the image is the agent's
**workshop**, not a multi-purpose dev environment. The toolbelt is curated so
agents rarely need `apt install` mid-turn, but it does NOT include cloud CLIs,
IaC tools, multiple language runtimes, or AI-helper wrappers (no `aider`, no
`sgpt`, no `gpt-engineer` — the engines run in-process inside `agent-worker`
via raw `@anthropic-ai/sdk` / `openai` / `@google/genai`, not via CLI tooling).

## Current image profile

| | Value |
|---|---|
| Base | `node:22-bookworm-slim` (Debian 12 · Node 22 Active LTS · glibc 2.36) |
| Size | ~2.14 GB (D-DEB-7 gate: ≤ 2.30 GB) |
| Arch | linux/arm64 (single-arch per D-DEB-18) |
| Version | `0.2.0` (semver-bumped for the D-DEB migration) |
| PID 1 | `/init` (s6-overlay 3.2.3.0) — supervises `agent-worker` (the `agent-daemon` longrun was retired in SANDBOX-MEMORY-DIET Phase 1; its registry heartbeat + JWT renewal moved into the worker) |
| User | `agent` (UID/GID 1000, passwordless sudo) |
| Locale | `C.UTF-8` (glibc 2.34+ native; no `locales` package) |

## What's baked (the agent's toolbelt)

The agent reads `/etc/agent-tools.md` (inside the container) for the full
manifest. The categories at a glance:

- **Languages**: Node 22 + npm + pnpm; Python 3.11 + uv (Astral)
- **Pnpm globals**: typescript, prettier
- **Python CLI tools (via `uv tool`)**: ipython, black, flake8, pytest, yt-dlp
- **Python libs baked (via `uv pip --system`)**: requests, httpx, beautifulsoup4,
  lxml, Pillow, python-dateutil, pyyaml, tabulate, rich, pymupdf, pdfplumber
- **HTTP / API**: curl, wget, gh, httpie, websocat, openssl, openssh-client
- **DNS / network**: dig, nslookup, ping, mtr, whois, socat, nc
- **Text / data**: jq, yq, xmlstarlet, jc, mlr (miller), pandoc
- **Search**: ripgrep, fd, bat, fzf
- **Compression**: tar, gzip, xz, zip, unzip, p7zip-full
- **Git**: git + git-delta (configured as default pager) + gh
- **DB clients** (no servers!): sqlite3, psql, mysql, redis-cli
- **Image / media**: imagemagick, exiftool, ffmpeg, poppler-utils,
  tesseract-ocr + tesseract-ocr-eng
- **Shell / scripting**: bash, shellcheck, shfmt, bc, less, man-db
- **Build**: build-essential (gcc/g++/make), pkg-config

For everything else, agents install on demand:
`sudo apt-get install -y --no-install-recommends <pkg>` or `uv pip install <pkg>`.

## Persona contract

The agent's system prompt (`agent-runtime/agent-worker/src/persona.ts`) advertises
this toolbelt and points the agent at `/etc/agent-tools.md` for the authoritative
list. The persona is the contract; the apt block in `Dockerfile.sandbox` is the
implementation — both directions are checked by the D-DEB audit pattern.

## Build + deploy

The wrapper script is the canonical entry point:

```bash
./scripts/agents/rebuild-recreate.sh                  # build + canary + fleet recreate
./scripts/agents/rebuild-recreate.sh --no-recreate    # build only
./scripts/agents/rebuild-recreate.sh Atlas Dana       # build + recreate specific agents
SKIP_CANARY=1 ./scripts/agents/rebuild-recreate.sh    # bypass the canary gate
```

The script:
1. Builds via `docker build -f infra/docker/Dockerfile.sandbox` with version stamps
   (semver from `agent-runtime/package.json`, gitSha + builtAt + SOURCE_DATE_EPOCH
   from `git log -1 --format=%ct HEAD`).
2. Runs the D-DEB-23 pre-prod canary — 5 image-structure gates against a
   throwaway container (PID-1 is s6-svscan, agent user, uv/delta/websocat/ffmpeg/dig
   present, `/etc/agent-tools.md` non-empty, `agent-worker.cjs` non-empty).
3. Aborts the fleet recreate if any canary gate fails — fleet stays on the
   previous image.
4. Recreates the workspace's fleet onto the new image via `agentctl.mjs recreate`.

## Contents of this directory

```
infra/docker/sandbox/
├── README.md              ← this file
├── agent-tools.md         ← baked into image at /etc/agent-tools.md (D-DEB-21)
├── s6-rc.d/               ← s6-overlay service tree (init oneshot + 1 longrun)
│   ├── init/              ← oneshot: persona render + bootstrap kick
│   ├── agent-worker/      ← longrun: the agent-worker Node process
│   └── user/              ← s6 user bundle pointing at the two above
└── s6-scripts/            ← shell helpers init invokes (require_env, persona render, etc.)
```

## Per-image identity (AGENT-RUNTIME-IMAGE-VERSIONING.md)

Each built image carries identity in TWO vehicles so they can't drift:

| Vehicle | Where | Read by |
|---|---|---|
| OCI labels | `docker inspect` | runtime-api on `CreateSession` (knows the image's identity before the container even boots) |
| In-container env | `$AGENT_RUNTIME_SEMVER` / `$AGENT_RUNTIME_GIT_SHA` / `$AGENT_RUNTIME_BUILT_AT` | the worker on boot — emits `runtime_identity` event |

Both come from the same three build-args set by `rebuild-recreate.sh` — divergence
is impossible at build time.

## Migration history

- **v0.1.0** (March–May 2026, WS-CONTAINER PR4 / R7) — Ubuntu 22.04 + Node 20 +
  cli-less engines (raw `@anthropic-ai/sdk` + `openai` + `@google/genai` SDKs;
  dropped the `@anthropic-ai/claude-code` + `@openai/codex` CLI binaries).
- **v0.2.0** (May 2026, D-DEB migration) — Debian 12 + Node 22 + elevated
  toolbelt (uv / ffmpeg / tesseract / imagemagick / miller / shellcheck / shfmt /
  pdf tools / 9 Python libs / git-delta / websocat / etc.) + canonical
  `infra/docker/` layout + canary-gated rebuild.

See the migration spec for the 26 locked D-DEB decisions, the verification
gates V1–V24 + V-VW-1..10 + G-CI-1..5, and the rollback handle (`:pre-debian`
local tag).

## Common ops

```bash
# Inspect identity of a running sandbox container
docker inspect <container> --format '{{json .Config.Labels}}' \
  | jq '. | with_entries(select(.key | startswith("org.opencontainers")))'

# Or from inside:
docker exec <container> sh -c 'echo "$AGENT_RUNTIME_SEMVER@$AGENT_RUNTIME_GIT_SHA built $AGENT_RUNTIME_BUILT_AT"'

# Roll back to the pre-debian image (local rollback handle from D-DEB-6)
AGENT_RUNTIME_IMAGE=agentworkspace/sandbox:pre-debian \
  ./scripts/agents/rebuild-recreate.sh --no-recreate
# Then recreate the fleet against the previous tag.
```

## What this README replaced

The previous version of this file (committed before WS-CONTAINER + cli-less +
D-DEB) described a generic multi-purpose AI development image with profiles,
AWS/GCP/Azure CLIs, Aider, sgpt, gpt-engineer, Continue, Mentat, Go/Rust/Java/
.NET/Ruby/PHP runtimes, zsh + oh-my-zsh + tmux + Neovim, and "minimal/standard/
ultimate" build profiles. **None of that has been in the image since the
WS-CONTAINER rewrite (March 2026); the README content survived a file move it
shouldn't have.** The sandbox is now an opinionated **agent workshop**, not a
generic CLI playground.
