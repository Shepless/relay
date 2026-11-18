// Relay Run Theater: draws what RunTheater posts: runs as lanes (turns, parallel hand-offs,
// consults, review rounds, workflow stages, permissions, steering), live or from a past journal
// file, with a steering bar on runs still working. Every value from the model goes through esc().
// @ts-check
(function () {
  const { esc, icon, MARK, syncMarks, elapsed, askUntil, getApi } =
    /** @type {any} */ (window).RelayUI;
  const vscode = getApi();
  const root = /** @type {HTMLElement} */ (document.getElementById("root"));
  /** @type {any} */ let state;
  /** Runs the user opened or closed (kept across redraws). @type {Map<string, boolean>} */
  const openRuns = new Map();
  /** Runs whose timeline is open (a live redraw keeps it open). @type {Set<string>} */
  const openTimelines = new Set();
  /** Steering notes being typed, per run (a redraw never loses them). @type {Map<string, string>} */
  const drafts = new Map();

  const STATUS_ICON = /** @type {Record<string, string>} */ ({
    done: "pass-filled",
    failed: "error",
    cancelled: "circle-slash",
    refused: "circle-slash",
    "cut-off": "debug-disconnect",
    todo: "circle-large-outline",
  });

  /** @param {string} s */
  const mark = (s) =>
    s === "running" ? MARK : icon(STATUS_ICON[s] ?? "circle-large-outline");
  /** @param {number | undefined} ms */
  const dur = (ms) =>
    typeof ms === "number"
      ? `<span class="th-time">${esc(elapsed(ms))}</span>`
      : "";
  /** @param {string | undefined} t */
  const clock = (t) => (t ? esc(new Date(t).toLocaleTimeString()) : "");
  /** @param {string} t */
  const since = (t) =>
    `<span class="th-time" data-since="${esc(Date.parse(t))}">${esc(elapsed(Date.now() - Date.parse(t)))}</span>`;

  /** @param {any} p */
  function perm(p) {
    const cls = p.outcome
      ? String(p.outcome).startsWith("allow")
        ? "done"
        : "failed"
      : "waiting";
    return `<li class="th-perm ${cls}">${icon(p.outcome ? "shield" : "bell")}<span>${esc(p.title)}</span><span class="th-muted">${esc(p.outcome ?? "waiting for you")}</span></li>`;
  }

  /** A turn and the lanes it started (side by side when it fanned out). @param {any} t */
  function turn(t) {
    const meta = [
      t.kind,
      t.stage ? `stage ${t.stage}` : "",
      t.round > 1 ? `round ${t.round}` : "",
      typeof t.toolCount === "number" ? `${t.toolCount} tools` : "",
      t.changedFiles ? `${t.changedFiles} files` : "",
      t.stopReason && t.stopReason !== "end_turn" ? t.stopReason : "",
    ].filter(Boolean);
    const lanes = t.lanes ?? [];
    return `<div class="th-turn ${esc(t.status)}">
      <div class="th-row"><span class="th-status">${mark(t.status)}</span><b>${esc(t.agent ?? "agent")}</b>
        <span class="th-muted">${esc(meta.join(" · "))}</span><span class="lane-spacer"></span>
        ${t.status === "running" ? since(t.startedAt) : dur(t.ms)}</div>
      ${t.perms?.length ? `<ul class="th-perms">${t.perms.map(perm).join("")}</ul>` : ""}
      ${lanes.length ? `<div class="th-lanes${lanes.length > 1 ? " fan" : ""}">${lanes.map(lane).join("")}</div>` : ""}
    </div>`;
  }

  /** A hand-off, consult, review loop or sign-off as a lane card, its own turns inside. @param {any} l */
  function lane(l) {
    const who = l.as && l.as !== l.callee ? `${l.callee} (${l.as})` : l.callee;
    const tags = [
      l.kind === "consult"
        ? `consult${l.forked ? ", forked" : ""}`
        : l.kind === "review-loop"
          ? "review loop"
          : l.kind === "signoff"
            ? "sign-off"
            : l.parallel
              ? "parallel"
              : "hand-off",
      l.round > 1 ? `round ${l.round}` : "",
      typeof l.files === "number" ? `${l.files} files` : "",
      l.laneViolations ? `${l.laneViolations} out of lane` : "",
      l.result && l.result !== l.status ? l.result : "",
    ].filter(Boolean);
    return `<div class="th-lane ${esc(l.status)}">
      <div class="th-row"><span class="th-status">${mark(l.status)}</span>${icon(l.kind === "consult" ? "comment-discussion" : "arrow-right")}<b>${esc(who)}</b>
        <span class="lane-spacer"></span>${l.status === "running" ? since(l.startedAt) : dur(l.ms)}</div>
      <div class="th-tags">${tags.map((x) => `<span class="th-tag">${esc(x)}</span>`).join("")}</div>
      ${(l.turns ?? []).map(turn).join("")}
    </div>`;
  }

  /** @param {any} wf */
  function workflow(wf) {
    return `<div class="stages" title="${esc(wf.name)} workflow"><span class="stages-name">${icon("run-all")}${esc(wf.name)}</span>
      ${wf.stages.map(/** @param {any} s */ (s) => `<span class="stage ${esc(s.status === "cut-off" ? "stopped" : s.status)}" title="${esc(`${s.stage}: ${s.agent ?? ""} ${s.status}${s.empty ? ", empty result" : ""}`)}">${icon(s.status === "running" ? "loading" : (STATUS_ICON[s.status] ?? "circle-large-outline"))}${esc(s.stage)}${s.rounds > 1 ? `<span class="stage-rounds">×${esc(s.rounds)}</span>` : ""}${s.approved === false ? icon("warning") : ""}</span>`).join(`<span class="stage-arrow">${icon("chevron-right")}</span>`)}
      <span class="th-muted">${esc(wf.status)}${wf.ms ? ` · ${esc(elapsed(wf.ms))}` : ""}</span></div>`;
  }

  /** @param {any} r */
  function round(r) {
    const check =
      r.checkPassed === true
        ? "pass-filled"
        : r.checkPassed === false
          ? "error"
          : "dash";
    return `<div class="th-round ${esc(r.verdict ?? "")}"><div class="th-row"><b>${esc(r.kind)} ${esc(r.round)}</b><span class="lane-spacer"></span>${icon(check)}</div>
      <div class="th-muted">${esc(r.verdict ?? "no verdict")}${typeof r.findings === "number" ? ` · ${esc(r.findings)} findings` : ""}</div></div>`;
  }

  /** @param {any} run */
  function steerBar(run) {
    if (!run.active || !run.chatId) {
      return "";
    }
    return `<div class="th-steer"><input type="text" data-steer-input="${esc(run.id)}" placeholder="Steer this run: a note for its next turn…" aria-label="Steering note" value="${esc(drafts.get(run.id) ?? "")}">
      <button class="btn sm" data-steer="nudge" data-chat="${esc(run.chatId)}" data-run="${esc(run.id)}" title="Delivered at the next turn boundary">${icon("comment")}Nudge</button>
      <button class="btn sm danger" data-steer="interrupt" data-chat="${esc(run.chatId)}" data-run="${esc(run.id)}" title="Stop the current turn and send the note now">${icon("debug-pause")}Interrupt</button></div>`;
  }

  /** @param {any} run @param {number} i */
  function runCard(run, i) {
    const open = openRuns.has(run.id)
      ? openRuns.get(run.id)
      : run.active || i === 0;
    const pills = [
      run.active
        ? `<span class="pill working"><span class="dot"></span>running</span>`
        : `<span class="pill done">finished</span>`,
      run.perms.pending && run.active
        ? `<span class="pill waiting">${icon("bell")}${esc(run.perms.pending)} waiting</span>`
        : "",
      run.spec
        ? `<span class="th-tag" title="Slice spec">${icon("milestone")}${esc(run.spec)}</span>`
        : "",
      run.steers.length
        ? `<span class="th-tag">${icon("comment")}${esc(run.steers.length)} steering</span>`
        : "",
    ].join("");
    return `<details class="th-run${run.active ? " active" : ""}" data-run-id="${esc(run.id)}"${open ? " open" : ""}>
      <summary class="th-run-head">${icon("chevron-right")}<b class="th-run-label">${esc(run.label)}</b>${pills}<span class="lane-spacer"></span>
        <span class="th-muted">${clock(run.startedAt)}</span>
        ${run.chatId ? `<button class="icon-btn" data-open-chat="${esc(run.chatId)}" title="Open the chat" aria-label="Open the chat">${icon("comment-discussion")}</button>` : ""}</summary>
      ${steerBar(run)}
      ${run.workflows.map(workflow).join("")}
      ${run.turns.map(turn).join("") || '<p class="empty">No turns recorded.</p>'}
      ${run.rounds.length ? `<h2>Rounds</h2><div class="th-lanes fan">${run.rounds.map(round).join("")}</div>` : ""}
      <details class="th-timeline" data-timeline-id="${esc(run.id)}"${openTimelines.has(run.id) ? " open" : ""}><summary>Timeline (${esc(run.timeline.length)} of ${esc(run.eventCount)} events)</summary>
        <ol>${run.timeline.map(/** @param {any} e */ (e) => `<li><span class="th-muted">${clock(e.t)}</span> <code>${esc(e.type)}</code> ${esc(e.label)}</li>`).join("")}</ol></details>
    </details>`;
  }

  function render() {
    if (!state) {
      root.innerHTML = '<p class="empty">Loading…</p>';
      return;
    }
    const m = state.model;
    const focused = /** @type {HTMLInputElement | null} */ (
      document.activeElement?.matches?.("[data-steer-input]")
        ? document.activeElement
        : null
    );
    const focusRun = focused?.dataset.steerInput;
    const caret = focused?.selectionStart ?? null;
    const options = [
      `<option value="live"${state.source === "live" ? " selected" : ""}>Live (this window)</option>`,
      ...state.files.map(
        /** @param {any} f */ (f) =>
          `<option value="${esc(f.name)}"${state.source === f.name ? " selected" : ""}>${esc(new Date(f.mtime).toLocaleString())} · ${esc(f.name)}${f.current ? " (now)" : ""}</option>`,
      ),
    ].join("");
    root.innerHTML = `<div class="th-toolbar">
        <label class="th-source">${icon("history")}<select data-source aria-label="Journal to show">${options}</select></label>
        ${state.focus ? `<button class="btn sm" data-all-runs>${icon("list-flat")}All runs</button>` : ""}
        <span class="lane-spacer"></span>
        <span class="th-muted">${m.live ? `${MARK} live · ` : "replay · "}${esc(m.runs.length)} runs · ${esc(m.events)} events${m.skipped ? ` · ${esc(m.skipped)} lines skipped` : ""}</span>
      </div>
      ${m.runs.map(runCard).join("") || `<div class="empty-card"><div class="empty-card-head">${icon("pulse")}No runs yet</div>Start a chat or a task: its turns, hand-offs and rounds appear here as they happen.</div>`}`;
    syncMarks(root);
    if (focusRun) {
      const again = /** @type {HTMLInputElement | null} */ (
        root.querySelector(`[data-steer-input="${CSS.escape(focusRun)}"]`)
      );
      if (again) {
        again.focus();
        if (caret !== null) {
          again.setSelectionRange(caret, caret);
        }
      }
    }
  }

  root.addEventListener(
    "toggle",
    (e) => {
      const d = /** @type {HTMLElement} */ (e.target);
      if (d instanceof HTMLDetailsElement && d.dataset.runId) {
        openRuns.set(d.dataset.runId, d.open);
      }
      if (d instanceof HTMLDetailsElement && d.dataset.timelineId) {
        if (d.open) {
          openTimelines.add(d.dataset.timelineId);
        } else {
          openTimelines.delete(d.dataset.timelineId);
        }
      }
    },
    true,
  );

  root.addEventListener("input", (e) => {
    const t = /** @type {HTMLInputElement} */ (e.target);
    if (t.dataset.steerInput) {
      drafts.set(t.dataset.steerInput, t.value);
    }
  });

  root.addEventListener("change", (e) => {
    const t = /** @type {HTMLSelectElement} */ (e.target);
    if (t.dataset.source !== undefined) {
      vscode.postMessage({ type: "source", name: t.value });
    }
  });

  /** @param {HTMLElement} b */
  function steer(b) {
    const d = b.dataset;
    const run = d.run ?? "";
    const note = (drafts.get(run) ?? "").trim();
    if (!note) {
      /** @type {HTMLInputElement | null} */ (
        root.querySelector(`[data-steer-input="${CSS.escape(run)}"]`)
      )?.focus();
      return;
    }
    vscode.postMessage({ type: "steer", mode: d.steer, chatId: d.chat, note });
    drafts.delete(run);
    render();
  }

  root.addEventListener("keydown", (e) => {
    const t = /** @type {HTMLInputElement} */ (e.target);
    if (e.key === "Enter" && t.dataset.steerInput) {
      const b = /** @type {HTMLElement | null} */ (
        root.querySelector(
          `[data-steer="nudge"][data-run="${CSS.escape(t.dataset.steerInput)}"]`,
        )
      );
      if (b) {
        e.preventDefault();
        steer(b);
      }
    }
  });

  root.addEventListener("click", (e) => {
    const t = /** @type {HTMLElement | null} */ (
      /** @type {HTMLElement} */ (e.target).closest(
        "[data-open-chat],[data-steer],[data-all-runs]",
      )
    );
    if (!t) {
      return;
    }
    const d = t.dataset;
    e.preventDefault();
    e.stopPropagation();
    if (d.openChat) {
      vscode.postMessage({ type: "openChat", chatId: d.openChat });
    } else if (d.steer) {
      steer(t);
    } else if (d.allRuns !== undefined) {
      vscode.postMessage({ type: "allRuns" });
    }
  });

  window.addEventListener("message", (e) => {
    if (e.data?.type !== "state") {
      return;
    }
    state = e.data;
    render();
  });

  // Running timers tick in place, without redrawing
  setInterval(() => {
    root.querySelectorAll("[data-since]").forEach((el) => {
      el.textContent = elapsed(
        Date.now() - Number(/** @type {HTMLElement} */ (el).dataset.since),
      );
    });
  }, 1000);

  render();
  askUntil(vscode, () => !!state);
})();
