# BROWSER-CONTROL — the per-agent browser UNIT image.
#
# Headless Chromium (CDP bound to loopback) behind a forced egress proxy + the Policy
# Broker as the ONLY externally-reachable surface. In production this runs per-agent as
# a gVisor-isolated sidecar: `docker run --runtime=runsc … nomik/browser-unit`, on the
# tenant network, hardened (cap-drop ALL, read-only rootfs, no-new-privileges). The
# kernel boundary is gVisor, so Chrome runs --no-sandbox by design (its own userns
# sandbox cannot init under gVisor / Ubuntu 24.04 AppArmor — proven on staging).

# ---- build: compile the broker TS -> dist ----
FROM node:22-bookworm-slim AS build
WORKDIR /unit
COPY package.json tsconfig.json tsconfig.build.json ./
RUN npm install --no-audit --no-fund
COPY src ./src
RUN npm run build

# ---- runtime: chromium + prod deps + compiled broker ----
FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      chromium ca-certificates fonts-liberation \
 && rm -rf /var/lib/apt/lists/*

ENV CHROME_PATH=/usr/bin/chromium
ENV CHROME_EXTRA_ARGS="--no-sandbox --disable-setuid-sandbox --disable-dev-shm-usage"
ENV UNIT_PORT=9300
ENV NODE_ENV=production

WORKDIR /unit
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY --from=build /unit/dist ./dist

EXPOSE 9300
USER node
CMD ["node", "dist/index.js"]
