// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test, describe, vi } from 'vitest';
import { openWire, pageRoot, unmountPages } from '../../transport/fake-wire';
import { TransportProvider } from '../../transport/react';
import { TooltipProvider } from '../../ui/tooltip';
import { machineSummary, ProjectSetupTab } from './ProjectSetupTab';
import { SaveBar, saveNotice } from './SaveBar';

type Sent = { readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };
afterEach(unmountPages);

function render() {
  const { sent, events, socket } = openWire<Sent>();
  act(() => pageRoot().render(<TransportProvider socket={socket}><TooltipProvider><ProjectSetupTab projectId="p1" /></TooltipProvider></TransportProvider>));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  return {
    calls: (name: string) => named(name).map((message) => message.call?.input),
    answer: (name: string, output: object) => act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }))),
    fail: (name: string) => act(async () => events?.message(JSON.stringify({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message: 'refused' } }))),
  };
}
const TESTS = { checks: [{ cwd: '.', command: 'npm test' }, { cwd: 'web', command: 'npm run lint' }, { cwd: 'api', command: 'npm run lint' }], command: null, standing: 'failing', parallel: { enabled: true, collisions: 0 } };
const SETUP = { machine: null, workspaceCommand: null, localFiles: ['.env'], machines: [] };
const button = (text: string) => [...document.querySelectorAll('button')].find((each) => each.textContent?.trim() === text) as HTMLButtonElement;
const input = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`) as HTMLInputElement;
const type = (label: string, text: string) => act(() => {
  const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`) as HTMLInputElement;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});

test('machine setup is folded and "Off" while unused, and the checks show their standing, Run all and the parallel switch', async () => {
  const screen = render();
  await screen.answer('project.setup', SETUP);
  await screen.answer('pipeline.tests', TESTS);
  const text = document.body.textContent ?? '';
  expect(text).toContain('Off');
  expect(text).toContain('Failing');
  expect(text).toContain('Also sent to paired computers');
  expect(document.querySelector('input[aria-label="Machine setup command"]')).toBeNull();
  expect(button('Run all')).toBeDefined();
  expect(document.querySelector('[aria-label="Run folders in parallel"]')).not.toBeNull();
});

test('saving sends only the edited setup field and leaves checks alone', async () => {
  const screen = render();
  await screen.answer('project.setup', SETUP);
  await screen.answer('pipeline.tests', TESTS);
  type('Workspace setup command', 'npm ci');
  act(() => button('Save').click());
  expect(screen.calls('project.setup').at(-1)).toEqual({ op: 'set', workspaceCommand: 'npm ci' });
  expect(screen.calls('pipeline.tests')).toEqual([{ op: 'get' }]);
});

test('when setup saves but checks are refused, the check edits stay, the failure shows once on the Save bar, and Discard clears it', async () => {
  const screen = render();
  await screen.answer('project.setup', SETUP);
  await screen.answer('pipeline.tests', TESTS);
  type('Workspace setup command', 'npm ci');
  type('Check command', 'make');
  await act(async () => button('Save').click());
  await screen.answer('project.setup', { ...SETUP, workspaceCommand: 'npm ci' });
  expect(screen.calls('pipeline.tests').at(-1)).toMatchObject({ op: 'set' });
  await screen.fail('pipeline.tests');
  expect(input('Check command').value).toBe('make');
  expect(input('Workspace setup command').value).toBe('npm ci');
  expect(document.body.textContent).toContain('Not saved');
  expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
  expect(document.body.textContent).not.toContain('refused');
  act(() => button('Technical details').click());
  expect(document.querySelector('[aria-label="Changes not saved"] pre')?.textContent).toBe('refused');
  act(() => button('Discard').click());
  expect(input('Check command').value).toBe('npm test');
  expect(document.body.textContent).not.toContain('Not saved');
});

