// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { App } from '../App';
import { ThemePreference } from '../components/theme-preference';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { ProjectSettings } from './ProjectSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly projectId?: string; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string; readonly projectId?: string } };

const roots: Root[] = [];

/**
 * `page` (given the socket) on a fake wire: `calls` reads a call's inputs, `answer`/`fail` settle its latest call,
 * `show` pushes a view, `projects` says which project each call was sent for.
 */
function render(page: (socket: RelaySocket) => ReactNode) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider>{page(socket)}</TooltipProvider></TransportProvider>));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  return {
    views: () => sent.flatMap((message) => (message.view === undefined ? [] : [message.view])),
    calls: (name: string) => named(name).map((message) => message.call?.input),
    projects: () => new Set(sent.filter((message) => message.call !== undefined).map((message) => message.projectId ?? (message.call?.input as { projectId?: string }).projectId)),
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
    show: (name: string, value: object) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === name)?.subId, rev: 1, view: { name, value } }),
  };
}

let removed = 0;
const renderSettings = () => render(() => <ProjectSettings projectId="p1" onRemoved={() => void (removed += 1)} />);

const button = (text: string, scope: ParentNode = document) => {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string, scope?: ParentNode) => act(() => button(text, scope).click());
const radios = (group: string) => Array.from(document.querySelectorAll(`[role="radiogroup"][aria-label="${group}"] [role="radio"]`)).map((radio) => `${radio.textContent}${radio.getAttribute('aria-checked') === 'true' ? '*' : ''}`);
const region = (title: string) => document.querySelector(`[role="region"][aria-label="${title}"]`);
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const field = (label: string) => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`input[aria-label="${label}"], textarea[aria-label="${label}"]`) as HTMLInputElement | HTMLTextAreaElement;
const type = (label: string, text: string) =>
  act(() => {
    const input = field(label);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  window.location.hash = '';
  removed = 0;
});

test('General saves house rules and the check command only once changed, says a refused save, and the tabs swap their panels', async () => {
  const screen = renderSettings();
  expect(radios('Settings section')).toEqual(['General*', 'Recipes', 'Backups & Engine']);
  await screen.answer('roadmap.rules', { content: 'Be kind' });
  await screen.answer('pipeline.tests', { command: 'npm test', standing: 'failing' });
  expect(region('Checks')?.querySelector('[data-slot="badge"]')?.textContent).toBe('Failing');
  expect(button('Save', region('House rules') as HTMLElement).disabled).toBe(true);

  type('House rules', 'Be kinder');
  click('Save', region('House rules') as HTMLElement);
  await screen.fail('roadmap.rules', 'disk full');
  expect(region('House rules')?.querySelector('[role="alert"]')?.textContent).toBe('Not saved: disk full');
  expect(field('House rules').value).toBe('Be kinder'); // the edit is kept for another try

  type('Check command', '  npm run check ');
  click('Save', region('Checks') as HTMLElement);
  await screen.answer('pipeline.tests', { command: 'npm run check', standing: 'unknown' });
  expect(region('Checks')?.querySelector('[data-slot="badge"]')).toBeNull();
  expect(screen.calls('roadmap.rules')).toEqual([{ op: 'get' }, { op: 'set', content: 'Be kinder' }]);
  expect(screen.calls('pipeline.tests')).toEqual([{ op: 'get' }, { op: 'set', command: 'npm run check' }]);
  expect(screen.projects()).toEqual(new Set(['p1']));

  click('Recipes');
  expect([region('House rules'), region('Releases'), region('Preview')].map(Boolean)).toEqual([false, true, true]);
  click('Backups & Engine');
  expect([region('Releases'), region('Backups'), region('Engine')].map(Boolean)).toEqual([false, true, true]);
});

