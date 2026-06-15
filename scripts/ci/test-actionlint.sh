#!/usr/bin/env bash
# actionlint over .github/workflows/.
#
# actionlint catches YAML semantic bugs (bad expression syntax, unknown
# job/step refs, shellcheck-class errors inside `run:` blocks, deprecated
# action versions). These bugs are syntactically valid YAML and slip
# through `yamllint` — they only break at GitHub's workflow evaluator,
# AFTER the push has already triggered a job that errors at the start.
#
# Downloads the actionlint binary on first run, caches to scripts/.bin/.
# Pinned version so an upstream tag move can't change CI behavior.
#
# Spec: AUDIT-2026-05-30 follow-up notes.

set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

ACTIONLINT_VERSION="1.7.7"
BIN_DIR="scripts/.bin"
BIN="$BIN_DIR/actionlint-${ACTIONLINT_VERSION}"

if [ ! -x "$BIN" ]; then
  mkdir -p "$BIN_DIR"
  uname_s=$(uname -s | tr '[:upper:]' '[:lower:]')
  uname_m=$(uname -m)
  case "$uname_m" in
    x86_64|amd64) arch="amd64" ;;
    aarch64|arm64) arch="arm64" ;;
    *) echo "[actionlint] unsupported arch: $uname_m" >&2; exit 2 ;;
  esac
  case "$uname_s" in
    darwin|linux) ;;
    *) echo "[actionlint] unsupported OS: $uname_s" >&2; exit 2 ;;
  esac

  url="https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}/actionlint_${ACTIONLINT_VERSION}_${uname_s}_${arch}.tar.gz"
  echo "[actionlint] downloading $url"
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL -o "$tmp/al.tgz" "$url"
  tar -xzf "$tmp/al.tgz" -C "$tmp"
  mv "$tmp/actionlint" "$BIN"
  chmod +x "$BIN"
fi

echo "[actionlint] linting .github/workflows/"
# -shellcheck= explicitly enables shellcheck inside run: blocks. -pyflakes=
# disables python checks (we use no python in workflows).
"$BIN" -color -pyflakes= -shellcheck=shellcheck .github/workflows/*.yml
echo "[actionlint] ok"
