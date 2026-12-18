// @vitest-environment jsdom
import type { RpcOutput } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { DocEditorSheet } from './DocEditorSheet';
import type { ProjectFile } from './files-grouping';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };

const M72 = '71111111-2222-4333-8444-555555555555';
const SLICE = '11111111-1111-4111-8111-111111111111';
const attached = (target: 'milestone' | 'slice', id: string, code: string, title: string): ProjectFile['attachments'][number] => ({
  target, id, code, title, milestoneId: M72, milestoneCode: 'M72', milestoneTitle: 'Relay Design System', milestoneStatus: 'active', milestoneArchived: false, milestonePosition: 72, note: '',
});
const DOC: ProjectFile = {
  path: 'docs/arch.md', kind: 'doc', name: 'arch.md', title: 'Architecture', summary: 'Locked roles', alwaysInclude: false, bytes: 40, mtimeMs: 1, origin: null,
  attachments: [attached('milestone', M72, 'M72', 'Relay Design System'), attached('slice', SLICE, 'M72/04', 'Documents screen')],
};
const READ: RpcOutput<'files.readDoc'> = { path: 'docs/arch.md', title: 'Architecture', summary: 'Locked roles', alwaysInclude: false, body: '# Roles\n\nFour of them.', bytes: 40, mtimeMs: 1 };

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

/** The editor on a fake wire: `answer` and `fail` settle the newest call of a name, `calls` lists what each was sent. */
function renderEditor(file: ProjectFile | null) {
  const sent: Sent[] = [];
  const onClose = vi.fn();
  const onChanged = vi.fn();
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><DocEditorSheet projectId="p1" file={file} onClose={onClose} onChanged={onChanged} /></TooltipProvider></TransportProvider>));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  return {
    onClose,
    onChanged,
    calls: (name: string) => named(name).map((message) => message.call?.input),
    answer: (name: string, output: object = { ok: true }) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
  };
}

