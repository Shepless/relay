// Global Settings: General, Server, Logs, Health and the tab lists.
import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { registerHostAdapter } from '../hostAdapter';
import { ClockProvider } from '../ui';
import {
  GLOBAL_SETTINGS_TABS,
  GlobalSettingsSection,
  PROJECT_SETTINGS_TABS,
  type GlobalSettingsTab,
} from './Sections';
import {
  noop,
  NOW,
  createBridge,
  flushMicrotasks,
  setWebAdapter,
  setElectronAdapter,
  type FakeNode,
  type FakeDom,
  mountFakeRoot,
  click,
  tabsIn,
  tabByLabel,
  sampleHealth,
} from './settingsTestKit';

suite('Split Settings: Project Settings vs Global Settings', () => {
  teardown(() => {
    registerHostAdapter(null);
  });

  test('exports Project Settings and Global Settings tab definitions matching router routes', () => {
    assert.deepEqual(PROJECT_SETTINGS_TABS, [
      ['general', 'General'],
      ['approvals', 'Approvals'],
      ['tests', 'Tests'],
      ['logs', 'Logs'],
    ]);
    assert.deepEqual(GLOBAL_SETTINGS_TABS, [
      ['general', 'General'],
      ['notifications', 'Notifications'],
      ['server', 'Server'],
      ['logs', 'Logs'],
      ['health', 'Health'],
    ]);
  });

  test('GlobalSettingsSection static markup shows only global tabs and health tab empty/populated states', () => {
    setElectronAdapter();
    const electronHtml = renderToStaticMarkup(
      <ClockProvider>
        <GlobalSettingsSection
          bridge={createBridge()}
          health={sampleHealth}
          onCopyHealth={noop}
          onClearHealth={noop}
        />
      </ClockProvider>,
    );
    assert.match(electronHtml, /<h1 class="k-page-title">Settings<\/h1>/);
    assert.deepEqual(
      [...electronHtml.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)<\/button>/g)].map((m) => `${m[2]}${m[1] === 'true' ? ' (open)' : ''}`),
      ['General (open)', 'Notifications', 'Health'],
    );
    assert.doesNotMatch(electronHtml, /Relay noticed about itself/, 'health findings are not shown as a top banner on General');
    assert.doesNotMatch(electronHtml, /Left to set up in this project|Relay’s new core|Remove this project from Relay/);

    const populatedHealthHtml = renderToStaticMarkup(
      <ClockProvider>
        <GlobalSettingsSection
          bridge={createBridge()}
          health={sampleHealth}
          activeTab="health"
          onCopyHealth={noop}
          onClearHealth={noop}
        />
      </ClockProvider>,
    );
    assert.match(populatedHealthHtml, /Relay noticed about itself/);
    assert.match(populatedHealthHtml, /The Roadmap screen took 1\.4 s to open\./);
    assert.match(populatedHealthHtml, />Copy report<\/button>/);
    assert.match(populatedHealthHtml, />Dismiss<\/button>/);

    const emptyHealthHtml = renderToStaticMarkup(
      <ClockProvider>
        <GlobalSettingsSection
          bridge={createBridge()}
          health={{ now: [], earlier: [], checkedAt: NOW, file: null }}
          activeTab="health"
          onCopyHealth={noop}
          onClearHealth={noop}
        />
      </ClockProvider>,
    );
    assert.match(emptyHealthHtml, /Nothing noticed — Relay looks healthy\./);

    setWebAdapter(true);
    const webHtml = renderToStaticMarkup(
      <ClockProvider>
        <GlobalSettingsSection
          bridge={createBridge()}
          health={sampleHealth}
          onCopyHealth={noop}
          onClearHealth={noop}
        />
      </ClockProvider>,
    );
    assert.deepEqual(
      [...webHtml.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)<\/button>/g)].map((m) => m[2]),
      ['General', 'Notifications', 'Server', 'Logs', 'Health'],
    );
    assert.match(webHtml, /<p class="k-empty">Reading…<\/p>/);
    assert.doesNotMatch(webHtml, /k-settings/);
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

  test('GlobalSettingsSection scopes global controls and supports controlled activeTab, tab alias, and uncontrolled mode', async () => {
    setElectronAdapter();
    const electronBridge = createBridge({
      'host.theme.get': () => ({ theme: 'midnight' }),
      'host.app.get': () => ({ startAtLogin: true, notify: false, newCore: true }),
    });

    const changes: GlobalSettingsTab[] = [];
    const copied: number[] = [];
    const cleared: number[] = [];

    const renderGlobal = async (activeTab?: GlobalSettingsTab) => {
      await act(async () => {
        root.render(
          <ClockProvider>
            <GlobalSettingsSection
              bridge={electronBridge}
              health={sampleHealth}
              activeTab={activeTab}
              onTabChange={(next) => changes.push(next)}
              onCopyHealth={() => copied.push(1)}
              onClearHealth={() => cleared.push(1)}
            />
          </ClockProvider>,
        );
        await flushMicrotasks();
      });
    };

    await renderGlobal('general');
    assert.ok(container.textContent.includes('Start Relay when you log in'));
    assert.ok(container.textContent.includes('Theme'));
    assert.equal(
      container.findAll((node) => node.getAttribute('role') === 'switch' && node.getAttribute('aria-label') === 'Notifications').length,
      0,
      'Notifications switch is moved out of Global Settings › General',
    );
    assert.ok(!container.textContent.includes('Only for what needs you'));
    assert.ok(!container.textContent.includes('Relay’s new core'));
    assert.ok(!container.textContent.includes('Remove this project from Relay'));

    // Controlled click fires onTabChange without switching until parent updates activeTab
    await act(async () => {
      click(tabByLabel(container, 'Health'));
    });
    assert.deepEqual(changes, ['health']);
    assert.equal(tabByLabel(container, 'General').getAttribute('aria-selected'), 'true');

    await renderGlobal('health');
    assert.equal(tabByLabel(container, 'Health').getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('Relay noticed about itself'));
    assert.ok(container.textContent.includes('The Roadmap screen took 1.4 s to open.'));

    const copyBtn = container.findAll((node) => node.tagName === 'BUTTON' && node.textContent === 'Copy report')[0];
    const dismissBtn = container.findAll((node) => node.tagName === 'BUTTON' && node.textContent === 'Dismiss')[0];
    assert.ok(copyBtn && dismissBtn);
    await act(async () => {
      click(copyBtn);
      click(dismissBtn);
    });
    assert.equal(copied.length, 1);
    assert.equal(cleared.length, 1);

    // Web mode: Server and Logs tabs work and Logs is locked to server logs only
    setWebAdapter(true);
    const webBridge = createBridge({
      'host.theme.get': () => ({ theme: 'original' }),
      'host.app.get': () => ({ startAtLogin: true, notify: true }),
    });
    const webChanges: GlobalSettingsTab[] = [];
    await act(async () => {
      root.render(
        <ClockProvider>
          <GlobalSettingsSection
            bridge={webBridge}
            health={sampleHealth}
            tab="server"
            onTabChange={(next) => webChanges.push(next)}
            onCopyHealth={noop}
            onClearHealth={noop}
          />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    assert.equal(tabByLabel(container, 'Server').getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('Server operations & CLI health'));

    await act(async () => {
      click(tabByLabel(container, 'Logs'));
    });
    assert.deepEqual(webChanges, ['logs']);

    // Uncontrolled web mode switches to Logs and hides the Server/Project toggle
    await act(async () => {
      root.render(
        <ClockProvider>
          <GlobalSettingsSection
            bridge={webBridge}
            health={sampleHealth}
            onCopyHealth={noop}
            onClearHealth={noop}
          />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      click(tabByLabel(container, 'Logs'));
      await flushMicrotasks();
    });
    assert.equal(tabByLabel(container, 'Logs').getAttribute('aria-selected'), 'true');
    assert.equal(container.findAll((node) => node.getAttribute('aria-label') === 'Log source').length, 0);
    assert.ok(container.textContent.includes('relay-server'));
  });

  test('GlobalSettingsSection handles VS Code theme=null gracefully in uncontrolled and controlled modes', async () => {
    setElectronAdapter();
    const vscodeBridge = createBridge({
      'host.theme.get': () => ({ theme: null }),
      'host.app.get': () => null,
    });

    await act(async () => {
      root.render(
        <ClockProvider>
          <GlobalSettingsSection
            bridge={vscodeBridge}
            health={{ now: [], earlier: [], checkedAt: NOW, file: null }}
            onCopyHealth={noop}
            onClearHealth={noop}
          />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    assert.deepEqual(
      tabsIn(container).map((node) => node.textContent),
      ['Health'],
    );
    assert.equal(tabByLabel(container, 'Health').getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('Nothing noticed — Relay looks healthy.'));

    // Explicit controlled activeTab="general" stays accessible with an informative message
    await act(async () => {
      root.render(
        <ClockProvider>
          <GlobalSettingsSection
            bridge={vscodeBridge}
            health={{ now: [], earlier: [], checkedAt: NOW, file: null }}
            activeTab="general"
            onCopyHealth={noop}
            onClearHealth={noop}
          />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    assert.equal(tabByLabel(container, 'General').getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('Theme and notifications follow your editor’s settings.'));
  });
});
