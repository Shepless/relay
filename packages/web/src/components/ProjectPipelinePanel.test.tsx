// @vitest-environment jsdom
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { act, useState } from 'react';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { ProjectPipelinePanel } from './ProjectPipelinePanel';
import { type CompanionImage } from '@relay-v3/contract';
import { PipelineCompanionsEditor } from './PipelineCompanionsEditor';
import { PipelinePublishStage } from './PipelinePublishStage';
Element.prototype.scrollIntoView = () => undefined;
function render() {
  return renderOnWire(<ProjectPipelinePanel projectId="p1" />);
}
const TAG = { integrationKey: 'relay', mode: 'tag' } as const;
const bindings = (target: object, source = 'saved', problem: string | null = null, suggestedCompanions: readonly object[] = []) => ({
  deployment: { target, source, problem, ...(suggestedCompanions.length > 0 ? { suggestedCompanions } : {}) },
  preview: { integrationKey: 'local-docker', connectionId: null, source: 'default' },
  events: { integrationKey: 'relay', connectionId: null, source: 'default' },
  work: { integrationKey: 'relay-local', connectionId: null, source: 'default' },
});
const connection = (id: string, label: string, status = 'connected') => ({
  id, integrationKey: 'docker-registry', label, config: { registry: 'docker.io', username: 'me' }, hasSecret: true, secretHint: '••••a1b2',
  status, lastTestedAt: null, lastError: null, createdAt: 0, updatedAt: 0,
});
const PREVIEW = {
  state: 'running', url: 'http://10.99.0.10:4173', pinned: false, services: [], adapter: 'web-compose', target: null, targets: [], config: null, externalAvailable: true,
  surface: 'web', capabilities: { worktrees: false, multiService: true, stdin: false, httpProxy: true, exec: true, browserInspect: true },
};
const COMPOSE = { kind: 'web-compose', composeFile: 'docker-compose.yml', devBridge: false };
const STATUS = (connected: boolean) => ({ checkoutBranch: 'dev', checkoutMatchesTarget: false, github: { connected, repo: connected ? 'o/r' : null, reason: connected ? null : 'gh is not signed in' } });

