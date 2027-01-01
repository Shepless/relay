// @vitest-environment jsdom
import { CodeFileViewer } from '../code/CodeFileViewer';
import * as stage from './PairStage';
import { pendingLeadDraft } from '../lead-draft-handoff';
import { ADAPTER_CAPABILITIES, DEFAULT_VERSION, EMPTY_CAPABILITIES, type SessionId, type SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../../transport/fake-wire';
import * as nav from '../../layouts/nav';
import { Work } from '../../screens/Work';

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  globalThis.DOMMatrixReadOnly ??= class { m22 = 1; constructor() {} } as unknown as typeof DOMMatrixReadOnly;
});
afterEach(() => {
  unmountPages();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  window.location.hash = '';
});

const SESSION = '00000000-0000-4000-8000-000000000201' as SessionId;
const SLICE = '00000000-0000-4000-8000-000000000301' as SliceId;
const workspace = (over: object = {}) => ({ sessionId: SESSION, title: 'A friendlier sign-in page', state: 'working', branch: `pair/${SESSION}`, milestoneId: null, sliceId: null, createdAt: 1, handedOffAt: null, lockedForLeadAt: null, discardedAt: null, ...over });
const DIFF = { op: 'diff', diff: { source: 'worktree', baseCommit: 'a1', headCommit: 'b2', files: [], totalFiles: 3, truncatedFiles: false, totalAdditions: 16, totalDeletions: 6, slices: [], worktree: { path: '/w/pair', branch: null } } };
const TURN = { runner: 'claude', model: 'opus', effort: null, startedAt: 1, endedAt: null, activeMs: 0, waitMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, contextUsed: null, contextSize: null, telemetryQuality: null, replacedKind: null, supersedesTurnId: null };
const ASKED = { id: 1, ordinal: 1, turnId: 1, at: 1, streaming: false, kind: 'user_message', text: 'Make sign-in friendlier', source: 'owner', attachments: [] };
// a message waiting for a chat slot comes only in `queued`: the engine streams no turn for it until it has items
const QUEUED = { turnId: 2, text: 'Also the error copy', attachments: [], mentions: [], at: 2, steer: false };
const click = (element: Element | undefined) => act(() => (element as HTMLElement).click());
// a label may hold screen-reader-only words after a no-break space
const button = (text: string) => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.replace(/\s+/g, ' ').trim() === text);
const text = () => document.body.textContent ?? '';

async function open(hash: string, ws = workspace()) {
  window.history.replaceState(null, '', hash);
  const screen = renderOnWire(<Work projectId="p1" />);
  await screen.show('worktrees', { workspaces: [ws] });
  await screen.answer('chat.item', { chat: { sessionId: SESSION, title: ws.title, role: 'Coder', state: 'idle', done: false, folder: null, updatedAt: 1 }, options: { runner: 'claude', model: 'opus', effort: 'medium' }, draftText: 'Saved idea' });
  return screen;
}

