import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import {
  GLOBAL_SETTINGS_TABS,
  PROJECT_SETTINGS_TABS,
  SLICE_DRAWER_TABS,
  baseUrlForRoute,
  drawerFromSearch,
  historyModeFor,
  navigateOptionsFor,
  routeFromLocation,
  searchParamsForDrawer,
  titleForRoute,
  urlForRoute,
  withDrawer,
  withDrawerSearch,
  withoutDrawer,
  withoutDrawerSearch,
  type DrawerRoute,
  type RelayRoute,
} from './routes';

suite('Shell URL codec (routes.ts)', () => {
  const expectRoundTrip = (route: RelayRoute, expectedUrl: string) => {
    const encoded = urlForRoute(route);
    assert.equal(encoded, expectedUrl);
    assert.deepEqual(routeFromLocation(encoded), route);
  };

  test('round-trips every project route', () => {
    expectRoundTrip({ kind: 'project', projectId: 'proj-1', section: 'lead' }, '/p/proj-1');
    expectRoundTrip({ kind: 'project', projectId: 'proj-1', section: 'needs' }, '/p/proj-1/needs');
    expectRoundTrip({ kind: 'project', projectId: 'proj-1', section: 'preview', preview: { page: 'overview' } }, '/p/proj-1/preview');
    expectRoundTrip({ kind: 'project', projectId: 'proj-1', section: 'preview', preview: { page: 'how' } }, '/p/proj-1/preview/how');
    expectRoundTrip({ kind: 'project', projectId: 'proj-1', section: 'preview', preview: { page: 'backups' } }, '/p/proj-1/preview/backups');
    expectRoundTrip({ kind: 'project', projectId: 'proj-1', section: 'preview', preview: { page: 'log' } }, '/p/proj-1/preview/log');
    expectRoundTrip(
      { kind: 'project', projectId: 'proj-1', section: 'preview', preview: { page: 'service', name: 'api worker' } },
      '/p/proj-1/preview/services/api%20worker',
    );
    expectRoundTrip({ kind: 'project', projectId: 'proj-1', section: 'roadmap' }, '/p/proj-1/roadmap');
    expectRoundTrip({ kind: 'project', projectId: 'proj-1', section: 'board' }, '/p/proj-1/board');
    expectRoundTrip({ kind: 'project', projectId: 'proj-1', section: 'knowledge', knowledge: { view: 'index' } }, '/p/proj-1/knowledge');
    expectRoundTrip(
      { kind: 'project', projectId: 'proj-1', section: 'knowledge', knowledge: { view: 'suggestions' } },
      '/p/proj-1/knowledge/suggestions',
    );
    expectRoundTrip(
      { kind: 'project', projectId: 'proj-1', section: 'knowledge', knowledge: { view: 'topic', name: 'layer-boundaries' } },
      '/p/proj-1/knowledge/layer-boundaries',
    );
    expectRoundTrip(
      { kind: 'project', projectId: 'proj-1', section: 'knowledge', knowledge: { view: 'topicEdit', name: 'layer-boundaries' } },
      '/p/proj-1/knowledge/layer-boundaries/edit',
    );
    expectRoundTrip({ kind: 'project', projectId: 'proj-1', section: 'git' }, '/p/proj-1/git');
    expectRoundTrip({ kind: 'project', projectId: 'proj-1', section: 'git', sha: 'deadbeef1234' }, '/p/proj-1/git/deadbeef1234');
    expectRoundTrip({ kind: 'project', projectId: 'proj-1', section: 'chat', sessionId: 'sess-42' }, '/p/proj-1/chats/sess-42');
    expectRoundTrip({ kind: 'project', projectId: 'proj-1', section: 'job', runId: 'run-99' }, '/p/proj-1/jobs/run-99');
    expectRoundTrip({ kind: 'project', projectId: 'proj-1', section: 'terminal' }, '/p/proj-1/terminal');

    for (const tab of PROJECT_SETTINGS_TABS) {
      expectRoundTrip({ kind: 'project', projectId: 'proj-1', section: 'settings', tab }, `/p/proj-1/settings/${tab}`);
    }
  });

  test('round-trips every global route and special characters', () => {
    expectRoundTrip({ kind: 'root' }, '/');
    expectRoundTrip({ kind: 'all' }, '/all');
    expectRoundTrip({ kind: 'agents', agents: { view: 'index' } }, '/agents');
    expectRoundTrip({ kind: 'agents', agents: { view: 'new' } }, '/agents/new');
    expectRoundTrip({ kind: 'agents', agents: { view: 'map' } }, '/agents/map');
    expectRoundTrip({ kind: 'agents', agents: { view: 'agent', name: 'Code Reviewer' } }, '/agents/Code%20Reviewer');
    expectRoundTrip({ kind: 'agents', agents: { view: 'edit', name: 'Code Reviewer' } }, '/agents/Code%20Reviewer/edit');
    expectRoundTrip({ kind: 'agents', agents: { view: 'map', name: 'Lead' } }, '/agents/Lead/map');
    expectRoundTrip({ kind: 'subscriptions', subscriptions: { view: 'index' } }, '/subscriptions');
    expectRoundTrip({ kind: 'subscriptions', subscriptions: { view: 'sub', name: 'Claude Code' } }, '/subscriptions/Claude%20Code');

    for (const tab of GLOBAL_SETTINGS_TABS) {
      expectRoundTrip({ kind: 'globalSettings', tab }, `/settings/${tab}`);
    }
  });

  test('round-trips query-param drawers across routes and tabs', () => {
    const slicePath = '.relay/milestones/M5/02-routes.md';
    for (const tab of SLICE_DRAWER_TABS) {
      const route: RelayRoute = {
        kind: 'project',
        projectId: 'p1',
        section: 'board',
        drawer: { kind: 'slice', specPath: slicePath, tab },
      };
      const expected = tab === 'overview'
        ? `/p/p1/board?slice=${encodeURIComponent(slicePath)}`
        : `/p/p1/board?slice=${encodeURIComponent(slicePath)}&tab=${tab}`;
      expectRoundTrip(route, expected);
    }

    // (an old `?milestone=` link, on any project page, reads as the Roadmap at that milestone)
    assert.deepEqual(routeFromLocation('/p/p1/roadmap?milestone=M5'), { kind: 'project', projectId: 'p1', section: 'roadmap', milestone: 'M5' });
    assert.deepEqual(routeFromLocation('/p/p1/git?milestone=M5&slice=a.md'), {
      kind: 'project', projectId: 'p1', section: 'roadmap', milestone: 'M5', drawer: { kind: 'slice', specPath: 'a.md', tab: 'overview' },
    });
    assert.equal(urlForRoute(routeFromLocation('/p/p1?milestone=M5')), '/p/p1/roadmap/M5');
    expectRoundTrip(
      { kind: 'project', projectId: 'p1', section: 'lead', drawer: { kind: 'need', key: 'ask:123' } },
      '/p/p1?need=ask%3A123',
    );
    expectRoundTrip(
      { kind: 'project', projectId: 'p1', section: 'chat', sessionId: 's1', drawer: { kind: 'file', path: 'src/server/httpAssets.ts', line: 42, tab: 'file' } },
      '/p/p1/chats/s1?file=src%2Fserver%2FhttpAssets.ts&line=42',
    );
    expectRoundTrip(
      { kind: 'project', projectId: 'p1', section: 'lead', drawer: { kind: 'file', path: 'README.md', tab: 'file' } },
      '/p/p1?file=README.md',
    );
    expectRoundTrip(
      { kind: 'project', projectId: 'p1', section: 'lead', drawer: { kind: 'file', path: 'README.md', tab: 'history' } },
      '/p/p1?file=README.md&tab=history',
    );
    expectRoundTrip(
      { kind: 'project', projectId: 'p1', section: 'git', drawer: { kind: 'commit', hash: '9f2c1ab' } },
      '/p/p1/git?commit=9f2c1ab',
    );
    expectRoundTrip(
      { kind: 'project', projectId: 'p1', section: 'lead', drawer: { kind: 'earlier' } },
      '/p/p1?earlier=1',
    );
    expectRoundTrip(
      { kind: 'project', projectId: 'p1', section: 'settings', tab: 'general', drawer: { kind: 'remove' } },
      '/p/p1/settings/general?remove=1',
    );
    expectRoundTrip(
      { kind: 'project', projectId: 'p1', section: 'lead', drawer: { kind: 'remove', projectId: 'proj-2' } },
      '/p/p1?remove=proj-2',
    );
    expectRoundTrip(
      { kind: 'all', drawer: { kind: 'add' } },
      '/all?add=1',
    );
    // `?q=` decodes as `need` overlay alias
    assert.deepEqual(
      routeFromLocation('/p/p1/needs?q=coder'),
      { kind: 'project', projectId: 'p1', section: 'needs', drawer: { kind: 'need', key: 'coder' } },
    );
  });

  test('accepts React Router location objects and full URLs', () => {
    assert.deepEqual(
      routeFromLocation({ pathname: '/p/proj-1/roadmap', search: '?slice=.relay/M1/01.md&tab=changes' }),
      {
        kind: 'project',
        projectId: 'proj-1',
        section: 'roadmap',
        drawer: { kind: 'slice', specPath: '.relay/M1/01.md', tab: 'changes' },
      },
    );
    assert.deepEqual(
      routeFromLocation('https://relay.example.com/p/proj-1/git/abc123?file=a.ts&line=7'),
      {
        kind: 'project',
        projectId: 'proj-1',
        section: 'git',
        sha: 'abc123',
        drawer: { kind: 'file', path: 'a.ts', line: 7, tab: 'file' },
      },
    );
  });

  test('drawer query helpers set, switch, and clear drawer params while preserving unrelated params', () => {
    const sliceDrawer: DrawerRoute = { kind: 'slice', specPath: 'M5/02.md', tab: 'steps' };
    const needDrawer: DrawerRoute = { kind: 'need', key: 'ask:1' };

    const s1 = withDrawerSearch('?foo=bar', sliceDrawer);
    assert.deepEqual(drawerFromSearch(s1), sliceDrawer);
    assert.equal(new URLSearchParams(s1).get('foo'), 'bar');

    const s2 = withDrawerSearch(s1, needDrawer);
    assert.deepEqual(drawerFromSearch(s2), needDrawer);
    assert.equal(new URLSearchParams(s2).get('slice'), null);
    assert.equal(new URLSearchParams(s2).get('tab'), null);
    assert.equal(new URLSearchParams(s2).get('foo'), 'bar');

    const s3 = withoutDrawerSearch(s2);
    assert.equal(s3, '?foo=bar');
    assert.equal(drawerFromSearch(s3), undefined);

    const params = searchParamsForDrawer({ kind: 'file', path: 'a.ts', line: 12, tab: 'history' });
    assert.equal(params.get('file'), 'a.ts');
    assert.equal(params.get('line'), '12');
    assert.equal(params.get('tab'), 'history');

    const base: RelayRoute = { kind: 'project', projectId: 'p1', section: 'lead' };
    const opened = withDrawer(base, needDrawer);
    assert.deepEqual(opened.drawer, needDrawer);
    // (`milestone` is no drawer any more, but the old key is still cleared)
    assert.equal(withoutDrawerSearch('?milestone=M5&foo=bar'), '?foo=bar');
    assert.deepEqual(withoutDrawer(opened), base);
  });

  test('falls back cleanly on invalid URLs, unknown sub-routes, and malformed encodings', () => {
    assert.deepEqual(routeFromLocation(''), { kind: 'root' });
    assert.deepEqual(routeFromLocation('/unknown/path?slice=a.md'), { kind: 'root' });
    assert.deepEqual(routeFromLocation('//evil.example.com/p/p1'), { kind: 'root' });
    assert.deepEqual(routeFromLocation('//p/proj-1'), { kind: 'root' });
    assert.deepEqual(routeFromLocation('//settings/server'), { kind: 'root' });
    assert.deepEqual(routeFromLocation('data:p/proj-1'), { kind: 'root' });
    assert.deepEqual(routeFromLocation('javascript:alert(1)'), { kind: 'root' });
    assert.deepEqual(routeFromLocation({ pathname: '//p/proj-1', search: '?slice=a.md' }), { kind: 'root' });
    assert.deepEqual(routeFromLocation('/p'), { kind: 'root' });
    assert.deepEqual(routeFromLocation('/p/'), { kind: 'root' });
    assert.deepEqual(routeFromLocation('/p/..'), { kind: 'root' });
    assert.deepEqual(routeFromLocation('/p/%E0%A4%A'), { kind: 'root' });

    assert.deepEqual(routeFromLocation('/all/sub/path'), { kind: 'all' });
    assert.deepEqual(routeFromLocation('/p/p1/nonexistent'), { kind: 'project', projectId: 'p1', section: 'lead' });
    assert.deepEqual(routeFromLocation('/p/p1/preview/bogus'), {
      kind: 'project',
      projectId: 'p1',
      section: 'preview',
      preview: { page: 'overview' },
    });
    assert.deepEqual(routeFromLocation('/p/p1/preview/services'), {
      kind: 'project',
      projectId: 'p1',
      section: 'preview',
      preview: { page: 'overview' },
    });
    assert.deepEqual(routeFromLocation('/p/p1/chats'), { kind: 'project', projectId: 'p1', section: 'lead' });
    assert.deepEqual(routeFromLocation('/p/p1/jobs'), { kind: 'project', projectId: 'p1', section: 'lead' });
    assert.deepEqual(routeFromLocation('/p/p1/settings'), { kind: 'project', projectId: 'p1', section: 'settings', tab: 'general' });
    assert.deepEqual(routeFromLocation('/p/p1/settings/bogus'), { kind: 'project', projectId: 'p1', section: 'settings', tab: 'general' });
    assert.deepEqual(routeFromLocation('/settings'), { kind: 'globalSettings', tab: 'general' });
    assert.deepEqual(routeFromLocation('/settings/approvals'), { kind: 'globalSettings', tab: 'general' });

    // Invalid drawer tab / line fall back cleanly
    assert.deepEqual(drawerFromSearch('?slice=a.md&tab=nope'), { kind: 'slice', specPath: 'a.md', tab: 'overview' });
    assert.deepEqual(drawerFromSearch('?file=a.ts&tab=file'), { kind: 'file', path: 'a.ts', tab: 'file' });
    assert.deepEqual(drawerFromSearch('?file=a.ts&line=-5'), { kind: 'file', path: 'a.ts', tab: 'file' });
    assert.deepEqual(drawerFromSearch('?file=a.ts&line=abc'), { kind: 'file', path: 'a.ts', tab: 'file' });
    assert.equal(drawerFromSearch('?slice='), undefined);
  });

  test('enforces push vs replace history rules', () => {
    const lead: RelayRoute = { kind: 'project', projectId: 'p1', section: 'lead' };
    const board: RelayRoute = { kind: 'project', projectId: 'p1', section: 'board' };
    const pSettingsGeneral: RelayRoute = { kind: 'project', projectId: 'p1', section: 'settings', tab: 'general' };
    const pSettingsApprovals: RelayRoute = { kind: 'project', projectId: 'p1', section: 'settings', tab: 'approvals' };
    const gSettingsGeneral: RelayRoute = { kind: 'globalSettings', tab: 'general' };
    const gSettingsNotifications: RelayRoute = { kind: 'globalSettings', tab: 'notifications' };
    const gSettingsServer: RelayRoute = { kind: 'globalSettings', tab: 'server' };

    const sliceOverview = withDrawer(board, { kind: 'slice', specPath: 'M5/02.md', tab: 'overview' });
    const sliceSteps = withDrawer(board, { kind: 'slice', specPath: 'M5/02.md', tab: 'steps' });
    const otherSlice = withDrawer(board, { kind: 'slice', specPath: 'M5/03.md', tab: 'overview' });
    const fileCode = withDrawer(lead, { kind: 'file', path: 'a.ts', line: 10, tab: 'file' });
    const fileHistory = withDrawer(lead, { kind: 'file', path: 'a.ts', line: 10, tab: 'history' });

    // Navigation, drawers, and Settings tabs push
    assert.equal(historyModeFor(lead, board), 'push');
    assert.equal(historyModeFor(board, sliceOverview), 'push');
    assert.equal(historyModeFor(sliceOverview, otherSlice), 'push');
    assert.equal(historyModeFor(pSettingsGeneral, pSettingsApprovals), 'push');
    assert.equal(historyModeFor(gSettingsGeneral, gSettingsNotifications), 'push');
    assert.equal(historyModeFor(gSettingsGeneral, gSettingsServer), 'push');
    assert.deepEqual(navigateOptionsFor(lead, board), { replace: false });

    // In-drawer sub-tabs replace
    assert.equal(historyModeFor(sliceOverview, sliceSteps), 'replace');
    assert.equal(historyModeFor(fileCode, fileHistory), 'replace');
    assert.deepEqual(navigateOptionsFor(sliceOverview, sliceSteps), { replace: true });

    // Identical URL and explicit fallback replace
    assert.equal(historyModeFor(board, board), 'replace');
    assert.equal(historyModeFor(lead, board, { fallback: true }), 'replace');

    // baseUrlForRoute omits drawer search
    assert.equal(baseUrlForRoute(sliceSteps), '/p/p1/board');
  });

  test('computes readable document titles for every route and drawer', () => {
    assert.equal(titleForRoute({ kind: 'root' }), 'Relay');
    assert.equal(titleForRoute({ kind: 'all' }), 'All Projects · Relay');
    assert.equal(titleForRoute({ kind: 'project', projectId: 'p1', section: 'lead' }, { projectName: 'Relay' }), 'Lead · Relay · Relay');
    assert.equal(titleForRoute({ kind: 'project', projectId: 'p1', section: 'needs' }, { projectName: 'Relay' }), 'Needs You · Relay · Relay');
    assert.equal(
      titleForRoute({ kind: 'project', projectId: 'p1', section: 'lead', drawer: { kind: 'earlier' } }, { projectName: 'Relay' }),
      'Earlier Chats · Lead · Relay · Relay',
    );
    assert.equal(
      titleForRoute({ kind: 'project', projectId: 'p1', section: 'preview', preview: { page: 'overview' } }, { projectName: 'App' }),
      'App Preview · App · Relay',
    );
    assert.equal(
      titleForRoute({ kind: 'project', projectId: 'p1', section: 'settings', tab: 'approvals' }, { projectName: 'App' }),
      'Approvals · Project Settings · App · Relay',
    );
    assert.equal(titleForRoute({ kind: 'globalSettings', tab: 'notifications' }), 'Notifications · Settings · Relay');
    assert.equal(titleForRoute({ kind: 'globalSettings', tab: 'health' }), 'Health · Settings · Relay');
    assert.equal(titleForRoute({ kind: 'agents', agents: { view: 'agent', name: 'Coder' } }), 'Coder · Agents · Relay');
    assert.equal(titleForRoute({ kind: 'subscriptions', subscriptions: { view: 'sub', name: 'Claude Code' } }), 'Claude Code · Subscriptions · Relay');
    assert.equal(
      titleForRoute(
        {
          kind: 'project',
          projectId: 'p1',
          section: 'roadmap',
          milestone: 'M5',
        },
        { projectName: 'App' },
      ),
      'M5 · Roadmap · App · Relay',
    );
  });

  test('react-router v7 is declared in package.json/package-lock.json and renders with React 19', () => {
    let dir = __dirname;
    while (!fs.existsSync(path.join(dir, 'package.json'))) {
      const parent = path.dirname(dir);
      assert.notEqual(parent, dir, 'expected package.json in ancestor directory');
      dir = parent;
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8')) as {
      packages?: Record<string, { version?: string }>;
    };

    const spec = pkg.dependencies?.['react-router'] ?? pkg.devDependencies?.['react-router'];
    assert.ok(spec, 'react-router should be declared in package.json');
    assert.match(spec, /^\^?7\./, `expected react-router v7 range, got ${spec}`);
    const lockedVersion = lock.packages?.['node_modules/react-router']?.version ?? '';
    assert.match(lockedVersion, /^7\./, `expected locked react-router v7 version, got ${lockedVersion}`);

    function Probe() {
      const loc = useLocation();
      const decoded = routeFromLocation(loc);
      return createElement('div', { 'data-route': urlForRoute(decoded) }, titleForRoute(decoded, { projectName: 'Relay' }));
    }

    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ['/p/proj-1/board?slice=.relay%2FM5%2F02.md&tab=steps'] },
        createElement(
          Routes,
          null,
          createElement(Route, { path: '/p/:projectId/board', element: createElement(Probe) }),
        ),
      ),
    );
    assert.match(html, /data-route="\/p\/proj-1\/board\?slice=\.relay%2FM5%2F02\.md&amp;tab=steps"/);
    assert.match(html, /02\.md · Board · Relay · Relay/);
  });
});

