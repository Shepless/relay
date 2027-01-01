// Preview inspection over a fake BrowserDriver: the snapshot with its errors, the screenshot kept under records/qa,
// the host tool's HTTP fallback, and `preview.annotate` writing to the workspace or primary Lead chat.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RpcHandlerMap, SessionId } from '@relay-v3/contract';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { testProject } from '../pipeline/fixture';
import { hostTools } from '../tools/host-tools';
import type { HostBridge } from '../tools/preview';
import { previewHandlers } from '../views/preview-handlers';
import { capturePreviewScreenshot, inspectPreviewSnapshot, saveClientAnnotatedScreenshot } from './preview-inspect';
import type { BrowserDriver, BrowserPage, PageSource, Viewport } from './types';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const UPSTREAM = 'http://127.0.0.1:4321';
const SESSION = '00000000-0000-4000-8000-000000000001';
const WORKSPACE = '00000000-0000-4000-8000-000000000002' as SessionId;
let records: string;
beforeEach(() => void (records = mkdtempSync(join(tmpdir(), 'relay-inspect-'))));
afterEach(() => rmSync(records, { recursive: true, force: true }));

function fakeDriver() {
  const loads: PageSource[] = [];
  const viewports: Viewport[] = [];
  const evaluated: string[] = [];
  const close = vi.fn(async () => undefined);
  const page: BrowserPage = {
    setViewport: async (viewport) => void viewports.push(viewport),
    load: async (source) => void loads.push(source),
    evaluate: async (expression) => {
      evaluated.push(expression);
      return expression.startsWith('({ title') ? { title: 'Board', text: 'Hello board', path: '/board' } : true;
    },
    screenshot: async () => PNG,
    drainErrors: () => [{ kind: 'console_error', detail: 'boom' }, { kind: 'page_error', detail: 'TypeError: x' }],
    drainNetworkErrors: () => [{ status: 404, method: 'GET', url: `${UPSTREAM}/missing.js` }],
    close,
  };
  const open = vi.fn(async () => page);
  const driver: BrowserDriver = { open };
  return { driver, open, loads, viewports, evaluated, close };
}

const unavailable: BrowserDriver = { open: async () => ({ unavailable: 'No Chromium is installed' }) };

test('a snapshot reads the page text, title and the errors it raised, at the size asked, and closes the page', async () => {
  const fake = fakeDriver();
  const shot = await inspectPreviewSnapshot(UPSTREAM, { path: '/board', viewport: 'mobile' }, { driver: fake.driver });
  expect(shot).toEqual({
    url: `${UPSTREAM}/board`, title: 'Board', snapshot: 'Hello board', mode: 'cdp',
    consoleErrors: ['boom'], pageErrors: ['TypeError: x'], networkErrors: [`404 GET ${UPSTREAM}/missing.js`],
  });
  expect(fake.loads).toEqual([{ kind: 'url', url: `${UPSTREAM}/board` }]);
  expect(fake.viewports).toEqual([{ width: 390, height: 844, mobile: true }]);
  expect(fake.close).toHaveBeenCalledOnce();
  expect(fake.open).toHaveBeenCalledWith(expect.anything(), { allowHost: '127.0.0.1:4321' }); // the preview's exact host:port, nothing wider
});

test('only a loopback preview, and a path on its own origin, can be looked at', async () => {
  const { driver } = fakeDriver();
  await expect(inspectPreviewSnapshot('http://example.com', {}, { driver })).rejects.toThrow('loopback');
  await expect(inspectPreviewSnapshot(UPSTREAM, { path: '//evil.test/x' }, { driver })).rejects.toThrow('leaves the preview');
});

test('a screenshot is kept in records/qa and answers its relative path; with no Chromium it answers why', async () => {
  const shot = await capturePreviewScreenshot(UPSTREAM, records, { path: '/board', viewport: 'tablet' }, { driver: fakeDriver().driver, now: () => 7 });
  expect(shot).toMatchObject({ path: 'qa/preview-board-tablet-7.png', url: `${UPSTREAM}/board`, viewport: 'tablet', width: 768, height: 1024, consoleErrors: ['boom'] });
  expect(readFileSync(join(records, 'qa', 'preview-board-tablet-7.png'))).toEqual(PNG);
  expect(await capturePreviewScreenshot(UPSTREAM, records, {}, { driver: unavailable })).toEqual({ unavailable: 'No Chromium is installed' });
});

