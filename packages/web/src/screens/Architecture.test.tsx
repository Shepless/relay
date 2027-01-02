// @vitest-environment jsdom
import {
  architectureAuditReadOutputFor,
  type ArchifyDiagramView,
  type ArchifyExplainer,
  type ArchifyFinding,
  type ArchitectureAuditReadInput,
  type ArchitectureAuditReadOutput,
  type AuditHead,
} from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi, describe } from 'vitest';
import { pendingLeadDraft, setPendingLeadDraft } from '../components/lead-draft-handoff';
import { TransportProvider } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import { Architecture } from './Architecture';
import { PathLink } from '../components/architecture/PathLink';

const SHA = '1'.repeat(40);
const SNAP = 'a'.repeat(64);
const NOW = Date.UTC(2027, 0, 1);
const UNKNOWN_COV = { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 } as const;
const HEAD: AuditHead = {
  snapshot: SNAP, rev: 1, asOf: NOW, nextExpiry: null,
  enabled: true, afterMilestone: false, configRev: 1, upgradeNotice: null,
  budget: { seconds: 600, inputBytes: 1_000_000, outputBytes: 256_000 },
  branch: 'main', commitSha: SHA, currentTarget: null, stale: null,
  mapRunId: 'run-1', scannedAt: NOW, lastCompleteRunId: 'run-1',
  ownersConfigured: true, ownersRev: 1, ownerBase: SHA,
  counts: { issues: 2, boundaryBreaks: 0, uncoveredFolders: 0 },
  needsRecheck: 0,
  coverage: {
    inventory: UNKNOWN_COV, references: UNKNOWN_COV, rules: UNKNOWN_COV,
    folders: UNKNOWN_COV, docs: UNKNOWN_COV, history: UNKNOWN_COV,
  },
  progress: null,
};

const OVERVIEW_DIAGRAM: ArchifyDiagramView = {
  status: 'ready',
  scannedAt: NOW,
  commitSha: SHA,
  scanMs: 120,
  language: 'typescript',
  error: null,
  scopeId: null,
  focusId: null,
  stats: {
    files: 140,
    modules: 12,
    edges: 18,
    findings: 2,
    cycles: 1,
    hubs: 0,
    hotspots: 1,
    internalLeaks: 0,
    undrawnDeps: 0,
    boundaryViolations: 0,
    uncoveredFolders: 0,
  },
  viewBox: [960, 520],
  enclosures: [{ id: 'layer-core', label: 'Logic / Core', kind: 'layer', x: 20, y: 20, width: 920, height: 220, memberIds: ['pkg-engine', 'pkg-storage'], titleRect: null }],
  boxes: [
    {
      id: 'pkg-engine',
      label: 'Engine',
      sublabel: '24 modules · 100 files',
      kind: 'backend',
      layer: 'Logic / Core',
      x: 60,
      y: 70,
      width: 240,
      height: 84,
      path: 'packages/engine/src',
      fileCount: 100,
      loc: 4200,
      fanIn: 1,
      fanOut: 2,
      childCount: 2,
      uncovered: false,
      ownerId: 'engine',
      ownerJob: 'Runs builds',
      files: ['packages/engine/src/delivery/fsm.ts'],
      findingsCount: 1,
      cycleCount: 1,
      hubCount: 0,
      hotspotCount: 0,
      leakCount: 0,
      boundaryCount: 0,
      undrawnCount: 0,
    },
    {
      id: 'pkg-storage',
      label: 'Storage',
      sublabel: '5 modules · 40 files',
      kind: 'database',
      layer: 'Storage / Data',
      x: 420,
      y: 70,
      width: 240,
      height: 84,
      path: 'packages/storage/src',
      fileCount: 40,
      loc: 1500,
      fanIn: 3,
      fanOut: 0,
      childCount: 0,
      uncovered: true,
      ownerId: null,
      ownerJob: null,
      files: ['packages/storage/src/db.ts'],
      findingsCount: 1,
      cycleCount: 0,
      hubCount: 0,
      hotspotCount: 1,
      leakCount: 0,
      boundaryCount: 0,
      undrawnCount: 0,
    },
  ],
  routes: [{
    id: 'edge-1',
    from: 'pkg-engine',
    to: 'pkg-storage',
    label: 'reads SQLite',
    kind: 'dependency',
    weight: 5,
    points: [[300, 112], [420, 112]],
    labelRect: null,
    evidence: [{ file: 'packages/engine/src/service.ts', line: 12, to: 'packages/storage/src/db.ts' }],
  }],
  suggestedQuestions: [],
};

