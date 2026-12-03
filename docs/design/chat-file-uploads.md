# Design: Question-Card & Chat File Uploads

**Status:** Reviewed & Ready for Implementation (single cohesive release)  
**Scope:** Headless Relay Server (`src/server/*`), Runtime & Agent Orchestration (`src/runtime/*`, `src/shared/contracts/*`), Web & Electron UI (`webview/app/*`).

---

## 1. Problem & Goals

When Relay runs headless on a remote server (`https://relay.shepless.uk`), agents cannot access files sitting on the owner's Mac or phone. Whenever Lead or a worker asks for private files—such as `.env`, `.secrets/*`, an `.apk`, compiled `.so` artifacts, a database dump, or large sample media—the owner currently has to drop to a terminal and manually run `tar` + `ssh` + `incus file push`.

Meanwhile:
- **`ask_user` question cards** (`webview/app/shell/Questions.tsx`, `webview/app/chat/Deck.tsx`, `webview/app/chat/Exchange.tsx`) have **no file upload capability at all**.
- **Chat Composer** (`webview/app/chat/Composer.tsx`) reads files into browser RAM as base64 over WebSocket JSON, which fails on large binaries (OOM / WebSocket frame caps / Cloudflare's 100 MiB HTTP body limit) and has no streaming progress or cancellation.

### Goals
1. **Simple & obvious UX:** Answer any agent question by uploading one or more files directly on the question card (click **Upload files…** or drag-and-drop), optionally with a note or choice—plus seamless large-file upload in the chat composer and New Chat (`Start`).
2. **Handles tiny secrets to huge binaries cleanly:** Works identically for a 32-byte `.secrets/native_routing_suffix` file and a 500 MiB `.apk` or database dump, sailing cleanly under Cloudflare's 100 MiB proxy limit and 100 s timeout even on slow mobile/hotel uplinks, with constant O(1) memory on browser and server.
3. **Safe by default:** Files land in strict `0600` per-project staging outside the git working tree (`<projectHome>/uploads/<uploadId>/<safeName>`); never auto-committed, never auto-inlined into LLM context, never logged, protected against path traversal, symlinks, shell/option injection, cross-project spoofing, disk exhaustion, and CSRF.
4. **Works cleanly with read-only Lead & Antigravity:** Agents receive verified server paths, sizes, and SHA-256 hashes immediately, have workspace-read visibility into `<projectHome>/uploads` for text files, and can safely move/wire secrets or binaries into the repo via Relay's existing `command_run` confirmation card.
5. **Zero architectural regressions:** `src/server/*` stays 100% free of `node:sqlite`; all UI uses `webview/app/kit/*` primitives and passes `webview/app/kit/kit.test.ts`; `leadParity.test.ts` stays green.

---

## 2. User Experience & UI Design

### 2.1 Question Cards (`Questions.tsx`, `Exchange.tsx`, `Deck.tsx`)

Upload controls are shown **only on `ownQuestion` cards** (`ask_user` questions—never on runner permission prompts, decision gates, consent cards, or `ownerGo` confirmation cards).

1. **Explicit upload question (`ask_user` with `upload` hint):**
   - When an agent calls `ask_user` with `upload: { label?, accept?, multiple?, hint? }`, the question card renders a first-class upload area right alongside any choices (e.g., *"Upload files…"* + *"Start without TikTok for now"*):
     - A clean kit-styled dropzone/button (**Upload files…** or custom `upload.label`) supporting multi-file picker (`multiple: true` by default) and drag-and-drop.
     - Optional `hint` line (e.g., *"Drop `.secrets/*`, `.so` artifacts, or `.apk` files here"*), plus a subtle 1-line tip inside explicit dropzones (*"Tip: press ⌘⇧. in macOS Finder to show dotfiles like `.env`, or drag them here"*).
     - **Dotfile/extensionless file picker safety:** Omit the DOM `accept` attribute on `<input type="file">` whenever `upload.accept` is unset or includes dotfiles/non-standard extensions (display `accept` in the hint text instead), so macOS Finder and iOS Safari never grey out `.env` or extensionless files like `native_routing_suffix`.

2. **Universal fallback on EVERY `ownQuestion` (choice or free-text):**
   - Even if an agent forgets to pass `upload`, every open `ownQuestion` reply area (`OneAsked` in `Questions.tsx`, inline `Ask` in `Exchange.tsx`, and every step of `Deck.tsx` / `DeckAsked`) includes:
     - A compact quiet **Attach files** button beside the reply input.
     - Drag-and-drop scoped strictly to open reply surfaces (never on collapsed `QuestionCard` buttons in the Home sidebar!), calling `e.stopPropagation()` inside `QuestionDrawer` so drops never leak through to `Composer` behind the slide-over.
   - Add a window-level fallback `dragover`/`drop` `preventDefault()` in web mode so a mis-aimed file drop on the chat canvas never navigates the browser tab away and disconnects the WebSocket.
   - Once ≥1 file finishes uploading, **Send** becomes enabled even if the text box is blank (files-only answer `{ text: '', files }`).

3. **Choice Click & `1–9` Keyboard Shortcut Rules (Zero Accidental Drops/Half-Uploads):**
   - **While any file is uploading (`uploading > 0`):** Disable **Send**, disable choice buttons, and ignore `1–9` shortcuts (button reads `Uploading… 68%`) so a user cannot submit half-uploaded files.
   - **When ≥1 file is ready on a single question (`OneAsked` / inline `Ask`):** Clicking a choice option (or pressing `1–9`) submits `{ optionId, files }` so ready attachments are delivered together with the choice rather than silently dropped.
   - **Multi-question Deck (`Deck.tsx` & `DeckAsked` in `Questions.tsx`):**
     - `DeckAnswer` extends `{ optionId: string; files?: UploadedFileRef[] } | { text: string; files?: UploadedFileRef[] }` (no extra union branch—preserving `'text' in answer` narrowing everywhere).
     - `deckPick()` and `deckNext()` preserve already-attached `files` when picking an option or stepping forward/back with empty text.
     - Show **Next** (not **Skip**) whenever `files.length > 0`.
     - `answerSaid()` / `saidOf()` renders concise summaries on the review step (e.g., `2 files`, `Option A · 2 files`, or `"Here are the secrets" · 3 files`) instead of `Skipped`.

4. **Upload Queue, Progress & Lifecycle (`<UploadTray />`):**
   - Built strictly from kit primitives: `<Bar value={loaded} of={total} says={...} />`, `<Button variant="quiet" size="sm">`, `<Chip>`.
   - Per-file states:
     - **Uploading:** filename, formatted size (`184.2 MB`), live `<Bar />` + percentage, **Cancel** (`×`) aborts XHR via `AbortController` and calls `DELETE /api/uploads/:uploadId`.
     - **Ready:** filename, formatted size, subtle done indicator, **Remove** (`×`) calls `DELETE /api/uploads/:uploadId?projectId=<id>`.
     - **Failed:** filename, plain-English reason (*"Network interrupted — retry"* / *"Exceeds 2 GiB limit"* / *"Not enough free disk space"*), **Retry** and **Remove**.
   - **Critical drawer-close / `KEPT` lifecycle rule:**
     - Closing `QuestionDrawer` unmounts `DeckAsked` while `KEPT` preserves answers across navigation.
     - Therefore, **unmount aborts + deletes ONLY in-flight (`uploading`) uploads—NEVER `ready` uploads!**
     - `ready` uploads are deleted ONLY on explicit user **Remove (`×`)**, question **Dismiss**, or automatic 14-day TTL.
     - When `projectId` changes inside `useFileUploads(projectId)`, immediately abort in-flight uploads and reset local hook state so Project A files can never leak into Project B.

### 2.2 Chat Composer & New Chat (`Composer.tsx` & `ChatView.tsx` `Start`)

- Gate browser chunked upload on the existing `hostCapabilities().usesBrowserFileUpload` capability (`webview/app/hostCapabilities.ts:13`, no duplicate capability flag needed).
- When `usesBrowserFileUpload` is true (Web / Remote mode):
  - **Small images (`<= 2 MiB`, `image/*`):** continue inline base64 `images` for instant multimodal thumbnails.
  - **All other files (`.env`, `.secrets/*`, `.apk`, `.so`, `.sql`, archives, text/logs, or images `> 2 MiB`):** stream via `useFileUploads(projectId)` with `<UploadTray />` in the composer footer, then pass `files` to `session.send` / `session.start` / `session.interrupt`.
  - On `send()`, `attached.clear()` must **not** call `DELETE /api/uploads/:uploadId` (the server needs the staged files, and `Composer.tsx:240-256` restores `kept.files` if `session.send` fails!).
- In Local Electron mode (`usesBrowserFileUpload === false`): retains existing native `pickFiles()` local zero-copy paths unchanged.

### 2.3 Historical Chat Pills & Upload Management (`Settings › General`)

- **Chat bubbles & answered questions (`Exchange.tsx`):** render uploaded files as compact pills (`name` + formatted size).
  - Non-previewable binaries (`.apk`, `.so`, `.db`, `.tar.gz`, etc.) show file metadata (name, size, SHA-256 prefix) instead of attempting to open as text in Relay's Viewer.
  - Allowlist `<projectHome>/uploads/` in `src/app/main/relayFile.ts` (still behind CF Access + sandbox CSP) for safe preview of text/image/PDF uploads, with a friendly `whereOf` label in `src/plan/viewerFiles.ts`; if a file was deleted or expired, degrade gracefully with *"No longer staged on server"*.
- **Settings cleanup (`webview/app/shell/Sections.tsx`):** add a compact **Staged uploads** section inside `Settings › General` (shown when `hostCapabilities().usesBrowserFileUpload && Boolean(projectId)`, avoiding a new Settings tab) listing files in `<projectHome>/uploads/` with name, size, age, **Delete**, and **Clear all**.

### 2.4 Kit CSS Compliance
- All new rules in `webview/app/app.css` strictly use `--k-*` tokens (`var(--k-r-*)`, `var(--k-t-*)`, `var(--k-line)`, `var(--k-dim)`) and forbid `kit.test.ts` suffixes (`-box`, `-card`, `-panel`, `-badge`, `-chip`, `-pill`, `-tag`, `-btn`, `-button`, `-tab`, `-label`, `-fold`, `-spin`, `-ring`). Use `.rl-up-*` (`.rl-up-zone`, `.rl-up-drop`, `.rl-up-list`, `.rl-up-row`, `.rl-up-meta`, `.rl-up-actions`).

---

## 3. Architecture & Streaming Upload Protocol

### 3.1 Design Principles
- **Zero file bytes over WebSocket:** WebSocket carries only compact JSON metadata (`uploadId`, `path`, `name`, `size`, `sha256`).
- **Zero `node:sqlite` in `src/server/*`:** Standalone `src/server/uploads.ts` wired into `src/server/apiRoutes.ts`, using only `node:fs`, `node:path`, `node:crypto`, `node:stream/promises`, and `ctx.projectHome(projectId)` / `ctx.listProjects()`.
- **Cloudflare-safe `8 MiB` raw binary chunks:**
  - `8 MiB` stays 12x below Cloudflare Free's 100 MiB proxy limit AND completes in ~32–65 s even on slow 1–2 Mbps mobile/hotel uplinks (avoiding Cloudflare's 100 s `524` timeout that `16 MiB` can hit on 1 Mbps connections).
  - HTTP/2 multiplexing makes the extra requests negligible on fast links while halving concurrent server buffer/IO pressure.
