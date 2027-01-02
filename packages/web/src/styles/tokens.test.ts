// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';
import { ACCENTS, TINTS } from './theme';

const css = readFileSync(resolve(__dirname, 'tokens.css'), 'utf8');

test('the root keeps the standard 16 px type scale, and every tint and accent the theme offers has its tokens, on the root and scoped', () => {
  expect(css).not.toMatch(/html\s*\{[^}]*font-size/);
  for (const tint of TINTS) expect(css).toMatch(new RegExp(String.raw`:root\[data-tint='${tint}'\],\s*\[data-tint='${tint}'\]\s*\{`));
  for (const accent of ACCENTS) expect(css).toMatch(new RegExp(String.raw`:root\[data-accent='${accent}'\],\s*\[data-accent='${accent}'\]\s*\{`));
});

const tintBlock = (tint: string) => css.match(new RegExp(String.raw`:root\[data-tint='${tint}'\],\s*\[data-tint='${tint}'\]\s*\{([^}]*)\}`))?.[1] ?? '';
const accentColour = (accent: string) => css.match(new RegExp(String.raw`:root\[data-accent='${accent}'\],\s*\[data-accent='${accent}'\]\s*\{\s*--primary:\s*(#[0-9a-f]{6})`))?.[1] ?? '';
const token = (block: string, name: string) => block.match(new RegExp(String.raw`--${name}:\s*(#[0-9a-f]{6})`))?.[1];
/** sRGB channels as linear light. */
const linear = (hex: string) =>
  [1, 3, 5].map((at) => {
    const channel = parseInt(hex.slice(at, at + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
const luminance = (hex: string) => {
  const [r, g, b] = linear(hex);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

const rootBlock = css.match(/:root\s*\{([^}]*)\}/)?.[1] ?? '';
const SURFACES = ['background', 'card', 'secondary', 'frame', 'sidebar', 'composer', 'track'];
const SIGNALS = ['info', 'warning', 'destructive', 'success', 'released'];
const SERIES = Array.from({ length: 5 }, (_, index) => `series-${index + 1}`);
/** `signal` laid over `ground` at `alpha`, as the 12% wash behind a badge. */
const wash = (signal: string, ground: string, alpha = 0.12) =>
  '#' + [1, 3, 5].map((at) => Math.round(parseInt(signal.slice(at, at + 2), 16) * alpha + parseInt(ground.slice(at, at + 2), 16) * (1 - alpha)).toString(16).padStart(2, '0')).join('');

/** The lightest tone of the sidebar gradient: the tint's own `--header-bottom`, else the shared 3% white mix. */
const headerBottom = (block: string) => token(block, 'header-bottom') ?? wash('#ffffff', token(block, 'background')!, 0.03);

test('selected rail text reads at WCAG AA on the primary wash for all tint/accent combinations', () => {
  const opacity = Number(rootBlock.match(/--selection:\s*color-mix\(in srgb, var\(--primary\) (\d+)%, transparent\)/)?.[1]);
  expect(opacity).toBeGreaterThanOrEqual(13);
  expect(opacity).toBeLessThanOrEqual(22);
  for (const tint of TINTS) {
    const block = tintBlock(tint);
    for (const accent of ACCENTS) {
      for (const [surface, ground] of [['background', token(block, 'background')!], ['card', token(block, 'card')!], ['sidebar', token(block, 'sidebar')!], ['header-bottom', headerBottom(block)]]) {
        const selected = wash(accentColour(accent), ground!, opacity / 100);
        for (const text of ['foreground', 'muted-foreground']) {
          expect(contrast(token(block, text)!, selected), `${tint}/${accent} --${text} on --selection over --${surface}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  }
});

test('text and every accent read at WCAG AA (>= 4.5:1) on base surfaces of every tint, and the page ground on the accent', () => {
  const lift = Number(css.match(/--text-color-primary: color-mix\(in srgb, var\(--primary\), white (\d+)%\)/)?.[1]) / 100;
  expect(token(rootBlock, 'primary')).toBe(accentColour('violet'));
  expect(rootBlock).toMatch(/--primary-foreground:\s*var\(--background\)/);
  // The solid destructive button fill carries page-ground text; without the token Tailwind drops the utility and the label inherits --foreground (~2.6:1).
  const destructive = token(rootBlock, 'destructive')!;
  expect(rootBlock).toMatch(/--destructive-foreground:\s*var\(--background\)/);
  expect(css).toMatch(/--color-destructive-foreground:\s*var\(--destructive-foreground\)/);
  for (const tint of TINTS) {
    const block = tintBlock(tint);
    for (const surface of [...SURFACES, 'selected', 'sidebar-accent']) {
      for (const text of ['foreground', 'muted-foreground']) {
        expect(contrast(token(block, text)!, token(block, surface)!), `${tint} --${text} on --${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    for (const text of ['foreground', 'muted-foreground']) {
      expect(contrast(token(block, text)!, headerBottom(block)), `${tint} --${text} on --header-bottom`).toBeGreaterThanOrEqual(4.5);
    }
    // The sidebar section headings are muted text at 80%.
    const heading = wash(token(block, 'muted-foreground')!, headerBottom(block), 0.8);
    expect(contrast(heading, headerBottom(block)), `${tint} sidebar heading`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(block, 'background')!, destructive), `${tint} text on --destructive`).toBeGreaterThanOrEqual(4.5);
    for (const accent of ACCENTS) {
      const primary = accentColour(accent);
      expect(primary, `${accent} defined`).not.toBe('');
      for (const surface of SURFACES) {
        expect(contrast(wash('#ffffff', primary, lift), token(block, surface)!), `${tint}/${accent} accent text on --${surface}`).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(token(block, 'background')!, primary), `${tint}/${accent} text on --primary`).toBeGreaterThanOrEqual(4.5);
    }
  }
});

test('control outlines (--input) read at >= 3:1 on the page and on the card of every tint', () => {
  for (const tint of TINTS) {
    const block = tintBlock(tint);
    for (const surface of ['background', 'card']) {
      expect(contrast(token(block, 'input')!, token(block, surface)!), `${tint} --input on --${surface}`).toBeGreaterThanOrEqual(3);
    }
  }
});

test('the five signals are one fixed set that reads at >= 4.5:1 on every tint’s card and on its own 12% wash', () => {
  for (const tint of TINTS) {
    const block = tintBlock(tint);
    expect(block, `${tint} redefines no signal, accent or series`).not.toMatch(/--(?:info|warning|destructive|success|released|primary|series-\d)\b/);
    const card = token(block, 'card')!;
    for (const name of SIGNALS) {
      const colour = token(rootBlock, name);
      expect(colour, `--${name}`).toBeDefined();
      expect(contrast(colour!, card), `${tint} --${name} on --card`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(colour!, wash(colour!, card)), `${tint} --${name} on its wash`).toBeGreaterThanOrEqual(4.5);
    }
  }
});

// Machado, Oliveira & Fernandes (2009) full-severity dichromacy matrices, applied in linear RGB.
const VISIONS = {
  typical: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  deuteranopia: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
  protanopia: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  tritanopia: [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.3039]],
} as const;
/** The colour as a viewer with `vision` sees it, in CIELAB (D65), so distances are perceptual (delta E 1976). */
const seenAs = (hex: string, vision: keyof typeof VISIONS) => {
  const rgb = linear(hex);
  const [r, g, b] = VISIONS[vision].map((row) => Math.min(1, Math.max(0, row[0] * rgb[0]! + row[1] * rgb[1]! + row[2] * rgb[2]!)));
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const [x, y, z] = [(0.4124 * r! + 0.3576 * g! + 0.1805 * b!) / 0.95047, 0.2126 * r! + 0.7152 * g! + 0.0722 * b!, (0.0193 * r! + 0.1192 * g! + 0.9505 * b!) / 1.08883].map(f);
  return [116 * y! - 16, 500 * (x! - y!), 200 * (y! - z!)];
};
const deltaE = (a: readonly number[], b: readonly number[]) => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);

test('the five signals and every accent stay apart from each other (delta E >= 15)', () => {
  const colours = [...SIGNALS.map((name) => [name, token(rootBlock, name)!] as const), ...ACCENTS.map((accent) => [accent, accentColour(accent)] as const)];
  for (const [a, [nameA, colourA]] of colours.entries()) {
    for (const [nameB, colourB] of colours.slice(a + 1)) {
      // Accents are alternatives of one slot, never shown together.
      if (ACCENTS.some((accent) => accent === nameA) && ACCENTS.some((accent) => accent === nameB)) continue;
      expect(deltaE(seenAs(colourA, 'typical'), seenAs(colourB, 'typical')), `--${nameA} vs --${nameB}`).toBeGreaterThanOrEqual(15);
    }
  }
});

test('every pair of the five chart series stays apart for typical vision and under deuteranopia, protanopia and tritanopia', () => {
  const series = SERIES.map((name) => token(rootBlock, name)!);
  expect(series.every(Boolean), 'every --series-1..5 on :root').toBe(true);
  expect(css).not.toMatch(/--series-[6-9]/);
  for (const vision of Object.keys(VISIONS) as (keyof typeof VISIONS)[]) {
    for (let a = 0; a < series.length; a++) {
      for (let b = a + 1; b < series.length; b++) {
        expect(deltaE(seenAs(series[a]!, vision), seenAs(series[b]!, vision)), `--series-${a + 1} vs --series-${b + 1}, ${vision}`).toBeGreaterThanOrEqual(15);
      }
    }
  }
});

test('every sidebar is raised above the canvas, no higher than the header, and its active pill is raised again', () => {
  for (const tint of TINTS) {
    const block = tintBlock(tint);
    const sidebar = luminance(token(block, 'sidebar')!);
    expect(sidebar, tint).toBeGreaterThan(luminance(token(block, 'background')!));
    expect(sidebar, tint).toBeLessThanOrEqual(luminance(headerBottom(block)));
    expect(luminance(token(block, 'sidebar-accent')!), tint).toBeGreaterThan(sidebar);
  }
});

test('the floating sidebar panel stands off the canvas on every tint, and its headings still read', () => {
  expect(css).toContain('--background-image-sidebar-card: linear-gradient(var(--card), color-mix(in srgb, var(--card), var(--background) 35%));');
  for (const tint of TINTS) {
    const block = tintBlock(tint);
    const [card, canvas] = [token(block, 'card')!, token(block, 'background')!];
    // The panel runs from --card down to a 65% mix of it with the canvas; both ends are lighter than the canvas.
    for (const end of [card, wash(card, canvas, 0.65)]) {
      expect(luminance(end), tint).toBeGreaterThan(luminance(canvas));
      // Section headings are muted text at 80%.
      expect(contrast(wash(token(block, 'muted-foreground')!, end, 0.8), end), `${tint} sidebar card heading`).toBeGreaterThanOrEqual(4.5);
    }
  }
});

test('the sidebar gradient runs from the header’s bottom tone toward the canvas on the document root', () => {
  const root = document.documentElement;
  const style = document.createElement('style');
  style.textContent = css.replace(/^@import .*;$/gm, '');
  document.head.append(style);
  try {
    for (const tint of [undefined, ...TINTS]) {
      if (tint === undefined) delete root.dataset.tint;
      else root.dataset.tint = tint;
      const computed = getComputedStyle(root);
      expect(computed.getPropertyValue('--sidebar'), tint ?? 'default root').toBe(token(tintBlock(tint ?? 'original'), 'sidebar'));
      expect(computed.getPropertyValue('--side-top'), tint ?? 'default root').toMatch(/^(var\(--header-bottom\)|#1b1b1f)$/);
    }
  } finally {
    delete root.dataset.tint;
    style.remove();
  }
  expect(css).toContain('--side-bottom: color-mix(in srgb, var(--sidebar), var(--background));');
});

test('original uses the approved tonal ladder and shared edges', () => {
  const original = tintBlock('original');
  expect([...SURFACES, 'header-bottom', 'sidebar-accent', 'selected', 'foreground', 'muted-foreground', 'border', 'input'].map((name) => token(original, name))).toEqual([
    '#151515', '#222222', '#2a2a2a', '#0b0b0d', '#1a1a1d', '#262626', '#212121',
    '#1b1b1f', '#242426', '#3c3c3c', '#f0eff3', '#aaa9af', '#313137', '#777780',
  ]);
  expect(rootBlock).toContain('--hairline: #ffffff1f;');
  expect(rootBlock).toContain('--edge: rgb(255 255 255 / 7%)');
  expect(['add', 'add-wash', 'del', 'del-wash'].map((name) => token(rootBlock, name))).toEqual(['#5cdb9f', '#142c22', '#ff6c6c', '#351718']);
  expect(rootBlock).toContain('--field-edge: rgb(255 255 255 / 9%)');
  expect(rootBlock).toContain('--raised-edge: rgb(255 255 255 / 8%)');
});

test('the theme names the three radii, the four named widths and nine type styles, and retires every per-status, per-work-type and per-brand token', () => {
  expect(css).toMatch(/@theme\s*\{[^}]*--radius-sm:\s*6px;[^}]*--radius-md:\s*8px;[^}]*--radius-lg:\s*14px;/);
  expect(css).toMatch(/--container-rail-nav:\s*14\.5rem;[^}]*--container-rail-lead:\s*21rem;[^}]*--container-rail-list:\s*17\.5rem;[^}]*--container-sheet-lg:\s*42\.5rem;/);
  expect(css).toMatch(/--font-sans:\s*'Inter Variable'/);
  expect([...css.matchAll(/@utility ([a-z-]+) \{/g)].map(([, name = '']) => name).filter((name) => !['overlay-motion', 'touch-target', 'touch-row', 'scrollbar-none'].includes(name))).toEqual([
    'display', 'title', 'heading', 'label', 'body', 'small', 'caption', 'relay-overline', 'code',
  ]);
  expect(css).not.toMatch(/--tint-|--highlight|data-highlight|--status-|--work-|--monogram|--brand-|--provider-|font-sans-face|font-mono-face/);
});

const keyframes = [...css.matchAll(/@keyframes ((?:sheet|overlay)-[a-z-]+)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)];
const ruleBody = (selector: string) => css.match(new RegExp(String.raw`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\s*\{([^}]*)\}`))?.[1] ?? '';

test('sheet and overlay motion is compositor-only: translate3d for drawers, opacity for overlays, no filter and no var() in any keyframe', () => {
  expect(css).toContain('--default-transition-duration: 140ms');
  expect(rootBlock).toContain('--overlay-open: 260ms');
  expect(rootBlock).toContain('--overlay-close: 220ms');
  expect(rootBlock).toContain('--popover-open: 160ms');
  expect(rootBlock).toContain('--popover-close: 130ms');
  expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*:root\s*\{\s*--default-transition-duration: 0ms;\s*--overlay-open: 0ms;\s*--overlay-close: 0ms;\s*--popover-open: 0ms;\s*--popover-close: 0ms;/);
  const overlayMotion = css.match(/@utility overlay-motion\s*\{((?:[^{}]|\{[^{}]*\})*)\}/)?.[1] ?? '';
  expect(overlayMotion).toContain('--tw-animation-duration: var(--popover-open);');
  expect(overlayMotion).toContain('--tw-ease: var(--ease-drawer-open);');
  expect(overlayMotion).toMatch(/&\[data-state='open'\]\s*\{[^}]*--tw-animation-duration:\s*var\(--popover-open\);[^}]*--tw-ease:\s*var\(--ease-drawer-open\);/);
  expect(overlayMotion).toMatch(/&\[data-state='closed'\]\s*\{[^}]*--tw-animation-duration:\s*var\(--popover-close\);[^}]*--tw-ease:\s*var\(--ease-drawer-close\);/);
  for (const file of ['ui/popover.tsx', 'ui/dropdown-menu.tsx', 'ui/select.tsx', 'ui/tooltip.tsx', 'ui/collapsible.tsx']) {
    const src = readFileSync(resolve(SRC, file), 'utf8');
    expect(src, `${file} uses overlay-motion`).toContain('overlay-motion');
  }
  expect(keyframes.map(([, name]) => name)).toEqual([
    'sheet-in-right', 'sheet-out-right', 'sheet-in-left', 'sheet-out-left', 'sheet-in-bottom', 'sheet-out-bottom', 'overlay-fade-in', 'overlay-fade-out',
    'sheet-content-in', 'sheet-content-out',
  ]);
  for (const [, name, body] of keyframes) {
    expect(body, name).not.toMatch(/filter|var\(/);
    const slides = name!.startsWith('sheet') && !name!.startsWith('sheet-content');
    expect(body, name).toMatch(slides ? /transform:\s*translate3d/ : /opacity:/);
    expect(body, name).not.toMatch(slides ? /opacity/ : /transform/);
    if (name!.endsWith('-out') || name!.includes('-out-')) expect(body, `${name} continues from the swipe state`).not.toMatch(/from\s*\{/);
  }
  expect(css).toMatch(/--ease-drawer-open:\s*cubic-bezier\(0\.32, 0\.72, 0, 1\)/);
  expect(css).toMatch(/--ease-drawer-close:\s*cubic-bezier\(0\.4, 0, 1, 1\)/);
  for (const cls of ['.motion-sheet', '.motion-fade']) {
    expect(ruleBody(cls), cls).not.toMatch(/animation-fill-mode/);
    expect(ruleBody(`${cls}[data-state='open']`), `${cls} open`).toMatch(/animation-fill-mode:\s*backwards;/);
    expect(ruleBody(`${cls}[data-state='closed']`), `${cls} closed`).toMatch(/animation-fill-mode:\s*forwards;/);
  }
  expect(ruleBody('.motion-sheet')).toMatch(/will-change:\s*transform;[^}]*contain:\s*layout style;/);
  expect(ruleBody('.motion-fade')).toMatch(/will-change:\s*opacity;/);
});

test('drawer content fades 10% to 100% in and back out, on the overlay tokens that reduced motion zeroes', () => {
  expect(css).toMatch(/@keyframes sheet-content-in\s*\{\s*from \{ opacity: 0\.1; \}\s*to \{ opacity: 1; \}/);
  expect(css).toMatch(/@keyframes sheet-content-out\s*\{\s*to \{ opacity: 0\.1; \}/);
  expect(ruleBody(".motion-sheet[data-state='open'] [data-slot='sheet-inner']")).toContain('animation: sheet-content-in var(--overlay-open) var(--ease-drawer-open) backwards;');
  expect(ruleBody(".motion-sheet[data-state='closed'] [data-slot='sheet-inner']")).toContain('animation: sheet-content-out var(--overlay-close) var(--ease-drawer-close) forwards;');
});

test('the update splash glow and heartbeat are compositor-only and held still under reduced motion', () => {
  const splash = [...css.matchAll(/@keyframes (splash-[a-z-]+)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)];
  expect(splash.map(([, name]) => name)).toEqual(['splash-breathe', 'splash-heartbeat']);
  for (const [, name, body] of splash) {
    const properties = [...body!.matchAll(/([a-z-]+):/g)].map(([, property]) => property);
    expect(new Set(properties), name).toEqual(new Set(['transform', 'opacity']));
    expect(body, name).not.toMatch(/var\(/);
  }
  expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.splash-glow,\s*\.splash-hb\s*\{\s*animation:\s*none;/);
});

test('drill, screen and tab motion tokens, keyframes and fill modes are compositor-only and zeroed under reduced motion', () => {
  for (const [name, ms] of [['push', '260ms'], ['pop', '230ms'], ['screen', '180ms'], ['tab', '180ms']] as const) {
    expect(rootBlock).toContain(`--motion-${name}: ${ms};`);
  }
  const reducedRoot = css.match(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*:root\s*\{([^}]*)\}/)?.[1] ?? '';
  for (const name of ['push', 'pop', 'screen', 'tab'] as const) {
    expect(reducedRoot).toContain(`--motion-${name}: 0ms;`);
  }
  const micro = [...css.matchAll(/@keyframes ((?:drill|tab)-[a-z-]+)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)];
  expect(micro.map(([, name]) => name)).toEqual(['drill-push-in', 'drill-pop-in', 'tab-slide-right', 'tab-slide-left']);
  const expectedFrom: Readonly<Record<string, string>> = {
    'drill-push-in': 'from { transform: translate3d(min(30%, 116px), 0, 0); opacity: 0.35; }',
    'drill-pop-in': 'from { transform: translate3d(max(-22%, -86px), 0, 0); opacity: 0.35; }',
    'tab-slide-right': 'from { transform: translate3d(22px, 0, 0); opacity: 0.35; }',
    'tab-slide-left': 'from { transform: translate3d(-22px, 0, 0); opacity: 0.35; }',
  };
  for (const [, name, body] of micro) {
    expect(body, name).not.toMatch(/filter|var\(/);
    const properties = [...body!.matchAll(/([a-z-]+):/g)].map(([, property]) => property);
    expect(new Set(properties), name).toEqual(new Set(['transform', 'opacity']));
    expect(body, name).toMatch(/transform:\s*translate3d\(/);
    expect(body, name).toContain(expectedFrom[name!]!);
  }
  for (const selector of ['.motion-drill', '.motion-screen', '.motion-tab']) {
    const rule = css.match(new RegExp(String.raw`${selector.replace('.', '\\.')}\s*\{([^}]*)\}`))?.[1] ?? '';
    expect(rule, selector).toContain('animation-fill-mode: backwards;');
  }
  expect(css).toMatch(/\.motion-drill\[data-dir='push'\]\s*\{[^}]*animation-name:\s*drill-push-in;[^}]*animation-duration:\s*var\(--motion-push\);[^}]*animation-timing-function:\s*var\(--ease-drawer-open\);/);
  expect(css).toMatch(/\.motion-drill\[data-dir='pop'\]\s*\{[^}]*animation-name:\s*drill-pop-in;[^}]*animation-duration:\s*var\(--motion-pop\);[^}]*animation-timing-function:\s*var\(--ease-drawer-open\);/);
  expect(css).toMatch(/\.motion-screen\s*\{[^}]*animation-name:\s*overlay-fade-in;[^}]*animation-duration:\s*var\(--motion-screen\);[^}]*animation-timing-function:\s*var\(--ease-drawer-open\);/);
  expect(css).toMatch(/\.motion-tab\[data-dir='right'\]\s*\{[^}]*animation-name:\s*tab-slide-right;[^}]*animation-duration:\s*var\(--motion-tab\);[^}]*animation-timing-function:\s*var\(--ease-drawer-open\);/);
  expect(css).toMatch(/\.motion-tab\[data-dir='left'\]\s*\{[^}]*animation-name:\s*tab-slide-left;[^}]*animation-duration:\s*var\(--motion-tab\);[^}]*animation-timing-function:\s*var\(--ease-drawer-open\);/);
});

