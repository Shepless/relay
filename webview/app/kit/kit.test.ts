import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * The kit stays the one look of every piece.
 *
 * 1. Inside the kit's own stylesheet, a corner, a text size or a colour is never written by hand: it comes from
 *    the kit's tokens.
 * 2. The screens' stylesheet may not grow a box, a badge, a button, a tab or a heading of its own, or a new
 *    corner or text size. What it had when the kit was made is listed in baseline.json and is taken out screen
 *    by screen; nothing may be added to it. When a screen has moved onto the kit, run this with
 *    KIT_BASELINE=write to shrink the list.
 */
const root = path.resolve(__dirname, '..', '..', '..', '..', '..');
const read = (file: string) => fs.readFileSync(path.join(root, 'webview', 'app', file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const baselinePath = path.join(root, 'webview', 'app', 'kit', 'baseline.json');

/** Kinds of piece the kit owns: a class with one of these names is a piece of its own. */
const KINDS = /(^|-)(box|card|panel|badge|chip|pill|tag|btn|button|tabs?|label|fold|spin|ring)$/;

function measure(css: string): { kinds: string[]; radius: Record<string, number>; text: Record<string, number> } {
  const count = (property: string) => {
    const found: Record<string, number> = {};
    for (const match of css.matchAll(new RegExp(`${property}:\\s*([^;]+);`, 'g'))) {
      const value = match[1].trim();
      // (a token, a circle, none, or inherited: not a size written by hand)
      if (!/^var\(--k-|^(50%|0|inherit)$|^var\(--(radius|t-small|t-body|t-title|code-size)\)/.test(value)) {
        found[value] = (found[value] ?? 0) + 1;
      }
    }
    return found;
  };
  const kinds = [...new Set([...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((match) => match[1]).filter((name) => KINDS.test(name) && !name.startsWith('k-')))].sort();
  return { kinds, radius: count('border-radius'), text: count('font-size') };
}

/** Where a stylesheet leaves a block open or closes one it never opened (comments already taken out), or null. */
function unbalanced(css: string): string | null {
  const open: number[] = [];
  let line = 1;
  for (const char of css) {
    if (char === '\n') {
      line += 1;
    } else if (char === '{') {
      open.push(line);
    } else if (char === '}' && !open.pop()) {
      return `a "}" with no block to close, at about line ${line}`;
    }
  }
  return open.length ? `a block left open at about line ${open[0]} (and ${open.length - 1} more)` : null;
}

suite('The kit: one look for every piece', () => {
  // (a block left open makes the browser read every rule after it as nested inside it: 2.1.2's chat card lost its
  // border, and the add-a-project styles applied only inside a chat card)
  test('every block in the app\'s stylesheets is closed', () => {
    for (const file of [path.join('kit', 'kit.css'), 'app.css', 'theme.css']) {
      assert.equal(unbalanced(read(file)), null, `${file}: ${unbalanced(read(file))}`);
    }
  });

  // (three pieces once shared .k-files, the changed-files card, the chat's folded "Changed N files" box and a knowledge
  // topic's files, so each took the others' rules: a topic's lists lost their bullets and its text turned green mono,
  // and the changed-files rows were laid out in two columns)
  test('the changed-files card, the chat\'s folded changes and a topic\'s files each have a class of their own', () => {
    const css = read(path.join('kit', 'kit.css'));
    const selectors = (name: string) => [...css.matchAll(/([^{}]+)\{/g)].flatMap((match) => match[1].split(',').map((one) => one.trim())).filter((one) => new RegExp(`\\.${name}(?![\\w-])`).test(one));
    assert.deepEqual(selectors('k-files'), ['.k-files'], 'only the changed-files card is .k-files');
    assert.ok(selectors('k-edited').includes('.k-edited li span'), 'the chat\'s folded changes are .k-edited');
    assert.ok(selectors('k-tfiles').includes('.k-tfiles'), 'a topic\'s files are .k-tfiles');
  });

  test('the kit\'s own styles take every corner, text size and colour from its tokens', () => {
    const css = read(path.join('kit', 'kit.css'));
    const rules = css.slice(css.indexOf('}', css.indexOf(':root')) + 1);
    const { radius, text } = measure(rules);
    assert.deepEqual([radius, text], [{}, {}], 'a corner or a text size written by hand in kit.css: use a --k-r-* or --k-t-* token');
    assert.deepEqual(rules.match(/#[0-9a-fA-F]{3,8}\b|\brgba?\(/g) ?? [], [], 'a colour written by hand in kit.css: use a --k-* token');
  });

  test('the screens add no piece of their own, and no new corner or text size', () => {
    const now = measure(read('app.css'));
    if (process.env.KIT_BASELINE === 'write') {
      fs.writeFileSync(baselinePath, `${JSON.stringify(now, null, 2)}\n`);
    }
    const was = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as ReturnType<typeof measure>;
    assert.deepEqual(now.kinds.filter((name) => !was.kinds.includes(name)), [], 'app.css has a box, badge, button, tab or heading of its own: use the piece from webview/app/kit instead');
    const more = (kind: 'radius' | 'text') => Object.entries(now[kind]).filter(([value, n]) => n > (was[kind][value] ?? 0)).map(([value]) => value);
    assert.deepEqual([more('radius'), more('text')], [[], []], 'app.css has a new corner or text size written by hand: use the kit\'s pieces, or its --k-r-* and --k-t-* tokens');
  });
});
