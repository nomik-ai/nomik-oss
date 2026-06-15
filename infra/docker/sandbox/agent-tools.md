# Your Toolbelt — Debian 12 (bookworm), Node 22, Python 3.11

Most everything you'd reach for is already here. Install the long tail with
`sudo apt-get install -y --no-install-recommends <pkg>` (apt) or
`uv pip install <pkg>` (Python).

## Languages & runtimes
- **node 22** + npm + pnpm + corepack — Node 22 has native TS via `--experimental-strip-types` and file-watch via `node --watch`
- **python 3.11** + **uv** (Astral, the installer — use `uv pip` and `uv tool`; system `pip` is PEP-668-locked, `uv` works around it cleanly)
- **typescript** + **prettier** (global, via pnpm) — `tsc` and `prettier` on PATH

## HTTP / API debugging
- `curl` / `wget` — basics
- `httpie` (`http`) — nicer HTTP CLI
- `websocat` — WebSocket CLI (the curl of WS); `websocat ws://host/path`
- `openssl` — TLS debugging, e.g. `openssl s_client -connect host:443`
- `gh` — GitHub CLI (PRs, issues, gists, actions)

## DNS / network
- `dig` / `nslookup` / `host` (dnsutils)
- `ping` (iputils-ping)
- `mtr` (mtr-tiny) — traceroute on steroids
- `whois`
- `socat` — flexible networking proxy/forwarder
- `nc` (netcat-openbsd)
- `ssh` / `scp` / `sftp` (openssh-client)

## Search / read / write
- `rg` (ripgrep) — search beats grep
- `fd` (fd-find) — find beats find
- `bat` — cat with syntax + paging
- `fzf` — fuzzy finder (pipe-into)
- `vim` / `nano` — editors
- `less` — pager

## Text / data
- `jq` — JSON query
- `yq` — YAML query (Go-based, Mike Farah's)
- `xmlstarlet` — XML CLI
- `jc` — convert CLI output to JSON (`ps aux | jc --ps | jq …`)
- `mlr` (miller, own apt package) — like awk for structured data (CSV/TSV/JSON)
- `pandoc` — universal document converter

## Files / compression
- `tar` / `gzip` / `xz` / `zip` / `unzip` / `7z` (p7zip-full)
- `file` — file-type detection
- `rsync` — sync / mirror
- `tree` — directory tree

## Git
- `git` + **delta** (gorgeous diffs configured as the default pager — `git log` / `git diff` / `git show` automatically use it)
- `gh` — GitHub CLI

## Database CLIENTS (talk to anything)
> ⚠️ **No DB server runs in this sandbox.** Only the `agent-worker` process runs here. For actual storage, talk to the workspace's **shared connectors** (Postgres / Redis / etc. — surfaced as tools by your runtime, not as local sockets). The clients below are for connecting OUT to those.

- `sqlite3` — file-based, no server needed; fine for throwaway scratch DBs on the local fs
- `psql` (postgresql-client) — connect to the workspace's Postgres connector or any external Postgres
- `mysql` (default-mysql-client) — same for MySQL
- `redis-cli` (redis-tools) — same for Redis

## Images / media / docs
- `convert` / `mogrify` / `montage` (imagemagick) — image manipulation
- `exiftool` (libimage-exiftool-perl) — metadata read/write
- `ffmpeg` — audio/video, the universal tool; pairs with `yt-dlp` for media-download workflows
- `pdftotext` / `pdfinfo` / `pdfimages` (poppler-utils)
- `tesseract` — OCR; engine + English data baked
- Python: `import fitz` (pymupdf), `import pdfplumber`, `import PIL` (Pillow), `import openpyxl` (uv pip install)

## Python libraries baked (importable from system python3)
- HTTP: `requests`, `httpx`
- HTML/XML: `beautifulsoup4` (`bs4`), `lxml`
- Image: `Pillow` (`PIL`)
- Dates: `python-dateutil`
- Config: `pyyaml`
- Tables / pretty: `tabulate`, `rich`
- PDF: `pymupdf` (`fitz`), `pdfplumber`

## Python CLI tools (via `uv tool`, on PATH)
- `ipython` — REPL
- `black` — formatter
- `flake8` — linter
- `pytest` — test runner
- `yt-dlp` — media downloader (pair with ffmpeg)

## Shell / scripting
- `bash` (no `dash` quirks; the agent worker's Bash tool runs `/bin/bash`)
- `shellcheck` — bash linter (run on every script you write)
- `shfmt` — bash formatter
- `bc` — arbitrary-precision calculator
- `time` — timing
- `man` (man-db + manpages) — `man <cmd>` works

## System inspection
- `ps` / `top` / `kill` / `pgrep` / `pkill` (procps + psmisc)
- `lsof` — open files / sockets
- `strace` — syscall trace
- `df` / `du` / `free` / `uptime`

## Build / compile
- `build-essential` (gcc, g++, make, libc-dev)
- `pkg-config`
- `python3-dev` (needed for some pip builds; install on demand)

## Long tail — install on demand
- Heavy data: `uv pip install pandas numpy scipy polars duckdb`
- ML: `uv pip install scikit-learn torch transformers`
- Cloud: `apt install awscli` / `curl … gcloud` / `apt install azure-cli`
- IaC: `apt install terraform` (or HashiCorp repo) / `kubectl`
- Browser: `apt install chromium` + `uv pip install playwright`
- Other languages: Go (`apt install golang-go`), Rust (`curl … rustup`), Java (`apt install default-jdk`), Bun (`curl … bun`)

## What's NOT here (and why)
- `tmux` / `screen` — agents don't multiplex shells; the worker IS the supervisor
- `jupyter` — no notebook UI to render
- `docker` CLI — agents run IN docker; nested docker is a security/complexity issue
- `pandas` / `numpy` — heavy + niche; `uv pip install` is fast enough
- Database **servers** (postgres / mysql / redis-server / mongod) — only the `agent-worker` process runs here; for storage use the workspace's shared connectors

---

When you can't find something: try `apt-cache search <keyword>` or `which <cmd>`
before assuming it's missing. When you genuinely need to install: it's a one-liner,
not a ceremony.
