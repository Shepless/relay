// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { PipelinePublishStage } from './PipelinePublishStage';

const bindings = (target: object) => ({
  deployment: { target, source: 'saved', problem: null },
  preview: { integrationKey: 'local-docker', connectionId: null, source: 'default' },
  events: { integrationKey: 'relay', connectionId: null, source: 'default' },
  work: { integrationKey: 'relay-local', connectionId: null, source: 'default' },
});
const host = (state: string) => ({ version: '1', updateAvailable: null, capabilities: { gh: { installed: state !== 'missing', state, version: null, detail: null }, docker: { installed: true, state: 'ready', version: null, detail: null, daemonRunning: true, composeAvailable: true, viaSidecar: false } } });

/** The sections the stage has told the Save bar are unsaved, latest first. */
let reported: (string | null)[] = [];
async function setup(target: object, gh: string) {
  reported = [];
  const report = (name: string, form: object | null) => void reported.unshift(form === null ? null : name);
  const screen = renderOnWire(<PipelinePublishStage projectId="p1" target="main" policy="manual" ready busy={false} set={() => Promise.resolve(true)} report={report} />);
  await screen.answer('integrations.bindings', bindings(target));
  await screen.show('host', host(gh));
  return screen;
}
const type = (label: string, text: string) =>
  act(() => {
    const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const toggle = () => document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Create GitHub Release"]') as HTMLButtonElement;
afterEach(unmountPages);

test.each([
  { target: { integrationKey: 'relay', mode: 'tag' } },
  { target: { integrationKey: 'local-docker', registry: 'localhost:5000', image: 'me/app' } },
])('a $target.integrationKey publisher saves the Create GitHub Release toggle at once', async ({ target }) => {
  const screen = await setup(target, 'ready');
  act(() => toggle().click());
  expect(screen.calls('integrations.bindings').at(-1)).toEqual({ op: 'save', binding: { area: 'deployment', ...target, githubRelease: true } });
  // the switch waits for the answer without reporting an unsaved edit, and a refusal leaves it as saved
  expect([toggle().disabled, toggle().getAttribute('aria-checked'), reported]).toEqual([true, 'false', []]);
  await screen.fail('integrations.bindings', 'disk full');
  expect([toggle().disabled, toggle().getAttribute('aria-checked'), reported]).toEqual([false, 'false', []]);
});

test('with typed edits pending, the toggle joins them for the Save bar instead of saving them unasked', async () => {
  const screen = await setup({ integrationKey: 'local-docker', registry: 'localhost:5000', image: 'me/app' }, 'ready');
  type('Image', 'me/other');
  act(() => toggle().click());
  expect([screen.calls('integrations.bindings'), toggle().getAttribute('aria-checked'), reported[0]]).toEqual([[{ op: 'get' }], 'true', 'Releases']);
});

test('without a working gh the toggle cannot be switched on, but one already on can be switched off at once', async () => {
  const screen = await setup({ integrationKey: 'relay', mode: 'tag' }, 'missing');
  expect(toggle().disabled).toBe(true);
  expect(document.body.textContent).toContain('Install GitHub CLI');
  expect(screen.calls('integrations.bindings')).toHaveLength(1);
  unmountPages();

  const on = await setup({ integrationKey: 'relay', mode: 'tag', githubRelease: true }, 'missing');
  expect(toggle().disabled).toBe(false);
  act(() => toggle().click());
  expect(on.calls('integrations.bindings').at(-1)).toEqual({ op: 'save', binding: { area: 'deployment', integrationKey: 'relay', mode: 'tag' } });
});
