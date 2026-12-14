// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { homeHref, navigate, parseHash, PROJECT_NAV, projectHref, SETTINGS_NAV, settingsHref, settingsRootHref, useLocation, workHref, type AppLocation } from './nav';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = '';
  window.history.replaceState(null, '', '#');
});

/** A location as plain data: its kind, place, parameters and canonical spelling. */
const plain = (location: AppLocation) => ({ ...location, params: location.params.toString() });

test('canonical hashes parse to their place with no canonical rewrite', () => {
  expect(plain(parseHash('#/home'))).toEqual({ kind: 'home', params: '' });
  expect(plain(parseHash('#/home?add=1'))).toEqual({ kind: 'home', params: 'add=1' });
  expect(plain(parseHash('#/p/p1/work?tab=board'))).toEqual({ kind: 'project', projectId: 'p1', screen: 'work', params: 'tab=board' });
  expect(plain(parseHash('#/p/a%2Fb/documents'))).toEqual({ kind: 'project', projectId: 'a/b', screen: 'documents', params: '' });
  expect(plain(parseHash('#/settings/workflows?from=p1'))).toEqual({ kind: 'settings', section: 'workflows', fromProjectId: 'p1', params: 'from=p1' });
  expect(plain(parseHash('#/settings?from=p1'))).toEqual({ kind: 'settings', section: null, fromProjectId: 'p1', params: 'from=p1' });
  expect(plain(parseHash('#/settings/server'))).toEqual({ kind: 'settings', section: 'server', fromProjectId: null, params: '' });
});

test('aliases and partial hashes resolve to their place and name the canonical hash to replace them with', () => {
  const canonical = (hash: string) => parseHash(hash).kind !== 'legacyProject' ? (parseHash(hash) as { canonical?: string }).canonical : 'legacy';
  expect(['', '#/', '#/nowhere', '#/home/extra', '#/p'].map(canonical)).toEqual(Array(5).fill('#/home'));
  expect(canonical('#/p/p1')).toBe('#/p/p1/lead');
  expect(canonical('#/p/p1/')).toBe('#/p/p1/lead');
  expect(canonical('#/p/p1/knowledge')).toBe('#/p/p1/documents');
  expect(canonical('#/p/p1/project-settings')).toBe('#/p/p1/settings');
  expect(canonical('#/p/p1/work?tab=releases&x=1')).toBe('#/p/p1/releases?x=1');
  expect(canonical('#/settings')).toBeUndefined();
  expect(canonical('#/settings?from=p1')).toBeUndefined();
  expect(canonical('#/settings/nope?from=p1')).toBe('#/settings/general?from=p1');
  expect(canonical('#/system-settings')).toBe('#/settings/general');
  expect(['subscriptions', 'workflows'].map((name) => canonical(`#/${name}`))).toEqual(['#/settings/subscriptions', '#/settings/workflows']);
  // Integrations became Connections; its old spellings keep ?from= and land on the new one.
  expect(['#/integrations', '#/settings/integrations', '#/settings/integrations?from=p1'].map(canonical)).toEqual(
    ['#/settings/connections', '#/settings/connections', '#/settings/connections?from=p1'],
  );
  expect(canonical('#/settings/connections')).toBeUndefined();
  // The retired Agents screen lives on as Workflows, keeping ?from=.
  expect(['#/agents', '#/settings/agents'].flatMap((hash) => [canonical(hash), canonical(`${hash}?from=p1`)])).toEqual(
    ['#/settings/workflows', '#/settings/workflows?from=p1', '#/settings/workflows', '#/settings/workflows?from=p1'],
  );
  expect(SETTINGS_NAV.map((item) => item.label)).toEqual(['General', 'Subscriptions', 'Connections', 'Workflows', 'Server & Updates']);
});

test('the project pages fall into three consecutive sidebar groups', () => {
  expect(PROJECT_NAV.map((item) => item.group)).toEqual([0, 0, 0, 0, 1, 1, 1, 2]);
});

test('old project-less pages parse as legacy, their alias resolved and their parameters kept', () => {
  expect(plain(parseHash('#/lead'))).toEqual({ kind: 'legacyProject', screen: 'lead', params: '' });
  expect(plain(parseHash('#/knowledge'))).toEqual({ kind: 'legacyProject', screen: 'documents', params: '' });
  expect(plain(parseHash('#/project-settings'))).toEqual({ kind: 'legacyProject', screen: 'settings', params: '' });
  expect(plain(parseHash('#/work?tab=releases'))).toEqual({ kind: 'legacyProject', screen: 'releases', params: '' });
  expect(plain(parseHash('#/work?tab=roadmap&hl=s1'))).toEqual({ kind: 'legacyProject', screen: 'work', params: 'tab=roadmap&hl=s1' });
});

test('links spell canonical hashes, settings carrying the project they were opened from', () => {
  expect(homeHref()).toBe('#/home');
  expect(homeHref({ add: '1', skip: undefined })).toBe('#/home?add=1');
  expect(projectHref('a/b', 'work', { tab: 'board' })).toBe('#/p/a%2Fb/work?tab=board');
  expect(settingsHref('workflows', 'p1')).toBe('#/settings/workflows?from=p1');
  expect(settingsHref('general', null)).toBe('#/settings/general');
  expect(settingsRootHref('p1')).toBe('#/settings?from=p1');
  expect(settingsRootHref()).toBe('#/settings');
  const href = workHref({ sliceIds: [], milestoneIds: ['m1' as never] }, 'p1');
  expect(href).toBe('#/p/p1/work?tab=roadmap&milestone=m1&hlm=m1');
  expect(plain(parseHash(href))).toMatchObject({ kind: 'project', projectId: 'p1', screen: 'work' });
  for (const each of [homeHref({ add: '1' }), projectHref('p1', 'lead'), settingsHref('workflows', 'p1')]) expect(parseHash(each)).not.toHaveProperty('canonical');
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
    window.history.replaceState(null, '', '#/settings/workflows');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(seen.at(-1)).toBe('settings');
  act(() => {
    window.history.replaceState(null, '', '#/p/p2/triggers');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  expect(seen.at(-1)).toBe('p2/triggers');
  act(() => root.unmount());
});
