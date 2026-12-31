// @vitest-environment jsdom
import { architectureAuditReadOutputFor, type ArchitectureAuditReadInput, type ArchitectureAuditReadOutput, type AuditConcern, type AuditFact, type AuditHead, type AuditIssueDetail, type AuditIssueRow, type AuditLayout } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { useLocation } from '../layouts/nav';
import { TransportProvider } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import { pendingLeadDraft, setPendingLeadDraft } from '../components/lead-draft-handoff';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { Architecture } from './Architecture';
import { ProjectSettings } from './ProjectSettings';

const SNAP = 'a'.repeat(64);
const MOD_ID = 'b'.repeat(64);
const EDGE_ID = 'c'.repeat(64);
const CONCERN_ID = 'd'.repeat(64);
const ISSUE_ID = 'e'.repeat(64);
const SHA = '1'.repeat(40);
const BLOB = '2'.repeat(40);
const CITE_ID = '3'.repeat(64);
const ANCHOR_ID = '4'.repeat(64);

const LAYERS = [
  { id: 'interface', label: 'UI / Interface', order: 0, moduleCount: 0 },
  { id: 'core', label: 'Logic / Core', order: 1, moduleCount: 1 },
  { id: 'data', label: 'Storage / Data', order: 2, moduleCount: 0 },
  { id: 'external', label: 'Infrastructure / External', order: 3, moduleCount: 0 },
  { id: 'unknown', label: 'Unclassified', order: 4, moduleCount: 0 },
] as const;

const emptyPage = <T,>(items: readonly T[] = []) => ({ items, total: items.length, nextCursor: null });
const UNKNOWN_COV = { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 } as const;

function makeHead(overrides: Partial<AuditHead> = {}): AuditHead {
  return {
    snapshot: SNAP, rev: 1, asOf: 1_000_000, nextExpiry: null,
    enabled: true, afterMilestone: false, configRev: 1, upgradeNotice: null,
    budget: { seconds: 600, inputBytes: 1_000_000, outputBytes: 256_000 },
    branch: 'main', commitSha: SHA, currentTarget: null, stale: null,
    mapRunId: 'run-1', scannedAt: 900_000, lastCompleteRunId: 'run-1',
    ownersConfigured: true, ownersRev: 1, ownerBase: SHA,
    counts: { issues: 1, boundaryBreaks: 1, uncoveredFolders: 0 },
    needsRecheck: 0,
    coverage: {
      inventory: UNKNOWN_COV, references: UNKNOWN_COV, rules: UNKNOWN_COV,
      folders: UNKNOWN_COV, docs: UNKNOWN_COV, history: UNKNOWN_COV,
    },
    progress: null,
    ...overrides,
  };
}

const SAMPLE_MAP: AuditLayout = {
  scopeId: null,
  focusId: null,
  layers: LAYERS,
  nodes: [{
    id: MOD_ID, parentId: null, kind: 'owner', label: 'Core Engine', role: 'Runs builds', roleSource: 'job',
    layerId: 'core', order: 0, ownerIds: emptyPage(['core']), paths: emptyPage(['packages/engine/src']),
    fileCount: 10, childCount: 0,
    coverage: { knownSyntax: 10, generic: 0, unread: 0, unresolved: 0 },
    uncovered: false, overlap: false, missingPath: false,
    overlay: { issueCount: 1, issueIds: emptyPage([ISSUE_ID]), boundaryBreakCount: 1, pureViolationCount: 0 },
  }],
  edges: [{
    id: EDGE_ID, fromId: MOD_ID, toId: MOD_ID, kind: 'bypass', label: 'Skips owner',
    siteCount: 2, memberCount: 1, ruleId: null, actualTargetId: null,
    overlay: { issueCount: 1, issueIds: emptyPage([ISSUE_ID]), boundaryBreakCount: 1, pureViolationCount: 0 },
  }],
  ports: [],
  nodeTotal: 1,
  edgeTotal: 1,
  nextCursor: null,
};

