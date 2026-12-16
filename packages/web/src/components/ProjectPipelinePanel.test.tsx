// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { TooltipProvider } from '../ui/tooltip';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { ProjectPipelinePanel } from './ProjectPipelinePanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => undefined; // the Select scrolls its chosen option into view

type Sent = { readonly subId?: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };
const roots: Root[] = [];

function render() {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><ProjectPipelinePanel projectId="p1" /></TooltipProvider></TransportProvider>));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  return {
    calls: (name: string) => named(name).map((message) => message.call?.input),
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
    show: (name: string, value: object, rev = 1) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === name)?.subId, rev, view: { name, value } }),
  };
}

const TAG = { integrationKey: 'relay', mode: 'tag' } as const;
const bindings = (target: object, source = 'saved', problem: string | null = null, suggestedCompanions: readonly object[] = []) => ({
  deployment: { target, source, problem, ...(suggestedCompanions.length > 0 ? { suggestedCompanions } : {}) },
  preview: { integrationKey: 'local-docker', connectionId: null, source: 'default' },
  events: { integrationKey: 'relay', connectionId: null, source: 'default' },
});
const connection = (id: string, label: string, status = 'connected') => ({
  id, integrationKey: 'docker-registry', label, config: { registry: 'docker.io', username: 'me' }, hasSecret: true, secretHint: '••••a1b2',
  status, lastTestedAt: null, lastError: null, createdAt: 0, updatedAt: 0,
});
const PREVIEW = {
  state: 'running', url: 'http://10.99.0.10:4173', pinned: false, services: [], adapter: 'web-compose', target: null, targets: [], config: null,
  surface: 'web', capabilities: { worktrees: false, multiService: true, stdin: false, httpProxy: true, exec: true, browserInspect: true },
};
const COMPOSE = { kind: 'web-compose', composeFile: 'docker-compose.yml', devBridge: false };
const STATUS = (connected: boolean) => ({ checkoutBranch: 'dev', checkoutMatchesTarget: false, github: { connected, repo: connected ? 'o/r' : null, reason: connected ? null : 'gh is not signed in' } });

/** Mounts the panel and answers stages 1–2's reads; `show` pushes views. */
async function setup({ settings = { targetBranch: 'main', deliveryMode: 'direct', releasePolicy: 'manual' }, connected = false, target = TAG as object, source = 'saved', problem = null as string | null, suggested = [] as readonly object[] } = {}) {
  const screen = render();
  await screen.answer('release.settings', { settings, status: STATUS(connected) });
  await screen.answer('integrations.bindings', bindings(target, source, problem, suggested));
  return screen;
}