function typeArea(label: string, value: string) {
  const field = document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

test('atomic-new-prototype-modal: a new prototype is one start call, which can be retried, and opens the chat it returns', async () => {
  window.history.replaceState(null, '', '#/p/p1/work?view=worktrees');
  const screen = renderOnWire(<Work projectId="p1" />);
  await screen.show('worktrees', { workspaces: [] });
  await screen.show('quickTasks', { tasks: [] });
  expect(document.querySelector('h1')?.textContent).toBe('Prototypes');
  await click(button('New prototype'));
  typeArea('What do you want to work on?', 'Sort releases by date');
  typeName('Release order');
  await click(button('Start prototype'));
  await screen.fail('git.workspace', 'No room');
  expect(document.querySelector('[role="alert"]')?.textContent).not.toContain('No room');
  await click(button('Start prototype'));
  const start = { op: 'start', title: 'Release order', prompt: 'Sort releases by date' };
  expect(screen.calls('git.workspace')).toEqual([start, start]);
  await screen.answer('git.workspace', { op: 'start', sessionId: SESSION, path: '/w/pair', branch: `pair/${SESSION}` });
  expect([...screen.calls('chat.open'), ...screen.calls('chat.update'), ...screen.calls('chat.send')]).toEqual([]);
  expect(window.location.hash).toBe(`#/p/p1/work?view=worktrees&worktree=${SESSION}`);
});

test('renaming an active workspace from its header saves the title, which the header and list then show', async () => {
  const screen = await open(`#/p/p1/work?worktree=${SESSION}`);
  await screen.answer('git.workspace', DIFF);
  act(() => void document.querySelector('[aria-label="Prototype actions"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  await click(Array.from(document.querySelectorAll('[role=menuitem]')).find((item) => item.textContent === 'Rename prototype'));
  typeName('  Sign-in polish ');
  await click(button('Rename'));
  expect(screen.calls('chat.update')).toEqual([{ set: 'title', sessionId: SESSION, title: 'Sign-in polish' }]);
  await screen.answer('chat.update', { ok: true });
  expect(document.querySelector('[role=dialog]')).toBeNull();
  await screen.show('worktrees', { workspaces: [workspace({ title: 'Sign-in polish' })] });
  expect(document.querySelector('h1')?.textContent).toBe('Sign-in polish');
  await click(button('Prototypes'));
  await screen.show('quickTasks', { tasks: [] });
  expect(text()).toContain('Sign-in polish');
});

function typeName(value: string) {
  const field = document.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const agentBox = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message the agent"]')!;
function typeMessage(value: string) {
  const box = agentBox();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, value);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function submit(value: string) {
  typeMessage(value);
  await act(async () => void agentBox().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
}

function sizeChatFeed() {
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);
  const viewport = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  onTestFinished(() => { height.mockRestore(); viewport.mockRestore(); });
}

async function conversation() {
  sizeChatFeed();
  const screen = await open(`#/p/p1/work?worktree=${SESSION}`);
  await screen.answer('git.workspace', DIFF);
  await screen.stream('chat', {
    items: [ASKED, { id: 2, ordinal: 2, turnId: 1, at: 2, streaming: false, kind: 'assistant_message', text: 'Updated.' }],
    turnMeta: [{ ...TURN, turnId: 1, state: 'done', endedAt: 2, contextUsed: 500, contextSize: 1000, telemetryQuality: 'full' }], more: false,
  });
  return screen;
}

test('the workspace switches model and effort together, steers that provider and compacts its own context', async () => {
  const screen = await conversation();
  await screen.show('subscriptions', { subscriptions: [{
    id: 'codex', label: 'ChatGPT Pro', providerKey: 'acp', status: 'ready', version: DEFAULT_VERSION, lastError: null, lastProbedAt: null,
    launch: { command: 'codex', args: [], env: {} }, auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] },
    capabilities: { ...EMPTY_CAPABILITIES, steer: true }, options: [], quotaWindows: [], models: [{ id: 'gpt-5.5', label: 'GPT-5.5' }],
  }] });
  await click(document.querySelector('[aria-label="Model and effort"]')!);
  await click(button('GPT-5.5'));
  await click(button('high'));
  expect(screen.calls('chat.update')).toEqual([]);
  await click(button('Switch'));
  expect(screen.calls('chat.update')).toEqual([{ set: 'move', sessionId: SESSION, runner: 'codex', model: 'gpt-5.5', effort: 'high' }]);
  await screen.answer('chat.update', { ok: true });
  const turn = { ...TURN, turnId: 2, runner: 'codex', model: 'gpt-5.5' };
  await screen.stream('chat', { turnMeta: [{ ...turn, state: 'running' }], more: false });
  expect(text()).toContain('Steers ChatGPT Pro');
  typeMessage('Keep the title');
  await click(button('Steer'));
  expect(screen.calls('chat.send')).toEqual([{ kind: 'steer', sessionId: SESSION, text: 'Keep the title' }]);
  await screen.answer('chat.send', { ok: true });
  await screen.stream('chat', { turnMeta: [{ ...turn, state: 'done', endedAt: 3 }], more: false });
  await click(document.querySelector('[aria-label="Context 50% used"]')!);
  await click(button('Compact'));
  expect(screen.calls('chat.compact')).toEqual([{ sessionId: SESSION }]);
  expect(text()).toContain('Compacting conversation…');
  expect(screen.calls('chat.open')).toEqual([]);
});

test('workspace commands show status, ask a side question and compact without sending a Lead message', async () => {
  const screen = await conversation();
  typeMessage('/');
  const menu = document.querySelector('[aria-label="Commands"]')!;
  expect(menu.textContent).toContain('/btw');
  expect(menu.textContent).not.toContain('/new');
  await submit('/status');
  expect(document.querySelector('section[aria-label="Status"]')).not.toBeNull();
  await submit('/btw What changed?');
  expect(screen.calls('chat.btw')).toEqual([{ sessionId: SESSION, question: 'What changed?' }]);
  await screen.answer('chat.btw', { btwSessionId: '00000000-0000-4000-8000-000000000202' });
  expect(document.querySelector('section[aria-label="Side question"]')?.textContent).toContain('What changed?');
  await submit('/compact');
  expect(screen.calls('chat.compact')).toEqual([{ sessionId: SESSION }]);
  expect(screen.calls('chat.send')).toEqual([]);
  expect(screen.calls('chat.open')).toEqual([]);
});

test('editing and retrying target the last workspace turn and preserve the draft', async () => {
  const screen = await conversation();
  await click(button('Edit'));
  expect(agentBox().value).toBe(ASKED.text);
  await submit('Update the title');
  expect(screen.calls('chat.edit')).toEqual([{ sessionId: SESSION, turnId: 1, text: 'Update the title', attachments: [] }]);
  await screen.answer('chat.edit', { turnId: 2 });
  expect(agentBox().value).toBe('Saved idea');
  await click(button('Retry'));
  expect(screen.calls('chat.retry')).toEqual([{ sessionId: SESSION, turnId: 1 }]);
  expect(screen.calls('chat.send')).toEqual([]);
  expect(screen.calls('chat.open')).toEqual([]);
});

test('hand-to-lead-and-unlock-ui: handing over waits for a quiet agent, locks the chat, and Unlock restores editing', async () => {
  sizeChatFeed();
  const screen = await open(`#/p/p1/work?view=worktrees&worktree=${SESSION}`);
  await screen.answer('git.workspace', DIFF);
  await screen.stream('chat', { items: [ASKED], turnMeta: [{ ...TURN, turnId: 1, state: 'running' }], more: false });
  expect(button('Hand over to Lead')?.disabled).toBe(true);
  expect(button('Hand over to Lead')?.title).toContain('You can hand over when it finishes');
  expect(text()).not.toContain('You can hand over when it finishes');
  typeMessage('Also the error copy');
  await click(document.querySelector('button[aria-label=Queue]')!);
  expect(screen.calls('chat.send')).toEqual([{ kind: 'message', sessionId: SESSION, text: 'Also the error copy' }]);
  await screen.answer('chat.send', { ok: true });
  await click(document.querySelector('button[aria-label=Stop]')!);
  expect(screen.calls('chat.end')).toEqual([{ how: 'stop', sessionId: SESSION }]);
  await screen.stream('chat', { turnMeta: [{ ...TURN, turnId: 1, state: 'stopped', endedAt: 2 }], queued: [QUEUED], more: false });
  expect(document.querySelector('[aria-label=Queued]')?.textContent).toContain(QUEUED.text);
  expect(text()).toContain('Waiting for a free slot');
  expect(button('Hand over to Lead')?.title).toBe('You can hand over when it gets a slot and finishes');
  expect(button('Hand over to Lead')?.disabled).toBe(true);
  await screen.stream('chat', { queued: [], more: false });
  await click(button('Hand over to Lead'));
  const dialog = () => document.querySelector('[role=dialog]');
  expect(dialog()?.textContent).toContain('This prototype locks while Lead inspects it');
  expect(dialog()?.textContent).toContain('break it into clean slices');
  expect(dialog()?.textContent).toContain('You can still inspect Preview and Diff');
  typeArea('Note for Lead', '  Check the error copy ');
  await click(Array.from(dialog()!.querySelectorAll('button')).find((b) => b.textContent === 'Hand over to Lead'));
  expect(screen.calls('git.workspace')).toContainEqual({ op: 'handToLead', sessionId: SESSION, note: 'Check the error copy' });
  await screen.answer('git.workspace', { op: 'handToLead', lockedAt: 2 });
  await screen.show('worktrees', { workspaces: [workspace({ state: 'handed_to_lead', lockedForLeadAt: 2 })] });
  expect(dialog()).toBeNull();
  expect(text()).toContain('Read-only');
  expect(text()).toContain(ASKED.text);
  expect(agentBox()).toBeNull();
  expect(button('Hand over to Lead')).toBeUndefined();
  await click(button('Preview'));
  expect(text()).not.toContain('This preview has closed');
  await click(button('Unlock'));
  expect(screen.calls('git.workspace')).toContainEqual({ op: 'unlock', sessionId: SESSION });
  await screen.answer('git.workspace', { op: 'unlock' });
  await screen.show('worktrees', { workspaces: [workspace()] });
  await screen.answer('chat.item', { chat: { sessionId: SESSION, title: workspace().title, role: 'Coder', state: 'idle', done: false, folder: null, updatedAt: 3 }, options: { runner: 'claude', model: 'opus', effort: 'medium' }, draftText: '' });
  expect(agentBox()).not.toBeNull();
  expect(button('Hand over to Lead')).toBeDefined();
  await screen.show('worktrees', { workspaces: [workspace({ state: 'handed_to_lead', lockedForLeadAt: 3 })] });
  await click(button('Open Lead Chat'));
  expect(window.location.hash).toBe('#/p/p1/lead');
});

test('no-direct-merge-in-prototypes: the screen offers only Hand over to Lead, and an already handed-off prototype still shows its progress', async () => {
  const screen = await open(workspaceHash, workspace());
  await screen.answer('git.workspace', DIFF);
  expect(button('Hand off')).toBeUndefined();
  expect(screen.calls('release.settings')).toEqual([]);
  await screen.show('worktrees', { workspaces: [workspace({ state: 'handed_off', sliceId: SLICE, handedOffAt: 2 })] });
  await screen.answer('release.settings', { settings: { deliveryMode: 'direct', targetBranch: 'main' } });
  expect(document.querySelector('[aria-label="Hand-off progress"]')?.textContent).toContain('Merged into main');
  expect(screen.calls('git.workspace').map((call) => (call as { op: string }).op)).not.toContain('handOff');
});

const TICKET = { source: 'relay-local', namespace: '', remoteId: 'LOCAL-12' };
const ticketBadge = () => document.querySelector<HTMLAnchorElement>('a[aria-label="Backlog item LOCAL-12"]');

test('discarding a prototype goes back to the list, and its ticket badge leads to the backlog item; one with Lead is badged there', async () => {
  const screen = await open(`#/p/p1/work?worktree=${SESSION}`, workspace({ ticket: TICKET, title: '## **Better** `sign-in`' }));
  await screen.answer('git.workspace', DIFF);
  expect(ticketBadge()?.closest('[data-slot="page-header"], header')).not.toBeNull();
  expect(document.querySelector('h1')?.textContent).toBe('Better sign-in');
  act(() => void document.querySelector('[aria-label="Prototype actions"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  await click(Array.from(document.querySelectorAll('[role=menuitem]')).find((item) => item.textContent === 'Discard prototype'));
  expect(text()).toContain('This deletes the branch and its changes to 3 files');
  await click(Array.from(document.querySelectorAll('button')).filter((each) => each.textContent?.includes('Discard prototype')).at(-1));
  await screen.answer('git.workspace', { op: 'discard' });
  expect(screen.calls('git.workspace')).toContainEqual({ op: 'discard', sessionId: SESSION });
  expect(window.location.hash).toBe('#/p/p1/work?view=worktrees');
  // the list row carries the same badge; pressing it opens the backlog item, not the worktree
  await screen.show('quickTasks', { tasks: [] });
  await screen.show('worktrees', { workspaces: [workspace({ ticket: TICKET, state: 'handed_to_lead', lockedForLeadAt: 2 })] });
  expect(document.querySelector('[aria-label="Open prototypes"]')?.textContent).toContain('With Lead');
  await click(ticketBadge() ?? undefined);
  expect(window.location.hash).toBe('#/p/p1/work?item=LOCAL-12&itemSource=relay-local');
  act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
  expect(screen.calls('work.get')).toEqual([{ op: 'read', key: TICKET }]);
});

test('the workspace restores its draft and sends a pasted screenshot with the message', async () => {
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/init') ? { uploadId: 'u1' } : { path: 'uploads/u1/screen.png' }));
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL() { return 'blob:screen'; }
    static override revokeObjectURL() {}
  });
  const screen = await open(`#/p/p1/work?worktree=${SESSION}`);
  await screen.answer('git.workspace', DIFF);
  const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message the agent"]')!;
  expect(box.value).toBe('Saved idea');
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: { files: [new File(['screen'], 'screen.png', { type: 'image/png' })] } });
  await act(async () => void box.dispatchEvent(paste));
  await click(document.querySelector('button[aria-label=Send]')!);
  expect(screen.calls('chat.send')).toEqual([{ kind: 'message', sessionId: SESSION, text: 'Saved idea', attachments: ['uploads/u1/screen.png'] }]);
  await screen.answer('chat.send', { ok: true });
  expect(box.value).toBe('');
  act(() => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })));
  expect(box.value).toBe('Saved idea');
});

