// @vitest-environment jsdom
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { act, type ComponentProps } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { UpdatesAndServicePanel } from './UpdatesAndServicePanel';
type Status = NonNullable<ComponentProps<typeof UpdatesAndServicePanel>['status']>;
const service = (mode: NonNullable<Status['installMode']>, extra: object = {}) => ({ mode, installed: true, enabled: true, running: true, unitName: 'relay.service', ...extra });
function show(status: Status | null, props: Partial<ComponentProps<typeof UpdatesAndServicePanel>> = {}) {
  const onCheck = vi.fn();
  const onUpdate = vi.fn();
  const root = pageRoot();
  act(() => root.render(<UpdatesAndServicePanel status={status} busy={null} disabled={false} onCheck={onCheck} onUpdate={onUpdate} outcome={null} registry={<div>Registry picker</div>} {...props} />));
  return { onCheck, onUpdate };
}
const press = (label: string) => act(() => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.trim() === label)?.click());
afterEach(() => { unmountPages(); vi.unstubAllGlobals(); });
test('a systemd install with an update waiting offers Update now and Release notes, and checks on demand', () => {
  const { onCheck, onUpdate } = show({ version: '3.35.0', updateAvailable: '3.36.0', installMode: 'native-systemd', service: service('native-systemd'), updateInfo: { checkedAt: 1_700_000_000_000, releaseNotesUrl: 'https://notes.test/3.36', updating: false, stage: null } });
  expect(document.querySelector('a')?.getAttribute('href')).toBe('https://notes.test/3.36');
  press('Check now');
  press('Update now');
  expect([onCheck.mock.calls.length, onUpdate.mock.calls.length]).toEqual([1, 1]);
});
test('a Homebrew install never updates itself: it shows brew upgrade relay, copies it, and says when it cannot', async () => {
  const copied = vi.fn(() => Promise.resolve());
  vi.stubGlobal('navigator', { clipboard: { writeText: copied } });
  show({ version: '3.35.0', updateAvailable: '3.36.0', installMode: 'homebrew', service: service('homebrew', { unitName: null }) });
  press('Copy command');
  await act(async () => undefined);
  expect(copied).toHaveBeenCalledWith('brew upgrade relay');
  expect(document.querySelector('[role="alert"]')).toBeNull();
  vi.stubGlobal('navigator', {});
  press('Copy command');
  await act(async () => undefined);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t copy the command');
  expect(document.body.textContent).toContain('Open Relay over HTTPS to copy to the clipboard.');
});
test('renders calm Up to date and Start at login status cues without update callout, and shows progress while updating', () => {
  const cases = [
    [service('native-systemd', { enabled: true, installed: true }), 'Enabled'],
    [service('native-systemd', { enabled: false, installed: true }), 'Not enabled'],
    [service('native-direct', { enabled: false, installed: false, unitName: null }), 'Not installed'],
  ] as const;
  for (const [svc, expected] of cases) {
    unmountPages();
    show({ version: '3.70.0', updateAvailable: null, installMode: svc.mode, service: svc });
    expect(document.body.textContent).toContain('Up to date');
    expect(document.body.textContent).not.toContain('is available');
    expect(document.body.textContent).toContain(expected);
  }
  unmountPages();
  show({ version: '3.70.0', updateAvailable: '3.71.0', installMode: 'native-systemd', service: service('native-systemd'), updateInfo: { checkedAt: 1_700_000_000_000, releaseNotesUrl: null, updating: true, stage: 'verifying' } });
  expect(document.querySelector('[role="status"]')?.textContent).toContain('Updating to v3.71.0 · verifying');
});
