// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { STACK_ICON_KEYS } from '@relay-v3/contract';
import { afterEach, expect, test } from 'vitest';
import { BrandIcon } from './BrandIcon';
import { BRANDS, brandOfProvider, modelBrandOf, STACK_BRANDS, type BrandName } from './brands';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

function mount(node: ReactNode) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(node));
  return host;
}
const all = (scope: ParentNode, selector: string) => Array.from(scope.querySelectorAll<HTMLElement>(selector));

test('BrandIcon draws every real mark with its test hook, decorative unless labelled, and tiles it at the size it is asked', () => {
  const names = Object.keys(BRANDS) as BrandName[];
  const host = mount(<>{names.map((name) => <BrandIcon key={name} name={name} />)}</>);
  expect(all(host, 'svg').map((svg) => svg.getAttribute('data-provider-logo') ?? svg.getAttribute('data-integration-logo'))).toEqual(['claude', 'agy', 'codex', 'acp', 'docker', null, 'github']); // Relay's own logo carries none
  expect(all(host, 'svg').every((svg) => svg.getAttribute('aria-hidden') === 'true')).toBe(true);
  expect(host.querySelector('[data-integration-logo="github"] path')?.getAttribute('d')?.startsWith('M12 .297')).toBe(true);
  expect(host.querySelectorAll('[data-integration-logo="docker"] rect')).toHaveLength(8);

  const tiles = mount(<><BrandIcon name="claude" size={14} tile /><BrandIcon name="relay" size={20} tile label="Relay" /></>);
  expect(all(tiles, '[data-brand-tile]').map((tile) => [tile.className.includes('size-[22px]'), tile.className.includes('size-9'), tile.querySelector('[role="img"]')?.getAttribute('aria-label')])).toEqual([[true, false, 'Claude'], [false, true, 'Relay']]);
});

test('every stack mark is one valid filled path inside the 24-unit grid, Docker keeps its integration whale, and the 7 existing marks keep their hooks', () => {
  const names = [...Object.keys(BRANDS), ...STACK_ICON_KEYS.filter((key) => key !== 'docker')] as BrandName[];
  expect(names).toHaveLength(45);
  expect(Object.keys(STACK_BRANDS).sort()).toEqual(STACK_ICON_KEYS.filter((key) => key !== 'docker').sort());
  const host = mount(<>{STACK_ICON_KEYS.map((name) => <BrandIcon key={name} name={name} />)}</>);
  expect(all(host, 'svg')).toHaveLength(STACK_ICON_KEYS.length);
  expect(host.querySelectorAll('[data-integration-logo="docker"] rect')).toHaveLength(8);
  for (const [name, { colour, d }] of Object.entries(STACK_BRANDS)) {
    const path = host.querySelector(`svg[data-stack-logo="${name}"] path`);
    expect([path?.getAttribute('d'), path?.getAttribute('fill')]).toEqual([d, colour]);
    expect(d).toMatch(/^M[\d\s.ZMLC-]+Z$/);
    const coords = d.match(/\d+(\.\d+)?/g)?.map(Number) ?? [];
    expect(coords.length).toBeGreaterThan(6);
    expect(coords.every((n) => n >= 0 && n <= 24)).toBe(true);
  }
  const labelled = mount(<BrandIcon name="tailwind" tile />);
  expect(labelled.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('Tailwind CSS');
});

test('every Antigravity mark is the transparent multi-colour swoosh with its own gradient and clip ids, so one unmounting never blanks another', () => {
  const host = mount(<><BrandIcon name="agy" /><BrandIcon name="agy" size={20} /></>);
  const logos = all(host, 'svg[data-provider-logo="agy"]');
  expect(logos).toHaveLength(2);
  const defIds = logos.map((logo) => all(logo, 'clipPath, radialGradient').map((def) => def.id));
  for (const [index, logo] of logos.entries()) {
    expect(logo.querySelector('rect')).toBeNull();
    expect(logo.querySelector('path[fill="#3186FF"]')?.getAttribute('d')).toMatch(/^M19\.94 20\.59/);
    expect(new Set(all(logo, 'stop').map((stop) => stop.getAttribute('stop-color')))).toEqual(new Set(['#34A853', '#FBBC04', '#EA4335']));
    // Every url(#…) reference resolves to a def inside this same logo.
    const refs = all(logo, '[fill^="url"], [clip-path]').map((el) => (el.getAttribute('fill') ?? el.getAttribute('clip-path'))?.slice(5, -1));
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(defIds[index]).toContain(ref);
  }
  expect(defIds[0]?.some((id) => defIds[1]?.includes(id))).toBe(false);
});

test('a provider key or a model name picks the brand whose mark it wears, a model by its own family first', () => {
  expect(['claude-work', 'antigravity', 'agy', 'openai', 'codex', 'copilot', 'github-copilot-cli', 'opencode'].map(brandOfProvider)).toEqual(['claude', 'agy', 'agy', 'codex', 'codex', 'github', 'github', 'acp']);
  expect([modelBrandOf('Claude Opus 5.5', 'agy'), modelBrandOf('GPT-5.5', 'work'), modelBrandOf('Gemini 3 Pro', 'work'), modelBrandOf('Mystery', 'agy'), modelBrandOf('Mystery', 'work')]).toEqual(['claude', 'codex', 'agy', 'agy', 'acp']);
});