- **Constant O(1) RAM:**
  - **Browser:** `file.slice(offset, offset + chunkSize)` per chunk; drops the `File` object reference as soon as `status === 'ready'` so browser file handles are GC'd.
  - **Server:** streams `req` directly to disk at exact byte offset `index * chunkSize` via a dedicated chunk write stream (no `Buffer.concat` of whole files).

### 3.2 Per-Session State Machine & Concurrency Safety (`src/server/uploads.ts`)

Every active staging upload has an explicit in-memory state record:
```ts
interface StagingUpload {
  uploadId: string;
  projectId: string;
  safeName: string;
  expectedSize: number;
  mimeType: string;
  chunkSize: number;
  totalChunks: number;
  partPath: string;
  state: 'staging' | 'completing' | 'aborted';
  receivedChunks: Set<number>;
  activeChunks: Map<number, AbortController>;
  createdAt: number;
}
```
- **Locking & race elimination:**
  - `PUT /chunk?index=n`: rejects `409 Conflict` if `state !== 'staging'` or `activeChunks.has(index)`. Removes `index` from `receivedChunks` BEFORE writing (so a truncated retry can never leave a stale "received" mark), registers `activeChunks.set(index, ac)`, streams exact expected bytes to offset `index * chunkSize`, flushes & closes the fd, and ONLY then adds `index` to `receivedChunks`.
  - `POST /complete`: rejects `409 Conflict` if `state !== 'staging'` or `activeChunks.size > 0` or `receivedChunks.size !== totalChunks`. Synchronously flips `state = 'completing'` BEFORE running async streaming SHA-256 (`pipeline(fs.createReadStream(partPath), crypto.createHash('sha256'))`) and atomic `renameSync`.
  - `DELETE`: flips `state = 'aborted'` synchronously, aborts/destroys all `activeChunks`, waits/unlinks `.part` once streams close, and removes completed directory if present.
