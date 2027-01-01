// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { closeSettings, followLink, homeHref, navDepthOf, navigate, openSettings, parseHash, prototypeHref, projectHref, seedProjectHierarchy, SETTINGS_NAV, settingsCloseHref, settingsOverlayHref, useBackDismiss, useDrillDirection, useDrillTargetKey, useLocation, workHref, type AppLocation } from './nav';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = '';
  window.history.replaceState(null, '', '#');
});

/** A location as plain data: its kind, place, parameters, overlay and canonical spelling. */
const plain = (location: AppLocation) => ({ ...location, params: location.params.toString() });
/** The hash a location is replaced by, if it is not already the one true spelling. */
const canonical = (hash: string): string | undefined => (parseHash(hash) as { canonical?: string }).canonical;

test('openSettings lays the overlay over the current page: pushing from closed, replacing while open', () => {
  window.location.hash = '#/p/p1/work?tab=board';
  const before = window.history.length;
  openSettings('subscriptions', 'usage');
  expect(window.location.hash).toBe('#/p/p1/work?tab=board&settings=subscriptions.usage');
  expect(window.history.length).toBe(before + 1);
  openSettings('server');
  expect(window.location.hash).toBe('#/p/p1/work?tab=board&settings=server');
  expect(window.history.length).toBe(before + 1);
});

test('canonical hashes parse to their place with no canonical rewrite', () => {
  expect(plain(parseHash('#/home'))).toEqual({ kind: 'home', params: '', settings: null });
  expect(plain(parseHash('#/home?add=1'))).toEqual({ kind: 'home', params: 'add=1', settings: null });
  expect(plain(parseHash('#/p/p1/work?tab=board'))).toEqual({ kind: 'project', projectId: 'p1', screen: 'work', params: 'tab=board', settings: null });
  expect(plain(parseHash('#/p/a%2Fb/documents'))).toEqual({ kind: 'project', projectId: 'a/b', screen: 'documents', params: '', settings: null });
});

test('prototype-links-and-redirects: old Work prototype links open the Prototypes page, keeping what they named', () => {
  expect(prototypeHref('p1')).toBe('#/p/p1/prototypes');
  expect(prototypeHref('p1', 'c1', { at: '23' })).toBe('#/p/p1/prototypes?prototype=c1&at=23');
  expect(canonical('#/p/p1/work?view=worktrees')).toBe('#/p/p1/prototypes');
  expect(canonical('#/p/p1/work?view=worktrees&worktree=c1&at=23')).toBe('#/p/p1/prototypes?at=23&prototype=c1');
  expect(canonical('#/p/p1/work?worktree=c1&settings=server')).toBe('#/p/p1/prototypes?prototype=c1&settings=server');
  expect(plain(parseHash('#/work?view=worktrees&worktree=c1'))).toEqual({ kind: 'legacyProject', screen: 'prototypes', params: 'prototype=c1', settings: null });
  expect(canonical('#/p/p1/work?view=quick')).toBeUndefined();
});

test('?settings=<section>[.<tab>] is an overlay on the page, which never sees it among its own parameters', () => {
  expect(plain(parseHash('#/home?settings=server'))).toEqual({ kind: 'home', params: '', settings: { section: 'server', tab: null } });
  expect(plain(parseHash('#/p/p1/lead?chat=c1&settings=server.updates'))).toEqual({ kind: 'project', projectId: 'p1', screen: 'lead', params: 'chat=c1', settings: { section: 'server', tab: 'updates' } });
  expect(plain(parseHash('#/p/p1/work?tab=board&settings=subscriptions.usage'))).toEqual({ kind: 'project', projectId: 'p1', screen: 'work', params: 'tab=board', settings: { section: 'subscriptions', tab: 'usage' } });
  expect(['#/home?settings=server', '#/p/p1/work?tab=board&settings=subscriptions.usage', '#/home?settings=general.rules'].map(canonical)).toEqual([undefined, undefined, undefined]);
  // an empty, default, unknown or aliased overlay is spelled once, canonically
  expect(plain(parseHash('#/home?settings='))).toMatchObject({ settings: null });
  expect(['#/home?settings=', '#/home?settings=server.host', '#/home?settings=server.workers', '#/home?settings=server.bogus', '#/home?settings=workflows.anything', '#/home?settings=nope'].map(canonical)).toEqual(
    ['#/home', '#/home?settings=workers', '#/home?settings=workers', '#/home?settings=server', '#/home?settings=workflows', '#/home?settings=general'],
  );
  expect(['connections', 'connections.registries', 'connections.tools', 'connections.bogus'].map((name) => canonical(`#/home?settings=${name}`))).toEqual(
    ['#/home?settings=subscriptions.registries', '#/home?settings=subscriptions.registries', '#/home?settings=subscriptions.tools', '#/home?settings=subscriptions.registries'],
  );
  expect(['integrations', 'agents', 'system-settings', 'constructor'].map((name) => canonical(`#/home?settings=${name}`))).toEqual(
    ['#/home?settings=subscriptions.registries', '#/home?settings=workflows', '#/home?settings=general', '#/home?settings=general'],
  );
  expect(plain(parseHash('#/work?settings=server'))).toEqual({ kind: 'legacyProject', screen: 'work', params: '', settings: { section: 'server', tab: null } });
});

