# Webviews: one application

Every Relay surface is the same React bundle, `dist/app/app.js` with `dist/app/app.css`, built from `webview/app/` and routed by what the host boots it with (`src/shared/contracts/appBoot.ts`): `chat` (an editor tab per chat), `board` (the side bar view `relay.board`), `run` and `settings` (editor tabs).

## How a view talks

- `webview/app/bridge.ts` posts `{ type: 'request', id, name, params }` and gets `{ type: 'response', id, response }`; the host also pushes `{ type: 'changes', events }`. Every message is validated against `src/shared/contracts/webviewProtocol.ts` on both sides.
- A request named in `runtimeApi.ts` is passed to `runtime.request`. A request named `host.*` is answered by the host itself: open a file, open a diff, open another chat or a run, search file names.
- Change events carry ids only. A view decides from them whether to ask again; `useLive` (in `board/BoardView.tsx`) and `ChatView` do this at most once per frame.

## Conventions

- Content security policy: `default-src 'none'`; one nonce'd script; styles, fonts and images only from the extension (images also `data:` for pasted pictures). No remote content, no inline styles, no injected HTML.
- Colour comes from VS Code theme variables only. Sizes come from the two small scales at the top of `webview/app/app.css` (`--t-*`, `--s-*`); nothing else sets a font size or a gap. Code uses the editor's font settings.
- Long transcripts: each turn block has `content-visibility: auto`, so off-screen turns are not laid out or painted.
- A destructive action started by the user (removing a worktree with unmerged work) is confirmed in the page with a second button, never with a dialog.
- Component tests render to static markup in Node from fixed journal fixtures (`webview/app/chat/chat.test.tsx`); they are compiled by `webview/tsconfig.test.json`.
