// Project Settings: General, Approvals, Tests and Logs.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Bridge } from '../bridge';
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
      'host.tests.get': () => ({ last: null, budgetMinutes: 3, command: 'npm test', over: false }),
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
      'host.tests.get': () => (gets++, { last: null, budgetMinutes: 3, command: 'npm test', over: false }),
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
      'host.tests.get': () => ({ last: null, budgetMinutes: 5, command: 'node --test', over: false }),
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
          ? { last: null, budgetMinutes: 3, command: 'npm run test:one', over: false }
          : { last: null, budgetMinutes: 5, command: 'npm run test:two', over: false },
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

suite('Project Settings (Approach B): hairline field rows, disclosures and a phone-sized tab bar', () => {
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

  const render = async (bridge: Bridge, activeTab: ProjectSettingsTab, onRemove: () => void = noop) => {
    await act(async () => {
      root.render(
        <ClockProvider>
          <ProjectSettingsSection bridge={bridge} setup={undefined} core={sampleCore} now={NOW} projectId="proj-1" activeTab={activeTab} onSetupFix={noop} onSetupHide={noop} onRemove={onRemove} />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
  };
  const fields = () => container.findAll((node) => /\bps-field\b/.test(node.getAttribute('class') ?? ''));
  const fieldNamed = (name: string) => fields().find((node) => node.findAll((b) => b.tagName?.toLowerCase() === 'b' && b.textContent === name).length > 0);
  const buttonIn = (node: FakeNode, label: string) => node.findAll((b) => b.tagName?.toLowerCase() === 'button' && b.textContent === label)[0];

  test('General: one hairline field row a setting; what the new core does and Remove wait behind disclosures, and Remove still removes', async () => {
    setElectronAdapter();
    let removed = 0;
    const sets: Record<string, unknown>[] = [];
    const bridge = createBridge({
      'host.app.get': () => ({ startAtLogin: true, notify: true, newCore: true }),
      'host.app.set': (change: Record<string, unknown>) => (sets.push(change), {}),
    });
    await render(bridge, 'general', () => {
      removed += 1;
    });
    assert.equal(container.findAll((node) => (node.getAttribute('class') ?? '').split(' ').includes('ps-fields')).length, 1);
    assert.equal(container.findAll((node) => (node.getAttribute('class') ?? '').includes('k-settings')).length, 0, 'no boxed kit settings group');
    const core = fieldNamed('Relay’s new core');
    assert.ok(core, 'the new core is a field row');
    assert.match(core.getAttribute('class') ?? '', /^field ps-field$/);
    const ready = fields().find((node) => node.textContent.includes('Ready to build'));
    assert.ok(ready, 'Ready to build is a field row');
    assert.ok(buttonIn(ready, 'Check again'), 'and holds its own Check again');

    // (the long help is folded away until asked for)
    assert.ok(!container.textContent.includes('only Relay’s merge writes to the project folder'));
    await act(async () => {
      click(buttonIn(core, 'What it does'));
    });
    assert.ok(container.textContent.includes('only Relay’s merge writes to the project folder'));

    // (the switch still saves only newCore)
    const coreSwitch = core.findAll((node) => node.getAttribute('role') === 'switch')[0];
    await act(async () => {
      click(coreSwitch);
      await flushMicrotasks();
    });
    assert.deepEqual(sets, [{ newCore: false }]);

    // (Remove is rare: hidden behind Show, then the same drawer opens)
    const remove = fieldNamed('Remove this project from Relay');
    assert.ok(remove);
    assert.equal(buttonIn(remove, 'Remove…'), undefined);
    await act(async () => {
      click(buttonIn(remove, 'Show'));
    });
    const removeButton = buttonIn(remove, 'Remove…');
    assert.ok(removeButton);
    assert.match(removeButton.getAttribute('class') ?? '', /k-btn-danger/);
    assert.ok(buttonIn(remove, 'Hide'));
    await act(async () => {
      click(removeButton);
      await flushMicrotasks();
    });
    assert.equal(removed, 1);
  });

  test('Approvals: field rows whose switches save as before, and what you have allowed folded behind Show', async () => {
    setElectronAdapter();
    const sets: Record<string, unknown>[] = [];
    const removed: unknown[] = [];
    const bridge = {
      ...createBridge({
        'host.release.settings': () => ({ byItself: false, pullRequests: false, recipe: 'Tag the version and push', proved: '', saved: { kind: 'tag' }, suggestion: null }),
        'host.release.set': (change: Record<string, unknown>) => (sets.push(change), {}),
      }),
      peekView: () => ({ answers: [{ key: 'gh', label: 'Run gh pr create', value: 'allow' }] }),
      request: async (name: string, params: unknown) => (removed.push([name, params]), { ok: true, value: {} }),
    } as unknown as Bridge;
    await render(bridge, 'approvals');
    for (const name of ['Release by itself', 'Open pull requests instead of merging', 'How this project is released', 'Things you have allowed']) {
      assert.ok(fieldNamed(name), `${name} is a field row`);
    }
    const release = fieldNamed('Release by itself')!;
    await act(async () => {
      click(release.findAll((node) => node.getAttribute('role') === 'switch')[0]);
      await flushMicrotasks();
    });
    assert.deepEqual(sets, [{ byItself: true }]);

    const allowed = fieldNamed('Things you have allowed')!;
    assert.ok(!allowed.textContent.includes('Run gh pr create'));
    await act(async () => {
      click(buttonIn(allowed, 'Show 1'));
    });
    assert.ok(allowed.textContent.includes('Run gh pr create'));
    await act(async () => {
      click(buttonIn(allowed, 'Remove'));
      await flushMicrotasks();
    });
    assert.deepEqual(removed, [['answers.remove', { key: 'gh' }]]);
  });

  test('Tests: field rows, the bar across its column, and what happens over the budget behind a disclosure', async () => {
    setElectronAdapter();
    const bridge = createBridge({ 'host.tests.get': () => ({ last: null, budgetMinutes: 3, command: 'npm test', over: false }) });
    await render(bridge, 'tests');
    for (const name of ['Test command', 'Full test run: not timed yet, of 3 min', 'Time budget for the full run']) {
      assert.ok(fieldNamed(name), `${name} is a field row`);
    }
    const budget = fieldNamed('Time budget for the full run')!;
    assert.ok(!budget.textContent.includes('files a Side Request'));
    await act(async () => {
      click(buttonIn(budget, 'What happens over it'));
    });
    assert.ok(budget.textContent.includes('files a Side Request'));
  });

  test('Logs: the project log viewer stays as it is, inside the page whose tab bar wraps', async () => {
    setWebAdapter(true);
    (globalThis as any).fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, lines: ['[info] a log line'], projectName: 'demo' }) });
    await render(createBridge(), 'logs');
    const page = container.findAll((node) => (node.getAttribute('class') ?? '').split(' ').includes('ps-page'))[0];
    assert.ok(page, 'the logs tab renders inside ps-page');
    assert.ok(page.findAll((node) => node.getAttribute('class') === 'k-tabs').length > 0, 'with its tab bar');
    assert.ok(page.textContent.includes('[info] a log line'));
  });

  test('the stylesheet: a 220px name column on a desktop, one column and 44px touch targets on a phone, a tab bar that does not wrap', () => {
    const css = fs.readFileSync(path.join(path.resolve(__dirname, '..', '..', '..', '..', '..'), 'webview', 'app', 'app.css'), 'utf8');
    const block = (selector: string, from = 0) => {
      const at = css.indexOf(`${selector} {`, from);
      assert.ok(at >= 0, `${selector} has a rule`);
      return css.slice(at, css.indexOf('}', at));
    };
    assert.match(block('.field.ps-field'), /grid-template-columns: 220px minmax\(0, 1fr\);[\s\S]*border-bottom: 1px solid var\(--k-line\)/);
    assert.match(block('.ps-page .k-tabs'), /min-width: 0;/);
    assert.doesNotMatch(block('.ps-page .k-tabs'), /flex-wrap: wrap/);
    const phone = css.indexOf('@media (max-width: 899px) {', css.indexOf('Project Settings (Approach B)'));
    assert.ok(phone > 0);
    assert.match(block('  .field.ps-field', phone), /grid-template-columns: minmax\(0, 1fr\);/);
    assert.match(css.slice(phone), /\.ps-page \.k-tab,[\s\S]*?min-height: 44px;/);
    assert.match(block('.sf-mobile .field.ps-field'), /grid-template-columns: minmax\(0, 1fr\);/);
    assert.match(css, /\.sf-mobile \.ps-page \.k-tab,[\s\S]*?min-height: 44px;/);
    // (only tokens: no corner or text size written by hand in the new block)
    const ours = css.slice(css.indexOf('Project Settings (Approach B)'));
    assert.doesNotMatch(ours, /font-size: (?!var\(--k-)/);
    assert.doesNotMatch(ours, /border-radius:/);
  });
});