- **Server-wide concurrency cap:** Cap simultaneous in-flight chunk streams server-wide at **12** (returning `429 Too Many Requests` with `Retry-After: 2`, which the client retries automatically).
- **Oversized chunk handling:** Check `Content-Length` header up front (rejecting `413`/`400` before opening the file). If a chunked-encoding stream exceeds expected chunk length mid-flight, pause `req`, send `413` with `Connection: close`, and end cleanly (avoiding abrupt `req.destroy()` resets that Cloudflare turns into `502`).

### 3.3 HTTP API Endpoints (`src/server/apiRoutes.ts`)

**Every endpoint** validates `projectId` against `ctx.listProjects()` (never passing an unvalidated `projectId` to `projectHome(id)`!), and **all four mutating endpoints** (`init`, `chunk`, `complete`, `delete`) explicitly enforce `req.headers['x-relay-action'] === '1'`.

1. **`POST /api/uploads/init`** (`X-Relay-Action: 1`)
   - Body: `{ projectId, name, size, mimeType? }`
   - Validates: `projectId ∈ ctx.listProjects()`, sanitized `safeName` non-empty, `0 <= size <= MAX_UPLOAD_BYTES` (**2 GiB**, `RELAY_MAX_UPLOAD_MB`), per-project quota (**5 GiB** including **both** completed on-disk bytes AND `reservedBytes` of all active `staging`/`completing` sessions for that project!), and disk free-space floor (`fs.mkdirSync(uploadsRoot, { recursive: true, mode: 0o700 })` first, then `fs.statfsSync(uploadsRoot, { bigint: true })` checking `bavail * bsize >= BigInt(size + reservedTotal) + 1 GiB`, failing fast with `507 Insufficient Storage`; gracefully logs a warning on `ENOSYS`).
   - Allows `size === 0` (`totalChunks = 0`, client proceeds straight to `/complete`).
   - Returns `201`: `{ ok: true, uploadId, name: safeName, chunkSize: 8388608, totalChunks }`.

