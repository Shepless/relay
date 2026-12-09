import { sliceStatusOf, type SliceHold } from '@relay-v3/contract';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { MILESTONE_STATUS_STYLE, SliceStatusBadge, StatusBadge } from './status-badge';
import { SLICE_STATUS_STYLE, SliceStatusDot, STATUS_WASH, StatusDot, type StatusTone } from './status-dot';

const TONES = Object.keys(STATUS_WASH) as StatusTone[];
const classOf = (markup: string) => markup.match(/class="([^"]*)"/)?.[1] ?? '';
const dotClass = (tone: StatusTone) => classOf(renderToStaticMarkup(<StatusDot tone={tone} />));
const shapeOf = (classes: string) => ['rotate-45', 'rounded-full', 'rounded-[2px]'].find((shape) => classes.includes(shape));

test('every tone draws in its own colour, only building moves and only with motion allowed, and shape is a second cue', () => {
  for (const tone of TONES) {
    const token = tone.replace('_', '-');
    expect(dotClass(tone), tone).toContain(`status-${token}`);
    expect(STATUS_WASH[tone].split(' '), tone).toEqual([`bg-status-${token}/12`, `text-status-${token}`]);
  }
  expect(TONES.filter((tone) => dotClass(tone).includes('animate-pulse'))).toEqual(['building']);
  expect(dotClass('building')).toContain('motion-safe:animate-pulse');
  // released reads apart from completed by its halo, not by colour alone
  expect(shapeOf(dotClass('released'))).toBe(shapeOf(dotClass('completed')));
  expect(dotClass('released')).toContain('ring-status-released/35');
  expect(new Set(TONES.map((tone) => shapeOf(dotClass(tone)))).size).toBe(3);
});

test('a dot is decoration beside words, and an image with its label when it stands alone', () => {
  expect(renderToStaticMarkup(<StatusDot tone="queued" />)).toContain('aria-hidden="true"');
  const labelled = renderToStaticMarkup(<StatusDot tone="building" size="xs" label="Running" />);
  expect(labelled).toContain('role="img"');
  expect(labelled).toContain('aria-label="Running"');
  expect(classOf(labelled)).toContain('size-1.5');
});

test('every slice status from sliceStatusOf gets its own tone and its one label', () => {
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
  // every kind once, so a kind added to the contract without a tone here fails
  expect(new Set(statuses.map((status) => status.kind)).size).toBe(Object.keys(SLICE_STATUS_STYLE).length);
  expect(new Set(Object.values(SLICE_STATUS_STYLE)).size).toBe(statuses.length);
  const badges = statuses.map((status) => renderToStaticMarkup(<SliceStatusBadge status={status} size="xs" />));
  expect(badges.map((badge) => `${/data-tone="([^"]+)"/.exec(badge)?.[1]}:${/>([^<]*)<\/span>$/.exec(badge)?.[1]}`)).toEqual([
    'planned:Planned', 'queued:Queued', 'building:Running', 'retrying:Retrying', 'needs_user:Merge failed',
    'held:Waiting for quota', 'archived:Stopped', 'completed:Merged', 'released:Released',
  ]);
  expect(classOf(badges[8]!)).toContain('text-[10px]');
  expect(renderToStaticMarkup(<SliceStatusDot kind="released" />)).toContain('data-tone="released"');
});

test('a badge can lead with its dot and take the pill shape; a milestone reads in the lifecycle tones', () => {
  const badge = renderToStaticMarkup(<StatusBadge tone="retrying" shape="pill" dot>Reconnecting</StatusBadge>);
  expect(classOf(badge)).toContain('rounded-full');
  expect(badge).toContain('data-slot="status-dot"');
  expect(Object.values(MILESTONE_STATUS_STYLE).map(({ word, tone }) => `${word}:${tone}`)).toEqual(['Scoped:planned', 'Active:building', 'Shipped:released']);
});
