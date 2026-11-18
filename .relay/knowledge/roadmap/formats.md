# Roadmap file formats, as the parsers read them

Read 2026-11-18 (working tree on `fa5add6`). All three levels use Relay's line front matter (`src/utils/FrontMatter.ts:32`): one `key: value` per line, `[a, b]` lists, not YAML. Parsers collect `errors` and never throw. A live example of all three levels is this repo's own `.relay/roadmap.md` and `.relay/milestones/v0.5-live-collaboration/`; that is the team's data, never product data.

## Level 1: `.relay/roadmap.md` (`parseProjectRoadmap`, `src/roadmap/Roadmap.ts:89`)

```markdown
---
title: Project Roadmap
updated: 2026-11-18
---

## v0.5: Live Collaboration

- status: active
- sub-roadmap: .relay/milestones/v0.5-live-collaboration/roadmap.md
- A summary bullet.
```

- A milestone is a `##` heading. `## <id>: <title>` gives the id as written (no spaces in it); a heading without `: ` gets a slug of the whole heading as id (`:102`). A repeated id is an error but both are kept.
- `- key: value` bullets directly under the heading are metadata; the first bullet that is not `key: value` starts the summary and every later bullet is summary (`:115`). Keys are lower-case words with `-`.
- `status` must be `shipped`, `active`, `scoped` or `horizon` (`:121`). Other keys are kept in `meta` without a check.
- `sub-roadmap` is relative to the workspace root, not to `.relay/` (`:123`, resolved at `:380`). Backticks around it are removed.
- `###` and deeper headings are skipped; the title is front matter `title`, else the first `#` heading.

## Level 2: a milestone's `roadmap.md` (`parseMilestoneRoadmap`, `src/roadmap/Roadmap.ts:134`)

```markdown
---
title: v0.5 — Live Collaboration
milestone: v0.5-live-collaboration
planned-slices: 4
---

- [ ] 01-run-journal.md — Run Journal (depends: none | lanes: src/trace/**, src/chat/**)
- [x] 02-roadmaps.md — Roadmaps (depends: 01-run-journal.md | lanes: src/roadmap/**)
```

- Every checklist line anywhere in the body is a slice, in file order (`SLICE_LINE`, `:131`). It must start with the spec file: a `.md` path without spaces, relative to the milestone's folder, optionally in backticks (`:146`); otherwise the line is an error and is skipped.
- After the spec an optional `—`, `–`, `-` or `--`, then the title (`:148`). No title: the file name without `.md`.
- A trailing `( ... )` is read as metadata only when it contains `depends:` or `lanes:` (`:152`); parts are separated by `|`, values by `,`; `none` is dropped (`:157`). Any other key is an error.
- `lanes` values have Markdown escapes undone (`\*\*` to `**`, `unescapeGlob` `:83`), because formatters escape globs.
- `planned-slices` must be a whole number; `expandedDelta` is slices minus planned (`:166`-`:170`).
- A milestone folder under `.relay/milestones/` with a `roadmap.md` that the project roadmap does not link is loaded too, with its id from front matter `milestone` or the folder name (`:382`-`:391`).

## Level 3: a slice spec (`parseSliceSpec`, `src/roadmap/Roadmap.ts:177`)

```markdown
---
title: Run Journal
milestone: v0.5-live-collaboration
slice: 01
lanes: [src/trace/**, src/chat/**]
agreed-hash: 1834c#9f2ab01c
---

## Summary

## Acceptance

- [ ] An observable, testable result.
```

- Front matter read: `title`, `milestone`, `slice`, `issue`, `agreed-hash`, `lanes`.
- Acceptance items are the checklist lines under a level-2 heading that starts with `Acceptance` (any case); the next level-2 heading ends the list, deeper headings do not (`:186`).
- `agreed-hash` is written only by Relay (`stampAgreedHash`, `src/workflows/SpecSignoff.ts:133`). Its value is `specBodyHash` of the body (`src/roadmap/Roadmap.ts:206`).
- Signed-off specs may be written only to `.relay/roadmap.md`, `.relay/specs/<name>.md` or `.relay/milestones/<id>/<name>.md` (`SPEC_LOCATION`, `src/workflows/SpecSignoff.ts:81`).

## A run receipt (`writeRunReceipt`, `src/roadmap/Receipts.ts:110`)

`.relay/reports/<date>-receipt-<slug>.md`, front matter:

```
title, date, kind: receipt, spec, run, base-sha, head-sha, check-passed, verdict, rounds, files, stale-packs
```

- `kind: receipt` and `spec` are what make a report a receipt (`parseRunReceipt`, `:164`). `spec` is the spec's path relative to the workspace root with `/`.
- `base-sha` and `head-sha` are 7 to 40 hex digits or `none`; `check-passed` is `true`, `false` or `none`; `verdict` is `approved`, `changes-needed`, `unreviewed` or `clean`, and anything else reads as `unreviewed` (`:168`).
- The body is tables only: ledger item counts by kind, each critic's latest verdict, journal event counts by type, changed file paths.
- The slug is the spec's file name plus the run id, at most 60 characters; an existing file is never overwritten (`-2`, `-3`, ... `:118`). The date is the UTC day.

## Milestone ids

An id that reaches a prompt or a folder name must pass `isMilestoneId` (`src/roadmap/RoadmapCommands.ts:19`): letters, digits, `.`, `_`, `-`, at most 64, not `.` or `..`.