test('aliases and partial hashes resolve to their place and name the canonical hash to replace them with', () => {
  expect(['', '#/', '#/nowhere', '#/home/extra', '#/p'].map(canonical)).toEqual(Array(5).fill('#/home'));
  expect(canonical('#/p/p1')).toBe('#/p/p1/lead');
  expect(canonical('#/p/p1/')).toBe('#/p/p1/lead');
  expect(canonical('#/p/p1/knowledge')).toBe('#/p/p1/documents');
  expect(canonical('#/p/p1/project-settings')).toBe('#/p/p1/settings');
  expect(canonical('#/p/p1/work?tab=releases&x=1')).toBe('#/p/p1/releases?x=1');
  expect(canonical('#/p/p1/inbox?tab=done')).toBe('#/p/p1/lead?panel=inbox');
  expect(SETTINGS_NAV.map((item) => item.label)).toEqual(['General', 'Accounts & Connections', 'Workers', 'Workflows', 'Server & Updates']);
});

test('every old settings route is replaced by the overlay on the project it came from (Lead), else Home', () => {
  expect(
    [
      '#/settings', '#/settings?from=p1', '#/settings/server', '#/settings/server?from=p1', '#/settings/nope?from=p1',
      '#/settings/subscriptions?tab=usage', '#/settings/subscriptions?from=p1&tab=usage', '#/subscriptions', '#/subscriptions?tab=usage',
      '#/integrations', '#/settings/integrations?from=p1', '#/connections', '#/settings/connections?tab=tools', '#/settings/server?tab=workers', '#/workflows', '#/agents', '#/settings/agents?from=p1', '#/system-settings',
    ].map(canonical),
  ).toEqual([
    '#/home?settings=general', '#/p/p1/lead?settings=general', '#/home?settings=server', '#/p/p1/lead?settings=server', '#/p/p1/lead?settings=general',
    '#/home?settings=subscriptions.usage', '#/p/p1/lead?settings=subscriptions.usage', '#/home?settings=subscriptions', '#/home?settings=subscriptions.usage',
    '#/home?settings=subscriptions.registries', '#/p/p1/lead?settings=subscriptions.registries', '#/home?settings=subscriptions.registries', '#/home?settings=subscriptions.tools', '#/home?settings=workers', '#/home?settings=workflows', '#/home?settings=workflows', '#/p/p1/lead?settings=workflows', '#/home?settings=general',
  ]);
});

test('old project-less pages parse as legacy, their alias resolved and their parameters kept', () => {
  expect(plain(parseHash('#/lead'))).toEqual({ kind: 'legacyProject', screen: 'lead', params: '', settings: null });
  expect(plain(parseHash('#/knowledge'))).toEqual({ kind: 'legacyProject', screen: 'documents', params: '', settings: null });
  expect(plain(parseHash('#/project-settings'))).toEqual({ kind: 'legacyProject', screen: 'settings', params: '', settings: null });
  expect(plain(parseHash('#/work?tab=releases'))).toEqual({ kind: 'legacyProject', screen: 'releases', params: '', settings: null });
  expect(plain(parseHash('#/work?tab=roadmap&hl=s1'))).toEqual({ kind: 'legacyProject', screen: 'work', params: 'tab=roadmap&hl=s1', settings: null });
});

test('links spell canonical hashes; settings open and close over the page the owner is on, keeping its parameters', () => {
  expect(homeHref()).toBe('#/home');
  expect(homeHref({ add: '1', skip: undefined })).toBe('#/home?add=1');
  expect(projectHref('a/b', 'work', { tab: 'board' })).toBe('#/p/a%2Fb/work?tab=board');
  const lead = parseHash('#/p/p1/lead?chat=c1');
  const open = parseHash('#/p/p1/work?tab=board&settings=server.updates');
  expect(settingsOverlayHref(lead, 'server')).toBe('#/p/p1/lead?chat=c1&settings=server');
  expect(settingsOverlayHref(lead, 'server', 'updates')).toBe('#/p/p1/lead?chat=c1&settings=server.updates');
  expect(settingsOverlayHref(open, 'subscriptions', 'accounts')).toBe('#/p/p1/work?tab=board&settings=subscriptions');
  expect(settingsOverlayHref(open, 'workflows', 'usage')).toBe('#/p/p1/work?tab=board&settings=workflows');
  expect(settingsOverlayHref(parseHash('#/home?add=1'), 'general')).toBe('#/home?add=1&settings=general');
  expect(settingsOverlayHref(parseHash('#/work'), 'general')).toBe('#/home?settings=general');
  expect(settingsCloseHref(open)).toBe('#/p/p1/work?tab=board');
  expect(settingsCloseHref(parseHash('#/home?settings=server'))).toBe('#/home');
  const href = workHref({ sliceIds: [], milestoneIds: ['m1' as never] }, 'p1');
  expect(href).toBe('#/p/p1/work?tab=roadmap&milestone=m1&hlm=m1');
  expect(plain(parseHash(href))).toMatchObject({ kind: 'project', projectId: 'p1', screen: 'work' });
  for (const each of [homeHref({ add: '1' }), projectHref('p1', 'lead'), settingsOverlayHref(lead, 'server', 'updates'), settingsCloseHref(open)]) expect(parseHash(each)).not.toHaveProperty('canonical');
});

