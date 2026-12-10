import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { Badge, type BadgeVariant } from '../ui/badge';
import { HIGHLIGHTS, TINTS } from './theme';

const css = readFileSync(new URL('./tokens.css', import.meta.url), 'utf8');

test('the root keeps the standard 16 px type scale, and every tint and highlight preset the theme offers has its tokens', () => {
  expect(css).not.toMatch(/html\s*\{[^}]*font-size/);
  for (const tint of TINTS) expect(css).toContain(`:root[data-tint='${tint}']`);
  // `tint` keeps the tint's own highlight, so it is the default rule rather than a preset of its own.
  for (const highlight of HIGHLIGHTS.filter((each) => each !== 'tint')) expect(css).toContain(`:root[data-highlight='${highlight}']`);
});

const ruleBlock = (attribute: 'tint' | 'highlight', value: string) =>
  css.match(new RegExp(String.raw`:root\[data-${attribute}='${value}'\]\s*\{([^}]*)\}`))?.[1] ?? '';
const tintBlock = (tint: string) => ruleBlock('tint', tint);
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

test('every status colour reads at WCAG AA (>= 4.5:1) on its tint’s card', () => {
  for (const tint of TINTS) {
    const block = tintBlock(tint);
    const card = token(block, 'card');
    expect(card, tint).toBeDefined();
    for (const status of ['warning', 'destructive', 'success', 'info']) {
      const colour = token(block, status);
      expect(colour, `${tint} --${status}`).toBeDefined();
      expect(contrast(colour!, card!), `${tint} --${status}`).toBeGreaterThanOrEqual(4.5);
    }
  }
});

// HSL saturation: a calm highlight stays well below the neon (near 1) of a fully saturated hue.
const saturation = (hex: string) => {
  const channels = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
  const [max, min] = [Math.max(...channels), Math.min(...channels)];
  const lightness = (max + min) / 2;
  return max === min ? 0 : (max - min) / (1 - Math.abs(2 * lightness - 1));
};

test('every highlight is muted and reads at WCAG AA (>= 4.5:1) on the cards it can sit on and against its own text', () => {
  const cards = TINTS.map((tint) => token(tintBlock(tint), 'card')!);
  // A tint's own highlight only ever shows on that tint; a preset shows on every tint.
  const highlights = [
    ...TINTS.map((tint) => ({ name: `${tint} tint`, block: tintBlock(tint), fill: 'tint-highlight', text: 'tint-on-highlight', on: [token(tintBlock(tint), 'card')!] })),
    ...HIGHLIGHTS.filter((each) => each !== 'tint').map((preset) => ({ name: preset, block: ruleBlock('highlight', preset), fill: 'primary', text: 'primary-foreground', on: cards })),
  ];
  for (const { name, block, fill, text, on } of highlights) {
    const colour = token(block, fill);
    const ink = token(block, text);
    expect(colour && ink, name).toBeTruthy();
    expect(saturation(colour!), `${name} saturation`).toBeLessThanOrEqual(0.55);
    expect(contrast(colour!, ink!), `${name} on its text`).toBeGreaterThanOrEqual(4.5);
    for (const card of on) expect(contrast(colour!, card), `${name} on ${card}`).toBeGreaterThanOrEqual(4.5);
  }
});

const rootBlock = css.match(/:root\s*\{([^}]*)\}/)?.[1] ?? '';
const SERIES = Array.from({ length: 8 }, (_, index) => `series-${index + 1}`);
const STATUSES = ['warning', 'destructive', 'success', 'info'];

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

test('the chart series palette is one set on :root that reads on every tint’s card and is never a status colour', () => {
  const series = SERIES.map((name) => token(rootBlock, name));
  expect(series.every(Boolean), 'every --series-1..8 on :root').toBe(true);
  for (const tint of TINTS) {
    const block = tintBlock(tint);
    expect(block, `${tint} redefines no series`).not.toMatch(/--series-/);
    const card = token(block, 'card')!;
    for (const [index, colour] of series.entries()) {
      expect(contrast(colour!, card), `--series-${index + 1} on ${tint}`).toBeGreaterThanOrEqual(4.5);
      for (const status of STATUSES) {
        const statusColour = token(block, status)!;
        expect(colour, `--series-${index + 1} vs ${tint} --${status}`).not.toBe(statusColour);
        expect(deltaE(seenAs(colour!, 'typical'), seenAs(statusColour, 'typical')), `--series-${index + 1} vs ${tint} --${status}`).toBeGreaterThanOrEqual(15);
      }
    }
  }
});

test('every project monogram tile carries the dark monogram foreground at WCAG AA (>= 4.5:1) and is never a chart series', () => {
  const foreground = token(rootBlock, 'monogram-foreground');
  expect(foreground).toBe('#141416');
  const tiles = Array.from({ length: 8 }, (_, index) => token(rootBlock, `monogram-${index + 1}`));
  for (const [index, tile] of tiles.entries()) {
    expect(tile, `--monogram-${index + 1}`).toBeDefined();
    expect(contrast(foreground!, tile!), `--monogram-${index + 1}`).toBeGreaterThanOrEqual(4.5);
    expect(SERIES.map((name) => token(rootBlock, name)), `--monogram-${index + 1}`).not.toContain(tile);
  }
  expect(new Set(tiles).size).toBe(8);
});

