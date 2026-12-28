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

async function setup(target: object, gh: string) {
  const screen = renderOnWire(<PipelinePublishStage projectId="p1" target="main" policy="manual" ready busy={false} set={() => undefined} />);
  await screen.answer('integrations.bindings', bindings(target));
  await screen.show('host', host(gh));
  return screen;
}
const toggle = () => document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Create GitHub Release"]') as HTMLButtonElement;
const save = () => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.trim() === 'Save') as HTMLButtonElement;
afterEach(unmountPages);

test.each([
  { target: { integrationKey: 'relay', mode: 'tag' } },
  { target: { integrationKey: 'local-docker', registry: 'localhost:5000', image: 'me/app' } },
])('a $target.integrationKey publisher saves the Create GitHub Release toggle', async ({ target }) => {
  const screen = await setup(target, 'ready');
  act(() => toggle().click());
  act(() => save().click());
  expect(screen.calls('integrations.bindings').at(-1)).toEqual({ op: 'save', binding: { area: 'deployment', ...target, githubRelease: true } });
});

test('without a working gh the toggle cannot be switched on, but one already on can be switched off', async () => {
  const screen = await setup({ integrationKey: 'relay', mode: 'tag' }, 'missing');
  expect(toggle().disabled).toBe(true);
  expect(document.body.textContent).toContain('Install GitHub CLI');
  act(() => save().click());
  expect(screen.calls('integrations.bindings')).toHaveLength(1);
  unmountPages();

  const on = await setup({ integrationKey: 'relay', mode: 'tag', githubRelease: true }, 'missing');
  expect(toggle().disabled).toBe(false);
  act(() => toggle().click());
  act(() => save().click());
  expect(on.calls('integrations.bindings').at(-1)).toEqual({ op: 'save', binding: { area: 'deployment', integrationKey: 'relay', mode: 'tag' } });
});