test('navigate pushes a Back entry, replace swaps the current one, and both notify useLocation; Back and hash links follow', () => {
  const seen: string[] = [];
  const Probe = () => {
    const location = useLocation();
    seen.push(location.kind === 'project' ? `${location.projectId}/${location.screen}` : location.kind);
    return null;
  };
  window.history.replaceState(null, '', '#/home');
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(createElement(Probe)));
  const length = window.history.length;

  act(() => navigate(projectHref('p1', 'lead')));
  expect(window.history.length).toBe(length + 1);
  expect(seen.at(-1)).toBe('p1/lead');

  act(() => navigate(projectHref('p1', 'work'), { replace: true }));
  expect(window.history.length).toBe(length + 1);
  expect(window.location.hash).toBe('#/p/p1/work');
  expect(seen.at(-1)).toBe('p1/work');

  const renders = seen.length;
  act(() => navigate(projectHref('p1', 'work'), { replace: true }));
  act(() => navigate(projectHref('p1', 'work')));
  expect([seen.length, window.history.length]).toEqual([renders, length + 1]);

  // Back, Forward and typed links arrive as popstate or hashchange
  act(() => {
    window.history.replaceState(null, '', '#/p/p1/lead?settings=workflows');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(seen.at(-1)).toBe('p1/lead');
  act(() => {
    window.history.replaceState(null, '', '#/p/p2/triggers');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  expect(seen.at(-1)).toBe('p2/triggers');
  act(() => root.unmount());
});

const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

const nextPopstate = () => new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));

test('a Settings link followed by click is pushed like navigate, and closing twice before Back lands steps back only once', async () => {
  window.history.replaceState(null, '', '#/home');
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(createElement('a', { href: '#/home?settings=subscriptions', onClick: followLink }, 'Open Subscriptions')));
  const length = window.history.length;
  act(() => document.querySelector('a')?.click());
  expect(window.history.state).toEqual({
    relayTrail: 1,
    relayStack: ['#/home', '#/home?settings=subscriptions'],
    relaySettingsPushed: true,
  });
  expect(window.history.length).toBe(length + 1);
  const open = parseHash(window.location.hash);
  closeSettings(open);
  closeSettings(open);
  for (let task = 0; task < 3; task += 1) await nextTask();
  expect(window.location.hash).toBe('#/home');
  expect(window.history.state).toEqual({ relayTrail: 0, relayStack: ['#/home'] });
  act(() => root.unmount());
});

test('revisiting an earlier trail entry unwinds browser history synchronously on frame 0 so Back follows hierarchy and Forward stays intact until branching', async () => {
  const seen: Array<{ readonly hash: string; readonly dir: 'push' | 'pop' | null; readonly key: string }> = [];
  const Probe = () => {
    const loc = useLocation();
    const hash = loc.kind === 'project' ? projectHref(loc.projectId, loc.screen, Object.fromEntries(loc.params)) : homeHref(Object.fromEntries(loc.params));
    seen.push({ hash, dir: useDrillDirection(), key: useDrillTargetKey() });
    return null;
  };
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  try {
    // 1) 3-level drill: work -> m1 -> m1&s1 -> m1 (sync 'pop' on frame 0) -> Back lands on work -> Forward returns to m1 -> branch
    window.history.replaceState(null, '', '#/p/p1/work');
    act(() => root.render(createElement(Probe)));
    act(() => navigate('#/p/p1/work?milestone=m1'));
    const afterM1 = window.history.length;
    act(() => navigate('#/p/p1/work?milestone=m1&slice=s1'));
    expect(window.history.length).toBe(afterM1 + 1);

    const unwound = nextPopstate();
    act(() => navigate('#/p/p1/work?milestone=m1'));
    expect(seen.at(-1)).toEqual({ hash: '#/p/p1/work?milestone=m1', dir: 'pop', key: 'm1|||||||||' });
    await act(() => unwound);
    expect(window.location.hash).toBe('#/p/p1/work?milestone=m1');

    const backToWork = nextPopstate();
    window.history.back();
    await act(() => backToWork);
    expect(window.location.hash).toBe('#/p/p1/work');

    const fwdToM1 = nextPopstate();
    window.history.forward();
    await act(() => fwdToM1);
    expect(window.location.hash).toBe('#/p/p1/work?milestone=m1');

    // Branch from work to a different milestone drops forward entry m1
    const backAgain = nextPopstate();
    window.history.back();
    await act(() => backAgain);
    act(() => navigate('#/p/p1/work?milestone=m2'));
    expect(window.location.hash).toBe('#/p/p1/work?milestone=m2');
    const backFromBranch = nextPopstate();
    window.history.back();
    await act(() => backFromBranch);
    expect(window.location.hash).toBe('#/p/p1/work');

    // 2) Cross-screen cycle: home -> lead -> work -> lead -> Back lands on home (never work)
    window.history.replaceState(null, '', '#/home');
    act(() => navigate('#/p/p1/lead'));
    act(() => navigate('#/p/p1/work'));
    const crossUnwind = nextPopstate();
    act(() => navigate('#/p/p1/lead'));
    expect(seen.at(-1)?.hash).toBe('#/p/p1/lead');
    await act(() => crossUnwind);
    expect(window.location.hash).toBe('#/p/p1/lead');
    const backToHome = nextPopstate();
    window.history.back();
    await act(() => backToHome);
    expect(window.location.hash).toBe('#/home');

    // 3) { replace: true } replaces in place even when target is earlier in the trail
    window.history.replaceState(null, '', '#/home');
    act(() => navigate('#/p/p1/lead'));
    act(() => navigate('#/p/p1/work'));
    const beforeReplace = window.history.length;
    act(() => navigate('#/p/p1/lead', { replace: true }));
    expect(window.location.hash).toBe('#/p/p1/lead');
    expect(window.history.length).toBe(beforeReplace);
  } finally {
    act(() => root.unmount());
  }
});

