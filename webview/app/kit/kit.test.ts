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
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { styleFiles } = require(path.join(root, 'scripts', 'app-styles.cjs')) as { styleFiles(root: string): { theme: string; screens: string[]; kit: string[] } };
const files = styleFiles(root);
const readFile = (file: string) => fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const readAll = (list: string[]) => list.map(readFile).join('\n');
const theme = readFile(files.theme);
const kitCss = readAll(files.kit);
const appCss = readAll(files.screens);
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

/** The declarations of the first block whose selectors include `selector` as written, or '' when there is none. */
function rule(css: string, selector: string): string {
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (match[1].split(',').map((one) => one.trim()).includes(selector)) {
      return match[2];
    }
  }
  return '';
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
    for (const file of [files.theme, ...files.screens, ...files.kit]) {
      assert.equal(unbalanced(readFile(file)), null, `${file}: ${unbalanced(readFile(file))}`);
    }
  });

  // (three pieces once shared .k-files, the changed-files card, the chat's folded "Changed N files" box and a knowledge
  // topic's files, so each took the others' rules: a topic's lists lost their bullets and its text turned green mono,
  // and the changed-files rows were laid out in two columns)
  test('the changed-files card, the chat\'s folded changes and a topic\'s files each have a class of their own', () => {
    const css = kitCss;
    const selectors = (name: string) => [...css.matchAll(/([^{}]+)\{/g)].flatMap((match) => match[1].split(',').map((one) => one.trim())).filter((one) => new RegExp(`\\.${name}(?![\\w-])`).test(one));
    assert.deepEqual(selectors('k-files'), ['.k-files'], 'only the changed-files card is .k-files');
    assert.ok(selectors('k-edited').includes('.k-edited li span'), 'the chat\'s folded changes are .k-edited');
    assert.ok(selectors('k-tfiles').includes('.k-tfiles'), 'a topic\'s files are .k-tfiles');
  });

  // (each of these was seen wrong on screen, 2026-11-30)
  test('pieces line up: a question\'s Dismiss has a strip of its own, a row\'s title ellipsises and its time sits by it, the Board\'s headers are one height, the list\'s bar is level with the page\'s', () => {
    const kit = kitCss;
    const app = appCss;
    // (Dismiss, a small button, was drawn over the question's second line)
    assert.match(rule(kit, '.k-btn-sm'), /min-height: 24px;/);
    assert.match(rule(kit, '.q-card'), /padding-bottom: calc\(var\(--k-s-3\) \+ 24px \+ var\(--k-s-1\)\);/);
    assert.match(rule(kit, '.q-card'), /height: calc\(114px \+ 24px \+ var\(--k-s-1\)\);/);
    // (an ellipsis never reaches the bare text of a flex row: the title has a span of its own that cuts with one)
    assert.match(rule(kit, '.k-hrow-t'), /display: flex;/);
    assert.doesNotMatch(rule(kit, '.k-hrow-t'), /text-overflow/);
    assert.match(rule(kit, '.k-hrow-tx'), /min-width: 0;[\s\S]*overflow: hidden;[\s\S]*text-overflow: ellipsis;[\s\S]*white-space: nowrap;/);
    // (spanning the line under the title too, the time sank beside a two-line sentence)
    assert.match(rule(kit, '.k-hrow-end'), /grid-row: 1;/);
    // (min-height counts the content only, so a header with Start all and one without are the same height)
    assert.match(rule(kit, '.k-bcol-head'), /box-sizing: content-box;\s*min-height: 24px;/);
    // (Spatial Focus frame: full-bleed rounded --r-bg canvas on desktop with hairline border and no floating margin,
    // SlideOver min(560px, 94%) right drawer on desktop and bottom sheet on mobile, 2px --r-focus rings, reduced-motion support)
    assert.match(rule(theme, ':root[data-relay-theme] .sf-app:not(.sf-mobile) .sf-canvas'), /background:\s*var\(--r-bg\);[\s\S]*border-top-left-radius:\s*var\(--k-r-lg\);[\s\S]*border-left:\s*1px solid var\(--r-line\);[\s\S]*border-top:\s*1px solid var\(--r-line\);/);
    assert.match(rule(kit, '.k-slide'), /width:\s*min\(560px,\s*94%\);/);
    assert.match(rule(kit, '.k-btn:focus-visible'), /outline:\s*2px solid var\(--r-focus\);/);
    assert.match(rule(kit, '.k-input:focus-visible'), /outline:\s*2px solid var\(--r-focus\);/);
    assert.match(rule(kit, '.k-select-btn:focus-visible'), /outline:\s*2px solid var\(--r-focus\);/);
    assert.match(rule(kit, '.k-bcard:focus-visible'), /outline:\s*2px solid var\(--r-focus\);/);
    assert.match(rule(kit, '.k-bcard-meta'), /flex-wrap:\s*nowrap;[\s\S]*min-width:\s*0;[\s\S]*overflow:\s*hidden;/);
    assert.match(rule(kit, '.k-bcard-title'), /min-width:\s*0;[\s\S]*overflow:\s*hidden;[\s\S]*text-overflow:\s*ellipsis;[\s\S]*white-space:\s*nowrap;/);
    assert.match(rule(kit, '.k-fchip'), /max-width:\s*100%;[\s\S]*min-width:\s*0;/);
    assert.match(rule(kit, '.k-fchip > span:first-child'), /min-width:\s*0;[\s\S]*overflow:\s*hidden;[\s\S]*text-overflow:\s*ellipsis;/);
    assert.match(rule(app, '.rb:focus-visible'), /outline:\s*2px solid var\(--r-focus\);/);
    assert.match(rule(app, '.rl.sf-app.sf-mobile'), /grid-template-rows:\s*52px minmax\(0, 1fr\) calc\(64px \+ env\(safe-area-inset-bottom\)\);/);
    assert.match(rule(kit, '.k-seg.k-seg-full > button'), /flex:\s*1 1 0;/);
    assert.match(rule(kit, '.k-fmodal'), /z-index:\s*42;/);
    assert.match(rule(app, '.rl-addm-back'), /z-index:\s*43;/);
    assert.match(rule(kit, '.k-scrim-sheet'), /z-index:\s*44;/);
    assert.match(rule(kit, '.k-slide.k-sheet'), /z-index:\s*45;/);
    assert.match(rule(app, '.cmd-wrap'), /z-index:\s*65;/);
    assert.ok(theme.includes(':not(.rl-toast)'), 'desktop canvas max-width rule excludes .rl-toast');
    assert.ok(theme.includes('@media (min-width: 900px)'), 'desktop .k-slide top offsets are scoped to >=900px');
    assert.ok(/--k-r-xs:\s*2px;[\s\S]*--k-r-pill:\s*999px;/.test(theme), 'theme.css defines radius tokens');
    assert.ok(/--k-t-xs:\s*11px;[\s\S]*--k-t-xl:\s*22px;/.test(theme), 'theme.css defines type scale tokens');
    assert.ok(/--accent-soft:[\s\S]*--k-quiet-soft:[\s\S]*--k-line-strong:/.test(theme), 'theme.css defines Spatial Focus soft/line tokens');
    assert.ok(['original', 'graphite', 'midnight', 'carbon'].every((t) => theme.includes(`[data-relay-theme='${t}']`)), 'all four dark themes defined');
    assert.ok(kit.includes('.k-fchip') && kit.includes('.k-disc') && kit.includes('.k-seg') && kit.includes('.k-kv') && kit.includes('.k-ring'), 'Spatial Focus kit primitives defined');
    // (a subscription's name keeps its width; its meta gives way)
    assert.match(rule(app, '.rl-item-subs'), /grid-template-columns: auto minmax\(0, max-content\) minmax\(0, 1fr\);/);
    assert.match(rule(app, '.rl-item-subs .rl-ago'), /min-width: 0;[\s\S]*text-overflow: ellipsis;/);
  });

  test('the kit\'s own styles take every corner, text size and colour from its tokens', () => {
    const css = kitCss;
    const rules = css.slice(css.indexOf('}', css.indexOf(':root')) + 1);
    const { radius, text } = measure(rules);
    assert.deepEqual([radius, text], [{}, {}], 'a corner or a text size written by hand in kit.css: use a --k-r-* or --k-t-* token');
    assert.deepEqual(rules.match(/#[0-9a-fA-F]{3,8}\b|\brgba?\(/g) ?? [], [], 'a colour written by hand in kit.css: use a --k-* token');
  });

  test('the screens add no piece of their own, and no new corner or text size', () => {
    const now = measure(appCss);
    if (process.env.KIT_BASELINE === 'write') {
      fs.writeFileSync(baselinePath, `${JSON.stringify(now, null, 2)}\n`);
    }
    const was = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as ReturnType<typeof measure>;
    assert.deepEqual(now.kinds.filter((name) => !was.kinds.includes(name)), [], 'app.css has a box, badge, button, tab or heading of its own: use the piece from webview/app/kit instead');
    const more = (kind: 'radius' | 'text') => Object.entries(now[kind]).filter(([value, n]) => n > (was[kind][value] ?? 0)).map(([value]) => value);
    assert.deepEqual([more('radius'), more('text')], [[], []], 'app.css has a new corner or text size written by hand: use the kit\'s pieces, or its --k-r-* and --k-t-* tokens');
  });
});
