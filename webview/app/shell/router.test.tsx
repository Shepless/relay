import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { MemoryRouter, useLocation, useNavigate, useNavigationType } from 'react-router';
import { buildCapabilities, registerHostAdapter } from '../hostAdapter';
import type * as IndexMod from '../index';
import { RelayRoot } from './Shell';
import { FakeNode, installFakeDom } from './routerTestDom';
import { click, createShellBridge, flushMicrotasks, noop } from './routerTestKit';

suite('React Router environment selection (index.tsx)', () => {
  let dom: ReturnType<typeof installFakeDom>;

  setup(() => {
    dom = installFakeDom('http:');
  });

  teardown(() => {
    registerHostAdapter(null);
    dom.restore();
  });

  test('uses BrowserRouter on http/https in web/Electron and MemoryRouter in VS Code and plain Node', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { shouldUseBrowserRouter } = require('../index') as typeof IndexMod;
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    assert.equal(shouldUseBrowserRouter(), true);

    registerHostAdapter({ kind: 'electron', platformLabel: 'this Mac', capabilities: buildCapabilities('electron'), isStandaloneApp: true });
    assert.equal(shouldUseBrowserRouter(), true);

    dom.win.location.protocol = 'https:';
    assert.equal(shouldUseBrowserRouter(), true);

    // VS Code always uses MemoryRouter regardless of protocol
    registerHostAdapter({ kind: 'vscode', platformLabel: 'this Mac', capabilities: buildCapabilities('vscode'), isStandaloneApp: false });
    assert.equal(shouldUseBrowserRouter(), false);

    dom.win.location.protocol = 'vscode-webview:';
    registerHostAdapter({ kind: 'electron', platformLabel: 'this Mac', capabilities: buildCapabilities('electron'), isStandaloneApp: true });
    assert.equal(shouldUseBrowserRouter(), false);

    // Plain Node (no window) uses MemoryRouter
    const savedWin = (globalThis as any).window;
    (globalThis as any).window = undefined;
    assert.equal(shouldUseBrowserRouter(), false);
    (globalThis as any).window = savedWin;

    // index.tsx mounts root inside AppRouter
    const indexSrc = fs.readFileSync(path.resolve(__dirname, '../../../../../webview/app/index.tsx'), 'utf8');
    assert.match(indexSrc, /<AppRouter initialEntries=\{initialEntries\}>/);
  });

  test('AppRouter wraps children in MemoryRouter when not http/https', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { AppRouter } = require('../index') as typeof IndexMod;
    registerHostAdapter({ kind: 'vscode', platformLabel: 'this Mac', capabilities: buildCapabilities('vscode'), isStandaloneApp: false });
    const container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root = createRoot(container as unknown as Element);

    function Probe() {
      const loc = useLocation();
      return <div data-path={loc.pathname}>{loc.pathname}</div>;
    }

    await act(async () => {
      root.render(
        <AppRouter initialEntries={['/p/proj-1/board']}>
          <Probe />
        </AppRouter>,
      );
      await flushMicrotasks();
    });
    assert.equal(container.textContent, '/p/proj-1/board');
    await act(async () => {
      root.unmount();
    });
  });
});