test('climbing up navDepthOf from a direct deep link replaces in place so Back never returns to the closed child', () => {
  window.history.replaceState(null, '', '#/p/p1/work?milestone=m1&slice=s1');
  const startLen = window.history.length;
  navigate('#/p/p1/work?milestone=m1');
  expect(window.location.hash).toBe('#/p/p1/work?milestone=m1');
  expect(window.history.length).toBe(startLen);
  navigate('#/p/p1/work');
  expect(window.location.hash).toBe('#/p/p1/work');
  expect(window.history.length).toBe(startLen);
});

test('navDepthOf counts detail and slice/run depth per screen, and useDrillDirection/useDrillTargetKey push on deeper or same-depth target switches only', async () => {
  expect([
    '#/home',
    '#/home?milestone=m1',
    '#/p/p1/work',
    '#/p/p1/work?tab=roadmap&settings=general',
    '#/p/p1/work?milestone=&slice=',
    '#/p/p1/work?milestone=m1',
    '#/p/p1/releases?release=r1',
    '#/p/p1/triggers',
    '#/p/p1/triggers?trigger=t1',
    '#/p/p1/triggers?trigger=&run=',
    '#/p/p1/triggers?run=r1',
    '#/p/p1/triggers?trigger=t1&run=r1',
    '#/p/p1/architecture',
    '#/p/p1/architecture?role=',
    '#/p/p1/architecture?role=engine',
    '#/p/p1/architecture?part=engine',
    '#/p/p1/work?slice=s1',
    '#/p/p1/work?milestone=m1&slice=s1',
    '#/p/p1/work?milestone=m1&release=r1&slice=s1',
    '#/p/p1/work?item=LOCAL-12&itemSource=relay-local',
    '#/p/p1/architecture?edge=e1',
    '#/p/p1/architecture?concern=c1',
    '#/p/p1/architecture?part=engine&issue=i1',
    '#/p/p1/architecture?edge=e1&issue=i1',
    '#/p/p1/architecture?concern=c1&issue=i1',
  ].map((hash) => navDepthOf(parseHash(hash)))).toEqual([0, 0, 0, 0, 0, 1, 1, 0, 1, 0, 1, 2, 0, 0, 1, 1, 1, 2, 2, 1, 1, 1, 2, 2, 2]);

  const seen: Array<{ readonly dir: 'push' | 'pop' | null; readonly key: string }> = [];
  const Probe = () => {
    seen.push({ dir: useDrillDirection(), key: useDrillTargetKey() });
    return null;
  };
  window.history.replaceState(null, '', '#/p/p1/work');
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(createElement(Probe)));
  expect(seen.at(-1)).toEqual({ dir: null, key: '|||||||||' });

  act(() => navigate('#/p/p1/work?milestone=m1'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: 'm1|||||||||' });
  act(() => navigate('#/p/p1/work?milestone=m2'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: 'm2|||||||||' });
  act(() => navigate('#/p/p1/work?milestone=m2&filter=open'));
  expect(seen.at(-1)).toEqual({ dir: null, key: 'm2|||||||||' });
  act(() => navigate('#/p/p1/work?milestone=m2&slice=s1'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: 'm2|s1||||||||' });
  act(() => navigate('#/p/p1/work?milestone=m2&slice=s2'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: 'm2|s2||||||||' });
  act(() => navigate('#/p/p1/work?milestone=m2&slice=s2&filter=closed'));
  expect(seen.at(-1)).toEqual({ dir: null, key: 'm2|s2||||||||' });
  act(() => navigate('#/p/p1/work?milestone=m2'));
  expect(seen.at(-1)).toEqual({ dir: 'pop', key: 'm2|||||||||' });
  act(() => navigate('#/p/p1/releases?release=r1'));
  expect(seen.at(-1)).toEqual({ dir: null, key: '||r1|||||||' });
  act(() => navigate('#/p/p1/releases?release=r2'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: '||r2|||||||' });
  act(() => navigate('#/p/p1/triggers'));
  expect(seen.at(-1)).toEqual({ dir: null, key: '|||||||||' });
  act(() => navigate('#/p/p1/triggers?trigger=t1'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: '|||t1||||||' });
  act(() => navigate('#/p/p1/triggers?trigger=t1&run=r1'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: '|||t1|r1|||||' });
  act(() => navigate('#/p/p1/triggers?trigger=t1&run=r2'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: '|||t1|r2|||||' });
  act(() => navigate('#/p/p1/triggers?trigger=t1'));
  expect(seen.at(-1)).toEqual({ dir: 'pop', key: '|||t1||||||' });
  act(() => navigate('#/p/p1/triggers'));
  expect(seen.at(-1)).toEqual({ dir: 'pop', key: '|||||||||' });
  act(() => navigate('#/p/p1/architecture'));
  expect(seen.at(-1)).toEqual({ dir: null, key: '|||||||||' });
  act(() => navigate('#/p/p1/architecture?part=engine'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: '|||||engine||||' });
  act(() => navigate('#/p/p1/architecture?role=server'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: '|||||server||||' });
  act(() => navigate('#/p/p1/architecture'));
  expect(seen.at(-1)).toEqual({ dir: 'pop', key: '|||||||||' });
  act(() => navigate('#/p/p1/architecture?edge=e1'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: '|||||||e1||' });
  act(() => navigate('#/p/p1/architecture?concern=c1'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: '||||||||c1|' });
  act(() => navigate('#/p/p1/architecture?concern=c1&issue=i1'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: '||||||||c1|i1' });
  act(() => navigate('#/p/p1/architecture?concern=c1&issue=i2'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: '||||||||c1|i2' });
  act(() => navigate('#/p/p1/architecture?concern=c1'));
  expect(seen.at(-1)).toEqual({ dir: 'pop', key: '||||||||c1|' });
  act(() => navigate('#/p/p1/architecture'));
  expect(seen.at(-1)).toEqual({ dir: 'pop', key: '|||||||||' });
  act(() => navigate('#/p/p1/work'));
  expect(seen.at(-1)).toEqual({ dir: null, key: '|||||||||' });
    act(() => navigate('#/p/p1/work?item=LOCAL-12&itemSource=relay-local'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: '||||||LOCAL-12|||' });
  const settled = new Promise<void>((resolve) => {
    const check = () => {
      if (window.location.hash !== '#/home') return;
      window.removeEventListener('popstate', check);
      resolve();
    };
    window.addEventListener('popstate', check);
  });
  act(() => navigate('#/home'));
  expect(seen.at(-1)).toEqual({ dir: null, key: '' });
  // React's act() thenable returns undefined from then(), so it must be awaited
  // (not chained) or the test finishes before jsdom teardown.
  await act(() => settled);
  expect(window.location.hash).toBe('#/home');
  act(() => root.unmount());
});

