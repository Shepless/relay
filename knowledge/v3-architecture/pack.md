---
title: Relay v3 architecture
paths: [packages/**, fitness/**, scripts/**, deploy/**]
roles: []
everyone: false
---
# Relay v3 architecture

## Packages

- `contract`: types, schemas, lifecycle and `sliceStatusOf`; imports nothing (no Node, no DOM).
- `storage`: SQLite stores, migrations, `BlobStore`; imports `contract`.
- `engine`: one process per project; runs the pipeline, agents, git and knowledge; imports `storage` and `contract`.
- `server`: the host process; serves the web app and RPC, supervises engines and reaches them only over IPC.
- `web`: React app; imports `contract` only and talks to the server over its transport.
- No circular imports, runtime or type-only; `knip` keeps exports live. Never split a module into circular siblings.

## Lifecycle

- Five states (`LIFECYCLE_STATES`): `planned`, `queued`, `active`, `completed`, `released`. Moves go through
  `assertTransition` (the one allowlist in `contract/src/lifecycle.ts`; the engine's `pipeline/fsm.ts` applies it)
  inside `BEGIN IMMEDIATE`.
- Waiting is a single `hold` beside the state: owner holds (`OWNER_HOLD_CODES`: `waiting_owner`,
  `owner_requested`, `needs_decision`, `no_model`, `no_reviewer`, `escalation_exhausted`, `check_did_not_run`,
  `merge_failed`) need the owner; system holds (`SYSTEM_HOLD_CODES`: `quota`, `baseline_failing`) clear by
  themselves; `stopped` is its own kind.
- `sliceStatusOf(slice, { queuePosition })` is the one display status, by precedence: terminal > hold > retry due >
  building > queued > planned. Use `isInFlight`, `needsOwner`, `isDone` instead of comparing kinds by hand.

## Workflows

- One unified workflow per work type defines the steps (build, test, check, knowledge) and the models for each; the
  pipeline reads it, never a per-step special case.

## Leases

- The server's `LeaseArbiter` grants host-wide slots from `concurrency_leases` in `global.db`, per kind:
  `agent` (a dispatch), `chat` (an interactive turn, its own cap so slice builds never block a chat) and `test`.
- Engines ask with `lease.request` / `lease.renew` / `lease.release`; a lease expires unless renewed. Fairness goes
  to the project holding the fewest slots of that kind.

## IPC

- Server ⇄ engine messages are typed in `contract` (`EngineToServer`, `ServerToEngine`) and validated at the edge.
- An engine never reaches outside its project: host rules and settings come to it over IPC.