test('Recipes saves a typed release recipe, each release switch at once, and the preview recipe; pull requests stay off with their reason', async () => {
  const screen = renderSettings();
  click('Recipes');
  await screen.answer('release.recipe', { recipe: { kind: 'tag' } });
  await screen.answer('release.settings', { settings: { byItself: false, pullRequests: false } });
  await screen.answer('release.pullRequests', { canOpen: false, reason: 'No GitHub remote', open: [] });
  expect(radios('Releases by')).toEqual(['None', 'Tag*', 'Command', 'Registry']);

  click('Registry');
  type('Registry', 'ghcr.io');
  const save = button('Save', region('Releases') as HTMLElement);
  expect(save.disabled).toBe(true); // an image is still missing
  type('Image', 'owner/app');
  act(() => save.click());
  await screen.answer('release.recipe', { recipe: { kind: 'registry', registry: 'ghcr.io', image: 'owner/app' } });
  expect(screen.calls('release.recipe')).toEqual([{ op: 'get' }, { op: 'save', recipe: { kind: 'registry', registry: 'ghcr.io', image: 'owner/app' } }]);
  expect(save.disabled).toBe(true);

  const pulls = button('Merge through pull requests');
  expect(pulls.disabled).toBe(true);
  expect(document.getElementById(pulls.getAttribute('aria-describedby') ?? '')?.textContent).toBe('No GitHub remote');
  click('Release when a milestone finishes');
  await screen.answer('release.settings', { settings: { byItself: true, pullRequests: false } });
  expect(button('Release when a milestone finishes').getAttribute('aria-checked')).toBe('true');
  expect(screen.calls('release.settings')).toEqual([{ op: 'get' }, { op: 'set', changes: { byItself: true } }]);

  type('Run recipe', 'docker compose up');
  click('Restart preview on save');
  click('Save', region('Preview') as HTMLElement);
  expect(screen.calls('preview.saveRecipe')).toEqual([{ recipe: 'docker compose up', startNew: true }]);
});

test('Recipes shows a registry recipe’s saved build context, saves an edited one trimmed, and drops it when cleared', async () => {
  const screen = renderSettings();
  click('Recipes');
  await screen.answer('release.recipe', { recipe: { kind: 'registry', registry: 'ghcr.io', image: 'owner/app', context: 'docker' } });
  expect([field('Build context').value, field('Build context').getAttribute('placeholder')]).toEqual(['docker', '.']);
  const save = button('Save', region('Releases') as HTMLElement);
  expect(save.disabled).toBe(true); // nothing changed yet

  type('Build context', '  relay-v3 ');
  expect(save.disabled).toBe(false);
  act(() => save.click());
  await screen.answer('release.recipe', { recipe: { kind: 'registry', registry: 'ghcr.io', image: 'owner/app', context: 'relay-v3' } });
  expect(save.disabled).toBe(true);

  type('Build context', ' ');
  act(() => save.click());
  await screen.answer('release.recipe', { recipe: { kind: 'registry', registry: 'ghcr.io', image: 'owner/app' } });
  expect(screen.calls('release.recipe')).toEqual([
    { op: 'get' },
    { op: 'save', recipe: { kind: 'registry', registry: 'ghcr.io', image: 'owner/app', context: 'relay-v3' } },
    { op: 'save', recipe: { kind: 'registry', registry: 'ghcr.io', image: 'owner/app' } },
  ]);
  expect(field('Build context').value).toBe('');
});

test('Checks accepts the detected command in one click, then runs the saved check inline', async () => {
  const screen = renderSettings();
  await screen.answer('roadmap.rules', { content: '' });
  await screen.answer('pipeline.tests', { command: null, standing: 'unknown', detectedCommand: 'pnpm run check' });
  const checks = region('Checks') as HTMLElement;
  expect(field('Check command').getAttribute('placeholder')).toBe('pnpm run check');
  expect(checks.textContent).toContain('Found in the repository: pnpm run check');
  expect(button('Run check', checks).disabled).toBe(true); // nothing saved to run yet

  click('Use detected', checks);
  await screen.answer('pipeline.tests', { command: 'pnpm run check', standing: 'unknown', detectedCommand: 'pnpm run check' });
  expect(() => button('Use detected', checks)).toThrow(); // what is saved needs no suggestion

  click('Run check', checks);
  expect(button('Running…', checks).disabled).toBe(true);
  await screen.answer('pipeline.tests', { command: 'pnpm run check', standing: 'passing', detectedCommand: 'pnpm run check' });
  expect(checks.querySelector('[data-slot="badge"]')?.textContent).toBe('Passing');
  expect(screen.calls('pipeline.tests')).toEqual([{ op: 'get' }, { op: 'set', command: 'pnpm run check' }, { op: 'run' }]);
});

