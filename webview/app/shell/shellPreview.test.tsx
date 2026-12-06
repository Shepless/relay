import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProductService, RunRecipe } from '../../../src/shared/contracts/product';
import type { HostRequestName } from '../../../src/shared/contracts/webviewProtocol';
import type { Bridge } from '../bridge';
import type { Running } from '../next/RunControl';
import { ClockProvider } from '../ui';
import { ProductPage, type ProductActions, type ProductPick } from './Product';
import { clickNode, createTestDom, flush, noop } from './screenTestDom';

const MIN = 60_000;
const NOW = new Date(2026, 10, 20, 18, 0).getTime();

suite('Approach B: App Preview, Knowledge, and Git pages', () => {
  const recipe: RunRecipe = { start: 'docker compose up -d', stop: 'docker compose down', url: 'http://127.0.0.1:5173', content: ['data/app.db'] };
  const productAct: ProductActions = {
    restart: async () => undefined,
    backupNow: async () => undefined,
    restore: async () => undefined,
    restartService: async () => undefined,
  };
  const runningView: Running = {
    view: {
      recipe,
      problem: null,
      targets: [],
      backups: [{ id: 'b1', at: NOW - 60 * MIN, why: 'Backed up before slice 05', bytes: 42_000_000 }],
      run: { target: 'main', state: 'running', url: recipe.url ?? null, reason: null, copied: false, startedAt: NOW - 30 * MIN },
    },
    now: { target: 'main', state: 'running' },
    start: noop,
    stop: noop,
    open: noop,
    log: noop,
    setup: noop,
  };
  const services: ProductService[] = [
    { name: 'web', state: 'running', port: 5173, exitCode: null, line: 'VITE ready in 412 ms' },
    { name: 'migrate', state: 'exited', port: null, exitCode: 0, line: null },
  ];

  test('App Preview renders 5 wrapping tabs, at most 2 worded bar buttons, live preview frame, quiet Finished service row, and closed More details disclosure', () => {
    const bridge = { host: async () => ({ ok: false }), request: async () => ({ ok: false }), peekView: () => undefined, watchView: () => noop, onChanges: () => noop, on: () => noop } as unknown as Bridge;
    const html = renderToStaticMarkup(
      <ProductPage bridge={bridge} project="relay" running={runningView} services={services} picked={{ page: 'overview' }} onPick={noop} act={productAct} now={NOW} />,
    );
    assert.match(html, /role="tablist" aria-label="App Preview".*>Overview<.*>Services<.*>Backups<.*>How it runs<.*>Logs</);
    const barSection = html.split('<footer class="editor-actions">')[1]?.split('</footer>')[0] ?? '';
    assert.match(barSection, />Restart<\/button>/);
    assert.match(barSection, />Open in browser<\/button>/);
    // Stop is tucked into the More menu so at most 2 worded k-btn buttons appear in the bar
    const wordedBarButtons = barSection.match(/<button type="button" class="k-btn(?: k-btn-primary)?"/g) ?? [];
    assert.equal(wordedBarButtons.length, 2);
    assert.match(html, /aria-label="Live preview".*127\.0\.0\.1:5173/);
    assert.match(html, /<span class="run-svc-name">migrate<\/span>.*<span class="run-svc-word">Finished<\/span>/);
    assert.match(html, /aria-expanded="false">.*<span>More details<\/span><\/button>/);
  });

  test('App Preview switches smoothly across Overview, Services, Backups, How it runs, and wrapping Logs output', async () => {
    const dom = createTestDom(390, 844);
    const { createRoot } = await import('react-dom/client');
    const root: Root = createRoot(dom.container as unknown as Element);
    let currentPick: ProductPick = { page: 'overview' };
    const bridge = {
      host: async (name: HostRequestName) => {
        if (name === 'host.run.logText') {
          return { ok: true, value: { log: '21:14:02 web ready\n21:14:03 long-log-line-without-breaks-' + 'x'.repeat(80) } };
        }
        return { ok: true, value: {} };
      },
      request: async () => ({ ok: true, value: {} }),
      peekView: () => undefined,
      watchView: () => noop,
      onChanges: () => noop,
      on: () => noop,
    } as unknown as Bridge;

    const renderPreview = () => (
      <ClockProvider>
        <ProductPage
          bridge={bridge}
          project="relay"
          running={runningView}
          services={services}
          picked={currentPick}
          onPick={(next) => {
            currentPick = next;
          }}
          act={productAct}
          now={NOW}
        />
      </ClockProvider>
    );

    try {
      await act(async () => {
        root.render(renderPreview());
        await flush();
      });

      const tabByName = (label: string) => dom.container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent.startsWith(label))[0];

      // Services tab: quiet Finished exit-0 service row
      await act(async () => {
        clickNode(tabByName('Services'));
        await flush();
      });
      assert.equal(tabByName('Services').getAttribute('aria-selected'), 'true');
      assert.ok(dom.container.textContent.includes('Finished'));
      assert.ok(dom.container.textContent.includes('VITE ready in 412 ms'));

      // Logs tab: wrapping pre-wrap log output with zero sideways scroll
      await act(async () => {
        clickNode(tabByName('Logs'));
        await flush();
      });
      const pre = dom.container.findAll((n) => n.tagName === 'PRE' && n.getAttribute('aria-label') === 'Logs')[0];
      assert.ok(pre, 'renders Logs <pre>');
      assert.equal(pre.style.whiteSpace, 'pre-wrap');
      assert.equal(pre.style.overflowWrap, 'anywhere');
      assert.ok(pre.textContent.includes('21:14:02 web ready'));

      // Backups tab: shows backup entry and Restore button
      await act(async () => {
        clickNode(tabByName('Backups'));
        root.render(renderPreview());
        await flush();
      });
      assert.ok(dom.container.textContent.includes('Backed up before slice 05'));
      assert.ok(dom.container.textContent.includes('Restore'));

      // How it runs tab: shows inline recipe viewer with Edit button
      await act(async () => {
        clickNode(tabByName('How it runs'));
        root.render(renderPreview());
        await flush();
      });
      assert.ok(dom.container.textContent.includes('docker compose up -d'));
      assert.ok(dom.container.textContent.includes('Edit'));
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });
});
