<p align="center"><img src="resources/icon.png" width="96" alt="Relay logo"></p>

# Relay

Your own agent team in VS Code, with a chat of its own. Agents from different providers (Claude Code, Antigravity,
Codex, or any agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com/)) give work to each
other, each on your own subscription: no API keys.

```
You ──► Lead (Claude · Fable)            starts workers, ends its turn, is woken by their reports
          ├─ task → Coder    (Claude · Opus)                   builds in the run's own git worktree
          └─ task → Reviewer (Antigravity · Gemini 4 Carbon)   reviews what Relay's own check passed
```

Relay is an ordinary VS Code extension: no proposed APIs, no start-up flags, no daemon, no cloud service, no
telemetry. Open the **Relay** side bar for the board, or run **Relay: New Chat**.

## Agents

An agent is a Markdown file in `~/.relay/agents/` (every project) or `<project>/.relay/agents/` (that project; wins
on equal names):

```markdown
---
name: Reviewer
description: Reviews a change for bugs and rule breaks
agent: Antigravity # an entry of the relay.agents setting
model: gemini-4-carbon # a model that agent offers
effort: high
fallbacks: [gemini-4-argon] # tried in order when a hand-off hits a usage limit
handoffs: [] # agents this one may hand work to
native-subagents: false # optional: no subagents of its runner's own (Claude Code's Agent tool)
---

You review diffs for bugs...
```

Pick an agent when you start a chat. Any agent can coordinate others with Relay's tools, which never wait for
another agent's work:

- `run_create`, `task_create`, `worker_start`: give self-contained tasks to other agents. The call returns at once,
  the coordinator ends its turn, and each worker's report arrives as a message that starts the coordinator's next
  turn. A worker reports exactly once (`report_done`); one that ends without reporting raises an escalation.
- `ask`, `ask_user`, `gate_create`: questions and decisions. They return at once too; the answer arrives as a message.
  Anything that needs you shows as a card in the chat and under **Needs you** on the board. There are no dialogs.

A worker's activity appears in the coordinator's chat under the turn that started it, with its state, its last
result and a link to its own chat. Set `native-subagents: false` to keep an agent off its runner's own subagents.

The providers themselves are set in VS Code settings:

```jsonc
"relay.agents": {
  "Claude Code": { "command": "npx", "args": ["@agentclientprotocol/claude-agent-acp@latest"] },
  "Antigravity": { "command": "agy", "args": ["acp"] }
}
```

## Knowledge Packs

A Knowledge Pack is a folder of Markdown notes about one subject, in `~/.relay/knowledge/<pack>/` or
`<project>/.relay/knowledge/<pack>/`. Its `README.md` front matter can raise the effort for work in that subject
(`min-effort: high`) or require a reviewer for changes under the paths it covers (`require-review: [Security]`
with `include:`). A session is told about the packs that concern it once, as a short index in its first turn; an
agent reads a pack in full with `knowledge_get` when its task touches it, and a pack's text is sent to a session at
most once per content.

## Runs, checks and review

- **A git worktree per run.** A run that changes code works in its own worktree and branch, so two runs never see
  each other's files. `.relay/worktrees.json` says what makes a fresh worktree usable:
  `{ "link": ["node_modules"], "copy": [".env"], "setup": "npm ci" }`. What a run changed is its worktree's diff;
  from the run's view you merge it into your checkout or remove it. A folder outside git is worked in place, with a
  warning.
- **`review_loop_start`** builds, has Relay itself run the project check (`check-command:` in `.relay/rules.md`, else
  detected from the project), then has the reviewers review in parallel. A failed check or a finding goes back to the
  same builder. A fix round that changes nothing stops the loop instead of using up its rounds.
- **Evidence is tied to the files.** A check result and a review verdict count only for the state of the files they
  were made on. The loop's verdict, the board and the run's receipt in `.relay/reports/` all read the same rows.
- **Your changes, your call.** A chat lists the files its agent changed; each opens in VS Code's diff editor against
  where the chat started, with Keep and Undo per file. Leave line notes with the + in the gutter and send them to the
  agent in one message (**Relay: Send Diff Notes to Agent**).
- **Roadmap slices.** **Relay: Start a Roadmap Slice** opens a coordinator's chat with a run for the slice's spec. A
  slice that was tried before is started with a pointer to what failed last time.

## Install

Relay is installed from a `.vsix` like any extension:

```sh
npm install
npx vsce package
code --install-extension relay-*.vsix
```

To work on Relay itself, open a development window (your other windows keep running, and it uses `~/.relay-dev`,
not your real `~/.relay`):

```sh
scripts/dev-window.sh [folder]
```

After a rebuild (`npm run compile`), reload only that window. `npm test` runs the engine's tests in plain Node and a
small suite in a VS Code extension host. `npm run inspect` prints a read-only summary of a workspace's Relay store
(ids, states and counts, never conversation content).

## Credits

Relay grew from [Pannapat Chirathanyanon's chat extension](https://github.com/aminballoon/vscode-acp), itself a fork
of [Jun Han's client extension](https://github.com/formulahendry/vscode-acp), both MIT; their licence is kept in
`LICENSE`.
Relay sends no telemetry.
