---
title: Run Theater Pipeline Graph and Side Inspector
milestone: v0.6
slice: 16
lanes: [src/trace/TheaterGraph.ts, webview/theater/**, webpack.config.js, .gitignore, src/team/RunTheater.ts, resources/theater/**, src/test/theaterGraph.test.ts, src/test/cockpitTheater.test.ts, .vscode-test.mjs]
agreed-hash: 3937c#517d1b4f
---

# Run Theater Pipeline Graph and Side Inspector

## Summary

The Run Theater becomes a picture of the run: Option B of the visual options report, which the user chose. A pipeline of nodes runs left to right, and a side inspector shows everything about the node the user selects.

**The page.** New `webview/theater/` (React and the React Flow package the Plan tab already uses; no new dependency). `webpack.config.js` gains an entry that builds `resources/theater/theater.bundle.js`, git-ignored and packaged like `resources/roadmap/flow.bundle.js`. The hand-written `resources/theater/theater.js` is replaced. Live and replay controls stay as they are.

**Layout is plain code.** New `src/trace/TheaterGraph.ts` turns a story (slice 15) into nodes and edges with fixed sizes and coordinates. It has no DOM and no React, so it is unit-tested.

- Sections and rounds form a spine from left to right.
- A fan's shards are stacked in one column between the round's entry node and one `Merge + Check + Critic` node.
- Node ids come from the story's own ids.
- A node, once placed, never moves: later events add nodes to the right or below. So a live update never resets the user's pan and zoom, and the page fits the view only on first load or when the run changes.

**A node card** shows a two-line task headline (or agent and spec title when there is none), its `owns` globs and a status pill.

**The side inspector** sits on the right and becomes a bottom sheet when the pane is narrow. For the selected node it shows:

- the full redacted headline and the `owns` globs;
- the model and the route reason;
- tool calls by kind, and the changed files with the count of the rest;
- check and critic verdicts inline;
- the steering bar, whose draft text survives every live state update;
- a collapsible `Raw Events` drawer.

Event type codes such as `handoff.session` appear only inside that drawer; everywhere else the page uses plain labels.

**Safety.** The page loads its one script by nonce, has no inline script or remote source, and the bundle holds no `eval` or `new Function`, as the Webviews pack requires of the Plan bundle. All text is rendered as text.

Deliberately left out: Options A and C; editing a run from the graph; a graph across several runs; any new event or model field.

## Acceptance

- [ ] `src/test/theaterGraph.test.ts` (new, in the `unit` list): the same story gives the same nodes, edges and coordinates every time.
- [ ] The layout of the first N events of a run is contained in the layout of the whole run: same ids, same coordinates.
- [ ] Fans of 1, 3 and 12 shards are stacked between the entry node and the `Merge + Check + Critic` node, and no two nodes overlap.
- [ ] A node's card data holds a headline of at most two lines, `owns` and a status; a card without a headline holds the agent and spec title.
- [ ] The inspector's data for a node holds the headline, `owns`, model and route reason, tool calls, changed files with the rest counted, and the verdicts.
- [ ] No label outside the Raw Events drawer contains an event type code (checked over the labels the layout and inspector produce for a fixture run).
- [ ] The page's state update leaves the steering draft untouched and does not ask for a new fit of the view; a change of run does.
- [ ] `src/test/cockpitTheater.test.ts`: the built `resources/theater/theater.bundle.js` passes the same CSP and bundle checks as the Plan bundle, and the Theater HTML loads it by nonce with no inline script.
- [ ] `resources/theater/theater.bundle.js` is in `.gitignore`, is built by `npm run compile`, and is in the packaged file list.
- [ ] `npm test` passes.
- [ ] To look at: a live run with a fan and two rounds, the inspector on a selected shard, and the narrow layout with the bottom sheet. The unit suite cannot see the page; the evidence is screenshots from the `ui-team` suite, run only with the user's yes, or the user's look in the dev window.