test('below md the right sheet slides vertically from the bottom (left stays a horizontal drawer), after the per-side rules so it wins at equal specificity', () => {
  const mobile = css.slice(css.indexOf('@media (max-width: 767.98px)'));
  expect(mobile).toMatch(/\[data-state='open'\]\[data-side='right'\]\s*\{\s*animation-name:\s*sheet-in-bottom/);
  expect(mobile).toMatch(/\[data-state='closed'\]\[data-side='right'\]\s*\{\s*animation-name:\s*sheet-out-bottom/);
  expect(mobile).not.toContain("data-side='left'");
  expect(css.indexOf("[data-side='right'] { animation-name: sheet-in-right")).toBeLessThan(css.indexOf('@media (max-width: 767.98px)'));
});

test('modal motion tokens, keyframes and mobile sheet overrides are compositor-only and zeroed under reduced motion', () => {
  expect(rootBlock).toContain('--ease-modal-in: cubic-bezier(0.22, 1, 0.36, 1);');
  expect(rootBlock).toContain('--ease-modal-out: cubic-bezier(0.32, 0, 0.67, 0);');
  expect(css).toMatch(/@theme\s*\{[^}]*--shadow-window:/);
  const reducedRoot = css.match(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*:root\s*\{([^}]*)\}/)?.[1] ?? '';
  expect(reducedRoot).toContain('--overlay-open: 0ms;');
  expect(reducedRoot).toContain('--overlay-close: 0ms;');
  const modalFrames = [...css.matchAll(/@keyframes (modal-[a-z-]+)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)];
  expect(modalFrames.map(([, name]) => name)).toEqual(['modal-in', 'modal-out']);
  for (const [, name, body] of modalFrames) {
    expect(body, name).not.toMatch(/filter|var\(/);
    const properties = [...body!.matchAll(/([a-z-]+):/g)].map(([, property]) => property);
    expect(new Set(properties), name).toEqual(new Set(['transform', 'opacity']));
    expect(body, name).toMatch(/transform:\s*translate3d\([^)]*\)\s*scale\(/);
  }
  expect(ruleBody('.motion-modal')).toMatch(/will-change:\s*transform,\s*opacity;[^}]*contain:\s*layout style;/);
  expect(ruleBody(".motion-modal[data-state='open']")).toMatch(/animation-name:\s*modal-in;[^}]*animation-duration:\s*var\(--overlay-open\);[^}]*animation-timing-function:\s*var\(--ease-modal-in\);[^}]*animation-fill-mode:\s*backwards;/);
  expect(ruleBody(".motion-modal[data-state='closed']")).toMatch(/animation-name:\s*modal-out;[^}]*animation-duration:\s*var\(--overlay-close\);[^}]*animation-timing-function:\s*var\(--ease-modal-out\);[^}]*animation-fill-mode:\s*forwards;/);
  const mobile = css.slice(css.indexOf('@media (max-width: 767.98px)'));
  expect(mobile).toMatch(/\.motion-modal\[data-state='open'\]\[data-size\^='settings'\]\s*\{[^}]*animation-name:\s*sheet-in-bottom;[^}]*animation-timing-function:\s*var\(--ease-drawer-open\);/);
  expect(mobile).toMatch(/\.motion-modal\[data-state='closed'\]\[data-size\^='settings'\]\s*\{[^}]*animation-name:\s*sheet-out-bottom;[^}]*animation-timing-function:\s*var\(--ease-drawer-close\);/);
});

