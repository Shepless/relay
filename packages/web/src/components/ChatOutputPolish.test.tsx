// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ChatItem } from './chat-exchanges';
import { ChatFeed, type ChatActions } from './ChatFeed';
import { ChatMarkdown } from './ChatMarkdown';
import { ToolDetailRow } from './ChatWork';
import { S1StepTrack } from './StepTrack';
import { CodeBlock } from './CodeBlock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom lays nothing out: lists get a 600 px viewport and rows 100 px, as a browser would draw them
vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);
vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
  return Number.parseFloat((this.firstElementChild as HTMLElement | null)?.style.height ?? '') || 0;
});
HTMLElement.prototype.scrollTo = function (this: HTMLElement, options?: ScrollToOptions | number) {
  this.scrollTop = typeof options === 'object' ? (options.top ?? 0) : 0;
};

const writeText = vi.fn(() => Promise.resolve());
const body = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join('\n');

beforeEach(() => {
  writeText.mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve({ ok: true, status: 200, headers: new Headers({ 'content-type': 'text/plain', 'content-length': String(body.length) }), text: () => Promise.resolve(body) })),
  );
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const draw = (node: ReactNode) => act(async () => createRoot(document.body.appendChild(document.createElement('div'))).render(node));
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const button = (text: string) => Array.from(document.querySelectorAll<HTMLElement>('button')).find((each) => each.textContent?.trim() === text || each.getAttribute('aria-label') === text);
const click = (element: HTMLElement | undefined) => act(async () => element?.click());

const answer = (id: number, text: string): ChatItem => ({ kind: 'assistant_message', id, ordinal: id, turnId: 1, at: 0, streaming: false, text });
const actions = (filesExist: ChatActions['filesExist']): ChatActions => ({
  answer: () => Promise.resolve(),
  loadSlicePlan: () => Promise.resolve(''),
  release: () => Promise.resolve(),
  move: () => Promise.resolve(),
  upload: () => Promise.resolve(''),
  fileUrl: (path) => `/api/file/p-a/${path}`,
  filesExist,
  loadItemBlob: () => Promise.resolve(''),
});

test('terminal output in a code block and a tool row shows colours and bold with no escape codes', async () => {
  // nF and two-byte escapes, and extended colours (colon and semicolon forms) whose last argument is a `1`, never read as bold
  const escapes = '\x1b]0;title\x07\x1b[2K\x1b(B\x1b=\x1b7\x1b[38:2::255:0:1m\x1b[58;2;255;0;1m';
  const output = [`\x1b[31mfailed\x1b[0m \x1b[1mbold\x1b[22m ${escapes}plain`, ...Array.from({ length: 59 }, (_, index) => `row ${index + 2}`)].join('\n');
  await draw(
    <>
      <CodeBlock lang="console" text={output} />
      <ToolDetailRow name="npm test" summary="" detail={output} />
    </>,
  );
  await click(button('npm test'));
  const blocks = Array.from(document.querySelectorAll('pre'));
  expect(blocks).toHaveLength(2);
  for (const block of blocks) {
    expect(block.textContent).not.toContain('\x1b');
  }
  // The colours sit on the first line, so unfold to see it (folding itself is covered in CodeBlock.test).
  for (const toggle of Array.from(document.querySelectorAll<HTMLElement>('button')).filter((each) => each.textContent === 'Show all 60 lines')) await click(toggle);
  for (const block of Array.from(document.querySelectorAll('pre'))) {
    expect(block.textContent?.split('\n')[0]).toBe('failed bold plain');
    expect(block.querySelector('.text-destructive')?.textContent).toBe('failed');
    expect(Array.from(block.querySelectorAll('.font-bold'), (each) => each.textContent)).toEqual(['bold']);
  }
});