test('the preview_read snapshot falls back to the host\'s HTTP read, saying why, when no browser can start', async () => {
  vi.stubEnv('RELAY_CHROMIUM_PATH', '');
  const bridge = {
    preview: vi.fn(async (tool: string) => (tool === 'upstream' ? { upstream: UPSTREAM, surface: 'web' } : { url: 'https://p.test/', snapshot: '<h1>Hi</h1>' })),
  } as unknown as HostBridge;
  const tools = hostTools({ conn: {} as never, bridge, projectId: 'p', snapshots: () => ({}) as never, pipeline: {} as never, triggers: {} as never, recordsDir: records });
  const handlers = tools.preview_read as Readonly<Record<string, (args: Record<string, unknown>, caller: never) => Promise<unknown>>>;
  const answer = await handlers['snapshot']?.({ path: '/' }, {} as never);
  expect(answer).toMatchObject({ url: 'https://p.test/', snapshot: '<h1>Hi</h1>', mode: 'http_fallback', note: expect.stringContaining('is turned off on this computer') });
  vi.unstubAllEnvs();
});

const live = (type: string, bytes: Buffer) => `data:image/${type};base64,${bytes.toString('base64')}`;

function annotateHarness(running = true) {
  const fake = fakeDriver();
  const conn = testProject();
  onTestFinished(() => conn.db.close());
  conn.db.exec(`
    INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at)
      VALUES ('${WORKSPACE}', 'Pair', 'claude', 'Board', 'open', 1, 1);
    INSERT INTO worktree_sessions (session_id, created_at) VALUES ('${WORKSPACE}', 1);
    INSERT INTO worktrees (id, kind, path, branch, base_commit, state, created_at)
      VALUES ('pair-${WORKSPACE}', 'build', '/board', 'pair/board', 'abc', 'ready', 1);
  `);
  const sent: unknown[] = [];
  const openChat = vi.fn(async () => ({ sessionId: SESSION as SessionId }));
  const chat: Pick<RpcHandlerMap, 'chat.open' | 'chat.send'> = {
    'chat.open': openChat,
    'chat.send': async (input) => { sent.push(input); return { ok: true }; },
  };
  const bridge = { preview: vi.fn(async () => ({ upstream: running ? UPSTREAM : null, surface: 'web' })) };
  const handlers = previewHandlers({ conn, bridge, chat, recordsDir: records, inspect: { driver: fake.driver, now: () => 5 } });
  return { conn, openChat, bridge, annotate: handlers['preview.annotate'], sent, opened: fake.open };
}

const destinations = [
  { name: 'Primary Lead Chat', slot: {}, sessionId: SESSION },
  { name: 'workspace chat', slot: { sessionId: WORKSPACE }, sessionId: WORKSPACE },
];

test.each(destinations)('web callouts reach $name with the owner’s live screenshot', async ({ slot, sessionId }) => {
  const { annotate, sent, opened, openChat, bridge } = annotateHarness();
  const out = await annotate({
    ...slot, kind: 'web', route: '/board', viewport: { width: 1280, height: 800 }, target: 'feat/x', consoleErrors: ['boom'], screenshotDataUrl: live('png', PNG),
    pins: [
      { n: 1, mode: 'element', category: 'layout', note: 'Too wide', selector: 'main > div', rect: { x: 1, y: 2, width: 3, height: 4 } },
      { n: 2, mode: 'box', category: 'copy', note: 'Typo', rect: { x: 5, y: 6, width: 100, height: 20 } },
    ],
  });
  expect(out).toEqual({ sessionId, screenshotPath: 'qa/annotate-5.png', messageSent: true });
  expect(existsSync(join(records, 'qa', 'annotate-5.png'))).toBe(true);
  expect(sent).toEqual([{
    kind: 'message', sessionId, attachments: [join(records, 'qa', 'annotate-5.png')],
    text: ['**Preview annotation** · `/board` · `1280×800` · branch `feat/x`', '', '1. **[Layout]** (`main > div`) — Too wide', '2. **[Copy]** (`100×20` box) — Typo', '', '**Console errors**', '- `boom`'].join('\n'),
  }]);
  expect(bridge.preview).toHaveBeenCalledWith('upstream', slot);
  expect(openChat).toHaveBeenCalledTimes(sessionId === SESSION ? 1 : 0);
  expect(opened).not.toHaveBeenCalled();
});