suite('Shell React Router navigation, rail reorganization, drawers, and fallbacks', () => {
  let dom: ReturnType<typeof installFakeDom>;
  let container: FakeNode;
  let root: Root;

  setup(() => {
    dom = installFakeDom('vscode-webview:');
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    root = createRoot(container as unknown as Element);
  });

  teardown(async () => {
    await act(async () => {
      root.unmount();
    });
    delete dom.win.relayApp;
    registerHostAdapter(null);
    dom.restore();
  });

  function installProjects(payload: unknown) {
    dom.win.relayApp = {
      projects: {
        get: () => payload,
        on: () => noop,
        switchTo: undefined,
        add: noop,
        line: () => ({ postMessage: noop, onMessage: noop, getState: () => null, setState: noop }),
      },
    };
  }

  function createProbe(ref: { current: { path: string; type: string; back(): void; forward(): void; go(url: string): void } | null }) {
    return function RouterProbe() {
      const loc = useLocation();
      const navType = useNavigationType();
      const nav = useNavigate();
      ref.current = {
        path: `${loc.pathname}${loc.search}`,
        type: navType,
        back: () => nav(-1),
        forward: () => nav(1),
        go: (url: string) => nav(url),
      };
      return null;
    };
  }

  const railButtonsIn = (group: 'project' | 'global') => {
    const groupNode = container.findAll((node) => node.getAttribute('data-rail-group') === group)[0];
    assert.ok(groupNode, `Expected [data-rail-group="${group}"]`);
    return groupNode.findAll((node) => node.tagName === 'BUTTON' && node.className.includes('rl-rb'));
  };

  const railButtonByLabel = (label: string) => {
    const found = container.findAll((node) => node.tagName === 'BUTTON' && node.className.includes('rl-rb') && node.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent === label)[0];
    assert.ok(found, `Expected rail button "${label}"`);
    return found;
  };

  test('reorganizes top project rail vs bottom global rail, updates icons, and preserves last active project for one-click return', async () => {
    const { bridge, projectsPayload } = createShellBridge();
    installProjects(projectsPayload);
    const probe: { current: any } = { current: null };
    const Probe = createProbe(probe);

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/p/proj-1']}>
          <Probe />
          <RelayRoot bridge={bridge} projectId="proj-1" />
        </MemoryRouter>,
      );
      await flushMicrotasks();
    });

    const topLabels = railButtonsIn('project').map((b) => b.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent);
    const bottomLabels = railButtonsIn('global').map((b) => b.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent);
    assert.deepEqual(topLabels, ['Lead', 'App Preview', 'Roadmap', 'Knowledge', 'Git', 'Project Settings']);
    assert.deepEqual(bottomLabels, ['Agents', 'Subscriptions', 'Terminal', 'Efficiency', 'Settings']);
    assert.equal(railButtonByLabel('Lead').getAttribute('aria-current'), 'page');
    assert.equal(dom.doc.title, 'Lead · Demo · Relay');

    // Every rail button has an SVG icon and Lead / App Preview / Project Settings / Settings are distinct
    const iconSvg = (label: string) => railButtonByLabel(label).findAll((n) => n.tagName === 'SVG')[0]?.childNodes.length ?? 0;
    assert.ok(iconSvg('Lead') > 0 && iconSvg('App Preview') > 0 && iconSvg('Project Settings') > 0 && iconSvg('Settings') > 0);

    // Navigate to global Agents (/agents): top rail preserves proj-1 sections for one-click return
    await act(async () => {
      click(railButtonByLabel('Agents'));
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/agents');
    assert.equal(railButtonByLabel('Agents').getAttribute('aria-current'), 'page');
    assert.equal(railButtonByLabel('Lead').getAttribute('aria-current'), null);
    assert.deepEqual(
      railButtonsIn('project').map((b) => b.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent),
      ['Lead', 'App Preview', 'Roadmap', 'Knowledge', 'Git', 'Project Settings'],
    );
    assert.equal(dom.doc.title, 'Agents · Relay');

    // One-click return to Lead goes back to /p/proj-1
    await act(async () => {
      click(railButtonByLabel('Lead'));
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1');
    assert.equal(railButtonByLabel('Lead').getAttribute('aria-current'), 'page');

    // In /all, top rail shows Home
    await act(async () => {
      probe.current.go('/all');
      await flushMicrotasks();
    });
    assert.deepEqual(
      railButtonsIn('project').map((b) => b.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent),
      ['Home'],
    );
    assert.equal(dom.doc.title, 'All Projects · Relay');
  });

  test('push vs replace history: Settings tabs and drawers push, in-drawer sub-tabs replace, and Back closes drawers first', async () => {
    const { bridge, projectsPayload } = createShellBridge();
    installProjects(projectsPayload);
    const probe: { current: any } = { current: null };
    const Probe = createProbe(probe);

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/p/proj-1']}>
          <Probe />
          <RelayRoot bridge={bridge} projectId="proj-1" />
        </MemoryRouter>,
      );
      await flushMicrotasks();
    });

    // 1. Navigate to Project Settings (PUSH) and switch tabs General -> Approvals (PUSH)
    await act(async () => {
      click(railButtonByLabel('Project Settings'));
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/settings/general');
    assert.equal(probe.current.type, 'PUSH');

    const approvalsTab = container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent === 'Approvals')[0];
    assert.ok(approvalsTab, 'Approvals tab present');
    await act(async () => {
      click(approvalsTab);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/settings/approvals');
    assert.equal(probe.current.type, 'PUSH');

    // 2. Navigate to the Roadmap, then its Board tab (PUSH), and open a slice drawer (PUSH)
    await act(async () => {
      click(railButtonByLabel('Roadmap'));
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/roadmap');
    const boardTab = container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent === 'Board')[0];
    assert.ok(boardTab, 'the Roadmap page has its Board tab');
    await act(async () => {
      click(boardTab);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/board');
    assert.equal(probe.current.type, 'PUSH');

    const sliceCard = container.findAll((n) => n.className.includes('k-bcard') && n.textContent.includes('Router URLs'))[0];
    assert.ok(sliceCard, 'Board slice card rendered');
    await act(async () => {
      click(sliceCard);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/board?slice=.relay%2Fmilestones%2FM5%2F01-routes.md');
    assert.equal(probe.current.type, 'PUSH');
    assert.equal(dom.doc.title, '01-routes.md · Board · Demo · Relay');

    // 3. Switch sub-tab inside slice drawer Overview -> Steps (REPLACE)
    const stepsTab = container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent === 'Steps')[0];
    assert.ok(stepsTab, 'Steps tab inside slice drawer');
    await act(async () => {
      click(stepsTab);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/board?slice=.relay%2Fmilestones%2FM5%2F01-routes.md&tab=steps');
    assert.equal(probe.current.type, 'REPLACE');

    // 4. Browser Back closes the drawer first (stepping directly back to /p/proj-1/board, NOT ?slice=...&tab=overview),
    // then steps back through the Roadmap's Milestones tab and Settings tabs Approvals -> General -> Lead
    await act(async () => {
      probe.current.back();
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/board');
    assert.equal(container.findAll((n) => n.className.includes('k-slide')).length, 0, 'Slice drawer closed on Back');

    await act(async () => {
      probe.current.back();
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/roadmap');

    await act(async () => {
      probe.current.back();
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/settings/approvals');

    await act(async () => {
      probe.current.back();
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/settings/general');

    // 5. Global Settings tabs also push (including Notifications)
    await act(async () => {
      click(railButtonByLabel('Settings'));
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/settings/general');
    assert.equal(probe.current.type, 'PUSH');

    const notificationsTab = container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent === 'Notifications')[0];
    assert.ok(notificationsTab, 'Notifications tab present in Global Settings');
    await act(async () => {
      click(notificationsTab);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/settings/notifications');
    assert.equal(probe.current.type, 'PUSH');
    assert.equal(dom.doc.title, 'Notifications · Settings · Relay');
    assert.ok(container.textContent.includes('Needs your attention'));
    assert.ok(container.textContent.includes('Progress & updates'));

    const healthTab = container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent === 'Health')[0];
    await act(async () => {
      click(healthTab);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/settings/health');
    assert.equal(probe.current.type, 'PUSH');
  });
});
