// Relay Cockpit: the tab strip over the panes (each pane is its own page script: team.js,
// changes.js, ...), the header buttons, and a live count badge per tab. Tabs only toggle
// `hidden`, so switching never reloads a pane or loses its scroll.
// @ts-check
(function () {
  const { getApi } = /** @type {any} */ (window).RelayUI;
  const vscode = getApi();

  /** The tab shown, and the pending files in Changes (-1 until its first state: shown until then). */
  let currentTab =
    /** @type {HTMLElement | null} */ (
      document.querySelector("[data-tab-btn].active")
    )?.dataset.tabBtn ?? "";
  let changesCount = -1;
  /** The pending files the Dashboard counts (its changes summary): the same changes, seen from the team pane. */
  let dashChangesCount = 0;

  /**
   * Changes has its tab only while it has files, or while it is the tab shown (a focus command
   * opens it). Never hidden while the Dashboard counts pending files, even before Changes posts.
   */
  function syncChangesTab() {
    const btn = /** @type {HTMLElement | null} */ (
      document.querySelector('[data-tab-btn="changes"]')
    );
    if (btn) {
      btn.hidden =
        changesCount === 0 && dashChangesCount === 0 && currentTab !== "changes";
    }
  }

  /** @param {string} tab */
  function show(tab) {
    currentTab = tab;
    document.querySelectorAll("[data-tab-btn]").forEach((b) => {
      const on = /** @type {HTMLElement} */ (b).dataset.tabBtn === tab;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", String(on));
    });
    document.querySelectorAll(".cockpit-pane").forEach((s) => {
      /** @type {HTMLElement} */ (s).hidden =
        /** @type {HTMLElement} */ (s).dataset.tab !== tab;
    });
    syncChangesTab();
  }

  document.addEventListener("click", (e) => {
    const t = /** @type {HTMLElement} */ (e.target).closest(
      "[data-tab-btn],[data-ck-theater],[data-ck-popout]",
    );
    if (!t) {
      return;
    }
    const d = /** @type {HTMLElement} */ (t).dataset;
    if (d.tabBtn) {
      show(d.tabBtn);
      vscode.postMessage({ type: "cockpit.tab", tab: d.tabBtn });
    } else if (d.ckTheater !== undefined) {
      vscode.postMessage({ type: "cockpit.theater" });
    } else if (d.ckPopout !== undefined) {
      vscode.postMessage({ type: "cockpit.popOut" });
    }
  });

  /** Arrow keys move along the tab strip (ARIA tabs). */
  document.addEventListener("keydown", (e) => {
    const t = /** @type {HTMLElement} */ (e.target);
    if (
      !t.dataset?.tabBtn ||
      (e.key !== "ArrowRight" && e.key !== "ArrowLeft")
    ) {
      return;
    }
    const all = /** @type {HTMLElement[]} */ ([
      ...document.querySelectorAll("[data-tab-btn]"),
    ]).filter((b) => !b.hidden);
    const next =
      all[
        (all.indexOf(t) + (e.key === "ArrowRight" ? 1 : all.length - 1)) %
          all.length
      ];
    next.focus();
    next.click();
    e.preventDefault();
  });

  /** @param {string} tab @param {number} n */
  function badge(tab, n) {
    const el = /** @type {HTMLElement | null} */ (
      document.querySelector(`[data-badge="${tab}"]`)
    );
    if (!el) {
      return;
    }
    el.hidden = !n;
    el.textContent = n > 99 ? "99+" : String(n);
  }

  /** Counts read from the state each pane receives (no extra messages from the host). */
  const counters = /** @type {Record<string, (d: any) => void>} */ ({
    team: (d) => {
      badge("work", (d.work?.running ?? []).length);
      badge("inbox", (d.review ?? []).length);
      dashChangesCount = Number(d.dashboard?.changesSummary?.files) || 0;
      if (changesCount < 0) {
        badge("changes", dashChangesCount);
      }
      syncChangesTab();
    },
    changes: (d) => {
      changesCount = (d.groups ?? []).reduce(
        /** @param {number} n @param {any} g */ (n, g) =>
          n + (g.files?.length ?? 0),
        0,
      );
      badge("changes", changesCount);
      syncChangesTab();
    },
    tasks: (d) =>
      badge(
        "tasks",
        (d.tasks ?? []).filter(
          /** @param {any} t */ (t) =>
            t.status === "queued" ||
            t.status === "running" ||
            t.status === "needs-you",
        ).length,
      ),
    knowledge: (d) =>
      badge(
        "packs",
        (d.packs ?? []).filter(/** @param {any} p */ (p) => p.staleCount > 0)
          .length + (d.uncoveredModules ?? []).length,
      ),
    plan: (d) => badge("plan", d.board?.building ?? 0),
  });

  window.addEventListener("message", (e) => {
    const d = e.data;
    if (d?.type === "cockpit.tab" && typeof d.tab === "string") {
      show(d.tab);
      return;
    }
    if (d?.type === "state" && typeof d.pane === "string" && counters[d.pane]) {
      try {
        counters[d.pane](d);
      } catch {
        /* a count is never worth breaking the page */
      }
    }
  });

  vscode.postMessage({ type: "cockpit.ready" });
})();