test.each(destinations)('console selections reach $name without colour codes or attachments', async ({ slot, sessionId }) => {
  const { annotate, sent, openChat, bridge } = annotateHarness();
  const out = await annotate({ ...slot, kind: 'console', fromLine: 3, toLine: 4, lines: ['\u001B[31mError\u001B[0m: bad', 'at x'], tag: 'bug', note: 'Why?', command: 'npm test', exitCode: 1 });
  expect(out).toEqual({ sessionId, screenshotPath: null, messageSent: true });
  expect(sent).toEqual([{
    kind: 'message', sessionId, attachments: [],
    text: '**Console annotation** · bug · lines 3–4 · command `npm test` · exit 1\n\nWhy?\n\n```\nError: bad\nat x\n```',
  }]);
  if (sessionId === WORKSPACE) expect(bridge.preview).toHaveBeenCalledWith('upstream', slot);
  expect(openChat).toHaveBeenCalledTimes(sessionId === SESSION ? 1 : 0);
});

test.each([
  ['UPDATE worktree_sessions SET handed_off_at = 2', /handed off/],
  ['UPDATE worktree_sessions SET discarded_at = 2', /discarded/],
  ['UPDATE worktrees SET removed_at = 2', /no live pairing workspace/],
] as const)('workspace annotations refuse %s without sending to Lead', async (change, reason) => {
  const { conn, annotate, sent, openChat } = annotateHarness();
  conn.db.exec(change);
  await expect(annotate({ sessionId: WORKSPACE, kind: 'console', fromLine: 1, toLine: 1, lines: ['error'], tag: 'bug', note: '' })).rejects.toThrow(reason);
  expect(sent).toEqual([]);
  expect(openChat).not.toHaveBeenCalled();
});

test('web annotations need a running page and at least one pin', async () => {
  const { annotate } = annotateHarness();
  const pin = { n: 1, mode: 'box', category: 'bug', note: '', rect: { x: 0, y: 0, width: 1, height: 1 } } as const;
  await expect(annotateHarness(false).annotate({ kind: 'web', route: '/', viewport: { width: 400, height: 400 }, pins: [pin] })).rejects.toThrow('not running');
  await expect(annotate({ kind: 'web', route: '/', viewport: { width: 400, height: 400 }, pins: [] })).rejects.toThrow('1 to 20');
});

test('a live capture of the owner\'s page is kept as it is when it is a sound PNG or JPEG', async () => {
  const saved = await saveClientAnnotatedScreenshot(records, live('png', PNG), { now: () => 7 });
  expect(saved).toEqual({ screenshotPath: 'qa/annotate-7.png', absolutePath: join(records, 'qa', 'annotate-7.png') });
  expect(readFileSync(join(records, 'qa', 'annotate-7.png'))).toEqual(PNG);
  const jpeg = Buffer.from('ffd8ffe0', 'hex');
  expect(await saveClientAnnotatedScreenshot(records, live('jpeg', jpeg), { now: () => 8 })).toMatchObject({ screenshotPath: 'qa/annotate-8.jpg' });
  expect(readFileSync(join(records, 'qa', 'annotate-8.jpg'))).toEqual(jpeg);
});

test('a live capture that is not an image of the claimed type or is over 2.5 MB is refused', async () => {
  expect(await saveClientAnnotatedScreenshot(records, live('png', Buffer.from('not a png')))).toBeNull();
  expect(await saveClientAnnotatedScreenshot(records, live('jpeg', PNG))).toBeNull();
  expect(await saveClientAnnotatedScreenshot(records, 'data:text/html;base64,AAAA')).toBeNull();
  expect(await saveClientAnnotatedScreenshot(records, live('png', Buffer.concat([PNG, Buffer.alloc(2_500_000)])))).toBeNull();
});

test('a web annotation without a usable live screenshot still sends its pins and says why, and never opens a headless browser', async () => {
  const web = { kind: 'web' as const, route: '/', viewport: { width: 400, height: 400 }, pins: [{ n: 1, mode: 'box' as const, category: 'bug' as const, note: 'Off', rect: { x: 0, y: 0, width: 5, height: 5 } }] };
  const missing = annotateHarness();
  expect(await missing.annotate(web)).toEqual({ sessionId: SESSION, screenshotPath: null, messageSent: true });
  expect(missing.sent).toEqual([{ kind: 'message', sessionId: SESSION, attachments: [], text: expect.stringContaining('_No screenshot: no screenshot was captured (open in Relay’s Preview Browser or enable Live tab capture to include one)') }]);
  const invalid = annotateHarness();
  expect(await invalid.annotate({ ...web, screenshotDataUrl: 'data:image/png;base64,AAAA' })).toMatchObject({ screenshotPath: null });
  expect(invalid.sent).toEqual([expect.objectContaining({ attachments: [], text: expect.stringContaining('_No screenshot: the captured image was invalid or exceeded the 2.5 MB limit') })]);
  expect(missing.opened).not.toHaveBeenCalled();
  expect(invalid.opened).not.toHaveBeenCalled();
});
