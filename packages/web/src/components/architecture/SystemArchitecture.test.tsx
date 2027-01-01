// @vitest-environment jsdom
import type { AuditCitation, AuditConcern, AuditEdge, AuditHead, AuditIssueDetail, AuditIssueRow, AuditLayer, AuditLayout, AuditModule, AuditProgress } from '@relay-v3/contract';
import { act, useState, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { ArchitectureReviewCard } from '../ArchitectureReviewCard';
import { AuditSummary } from './AuditSummary';
import { ConcernStrip } from './ConcernStrip';
import { FindingDetail } from './FindingDetail';
import { MapViewport } from './MapViewport';

// The audit contract examples, with a second route and an uncovered folder.
const id = 'a'.repeat(64);
const other = 'b'.repeat(64);
const snapshot = 'c'.repeat(64);
const commitSha = 'd'.repeat(40);
const runId = 'review-2';
const page = <T,>(...items: T[]) => ({ items, total: items.length, nextCursor: null });
const coverage = { state: 'partial', checked: 1, total: null, unresolved: 1, excluded: 0 } as const;
const progress: AuditProgress = {
  runId, rev: 5, source: 'manual', state: 'paused', startedAt: 123, commitSha: other, checkedAreas: 14, totalAreas: 18,
  checkedFiles: 3, totalFiles: 4, completedChunks: 1, remainingChunks: null, starts: 1, inputBytes: 40, outputBytes: 30,
  interval: { deadline: null, inputRemaining: 15, outputRemaining: 80 }, usage: { input: 4, output: 6, reasoning: null },
  route: { runner: 'codex', model: 'review' }, reason: 'interrupted', message: 'Review interrupted.', canResume: true, mayHaveSpent: true,
};
const head: AuditHead = {
  snapshot, rev: 7, asOf: Date.UTC(2026, 11, 31), nextExpiry: null, enabled: true, afterMilestone: false, configRev: 3, upgradeNotice: null,
  budget: { seconds: 300, inputBytes: 1048576, outputBytes: 262144 }, branch: 'main', mapRunId: 'review-1', commitSha,
  scannedAt: 100, lastCompleteRunId: null, ownersConfigured: true, ownersRev: 1, ownerBase: commitSha,
  currentTarget: { branch: 'main', commitSha: other, checkedAt: 130 }, stale: true,
  counts: { issues: 1, boundaryBreaks: null, uncoveredFolders: null }, needsRecheck: 1, progress,
  coverage: { inventory: coverage, references: coverage, rules: coverage, folders: coverage, docs: coverage, history: coverage },
};
const layers: AuditLayer[] = (['interface', 'core', 'data', 'external', 'unknown'] as const).map((key, order) => ({
  id: key, label: ['UI / Interface', 'Logic / Core', 'Storage / Data', 'Infrastructure / External', 'Unclassified'][order]!,
  order, moduleCount: order < 2 ? 1 : 0,
}));
const overlay = { issueCount: 1, issueIds: page(id), boundaryBreakCount: 1, pureViolationCount: null };
const node: AuditModule = {
  id, parentId: null, kind: 'owner', label: 'Reports', role: 'Build reports', roleSource: 'job', layerId: 'interface', order: 0,
  ownerIds: page('reports'), paths: page('ui/'), fileCount: 1, childCount: 0, uncovered: false, overlap: false, missingPath: false,
  coverage: { knownSyntax: 1, generic: 0, unread: 0, unresolved: 1 }, overlay,
};
const database = { ...node, id: 'f'.repeat(64), label: 'PostgreSQL', layerId: 'external' } satisfies AuditModule;
const edge: AuditEdge = {
  id: snapshot, fromId: id, toId: other, kind: 'bypass', label: 'Skips Orders', siteCount: 2, memberCount: 1,
  ruleId: id, actualTargetId: database.id, overlay,
};
const concern: AuditConcern = {
  id: other, label: 'Totals', responsibility: 'Calculate totals', state: 'split', explanation: 'Two rounding rules disagree.',
  ownerModuleIds: page(other), moduleIds: page(id, other), edgeIds: page(edge.id), checkedModules: 2, totalModules: 2, overlay,
};
const scope = { scopeId: null, focusId: id };
const layout: AuditLayout = {
  ...scope, layers, nodes: [node, { ...node, id: other, label: 'Orders', layerId: 'core', uncovered: true }, database],
  edges: [edge, { ...edge, id: 'e'.repeat(64), fromId: other, toId: id, actualTargetId: null, kind: 'pure', overlay: { ...overlay, boundaryBreakCount: 0, pureViolationCount: 1 } }],
  ports: [{ atId: id, direction: 'out', edgeCount: 3, drawnCount: 1, boundaryBreakCount: 2, pureViolationCount: null }],
  nodeTotal: 4, edgeTotal: 3, nextCursor: 'next',
};
const git: AuditCitation = {
  id, source: 'git', path: 'ui/reports.ts', commitSha, blob: other, docHash: null,
  startLine: 3, startColumn: 1, endLine: 3, endColumn: 15, snippet: 'round(amount);',
};
const issue = {
  id, title: 'Reports round totals twice', kind: 'Duplicate logic', status: 'open', needsRecheck: true, rev: 3, commitSha, expiresAt: null,
} satisfies AuditIssueRow;
const detail: AuditIssueDetail = {
  ...issue, problem: 'Reports disagree with orders.', where: page(git), howToFix: 'Use the order total.', verify: 'Compare both totals.',
  moduleIds: page(id, other), edgeIds: page(edge.id), concernIds: page(concern.id),
  details: { responsibility: 'Calculate totals', anchor: id, canonicalHome: 'Orders', preserve: 'Keep fractions.',
    counterEvidence: 'Exports already use Orders.', commitSha, reason: null, fixRef: null },
  proposal: { ownerId: null, job: 'Calculate totals', path: 'orders/', pattern: null, base: commitSha, ownersRev: 1 },
};

let cleanup: () => void;
function render(element: ReactElement) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const el = document.body.appendChild(document.createElement('div'));
  const root = createRoot(el);
  cleanup = () => { act(() => root.unmount()); el.remove(); };
  act(() => root.render(element));
  return el;
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function click(text: string) {
  const button = Array.from(document.querySelectorAll<HTMLElement>('button,summary')).find(b => b.textContent.includes(text));
  expect(button, text).toBeDefined();
  act(() => button!.click());
}

const actions = { onSelect: vi.fn(), onFocus: vi.fn(), onNext: vi.fn(), onPort: vi.fn() };
function mapScreen(phone: boolean) {
  vi.stubGlobal('matchMedia', () => ({ matches: phone, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(phone ? 390 : 1100);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(phone ? 390 : 1100);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, phone ? 390 : 1100, 300));
}

test.each([false, true])('select a directed break, a port and a module (phone %s)', phone => {
  mapScreen(phone);
  const el = render(<MapViewport {...actions} layout={layout} />);
  expect(el.querySelectorAll('polyline[marker-end]')).toHaveLength(2);
  expect(el.textContent).toContain('Wrong layer');
  click('Skips Orders');
  expect(actions.onSelect).toHaveBeenLastCalledWith({ type: 'edge', id: edge.id });
  click('Uncovered');
  expect(actions.onSelect).toHaveBeenLastCalledWith({ type: 'module', id: other });
  click('+2 more');
  expect(actions.onPort).toHaveBeenLastCalledWith(layout.ports[0]);
  click('Next map page');
  expect(actions.onNext).toHaveBeenLastCalledWith('next');
  if (phone) {
    click('Connections');
    expect(el.querySelector('details[open]')?.textContent).toContain('Reports → PostgreSQL · Skips Orders');
    click('Show all modules');
    expect(actions.onFocus).toHaveBeenCalledWith(null);
  } else {
    const toolbar = el.querySelector('[aria-label="Map controls"]')!;
    const zoomPercent = () => Number(toolbar.textContent.match(/([0-9]+)%/)![1]);
    const before = zoomPercent();
    const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -1000 });
    act(() => { el.querySelector('.react-flow')!.dispatchEvent(wheel); });
    expect(wheel.defaultPrevented).toBe(true);
    expect(zoomPercent()).toBeGreaterThan(before);
    expect(zoomPercent()).toBeLessThan(before * 1.15);
    click('Fit');
  }
});

