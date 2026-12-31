# syntax=docker/dockerfile:1
# Relay v3 image, with ffmpeg/ffprobe for video keyframes on upload. Build from repo root: docker build -f deploy/Dockerfile -t <registry>/shepless/relay .
# One image runs both containers of deploy/docker-compose.yml:
# - `relay` (UID 1000) runs relay-server and its engines and owns ~/.relay-v3 (mode 0700). It has no Docker socket.
# - `relay-docker` (dist/relay-docker.mjs, zero dependencies) is the only container given /var/run/docker.sock.

FROM --platform=$BUILDPLATFORM debian:bookworm-slim AS builder
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*
# Node.js comes from Relay's own setup script, the single source of truth shared with Relay workers.
COPY scripts/relay-setup-tools.sh /tmp/relay-setup-tools.sh
RUN RELAY_TOOLS=/opt/relay-tools sh /tmp/relay-setup-tools.sh && rm /tmp/relay-setup-tools.sh
ENV PATH="/opt/relay-tools/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
WORKDIR /build
COPY package.json package-lock.json ./
COPY packages/contract/package.json packages/contract/
COPY packages/storage/package.json packages/storage/
COPY packages/engine/package.json packages/engine/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN --mount=type=cache,target=/root/.npm \
    npm ci --include=dev --no-audit --no-fund
COPY . .
# The image has no .git, so the release comes from this build arg (empty falls back to the package version).
ARG RELAY_VERSION=""
RUN RELAY_VERSION="${RELAY_VERSION}" node scripts/build.mjs && find dist -name '*.map' -delete && rm -rf dist/tsc && chmod -R a+rX dist

FROM debian:bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*
# Node.js comes from Relay's own setup script, the single source of truth shared with Relay workers.
COPY scripts/relay-setup-tools.sh /tmp/relay-setup-tools.sh
RUN RELAY_TOOLS=/opt/relay-tools sh /tmp/relay-setup-tools.sh && rm /tmp/relay-setup-tools.sh
ENV PATH="/opt/relay-tools/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

# The tools agents expect on a host: Python, sqlite3, jq, unzip, a C toolchain, the GitHub CLI, procps (ps, pgrep),
# ripgrep (rg), iproute2 (ss) and headless Chromium with core fonts (CHROME_PATH) for screenshots and PDFs.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg git gnupg openssh-client \
    python3 python3-pip python3-venv sqlite3 jq unzip build-essential procps ripgrep iproute2 \
    chromium fonts-liberation fonts-dejavu-core \
  && install -m 0755 -d /etc/apt/keyrings \
  && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && chmod a+r /etc/apt/keyrings/docker.asc /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update && apt-get install -y --no-install-recommends docker-ce-cli docker-compose-plugin docker-buildx-plugin gh \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g --no-audit --no-fund @anthropic-ai/claude-code @openai/codex @agentclientprotocol/claude-agent-acp @agentclientprotocol/codex-acp \
  && npm cache clean --force

# UID/GID 1000 `relay` matches the owner of a bind-mounted /home/relay.
RUN groupadd --gid 1000 relay \
  && useradd --uid 1000 --gid relay --create-home --home-dir /home/relay --shell /bin/bash relay \
  && install -d -m 0700 -o relay -g relay /home/relay/.relay-v3 \
  && git config --system --add safe.directory '*'

WORKDIR /app
COPY --chown=relay:relay --from=builder /build/dist ./dist
# v2 hosts' compose files and the former relay-updater start these paths: each points at the v3 bundle, so the image drops in.
RUN ln -s /app/dist/relay-server.mjs /app/dist/relay-server.js \
  && mkdir -p /app/scripts/server \
  && ln -s /app/dist/relay-docker.mjs /app/dist/relay-updater.mjs \
  && ln -s /app/dist/relay-docker.mjs /app/scripts/server/app-updater.mjs

# The release the image was built for (docker build --build-arg RELAY_VERSION=...); empty means the package version.
ARG RELAY_VERSION=""
ENV NODE_ENV=production \
    RELAY_VERSION=${RELAY_VERSION} \
    HOME=/home/relay \
    SHELL=/bin/bash \
    RELAY_GLOBAL_DB=/home/relay/.relay-v3/global.db \
    NPM_CONFIG_YES=true \
    CHROME_PATH=/usr/bin/chromium \
    PATH="/home/relay/.relay/tools/bin:/home/relay/.relay/tools/cargo/bin:/opt/relay-tools/node/bin:/home/relay/.local/bin:/home/relay/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

# Files relay creates stay private to relay (mode 0700 / 0600).
USER relay
# relay-server listens on PORT, else a v2 host's RELAY_SERVER_PORT, else 8080.
EXPOSE 8080

HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || process.env.RELAY_SERVER_PORT || '8080') + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["sh", "-c", "umask 077 && exec node /app/dist/relay-server.mjs"]
