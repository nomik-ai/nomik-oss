#!/bin/sh
# Frontend runtime config — write /usr/share/nginx/html/config.js at container
# start from env vars, then exec nginx. index.html loads /config.js BEFORE the
# main bundle so window.__APP_CONFIG__ is set when runtimeConfig.ts reads it.
#
# See docs/specs/FRONTEND-RUNTIME-CONFIG.md.
#
# Runtime-injected vars (all OPTIONAL — runtimeConfig.ts falls back to
# import.meta.env.VITE_* baked at build time, then to localhost defaults):
#   ACCOUNTS_API_URL  AGENTS_API_URL  WORKSPACES_API_URL  RUNTIME_API_URL
#   WORKSPACE_WEB_URL  SENTRY_DSN  SENTRY_ENV
#
# Fields are EMITTED ONLY when the env var is non-empty. runtimeConfig.ts uses
# `??` which only triggers on null/undefined — emitting `accountsApiUrl: ""`
# for an unset var would beat the VITE/localhost fallback and leave the SPA
# computing relative URLs against its own host (silent prod break). Omitting
# the field entirely lets the `??` chain fall through cleanly.
# See docs/deployment/AUDIT-2026-05-29.md §0.6.
#
# SENTRY_ENV is always emitted (defaults to `production`).
#
# SENTRY_DSN ALSO drives the same-origin Sentry tunnel: we parse the ingest
# host + project id out of it and write a `location = /_sentry_tunnel` nginx
# block (included by default.conf) that proxies envelopes to Sentry. The SPA
# POSTs to /_sentry_tunnel (same origin) so client-side ad-blockers — which
# match the `*.ingest.*.sentry.io` host — never see Sentry traffic. The file is
# ALWAYS written (empty when no DSN) so default.conf's `include` never fails.
set -eu

CONFIG_PATH=/usr/share/nginx/html/config.js
{
  printf 'window.__APP_CONFIG__ = {\n'
  if [ -n "${ACCOUNTS_API_URL:-}" ];   then printf '  accountsApiUrl:    "%s",\n'  "$ACCOUNTS_API_URL";   fi
  if [ -n "${AGENTS_API_URL:-}" ];     then printf '  agentsApiUrl:      "%s",\n'  "$AGENTS_API_URL";     fi
  if [ -n "${WORKSPACES_API_URL:-}" ]; then printf '  workspacesApiUrl:  "%s",\n'  "$WORKSPACES_API_URL"; fi
  if [ -n "${RUNTIME_API_URL:-}" ];    then printf '  runtimeApiUrl:     "%s",\n'  "$RUNTIME_API_URL";    fi
  if [ -n "${WORKSPACE_WEB_URL:-}" ];  then printf '  workspaceWebUrl:   "%s",\n'  "$WORKSPACE_WEB_URL";  fi
  if [ -n "${SENTRY_DSN:-}" ];         then printf '  sentryDsn:         "%s",\n'  "$SENTRY_DSN";         fi
  printf '  sentryEnvironment: "%s",\n' "${SENTRY_ENV:-production}"
  printf '};\n'
} > "$CONFIG_PATH"
chmod 644 "$CONFIG_PATH"

# ── Same-origin Sentry tunnel ────────────────────────────────────────────────
# Parse host + project id from SENTRY_DSN (https://<key>@<host>/<projectId>) and
# emit the nginx location. default.conf `include`s this unconditionally, so it
# must exist even with no DSN — write an empty file in that case.
TUNNEL_INC=/etc/nginx/conf.d/sentry-tunnel.inc
if [ -n "${SENTRY_DSN:-}" ]; then
  _rest="${SENTRY_DSN#*://}"      # <key>@<host>/<projectId>
  _hostpath="${_rest#*@}"         # <host>/<projectId>
  _ingest_host="${_hostpath%%/*}" # <host>
  _project_id="${_hostpath##*/}"  # <projectId>
else
  _ingest_host=""; _project_id=""
fi

