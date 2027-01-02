import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';
import { ACCENTS, TINTS } from '../src/styles/theme';

const SRC = resolve(__dirname, '../src');
const css = readFileSync(resolve(SRC, 'styles/tokens.css'), 'utf8');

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

test('text, accents, control outlines and signals read at WCAG contrast on every tint', () => {
  {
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
  }
  {
    for (const tint of TINTS) {
      const block = tintBlock(tint);
      for (const surface of ['background', 'card']) {
        expect(contrast(token(block, 'input')!, token(block, surface)!), `${tint} --input on --${surface}`).toBeGreaterThanOrEqual(3);
      }
    }
  }
  {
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

test('signals and accents stay apart, and the chart series also under colour blindness', () => {
  {
    const colours = [...SIGNALS.map((name) => [name, token(rootBlock, name)!] as const), ...ACCENTS.map((accent) => [accent, accentColour(accent)] as const)];
    for (const [a, [nameA, colourA]] of colours.entries()) {
      for (const [nameB, colourB] of colours.slice(a + 1)) {
        // Accents are alternatives of one slot, never shown together.
        if (ACCENTS.some((accent) => accent === nameA) && ACCENTS.some((accent) => accent === nameB)) continue;
        expect(deltaE(seenAs(colourA, 'typical'), seenAs(colourB, 'typical')), `--${nameA} vs --${nameB}`).toBeGreaterThanOrEqual(15);
      }
    }
  }
  {
    const series = SERIES.map((name) => token(rootBlock, name)!);
    expect(series.every(Boolean), 'every --series-1..5 on :root').toBe(true);
    for (const vision of Object.keys(VISIONS) as (keyof typeof VISIONS)[]) {
      for (let a = 0; a < series.length; a++) {
        for (let b = a + 1; b < series.length; b++) {
          expect(deltaE(seenAs(series[a]!, vision), seenAs(series[b]!, vision)), `--series-${a + 1} vs --series-${b + 1}, ${vision}`).toBeGreaterThanOrEqual(15);
        }
      }
    }
  }
});

test('reduced motion zeroes every animation duration and delay token', () => {
  const reducedRoot = css.match(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*:root\s*\{([^}]*)\}/)?.[1] ?? '';
  const timed = [...new Set([...css.matchAll(/(--[a-z-]+):\s*[1-9][\d.]*m?s\b/g)].map(([, name = '']) => name))];
  expect(timed.length).toBeGreaterThan(10);
  expect(timed.filter((name) => !reducedRoot.includes(`${name}: 0ms;`))).toEqual([]);
});

/** Every shipped source file, as `path` relative to `src/`. */
const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((path) => /\.(?:tsx?|css)$/.test(path))
  .map((path) => ({ path, lines: readFileSync(resolve(SRC, path), 'utf8').split('\n') }));
/** Where `pattern` matches in the sources under `scope`, as `path:line`; the test names the offenders when it fails. */
const offenders = (pattern: RegExp, scope = (path: string) => !path.endsWith('.css')) =>
  sources.filter(({ path }) => scope(path)).flatMap(({ path, lines }) => lines.flatMap((line, at) => (pattern.test(line) ? [`${path}:${at + 1}`] : [])));

test('no screen or component imports lucide-react directly: components/relay/icons.ts owns them', () => {
  const scope = (path: string) => (path.startsWith('screens/') || path.startsWith('components/')) && path !== 'components/relay/icons.ts';
  expect(offenders(/['"]lucide-react['"]/, scope)).toEqual([]);
});
