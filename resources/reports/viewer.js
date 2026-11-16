// The report viewer: the report's HTML (VS Code's Markdown renderer) with its ```mermaid blocks
// drawn as diagrams; Open file and Export HTML in the bar.
// @ts-check
(function () {
  // @ts-ignore
  const vscode = acquireVsCodeApi();
  const { esc, icon } = /** @type {any} */ (window).RelayUI;
  const bar = /** @type {HTMLElement} */ (document.getElementById('bar'));
  const article = /** @type {HTMLElement} */ (document.getElementById('report'));
  /** @type {any} */ const mermaid = /** @type {any} */ (window).mermaid;
  let got = false;
  // (page errors go to Relay's log: a webview's console is out of sight)
  const report = (/** @type {string} */ msg) => vscode.postMessage({ type: 'pageError', message: msg });
  window.addEventListener('error', e => report(`${e.message} (${e.lineno}:${e.colno})`));
  window.addEventListener('unhandledrejection', e => report(`rejection: ${e.reason?.message ?? e.reason}`));
  if (!mermaid) { report('mermaid did not load'); }

  window.addEventListener('message', async e => {
    const m = e.data;
    if (m.type !== 'report') { return; }
    got = true;
    bar.innerHTML = `<div class="bar-text"><b>${esc(m.meta.title ?? 'Report')}</b>
        <span>${[m.meta.date, m.meta.kind, m.meta.agent && `by ${m.meta.agent}`].filter(Boolean).map(esc).join(' · ')}</span>
        <span class="file">${esc(m.file)}</span></div>
      <button class="btn" data-act="openFile">${icon('go-to-file')} Open file</button>
      <button class="btn" data-act="export">${icon('export')} Export HTML</button>`;
    article.innerHTML = m.html;
    // ```mermaid blocks → diagrams (in the editor's light or dark theme). A Markdown extension
    // may have marked them up already (class "mermaid"): those are taken as they are.
    article.querySelector('#markdown-mermaid')?.remove();
    const blocks = [
      ...[...article.querySelectorAll('pre > code.language-mermaid, pre > code[class*="mermaid"]')].map(c => /** @type {HTMLElement} */ (c.parentElement)),
      ...article.querySelectorAll('.mermaid:not([data-processed])'),
    ];
    for (const el of new Set(blocks)) {
      const div = document.createElement('div');
      div.className = 'mermaid';
      div.textContent = el.textContent ?? '';
      el.replaceWith(div);
    }
    if (blocks.length && mermaid) {
      const dark = document.body.classList.contains('vscode-dark') || document.body.classList.contains('vscode-high-contrast');
      try {
        mermaid.initialize({ startOnLoad: false, theme: dark ? 'dark' : 'default', securityLevel: 'strict' });
        await mermaid.run({ nodes: [...article.querySelectorAll('.mermaid')] });
        report(`drawn: ${article.querySelectorAll('.mermaid svg').length} diagram(s)`);
      } catch (err) {
        report(`mermaid: ${err instanceof Error ? err.message : err}`);
        // A diagram that does not parse stays as its text, with the error under it
        const note = document.createElement('p');
        note.className = 'diagram-error';
        note.textContent = `A diagram could not be drawn: ${err instanceof Error ? err.message : err}`;
        article.prepend(note);
      }
    }
  });

  bar.addEventListener('click', e => {
    const act = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (e.target).closest('[data-act]'))?.dataset.act;
    if (act === 'openFile') { vscode.postMessage({ type: 'openFile' }); }
    if (act === 'export') { vscode.postMessage({ type: 'export', html: article.innerHTML }); }
  });

  vscode.postMessage({ type: 'ready' });
  const again = setInterval(() => { if (got) { clearInterval(again); } else { vscode.postMessage({ type: 'ready' }); } }, 1000);
})();
