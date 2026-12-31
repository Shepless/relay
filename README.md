<h1 align="center">Relay</h1>

<p align="center"><b>Your own AI engineering team, on the subscriptions you already pay for.</b></p>

<p align="center">Relay plans, builds, tests, reviews and ships your code using Claude Code, Codex, Antigravity or any <a href="https://agentclientprotocol.com/">ACP</a> agent.<br>You host it. You decide which model does what.</p>

<p align="center">
  <a href="https://github.com/Shepless/relay/releases"><img src="https://img.shields.io/github/v/release/Shepless/relay?label=release" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/node-22.20%2B-brightgreen" alt="Node 22.20 or newer">
  <img src="https://img.shields.io/badge/runs%20on-macOS%20%C2%B7%20Linux%20%C2%B7%20Docker-lightgrey" alt="Runs on macOS, Linux and Docker">
</p>

<p align="center"><a href="#install">Install</a> · <a href="#why-relay">Why Relay</a> · <a href="#features">Features</a> · <a href="#whats-next">What’s next</a></p>

```bash
curl -fsSL https://raw.githubusercontent.com/Shepless/relay/main/install.sh | sh
```

<p align="center">No API keys. No cloud lock-in. No telemetry. Projects you aren’t using take 0 MB of memory.</p>

<p align="center"><img src="docs/screenshots/workflow-builder.png" width="100%" alt="Relay’s workflow builder with the Architecture workflow open: a design step and a red team step, each with its own list of models."></p>

## Why Relay

A single coding agent plans the work, writes it, then tells you it looks good. Relay gives those jobs to different models, and runs your tests itself.

1. **Lead** talks it through with you, then splits it into small pieces.
2. **A builder** writes each piece in its own git worktree, away from your files.
3. **Relay** runs your real test suite. No model gets to say the tests passed.
4. **Two reviewers** on other models try to find what’s wrong, at the same time.
5. **You** approve wherever you’ve asked to, and it merges.

Leave it running and check in from your phone.

## Features

### Build your own pipeline, with a different model at every step

Drag steps onto a canvas and choose who does each one. Mix providers however you like, so **no model grades its own homework**.

| Step | For example |
| --- | --- |
| Build | Claude Sonnet |
| Test | Your own test command, no AI involved |
| Review | Codex and Claude Opus, separately and at the same time |
| Repair | Claude Sonnet fixes what they found, then it’s tested again |
| Approve | You, only where you want a say |
| Merge | Relay’s merge queue |

There are playbooks for thinking work too: Research, Architecture and UI Design. Set a pipeline once for every project, or change it for just one.

### Every project on one screen

Questions, approvals, stuck work and releases from all your repos land in one Inbox. Answer there, or snooze it with one tap. There’s an Undo.

<p align="center"><img src="docs/screenshots/home-inbox.png" width="100%" alt="Relay’s Home screen: one Inbox for every project, with project cards, subscription meters and usage below."></p>

**Small job? Type one line.** A quick task goes straight to build, test and merge:

```text
Fix the blurry photo on the welcome page
```

If it turns out to be bigger than that, promote it to a full milestone, even halfway through the build.

### Lots of work at once, none of it in your way

- **Your checkout stays clean.** Every piece of work gets its own git worktree.
- **Parallel where it’s safe.** Relay settles the shared contract first, builds the independent parts side by side, then joins them up.
- **Tests that don’t freeze your machine.** Your real suite runs with CPU limits.
- **Merge your way.** Straight to your branch, onto a milestone branch, or as a pull request.
- **Release when you’re ready.** Finished work waits until you choose to ship it.

### See how your code really fits together

Browse source and diffs without leaving Relay. Turn on **Architecture** to get a layered, clickable map of your codebase: what each module owns, which layers depend on what, and where calls skip a module boundary. A **Shared concerns** strip tracks cross-cutting responsibilities (showing whether each has one clear owner, is split across modules, or is bypassed), and three honest counts sit at the top—**Issues**, **Boundary breaks**, and **Uncovered folders**—with no synthetic health score.

