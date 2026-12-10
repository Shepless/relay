# Relay v3 house rules

Permanent standards for every change under `relay-v3/`. Detail lives in the path-mapped packs (`v3-architecture`,
`v3-storage`, `v3-frontend`), given only when a slice's lanes touch their code.

## Engineering

- TypeScript, Node.js, React and plain SQLite (`node:sqlite`) only. No external database, broker, workflow DSL or
  plugin framework; a new dependency needs a one-line reason in the plan.
- Five packages, one direction: `contract` → `storage` → `engine`; `server` uses `storage` and `contract` and reaches
  the engine only over IPC; `web` imports `contract` only. Zero circular imports, zero dead exports, no `any`.
- One rule per fact: reuse the function, query or component that already does it before writing another.
- Work grows with what is shown or changed, never with everything that exists. Never query in a loop.
- Fix the cause, not the symptom; nothing the pipeline needs after a crash lives only in memory.
- Small modules with one job behind a narrow interface; no speculative option, setting or adapter. Never add a
  `...Host` interface or split a file into circular siblings to get under a limit.
- Handle errors explicitly: never swallow an exception, never hardcode a secret or an environment-specific path.
- All active work lives in `relay-v3/`; the retired v2 tree is gone, so never import from it or recreate its patterns.
- Lead-to-UI parity: every UI action, setting or screen control ships with its Relay MCP tool, enforced by `lead-parity.test.ts`.

## Lifecycle

- A slice has five lifecycle states: `planned → queued → active → completed → released`, moved only through the one
  transition allowlist (`assertTransition` in `contract`) inside `BEGIN IMMEDIATE`.
- Why it waits is a separate, single `hold` (code + reason), never an extra state.
- Every screen and tool shows a slice through `sliceStatusOf` from `@relay-v3/contract`; never derive a status label
  anywhere else.

## Database

- `STRICT` tables, `PRAGMA foreign_keys = ON`, an explicit `ON DELETE` on every FK, an index on every FK and hot path.
- Schema changes are additive, numbered, forward-only migrations, proved by `PRAGMA foreign_key_check` and
  `EXPLAIN QUERY PLAN`.
- Payloads over ~2–4 KB go to `blobs/` through `BlobStore`. A hot read carries a query-count ceiling.

## UI/UX

- Dark theme only; colours come from tokens (`primary` for highlight, `--series-*` for charts, never a status colour).
- Build controls from the owned shadcn/ui primitives in `packages/web/src/ui/`; no one-off hand-rolled controls.
- Every screen works at 390 px with no sideways scroll. State each fact once per screen.
- Rich chat output uses the native fenced blocks: ```` ```chart ```` (a JSON chart spec drawn in series tokens) and
  ```` ```html ```` (a themed, sandboxed live preview). Never paste raw images of charts or unthemed HTML.

## Tests

- Few, fast, deterministic: zero flakes. No real sleeps, timers, network or real processes unless that is what is
  under test; inject the clock.
- One test per behaviour, aimed at blast radius (FSM, crash recovery, merge queue, routing, migrations, leases,
  hot-view budgets). Never chase coverage; never weaken a test to get green.
- Parsers of external formats test against verbatim captured output, never invented strings.
- Check: `cd relay-v3 && env -u NODE_ENV npm run check`.