/** Mounts the panel and answers the Code and Releases reads; `show` pushes views. */
async function setup({ settings = { targetBranch: 'main', deliveryMode: 'direct', releasePolicy: 'manual' }, connected = false, target = TAG as object, source = 'saved', problem = null as string | null, suggested = [] as readonly object[] } = {}) {
  const screen = render();
  await screen.answer('release.settings', { settings, status: STATUS(connected) });
  await screen.answer('integrations.bindings', bindings(target, source, problem, suggested));
  return screen;
}
const radios = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>(`[aria-label="${label}"] button`));
const radio = (label: string, text: string) => radios(label).find((each) => each.textContent?.startsWith(text)) as HTMLButtonElement;
const segmentOn = (label: string) => Array.from(document.querySelectorAll(`[aria-label="${label}"] [data-state="on"]`)).map((each) => each.textContent);
const choose = (label: string, text: string) => act(() => radio(label, text).click());
/** The tab's Save bar button, absent while nothing is unsaved. */
const save = () => Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === 'Save');
/** No Save available: the bar is hidden or its Save is off. */
const saveOff = () => save()?.disabled !== false;
const button = (text: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text) as HTMLButtonElement;
const field = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`) as HTMLInputElement;
const type = (label: string, text: string) =>
  act(() => {
    const input = field(label);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const releases = () => document.querySelector('section[aria-label="Releases"]')?.textContent;
const combobox = (label: string) => document.querySelector<HTMLElement>(`[role="combobox"][aria-label="${label}"]`) as HTMLElement;
const options = () => Array.from(document.querySelectorAll('[role="option"]'));
const pick = (label: string, text: string) => {
  act(() => void combobox(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  act(() => (options().find((option) => option.textContent?.startsWith(text)) as HTMLElement).click());
};
afterEach(() => { unmountPages(); vi.useRealTimers(); window.location.hash = ''; });
test('Code saves each pick at once and the target branch through the Save bar, badges gh, shows the HEAD mismatch and locks pull requests until gh is signed in', async () => {
  const screen = await setup();
  expect([radio('Merge method', 'Pull request').disabled, document.body.textContent]).toEqual([true, expect.stringContaining('Sign in to gh')]);
  choose('Merge method', 'Milestone');
  await screen.answer('release.settings', { settings: { targetBranch: 'main', deliveryMode: 'milestone_branch' }, status: STATUS(false) });
  expect(segmentOn('Milestone branch lands')).toEqual(['Direct']);
  expect((document.querySelector('[aria-label="Milestone branch lands"] button:last-child') as HTMLButtonElement).disabled).toBe(true);
  type('Target branch', ' release ');
  act(() => save()?.click());
  await screen.answer('release.settings', { settings: { targetBranch: 'release', deliveryMode: 'milestone_branch' }, status: STATUS(true) });
  act(() => (document.querySelector('[aria-label="Milestone branch lands"] button:last-child') as HTMLButtonElement).click());
  expect(Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Milestone branch lands"] button')).map((each) => each.disabled)).toEqual([true, true]);
  await screen.answer('release.settings', { settings: { targetBranch: 'release', deliveryMode: 'milestone_branch', milestoneMergeMode: 'pull_request' }, status: STATUS(true) });
  choose('Merge method', 'Pull request');
  await screen.answer('release.settings', { settings: { targetBranch: 'release', deliveryMode: 'pull_request' }, status: STATUS(true) });
  expect(document.querySelector('[aria-label="Milestone branch lands"]')).toBeNull(); // only the chosen mode shows its own choice
  act(() => (document.querySelector('[aria-label="Pull request merge"] button:last-child') as HTMLButtonElement).click());
  expect(Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Pull request merge"] button')).map((each) => each.disabled)).toEqual([true, true]);
  expect(screen.calls('release.settings')).toEqual([
    { op: 'get' }, { op: 'set', changes: { deliveryMode: 'milestone_branch' } }, { op: 'set', changes: { targetBranch: 'release' } },
    { op: 'set', changes: { milestoneMergeMode: 'pull_request' } }, { op: 'set', changes: { deliveryMode: 'pull_request' } }, { op: 'set', changes: { prMergeMode: 'auto' } },
  ]);
});
test('the Save bar discards typed edits, and a failed save clears once the edit is reverted', async () => {
  const screen = await setup();
  type('Target branch', 'release');
  act(() => button('Discard').click());
  expect([field('Target branch').value, save()]).toEqual(['main', undefined]);
  type('Target branch', 'release');
  act(() => save()?.click());
  await screen.fail('release.settings', 'refused');
  expect(document.body.textContent).toContain('The target branch was not saved.');
  type('Target branch', 'main');
  expect([save(), document.querySelector('[role="region"]')]).toEqual([undefined, null]);
});
test('auto-push-ui-setting: Auto-push is on by default and saves the toggle at once', async () => {
  const screen = await setup();
  const toggle = () => document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Auto-push to remote"]') as HTMLButtonElement;
  const section = () => document.querySelector('section')?.textContent;
  expect([toggle().getAttribute('aria-checked'), section()]).toEqual(['true', expect.stringContaining('Pushes merged work to origin')]);
  act(() => toggle().click());
  await screen.answer('release.settings', { settings: { targetBranch: 'main', autoPush: false }, status: STATUS(true) });
  expect([toggle().getAttribute('aria-checked'), section()]).toEqual(['false', expect.stringContaining('Merged work stays on this computer')]);
  expect(section()).toContain('Saved');
  expect(screen.calls('release.settings').slice(1)).toEqual([{ op: 'set', changes: { autoPush: false } }]);
});
test('a failed release.settings read offers another try, and without a status gh reads as not connected', async () => {
  const screen = render();
  await screen.fail('release.settings', 'engine asleep');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Could not read');
  act(() => button('Try again').click());
  await screen.answer('release.settings', { settings: {} });
  expect([radio('Merge method', 'Pull request').disabled, document.body.textContent]).toEqual([true, expect.stringContaining('gh not connected')]);
  expect(screen.calls('release.settings')).toEqual([{ op: 'get' }, { op: 'get' }]);
});
test('Releases offers the four publishers and saves Git tag, a shell command and a connected registry', async () => {
  const screen = await setup({ target: { integrationKey: 'relay', mode: 'none' } });
  await screen.show('integrations', { catalog: [], connections: [connection('hub', 'Docker Hub · me'), connection('ghcr', 'GHCR · ci', 'error')], mcpServers: [] });
  expect(combobox('Publisher').textContent).toContain('Handled externally');
  expect(saveOff()).toBe(true);
  pick('Publisher', 'Git tag');
  act(() => save()?.click());
  await screen.answer('integrations.bindings', bindings(TAG));
  pick('Publisher', 'Shell command');
  expect(saveOff()).toBe(true); // a command is still missing
  type('Release command', ' make ship ');
  act(() => save()?.click());
  await screen.answer('integrations.bindings', bindings({ integrationKey: 'relay', mode: 'command', command: 'make ship' }));
  pick('Publisher', 'Docker registry');
  pick('Registry connection', 'Docker Hub');
  type('Image', ' me/app ');
  act(() => save()?.click());
  expect(screen.calls('integrations.bindings')).toEqual([
    { op: 'get' },
    { op: 'save', binding: { area: 'deployment', integrationKey: 'relay', mode: 'tag' } },
    { op: 'save', binding: { area: 'deployment', integrationKey: 'relay', mode: 'command', command: 'make ship' } },
    { op: 'save', binding: { area: 'deployment', integrationKey: 'docker-registry', connectionId: 'hub', registry: 'docker.io', image: 'me/app' } },
  ]);
});
test('Handled externally hides when to release; any other publisher saves the timing through release.settings', async () => {
  const screen = await setup({ target: { integrationKey: 'relay', mode: 'none' } });
  expect(radios('When to release')).toEqual([]);
  pick('Publisher', 'Git tag');
  expect(segmentOn('When to release')).toEqual(['Manual']);
  choose('When to release', 'Each milestone');
  expect(screen.calls('release.settings').at(-1)).toEqual({ op: 'set', changes: { releasePolicy: 'auto_on_milestone' } });
});
test('a detected target is badged and saved as it stands; a target problem keeps Save off until an edit fixes it; a removed connection says so', async () => {
  const detected = await setup({ target: { integrationKey: 'local-docker', registry: 'localhost:5000', image: 'me/app' }, source: 'detected' });
  expect([releases(), saveOff()]).toEqual([expect.stringContaining('Auto-detected'), true]); // a suggestion is not an unsaved edit
  act(() => button('Use detected').click());
  expect(detected.calls('integrations.bindings').at(-1)).toEqual({ op: 'save', binding: { area: 'deployment', integrationKey: 'local-docker', registry: 'localhost:5000', image: 'me/app' } });
  await detected.answer('integrations.bindings', bindings({ integrationKey: 'local-docker', registry: 'localhost:5000', image: 'me/app' }));
  expect([releases()?.includes('Auto-detected'), saveOff()]).toEqual([false, true]);
  unmountPages();
  document.body.innerHTML = '';
  const bad = await setup({ target: { integrationKey: 'docker-registry', connectionId: 'gone', registry: 'docker.io', image: 'me/app', dockerfile: 'Gone' }, problem: 'The repository has no file Gone' });
  await bad.show('integrations', { catalog: [], connections: [connection('hub', 'Docker Hub · me')], mcpServers: [] });
  expect(saveOff()).toBe(true);
  expect(combobox('Registry connection').getAttribute('aria-invalid')).toBe('true');
  pick('Registry connection', 'Docker Hub');
  expect(combobox('Registry connection').getAttribute('aria-invalid')).toBe('false');
  expect([saveOff(), field('Image').value]).toEqual([false, 'me/app']);
  // The saved target cannot be read: "Handled externally" only stands in for it, and can be saved as it is.
  const read = bindings({ integrationKey: 'relay', mode: 'none' }, 'saved', 'The saved publish settings cannot be read');
  act(() => save()?.click());
  await bad.answer('integrations.bindings', { ...read, deployment: { ...read.deployment, unreadable: true } });
  expect([combobox('Publisher').textContent, saveOff()]).toEqual([expect.stringContaining('Handled externally'), false]);
  act(() => save()?.click());
  expect(bad.calls('integrations.bindings').at(-1)).toEqual({ op: 'save', binding: { area: 'deployment', integrationKey: 'relay', mode: 'none' } });
});
test('Preview configures a local dev server, Compose and an external URL, and Off only while none is saved', async () => {
  const screen = await setup();
  await screen.show('preview', PREVIEW);
  expect(segmentOn('Preview type')).toEqual(['Off']);
  choose('Preview type', 'Local');
  type('Run command', ' npm run dev ');
  act(() => save()?.click());
  expect(screen.calls('preview.configure').at(-1)).toEqual({ config: { kind: 'web-process', services: [{ name: 'web', command: 'npm run dev', port: 'auto', entry: true }], devBridge: false }, startNew: false });
  await screen.answer('preview.configure', { ok: true });
  expect([segmentOn('Preview type'), radio('Preview type', 'Off').disabled]).toEqual([['Local'], true]);
  choose('Preview type', 'Compose');
  type('Primary service', 'web');
  act(() => (document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Restart preview on save"]') as HTMLButtonElement).click());
  act(() => save()?.click());
  expect(screen.calls('preview.configure').at(-1)).toEqual({ config: { kind: 'web-compose', composeFile: 'docker-compose.yml', primaryService: 'web', devBridge: false }, startNew: true });
  await screen.fail('preview.configure', 'no such file');
  choose('Preview type', 'URL');
  type('Preview URL', 'https://staging.example.com');
  act(() => save()?.click());
  expect(screen.calls('preview.configure').at(-1)).toEqual({ config: { kind: 'external', integrationKey: 'external', url: 'https://staging.example.com' }, startNew: true });
});
test('a saved compose config reads back into its fields, and Save stays off until something changes', async () => {
  const screen = await setup();
  await screen.show('preview', { ...PREVIEW, config: COMPOSE });
  expect([segmentOn('Preview type'), field('Compose file').value]).toEqual([['Compose'], 'docker-compose.yml']);
  expect(saveOff()).toBe(true);
  expect(radio('Preview type', 'URL').disabled).toBe(false);
  await screen.show('preview', { ...PREVIEW, config: COMPOSE, externalAvailable: false });
  expect([radio('Preview type', 'URL').disabled, document.body.textContent]).toEqual([true, expect.stringContaining('No integration connected')]);
});

// a recipe could state only part of the config, so saving one back would drop the rest
const tool = (state: string) => ({ installed: state !== 'missing', state, version: null, detail: null });
/** The probe's Docker reading: `no_compose` is a running Docker without its Compose plugin, which it reports as `missing`. */
const docker = (state: 'missing' | 'not_running' | 'no_compose' | 'ready') => ({
  installed: state !== 'missing', state: state === 'no_compose' ? 'missing' : state, version: null, detail: null,
  daemonRunning: state === 'ready' || state === 'no_compose', composeAvailable: state === 'ready', viaSidecar: false,
});
const host = (gh: string, dockerState: Parameters<typeof docker>[0]) => ({ version: '1', updateAvailable: null, capabilities: { gh: tool(gh), docker: docker(dockerState) } });
test('a missing gh disables Pull request with an install hint and gh badge, and it re-enables once the host reports gh ready', async () => {
  const screen = await setup({ connected: true });
  await screen.show('host', host('missing', 'ready'));
  expect([radio('Merge method', 'Pull request').disabled, document.body.textContent]).toEqual([true, expect.stringContaining('gh not installed')]);
  await screen.show('host', host('needs_auth', 'ready'));
  await screen.show('host', host('ready', 'ready'));
  expect([radio('Merge method', 'Pull request').disabled, document.body.textContent]).toEqual([false, expect.stringContaining('Connected')]);
});
test('a missing Docker locks Compose with a reason and says why Docker registry is unavailable, and re-enables when it runs', async () => {
  const screen = await setup();
  await screen.show('preview', PREVIEW);
  await screen.show('host', host('ready', 'missing'));
  expect([radio('Preview type', 'Compose').disabled, document.body.textContent]).toEqual([true, expect.stringMatching(/Compose: .*Local dev server/)]);
  expect(releases()).toContain('Handled externally or Git tag');
  await screen.show('host', host('ready', 'not_running'));
  await screen.show('host', host('ready', 'ready'));
  expect([radio('Preview type', 'Compose').disabled, document.body.textContent?.includes('Compose: '), releases()?.includes('Handled externally or Git tag')]).toEqual([false, false, false]);
});
test('a running Docker without Compose locks only Compose', async () => {
  const screen = await setup();
  await screen.show('preview', PREVIEW);
  await screen.show('host', host('ready', 'no_compose'));
  expect([radio('Preview type', 'Compose').disabled, document.body.textContent, releases()?.includes('Handled externally or Git tag')]).toEqual([true, expect.stringContaining('Docker Compose isn’t available'), false]);
});
test('a saved Docker publisher and a saved compose preview stay selectable when Docker is missing', async () => {
  const screen = await setup({ target: { integrationKey: 'local-docker', registry: 'localhost:5000', image: 'o/a' } });
  await screen.show('preview', { ...PREVIEW, config: COMPOSE });
  await screen.show('host', host('ready', 'missing'));
  expect([radio('Preview type', 'Compose').disabled, combobox('Publisher').textContent, document.body.textContent?.includes('Compose: ')]).toEqual([false, expect.stringContaining('Docker registry'), false]);
});
const LOCAL_TARGET = { integrationKey: 'local-docker', registry: 'localhost:5000', image: 'me/app' } as const;
const UPDATER = { id: 'updater', label: 'Updater', image: 'me/app-updater', dockerfile: 'updater/Dockerfile', tagMode: 'release', publishPolicy: 'always' } as const;
const SIGNER_COMPANION = { id: 'signer', label: 'Signer', image: 'me/signer', dockerfile: 'signer/Dockerfile', context: 'signer', tagMode: 'fixed', fixedTag: '46.2.3', publishPolicy: 'if_missing' } as const;
const SIGNER = { ...SIGNER_COMPANION, source: 'compose.yml (service: signer)' };
const lastSave = (screen: Awaited<ReturnType<typeof setup>>) => screen.calls('integrations.bindings').at(-1);
const labelled = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const click = (element: Element | null | undefined) => act(() => (element as HTMLElement).click());
test('Add companion opens a blank row that keeps Save off until it is valid, then saves it; a saved companion edits, and removing the last one saves none', async () => {
  const screen = await setup({ target: LOCAL_TARGET });
  click(button('Add companion'));
  expect(saveOff()).toBe(true);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Save is off: Companion "": ');
  type('Companion 1 Label', 'Updater');
  type('Companion 1 ID', 'updater');
  type('Companion 1 Image', ' me/app-updater ');
  type('Companion 1 Dockerfile', 'updater/Dockerfile');
  expect(saveOff()).toBe(false);
  act(() => save()?.click());
  expect(lastSave(screen)).toEqual({ op: 'save', binding: { area: 'deployment', ...LOCAL_TARGET, companions: [UPDATER] } });
  await screen.answer('integrations.bindings', bindings({ ...LOCAL_TARGET, companions: [UPDATER] }));
  expect(saveOff()).toBe(true); // what is saved is what is shown
  click(document.querySelector('[aria-label="Companion 1 tag mode"] button:last-child'));
  type('Companion 1 Fixed tag', '46.2.3');
  pick('Companion 1 publish policy', 'On change');
  expect(saveOff()).toBe(true);
  type('Companion 1 Watch paths', 'updater/**, shared/');
  act(() => save()?.click());
  expect(lastSave(screen)).toEqual({
    op: 'save',
    binding: { area: 'deployment', ...LOCAL_TARGET, companions: [{ id: 'updater', label: 'Updater', image: 'me/app-updater', dockerfile: 'updater/Dockerfile', tagMode: 'fixed', fixedTag: '46.2.3', publishPolicy: 'on_change', watchPaths: ['updater/**', 'shared/'] }] },
  });
  await screen.answer('integrations.bindings', bindings({ ...LOCAL_TARGET, companions: [UPDATER] }));
  click(labelled('Remove Updater'));
  expect(document.querySelector('[aria-label^="Companion 1"]')).toBeNull();
  act(() => save()?.click());
  expect(lastSave(screen)).toEqual({ op: 'save', binding: { area: 'deployment', ...LOCAL_TARGET } });
});
test('Advanced companion fields keep what is typed, spaces included, and save it trimmed', async () => {
  const screen = await setup({ target: { ...LOCAL_TARGET, companions: [UPDATER] } });
  click(labelled('Companion 1: Updater'));
  click(Array.from(document.querySelectorAll('button')).find((each) => each.textContent === 'Advanced'));
  type('Companion 1 Verify command', 'docker run ');
  expect(field('Companion 1 Verify command').value).toBe('docker run '); // a trailing space is not stripped mid-typing
  type('Companion 1 Verify command', ' docker run --rm {{image}} --version ');
  type('Companion 1 Target stage', ' runtime ');
  type('Companion 1 Platforms', 'linux/amd64');
  act(() => save()?.click());
  expect(lastSave(screen)).toEqual({
    op: 'save',
    binding: { area: 'deployment', ...LOCAL_TARGET, companions: [{ ...UPDATER, target: 'runtime', platforms: ['linux/amd64'], verifyCommand: 'docker run --rm {{image}} --version' }] },
  });
});
test('a companion that would push the primary image’s tag is refused before Save, and a suggestion adds in one click without its source', async () => {
  const screen = await setup({ target: LOCAL_TARGET, suggested: [SIGNER] });
  const chip = document.querySelector('[aria-label="Suggested companions"] button') as HTMLButtonElement;
  expect([chip.textContent, chip.title]).toEqual(['Signer', 'compose.yml (service: signer)']);
  click(chip);
  expect(document.querySelector('[aria-label="Suggested companions"]')).toBeNull(); // offered once
  expect(labelled('Companion 1: Signer')?.getAttribute('aria-expanded')).toBe('false');
  expect(saveOff()).toBe(false);
  act(() => save()?.click());
  expect(lastSave(screen)).toEqual({ op: 'save', binding: { area: 'deployment', ...LOCAL_TARGET, companions: [SIGNER_COMPANION] } });
  click(button('Add companion'));
  type('Companion 2 Label', 'Twin');
  type('Companion 2 ID', 'twin');
  type('Companion 2 Image', 'me/app');
  expect(saveOff()).toBe(true);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('would both push me/app:<version>');
});
test('Test registry access checks the primary and every companion repository and shows each one; one refused repository is named', async () => {
  const target = { integrationKey: 'docker-registry', connectionId: 'hub', registry: 'docker.io', image: 'me/app', companions: [UPDATER] };
  const screen = await setup({ target });
  await screen.show('integrations', { catalog: [], connections: [connection('hub', 'Docker Hub · me')], mcpServers: [] });
  const listing = { catalog: [], connections: [connection('hub', 'Docker Hub · me')], mcpServers: [] };
  click(button('Test registry access'));
  expect(screen.calls('integrations.connections')).toEqual([{ op: 'test', id: 'hub', image: 'me/app', images: ['me/app-updater'] }]);
  expect(button('Test registry access').disabled).toBe(true);
  await screen.answer('integrations.connections', {
    ...listing, testResult: { ok: false, status: 403, message: 'me/app-updater: refused', testedAt: 1, repositories: [
      { image: 'me/app', ok: true, status: 200, message: 'ok' }, { image: 'me/app-updater', ok: false, status: 403, message: 'denied: requested access to the resource is denied' },
    ] },
  });
  expect(Array.from(document.querySelectorAll('[aria-label="Registry access"] li')).map((row) => row.textContent)).toEqual([
    'Can pushme/app', expect.stringContaining('Cannot pushme/app-updater'),
  ]);
  const refusal = document.querySelector('[aria-label="Registry access"] [role="alert"]');
  expect(refusal?.textContent).not.toContain('denied:');
  click(button('Technical details'));
  expect(refusal?.querySelector('pre')?.textContent).toBe('denied: requested access to the resource is denied');
  type('Image', 'me/other');
  expect(document.querySelector('[aria-label="Registry access"]')).toBeNull();
  click(button('Test registry access'));
  await screen.fail('integrations.connections', 'registry unreachable');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Registry test failed');
});

const HOOK = { repo: 'o/r', state: 'verified', instant: true, problem: null, detail: null, webhookUrl: 'https://h/api/webhooks/github', bypassPath: '/api/webhooks/github', hookId: 1, lastDeliveryAt: 1, lastSyncAt: 1, lastResponseCode: 200, sharedProjects: 2 };

test('Pull request alerts save at once, and the Instant alerts row under them shows the webhook, re-registers, confirms a shared removal and hides when alerts go off', async () => {
  const screen = await setup({ connected: true });
  await screen.show('host', host('ready', 'ready'));
  const issues = { workSource: 'local', githubPrAlerts: true, githubIssueFilter: {} };
  await screen.answer('external.items', { op: 'settings', settings: issues }, 0);
  await screen.answer('external.items', { op: 'webhook', webhook: HOOK }, 1);
  expect(document.body.textContent).toContain('Instant alerts active');
  expect(document.body.textContent).toContain('Shared with 2 projects');
  act(() => button('Re-register').click());
  await screen.answer('external.items', { op: 'webhook', webhook: { ...HOOK, state: 'registered', problem: 'delivery_blocked', instant: false } });
  expect(document.body.textContent).toContain('Blocked by sign-in');
  expect(document.body.textContent).not.toContain('Checking');
  expect(button('Check again')).toBeDefined();
  act(() => button('Check again').click());
  await screen.answer('external.items', { op: 'webhook', webhook: HOOK });
  act(() => button('Remove').click());
  expect(document.body.textContent).toContain('It is shared with 2 projects');
  act(() => (Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find((each) => each.textContent?.includes('Remove')) as HTMLButtonElement).click());
  await screen.answer('external.items', { op: 'webhook', webhook: { ...HOOK, state: 'removed', instant: false } });
  act(() => (document.querySelector('button[role="switch"][aria-label="Pull request alerts"]') as HTMLButtonElement).click());
  await screen.answer('external.items', { op: 'settings', settings: { ...issues, githubPrAlerts: false } });
  expect(document.body.textContent).not.toContain('Instant alerts');
  expect(screen.calls('external.items')).toEqual([
    { op: 'settings_get' }, { op: 'webhook_get' }, { op: 'webhook_register' }, { op: 'webhook_get', refresh: true }, { op: 'webhook_remove' }, { op: 'settings_set', githubPrAlerts: false },
  ]);
});

describe('PipelineCompanionsEditor', () => {
  Element.prototype.scrollIntoView = () => undefined;
  afterEach(unmountPages);

  const UPDATER: CompanionImage = { id: 'updater', label: 'Updater', image: 'me/updater', tagMode: 'release', publishPolicy: 'on_change', watchPaths: ['updater/**'] };

  let saved: readonly CompanionImage[] = [];
  function Harness() {
    const [companions, setCompanions] = useState<readonly CompanionImage[]>([UPDATER]);
    saved = companions;
    return <PipelineCompanionsEditor companions={companions} suggested={[]} problem={null} onChange={setCompanions} />;
  }

  const watchInput = () => document.querySelector<HTMLInputElement>('input[aria-label="Companion 1 Watch paths"]');
  const pickPolicy = (label: string) => {
    const trigger = document.querySelector('[role="combobox"][aria-label="Companion 1 publish policy"]') as HTMLElement;
    act(() => void trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    act(() => (Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((option) => option.textContent === label) as HTMLElement).click());
  };

  test('If missing keeps and edits watch paths; Always and Manual drop them', () => {
    renderOnWire(<Harness />);
    act(() => (document.querySelector('button[aria-label="Companion 1: Updater"]') as HTMLButtonElement).click());

    pickPolicy('If missing');
    expect(saved[0]).toEqual({ ...UPDATER, publishPolicy: 'if_missing' });
    expect(watchInput()?.value).toBe('updater/**');
    act(() => {
      const input = watchInput() as HTMLInputElement;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, 'updater/**, shared/');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(saved[0]?.watchPaths).toEqual(['updater/**', 'shared/']);

    for (const [label, publishPolicy] of [['Always', 'always'], ['Manual', 'manual']] as const) {
      pickPolicy('On change');
      pickPolicy(label);
      expect(saved[0]?.publishPolicy).toBe(publishPolicy);
      expect(saved[0]).not.toHaveProperty('watchPaths');
      expect(watchInput()).toBeNull();
    }
  });
});

describe('PipelinePublishStage', () => {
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
});