const ENGINE_SCOPED_DIAGRAM: ArchifyDiagramView = {
  ...OVERVIEW_DIAGRAM,
  scopeId: 'pkg-engine',
  stats: { ...OVERVIEW_DIAGRAM.stats, modules: 2, findings: 1, cycles: 1, hotspots: 0 },
  boxes: [{
    ...OVERVIEW_DIAGRAM.boxes[0]!,
    id: 'mod-delivery',
    label: 'Delivery',
    sublabel: '12 files',
    path: 'packages/engine/src/delivery',
    fileCount: 12,
    childCount: 0,
  }],
  routes: [],
};

const CROWDED_DIAGRAM: ArchifyDiagramView = {
  ...OVERVIEW_DIAGRAM,
  stats: { ...OVERVIEW_DIAGRAM.stats, areas: 3, hiddenAreas: 1, undrawnDeps: 2 },
  otherAreas: [{ id: 'pkg-docs', label: 'Docs', fileCount: 3 }],
};

const DOCS_FOCUSED_DIAGRAM: ArchifyDiagramView = {
  ...CROWDED_DIAGRAM,
  focusId: 'pkg-docs',
  boxes: [{ ...OVERVIEW_DIAGRAM.boxes[1]!, id: 'pkg-docs', label: 'Docs', path: 'packages/docs', fileCount: 3 }, OVERVIEW_DIAGRAM.boxes[0]!],
  routes: [],
  otherAreas: [{ id: 'pkg-storage', label: 'Storage', fileCount: 40 }],
};

const CYCLE_FINDING: ArchifyFinding = {
  id: 'cycle-1',
  code: 'CYCLE-001',
  category: 'cycle',
  severity: 'warning',
  title: 'Circular dependency in delivery',
  summary: 'Two delivery modules import each other.',
  howToFix: 'Extract shared types into a lower module.',
  status: 'open',
  ignoreReason: null,
  expiresAt: null,
  boxIds: ['pkg-engine', 'mod-delivery'],
  edgeIds: [],
  where: [{ file: 'packages/engine/src/delivery/fsm.ts', line: 42, snippet: 'import { merge } from "./merge";' }],
  proposal: null,
};

const HOTSPOT_FINDING: ArchifyFinding = {
  id: 'hotspot-1',
  code: 'COMPLEX-001',
  category: 'hotspot',
  severity: 'info',
  title: 'Complex function: openDb',
  summary: 'High branching inside openDb.',
  howToFix: 'Split migration setup into helper functions.',
  status: 'open',
  ignoreReason: null,
  expiresAt: null,
  boxIds: ['pkg-storage'],
  edgeIds: [],
  where: [{ file: 'packages/storage/src/db.ts', line: 18, snippet: 'export function openDb() {' }],
  proposal: null,
};

