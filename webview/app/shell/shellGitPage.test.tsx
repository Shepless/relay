import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, useLocation } from 'react-router';
import type { GitActivityView, GitCommit, GitCommitDetail } from '../../../src/shared/contracts/git';
import type { ProductService, RunRecipe } from '../../../src/shared/contracts/product';
import type { HostRequestName } from '../../../src/shared/contracts/webviewProtocol';
import type { Bridge } from '../bridge';
import { buildCapabilities, registerHostAdapter } from '../hostAdapter';
import { GitGraphView } from '../next/GitGraph';
import type { GitActions } from '../next/GitPanel';
import type { Running } from '../next/RunControl';
import { ClockProvider } from '../ui';
import { GitSection } from './Sections';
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
  const services: ProductService[] = [
    { name: 'web', state: 'running', port: 5173, exitCode: null, line: 'VITE ready in 412 ms' },
    { name: 'migrate', state: 'exited', port: null, exitCode: 0, line: null },
  ];

  test('Git shows wrapping branch pills, inline SVG lane graph, hairline commit rows, and hides commit SHAs on mobile (<900px)', () => {
    const commits: GitCommit[] = [
      { hash: 'a1b2c3d4e5', parents: ['f6a7b8c9d0'], at: NOW - 2 * MIN, subject: 'M7 05: Spatial focus preview', refs: ['slice/05-preview'] },
      { hash: 'f6a7b8c9d0', parents: ['1122334455', '9988776655'], at: NOW - 10 * MIN, subject: 'Milestone M7', refs: ['main'], head: true },
      { hash: '9988776655', parents: ['1122334455'], at: NOW - 20 * MIN, subject: 'M7 01: Shell layout', refs: ['milestone/M7'] },
      { hash: '1122334455', parents: [], at: NOW - 60 * MIN, subject: 'Initial commit', refs: [] },
    ];
    const desktopHtml = renderToStaticMarkup(<GitGraphView commits={commits} now={NOW} onPick={noop} compact={false} />);
    assert.match(desktopHtml, /aria-label="Branches".*slice\/05-preview.*main · your branch.*milestone\/M7/);
    assert.match(desktopHtml, /<svg class="gg-lines"/);
    assert.match(desktopHtml, /<code class="gg-hash">f6a7b8c<\/code>/);

    const mobileHtml = renderToStaticMarkup(<GitGraphView commits={commits} now={NOW} onPick={noop} compact={true} />);
    assert.match(mobileHtml, /aria-label="Branches"/);
    assert.match(mobileHtml, /M7 05: Spatial focus preview/);
    assert.doesNotMatch(mobileHtml, /gg-hash|gg-ref/);
  });

  test('GitSection opens commit detail SlideOver drawer on click and renders Worktrees tab cleanly without horizontal overflow', async () => {
    const dom = createTestDom(390, 844);
    const { createRoot } = await import('react-dom/client');
    const root: Root = createRoot(dom.container as unknown as Element);
    const commits: GitCommit[] = [
      { hash: 'abcdef123456', parents: ['1122334455'], at: NOW - 5 * MIN, subject: 'M7 05: Redesign Git and Knowledge', refs: ['main'], head: true },
      { hash: '1122334455', parents: [], at: NOW - 30 * MIN, subject: 'Base commit', refs: [] },
    ];
    const worktrees = [
      { id: 'wt-1', branch: 'relay/m7-05-preview-long-branch-name', path: '/home/relay/.relay/worktrees/slice-05-redesign-app-preview', state: 'ready', worktreeId: 'wt-1' },
    ];
    const detail: GitCommitDetail = {
      hash: 'abcdef123456',
      subject: 'M7 05: Redesign Git and Knowledge',
      body: 'Updated Preview, Knowledge, and Git screens.',
      at: NOW - 5 * MIN,
      merge: false,
      files: [{ path: 'webview/app/shell/Product.tsx', added: 42, removed: 8 }],
    };
    const gitView: GitActivityView = { repoRoot: '/w', branch: 'main', leftovers: [], actions: [] };
    const gitAct: GitActions = { compare: noop, drop: noop, removeCopy: noop, open: noop };
    const bridge = {
      host: async (name: HostRequestName) => {
        if (name === 'host.git.commit') {
          return { ok: true, value: detail };
        }
        return { ok: true, value: {} };
      },
      request: async () => ({ ok: true, value: {} }),
      peekView: (name: string) => (name === 'gitGraph' ? commits : name === 'worktrees' ? worktrees : undefined),
      watchView: (name: string, fn: (val: unknown) => void) => {
        if (name === 'gitGraph') {
          fn(commits);
        } else if (name === 'worktrees') {
          fn(worktrees);
        }
        return noop;
      },
      onChanges: () => noop,
      on: () => noop,
    } as unknown as Bridge;

    try {
      await act(async () => {
        root.render(
          <ClockProvider>
            <GitSection bridge={bridge} git={gitView} act={gitAct} now={NOW} />
          </ClockProvider>,
        );
        await flush();
      });

      // On 390px mobile, commit SHAs are hidden
      assert.equal(dom.container.findAll((n) => n.className.includes('gg-hash')).length, 0);

      // Click commit row -> opens SlideOver Commit drawer
      const row = dom.container.findAll((n) => n.classList.contains('gg-row') && n.textContent.includes('M7 05: Redesign Git and Knowledge'))[0];
      assert.ok(row, 'commit row exists');
      await act(async () => {
        clickNode(row);
        await flush();
      });
      const drawer = dom.container.findAll((n) => n.getAttribute('role') === 'dialog' && n.getAttribute('aria-label') === 'Commit')[0];
      assert.ok(drawer, 'SlideOver Commit drawer opened on click');
      assert.ok(drawer.textContent.includes('Updated Preview, Knowledge, and Git screens.'));
      assert.ok(drawer.textContent.includes('Product.tsx'));

      // Close drawer
      const closeBtn = drawer.querySelector('[aria-label="Close"]');
      assert.ok(closeBtn, 'drawer has Close button');
      await act(async () => {
        clickNode(closeBtn);
        await flush();
      });
      assert.equal(dom.container.findAll((n) => n.getAttribute('role') === 'dialog' && n.getAttribute('aria-label') === 'Commit').length, 0, 'drawer dismissed cleanly');

      // Switch to Worktrees tab
      const wtTab = dom.container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent.startsWith('Worktrees'))[0];
      assert.ok(wtTab, 'Worktrees tab exists');
      await act(async () => {
        clickNode(wtTab);
        await flush();
      });
      assert.ok(dom.container.textContent.includes('relay/m7-05-preview-long-branch-name'));
      assert.ok(dom.container.textContent.includes('In use'));
      assert.ok(dom.container.textContent.includes('How worktrees work'));
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });

  test('RelayRoot unifies Git commit SlideOver drawer with owner link (no rl-right-under duplicate) and routes preview/log into ProductPage Logs tab', async () => {
    const dom = createTestDom(1200, 844);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    dom.win.relayApp = { projects: { get: () => ({ shown: 'p1', project: 'p1', projects: [{ id: 'p1', name: 'relay', root: '/w', up: true, needs: 0, working: 0, problem: null }] }), on: () => noop, switchTo: noop, add: noop } };

    const commits: GitCommit[] = [
      { hash: 'abcdef123456', parents: ['1122334455', '2233445566'], at: NOW - 5 * MIN, subject: 'Merge 01 Core backend', refs: ['main'], head: true },
      { hash: '2233445566', parents: ['1122334455'], at: NOW - 10 * MIN, subject: 'Core backend work', refs: [] },
      { hash: '1122334455', parents: [], at: NOW - 30 * MIN, subject: 'Initial commit', refs: [] },
    ];
    const detail: GitCommitDetail = {
      hash: 'abcdef123456',
      subject: 'Merge 01 Core backend',
      body: 'Merged slice 01.',
      at: NOW - 5 * MIN,
      merge: true,
      files: [{ path: 'webview/app/shell/Product.tsx', added: 10, removed: 2 }],
    };
    const views: Record<string, unknown> = {
      plan: {
        title: 'Roadmap',
        hasRoadmap: true,
        hasProject: true,
        planning: null,
        parallel: false,
        limit: 1,
        check: 'npm test',
        problems: [],
        total: 1,
        done: 1,
        milestones: [
          {
            id: 'M1',
            title: 'Foundation',
            status: 'In progress',
            tone: 'working',
            hint: '',
            summary: [],
            roadmapPath: 'r.md',
            total: 1,
            done: 1,
            canPlan: false,
            ready: [],
            serial: false,
            next: null,
            planning: null,
            slices: [
              {
                specPath: '.relay/milestones/M1/01-core.md',
                specFile: '01-core.md',
                title: 'Core backend',
                hasSpec: true,
                step: 1,
                needs: [],
                unlocks: [],
                status: 'agreed',
                checked: true,
                blockedOn: [],
                acceptance: { total: 1 },
                report: null,
                noTests: false,
                runId: null,
                sessionId: null,
                line: 'Done',
                record: { id: 'r1', project: '/w', specPath: '.relay/milestones/M1/01-core.md', state: 'done', reason: null, runId: 'run1', mergeCommit: 'abcdef123456', mergedInto: 'main', mergedAt: NOW - 5 * MIN, createdAt: NOW - 30 * MIN, updatedAt: NOW - 5 * MIN, detail: '', tries: null, retry: null },
              },
            ],
            record: { branch: 'milestone/M1', baseBranch: 'main', state: 'open', reason: null, mergeCommit: null, mergedAt: null },
          },
        ],
      },
      dashboard: { needsYou: [], yourTurn: [], now: [], recent: [], usage: [] },
      proposals: [],
      sessions: [],
      projectChat: { sessionId: null, agent: 'Lead', problem: null },
      adding: null,
      productServices: services,
      product: runningView.view,
      git: { branch: 'main', repoRoot: '/w', leftovers: [], actions: [] },
      gitGraph: commits,
      worktrees: [],
      knowledge: { topics: [], checkedAt: NOW, checking: false, hasProject: true, runsOn: { quick: 'Fast', deep: 'Strong' } },
      team: { runners: [], topics: [], agents: [], catalog: {} },
      subs: [],
      health: { now: [], earlier: [], checkedAt: NOW, file: null },
    };

    const commitFetches: string[] = [];
    const bridge = {
      request: async () => ({ ok: true, value: [] }),
      host: async (name: HostRequestName, params?: { hash?: string }) => {
        if (name === 'host.git.commit') {
          commitFetches.push(params?.hash ?? '');
          return { ok: true, value: detail };
        }
        if (name === 'host.run.logText') {
          return { ok: true, value: { log: 'server listening on :5173' } };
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

    let locationNow = '';
    let navigateFn: ((to: string) => void) | null = null;
    function LocProbe() {
      const loc = useLocation();
      locationNow = `${loc.pathname}${loc.search}`;
      return null;
    }
    const { useNavigate } = await import('react-router');
    function NavProbe() {
      navigateFn = useNavigate();
      return null;
    }

    const { createRoot } = await import('react-dom/client');
    const root: Root = createRoot(dom.container as unknown as Element);
    try {
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={['/p/p1/git']}>
            <LocProbe />
            <NavProbe />
            <RelayRoot bridge={bridge} projectId="p1" />
          </MemoryRouter>,
        );
        await flush();
      });

      const commitRow = dom.container.findAll((n) => n.classList.contains('gg-row') && n.textContent.includes('Merge 01 Core backend'))[0];
      assert.ok(commitRow, 'commit row present in RelayRoot Git page');
      await act(async () => {
        clickNode(commitRow);
        await flush();
      });

      assert.equal(locationNow, '/p/p1/git?commit=abcdef123456');
      assert.equal(dom.container.findAll((n) => n.getAttribute('role') === 'dialog' && n.getAttribute('aria-label') === 'Commit').length, 1, 'opens single SlideOver Commit drawer');
      assert.equal(dom.container.findAll((n) => n.classList.contains('rl-right-under')).length, 0, 'no duplicate rl-right-under commit panel');
      assert.equal(commitFetches.length, 1, 'single host.git.commit fetch');
      assert.ok(dom.container.textContent.includes('Open its slice: 01 Core backend'), 'includes owner slice link');

      // Visit /p/p1/preview/log and verify ProductPage renders Logs tab inside 5-tab bar cleanly
      const previewBtn = dom.container.findAll((n) => n.classList.contains('rl-rb') && n.textContent.includes('App Preview'))[0];
      assert.ok(previewBtn, 'App Preview rail button present');
      await act(async () => {
        clickNode(previewBtn);
        await flush();
      });
      assert.equal(locationNow, '/p/p1/preview');
      const backupsTab = dom.container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent.startsWith('Backups'))[0];
      await act(async () => {
        clickNode(backupsTab);
        await flush();
      });
      assert.equal(locationNow, '/p/p1/preview/backups');
      assert.ok(!dom.container.querySelector('[aria-label="Back"]'), 'Backups tab does not trigger sub-page Back arrow');

      const logsTab = dom.container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent.startsWith('Logs'))[0];
      await act(async () => {
        clickNode(logsTab);
        await flush();
      });
      assert.equal(locationNow, '/p/p1/preview/log');
      assert.ok(!dom.container.querySelector('[aria-label="Back"]'), 'Logs tab does not trigger sub-page Back arrow');
      const pre = dom.container.findAll((n) => n.tagName === 'PRE' && n.getAttribute('aria-label') === 'Logs')[0];
      assert.ok(pre && pre.textContent.includes('server listening on :5173'), 'ProductPage Logs tab renders log text inside 5-tab bar');
      assert.equal(pre.style.fontFamily, 'var(--k-mono)');

      // Switch to Services tab, then navigate directly to /p/p1/preview/log: stale localTab must not override Logs
      const servicesTab = dom.container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent.startsWith('Services'))[0];
      await act(async () => {
        clickNode(servicesTab);
        await flush();
      });
      assert.equal(servicesTab.getAttribute('aria-selected'), 'true');

      await act(async () => {
        navigateFn!('/p/p1/preview/log');
        await flush();
      });
      assert.equal(locationNow, '/p/p1/preview/log');
      assert.ok(!dom.container.querySelector('[aria-label="Back"]'), 'Direct /preview/log route has no sub-page Back arrow');
      assert.ok(dom.container.findAll((n) => n.tagName === 'PRE' && n.getAttribute('aria-label') === 'Logs')[0], 'Direct /preview/log renders Logs even after Services tab was active');
    } finally {
      await act(async () => {
        root.unmount();
      });
      delete dom.win.relayApp;
      registerHostAdapter(null);
      dom.restore();
    }
  });
});