test('every pair of chart series stays apart for typical vision and under deuteranopia, protanopia and tritanopia', () => {
  const series = SERIES.map((name) => token(rootBlock, name)!);
  for (const vision of Object.keys(VISIONS) as (keyof typeof VISIONS)[]) {
    for (let a = 0; a < series.length; a++) {
      for (let b = a + 1; b < series.length; b++) {
        expect(deltaE(seenAs(series[a]!, vision), seenAs(series[b]!, vision)), `--series-${a + 1} vs --series-${b + 1}, ${vision}`).toBeGreaterThanOrEqual(15);
      }
    }
  }
});

test('tinted badges sit on a 12% wash of their own colour, and the highlight badge uses the brand colour', () => {
  const classesOf = (variant: BadgeVariant) => renderToStaticMarkup(createElement(Badge, { variant })).match(/class="([^"]*)"/)?.[1] ?? '';
  for (const [variant, colour] of [['destructive', 'destructive'], ['success', 'success'], ['warning', 'warning'], ['info', 'info'], ['highlight', 'primary']] as const) {
    expect(classesOf(variant).split(' ')).toEqual(expect.arrayContaining([`bg-${colour}/12`, `text-${colour}`]));
  }
});

const LIFECYCLE = ['planned', 'queued', 'building', 'retrying', 'review', 'needs-user', 'held', 'completed', 'released', 'failed', 'archived'];

test('every lifecycle status colour reads at WCAG AA on every tint’s card and stays apart from every other status', () => {
  for (const tint of TINTS) {
    const block = tintBlock(tint);
    // a status either names a hex on :root or aliases one of the tint's own colours
    const colourOf = (name: string): string => {
      const alias = rootBlock.match(new RegExp(String.raw`--status-${name}:\s*var\(--([a-z-]+)\)`))?.[1];
      return (alias === undefined ? token(rootBlock, `status-${name}`) : token(block, alias))!;
    };
    const card = token(block, 'card')!;
    const colours = LIFECYCLE.map(colourOf);
    for (const [index, colour] of colours.entries()) {
      expect(colour, `${tint} --status-${LIFECYCLE[index]}`).toBeDefined();
      expect(contrast(colour, card), `${tint} --status-${LIFECYCLE[index]}`).toBeGreaterThanOrEqual(4.5);
      for (let other = index + 1; other < colours.length; other++) {
        expect(deltaE(seenAs(colour, 'typical'), seenAs(colours[other]!, 'typical')), `${tint} ${LIFECYCLE[index]} vs ${LIFECYCLE[other]}`).toBeGreaterThanOrEqual(15);
      }
    }
  }
});

const keyframes = [...css.matchAll(/@keyframes ((?:sheet|overlay)-[a-z-]+)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)];

test('sheet and overlay motion is compositor-only: translate3d for drawers, opacity for overlays, no filter and no var() in any keyframe', () => {
  expect(keyframes.map(([, name]) => name)).toEqual([
    'sheet-in-right', 'sheet-out-right', 'sheet-in-left', 'sheet-out-left', 'sheet-in-bottom', 'sheet-out-bottom', 'overlay-fade-in', 'overlay-fade-out',
  ]);
  for (const [, name, body] of keyframes) {
    expect(body, name).not.toMatch(/filter|var\(/);
    expect(body, name).toMatch(name!.startsWith('sheet') ? /transform:\s*translate3d/ : /opacity:/);
    expect(body, name).not.toMatch(name!.startsWith('sheet') ? /opacity/ : /transform/);
  }
  expect(css).toMatch(/--ease-drawer-open:\s*cubic-bezier\(0\.32, 0\.72, 0, 1\)/);
  expect(css).toMatch(/--ease-drawer-close:\s*cubic-bezier\(0\.4, 0, 1, 1\)/);
  expect(css).toMatch(/\.motion-sheet\s*\{[^}]*will-change:\s*transform;[^}]*contain:\s*layout style;/);
  expect(css).toMatch(/\.motion-fade\s*\{[^}]*will-change:\s*opacity;/);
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

test('below md every sheet side slides vertically from the bottom, after the per-side rules so it wins at equal specificity', () => {
  const mobile = css.slice(css.indexOf('@media (max-width: 767.98px)'));
  expect(mobile).toMatch(/\[data-state='open'\]\[data-side\]\s*\{\s*animation-name:\s*sheet-in-bottom/);
  expect(mobile).toMatch(/\[data-state='closed'\]\[data-side\]\s*\{\s*animation-name:\s*sheet-out-bottom/);
  expect(css.indexOf("[data-side='right'] { animation-name: sheet-in-right")).toBeLessThan(css.indexOf('@media (max-width: 767.98px)'));
});
