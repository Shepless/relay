// Relay team panel: draws what TeamPanel posts. In the Cockpit it is the Dashboard, in four
// zones: Needs action (hidden when empty), Happening now (each chat or task as a tree of who
// works on it), Milestone pulse (the roadmap), and the Team & Quota strip (collapsed). Its
// jump links ask the Cockpit for another tab (`openTab`). Every value from data goes through esc().
// @ts-check
(function () {
  // (its share of the page: the whole page standalone, its own pane in the Cockpit)
  const vscode = /** @type {any} */ (window).RelayUI.pane("team");
  const { esc, icon, MARK, syncMarks, elapsed } = /** @type {any} */ (window)
    .RelayUI;
  const root = /** @type {HTMLElement} */ (vscode.root);
  /** The Cockpit's Inbox tab: To review is drawn there instead of above the work. */
  const inboxRoot = document.getElementById("inbox-root");
  /** @type {any} */ let state;
  /** @type {any} */ let work;
  /** @type {any[]} */ let review = [];
  /** @type {any[]} */ let checks = [];
  /** @type {any[]} */ let knowledge = [];
  /** @type {{ summaryText: string } | undefined} */ let legacyUpgrade;
  let polishBanner = false;
  /** The Dashboard's summaries of the other tabs (TeamPanel's DashboardSources; any may be missing). */
  /** @type {any} */ let dash = {};
  /** Lanes whose whole plan is shown (else the items around the current one). */
  const openPlans = new Set();
  let skew = 0; // host clock − page clock

  /** @param {any} s */
  function flow(s) {
    // The team's structure (who may hand work to whom), as a flow chart. Live work is in
    // Work above; instances (`Lead#2`) are copies of an agent, not more structure.
    // (a hand-off to an agent whose file is gone is left out: there is nothing to show or ask)
    const known = new Set(s.lanes.map(/** @param {any} l */ (l) => l.name));
    const lanes = s.lanes.map(
      /** @param {any} l */ (l) => ({
        ...l,
        handoffs: l.handoffs.filter(
          /** @param {string} h */ (h) => known.has(h),
        ),
      }),
    );
    const byName = new Map(lanes.map(/** @param {any} l */ (l) => [l.name, l]));
    const targets = new Set(
      lanes.flatMap(/** @param {any} l */ (l) => l.handoffs),
    );
    const leads = lanes.filter(
      /** @param {any} l */ (l) => l.handoffs.length && !targets.has(l.name),
    );
    if (!leads.length) {
      return `<div class="fl-loose">${lanes.map(/** @param {any} l */ (l) => card(l, l.name)).join("")}</div>`;
    }
    const chip = /** @param {string} name */ (name) =>
      card(byName.get(name), name);
    /** An agent and, branching to the right, the agents it hands work to (each once per chain). */
    const branch = (
      /** @type {string} */ name,
      /** @type {Set<string>} */ seen,
    ) => {
      const l = byName.get(name);
      const next = seen.has(name)
        ? []
        : (l?.handoffs ?? []).filter(
            /** @param {string} t */ (t) => !seen.has(t),
          );
      const chain = new Set([...seen, name]);
      return `<div class="fl-node">${chip(name)}${
        next.length
          ? `
        <div class="fl-targets">${next.map(/** @param {string} t */ (t) => `<div class="fl-target">${branch(t, chain)}</div>`).join("")}</div>`
          : ""
      }</div>`;
    };
    // Agents in no flow (no hand-offs either way) as loose cards
    const inFlow = new Set([
      ...leads.map(/** @param {any} l */ (l) => l.name),
      ...targets,
    ]);
    const loose = lanes.filter(
      /** @param {any} l */ (l) => !inFlow.has(l.name),
    );
    return `<div class="flow">${leads.map(/** @param {any} l */ (l) => branch(l.name, new Set())).join("")}</div>
      ${loose.length ? `<div class="fl-loose">${loose.map(/** @param {any} l */ (l) => card(l, l.name)).join("")}</div>` : ""}`;
  }

  /**
   * An agent in the team chart: icon, name, read-only lock, model · effort · runner. Clicking
   * it opens the agent editor.
   * @param {any} l @param {string} name
   */
  function card(l, name) {
    if (!l) {
      return `<div class="fl-card"><div class="fl-card-head"><span class="fl-card-name">${esc(name)}</span></div><div class="fl-card-meta">not configured</div></div>`;
    }
    const meta = [l.model, l.effort, l.runner]
      .filter(Boolean)
      .map(esc)
      .join(" · ");
    return `<div class="fl-card" tabindex="0" role="button" data-edit="${esc(name)}" title="${esc([name, meta.replace(/&[^;]+;/g, ""), l.description, "Click to edit"].filter(Boolean).join("\n"))}">
      <div class="fl-card-head">${icon(l.icon)}<span class="fl-card-name">${esc(name)}</span>${l.readOnly ? `<span class="read-only" title="Read-only: Relay refuses its edits">${icon("lock")}</span>` : ""}${scopeMark(l)}</div>
      ${meta ? `<div class="fl-card-meta">${meta}</div>` : ""}
    </div>`;
  }

  /** Where the agent comes from: this project's expert, or a shared agent this project changes. @param {any} l */
  function scopeMark(l) {
    if (l.scope === "project") {
      return `<span class="read-only" title="This project's agent (.relay/agents)">${icon("repo")}</span>`;
    }
    if (l.extended) {
      return `<span class="read-only" title="Shared agent, changed for this project (extends: in .relay/agents)">${icon("layers")}</span>`;
    }
    return "";
  }

  /**
   * The agent's plan (todo list): "Plan 3 of 7", a bar, and the items around the current one.
   * @param {any} lane
   */
  function plan(lane) {
    const items = lane.plan ?? [];
    if (!items.length) {
      return "";
    }
    const done = items.filter(
      /** @param {any} i */ (i) => i.status === "completed",
    ).length;
    const current = items.findIndex(
      /** @param {any} i */ (i) => i.status !== "completed",
    );
    const all = openPlans.has(lane.name) || items.length <= 6;
    const from = all
      ? 0
      : Math.max(
          0,
          Math.min(
            current < 0 ? items.length - 5 : current - 1,
            items.length - 5,
          ),
        );
    const shown = all ? items : items.slice(from, from + 5);
    const row = /** @param {any} i */ (i) => {
      const ic =
        i.status === "completed"
          ? "pass-filled"
          : i.status === "in_progress"
            ? "arrow-right"
            : "circle-large-outline";
      return `<li class="todo ${esc(i.status)}">${icon(ic)}<span>${esc(i.content)}</span></li>`;
    };
    const more = all
      ? items.length > 6
        ? `<button class="btn sm" data-plan-less="${esc(lane.name)}">Show less</button>`
        : ""
      : `<button class="btn sm" data-plan-more="${esc(lane.name)}">Show all ${items.length}</button>`;
    return `<div class="plan">
      <div class="plan-head"><span>Plan</span><span class="plan-count">${done} of ${items.length}</span></div>
      <div class="bar"><i data-pct="${Math.round((done / items.length) * 100)}"></i></div>
      <ul class="todos">${shown.map(row).join("")}</ul>${more}
    </div>`;
  }

  const NODE_ICON = {
    done: "pass-filled",
    failed: "error",
    stopped: "circle-slash",
    waiting: "bell",
  };
  /** "Reviewer#2" → "Reviewer #2". @param {string} a */
  const shown = (a) => String(a).replace(/#(\d+)$/, " #$1");
  /** Finished work is shown when this is open. */
  let showFinished = false;
  /** The Team chart folded into the strip's one line (kept across reloads; folded at first in the Cockpit). */
  const savedCollapsed = (vscode.getState() ?? {}).teamCollapsed;
  let teamCollapsed =
    typeof savedCollapsed === "boolean" ? savedCollapsed : !!inboxRoot;

  /** A run's thoroughness, the knowledge it uses and what it put on its clipboard. @param {any} w */
  function workPills(w) {
    const pills = [
      w.thoroughness === "fast" || w.thoroughness === "thorough"
        ? `<span class="work-pill ${esc(w.thoroughness)}" title="Thoroughness: ${esc(w.thoroughness)}">${icon(w.thoroughness === "fast" ? "zap" : "telescope")}<span>${esc(w.thoroughness)}</span></span>`
        : "",
      ...(w.knowledge ?? []).map(
        /** @param {any} k */ (k) =>
          `<button class="work-pill" data-open-area="${esc(k.name)}" title="${esc(`Knowledge pack: ${k.title}${k.reason ? ` (${k.reason})` : ""}`)}">${icon("book")}<span>${esc(k.title)}</span></button>`,
      ),
      ...(w.artifacts ?? []).map(
        /** @param {any} a */ (a) =>
          `<button class="work-pill artifact" data-open-artifact="${esc(a.path)}" title="${esc(`Open ${a.label}`)}">${icon("file-text")}<span>${esc(a.label)}</span></button>`,
      ),
    ].filter(Boolean);
    return pills.length
      ? `<div class="work-pills">${pills.join("")}</div>`
      : "";
  }

  /**
   * The tag a delegated node gets for how it was delegated; none for a plain hand-off or stage.
   * @param {unknown} kind @returns {string}
   */
  function kindTag(kind) {
    return kind === "review-loop"
      ? "review loop"
      : kind === "consult"
        ? "consult"
        : kind === "signoff"
          ? "sign-off"
          : "";
  }

  /**
   * One agent in a piece of work, and the agents it handed work to, as a tree.
   * @param {any} n @param {boolean} isRoot
   */
  function node(n, isRoot) {
    const now = Date.now() + skew;
    const busy =
      n.status === "working" ||
      n.status === "handing-off" ||
      n.status === "waiting";
    const lead =
      busy && n.status !== "waiting"
        ? MARK
        : icon(NODE_ICON[n.status] ?? "circle-large-outline");
    const time = busy
      ? `<span class="node-time" data-since="${n.startedAt}">${elapsed(now - n.startedAt)}</span>`
      : n.endedAt
        ? `<span class="node-time">${elapsed(n.endedAt - n.startedAt)}</span>`
        : "";
    const stop =
      busy && !isRoot
        ? `<button class="icon-btn stop" data-stop-node="${esc(n.sessionId)}" title="Stop ${esc(shown(n.agent))} (and what it handed on)" aria-label="Stop ${esc(shown(n.agent))}">${icon("debug-stop")}</button>`
        : "";
    const what =
      n.status === "done" && n.files?.length
        ? `${icon("diff")} ${n.files.map(esc).join(", ")}`
        : esc(
            n.activity ??
              (n.status === "done"
                ? "Done"
                : n.status === "stopped"
                  ? "Stopped"
                  : n.status === "failed"
                    ? "Failed"
                    : ""),
          );
    return `<div class="node ${esc(n.status)}">
      <div class="node-row">
        <span class="node-status">${lead}</span>
        ${icon(n.icon)}<span class="node-agent">${esc(shown(n.agent))}</span>
        ${!isRoot && kindTag(n.kind) ? `<span class="node-round">${esc(kindTag(n.kind))}</span>` : ""}
        ${n.round > 1 ? `<span class="node-round">round ${n.round}</span>` : ""}
        ${n.owns?.length ? `<span class="node-lane" title="${esc(`Lane: ${n.owns.join(", ")}`)}">${esc(n.owns.join(", "))}</span>` : ""}
        ${n.model ? `<span class="node-model">${esc(n.model)}</span>` : ""}
        <span class="lane-spacer"></span>${time}${stop}
      </div>
      ${n.task && !isRoot ? `<div class="node-task">${esc(n.task)}</div>` : ""}
      ${what ? `<div class="node-activity ${n.status}">${what}</div>` : ""}
      ${plan({ name: n.sessionId, plan: n.plan })}
      ${n.children.length ? `<div class="node-children">${n.children.map(/** @param {any} c */ (c) => node(c, false)).join("")}</div>` : ""}
    </div>`;
  }

  /** A chat or task and its tree. @param {any} w */
  function workItem(w) {
    const busy =
      w.root.status === "working" ||
      w.root.status === "handing-off" ||
      w.root.status === "waiting" ||
      hasBusy(w.root) ||
      !!w.workflow?.stages.some(
        /** @param {any} s */ (s) =>
          s.status === "running" || s.status === "waiting",
      );
    const kindIcon =
      w.kind === "task"
        ? "tasklist"
        : w.kind === "side"
          ? "comment-discussion"
          : "comment";
    return `<section class="work ${busy ? "busy" : "finished"}">
      <div class="work-head">
        ${icon(kindIcon)}
        ${w.chatId ? `<button class="work-title link" data-open-chat="${esc(w.chatId)}" title="Open this chat">${esc(w.label)}</button>` : `<span class="work-title">${esc(w.label)}</span>`}
        <span class="lane-spacer"></span>
        <button class="icon-btn" data-theater="${esc(w.chatId ?? w.root.sessionId)}" title="Watch this run in the Run Theater" aria-label="Open the Run Theater">${icon("screen-full")}</button>
        ${w.chatId ? `<button class="icon-btn" data-side-chat="${esc(w.chatId)}" title="Ask a side question about this chat" aria-label="Ask a side question">${icon("question")}</button>` : ""}
        ${busy ? `<button class="icon-btn stop" data-stop-node="${esc(w.root.sessionId)}" title="Stop this work (every agent on it)" aria-label="Stop this work">${icon("debug-stop")}</button>` : ""}
      </div>
      ${workPills(w)}
      ${w.workflow ? stageBar(w.workflow) : ""}
      ${node(w.root, true)}
    </section>`;
  }

  /**
   * A workflow's stages in order: done ✓, the current one (running, or waiting for you), the rest to come.
   * @param {any} wf
   */
  function stageBar(wf) {
    const mark = /** @type {Record<string, string>} */ ({
      done: "pass-filled",
      running: "loading",
      waiting: "bell-dot",
      failed: "error",
      stopped: "circle-slash",
      todo: "circle-large-outline",
    });
    const title = /** @type {Record<string, string>} */ ({
      done: "done",
      running: "running",
      waiting: "waiting for you",
      failed: "failed",
      stopped: "stopped",
      todo: "to come",
    });
    return `<div class="stages" title="${esc(wf.name)} workflow">
      <span class="stages-name">${icon("run-all")}${esc(wf.name)}</span>
      ${wf.stages.map(/** @param {any} s */ (s) => `<span class="stage ${s.status}" title="${esc(`${s.name}: ${s.agent}, ${title[s.status]}${s.rounds > 1 ? `, ${s.rounds} rounds` : ""}`)}">${icon(mark[s.status] ?? "circle-large-outline")}${esc(s.name)}${s.rounds > 1 ? `<span class="stage-rounds">×${s.rounds}</span>` : ""}</span>`).join(`<span class="stage-arrow">${icon("chevron-right")}</span>`)}
    </div>`;
  }

  /** @param {any} n @returns {boolean} */
  function hasBusy(n) {
    return n.children.some(
      /** @param {any} c */ (c) =>
        c.status === "working" ||
        c.status === "handing-off" ||
        c.status === "waiting" ||
        hasBusy(c),
    );
  }

  /** What makes routing unreliable: specialists not naming their subjects, folders nobody owns. */
  function teamChecks() {
    const stale = knowledge
      .map(
        (
          k,
        ) => `<div class="team-check">${icon("history")}<span><button class="link team-check-area" data-open-area="${esc(k.area)}">${esc(k.title)}</button>: ${k.count} item${k.count === 1 ? "" : "s"} may be out of date${k.owner ? ` (owner: ${esc(k.owner)})` : ""}</span>
      <button class="btn sm" data-refresh-knowledge="${esc(k.area)}">Refresh…</button></div>`,
      )
      .join("");
    if (!checks.length && !stale) {
      return "";
    }
    return `<div class="checks-list">${stale}${checks
      .map(
        (
          c,
        ) => `<div class="team-check">${icon(c.info ? "info" : "warning")}<span>${esc(c.text)}</span>
      ${c.agent ? `<button class="btn sm" data-edit="${esc(c.agent)}">Edit ${esc(c.agent)}</button>` : ""}</div>`,
      )
      .join("")}</div>`;
  }

  /** A project whose .relay/ still uses folder specialists: one click queues the upgrade cards. */
  function upgradeBanner() {
    if (!legacyUpgrade?.summaryText) {
      // Step 2: the cards were applied; Lead can clean up prose that still names the specialists
      return polishBanner
        ? `<div class="upgrade-banner">${icon("pass-filled")}<span><b>.relay/ upgraded to Knowledge Packs.</b> Clean up leftover specialist names in Lead, workflows &amp; rules prose?</span><button class="btn primary" data-polish-upgrade>Clean up with Lead…</button><button class="icon-btn" data-dismiss-polish title="Dismiss" aria-label="Dismiss">${icon("close")}</button></div>`
        : "";
    }
    return `<div class="upgrade-banner">${icon("sparkle")}<span>${esc(legacyUpgrade.summaryText)}</span>
      <button class="btn primary" data-upgrade-relay>Upgrade .relay/…</button></div>`;
  }

  /** What agents proposed (notes, new experts, knowledge), waiting for the user. */
  function toReview() {
    if (!review.length) {
      return "";
    }
    const kindIcon = /** @type {Record<string, string>} */ ({
      note: "lightbulb",
      agent: "person-add",
      knowledge: "book",
      upgrade: "sparkle",
    });
    const all =
      review.length >= 2
        ? '<button class="btn sm primary" data-review-all="keep">Apply all</button><button class="btn sm" data-review-all="drop">Drop all</button>'
        : "";
    return `<div class="sec-head"><h2>To review <span class="count">${review.length}</span></h2><span class="spacer"></span>${all}</div>
      ${review
        .map(
          (n) => `<div class="note">
        <div class="note-head">${icon(kindIcon[n.kind] ?? "inbox")}<b>${esc(n.title)}</b></div>
        <div class="note-text">${esc(n.summary)}</div>
        <div class="note-actions">
          <button class="btn primary" data-review="keep" data-id="${esc(n.id)}">${esc(n.labels[0])}</button>
          <button class="btn" data-review="edit" data-id="${esc(n.id)}">${esc(n.labels[1])}</button>
          <button class="btn" data-review="drop" data-id="${esc(n.id)}">Drop</button>
        </div></div>`,
        )
        .join("")}`;
  }

  /** The Inbox tab (Cockpit only): what agents proposed, or a quiet empty card. */
  function renderInbox() {
    if (!inboxRoot) {
      return;
    }
    inboxRoot.innerHTML =
      toReview() ||
      `<div class="empty-card"><div class="empty-card-head">${icon("pass-filled")}Nothing to review</div>Notes, new experts and knowledge that agents propose wait here for your yes.</div>`;
  }

  /** "1 file", "2 files". @param {number} n @param {string} one */
  const plural = (n, one) => `${esc(n)} ${one}${n === 1 ? "" : "s"}`;
  /** A jump to another Cockpit tab. @param {string} tab @param {string} label */
  const goto = (tab, label) =>
    `<button class="btn sm dz-go" data-goto="${esc(tab)}">${esc(label)} ${icon("arrow-right")}</button>`;
  /** A zone: heading (with its count and buttons) over its rows. @param {string} cls @param {string} title @param {string} extra @param {string} body */
  const zone = (cls, title, extra, body) =>
    `<section class="dz ${cls}"><div class="dz-head"><h2>${title}</h2>${extra}</div>${body}</section>`;
  /** One row of Needs action. @param {string} ic @param {string} text @param {string} actions @param {string} [tone] */
  const actionRow = (ic, text, actions, tone = "") =>
    `<div class="dz-row ${tone}">${icon(ic)}<span class="dz-text">${text}</span>${actions}</div>`;

  /** @param {any} n @returns {any[]} the nodes in a tree waiting for the user */
  const waitingNodes = (n) => [
    ...(n.status === "waiting" ? [n] : []),
    ...n.children.flatMap(waitingNodes),
  ];

  /** Zone 1: what waits on the user, each with the one click that handles it. Empty: not drawn. */
  function needsAction() {
    const rows = [];
    for (const w of work?.running ?? []) {
      const waiting = waitingNodes(w.root);
      const gate = w.workflow?.stages.find(
        /** @param {any} st */ (st) => st.status === "waiting",
      );
      if (!waiting.length && !gate) {
        continue;
      }
      const what = gate
        ? `stage <b>${esc(gate.name)}</b> waits for your go-ahead`
        : `${esc(shown(waiting[0].agent))} waits for you${waiting[0].activity ? `: ${esc(waiting[0].activity)}` : ""}`;
      rows.push(
        actionRow(
          "bell-dot",
          `<b>${esc(w.label)}</b>: ${what}`,
          w.chatId
            ? `<button class="btn sm primary" data-open-chat="${esc(w.chatId)}">${icon("comment")}Open chat</button>`
            : "",
          "urgent",
        ),
      );
    }
    const needsYou = dash.tasksSummary?.needsYou ?? 0;
    if (needsYou) {
      rows.push(
        actionRow(
          "bell-dot",
          `${plural(needsYou, "background task")} need${needsYou === 1 ? "s" : ""} you`,
          goto("tasks", "Tasks"),
          "urgent",
        ),
      );
    }
    const files = dash.changesSummary?.files ?? 0;
    if (files) {
      const chats = dash.changesSummary.chats || 1;
      rows.push(
        actionRow(
          "diff",
          `${plural(files, "file edit")} in ${plural(chats, "chat")} to keep or undo`,
          goto("changes", "Changes"),
        ),
      );
    }
    if (review.length && inboxRoot) {
      rows.push(
        actionRow(
          "inbox",
          `${plural(review.length, "proposal")} waiting for your review`,
          goto("inbox", "Inbox"),
        ),
      );
    }
    const unticked = dash.boardSummary?.verifiedUntickedCount ?? 0;
    if (unticked) {
      rows.push(
        actionRow(
          "verified-filled",
          `${plural(unticked, "verified slice")} ready to tick`,
          goto("plan", "Plan"),
        ),
      );
    }
    const stale = knowledge.reduce(
      /** @param {number} n @param {any} k */ (n, k) => n + (k.count ? 1 : 0),
      0,
    );
    const uncovered = dash.uncoveredModulesCount ?? 0;
    if (stale || uncovered) {
      const parts = [
        stale ? `${plural(stale, "Knowledge Pack")} may be out of date` : "",
        uncovered ? `${plural(uncovered, "module")} no pack covers` : "",
      ].filter(Boolean);
      rows.push(
        actionRow("book", esc(parts.join("; ")), goto("packs", "Knowledge")),
      );
    }
    const banner = upgradeBanner();
    const inline = inboxRoot ? "" : toReview();
    if (!rows.length && !banner && !inline) {
      return "";
    }
    return zone(
      "dz-action",
      "Needs action",
      rows.length ? `<span class="count">${rows.length}</span>` : "",
      `${banner}${rows.join("")}${inline}`,
    );
  }

  /** Zone 2: running work as trees, the queue's pill; idle, a quiet bar with the ways to start. */
  function happeningNow() {
    const running = work?.running ?? [];
    const finished = work?.finished ?? [];
    const tasks = dash.tasksSummary;
    const busyTasks = (tasks?.running ?? 0) + (tasks?.queued ?? 0);
    const recent = finished.length
      ? `<button class="btn sm" data-finished aria-expanded="${showFinished}">${icon(showFinished ? "chevron-down" : "chevron-right")}Recent (${finished.length})</button>`
      : "";
    const pill = busyTasks
      ? `<button class="dz-pill" data-goto="tasks" title="Background tasks">${icon("tasklist")}${esc([tasks.running ? `${tasks.running} running` : "", tasks.queued ? `${tasks.queued} queued` : ""].filter(Boolean).join(" · "))} in Tasks ${icon("arrow-right")}</button>`
      : "";
    const anyBusy =
      running.length ||
      state.lanes.some(/** @param {any} l */ (l) => l.status !== "idle");
    const stopAll = anyBusy
      ? `<button class="btn sm danger" data-stop-all title="Stop every agent (killed if it does not stop within 5 s)">${icon("debug-stop")}Stop all</button>`
      : "";
    const start = `<button class="btn sm primary" data-chat>${icon("add")}New chat</button><button class="btn sm" data-side-chat="" title="Ask a side question about the active chat without interrupting it (⌘⇧')">${icon("question")}Side question</button>`;
    const body = running.length
      ? `${pill}${running.map(workItem).join("")}`
      : `<div class="dz-quiet">${icon("pass")}<span>All quiet</span><span class="spacer"></span>${start}</div>${pill}`;
    return zone(
      "dz-now",
      "Happening now",
      `<span class="spacer"></span>${running.length ? start : ""}${recent}${stopAll}`,
      `${body}${showFinished && finished.length ? `<div class="dz-recent">${finished.map(workItem).join("")}</div>` : ""}`,
    );
  }

  /** Zone 3: the milestone in progress, its progress and the next slices free to start. */
  function milestonePulse() {
    const b = dash.boardSummary;
    if (!b) {
      return "";
    }
    if (!b.hasProject) {
      return zone(
        "dz-pulse",
        "Milestone pulse",
        "",
        `<div class="dz-quiet">${icon("milestone")}<span>No roadmap yet</span><span class="spacer"></span><button class="btn sm" data-plan-milestone>${icon("sparkle")}Plan a roadmap…</button></div>`,
      );
    }
    const m = b.active;
    if (!m) {
      return zone(
        "dz-pulse",
        "Milestone pulse",
        `<span class="spacer"></span>${goto("plan", "Plan")}`,
        `<div class="dz-quiet">${icon("rocket")}<span>Every milestone shipped</span></div>`,
      );
    }
    const next = m.nextUnblocked
      .map(
        /** @param {any} s */ (s) =>
          `<div class="dz-row">${icon("unlock")}<span class="dz-text" title="${esc(s.specFile)}">${esc(s.title)}</span><button class="btn sm primary" data-run-slice="${esc(s.specPath)}">${icon("play")}Build</button></div>`,
      )
      .join("");
    return zone(
      "dz-pulse",
      "Milestone pulse",
      `<span class="spacer"></span>${goto("plan", "Plan")}`,
      `<div class="dz-milestone"><span class="dz-version">${esc(m.id)}</span><b class="dz-text">${esc(m.title)}</b><span class="dz-progress">${esc(m.done)} / ${esc(m.total)}</span></div>
      ${m.total ? `<div class="bar dz-bar"><i data-pct="${esc(Math.max(0, Math.min(100, Math.round(m.progressPct))))}"></i></div>` : ""}
      ${next || `<div class="dz-note">${m.total ? "No slice is free to start: each waits on another, or is being built." : "No slices planned yet."}</div>`}`,
    );
  }

  /** Zone 4: one line, the runners' quota and the team's size; open, the team chart. */
  function teamStrip() {
    const quota = (dash.quotaSummary ?? [])
      .map(
        /** @param {any} q */ (q) => {
          const pct =
            typeof q.usedPercent === "number"
              ? Math.round(q.usedPercent)
              : undefined;
          const level =
            q.limited || (pct ?? 0) >= 90
              ? "hot"
              : (pct ?? 0) >= 70
                ? "warm"
                : "ok";
          return `<button class="q-chip ${level}" data-goto="quota" title="${esc(`${q.name}: ${pct === undefined ? "usage not read yet" : `${pct}% of its tightest limit used`}${q.limited ? " (limit reached)" : ""}`)}">${icon(q.icon)}<span>${esc(q.name)}</span>${pct === undefined ? "" : `<b>${esc(pct)}%</b>`}</button>`;
        },
      )
      .join("");
    const n = state.lanes.length;
    const toggle = n
      ? `<button class="btn sm dz-team-toggle" data-team-toggle aria-expanded="${!teamCollapsed}">${icon(teamCollapsed ? "chevron-right" : "chevron-down")}${plural(n, "agent")}</button>`
      : `<button class="btn sm" data-new>${icon("add")}New Agent…</button>`;
    const line = `<div class="dz-strip">${quota || `<span class="dz-note">Quota</span>`}${quota ? goto("quota", "Quota") : ""}<span class="spacer"></span>${toggle}</div>`;
    if (!n) {
      return `<section class="dz dz-team">${line}<p class="empty">No agents yet. An agent is a Markdown file in ~/.relay/agents or this project's .relay/agents.</p></section>`;
    }
    const open = teamCollapsed
      ? ""
      : `<div class="dz-team-body"><div class="top-actions"><button class="btn sm" data-new>${icon("add")}New Agent…</button><button class="btn sm" data-workflows title="Open a workflow (stages, gates) in the editor, or make a new one">${icon("run-all")}Workflows…</button></div>${flow(state)}${teamChecks()}</div>`;
    return `<section class="dz dz-team">${line}${open}</section>`;
  }

  function render() {
    renderInbox();
    if (!state) {
      root.innerHTML = '<p class="empty">Loading…</p>';
      return;
    }
    root.innerHTML = `${needsAction()}${happeningNow()}${milestonePulse()}${teamStrip()}`;
    // Bar widths through the CSSOM (inline style attributes are never written into the HTML)
    root.querySelectorAll("[data-pct]").forEach((el) => {
      /** @type {HTMLElement} */ (el).style.width =
        `${/** @type {HTMLElement} */ (el).dataset.pct}%`;
    });
    syncMarks(root);
  }

  /** @param {MouseEvent} e */
  const onClick = (e) => {
    const refresh = /** @type {HTMLElement} */ (e.target).closest(
      "[data-refresh-knowledge]",
    );
    if (refresh) {
      vscode.postMessage({
        type: "refreshKnowledge",
        id: /** @type {HTMLElement} */ (refresh).dataset.refreshKnowledge,
      });
      e.stopPropagation();
      return;
    }
    const k = /** @type {HTMLElement | null} */ (
      /** @type {HTMLElement} */ (e.target).closest("[data-open-artifact]")
    );
    if (k) {
      const d = k.dataset;
      if (d.openArtifact) {
        vscode.postMessage({ type: "openArtifact", path: d.openArtifact });
      }
      e.stopPropagation();
      return;
    }
    const area = /** @type {HTMLElement} */ (e.target).closest(
      "[data-open-area]",
    );
    if (area) {
      vscode.postMessage({
        type: "openArea",
        id: /** @type {HTMLElement} */ (area).dataset.openArea,
      });
      e.stopPropagation();
      return;
    }
    const up = /** @type {HTMLElement | null} */ (
      /** @type {HTMLElement} */ (e.target).closest(
        "[data-upgrade-relay],[data-polish-upgrade],[data-dismiss-polish],[data-review-all]",
      )
    );
    if (up) {
      const d = up.dataset;
      if (d.reviewAll) {
        vscode.postMessage({ type: "reviewAll", action: d.reviewAll });
      } else if (d.dismissPolish !== undefined) {
        vscode.postMessage({ type: "dismissPolish" });
      } else if (d.polishUpgrade !== undefined) {
        vscode.postMessage({ type: "polishUpgrade" });
      } else {
        vscode.postMessage({ type: "upgradeRelay" });
      }
      e.stopPropagation();
      return;
    }
    const jump = /** @type {HTMLElement | null} */ (
      /** @type {HTMLElement} */ (e.target).closest(
        "[data-goto],[data-run-slice],[data-plan-milestone],[data-theater]",
      )
    );
    if (jump) {
      const d = jump.dataset;
      if (d.goto) {
        vscode.postMessage({ type: "openTab", tab: d.goto });
      } else if (d.runSlice) {
        vscode.postMessage({ type: "runSlice", path: d.runSlice });
      } else if (d.planMilestone !== undefined) {
        vscode.postMessage({ type: "planMilestone" });
      } else if (d.theater !== undefined) {
        vscode.postMessage({ type: "openTheater", id: d.theater || undefined });
      }
      e.stopPropagation();
      return;
    }
    const pick = /** @type {HTMLElement} */ (e.target).closest("[data-review]");
    if (pick) {
      const d = /** @type {HTMLElement} */ (pick).dataset;
      vscode.postMessage({ type: "review", action: d.review, id: d.id });
      e.stopPropagation();
      return;
    }
    const t = /** @type {HTMLElement} */ (e.target).closest(
      "[data-stop-all],[data-side-chat],[data-stop-node],[data-open-chat],[data-finished],[data-team-toggle],[data-edit],[data-new],[data-workflows],[data-open],[data-chat],[data-plan-more],[data-plan-less]",
    );
    if (!t) {
      return;
    }
    const d = /** @type {HTMLElement} */ (t).dataset;
    if (d.finished !== undefined) {
      showFinished = !showFinished;
      render();
      e.stopPropagation();
      return;
    }
    if (d.teamToggle !== undefined) {
      teamCollapsed = !teamCollapsed;
      vscode.setState({ ...(vscode.getState() ?? {}), teamCollapsed });
      render();
      e.stopPropagation();
      return;
    }
    if (d.stopNode) {
      vscode.postMessage({ type: "stopNode", sessionId: d.stopNode });
      e.stopPropagation();
      return;
    }
    if (d.openChat) {
      vscode.postMessage({ type: "openChat", chatId: d.openChat });
      e.stopPropagation();
      return;
    }
    if (d.planMore || d.planLess) {
      if (d.planMore) {
        openPlans.add(d.planMore);
      } else {
        openPlans.delete(d.planLess);
      }
      render();
      e.stopPropagation();
      return;
    }
    if (d.sideChat !== undefined) {
      vscode.postMessage({
        type: "sideQuestion",
        chatId: d.sideChat || undefined,
      });
    } else if (d.stopAll !== undefined) {
      vscode.postMessage({ type: "stopAll" });
    } else if (d.edit) {
      vscode.postMessage({ type: "edit", agent: d.edit });
    } else if (d.new !== undefined) {
      vscode.postMessage({ type: "new" });
    } else if (d.workflows !== undefined) {
      vscode.postMessage({ type: "workflows" });
    } else if (d.chat !== undefined) {
      vscode.postMessage({ type: "chat" });
    } else if (d.open) {
      vscode.postMessage({ type: "open", agent: d.open });
    }
    e.stopPropagation();
  };
  root.addEventListener("click", onClick);
  inboxRoot?.addEventListener("click", onClick);
  root.addEventListener("keydown", (e) => {
    const t = /** @type {HTMLElement} */ (e.target);
    if ((e.key === "Enter" || e.key === " ") && t.dataset.edit) {
      e.preventDefault();
      vscode.postMessage({ type: "edit", agent: t.dataset.edit });
    }
  });

  vscode.onMessage((e) => {
    if (e.data?.type !== "state") {
      return;
    }
    state = e.data.state;
    work = e.data.work;
    review = e.data.review ?? [];
    checks = e.data.checks ?? [];
    knowledge = e.data.knowledge ?? [];
    legacyUpgrade = e.data.legacyUpgrade;
    polishBanner = !!e.data.polishBanner;
    dash = e.data.dashboard ?? {};
    skew = (e.data.now ?? Date.now()) - Date.now();
    render();
  });

  // Running timers tick in place, without redrawing the cards
  setInterval(() => {
    root.querySelectorAll("[data-since]").forEach((el) => {
      el.textContent = elapsed(
        Date.now() +
          skew -
          Number(/** @type {HTMLElement} */ (el).dataset.since),
      );
    });
  }, 1000);

  render();
  /** @type {any} */ (window).RelayUI.askUntil(vscode, () => !!state);
})();
