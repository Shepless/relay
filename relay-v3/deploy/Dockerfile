# syntax=docker/dockerfile:1
# Relay v3 image, Option B, with ffmpeg/ffprobe for video keyframes on upload. Build from relay-v3/: docker build -f deploy/Dockerfile -t <registry>/shepless/relay-v3 .
# One image runs both containers of deploy/docker-compose.yml:
# - `relay` (UID 1000) runs relay-server and its engines and owns ~/.relay-v3 (mode 0700). It has no Docker socket.
# - `relay-agent` (UID 1001) runs the AI runners, started by relay through sudo. It can write only a worktree the engine
#   has handed it (group relay-agent, mode 2770); everything else it may at most read, and ~/.relay-v3 not at all.
#   relay is a member of group relay-agent (compose adds GID 1001 to it too, since `user:` drops supplementary groups)
#   and the work root is setgid, so every worktree relay creates there is group relay-agent and relay can hand it over
#   with a chmod. The work root itself is 2750: the agent can enter it but create nothing in it.
# - `relay-updater` (dist/relay-updater.mjs, zero dependencies) is the only container given /var/run/docker.sock.

FROM node:22-bookworm AS builder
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
RUN node scripts/build.mjs && find dist -name '*.map' -delete && rm -rf dist/tsc

FROM node:22-bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg git gnupg sudo \
  && install -m 0755 -d /etc/apt/keyrings \
  && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
  && chmod a+r /etc/apt/keyrings/docker.asc \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list \
  && apt-get update && apt-get install -y --no-install-recommends docker-ce-cli docker-compose-plugin docker-buildx-plugin \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g --no-audit --no-fund @anthropic-ai/claude-code @openai/codex @agentclientprotocol/claude-agent-acp@0.113.0 \
  && npm cache clean --force

# Option B users. Debian's UID 1000 `node` becomes `relay` so a bind-mounted /home/relay keeps its owner.
RUN usermod -l relay -d /home/relay -m node \
  && groupmod -n relay node \
  && groupadd --gid 1001 relay-agent \
  && useradd --uid 1001 --gid relay-agent --create-home --shell /bin/bash relay-agent \
  && usermod -aG relay-agent relay \
  && install -d -m 0700 -o relay -g relay /home/relay/.relay-v3 \
  && install -d -m 2750 -o relay -g relay-agent /home/relay-agent/work \
  && printf 'relay ALL=(relay-agent) NOPASSWD: ALL\n' > /etc/sudoers.d/relay-agent \
  && chmod 0440 /etc/sudoers.d/relay-agent \
  && git config --system --add safe.directory '*'

WORKDIR /app
COPY --from=builder /build/dist ./dist

# The release the image was built for (docker build --build-arg RELAY_VERSION=...); empty means the package version.
ARG RELAY_VERSION=""
ENV NODE_ENV=production \
    RELAY_VERSION=${RELAY_VERSION} \
    HOME=/home/relay \
    RELAY_GLOBAL_DB=/home/relay/.relay-v3/global.db \
    PORT=8080

# Files relay creates are its own alone: ~/.relay-v3 and everything in it stay unreadable to relay-agent.
USER relay
EXPOSE 8080

HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["sh", "-c", "umask 077 && exec node /app/dist/relay-server.mjs"]
