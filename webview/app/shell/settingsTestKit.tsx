// Shared setup for the settings screen tests (settingsProject, settingsGlobal, settingsNotifications, settingsTiers):
// a fake host bridge and adapters, a minimal DOM so React renders and clicks run in plain Node, and sample data.
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import type { CoreView } from '../../../src/shared/contracts/core';
import type { HealthReport } from '../../../src/shared/contracts/health';
import type { ProjectSetup } from '../../../src/shared/contracts/projectSetup';
import type { HostRequestName } from '../../../src/shared/contracts/webviewProtocol';
import type { Bridge } from '../bridge';
import { buildCapabilities, registerHostAdapter } from '../hostAdapter';
import { installFakeDom, type FakeDom, type FakeNode } from './settingsTestDom';
export { FakeNode, installFakeDom, type FakeDom } from './settingsTestDom';
export const noop = () => undefined;
export const MIN = 60_000;
export const NOW = new Date(2026, 10, 20, 18, 0).getTime();

export function createBridge(handlers: Partial<Record<HostRequestName, (params: any) => any>> = {}): Bridge {
  return {
    host: async (name: HostRequestName, params: unknown) => {
      const fn = handlers[name];
      if (!fn) {
        return { ok: false, error: { code: 'not_found', issues: ['unhandled'] } } as never;
      }
      return { ok: true, value: await fn(params) } as never;
    },
    request: async () => ({ ok: false, error: { code: 'not_found', issues: ['unhandled'] } }) as never,
    onChanges: () => noop,
    on: () => noop,
    onShow: () => noop,
    onShowFile: () => noop,
    onShowSlice: () => noop,
    onSay: () => noop,
    onRefresh: () => noop,
    onAsk: () => noop,
    watchView: () => noop,
  } as unknown as Bridge;
}

export const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export function setWebAdapter(on = true) {
  if (!on) {
    registerHostAdapter(null);
    return;
  }
  registerHostAdapter({
    kind: 'web',
    platformLabel: 'this server',
    capabilities: buildCapabilities('web'),
    isStandaloneApp: true,
  });
}

export function setElectronAdapter() {
  registerHostAdapter({
    kind: 'electron',
    platformLabel: 'this Mac',
    capabilities: buildCapabilities('electron'),
    isStandaloneApp: true,
  });
}


/** Installs the fake DOM and mounts a React root in a fresh container; the suite's teardown unmounts and restores. */
export function mountFakeRoot(): { dom: FakeDom; container: FakeNode; root: Root } {
  const dom = installFakeDom();
  const container = dom.doc.createElement('div');
  dom.doc.body.appendChild(container);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
  const root = createRoot(container as unknown as Element);
  return { dom, container, root };
}

export function click(node: FakeNode) {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
}

export function tabsIn(container: FakeNode) {
  return container.findAll((node) => node.getAttribute('role') === 'tab');
}

export function tabByLabel(container: FakeNode, label: string): FakeNode {
  const found = tabsIn(container).find((node) => node.textContent === label);
  // A plain throw, not node:assert: this module is not a .test file, so the app's import boundary bans Node builtins
  if (!found) {
    throw new Error(`Expected tab "${label}" to exist`);
  }
  return found;
}

export const sampleSetup: ProjectSetup = {
  root: '/work/demo',
  open: false,
  openedAt: 0,
  hidden: false,
  items: [
    {
      id: 'check',
      title: 'Set up tests for this project',
      detail: 'Relay needs a test command before merging slices.',
      state: 'todo',
      actions: [{ id: 'setCheck', label: 'Set test command' }],
    },
  ],
};

export const sampleHealth: HealthReport = {
  now: [
    {
      kind: 'slow_screen',
      severity: 'warning',
      what: 'The Roadmap screen took 1.4 s to open.',
      count: 2,
      ids: ['roadmap-1'],
      at: NOW - 10 * MIN,
    },
  ],
  earlier: [],
  checkedAt: NOW - 5 * MIN,
  file: '~/.relay/health.json',
};

export const sampleCore: CoreView = {
  on: true,
  main: 'main',
  baseline: {
    state: 'passed',
    running: false,
    recipe: null,
    at: NOW - 60 * MIN,
    tookMs: 12_000,
    commit: 'abc1234',
    tail: null,
    missing: [],
    hooks: [],
  },
  need: null,
  outside: [],
};
