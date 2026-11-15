<p align="center"><img src="resources/icon.png" width="96" alt="Relay logo"></p>

# Relay

Your own agent team in VS Code's Chat view. Agents from different providers (Claude Code, Antigravity, or any agent
that speaks the [Agent Client Protocol](https://agentclientprotocol.com/)) hand work to each other like runners
passing a baton, each on your own subscription: no API keys.

```
You ──► Lead (Claude · Fable)
          ├─ handoff → Coder    (Claude · Opus)                   edits, with Keep/Undo
          └─ handoff → Reviewer (Antigravity · Gemini 4 Carbon)   read-only review
```

## Agents

An agent is a Markdown file in `~/.relay/agents/` (every project) or `<project>/.relay/agents/` (that project; wins
on equal names):

```markdown
---
name: Reviewer
description: Reviews a change for bugs and rule breaks
agent: Antigravity            # an entry of the relay.agents setting
model: gemini-4-carbon        # a model that agent offers
effort: high
fallbacks: [gemini-4-argon]   # tried in order when a hand-off hits a usage limit
handoffs: []                  # agents this one may hand work to
native-subagents: false       # optional: no subagents of its runner's own (Claude Code's Agent tool)
---
You review diffs for bugs...
```

Agent files show in the chat's **Agent** picker. An agent with `handoffs:` gets a `handoff` tool: the target agent's
work appears in the same chat as a collapsible block, and its final message, the files it changed and its status go
back to the caller. A second hand-off to the same agent continues its earlier session.

Runners can also start subagents of their own (Claude Code's Explore, Plan, …). Relay shows each as its own block in
the chat ("Explore · … · Claude Code's own") and as a sub-row under its agent in the team panel. Set
`native-subagents: false` to keep an agent to the team's hand-offs (Relay disallows Claude Code's Agent tool for it).

The providers themselves are set in VS Code settings:

```jsonc
"relay.agents": {
  "Claude Code": { "command": "npx", "args": ["@agentclientprotocol/claude-agent-acp@latest"] },
  "Antigravity": { "command": "agy", "args": ["acp"] }
}
```

## Install

Relay uses VS Code's proposed chat APIs, so it is installed from a `.vsix`, not the Marketplace.

```sh
npm install
npm run setup     # builds the .vsix, installs it, enables the proposed APIs in argv.json
```

`argv.json` is read at startup, so the first install needs one VS Code restart. To work on Relay without restarting,
open a development window instead (other windows keep running):

```sh
code --new-window --extensionDevelopmentPath="$PWD" --enable-proposed-api=shepless.relay <some folder>
```

After a rebuild (`npm run compile`), reload only that window. Keep `"update.mode": "manual"`: a VS Code update can
change the proposed APIs, and `src/chat/proposed.ts` is the one file to fix when it does.

## Credits

Relay grew from [Pannapat Chirathanyanon's chat extension](https://github.com/aminballoon/vscode-acp), itself a fork
of [Jun Han's client extension](https://github.com/formulahendry/vscode-acp), both MIT; their licence is kept in
`LICENSE`.
Relay sends no telemetry.
