import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { SliceStateBadge, sliceStateOf, workTypeOf } from './WorkTypeBadge';

test('a workflow reads by its slug when built in, by its title and kind when custom', () => {
  const read = (type: Parameters<typeof workTypeOf>[0]) => { const { word, variant } = workTypeOf(type); return `${word}:${variant}`; };
  expect(['feature', 'bugfix', 'docs', 'revert', 'spike', 'release'].map((slug) => read({ slug }))).toEqual([
    'Feature:highlight', 'Bug fix:destructive', 'Docs:info', 'Revert:warning', 'Spike:secondary', 'Release:success',
  ]);
  expect(['research', 'architecture', 'ui_design', 'security_audit'].map((slug) => read({ slug }))).toEqual([
    'Research:secondary', 'Architecture:secondary', 'UI Design:secondary', 'Security Audit:secondary',
  ]);
  expect([
    read({ slug: 'hotfix', kind: 'delivery', title: 'Hotfix' }),
    read({ slug: 'deep-dive', kind: 'thinking', title: 'Deep dive' }),
    read({ slug: 'ship', kind: 'release', title: 'Ship it' }),
    read({ slug: 'unknown' }),
    read({ slug: 'constructor' }), // never an inherited key
  ]).toEqual(['Hotfix:highlight', 'Deep dive:secondary', 'Ship it:success', 'unknown:outline', 'constructor:outline']);
});

test('a slice reads by its state, its gate and owner holds first, then system holds', () => {
  const read = (state: Parameters<typeof sliceStateOf>[0]['state'], holdKind: Parameters<typeof sliceStateOf>[0]['holdKind'] = null) => {
    const { word, variant } = sliceStateOf({ state, holdKind });
    return `${word}:${variant}`;
  };
  expect([read('planned'), read('queued'), read('active'), read('awaiting_gate'), read('completed'), read('released')]).toEqual([
    'Planned:outline', 'Queued:info', 'Running:highlight', 'At gate:warning', 'Merged:success', 'Released:success',
  ]);
  expect([read('awaiting_gate', 'owner'), read('active', 'owner'), read('active', 'stopped'), read('queued', 'usage'), read('awaiting_gate', 'baseline')]).toEqual([
    'At gate:warning', 'Needs you:warning', 'Stopped:secondary', 'Stopped:secondary', 'Stopped:secondary',
  ]);
  // the badge shows that word in that variant's tint
  expect(renderToStaticMarkup(<SliceStateBadge state="active" holdKind="owner" />)).toMatch(/class="[^"]*bg-warning\/12[^"]*">Needs you</);
});