<p align="center"><img src="docs/screenshots/code-system-map.png" width="100%" alt="Relay’s layered System Architecture map showing module dependencies, shared concerns, and linked issues across layers."></p>

Run an uncapped, resumable check across the pinned commit: pause, cancel, or resume partway without losing verified work. Every finding quotes your code verbatim, and Relay checks that the quote exists before showing it to you.

### Test a new model on work you’ve already done

New model out? Replay finished jobs from your own project on it and compare pass rate, speed and cost with what you use now. Switch one project or all of them, once you’ve seen the numbers.

<p align="center"><img src="docs/screenshots/efficiency-models.png" width="100%" alt="The Efficiency screen comparing models on cost per job and pass rate, before and after repairs."></p>

Every job also has a step-by-step timeline, and live meters show how much of each subscription is left.

### Point at the page and say what to change

Run your app inside Relay, from a dev server or Docker Compose. Click anything on the page, leave a comment, and Lead gets it with the context. Console and network logs are right there.

<p align="center">
  <img src="docs/screenshots/live-preview.png" width="78%" alt="An app running inside Relay, with numbered comments pinned to the page and a button to send them to Lead.">
  <img src="docs/screenshots/mobile-activity.png" width="19%" alt="Relay on a phone, showing what each agent is working on.">
</p>

### Also in the box

| | |
| --- | --- |
| Phone app | Install Relay from your browser. Approve work and start tasks from anywhere you can reach it. |
| Living Docs | Plain Markdown notes about your project that every agent can read. |
| MCP connections | Connect MCP servers to give agents more tools, project by project. |
| Access control | This computer only by default. Open it up with an access token or Cloudflare Zero Trust. |
| Just ask Lead | Anything you can do in the app, you can ask Lead to do in chat. |

## Install

You need macOS or Linux, git and [Node.js](https://nodejs.org) 22.20 or newer.

```bash
curl -fsSL https://raw.githubusercontent.com/Shepless/relay/main/install.sh | sh
```

This checks the download, installs Relay as a background service and opens `http://localhost:8080`. Then:

1. Check your AI tools are signed in under **Subscriptions**.
2. Add a project.
3. Tell **Lead** what you want.

| Command | What it does |
| --- | --- |
| `relay` | Starts Relay if needed and opens it |
| `relay service status` | Shows whether it’s running |
| `relay update` | Backs up, updates, and rolls back if the new version isn’t healthy |
| `relay uninstall` | Removes Relay. Your data stays unless you add `--purge` |

<details>
<summary>Run it with Docker Compose instead</summary>

Clone the repo, copy [`.env.example`](.env.example) to `.env`, fill in your paths and token, then:

```bash
docker compose up -d
```

</details>

<details>
<summary>Installer options and where your data lives</summary>

Skip the background service with `--no-service`, or the browser with `--no-open`:

```bash
curl -fsSL https://raw.githubusercontent.com/Shepless/relay/main/install.sh | sh -s -- --no-service
```

Your data is in `~/.relay-v3`.

</details>

<details>
<summary>Connect Claude Code, Codex, Antigravity or another agent</summary>

Relay finds the tools already on your machine and uses the accounts you’re signed in to. Add any other ACP agent with its command.

</details>

## What’s next

Plans, not promises.

- **Pair with an agent.** Work side by side in one worktree, with the diff and preview live, then send it to review.
- **GitHub, Jira and Confluence inside Relay.** Pull request checks, issues and docs where the work happens.
- **Healthier tests, smarter merges.** Test problems flagged out of the box, and a queue that merges in batches.
- **One server, any client.** Run Relay on one machine and connect from whatever you’re using.

## Under the hood

TypeScript, React and plain SQLite. No outside database, no message broker. Each project gets its own process, which shuts down when there’s nothing to do.

<details>
<summary>How it’s built</summary>

One server per machine, one engine per active project, a small bridge that gives agents their tools, and an optional Docker helper.

</details>

<details>
<summary>Run it from source</summary>

```bash
npm ci
npm run build
node dist/relay-server.mjs
```

</details>

---

[Releases](https://github.com/Shepless/relay/releases) · [MIT License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