const workspaceHash = `#/p/p1/work?worktree=${SESSION}`;
const target = { path: '/w/pair', branch: workspace().branch };
const webPreview = {
  state: 'running', url: 'http://pair.preview.test/', pinned: false, services: [], surface: 'web', adapter: 'web-process',
  capabilities: ADAPTER_CAPABILITIES['web-process'].capabilities, config: null, target, targets: [{ path: '/main', branch: 'main' }, target],
};
const consolePreview = {
  state: 'stopped', url: null, pinned: false, services: [{ name: 'job', state: 'stopped' }], lastExitCode: 0,
  surface: 'console', adapter: 'console', capabilities: ADAPTER_CAPABILITIES.console.capabilities,
  config: { kind: 'console', name: 'job', command: 'npm test' }, target, targets: webPreview.targets,
};

async function openPreview(status: object) {
  const screen = await open(workspaceHash);
  await screen.answer('git.workspace', DIFF);
  await click(button('Preview'));
  await screen.show('preview', status);
  return screen;
}

function watchNavigation() {
  const navigate = vi.spyOn(nav, 'navigate');
  onTestFinished(() => { navigate.mockRestore(); });
  return navigate;
}

function expectIsolated(screen: ReturnType<typeof renderOnWire>, navigate: ReturnType<typeof watchNavigation>) {
  for (const [href] of navigate.mock.calls) {
    expect(nav.parseHash(href)).not.toMatchObject({ screen: 'lead' });
  }
  expect(screen.calls('chat.open')).toEqual([]);
  expect(pendingLeadDraft('p1')).toBeNull();
  expect(window.location.hash).toBe(workspaceHash);
}

