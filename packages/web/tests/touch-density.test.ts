import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';

const src = resolve(__dirname, '../src');
const read = (path: string) => readFileSync(join(src, path), 'utf8');
const css = read('styles/tokens.css');

// A whole-row target (menu, select, tree or list row, slider) takes the `touch-row` utility; a control takes `touch-target`.
// A scrolling tab or segment bar is the one other place a 44px+ size is allowed: its scrollport must hold the segments' 44px reach.
const BARS = ['max-md:min-h-13', 'max-md:[&>div]:h-13'];

const files = ['ui', 'layouts', 'components', 'screens'].flatMap((dir) =>
  readdirSync(join(src, dir), { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.tsx?$/.test(name) && !/\.test\./.test(name))
    .map((name) => `${dir}/${name.replaceAll('\\', '/')}`));
const literalsOf = (file: string) => [...read(file).matchAll(/'[^'\n]*'|"[^"\n]*"|`[^`]*`/g)].map(([literal]) => literal.slice(1, -1));
/** Every quoted class string in a file that has a `pointer-coarse:` size or padding (Tailwind steps are 4px). */
const touchSized = (file: string) =>
  literalsOf(file).flatMap((literal) => {
    const sizes = [...literal.matchAll(/pointer-coarse:(?:min-)?(?:h|w|size|p[xytb]?)-(?:(\d+(?:\.\d+)?)|\[(\d+)px\])(?![\w.[])/g)]
      .map(([, step, px]) => (step ? Number(step) * 4 : Number(px)));
    return sizes.length ? [{ literal, px: sizes }] : [];
  });
/** Every height, width or size class that applies on touch or at phone width (`pointer-coarse:`, `max-md:`, `max-md:[&>button]:`), or a bare 44px `size-11` square. */
const phoneSized = (file: string) =>
  literalsOf(file).flatMap((literal) =>
    literal.split(/\s+/).flatMap((name) => {
      const [, variants = '', kind = '', step, px] = name.match(/^((?:[^\s:]+:)*)(?:min-|max-)?(h|w|size)-(?:(\d+(?:\.\d+)?)|\[(\d+)px\])$/) ?? [];
      const onPhone = /(?:^|:)(?:pointer-coarse|max-(?:sm|md))(?::|$)/.test(variants);
      return kind && (onPhone || name === 'size-11') ? [{ name, literal, px: step ? Number(step) * 4 : Number(px) }] : [];
    }));
// An <input> cannot host the ::after: its 44px box is a transparent 4px border band around the 36px drawn field.
const inputReach = [
  'pointer-coarse:h-11', 'pointer-coarse:-my-1', 'pointer-coarse:border-y-4', 'pointer-coarse:bg-clip-padding',
  // The important modifier keeps the band transparent even under hover, focus and invalid border selectors.
  'pointer-coarse:border-transparent!', 'pointer-coarse:focus-visible:ring-0',
  'pointer-coarse:focus-visible:inset-ring-primary', 'pointer-coarse:aria-invalid:inset-ring-destructive',
];
const isInputReach = (literal: string) => inputReach.every((name) => literal.includes(name));

test('a control never draws itself 44px or taller on touch or at phone width: it is drawn at native size and takes the tap area', () => {
  for (const file of files) {
    for (const { name, literal, px } of phoneSized(file)) {
      if (!isInputReach(literal) && !BARS.includes(name)) expect(px, `${file}: ${name}`).toBeLessThan(44);
    }
  }
});

test('a touch-only size is only allowed in the same class string as the tap-area utility', () => {
  for (const file of files) {
    for (const { literal } of touchSized(file)) {
      if (!isInputReach(literal)) expect(literal, file).toContain('touch-target');
    }
  }
});

test('the row utility is 44px on touch only', () => {
  const utility = css.match(/@utility touch-row \{([\s\S]*?)\n\}/)?.[1] ?? '';
  expect(utility).toContain('@media (pointer: coarse)');
  expect(utility).toMatch(/min-height: 44px/);
});

test('the tap area is an invisible, centred 44x44 on touch screens', () => {
  const utility = css.match(/@utility touch-target \{([\s\S]*?)\n\}/)?.[1] ?? '';
  expect(utility).toContain('@media (pointer: coarse)');
  expect(utility).toContain('::after');
  expect(utility).toMatch(/width: max\(100%, 44px\)/);
  expect(utility).toMatch(/height: max\(100%, 44px\)/);
});

test('the Input is drawn 36px on touch and hit 44px through its transparent border band', () => {
  expect(touchSized('ui/input.tsx').some(({ literal }) => isInputReach(literal))).toBe(true);
});

test('field text stays at least 16px on touch', () => {
  expect(read('ui/input.tsx')).toMatch(/fieldClasses = '[^']*max-md:text-\[16px\][^']*pointer-coarse:text-\[16px\]/);
});

test('a stacked chat card button grows with a wrapped label but never below its 36px drawn height', () => {
  const stacked = literalsOf('components/InlineCard.tsx').find((literal) => literal.includes('max-md:[&>button]:h-auto'))?.split(' ');
  expect(stacked).toEqual(expect.arrayContaining(['max-md:[&>button]:min-h-9', 'max-md:[&>button]:py-2']));
});
