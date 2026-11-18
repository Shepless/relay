// The agent editor: a form for one agent file (new, shared, a project's expert, or a
// project's changes to a shared agent). Messages: state in; save / projectOnly /
// editShared / openFile / resetDefault / delete out.
// @ts-check
(function () {
  // @ts-ignore
  const vscode = acquireVsCodeApi();
  const { esc, icon, askUntil } = /** @type {any} */ (window).RelayUI;
  const app = /** @type {HTMLElement} */ (document.getElementById("app"));
  // (a page error goes to Relay's log: a webview's own console is out of sight)
  window.addEventListener("error", (e) =>
    vscode.postMessage({
      type: "pageError",
      message: `${e.message} (${e.lineno}:${e.colno})`,
    }),
  );

  /** @type {any} */ let state;
  /** @type {any} */ let form;
  /** @type {'shared'|'project'} */ let scope = "project";
  let dirty = false;
  let message = "";
  let error = false;

  window.addEventListener("message", (e) => {
    const m = e.data;
    if (m.type === "state" && m.keepForm && form) {
      // (a folder's everyone switch: keep the edits in progress)
      state = m.state;
      render();
      return;
    }
    if (m.type === "state" && m.areaCreated && form) {
      // A new area: keep the edits in progress, and tick it
      state = m.state;
      if (!form.knowledge.includes(m.areaCreated)) {
        form.knowledge.push(m.areaCreated);
      }
      dirty = true;
      render();
      return;
    }
    if (m.type === "state") {
      state = m.state;
      form = JSON.parse(JSON.stringify(m.state.form));
      scope = m.state.scope;
      dirty = !!m.state.unsaved && !m.saved;
      message = m.saved
        ? "Saved."
        : m.reset
          ? "Reset to the shipped default."
          : "";
      error = false;
      render();
    }
    if (m.type === "error") {
      message = m.message;
      error = true;
      renderStatus();
    }
  });

  const base = () => state.base;
  /** The runner the agent runs on (its own, else its base's). */
  const runner = () =>
    state.runners.find(
      /** @param {any} r */ (r) => r.name === (form.agent || base()?.agent),
    );
  const isNew = () => !state.file;
  /** A project's changes to the base agent (same name), not a new agent built on it. */
  const changesBase = () =>
    !!base() && (!form.name || form.name === base().name);
  /** "Lead: opus": what an empty field keeps. @param {string|undefined} v */
  const from = (v) =>
    v
      ? `${base().name}: ${runner()?.models.find(/** @param {any} m */ (m) => m.id === v)?.name ?? v}`
      : "";
  const sharedWarning = () => scope === "shared" && !base();

  function render() {
    const b = base();
    const title = b
      ? changesBase()
        ? esc(b.name)
        : esc(form.name)
      : esc(form.name) || "New agent";
    app.innerHTML = `
      <header class="head">
        <span class="head-icon">${icon(form.icon || b?.icon || "hubot")}</span>
        <div class="head-text">
          <h1>${title}${b && changesBase() ? `<span class="tag">${esc(state.project)} only</span>` : b ? `<span class="tag">based on ${esc(b.name)}</span>` : scope === "shared" ? '<span class="tag shared">every project</span>' : '<span class="tag">this project</span>'}</h1>
          <div class="file">${state.file ? esc(state.file) : "Not saved yet"}</div>
        </div>
        <span class="spacer"></span>
        ${
          state.file && !state.unsaved
            ? `<button class="btn" data-act="chat">${icon("comment-discussion")} Chat</button>
          <button class="btn" data-act="openFile">${icon("go-to-file")} Open file</button>
          ${state.resettable ? `<button class="btn" data-act="resetDefault" title="Replace this shared file with the version Relay ships">${icon("discard")} Reset to default</button>` : ""}
          <button class="btn danger" data-act="delete">${icon("trash")} ${changesBase() ? "Remove project changes" : "Delete"}</button>`
            : ""
        }
      </header>
      ${banners()}
      ${isNew() ? scopeChoice() : ""}
      <section><h2>Identity</h2>
        <div class="grid">
          ${!b || form.name ? field("name", "Name", "Shown in the agent picker and the Team panel", input("name", "", "Tester")) : ""}
          ${field(
            "icon",
            "Icon",
            "A codicon name",
            `<div class="icon-input">${icon(form.icon || b?.icon || "hubot")}${input("icon", from(b?.icon), "hubot", "icons")}</div>
            <datalist id="icons">${state.icons.map(/** @param {string} i */ (i) => `<option value="${esc(i)}">`).join("")}</datalist>`,
          )}
          ${field("description", "Description", "One short line on what it does (at most about 120 characters). Agents that hand off read it to decide when to ask this one, so be specific.", input("description", from(b?.description), "Knows how LTX 2.5 works: architecture, conditioning, adapters"), "wide")}
        </div>
      </section>
      <section><h2>Runs on</h2>
        <div class="grid">
          ${field(
            "agent",
            "Runner",
            "The provider CLI that runs it",
            select(
              "agent",
              state.runners.map(/** @param {any} r */ (r) => [r.name, r.name]),
              b ? from(b.agent) : "Pick one…",
            ),
          )}
          ${field(
            "model",
            "Model",
            runner()?.models.length
              ? ""
              : "Models show once the runner has connected",
            select(
              "model",
              (runner()?.models ?? []).map(
                /** @param {any} m */ (m) => [m.id, m.name],
              ),
              b?.model ? from(b.model) : "Runner default",
            ),
          )}
          ${field(
            "effort",
            "Effort",
            "",
            select(
              "effort",
              (runner()?.efforts ?? []).map(
                /** @param {string} e */ (e) => [e, e],
              ),
              b?.effort ? from(b.effort) : "Runner default",
            ),
          )}
          ${field("mode", "Mode", "The runner's own mode (default: its auto mode)", input("mode", from(b?.mode), "auto"))}
        </div>
        ${fallbacks()}
      </section>
      <section><h2>Team</h2>
        <div class="field wide"><span class="label">Hands off to</span>
          <span class="hint">${scope === "project" && !b ? "Agents it may ask." : "Agents it may ask. This project's agents join automatically when it hands off to anyone."}</span>
          <div class="checks">${state.agents.length ? state.agents.map(/** @param {any} a */ (a) => check("handoffs", a.name, a.name, a.description, a.scope === "project" ? "project" : "")).join("") : '<span class="empty">No other agents yet.</span>'}</div>
        </div>
        <div class="grid">
          ${field("maxRounds", "Max rounds", "Hand-offs to the same agent in one turn", `<input type="number" min="1" max="20" data-k="maxRounds" value="${esc(form.maxRounds)}" placeholder="${esc(b?.maxRounds ?? "3")}">`)}
          ${toggle("readOnly", "Read-only", "Relay refuses its edits and permission requests, whatever the runner")}
          ${toggle("isDefault", "Default", "New chats start with this agent")}
          ${toggle("nativeSubagents", "Own subagents", "May start its runner's own subagents (Claude Code's Agent tool). Off: only the team's hand-offs", true)}
        </div>
      </section>
      ${knowledgeSection()}
      <section><h2>Instructions</h2>
        ${b ? `<details class="shared-text"><summary>${esc(b.name)}'s instructions (these come first, then yours)</summary><pre>${esc(b.instructions || "(none)")}</pre></details>` : ""}
        <textarea data-k="instructions" rows="16" placeholder="${b ? `What ${esc(b.name)} should do differently in ${esc(state.project)}.` : "You are … Describe the job, how to do it well, and what to report back."}">${esc(form.instructions)}</textarea>
      </section>
      <footer class="foot"><span id="status"></span><span class="spacer"></span>
        <button class="btn primary" data-act="save">${icon("save")} ${isNew() ? "Create agent" : "Save"}</button></footer>`;
    renderStatus();
  }

  /** The agent's own runner (its file's, else its base's). */
  const ownRunner = () => form.agent || base()?.agent || "";
  /** A fallback entry as runner + model: `Runner/model` on another runner, a plain model on its own. @param {string} entry */
  function route(entry) {
    const r = state.runners.find(
      /** @param {any} x */ (x) => entry.startsWith(`${x.name}/`),
    );
    return r
      ? { runner: r.name, model: entry.slice(r.name.length + 1) }
      : { runner: ownRunner(), model: entry };
  }
  /** @param {{ runner: string, model: string }} r */
  const entryOf = (r) =>
    r.runner === ownRunner() ? r.model : `${r.runner}/${r.model}`;

  /** Fallbacks: rows of runner + model (any provider), tried in order when the one before is used up. */
  function fallbacks() {
    const list = /** @type {string[]} */ (form.fallbacks);
    const inherited =
      base() && !list.length && base().fallbacks?.length
        ? base().fallbacks
        : undefined;
    const rows = list
      .map((entry, i) => {
        const r = route(entry);
        const models =
          state.runners.find(/** @param {any} x */ (x) => x.name === r.runner)
            ?.models ?? [];
        const known = models.some(
          /** @param {any} m */ (m) => m.id === r.model,
        );
        return `<div class="fb-row" data-fb="${i}">
        <span class="fb-num">${i + 1}</span>
        <select data-fb-runner="${i}" aria-label="Fallback ${i + 1} runner">${state.runners.map(/** @param {any} x */ (x) => `<option value="${esc(x.name)}" ${x.name === r.runner ? "selected" : ""}>${esc(x.name)}</option>`).join("")}</select>
        <select data-fb-model="${i}" aria-label="Fallback ${i + 1} model"><option value="">${models.length ? "Runner default" : "Models show once the runner has connected"}</option>
          ${!known && r.model ? `<option value="${esc(r.model)}" selected>${esc(r.model)}</option>` : ""}
          ${models.map(/** @param {any} m */ (m) => `<option value="${esc(m.id)}" ${m.id === r.model ? "selected" : ""}>${esc(m.name)}</option>`).join("")}</select>
        <button class="icon-btn" data-fb-up="${i}" title="Earlier" ${i === 0 ? "disabled" : ""}>${icon("arrow-up")}</button>
        <button class="icon-btn" data-fb-down="${i}" title="Later" ${i === list.length - 1 ? "disabled" : ""}>${icon("arrow-down")}</button>
        <button class="icon-btn" data-fb-remove="${i}" title="Remove">${icon("close")}</button>
      </div>`;
      })
      .join("");
    return `<div class="field wide"><span class="label">Fallbacks</span>
      <span class="hint">Tried in order when the model before is used up (or a turn hits a usage limit). Any provider: on another runner the agent runs there, given the conversation so far.</span>
      ${inherited ? `<span class="hint">${esc(base().name)}'s fallbacks apply while this list is empty: ${inherited.map(/** @param {string} f */ (f) => esc(f)).join(", ")}</span>` : ""}
      <div class="fb-list">${rows}</div>
      <button class="link fb-add" data-fb-add>${icon("add")} Add fallback</button></div>`;
  }

  /**
   * Knowledge: the folders it owns (its subjects: given at the start, and Lead hands work in
   * them to it), the folders every agent gets, and a note that every other folder is in its
   * list to look up.
   */
  function knowledgeSection() {
    const k = (/** @type {number} */ n) =>
      n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
    const chosen = new Set([...(base()?.knowledge ?? []), ...form.knowledge]);
    const loaded = state.areas.filter(
      /** @param {any} a */ (a) => a.everyone || chosen.has(a.name),
    );
    const total = loaded.reduce(
      (/** @type {number} */ n, /** @type {any} */ a) => n + a.tokens,
      0,
    );
    const chip = (/** @type {any} */ a) => {
      const fromBase = base()?.knowledge?.includes(a.name);
      const on = a.everyone || form.knowledge.includes(a.name) || fromBase;
      const lock = a.everyone || fromBase;
      return `<span class="area">
        <label class="check ${lock ? "inherited" : ""}" title="${esc(a.description ?? "")}"><input type="checkbox" data-list="knowledge" value="${esc(a.name)}" ${on ? "checked" : ""} ${lock ? "disabled" : ""}>
          <span>${esc(a.title)} <span class="tag">${a.files} file${a.files === 1 ? "" : "s"} · ~${k(a.tokens)} tokens</span>${a.everyone ? ' <span class="tag">everyone</span>' : ""}${a.scope === "shared" ? ' <span class="tag">shared</span>' : ""}${fromBase ? ` <span class="tag">from ${esc(base().name)}</span>` : ""}</span></label>
        <button class="icon-btn" data-everyone="${esc(a.name)}" title="${a.everyone ? "Stop giving it to every agent" : "Give it to every agent in full (for small essentials, like a project overview)"}">${icon(a.everyone ? "organization-filled" : "organization")}</button>
        <button class="icon-btn" data-area="${esc(a.name)}" title="Open ${esc(a.title)}'s contents page">${icon("go-to-file")}</button></span>`;
    };
    const owned = state.areas.filter(
      /** @param {any} a */ (a) => !a.everyone && chosen.has(a.name),
    );
    // Lead picks who to hand work to by descriptions: a specialist's should name its subjects
    const words = (/** @type {string} */ s) =>
      new Set(
        String(s ?? "")
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((w) => w.length >= 3),
      );
    const desc = words(form.description || base()?.description);
    const unnamed =
      state.routed &&
      owned.length &&
      owned.length <= state.manyFolders &&
      !owned.some(
        /** @param {any} a */ (a) =>
          [...words(`${a.name} ${a.title}`)].some((w) => desc.has(w)),
      );
    const warning =
      owned.length > state.manyFolders
        ? `<b>It owns ${owned.length} folders.</b> Lead treats it as the specialist for all of them, and they all load at the start of its sessions. A general agent (Coder, Reviewer) usually owns none: it still sees every folder and looks things up.`
        : unnamed
          ? `<b>Name its subjects in the description.</b> Lead decides who to hand work to by reading descriptions; this one does not mention ${owned.map(/** @param {any} a */ (a) => esc(a.title)).join(", ")}.`
          : "";
    const how =
      total > state.fullLoadTokens
        ? `About ${k(total)} tokens at the start: more than ${k(state.fullLoadTokens)}, so the largest go as contents pages it reads from.`
        : total
          ? `About ${k(total)} tokens given at the start of its sessions.`
          : "";
    return `<section><h2>Knowledge</h2>
      ${warning ? `<div class="banner warn">${icon("warning")}<div>${warning}</div></div>` : ""}
      <div class="field wide"><span class="hint"><b>Tick the folders it owns</b>: its subjects. It gets them at the start, and Lead hands work in those subjects to it.
        Every other folder is still in its folder list, to look up when needed. ${icon("organization")} gives a folder to every agent.</span>
        <div class="checks">${state.areas.length ? state.areas.map(chip).join("") : '<span class="empty">No knowledge folders yet.</span>'}</div>
        ${how ? `<span class="hint">${how}</span>` : ""}
        <button class="link fb-add" data-act="newArea">${icon("add")} New folder…</button></div></section>`;
  }

  function banners() {
    const b = base();
    if (b && changesBase()) {
      return `<div class="banner info">${icon("layers")}<div><b>Changes ${esc(b.name)} for ${esc(state.project)} only.</b>
        Empty fields keep ${state.baseShared ? "the shared " : ""}${esc(b.name)}'s values; hand-offs you tick are added to its own; your instructions come after its.
        <button class="btn sm" data-act="editShared">Edit ${state.baseShared ? "the shared " : ""}${esc(b.name)} instead…</button></div></div>`;
    }
    if (b) {
      return `<div class="banner info">${icon("layers")}<div><b>Based on ${esc(b.name)}.</b>
        A separate agent: empty fields keep ${esc(b.name)}'s values; your instructions come after its. ${esc(b.name)} itself is unchanged.
        <button class="btn sm" data-act="editShared">Edit ${esc(b.name)}…</button></div></div>`;
    }
    if (!sharedWarning()) {
      return "";
    }
    return `<div class="banner warn">${icon("warning")}<div><b>Shared by every project.</b>
      ${isNew() ? "This agent will be in every workspace where you use Relay." : `Changes here apply in every workspace where you use Relay, not just ${state.project ? esc(state.project) : "this one"}.`}
      ${!isNew() && state.project ? `<button class="btn sm" data-act="projectOnly">Change it for ${esc(state.project)} only instead…</button>` : ""}</div></div>`;
  }

  function scopeChoice() {
    const opt = (
      /** @type {string} */ value,
      /** @type {string} */ title,
      /** @type {string} */ text,
      /** @type {boolean} */ disabled,
    ) =>
      `<label class="scope ${scope === value ? "on" : ""} ${disabled ? "disabled" : ""}"><input type="radio" name="scope" value="${value}" ${scope === value ? "checked" : ""} ${disabled ? "disabled" : ""}>
        <b>${title}</b><span>${text}</span></label>`;
    return `<section><h2>Where it lives</h2><div class="scopes">
      ${opt("project", state.project ? `This project: ${esc(state.project)}` : "This project", state.project ? "An agent for this project (.relay/agents). Agents that hand off can ask it here, and only here." : "Open a folder to add an agent to a project.", !state.project)}
      ${opt("shared", "Every project", "Part of the shared team (~/.relay/agents), in every workspace.", false)}
    </div></section>`;
  }

  /** @param {string} k @param {string} label @param {string} hint @param {string} control @param {string=} cls */
  function field(k, label, hint, control, cls = "") {
    return `<label class="field ${cls}" for="f-${k}"><span class="label">${label}</span>${control}${hint ? `<span class="hint">${hint}</span>` : ""}</label>`;
  }
  /** @param {string} k @param {string=} inherited @param {string=} example @param {string=} list */
  function input(k, inherited, example, list) {
    return `<input id="f-${k}" data-k="${k}" value="${esc(form[k])}" placeholder="${esc(inherited || example || "")}"${list ? ` list="${list}"` : ""} spellcheck="false">`;
  }
  /** @param {string} k @param {string[][]} options @param {string} none */
  function select(k, options, none) {
    const known = options.some(([v]) => v === form[k]);
    return `<select id="f-${k}" data-k="${k}"><option value="">${esc(none)}</option>
      ${!known && form[k] ? `<option value="${esc(form[k])}" selected>${esc(form[k])}</option>` : ""}
      ${options.map(([v, l]) => `<option value="${esc(v)}" ${v === form[k] ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>`;
  }
  /** @param {string} k @param {string} value @param {string} label @param {string=} detail @param {string=} tag */
  function check(k, value, label, detail, tag) {
    const fromBase = base()?.[k]?.includes(value);
    const on = form[k].includes(value) || fromBase;
    return `<label class="check ${fromBase ? "inherited" : ""}" title="${esc(detail ?? "")}"><input type="checkbox" data-list="${k}" value="${esc(value)}" ${on ? "checked" : ""} ${fromBase ? "disabled" : ""}>
      <span>${esc(label)}${tag ? ` <span class="tag">${tag}</span>` : ""}${fromBase ? ` <span class="tag">from ${esc(base().name)}</span>` : ""}</span></label>`;
  }
  /** A yes / no setting; with a base, "Shared: yes" when not set. @param {string} k @param {string} label @param {string} hint @param {boolean=} defaultOn */
  function toggle(k, label, hint, defaultOn = false) {
    const b = base();
    if (b) {
      return field(
        k,
        label,
        hint,
        `<select id="f-${k}" data-k="${k}"><option value="">${esc(b.name)}: ${b[k] === "true" ? "on" : "off"}</option>
        <option value="true" ${form[k] === "true" ? "selected" : ""}>On</option><option value="false" ${form[k] === "false" ? "selected" : ""}>Off</option></select>`,
      );
    }
    const on = form[k] ? form[k] === "true" : defaultOn;
    return `<label class="field toggle"><span class="switch"><input type="checkbox" data-flag="${k}" data-default="${defaultOn}" ${on ? "checked" : ""}><span class="label">${label}</span></span><span class="hint">${hint}</span></label>`;
  }

  function renderStatus() {
    const el = document.getElementById("status");
    if (!el) {
      return;
    }
    el.className = error ? "error" : "";
    el.innerHTML = message
      ? `${icon(error ? "error" : "check")} ${esc(message)}`
      : dirty
        ? "Unsaved changes"
        : "";
  }

  function save() {
    // (a fallback with no model on the agent's own runner says nothing: left out)
    vscode.postMessage({
      type: "save",
      form: {
        ...form,
        fallbacks: form.fallbacks.filter(
          /** @param {string} f */ (f) => f && f !== `${ownRunner()}/`,
        ),
      },
      scope,
    });
  }

  app.addEventListener("input", (e) => {
    const el = /** @type {HTMLInputElement} */ (e.target);
    // (the runner is taken on change: its fallbacks are re-read against the old one first)
    if (el.dataset.k && el.dataset.k !== "agent") {
      form[el.dataset.k] = el.value;
    }
    if (el.dataset.k === "icon") {
      app
        .querySelectorAll(".icon-input .codicon, .head-icon .codicon")
        .forEach((n) => {
          n.className = `codicon codicon-${el.value || base()?.icon || "hubot"}`;
        });
    }
    dirty = true;
    message = "";
    renderStatus();
  });
  app.addEventListener("change", (e) => {
    const el = /** @type {HTMLInputElement} */ (e.target);
    if (el.name === "scope") {
      scope = /** @type {any} */ (el.value);
      render();
      return;
    }
    if (el.dataset.list) {
      const list = /** @type {string[]} */ (form[el.dataset.list]);
      form[el.dataset.list] = el.checked
        ? [...list, el.value]
        : list.filter((v) => v !== el.value);
      if (el.dataset.list === "knowledge") {
        render();
      }
    }
    if (el.dataset.flag) {
      // Stored only when it differs from the default (a file keeps just what was chosen)
      const def = el.dataset.default === "true";
      form[el.dataset.flag] = el.checked === def ? "" : String(el.checked);
    }
    if (el.dataset.k === "agent") {
      // Another runner: its models and effort levels differ (fallbacks keep their runners)
      const old = /** @type {string[]} */ (form.fallbacks).map((f) => route(f));
      form.model = "";
      form.effort = "";
      form.agent = el.value;
      form.fallbacks = old.map(entryOf);
      render();
    }
    if (el.dataset.fbRunner !== undefined) {
      const i = Number(el.dataset.fbRunner);
      form.fallbacks[i] = entryOf({ runner: el.value, model: "" });
      render();
    }
    if (el.dataset.fbModel !== undefined) {
      const i = Number(el.dataset.fbModel);
      form.fallbacks[i] = entryOf({
        runner: route(form.fallbacks[i]).runner,
        model: el.value,
      });
    }
    dirty = true;
    message = "";
    renderStatus();
  });
  app.addEventListener("click", (e) => {
    const fb = /** @type {HTMLElement} */ (e.target).closest(
      "[data-fb-add],[data-fb-up],[data-fb-down],[data-fb-remove]",
    );
    if (fb) {
      const d = /** @type {HTMLElement} */ (fb).dataset;
      const list = /** @type {string[]} */ (form.fallbacks);
      if (d.fbAdd !== undefined) {
        list.push(
          entryOf({
            runner: ownRunner() || state.runners[0]?.name || "",
            model: "",
          }),
        );
      }
      const swap = (/** @type {number} */ a, /** @type {number} */ b) => {
        [list[a], list[b]] = [list[b], list[a]];
      };
      if (d.fbUp) {
        swap(Number(d.fbUp), Number(d.fbUp) - 1);
      }
      if (d.fbDown) {
        swap(Number(d.fbDown), Number(d.fbDown) + 1);
      }
      if (d.fbRemove) {
        list.splice(Number(d.fbRemove), 1);
      }
      dirty = true;
      message = "";
      render();
      return;
    }
    const every = /** @type {HTMLElement} */ (e.target).closest(
      "[data-everyone]",
    );
    if (every) {
      vscode.postMessage({
        type: "setEveryone",
        message: /** @type {HTMLElement} */ (every).dataset.everyone,
      });
      return;
    }
    const area = /** @type {HTMLElement} */ (e.target).closest("[data-area]");
    if (area) {
      vscode.postMessage({
        type: "openArea",
        message: /** @type {HTMLElement} */ (area).dataset.area,
      });
      return;
    }
    const t = /** @type {HTMLElement} */ (e.target).closest("[data-act]");
    if (!t) {
      return;
    }
    const act = /** @type {HTMLElement} */ (t).dataset.act;
    if (act === "save") {
      save();
    } else {
      vscode.postMessage({ type: act });
    }
  });
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "s") {
      e.preventDefault();
      save();
    }
  });

  askUntil(vscode, () => !!state);
})();
