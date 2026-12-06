// Global Settings: General, Server, Logs, Health and the tab lists.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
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
      'host.app.get': () => ({ startAtLogin: true, notify: false }),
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

suite('Global Settings (Approach B): hairline rows, theme swatches, Server, Logs and Health', () => {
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

  const classes = (node: FakeNode) => (node.getAttribute('class') ?? '').split(' ');
  const withClass = (within: FakeNode, name: string) => within.findAll((node) => classes(node).includes(name));
  const disclosure = (within: FakeNode, label: string) => {
    const found = within.findAll((node) => node.tagName === 'BUTTON' && classes(node).includes('k-disc') && node.textContent === label)[0];
    assert.ok(found, `Expected the "${label}" disclosure`);
    return found;
  };
  const render = async (bridge: ReturnType<typeof createBridge>, tab: GlobalSettingsTab, health = sampleHealth) => {
    await act(async () => {
      root.render(
        <ClockProvider>
          <GlobalSettingsSection bridge={bridge} health={health} activeTab={tab} onCopyHealth={noop} onClearHealth={noop} />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
  };

  test('General: hairline field rows and four theme swatch cards that choose the theme through the theme handler', async () => {
    setElectronAdapter();
    const chosen: unknown[] = [];
    await render(
      createBridge({
        'host.theme.get': () => ({ theme: 'midnight' }),
        'host.theme.set': (params: unknown) => (chosen.push(params), {}),
        'host.app.get': () => ({ startAtLogin: true, notify: false }),
      }),
      'general',
    );
    const page = withClass(container, 'gs-page')[0];
    assert.ok(page && classes(page).includes('ps-page'), 'the section is a ps-page');
    assert.equal(withClass(container, 'k-settings').length, 0, 'no kit settings box on General');
    const rows = withClass(withClass(container, 'ps-fields')[0], 'ps-field');
    assert.deepEqual(
      rows.map((row) => withClass(row, 'fl')[0].findAll((node) => node.tagName === 'B')[0].textContent),
      ['Theme', 'Start Relay when you log in'],
    );
    const grid = withClass(container, 'gs-swgrid')[0];
    assert.equal(grid.getAttribute('role'), 'group');
    const cards = withClass(grid, 'gs-sw');
    assert.deepEqual(cards.map((card) => card.textContent), ['Original', 'Graphite', 'Midnight', 'Carbon']);
    assert.deepEqual(cards.map((card) => card.getAttribute('data-preview')), ['original', 'graphite', 'midnight', 'carbon']);
    assert.deepEqual(cards.map((card) => card.getAttribute('aria-pressed')), ['false', 'false', 'true', 'false']);

    await act(async () => {
      click(cards[3]);
      await flushMicrotasks();
    });
    assert.deepEqual(chosen, [{ theme: 'carbon' }]);
    assert.deepEqual(withClass(container, 'gs-sw').map((card) => card.getAttribute('aria-pressed')), ['false', 'false', 'false', 'true']);
  });

  test('Server: backups, AI tools and engines as hairline rows; earlier backups, engine detail and the Docker clean-up behind disclosures', async () => {
    setWebAdapter(true);
    const posts: { url: string; body?: string }[] = [];
    (globalThis as any).fetch = async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'POST') {
        posts.push({ url, body: init.body });
      }
      return {
        ok: true,
        status: 200,
        json: async () =>
          url.includes('/api/server/ops')
            ? {
                ok: true,
                engines: [{ id: 'p1', name: 'demo', up: true, pid: 4242, rssBytes: 2 * 1024 ** 2, working: 1, needs: null, problem: null, startingPhase: null }],
                coldBackups: [
                  { stamp: '2026-12-04 03:00', dir: '/b/1', files: 3, totalBytes: 3 * 1024 ** 2, at: NOW },
                  { stamp: '2026-12-03 03:00', dir: '/b/0', files: 3, totalBytes: 2 * 1024 ** 2, at: NOW - 86_400_000 },
                ],
                cliHealth: [{ id: 'claude', label: 'Claude Code', ok: false, detail: 'Signed out since 09:12' }],
              }
            : { ok: true, message: 'Restarted.' },
      };
    };
    await render(createBridge({ 'host.theme.get': () => ({ theme: 'original' }) }), 'server');
    const names = withClass(container, 'ps-field').map((row) => withClass(row, 'fl')[0].findAll((node) => node.tagName === 'B')[0].textContent);
    assert.deepEqual(names, ['Backups', 'AI tools', 'Project engines', 'More actions']);
    const text = () => container.textContent;
    assert.ok(text().includes('Latest 2026-12-04 03:00 · 3.0 MB · 2 kept'));
    assert.ok(text().includes('1 of 1 need a look'));
    assert.ok(text().includes('1 of 1 running'));
    assert.ok(!text().includes('2026-12-03 03:00'), 'earlier backups are folded away');
    assert.ok(!text().includes('PID 4242'), 'engine detail is folded away');
    assert.ok(!text().includes('Signed out since 09:12'), 'sign-in detail is folded away');
    assert.ok(!text().includes('Prune build cache'), 'the rare Docker clean-up is folded away');

    await act(async () => {
      click(disclosure(container, 'Earlier backups'));
      click(disclosure(container, 'Engine details'));
      click(disclosure(container, 'Details'));
      click(disclosure(container, 'Show'));
    });
    assert.ok(text().includes('2026-12-03 03:00 · 3 files · 2.0 MB'));
    assert.ok(text().includes('demo: Running · PID 4242 · 2.0 MB · 1 working'));
    assert.ok(text().includes('Claude Code: Signed out since 09:12'));
    const prune = container.findAll((node) => node.tagName === 'BUTTON' && node.textContent === 'Prune build cache')[0];
    assert.ok(prune);

    const restart = container.findAll((node) => node.tagName === 'BUTTON' && node.textContent === 'Restart')[0];
    await act(async () => {
      click(restart);
      await flushMicrotasks();
      await flushMicrotasks();
    });
    assert.deepEqual(posts, [{ url: '/api/projects/restart-engine', body: JSON.stringify({ projectId: 'p1' }) }]);
    assert.ok(text().includes('Restarted.'));
  });

  test('Logs: one wrapping bar, the log, and which log it is said under it', async () => {
    setWebAdapter(true);
    (globalThis as any).fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, lines: ['[info] up', '[error] engine failed'] }) });
    await render(createBridge({ 'host.theme.get': () => ({ theme: 'original' }) }), 'logs');
    const logs = withClass(container, 'gs-logs')[0];
    assert.ok(logs && withClass(container, 'gs-page').length === 1, 'the logs sit in the Approach B page');
    assert.ok(withClass(logs, 'rl-srv-logs')[0].textContent.includes('[error] engine failed'));
    assert.equal(withClass(logs, 'gs-logs-src')[0].textContent, 'relay-server · 2 lines');
    const warnings = logs.findAll((node) => node.tagName === 'BUTTON' && node.textContent === 'Warnings and errors')[0];
    await act(async () => {
      click(warnings);
    });
    assert.equal(withClass(logs, 'gs-logs-src')[0].textContent, 'relay-server · 1 line');
    assert.ok(!withClass(logs, 'rl-srv-logs')[0].textContent.includes('[info] up'));
  });

  test('Health: one hairline row a finding, where it was seen behind Details', async () => {
    setElectronAdapter();
    await render(createBridge({ 'host.theme.get': () => ({ theme: 'original' }) }), 'health', {
      ...sampleHealth,
      now: [...sampleHealth.now, { kind: 'stalled_build', severity: 'problem', what: 'A merge step failed and was tried again.', count: 1, ids: ['m5-01'], at: NOW }],
    });
    const rows = withClass(container, 'gs-finding');
    assert.equal(rows.length, 2);
    assert.ok(rows[0].textContent.includes('The Roadmap screen took 1.4 s to open.2 times · kept on this computer only'));
    assert.equal(withClass(rows[0], 'rl-dot-needs').length, 1);
    assert.equal(withClass(rows[1], 'rl-dot-bad').length, 1);
    assert.ok(!container.textContent.includes('roadmap-1'), 'where it was seen is folded away');
    await act(async () => {
      click(disclosure(rows[0], 'Details'));
    });
    assert.ok(rows[0].textContent.includes('roadmap-1'));
  });

  test('the stylesheet: swatches four-up on a desktop, two-up on a phone, 44px touch targets, tokens for corners and text', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const css = (require(path.join(path.resolve(__dirname, '..', '..', '..', '..', '..'), 'scripts', 'app-styles.cjs')) as { styleFiles(root: string): { screens: string[] } }).styleFiles(path.resolve(__dirname, '..', '..', '..', '..', '..')).screens.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    const start = css.indexOf('Global Settings (Approach B)');
    assert.ok(start > 0);
    const ours = css.slice(start, css.indexOf('Global Subscriptions (Approach B)', start));
    const block = (selector: string, from = 0) => {
      const at = ours.indexOf(`${selector} {`, from);
      assert.ok(at >= 0, `${selector} has a rule`);
      return ours.slice(at, ours.indexOf('}', at));
    };
    assert.match(block('.gs-swgrid'), /grid-template-columns: repeat\(4, minmax\(0, 1fr\)\);/);
    assert.match(block('.gs-sw'), /min-height: 44px;/);
    assert.match(block(".gs-sw[aria-pressed='true']"), /border-color: var\(--accent\);/);
    const phone = ours.indexOf('@media (max-width: 899px) {');
    assert.ok(phone > 0);
    assert.match(block('  .gs-swgrid', phone), /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
    assert.match(ours.slice(phone), /\.gs-page \.k-btn,[\s\S]*?\.gs-page \.k-seg > button,[\s\S]*?min-height: 44px;/);
    assert.match(block('.sf-mobile .gs-swgrid'), /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
    assert.match(ours, /\.sf-mobile \.gs-page \.k-btn,[\s\S]*?min-height: 44px;/);
    for (const [, value] of ours.matchAll(/(?:font-size|border-radius): ([^;]+);/g)) {
      assert.match(value, /^var\(--k-(t|r)-/, `a corner or text size from the kit's tokens, not ${value}`);
    }
  });
});