function makeAnswer(question: string, conclusion: string, followUp?: { label: string; question: string }): ArchifyExplainer {
  return {
    question,
    conclusion,
    bullets: [{
      text: 'Engine persists delivery state through Storage.',
      citations: [{ file: 'packages/engine/src/delivery/fsm.ts', line: 42 }],
    }],
    diagram: {
      kind: 'architecture',
      viewBox: [640, 260],
      enclosures: [],
      nodes: [{ id: 'a', label: 'Engine', sublabel: 'Core', kind: 'backend', x: 40, y: 60, width: 180, height: 70 }],
      edges: [],
    },
    steps: [{
      id: 'step-1',
      index: 1,
      title: 'Start delivery transition',
      detail: 'The state machine writes transitions atomically.',
      highlightIds: ['a'],
      highlightEdgeIds: [],
      citation: { file: 'packages/engine/src/delivery/fsm.ts', line: 42, snippet: 'import { merge } from "./merge";' },
    }],
    comparison: null,
    caveats: [],
    followUps: followUp ? [followUp] : [],
    leadFixDraft: 'Review delivery transition handling in packages/engine/src/delivery/fsm.ts.',
  };
}

const cleanups: (() => void)[] = [];

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  cleanups.splice(0).forEach((done) => done());
  window.location.hash = '';
  setPendingLeadDraft('p1', null);
});

async function flush(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

interface HarnessOptions {
  readonly enabled?: boolean;
  readonly architectureModel?: { readonly runner: string; readonly model: string; readonly effort?: string } | null;
  readonly failModelSave?: boolean;
  readonly overview?: ArchifyDiagramView;
  readonly explainResponder?: (question: string) => Promise<ArchifyExplainer>;
}

function makeHarness(opts: HarnessOptions = {}) {
  const reads: ArchitectureAuditReadInput[] = [];
  const acts: Record<string, unknown>[] = [];
  const diffs: Record<string, unknown>[] = [];
  let head: AuditHead = { ...HEAD, enabled: opts.enabled ?? true };
  const findingsState = new Map<string, ArchifyFinding>([
    [CYCLE_FINDING.id, { ...CYCLE_FINDING }],
    [HOTSPOT_FINDING.id, { ...HOTSPOT_FINDING }],
  ]);

  const handleFindingDecision = (params: Record<string, unknown>) => {
    const id = String(params.findingId);
    const current = findingsState.get(id);
    if (params.op === 'ignore_finding') {
      const expiresAt = params.expiresOn ? Date.parse(`${String(params.expiresOn)}T00:00:00Z`) : null;
      if (current) findingsState.set(id, { ...current, status: 'ignored', ignoreReason: String(params.reason ?? ''), expiresAt });
      return { op: 'ignore_finding', head, result: { findingId: id, status: 'ignored', ignoreReason: String(params.reason ?? ''), expiresAt } };
    }
    if (current) findingsState.set(id, { ...current, status: 'open', ignoreReason: null, expiresAt: null });
    return { op: 'reopen_finding', head, result: { findingId: id, status: 'open', ignoreReason: null, expiresAt: null } };
  };

  const handleAct = async (params: Record<string, unknown>) => {
    acts.push(params);
    if (params.op === 'configure') {
      head = { ...head, enabled: Boolean(params.enabled), configRev: head.configRev + 1 };
      return { op: 'configure', head, result: { configRev: head.configRev } };
    }
    if (params.op === 'run') return { op: 'run', head, result: { runId: 'run-2', state: 'scanning', joined: false } };
    if (params.op === 'scan_static') {
      return { op: 'scan_static', head, result: { status: 'ready', scannedAt: NOW, scanMs: 120, modules: 12, findings: findingsState.size } };
    }
    if (params.op === 'explain') {
      const q = String(params.question);
      const answer = opts.explainResponder ? await opts.explainResponder(q) : makeAnswer(q, 'Engine coordinates delivery workflows and stores state in Storage.');
      return { op: 'explain', head, result: answer };
    }
    if (params.op === 'ignore_finding' || params.op === 'reopen_finding') return handleFindingDecision(params);
    return { ok: true, head };
  };

  const handleRead = async (input: ArchitectureAuditReadInput) => {
    reads.push(input);
    let out: ArchitectureAuditReadOutput;
    if (input.op === 'diagram') {
      const diag = !head.enabled
        ? { ...OVERVIEW_DIAGRAM, status: 'empty' as const, boxes: [], routes: [] }
        : input.scopeId === 'pkg-engine' ? ENGINE_SCOPED_DIAGRAM
          : input.focusId === 'pkg-docs' ? DOCS_FOCUSED_DIAGRAM : opts.overview ?? OVERVIEW_DIAGRAM;
      out = { op: 'diagram', head, data: diag };
    } else if (input.op === 'findings') {
      const list = [...findingsState.values()].filter((f) => {
        if (input.status && f.status !== input.status) return false;
        if (input.category && input.category !== 'all' && f.category !== input.category) return false;
        if (input.scopeId && !f.boxIds.includes(input.scopeId)) return false;
        if (input.targetKind === 'box' && input.targetId && !f.boxIds.includes(input.targetId)) return false;
        return true;
      });
      out = { op: 'findings', head, data: { items: list, total: list.length, nextCursor: null } };
    } else {
      throw new Error(`unexpected architecture.get op ${input.op}`);
    }
    return architectureAuditReadOutputFor(input).parse(out);
  };

  const socket = {
    call: vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'global.settings.get') {
        return { settings: { leadDefault: { runner: 'claude', model: 'sonnet', effort: 'medium' }, architectureModel: opts.architectureModel ?? null } };
      }
      if (method === 'global.settings.set') {
        acts.push({ method, ...params });
        if (opts.failModelSave) throw new Error('Save failed');
        return { ok: true };
      }
      if (method === 'git.diff') {
        diffs.push(params);
        return { path: params.path, content: Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n'), truncated: false, size: 400 };
      }
      if (method === 'architecture.act') return handleAct(params);
      if (method === 'architecture.get') return handleRead(params as ArchitectureAuditReadInput);
      throw new Error(`unexpected ${method}`);
    }),
    subscribe: vi.fn(() => () => {}),
    subscribeView: vi.fn(() => 'v1'),
    unsubscribeView: vi.fn(),
    retryView: vi.fn(),
    views: { get: () => ({}), subscribe: () => () => {} },
    connection: { get: () => 'open', subscribe: () => () => {} },
    onState: vi.fn((fn: (s: string) => void) => { fn('open'); return () => {}; }),
    state: 'open',
  } as unknown as RelaySocket;

  window.location.hash = '#/p/p1/architecture?mode=architecture';
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(
      <TransportProvider socket={socket}>
        <Architecture projectId="p1" />
      </TransportProvider>,
    );
  });
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return { host, reads, acts, diffs };
}