test.each([false, true])('the destination and both violations remain distinct (phone %s)', phone => {
  mapScreen(phone);
  const bundle: AuditEdge = { ...edge, kind: 'bundle', actualTargetId: null, toId: database.id, label: 'Calls', memberCount: 2,
    overlay: { ...overlay, pureViolationCount: 1 } };
  const el = render(<MapViewport {...actions} layout={{ ...layout, edges: [bundle, { ...edge, id: other }] }} />);
  const captions = Array.from(el.querySelectorAll('button[aria-label]'), button => button.getAttribute('aria-label'));
  expect(captions).toContainEqual(expect.stringContaining('Reports → PostgreSQL · Boundary break · Wrong layer'));
  expect(captions).toContainEqual(expect.stringContaining('Reports → PostgreSQL · Skips Orders'));
  expect(el.textContent).not.toContain('Skips PostgreSQL');
  click('Boundary break · Wrong layer');
  expect(actions.onSelect).toHaveBeenCalledWith({ type: 'edge', id: bundle.id });
});

test.each([false, true])('lower focus, badge refresh and replacement page (phone %s)', async phone => {
  mapScreen(phone);
  const tall = { ...layout, focusId: phone ? null : database.id };
  function Pages() {
    const [current, setCurrent] = useState<AuditLayout>(tall);
    return <>
      <button onClick={() => setCurrent({ ...current, nodes: current.nodes.map(n => ({ ...n, overlay: { ...overlay, issueCount: 2 } })) })}>Refresh badges</button>
      <MapViewport {...actions} layout={current} selectedId={database.id}
        onFocus={focusId => setCurrent({ ...current, focusId })}
        onNext={() => setCurrent({ ...current, nodes: [database], edges: [], ports: [], nextCursor: null })} />
    </>;
  }
  const el = render(<Pages />);
  const scroll = () => el.querySelector('[aria-label="Layered diagram"]')!;
  const flow = () => el.querySelector<HTMLElement>('.react-flow__viewport')!;
  const position = () => phone ? scroll().scrollTop : -Number(flow().style.transform.match(/,\s*(-?[.0-9]+)px/)![1]);
  if (phone) click('Show connected modules');
  const focused = position();
  expect(focused).toBeGreaterThan(0);
  if (phone) {
    scroll().scrollTop = 200;
  } else {
    await act(async () => {
      el.querySelector('.react-flow')!.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -1000, clientY: 280 }));
    });
  }
  const moved = position();
  expect(moved).toBeGreaterThan(0);
  expect(moved).not.toBe(focused);
  click('Refresh badges');
  expect(position()).toBe(moved);
  click('Next map page');
  expect(el.textContent).not.toContain('Reports');
  expect(position()).toBeCloseTo(0);
});

