import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';

const src = resolve(__dirname, '..');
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

test('the row utility is 44px on touch only, and menus, selects and sliders use it', () => {
  const utility = css.match(/@utility touch-row \{([\s\S]*?)\n\}/)?.[1] ?? '';
  expect(utility).toContain('@media (pointer: coarse)');
  expect(utility).toMatch(/min-height: 44px/);
  for (const file of ['ui/dropdown-menu.tsx', 'ui/select.tsx', 'ui/slider.tsx']) expect(read(file), file).toContain('touch-row');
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
  expect(segmented).toMatch(/segmentTrack = '[^']*pointer-coarse:overflow-visible/);
  for (const file of ['ui/tabs.tsx', 'ui/toggle-group.tsx']) {
    expect(read(file), file).toContain('cn(segmentTrack, className)');
  }
  // The scrollport must accommodate the smallest tab's 44px target (20 + 2 × 12).
  const scroller = read('ui/tabs.tsx').match(/<div className="([^"]+)">\s*<SelectionIndicator \/>\s*\{children\}/)?.[1];
  expect(scroller?.split(' ')).toEqual(expect.arrayContaining(['contents', 'pointer-coarse:flex', 'overflow-x-auto', '-my-3', 'py-3']));
  // Track content box = item height: touch 32 - 2 * 2px = 28, slim sized by its items.
  expect(segmented).toContain("touch: 'h-8 border-0 p-[2px]");
  expect(segmented).toContain("touch: 'h-7 text-[13px]'");
});

test('the Input is drawn 36px on touch and hit 44px through its transparent border band', () => {
  expect(touchSized('ui/input.tsx').some(({ literal }) => isInputReach(literal))).toBe(true);
});

test('field text stays at least 16px on touch', () => {
  expect(read('ui/input.tsx')).toMatch(/fieldClasses = '[^']*max-md:text-\[16px\][^']*pointer-coarse:text-\[16px\]/);
});

test("Relay's controls are drawn at board A's touch sizes", () => {
  const button = read('ui/button.tsx');
  for (const size of ["sm: 'h-7 px-2.5 text-[13px] leading-[18px] touch-target pointer-coarse:h-8'", "md: 'h-8 px-3 text-[13px] leading-[18px] touch-target pointer-coarse:h-9'", "'icon-sm': 'size-7 p-0 touch-target pointer-coarse:size-8'"]) expect(button).toContain(size);
  expect(button).not.toContain('touch:');
  const extras = read('components/relay/Extras.tsx');
  expect(extras).toContain("plain: 'touch-target pointer-coarse:h-8'");
  expect(extras).toContain("removable: 'touch-target pointer-coarse:h-7'");
  expect(extras).toMatch(/touch-target inline-flex h-8 shrink-0/);
  // The chip's ::after is painted over its children, so the remove button must stack its own reach above it.
  expect(extras).toContain("REMOVE_TOUCH = 'touch-target z-10'");
  expect(extras).toMatch(/onClick=\{onRemove\} className=\{cn\(REMOVE_TOUCH,/);
  // Board A: segmented controls are the 32px touch bar on phones, full width only inside sheets.
  expect(read('components/WorkFilters.tsx')).toContain("block size={phone ? 'touch' : 'sm'}");
  const tabs = read('components/relay/Tabs.tsx');
  expect(tabs).toContain("touch: segmentSize('touch'),");
  expect(tabs).toContain("sheet: segmentSize('touch', true),");
  expect(read('components/relay/Form.tsx')).toContain("GHOST_TOUCH = 'touch-target pointer-coarse:data-[size=default]:h-9");
});

test("the phone milestone's header menu is the small ghost icon: 32px drawn, 44px tap area", () => {
  expect(read('components/MilestoneParts.tsx')).toContain("variant={touch ? 'ghost' : 'outline'}\n        size={touch ? 'sm' : 'md'}");
  expect(read('components/PhoneRoadmap.tsx')).toContain('<MilestoneMenu milestone={milestone} onArchive={onArchive} touch />');
});

test('the phone milestone draws the branch action at 36px and gives both branch links 44px tap areas', () => {
  const branch = read('components/MilestoneBranch.tsx');
  expect(read('components/PhoneRoadmap.tsx')).toMatch(/<MilestoneBranch\b[^>]*\btouch\b/);
  expect(branch).toContain("<Button size={touch ? 'md' : 'sm'}");
  expect(branch).toMatch(/<a\b[^>]*className="[^"]*\btouch-target\b[^"]*">Preview<\/a>/);
  expect(read('components/PrBadge.tsx')).toMatch(/<a\b[^>]*className="[^"]*\btouch-target\b/);
});

test('desktop sizes are unchanged', () => {
  const button = read('ui/button.tsx');
  for (const size of ["sm: 'h-7 px-2.5", "md: 'h-8 px-3", "'icon-sm': 'size-7 p-0", "'icon-md': 'size-8 p-0'"]) expect(button).toContain(size);
  const segmented = read('ui/segmented.tsx');
  for (const size of ["sm: 'h-7'", "md: 'h-8'", "slim: 'h-7", "slim: 'h-6"]) expect(segmented).toContain(size);
  expect(read('ui/input.tsx')).toContain("'flex h-8 w-full min-w-0");
});

test('phone shell: 44px header with a 16px title, 53px footer, 44px rows, 11px section labels, safe-area insets kept', () => {
  const shell = read('components/relay/Shell.tsx');
  expect(shell).toContain('h-[calc(--spacing(11)+env(safe-area-inset-top))]');
  expect(shell).toContain('md:h-13');
  expect(shell).toContain('max-md:text-base');
  expect(read('components/relay/Mobile.tsx')).toContain('pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]');
  const panel = read('components/relay/Panel.tsx');
  expect(panel).toContain('max-md:min-h-7 max-md:relay-overline');
  expect(read('components/relay/Shell.tsx')).toContain('max-md:relay-overline');
  // Phone rows: 44px minimum, 8/16 padding on the 16px gutter; desktop keeps its own sizes.
  expect(panel).toContain("'grid min-h-11 min-w-0 grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1 px-4 py-2 tabular-nums md:flex md:min-h-9 md:px-3 md:py-1'");
  expect(panel).toContain("'flex min-h-11 min-w-0 items-start gap-3 px-4 py-2 md:min-h-13 md:py-3'");
  expect(read('components/relay/Mobile.tsx')).toContain('min-h-11 w-full');
});
