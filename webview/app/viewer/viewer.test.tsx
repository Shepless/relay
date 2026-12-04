import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ViewerFile } from '../../../src/shared/contracts/viewer';
import { ViewerPage, parseTable, size } from './Viewer';

const file = (more: Partial<ViewerFile>): ViewerFile => ({ path: '/w/a.md', name: 'a.md', kind: 'markdown', size: 10, text: '', language: null, cut: false, where: null, changed: false, looked: [], ...more });
const page = (more: Partial<ViewerFile>, line?: number) => renderToStaticMarkup(<ViewerPage file={file(more)} src="https://file+.vscode-resource/w/a.md" line={line} onAct={() => undefined} onLink={() => undefined} />);

suite('The Relay Viewer page', () => {
  test('markdown is a page, its own pictures shown and remote ones never loaded; the bar edits, reveals, and shows changes when the chat changed it', () => {
    const html = page({ text: '# Title\n\n![chart](img/chart.png) ![remote](https://x.test/a.png)', changed: true, where: 'In the copy of the project for "Build it": not in your project yet.' });
    assert.match(html, /<h1>Title<\/h1>/);
    assert.match(html, /<img class="md-image" alt="chart" src="https:\/\/file\+\.vscode-resource\/w\/img\/chart\.png"\/>/);
    assert.match(html, /\[remote\]/);
    assert.match(html, /Show changes<\/button>.*Edit<\/button>.*aria-label="Show it in the file list"/);
    assert.match(html, /<div class="viewer-where">In the copy of the project for &quot;Build it&quot;: not in your project yet\.<\/div>/);
  });

  test('code with line numbers and wrapping; asked-for line marked; tables wrap words; JSON as a tree; anything else described', () => {
    const codeHtml = page({ name: 'a.ts', kind: 'text', text: 'one\ntwo\nthree\n' }, 2);
    assert.match(codeHtml, /<div class="viewer-body">/);
    assert.match(codeHtml, /<div class="viewer-code" role="document">/);
    assert.match(codeHtml, /<div class="code-line at"><span class="code-n">2<\/span><span class="code-t">two<\/span><\/div>/);
    const tableHtml = page({ name: 'd.csv', kind: 'csv', text: 'name,note\nAda,"likes, commas"\n' });
    assert.match(tableHtml, /<div class="viewer-table"><table><thead><tr><th>name<\/th><th>note<\/th><\/tr><\/thead><tbody><tr><td>Ada<\/td><td>likes, commas<\/td><\/tr><\/tbody><\/table><\/div>/);
    const jsonHtml = page({ name: 'p.json', kind: 'json', text: '{"a":[1,2],"b":null}' });
    assert.match(jsonHtml, /<div class="viewer-json"><details class="json-node" open=""><summary>\{<span class="json-count">2 keys<\/span>\}<\/summary>.*<span class="json-key">b: <\/span><span class="json-null">null<\/span>/);
    assert.match(page({ name: 'p.json', kind: 'json', text: '{ // a comment\n}' }), /not valid JSON/);
    assert.match(page({ name: 'x.zip', kind: 'other', size: 2048, text: null }), /2\.0 KB\. Relay does not show this kind of file itself\..*Open in VS Code/);
  });

  test('a file that is not there says so and where it was looked for, with no Edit', () => {
    const html = page({ name: 'gone.md', kind: 'missing', looked: ['/w', '/w-copy'] });
    assert.match(html, /<b>gone\.md is not there\.<\/b>.*<li><code>\/w<\/code><\/li><li><code>\/w-copy<\/code><\/li>/);
    assert.equal(html.includes('Edit'), false);
  });

  test('empty CSV tables use the kit empty state and long lines render cleanly in code view', () => {
    const emptyCsv = page({ name: 'empty.csv', kind: 'csv', text: '' });
    assert.match(emptyCsv, /<p class="k-empty">This file is empty\.<\/p>/);
    const longCode = page({ name: 'long.ts', kind: 'text', text: `${'x'.repeat(300)}\n` });
    assert.match(longCode, /<div class="viewer-code" role="document"><div class="code-chunk"><div class="code-line"><span class="code-n">1<\/span><span class="code-t">x{300}<\/span><\/div><\/div><\/div>/);
  });

  test('CSV fields with quotes, commas and line breaks; sizes in plain words', () => {
    assert.deepEqual(parseTable('a,b\r\n"x ""q""","line\none"\n', false), [['a', 'b'], ['x "q"', 'line\none']]);
    assert.deepEqual(parseTable('a\tb\n1\t2', true), [['a', 'b'], ['1', '2']]);
    assert.deepEqual([size(10), size(2048), size(5 * 1024 * 1024)], ['10 bytes', '2.0 KB', '5.0 MB']);
  });
});