test('a split concern keeps bypass evidence and highlights its linked modules and edge', () => {
  mapScreen(true);
  function Selection() {
    const [selected, select] = useState<AuditConcern | null>(null);
    return <>
      <ConcernStrip concerns={[concern]} selectedId={selected?.id ?? null} onSelect={select} />
      <MapViewport {...actions} layout={layout} concern={selected} />
    </>;
  }
  const el = render(<Selection />);
  const chip = el.querySelector('[aria-label="Shared concerns"] button')!;
  expect(chip.textContent).toContain('Split across 2 modules');
  expect(chip.textContent).toContain('Bypassed (1 break)');
  click('Bypassed');
  expect(chip.getAttribute('aria-pressed')).toBe('true');
  expect(el.textContent).toContain(concern.explanation);
  const linked = () => Array.from(el.querySelectorAll('[aria-description="Shared concern · Totals"]'), b => b.textContent);
  expect(linked()).toEqual(['Reports', 'Skips Orders', 'Orders'].map(text => expect.stringContaining(text)));
  click('Bypassed');
  expect(linked()).toEqual([]);
  expect(el.textContent).not.toContain(concern.explanation);
});

test('resume the paused run without replacing the saved map or treating unknown as zero', () => {
  const onWrite = vi.fn(), onSelect = vi.fn();
  const el = render(<AuditSummary head={head} onWrite={onWrite} onSelect={onSelect} onDismiss={vi.fn()} />);
  expect(el.textContent).toContain('Checked 14 of 18 areas');
  expect(el.textContent).toContain('Unknown');
  click('Boundary breaks');
  expect(onSelect).toHaveBeenCalledWith('boundaryBreaks');
  click('Resume');
  expect(onWrite).toHaveBeenCalledWith({ op: 'resume', runId, expectedRev: progress.rev });
});

