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

  /** @param {any} s */
  function render(s) {
    busy = s.busy;
    about.textContent = s.chat ? `about "${s.chat}"${s.agent ? ` · ${s.agent}` : ''}` : '';
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    log.innerHTML = s.exchanges.length ? s.exchanges.map(/** @param {any} x */ x => `
      <section class="exchange">
        <div class="question">${esc(x.question)}</div>
        <div class="answer${x.error ? ' error' : ''}">${x.html || ''}${x.pending ? `<div class="thinking">${MARK}${esc(s.activity ?? (x.html ? '' : 'Thinking…'))}</div>` : ''}</div>
      </section>`).join('')
      : `<p class="empty">Ask about the work without interrupting it: "where are you up to?", "what's left?", "why did you change X?".<br><br>Each question goes to a copy of this chat's agent that can read but not change anything.</p>`;
    syncMarks(log);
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
