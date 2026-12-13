// @vitest-environment jsdom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { RelayLoader, RelayLogo } from './relay-logo';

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
