// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import type { DiffFileData } from './diff/diff-state';
import { LeadSource } from './LeadSource';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(unmountPages);

const file: DiffFileData = {
  path: 'web/src/file.ts', oldPath: null, status: 'modified', binary: false, truncated: false, truncatedReason: null,
  additions: 1, deletions: 1, slices: [], hunks: [{
    header: '@@ -3 +4 @@', oldStart: 3, newStart: 4, oldLines: 1, newLines: 1,
    lines: [{ kind: 'del', text: 'old', oldLine: 3, newLine: null }, { kind: 'add', text: 'new', oldLine: null, newLine: 4 }],
  }],
};
const snapshot = {
  state: 'ready', branch: 'main', paths: [file.path, 'README.md'], changes: [
    file, { ...file, status: 'added', path: 'art.png', binary: true, hunks: [], deletions: 0 },
    { ...file, status: 'deleted', path: 'big.txt', truncated: true, hunks: [], additions: 0 },
  ], commits: [{ sha: 'abcdef123', subject: '**Release**', age: '1h' }],
} as const;

const click = (selector: string) => act(() => document.querySelector<HTMLElement>(selector)!.click());
const dialog = () => document.querySelector('[role="dialog"]');
const close = () => click('[aria-label="Close"]');

test('unavailable, loading, failure with retry, and a clean tree are distinct', () => {
  renderOnWire(<LeadSource />);
  expect(document.body.textContent).toContain('Source unavailable');
  unmountPages();
  const retry = vi.fn();
  renderOnWire(<LeadSource source={{ state: 'loading' }} />);
  expect(document.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('Reading working tree');
  unmountPages();
  renderOnWire(<LeadSource source={{ state: 'error', retry }} />);
  click('[role="alert"] button');
  expect(retry).toHaveBeenCalledOnce();
  unmountPages();
  renderOnWire(<LeadSource source={{ ...snapshot, changes: [] }} />);
  expect(document.body.textContent).toContain('No local changes');
  click('details summary');
  expect(document.querySelector('details[open]')?.textContent).toContain('Releaseabcdef1');
});

test('working tree totals stay stable while the path filter narrows changes or finds nothing', () => {
  renderOnWire(<LeadSource source={snapshot} />);
  expect(Array.from(document.querySelectorAll('span[title]'), node => node.textContent)).toEqual(['M', 'A', 'D']);
  const input = document.querySelector<HTMLInputElement>('[aria-label="Filter files"]')!;
  const filter = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  filter('SRC/');
  expect(document.body.textContent).toContain('Branchmain3 changed +2−2');
  expect(document.body.textContent).toContain('file.ts');
  expect(document.body.textContent).not.toContain('art.png');
  filter('missing');
  expect(document.body.textContent).toContain('No matches');
});

test('a nested changed file opens read-only unified lines and returns to the expanded folder', () => {
  renderOnWire(<LeadSource source={{ ...snapshot, changes: [{ ...file, truncated: true }] }} />);
  click('[data-slot="toggle-group-item"]:last-child');
  expect(document.querySelector('[aria-label="src"]')).toBeNull();
  click('[aria-label="web"]');
  click('[aria-label="src"]');
  const row = '[aria-label="modified web/src/file.ts"]';
  click(row);
  expect(dialog()?.textContent).toContain('excerpt');
  expect(dialog()?.textContent).toContain('3−old4+new');
  expect(dialog()?.querySelectorAll('button')).toHaveLength(1);
  close();
  expect(document.querySelector(row)).not.toBeNull();
});

test('Changes expands in place, preserves the row across pop-out, and folds away', () => {
  const hunks = [...file.hunks, {
    header: '@@ -8 +9 @@', oldStart: 8, newStart: 9, oldLines: 1, newLines: 1,
    lines: [{ kind: 'context' as const, oldLine: 8, newLine: 9, text: 'tail' }],
  }];
  renderOnWire(<LeadSource source={{ ...snapshot, changes: [{ ...file, hunks }] }} />);
  const row = '[aria-label="modified web/src/file.ts"]';
  expect(document.body.textContent).not.toContain('unchanged lines');
  click(row);
  expect(dialog()).toBeNull();
  expect(document.body.textContent).toContain('2 unchanged lines3−old4+new4 unchanged lines9');
  expect(document.body.textContent).not.toContain('@@');
  click('[aria-label="Open full diff for web/src/file.ts"]');
  expect(dialog()?.textContent).toContain('@@ -8 +9 @@89');
  close();
  expect(document.querySelector(row)?.getAttribute('aria-expanded')).toBe('true');
  click(row);
  expect(document.body.textContent).not.toContain('unchanged lines');
});

test('binary and oversized changes can stay open together with inline explanations', () => {
  renderOnWire(<LeadSource source={snapshot} />);
  click('[aria-label="added art.png"]');
  click('[aria-label="deleted big.txt"]');
  expect(document.body.textContent).toContain('Binary file');
  expect(document.body.textContent).toContain('too large');
});
