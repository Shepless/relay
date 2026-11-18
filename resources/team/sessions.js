// Relay sessions panel: Relay's chats and sessions started outside Relay, by runner.
// @ts-check
(function () {
  // (its share of the page: the whole page standalone, its own pane in the Cockpit)
  const vscode = /** @type {any} */ (window).RelayUI.pane("sessions");
  const { esc, icon } = /** @type {any} */ (window).RelayUI;
  const root = /** @type {HTMLElement} */ (vscode.root);
  /** @type {any} */ let state;
  let busy = false;
  let filter = "";
  let skew = 0;
  /** Sections shown in full (the rest show their first few rows); kept across reloads. */
  const expanded = new Set(
    /** @type {string[]} */ ((vscode.getState() ?? {}).expanded ?? []),
  );
  const FIRST = { relay: 8, runner: 5 };
  /** External runner groups folded away (click the runner's name); kept across reloads. */
  const collapsed = new Set(
    /** @type {string[]} */ ((vscode.getState() ?? {}).collapsed ?? []),
  );
  const saveState = () =>
    vscode.setState({ expanded: [...expanded], collapsed: [...collapsed] });

  /** @param {string} key @param {any[]} rows @param {number} first @param {(r: any) => string} draw */
  function section(key, rows, first, draw) {
    const all = expanded.has(key) || filter || rows.length <= first + 1;
    const shown = all ? rows : rows.slice(0, first);
    const more = all
      ? ""
      : `<button class="btn sm" data-more="${esc(key)}">Show all ${rows.length}</button>`;
    const less =
      expanded.has(key) && rows.length > first + 1 && !filter
        ? `<button class="btn sm" data-less="${esc(key)}">Show fewer</button>`
        : "";
    return `<div class="rows">${shown.map(draw).join("")}</div>${more}${less}`;
  }

  /** @param {any} s */
  /** @param {string} name */
  const runnerIcon = (name) =>
    /claude/i.test(name)
      ? "claude"
      : /gemini|antigravity|agy/i.test(name)
        ? "google-gemini"
        : /codex|openai/i.test(name)
          ? "openai"
          : "plug";

  /** @param {number} at */
  function ago(at) {
    const s = Math.max(0, (Date.now() + skew - at) / 1000);
    if (s < 60) {
      return "now";
    }
    if (s < 3600) {
      return `${Math.floor(s / 60)}m`;
    }
    if (s < 86400) {
      return `${Math.floor(s / 3600)}h`;
    }
    if (s < 86400 * 7) {
      return `${Math.floor(s / 86400)}d`;
    }
    return new Date(at).toLocaleDateString(undefined, {
      day: "numeric",
      month: "short",
    });
  }

  /** @param {any} r */
  const matches = (r) =>
    !filter ||
    `${r.title} ${r.agent ?? ""} ${r.folder ?? ""}`
      .toLowerCase()
      .includes(filter);

  /** @param {string} action @param {string} id @param {string} ic @param {string} label */
  const act = (action, id, ic, label) =>
    `<button class="icon-btn" data-act="${action}" data-id="${esc(id)}" title="${label}" aria-label="${label}">${icon(ic)}</button>`;

  /** @param {any} r @param {string} ic @param {boolean} showFolder @param {boolean} [archived] */
  function row(r, ic, showFolder, archived = false) {
    const meta = [
      r.agent && !showFolder ? esc(r.agent) : "",
      showFolder && r.folderLabel
        ? `<span class="${r.elsewhere ? "elsewhere" : ""}" title="${esc(r.folder)}">${icon("folder")} ${esc(r.folderLabel)}${r.elsewhere ? " · other project" : ""}</span>`
        : "",
      r.turns ? `${r.turns} turn${r.turns === 1 ? "" : "s"}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const actions = archived
      ? act("restore", r.id, "discard", "Restore") +
        act("delete", r.id, "trash", "Delete")
      : act("rename", r.id, "edit", "Rename") +
        act("archive", r.id, "archive", "Archive");
    return `<div class="row" tabindex="0" ${archived ? "" : `data-open="${esc(r.id)}"`} title="${esc(r.title)}">
      ${icon(ic)}<span class="row-title">${esc(r.title)}</span><span class="row-side"><span class="row-time">${ago(r.updatedAt)}</span><span class="row-actions">${actions}</span></span>
      ${meta ? `<span class="row-meta">${meta}</span>` : ""}
    </div>`;
  }

  function render() {
    const toolbar = `<div class="top-actions"><button class="btn primary" data-action="new" title="New Relay chat (⌘⇧;)">${icon("add")}New chat</button><button class="btn" data-action="refresh" title="Refresh">${icon(busy ? "loading spin" : "refresh")}Refresh</button></div>
      <div class="toolbar">
        <input class="search" type="search" placeholder="Filter sessions" aria-label="Filter sessions" value="${esc(filter)}">
      </div>`;
    if (!state) {
      root.innerHTML = `${toolbar}<p class="empty">Loading…</p>`;
      return;
    }
    const relay = state.relay.filter(matches);
    const runners = Object.entries(state.external)
      .map(
        ([runner, rows]) =>
          /** @type {[string, any[]]} */ ([
            runner,
            /** @type {any[]} */ (rows).filter(matches),
          ]),
      )
      .filter(([, rows]) => rows.length);
    const externalCount = runners.reduce((n, [, rows]) => n + rows.length, 0);
    root.innerHTML = `
      ${toolbar}
      <h2>Relay <span class="count">${relay.length}</span></h2>
      ${relay.length ? section("relay", relay, FIRST.relay, /** @param {any} r */ (r) => row(r, "comment-discussion", false)) : '<p class="empty">No Relay chats yet.</p>'}
      <h2>External <span class="count">${externalCount}</span></h2>
      <p class="hint">Started outside Relay, in a runner's CLI. Open one to continue it here, in its own folder; it then moves to Relay.</p>
      ${
        runners.length
          ? runners
              .map(
                ([runner, rows]) => `
        <button class="runner" data-collapse="${esc(runner)}" aria-expanded="${!collapsed.has(runner)}">${icon(collapsed.has(runner) ? "chevron-right" : "chevron-down")}${icon(runnerIcon(runner))}${esc(runner)} <span class="count">${rows.length}</span></button>
        ${collapsed.has(runner) ? "" : section(`runner:${runner}`, rows, FIRST.runner, /** @param {any} r */ (r) => row(r, "terminal", true))}`,
              )
              .join("")
          : `<p class="empty">${busy ? "Looking for sessions…" : "None found."}</p>`
      }
      ${
        state.archived.length
          ? `
        <h2><button class="link section-toggle" data-${expanded.has("archived") ? "less" : "more"}="archived">${icon(expanded.has("archived") ? "chevron-down" : "chevron-right")}Archived <span class="count">${state.archived.filter(matches).length}</span></button></h2>
        ${
          expanded.has("archived")
            ? `<div class="rows">${state.archived
                .filter(matches)
                .map(
                  /** @param {any} r */ (r) =>
                    row(r, "archive", !!r.folder, true),
                )
                .join("")}</div>`
            : ""
        }`
          : ""
      }`;
  }

  root.addEventListener("click", (e) => {
    const t = /** @type {HTMLElement} */ (e.target).closest(
      "[data-act],[data-open],[data-action],[data-more],[data-less],[data-collapse]",
    );
    if (!t) {
      return;
    }
    const d = /** @type {HTMLElement} */ (t).dataset;
    if (d.act) {
      vscode.postMessage({ type: d.act, id: d.id });
      e.stopPropagation();
      return;
    }
    if (d.collapse) {
      if (collapsed.has(d.collapse)) {
        collapsed.delete(d.collapse);
      } else {
        collapsed.add(d.collapse);
      }
      saveState();
      render();
      return;
    }
    if (d.more || d.less) {
      if (d.more) {
        expanded.add(d.more);
      } else {
        expanded.delete(/** @type {string} */ (d.less));
      }
      saveState();
      render();
      return;
    }
    if (d.open) {
      vscode.postMessage({ type: "open", id: d.open });
    } else if (d.action) {
      vscode.postMessage({ type: d.action });
    }
  });
  root.addEventListener("keydown", (e) => {
    const t = /** @type {HTMLElement} */ (e.target);
    if ((e.key === "Enter" || e.key === " ") && t.dataset.open) {
      e.preventDefault();
      vscode.postMessage({ type: "open", id: t.dataset.open });
    }
  });
  root.addEventListener("input", (e) => {
    const t = /** @type {HTMLInputElement} */ (e.target);
    if (!t.classList.contains("search")) {
      return;
    }
    filter = t.value.trim().toLowerCase();
    const pos = t.selectionStart;
    render();
    const input = /** @type {HTMLInputElement} */ (
      root.querySelector(".search")
    );
    input.focus();
    input.setSelectionRange(pos, pos);
  });

  vscode.onMessage((e) => {
    if (e.data?.type === "state") {
      state = e.data;
      skew = (e.data.now ?? Date.now()) - Date.now();
      render();
    }
    if (e.data?.type === "busy") {
      busy = !!e.data.busy;
      render();
    }
  });

  render();
  /** @type {any} */ (window).RelayUI.askUntil(vscode, () => !!state);
})();
