#!/usr/bin/env bash
# Generate fresh RS256 keypairs for the AgentWorkspace JWT chain.
#
# Three distinct keypairs — all RSA-2048, all PKCS8/SPKI PEM — used for
# different audiences and never cross-validated:
#   1. user JWKS pair (default) — `JWT_PRIVATE_KEY` + `JWT_PUBLIC_KEY`.
#      accounts-api signs human-facing access tokens (aud=agentworkspace-users)
#      with the private half; every other *-api verifies via the public half
#      (or the live JWKS endpoint accounts-api exposes).
#   2. service-to-service pair (`--s2s`) — `SERVICE_S2S_PRIVATE_KEY` +
#      `SERVICE_S2S_PUBLIC_KEY`. Per WS11 §2.3: a SEPARATE keypair shared by
#      every backend that mints inter-service tokens (agents-api, workspaces-
#      api, …). Distinct audience (`agentworkspace-services`), distinct issuer.
#   3. backoffice pair (`--backoffice`) — `BACKOFFICE_JWT_PRIVATE_KEY` +
#      `BACKOFFICE_JWT_PUBLIC_KEY`. Per BACKOFFICE.md D-BO-3/D-BO-4: separate
#      issuer (`agentworkspace-backoffice`) and audience
#      (`agentworkspace-operators`). Required by backoffice-api at boot.
#
# All three live in different env vars so neither side can be tricked into
# accepting a token of the wrong class.
#
# Usage:
#   ./scripts/gen-jwt-keys.sh              # default: user JWKS pair (JWT_*).
#   ./scripts/gen-jwt-keys.sh --s2s        # service-to-service (SERVICE_S2S_*).
#   ./scripts/gen-jwt-keys.sh --backoffice # operator console (BACKOFFICE_JWT_*).
#
# The dev defaults committed in services/*/.env.example|template are convenient
# for first-boot only — regenerate before any non-local deployment.

set -euo pipefail

MODE="user"
for arg in "$@"; do
  case "$arg" in
    --s2s)
      MODE="s2s"
      ;;
    --backoffice)
      MODE="backoffice"
      ;;
    -h|--help)
      sed -n '2,30p' "$0"
      exit 0
      ;;
    *)
      echo "unknown arg: $arg" >&2
      echo "usage: $0 [--s2s | --backoffice]" >&2
      exit 1
      ;;
  esac
done

node -e "
const c = require('crypto');
const mode = process.argv[1];
const prefix = mode === 's2s' ? 'SERVICE_S2S'
            : mode === 'backoffice' ? 'BACKOFFICE_JWT'
            : 'JWT';
const { publicKey, privateKey } = c.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});
console.log(prefix + '_PRIVATE_KEY=' + Buffer.from(privateKey).toString('base64'));
console.log(prefix + '_PUBLIC_KEY=' + Buffer.from(publicKey).toString('base64'));
" "$MODE"
