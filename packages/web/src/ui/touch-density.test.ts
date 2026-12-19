import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';

const src = resolve(__dirname, '..');
const read = (path: string) => readFileSync(join(src, path), 'utf8');
const css = read('styles/tokens.css');

// Rows of menus, selects and sliders are whole-row targets by design.
const ROWS = ['ui/dropdown-menu.tsx', 'ui/select.tsx', 'ui/slider.tsx'];
// Still drawn 44px on touch until slices 2, 3 and 6 migrate them; delete each entry as it goes.
const TO_MIGRATE = ['ui/modal.tsx', 'components/relay/Extras.tsx', 'components/relay/Form.tsx'];

const files = ['ui', 'components/relay'].flatMap((dir) =>
  readdirSync(join(src, dir)).filter((name) => /\.tsx?$/.test(name) && !/\.test\./.test(name)).map((name) => `${dir}/${name}`));
/** Every quoted class string in a file that has a `pointer-coarse:` size or padding (Tailwind steps are 4px). */
const touchSized = (file: string) =>
  [...read(file).matchAll(/'[^'\n]*'|"[^"\n]*"|`[^`]*`/g)].map(([literal]) => literal).flatMap((literal) => {
    const sizes = [...literal.matchAll(/pointer-coarse:(?:min-)?(?:h|w|size|p[xytb]?)-(?:(\d+(?:\.\d+)?)|\[(\d+)px\])(?![\w.[])/g)]
      .map(([, step, px]) => (step ? Number(step) * 4 : Number(px)));
    return sizes.length ? [{ literal, px: sizes }] : [];
  });
// An <input> cannot host the ::after: its 44px box is a transparent 4px border band around the 36px drawn field.
const inputReach = ['pointer-coarse:h-11', 'pointer-coarse:-my-1', 'pointer-coarse:border-y-4', 'pointer-coarse:border-transparent', 'pointer-coarse:bg-clip-padding'];
const isInputReach = (literal: string) => inputReach.every((name) => literal.includes(name));
const checked = files.filter((name) => ![...ROWS, ...TO_MIGRATE].includes(name));

test('a control never draws itself 44px or taller on touch: it is drawn at native size and takes the tap area', () => {
  for (const file of checked) {
    for (const { literal, px } of touchSized(file)) {
      if (!isInputReach(literal)) expect(Math.max(...px), `${file}: ${literal}`).toBeLessThan(44);
    }
  }
});

test('a touch-only size is only allowed in the same class string as the tap-area utility', () => {
  for (const file of checked) {
    for (const { literal } of touchSized(file)) {
      if (!isInputReach(literal)) expect(literal, file).toContain('touch-target');
    }
  }
});

test('the tap area is an invisible, centred 44x44 on touch screens, and Button and Segmented use it', () => {
  const utility = css.match(/@utility touch-target \{([\s\S]*?)\n\}/)?.[1] ?? '';
  expect(utility).toContain('@media (pointer: coarse)');
  expect(utility).toContain('::after');
  expect(utility).toMatch(/width: max\(100%, 44px\)/);
  expect(utility).toMatch(/height: max\(100%, 44px\)/);
  expect(read('ui/button.tsx')).toContain('touch-target');
  const segmented = read('ui/segmented.tsx');
  expect(segmented).toMatch(/segmentItem = '[^']*touch-target/);
  // A scroll container would clip the items' ::after to the track's own height.
  expect(segmented).toContain("segmentFits = 'pointer-coarse:overflow-visible'");
  expect(read('components/relay/SegmentedControl.tsx')).toContain('cn(classes.track, segmentFits)');
  // Track content box = item height: touch 32 - 2 * 2px = 28, slim sized by its items.
  expect(segmented).toContain("touch: 'flex h-8 w-full border-0 p-[2px]");
  expect(segmented).toContain("touch: 'h-7 flex-1");
});

test('the Input is drawn 36px on touch and hit 44px through its transparent border band', () => {
  expect(touchSized('ui/input.tsx').some(({ literal }) => isInputReach(literal))).toBe(true);
});

// Tailwind emits `pointer-coarse:` after `md:` and the state variants, so the coarse classes win; reordering the variants
// in tokens.css would break that without failing these substring checks.
test('field text stays at least 16px on touch', () => {
  expect(read('ui/input.tsx')).toMatch(/fieldClasses = '[^']*max-md:text-\[16px\][^']*pointer-coarse:text-\[16px\]/);
});

test('desktop sizes are unchanged', () => {
  const button = read('ui/button.tsx');
  for (const size of ["sm: 'h-7 px-2.5", "md: 'h-8 px-3", "'icon-sm': 'size-7 p-0'", "'icon-md': 'size-8 p-0'"]) expect(button).toContain(size);
  const segmented = read('ui/segmented.tsx');
  for (const size of ["sm: 'h-7'", "md: 'h-8'", "slim: 'h-7", "slim: 'h-6"]) expect(segmented).toContain(size);
  expect(read('ui/input.tsx')).toContain("'flex h-8 w-full min-w-0");
});