test('Releases badges a detected recipe and saves it as it stands', async () => {
  const screen = renderSettings();
  click('Recipes');
  const detected = { kind: 'command', command: 'make release' } as const;
  await screen.answer('release.recipe', { recipe: detected, source: 'detected', problem: null });
  const releases = region('Releases') as HTMLElement;
  expect(releases.querySelector('[data-slot="badge"]')?.textContent).toBe('Auto-detected');
  const save = button('Save', releases);
  expect(save.disabled).toBe(false);
  act(() => save.click());
  await screen.answer('release.recipe', { recipe: detected, source: 'saved', problem: null });
  expect([releases.querySelector('[data-slot="badge"]'), save.disabled]).toEqual([null, true]);
});

test('Releases says what is wrong with a recipe and keeps Save off until an edit fixes it', async () => {
  const screen = renderSettings();
  click('Recipes');
  const broken = { kind: 'registry', registry: 'ghcr.io', image: 'owner/app', dockerfile: 'Gone' } as const;
  await screen.answer('release.recipe', { recipe: broken, source: 'saved', problem: 'The repository has no file Gone' });
  const releases = region('Releases') as HTMLElement;
  const save = button('Save', releases);
  expect(releases.querySelector('[role="alert"]')?.textContent).toBe('The repository has no file Gone');
  expect(releases.textContent).toContain('Save is off until the recipe is edited to fix this.');
  expect(save.disabled).toBe(true);
  type('Dockerfile', 'Dockerfile');
  expect([save.disabled, releases.textContent?.includes('Save is off')]).toEqual([false, false]);
});

test('Backups & Engine lists snapshots newest first, takes one, restores one and removes the project only after asking; files are kept unless ticked', async () => {
  const screen = renderSettings();
  click('Backups & Engine');
  await screen.answer('global.projects.backups', { backups: [] });
  expect(region('Backups')?.textContent).toContain('No backups yet');

  click('Backup now');
  await screen.answer('global.projects.backups', { backups: [{ id: 'old', at: 1_000, bytes: 2_000 }, { id: 'new', at: 9_000_000, bytes: 3_500_000 }] });
  const rows = Array.from(region('Backups')?.querySelectorAll('li') ?? []);
  expect(rows.map((row) => row.querySelector('.font-mono')?.textContent)).toEqual(['3.5 MB', '2 KB']);

  act(() => button('Restore', rows[1]).click());
  expect(dialog()?.textContent).toContain(new Date(1_000).toLocaleString());
  click('Cancel', dialog() as HTMLElement);
  act(() => button('Restore', rows[1]).click());
  click('Restore', dialog() as HTMLElement);
  expect(screen.calls('global.projects.backups')).toEqual([{ op: 'list', projectId: 'p1' }, { op: 'create', projectId: 'p1' }, { op: 'restore', projectId: 'p1', backupId: 'old' }]);

  click('Restart');
  expect(screen.calls('global.projects.restartEngine')).toEqual([{ projectId: 'p1' }]);
  await screen.answer('global.projects.restartEngine', { ok: true });
  expect(region('Engine')?.querySelector('[role="status"]')?.textContent).toBe('Engine restarted');

  await screen.show('projects', { projects: [{ projectId: 'p1', path: '/work/p1', engine: 'cold', summary: { title: 'P', active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1 } }] });
  click('Remove');
  const box = dialog()?.querySelector<HTMLButtonElement>('[role="checkbox"]') as HTMLButtonElement;
  expect([box.getAttribute('aria-checked'), dialog()?.textContent?.includes('/work/p1')]).toEqual(['false', true]);
  act(() => box.click());
  click('Remove and delete files', dialog() as HTMLElement);
  await screen.answer('global.projects.remove', { ok: true });
  expect(screen.calls('global.projects.remove')).toEqual([{ projectId: 'p1', deleteFiles: true }]);
  expect([removed, window.location.hash]).toEqual([1, '#/']); // the removed project stops being the chosen one
});

test('the app opens System settings and Project settings at their routes', async () => {
  localStorage.clear();
  window.location.hash = '#/system-settings';
  render((socket) => <App socket={socket} themePreference={new ThemePreference({ root: document.documentElement, storage: localStorage, rpc: socket })} />);
  await act(() => import('./SystemSettings'));
  expect(radios('Settings section')).toEqual(['General*', 'Notifications', 'Server']);

  await act(async () => {
    window.location.hash = '#/project-settings';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await import('./ProjectSettings');
  });
  expect(document.body.textContent).toContain('Choose a project in the sidebar to change its settings.');
});