test('the desktop panel opens the workspace frame, reloads it and collapses', async () => {
  const screen = await openPreview({ ...webPreview, config: { kind: 'web-process', services: [{ name: 'web', command: 'npm run dev', port: 'auto' }] } });
  expect(document.querySelector('iframe')?.src).toBe(webPreview.url);
  const frame = document.querySelector('iframe');
  await click(document.querySelector('aside [aria-label="Reload page"]')!);
  expect(document.querySelector('iframe')).not.toBe(frame);
  expect(screen.calls('preview.control')).toEqual([]);
  expect(document.querySelector('aside')?.textContent).not.toContain('Isolated from main');
  act(() => void document.querySelector('aside [aria-label="More preview actions"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  const items = Array.from(document.querySelectorAll('[role=menuitem]'));
  expect(items.map((item) => item.textContent)).toEqual(['Logs', 'Open in new tab', 'Restart preview', 'Stop preview']);
  await click(items[2]);
  expect(screen.calls('preview.control')).toEqual([{ action: 'restart', sessionId: SESSION, target }]);
  await click(document.querySelector('[aria-label="Collapse panel"]')!);
  expect(document.querySelector('[aria-label="Show panel"]')).not.toBeNull();
});

test('Enter confirms an input method candidate before a separate Enter sends the draft', async () => {
  const screen = await open(`#/p/p1/work?worktree=${SESSION}`);
  await screen.answer('git.workspace', DIFF);
  const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message the agent"]')!;
  const enter = (isComposing: boolean) => act(() => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing })));
  await enter(true);
  expect(screen.calls('chat.send')).toEqual([]);
  expect(box.value).toBe('Saved idea');
  await enter(false);
  expect(screen.calls('chat.send')).toEqual([{ kind: 'message', sessionId: SESSION, text: 'Saved idea' }]);
  await screen.answer('chat.send', { ok: true });
  expect(box.value).toBe('');
});