test('respects disabled architecture setting without auto-scanning and lets owner enable explicitly', async () => {
  const { host, acts } = makeHarness({ enabled: false });
  await flush();

  expect(host.textContent).toContain('System Architecture is turned off');
  expect(acts.some((a) => a.op === 'scan_static')).toBe(false);

  const enableBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Enable architecture'));
  expect(enableBtn).toBeTruthy();
  await act(async () => { enableBtn!.click(); });
  await flush();

  expect(acts.some((a) => a.op === 'configure' && a.enabled === true)).toBe(true);
  expect(acts.some((a) => a.op === 'scan_static')).toBe(true);
});

test('renders overview map, header Rescan/Manage modules, model reset, and drills down with scoped findings', async () => {
  const { host, reads, acts } = makeHarness({
    architectureModel: { runner: 'codex', model: 'gpt-5', effort: 'high' },
  });
  await flush();

  expect(host.textContent).toContain('System overview');
  expect(host.textContent).toContain('Code findings');
  expect(host.textContent).toContain('Circular dependency in delivery');
  expect(host.textContent).toContain('Complex function: openDb');

  // Reset architecture model override back to host default
  const resetModelBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Reset to default model"]');
  expect(resetModelBtn).toBeTruthy();
  await act(async () => { resetModelBtn!.click(); });
  await flush();
  expect(acts.some((a) => a.method === 'global.settings.set' && (a.changes as { architectureModel: unknown }).architectureModel === null)).toBe(true);

  // Rescan lives in PageHeader and launches a full unified run (`op: 'run'`)
  const rescanBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Rescan');
  expect(rescanBtn).toBeTruthy();
  await act(async () => { rescanBtn!.click(); });
  await flush();
  expect(acts.some((a) => a.op === 'run')).toBe(true);

  // Select Engine box -> View modules -> scoped diagram + scoped findings
  const engineBox = Array.from(host.querySelectorAll('button[aria-pressed]')).find((b) => b.textContent?.includes('Engine'));
  expect(engineBox).toBeTruthy();
  await act(async () => { (engineBox as HTMLButtonElement).click(); });
  await flush();

  const openInside = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('View modules'));
  expect(openInside).toBeTruthy();
  await act(async () => { openInside!.click(); });
  await flush();

  expect(reads.some((r) => r.op === 'diagram' && r.scopeId === 'pkg-engine')).toBe(true);
  expect(reads.some((r) => r.op === 'findings' && r.scopeId === 'pkg-engine')).toBe(true);
  expect(host.textContent).toContain('Engine findings');
  expect(host.textContent).toContain('Circular dependency in delivery');
  expect(host.textContent).not.toContain('Complex function: openDb');

  // Breadcrumb back to System overview restores global findings
  const backOverview = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('System overview'));
  expect(backOverview).toBeTruthy();
  await act(async () => { backOverview!.click(); });
  await flush();
  expect(host.textContent).toContain('Code findings');
  expect(host.textContent).toContain('Complex function: openDb');

  // Manage modules routes to settings?tab=standards
  const manageModules = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Manage modules'));
  expect(manageModules).toBeTruthy();
  await act(async () => { manageModules!.click(); });
  expect(window.location.hash).toBe('#/p/p1/settings?tab=standards');
});

