import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { createSpatialDom } from '../shell/shellTestKit';
import { ListDetail, ListDetailRow } from './index';

const css = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', '..', 'webview', 'app', 'kit', 'listDetail.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const block = (selector: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1].split(',').some((s) => s.trim() === selector)).map((m) => m[2]).join('\n');
const flush = async () => {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
};
const click = (n: any) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
const noop = () => undefined;

suite('ListDetail: the shared list-and-detail piece', () => {
  const page = (props: Partial<Parameters<typeof ListDetail>[0]> = {}) => (
    <ListDetail label="Milestones" list={<ListDetailRow label="One" current onPick={noop}>One</ListDetailRow>} chosen={false} backLabel="All milestones" onBack={noop} {...props}>
      <p>Content</p>
    </ListDetail>
  );

  test('ld-panes: a nav named by label holds the rows, the main pane holds children, data-chosen follows chosen', () => {
    const html = renderToStaticMarkup(page());
    assert.match(html, /<nav class="k-ld-list" aria-label="Milestones"><button[^>]*class="k-ld-row"/);
    assert.match(html, /<div class="k-ld-main"><button[^>]*class="k-ld-back"[^>]*>[^<]*<\/button><p>Content<\/p>/);
    assert.match(html, /data-chosen="false"/);
    assert.match(renderToStaticMarkup(page({ chosen: true })), /data-chosen="true"/);
  });

  test('ld-back: the back control reads "‹ " and backLabel', () => {
    assert.match(renderToStaticMarkup(page()), /class="k-ld-back"[^>]*>‹ All milestones</);
  });

  test('ld-drawer: with drawer one SlideOver with its label is mounted; without, none', () => {
    const drawer = { key: 'd', label: 'A slice', onClose: noop, children: () => <p>Detail</p> };
    const html = renderToStaticMarkup(page({ drawer }));
    assert.equal(html.match(/role="dialog"/g)?.length, 1);
    assert.match(html, /aria-label="A slice"/);
    assert.doesNotMatch(renderToStaticMarkup(page()), /role="dialog"/);
    assert.doesNotMatch(renderToStaticMarkup(page({ drawer: null })), /role="dialog"/);
  });

  test('ld-row and ld-drawer: a row calls onPick, marks current and scrolls into view; Escape calls the drawer\'s onClose', async () => {
    const dom = createSpatialDom(1440, 900);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    const calls: string[] = [];
    const original = (dom.container as any).constructor.prototype.scrollIntoView;
    (dom.container as any).constructor.prototype.scrollIntoView = function () {
      calls.push('scroll');
    };
    const view = (current: boolean) => (
      <ListDetail
        label="Milestones"
        list={<ListDetailRow label="One" current={current} onPick={() => calls.push('pick')}>One</ListDetailRow>}
        chosen
        backLabel="All"
        onBack={() => calls.push('back')}
        drawer={{ key: 'd', label: 'A slice', onClose: () => calls.push('close'), children: () => <p>Detail</p> }}
      >
        <p>Content</p>
      </ListDetail>
    );
    try {
      await act(async () => {
        root.render(view(false));
        await flush();
      });
      const row = dom.container.querySelector('.k-ld-row');
      assert.ok(row);
      assert.equal(calls.length, 0, 'a row that is not current does not scroll');
      await act(async () => {
        click(row);
        click(dom.container.querySelector('.k-ld-back'));
        await flush();
      });
      assert.deepEqual(calls, ['pick', 'back']);
      await act(async () => {
        root.render(view(true));
        await flush();
      });
      assert.ok(calls.includes('scroll'), 'a row scrolls itself into view when it becomes current');
      assert.equal(dom.container.querySelector('.k-ld-row')?.getAttribute('aria-current'), 'true');
      await act(async () => {
        dom.win.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
        await flush();
      });
      assert.ok(calls.includes('close'), 'Escape closes the drawer');
    } finally {
      (dom.container as any).constructor.prototype.scrollIntoView = original;
      await act(async () => root.unmount());
      dom.restore();
    }
  });

  test('ld-css: two panes, 300px at 1180px, one column under 900px, back control only there at 44px', () => {
    assert.match(block('.k-ld'), /grid-template-columns: 340px minmax\(0, 1fr\);/);
    assert.match(css, /@media \(max-width: 1180px\) \{\s*\.k-ld \{\s*grid-template-columns: 300px minmax\(0, 1fr\);/);
    const narrow = css.slice(css.indexOf('@media (max-width: 899px)'));
    assert.match(narrow, /grid-template-columns: minmax\(0, 1fr\);/);
    assert.match(narrow, /\.k-ld\[data-chosen='false'\] \.k-ld-main \{\s*display: none;/);
    assert.match(narrow, /\.k-ld\[data-chosen='true'\] \.k-ld-list \{\s*display: none;/);
    assert.match(narrow, /\.k-ld-back \{\s*display: flex;/);
    assert.match(block('.k-ld-back'), /display: none;/);
    assert.match(block('.k-ld-back'), /min-height: 44px;/);
    assert.match(block('.k-ld-list'), /overflow-y: auto;/);
    assert.match(block('.k-ld-main'), /overflow-y: auto;/);
  });
});
