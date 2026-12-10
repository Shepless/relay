<p align="center"><img src="relay-v3/packages/web/public/favicon.svg" width="96" alt="Relay logo"></p>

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

You need Docker with the Compose plugin. From the repository root:

```bash
docker compose up -d
```

This starts Relay from the root [`docker-compose.yml`](docker-compose.yml). Open <http://localhost:8080>, then:

1. Open **Subscriptions** and check your AI tools are connected and signed in.
2. Add your project, then press **New chat**, pick an agent, and say what you need.

Relay keeps its data in `~/.relay-v3` and works on your projects in git worktrees, so your checkout stays yours.
Anything that really needs you is under **Needs you**.

## How it is built

Four runtime roles, five packages under [`relay-v3/`](relay-v3):

| Role | What it does |
| --- | --- |
| `relay-server` | One per host. Sign-in, the web app, the `/ws` connection, `global.db`, resource limits, project previews. Never opens a project's database. |
| `relay-engine` | One process per project, running only while the project has work. Owns `project.db`, worktrees, the pipeline, merges and releases. |
| `relay-mcp` | A small stdio bridge that gives each agent session the Relay tools. |
| `relay-updater` | A sidecar, and the only container with the Docker socket. Pulls updates, swaps the container, backs up, rolls back. |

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
cd relay-v3
npm ci
npm run build                 # esbuild bundles + the Vite web app, into relay-v3/dist/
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

## Deploying on a homeserver (KVM VM)

[`scripts/install-server.sh`](scripts/install-server.sh) sets up a 24/7 Relay on a Linux host with Incus and KVM
(ZFS optional). It is safe to run again, and it creates:

- an isolated network bridge with firewall rules that keep the VM off your LAN and host services,
- a local Docker registry that only the bridge can reach,
- an Ubuntu 24.04 VM running `relay-server` and the `relay-updater` sidecar.

Sign-in is by Cloudflare Zero Trust Access:

```bash
sudo ./scripts/install-server.sh \
  --cf-team-domain myteam.cloudflareaccess.com \
  --cf-audience <cf-access-aud-tag> \
  --cf-emails you@example.com \
  --preview-host preview.yourdomain.com
```

Try it first with `./scripts/install-server.sh --dry-run`, which renders every config without touching the host.
Run `./scripts/install-server.sh --help` for the rest (VM size, ZFS, port, `--allow-insecure` for LAN testing).

When a new image reaches the registry, **System Settings** offers an update. Only when you press it does the
updater back up, swap the container, check health, and roll back if the new one is unhealthy.

## More

- [How Relay works](docs/how-relay-works.md), [what Relay is](docs/what-relay-is.md), and the
  [look and feel](docs/look-and-feel.md).
- [`CHANGELOG.md`](CHANGELOG.md) records what each release changed.
- [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
