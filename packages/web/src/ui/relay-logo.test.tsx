// @vitest-environment jsdom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { RelayLoader, RelayLogo, RelayLogoMenu } from './relay-logo';

const parse = (markup: string) => Object.assign(document.createElement('div'), { innerHTML: markup });

test('two loaders on one screen each reference only their own masks and gradients', () => {
  const doc = parse(renderToStaticMarkup(createElement('div', null, createElement(RelayLoader), createElement(RelayLoader, { pace: 'calm' }))));
  const loaders = Array.from(doc.querySelectorAll('svg'));
  const ids = loaders.map((svg) => Array.from(svg.querySelectorAll('[id]')).map((each) => each.id));
  expect(new Set(ids.flat()).size).toBe(ids.flat().length);
  for (const [index, svg] of loaders.entries()) {
    const refs = Array.from(svg.querySelectorAll('[mask], [fill^="url("]')).map((each) => /url\(#(.+)\)/.exec(each.getAttribute('mask') ?? each.getAttribute('fill')!)![1]!);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(ids[index]).toContain(ref);
  }
  expect(loaders.map((svg) => svg.classList.contains('calm'))).toEqual([false, true]);
});

test('the mark is decoration unless labelled, and then an image with that name', () => {
  const doc = parse(renderToStaticMarkup(createElement('div', null, createElement(RelayLogo), createElement(RelayLoader, { label: 'Replying' }))));
  const [logo, loader] = Array.from(doc.querySelectorAll('svg'));
  expect(logo!.getAttribute('aria-hidden')).toBe('true');
  expect([loader!.getAttribute('role'), loader!.getAttribute('aria-label')]).toEqual(['img', 'Replying']);
});

test('the menu mark shows the three arms at rest and three lines while open, each moving over 360 ms and instantly under reduced motion', () => {
  const mark = (open: boolean) => parse(renderToStaticMarkup(createElement(RelayLogoMenu, { open }))).querySelector('svg')!;
  const arms = (svg: SVGElement) => svg.querySelector('[data-part="arms"]')!;
  const lines = (svg: SVGElement) => Array.from(svg.querySelectorAll('[data-part="line"]'));

  const closed = mark(false);
  expect(closed.getAttribute('aria-hidden')).toBe('true');
  expect(arms(closed).querySelectorAll('path')).toHaveLength(3);
  expect(arms(closed).classList.contains('opacity-0')).toBe(false);
  expect(lines(closed).map((line) => line.classList.contains('opacity-0'))).toEqual([true, true, true]);

  const open = mark(true);
  expect(open.getAttribute('data-open')).toBe('true');
  expect(arms(open).classList.contains('opacity-0')).toBe(true);
  expect(lines(open).map((line) => line.classList.contains('opacity-0'))).toEqual([false, false, false]);
  for (const part of [arms(open), ...lines(open)]) {
    expect(part.classList.contains('duration-[360ms]')).toBe(true);
    expect(part.classList.contains('motion-reduce:transition-none')).toBe(true);
  }
});