test('zero counts are selectable and empty drawings do not invent modules', () => {
  const onSelect = vi.fn();
  const el = render(<>
    <AuditSummary head={{ ...head, counts: { issues: 0, boundaryBreaks: 0, uncoveredFolders: 0 }, needsRecheck: 0, progress: null }}
      onSelect={onSelect} onDismiss={vi.fn()} onWrite={vi.fn()} />
    <MapViewport {...actions} layout={{ ...layout, nodes: [], edges: [], ports: [], nextCursor: null }} />
  </>);
  expect(el.textContent).toContain('No modules to show');
  for (const label of ['0Issues', '0Boundary breaks', '0Uncovered folders']) click(label);
  expect(onSelect.mock.calls.flat()).toEqual(['issues', 'boundaryBreaks', 'uncoveredFolders']);
});

function enter(field: HTMLTextAreaElement | HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const finding = { head, onAskLead: vi.fn(), onProtect: vi.fn(), onEvidence: vi.fn(), onOpenFile: vi.fn(), onWrite: vi.fn() };
test.each([
  { paths: undefined, warning: 'The current file may differ.', line: undefined },
  { paths: [git.path], warning: 'This file has changed.', line: undefined },
  { paths: [], warning: null, line: git.startLine },
])('matching target opens only verified Source lines ($paths)', ({ paths, warning, line }) => {
  const el = render(<FindingDetail {...finding} issue={detail} head={{ ...head, stale: false }}
    {...(paths && { changedPaths: new Set(paths) })} />);
  if (warning) expect(el.textContent).toContain(warning);
  else expect(el.textContent).not.toContain('The lines below are from the check.');
  click(git.path);
  expect(finding.onOpenFile).toHaveBeenCalledWith(git.path, line);
});

test('pinned code survives a changed file and ignoring requires a reason and a future UTC midnight', () => {
  const el = render(<FindingDetail {...finding} issue={detail} changedPaths={new Set([git.path])} />);
  expect(Array.from(el.querySelectorAll('h3'), h => h.textContent)).toEqual(['The problem', 'Where it happens', 'How to fix it']);
  expect(el.querySelector('details')?.open).toBe(false);
  expect(el.textContent).toContain('This file has changed');
  expect(el.querySelector('pre')?.textContent).toBe(git.snippet);
  click(git.path);
  expect(finding.onOpenFile).toHaveBeenCalledWith(git.path, undefined);
  click('Ask Lead to fix');
  click('Protect this area');
  expect(finding.onAskLead).toHaveBeenCalledWith(detail);
  expect(finding.onProtect).toHaveBeenCalledWith(detail);
  click('Ignore for now');
  const date = el.querySelector<HTMLInputElement>('input[type=date]')!;
  const form = date.form!;
  enter(date, '2027-01-01');
  expect(form.querySelector('button')!.disabled).toBe(true);
  enter(form.querySelector('textarea')!, '  Waiting for new rates  ');
  enter(date, '2026-12-31');
  expect(form.querySelector('button')!.disabled).toBe(true);
  enter(date, '2027-01-01');
  expect(form.textContent).toContain('2027-01-01 at 00:00 UTC');
  click('Confirm ignore');
  expect(finding.onWrite).toHaveBeenCalledWith({ op: 'ignore', id, expected: { snapshot, status: 'open', rev: 3 },
    reason: 'Waiting for new rates', expiresOn: '2027-01-01' });
});

test('a previous decision can be reopened under More details', () => {
  const el = render(<FindingDetail {...finding} issue={{ ...detail, status: 'resolved' }} />);
  click('More details');
  expect(el.querySelector('details[open]')?.textContent).toContain(detail.details.counterEvidence);
  click('Reopen');
  expect(finding.onWrite).toHaveBeenCalledWith({ op: 'reopen', id, expected: { snapshot, status: 'resolved', rev: 3 } });
});

test('the first check is explicit and the upgrade message can be dismissed', () => {
  const onWrite = vi.fn(), onDismiss = vi.fn();
  const el = render(<AuditSummary head={{ ...head, mapRunId: null, progress: null, upgradeNotice: 'Automatic checks are off.' }}
    onWrite={onWrite} onSelect={vi.fn()} onDismiss={onDismiss} />);
  expect(el.textContent).toContain('Build the map and check the code');
  click('Dismiss');
  expect(onDismiss).toHaveBeenCalledOnce();
  expect(onWrite).not.toHaveBeenCalled();
  click('Run check');
  expect(onWrite).toHaveBeenCalledWith({ op: 'run', expectedRev: head.configRev });
});

test('marking a fix requires a reason and a complete commit ID', () => {
  const el = render(<FindingDetail {...finding} issue={detail} />);
  click('More details');
  click('Mark as fixed');
  const form = el.querySelector('form')!;
  enter(form.querySelector('textarea')!, 'Use one rounding rule');
  enter(form.querySelector('input')!, '123abc');
  expect(form.querySelector('button')!.disabled).toBe(true);
  enter(form.querySelector('input')!, other);
  click('Confirm fix');
  expect(finding.onWrite).toHaveBeenCalledWith({ op: 'resolve', id, expected: { snapshot, status: 'open', rev: 3 },
    reason: 'Use one rounding rule', fixRef: other });
});

test.each([
  ['isolation_unavailable', 'Sonnet or Opus'],
  ['model_unavailable', 'Open Subscriptions'],
] as const)('explains %s for the selected model before a route is available', (reason, guidance) => {
  const el = render(<AuditSummary head={{ ...head, progress: { ...progress, reason, route: null, model: 'Review model' } }}
    onWrite={vi.fn()} onSelect={vi.fn()} onDismiss={vi.fn()} />);
  expect(el.textContent).toContain('Review model');
  expect(el.textContent).toContain(guidance);
  expect(el.textContent).toContain('Change model');
  expect(el.textContent).toContain('Resume');
});

test('a failed check can be restarted with the current configuration', () => {
  const onWrite = vi.fn();
  const el = render(<AuditSummary head={{ ...head, progress: { ...progress, state: 'failed', canResume: false, reason: null } }}
    projectId="p1" onWrite={onWrite} onSelect={vi.fn()} onDismiss={vi.fn()} />);
  expect(el.textContent).toContain('Ask Lead to fix');
  click('Try again');
  expect(onWrite).toHaveBeenCalledWith({ op: 'run', expectedRev: head.configRev });
});

test('a model pause keeps its explanation while the head loads and resumes only with the live revision', () => {
  const onWrite = vi.fn();
  const paused = { ...progress, state: 'paused', reason: 'model_unavailable', model: 'Review model', route: null } as const;
  const review = { ...paused, label: 'Paused', endedAt: null };
  function Card() {
    const [loaded, setLoaded] = useState(false);
    return <ArchitectureReviewCard review={review} actions={{
      open: () => setLoaded(true),
      ...(loaded && { recovery: { head: { ...head, progress: paused }, onWrite } }),
    }} />;
  }
  const el = render(<Card />);
  const button = (label: string) => Array.from(el.querySelectorAll('button')).find(b => b.textContent === label);
  expect(el.textContent).toContain('Review model isn’t signed in or ready');
  expect(button('Resume')).toBeUndefined();
  act(() => button('Open Architecture')!.click());
  expect(el.textContent).toContain('Review model isn’t signed in or ready');
  act(() => button('Resume')!.click());
  expect(onWrite).toHaveBeenCalledWith({ op: 'resume', runId, expectedRev: progress.rev });
});