const SAMPLE_DETAIL: AuditIssueDetail = {
  id: ISSUE_ID, title: 'Direct database access', kind: 'Wrong layer', status: 'open',
  needsRecheck: false, rev: 1, commitSha: SHA, expiresAt: null,
  problem: 'This module bypasses storage.',
  where: emptyPage([{
    id: CITE_ID, source: 'git', path: 'packages/engine/src/x.ts', commitSha: SHA, blob: BLOB, docHash: null,
    startLine: 10, startColumn: 1, endLine: 10, endColumn: 20, snippet: 'db.exec("SELECT 1")',
  }]),
  howToFix: 'Route through the store.',
  verify: 'Run storage tests.',
  moduleIds: emptyPage([MOD_ID]),
  edgeIds: emptyPage([EDGE_ID]),
  concernIds: emptyPage([CONCERN_ID]),
  details: {
    responsibility: 'Database access', anchor: ANCHOR_ID, canonicalHome: 'packages/storage',
    preserve: 'Existing API', counterEvidence: 'None', commitSha: SHA, reason: null, fixRef: null,
  },
  proposal: { ownerId: 'storage', job: 'Database access', path: 'packages/storage/src', pattern: null, base: SHA, ownersRev: 1 },
};

const cleanups: (() => void)[] = [];
beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  window.matchMedia = ((query: string) => ({
    matches: query.includes('max-width'), media: query,
    addEventListener: () => undefined, removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  cleanups.splice(0).forEach((done) => done());
  window.location.hash = '';
});

const CONCERN: AuditConcern = {
  id: CONCERN_ID, label: 'Retries', responsibility: 'Retry policy', state: 'split',
  explanation: 'Split across modules', ownerModuleIds: emptyPage([MOD_ID]),
  moduleIds: emptyPage([MOD_ID]), edgeIds: emptyPage([EDGE_ID]), checkedModules: 1, totalModules: 1,
  overlay: { issueCount: 1, issueIds: emptyPage([ISSUE_ID]), boundaryBreakCount: 1, pureViolationCount: 0 },
};
const ISSUE: AuditIssueRow = {
  id: ISSUE_ID, title: 'Direct database access', kind: 'Wrong layer', status: 'open',
  needsRecheck: false, rev: 1, commitSha: SHA, expiresAt: null,
};
const FACT: AuditFact = {
  id: '5'.repeat(64), group: 'bypass', label: 'Core Engine → Storage', reason: 'Does this directly instead of going through Storage.', ruleId: null,
  fromId: MOD_ID, toId: MOD_ID, resolution: 'resolved', syntax: null, operation: null, ownerModuleId: null, actualTargetId: null, where: SAMPLE_DETAIL.where,
};
type Read<O> = Extract<ArchitectureAuditReadInput, { op: O }>;

/** The map's answers, as the engine gives them for this one-module project. */
function answer(input: ArchitectureAuditReadInput, head: AuditHead): ArchitectureAuditReadOutput {
  switch (input.op) {
    case 'summary': return { op: 'summary', head, data: { layers: LAYERS, rootId: MOD_ID, moduleCount: 1, edgeCount: 1, concernCount: 1 } };
    case 'map': return { op: 'map', head, data: { ...SAMPLE_MAP, scopeId: input.scopeId, focusId: input.focusId } };
    case 'concerns': return { op: 'concerns', head, data: emptyPage([CONCERN]) };
    case 'issues': return { op: 'issues', head, data: emptyPage(input.status === 'open' ? [ISSUE] : []) };
    case 'detail': return { op: 'detail', head, data: SAMPLE_DETAIL };
    case 'modules': return { op: 'modules', head, data: emptyPage([{ ...SAMPLE_MAP.nodes[0]!, label: 'Loose scripts', uncovered: true }]) };
    case 'edges': return { op: 'edges', head, data: emptyPage(SAMPLE_MAP.edges) };
    case 'facts': return { op: 'facts', head, data: emptyPage([FACT]) };
    case 'entity': {
      const value = { module: SAMPLE_MAP.nodes[0]!, edge: SAMPLE_MAP.edges[0]!, concern: CONCERN }[input.ref.type];
      return { op: 'entity', head, data: { ref: input.ref, value } } as ArchitectureAuditReadOutput;
    }
    default: throw new Error(`Unexpected read ${JSON.stringify(input)}`);
  }
}

/** The app shows this screen only at its own address. */
function Routed() {
  const location = useLocation();
  return location.kind === 'project' && location.screen === 'architecture' ? <Architecture projectId="p1" /> : null;
}

function mount(head: AuditHead, mobile = true, reply: (input: ArchitectureAuditReadInput, head: AuditHead) => ArchitectureAuditReadOutput = answer) {
  window.matchMedia = ((query: string) => ({
    matches: mobile && query.includes('max-width'), media: query,
    addEventListener: () => undefined, removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  const calls: { name: string; input: { op: string } }[] = [];
  const socket = {
    call: vi.fn(async (name: string, input: { op: string }) => {
      calls.push({ name, input });
      if (name === 'architecture.act') return { op: input.op, head, result: { configRev: head.configRev } };
      const read = reply(input as ArchitectureAuditReadInput, head);
      // Every made-up answer must be one the real page would accept.
      return architectureAuditReadOutputFor(input as ArchitectureAuditReadInput).parse(read);
    }),
  } as unknown as RelaySocket;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  act(() => root.render(<TransportProvider socket={socket}><Routed /></TransportProvider>));
  const reads = <O extends ArchitectureAuditReadInput['op']>(op: O) => calls.map((call) => call.input).filter((input): input is Read<O> => input.op === op);
  return { host, calls, reads };
}

const settle = () => act(async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); });
const find = (scope: ParentNode, text: string) => {
  const found = [...scope.querySelectorAll<HTMLElement>('button, summary')].find((each) => each.textContent.includes(text) || each.getAttribute('aria-label') === text);
  if (!found) throw new Error(`no button ${text}`);
  return found;
};
const press = async (scope: ParentNode, text: string) => { act(() => find(scope, text).click()); await settle(); };
const details = (host: HTMLElement) => host.querySelector<HTMLElement>('[aria-label="Details"]')!;
const query = () => new URLSearchParams(window.location.hash.split('?')[1]);
const open = async (search = '', head = makeHead(), mobile = true, reply = answer) => {
  window.location.hash = `#/p/p1/architecture?mode=architecture${search}`;
  const page = mount(head, mobile, reply);
  await settle();
  return page;
};

test('disabled state renders Enable architecture button without loading a map', async () => {
  window.location.hash = '#/p/p1/architecture?mode=architecture';
  const { host, calls } = mount(makeHead({ enabled: false, mapRunId: null }));
  await settle();
  expect(host.textContent).toContain('System Architecture is turned off');
  expect(host.textContent).toContain('Enable architecture');
  expect(calls.filter((c) => c.name === 'architecture.get')).toHaveLength(1);
});

test('enabled map renders summary counts, shared concerns strip, mobile diagram, and issue detail', async () => {
  window.location.hash = `#/p/p1/architecture?mode=architecture&issue=${ISSUE_ID}`;
  const { host } = mount(makeHead(), true);
  await settle();
  expect(host.textContent).toContain('System architecture');
  expect(host.textContent).toContain('Shared concerns');
  expect(host.textContent).toContain('Retries');
  expect(host.textContent).toContain('Direct database access');
  expect(host.textContent).toContain('Ask Lead to fix');
  expect(host.textContent).toContain('Protect this area');
});

test.each([true, false])('selecting on the map asks for that item’s own issues, and Back clears it (phone %s)', async (phone) => {
  const { host, reads } = await open('', makeHead(), phone);
  expect(reads('issues')).toMatchObject([{ status: 'open' }]);
  expect(reads('issues')[0]).not.toHaveProperty('ref');
  if (!phone) expect(host.querySelector('.react-flow')).not.toBeNull();
  await press(host.querySelector('[aria-label="System map"]')!, 'Core Engine');
  expect(query().get('part')).toBe(MOD_ID);
  expect(reads('issues').at(-1)).toMatchObject({ status: 'open', ref: { type: 'module', id: MOD_ID } });
  expect(details(host).textContent).toContain('packages/engine/src');
  await press(host.querySelector('[aria-label="System map"]')!, 'Skips owner');
  expect([query().get('part'), query().get('edge')]).toEqual([null, EDGE_ID]);
  expect(reads('issues').at(-1)).toMatchObject({ ref: { type: 'edge', id: EDGE_ID } });
  expect(reads('facts').at(-1)).toMatchObject({ group: 'bypass', ref: { type: 'edge', id: EDGE_ID } });
  await press(host.querySelector('[aria-label="Shared concerns"]')!, 'Retries');
  expect(reads('issues').at(-1)).toMatchObject({ ref: { type: 'concern', id: CONCERN_ID } });
  await press(details(host), 'All issues');
  expect(details(host).textContent).not.toContain('Split across modules');
  await vi.waitFor(() => expect(['part', 'edge', 'concern'].map((key) => query().get(key))).toEqual([null, null, null]));
});

test('focus and map level come from the address and stay on every page of the map', async () => {
  const other = '6'.repeat(64);
  const { host, reads } = await open(`&part=${MOD_ID}&focus=${MOD_ID}&scope=${other}`, makeHead(), true, (input, head) => {
    const reply = answer(input, head);
    return reply.op === 'map' && input.op === 'map' && !input.cursor ? { ...reply, data: { ...reply.data, nextCursor: 'page-2' } } : reply;
  });
  expect(reads('map')).toMatchObject([{ scopeId: other, focusId: MOD_ID }]);
  await press(host, 'Next map page');
  expect(reads('map').at(-1)).toMatchObject({ scopeId: other, focusId: MOD_ID, cursor: 'page-2' });
  await press(host, 'First map page');
  expect(reads('map').at(-1)).not.toHaveProperty('cursor');
  await press(host, 'Show all modules');
  expect(reads('map').at(-1)).toMatchObject({ scopeId: other, focusId: null });
  await press(host, 'Show connected modules');
  expect(reads('map').at(-1)).toMatchObject({ focusId: MOD_ID });
  await press(host.querySelector('[aria-label="Map level"]')!, 'All modules');
  expect(reads('map').at(-1)).toMatchObject({ scopeId: null, focusId: null });
});

test('each count opens its own list, and a “more” button opens that side’s connections', async () => {
  const { host, reads } = await open('', makeHead({ counts: { issues: 1, boundaryBreaks: 1, uncoveredFolders: 1 } }), true, (input, head) => {
    const reply = answer(input, head);
    return reply.op === 'map' ? { ...reply, data: { ...reply.data, ports: [{ atId: MOD_ID, direction: 'out', edgeCount: 4, drawnCount: 1, boundaryBreakCount: 1, pureViolationCount: 0 }] } } : reply;
  });
  const pressed = () => host.querySelector('button.min-h-11[aria-pressed="true"]')?.textContent;
  expect(pressed()).toContain('Issues');
  await press(host, 'Boundary breaks');
  expect(reads('facts')).toMatchObject([{ group: 'bypass' }]);
  expect(reads('facts')[0]).not.toHaveProperty('ref');
  expect(details(host).textContent).toContain('Does this directly instead of going through Storage.');
  expect(details(host).textContent).toContain('packages/engine/src/x.ts:10');
  await press(host, 'Uncovered folders');
  expect(reads('modules')).toMatchObject([{ uncovered: true }]);
  await press(details(host), 'Loose scripts');
  expect(query().get('part')).toBe(MOD_ID);
  await press(host, '+3 more');
  expect(reads('edges')).toMatchObject([{ moduleId: MOD_ID, direction: 'out', scopeId: null }]);
  expect(details(host).textContent).toContain('Outgoing connections (1)');
  await press(host, 'Design problems to fix');
  expect([query().get('part'), query().get('show')]).toEqual([null, null]);
  expect(details(host).textContent).toContain('Open issues (1)');
});

test('a long issue list shows its real total and loads the rest on request', async () => {
  const rows = Array.from({ length: 37 }, (_, i) => ({ ...ISSUE, id: i.toString(16).padStart(64, '0'), title: `Issue number ${i + 1}` }));
  const { host, reads } = await open('', makeHead(), true, (input, head) => {
    if (input.op !== 'issues') return answer(input, head);
    const at = input.cursor ? Number(input.cursor) : 0;
    const items = rows.slice(at, at + 20);
    return { op: 'issues', head, data: { items, total: rows.length, nextCursor: at + 20 < rows.length ? String(at + 20) : null } };
  });
  expect(details(host).textContent).toContain('Open issues (37)');
  expect(details(host).textContent).toContain('Showing 20 of 37');
  expect(details(host).textContent).not.toContain('Issue number 21');
  await press(details(host), 'Show more');
  expect(reads('issues').at(-1)).toMatchObject({ cursor: '20', limit: 20 });
  expect(details(host).querySelectorAll('[aria-label="Open issues"] li')).toHaveLength(37);
  expect(details(host).textContent).not.toContain('Show more');
});

test('ignored issues can be found and reopened, and open ones ignored or marked fixed, at the revision shown', async () => {
  let status: AuditIssueRow['status'] = 'ignored';
  const reply = (input: ArchitectureAuditReadInput, head: AuditHead): ArchitectureAuditReadOutput => {
    const decided = { status, rev: 4, expiresAt: status === 'ignored' ? 9_000_000 : null };
    if (input.op === 'issues') return { op: 'issues', head, data: emptyPage(input.status === status ? [{ ...ISSUE, ...decided }] : []) };
    return input.op === 'detail' ? { op: 'detail', head, data: { ...SAMPLE_DETAIL, ...decided } } : answer(input, head);
  };
  const { host, calls, reads } = await open('', makeHead(), true, reply);
  const acts = () => calls.filter((call) => call.name === 'architecture.act').map((call) => call.input);
  expect(details(host).textContent).toContain('No open issues found');
  await press(details(host), 'Ignored');
  expect(reads('issues').at(-1)).toMatchObject({ status: 'ignored' });
  await press(details(host), 'Direct database access');
  status = 'open';
  await press(details(host), 'Reopen');
  expect(acts()).toEqual([{ op: 'reopen', id: ISSUE_ID, expected: { snapshot: SNAP, rev: 4, status: 'ignored' } }]);
  // The issue is read again, so the next decision is made on what it says now.
  expect(details(host).textContent).toContain('Ask Lead to fix');
  const decide = async (name: string, confirm: string, value: string) => {
    const form = [...details(host).querySelectorAll('form')].find((each) => each.textContent.includes(confirm))!;
    for (const [field, text] of [[form.querySelector('textarea')!, name], [form.querySelector('input')!, value]] as const) {
      act(() => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, text);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    await press(form, confirm);
  };
  await decide('Planned rewrite', 'Confirm ignore', '2030-01-01');
  expect(acts().at(-1)).toEqual({ op: 'ignore', id: ISSUE_ID, expected: { snapshot: SNAP, rev: 4, status: 'open' }, reason: 'Planned rewrite', expiresOn: '2030-01-01' });
  await decide('Moved to storage', 'Confirm fix', SHA);
  expect(acts().at(-1)).toEqual({ op: 'resolve', id: ISSUE_ID, expected: { snapshot: SNAP, rev: 4, status: 'open' }, reason: 'Moved to storage', fixRef: SHA });
  await press(details(host), 'Back to issues');
  await press(details(host), 'Fixed');
  expect(reads('issues').at(-1)).toMatchObject({ status: 'resolved' });
});

test('Ask Lead to fix leaves an unsent draft in Lead Chat', async () => {
  const { host, calls } = await open(`&issue=${ISSUE_ID}`);
  await press(details(host), 'Ask Lead to fix');
  expect(window.location.hash).toBe('#/p/p1/lead');
  expect(pendingLeadDraft('p1')).toContain('Fix the System Architecture issue "Direct database access" (packages/engine/src/x.ts:10).');
  expect(calls.some((call) => call.name === 'architecture.act')).toBe(false);
  setPendingLeadDraft('p1', null);
});

test('Manage modules opens Project Settings on the Standards & modules tab', async () => {
  const { host } = await open('');
  await press(host, 'Manage modules');
  expect(window.location.hash).toBe('#/p/p1/settings?tab=standards');
});

test('Protect this area opens the module editor filled in, and nothing is saved until the owner approves', async () => {
  const { host } = await open(`&issue=${ISSUE_ID}`);
  await press(details(host), 'Protect this area');
  expect(window.location.hash).toBe(`#/p/p1/settings?tab=standards&protect=${ISSUE_ID}`);
  cleanups.splice(0).forEach((done) => done());

  cleanups.push(unmountPages);
  const settings = renderOnWire(<ProjectSettings projectId="p1" />);
  await settings.answer('roadmap.rules', { configured: true, rev: 1, base: SHA, rows: [] });
  const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]');
  expect(sheet()?.querySelector<HTMLInputElement>('[aria-label="Job title"]')?.value).toBe('Database access');
  expect(sheet()?.textContent).toContain('packages/storage/src');
  expect(sheet()?.textContent).toContain('Relay couldn’t suggest a call or import to protect.');
  expect(settings.calls('roadmap.rules').map((input) => (input as { op: string }).op)).not.toContain('saveOwners');
  await press(sheet()!, 'Cancel');
  expect(sheet()).toBeNull();
});