2. **`PUT /api/uploads/:uploadId/chunk?projectId=<id>&index=<n>`** (`X-Relay-Action: 1`, `Content-Type: application/octet-stream`)
   - Validates: `projectId ∈ ctx.listProjects()`, `session.projectId === projectId`, `state === 'staging'`, `0 <= index < totalChunks`, `!activeChunks.has(index)`.
   - Writes raw binary stream to `partPath` at offset `index * chunkSize` with exact expected byte-length check (`index === totalChunks - 1 ? expectedSize - index * chunkSize : chunkSize`).
   - Returns `200`: `{ ok: true, uploadId, index, bytesWritten }`.

3. **`POST /api/uploads/:uploadId/complete?projectId=<id>`** (`X-Relay-Action: 1`)
   - Validates: `projectId ∈ ctx.listProjects()`, `session.projectId === projectId`, `state === 'staging'`, `activeChunks.size === 0`, all chunks received, `statSync(partPath).size === expectedSize`.
   - Computes streaming SHA-256, creates `<projectHome>/uploads/<uploadId>/` (`0o700`), atomically renames `.part` → `<safeName>` (`0o600`), writes `.meta.json` (`0o600`).
   - Returns `200`: `{ ok: true, file: { uploadId, name, path, size, sha256, mimeType } }`.

