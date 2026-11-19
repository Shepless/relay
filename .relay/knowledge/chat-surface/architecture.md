# The chat: files and flows

Relay's chat is its own: a React view in an editor tab, drawn from the session journal. It does not use VS Code's chat participant or any proposed API.

## Files

| File | What it does |
| --- | --- |
| `src/shared/contracts/journal.ts`, `items.ts` | The shapes of sessions, turns and items, and what each item kind carries |
| `src/runtime/store/JournalStore.ts` | Sessions, turns, items (upsert by id), drafts, restart recovery |
| `src/runtime/sessions/SessionManager.ts` | Turn queue, stop, questions, resume, idle retirement, the summary item |
| `src/runtime/acp/timeline/Timeline.ts` | Runner updates to items: one item per run of message chunks, one per tool call id |
| `src/runtime/acp/requests/PermissionRequests.ts` | A runner's permission request becomes a `question` item |
| `src/runtime/changes/Changes.ts` | Git snapshots; per-turn `edits` items; keep and undo per file |
| `src/host/chatPanels.ts` | Webview panels, the bridge, the diff's left side (`relay-base:` documents), panel restore |
| `webview/app/chat/model.ts` | Pure: groups items into turn blocks, works out the composer's status |
| `webview/app/chat/Items.tsx`, `Composer.tsx`, `ChatView.tsx` | The view |
| `webview/app/Markdown.tsx` | Markdown as React elements from marked's tokens; no HTML is ever injected |

## Rules that hold

- **The view keeps no truth.** `ChatView` renders the answer to `session.transcript` and asks again when a change event names its session. A hidden, reloaded or restored tab rebuilds from the query. Only the draft is the view's own, and it is saved to the store on change.
- **One tool call id is one item.** The call and every update merge into `tool:<callId>`; its `revision` goes up.
- **Every turn is recorded**, whatever started it: `source` is `user`, `mail`, `dispatch` or `system`. A mail turn is drawn with its sender.
- **A turn ends once.** A user stop is `stopped`, not a failure, and logs no warning. After a restart a running turn is `interrupted`; nothing is resumed without the user.
- **Queue.** A message sent mid-turn is a `queued` turn, visible at once. A stop holds the queue until the user sends something or presses Continue.
- **Questions, not dialogs.** A permission request or `ask_user` is a `question` item and the session shows as `needs_user`. A question asked through a tool (`origin: runtime`) outlives its turn.
- **Summary.** The answer's closing "Requested → Done" block is lifted into a `summary` item (`src/shared/summary.ts`), always drawn whole.
- **Edits.** A snapshot is taken before and after each turn; the difference is the turn's `edits` item. Pending changes are the diff between the session's base snapshot and now. Keep moves the base for one file; Undo restores one file from the base. Only a path inside the session's folder can be kept or undone; a path outside is drawn as a plain reference.
- **Preamble once.** House rules, the agent's instructions, the tools note and the knowledge index go with the first turn only, and again only when a resumed runner starts without the earlier conversation (the transcript then says so).

## Not rebuilt yet

Slash commands and skills in the composer, mermaid diagrams, the side question pane, chat import, and the model and quota pickers beyond the options a runner reports.