test('says how much of a large project the map shows, and opens a package left off it', async () => {
  const { host, reads } = makeHarness({ overview: CROWDED_DIAGRAM });
  await flush();
  expect(host.textContent).toContain('2 of 3 packages shown');
  expect(host.textContent).toContain('1 of 3 dependencies shown');
  expect(host.textContent).toContain('1 more package not on the map');

  const docs = host.querySelector<HTMLButtonElement>('[aria-label="More packages"] button');
  expect(docs?.textContent).toContain('Docs');
  await act(async () => { docs!.click(); });
  await flush();
  expect(reads.some((r) => r.op === 'diagram' && r.focusId === 'pkg-docs')).toBe(true);
  expect(host.querySelector('button[aria-pressed="true"]')?.textContent).toContain('Docs');
  expect(host.textContent).toContain('Only Docs');
  expect(host.textContent).toContain('packages/docs');
});

test('supports ignoring a finding forever, reopening it, and opening citations in the code slide-over', async () => {
  const { host, acts, diffs } = makeHarness();
  await flush();

  const findingBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Circular dependency in delivery'));
  expect(findingBtn).toBeTruthy();
  await act(async () => { findingBtn!.click(); });
  await flush();

  const fileBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('packages/engine/src/delivery/fsm.ts:42'));
  expect(fileBtn).toBeTruthy();
  await act(async () => { fileBtn!.click(); });
  await flush();
  expect(diffs.some((d) => d.path === 'packages/engine/src/delivery/fsm.ts')).toBe(true);
  expect(window.location.hash).toBe('#/p/p1/architecture?mode=architecture');

  const closeDrawer = host.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
  if (closeDrawer) {
    await act(async () => { closeDrawer.click(); });
    await flush();
  }

  const summary = host.querySelector('details > summary');
  expect(summary).toBeTruthy();
  await act(async () => { (summary as HTMLElement).click(); });
  const foreverBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Forever');
  expect(foreverBtn).toBeTruthy();
  await act(async () => { foreverBtn!.click(); });

  const reasonInput = host.querySelector('textarea')!;
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setValue.call(reasonInput, 'Intentional state machine coupling');
    reasonInput.dispatchEvent(new Event('input', { bubbles: true }));
    reasonInput.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();

  const submitIgnore = Array.from(host.querySelectorAll<HTMLButtonElement>('button[type="submit"]')).find((b) => b.textContent?.includes('Ignore forever'));
  expect(submitIgnore).toBeTruthy();
  await act(async () => { submitIgnore!.click(); });
  await flush();

  expect(acts.some((a) => a.op === 'ignore_finding' && a.findingId === 'cycle-1' && a.expiresOn === null)).toBe(true);

  const ignoredTab = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Ignored');
  expect(ignoredTab).toBeTruthy();
  await act(async () => { ignoredTab!.click(); });
  await flush();

  const ignoredRow = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Circular dependency in delivery'));
  expect(ignoredRow).toBeTruthy();
  await act(async () => { ignoredRow!.click(); });
  await flush();

  expect(host.textContent).toContain('Ignored forever');
  const reopenBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Reopen finding'));
  expect(reopenBtn).toBeTruthy();
  await act(async () => { reopenBtn!.click(); });
  await flush();
  expect(acts.some((a) => a.op === 'reopen_finding' && a.findingId === 'cycle-1')).toBe(true);

  const openTab = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Open');
  expect(openTab).toBeTruthy();
  await act(async () => { openTab!.click(); });
  await flush();
  const reopenedRow = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Circular dependency in delivery'));
  expect(reopenedRow).toBeTruthy();
  await act(async () => { reopenedRow!.click(); });
  await flush();
  const askLeadBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Ask Lead to fix'));
  expect(askLeadBtn).toBeTruthy();
  await act(async () => { askLeadBtn!.click(); });
  expect(pendingLeadDraft('p1')).toContain('Circular dependency in delivery');
});

