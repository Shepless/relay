// @vitest-environment jsdom
import { AgentScopeProvider } from '../agent-scope';
import type { SessionId } from '@relay-v3/contract';
import { ADAPTER_CAPABILITIES, encodeSurfaceDetails, renderSurface, type SurfaceAction, type SurfaceActionKind } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { Preview } from '../../screens/Preview';
import { projectHref } from '../../layouts/nav';
import { pageRoot, renderOnWire, unmountPages } from '../../transport/fake-wire';
import { RpcFailure } from '../../transport/rpc';
import { pendingLeadDraft, setPendingLeadDraft } from '../lead-draft-handoff';
import { OwnerSurface, useSurfaceAction } from './OwnerSurface';

afterEach(() => {
  unmountPages();
  setPendingLeadDraft('p1', null);
  window.location.hash = '#/home';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const buttonNamed = (label: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((btn) => btn.textContent?.includes(label));

test('renders plain copy, highlights, and collapsible copyable technical details across all 4 variants', async () => {
  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const surface = renderSurface({
    code: 'hold.check_did_not_run',
    highlights: ['FAIL src/app.test.ts', 'Expected true to be false'],
    detail: 'Command exited with code 1\n/abs/path/to/repo/log.txt',
  });

  for (const variant of ['card', 'banner', 'inline', 'toast'] as const) {
    act(() => {
      pageRoot().render(
        <OwnerSurface variant={variant} surface={surface} projectId="p1" onRetry={vi.fn()} onDismiss={vi.fn()} />,
      );
    });
    const root = document.querySelector<HTMLElement>('[data-slot="owner-surface"]')!;
    expect(root.dataset['variant']).toBe(variant);
    expect(root.dataset['tone']).toBe('destructive');
    expect(root.getAttribute('role')).toBe('alert');
    expect(root.textContent).toContain(surface.title);
    expect(root.textContent).toContain(surface.body);
    if (surface.nextStep) expect(root.textContent).toContain(surface.nextStep);

    const highlights = root.querySelector<HTMLElement>('[data-slot="surface-highlights"]')!;
    expect(highlights.textContent).toBe('FAIL src/app.test.ts\nExpected true to be false');

    // Technical details stay collapsed until opened.
    expect(root.textContent).not.toContain('/abs/path/to/repo/log.txt');
    act(() => buttonNamed('Technical details')?.click());
    const pre = root.querySelector<HTMLElement>('[data-slot="collapsible-content"] pre')!;
    expect(pre.textContent).toContain('/abs/path/to/repo/log.txt');

    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="Copy technical details"]')?.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith('Command exited with code 1\n/abs/path/to/repo/log.txt');
    expect(buttonNamed('Copied')).toBeDefined();
    unmountPages();
  }
});

test('renders unknown failures via describeSurface without leaking raw text into title or body', () => {
  act(() => {
    pageRoot().render(
      <OwnerSurface
        failure={new RpcFailure('failed', 'EACCES /secret/project.db', { reason: 'project_slow' })}
      />,
    );
  });
  const root = document.querySelector<HTMLElement>('[data-slot="owner-surface"]')!;
  expect(root.textContent).toContain('This project took too long to answer');
  expect(root.textContent).not.toContain('EACCES');
  act(() => buttonNamed('Technical details')?.click());
  expect(root.textContent).toContain('EACCES /secret/project.db');
});

test('useSurfaceAction dispatches navigation, Lead draft handoff, settings overlays, and callbacks', async () => {
  const callbacks = {
    onRetry: vi.fn(),
    onResume: vi.fn(),
    onRunAgain: vi.fn(),
    onApprove: vi.fn(),
    onRequestChanges: vi.fn(),
    onDismiss: vi.fn(),
  };
  let dispatch!: (action: SurfaceAction) => void;
  function Harness() {
    const actions = useSurfaceAction({
      projectId: 'p1',
      sliceId: 's1',
      releaseId: 'r1',
      playbookId: 'pb1',
      chatId: 'c1',
      previewTarget: 'apps/web',
      surface: { title: 'Checks failed', body: 'Two tests broke.', highlights: ['FAIL a.test.ts'] },
      ...callbacks,
    });
    dispatch = actions.dispatch;
    return null;
  }
  act(() => {
    pageRoot().render(<Harness />);
  });

  const cases: readonly { readonly kind: SurfaceActionKind; readonly target?: string; readonly expectHash?: string; readonly cb?: keyof typeof callbacks }[] = [
    { kind: 'ask_lead', expectHash: projectHref('p1', 'lead') },
    { kind: 'open_slice', expectHash: projectHref('p1', 'work', { slice: 's1' }) },
    { kind: 'open_release', expectHash: projectHref('p1', 'releases', { release: 'r1' }) },
    { kind: 'open_playbook', expectHash: projectHref('p1', 'lead', { run: 'pb1' }) },
    { kind: 'open_checks', expectHash: projectHref('p1', 'work', { panel: 'checks' }) },
    { kind: 'open_preview', expectHash: projectHref('p1', 'preview', { target: 'apps/web' }) },
    { kind: 'open_chat', expectHash: projectHref('p1', 'lead', { chat: 'c1' }) },
    { kind: 'open_subscriptions', expectHash: '#/home?settings=subscriptions' },
    { kind: 'edit_workflow', expectHash: '#/home?settings=workflows' },
    { kind: 'change_audit_model', expectHash: '#/home?settings=general.lead' },
    { kind: 'open_project_settings', target: 'setup', expectHash: projectHref('p1', 'settings', { tab: 'setup' }) },
    { kind: 'open_project_settings', target: 'connections', expectHash: '#/home?settings=subscriptions.registries' },
    { kind: 'retry', cb: 'onRetry' },
    { kind: 'resume', cb: 'onResume' },
    { kind: 'run_again', cb: 'onRunAgain' },
    { kind: 'approve', cb: 'onApprove' },
    { kind: 'request_changes', cb: 'onRequestChanges' },
    { kind: 'dismiss', cb: 'onDismiss' },
  ];

  const resetToHome = () => {
    window.history.replaceState(null, '', '#/home');
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  for (const entry of cases) {
    resetToHome();
    act(() => dispatch({ kind: entry.kind, label: entry.kind, ...(entry.target ? { target: entry.target } : {}) }));
    if (entry.expectHash !== undefined) expect(window.location.hash, entry.kind).toBe(entry.expectHash);
    if (entry.kind === 'ask_lead') {
      expect(pendingLeadDraft('p1')).toContain('Checks failed');
      expect(pendingLeadDraft('p1')).toContain('FAIL a.test.ts');
    }
    if (entry.cb !== undefined) expect(callbacks[entry.cb], entry.kind).toHaveBeenCalledTimes(1);
  }
});

test('shows a plain error message when an async surface action rejects and handles missing clipboard', async () => {
  Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
  const surface = renderSurface({ code: 'audit.failed', detail: 'boom' });
  const onRetry = vi.fn(() => Promise.reject(new RpcFailure('failed', 'ECONNRESET', { reason: 'project_restarting' })));

  act(() => {
    pageRoot().render(<OwnerSurface surface={surface} projectId="p1" onRetry={onRetry} />);
  });
  await act(async () => {
    buttonNamed('Try again')?.click();
    await Promise.resolve();
  });
  expect(onRetry).toHaveBeenCalledTimes(1);
  const rejected = document.querySelector('[data-variant="inline"]')!;
  expect(rejected.textContent).toContain('This project is restarting');
  expect(rejected.textContent).toContain('Try again in a moment.');
  expect(rejected.textContent).not.toContain('ECONNRESET');
  act(() => rejected.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click());
  expect(rejected.querySelector('pre')?.textContent).toBe('ECONNRESET');
  act(() => rejected.querySelector<HTMLButtonElement>('button[aria-label="Copy technical details"]')!.click());
  expect(rejected.querySelector('[aria-live="polite"]')?.textContent).toBe('Copy failed');
  await act(async () => rejected.querySelector<HTMLButtonElement>('[data-slot="surface-actions"] button')!.click());
  expect(onRetry).toHaveBeenCalledTimes(2);
  expect(document.querySelectorAll('[data-variant="inline"]')).toHaveLength(1);
});

test.each([
  ['Open logs', 'Preview logs', 'stopped'],
  ['Configure', 'Configure preview', 'running'],
])('%s opens %s without changing the %s preview', async (label, title, state) => {
  const target = { branch: 'feature/login', path: '/work/p-a-login' };
  act(() => pageRoot().render(
    <OwnerSurface surface={{ code: 'preview.config_error' }} projectId="p1" previewTarget={target.path} />,
  ));
  act(() => buttonNamed(label)!.click());
  const wire = renderOnWire(<Preview projectId="p1" />);
  await wire.show('preview', {
    state, url: state === 'running' ? 'http://p1.preview.test/' : null,
    pinned: false, services: [], surface: 'web', adapter: 'web-process',
    capabilities: ADAPTER_CAPABILITIES['web-process'].capabilities,
    config: { kind: 'web-process', services: [{ name: 'web', command: 'npm run dev', port: 'auto', entry: true }] },
    target: null, targets: [{ branch: 'main', path: '/work/p1' }, target],
  });
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(title);
  expect(wire.calls('preview.control')).toEqual([]);
  expect(window.location.hash).toBe(projectHref('p1', 'preview'));
});

test('Ask Lead on a rejected restart hands off the new failure, while the original keeps its own draft', async () => {
  const rejection = new RpcFailure('failed', 'restart failed', {
    reason: 'preview_command_missing',
    params: { service: 'web' },
    detail: encodeSurfaceDetails('The web service stopped.', 'sh: 1: vite: not found', ['vite: not found']),
  });
  act(() => {
    pageRoot().render(
      <OwnerSurface
        surface={{ code: 'preview.crashed' }}
        projectId="p1"
        leadDraft="Original crash draft"
        onRetry={() => Promise.reject(rejection)}
      />,
    );
  });
  await act(async () => {
    buttonNamed('Restart')!.click();
    await Promise.resolve();
  });
  const askLeadIn = (root: ParentNode) =>
    Array.from(root.querySelectorAll<HTMLButtonElement>('[data-slot="surface-actions"] button')).find((btn) => btn.textContent?.startsWith('Ask Lead'))!;

  act(() => askLeadIn(document.querySelector('[data-variant="inline"]')!).click());
  expect(pendingLeadDraft('p1')).toBe(
    'Please help with: The run command didn’t work\nRelay couldn’t run the command for “web”.\n\nvite: not found',
  );

  act(() => askLeadIn(document).click());
  expect(pendingLeadDraft('p1')).toBe('Original crash draft');
});

test('an error banner with no project prop uses the surrounding workspace', () => {
  const drafts: string[] = [];
  renderOnWire(
    <AgentScopeProvider kind="workspace" projectId="p1" sessionId={'00000000-0000-4000-8000-000000000201' as SessionId}
      targetPath={undefined} draftToAgent={text => drafts.push(text)}>
      <OwnerSurface variant="banner" surface={{ code: 'preview.crashed' }} leadDraft="Fix the failing command" />
    </AgentScopeProvider>,
  );
  act(() => buttonNamed('Ask agent to fix')?.click());
  expect(drafts).toEqual(['Fix the failing command']);
  expect(pendingLeadDraft('p1')).toBeNull();
});

test('a workspace without a log handler cannot offer project logs', () => {
  renderOnWire(
    <AgentScopeProvider kind="workspace" projectId="p1" sessionId={'00000000-0000-4000-8000-000000000201' as SessionId}
      targetPath={undefined} draftToAgent={vi.fn()}>
      <OwnerSurface projectId="p1" surface={{ code: 'preview.config_error' }} />
    </AgentScopeProvider>,
  );
  expect(buttonNamed('Open logs')).toBeUndefined();
});
