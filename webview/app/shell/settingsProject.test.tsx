// Project Settings: General, Approvals, Tests and Logs.
import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { registerHostAdapter } from '../hostAdapter';
import { ClockProvider } from '../ui';
import {
  ProjectSettingsSection,
  SettingsSection,
  type ProjectSettingsTab,
} from './Sections';
import {
  noop,
  MIN,
  NOW,
  createBridge,
  flushMicrotasks,
  setWebAdapter,
  setElectronAdapter,
  type FakeNode,
  type FakeDom,
  mountFakeRoot,
  click,
  tabByLabel,
  sampleSetup,
  sampleCore,
} from './settingsTestKit';

suite('Split Settings: Project Settings vs Global Settings', () => {
  teardown(() => {
    registerHostAdapter(null);
  });

  test('ProjectSettingsSection static markup shows only project-scoped tabs and setup banner', () => {
    setElectronAdapter();
    const electronHtml = renderToStaticMarkup(
      <ClockProvider>
        <ProjectSettingsSection
          bridge={createBridge()}
          setup={sampleSetup}
          core={sampleCore}
          now={NOW}
          projectId="proj-1"
          onSetupFix={noop}
          onSetupHide={noop}
          onRemove={noop}
        />
      </ClockProvider>,
    );
    assert.match(electronHtml, /<h1 class="k-page-title">Project Settings<\/h1>/);
    assert.deepEqual(
      [...electronHtml.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)<\/button>/g)].map((m) => `${m[2]}${m[1] === 'true' ? ' (open)' : ''}`),
      ['General (open)', 'Approvals', 'Tests'],
    );
    assert.match(electronHtml, /Left to set up in this project/);
    assert.match(electronHtml, /Set up tests for this project/);
    assert.doesNotMatch(electronHtml, /Relay noticed about itself/);
    assert.doesNotMatch(electronHtml, /Theme|Notifications|Start Relay when you log in/);

    setWebAdapter(true);
    const webWithProjectHtml = renderToStaticMarkup(
      <ClockProvider>
        <ProjectSettingsSection
          bridge={createBridge()}
          setup={undefined}
          now={NOW}
          projectId="proj-1"
          onSetupFix={noop}
          onSetupHide={noop}
        />
      </ClockProvider>,
    );
    assert.deepEqual(
      [...webWithProjectHtml.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)<\/button>/g)].map((m) => m[2]),
      ['General', 'Approvals', 'Tests', 'Logs'],
    );
    assert.match(webWithProjectHtml, /<b>Staged uploads<\/b>/);

    const webWithoutProjectHtml = renderToStaticMarkup(
      <ClockProvider>
        <ProjectSettingsSection
          bridge={createBridge()}
          setup={undefined}
          now={NOW}
          onSetupFix={noop}
          onSetupHide={noop}
        />
      </ClockProvider>,
    );
    assert.deepEqual(
      [...webWithoutProjectHtml.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)<\/button>/g)].map((m) => m[2]),
      ['General', 'Approvals', 'Tests'],
    );
  });

  test('legacy SettingsSection remains intact for Shell backward compatibility', () => {
    setElectronAdapter();
    const html = renderToStaticMarkup(
      <ClockProvider>
        <SettingsSection
          bridge={createBridge()}
          setup={undefined}
          health={undefined}
          now={NOW}
          onSetupFix={noop}
          onSetupHide={noop}
          onCopyHealth={noop}
          onClearHealth={noop}
        />
      </ClockProvider>,
    );
    assert.deepEqual(
      [...html.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)<\/button>/g)].map((m) => `${m[2]}${m[1] === 'true' ? ' (open)' : ''}`),
      ['General (open)', 'Approvals', 'Tests'],
    );
  });
});