test('shows Explainer skeleton while loading and preserves conversation history across follow-ups via architecture.act', async () => {
  let resolveFirst!: (a: ArchifyExplainer) => void;
  const firstPromise = new Promise<ArchifyExplainer>((r) => { resolveFirst = r; });
  const { host, acts } = makeHarness({
    explainResponder: (q) => {
      if (q.includes('How does delivery work?')) return firstPromise;
      return Promise.resolve(makeAnswer(q, 'Storage commits each transition inside BEGIN IMMEDIATE.'));
    },
  });
  await flush();

  const input = host.querySelector<HTMLInputElement>('input[aria-label="Ask about this architecture"]')!;
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(input, 'How does delivery work?');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const askBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button[type="submit"]')).find((b) => b.textContent?.trim() === 'Ask')!;
  await act(async () => { askBtn.click(); });
  await flush(2);

  expect(host.textContent).toContain('Building diagram');
  expect(host.textContent).toContain('How does delivery work?');

  await act(async () => {
    resolveFirst(makeAnswer(
      'How does delivery work?',
      'Engine coordinates delivery workflows and stores state in Storage.',
      { label: 'How are transitions persisted?', question: 'How are transitions persisted in SQLite?' },
    ));
  });
  await flush();
  expect(host.textContent).toContain('Engine coordinates delivery workflows');
  expect(acts.some((a) => a.op === 'explain' && a.question === 'How does delivery work?')).toBe(true);

  const followUpBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('How are transitions persisted?'))!;
  await act(async () => { followUpBtn.click(); });
  await flush();
  expect(host.textContent).toContain('Storage commits each transition inside BEGIN IMMEDIATE.');

  const prevBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Previous answer"]')!;
  expect(prevBtn.disabled).toBe(false);
  await act(async () => { prevBtn.click(); });
  await flush();
  expect(host.textContent).toContain('Engine coordinates delivery workflows');

  const nextBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Next answer"]')!;
  expect(nextBtn.disabled).toBe(false);
  await act(async () => { nextBtn.click(); });
  await flush();
  expect(host.textContent).toContain('Storage commits each transition inside BEGIN IMMEDIATE.');
});

