// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { ProviderLogo } from './ProviderLogo';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

test('every Antigravity logo draws the transparent multi-colour swoosh with its own gradient and clip IDs', () => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root?.render(<><ProviderLogo provider="agy" /><ProviderLogo provider="antigravity-work" /></>));

  const logos = Array.from(host.querySelectorAll('svg[data-provider-logo="agy"]'));
  expect(logos).toHaveLength(2);
  const defIds = logos.map((logo) => Array.from(logo.querySelectorAll('clipPath, radialGradient')).map((def) => def.id));
  for (const [index, logo] of logos.entries()) {
    expect(logo.querySelector('rect')).toBeNull();
    expect(logo.querySelector('path[fill="#3186FF"]')?.getAttribute('d')).toMatch(/^M19\.94 20\.59/);
    const stops = Array.from(logo.querySelectorAll('stop')).map((stop) => stop.getAttribute('stop-color'));
    expect(new Set(stops)).toEqual(new Set(['#34A853', '#FBBC04', '#EA4335']));
    // Every url(#…) reference resolves to a def inside this same logo.
    const refs = Array.from(logo.querySelectorAll('[fill^="url"], [clip-path]')).map((el) => (el.getAttribute('fill') ?? el.getAttribute('clip-path'))?.slice(5, -1));
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(defIds[index]).toContain(ref);
  }
  expect(defIds[0]?.some((id) => defIds[1]?.includes(id))).toBe(false);
});