test('strict 5-level hierarchy: sibling screens stay at rank 2 above Lead, bare Lead preserves ?chat=, and project switches reset above Home', async () => {
  // 1) Home -> Lead -> Work -> Releases -> Back -> Lead -> Back -> Home
  window.history.replaceState(null, '', '#/home');
  navigate('#/p/p1/lead');
  navigate('#/p/p1/work');
  const lenAtWork = window.history.length;
  navigate('#/p/p1/releases');
  expect(window.location.hash).toBe('#/p/p1/releases');
  expect(window.history.length).toBe(lenAtWork);
  expect(window.history.state).toEqual({
    relayTrail: 2,
    relayStack: ['#/home', '#/p/p1/lead', '#/p/p1/releases'],
  });
  let popped = nextPopstate();
  window.history.back();
  await popped;
  expect(window.location.hash).toBe('#/p/p1/lead');
  popped = nextPopstate();
  window.history.back();
  await popped;
  expect(window.location.hash).toBe('#/home');

  // 1b) A ticket badge's backlog item is a drill above Work: Back returns to Work, then Lead, then Home
  navigate('#/p/p1/lead');
  navigate('#/p/p1/work');
  navigate('#/p/p1/work?item=LOCAL-12&itemSource=relay-local');
  expect(window.history.state).toEqual({
    relayTrail: 3,
    relayStack: ['#/home', '#/p/p1/lead', '#/p/p1/work', '#/p/p1/work?item=LOCAL-12&itemSource=relay-local'],
  });
  for (const hash of ['#/p/p1/work', '#/p/p1/lead', '#/home']) {
    popped = nextPopstate();
    window.history.back();
    await popped;
    expect(window.location.hash).toBe(hash);
  }

  // 2) Home -> Lead?chat=c1 -> Work -> Milestone -> Slice -> Releases -> Back -> Lead?chat=c1 -> Back -> Home
  navigate('#/p/p1/lead?chat=c1');
  navigate('#/p/p1/work');
  navigate('#/p/p1/work?milestone=m1');
  navigate('#/p/p1/work?milestone=m1&slice=s1');
  popped = nextPopstate();
  navigate('#/p/p1/releases');
  await popped;
  expect(window.location.hash).toBe('#/p/p1/releases');
  expect(window.history.state).toEqual({
    relayTrail: 2,
    relayStack: ['#/home', '#/p/p1/lead?chat=c1', '#/p/p1/releases'],
  });
  popped = nextPopstate();
  window.history.back();
  await popped;
  expect(window.location.hash).toBe('#/p/p1/lead?chat=c1');
  popped = nextPopstate();
  window.history.back();
  await popped;
  expect(window.location.hash).toBe('#/home');

  // 3) Lead?chat=c1 -> Work -> bare Lead unwinds to existing Lead?chat=c1 -> Back -> Home
  navigate('#/p/p1/lead?chat=c1');
  navigate('#/p/p1/work');
  popped = nextPopstate();
  navigate('#/p/p1/lead');
  await popped;
  expect(window.location.hash).toBe('#/p/p1/lead?chat=c1');
  expect(window.history.state).toEqual({
    relayTrail: 1,
    relayStack: ['#/home', '#/p/p1/lead?chat=c1'],
  });
  popped = nextPopstate();
  window.history.back();
  await popped;
  expect(window.location.hash).toBe('#/home');

  // 4) Switching projects (p1 -> p2/lead, and p1/work/m1 -> p2/releases) resets directly above Home
  navigate('#/p/p1/lead');
  navigate('#/p/p1/work');
  popped = nextPopstate();
  navigate('#/p/p2/lead');
  await popped;
  expect(window.location.hash).toBe('#/p/p2/lead');
  expect(window.history.state).toEqual({
    relayTrail: 1,
    relayStack: ['#/home', '#/p/p2/lead'],
  });
  popped = nextPopstate();
  window.history.back();
  await popped;
  expect(window.location.hash).toBe('#/home');

  // 5) Direct jump from Home to non-Lead screen inserts Lead beneath it
  navigate('#/p/p1/releases');
  expect(window.location.hash).toBe('#/p/p1/releases');
  expect(window.history.state).toEqual({
    relayTrail: 2,
    relayStack: ['#/home', '#/p/p1/lead', '#/p/p1/releases'],
  });
  popped = nextPopstate();
  navigate('#/p/p2/releases');
  await popped;
  expect(window.location.hash).toBe('#/p/p2/releases');
  expect(window.history.state).toEqual({
    relayTrail: 2,
    relayStack: ['#/home', '#/p/p2/lead', '#/p/p2/releases'],
  });
  popped = nextPopstate();
  window.history.back();
  await popped;
  expect(window.location.hash).toBe('#/p/p2/lead');
  popped = nextPopstate();
  window.history.back();
  await popped;
  expect(window.location.hash).toBe('#/home');

  // 6) Cross-screen drill jump (Work -> Milestone -> Releases?release=r1) replaces at rank 2 above Lead
  navigate('#/p/p1/lead');
  navigate('#/p/p1/work');
  navigate('#/p/p1/work?milestone=m1');
  popped = nextPopstate();
  navigate('#/p/p1/releases?release=r1');
  await popped;
  expect(window.location.hash).toBe('#/p/p1/releases?release=r1');
  expect(window.history.state).toEqual({
    relayTrail: 2,
    relayStack: ['#/home', '#/p/p1/lead', '#/p/p1/releases?release=r1'],
  });
  popped = nextPopstate();
  window.history.back();
  await popped;
  expect(window.location.hash).toBe('#/p/p1/lead');

  // 7) Architecture ?part= (and the old ?role=) sits at rank 3: Home -> Lead -> Architecture -> Part
  navigate('#/p/p1/architecture');
  navigate('#/p/p1/architecture?role=engine');
  expect(window.history.state).toEqual({
    relayTrail: 3,
    relayStack: ['#/home', '#/p/p1/lead', '#/p/p1/architecture', '#/p/p1/architecture?part=engine'],
  });
  popped = nextPopstate();
  window.history.back();
  await popped;
  expect(window.location.hash).toBe('#/p/p1/architecture');
  navigate('#/p/p1/architecture?part=engine');
  expect(window.history.state).toEqual({
    relayTrail: 3,
    relayStack: ['#/home', '#/p/p1/lead', '#/p/p1/architecture', '#/p/p1/architecture?part=engine'],
  });
  popped = nextPopstate();
  window.history.back();
  await popped;
  expect(window.location.hash).toBe('#/p/p1/architecture');
  popped = nextPopstate();
  window.history.back();
  await popped;
  expect(window.location.hash).toBe('#/p/p1/lead');
  popped = nextPopstate();
  window.history.back();
  await popped;
  expect(window.location.hash).toBe('#/home');
});