test('StepRunner and S1StepTrack motion keyframes are defined and zeroed under reduced motion', () => {
  for (const name of ['runner-dock-in', 'runner-dock-out', 'track-check-in', 'track-loop-draw', 'track-loop-head-in', 'track-loop-flow']) {
    const body = css.match(new RegExp(String.raw`@keyframes ${name}\s*\{((?:[^{}]|\{[^{}]*\})*)\}`))?.[1] ?? '';
    expect(body, name).not.toBe('');
    expect(body, name).not.toMatch(/filter|var\(/);
  }
  const reducedRoot = css.match(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*:root\s*\{([^}]*)\}/)?.[1] ?? '';
  for (const name of [
    'runner-in', 'runner-out', 'runner-delay', 'track-sweep-half', 'track-node',
    'track-check', 'track-check-delay', 'track-loop-row', 'track-loop-row-close-delay',
    'track-loop-draw', 'track-loop-draw-delay', 'track-loop-head', 'track-loop-head-fade', 'track-loop-head-delay',
  ]) {
    expect(reducedRoot, `--${name}`).toContain(`--${name}: 0ms;`);
  }
  const motionBlock = css.slice(css.indexOf('@keyframes runner-dock-in'));
  expect(motionBlock).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.track-loop-flow\[data-active='true'\][\s\S]*?animation:\s*none;/);
  expect(motionBlock).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.track-connector-fill,[\s\S]*?transition-duration:\s*0ms;[\s\S]*?transition-delay:\s*0ms;/);
  // `animation: none` would suppress `animationend`, leaving the exiting badge visible over the
  // incoming one until StepRunner's fallback timer; the 0ms tokens must finish the swap at once.
  const reducedMotion = motionBlock.match(/@media \(prefers-reduced-motion: reduce\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/)?.[1] ?? '';
  expect(reducedMotion).not.toBe('');
  expect(reducedMotion).not.toMatch(/\.runner-dock-(in|out)/);
  expect(css).toMatch(/\.runner-dock-out\s*\{[^}]*animation-duration:\s*var\(--runner-out\);[^}]*animation-fill-mode:\s*forwards;/);
});