suite('Split Settings: interactive scoping & controlled tab callbacks', () => {
  let dom: FakeDom;
  let container: FakeNode;
  let root: Root;

  setup(() => {
    ({ dom, container, root } = mountFakeRoot());
  });

  teardown(async () => {
    await act(async () => {
      root.unmount();
    });
    registerHostAdapter(null);
    dom.restore();
  });

  test('ProjectSettingsSection scopes all project controls and supports controlled activeTab + onTabChange', async () => {
    setWebAdapter(true);
    const bridge = createBridge({
      'host.app.get': () => ({ startAtLogin: true, notify: true, newCore: true }),
      'host.release.settings': () => ({ byItself: false, pullRequests: true, recipe: 'Tag the version and push', proved: '', saved: { kind: 'tag' }, suggestion: null }),
      'host.tests.get': () => ({ last: null, budgetMinutes: 3, command: 'npm test', over: false, effortFollowsSize: true }),
    });

    const changes: ProjectSettingsTab[] = [];
    const renderControlled = async (activeTab: ProjectSettingsTab) => {
      await act(async () => {
        root.render(
          <ClockProvider>
            <ProjectSettingsSection
              bridge={bridge}
              setup={sampleSetup}
              core={sampleCore}
              now={NOW}
              projectId="proj-1"
              activeTab={activeTab}
              onTabChange={(next) => changes.push(next)}
              onSetupFix={noop}
              onSetupHide={noop}
              onRemove={noop}
            />
          </ClockProvider>,
        );
        await flushMicrotasks();
      });
    };

    await renderControlled('general');
    assert.ok(container.textContent.includes('Relay’s new core'));
    assert.ok(container.textContent.includes('Ready to build'));
    assert.ok(container.textContent.includes('Staged uploads'));
    assert.ok(container.textContent.includes('Remove this project from Relay'));
    assert.ok(!container.textContent.includes('Theme'));
    assert.ok(!container.textContent.includes('Notifications'));

    // Controlled: clicking Approvals fires onTabChange without mutating internal tab state
    await act(async () => {
      click(tabByLabel(container, 'Approvals'));
    });
    assert.deepEqual(changes, ['approvals']);
    assert.equal(tabByLabel(container, 'General').getAttribute('aria-selected'), 'true');

    // Router updates activeTab -> Approvals renders release settings
    await renderControlled('approvals');
    assert.equal(tabByLabel(container, 'Approvals').getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('Release by itself'));
    assert.ok(container.textContent.includes('Open pull requests instead of merging'));
    assert.ok(container.textContent.includes('How this project is released'));
    assert.ok(container.textContent.includes('Things you have allowed'));

    // Router updates activeTab -> Tests renders TestsTab
    await renderControlled('tests');
    assert.equal(tabByLabel(container, 'Tests').getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('Time budget for the full run'));

    // Router updates activeTab -> Logs renders project logs ONLY (no server/project switcher)
    await renderControlled('logs');
    assert.equal(tabByLabel(container, 'Logs').getAttribute('aria-selected'), 'true');
    assert.equal(container.findAll((node) => node.getAttribute('aria-label') === 'Log source').length, 0);
    assert.ok(container.textContent.includes('demo · relay.log'));
  });

  test('Tests tab offers no effort switch, and its budget and command controls still save', async () => {
    setWebAdapter(true);
    const sets: Record<string, unknown>[] = [];
    let gets = 0;
    const bridge = createBridge({
      // (the contract still carries effortFollowsSize until the setting itself is retired)
      'host.tests.get': () => (gets++, { last: null, budgetMinutes: 3, command: 'npm test', over: false, effortFollowsSize: true }),
      'host.tests.set': (change: Record<string, unknown>) => (sets.push(change), {}),
    });
    await act(async () => {
      root.render(
        <ClockProvider>
          <ProjectSettingsSection bridge={bridge} setup={undefined} now={NOW} projectId="proj-1" activeTab="tests" onSetupFix={noop} onSetupHide={noop} />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    assert.ok(container.textContent.includes('Time budget for the full run'));
    assert.ok(!container.textContent.includes('Effort follows'));
    assert.equal(container.findAll((node) => node.getAttribute('role') === 'switch').length, 0);

    // The budget: picking 5 minutes sends only the budget, then reloads
    const fiveMinutes = container.findAll((node) => node.getAttribute('role') === 'option' && node.textContent.includes('5 minutes'))[0];
    assert.ok(fiveMinutes);
    const getsBefore = gets;
    await act(async () => {
      fiveMinutes.dispatchEvent({ type: 'mousedown', bubbles: true, cancelable: true, button: 0 });
      await flushMicrotasks();
    });
    assert.deepEqual(sets, [{ fullRunBudget: 5 }]);
    assert.ok(gets > getsBefore);

    // The command: Change then Save sends only the command
    const button = (label: string) => container.findAll((node) => node.tagName?.toLowerCase() === 'button' && node.textContent === label)[0];
    // (the command field focuses itself; the fake DOM has no focus, so it is given a no-op one for this test)
    const nodeProto = Object.getPrototypeOf(container) as { focus?: () => void };
    const hadFocus = Object.prototype.hasOwnProperty.call(nodeProto, 'focus');
    nodeProto.focus ??= noop;
    try {
      await act(async () => {
        click(button('Change'));
        await flushMicrotasks();
      });
    } finally {
      if (!hadFocus) {
        delete nodeProto.focus;
      }
    }
    assert.ok(container.findAll((node) => node.getAttribute('aria-label') === 'Test command').length > 0);
    await act(async () => {
      click(button('Save'));
      await flushMicrotasks();
    });
    assert.deepEqual(sets, [{ fullRunBudget: 5 }, { command: 'npm test' }]);
    assert.ok(!sets.some((change) => 'effortFollowsSize' in change));
  });

  test('ProjectSettingsSection supports `tab` alias and uncontrolled internal tab switching', async () => {
    setElectronAdapter();
    const bridge = createBridge({
      'host.app.get': () => ({ startAtLogin: true, notify: true, newCore: false }),
      'host.tests.get': () => ({ last: null, budgetMinutes: 5, command: 'node --test', over: false, effortFollowsSize: true }),
    });
    const changes: ProjectSettingsTab[] = [];

    // `tab` alias acts as controlled prop
    await act(async () => {
      root.render(
        <ClockProvider>
          <ProjectSettingsSection
            bridge={bridge}
            setup={undefined}
            now={NOW}
            tab="tests"
            onTabChange={(next) => changes.push(next)}
            onSetupFix={noop}
            onSetupHide={noop}
          />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    assert.equal(tabByLabel(container, 'Tests').getAttribute('aria-selected'), 'true');
    await act(async () => {
      click(tabByLabel(container, 'General'));
    });
    assert.deepEqual(changes, ['general']);
    assert.equal(tabByLabel(container, 'Tests').getAttribute('aria-selected'), 'true');

    // Uncontrolled mode switches tabs internally and still notifies onTabChange
    const uncontrolledChanges: ProjectSettingsTab[] = [];
    await act(async () => {
      root.render(
        <ClockProvider>
          <ProjectSettingsSection
            bridge={bridge}
            setup={undefined}
            now={NOW}
            onTabChange={(next) => uncontrolledChanges.push(next)}
            onSetupFix={noop}
            onSetupHide={noop}
          />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    assert.equal(tabByLabel(container, 'General').getAttribute('aria-selected'), 'true');
    await act(async () => {
      click(tabByLabel(container, 'Tests'));
      await flushMicrotasks();
    });
    assert.deepEqual(uncontrolledChanges, ['tests']);
    assert.equal(tabByLabel(container, 'Tests').getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('Time budget for the full run'));
  });

  test('ProjectSettingsSection resets and re-fetches per-project state when projectId changes on one shared bridge', async () => {
    setWebAdapter(true);
    let currentProject = 'proj-1';
    const deferredAppGets: { project: string; resolve: (value: { startAtLogin: boolean; notify: boolean; newCore: boolean }) => void }[] = [];
    const fetchUrls: string[] = [];
    (globalThis as any).fetch = async (url: string) => {
      fetchUrls.push(url);
      if (url.includes('/api/logs')) {
        return url.includes('projectId=proj-2')
          ? { ok: true, status: 200, json: async () => ({ ok: true, lines: ['[info] proj-2 log'], projectName: 'two' }) }
          : { ok: true, status: 200, json: async () => ({ ok: true, lines: ['[info] proj-1 log'], projectName: 'one' }) };
      }
      if (url.includes('/api/uploads')) {
        return url.includes('projectId=proj-2')
          ? { ok: true, status: 200, json: async () => ({ ok: true, files: [], totalBytes: 0 }) }
          : {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                files: [{ uploadId: 'u1', name: 'spec-1.pdf', size: 1024, createdAt: NOW - MIN, path: '/tmp/u1' }],
                totalBytes: 1024,
              }),
            };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const bridge = createBridge({
      'host.app.get': () =>
        new Promise((resolve) => {
          deferredAppGets.push({ project: currentProject, resolve });
        }),
      'host.app.set': () => ({ problem: 'Cannot change core while a slice is building.' }),
      'host.release.settings': () =>
        currentProject === 'proj-1'
          ? { byItself: false, pullRequests: false, recipe: 'Tag the version and push', proved: '', saved: { kind: 'tag' }, suggestion: null }
          : { byItself: true, pullRequests: true, recipe: 'This project is not released', proved: '', saved: { kind: 'none' }, suggestion: null },
      'host.tests.get': () =>
        currentProject === 'proj-1'
          ? { last: null, budgetMinutes: 3, command: 'npm run test:one', over: false, effortFollowsSize: true }
          : { last: null, budgetMinutes: 5, command: 'npm run test:two', over: false, effortFollowsSize: false },
    });

    const renderFor = async (projectId: string, activeTab: ProjectSettingsTab) => {
      currentProject = projectId;
      await act(async () => {
        root.render(
          <ClockProvider>
            <ProjectSettingsSection
              bridge={bridge}
              setup={undefined}
              now={NOW}
              projectId={projectId}
              activeTab={activeTab}
              onSetupFix={noop}
              onSetupHide={noop}
              onRemove={noop}
            />
          </ClockProvider>,
        );
        await flushMicrotasks();
      });
    };

    // 1. Mount proj-1 on general, resolve its appPrefs, trigger a feedback error, and verify uploads
    await renderFor('proj-1', 'general');
    assert.equal(deferredAppGets.length, 1);
    await act(async () => {
      deferredAppGets[0].resolve({ startAtLogin: true, notify: true, newCore: true });
      await flushMicrotasks();
    });
    const coreSwitch = container.findAll((node) => node.getAttribute('role') === 'switch' && node.getAttribute('aria-label') === 'Relay’s new core')[0];
    assert.ok(coreSwitch);
    assert.equal(coreSwitch.getAttribute('aria-checked'), 'true');
    assert.ok(container.textContent.includes('1 staged file'));

    await act(async () => {
      click(coreSwitch);
      await flushMicrotasks();
    });
    assert.ok(container.textContent.includes('Cannot change core while a slice is building.'));
    // Resolve the re-read triggered by choosePref('newCore')
    await act(async () => {
      deferredAppGets[1]?.resolve({ startAtLogin: true, notify: true, newCore: true });
      await flushMicrotasks();
    });

    // 2. Switch to proj-2 on the SAME mounted ProjectSettingsSection + bridge
    const countBeforeSwitch = deferredAppGets.length;
    await renderFor('proj-2', 'general');
    assert.equal(deferredAppGets.length, countBeforeSwitch + 1, 're-fetches host.app.get on projectId change');
    assert.ok(!container.textContent.includes('Cannot change core while a slice is building.'), 'clears previous project feedback');
    assert.ok(!container.textContent.includes('1 staged file'), 'does not keep proj-1 staged uploads');
    assert.ok(container.textContent.includes('No uploaded files staged for this project.'), 'loads proj-2 staged uploads');

    // Out-of-order stale response from an earlier proj-1 request must be ignored
    const staleIdx = countBeforeSwitch - 1;
    const currentIdx = countBeforeSwitch;
    // Simulate a second switch to test out-of-order resolution cleanly: proj-2 -> proj-1 -> proj-2
    await renderFor('proj-1', 'general');
    const reqForProj1 = deferredAppGets.at(-1)!;
    await renderFor('proj-2', 'general');
    const reqForProj2 = deferredAppGets.at(-1)!;
    assert.equal(reqForProj1.project, 'proj-1');
    assert.equal(reqForProj2.project, 'proj-2');
    assert.notEqual(staleIdx, currentIdx);

    // Resolve proj-2 first (newCore: false), then stale proj-1 (newCore: true) -> proj-2's false must win!
    await act(async () => {
      reqForProj2.resolve({ startAtLogin: true, notify: true, newCore: false });
      await flushMicrotasks();
    });
    await act(async () => {
      reqForProj1.resolve({ startAtLogin: true, notify: true, newCore: true });
      await flushMicrotasks();
    });
    const proj2Switch = container.findAll((node) => node.getAttribute('role') === 'switch' && node.getAttribute('aria-label') === 'Relay’s new core')[0];
    assert.equal(proj2Switch.getAttribute('aria-checked'), 'false', 'stale proj-1 response does not overwrite proj-2');

    // 3. ApprovalsTab resets & re-fetches across projectId switches
    await renderFor('proj-1', 'approvals');
    assert.ok(container.textContent.includes('Tag the version and push'));
    await renderFor('proj-2', 'approvals');
    assert.ok(container.textContent.includes('This project is not released'));

    // 4. TestsTab resets & re-fetches across projectId switches
    await renderFor('proj-1', 'tests');
    assert.ok(container.textContent.includes('npm run test:one'));
    await renderFor('proj-2', 'tests');
    assert.ok(container.textContent.includes('npm run test:two'));

    // 5. ServerLogsTab resets, initializes project label, and re-fetches across projectId switches
    await renderFor('proj-1', 'logs');
    assert.ok(container.textContent.includes('one · relay.log'));
    assert.ok(container.textContent.includes('[info] proj-1 log'));
    await renderFor('proj-2', 'logs');
    assert.ok(container.textContent.includes('two · relay.log'));
    assert.ok(container.textContent.includes('[info] proj-2 log'));
    assert.ok(!container.textContent.includes('[info] proj-1 log'));
    assert.ok(fetchUrls.some((u) => u.includes('/api/logs?source=project&lines=250&projectId=proj-2')));
  });
});
