// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test } from 'vitest';
import { PatternsTab } from './PatternsTab';
import type { ArchitecturePattern } from './tone';

const cleanups: (() => void)[] = [];
beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
});
afterEach(() => cleanups.splice(0).forEach((done) => done()));

function cardText(pattern: ArchitecturePattern): string {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  act(() => root.render(<PatternsTab projectId="p1" patterns={[pattern]} />));
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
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
  expect(text).toContain('Driftacp/raw.ts');
});

test('an older snapshot without the new fields renders as before', () => {
  const text = cardText(base);
  expect(text).toContain('Ruleacp/session.ts');
  expect(text).not.toContain('Implementations');
});
