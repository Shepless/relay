// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { closeSettings, followLink, homeHref, navDepthOf, navigate, openSettings, parseHash, projectHref, SETTINGS_NAV, settingsCloseHref, settingsOverlayHref, useDrillDirection, useDrillTargetKey, useLocation, workHref, type AppLocation } from './nav';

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

test('?settings=<section>[.<tab>] is an overlay on the page, which never sees it among its own parameters', () => {
  expect(plain(parseHash('#/home?settings=server'))).toEqual({ kind: 'home', params: '', settings: { section: 'server', tab: null } });
  expect(plain(parseHash('#/p/p1/lead?chat=c1&settings=server.updates'))).toEqual({ kind: 'project', projectId: 'p1', screen: 'lead', params: 'chat=c1', settings: { section: 'server', tab: 'updates' } });
  expect(plain(parseHash('#/p/p1/work?tab=board&settings=subscriptions.usage'))).toEqual({ kind: 'project', projectId: 'p1', screen: 'work', params: 'tab=board', settings: { section: 'subscriptions', tab: 'usage' } });
  expect(['#/home?settings=server', '#/p/p1/work?tab=board&settings=subscriptions.usage', '#/home?settings=general.rules'].map(canonical)).toEqual([undefined, undefined, undefined]);
  // an empty, default, unknown or aliased overlay is spelled once, canonically
  expect(plain(parseHash('#/home?settings='))).toMatchObject({ settings: null });
  expect(['#/home?settings=', '#/home?settings=server.host', '#/home?settings=server.bogus', '#/home?settings=workflows.anything', '#/home?settings=nope'].map(canonical)).toEqual(
    ['#/home', '#/home?settings=server', '#/home?settings=server', '#/home?settings=workflows', '#/home?settings=general'],
  );
  expect(['integrations', 'agents', 'system-settings', 'constructor'].map((name) => canonical(`#/home?settings=${name}`))).toEqual(
    ['#/home?settings=connections', '#/home?settings=workflows', '#/home?settings=general', '#/home?settings=general'],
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
  expect(SETTINGS_NAV.map((item) => item.label)).toEqual(['General', 'Subscriptions', 'Connections', 'Workflows', 'Server & Updates']);
});

test('every old settings route is replaced by the overlay on the project it came from (Lead), else Home', () => {
  expect(
    [
      '#/settings', '#/settings?from=p1', '#/settings/server', '#/settings/server?from=p1', '#/settings/nope?from=p1',
      '#/settings/subscriptions?tab=usage', '#/settings/subscriptions?from=p1&tab=usage', '#/subscriptions', '#/subscriptions?tab=usage',
      '#/integrations', '#/settings/integrations?from=p1', '#/workflows', '#/agents', '#/settings/agents?from=p1', '#/system-settings',
    ].map(canonical),
  ).toEqual([
    '#/home?settings=general', '#/p/p1/lead?settings=general', '#/home?settings=server', '#/p/p1/lead?settings=server', '#/p/p1/lead?settings=general',
    '#/home?settings=subscriptions.usage', '#/p/p1/lead?settings=subscriptions.usage', '#/home?settings=subscriptions', '#/home?settings=subscriptions.usage',
    '#/home?settings=connections', '#/p/p1/lead?settings=connections', '#/home?settings=workflows', '#/home?settings=workflows', '#/p/p1/lead?settings=workflows', '#/home?settings=general',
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

test('a Settings link followed by click is pushed like navigate, and closing twice before Back lands steps back only once', async () => {
  window.history.replaceState(null, '', '#/home');
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(createElement('a', { href: '#/home?settings=subscriptions', onClick: followLink }, 'Open Subscriptions')));
  const length = window.history.length;
  act(() => document.querySelector('a')?.click());
  expect(window.history.state).toEqual({ relaySettingsPushed: true });
  expect(window.history.length).toBe(length + 1);
  const open = parseHash(window.location.hash);
  closeSettings(open);
  closeSettings(open);
  for (let task = 0; task < 3; task += 1) await nextTask();
  expect(window.location.hash).toBe('#/home');
  expect(window.history.state).toBeNull();
  act(() => root.unmount());
});

test('navDepthOf counts detail and slice/run depth per screen, and useDrillDirection/useDrillTargetKey push on deeper or same-depth target switches only', () => {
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
    '#/p/p1/work?slice=s1',
    '#/p/p1/work?milestone=m1&slice=s1',
    '#/p/p1/work?milestone=m1&release=r1&slice=s1',
  ].map((hash) => navDepthOf(parseHash(hash)))).toEqual([0, 0, 0, 0, 0, 1, 1, 0, 1, 0, 1, 2, 1, 2, 2]);

  const seen: Array<{ readonly dir: 'push' | 'pop' | null; readonly key: string }> = [];
  const Probe = () => {
    seen.push({ dir: useDrillDirection(), key: useDrillTargetKey() });
    return null;
  };
  window.history.replaceState(null, '', '#/p/p1/work');
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(createElement(Probe)));
  expect(seen.at(-1)).toEqual({ dir: null, key: '||||' });

  act(() => navigate('#/p/p1/work?milestone=m1'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: 'm1||||' });
  act(() => navigate('#/p/p1/work?milestone=m2'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: 'm2||||' });
  act(() => navigate('#/p/p1/work?milestone=m2&filter=open'));
  expect(seen.at(-1)).toEqual({ dir: null, key: 'm2||||' });
  act(() => navigate('#/p/p1/work?milestone=m2&slice=s1'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: 'm2|s1|||' });
  act(() => navigate('#/p/p1/work?milestone=m2&slice=s2'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: 'm2|s2|||' });
  act(() => navigate('#/p/p1/work?milestone=m2&slice=s2&filter=closed'));
  expect(seen.at(-1)).toEqual({ dir: null, key: 'm2|s2|||' });
  act(() => navigate('#/p/p1/work?milestone=m2'));
  expect(seen.at(-1)).toEqual({ dir: 'pop', key: 'm2||||' });
  act(() => navigate('#/p/p1/releases?release=r1'));
  expect(seen.at(-1)).toEqual({ dir: null, key: '||r1||' });
  act(() => navigate('#/p/p1/releases?release=r2'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: '||r2||' });
  act(() => navigate('#/p/p1/triggers'));
  expect(seen.at(-1)).toEqual({ dir: null, key: '||||' });
  act(() => navigate('#/p/p1/triggers?trigger=t1'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: '|||t1|' });
  act(() => navigate('#/p/p1/triggers?trigger=t1&run=r1'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: '|||t1|r1' });
  act(() => navigate('#/p/p1/triggers?trigger=t1&run=r2'));
  expect(seen.at(-1)).toEqual({ dir: 'push', key: '|||t1|r2' });
  act(() => navigate('#/p/p1/triggers?trigger=t1'));
  expect(seen.at(-1)).toEqual({ dir: 'pop', key: '|||t1|' });
  act(() => navigate('#/p/p1/triggers'));
  expect(seen.at(-1)).toEqual({ dir: 'pop', key: '||||' });
  act(() => navigate('#/p/p1/work'));
  expect(seen.at(-1)).toEqual({ dir: null, key: '||||' });
  act(() => navigate('#/home'));
  expect(seen.at(-1)).toEqual({ dir: null, key: '' });
  act(() => root.unmount());
});
