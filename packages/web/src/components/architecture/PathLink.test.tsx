// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { IssuesTab } from './IssuesTab';
import { PartDetailsPanel } from './PartDetailsPanel';
import type { ArchitectureFinding, ArchitectureView, BlueprintRole } from './tone';

const cleanups: (() => void)[] = [];
beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
});
afterEach(() => cleanups.splice(0).forEach((done) => done()));

/** Renders, opens the technical details and clicks every path in turn. */
function clickPaths(element: ReactElement): void {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  act(() => root.render(element));
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  act(() => host.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!.click());
  act(() => host.querySelectorAll<HTMLButtonElement>('[data-open-path]').forEach((link) => link.click()));
}

const finding: ArchitectureFinding = {
  key: 'f1', kind: 'fragile', label: 'Fragile', severity: 'trouble', subject: 'Runner', path: 'acp/session.ts', partId: 'acp',
  why: 'A late reply is lost.', stats: '', actionLabel: 'Fix with Lead', linkedFiles: ['acp/session.ts', 'acp/raw.ts'],
  keptAsIs: false, quote: 'return ok;', quoteLine: 42, support: [{ path: 'acp/codex.ts', quote: 'return;', quoteLine: 7 }],
};
const view = {
  findings: [finding], parts: [{ id: 'acp', path: 'acp', fileCount: 3 }], patterns: [], commitSha: null, bugCount: 1, structureCount: 0,
} as unknown as ArchitectureView;

test('an issue opens its files at the quoted lines', () => {
  const onOpenFile = vi.fn();
  clickPaths(<IssuesTab projectId="p1" view={view} busyAction={false} onKeepAsIs={() => undefined} initialExpandedKey="f1" onOpenFile={onOpenFile} />);
  expect(onOpenFile.mock.calls).toEqual([['acp/session.ts', 42], ['acp/codex.ts', 7], ['acp/raw.ts', undefined]]);
});

test('part details open the folder, main areas and issue files', () => {
  const onOpenFile = vi.fn();
  const role: BlueprintRole = {
    id: 'runner', tierId: 't', kind: 'internal', optional: false, name: 'Runner', summary: '', paths: ['acp'], owns: [], staysOutOf: [],
    flowSteps: [], patternIds: [], troubleCount: 1, watchCount: 0, tone: 'trouble', statusLabel: '', partId: 'acp',
    subModules: [{ name: 'Dialects', path: 'acp/dialects', fileCount: 2 }, { name: 'Unplaced', fileCount: 1 }],
  };
  clickPaths(
    <PartDetailsPanel
      projectId="p1" view={view} data={{ tiers: [], roles: [role], flows: [] }} role={role} onOpenFile={onOpenFile}
      onSelectPart={() => undefined} onClose={() => undefined} onOpenPattern={() => undefined} onInspect={() => undefined}
    />,
  );
  expect(onOpenFile.mock.calls).toEqual([['acp', undefined], ['acp/dialects', undefined], ['acp/session.ts', 42]]);
});
