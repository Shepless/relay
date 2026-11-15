// Relay team panel: draws the state TeamPanel posts (lanes, hand-off flow, quotas).
// @ts-check
(function () {
  // @ts-ignore acquireVsCodeApi is provided by VS Code
  const vscode = acquireVsCodeApi();
  const root = /** @type {HTMLElement} */ (document.getElementById('root'));
  /** @type {any} */ let state;
  let skew = 0; // host clock − page clock

  const STATUS = {
    idle: 'Idle',
    working: 'Working',
    waiting: 'Needs you',
    'handing-off': 'Handed off',
  };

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
    return `<span class="pill ${lane.status}"><span class="dot"></span>${STATUS[lane.status] ?? lane.status}${time}</span>`;
  }

  /** @param {any} s */
  function flow(s) {
    const lanes = s.lanes;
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

  /** @param {any} lane */
  function laneCard(lane) {
    const meta = [lane.model, lane.effort, lane.runner].filter(Boolean).map(esc).join(' · ');
    const busy = lane.status !== 'idle';
    const activity = busy && lane.activity
      ? `<div class="lane-activity">${icon(lane.status === 'waiting' ? 'bell' : lane.status === 'handing-off' ? 'arrow-right' : 'loading~spin')}<span title="${esc(lane.activity)}">${esc(lane.activity)}</span></div>`
      : '';
    const handed = lane.handedBy ? `<div class="handed">${icon('reply')} from ${esc(lane.handedBy)}</div>` : '';
    const message = busy && lane.message ? `<div class="lane-message">${esc(lane.message.trim())}</div>` : '';
    const stop = busy ? `<button class="icon-btn stop" data-stop="${esc(lane.name)}" title="Stop ${esc(lane.name)}" aria-label="Stop ${esc(lane.name)}">${icon('debug-stop')}</button>` : '';
    return `
      <article class="lane ${lane.status}" tabindex="0" data-open="${esc(lane.name)}" title="${esc(lane.description || `Chat with ${lane.name}`)}">
        <div class="lane-head">
          ${icon(lane.icon)}<span class="lane-name">${esc(lane.name)}</span>
          ${pill(lane)}
          <span class="lane-spacer"></span>
          ${stop}
          <button class="icon-btn" data-edit="${esc(lane.name)}" title="Edit ${esc(lane.name)}" aria-label="Edit ${esc(lane.name)}">${icon('edit')}</button>
        </div>
        <div class="lane-meta">${meta}</div>
        ${handed}${activity}${message}
      </article>`;
  }

  /** @param {any} q */
  function quota(q) {
    const limits = q.limits.length
      ? q.limits.map(/** @param {any} l */ l => {
          const pct = Math.round(l.usedPercent);
          const reset = l.resetsAt ? ` · resets ${new Date(l.resetsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : '';
          return `<div class="limit"><span class="limit-label">${esc(l.label)}${esc(reset)}</span><span class="limit-value">${pct}%</span>
            <div class="bar ${pct >= 100 ? 'full' : pct >= 80 ? 'high' : ''}" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="${esc(l.label)}"><i style="width:${Math.min(100, pct)}%"></i></div></div>`;
        }).join('')
      : '<div class="quota-none">No usage reported yet</div>';
    return `<div class="quota"><div class="quota-name">${esc(q.runner)}</div>${limits}</div>`;
  }

  function render() {
    if (!state) { root.innerHTML = '<p class="empty">Loading…</p>'; return; }
    if (!state.lanes.length) {
      root.innerHTML = `<p class="empty">No agents yet. An agent is a Markdown file in ~/.relay/agents or this project's .relay/agents.</p>
        <button class="link" data-new>${icon('add')} New Agent…</button>`;
      return;
    }
    root.innerHTML = `
      ${flow(state)}
      <h2>Agents</h2>
      <div class="lanes">${state.lanes.map(laneCard).join('')}</div>
      <button class="link" data-new>${icon('add')} New Agent…</button>
      <h2>Subscriptions</h2>
      ${state.quotas.map(quota).join('')}`;
  }

  root.addEventListener('click', e => {
    const t = /** @type {HTMLElement} */ (e.target).closest('[data-stop],[data-edit],[data-new],[data-open]');
    if (!t) { return; }
    const d = /** @type {HTMLElement} */ (t).dataset;
    if (d.stop) { vscode.postMessage({ type: 'stop', agent: d.stop }); }
    else if (d.edit) { vscode.postMessage({ type: 'edit', agent: d.edit }); }
    else if (d.new !== undefined) { vscode.postMessage({ type: 'new' }); }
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
