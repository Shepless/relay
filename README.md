<p align="center"><img src="packages/web/public/favicon.svg" width="96" alt="Relay logo"></p>

# Relay

Relay is a team of AI agents that you host yourself, on the AI subscriptions you already have: Claude Code, Codex,
Antigravity, or any agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com/) (ACP). You talk
to one agent, it hands work to others, and you can see who is doing what, why, and how it went. No API keys, no
cloud service of Relay's own, and no telemetry.

```
You ──► Lead               plans the work and decides who does what
          ├─► Coder        builds it, in its own git worktree of your project
          ├─► Tests        Relay runs your project's tests itself
          └─► Reviewer     checks the work against what was asked
```

Relay is a self-hosted Node 22 server with a React PWA. Open it in any browser, on your desktop or phone, and
install it as an app.

## Quick Start

You need a Linux host with Docker and the Compose plugin. From the repository root:

```bash
cp .env.example .env    # set RELAY_DOCKER_TOKEN and DOCKER_GID, check the paths
docker compose up -d
```

This starts `relay` and `relay-docker` from the root [`docker-compose.yml`](docker-compose.yml). Open <http://localhost:8080>, then:

1. Open **Subscriptions** and check your AI tools are connected and signed in.
2. Add your project, then press **New chat**, pick an agent, and say what you need.

Relay keeps its data in `~/.relay-v3` and works on your projects in git worktrees, so your checkout stays yours.
Anything that really needs you is under **Needs you**.

## How it is built

Four runtime roles, five packages under [`packages/`](packages):

| Role | What it does |
| --- | --- |
| `relay-server` | One per host. Sign-in, the web app, the `/ws` connection, `global.db`, resource limits, project previews. Never opens a project's database. |
| `relay-engine` | One process per project, running only while the project has work. Owns `project.db`, worktrees, the pipeline, merges and releases. |
| `relay-mcp` | A small stdio bridge that gives each agent session the Relay tools. |
| `relay-docker` | A sidecar, and the only container with the Docker socket. Pulls updates, swaps the container, backs up, rolls back, runs Compose previews. |

| Package | Holds |
| --- | --- |
| `contract` | Shared types, lifecycle, and the RPC and tool schemas. Imports nothing. |
| `storage` | Plain SQLite (`node:sqlite`), numbered forward-only migrations, blob store. |
| `engine` | The pipeline, merge queue, ACP sessions, tool server, knowledge and releases. |
| `server` | HTTP, WebSocket, auth, supervisor, resource governor, previews. |
| `web` | The React app. Imports `contract` only. |

Anything you can do in the UI, Lead Chat can do through the Relay tools.

## Local development

You need Node 22.13 or newer and git.

```bash
npm ci
npm run build                 # esbuild bundles + the Vite web app, into dist/
node dist/relay-server.mjs    # http://localhost:8080
```

The server reads `PORT` (default `8080`) and `RELAY_GLOBAL_DB` (default `~/.relay-v3/global.db`).

Before you push:

```bash
npm run typecheck             # strict TypeScript across all packages
npx vitest run <test files>   # targeted tests while you work
npm run check                 # the full gate: typecheck, lint, tests, dead code, fitness rules
```

## Setting up ACP runners

Relay drives each AI tool through ACP, using your own signed-in subscription.

- **In Docker**, the image already includes the Claude Code, Codex and Claude ACP adapter command-line tools.
- **For local development**, install the tools you use (for example `@anthropic-ai/claude-code`,
  `@openai/codex` and `@agentclientprotocol/claude-agent-acp`) so they are on your `PATH`.

Then sign each tool in once, and open **Subscriptions** in Relay. It shows what each tool can do, which models it
offers, and how much of its allowance is used. Models and effort levels are discovered from the agent itself; any
other ACP agent can be added there with its command and arguments.

## Deploying on a Linux host (Docker Compose)

Relay runs directly on a Linux host as two Compose services from [`docker-compose.yml`](docker-compose.yml):
`relay` (server and engines) and `relay-docker` (the only service that mounts `/var/run/docker.sock`).

1. Copy [`.env.example`](.env.example) to `.env`. Set `RELAY_DOCKER_TOKEN` (`openssl rand -hex 32`), `DOCKER_GID`
   (`stat -c '%g' /var/run/docker.sock`) and the absolute host paths. Chown the data directories to `1000:1000`.
2. Run `docker compose up -d`.
3. Optional sign-in by Cloudflare Zero Trust Access: set `RELAY_CF_TEAM_DOMAIN`, `RELAY_CF_AUDIENCE` and
   `RELAY_CF_ALLOWED_EMAILS`. Set `RELAY_PREVIEW_DOMAIN` to serve project previews.

**Self-updates.** Images come from Docker Hub by default, or GHCR with `RELAY_REGISTRY=ghcr.io`. When a new image
is published, **System Settings** offers an update. Only when you press it does `relay-docker` take a cold backup
into `RELAY_BACKUP_DIR`, swap the container, check health, and roll back if the new one is unhealthy.

**Previews.** Projects with a Compose file get live Compose previews, run through `relay-docker`.

[`scripts/cutover-verify.mjs`](scripts/cutover-verify.mjs) checks a staging stack before you switch to it; it reads
`RELAY_DOCKER_TOKEN`.

## More

- [How Relay works](docs/how-relay-works.md), [what Relay is](docs/what-relay-is.md), and the
  [look and feel](docs/look-and-feel.md).
- [`CHANGELOG.md`](CHANGELOG.md) records what each release changed.
- [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