suite('Efficiency route', () => {
  const addresses = [
    '/efficiency',
    '/efficiency/trends/p1',
    '/efficiency/reports/all',
    '/efficiency/reports/p1/p1/M12',
    '/efficiency/reports/all/p1/M12/12-efficiency.md',
  ];

  test('each address decodes and encodes back to itself', () => {
    for (const a of addresses) {
      const r = routeFromLocation(a);
      assert.equal(r.kind, 'efficiency', a);
      assert.equal(urlForRoute(r), a);
    }
    assert.deepEqual(routeFromLocation('/efficiency/reports/all/p1/M12/f.md'), {
      kind: 'efficiency', tab: 'reports', scope: 'all', report: { projectId: 'p1', milestoneId: 'M12', slice: 'f.md' },
    });
  });

  test('unknown tab falls back to trends; a drawer query rides along', () => {
    assert.deepEqual(routeFromLocation('/efficiency/bogus/p1'), { kind: 'efficiency', tab: 'trends', scope: 'p1' });
    const r = routeFromLocation('/efficiency/reports/all?slice=.relay%2FM1%2F01.md&tab=steps');
    assert.equal(r.kind, 'efficiency');
    assert.ok(r.drawer);
    assert.match(urlForRoute(r), /^\/efficiency\/reports\/all\?slice=/);
  });

  test('history: changes push, the same address replaces', () => {
    const from = routeFromLocation('/efficiency/reports/all/p1/M12');
    for (const to of ['/efficiency/trends/all', '/efficiency/reports/p1/p1/M12', '/efficiency/reports/all/p1/M13', '/efficiency/reports/all/p1/M12/a.md']) {
      assert.equal(historyModeFor(from, routeFromLocation(to)), 'push', to);
    }
    assert.equal(historyModeFor(from, routeFromLocation('/efficiency/reports/all/p1/M12')), 'replace');
  });

  test('titles name the page and its Reports tab', () => {
    assert.equal(titleForRoute(routeFromLocation('/efficiency')), 'Efficiency · Relay');
    assert.equal(titleForRoute(routeFromLocation('/efficiency/reports/all')), 'Reports · Efficiency · Relay');
  });
});