4. **`DELETE /api/uploads/:uploadId?projectId=<id>`** (`X-Relay-Action: 1`)
   - Validates: `projectId ∈ ctx.listProjects()`, valid UUID `uploadId`.
   - If active staging session exists, asserts `session.projectId === projectId`, aborts active chunks, deletes `.part`.
   - Removes `<projectHome>/uploads/<uploadId>/` if present (`rmSync(..., { recursive: true, force: true })`). Idempotent `200 { ok: true }`.

5. **`GET /api/uploads?projectId=<id>`**
   - Validates: `projectId ∈ ctx.listProjects()`.
   - Lists completed uploads in `<projectHome>/uploads/` from `.meta.json` (newest first) + `totalBytes`.

### 3.4 Browser Upload Client (`webview/app/uploads.ts`)
- Reusable hook `useFileUploads(projectId: string | undefined)`:
  - Up to **2 files uploading concurrently**; chunks within each file uploaded sequentially.
  - Uses `XMLHttpRequest` per chunk with `xhr.upload.onprogress` for smooth byte-accurate progress and **`xhr.timeout = 90_000`** (`ontimeout` wired into retry).
  - Retries transient failures (`0`/network, `429`, `502`, `503`, `504`, timeout) up to **3 attempts** with backoff (`500 ms`, `1.5 s`, `3 s`).
  - Cleans up all XHR handlers and `AbortSignal` listeners in `finally`; releases `File` reference once `status === 'ready'`.

---

## 4. Contracts, Runtime & Agent Delivery

### 4.1 Shared Contracts (`src/shared/contracts/`)

1. **`src/shared/contracts/items.ts`:**
   - Add `uploadedFileRefSchema`:
     ```ts
     export const uploadedFileRefSchema = z.object({
       uploadId: z.string().min(1).optional(),
       path: z.string().min(1),
       name: z.string().min(1),
       size: z.number().int().nonnegative().optional(),
       sha256: z.string().min(1).optional(),
     });
     export type UploadedFileRef = z.infer<typeof uploadedFileRefSchema>;
     ```
   - Add `questionUploadSchema` (`{ label?, accept?, multiple?, hint? }`) to `questionPayloadSchema`.
   - Keep the **3-branch** `questionAnswerSchema` (no 4th branch to break narrowing):
     ```ts
     export const questionAnswerSchema = z.union([
       z.object({ optionId: z.string().min(1), files: z.array(uploadedFileRefSchema).max(20).optional() }),
       z.object({ text: z.string(), files: z.array(uploadedFileRefSchema).max(20).optional() }),
       z.object({ cancel: z.literal(true) }),
     ]);
     ```
     *(A files-only answer sends `{ text: '', files: [...] }`; `SessionManager.answer()` / `answerAll()` accept empty `text` whenever `files.length > 0`.)*

2. **`src/shared/contracts/runtimeApi.ts`:**
   - Use `uploadedFileRefSchema` for `files` on `session.send`, `session.start`, and `session.interrupt` (100% backwards-compatible with `{ path, name }`).

3. **`src/shared/contracts/dashboard.ts` & `src/runtime/board/dashboard.ts`:**
   - Add optional `upload: questionUploadSchema.optional()` to `needsYouSchema` and forward `item.payload.upload` in `buildDashboard()` so `QuestionDrawer` receives upload hints identically from Home, Project, and `/all`.

4. **`src/runtime/orchestration/tools.ts` (`ask_user`) & `resources/team-defaults/Lead.agent.md`:**
   - Add optional `upload` parameter to `ask_user` (`label`, `accept`, `multiple`, `hint`).
   - Add one additive sentence to `Lead.agent.md` (without modifying any existing sentences asserted by `src/plan/leadParity.test.ts:90-95`) teaching Lead to pass `upload` on `ask_user` whenever it needs private files, secrets, APKs, or artifacts from the owner.

### 4.2 Engine Plumbing & Agent Delivery (Zero Binary Auto-Inlining, Clean Chat Bubbles)

