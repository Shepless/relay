// Relay side question pane: draws the exchanges SideQuestions posts, sends new questions.
// @ts-check
(function () {
  // @ts-ignore acquireVsCodeApi is provided by VS Code
  const vscode = acquireVsCodeApi();
  const log = /** @type {HTMLElement} */ (document.getElementById('log'));
  const about = /** @type {HTMLElement} */ (document.getElementById('about'));
  const form = /** @type {HTMLFormElement} */ (document.getElementById('form'));
  const input = /** @type {HTMLTextAreaElement} */ (document.getElementById('input'));
  const send = /** @type {HTMLButtonElement} */ (document.getElementById('send'));
  let busy = false;

  /** @param {string} s */
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));

  /** @param {any} s */
  function render(s) {
    busy = s.busy;
    about.textContent = s.chat ? `about "${s.chat}"${s.agent ? ` · ${s.agent}` : ''}` : '';
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    log.innerHTML = s.exchanges.length ? s.exchanges.map(/** @param {any} x */ x => `
      <section class="exchange">
        <div class="question">${esc(x.question)}</div>
        <div class="answer${x.error ? ' error' : ''}">${x.html || ''}${x.pending ? `<div class="thinking"><i class="codicon codicon-loading codicon-modifier-spin"></i>${esc(s.activity ?? (x.html ? '' : 'Thinking…'))}</div>` : ''}</div>
      </section>`).join('')
      : `<p class="empty">Ask about the work without interrupting it: "where are you up to?", "what's left?", "why did you change X?".<br><br>Each question goes to a copy of this chat's agent that can read but not change anything.</p>`;
    if (atBottom) { log.scrollTop = log.scrollHeight; }
    send.innerHTML = busy ? '<i class="codicon codicon-debug-stop"></i>' : '<i class="codicon codicon-arrow-up"></i>';
    send.title = busy ? 'Stop' : 'Send (⌘⏎)';
    send.setAttribute('aria-label', send.title);
  }

  function submit() {
    if (busy) { vscode.postMessage({ type: 'stop' }); return; }
    const text = input.value.trim();
    if (!text) { return; }
    vscode.postMessage({ type: 'ask', text });
    input.value = '';
  }

  form.addEventListener('submit', e => { e.preventDefault(); submit(); });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
  });
  document.getElementById('clear')?.addEventListener('click', () => vscode.postMessage({ type: 'clear' }));
  document.getElementById('close')?.addEventListener('click', () => vscode.postMessage({ type: 'close' }));
  window.addEventListener('message', e => { if (e.data?.type === 'state') { render(e.data); } });
  vscode.postMessage({ type: 'ready' });
  input.focus();
})();
