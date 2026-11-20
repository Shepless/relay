<p align="center"><img src="resources/icon.png" width="96" alt="Relay logo"></p>

# Relay

Relay is a team of AI agents that works inside VS Code, on the AI subscriptions you already have: Claude Code,
Antigravity, Codex, or any agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com/). You talk
to one agent, it hands work to others, and you can see who is doing what, why, and how it went. No API keys, no
cloud service of Relay's own, and no telemetry.

```
You ──► Lead               plans the work and decides who does what
          ├─► Coder        builds it, in its own copy of your project
          ├─► Tests        Relay runs your project's tests itself
          └─► Reviewer     checks the work against what was asked
```

## Getting started

1. Install Relay (see [Install](#install)).
2. Open the **Relay** icon in the activity bar. The Relay panel opens on the right.
3. Open **Subscriptions** and check your AI tools are connected and signed in.
4. Press **+** (New chat), pick an agent, and say what you need.

Opening a project for the first time (or one used with an older Relay), the Dashboard shows **Set up this project**:
how builds will be tested, what a build's own copy of the project needs (installed packages, `.env`), a roadmap
from a plan the project already keeps, and anything worth knowing first, such as uncommitted changes. Each item
has a button; nothing changes until you press it. **Relay: Set Up This Project** opens it again.

Agents get on with the work without asking you to allow each step. Anything that really needs you (a question, a
decision, a change to keep or undo) is pinned above the message box.

## The Relay panel

Three places, and one side panel that anything opens in:

| Place | What it is for |
| --- | --- |
| **Home** | One inbox. **Needs you**: every question, decision, change to keep, job's work to add, spec to agree, clash, setup step, knowledge suggestion and anything Relay noticed about itself, each with its buttons right there (one badge counts them). Then **Working now**, **Up next** and **Done**. |
| **Plan** | The whole roadmap as status dots, then each milestone as a board: Up next · Building · Checking · In project. A slice's spec is read and agreed in the side panel. **Show map** opens the roadmap to drag and zoom. |
| **Library** | Agents, knowledge, AI tools and past chats in one searchable list, with buttons to add each. |

Everything uses one status language: **needs you** (amber bell), **working** (blue, moving), **done** (green tick), **problem**
(red), **not started** (grey ring). A slice shows its four steps as a pip: Agreed · Built · Checked · In project.

The header shows how much of each AI tool's allowance is used (amber near the limit). **⌘K** (Ctrl+K) opens the command
bar: build the next slice, agree a spec, open a chat, start a new one. **Classic view**, at the bottom, brings back the
earlier tabs while they are kept.

## Chats

- What you send is on the right. What comes back runs down one line on the left: the agent speaking (a speech
  bubble), and each thing that happened (a circle): green for done, blue while running, amber when it needs you,
  red when it did not work. Lines with › open for the detail.
- Each piece of work an agent hands off is one card that updates in place: its status, who is on it, which try,
  and a pip of its steps. A reply's "Requested → Done" is a checklist. **Outline** jumps through a long chat.
- One chip by the message box says who answers, on which model, how hard it thinks and how careful it is; click it
  to change any of them.
- When an agent hands work to others, a strip under the title shows the job at a glance. Click a step, or
  **Open … 's chat**, to see that agent's own chat beside yours.
- **Send next** sends your message when the agent's reply ends. **Interrupt** stops the reply where it is and gives
  it your message now; it carries on with its work from there.
- Type `/` for your workflows, `@` for an agent, `#` for a file.
- **Attach** files or pictures with the paperclip, by dragging them onto the message box (from Finder, hold Shift
  while dropping), or by pasting a picture. Pictures are shown to the agent; other files are given to it to read.
- **Mark as done** when a chat is finished. A chat left alone for a few days with nothing asked of you is marked
  done by itself; it stays in History, and a message opens it again.
- A long chat shows its latest 150 replies; **Show earlier** at the top brings back more.

## The Viewer

Every file Relay shows you opens in the Relay Viewer, one tab per file: a reply's **Preview** buttons and file
links, a reply's changed files, specs and job reports in the Plan, knowledge files, and job copies in Changes.

- Markdown as a page (with its own pictures), web pages live (their scripts run, with no network), pictures
  (click for actual size), PDFs, video and sound, CSV and TSV as tables, JSON as a tree you can fold, and code
  and text with line numbers. Anything else is described, with **Open in VS Code**.
- The bar: **Edit** opens the source in an editor (the one way to change it from Relay), the folder button
  shows it in the file list, and **Show changes** shows what the chat changed in it.
- It follows the file as it changes. A file a job wrote in its own copy says so; one added to your project
  since is found there. A file that is nowhere says so, and where Relay looked.

## Agents

Relay comes with a team: Lead, Architect, Coder, Reviewer, Tester, UIDesigner, Researcher, Writer and Security. Each
is a Markdown file you can change in the **Team** tab, for every project or for one project only.

An agent says which AI tool and model it runs on, what to switch to when that tool's allowance runs low
(`fallbacks`), who it may hand work to, and how far it may go:

- **Auto** (the default): changes files without asking.
- **Read only**: looks, runs commands and reports back. Relay checks after every reply that it changed nothing,
  and puts back anything it did change.
- **Asks**: each change is a card for you to keep or undo.

Your own agents go in `~/.relay/agents/` (every project) or `<project>/.relay/agents/` (that project only).

## Planning and building

A plan lives in your project's `.relay` folder, so it is yours to read and edit:

- `.relay/roadmap.md`: the milestones.
- `.relay/milestones/<id>/roadmap.md`: a milestone's slices, in order, each line like
  `- [ ] `02-name.md` Title (depends: `01-other.md` | lanes: src/parser/**)`.
- `.relay/milestones/<id>/<slice>.md`: a slice's spec, ending with an **Acceptance** list of what done means.

From the **Plan** tab:

1. **Plan a roadmap with Lead**, or **Plan this milestone**: the agent in charge writes it with you.
2. **Agree** a slice's spec: agents build exactly what an agreed spec says. A spec changed after it was agreed asks
   to be agreed again.
3. **Build** a slice. It is built, Relay runs your tests, reviewers check it item by item against the spec's
   acceptance list, and a job report is written to `.relay/reports/`.
4. When it is built and checked, its work is added to your project, and the slice is ticked in its milestone's list.

A slice that needs another first is locked until that one is done. In a project that is in git, slices that do not
change the same files (their `lanes` do not meet) can be built at the same time, each in its own copy of the
project, with **Build all that are ready**. Their work is added to your project one at a time: each is combined with
what came before and tested again first, and a clash stops with nothing lost.

Relay runs your tests itself. It finds the command from your project's files; if it cannot, the Plan tab says so,
and **Set the test command** saves it in `.relay/rules.md` (`check-command: npm test`). Relay asks you before it
first runs a command.

## Workflows

A workflow is a set of stages Relay runs in order, each by one agent, with a gate between them: you, a reviewer's
verdict, a command that must pass, or a yes before a stage that costs money. Relay comes with `/feature`, `/bugfix`,
`/research`, `/pr`, `/release` and others; yours go in `~/.relay/workflows/` or `<project>/.relay/workflows/`. Type
`/` in a chat to start one. A workflow cut off by the window closing carries on when it is back.

## Knowledge

A knowledge topic is a folder of notes about one part of your project, in `<project>/.relay/knowledge/<topic>/`
(or `~/.relay/knowledge/` for every project). Relay gives a topic to an agent when its task touches what the topic
covers, and only once. It keeps topics up to date by itself: a quick check when something they point to changes,
and deep research now and then when a lot has. Agents can suggest notes and new topics; they wait in the Knowledge
tab for your yes or no.

## Settings

Search for **Relay** in VS Code's settings. The ones you are most likely to change:

| Setting | Default | What it does |
| --- | --- | --- |
| `relay.agents` | Claude Code, Antigravity | The AI tools Relay runs agents on. Easier to change from the Subscriptions tab. |
| `relay.permissions` | `auto` | Whether agents act without asking you first. |
| `relay.continueAfterRestart` | on | After the window closes mid-work, carry on by itself when it is back. |
| `relay.fallbacks.switchAtPercent` | 95 | Switch an agent to its next fallback when its allowance is this full. |
| `relay.plan.buildAtOnce` | 3 | How many slices may be built at the same time. |
| `relay.plan.addWhenChecked` | on | Add a slice's work to your project when it is built and checked. |
| `relay.plan.tickWhenDone` | on | Tick a slice in its milestone's list when its work is in your project. |
| `relay.chats.doneAfterDays` | 3 | Mark a quiet chat done after this many days. 0: never. |
| `relay.knowledge.upkeep` | `automatic` | How far Relay goes by itself in keeping knowledge up to date. |

## Your data

- Chats, jobs and settings are kept in VS Code's storage for each workspace. Plans, specs, reports and knowledge
  are plain files in your project's `.relay` folder.
- Relay sends nothing anywhere of its own. Your AI tools talk to their own services, as they do without Relay.
- Relay's log (the **Relay** output channel) holds ids, counts, states and file paths, never what you or an agent
  wrote. If a Relay screen breaks, it says so and the log records where, without any of your text.
- Relay watches itself for signs of bugs: work stuck in a running state, an agent silent mid-reply, jobs never
  closed, copies of your project or processes left behind, screens that break or are slow, warnings that keep
  coming back. What it finds shows on the Dashboard and is kept on this computer as ids, counts and times.
  **Copy report** puts it on the clipboard for you to paste into an issue; nothing is sent by Relay.
  `relay.health.watch` turns it off.

## Install

Relay is installed from a `.vsix` like any extension:

```sh
npm install
npx vsce package
code --install-extension relay-*.vsix
```

## Working on Relay

`scripts/dev-window.sh [folder]` opens a development window that uses `~/.relay-dev`, not your real `~/.relay`.
After a rebuild (`npm run compile`), reload only that window.

- `npm test`: the full check (type checks, lint, the engine's tests in plain Node, and a small suite in VS Code).
- `npm run test:soak`: a long run of 36 builds cut off by restarts at awkward moments, checked for anything stuck,
  doubled or lost.
- `npm run inspect`: a read-only summary of a workspace's Relay store (ids, states and counts, never content).

## Credits

Relay grew from [Pannapat Chirathanyanon's chat extension](https://github.com/aminballoon/vscode-acp), itself a fork
of [Jun Han's client extension](https://github.com/formulahendry/vscode-acp), both MIT; their licence is kept in
`LICENSE`.