1. **Strict Engine-Side Validation across ALL 5 Entry Points (`src/runtime/Runtime.ts` / `SessionManager.ts`):**
   - Derive `projectHome = deps.storePath !== ':memory:' ? path.dirname(deps.storePath) : undefined` (same pattern as `Blobs` at `Runtime.ts:523`).
   - When `process.env.RELAY_SERVER_MODE === '1'`, validate **every** `file` in `files` across **all 5 RPCs** (`session.send`, `session.start`, `session.interrupt`, `session.answer`, `session.answers`) — **regardless of whether `uploadId` is present**:
     - `fs.lstatSync(file.path).isFile()` (rejects symlinks, FIFOs, directories).
     - `fs.realpathSync(file.path)` starts with `fs.realpathSync(uploadsRoot) + path.sep` (or `attachmentsRoot + path.sep` for `host.attach` folded pastes).
     - **Canonical metadata from disk:** when a file resolves under `uploads/<uploadId>/`, load `{ name, size, sha256 }` from `<projectHome>/uploads/<uploadId>/.meta.json` and overwrite client-supplied fields (preventing forged hashes/sizes or markdown injection via `name`).
   - In `SessionManager.answer()` / `answerAll()`: reject non-empty `files` on non-`ownQuestion` cards (runner permission prompts, gates, consents, `ownerGo`).

