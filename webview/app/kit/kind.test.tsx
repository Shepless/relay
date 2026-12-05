import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { KIND_MARKS, KindMark, type MarkKind } from './index';

const css = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', '..', 'webview', 'app', 'kit', 'kind.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const SIX: [MarkKind, string][] = [
  ['feature', 'feature'],
  ['bug', 'bug'],
  ['tidy', 'tidy-up'],
  ['chore', 'chore'],
  ['question', 'question'],
  ['spike', 'spike'],
];

suite('KindMark: a small mark for each kind of work', () => {
  test('mark-six: a different glyph and the right word for each of the six, and nothing for no kind', () => {
    const glyphs = new Set<string>();
    for (const [kind, word] of SIX) {
      const html = renderToStaticMarkup(<KindMark kind={kind} />);
      assert.match(html, new RegExp(`<span class="k-kd-w" aria-hidden="true">${word}</span>`), kind);
      const glyph = html.match(/<path d="([^"]+)"/)?.[1];
      assert.ok(glyph, `${kind} draws a glyph`);
      glyphs.add(glyph);
    }
    assert.equal(glyphs.size, 6, 'six different glyphs');
    assert.deepEqual(Object.keys(KIND_MARKS).sort(), SIX.map(([kind]) => kind).sort());
    assert.equal(renderToStaticMarkup(<KindMark kind={null} />), '');
    assert.equal(renderToStaticMarkup(<KindMark />), '');
  });

  test('mark-a11y: the word is in aria-label, so the kind never rests on colour or the glyph alone', () => {
    for (const [kind, word] of SIX) {
      const html = renderToStaticMarkup(<KindMark kind={kind} />);
      assert.match(html, new RegExp(`^<span class="k-kd k-kd-${kind}" role="img" aria-label="${word}"`), kind);
      assert.match(html, /<svg viewBox="0 0 24 24" aria-hidden="true">/);
    }
  });

  test('mark-a11y: under 560px the word hides and the glyph stays; no size or effort is ever shown', () => {
    assert.match(css, /@media \(max-width: 559\.98px\) \{\s*\.k-kd-w \{\s*display: none;/);
    assert.match(css, /\.k-kd > svg \{[^}]*width: 12px;[^}]*height: 12px;/);
    for (const [kind] of SIX) {
      assert.doesNotMatch(renderToStaticMarkup(<KindMark kind={kind} />), /effort|size|points/i);
    }
  });
});