if [ -n "$_ingest_host" ] && [ -n "$_project_id" ] && [ "$_ingest_host" != "$_project_id" ]; then
  {
    printf 'location = /_sentry_tunnel {\n'
    printf '    proxy_pass https://%s/api/%s/envelope/;\n' "$_ingest_host" "$_project_id"
    printf '    proxy_ssl_server_name on;\n'
    printf '    proxy_set_header Host %s;\n' "$_ingest_host"
    printf '    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n'
    printf '    proxy_set_header X-Real-IP $remote_addr;\n'
    printf '    client_max_body_size 1m;\n'
    printf '    proxy_buffering off;\n'
    printf '}\n'
  } > "$TUNNEL_INC"
else
  : > "$TUNNEL_INC"
fi
chmod 644 "$TUNNEL_INC"

# ── Content-Security-Policy ──────────────────────────────────────────────────
# Emit the CSP as a response header, templated from the SAME container env that
# fills /config.js. default.conf `include`s /etc/nginx/conf.d/csp.inc inside its
# server block; the file is ALWAYS written (never empty) so the include can't
# fail. See docs/specs/FRONTEND-RUNTIME-CONFIG.md.
#
# Why templated, not baked: connect-src must list the real API origins the SPA
# calls (accounts/agents/workspaces/runtime). Those are deploy-dynamic — the
# build doesn't know them; the container env does. We reduce each *_API_URL to
# its scheme://host[:port] origin (CSP source expressions match by origin, not
# path) and de-dupe, so cloud (nomik.ai) and OSS self-host (any domain) both get
# a policy that fits their own backends with zero rebuild.
#
# script-src is 'self' with NO inline allowance — the pre-React loader lives at
# /boot.js (same-origin asset), so the document carries no inline <script>.
# style-src keeps 'unsafe-inline' (Tailwind emits inline <style>; tightening to
# nonces is a separate build-time integration). frame-src/child-src cover the
# EmbedBlock srcdoc iframes (opaque origin + blob:) and web workers; worker-src
# covers xterm/monaco/workbox workers (self + blob:). connect-src also keeps the
# broad `https:`/`wss:` schemes so deploy-dynamic WS endpoints (runtime PTY &
# events sockets, LiveKit voice) and the Sentry SDK resolve without enumerating
# every host; the explicit API origins document intent and tighten http→https.

# origin_of <url> → "scheme://host[:port]" (strips path/query/fragment). Empty in → empty out.
origin_of() {
  _u="${1:-}"
  [ -n "$_u" ] || { printf ''; return; }
  _scheme="${_u%%://*}"
  _rest="${_u#*://}"
  _authority="${_rest%%/*}"        # host[:port]  (drops any /path)
  [ -n "$_scheme" ] && [ -n "$_authority" ] && [ "$_scheme" != "$_u" ] || { printf ''; return; }
  printf '%s://%s' "$_scheme" "$_authority"
}

# Collect the API origins (de-duped, space-separated). The Sentry ingest host is
# already covered by the same-origin /_sentry_tunnel proxy, but the SDK also does
# a direct ingest probe before the tunnel is wired in some SDK versions, so add
# its origin explicitly when present.
_connect_src="'self'"
for _url in "${ACCOUNTS_API_URL:-}" "${AGENTS_API_URL:-}" "${WORKSPACES_API_URL:-}" "${RUNTIME_API_URL:-}"; do
  _orig="$(origin_of "$_url")"
  [ -n "$_orig" ] || continue
  case " $_connect_src " in *" $_orig "*) : ;; *) _connect_src="$_connect_src $_orig" ;; esac
done
if [ -n "$_ingest_host" ]; then
  _sentry_origin="https://$_ingest_host"
  case " $_connect_src " in *" $_sentry_origin "*) : ;; *) _connect_src="$_connect_src $_sentry_origin" ;; esac
fi
# Broad schemes cover the deploy-dynamic WS endpoints (runtime PTY/events,
# LiveKit voice) and any https endpoint the explicit origins miss.
_connect_src="$_connect_src https: wss:"

CSP_INC=/etc/nginx/conf.d/csp.inc
printf 'add_header Content-Security-Policy "%s" always;\n' \
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src ${_connect_src}; frame-src https: blob:; child-src blob:; worker-src 'self' blob:; media-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none';" \
  > "$CSP_INC"
chmod 644 "$CSP_INC"

exec nginx -g 'daemon off;'
