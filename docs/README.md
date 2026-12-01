# Relay's documents

Three documents are the source of truth. Read them in this order.

| Document | What it answers |
| --- | --- |
| [What Relay is](what-relay-is.md) | What it is for, who it is for, the workflow from roadmap to merged, what "Needs you" means, when you approve. |
| [How Relay works](how-relay-works.md) | The engine, the host and the app; how a slice moves and merges; what happens when something fails; how to build, test and release. |
| [How Relay should look and feel](look-and-feel.md) | The layout, the page bar, the kit of pieces every screen is built from, colours and words, and the test that keeps screens on it. |

The kit's gallery, every piece in every state: [`kit/gallery.html`](kit/gallery.html).

## Keeping them true

- The code is the truth. When the code changes what one of these says, the document changes in the same commit.
- A decision the owner makes about how Relay behaves or looks goes into the document it belongs to, as how
  things are, not as a diary entry.
- `CHANGELOG.md`, at the top of the repository, is the record of what each release changed.

## Plans

Proposals not yet agreed or built. When a part is agreed and built, what it decides moves into the three
documents above and the plan moves to `history/`.

- [Relay as an app](plans/relay-app.md): Relay as its own desktop app, every piece of work a slice on the roadmap,
  full visibility of what agents did and why, and work proven by tests. Proposed 2026-11-26.
  Its click-through mock-up, the source of truth for the app's look and behaviour:
  [`design/relay-app.html`](design/relay-app.html).
- [What Relay can take from t3code](plans/t3code-review.md): Consolidated review of `pingdotgg/t3code`, including
  overnight safety, SQLite/update hardening, UX, workflow and performance backlog.
  Reviewed 2026-12-01.
- [Relay Server on `homeserver`](plans/relay-server.md): Architecture and phased plan for running Relay 24/7 inside an
  isolated KVM dev VM on `homeserver`, Mac/phone thin clients behind Cloudflare Zero Trust, and fast local Dev → Prod
  releases via a bridge-only Docker registry and allowlisted host deployer. Proposed 2026-12-01.

## History

[`history/`](history/) holds two older documents that are kept for reference and are not current: the record of
design decisions as they were made, and the brief the engine was rebuilt from (comments in the code cite its
section numbers).