test('replacing a pending Preview link during a project switch keeps the new Lead underneath', async () => {
  window.history.replaceState(null, '', '#/home');
  navigate('#/p/p1/work?milestone=m1');
  const switched = nextPopstate();
  navigate('#/p/p2/preview?target=page');
  navigate('#/p/p2/preview', { replace: true });
  await switched;
  expect(window.location.hash).toBe('#/p/p2/preview');

  const back = nextPopstate();
  window.history.back();
  await back;
  expect(window.location.hash).toBe('#/p/p2/lead');
});

test('Home replaces the root of an unseeded project trail so Back leaves the project', async () => {
  window.history.replaceState(null, '', '#/before');
  window.history.pushState(null, '', '#/p/p1/lead');
  navigate('#/p/p1/work');
  navigate('#/home');
  if (window.location.hash !== '#/home') await nextPopstate();
  expect(window.location.hash).toBe('#/home');

  const back = nextPopstate();
  window.history.back();
  await back;
  expect(window.location.hash).toBe('#/before');
});

test('seedProjectHierarchy seeds missing parents on direct entry and is a no-op once relayStack starts at Home', async () => {
  window.history.replaceState(null, '', '#/p/p1/releases');
  seedProjectHierarchy(parseHash(window.location.hash));
  expect(window.location.hash).toBe('#/p/p1/releases');
  expect(window.history.state).toEqual({
    relayTrail: 2,
    relayStack: ['#/home', '#/p/p1/lead', '#/p/p1/releases'],
  });

  // Calling again does not push duplicate entries
  const len = window.history.length;
  seedProjectHierarchy(parseHash(window.location.hash));
  expect(window.history.length).toBe(len);

  // Back walks Releases -> Lead -> Home
  let popped = nextPopstate();
  window.history.back();
  await popped;
  expect(window.location.hash).toBe('#/p/p1/lead');
  popped = nextPopstate();
  window.history.back();
  await popped;
  expect(window.location.hash).toBe('#/home');

  // Direct load of Lead seeds only Home beneath it
  window.history.replaceState(null, '', '#/p/p1/lead?chat=c1');
  seedProjectHierarchy(parseHash(window.location.hash));
  expect(window.location.hash).toBe('#/p/p1/lead?chat=c1');
  expect(window.history.state).toEqual({
    relayTrail: 1,
    relayStack: ['#/home', '#/p/p1/lead?chat=c1'],
  });
  popped = nextPopstate();
  window.history.back();
  await popped;
  expect(window.location.hash).toBe('#/home');
});