test.each(['stopped', 'running'])('a %s workspace lets the server resolve a different Git path spelling', async (state) => {
  const screen = await open(`#/p/p1/work?worktree=${SESSION}`);
  await screen.answer('git.workspace', DIFF);
  await click(button('Preview'));
  const target = { path: '/real/w/pair', branch: workspace().branch };
  await screen.show('preview', {
    state, url: state === 'running' ? 'http://pair.preview.test/' : null, pinned: false, services: [], surface: 'web', adapter: 'web-process',
    capabilities: ADAPTER_CAPABILITIES['web-process'].capabilities, config: { kind: 'web-process', services: [{ name: 'web', command: 'npm run dev', port: 'auto', entry: true }], devBridge: true },
    target: state === 'running' ? target : null, targets: [{ path: '/main', branch: 'main' }, target],
  });
  expect(screen.calls('preview.control')).toEqual([{ action: 'start', sessionId: SESSION, target: DIFF.diff.worktree }]);
  await screen.answer('preview.control', { ok: true });
});

test('the Preview tab explains a missing folder and an unsupported preview in Prototype terms', async () => {
  const screen = await open(`#/p/p1/work?worktree=${SESSION}`);
  await click(button('Preview'));
  await screen.show('preview', webPreview);
  expect(document.querySelector('aside')?.textContent).toContain('Waiting for the prototype folder');
  await screen.show('preview', { ...webPreview, capabilities: { ...webPreview.capabilities, worktrees: false } });
  expect(document.querySelector('aside')?.textContent).toContain('Prototype preview unavailable');
  expect(document.querySelector('aside')?.textContent).not.toMatch(/work(tree|space)/i);
  expect(screen.calls('preview.control')).toEqual([]);
});