test.each([
  ['a trailing code fence', (lines: string) => `Intro\n\n\`\`\`ts\n${lines}`],
  ['a trailing tool fence', (lines: string) => `Intro\n\n\`\`\`tool Bash\n${lines}`],
  ['a code block in a list item', (lines: string) => `- step\n\n  \`\`\`ts\n${lines.replace(/^/gm, '  ')}\n  \`\`\``],
])('%s never folds while the reply streams, and folds to 24 lines once it ends', async (_, reply) => {
  const text = reply(Array.from({ length: 30 }, (_, index) => `row ${index + 1}`).join('\n'));
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  const render = (streaming: boolean) => act(async () => root.render(<ChatMarkdown text={text} streaming={streaming} renderCard={() => null} />));
  const shown = () => document.querySelector('pre')?.textContent.match(/row \d+/g)?.length;

  await render(true);
  await click(button('Bash'));
  expect(shown()).toBe(30);
  expect(button('Show all 30 lines')).toBeUndefined();

  await render(false);
  expect(shown()).toBe(24);
  expect(button('Show all 30 lines')).toBeDefined();
});

test('a finished reply’s prose file references are checked in one batched call, and only an existing file opens the viewer at its line', async () => {
  const filesExist = vi.fn((paths: readonly string[]) => Promise.resolve(paths.filter((path) => path === 'src/app.ts' || path === '.github/workflows/ci.yml')));
  const tool: ChatItem = { kind: 'tool_call', id: 2, ordinal: 2, turnId: 1, at: 0, streaming: false, callId: 'c1', title: 'npm test', toolKind: 'execute', state: 'completed' };
  const items = [
    answer(1, 'See `src/app.ts:42`, `src/gone.ts`, the folder `src/components` and `npm test`.\n\n```sh\ncat `src/fenced.ts`\n```'),
    tool,
    answer(3, 'Also `.github/workflows/ci.yml`, `./../x.ts` and again `src/app.ts`.'),
  ];
  await draw(<ChatFeed turns={new Map()} items={items} running={false} openNeeds={null} actions={actions(filesExist)} />);
  await settle();
  expect(filesExist).toHaveBeenCalledTimes(1);
  expect(filesExist).toHaveBeenCalledWith(['.github/workflows/ci.yml', 'src/app.ts', 'src/gone.ts']);
  expect(button('.github/workflows/ci.yml')).toBeDefined(); // a dotted folder is still a path
  expect(button('src/gone.ts')).toBeUndefined(); // a missing file stays plain code
  await click(button('src/app.ts:42'));
  await settle();
  await settle();
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain('src/app.ts');
  expect(dialog?.querySelector('[aria-current="true"]')?.textContent).toBe('42line 42');
});

test('a finished Lead reply has Copy, which copies its whole Markdown verbatim', async () => {
  const markdown = '## Plan\n\nRun `npm test` **first**.\n\n```ts\nconst a = 1;\n```';
  await draw(<ChatFeed turns={new Map()} items={[answer(1, markdown)]} running={false} openNeeds={null} actions={actions(() => Promise.resolve([]))} />);
  await click(button('Copy reply'));
  expect(writeText).toHaveBeenCalledWith(markdown);
});

test('chat steps identify the current step and distinguish completed and failed work without colour', async () => {
  await draw(<S1StepTrack steps={[{ label: 'Plan', state: 'done' }, { label: 'Build', state: 'failed' }, { label: 'Repair', state: 'active' }]} />);
  const track = document.querySelector('ol[aria-label="Steps"]');
  expect(track?.querySelector('[aria-current="step"]')?.textContent).toBe('Repair, active');
  expect(Array.from(track?.querySelectorAll('li') ?? [], (step) => step.textContent)).toEqual(['Plan, done', 'Build, failed', 'Repair, active']);
  expect(track?.querySelector('li:first-child > .items-start .size-4')).not.toBeNull();
  expect(track?.querySelector('li:last-child > .items-end .size-4')).not.toBeNull();
  expect(track?.querySelectorAll('li > .flex-1[aria-hidden]')).toHaveLength(2);
});
