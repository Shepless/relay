// Relay Knowledge tab: draws what KnowledgePanel posts: the project's Knowledge Packs (health,
// scope, effort floor, reviewers, cost), modules without one, and the pack actions.
// @ts-check
(function () {
  // (its share of the page: the whole page standalone, its own pane in the Cockpit)
  const vscode = /** @type {any} */ (window).RelayUI.pane("knowledge");
  const { esc, icon } = /** @type {any} */ (window).RelayUI;
  const root = /** @type {HTMLElement} */ (vscode.root);
  /** @type {any[]} */ let packs = [];
  /** @type {any[]} */ let uncoveredModules = [];
  let loaded = false;
  /** The filter text (kept across reloads). */
  let query = String((vscode.getState() ?? {}).query ?? "");

  /** 12345 → "12.3k". @param {number} n */
  const kilo = (n) =>
    n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n ?? 0);

  // The toolbar is drawn once: redraws of the list never take the focus from the filter
  root.innerHTML = `<div class="top-actions">
      <button class="btn primary" data-draft-pack="" title="Lead researches a folder or topic and proposes a pack for you to approve">${icon("add")}Draft pack…</button>
      <button class="btn" data-pin-area="" title="Pin Knowledge Packs onto your Relay chat">${icon("pinned")}Pin in chat…</button>
      <button class="btn" data-check-knowledge title="Find knowledge that may be out of date">${icon("history")}Check health</button>
      <button class="btn" data-rules title="Rules every agent follows, on any runner (this project's and the shared ones)">${icon("law")}House rules…</button>
    </div>
    <div class="kn-toolbar">
      <input type="search" id="kn-filter" placeholder="Filter knowledge packs…" aria-label="Filter knowledge packs" spellcheck="false">
    </div>
    <div id="kn-list"><p class="empty">Loading…</p></div>`;
  const filter = /** @type {HTMLInputElement} */ (
    document.getElementById("kn-filter")
  );
  const list = /** @type {HTMLElement} */ (document.getElementById("kn-list"));
  filter.value = query;

  /** @param {any} p */
  const matches = (p) => {
    const q = query.trim().toLowerCase();
    return (
      !q ||
      [p.name, p.title, p.description, ...(p.requireReview ?? [])].some((s) =>
        String(s ?? "")
          .toLowerCase()
          .includes(q),
      )
    );
  };

  /** @param {string} text @param {string} [cls] */
  const badge = (text, cls) =>
    `<span class="kp-badge${cls ? ` ${cls}` : ""}">${esc(text)}</span>`;

  /** @param {any} p */
  function card(p) {
    const stale = p.staleCount > 0;
    const dot = `<span class="kp-dot ${stale ? "stale" : "ok"}" title="${stale ? `${esc(String(p.staleCount))} item(s) may be out of date` : "Up to date"}"></span>`;
    const scope =
      p.scope === "shared"
        ? `<span class="kp-scope" title="Shared: every project">${icon("globe")}</span>`
        : `<span class="kp-scope" title="This project">${icon("repo")}</span>`;
    const meta = [
      p.everyone ? badge("everyone") : "",
      p.minEffort ? badge(`min: ${p.minEffort}`) : "",
      p.requireReview?.length
        ? badge(`review: ${p.requireReview.join(", ")}`)
        : "",
      badge(
        `${p.files} file${p.files === 1 ? "" : "s"} · ~${kilo(p.tokens)} tok`,
        "quiet",
      ),
    ].join("");
    return `<div class="kp-card">
      <div class="kp-head">${dot}<button class="link kp-title" data-open-area="${esc(p.name)}" title="Open ${esc(p.title)}">${esc(p.title)}</button>${scope}
        <span class="kp-spacer"></span>
        ${stale ? `<button class="btn sm" data-refresh-knowledge="${esc(p.name)}">Refresh…</button>` : ""}
        <button class="btn sm ${p.pinned ? "primary" : ""} kp-pin" data-pin-area="${esc(p.name)}" title="${p.pinned ? `Unpin #${esc(p.name)} from chat` : `Pin #${esc(p.name)} in chat`}" aria-pressed="${p.pinned ? "true" : "false"}">${icon("pinned")}${p.pinned ? "Pinned" : "Pin"}</button></div>
      ${p.description ? `<div class="kp-desc" title="${esc(p.description)}">${esc(p.description)}</div>` : ""}
      <div class="kp-meta">${meta}</div>
    </div>`;
  }

  function render() {
    if (!loaded) {
      return;
    }
    const shown = packs.filter(matches);
    const nudges = uncoveredModules
      .map(
        /** @param {any} m */ (
          m,
        ) => `<div class="kp-nudge">${icon("lightbulb")}<span class="kp-nudge-text"><b>${esc(m.modulePath)}</b> has no Knowledge Pack <span class="kp-lines">+${esc(String(m.addedLines))} lines</span></span>
        <button class="btn sm primary" data-draft-pack="${esc(m.modulePath)}">Draft pack…</button>
        <button class="btn sm" data-ignore-module="${esc(m.modulePath)}">Ignore</button></div>`,
      )
      .join("");
    const body = packs.length
      ? shown.length
        ? `<div class="kp-list">${shown.map(card).join("")}</div>`
        : `<p class="empty">No pack matches “${esc(query.trim())}”.</p>`
      : '<p class="empty">No knowledge packs yet. Draft one for a folder or topic, or let the Librarian suggest one as your team works.</p>';
    list.innerHTML = `${nudges ? `<div class="kp-nudges">${nudges}</div>` : ""}
      <div class="kn-head"><h2>Packs <span class="count">${shown.length}${query.trim() ? ` of ${packs.length}` : ""}</span></h2></div>
      ${body}`;
  }

  filter.addEventListener("input", () => {
    query = filter.value;
    vscode.setState({ ...(vscode.getState() ?? {}), query });
    render();
  });

  root.addEventListener("click", (e) => {
    const t = /** @type {HTMLElement | null} */ (
      /** @type {HTMLElement} */ (e.target).closest(
        "[data-open-area],[data-pin-area],[data-draft-pack],[data-ignore-module],[data-refresh-knowledge],[data-check-knowledge],[data-rules]",
      )
    );
    if (!t) {
      return;
    }
    const d = t.dataset;
    if (d.openArea) {
      vscode.postMessage({ type: "openArea", id: d.openArea });
    } else if (d.pinArea !== undefined) {
      vscode.postMessage({ type: "pinKnowledge", id: d.pinArea || undefined });
    } else if (d.draftPack !== undefined) {
      vscode.postMessage({ type: "draftPack", path: d.draftPack || undefined });
    } else if (d.ignoreModule) {
      vscode.postMessage({ type: "ignoreModule", path: d.ignoreModule });
    } else if (d.refreshKnowledge) {
      vscode.postMessage({ type: "refreshKnowledge", id: d.refreshKnowledge });
    } else if (d.checkKnowledge !== undefined) {
      vscode.postMessage({ type: "checkKnowledge" });
    } else if (d.rules !== undefined) {
      vscode.postMessage({ type: "rules" });
    }
    e.stopPropagation();
  });

  vscode.onMessage((e) => {
    if (e.data?.type !== "state") {
      return;
    }
    packs = e.data.packs ?? [];
    uncoveredModules = e.data.uncoveredModules ?? [];
    loaded = true;
    render();
  });
  // (asked again until the state comes: a pane added after the page loaded misses the first ask)
  /** @type {any} */ (window).RelayUI.askUntil(vscode, () => loaded);
})();