test('a successful console run keeps its output and can run again in the same workspace', async () => {
  const screen = await openPreview(consolePreview);
  expect(screen.calls('preview.control')).toEqual([]);
  await click(document.querySelector('aside [aria-label="Re-run"]')!);
  expect(screen.calls('preview.control')).toEqual([{ action: 'restart', sessionId: SESSION, target }]);
  await screen.answer('preview.control', { ok: true });
});

test('on a phone, fixing a preview failure returns to Chat and appends to the workspace draft', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const navigate = watchNavigation();
  const screen = await openPreview({ ...consolePreview, state: 'failed', lastExitCode: 2 });
  await click(button('Ask agent to fix'));
  expect(button('Chat')?.getAttribute('aria-checked')).toBe('true');
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message the agent"]')?.value)
    .toContain('Saved idea\nPlease help with: Preview stopped running');
  expect(screen.calls('chat.send')).toEqual([]);
  expectIsolated(screen, navigate);
});

test('first-run setup asks the workspace agent directly', async () => {
  const navigate = watchNavigation();
  const screen = await openPreview({ ...webPreview, state: 'stopped', url: null, target: null });
  await click(button('Ask agent to configure'));
  expect(screen.calls('chat.send')).toEqual([{ kind: 'message', sessionId: SESSION, text: 'Please find how to run this prototype and help set up Preview for it.' }]);
  await screen.answer('chat.send', { ok: true });
  expectIsolated(screen, navigate);
});

test.each(['web', 'console'])('%s feedback goes to the active workspace', async kind => {
  const navigate = watchNavigation();
  const screen = await openPreview(kind === 'web' ? webPreview : consolePreview);
  if (kind === 'web') {
    await click(document.querySelector('[aria-label="Annotate"]')!);
    const capture = document.querySelector('[data-annotate-capture]')!;
    for (const [type, x] of [['pointerdown', 0], ['pointermove', 50], ['pointerup', 50]] as const) {
      act(() => void capture.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: x })));
    }
    await click(button('Done'));
  } else {
    await screen.stream('previewLog', { lines: ['retrying'] });
    await click(document.querySelector('[role="log"] > div')!);
  }
  await click(button('Send to prototype'));
  const selection = kind === 'web' ? { pins: [{ n: 1 }] } : { lines: ['retrying'] };
  expect(screen.calls('preview.annotate')).toMatchObject([{ kind, sessionId: SESSION, target: target.branch, ...selection }]);
  await screen.answer('preview.annotate', { sessionId: SESSION, screenshotPath: null, messageSent: true });
  expectIsolated(screen, navigate);
});

