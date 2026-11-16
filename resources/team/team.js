// Relay team panel: draws the state TeamPanel posts (hand-off flow and agent lanes).
// @ts-check
(function () {
  // @ts-ignore acquireVsCodeApi is provided by VS Code
  const vscode = acquireVsCodeApi();
  const root = /** @type {HTMLElement} */ (document.getElementById('root'));
  /** @type {any} */ let state;
  /** Lanes whose whole plan is shown (else the items around the current one). */
  const openPlans = new Set();
  let skew = 0; // host clock − page clock

  const STATUS = {
    idle: 'Idle',
    working: 'Working',
    waiting: 'Needs you',
    'handing-off': 'Handed off',
  };

  /** The Relay mark, animated: its three arcs pass the baton round while an agent works. */
  const MARK = '<span class="relay-mark" aria-hidden="true"><svg viewBox="0 0 16 16"><path class="a1" d="M11.02 3.52A5.4 5.4 0 0 1 13.39 7.62"/><path class="a2" d="M10.37 12.85A5.4 5.4 0 0 1 5.63 12.85"/><path class="a3" d="M2.61 7.62A5.4 5.4 0 0 1 4.98 3.52"/></svg></span>';
  /** @param {string} s */
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));
  /** @param {string} name */
  const icon = name => `<i class="codicon codicon-${esc(name)}" aria-hidden="true"></i>`;

  /** @param {number} ms */
  function elapsed(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) { return `${s}s`; }
    const m = Math.floor(s / 60);
    if (m < 60) { return `${m}m ${String(s % 60).padStart(2, '0')}s`; }
    return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
  }

  /** @param {any} lane */
  function pill(lane) {
    const time = lane.status !== 'idle' && lane.since ? ` · <span data-since="${lane.since}">${elapsed(Date.now() + skew - lane.since)}</span>` : '';
    const busy = lane.status === 'working' || lane.status === 'handing-off';
    return `<span class="pill ${lane.status}">${busy ? MARK : '<span class="dot"></span>'}${STATUS[lane.status] ?? lane.status}${time}</span>`;
  }

  /** @param {any} s */
  function flow(s) {
    // Agents only: instances (`Lead#2`) are copies of an agent, not more of the structure
    const lanes = s.lanes.filter(/** @param {any} l */ l => !l.instance);
    const byName = new Map(lanes.map(/** @param {any} l */ l => [l.name, l]));
    const targets = new Set(lanes.flatMap(/** @param {any} l */ l => l.handoffs));
    const leads = lanes.filter(/** @param {any} l */ l => l.handoffs.length && !targets.has(l.name));
    if (!leads.length) { return ''; }
    const active = new Set(s.active.map(/** @param {any} a */ a => `${a.from}>${a.to}`));
    const chip = /** @param {string} name */ name => {
      const l = byName.get(name);
      return l ? `<span class="chip ${l.status}" title="${esc(STATUS[l.status])}">${icon(l.icon)}${esc(name)}</span>` : `<span class="chip">${esc(name)}</span>`;
    };
    const rows = leads.map(/** @param {any} lead */ lead => `
      <div class="flow-row">
        ${chip(lead.name)}
        <div class="flow-targets">
          ${lead.handoffs.map(/** @param {string} t */ t => `<div class="flow-row"><span class="arrow ${active.has(`${lead.name}>${t}`) ? 'active' : ''}">${icon('arrow-right')}</span>${chip(t)}</div>`).join('')}
        </div>
      </div>`).join('');
    return `<h2>Flow</h2><div class="flow">${rows}</div>`;
  }

  /**
   * The agent's plan (todo list): "Plan 3 of 7", a bar, and the items around the current one.
   * @param {any} lane
   */
  function plan(lane) {
    const items = lane.plan ?? [];
    if (!items.length) { return ''; }
    const done = items.filter(/** @param {any} i */ i => i.status === 'completed').length;
    const current = items.findIndex(/** @param {any} i */ i => i.status !== 'completed');
    const all = openPlans.has(lane.name) || items.length <= 6;
    const from = all ? 0 : Math.max(0, Math.min(current < 0 ? items.length - 5 : current - 1, items.length - 5));
    const shown = all ? items : items.slice(from, from + 5);
    const row = /** @param {any} i */ i => {
      const ic = i.status === 'completed' ? 'pass-filled' : i.status === 'in_progress' ? 'arrow-right' : 'circle-large-outline';
      return `<li class="todo ${esc(i.status)}">${icon(ic)}<span>${esc(i.content)}</span></li>`;
    };
    const more = all ? (items.length > 6 ? `<button class="link" data-plan-less="${esc(lane.name)}">Show less</button>` : '')
      : `<button class="link" data-plan-more="${esc(lane.name)}">Show all ${items.length}</button>`;
    return `<div class="plan">
      <div class="plan-head"><span>Plan</span><span class="plan-count">${done} of ${items.length}</span></div>
      <div class="bar"><i data-pct="${Math.round((done / items.length) * 100)}"></i></div>
      <ul class="todos">${shown.map(row).join('')}</ul>${more}
    </div>`;
  }

  /**
   * An agent working in two or more sessions at once (a chat and a hand-off...): one row each.
   * @param {any} lane
   */
  function instances(lane) {
    if (!lane.instances?.length) { return ''; }
    return `<div class="instances">${lane.instances.map(/** @param {any} i */ i => `
      <div class="instance">${MARK}<span class="instance-label">${esc(i.label)}</span><span class="instance-activity">${esc(i.activity ?? '')}</span></div>`).join('')}</div>`;
  }

  /** @param {any} lane */
  function laneCard(lane) {
    // An instance (`Reviewer#2`: the same agent in a process of its own) is shown as the agent with its number
    const agent = String(lane.name).replace(/#\d+$/, '');
    const title = lane.instance ? `${esc(agent)} <span class="instance-no">#${lane.instance}</span>` : esc(agent);
    const meta = [lane.model, lane.effort, lane.runner].filter(Boolean).map(esc).join(' · ');
    const busy = lane.status !== 'idle';
    const activity = busy && lane.activity
      ? `<div class="lane-activity">${icon(lane.status === 'waiting' ? 'bell' : lane.status === 'handing-off' ? 'arrow-right' : 'loading~spin')}<span title="${esc(lane.activity)}">${esc(lane.activity)}</span></div>`
      : '';
    // (an instance's card already says who it works for)
    const handed = lane.handedBy && !lane.instance ? `<div class="handed">${icon('reply')} from ${esc(lane.handedBy)}</div>` : '';
    const message = busy && lane.message ? `<div class="lane-message">${esc(lane.message.trim())}</div>` : '';
    // Subagents the agent's runner started itself (not team members)
    const own = (lane.ownSubagents ?? []).map(/** @param {any} s */ s => `
      <div class="own-sub" title="${esc(s.name)}: started by ${esc(lane.name)}'s ${esc(lane.runner)}, not one of your agents">
        ${icon('type-hierarchy-sub')}<span class="own-name">${esc(s.name)}</span><span class="own-tag">${esc(lane.runner)}'s own</span>
        ${s.description ? `<span class="own-desc">${esc(s.description)}</span>` : ''}
        ${s.activity ? `<div class="own-activity">${icon('loading~spin')}<span>${esc(s.activity)}</span></div>` : ''}
      </div>`).join('');
    const stop = busy ? `<button class="icon-btn stop" data-stop="${esc(lane.name)}" title="Stop ${esc(agent)}${lane.instance ? ` #${lane.instance}` : ''}" aria-label="Stop ${esc(lane.name)}">${icon('debug-stop')}</button>` : '';
    const workingOn = lane.instanceLabel ? `<div class="instance-for">${esc(lane.instanceLabel)}</div>` : '';
    return `
      <article class="lane ${lane.status}${lane.instance ? ' instance-lane' : ''}" tabindex="0" data-open="${esc(agent)}" title="${esc(lane.description || `Chat with ${agent}`)}">
        <div class="lane-head">
          ${icon(lane.icon)}<span class="lane-name">${title}</span>${lane.readOnly ? `<span class="read-only" title="Read-only: Relay refuses its edits">${icon('lock')}</span>` : ''}
          ${pill(lane)}
          <span class="lane-spacer"></span>
          ${stop}
          <button class="icon-btn" data-edit="${esc(agent)}" title="Edit ${esc(agent)}" aria-label="Edit ${esc(agent)}">${icon('edit')}</button>
        </div>
        <div class="lane-meta">${meta}</div>
        ${workingOn}
        ${instances(lane) || `${handed}${activity}`}${own}${plan(lane)}${message}
      </article>`;
  }

  function render() {
    if (!state) { root.innerHTML = '<p class="empty">Loading…</p>'; return; }
    if (!state.lanes.length) {
      root.innerHTML = `<p class="empty">No agents yet. An agent is a Markdown file in ~/.relay/agents or this project's .relay/agents.</p>
        <button class="link" data-new>${icon('add')} New Agent…</button>`;
      return;
    }
    root.innerHTML = `
      <div class="top-actions">
        ${state.lanes.some(/** @param {any} l */ l => l.status !== 'idle') ? `<button class="btn danger" data-stop-all title="Stop every agent (killed if it does not stop within 5 s)">${icon('debug-stop')}Stop all</button>` : ''}
        <button class="btn primary" data-chat>${icon('comment-discussion')}New chat</button>
      </div>
      ${flow(state)}
      <h2>Agents</h2>
      <div class="lanes">${state.lanes.map(laneCard).join('')}</div>
      <button class="link" data-new>${icon('add')} New Agent…</button>`;
    // Bar widths through the CSSOM: the page's CSP blocks inline style attributes
    root.querySelectorAll('[data-pct]').forEach(el => { /** @type {HTMLElement} */ (el).style.width = `${/** @type {HTMLElement} */ (el).dataset.pct}%`; });
  }

  root.addEventListener('click', e => {
    const t = /** @type {HTMLElement} */ (e.target).closest('[data-stop],[data-stop-all],[data-edit],[data-new],[data-open],[data-chat],[data-plan-more],[data-plan-less]');
    if (!t) { return; }
    const d = /** @type {HTMLElement} */ (t).dataset;
    if (d.planMore || d.planLess) {
      if (d.planMore) { openPlans.add(d.planMore); } else { openPlans.delete(d.planLess); }
      render();
      e.stopPropagation();
      return;
    }
    if (d.stopAll !== undefined) { vscode.postMessage({ type: 'stopAll' }); }
    else if (d.stop) { vscode.postMessage({ type: 'stop', agent: d.stop }); }
    else if (d.edit) { vscode.postMessage({ type: 'edit', agent: d.edit }); }
    else if (d.new !== undefined) { vscode.postMessage({ type: 'new' }); }
    else if (d.chat !== undefined) { vscode.postMessage({ type: 'chat' }); }
    else if (d.open) { vscode.postMessage({ type: 'open', agent: d.open }); }
    e.stopPropagation();
  });
  root.addEventListener('keydown', e => {
    const t = /** @type {HTMLElement} */ (e.target);
    if ((e.key === 'Enter' || e.key === ' ') && t.dataset.open) { e.preventDefault(); vscode.postMessage({ type: 'open', agent: t.dataset.open }); }
  });

  window.addEventListener('message', e => {
    if (e.data?.type !== 'state') { return; }
    state = e.data.state;
    skew = (e.data.now ?? Date.now()) - Date.now();
    render();
  });

  // Running timers tick in place, without redrawing the cards
  setInterval(() => {
    document.querySelectorAll('[data-since]').forEach(el => {
      el.textContent = elapsed(Date.now() + skew - Number(/** @type {HTMLElement} */ (el).dataset.since));
    });
  }, 1000);

  render();
  vscode.postMessage({ type: 'ready' });
})();