/** Every shipped source file (tests excluded: they may name a retired class to prove it is gone), as `path` relative to `src/`. */
const SRC = resolve(__dirname, '..');
const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((path) => /\.(?:tsx?|css)$/.test(path) && !/\.test\.tsx?$/.test(path))
  .map((path) => ({ path, lines: readFileSync(resolve(SRC, path), 'utf8').split('\n') }));
/** Where `pattern` matches in the sources under `scope`, as `path:line`; the test names the offenders when it fails. */
const offenders = (pattern: RegExp, scope = (path: string) => !path.endsWith('.css')) =>
  sources.filter(({ path }) => scope(path)).flatMap(({ path, lines }) => lines.flatMap((line, at) => (pattern.test(line) ? [`${path}:${at + 1}`] : [])));

test('no source paints a raw hex colour or a fixed pixel rail or sheet width: colours are tokens and widths are named tokens', () => {
  // The brand marks are third-party artwork, so their own colours stay literal.
  const artwork = new Set(['ui/relay-logo.tsx', 'components/relay/brands.ts']);
  expect(offenders(/-\[#[0-9a-fA-F]{3,8}\]/, (path) => !path.endsWith('.css') && !artwork.has(path))).toEqual([]);
  expect(offenders(/(?:w-\[(?:220|232|248|280|320|336|384|680)px\]|grid-cols-\[220px_)/, () => true)).toEqual([]);
});

test('no TSX paints a raw hex colour: the picker swatches take their colours from the scoped tint and accent tokens', () => {
  const artwork = new Set(['ui/relay-logo.tsx', 'components/relay/BrandIcon.tsx']);
  expect(offenders(/#[0-9a-fA-F]{6}\b/, (path) => path.endsWith('.tsx') && !artwork.has(path))).toEqual([]);
});

test('no screen sets its own page padding, max width or card radius: Page, the templates and the three radii own them', () => {
  const screens = (path: string) => path.startsWith('screens/');
  expect(offenders(/(?<![\w-])(?:max-w-|p-(?:5|8|10)(?![\w.-])|rounded-xl(?![\w-])|rounded-(?:t-)?\[14px\])/, screens)).toEqual([]);
});

test('no screen imports ui/button or DrillBar directly: components/relay/ owns them', () => {
  const screens = (path: string) => path.startsWith('screens/');
  expect(offenders(/ui\/button|\bDrillBar\b/, screens)).toEqual([]);
});

test('no screen or component imports lucide-react directly: components/relay/icons.ts owns them', () => {
  const scope = (path: string) => (path.startsWith('screens/') || path.startsWith('components/')) && path !== 'components/relay/icons.ts';
  expect(offenders(/['"]lucide-react['"]/, scope)).toEqual([]);
});

test('the retired per-status, per-work-type and monogram classes are used nowhere', () => {
  const retired = /(?:status-(?:planned|queued|building|retrying|review|needs_user|held|completed|released|failed|archived)|work-(?:feature|bugfix|docs|spike|revert|release|custom))(?![\w-])|monogram-[\w-]+/;
  expect(offenders(retired, () => true)).toEqual([]);
});

test('.chat-scroll hides the scrollbar track in every state, tints the thumb from a token, and scopes scrollbar-color to engines without ::-webkit-scrollbar', () => {
  const rules = css.match(/\.chat-scroll[^{}]*\{[^}]*\}/g) ?? [];
  const rulesFor = (pseudo: string) => rules.filter((rule) => rule.split('{')[0]!.includes(pseudo));
  for (const pseudo of ['::-webkit-scrollbar-track:active', '::-webkit-scrollbar-track-piece:hover', '::-webkit-scrollbar-corner', '::-webkit-scrollbar-button:active', '::-webkit-scrollbar:window-inactive']) {
    expect(rulesFor(pseudo).join(), pseudo).toMatch(/background:\s*transparent;\s*border:\s*none;\s*box-shadow:\s*none/);
  }
  const thumb = rulesFor('::-webkit-scrollbar-thumb').join();
  expect(thumb).toMatch(/var\(--muted-foreground\)/);
  expect(thumb).toMatch(/border:\s*2px solid transparent/);
  expect(thumb).toMatch(/background-clip:\s*content-box/);
  expect(thumb).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  // Outside the @supports block the standard properties would override the pseudo-element styling in Chromium 121+.
  expect(css.replace(/@supports not selector\(::-webkit-scrollbar\)\s*\{[\s\S]*?\n\}\n/, '')).not.toMatch(/\.chat-scroll[^{]*\{[^}]*scrollbar-(?:color|width)/);
  expect(css).toMatch(/@supports not selector\(::-webkit-scrollbar\)\s*\{\s*\.chat-scroll\s*\{[^}]*scrollbar-color:[^;]*transparent/);
  expect(css).not.toMatch(/@utility chat-scroll/);
});

test('the viewport cannot pull to refresh, and a sheet head owns its drag', () => {
  expect(css).toMatch(/html,\s*body\s*\{\s*overflow:\s*hidden;\s*overscroll-behavior:\s*none;/);
  expect(css).toMatch(/\[data-slot='sheet-head'\]\s*\{\s*touch-action:\s*none;/);
});
