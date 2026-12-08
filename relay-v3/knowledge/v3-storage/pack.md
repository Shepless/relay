---
title: Relay v3 storage
paths: [relay-v3/packages/storage/**]
roles: []
everyone: false
---
# Relay v3 storage

## Tables

- Every table is `STRICT`. Every connection sets `PRAGMA foreign_keys = ON`.
- Every FK names its `ON DELETE`: `CASCADE` for owned detail, `RESTRICT` for execution roots, `SET NULL` for optional
  links; every FK has an index. Partial indexes cover active rows.
- Stable text IDs on top-level entities; `INTEGER PRIMARY KEY` on high-volume child tables. No `project` column in
  `project.db`, no trigger ref-counters, no `WITHOUT ROWID`, no key-value catch-all table.

## Reads

- A read costs what it shows: select the row, never load a list to find one member, never query in a loop.
- A new or changed hot read carries a query-count ceiling in the benchmark harness and a plan without unintended `SCAN`.

## Migrations

- Additive, numbered, forward-only files under `src/migrations/global` and `src/migrations/project`, registered in
  their `index.ts`. Never edit a shipped migration.
- Each is proved by `PRAGMA foreign_key_check` (0 rows) and `EXPLAIN QUERY PLAN` on the queries it serves.
- Migrated data must pass the live contract schemas end-to-end.

## Writes

- Lifecycle moves go through the transition allowlist inside `BEGIN IMMEDIATE`; changes that belong together run in
  one `transaction`.

## Blobs

- Payloads over ~2–4 KB go to `BlobStore` (`blobs/`), referenced by an indexed column.
- `BlobStore` is content-addressed (SHA-256, fanned out by the first two hex digits), synchronous, and keeps a 24 MB
  least-recently-used in-memory cache; a removed blob leaves the cache with its file.
- Orphans are removed by `sweepOrphanBlobs`; old worker items by `pruneWorkerItems`.
