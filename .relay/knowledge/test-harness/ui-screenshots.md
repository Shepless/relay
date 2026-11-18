---
verified: 2026-11-18
---

# The UI screenshot runner

Read 2026-11-17 at v0.3.0. `npm run test:ui` is `zsh scripts/ui-screenshots.sh`. macOS only.

## What it does

1. Clears `.vscode-test/screenshots/`, builds `scripts/winid.swift` to `.vscode-test/winid` on first use, compiles the extension and the tests.
2. Starts `npx vscode-test --label ${UI_LABEL:-ui}` in the background, log in `.vscode-test/screenshots/ui.log`.
3. Every 0.5 s: prints Mocha pass / fail lines, a heartbeat every 30 s, and kills the run with exit 124 after `UI_TIMEOUT` seconds (default 600).
4. Screenshots by signal file: a test's `shot(name)` writes `<name>.req` and waits up to 15 s for `<name>.png` or `<name>.skip`. The script finds the window by title (`$UI_WINDOW`, then `RELAY-UI-TEST`, then `Extension Development Host] ws`), captures only that window, or writes `.skip` when it cannot (`scripts/ui-screenshots.sh:46`).

## Needs

- Screen Recording permission for the app that runs the script, and the test window on screen. Without them tests still pass: the shot is skipped.
- `UI_SHOTS=0` turns screenshots off (use it when only pass / fail matters; it is much faster to reason about).
- Screenshots land in `.vscode-test/screenshots/*.png`. Look at them: they are the evidence for a UI change.

## History worth knowing

- Before commit `41b106f`, an unanswered `.req` made every `shot()` wait its full 15 s: about 6 of `ui-teamwork`'s 8 minutes. Any new capture path must always answer with `.png` or `.skip`.
- The same commit replaced fixed 1200 ms sleeps before submitting a chat with `src/chat/OpenChatAndSend.ts`, which waits for the chat tab and falls back to the clipboard instead of submitting into the wrong chat.
- Commit `60ceb99`: the agent editor test used to read the user's real `~/.relay/agents`; tests now use only `$RELAY_HOME`.
