<p align="center"><img src="packages/web/public/favicon.svg" width="96" alt="Relay logo"></p>

# Relay

Relay is a team of AI agents that you host yourself, on the AI subscriptions you already have: Claude Code, Codex,
Antigravity, or any agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com/) (ACP). You talk
to one agent, it hands work to others, and you can see who is doing what, why, and how it went. It is self-hosted AI
engineering with no API keys, no cloud lock-in, and no telemetry.

```
You ──► Lead               plans the work and decides who does what
          ├─► Coder        builds it, in its own git worktree of your project
          ├─► Tests        Relay runs your project's tests itself
          └─► Reviewer     a second model tries to find what is wrong with it
```

Relay is a self-hosted Node 22 server with a React PWA. Open it in any browser, on your desktop or phone, and
install it as an app.

## Quick Start

On macOS or Linux, with [Node.js](https://nodejs.org) 22.20 or newer and git:

```bash
curl -fsSL https://raw.githubusercontent.com/Shepless/relay/main/install.sh | sh
```

The installer also needs `curl`, `tar`, and `sha256sum` or `shasum`. It downloads the latest release into `~/.relay`,
checks its SHA-256, and installs Relay as a background service (`systemd --user` on Linux, `launchd` on macOS). Add
`~/.relay/bin` to your `PATH` to use the `relay` command. To skip the service or the browser, pass flags through
`sh -s --`, for example `... | sh -s -- --no-service`; the other flag is `--no-open`.

| Command | What it does |
| --- | --- |
| `relay` | Makes sure Relay is running and opens it. |
| `relay service install\|status\|uninstall` | Manages the background service. |
| `relay update` | Updates, backing up first and rolling back if the new version is unhealthy. `--check` only looks. |
| `relay auth token\|reset` | Shows the access token, or resets sign-in to local only if you are locked out. |
| `relay uninstall` | Removes Relay. Add `--purge` to delete its data too. |

Open <http://localhost:8080>, then:

1. Open **Subscriptions** and check your AI tools are connected and signed in.
2. Add your project. The wizard reviews its setup, and Lead offers a first look around the code.
3. Tell **Lead** what you need.

Relay keeps its data in `~/.relay-v3` and works on your projects in git worktrees, so your checkout stays yours.
Anything that really needs you is under **Needs you**. To run Relay in containers instead, see
[Docker Compose deployment](#docker-compose-deployment-optional).

## What you can do

- **Lead Chat.** Plan and steer work by talking to one agent. When a chat gets long, **Start fresh with handover**
  archives it and opens a new one that carries over your decisions and active work.
- **Quick tasks and milestones.** Send one small change straight to building, or have Lead plan larger work as
  milestones made of small slices.
- **Checked work.** Each slice is built in its own git worktree, tested by Relay itself, and reviewed adversarially,
  with your choice of models, so one model can check another's work.
- **Code.** Browse your source. Turn on **Architecture** per project for a map of the codebase and a quality audit.
- **Live Previews.** Run your app, including Docker Compose projects, and point at what you want changed.
- **Living Docs.** Plain Markdown notes about your project that agents read, stored with Relay's records.
- **Efficiency and A/B tests.** See where time and tokens go, and replay finished work on another model to compare.
- **External MCP Connections.** Give agents extra tools from MCP servers, chosen per project.
- **Access Control.** Choose in the app whether Relay is local only (the default) or open to your network, protected
  by an access token or Cloudflare Access.

Anything you can do in the UI, Lead Chat can do through the Relay tools.

## What's coming next

These are plans, so details may change.

- **One command center and inbox.** See what needs you across every project in one place, snooze items with Undo, and
  start quick tasks from Home.
- **Pair with an agent.** Work directly with a coding agent in a separate copy of your project, with the live diff and
  preview alongside, then send that same copy straight to review and merge.
- **GitHub, Jira and Confluence inside Relay.** Get alerts for pull request checks and reviews, with one-click fixes on
  the open pull request. Bring in issues and tickets, and read synced docs. Docs sync is read-only, not a two-way
  database sync.
- **Fast, clean testing out of the box.** Failures captured in full automatically, worker limits on every platform,
  subfolder checks run in parallel, built-in rules for lean tests, and Check Health alerts in your inbox at no token
  cost.
- **One server, any client.** Run a single Relay server and connect from the web, the installable mobile app, or
  lightweight editor companions.

## How it is built

Four runtime roles, five packages under [`packages/`](packages):

| Role | What it does |
| --- | --- |
| `relay-server` | One per host. Sign-in, the web app, the `/ws` connection, `global.db`, resource limits, project previews. Never opens a project's database. |
| `relay-engine` | One process per project, running only while the project has work. Owns `project.db`, worktrees, the pipeline, merges and releases. |
| `relay-mcp` | A small stdio bridge that gives each agent session the Relay tools. |
| `relay-docker` | Optional, Docker deployments only. The only container with the Docker socket. Pulls updates, swaps the container, backs up, rolls back, runs builds and Compose previews. |

| Package | Holds |
| --- | --- |
| `contract` | Shared types, lifecycle, and the RPC and tool schemas. Imports nothing. |
| `storage` | Plain SQLite (`node:sqlite`), numbered forward-only migrations, blob store. |
| `engine` | The pipeline, merge queue, ACP sessions, tool server, Living Docs, architecture analysis and releases. |
| `server` | HTTP, WebSocket, auth, supervisor, resource governor, previews. |
| `web` | The React app. Imports `contract` only. |

## Local development

You need Node 22.20 or newer and git.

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

- **Native install:** Relay finds the tools already on your machine and can install Claude Code, Codex and GitHub
  Copilot for you. Install Antigravity (`agy`) from its own site.
- **Docker:** the image already includes the Claude Code and Codex command-line tools and their ACP adapters
  (`claude-agent-acp` and `codex-acp`).
- **Local development:** put the tools you use on your `PATH` (for example `@anthropic-ai/claude-code`,
  `@openai/codex`, `@agentclientprotocol/claude-agent-acp` and `@agentclientprotocol/codex-acp`).

Then sign each tool in once, and open **Subscriptions** in Relay. It shows what each tool can do, which models it
offers, and how much of its allowance is used. Models and effort levels are discovered from the agent itself. Any
other ACP agent can be added there with its command and arguments.

## Docker Compose deployment (optional)

For a Linux host with Docker and the Compose plugin. [`docker-compose.yml`](docker-compose.yml) runs two services:
`relay` (server and engines) and the `relay-docker` sidecar, the only one that mounts `/var/run/docker.sock`.

1. Clone this repository and copy [`.env.example`](.env.example) to `.env`.
2. In `.env`, set `RELAY_DOCKER_TOKEN` (`openssl rand -hex 32`), `DOCKER_GID` (`stat -c '%g' /var/run/docker.sock`)
   and the absolute host paths. `RELAY_COMPOSE_DIR` is the folder holding `docker-compose.yml`. Make the data,
   project and backup folders and `chown` them to `1000:1000`.
3. Run `docker compose up -d`, then open <http://localhost:8080> on the host.

Relay starts out local only. To reach it from elsewhere, change this under **System Settings → Server & Updates**, or
set `RELAY_CF_TEAM_DOMAIN`, `RELAY_CF_AUDIENCE` and `RELAY_CF_ALLOWED_EMAILS` in `.env` for Cloudflare Access. Set
`RELAY_PREVIEW_DOMAIN` to serve project previews on your own domain.

**Updates.** Images come from Docker Hub by default, or GHCR with `RELAY_REGISTRY=ghcr.io`. When a new image is
published, **System Settings** offers an update. Only when you press it does `relay-docker` take a cold backup into
`RELAY_BACKUP_DIR`, swap the container, check health, and roll back if the new one is unhealthy.

## More

- [`CHANGELOG.md`](CHANGELOG.md) records what each release changed.
- [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
