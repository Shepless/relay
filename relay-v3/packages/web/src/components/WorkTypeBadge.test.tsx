import { sliceStatusOf, type SliceHold } from '@relay-v3/contract';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { SLICE_STATUS_DOT, SliceStatusBadge, statusCueOf, workTypeOf } from './WorkTypeBadge';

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

test('every slice status reads by its one label in a calm colour, and only a slice being built pulses', () => {
  const hold = (code: SliceHold['code']): SliceHold => ({ code, reason: code, since: 0 });
  const statuses = [
    sliceStatusOf({ state: 'planned', hold: null }),
    sliceStatusOf({ state: 'queued', hold: null }),
    sliceStatusOf({ state: 'active', hold: null }),
    sliceStatusOf({ state: 'active', hold: null, nextRetryAt: 5 }),
    sliceStatusOf({ state: 'active', hold: hold('merge_failed') }),
    sliceStatusOf({ state: 'active', hold: hold('quota') }),
    sliceStatusOf({ state: 'active', hold: hold('stopped') }),
    sliceStatusOf({ state: 'completed', hold: null }),
    sliceStatusOf({ state: 'released', hold: null }),
  ];
  // every kind once, so a kind added to the contract without a cue here fails
  expect(new Set(statuses.map((status) => status.kind)).size).toBe(Object.keys(SLICE_STATUS_DOT).length);
  expect(statuses.map((status) => { const { word, variant } = statusCueOf(status); return `${status.kind}:${word}:${variant}`; })).toEqual([
    'planned:Planned:outline', 'queued:Queued:info', 'building:Running:highlight', 'retrying:Retrying:secondary', 'waiting_owner:Merge failed:warning',
    'held:Waiting for quota:secondary', 'stopped:Stopped:secondary', 'merged:Merged:success', 'released:Released:success',
  ]);
  expect(statuses.filter((status) => statusCueOf(status).dot.includes('animate-pulse')).map((status) => status.kind)).toEqual(['building']);
  expect(renderToStaticMarkup(<SliceStatusBadge status={statuses[6]!} />)).toMatch(/class="[^"]*bg-secondary[^"]*">Stopped</);
});
