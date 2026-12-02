# Relay Server container image (runs inside the isolated relay-dev KVM VM).
# Base layer (Node 22 + Python 3 + git + gh + Docker CLI + build tools) stays cached,
# so dogfooding rebuilds only copy dist/ + resources/ (~5-10 seconds).

FROM node:22-bookworm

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

WORKDIR /app

COPY package.json ./
COPY dist ./dist
COPY resources ./resources
COPY scripts/server/app-updater.mjs ./scripts/server/app-updater.mjs

ENV NODE_ENV=production \
    PATH="/home/relay/.local/bin:/home/relay/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

EXPOSE 4170

HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:4170/api/health || exit 1

CMD ["node", "/app/dist/relay-server.js"]
