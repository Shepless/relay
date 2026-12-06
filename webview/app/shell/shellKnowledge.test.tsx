import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, useLocation } from 'react-router';
import type { TopicEdit } from '../../../src/shared/contracts/knowledge';
import type { RunRecipe } from '../../../src/shared/contracts/product';
import type { HostRequestName } from '../../../src/shared/contracts/webviewProtocol';
import type { Bridge } from '../bridge';
import { TopicRead } from '../cockpit/TopicEditor';
import { buildCapabilities, registerHostAdapter } from '../hostAdapter';
import type { Running } from '../next/RunControl';
import { RelayRoot } from './Shell';
import { clickNode, createTestDom, flush, noop } from './screenTestDom';

const MIN = 60_000;
const NOW = new Date(2026, 10, 20, 18, 0).getTime();

suite('Approach B: App Preview, Knowledge, and Git pages', () => {
  const recipe: RunRecipe = { start: 'docker compose up -d', stop: 'docker compose down', url: 'http://127.0.0.1:5173', content: ['data/app.db'] };
  const runningView: Running = {
    view: {
      recipe,
      problem: null,
      targets: [],
      backups: [{ id: 'b1', at: NOW - 60 * MIN, why: 'Backed up before slice 05', bytes: 42_000_000 }],
      run: { target: 'main', state: 'running', url: recipe.url ?? null, reason: null, copied: false, startedAt: NOW - 30 * MIN },
    },
    now: { target: 'main', state: 'running' },
    start: noop,
    stop: noop,
    open: noop,
    log: noop,
    setup: noop,
  };

  test('Knowledge TopicRead shows wrapping file pills, word-breaking markdown container, and closed More details disclosure', () => {
    const topic: TopicEdit = {
      name: 'ui-kit',
      scope: 'project',
      settings: {
        title: 'UI kit and screens',
        description: 'Shared layout conventions.',
        covers: ['webview/app/**'],
        everyone: true,
        reviewEvery: '30d',
        minEffort: 'medium',
        reviewers: ['UIDesigner'],
      },
      files: [
        { rel: '01-overview.md', heading: 'Overview', label: 'Overview', tokens: 450, path: '/w/.relay/knowledge/ui-kit/01-overview.md' },
        { rel: '02-tokens.md', heading: 'Tokens', label: 'Design tokens', tokens: 1200, path: '/w/.relay/knowledge/ui-kit/02-tokens.md' },
      ],
      owners: ['Coder'],
      agents: ['Coder', 'UIDesigner'],
      upkeep: { state: 'none', kind: null, why: '', since: null, sessionId: null },
    };
    const html = renderToStaticMarkup(<TopicRead topic={topic} settings={topic.settings} used={4} onOpenFile={noop} />);
    assert.match(html, /aria-label="Its files".*class="k-fchip" aria-pressed="true"><span>Overview<\/span>.*class="k-fchip" aria-pressed="false"><span>Design tokens<\/span>/);
    assert.match(html, />Open in the viewer<\/button>/);
    assert.match(html, /aria-expanded="false">.*<span>More details<\/span><\/button>/);
  });

  test('Knowledge shows desktop 280px|1fr split and mobile (<900px) list to reader drill-down with Back navigation', async () => {
    const makeBridge = (): Bridge => {
      const views: Record<string, unknown> = {
        plan: { title: 'Roadmap', hasRoadmap: false, hasProject: true, planning: null, parallel: false, limit: 1, check: 'npm test', problems: [], total: 0, done: 0, milestones: [] },
        dashboard: { needsYou: [], yourTurn: [], now: [], recent: [], usage: [] },
        proposals: [],
        sessions: [],
        projectChat: { sessionId: null, agent: 'Lead', problem: null },
        adding: null,
        productServices: [],
        product: runningView.view,
        git: { branch: 'main', repoRoot: '/w', leftovers: [], actions: [] },
        knowledge: {
          topics: [
            { name: 'ui-kit', title: 'UI kit and screens', description: 'Layout conventions', scope: 'project', everyone: true, dir: '.relay/knowledge/ui-kit', files: 2, tokens: 900, covers: ['webview/app'], owners: ['Coder'], verified: '2026-11-18', toCheck: [], given: 3, saved: 1, tokensGiven: 900, lastGivenAt: NOW, upkeep: { state: 'none', kind: null, why: '', since: null, sessionId: null } },
          ],
          checkedAt: NOW,
          checking: false,
          hasProject: true,
          runsOn: { quick: 'Fast', deep: 'Strong' },
        },
        team: { runners: [], topics: [], agents: [], catalog: {} },
        subs: [],
        health: { now: [], earlier: [], checkedAt: NOW, file: null },
      };
      const topicDetail: TopicEdit = {
        name: 'ui-kit',
        scope: 'project',
        settings: { title: 'UI kit and screens', description: 'Layout conventions', covers: ['webview/app'], everyone: true, reviewEvery: '30d', minEffort: 'low', reviewers: [] },
        files: [
          { rel: '01-overview.md', heading: 'Overview', label: 'Overview', tokens: 450, path: '/w/.relay/knowledge/ui-kit/01-overview.md' },
          { rel: '02-tokens.md', heading: 'Tokens', label: 'Tokens', tokens: 450, path: '/w/.relay/knowledge/ui-kit/02-tokens.md' },
        ],
        owners: ['Coder'],
        agents: ['Coder'],
        upkeep: { state: 'none', kind: null, why: '', since: null, sessionId: null },
      };
      return {
        request: async () => ({ ok: true, value: [] }),
        host: async (name: HostRequestName) => {
          if (name === 'host.knowledge.read') {
            return { ok: true, value: { topic: topicDetail } };
          }
          if (name === 'host.viewer.read') {
            return { ok: true, value: { text: '# Overview\n\n| Col | Val |\n| --- | --- |\n| Spacing | 16px |\n' } };
          }
          if (name === 'host.knowledge.links') {
            return { ok: true, value: { links: [] } };
          }
          if (name === 'host.app.get') {
            return { ok: true, value: { startAtLogin: true, notify: true } };
          }
          if (name === 'host.theme.get') {
            return { ok: true, value: { theme: 'original' } };
          }
          if (name === 'host.setup.get') {
            return { ok: true, value: { root: '/w', open: false, openedAt: 0, hidden: false, items: [] } };
          }
          return { ok: true, value: {} };
        },
        peekView: (v: string) => views[v],
        watchView: (v: string, fn: (val: unknown) => void) => {
          if (v !== 'none' && v in views) {
            fn(views[v]);
          }
          return noop;
        },
        onChanges: () => noop,
        onStream: () => noop,
        on: () => noop,
        onRefresh: () => noop,
        onShow: () => noop,
        onShowFile: () => noop,
        onShowSection: () => noop,
        onShowSlice: () => noop,
        onSay: () => noop,
        onAsk: () => noop,
        onSettled: () => noop,
        wantModels: noop,
      } as unknown as Bridge;
    };

    // Desktop (>= 900px): split list + reader side by side
    const desktopDom = createTestDom(1400, 900);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    desktopDom.win.relayApp = { projects: { get: () => ({ shown: 'p1', project: 'p1', projects: [{ id: 'p1', name: 'relay', root: '/w', up: true, needs: 0, working: 0, problem: null }] }), on: () => noop, switchTo: noop, add: noop } };
    const { createRoot } = await import('react-dom/client');
    const desktopRoot: Root = createRoot(desktopDom.container as unknown as Element);
    try {
      await act(async () => {
        desktopRoot.render(
          <MemoryRouter initialEntries={['/p/p1/knowledge']}>
            <RelayRoot bridge={makeBridge()} projectId="p1" />
          </MemoryRouter>,
        );
        await flush();
      });
      assert.ok(desktopDom.container.querySelector('.sf-split'), 'desktop renders .sf-split');
      assert.ok(desktopDom.container.querySelector('.sf-split-list')?.textContent.includes('UI kit and screens'));
      assert.ok(desktopDom.container.querySelector('.sf-split-main')?.textContent.includes('Open in the viewer'));
    } finally {
      await act(async () => {
        desktopRoot.unmount();
      });
      delete desktopDom.win.relayApp;
      registerHostAdapter(null);
      desktopDom.restore();
    }

    // Mobile (< 900px): topic list first, drill-down to reader with Back navigation
    const mobileDom = createTestDom(390, 844);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    mobileDom.win.relayApp = { projects: { get: () => ({ shown: 'p1', project: 'p1', projects: [{ id: 'p1', name: 'relay', root: '/w', up: true, needs: 0, working: 0, problem: null }] }), on: () => noop, switchTo: noop, add: noop } };
    let pathNow = '';
    function Probe() {
      const loc = useLocation();
      pathNow = loc.pathname;
      return null;
    }
    const mobileRoot: Root = createRoot(mobileDom.container as unknown as Element);
    try {
      await act(async () => {
        mobileRoot.render(
          <MemoryRouter initialEntries={['/p/p1/knowledge']}>
            <Probe />
            <RelayRoot bridge={makeBridge()} projectId="p1" />
          </MemoryRouter>,
        );
        await flush();
      });
      assert.ok(mobileDom.container.querySelector('.sf-mobile-list'), 'mobile knowledge index shows topic list');
      assert.ok(!mobileDom.container.querySelector('.sf-split'), 'no split pane on mobile');

      const topicBtn = mobileDom.container.findAll((n) => n.className.includes('rl-item') && n.textContent.includes('UI kit and screens'))[0];
      assert.ok(topicBtn, 'topic row button exists');
      await act(async () => {
        clickNode(topicBtn);
        await flush();
      });
      assert.equal(pathNow, '/p/p1/knowledge/ui-kit');
      assert.ok(!mobileDom.container.querySelector('.sf-mobile-list'), 'drill-down replaces topic list');
      const backBtn = mobileDom.container.querySelector('[aria-label="Back to the list"]');
      assert.ok(backBtn, 'Back button shown in mobile reader header');
      // Mobile header compacts 'Edit this topic' -> 'Edit' and tucks 'Check it now' under More
      const barEdit = mobileDom.container.findAll((n) => n.classList.contains('k-pagebar-do'))[0];
      assert.ok(barEdit?.textContent.includes('Edit'), 'short Edit button in mobile bar');
      assert.ok(!barEdit?.textContent.includes('Edit this topic'), 'no long button label in 390px bar');
      assert.ok(mobileDom.container.textContent.includes('Open in the viewer'));
      // Mobile (<900px) moves compact standing chip from .k-pagebar into .k-about
      const readerBar = mobileDom.container.findAll((n) => n.classList.contains('k-pagebar'))[0];
      assert.ok(readerBar && !readerBar.textContent.includes('Up to date'), 'mobile reader pagebar omits status chip');
      const aboutChip = mobileDom.container.findAll((n) => n.classList.contains('k-about'))[0]?.findAll((n) => n.classList.contains('k-chip'))[0];
      assert.equal(aboutChip?.textContent, 'Up to date');
      assert.match(aboutChip?.getAttribute('title') ?? '', /^Up to date · /);

      await act(async () => {
        clickNode(backBtn!);
        await flush();
      });
      assert.equal(pathNow, '/p/p1/knowledge');
      assert.ok(mobileDom.container.querySelector('.sf-mobile-list'), 'Back returns to topic list');
    } finally {
      await act(async () => {
        mobileRoot.unmount();
      });
      delete mobileDom.win.relayApp;
      registerHostAdapter(null);
      mobileDom.restore();
    }
  });
});
