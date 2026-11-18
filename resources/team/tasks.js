// Relay tasks panel: the task inbox TasksPanel posts; add, reorder, stop, retry, open.
// @ts-check
(function () {
  // (its share of the page: the whole page standalone, its own pane in the Cockpit)
  const vscode = /** @type {any} */ (window).RelayUI.pane("tasks");
  const { esc, icon, MARK, syncMarks } = /** @type {any} */ (window).RelayUI;
  const root = /** @type {HTMLElement} */ (vscode.root);
  const form = /** @type {HTMLFormElement} */ (document.getElementById("add"));
  const text = /** @type {HTMLTextAreaElement} */ (
    document.getElementById("text")
  );
  const agent = /** @type {HTMLSelectElement} */ (
    document.getElementById("agent")
  );
  const workflow = /** @type {HTMLSelectElement} */ (
    document.getElementById("workflow")
  );
  /** @type {any} */ let state;
  let skew = 0;

  /** @param {number} ms */
  function ago(ms) {
    const m = Math.floor(ms / 60000);
    if (m < 1) {
      return "just now";
    }
    if (m < 60) {
      return `${m}m ago`;
    }
    const h = Math.floor(m / 60);
    return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
  }
  /** @param {number} ms */
  function took(ms) {
    const s = Math.round(ms / 1000);
    return s < 60
      ? `${s}s`
      : s < 3600
        ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`
        : `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, "0")}m`;
  }

  const STATUS = {
    queued: "Queued",
    running: "Working",
    "needs-you": "Needs you",
    done: "Done",
    failed: "Failed",
    stopped: "Stopped",
  };
  const PILL = {
    queued: "idle",
    running: "working",
    "needs-you": "waiting",
    done: "done",
    failed: "failed",
    stopped: "idle",
  };

  /** @param {any} t @param {number} i @param {number} n */
  function card(t, i, n) {
    const now = Date.now() + skew;
    const lead =
      t.status === "running"
        ? MARK
        : t.status === "needs-you"
          ? '<span class="dot"></span>'
          : "";
    const time =
      t.status === "running" || t.status === "needs-you"
        ? `<span data-since="${t.startedAt}">${took(now - t.startedAt)}</span>`
        : t.endedAt
          ? `${ago(now - t.endedAt)} · took ${took(t.endedAt - (t.startedAt ?? t.endedAt))}`
          : `added ${ago(now - t.createdAt)}`;
    const btn = (
      /** @type {string} */ act,
      /** @type {string} */ ic,
      /** @type {string} */ label,
      extra = "",
    ) =>
      `<button class="icon-btn" data-act="${act}" data-id="${esc(t.id)}" ${extra} title="${esc(label)}" aria-label="${esc(label)}">${icon(ic)}</button>`;
    const actions = [
      t.status === "queued" && i > 0
        ? btn("move", "arrow-up", "Move up", 'data-by="-1"')
        : "",
      t.status === "queued" && i < n - 1
        ? btn("move", "arrow-down", "Move down", 'data-by="1"')
        : "",
      t.status === "running" || t.status === "needs-you"
        ? btn("stop", "debug-stop", "Stop")
        : "",
      t.status === "done" || t.status === "failed" || t.status === "stopped"
        ? btn("retry", "debug-restart", "Run again (continues its chat)")
        : "",
      t.status !== "queued"
        ? btn("open", "comment-discussion", "Open its chat")
        : "",
      t.status !== "running" && t.status !== "needs-you"
        ? btn("remove", "trash", "Remove")
        : "",
    ].join("");
    return `<article class="task ${esc(t.status)}">
      <div class="task-head">
        <span class="pill ${PILL[t.status]}">${lead}${STATUS[t.status]}</span>
        <span class="task-agent">${esc(t.agent)}</span>
        <span class="lane-spacer"></span>
        <span class="task-actions">${actions}</span>
      </div>
      <div class="task-text">${esc(t.text)}</div>
      ${t.waitingFor ? `<div class="task-note waiting">${icon("bell")} Waiting for you: ${esc(t.waitingFor)} <button class="btn sm primary" data-act="answer" data-id="${esc(t.id)}">Answer</button></div>` : ""}
      ${t.result && t.status !== "running" ? `<div class="task-note">${esc(t.result.split("\n")[0].slice(0, 200))}</div>` : ""}
      <div class="task-time">${time}</div>
    </article>`;
  }

  /** The agent dropdown: only on new data (redrawing it every second would close it under the user). */
  function renderAgents() {
    const chosen = agent.value;
    agent.innerHTML = state.agents
      .map(
        /** @param {any} a */ (a) =>
          `<option value="${esc(a.name)}">${esc(a.name)}</option>`,
      )
      .join("");
    agent.value = state.agents.some(
      /** @param {any} a */ (a) => a.name === chosen,
    )
      ? chosen
      : ((
          state.agents.find(/** @param {any} a */ (a) => a.isDefault) ??
          state.agents[0]
        )?.name ?? "");
    const flow = workflow.value;
    workflow.innerHTML = `<option value="">None</option>${(state.workflows ?? []).map(/** @param {any} w */ (w) => `<option value="${esc(w.command)}" title="${esc(w.stages)}">${esc(w.name)}</option>`).join("")}`;
    workflow.value = (state.workflows ?? []).some(
      /** @param {any} w */ (w) => w.command === flow,
    )
      ? flow
      : "";
    /** @type {HTMLElement} */ (workflow.closest("label")).hidden = !(
      state.workflows ?? []
    ).length;
  }

  function render() {
    if (!state) {
      return;
    }
    const by = (/** @type {string[]} */ ...s) =>
      state.tasks.filter(/** @param {any} t */ (t) => s.includes(t.status));
    const active = by("running", "needs-you");
    const queued = by("queued");
    const finished = by("done", "failed", "stopped").sort(
      /** @param {any} a @param {any} b */ (a, b) =>
        (b.endedAt ?? 0) - (a.endedAt ?? 0),
    );
    const section = (
      /** @type {string} */ title,
      /** @type {any[]} */ list,
      extra = "",
    ) =>
      list.length
        ? `<h2>${title} <span class="count">${list.length}</span>${extra}</h2>${list.map((t, i) => card(t, i, list.length)).join("")}`
        : "";
    const pause = `<button class="btn sm" data-act="pause">${icon(state.paused ? "debug-start" : "debug-pause")}${state.paused ? "Resume queue" : "Pause queue"}</button>`;
    root.innerHTML = [
      state.paused
        ? `<p class="paused">${icon("debug-pause")} The queue is paused: queued tasks wait. ${pause}</p>`
        : "",
      section("Running", active),
      section(
        "Queued",
        queued,
        state.paused ? "" : `<span class="h2-actions">${pause}</span>`,
      ),
      section(
        "Finished",
        finished,
        `<span class="h2-actions"><button class="btn sm" data-act="clear">Clear</button></span>`,
      ),
      state.tasks.length
        ? ""
        : '<p class="empty">No tasks yet. Describe one above: it runs in the background in its own chat, one after another, and you get a notification when it finishes or needs you.</p>',
    ].join("");
    syncMarks(root);
  }

  function submit() {
    const value = text.value.trim();
    if (!value || !agent.value) {
      return;
    }
    vscode.postMessage({
      type: "add",
      text: value,
      agent: agent.value,
      workflow: workflow.value || undefined,
    });
    text.value = "";
  }
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    submit();
  });
  text.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submit();
    }
  });
  root.addEventListener("click", (e) => {
    const b = /** @type {HTMLElement} */ (e.target).closest("[data-act]");
    if (!b) {
      return;
    }
    const d = /** @type {HTMLElement} */ (b).dataset;
    vscode.postMessage({
      type: d.act,
      id: d.id,
      by: d.by ? Number(d.by) : undefined,
    });
  });
  vscode.onMessage((e) => {
    if (e.data?.type === "state") {
      state = e.data;
      skew = e.data.now - Date.now();
      renderAgents();
      render();
    }
  });
  // Running tasks' timers tick in place (a full redraw every second would swallow clicks)
  setInterval(() => {
    root.querySelectorAll("[data-since]").forEach((el) => {
      el.textContent = took(
        Date.now() +
          skew -
          Number(/** @type {HTMLElement} */ (el).dataset.since),
      );
    });
  }, 1000);
  /** @type {any} */ (window).RelayUI.askUntil(vscode, () => !!state);
})();
