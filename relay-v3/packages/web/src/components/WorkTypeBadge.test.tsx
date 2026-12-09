import { expect, test } from 'vitest';
import { workTypeOf } from './WorkTypeBadge';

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