suite('roadmap addresses', () => {
  test('milestone, investigation and decision round trip; plain roadmap and board unchanged', () => {
    for (const a of ['/p/p1/roadmap', '/p/p1/board', '/p/p1/roadmap/M11', '/p/p1/roadmap/M11/i3', '/p/p1/roadmap/M11/d12']) {
      assert.equal(urlForRoute(routeFromLocation(a)), a);
    }
    assert.deepEqual(routeFromLocation('/p/p1/roadmap/M11/d2'), {
      kind: 'project', projectId: 'p1', section: 'roadmap', milestone: 'M11', item: { kind: 'decision', n: 2 },
    });
    assert.deepEqual(routeFromLocation('/p/p1/roadmap/M11/x9/more'), { kind: 'project', projectId: 'p1', section: 'roadmap', milestone: 'M11' });
  });

  test('an escaped milestone id survives', () => {
    const a = '/p/p1/roadmap/M%2011%2F2/i1';
    const r = routeFromLocation(a);
    assert.equal(r.kind === 'project' && r.section === 'roadmap' && r.milestone, 'M 11/2');
    assert.equal(urlForRoute(r), a);
  });

  test('?slice= rides along and the title names the milestone', () => {
    const r = routeFromLocation('/p/p1/roadmap/M11/i3?slice=.relay%2FM1%2F01.md&tab=steps');
    assert.ok(r.drawer);
    assert.match(urlForRoute(r), /^\/p\/p1\/roadmap\/M11\/i3\?slice=/);
    assert.match(titleForRoute(routeFromLocation('/p/p1/roadmap/M11')), /^M11 · Roadmap/);
  });
});
