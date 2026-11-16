// The workflow editor: name, command and description, then the stages as cards (agent, gate,
// on-fail, rounds, instructions), added, removed and reordered. Messages: state in; save /
// projectCopy / openFile / run / delete out. Uses the agent editor's styles.
// @ts-check
(function () {
  // @ts-ignore
  const vscode = acquireVsCodeApi();
  const { esc, icon, askUntil } = /** @type {any} */ (window).RelayUI;
  const app = /** @type {HTMLElement} */ (document.getElementById('app'));
  window.addEventListener('error', e => vscode.postMessage({ type: 'pageError', message: `${e.message} (${e.lineno}:${e.colno})` }));

  /** @type {any} */ let state;
  /** @type {any} */ let form;
  /** @type {'shared'|'project'} */ let scope = 'project';
  let dirty = false;
  let message = '';
  let error = false;

  const GATES = [
    ['none', 'None: go straight on'],
    ['you', 'You approve (Approve / Send back / Stop)'],
    ['verdict', 'Verdict: the agent must answer APPROVED'],
    ['check', 'Check: a command must pass'],
    ['confirm', 'Confirm: you say yes before it starts (a deploy)'],
    ['paid', 'Paid: you say yes before it starts (costs money)'],
  ];

  window.addEventListener('message', e => {
    const m = e.data;
    if (m.type === 'state') {
      state = m.state;
      form = JSON.parse(JSON.stringify(m.state.form));
      scope = m.state.scope;
      dirty = !!m.state.unsaved && !m.saved;
      message = m.saved ? 'Saved.' : '';
      error = false;
      render();
    }
    if (m.type === 'error') { message = m.message; error = true; renderStatus(); }
  });

  const isNew = () => !state.file;

  function render() {
    app.innerHTML = `
      <header class="head">
        <span class="head-icon">${icon('run-all')}</span>
        <div class="head-text">
          <h1>${esc(form.name) || 'New workflow'}${form.command || form.name ? `<span class="tag">/${esc(slug(form.command || form.name))}</span>` : ''}${scope === 'shared' ? '<span class="tag shared">every project</span>' : `<span class="tag">${state.sharedOf ? `${esc(state.project)} only` : 'this project'}</span>`}</h1>
          <div class="file">${state.file ? esc(state.file) : 'Not saved yet'}</div>
        </div>
        <span class="spacer"></span>
        ${state.file && !state.unsaved ? `<button class="btn" data-act="run">${icon('play')} Run…</button>
          <button class="btn" data-act="openFile">${icon('go-to-file')} Open file</button>
          <button class="btn danger" data-act="delete">${icon('trash')} ${state.sharedOf ? 'Remove project copy' : 'Delete'}</button>` : ''}
      </header>
      ${banners()}
      ${isNew() ? scopeChoice() : ''}
      <section><h2>Workflow</h2>
        <div class="grid">
          <label class="field"><span class="label">Name</span><input data-k="name" value="${esc(form.name)}" placeholder="Feature"></label>
          <label class="field"><span class="label">Slash command</span><input data-k="command" value="${esc(form.command)}" placeholder="${esc(slug(form.name) || 'feature')}"><span class="hint">Run it with /${esc(slug(form.command || form.name) || 'command')} &lt;request&gt; in a Relay chat</span></label>
          <label class="field wide"><span class="label">Description</span><input data-k="description" value="${esc(form.description)}" placeholder="Plan, build, review, test, then the PR"></label>
        </div>
      </section>
      <section><h2>Stages <span class="count">${form.stages.length}</span></h2>
        <p class="hint">Run in order. Each stage's agent gets the request, the earlier stages' results and any note it was sent back with. A failed gate sends the work back to its on-fail stage; after max rounds you are asked.</p>
        <div class="stages-list">${form.stages.map(stageCard).join('')}</div>
        <button class="link" data-add-stage>${icon('add')} Add stage</button>
      </section>
      <footer class="foot"><span id="status"></span><span class="spacer"></span>
        <button class="btn primary" data-act="save">${icon('save')} ${isNew() ? 'Create workflow' : 'Save'}</button></footer>`;
    renderStatus();
  }

  /** @param {any} s @param {number} i */
  function stageCard(s, i) {
    const others = form.stages.filter(/** @param {any} x */ x => x !== s && x.name.trim());
    const agentKnown = state.agents.some(/** @param {any} a */ a => a.name === s.agent);
    return `<div class="stage-card" data-i="${i}">
      <div class="stage-head">
        <span class="stage-num">${i + 1}</span>
        <input class="stage-name" data-s="name" value="${esc(s.name)}" placeholder="Stage name" aria-label="Stage ${i + 1} name">
        <span class="spacer"></span>
        <button class="icon-btn" data-move="-1" title="Earlier" ${i === 0 ? 'disabled' : ''}>${icon('arrow-up')}</button>
        <button class="icon-btn" data-move="1" title="Later" ${i === form.stages.length - 1 ? 'disabled' : ''}>${icon('arrow-down')}</button>
        <button class="icon-btn" data-remove title="Remove stage">${icon('trash')}</button>
      </div>
      <div class="grid">
        <label class="field"><span class="label">Agent</span><select data-s="agent"><option value="">Pick one…</option>
          ${!agentKnown && s.agent ? `<option value="${esc(s.agent)}" selected>${esc(s.agent)} (not found)</option>` : ''}
          ${state.agents.map(/** @param {any} a */ a => `<option value="${esc(a.name)}" ${a.name === s.agent ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></label>
        <label class="field"><span class="label">Gate</span><select data-s="gate">${GATES.map(([v, l]) => `<option value="${v}" ${v === s.gate ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        ${s.gate === 'check' ? `<label class="field"><span class="label">Check command</span><input data-s="check" value="${esc(s.check)}" placeholder="npm test" spellcheck="false"></label>` : ''}
        ${s.gate !== 'none' ? `<label class="field"><span class="label">${s.gate === 'paid' || s.gate === 'confirm' ? 'Sent back to' : 'On fail, back to'}</span><select data-s="onFail"><option value="">${s.gate === 'paid' || s.gate === 'confirm' ? 'The stage before' : 'This stage'}</option>
          ${others.map(/** @param {any} x */ x => `<option value="${esc(x.name)}" ${x.name === s.onFail ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>` : ''}
        ${s.gate === 'verdict' || s.gate === 'check' ? `<label class="field"><span class="label">Max rounds</span><input type="number" min="1" max="20" data-s="maxRounds" value="${esc(s.maxRounds)}" placeholder="3"></label>` : ''}
      </div>
      <label class="field wide"><span class="label">Instructions</span>
        <textarea data-s="instructions" rows="4" placeholder="What this stage's agent does, and what it reports">${esc(s.instructions)}</textarea></label>
    </div>`;
  }

  function banners() {
    if (scope === 'shared' && !isNew()) {
      return `<div class="banner warn">${icon('warning')}<div><b>Shared by every project.</b> Changes here apply in every workspace where you use Relay${state.project ? `, not just ${esc(state.project)}` : ''}.
        ${state.project ? `<button class="link" data-act="projectCopy">Make a copy for ${esc(state.project)} only instead…</button>` : ''}</div></div>`;
    }
    if (state.sharedOf) {
      return `<div class="banner info">${icon('layers')}<div><b>${esc(state.project)}'s own copy.</b> It replaces the shared workflow of the same name in this project; the shared one is not changed.</div></div>`;
    }
    if (scope === 'shared' && isNew()) {
      return `<div class="banner warn">${icon('warning')}<div><b>Shared by every project.</b> This workflow will be in every workspace where you use Relay.</div></div>`;
    }
    return '';
  }

  function scopeChoice() {
    const opt = (/** @type {string} */ value, /** @type {string} */ title, /** @type {string} */ text, /** @type {boolean} */ disabled) =>
      `<label class="scope ${scope === value ? 'on' : ''} ${disabled ? 'disabled' : ''}"><input type="radio" name="scope" value="${value}" ${scope === value ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
        <b>${title}</b><span>${text}</span></label>`;
    return `<section><h2>Where it lives</h2><div class="scopes">
      ${opt('project', state.project ? `This project: ${esc(state.project)}` : 'This project', state.project ? 'Only here (.relay/workflows).' : 'Open a folder to add one to a project.', !state.project)}
      ${opt('shared', 'Every project', 'Shared (~/.relay/workflows), in every workspace.', false)}
    </div></section>`;
  }

  /** @param {string} s */
  function slug(s) { return String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }

  function renderStatus() {
    const el = document.getElementById('status');
    if (!el) { return; }
    el.className = error ? 'error' : '';
    el.innerHTML = message ? `${icon(error ? 'error' : 'check')} ${esc(message)}` : dirty ? 'Unsaved changes' : '';
  }

  const changed = () => { dirty = true; message = ''; renderStatus(); };
  const stageOf = (/** @type {HTMLElement} */ el) => form.stages[Number(/** @type {HTMLElement} */ (el.closest('[data-i]')).dataset.i)];

  app.addEventListener('input', e => {
    const el = /** @type {HTMLInputElement} */ (e.target);
    if (el.dataset.k) { form[el.dataset.k] = el.value; }
    if (el.dataset.s && el.tagName !== 'SELECT') { stageOf(el)[el.dataset.s] = el.value; }
    changed();
  });
  app.addEventListener('change', e => {
    const el = /** @type {HTMLInputElement} */ (e.target);
    if (el.name === 'scope') { scope = /** @type {any} */ (el.value); render(); return; }
    if (el.dataset.s && el.tagName === 'SELECT') { stageOf(el)[el.dataset.s] = el.value; render(); }
    // A renamed stage: on-fail references follow it (here, before the page is drawn again:
    // 'change' comes before 'focusout', which would reach an input no longer on the page)
    if (el.dataset.s === 'name' && el.dataset.was && el.dataset.was !== el.value) {
      for (const s of form.stages) { if (s.onFail === el.dataset.was) { s.onFail = el.value; } }
      el.dataset.was = el.value;
    }
    if (el.dataset.s === 'name' || el.dataset.k === 'name' || el.dataset.k === 'command') { render(); }
    changed();
  });
  app.addEventListener('focusin', e => {
    const el = /** @type {HTMLInputElement} */ (e.target);
    if (el.dataset.s === 'name') { el.dataset.was = el.value; }
  });
  app.addEventListener('click', e => {
    const t = /** @type {HTMLElement} */ (e.target);
    if (t.closest('[data-add-stage]')) {
      form.stages.push({ name: '', agent: '', gate: 'none', check: '', onFail: '', maxRounds: '', instructions: '' });
      render(); changed(); return;
    }
    const move = /** @type {HTMLElement|null} */ (t.closest('[data-move]'));
    if (move) {
      const i = Number(/** @type {HTMLElement} */ (move.closest('[data-i]')).dataset.i);
      const j = i + Number(move.dataset.move);
      [form.stages[i], form.stages[j]] = [form.stages[j], form.stages[i]];
      render(); changed(); return;
    }
    if (t.closest('[data-remove]')) {
      const i = Number(/** @type {HTMLElement} */ (t.closest('[data-i]')).dataset.i);
      const gone = form.stages[i].name;
      form.stages.splice(i, 1);
      for (const s of form.stages) { if (s.onFail === gone) { s.onFail = ''; } }
      render(); changed(); return;
    }
    const act = /** @type {HTMLElement|null} */ (t.closest('[data-act]'))?.dataset.act;
    if (!act) { return; }
    if (act === 'save') { vscode.postMessage({ type: 'save', form, scope }); return; }
    vscode.postMessage({ type: act, form });
  });
  document.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); vscode.postMessage({ type: 'save', form, scope }); }
  });

  askUntil(vscode, () => !!state);
})();
