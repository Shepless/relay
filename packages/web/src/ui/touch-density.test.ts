import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';

const src = resolve(__dirname, '..');
const read = (path: string) => readFileSync(join(src, path), 'utf8');
const css = read('styles/tokens.css');

// Rows of menus, selects and sliders are whole-row targets by design.
const ROWS = ['ui/dropdown-menu.tsx', 'ui/select.tsx', 'ui/slider.tsx'];
// Still drawn 44px on touch until slices 2, 3 and 6 migrate them; delete each entry as it goes.
// An <input> is a replaced element and cannot host the ::after tap area; it is drawn 36px and spans its row.
const NO_PSEUDO = ['ui/input.tsx'];
const TO_MIGRATE = ['ui/modal.tsx', 'components/relay/Extras.tsx', 'components/relay/Form.tsx'];

const files = ['ui', 'components/relay'].flatMap((dir) =>
  readdirSync(join(src, dir)).filter((name) => /\.tsx?$/.test(name) && !/\.test\./.test(name)).map((name) => `${dir}/${name}`));
const touchSize = /pointer-coarse:(?:h|min-h|size|min-w|w)-(\d+)\b/g;

test('a control never draws itself 44px or taller on touch: it is drawn at native size and takes the tap area', () => {
  for (const file of files.filter((name) => ![...ROWS, ...TO_MIGRATE].includes(name))) {
    for (const [, step] of read(file).matchAll(touchSize)) expect(Number(step), `${file} pointer-coarse size-${step}`).toBeLessThan(11);
  }
});

test('a touch-only size is only allowed next to the tap-area utility', () => {
  for (const file of files.filter((name) => ![...ROWS, ...TO_MIGRATE, ...NO_PSEUDO].includes(name))) {
    const text = read(file);
    if (new RegExp(touchSize.source).test(text)) expect(text, file).toContain('touch-target');
  }
});

test('the tap area is an invisible, centred 44x44 on touch screens, and Button and Segmented use it', () => {
  const utility = css.match(/@utility touch-target \{([\s\S]*?)\n\}/)?.[1] ?? '';
  expect(utility).toContain('@media (pointer: coarse)');
  expect(utility).toContain('::after');
  expect(utility).toMatch(/width: max\(100%, 44px\)/);
  expect(utility).toMatch(/height: max\(100%, 44px\)/);
  expect(read('ui/button.tsx')).toContain('touch-target');
  expect(read('ui/segmented.tsx')).toContain('touch-target');
});

test('fields stay at least 16px on touch, and no touch-only height grows them', () => {
  const input = read('ui/input.tsx');
  expect(input).toContain('pointer-coarse:text-[16px]');
  expect(input).toContain('pointer-coarse:h-9');
  expect(input).not.toMatch(/pointer-coarse:min-h-/);
});

test('desktop sizes are unchanged', () => {
  const button = read('ui/button.tsx');
  for (const size of ["sm: 'h-7 px-2.5", "md: 'h-8 px-3", "'icon-sm': 'size-7 p-0'", "'icon-md': 'size-8 p-0'"]) expect(button).toContain(size);
  const segmented = read('ui/segmented.tsx');
  for (const size of ["sm: 'h-7'", "md: 'h-8'", "slim: 'h-7"]) expect(segmented).toContain(size);
  expect(read('ui/input.tsx')).toContain("'flex h-8 pointer-coarse:h-9 w-full");
});
