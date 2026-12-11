import { sliceStatusOf, type SliceHold } from '@relay-v3/contract';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { MILESTONE_STATUS_STYLE, SliceStatusBadge, StatusBadge } from './status-badge';
import { SLICE_STATUS_STYLE, SliceStatusDot, STATUS_WASH, StatusDot, type StatusTone } from './status-dot';
import { WORK_WASH, WorkTypeBadge, WorkTypeIcon, workTypeOf } from './work-type-badge';

const TONES = Object.keys(STATUS_WASH) as StatusTone[];
const classOf = (markup: string) => markup.match(/class="([^"]*)"/)?.[1] ?? '';
const dotClass = (tone: StatusTone) => classOf(renderToStaticMarkup(<StatusDot tone={tone} />));
const shapeOf = (classes: string) => ['rotate-45', 'rounded-full', 'rounded-[2px]'].find((shape) => classes.includes(shape));

// Eleven tones, five colours: grey for not moving, blue in motion, amber waiting on you, red broke, green done, teal shipped.
const SIGNAL: Readonly<Record<StatusTone, string>> = {
  planned: 'muted-foreground', queued: 'muted-foreground', held: 'muted-foreground', archived: 'muted-foreground',
  building: 'info', retrying: 'info', review: 'info', needs_user: 'warning', failed: 'destructive', completed: 'success', released: 'released',
};

test('every tone draws in its one signal colour, only building moves and only with motion allowed, and shape is a second cue', () => {
  for (const tone of TONES) {
    expect(dotClass(tone), tone).toContain(`-${SIGNAL[tone]}`);
    expect(STATUS_WASH[tone].split(' '), tone).toEqual([`bg-${SIGNAL[tone]}/12`, `text-${SIGNAL[tone]}`]);
  }
  expect(TONES.filter((tone) => dotClass(tone).includes('animate-pulse'))).toEqual(['building']);
  expect(dotClass('building')).toContain('motion-safe:animate-pulse');
  // released reads apart from completed by its halo, not by colour alone
  expect(shapeOf(dotClass('released'))).toBe(shapeOf(dotClass('completed')));
  expect(dotClass('released')).toContain('ring-released/35');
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

test('a workflow reads by its slug when built in, by its title and kind when custom, each type with its own icon', () => {
  const read = (type: Parameters<typeof workTypeOf>[0]) => { const { word, tone, icon } = workTypeOf(type); return `${word}:${tone}:${icon.displayName}`; };
  expect(['feature', 'bugfix', 'docs', 'revert', 'release', 'research'].map((slug) => read({ slug }))).toEqual([
    'Feature:feature:Sparkles', 'Bug fix:bugfix:Bug', 'Docs:docs:BookOpen', 'Revert:revert:Undo2',
    'Release:release:Rocket', 'Research:spike:FlaskConical',
  ]);
  expect([
    read({ slug: 'hotfix', kind: 'delivery', title: 'Hotfix' }),
    read({ slug: 'deep-dive', kind: 'thinking', title: 'Deep dive' }),
    read({ slug: 'ship', kind: 'release', title: 'Ship it' }),
    read({ slug: 'unknown' }),
    read({ slug: 'constructor' }), // never an inherited key
  ]).toEqual(['Hotfix:feature:Workflow', 'Deep dive:spike:Workflow', 'Ship it:release:Workflow', 'unknown:custom:Workflow', 'constructor:custom:Workflow']);
  for (const [tone, wash] of Object.entries(WORK_WASH)) expect(wash, tone).toBe('bg-secondary text-muted-foreground');
});

test('a work-type icon and badge draw every size, custom workflows the same as built-ins', () => {
  for (const slug of ['feature', 'my-flow']) {
    const icons = (['xs', 'sm', 'md'] as const).map((size) => renderToStaticMarkup(<WorkTypeIcon slug={slug} kind="delivery" title="My flow" size={size} />));
    expect(icons.map((icon) => /size-\d(\.5)? /.exec(classOf(icon))?.[0].trim()), slug).toEqual(['size-4', 'size-5', 'size-6']);
    expect(icons.every((icon) => icon.includes('role="img"') && classOf(icon).includes('bg-secondary')), slug).toBe(true);
    const badges = (['xs', 'sm', 'md'] as const).map((size) => renderToStaticMarkup(<WorkTypeBadge slug={slug} kind="delivery" title="My flow" size={size} />));
    expect(badges.map((badge) => classOf(badge).match(/text-(\[10px\]|xs|sm)/)?.[1]), slug).toEqual(['[10px]', 'xs', 'sm']);
    expect(badges.map((badge) => badge.includes('<svg') && classOf(badge).replaceAll('&amp;', '&').replaceAll('&gt;', '>').match(/\[&>svg\]:size-[\d.]+/)?.[0]), slug).toEqual(['[&>svg]:size-2.5', '[&>svg]:size-3', '[&>svg]:size-3.5']);
  }
  expect(renderToStaticMarkup(<WorkTypeIcon slug="my-flow" title="My flow" />)).toContain('lucide-workflow');
});