/** Overlays named in `open`, each closing itself on Back unless it is `stubborn`. */
function overlayHarness(stubborn: readonly string[] = []) {
  const open = new Set<string>();
  const dismissed: string[] = [];
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  const Overlay = ({ name }: { readonly name: string }) => {
    useBackDismiss(open.has(name), () => {
      dismissed.push(name);
      if (stubborn.includes(name)) return;
      open.delete(name);
      render();
    });
    return null;
  };
  const render = () => root.render(['nav', 'slice', 'file'].map((name) => createElement(Overlay, { key: name, name })));
  const set = (change: () => void) => act(async () => {
    change();
    render();
    await nextTask();
  });
  /** Waits out one history traversal and whatever it queued; renders flush as each `act` ends. */
  const traversal = async (go: () => void) => {
    const popped = nextPopstate();
    await act(async () => go());
    await act(async () => {
      await popped;
      await nextTask();
    });
    await act(nextTask);
  };
  return {
    open,
    dismissed,
    show: (name: string) => set(() => open.add(name)),
    hide: (name: string) => traversal(() => {
      open.delete(name);
      render();
    }),
    hideNow: (name: string) => {
      open.delete(name);
      render();
    },
    back: () => traversal(() => window.history.back()),
    traversal,
    unmount: () => act(async () => root.unmount()),
  };
}

const startAt = (...hashes: readonly string[]) => {
  window.history.replaceState(null, '', '#/home');
  for (const hash of hashes) navigate(hash);
};

test('Back dismisses open overlays one at a time, newest first, without leaving the page', async () => {
  startAt('#/p/p1/lead', '#/p/p1/work');
  const overlay = overlayHarness();
  await overlay.show('slice');
  await overlay.show('file');

  await overlay.back();
  expect(overlay.dismissed).toEqual(['file']);
  await overlay.back();
  expect(overlay.dismissed).toEqual(['file', 'slice']);
  expect(window.location.hash).toBe('#/p/p1/work');
  await overlay.back();
  expect(window.location.hash).toBe('#/p/p1/lead');
  await overlay.unmount();
});

test('closing an overlay by hand drops its history entry silently, so the next Back leaves the page', async () => {
  startAt('#/p/p1/lead', '#/p/p1/work');
  const overlay = overlayHarness();
  await overlay.show('slice');
  await overlay.hide('slice');
  expect(overlay.dismissed).toEqual([]);
  expect(window.location.hash).toBe('#/p/p1/work');
  await overlay.back();
  expect(window.location.hash).toBe('#/p/p1/lead');
  await overlay.unmount();
});

test('an overlay that stays open after Back (unsaved edits) is still dismissable', async () => {
  startAt('#/p/p1/lead');
  const overlay = overlayHarness(['file']);
  await overlay.show('file');
  await overlay.back();
  await overlay.back();
  expect(overlay.dismissed).toEqual(['file', 'file']);
  expect(window.location.hash).toBe('#/p/p1/lead');
  await overlay.unmount();
});

test('navigating from inside an open overlay leaves no entry behind it', async () => {
  startAt('#/p/p1/lead');
  const overlay = overlayHarness();
  await overlay.show('nav');
  // A drawer link: close, then navigate, in one click.
  await overlay.traversal(() => {
    overlay.hideNow('nav');
    navigate('#/p/p1/work');
  });
  expect(window.location.hash).toBe('#/p/p1/work');
  await overlay.back();
  expect(window.location.hash).toBe('#/p/p1/lead');
  expect(overlay.dismissed).toEqual([]);
  await overlay.unmount();
});

