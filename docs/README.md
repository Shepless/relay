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

## History

[`history/`](history/) holds two older documents that are kept for reference and are not current: the record of
design decisions as they were made, and the brief the engine was rebuilt from (comments in the code cite its
section numbers).
