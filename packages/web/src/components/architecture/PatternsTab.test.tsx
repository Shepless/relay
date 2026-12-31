// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { pendingLeadDraft, setPendingLeadDraft } from '../lead-draft-handoff';
import { PatternsTab } from './PatternsTab';
import type { ArchitecturePattern } from './tone';

const cleanups: (() => void)[] = [];
beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
});
afterEach(() => cleanups.splice(0).forEach((done) => done()));

function cardText(pattern: ArchitecturePattern, changedPaths: string[] = []): string {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  act(() => root.render(<PatternsTab projectId="p1" patterns={[pattern]} changedPaths={changedPaths} />));
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  act(() => host.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!.click());
  return host.querySelector(`[data-pattern-id="${pattern.id}"]`)!.textContent!;
}

const base: ArchitecturePattern = {
  id: 'runner', category: 'Structural', title: 'Runner dialects', rule: 'One shape per CLI.', files: ['acp/session.ts'],
  status: 'mixed', driftCount: 1, driftingFiles: ['acp/raw.ts'], usedBy: ['engine'],
};

test('a named pattern shows its kind, contract, implementations, callers and drift', () => {
  const text = cardText({ ...base, patternKind: 'Adapter', interfaceFiles: ['acp/dialect.ts'], implementations: ['acp/claude.ts', 'acp/codex.ts'] });
  expect(text).toContain('AdapterStructural');
  expect(text).toContain('Interface / Contractacp/dialect.ts');
  expect(text).toContain('Implementationsacp/claude.tsacp/codex.tsWhen adding another, follow these.');
  expect(text).toContain('Used byengine');
  expect(text).toContain('Exceptionsacp/raw.ts');
});

test('an older snapshot without the new fields renders as before', () => {
  const text = cardText(base);
  expect(text).toContain('Ruleacp/session.ts');
  expect(text).not.toContain('Implementations');
});

test('a pattern whose files changed since the review may be fixed, or is only marked changed when solid', () => {
  const drifting = cardText({ ...base, id: 'drifting' }, ['acp/raw.ts']);
  expect(drifting).toContain('May be fixed');
  expect(drifting).toContain('The code may have changed since the last review');
  act(() => document.querySelector<HTMLButtonElement>('[data-pattern-id="drifting"] section button')!.click());
  expect(pendingLeadDraft('p1')).toContain('first check whether this is already fixed');
  setPendingLeadDraft('p1', null);
  const solid = cardText({ ...base, id: 'solid', status: 'good', driftCount: 0, driftingFiles: [] }, ['acp/session.ts']);
  expect(solid).toContain('Changed');
  expect(solid).not.toContain('May be fixed');
  expect(cardText({ ...base, id: 'untouched' }, ['other.ts'])).not.toContain('May be fixed');
});

test('a pattern with no exceptions on record offers the fix without an empty Exceptions heading', () => {
  const bare: ArchitecturePattern = { ...base, id: 'bare', status: 'rethink', driftCount: 0, driftingFiles: [] };
  const text = cardText(bare, ['acp/session.ts']);
  expect(text).not.toContain('Exceptions');
  expect(text).toContain('Fix with Lead');
  expect(text).toContain('The code may have changed since the last review');
  expect(cardText({ ...bare, id: 'noted', driftNote: 'Each CLI differs.' })).toContain('ExceptionsEach CLI differs.');
});

test('the subtitle stays above the filters, even with no patterns yet', () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  act(() => root.render(<PatternsTab projectId="p1" patterns={[]} />));
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  expect(host.textContent).toContain('See how the code is organised, where it follows the same rules and where it differs.');
});

test('every path on a card opens that file', () => {
  const onOpenFile = vi.fn();
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const pattern: ArchitecturePattern = { ...base, interfaceFiles: ['acp/dialect.ts'], implementations: ['acp/claude.ts'] };
  act(() => root.render(<PatternsTab projectId="p1" patterns={[pattern]} onOpenFile={onOpenFile} />));
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  act(() => host.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!.click());
  act(() => host.querySelectorAll<HTMLButtonElement>('[data-open-path]').forEach((link) => link.click()));
  expect(onOpenFile.mock.calls.map(([path]) => path)).toEqual(['acp/dialect.ts', 'acp/claude.ts', 'acp/raw.ts']);
});