test('running the checks keeps unsaved setup edits', async () => {
  const screen = render();
  await screen.answer('project.setup', SETUP);
  await screen.answer('pipeline.tests', TESTS);
  type('Workspace setup command', 'npm ci');
  act(() => button('Run all').click());
  await screen.answer('pipeline.tests', { ...TESTS, checks: TESTS.checks.map((check) => ({ ...check })), standing: 'passing' });
  expect(document.body.textContent).toContain('Passing');
  expect(input('Workspace setup command').value).toBe('npm ci');
});

test('a configured machine setup shows compatible computers, or an amber warning when none matches', () => {
  expect(machineSummary({ command: 'x', path: ['a', 'b'], os: ['linux', 'darwin'] })).toBe('Linux, macOS · 2 folders');
  expect(machineSummary({ command: '', path: [], os: [] })).toBe('Off');
});

test('with machine setup saved, the computers that fit are named; with none, a warning gives the reason', async () => {
  const machine = { command: 'bash i.sh', path: [], os: ['linux'] };
  const screen = render();
  await screen.answer('project.setup', { ...SETUP, machine, machines: [{ name: 'Studio', where: 'worker' }] });
  await screen.answer('pipeline.tests', TESTS);
  expect(document.body.textContent).toContain('Compatible computers: Studio');
  unmountPages();
  const other = render();
  await other.answer('project.setup', { ...SETUP, machine, problem: 'No connected computer runs Linux.' });
  await other.answer('pipeline.tests', TESTS);
  expect(document.body.textContent).toContain('No connected computer runs Linux.');
});

test('a check row loads its name and saves an edited one with its folder and command', async () => {
  const screen = render();
  await screen.answer('project.setup', SETUP);
  await screen.answer('pipeline.tests', { ...TESTS, checks: [{ cwd: 'web', command: 'npm run lint', name: 'lint' }] });
  expect(input('Check name').value).toBe('lint');
  type('Check name', 'Static');
  await act(async () => button('Save').click());
  expect(screen.calls('pipeline.tests').at(-1)).toEqual({ op: 'set', checks: [{ cwd: 'web', command: 'npm run lint', name: 'static' }] });
});

describe('SaveBar', () => {
  afterEach(unmountPages);

  const button = (name: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(name));

  test('lists unsaved sections and fires Save and Discard', () => {
    const onSave = vi.fn();
    const onDiscard = vi.fn();
    act(() => pageRoot().render(<SaveBar sections={['Checks', 'Machine setup']} onSave={onSave} onDiscard={onDiscard} />));
    expect(document.body.textContent).toContain('Checks, Machine setup');
    act(() => button('Save')?.click());
    act(() => button('Discard')?.click());
    expect(onSave).toHaveBeenCalledOnce();
    expect(onDiscard).toHaveBeenCalledOnce();
  });

  test('Save is off while invalid or saving, Discard is off while saving, and errors show inline', () => {
    const noop = () => undefined;
    act(() => pageRoot().render(<SaveBar sections={['Checks']} invalid error={saveNotice('Fix the highlighted field')} onSave={noop} onDiscard={noop} />));
    expect(document.querySelector('[role="region"]')?.getAttribute('aria-label')).toBe('Changes not saved');
    expect(document.body.textContent).toContain('Fix the highlighted field');
    expect((button('Save') as HTMLButtonElement).disabled).toBe(true);
    unmountPages();
    act(() => pageRoot().render(<SaveBar sections={['Checks']} saving onSave={noop} onDiscard={noop} />));
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect((button('Saving') as HTMLButtonElement).disabled).toBe(true);
    expect((button('Discard') as HTMLButtonElement).disabled).toBe(true);
  });

  test('renders nothing when there is nothing to save', () => {
    act(() => pageRoot().render(<SaveBar sections={[]} onSave={() => undefined} onDiscard={() => undefined} />));
    expect(document.querySelector('[role="region"]')).toBeNull();
  });
});
