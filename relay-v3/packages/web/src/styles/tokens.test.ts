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
const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const channel = parseInt(hex.slice(at, at + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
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

test('tinted badges sit on a 12% wash of their own colour, and the highlight badge uses the brand colour', () => {
  const classesOf = (variant: BadgeVariant) => renderToStaticMarkup(createElement(Badge, { variant })).match(/class="([^"]*)"/)?.[1] ?? '';
  for (const [variant, colour] of [['destructive', 'destructive'], ['success', 'success'], ['warning', 'warning'], ['info', 'info'], ['highlight', 'primary']] as const) {
    expect(classesOf(variant).split(' ')).toEqual(expect.arrayContaining([`bg-${colour}/12`, `text-${colour}`]));
  }
});
