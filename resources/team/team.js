// Relay team panel: draws what TeamPanel posts: the work (each chat or task as a tree of
// who works on it), the hand-off flow and the agents.
// @ts-check
(function () {
  // @ts-ignore acquireVsCodeApi is provided by VS Code
  const vscode = acquireVsCodeApi();
  const root = /** @type {HTMLElement} */ (document.getElementById('root'));
  /** @type {any} */ let state;
  /** @type {any} */ let work;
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
  /**
   * Keep the Relay marks turning smoothly: a redraw makes new marks, whose animation would
   * restart at zero. Each one starts where a never-redrawn mark would be (page time).
   * @param {ParentNode} el
   */
  function syncMarks(el) {
    const now = performance.now();
    el.querySelectorAll('.relay-mark svg').forEach(s => { /** @type {SVGElement} */ (s).style.animationDelay = `-${now % 1600}ms`; });
    el.querySelectorAll('.relay-mark path').forEach(p => {
      const offset = p.classList.contains('a2') ? 800 : p.classList.contains('a3') ? 400 : 0;
      /** @type {SVGElement} */ (p).style.animationDelay = `-${(now + offset) % 1200}ms`;
    });
  }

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
    // The team's structure (who may hand work to whom), as a flow chart. Live work is in
    // Work above; instances (`Lead#2`) are copies of an agent, not more structure.
    const lanes = s.lanes.filter(/** @param {any} l */ l => !l.instance);
    const byName = new Map(lanes.map(/** @param {any} l */ l => [l.name, l]));
    const targets = new Set(lanes.flatMap(/** @param {any} l */ l => l.handoffs));
    const leads = lanes.filter(/** @param {any} l */ l => l.handoffs.length && !targets.has(l.name));
    if (!leads.length) { return ''; }
    const chip = /** @param {string} name */ name => {
      const l = byName.get(name);
      return `<span class="chip" title="${esc(l?.description ?? name)}">${l ? icon(l.icon) : ''}${esc(name)}</span>`;
    };
    /** An agent and, branching to the right, the agents it hands work to (each once per chain). */
    const branch = (/** @type {string} */ name, /** @type {Set<string>} */ seen) => {
      const l = byName.get(name);
      const next = seen.has(name) ? [] : (l?.handoffs ?? []).filter(/** @param {string} t */ t => !seen.has(t));
      const chain = new Set([...seen, name]);
      return `<div class="fl-node">${chip(name)}${next.length ? `<span class="fl-stem"></span>
        <div class="fl-targets${next.length === 1 ? ' single' : ''}">${next.map(/** @param {string} t */ t => `<div class="fl-target">${branch(t, chain)}</div>`).join('')}</div>` : ''}</div>`;
    };
    return `<h2>Flow</h2><div class="flow">${leads.map(/** @param {any} l */ l => branch(l.name, new Set())).join('')}</div>`;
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

  const NODE_ICON = { done: 'pass-filled', failed: 'error', stopped: 'circle-slash', waiting: 'bell' };
  /** "Reviewer#2" → "Reviewer #2". @param {string} a */
  const shown = a => String(a).replace(/#(\d+)$/, ' #$1');
  /** Finished work is shown when this is open. */
  let showFinished = false;

  /**
   * One agent in a piece of work, and the agents it handed work to, as a tree.
   * @param {any} n @param {boolean} isRoot
   */
  function node(n, isRoot) {
    const now = Date.now() + skew;
    const busy = n.status === 'working' || n.status === 'handing-off' || n.status === 'waiting';
    const lead = busy && n.status !== 'waiting' ? MARK : icon(NODE_ICON[n.status] ?? 'circle-large-outline');
    const time = busy ? `<span class="node-time" data-since="${n.startedAt}">${elapsed(now - n.startedAt)}</span>`
      : n.endedAt ? `<span class="node-time">${elapsed(n.endedAt - n.startedAt)}</span>` : '';
    const stop = busy && !isRoot ? `<button class="icon-btn stop" data-stop-node="${esc(n.sessionId)}" title="Stop ${esc(shown(n.agent))} (and what it handed on)" aria-label="Stop ${esc(shown(n.agent))}">${icon('debug-stop')}</button>` : '';
    const what = n.status === 'done' && n.files?.length ? `${icon('diff')} ${n.files.map(esc).join(', ')}`
      : esc(n.activity ?? (n.status === 'done' ? 'Done' : n.status === 'stopped' ? 'Stopped' : n.status === 'failed' ? 'Failed' : ''));
    return `<div class="node ${esc(n.status)}">
      <div class="node-row">
        <span class="node-status">${lead}</span>
        ${icon(n.icon)}<span class="node-agent">${esc(shown(n.agent))}</span>
        ${n.round > 1 ? `<span class="node-round">round ${n.round}</span>` : ''}
        ${n.model ? `<span class="node-model">${esc(n.model)}</span>` : ''}
        <span class="lane-spacer"></span>${time}${stop}
      </div>
      ${n.task && !isRoot ? `<div class="node-task">${esc(n.task)}</div>` : ''}
      ${what ? `<div class="node-activity ${n.status}">${what}</div>` : ''}
      ${plan({ name: n.sessionId, plan: n.plan })}
      ${n.children.length ? `<div class="node-children">${n.children.map(/** @param {any} c */ c => node(c, false)).join('')}</div>` : ''}
    </div>`;
  }

  /** A chat or task and its tree. @param {any} w */
  function workItem(w) {
    const busy = w.root.status === 'working' || w.root.status === 'handing-off' || w.root.status === 'waiting' || hasBusy(w.root);
    const kindIcon = w.kind === 'task' ? 'tasklist' : w.kind === 'side' ? 'comment-discussion' : 'comment';
    return `<section class="work ${busy ? 'busy' : 'finished'}">
      <div class="work-head">
        ${icon(kindIcon)}
        ${w.chatId ? `<button class="work-title link" data-open-chat="${esc(w.chatId)}" title="Open this chat">${esc(w.label)}</button>` : `<span class="work-title">${esc(w.label)}</span>`}
        <span class="lane-spacer"></span>
        ${busy ? `<button class="icon-btn stop" data-stop-node="${esc(w.root.sessionId)}" title="Stop this work (every agent on it)" aria-label="Stop this work">${icon('debug-stop')}</button>` : ''}
      </div>
      ${node(w.root, true)}
    </section>`;
  }

  /** @param {any} n @returns {boolean} */
  function hasBusy(n) {
    return n.children.some(/** @param {any} c */ c => c.status === 'working' || c.status === 'handing-off' || c.status === 'waiting' || hasBusy(c));
  }

  /** The team as one line per agent: status (how many running), model, read-only, edit. @param {any} lane */
  function rosterRow(lane) {
    const running = (work?.running ?? []).reduce(/** @param {number} k @param {any} w */ (k, w) => k + count(w.root, lane.name), 0);
    const status = lane.status === 'waiting' ? `<span class="pill waiting"><span class="dot"></span>Needs you</span>`
      : running ? `<span class="pill working">${MARK}${running > 1 ? `${running} running` : 'Working'}</span>`
      : `<span class="pill idle"><span class="dot"></span>Idle</span>`;
    const meta = [lane.model, lane.effort, lane.runner].filter(Boolean).map(esc).join(' · ');
    return `<div class="roster-row" tabindex="0" data-open="${esc(lane.name)}" title="${esc(lane.description || `Chat with ${lane.name}`)}">
      ${icon(lane.icon)}<span class="roster-name">${esc(lane.name)}</span>${lane.readOnly ? `<span class="read-only" title="Read-only: Relay refuses its edits">${icon('lock')}</span>` : ''}
      ${status}<span class="roster-meta">${meta}</span>
      <span class="lane-spacer"></span>
      <button class="icon-btn" data-edit="${esc(lane.name)}" title="Edit ${esc(lane.name)}" aria-label="Edit ${esc(lane.name)}">${icon('edit')}</button>
    </div>`;
  }

  /** Busy nodes of an agent (and its instances) in a tree. @param {any} n @param {string} agent @returns {number} */
  function count(n, agent) {
    const busy = n.status === 'working' || n.status === 'handing-off' || n.status === 'waiting';
    return (busy && String(n.agent).replace(/#\d+$/, '') === agent ? 1 : 0) + n.children.reduce(/** @param {number} k @param {any} c */ (k, c) => k + count(c, agent), 0);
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
        ${(work?.running ?? []).length || state.lanes.some(/** @param {any} l */ l => l.status !== 'idle') ? `<button class="btn danger" data-stop-all title="Stop every agent (killed if it does not stop within 5 s)">${icon('debug-stop')}Stop all</button>` : ''}
        <button class="btn primary" data-chat>${icon('comment-discussion')}New chat</button>
      </div>
      <h2>Work</h2>
      ${(work?.running ?? []).map(workItem).join('') || '<p class="empty">Nothing running. Start a chat, or queue a task in Relay Tasks.</p>'}
      ${work?.finished?.length ? `<button class="link finished-toggle" data-finished>${icon(showFinished ? 'chevron-down' : 'chevron-right')} Finished <span class="count">${work.finished.length}</span></button>
        ${showFinished ? work.finished.map(workItem).join('') : ''}` : ''}
      ${flow(state)}
      <h2>Agents</h2>
      <div class="roster">${state.lanes.filter(/** @param {any} l */ l => !l.instance).map(rosterRow).join('')}</div>
      <button class="link" data-new>${icon('add')} New Agent…</button>`;
    // Bar widths through the CSSOM: the page's CSP blocks inline style attributes
    root.querySelectorAll('[data-pct]').forEach(el => { /** @type {HTMLElement} */ (el).style.width = `${/** @type {HTMLElement} */ (el).dataset.pct}%`; });
    syncMarks(root);
  }

  root.addEventListener('click', e => {
    const t = /** @type {HTMLElement} */ (e.target).closest('[data-stop],[data-stop-all],[data-stop-node],[data-open-chat],[data-finished],[data-edit],[data-new],[data-open],[data-chat],[data-plan-more],[data-plan-less]');
    if (!t) { return; }
    const d = /** @type {HTMLElement} */ (t).dataset;
    if (d.finished !== undefined) { showFinished = !showFinished; render(); e.stopPropagation(); return; }
    if (d.stopNode) { vscode.postMessage({ type: 'stopNode', sessionId: d.stopNode }); e.stopPropagation(); return; }
    if (d.openChat) { vscode.postMessage({ type: 'openChat', chatId: d.openChat }); e.stopPropagation(); return; }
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
    work = e.data.work;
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
