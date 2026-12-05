# syntax=docker/dockerfile:1
# Multi-stage Relay Server image (runs inside the isolated relay-dev KVM VM as non-root `relay` UID 1000).
# Stage 1 builds only the 4 server-runtime webpack bundles cleanly without downloading Electron (~120 MB saved)
# and strips any source maps before copying into the runtime image.
# Stage 2 keeps Node 22 + Python 3 + git + gh + Docker CLI + AI CLIs in a cached base layer.

FROM node:22-bookworm AS builder
WORKDIR /build
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund
COPY tsconfig.json webpack.config.js ./
COPY scripts/app-styles.cjs ./scripts/app-styles.cjs
COPY src ./src
COPY webview ./webview
COPY resources ./resources
RUN --mount=type=cache,target=/build/.webpack-cache \
    set -eu; \
    export NODE_OPTIONS="--max-old-space-size=4096" \
           RELAY_WEBPACK_TRANSPILE_ONLY=1 \
           RELAY_WEBPACK_CACHE_DIR=/build/.webpack-cache; \
    ./node_modules/.bin/webpack --mode production --devtool false --config-name app & p1=$!; \
    ./node_modules/.bin/webpack --mode production --devtool false --config-name app-engine & p2=$!; \
    wait "$p1"; wait "$p2"; \
    ./node_modules/.bin/webpack --mode production --devtool false --config-name relay-server & p3=$!; \
    ./node_modules/.bin/webpack --mode production --devtool false --config-name mcp & p4=$!; \
    wait "$p3"; wait "$p4"; \
    find dist -name '*.map' -delete

FROM node:22-bookworm AS runtime

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean \
  && echo 'Binary::apt::APT::Keep-Downloaded-Packages "true";' > /etc/apt/apt.conf.d/keep-cache \
  && apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    gnupg \
    jq \
    python3 \
    python3-pip \
    python3-venv \
    build-essential \
    sqlite3 \
    unzip \
  && install -m 0755 -d /etc/apt/keyrings \
  && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
  && chmod a+r /etc/apt/keyrings/docker.asc \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends docker-ce-cli docker-buildx-plugin docker-compose-plugin gh

# Pre-install non-interactive AI CLI adapters & CLIs globally (user-local installs in /home/relay/.local still take precedence)
RUN --mount=type=cache,target=/root/.npm \
    npm install -g --no-audit --no-fund \
    @anthropic-ai/claude-code \
    @openai/codex \
    @agentclientprotocol/claude-agent-acp@0.113.0

# Rename Debian's default UID 1000 `node` user to `relay` so bind-mounted /home/relay matches UID/GID 1000 1:1
RUN usermod -l relay -d /home/relay -m node \
  && groupmod -n relay node \
  && git config --system --add safe.directory '*' \
  && printf '%s\n' 'export PATH="/home/relay/.local/bin:/home/relay/.npm-global/bin:$PATH"' > /etc/profile.d/relay-path.sh \
  && chmod 0644 /etc/profile.d/relay-path.sh

WORKDIR /app

COPY --from=builder /build/package.json ./
COPY --from=builder /build/dist ./dist
COPY --from=builder /build/resources ./resources
COPY scripts/server/app-updater.mjs ./scripts/server/app-updater.mjs

# Stamp release version into /app/package.json so readVersion() and /sw.js cache version track self-releases.
ARG RELAY_VERSION=""
RUN if [ -n "$RELAY_VERSION" ]; then \
      node -e 'const fs = require("fs"); const v = process.argv[1].replace(/^v/, "").trim(); if (!v) process.exit(0); const p = JSON.parse(fs.readFileSync("/app/package.json", "utf8")); p.version = v; fs.writeFileSync("/app/package.json", JSON.stringify(p, null, 2) + "\n");' "$RELAY_VERSION"; \
    fi

ENV NODE_ENV=production \
    NPM_CONFIG_YES=true \
    HOME=/home/relay \
    PATH="/home/relay/.local/bin:/home/relay/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

USER relay

EXPOSE 4170

HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:4170/api/health || exit 1

CMD ["node", "/app/dist/relay-server.js"]