test('an overlay over ?settings= or ?part= dismisses first, leaving the URL-backed layer to the next step', async () => {
  startAt('#/p/p1/lead', '#/p/p1/architecture', '#/p/p1/architecture?part=engine');
  openSettings('server');
  const overlay = overlayHarness();
  await overlay.show('file');
  await overlay.back();
  expect(window.location.hash).toBe('#/p/p1/architecture?part=engine&settings=server');

  // Closing Settings with an overlay still up steps past the overlay's entry, then closes Settings.
  await overlay.show('nav');
  await overlay.traversal(() => closeSettings(parseHash(window.location.hash)));
  await act(async () => {
    if (window.location.hash.includes('settings')) await nextPopstate();
    await nextTask();
  });
  expect(window.location.hash).toBe('#/p/p1/architecture?part=engine');
  await overlay.hide('nav');
  await overlay.back();
  expect(window.location.hash).toBe('#/p/p1/architecture');
  await overlay.unmount();
});

/**
 * Closes `name` as if an in-page link had been followed in its iframe: the first `silent` steps back only pass the iframe's
 * entries, with no popstate. Then runs `during` while the unwind is in flight, and lets it finish.
 */
async function hideOverIframeEntries(overlay: ReturnType<typeof overlayHarness>, name: string, silent: number, during: () => void) {
  const go = vi.spyOn(window.history, 'go');
  for (let i = 0; i < silent; i += 1) go.mockImplementationOnce(() => undefined);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () => overlay.hideNow(name));
    expect(go).toHaveBeenCalledTimes(1);
    act(during);
    await overlay.traversal(() => {
      // The step that lands is queued on these same fake timers, so run it out before they are dropped.
      vi.advanceTimersByTime(silent * 250 + 10);
      vi.useRealTimers();
    });
  } finally {
    vi.useRealTimers();
    go.mockRestore();
  }
}

test('closing a viewer whose iframe added history entries still lands navigation made meanwhile', async () => {
  startAt('#/p/p1/lead');
  const overlay = overlayHarness();
  await overlay.show('file');
  await hideOverIframeEntries(overlay, 'file', 2, () => navigate('#/p/p1/work'));
  expect(window.location.hash).toBe('#/p/p1/work');

  // Later overlays still get their own Back step, and the page's own Back follows it.
  await overlay.show('slice');
  await overlay.back();
  expect(overlay.dismissed).toEqual(['slice']);
  expect(window.location.hash).toBe('#/p/p1/work');
  await overlay.back();
  expect(window.location.hash).toBe('#/p/p1/lead');
  await overlay.unmount();
});

test('closing a viewer whose iframe added history entries still lets Settings close', async () => {
  startAt('#/p/p1/lead');
  openSettings('server');
  const overlay = overlayHarness();
  await overlay.show('file');
  await hideOverIframeEntries(overlay, 'file', 1, () => closeSettings(parseHash(window.location.hash)));
  await act(async () => {
    if (window.location.hash.includes('settings')) await nextPopstate();
    await nextTask();
  });
  expect(window.location.hash).toBe('#/p/p1/lead');
  await overlay.unmount();
});

test('an unwind that never lands gives up and releases the navigation it held', async () => {
  startAt('#/p/p1/lead');
  const overlay = overlayHarness();
  await overlay.show('file');
  const go = vi.spyOn(window.history, 'go').mockImplementation(() => undefined);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () => overlay.hideNow('file'));
    act(() => navigate('#/p/p1/work'));
    act(() => vi.runAllTimers());
    expect(go).toHaveBeenCalledTimes(10);
    expect(window.location.hash).toBe('#/p/p1/work');
  } finally {
    vi.useRealTimers();
    go.mockRestore();
  }
  await overlay.unmount();
});

test('navigations held together land in order, each planned from the one before', async () => {
  startAt('#/p/p1/lead', '#/p/p1/work');
  const overlay = overlayHarness();
  await overlay.show('nav');
  await overlay.traversal(() => {
    overlay.hideNow('nav');
    navigate('#/p/p1/lead');
    navigate('#/p/p1/work');
  });
  await act(async () => {
    if (window.history.state.relayTrail !== 2) await nextPopstate();
    await nextTask();
  });
  expect(window.location.hash).toBe('#/p/p1/work');
  await overlay.back();
  expect(window.location.hash).toBe('#/p/p1/lead');
  await overlay.unmount();
});

// Last: the fresh module instance it imports keeps listening to the window.
test('relayStack in history.state restores hierarchy across simulated reloads', async () => {
  // Simulate reloading on #/p/p1/work after Lead?chat=c1 -> Work, with a fresh nav module instance
  window.history.replaceState(
    { relayTrail: 2, relayStack: ['#/home', '#/p/p1/lead?chat=c1', '#/p/p1/work'] },
    '',
    '#/p/p1/work',
  );
  vi.resetModules();
  const reloadedNav = await import('./nav');
  const len = window.history.length;
  reloadedNav.seedProjectHierarchy(reloadedNav.parseHash('#/p/p1/work'));
  expect(window.history.length).toBe(len);
  reloadedNav.navigate('#/p/p1/releases');
  expect(window.history.state).toEqual({
    relayTrail: 2,
    relayStack: ['#/home', '#/p/p1/lead?chat=c1', '#/p/p1/releases'],
  });
});