test('a follow-up that fails stays in the conversation with the question, the reason and a working retry', async () => {
  let fail = true;
  const { host, acts } = makeHarness({
    explainResponder: async (q) => {
      if (q !== 'How are transitions persisted in SQLite?') {
        return makeAnswer(q, 'Engine coordinates delivery workflows.', { label: 'How are transitions persisted?', question: 'How are transitions persisted in SQLite?' });
      }
      if (fail) throw new Error('socket hung up');
      return makeAnswer(q, 'Storage commits each transition at once.');
    },
  });
  await flush();
  const button = (label: string) => Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes(label))!;
  const input = host.querySelector<HTMLInputElement>('input[aria-label="Ask about this architecture"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'How does delivery work?');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { button('Ask').closest('form')!.requestSubmit(); });
  await flush();
  await act(async () => { button('How are transitions persisted?').click(); });
  await flush();

  const failed = () => host.querySelector('section[aria-label="Question without an answer"]');
  expect(host.textContent).toContain('Engine coordinates delivery workflows.');
  expect(failed()?.textContent).toContain('How are transitions persisted in SQLite?');
  expect(failed()?.textContent).toContain('Relay couldn’t do that');

  fail = false;
  const retry = Array.from(failed()!.querySelectorAll('button')).find((b) => /try again|retry/i.test(b.textContent ?? ''));
  expect(retry).toBeTruthy();
  await act(async () => { retry!.click(); });
  await flush();
  expect(acts.filter((a) => a.op === 'explain' && a.question === 'How are transitions persisted in SQLite?')).toHaveLength(2);
  expect(failed()).toBeNull();
  expect(host.textContent).toContain('Engine coordinates delivery workflows.');
  expect(host.textContent).toContain('Storage commits each transition at once.');
});

test('a paused review offers both Resume and Start fresh, in the progress strip and the header', async () => {
  const { host, acts } = makeHarness({
    overview: {
      ...OVERVIEW_DIAGRAM,
      stage2: { state: 'paused', runId: 'run-1', phase: 'modules', done: 1, total: 4, error: null },
    },
  });
  await flush();

  const click = async (scope: ParentNode, label: string) => {
    const found = Array.from(scope.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);
    expect(found, label).toBeTruthy();
    await act(async () => { found!.click(); });
    await flush();
  };
  const strip = host.querySelector('[aria-label="Architecture scan progress"]')!;
  await click(strip, 'Resume');
  await click(strip, 'Start fresh');
  expect(acts.map((a) => a.op)).toEqual(['resume_enrich', 'run']);

  const outsideStrip = { querySelectorAll: () => Array.from(host.querySelectorAll('button')).filter((b) => !strip.contains(b)) } as unknown as ParentNode;
  await click(outsideStrip, 'Resume scan');
  await click(outsideStrip, 'Start fresh');
  expect(acts.map((a) => a.op)).toEqual(['resume_enrich', 'run', 'resume_enrich', 'run']);
});

describe('PathLink', () => {
  const cleanups: (() => void)[] = [];
  beforeAll(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  });
  afterEach(() => cleanups.splice(0).forEach((done) => done()));

  test('PathLink opens the target file and optional line number', () => {
    const onOpen = vi.fn();
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    cleanups.push(() => { act(() => root.unmount()); host.remove(); });
    act(() => root.render(
      <>
        <PathLink path="src/app.ts" line={42} onOpen={onOpen} />
        <PathLink path="src/lib" label="lib folder" onOpen={onOpen} />
      </>,
    ));
    act(() => host.querySelectorAll<HTMLButtonElement>('[data-open-path]').forEach((link) => link.click()));
    expect(onOpen.mock.calls).toEqual([['src/app.ts', 42], ['src/lib', undefined]]);
  });
});
