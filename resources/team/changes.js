// @ts-check
// Relay Changes tab: draws what ChangesPanel posts: pending agent changes grouped by chat,
// with Keep / Undo per file, per chat and for everything.
(function () {
  // (its share of the page: the whole page standalone, its own pane in the Cockpit)
  const vscode = /** @type {any} */ (window).RelayUI.pane("changes");
  const { esc, icon, askUntil, elapsed } = /** @type {any} */ (window).RelayUI;

  /** How each kind of work is named on a group (ChangeOwner.source). */
  const SOURCE_LABEL = /** @type {Record<string, string>} */ ({
    chat: "Chat",
    task: "Background task",
    handoff: "Hand-off",
    "review-loop": "Review loop",
    workflow: "Workflow",
    cli: "CLI session",
  });
  const root = /** @type {HTMLElement} */ (vscode.root);
  /** @type {any} */ let state;

  /** @param {any} f */
  function row(f) {
    const counts = `${f.isNew ? '<span class="chg-new">new</span>' : ""}${f.isDeleted ? '<span class="chg-del">deleted</span>' : ""}<span class="chg-add">+${Number(f.added) || 0}</span><span class="chg-del">-${Number(f.removed) || 0}</span>`;
    return `<li class="chg-row">
      <button class="chg-file" data-act="openDiff" data-path="${esc(f.path)}" title="Open the diff of ${esc(f.path)}">
        <span class="chg-name">${esc(f.name)}</span>${f.dir ? `<span class="chg-dir">${esc(f.dir)}</span>` : ""}
      </button>
      ${f.agent ? `<span class="chg-by" title="Last written by ${esc(f.agent)}">by ${esc(f.agent)}</span>` : ""}
      <span class="chg-counts">${counts}</span>
      <span class="chg-btns"><button class="btn sm" data-act="keep" data-path="${esc(f.path)}" title="Keep this change">Keep</button><button class="btn sm" data-act="undo" data-path="${esc(f.path)}" title="Undo this change">Undo</button></span>
    </li>`;
  }

  /** Where a group's changes came from and why they are here. @param {any} g */
  function provenance(g) {
    const source = SOURCE_LABEL[String(g.source || "")] || "";
    const parts = [];
    if (source) {
      parts.push(
        `<span class="chg-pill chg-source" title="Where these changes were made">${esc(source)}</span>`,
      );
    }
    if (g.chatId) {
      parts.push(
        `<button class="chg-open link" data-act="openChat" data-chat-id="${esc(g.chatId)}" title="Open the chat that made these changes">${icon("link-external")}Open chat</button>`,
      );
    }
    if (g.spec) {
      parts.push(
        `<span class="chg-pill chg-spec" title="Slice spec ${esc(g.spec)}">${icon("milestone")}${esc(String(g.spec).split("/").pop())}</span>`,
      );
    }
    if (g.reason && g.reason !== source) {
      parts.push(
        `<span class="chg-pill chg-why" title="Why these files are listed here, not in the chat's Keep/Undo bar">${icon("info")}${esc(g.reason)}</span>`,
      );
    }
    const at = Number(g.updatedAt) || 0;
    if (at) {
      parts.push(
        `<span class="chg-age" title="${esc(new Date(at).toLocaleString())}">${esc(elapsed(Date.now() - at))} ago</span>`,
      );
    }
    return parts.length ? `<div class="chg-prov">${parts.join("")}</div>` : "";
  }

  /** @param {any} g */
  function group(g) {
    const ic =
      g.chatId && String(g.chatId).startsWith("task-")
        ? "tasklist"
        : g.chatId
          ? "comment-discussion"
          : "files";
    const n = g.files.length;
    const title = g.chatId
      ? `<button class="chg-title link" data-act="openChat" data-chat-id="${esc(g.chatId)}" title="Open this chat">${esc(g.label)}</button>`
      : `<span class="chg-title">${esc(g.label)}</span>`;
    const meta = [`${n} file${n === 1 ? "" : "s"}`, g.folder]
      .filter(Boolean)
      .map(esc)
      .join(" · ");
    return `<section class="chg-group">
      <div class="chg-head">${icon(ic)}${title}<span class="chg-meta">${meta}</span><span class="chg-spacer"></span>
        <button class="btn sm primary" data-act="keepGroup" data-key="${esc(g.key)}" title="Keep every change in this chat">Keep</button><button class="btn sm danger" data-act="undoGroup" data-key="${esc(g.key)}" data-label="${esc(g.label)}" title="Undo every change in this chat">Undo</button>
      </div>
      ${provenance(g)}
      <ul class="chg-files">${g.files.map(row).join("")}</ul>
    </section>`;
  }

  function render() {
    const groups = (state && state.groups) || [];
    if (!groups.length) {
      root.innerHTML = `<div class="empty-card"><div class="empty-card-head">${icon("check")}<span>No pending changes</span></div>
        <span>Files your agents change outside inline chat diffs appear here, grouped by chat, until you keep or undo them.</span></div>`;
      return;
    }
    root.innerHTML = `<div class="top-actions"><button class="btn primary" data-act="keepAll">${icon("check-all")}Keep all</button><button class="btn danger" data-act="undoAll">${icon("discard")}Undo all</button></div>
      <p class="chg-explain">${icon("info")}Changes held outside inline chat diffs — click any chat or file to inspect.</p>
      ${groups.map(group).join("")}`;
  }

  root.addEventListener("click", (e) => {
    const el = /** @type {HTMLElement | null} */ (
      /** @type {HTMLElement} */ (e.target).closest("[data-act]")
    );
    if (!el) {
      return;
    }
    const d = el.dataset;
    vscode.postMessage({
      type: d.act,
      path: d.path,
      key: d.key,
      label: d.label,
      chatId: d.chatId,
    });
  });

  vscode.onMessage((e) => {
    const m = e.data;
    if (m && m.type === "state") {
      state = m;
      render();
    }
  });

  askUntil(vscode, () => !!state);
})();