test('the file viewer hands the line and checkout to the workspace composer', async () => {
  // The diff panel has no file viewer entry point. Mount it beside the real panel under WorktreeSession.
  const { PairStage } = stage;
  const panel = vi.spyOn(stage, 'PairStage').mockImplementation(props => <>
    <PairStage {...props} />
    {props.changes.diff && <CodeFileViewer path="src/page.ts" line={7} checkout="pair" projectId="p1" preview={false} phone={false}
      revision={props.changes.diff} loadFullFile={async () => undefined} />}
  </>);
  try {
    const navigate = watchNavigation();
    const screen = await open(workspaceHash);
    await screen.answer('git.workspace', DIFF);
    await click(button('Ask agent'));
    expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message the agent"]')?.value)
      .toContain('Saved idea\nAbout `src/page.ts:7` in pair: ');
    expect(screen.calls('chat.send')).toEqual([]);
    expectIsolated(screen, navigate);
  } finally {
    panel.mockRestore();
  }
});

const byLabel = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const tabNames = () => Array.from(document.querySelectorAll('aside [role=radio]'), (tab) => tab.textContent);

test('prototype-pane-tabs: the desktop panel opens on Preview, with full-width icon tabs and Diff second', async () => {
  const screen = await open(workspaceHash);
  await screen.answer('git.workspace', DIFF);
  expect(tabNames()).toEqual(['Preview', 'Diff3']);
  expect(document.querySelectorAll('aside [role=radio] svg')).toHaveLength(2);
  expect(button('Preview')?.getAttribute('aria-checked')).toBe('true');
  expect(byLabel('Show')?.className).toContain('w-full');
});

test('prototype-pane-expand: Expand hides the chat and fills the width, and Restore brings the split back with the draft', async () => {
  const screen = await openPreview(webPreview);
  const frame = document.querySelector('iframe');
  typeMessage('Half an idea');
  await click(byLabel('Expand panel')!);
  const pane = document.querySelector<HTMLElement>('aside')!;
  expect(pane.hasAttribute('data-pane-expanded')).toBe(true);
  expect(pane.style.width).toBe('');
  expect(pane.querySelector('[role=separator]')).toBeNull();
  expect(agentBox().closest('.hidden')).not.toBeNull();
  await click(byLabel('Restore split view')!);
  expect(pane.hasAttribute('data-pane-expanded')).toBe(false);
  expect(pane.querySelector('[role=separator]')).not.toBeNull();
  expect(agentBox().closest('.hidden')).toBeNull();
  expect(agentBox().value).toBe('Half an idea');
  expect(document.querySelector('iframe')).toBe(frame);
  expect(screen.calls('chat.send')).toEqual([]);

  // collapsing an expanded panel gives the chat back
  await click(byLabel('Expand panel')!);
  await click(byLabel('Collapse panel')!);
  expect(agentBox().closest('.hidden')).toBeNull();
});

test('prototype-pane-expand: asking the agent to fix from the expanded panel returns to the chat', async () => {
  await openPreview({ ...consolePreview, state: 'failed', lastExitCode: 2 });
  await click(byLabel('Expand panel')!);
  await click(button('Ask agent to fix'));
  expect(document.querySelector('aside')?.hasAttribute('data-pane-expanded')).toBe(false);
  expect(agentBox().closest('.hidden')).toBeNull();
  expect(agentBox().value).toContain('Please help with: Preview stopped running');
});

test('prototype-pane-wider-drag: the divider goes to 80% of the window while leaving the chat 320px', async () => {
  const width = window.innerWidth;
  onTestFinished(() => { window.innerWidth = width; });
  const max = () => document.querySelector('aside [role=separator]')?.getAttribute('aria-valuemax');
  window.innerWidth = 2000;
  await open(workspaceHash);
  expect(max()).toBe('1600');
  act(() => { window.innerWidth = 1000; window.dispatchEvent(new Event('resize')); });
  expect(max()).toBe('680');
});
