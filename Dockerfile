# Multi-stage Relay Server image (runs inside the isolated relay-dev KVM VM as non-root `relay` UID 1000).
# Stage 1 builds fresh dist/ bundles cleanly without downloading Electron (~120 MB saved).
# Stage 2 keeps Node 22 + Python 3 + git + gh + Docker CLI + AI CLIs in a cached base layer.

FROM node:22-bookworm AS builder
WORKDIR /build
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json webpack.config.js ./
COPY scripts/package.mjs ./scripts/package.mjs
COPY src ./src
COPY webview ./webview
COPY resources ./resources
RUN npm run -s package

FROM node:22-bookworm AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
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
  && apt-get install -y --no-install-recommends docker-ce-cli docker-compose-plugin gh \
  && rm -rf /var/lib/apt/lists/*

# Pre-install non-interactive AI CLI adapters & CLIs globally (user-local installs in /home/relay/.local still take precedence)
RUN npm install -g --no-audit --no-fund \
    @anthropic-ai/claude-code \
    @openai/codex \
    @agentclientprotocol/claude-agent-acp@0.113.0 \
  && npm cache clean --force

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

ENV NODE_ENV=production \
    NPM_CONFIG_YES=true \
    HOME=/home/relay \
    PATH="/home/relay/.local/bin:/home/relay/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

USER relay

EXPOSE 4170

HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:4170/api/health || exit 1

CMD ["node", "/app/dist/relay-server.js"]