2. **Clean Separation of Chat UI vs. Agent Prompt (Fixing `resource_link` & `ANSWERED` Traps):**
   - In `SessionManager.record()` (`SessionManager.ts:1027`) and `interrupt()` (`SessionManager.ts:1081`): preserve full `{ uploadId, path, name, size, sha256 }` on `user_message.payload.files`.
   - In `SessionManager.showQuestion()` (`SessionManager.ts:1143`), `closeCard()` (`1303`), `answerTwins()` (`1325`), `deliverOwn()` (`1391`), `answeredInChat()` (`2626`), and `Orchestrator.ownAnswered()` / `wake()` (`Orchestrator.ts:754-765, 1209-1215`):
     - Forward `upload` when mirroring slice questions into Lead's chat (`showQuestion`).
     - Persist `files` onto the resolved question item and forward `files` through `OwnAnswer` → `Orchestrator.wake()` → `sessions.send(..., { files })`.
     - **Keep `user_message.payload.text` clean** (only the user's words / chosen option—never stuff raw server paths into `text`, so `webview/app/chat/model.ts:455` renders a crisp bubble + file pills!).
   - In `SessionManager.partsOf()` (`SessionManager.ts:234-240`):
     - **Staged uploads (`Boolean(file.uploadId)`):** emit **ONLY** a structured text metadata block:
       ```markdown
       Uploaded files (staged outside git, mode 0600):
       - `TikTok-46.2.3-stock.apk` (184.2 MB, sha256 `a1b2c3d4e5f6…`) — `/home/relay/.relay/projects/<id>/uploads/<uploadId>/TikTok-46.2.3-stock.apk`
       ```
       **Do NOT emit `{ type: 'file' }` / ACP `resource_link`** for staged uploads, guaranteeing ACP runners can never auto-fetch or inline a 200 MiB `.apk` or secret file into LLM context!
     - Legacy local Electron/VS Code attachments (without `uploadId`) retain existing `resource_link` behavior unchanged.

3. **Workspace Read Access for All Runners (Read-Only AND Writable):**
   - Before spawning an engine session, `fs.mkdirSync(uploadsDir, { recursive: true, mode: 0o700 })` so `<projectHome>/uploads` always exists.
   - Pass `--add-dir <uploadsDir>` unconditionally for non-internal Antigravity sessions in `Runtime.ts` (outside the `(readOnly || askOnly)` branch so `Coder` workers get access too!).
   - Include `uploadsDir` in `SessionManager`'s ACP `folders` (`SessionManager.ts:572` → `AcpAdapter.ts:145` `additionalDirectories`) so Claude Code and Codex can read text uploads uniformly.
   - Moving staged secrets/binaries into the repo (`.secrets/`, `.tiktok-native-artifacts/`) uses Lead's existing `command_run` confirmation card (1-click owner approval).

### 4.3 UI Plumbing Map (`projectId`, `upload`, `files`)
- Thread `projectId` explicitly through:
  - `Shell.tsx` → `ChatView` → `Composer`, `Start` (New Chat), `ExchangeActions` → inline `Ask` / `Deck`.
  - `Project.tsx` (`ActionCards`) and `AllHome.tsx` → `QuestionDrawer` (`question.project?.id ?? projectId`), guaranteeing `/all` uploads always target the card's own project!
- Extend `Needs.tsx` (`InboxRow.ask`, `DeckAsk`, `InboxActions`, `chatNeeds`), `acts.ts` (`inboxActs`), `shell/model.ts` (`QuestionAsk`), and `chat/Items.tsx` (`ItemActions`) to carry `upload` metadata and accept optional `files` on `pick`, `say`, and `send`.

---

## 5. Security, Storage & Cleanup

### 5.1 Strict POSIX-Safe Filename Sanitization
1. Strip directory prefix: `path.basename(raw.replace(/\\/g, '/'))`.
2. Reject NUL (`\0`), control chars (`0x00–0x1F`, `0x7F`), `.`, `..`, and reserved `.meta.json`.
3. Replace any character outside `[A-Za-z0-9._+-]` with `_` (eliminating POSIX shell metacharacters `` ` `` `$` `(` `)` `;` `&` `'` `"` `!` `#` `~` spaces so paths are safe in `command_run` and pass `readsOnly()`).
4. If the sanitized name starts with `-`, prefix with `_` (prevents CLI option injection like `-rf`).
5. Preserve leading `.` for dotfiles (`.env`, `.env.local`, `.npmrc`), and cap total length at 180 chars preserving extension.
6. Verify `path.resolve(uploadsRoot, uploadId, safeName).startsWith(uploadsRoot + path.sep)` and validate `uploadId` against strict UUID v4 regex.

### 5.2 Permissions, Handover & Cleanup
- `<projectHome>/uploads/` and `<uploadId>/`: mode `0o700`.
- `.part`, finalized files, `.meta.json`: mode `0o600`.
- `relay.log` logs only `{ uploadId, projectId, size, ok }` (never file contents).
- Handover (`src/server/handover.ts:196`) and DB backups (`scripts/server/app-updater.mjs:186`) already exclude `uploads/` (add regression test to lock this invariant).
- **Cleanup sweeper** (started in `src/server/server.ts`, timer `.unref()`'d and cleared in `close()`):
  - On boot + hourly: reap `.staging/*.part` older than **1 hour**; reap completed `<uploadId>/` dirs older than **14 days** (`RELAY_UPLOAD_TTL_DAYS`).
  - Cap active staging sessions server-wide at **64**.

---

## 6. Single-Release Implementation Plan (4 Clean Slices)

| Slice | Scope | Key Files |
|---|---|---|
| **S1 — Chunked Streaming Upload Engine & API** | `uploads.ts` state machine (`staging`/`completing`/`aborted`), `8 MiB` offset streaming, strict POSIX filename sanitizer, `reservedBytes` quota + `statfsSync({ bigint: true })` free-space guard, `projectId` + `X-Relay-Action: 1` validation on all routes, `.unref()`'d cleanup timer cleared on `close()`, streaming + concurrency + security tests. | `src/server/uploads.ts`, `src/server/apiRoutes.ts`, `src/server/server.ts`, `src/server/uploads.test.ts` |
| **S2 — Runtime, Tool & Multi-Runner Contracts** | `uploadedFileRefSchema`, 3-branch `questionAnswerSchema` (`files`), `needsYouSchema` + `buildDashboard`, `ask_user` `upload` param, `RELAY_SERVER_MODE` `realpathSync`+`lstatSync`+`.meta.json` validation across all 5 RPCs, reject `files` on non-`ownQuestion`, `partsOf()` metadata-only block (no `resource_link`), `showQuestion`/`answerTwins`/`deliverOwn`/`record`/`interrupt`/`answeredInChat`, `--add-dir` + `additionalDirectories` (with `mkdirSync`), `Lead.agent.md` additive sentence. | `src/shared/contracts/items.ts`, `src/shared/contracts/runtimeApi.ts`, `src/shared/contracts/dashboard.ts`, `src/runtime/board/dashboard.ts`, `src/runtime/orchestration/tools.ts`, `src/runtime/orchestration/Orchestrator.ts`, `src/runtime/sessions/SessionManager.ts`, `src/runtime/Runtime.ts`, `resources/team-defaults/Lead.agent.md` |
| **S3 — Shared Upload Client & Question-Card / Deck UI** | `webview/app/uploads.ts` (`useFileUploads` with `8 MiB` chunks, XHR byte progress, `90 s` timeout, 3x retry, cancel, unmount-only-aborts-inflight), `<UploadTray />` using kit `<Bar />`, `projectId` + `upload` + `files` plumbing across `Shell.tsx`, `Project.tsx`, `AllHome.tsx`, `Home.tsx`, `Needs.tsx`, `acts.ts`, `shell/model.ts`, `Items.tsx`, `ChatView.tsx`, `Questions.tsx`, `Deck.tsx`, `Exchange.tsx`, choice/`1–9` guards, kit-compliant `.rl-up-*` CSS + UI tests. | `webview/app/uploads.ts`, `webview/app/chat/UploadTray.tsx`, `webview/app/shell/Questions.tsx`, `webview/app/chat/Deck.tsx`, `webview/app/chat/Exchange.tsx`, `webview/app/next/Needs.tsx`, `webview/app/shell/acts.ts`, `webview/app/shell/model.ts`, `webview/app/shell/Project.tsx`, `webview/app/shell/Home.tsx`, `webview/app/shell/Shell.tsx`, `webview/app/chat/Items.tsx`, `webview/app/chat/ChatView.tsx`, `webview/app/app.css` |
| **S4 — Composer / New Chat Upgrade, Viewer Safety & Settings Cleanup** | Upgrade `Composer.tsx` & `Start` (`ChatView.tsx:998`) to stream non-image / >2 MiB files via `useFileUploads` (`usesBrowserFileUpload`), `relayFile.ts` + `viewerFiles.ts` handling for staged uploads & expired pills, **Staged uploads** section in `Settings › General` (`Sections.tsx`), handover-exclusion regression test + full end-to-end integration test. | `webview/app/chat/Composer.tsx`, `webview/app/shell/Sections.tsx`, `src/app/main/relayFile.ts`, `src/plan/viewerFiles.ts`, `src/test/relayServer.test.ts` |

---

## 7. Verification Criteria
1. **Security & concurrency tests:** `projectId` traversal on `DELETE`/`GET`, cross-project `uploadId` rejection, missing `X-Relay-Action` `403`, POSIX metacharacters & leading `-` sanitization, dotfiles (`.env`, `native_routing_suffix`), `.meta.json` rejection, symlink/forged path rejection across all 5 RPCs (with and without `uploadId`), `.meta.json` canonical overwrite of forged `sha256`/`size`/`name`, `files` rejected on non-`ownQuestion` cards, `PUT /chunk` + `POST /complete` + `DELETE` race tests (`409`), `reservedBytes` concurrent quota test, 0-byte file, orphan `.part` + 14-day TTL sweeper.
2. **Performance / large-file tests:** stream a multi-chunk file (`>= 32 MiB`, 4+ chunks including chunk retry) verifying flat server RSS, exact SHA-256 match, and no `resource_link` emitted for staged uploads; manual verification of a 200+ MiB `.apk` upload through Cloudflare Tunnel.
3. **End-to-end UX tests:** explicit `ask_user` with `upload`, universal attach on plain `ask_user`, choice click + `1–9` behavior while uploading vs ready, multi-question Deck `KEPT` preservation across drawer close/reopen, `/all` cross-project question upload targeting the card's own project, Composer + `Start` large-file upload, Settings Delete / Clear all, graceful expired-pill UI.
4. **Invariants:** `npm run pretest` (0 TS errors, 0 ESLint warnings), `npm run compile` (8/8 bundles), `webview/app/kit/kit.test.ts` clean, `src/plan/leadParity.test.ts` green, `src/server/*` free of `node:sqlite`, full `npm test` green.