const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
const buttonIn = (scope: ParentNode, text: string) => {
  const found = Array.from(scope.querySelectorAll<HTMLElement>('button, [role="radio"]')).find((each) => each.textContent?.trim() === text || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string, scope: ParentNode = sheet()) => act(() => buttonIn(scope, text).click());
/** The topmost dialog: a confirmation over the sheet. */
const topDialog = () => Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).at(-1) as HTMLElement;
const type = (label: string, text: string) => act(() => {
  const field = sheet().querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`) as HTMLInputElement;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set?.call(field, text);
  field.dispatchEvent(new Event('input', { bubbles: true }));
});
const save = () => buttonIn(sheet(), 'Save') as HTMLButtonElement;

test('a new doc saves its title, summary, pin and body as a new Living Doc, then closes; a refusal says why and keeps the sheet', async () => {
  const screen = renderEditor(null);
  expect(sheet().textContent).toContain('New doc');
  expect(screen.calls('files.readDoc')).toEqual([]);
  expect(sheet().textContent).toContain('Save the doc to attach it to a milestone or slice.');
  expect(save().disabled).toBe(true);

  type('Title', '  House style  ');
  type('Summary', 'How we write');
  type('Markdown body', 'x'.repeat(4000));
  expect(sheet().textContent).toContain('Unsaved changes');
  expect(sheet().textContent).toContain('saves about 1.0k tokens per step');
  await act(() => (sheet().querySelector('[role="switch"]') as HTMLElement).click());
  expect(sheet().textContent).toContain('about 1.0k tokens each');

  click('Save');
  expect(screen.calls('files.saveDoc')).toEqual([{ title: 'House style', summary: 'How we write', alwaysInclude: true, body: 'x'.repeat(4000) }]);
  await screen.fail('files.saveDoc', 'Name taken');
  expect(sheet().querySelector('[role="alert"]')?.textContent).toBe('Not saved: Name taken');
  expect(screen.onClose).not.toHaveBeenCalled();

  click('Save');
  await screen.answer('files.saveDoc', { path: 'docs/house-style.md', title: 'House style', summary: 'How we write', alwaysInclude: true, bytes: 4000, mtimeMs: 2 });
  expect(screen.onChanged).toHaveBeenCalledOnce();
  expect(screen.onClose).toHaveBeenCalledOnce();
});

test('an existing doc reads in full, previews its Markdown, and saves under its own path', async () => {
  const screen = renderEditor(DOC);
  expect(sheet().className).toContain('[&>header]:border-hairline');
  expect(document.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('Reading the doc');
  expect(screen.calls('files.readDoc')).toEqual([{ path: 'docs/arch.md' }]);
  await screen.fail('files.readDoc', 'Gone');
  expect(sheet().querySelector('[role="alert"]')?.textContent).toContain('Gone');
  click('Retry');
  await screen.answer('files.readDoc', READ);

  expect((sheet().querySelector('textarea') as HTMLTextAreaElement).value).toBe(READ.body);
  expect(save().disabled).toBe(true);
  click('Preview');
  expect(sheet().querySelector('header h2')?.textContent).toBe(DOC.name);
  expect(sheet().querySelector('[aria-label="Preview"]')?.className).toContain('border-hairline');
  expect(sheet().querySelector('h1')?.textContent).toBe('Roles');
  click('Edit');
  type('Summary', 'Four runtime roles');
  click('Save');
  expect(screen.calls('files.saveDoc')).toEqual([{ path: 'docs/arch.md', title: 'Architecture', summary: 'Four runtime roles', alwaysInclude: false, body: READ.body }]);
});

test('attachments detach one by one and Attach opens the picker for this doc; a failed detach says why', async () => {
  const screen = renderEditor(DOC);
  await screen.answer('files.readDoc', READ);
  expect(Array.from(sheet().querySelectorAll('[aria-label^="Detach"]'), (each) => each.getAttribute('aria-label'))).toEqual(['Detach M72', 'Detach M72/04']);

  click('Detach M72/04');
  expect(screen.calls('roadmap.detach')).toEqual([{ target: 'slice', sliceId: SLICE, path: 'docs/arch.md' }]);
  await screen.fail('roadmap.detach', 'Busy');
  expect(sheet().textContent).toContain("Couldn't detach M72/04: Busy");
  click('Detach M72');
  expect(screen.calls('roadmap.detach').at(-1)).toEqual({ target: 'milestone', milestoneId: M72, path: 'docs/arch.md' });
  await screen.answer('roadmap.detach');
  expect(screen.onChanged).toHaveBeenCalledOnce();

  click('Attach to milestone/slice');
  expect(topDialog().textContent).toContain('Attach this file to a milestone or slice');
});

test('closing with unsaved changes asks first; Keep editing stays, Discard closes', async () => {
  const screen = renderEditor(DOC);
  await screen.answer('files.readDoc', READ);
  click('Cancel');
  expect(screen.onClose).toHaveBeenCalledOnce(); // nothing changed: no question

  type('Title', 'Architecture v2');
  click('Cancel');
  expect(topDialog().textContent).toContain('Discard changes?');
  click('Keep editing', topDialog());
  expect(screen.onClose).toHaveBeenCalledOnce();
  expect((sheet().querySelector('input[aria-label="Title"]') as HTMLInputElement).value).toBe('Architecture v2');
  click('Cancel');
  click('Discard', topDialog());
  expect(screen.onClose).toHaveBeenCalledTimes(2);
});

test('Delete doc confirms, names the attachments it detaches, and closes once the doc is gone', async () => {
  const screen = renderEditor(DOC);
  await screen.answer('files.readDoc', READ);
  click('Delete doc');
  expect(topDialog().textContent).toContain('2 attachments on milestones and slices will be detached.');
  click('Delete', topDialog());
  expect(screen.calls('files.delete')).toEqual([{ paths: ['docs/arch.md'] }]);
  await screen.answer('files.delete', { deleted: ['docs/arch.md'], detached: 2, freedBytes: 40 });
  expect(screen.onChanged).toHaveBeenCalledOnce();
  expect(screen.onClose).toHaveBeenCalled();
});