const radios = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>(`[role="radiogroup"][aria-label="${label}"] [role="radio"]`));
const radio = (label: string, text: string) => radios(label).find((each) => each.textContent?.startsWith(text)) as HTMLButtonElement;
const checked = (label: string) => radios(label).filter((each) => each.getAttribute('aria-checked') === 'true').map((each) => each.textContent);
const segmentOn = (label: string) => Array.from(document.querySelectorAll(`[aria-label="${label}"] [data-state="on"]`)).map((each) => each.textContent);
const choose = (label: string, text: string) => act(() => radio(label, text).click());
/** The Save of stage `n` (1 target branch, 2 publisher, 3 preview). */
const within = (n: number, text: string) => Array.from(Array.from(document.querySelectorAll('section')).find((panel) => panel.querySelector(':scope > header')?.textContent?.startsWith(String(n)))?.querySelectorAll<HTMLButtonElement>('button') ?? []).find((each) => each.textContent?.trim() === text) as HTMLButtonElement;
const save = (n: number) => within(n, 'Save');
const button = (text: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text) as HTMLButtonElement;
const field = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`) as HTMLInputElement;
const type = (label: string, text: string) =>
  act(() => {
    const input = field(label);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const stages = () => Array.from(document.querySelectorAll('section > header')).map((header) => header.textContent);
const combobox = (label: string) => document.querySelector<HTMLElement>(`[role="combobox"][aria-label="${label}"]`) as HTMLElement;
const options = () => Array.from(document.querySelectorAll('[role="option"]'));
const pick = (label: string, text: string) => {
  act(() => void combobox(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  act(() => (options().find((option) => option.textContent?.startsWith(text)) as HTMLElement).click());
};

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  window.location.hash = '';
});

test('renders four numbered stages in order, with no Events row', async () => {
  const screen = await setup();
  await screen.show('preview', PREVIEW);
  await screen.show('integrations', { catalog: [], connections: [], mcpServers: [] });
  expect(stages()).toEqual([
    '1Code & PRsWhere finished slices land.',
    '2Builds & ReleasesWhat happens after code lands on main.',
    '3PreviewHow you open and try running changes.',
    expect.stringMatching(/^4Agent Tools/),
  ]);
  expect(document.body.textContent).not.toContain('Events');
});

test('Code & PRs saves each choice through release.settings, badges gh, shows the HEAD mismatch and locks pull requests until gh is signed in', async () => {
  const screen = await setup();
  expect(document.body.textContent).toContain('HEAD is dev, but work lands on main.');
  expect([radio('Delivery mode', 'Pull request').disabled, radio('Delivery mode', 'Pull request').textContent]).toEqual([true, expect.stringContaining('gh is not signed in')]);
  expect(radio('Delivery mode', 'Direct to main')).toBeDefined();

  choose('Delivery mode', 'Milestone branch');
  await screen.answer('release.settings', { settings: { targetBranch: 'main', deliveryMode: 'milestone_branch' }, status: STATUS(false) });
  expect(segmentOn('Milestone branch lands')).toEqual(['Direct']);
  expect((document.querySelector('[aria-label="Milestone branch lands"] button:last-child') as HTMLButtonElement).disabled).toBe(true);

  type('Target branch', ' release ');
  act(() => save(1).click());
  await screen.answer('release.settings', { settings: { targetBranch: 'release', deliveryMode: 'milestone_branch' }, status: STATUS(true) });
  expect(radio('Delivery mode', 'Pull request').textContent).toContain('Connected · o/r');
  act(() => (document.querySelector('[aria-label="Milestone branch lands"] button:last-child') as HTMLButtonElement).click());
  expect(Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Milestone branch lands"] button')).map((each) => each.disabled)).toEqual([true, true]);
  await screen.answer('release.settings', { settings: { targetBranch: 'release', deliveryMode: 'milestone_branch', milestoneMergeMode: 'pull_request' }, status: STATUS(true) });

  choose('Delivery mode', 'Pull request');
  await screen.answer('release.settings', { settings: { targetBranch: 'release', deliveryMode: 'pull_request' }, status: STATUS(true) });
  expect(document.querySelector('[aria-label="Milestone branch lands"]')).toBeNull(); // only the chosen mode shows its own choice
  act(() => (document.querySelector('[aria-label="Pull request merge"] button:last-child') as HTMLButtonElement).click());
  expect(Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Pull request merge"] button')).map((each) => each.disabled)).toEqual([true, true]);
  expect(screen.calls('release.settings')).toEqual([
    { op: 'get' }, { op: 'set', changes: { deliveryMode: 'milestone_branch' } }, { op: 'set', changes: { targetBranch: 'release' } },
    { op: 'set', changes: { milestoneMergeMode: 'pull_request' } }, { op: 'set', changes: { deliveryMode: 'pull_request' } }, { op: 'set', changes: { prMergeMode: 'auto' } },
  ]);
});

test('a failed release.settings read offers another try, and without a status gh reads as not connected', async () => {
  const screen = render();
  await screen.fail('release.settings', 'engine asleep');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Could not read: engine asleep');
  act(() => button('Try again').click());
  await screen.answer('release.settings', { settings: {} });
  expect([radio('Delivery mode', 'Pull request').disabled, radio('Delivery mode', 'Pull request').textContent]).toEqual([true, expect.stringContaining('gh not connected')]);
  expect(screen.calls('release.settings')).toEqual([{ op: 'get' }, { op: 'get' }]);
});

test('Builds & Releases offers the four publishers and saves Git tag, a shell command and a connected registry', async () => {
  const screen = await setup({ target: { integrationKey: 'relay', mode: 'none' } });
  await screen.show('integrations', { catalog: [], connections: [connection('hub', 'Docker Hub · me'), connection('ghcr', 'GHCR · ci', 'error')], mcpServers: [] });
  expect(radios('Publisher').map((each) => each.textContent?.slice(0, 20))).toEqual(['Handled externally', 'Git tag', 'Docker registry', 'Shell command'].map((text) => expect.stringContaining(text.slice(0, 10))));
  expect(checked('Publisher')).toEqual([expect.stringContaining('Handled externally')]);
  expect(save(2).disabled).toBe(true);

  choose('Publisher', 'Git tag');
  act(() => save(2).click());
  await screen.answer('integrations.bindings', bindings(TAG));
  choose('Publisher', 'Shell command');
  expect(save(2).disabled).toBe(true); // a command is still missing
  type('Release command', ' make ship ');
  act(() => save(2).click());
  await screen.answer('integrations.bindings', bindings({ integrationKey: 'relay', mode: 'command', command: 'make ship' }));

  choose('Publisher', 'Docker registry');
  pick('Registry connection', 'Docker Hub');
  type('Image', ' me/app ');
  expect(document.body.textContent).toContain('Pushes docker.io/me/app:<version> and :latest.');
  act(() => save(2).click());
  expect(screen.calls('integrations.bindings')).toEqual([
    { op: 'get' },
    { op: 'save', binding: { area: 'deployment', integrationKey: 'relay', mode: 'tag' } },
    { op: 'save', binding: { area: 'deployment', integrationKey: 'relay', mode: 'command', command: 'make ship' } },
    { op: 'save', binding: { area: 'deployment', integrationKey: 'docker-registry', connectionId: 'hub', registry: 'docker.io', image: 'me/app' } },
  ]);
});

test('the registry Select lists Local, each connection (failing one badged) and a way to manage connections', async () => {
  await setup({ target: { integrationKey: 'local-docker', registry: 'localhost:5000', image: 'o/a' } });
  await act(async () => undefined);
  act(() => void combobox('Registry connection').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  expect(options().map((option) => option.textContent)).toEqual(['Local registry', 'Manage connections →']);
  window.location.hash = '#/p/p1/settings?tab=pipeline';
  act(() => (options()[1] as HTMLElement).click());
  expect(window.location.hash).toBe('#/p/p1/settings?tab=pipeline&settings=connections');
});

test('Handled externally hides the release policy as not used; any other publisher saves the policy through release.settings', async () => {
  const screen = await setup({ target: { integrationKey: 'relay', mode: 'none' } });
  expect(document.body.textContent).toContain('Not used — your CI decides when to ship.');
  expect(radios('Release policy')).toEqual([]);
  choose('Publisher', 'Git tag');
  expect(checked('Release policy')).toEqual([expect.stringContaining('Manual train')]);
  choose('Release policy', 'Auto on milestone');
  expect(screen.calls('release.settings').at(-1)).toEqual({ op: 'set', changes: { releasePolicy: 'auto_on_milestone' } });
});

test('a detected target is badged and saved as it stands; a target problem keeps Save off until an edit fixes it; a removed connection says so', async () => {
  const detected = await setup({ target: { integrationKey: 'local-docker', registry: 'localhost:5000', image: 'me/app' }, source: 'detected' });
  expect(stages()[1]).toContain('Auto-detected');
  expect(save(2).disabled).toBe(false);
  act(() => save(2).click());
  expect(detected.calls('integrations.bindings').at(-1)).toEqual({ op: 'save', binding: { area: 'deployment', integrationKey: 'local-docker', registry: 'localhost:5000', image: 'me/app' } });
  await detected.answer('integrations.bindings', bindings({ integrationKey: 'local-docker', registry: 'localhost:5000', image: 'me/app' }));
  expect([stages()[1]?.includes('Auto-detected'), save(2).disabled]).toEqual([false, true]);
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';

  const bad = await setup({ target: { integrationKey: 'docker-registry', connectionId: 'gone', registry: 'docker.io', image: 'me/app', dockerfile: 'Gone' }, problem: 'The repository has no file Gone' });
  await bad.show('integrations', { catalog: [], connections: [connection('hub', 'Docker Hub · me')], mcpServers: [] });
  expect(document.body.textContent).toContain('The repository has no file Gone');
  expect(document.body.textContent).toContain('was removed, so releases can’t push');
  expect(save(2).disabled).toBe(true);
  expect(combobox('Registry connection').getAttribute('aria-invalid')).toBe('true');
  pick('Registry connection', 'Docker Hub');
  expect(combobox('Registry connection').getAttribute('aria-invalid')).toBe('false');
  expect(combobox('Registry connection').textContent).toContain('Docker Hub');
  expect(document.body.textContent).not.toContain('was removed, so releases can’t push');
  expect([save(2).disabled, field('Image').value]).toEqual([false, 'me/app']);
});

test('Preview configures Docker Compose, a local dev server and an external URL, shows the running link, and Off only while none is saved', async () => {
  const screen = await setup();
  expect(document.body.textContent).toContain('Reading preview…');
  await screen.show('preview', PREVIEW);
  expect(checked('Preview')).toEqual(['Off']);
  expect(document.body.textContent).toContain('No preview — the Preview screen stays empty for this project.');

  choose('Preview', 'Local dev server');
  type('Run command', ' npm run dev ');
  act(() => save(3).click());
  expect(screen.calls('preview.configure').at(-1)).toEqual({ config: { kind: 'web-process', services: [{ name: 'web', command: 'npm run dev', port: 'auto', entry: true }], devBridge: false }, startNew: false });
  await screen.answer('preview.configure', { ok: true });
  expect([checked('Preview'), radio('Preview', 'Off').disabled]).toEqual([['Local dev server'], true]);
  expect(document.body.textContent).toContain('Running');
  expect(document.body.textContent).toContain('http://10.99.0.10:4173');

  choose('Preview', 'Docker Compose');
  type('Primary service', 'web');
  act(() => (document.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Restart preview on save"]') as HTMLButtonElement).click());
  act(() => save(3).click());
  expect(screen.calls('preview.configure').at(-1)).toEqual({ config: { kind: 'web-compose', composeFile: 'docker-compose.yml', primaryService: 'web', devBridge: false }, startNew: true });
  await screen.fail('preview.configure', 'no such file');
  expect(document.body.textContent).toContain('Not saved: no such file');

  choose('Preview', 'External URL');
  type('Preview URL', 'https://staging.example.com');
  act(() => save(3).click());
  expect(screen.calls('preview.configure').at(-1)).toEqual({ config: { kind: 'external', integrationKey: 'external', url: 'https://staging.example.com' }, startNew: true });
});

test('a saved compose config reads back into its fields, and Save stays off until something changes', async () => {
  const screen = await setup();
  await screen.show('preview', { ...PREVIEW, config: COMPOSE });
  expect([checked('Preview'), field('Compose file').value]).toEqual([['Docker Compose'], 'docker-compose.yml']);
  expect(save(3).disabled).toBe(true);
});

// a recipe could state only part of the config, so saving one back would drop the rest
test.each([
  ['console', { kind: 'console', name: 'job', command: 'node', args: ['job.js'] }],
  ['web-process', { kind: 'web-process', services: [{ name: 'web', command: 'npm run dev', cwd: 'app' }] }],
])('a %s preview no field can state is shown as set by Lead and is not editable', async (kind, config) => {
  const screen = await setup();
  await screen.show('preview', { ...PREVIEW, config });
  expect([document.querySelector('[role="radiogroup"][aria-label="Preview"]'), document.body.textContent]).toEqual([null, expect.stringContaining(`Set by Lead as a ${kind} preview`)]);
});

const tool = (state: string) => ({ installed: state !== 'missing', state, version: null, detail: null });
/** The probe's Docker reading: `no_compose` is a running Docker without its Compose plugin, which it reports as `missing`. */
const docker = (state: 'missing' | 'not_running' | 'no_compose' | 'ready') => ({
  installed: state !== 'missing', state: state === 'no_compose' ? 'missing' : state, version: null, detail: null,
  daemonRunning: state === 'ready' || state === 'no_compose', composeAvailable: state === 'ready', viaSidecar: false,
});
const host = (gh: string, dockerState: Parameters<typeof docker>[0]) => ({ version: '1', updateAvailable: null, capabilities: { gh: tool(gh), docker: docker(dockerState) } });
/** Each radio's hint, read through its `aria-describedby`, in page order. */
const hints = () => Array.from(document.querySelectorAll('[role="radio"][aria-describedby]')).map((each) => document.getElementById(each.getAttribute('aria-describedby') ?? '')?.textContent);

test('a missing gh disables Pull request with an install hint and gh badge, and it re-enables once the host reports gh ready', async () => {
  const screen = await setup({ connected: true });
  await screen.show('host', host('missing', 'ready'));
  expect([radio('Delivery mode', 'Pull request').disabled, radio('Delivery mode', 'Pull request').textContent, hints()])
    .toEqual([true, 'Pull requestgh not installedOne GitHub pull request per slice.', [expect.stringContaining('gh auth login')]]);
  await screen.show('host', host('needs_auth', 'ready'), 2);
  expect(radio('Delivery mode', 'Pull request').textContent).toContain('gh not signed in');
  await screen.show('host', host('ready', 'ready'), 3);
  expect([radio('Delivery mode', 'Pull request').disabled, radio('Delivery mode', 'Pull request').textContent, hints()]).toEqual([false, expect.stringContaining('Connected'), []]);
});

test('a missing Docker disables the Docker registry card with a badge and the Docker Compose tile with a hint beneath the row, and re-enables when it runs', async () => {
  const screen = await setup();
  await screen.show('preview', PREVIEW);
  await screen.show('host', host('ready', 'missing'));
  expect([radio('Publisher', 'Docker registry').disabled, radio('Publisher', 'Docker registry').textContent, radio('Preview', 'Docker Compose').disabled, radio('Preview', 'Docker Compose').textContent])
    .toEqual([true, expect.stringContaining('Docker not installed'), true, 'Docker Compose']);
  expect(hints()).toEqual([expect.stringContaining('Git tag'), expect.stringMatching(/^Docker Compose: .*Local dev server/)]);
  await screen.show('host', host('ready', 'not_running'), 2);
  expect([radio('Publisher', 'Docker registry').textContent, hints()[0]]).toEqual([expect.stringContaining('Docker not running'), expect.stringContaining('isn’t running')]);
  await screen.show('host', host('ready', 'ready'), 3);
  expect([radio('Publisher', 'Docker registry').disabled, radio('Preview', 'Docker Compose').disabled, hints()]).toEqual([false, false, []]);
});

test('a running Docker without Compose keeps Docker registry open and locks only Docker Compose', async () => {
  const screen = await setup();
  await screen.show('preview', PREVIEW);
  await screen.show('host', host('ready', 'no_compose'));
  expect([radio('Publisher', 'Docker registry').disabled, radio('Preview', 'Docker Compose').disabled, hints()]).toEqual([false, true, [expect.stringContaining('Docker Compose isn’t available')]]);
});

test('a saved Docker publisher and a saved compose preview stay selectable when Docker is missing', async () => {
  const screen = await setup({ target: { integrationKey: 'local-docker', registry: 'localhost:5000', image: 'o/a' } });
  await screen.show('preview', { ...PREVIEW, config: COMPOSE });
  await screen.show('host', host('ready', 'missing'));
  expect([radio('Publisher', 'Docker registry').disabled, radio('Preview', 'Docker Compose').disabled, hints()]).toEqual([false, false, []]);
});

const LOCAL_TARGET = { integrationKey: 'local-docker', registry: 'localhost:5000', image: 'me/app' } as const;
const UPDATER = { id: 'updater', label: 'Updater', image: 'me/app-updater', dockerfile: 'updater/Dockerfile', tagMode: 'release', publishPolicy: 'always' } as const;
const SIGNER_COMPANION = { id: 'signer', label: 'Signer', image: 'me/signer', dockerfile: 'signer/Dockerfile', context: 'signer', tagMode: 'fixed', fixedTag: '46.2.3', publishPolicy: 'if_missing' } as const;
const SIGNER = { ...SIGNER_COMPANION, source: 'compose.yml (service: signer)' };
const lastSave = (screen: Awaited<ReturnType<typeof setup>>) => screen.calls('integrations.bindings').at(-1);
const labelled = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const click = (element: Element | null | undefined) => act(() => (element as HTMLElement).click());

test('a single-image project sees one quiet Companion images row with Add companion, and no registry test for a Local registry', async () => {
  await setup({ target: LOCAL_TARGET });
  expect(document.body.textContent).toContain('Companion images');
  expect(button('Add companion')).toBeDefined();
  expect([document.querySelector('[aria-label="Suggested companions"]'), document.querySelector('[aria-label^="Companion 1"]'), button('Test registry access')]).toEqual([null, null, undefined]);
});

test('Add companion opens a blank row that keeps Save off until it is valid, then saves it; a saved companion edits, and removing the last one saves none', async () => {
  const screen = await setup({ target: LOCAL_TARGET });
  click(button('Add companion'));
  expect(save(2).disabled).toBe(true);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Save is off: Companion "": ');
  type('Companion 1 Label', 'Updater');
  type('Companion 1 ID', 'updater');
  type('Companion 1 Image', ' me/app-updater ');
  type('Companion 1 Dockerfile', 'updater/Dockerfile');
  expect(save(2).disabled).toBe(false);
  act(() => save(2).click());
  expect(lastSave(screen)).toEqual({ op: 'save', binding: { area: 'deployment', ...LOCAL_TARGET, companions: [UPDATER] } });
  await screen.answer('integrations.bindings', bindings({ ...LOCAL_TARGET, companions: [UPDATER] }));
  expect(save(2).disabled).toBe(true); // what is saved is what is shown

  // the row stays open across the save; a fixed tag drops "Also push :latest"; On change asks for its watch paths
  click(document.querySelector('[aria-label="Companion 1 tag mode"] button:last-child'));
  expect(document.body.textContent).not.toContain('Also push :latest');
  type('Companion 1 Fixed tag', '46.2.3');
  pick('Companion 1 publish policy', 'On change');
  expect(save(2).disabled).toBe(true);
  type('Companion 1 Watch paths', 'updater/**, shared/');
  act(() => save(2).click());
  expect(lastSave(screen)).toEqual({
    op: 'save',
    binding: { area: 'deployment', ...LOCAL_TARGET, companions: [{ id: 'updater', label: 'Updater', image: 'me/app-updater', dockerfile: 'updater/Dockerfile', tagMode: 'fixed', fixedTag: '46.2.3', publishPolicy: 'on_change', watchPaths: ['updater/**', 'shared/'] }] },
  });

  await screen.answer('integrations.bindings', bindings({ ...LOCAL_TARGET, companions: [UPDATER] }));
  click(labelled('Remove Updater'));
  expect(document.querySelector('[aria-label^="Companion 1"]')).toBeNull();
  act(() => save(2).click());
  expect(lastSave(screen)).toEqual({ op: 'save', binding: { area: 'deployment', ...LOCAL_TARGET } });
});

test('Advanced companion fields keep what is typed, spaces included, and save it trimmed', async () => {
  const screen = await setup({ target: { ...LOCAL_TARGET, companions: [UPDATER] } });
  click(labelled('Companion 1: Updater'));
  expect(document.body.textContent).not.toContain('Verify command'); // folded away until opened
  click(Array.from(document.querySelectorAll('button')).find((each) => each.textContent === 'Advanced'));
  type('Companion 1 Verify command', 'docker run ');
  expect(field('Companion 1 Verify command').value).toBe('docker run '); // a trailing space is not stripped mid-typing
  type('Companion 1 Verify command', ' docker run --rm {{image}} --version ');
  type('Companion 1 Target stage', ' runtime ');
  type('Companion 1 Platforms', 'linux/amd64, linux/arm64');
  act(() => save(2).click());
  expect(lastSave(screen)).toEqual({
    op: 'save',
    binding: { area: 'deployment', ...LOCAL_TARGET, companions: [{ ...UPDATER, target: 'runtime', platforms: ['linux/amd64', 'linux/arm64'], verifyCommand: 'docker run --rm {{image}} --version' }] },
  });
});

test('a companion that would push the primary image’s tag is refused before Save, and a suggestion adds in one click without its source', async () => {
  const screen = await setup({ target: LOCAL_TARGET, suggested: [SIGNER] });
  const chip = document.querySelector('[aria-label="Suggested companions"] button') as HTMLButtonElement;
  expect([chip.textContent, chip.title]).toEqual(['Signer', 'compose.yml (service: signer)']);
  click(chip);
  expect(document.querySelector('[aria-label="Suggested companions"]')).toBeNull(); // offered once
  expect(labelled('Companion 1: Signer')?.getAttribute('aria-expanded')).toBe('false');
  expect(save(2).disabled).toBe(false);
  act(() => save(2).click());
  expect(lastSave(screen)).toEqual({ op: 'save', binding: { area: 'deployment', ...LOCAL_TARGET, companions: [SIGNER_COMPANION] } });

  click(button('Add companion'));
  type('Companion 2 Label', 'Twin');
  type('Companion 2 ID', 'twin');
  type('Companion 2 Image', 'me/app');
  expect(save(2).disabled).toBe(true);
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
    'Can pushme/app', 'Cannot pushme/app-updaterdenied: requested access to the resource is denied',
  ]);

  // an answer is for the images it asked about: editing one hides it, and a refused call says why
  type('Image', 'me/other');
  expect(document.querySelector('[aria-label="Registry access"]')).toBeNull();
  click(button('Test registry access'));
  await screen.fail('integrations.connections', 'registry unreachable');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('registry unreachable');
});
