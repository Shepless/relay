// Relay subscriptions panel: draws the subscriptions SubscriptionsPanel posts.
// @ts-check
(function () {
  // @ts-ignore acquireVsCodeApi is provided by VS Code
  const vscode = acquireVsCodeApi();
  const root = /** @type {HTMLElement} */ (document.getElementById('root'));
  /** @type {any[] | undefined} */ let subs;

  /** @param {any} s */
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));
  /** @param {string} name */
  const icon = name => `<i class="codicon codicon-${esc(name)}" aria-hidden="true"></i>`;
  /** @param {string} type @param {string} name @param {string} label @param {string} ic @param {string} [cls] */
  const btn = (type, name, label, ic, cls = '') => `<button class="btn ${cls}" data-action="${type}" data-name="${esc(name)}">${icon(ic)}${esc(label)}</button>`;

  /** @param {any} l */
  function limit(l) {
    const pct = Math.round(l.usedPercent);
    const reset = l.resetsAt ? ` · resets ${new Date(l.resetsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : '';
    return `<div class="limit"><span class="limit-label">${esc(l.label)}${esc(reset)}</span><span class="limit-value">${pct}%</span>
      <div class="bar ${pct >= 100 ? 'full' : pct >= 80 ? 'high' : ''}" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="${esc(l.label)}"><i data-pct="${Math.min(100, pct)}"></i></div></div>`;
  }

  /** @param {any} s */
  function card(s) {
    const account = s.account
      ? [s.account.label, s.account.email, s.account.plan && `${s.account.plan} plan`].filter(Boolean).map(esc).join(' · ')
      : s.running ? 'Signed in (account not reported)' : 'Not running';
    const status = `<span class="pill ${s.running ? 'running' : ''}"><span class="dot"></span>${s.running ? 'Running' : 'Not running'}</span>`;
    const usage = s.limits.length
      ? s.limits.map(limit).join('')
      : `<div class="sub-note">${s.usageSupported ? 'Reading usage…' : `${esc(s.name)} doesn't report usage limits to Relay.`}</div>`;
    const models = s.models.length
      ? `<div class="tags">${s.models.map(/** @param {string} m */ m => `<span class="tag">${esc(m)}</span>`).join('')}</div>
         ${s.modelCount > s.models.length ? `<div class="sub-note spaced">+ ${s.modelCount - s.models.length} older versions</div>` : ''}`
      : '<div class="sub-note">Not listed yet (shown after its first session)</div>';
    const agents = s.agents.length
      ? `<div class="tags">${s.agents.map(/** @param {string} a */ a => `<span class="tag">${esc(a)}</span>`).join('')}</div>`
      : '<div class="sub-note">No agent runs on it yet</div>';
    return `
      <article class="sub">
        <div class="sub-head">
          ${icon(s.icon)}
          <div class="sub-title"><span class="sub-name">${esc(s.name)}</span><span class="sub-account" title="${account}">${account}</span></div>
          <span class="lane-spacer"></span>
          ${status}
        </div>
        <div class="sub-section">
          <div class="sub-label">Usage ${s.usageSupported ? `<button class="icon-btn" data-action="refresh" data-name="${esc(s.name)}" title="Refresh usage" aria-label="Refresh usage of ${esc(s.name)}">${icon('refresh')}</button>` : ''}</div>
          ${usage}
        </div>
        <div class="sub-section"><div class="sub-label">Models</div>${models}</div>
        <div class="sub-section"><div class="sub-label">Agents</div>${agents}</div>
        <div class="sub-section"><div class="sub-label">Runs</div><code class="command">${esc(s.command)}</code></div>
        <div class="sub-actions">
          ${btn('signin', s.name, 'Sign in', 'key')}
          ${s.running ? btn('stop', s.name, 'Stop', 'debug-disconnect') : ''}
          ${btn('edit', s.name, 'Edit', 'settings-gear')}
          ${btn('remove', s.name, 'Remove', 'trash', 'danger')}
        </div>
      </article>`;
  }

  function render() {
    if (!subs) { root.innerHTML = '<p class="empty">Loading…</p>'; return; }
    root.innerHTML = `
      ${subs.length ? `<div class="subs">${subs.map(card).join('')}</div>` : '<p class="empty">No subscriptions yet.</p>'}
      <div class="footer-actions">
        ${btn('add', '', 'Add subscription', 'add', 'primary')}
        ${btn('browse', '', 'Browse registry', 'link-external')}
      </div>`;
    // Bar widths through the CSSOM: the page's CSP blocks inline style attributes
    root.querySelectorAll('[data-pct]').forEach(el => { /** @type {HTMLElement} */ (el).style.width = `${/** @type {HTMLElement} */ (el).dataset.pct}%`; });
  }

  root.addEventListener('click', e => {
    const t = /** @type {HTMLElement} */ (e.target).closest('[data-action]');
    if (!t) { return; }
    const d = /** @type {HTMLElement} */ (t).dataset;
    vscode.postMessage({ type: d.action, name: d.name });
  });

  window.addEventListener('message', e => {
    if (e.data?.type !== 'state') { return; }
    subs = e.data.subscriptions;
    render();
  });

  render();
  vscode.postMessage({ type: 'ready' });
  // Ask again until the first state arrives (a page rebuilt while the extension was busy)
  const askAgain = setInterval(() => { if (subs) { clearInterval(askAgain); } else { vscode.postMessage({ type: 'ready' }); } }, 1000);
})();
