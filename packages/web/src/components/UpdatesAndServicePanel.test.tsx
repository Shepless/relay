// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { UpdatesAndServicePanel } from './UpdatesAndServicePanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Status = NonNullable<ComponentProps<typeof UpdatesAndServicePanel>['status']>;
const roots: Root[] = [];
const service = (mode: NonNullable<Status['installMode']>, extra: object = {}) => ({ mode, installed: true, enabled: true, running: true, unitName: 'relay.service', ...extra });

function show(status: Status | null, props: Partial<ComponentProps<typeof UpdatesAndServicePanel>> = {}) {
  const onCheck = vi.fn();
  const onUpdate = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<UpdatesAndServicePanel status={status} busy={null} disabled={false} onCheck={onCheck} onUpdate={onUpdate} outcome={null} registry={<div>Registry picker</div>} {...props} />));
  return { onCheck, onUpdate };
}
const text = () => document.body.textContent ?? '';
const press = (label: string) => act(() => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.trim() === label)?.click());

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

test('a systemd install with an update waiting offers Update now and Release notes, and checks on demand', () => {
  const { onCheck, onUpdate } = show({ version: '3.35.0', updateAvailable: '3.36.0', installMode: 'native-systemd', service: service('native-systemd'), updateInfo: { checkedAt: 1_700_000_000_000, releaseNotesUrl: 'https://notes.test/3.36', updating: false, stage: null } });
  expect(text()).toContain('Native · systemd');
  expect(text()).toContain('v3.35.0');
  expect(text()).toContain('v3.36.0 is available');
  expect(text()).toContain('systemd user unit relay.service');
  expect(text()).not.toContain('Registry picker');
  expect(document.querySelector('a')?.getAttribute('href')).toBe('https://notes.test/3.36');
  press('Check now');
  press('Update now');
  expect([onCheck.mock.calls.length, onUpdate.mock.calls.length]).toEqual([1, 1]);
});

test('a Homebrew install never updates itself: it shows brew upgrade relay, copies it, and says when it cannot', async () => {
  const copied = vi.fn(() => Promise.resolve());
  vi.stubGlobal('navigator', { clipboard: { writeText: copied } });
  show({ version: '3.35.0', updateAvailable: '3.36.0', installMode: 'homebrew', service: service('homebrew', { unitName: null }) });
  expect(text()).toContain('Homebrew');
  expect(text()).toContain('Managed by brew services');
  expect(text()).not.toContain('Update now');
  press('Copy command');
  await act(async () => undefined);
  expect(copied).toHaveBeenCalledWith('brew upgrade relay');
  expect(document.querySelector('[role="alert"]')).toBeNull();
  vi.stubGlobal('navigator', {});
  press('Copy command');
  await act(async () => undefined);
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Copy failed: No clipboard outside a secure context');
});

test('an update in progress shows its stage and holds the buttons; up to date and a launchd agent read as such', () => {
  show({ version: '3.35.0', updateAvailable: '3.36.0', installMode: 'native-launchd', service: service('native-launchd', { enabled: false, unitName: 'dev.relay.server' }), updateInfo: { checkedAt: null, releaseNotesUrl: null, updating: true, stage: 'health check' } });
  expect(text()).toContain('Updating to v3.36.0 · health check');
  expect(text()).toContain('Not checked yet');
  expect(text()).toContain('launchd agent dev.relay.server');
  expect(text()).toContain('Not enabled');
  expect(document.querySelector<HTMLButtonElement>('button')?.disabled).toBe(true);
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  show({ version: '3.36.0', updateAvailable: null, installMode: 'native-launchd' }, { outcome: { ok: false, text: 'Check for updates failed: offline' } });
  expect(text()).toContain('Relay is up to date');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Check for updates failed: offline');
});

test('Docker keeps the registry picker and has no start-at-login row; before the view answers only the picker shows', () => {
  show({ version: '3.35.0', updateAvailable: null, installMode: 'docker' });
  expect(text()).toContain('Registry picker');
  expect(text()).not.toContain('Start at login');
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  show(null);
  expect(text()).toContain('Registry picker');
  expect(text()).not.toContain('Version');
});
