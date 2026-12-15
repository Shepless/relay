// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

const PNG_SIGNATURE = '89504e470d0a1a0a';
const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const publicFile = (name: string) => readFileSync(join(WEB, 'public', name));

test('the favicon draws the mark with inline shapes in all three brand colours, and every browser format and link exists', () => {
  const svg = publicFile('favicon.svg').toString();
  expect(svg).not.toContain('<use');
  expect(svg.match(/<path /g)).toHaveLength(3);
  for (const arm of ['#9B7BFF', '#F59E1B', '#2CB5F6']) expect(svg).toContain(`fill="${arm}"`);

  const png = publicFile('icons/favicon-32.png');
  expect([png.subarray(0, 8).toString('hex'), png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([PNG_SIGNATURE, 32, 32]);

  const ico = publicFile('favicon.ico');
  expect([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)]).toEqual([0, 1, 2]);
  const frames = [0, 1].map((index) => {
    const entry = 6 + index * 16;
    const frame = ico.subarray(ico.readUInt32LE(entry + 12), ico.readUInt32LE(entry + 12) + ico.readUInt32LE(entry + 8));
    return [ico[entry], frame.subarray(0, 8).toString('hex'), frame.readUInt32BE(16)];
  });
  expect(frames).toEqual([[16, PNG_SIGNATURE, 16], [32, PNG_SIGNATURE, 32]]);

  const shell = readFileSync(join(WEB, 'index.html'), 'utf8');
  for (const href of ['/favicon.ico', '/favicon.svg', '/icons/favicon-32.png']) expect(shell).toContain(`href="${href}"`);
});
