// Relay team panel: draws what TeamPanel posts: the work (each chat or task as a tree of
// who works on it), the hand-off flow and the agents.
// @ts-check
(function () {
  // @ts-ignore acquireVsCodeApi is provided by VS Code
  const vscode = acquireVsCodeApi();
  const { esc, icon, MARK, syncMarks, elapsed } = /** @type {any} */ (window).RelayUI;
  const root = /** @type {HTMLElement} */ (document.getElementById('root'));
  /** @type {any} */ let state;
  /** @type {any} */ let work;
  /** @type {any[]} */ let review = [];
  /** @type {any[]} */ let checks = [];
  /** @type {any[]} */ let knowledge = [];
  /** Lanes whose whole plan is shown (else the items around the current one). */
  const openPlans = new Set();
  let skew = 0; // host clock − page clock







  /** @param {any} s */
  function flow(s) {
    // The team's structure (who may hand work to whom), as a flow chart. Live work is in
    // Work above; instances (`Lead#2`) are copies of an agent, not more structure.
    // (a hand-off to an agent whose file is gone is left out: there is nothing to show or ask)
    const known = new Set(s.lanes.map(/** @param {any} l */ l => l.name));
    const lanes = s.lanes.map(/** @param {any} l */ l => ({ ...l, handoffs: l.handoffs.filter(/** @param {string} h */ h => known.has(h)) }));
    const byName = new Map(lanes.map(/** @param {any} l */ l => [l.name, l]));
    const targets = new Set(lanes.flatMap(/** @param {any} l */ l => l.handoffs));
    const leads = lanes.filter(/** @param {any} l */ l => l.handoffs.length && !targets.has(l.name));
    if (!leads.length) { return ''; }
    const chip = /** @param {string} name */ name => card(byName.get(name), name);
    /** An agent and, branching to the right, the agents it hands work to (each once per chain). */
    const branch = (/** @type {string} */ name, /** @type {Set<string>} */ seen) => {
      const l = byName.get(name);
      const next = seen.has(name) ? [] : (l?.handoffs ?? []).filter(/** @param {string} t */ t => !seen.has(t));
      const chain = new Set([...seen, name]);
      return `<div class="fl-node">${chip(name)}${next.length ? `
        <div class="fl-targets">${next.map(/** @param {string} t */ t => `<div class="fl-target">${branch(t, chain)}</div>`).join('')}</div>` : ''}</div>`;
    };
    // Agents in no flow (no hand-offs either way) as loose cards
    const inFlow = new Set([...leads.map(/** @param {any} l */ l => l.name), ...targets]);
    const loose = lanes.filter(/** @param {any} l */ l => !inFlow.has(l.name));
    const head = `<button class="section-toggle link" data-team-toggle aria-expanded="${!teamCollapsed}">${icon(teamCollapsed ? 'chevron-right' : 'chevron-down')}<h2>Team</h2><span class="count">${lanes.length} agent${lanes.length === 1 ? '' : 's'}</span></button>`;
    if (teamCollapsed) {
      // One line per lead: "Lead → Coder, Reviewer"
      const line = leads.map(/** @param {any} l */ l => `<div class="fl-summary">${icon(l.icon)}<b>${esc(l.name)}</b> → ${l.handoffs.map(esc).join(', ')}</div>`).join('');
      return `${head}${line}${loose.length ? `<div class="fl-summary">${loose.map(/** @param {any} l */ l => esc(l.name)).join(', ')}</div>` : ''}`;
    }
    return `${head}<div class="flow">${leads.map(/** @param {any} l */ l => branch(l.name, new Set())).join('')}</div>
      ${loose.length ? `<div class="fl-loose">${loose.map(/** @param {any} l */ l => card(l, l.name)).join('')}</div>` : ''}
      <div class="new-agent-links"><button class="link" data-new>${icon('add')} New Agent…</button>
        <button class="link" data-workflows title="Open a workflow (stages, gates) in the editor, or make a new one">${icon('run-all')} Workflows…</button>
        <button class="link" data-rules title="Rules every agent follows, on any runner (this project's and the shared ones)">${icon('law')} House rules…</button>
        <button class="link" data-new-expert title="Lead asks what you need, researches it and proposes the expert and its knowledge for you to approve">${icon('sparkle')} New expert with Lead…</button></div>`;
  }

  /**
   * An agent in the team chart: icon, name, read-only lock, model · effort · runner. Clicking
   * it opens the agent editor.
   * @param {any} l @param {string} name
   */
  function card(l, name) {
    if (!l) { return `<div class="fl-card"><div class="fl-card-head"><span class="fl-card-name">${esc(name)}</span></div><div class="fl-card-meta">not configured</div></div>`; }
    const meta = [l.model, l.effort, l.runner].filter(Boolean).map(esc).join(' · ');
    return `<div class="fl-card" tabindex="0" role="button" data-edit="${esc(name)}" title="${esc([name, meta.replace(/&[^;]+;/g, ''), l.description, 'Click to edit'].filter(Boolean).join('\n'))}">
      <div class="fl-card-head">${icon(l.icon)}<span class="fl-card-name">${esc(name)}</span>${l.readOnly ? `<span class="read-only" title="Read-only: Relay refuses its edits">${icon('lock')}</span>` : ''}${scopeMark(l)}</div>
      ${meta ? `<div class="fl-card-meta">${meta}</div>` : ''}
    </div>`;
  }

  /** Where the agent comes from: this project's expert, or a shared agent this project changes. @param {any} l */
  function scopeMark(l) {
    if (l.scope === 'project') { return `<span class="read-only" title="This project's agent (.relay/agents)">${icon('repo')}</span>`; }
    if (l.extended) { return `<span class="read-only" title="Shared agent, changed for this project (extends: in .relay/agents)">${icon('layers')}</span>`; }
    return '';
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
  /** The Team chart folded to one line per lead (kept across reloads). */
  let teamCollapsed = !!(vscode.getState() ?? {}).teamCollapsed;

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
    const busy = w.root.status === 'working' || w.root.status === 'handing-off' || w.root.status === 'waiting' || hasBusy(w.root) || !!w.workflow?.stages.some(/** @param {any} s */ s => s.status === 'running' || s.status === 'waiting');
    const kindIcon = w.kind === 'task' ? 'tasklist' : w.kind === 'side' ? 'comment-discussion' : 'comment';
    return `<section class="work ${busy ? 'busy' : 'finished'}">
      <div class="work-head">
        ${icon(kindIcon)}
        ${w.chatId ? `<button class="work-title link" data-open-chat="${esc(w.chatId)}" title="Open this chat">${esc(w.label)}</button>` : `<span class="work-title">${esc(w.label)}</span>`}
        <span class="lane-spacer"></span>
        ${busy ? `<button class="icon-btn stop" data-stop-node="${esc(w.root.sessionId)}" title="Stop this work (every agent on it)" aria-label="Stop this work">${icon('debug-stop')}</button>` : ''}
      </div>
      ${w.workflow ? stageBar(w.workflow) : ''}
      ${node(w.root, true)}
    </section>`;
  }

  /**
   * A workflow's stages in order: done ✓, the current one (running, or waiting for you), the rest to come.
   * @param {any} wf
   */
  function stageBar(wf) {
    const mark = /** @type {Record<string, string>} */ ({ done: 'pass-filled', running: 'loading', waiting: 'bell-dot', failed: 'error', stopped: 'circle-slash', todo: 'circle-large-outline' });
    const title = /** @type {Record<string, string>} */ ({ done: 'done', running: 'running', waiting: 'waiting for you', failed: 'failed', stopped: 'stopped', todo: 'to come' });
    return `<div class="stages" title="${esc(wf.name)} workflow">
      <span class="stages-name">${icon('run-all')}${esc(wf.name)}</span>
      ${wf.stages.map(/** @param {any} s */ s => `<span class="stage ${s.status}" title="${esc(`${s.name}: ${s.agent}, ${title[s.status]}${s.rounds > 1 ? `, ${s.rounds} rounds` : ''}`)}">${icon(mark[s.status] ?? 'circle-large-outline')}${esc(s.name)}${s.rounds > 1 ? `<span class="stage-rounds">×${s.rounds}</span>` : ''}</span>`).join(`<span class="stage-arrow">${icon('chevron-right')}</span>`)}
    </div>`;
  }

  /** @param {any} n @returns {boolean} */
  function hasBusy(n) {
    return n.children.some(/** @param {any} c */ c => c.status === 'working' || c.status === 'handing-off' || c.status === 'waiting' || hasBusy(c));
  }



  /** What makes routing unreliable: specialists not naming their subjects, folders nobody owns. */
  function teamChecks() {
    const stale = knowledge.map(k => `<div class="team-check">${icon('history')}<span>${esc(k.title)}: ${k.count} item${k.count === 1 ? '' : 's'} may be out of date${k.owner ? ` (owner: ${esc(k.owner)})` : ''}</span>
      <button class="link" data-refresh-knowledge="${esc(k.area)}">Refresh…</button></div>`).join('');
    if (!checks.length && !stale) { return ''; }
    return `<div class="checks-list">${stale}${checks.map(c => `<div class="team-check">${icon(c.info ? 'info' : 'warning')}<span>${esc(c.text)}</span>
      ${c.agent ? `<button class="link" data-edit="${esc(c.agent)}">Edit ${esc(c.agent)}</button>` : ''}</div>`).join('')}</div>`;
  }

  /** What agents proposed (notes, new experts, knowledge), waiting for the user. */
  function toReview() {
    if (!review.length) { return ''; }
    const kindIcon = /** @type {Record<string, string>} */ ({ note: 'lightbulb', agent: 'person-add', knowledge: 'book' });
    return `<h2>To review <span class="count">${review.length}</span></h2>
      ${review.map(n => `<div class="note">
        <div class="note-head">${icon(kindIcon[n.kind] ?? 'inbox')}<b>${esc(n.title)}</b></div>
        <div class="note-text">${esc(n.summary)}</div>
        <div class="note-actions">
          <button class="btn primary" data-review="keep" data-id="${esc(n.id)}">${esc(n.labels[0])}</button>
          <button class="btn" data-review="edit" data-id="${esc(n.id)}">${esc(n.labels[1])}</button>
          <button class="btn" data-review="drop" data-id="${esc(n.id)}">Drop</button>
        </div></div>`).join('')}`;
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
      ${toReview()}
      ${flow(state)}
      ${teamChecks()}
      <h2>Work</h2>
      ${(work?.running ?? []).map(workItem).join('') || '<p class="empty">Nothing running. Start a chat, or queue a task in Relay Tasks.</p>'}
      ${work?.finished?.length ? `<button class="link finished-toggle" data-finished>${icon(showFinished ? 'chevron-down' : 'chevron-right')} Finished <span class="count">${work.finished.length}</span></button>
        ${showFinished ? work.finished.map(workItem).join('') : ''}` : ''}
`;
    // Bar widths through the CSSOM: the page's CSP blocks inline style attributes
    root.querySelectorAll('[data-pct]').forEach(el => { /** @type {HTMLElement} */ (el).style.width = `${/** @type {HTMLElement} */ (el).dataset.pct}%`; });
    syncMarks(root);
  }

  root.addEventListener('click', e => {
    const refresh = /** @type {HTMLElement} */ (e.target).closest('[data-refresh-knowledge]');
    if (refresh) { vscode.postMessage({ type: 'refreshKnowledge', id: /** @type {HTMLElement} */ (refresh).dataset.refreshKnowledge }); e.stopPropagation(); return; }
    const area = /** @type {HTMLElement} */ (e.target).closest('[data-open-area]');
    if (area) { vscode.postMessage({ type: 'openArea', id: /** @type {HTMLElement} */ (area).dataset.openArea }); e.stopPropagation(); return; }
    const pick = /** @type {HTMLElement} */ (e.target).closest('[data-review]');
    if (pick) {
      const d = /** @type {HTMLElement} */ (pick).dataset;
      vscode.postMessage({ type: 'review', action: d.review, id: d.id });
      e.stopPropagation();
      return;
    }
    const t = /** @type {HTMLElement} */ (e.target).closest('[data-stop-all],[data-stop-node],[data-open-chat],[data-finished],[data-team-toggle],[data-edit],[data-new],[data-new-expert],[data-rules],[data-workflows],[data-open],[data-chat],[data-plan-more],[data-plan-less]');
    if (!t) { return; }
    const d = /** @type {HTMLElement} */ (t).dataset;
    if (d.finished !== undefined) { showFinished = !showFinished; render(); e.stopPropagation(); return; }
    if (d.teamToggle !== undefined) {
      teamCollapsed = !teamCollapsed;
      vscode.setState({ ...(vscode.getState() ?? {}), teamCollapsed });
      render(); e.stopPropagation(); return;
    }
    if (d.stopNode) { vscode.postMessage({ type: 'stopNode', sessionId: d.stopNode }); e.stopPropagation(); return; }
    if (d.openChat) { vscode.postMessage({ type: 'openChat', chatId: d.openChat }); e.stopPropagation(); return; }
    if (d.planMore || d.planLess) {
      if (d.planMore) { openPlans.add(d.planMore); } else { openPlans.delete(d.planLess); }
      render();
      e.stopPropagation();
      return;
    }
    if (d.stopAll !== undefined) { vscode.postMessage({ type: 'stopAll' }); }
    else if (d.edit) { vscode.postMessage({ type: 'edit', agent: d.edit }); }
    else if (d.new !== undefined) { vscode.postMessage({ type: 'new' }); }
    else if (d.newExpert !== undefined) { vscode.postMessage({ type: 'newExpert' }); }
    else if (d.rules !== undefined) { vscode.postMessage({ type: 'rules' }); }
    else if (d.workflows !== undefined) { vscode.postMessage({ type: 'workflows' }); }
    else if (d.chat !== undefined) { vscode.postMessage({ type: 'chat' }); }
    else if (d.open) { vscode.postMessage({ type: 'open', agent: d.open }); }
    e.stopPropagation();
  });
  root.addEventListener('keydown', e => {
    const t = /** @type {HTMLElement} */ (e.target);
    if ((e.key === 'Enter' || e.key === ' ') && t.dataset.edit) { e.preventDefault(); vscode.postMessage({ type: 'edit', agent: t.dataset.edit }); }
  });

  window.addEventListener('message', e => {
    if (e.data?.type !== 'state') { return; }
    state = e.data.state;
    work = e.data.work;
    review = e.data.review ?? [];
    checks = e.data.checks ?? [];
    knowledge = e.data.knowledge ?? [];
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
  /** @type {any} */ (window).RelayUI.askUntil(vscode, () => !!state);
})();
