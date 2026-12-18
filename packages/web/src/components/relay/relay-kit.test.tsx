// @vitest-environment jsdom
import { sliceStatusOf } from '@relay-v3/contract';
import { act, type ReactNode, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { HeaderSlotOutlet, HeaderSlotProvider, RightRailSlotOutlet, useRightRailSlot } from '../../layouts/header-slot';
import { cn } from '../../ui/cn';
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover';
import { BELOW_MD } from '../../ui/use-media-query';
import { Badge, Monogram } from './Badge';
import { Button, ButtonGroup, IconButton } from './Button';
import { Banner, Callout, Chip, ContextSwitcher, GroupLabel, Pills, Section, Skeleton, Stat, StatGrid, TextLink } from './Extras';
import { Checkbox, Field, Input, Progress, Select, Switch, Textarea } from './Form';
import { FullScreenStage } from './FullScreenStage';
import { Icon } from './Icon';
import { ICONS } from './icons';
import { Column, Divider, Grid, Row, Spacer, Text } from './Layout';
import { ActionMenu, Menu } from './Menu';
import { DrillPage, MobileBody, MobileFooter, PickerTitle, PickRow } from './Mobile';
import { S1StepTrack } from '../StepTrack';
import { Card, EmptyState, IconTile, Panel, PanelRow, SettingRow, StatusRow } from './Panel';
import { SegmentedControl } from './SegmentedControl';
import { VIEWPORT_WIDTHS, ViewportSwitch } from './ViewportSwitch';
import { NavDrawer, NavRail, PageHeader, Toolbar, TopBar } from './Shell';
import {
  MILESTONE_STATUS_TONE, SLICE_STATUS_TONE, SliceStatusBadge, SliceStatusDot, SliceStatusIcon, STEP_STATUS_TONE, StatusBadge, StatusDot, StatusIcon,
  workTypeFromSlug, WorkTypeLabel, type StatusTone,
} from './Status';
import { Tabs } from './Tabs';
import { AppShell, CanvasPage, DrillBar, MasterDetail, Page, Rail, RailItem, RailLabel, Sheet, WorkspaceSplit } from './Templates';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }); // Radix's switch, checkbox and select measure what they sit in

const roots: Root[] = [];
const unmountAll = () => act(() => roots.splice(0).forEach((root) => root.unmount()));

afterEach(() => {
  unmountAll();
  document.body.innerHTML = '';
  delete (window as { matchMedia?: unknown }).matchMedia;
  window.location.hash = '';
});

function mount(node: ReactNode) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(node));
  return host;
}

/** A phone: the one media query the kit asks, `BELOW_MD`, matches. */
const stubPhone = () => {
  (window as { matchMedia?: unknown }).matchMedia = (query: string) => ({ matches: query === BELOW_MD, addEventListener() {}, removeEventListener() {} });
};

const click = (element: Element | null | undefined) => act(() => void element?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
const press = (element: Element | null | undefined, key: string) => act(() => void element?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
const classOf = (node: ReactNode) => renderToStaticMarkup(node).match(/class="([^"]*)"/)?.[1] ?? '';
const all = (scope: ParentNode, selector: string) => Array.from(scope.querySelectorAll<HTMLElement>(selector));
const one = (scope: ParentNode, selector: string) => scope.querySelector<HTMLElement>(selector) as HTMLElement;
const glyphOf = (scope: ParentNode) => one(scope, 'svg').getAttribute('class')?.match(/lucide-[a-z0-9-]+/)?.[0];

const TONES: StatusTone[] = ['planned', 'queued', 'held', 'archived', 'building', 'retrying', 'review', 'needs_user', 'failed', 'completed', 'released'];

test('icons exclude the removed Github, and each Icon size is also a size class so a button never resizes it', () => {
  expect(Object.keys(ICONS)).not.toContain('github');
  const host = mount(<>{([12, 14, 16, 18, 20] as const).map((size) => <Icon key={size} name="plus" size={size} />)}</>);
  expect(all(host, 'svg').map((svg) => [svg.getAttribute('width'), /size-(\[18px\]|[\d.]+)/.exec(svg.getAttribute('class') ?? '')?.[0]])).toEqual([
    ['12', 'size-3'], ['14', 'size-3.5'], ['16', 'size-4'], ['18', 'size-[18px]'], ['20', 'size-5'],
  ]);
  expect(cn('md:w-3/4 md:max-w-md', 'md:w-sheet-lg md:max-w-sheet-lg')).toBe('md:w-sheet-lg md:max-w-sheet-lg'); // the named widths override what a primitive sets
});

test('ViewportSwitch offers Desktop, Tablet and Mobile by name, lights the chosen one and reports a new mode, at the widths the frames use', () => {
  expect(VIEWPORT_WIDTHS).toEqual({ desktop: null, tablet: 768, mobile: 390 });
  const changed = vi.fn();
  const host = mount(<ViewportSwitch value="tablet" onValueChange={changed} />);
  expect(host.querySelector('[aria-label="Width"]')?.getAttribute('data-slot')).toBe('toggle-group');
  const modes = all(host, '[role="radio"]');
  expect(modes.map((mode) => [mode.textContent, mode.getAttribute('data-state')])).toEqual([['Desktop', 'off'], ['Tablet', 'on'], ['Mobile', 'off']]);
  click(modes[2]);
  click(modes[1]); // the lit one again is no change
  expect(changed.mock.calls).toEqual([['mobile']]);
});

test('all 11 status tones have their own glyph, and slice status wrappers follow sliceStatusOf', () => {
  const host = mount(<>{TONES.map((tone) => <StatusIcon key={tone} tone={tone} animate={false} />)}</>);
  expect(new Set(all(host, 'span[data-tone]').map(glyphOf)).size).toBe(11);
  expect(all(host, 'span[data-tone]').map((icon) => icon.className.match(/text-(muted-foreground|info|warning|destructive|success|released)/)?.[1])).toEqual([
    'muted-foreground', 'muted-foreground', 'muted-foreground', 'muted-foreground', 'info', 'info', 'info', 'warning', 'destructive', 'success', 'released',
  ]);
  expect(classOf(<StatusIcon tone="building" />)).toContain('inline-flex');
  expect(renderToStaticMarkup(<StatusIcon tone="building" />)).toContain('motion-safe:animate-spin');
  expect(renderToStaticMarkup(<StatusIcon tone="building" animate={false} />)).not.toContain('animate-spin');

  const badge = mount(<><StatusBadge tone="needs_user">Needs you</StatusBadge><StatusBadge tone="failed" icon={false}>Failed</StatusBadge></>);
  expect(all(badge, '[data-tone]').map((each) => [each.textContent, each.querySelector('svg') !== null])).toEqual([['Needs you', true], ['Failed', false]]);
  expect(one(mount(<StatusDot tone="review" />), 'span').getAttribute('aria-hidden')).toBe('true');

  const warning = one(mount(<StatusDot tone="warning" label="A step needs a model" />), '[role="img"]');
  expect([warning.getAttribute('aria-hidden'), warning.getAttribute('aria-label'), warning.classList.contains('text-warning')]).toEqual([null, 'A step needs a model', true]);

  const slices = [
    sliceStatusOf({ state: 'planned', hold: null }),
    sliceStatusOf({ state: 'active', hold: null }),
    sliceStatusOf({ state: 'active', hold: null, nextRetryAt: 5 }),
    sliceStatusOf({ state: 'active', hold: { code: 'owner_requested', reason: 'why', since: 1 } }),
    sliceStatusOf({ state: 'completed', hold: null }),
    sliceStatusOf({ state: 'released', hold: null }),
  ];
  const wrapped = mount(<>{slices.map((status) => <div key={status.label}><SliceStatusBadge status={status} /><SliceStatusIcon status={status} /><SliceStatusDot status={status} /></div>)}</>);
  expect(all(wrapped, ':scope > div').map((each) => [each.textContent, ...all(each, '[data-tone]').map((part) => part.getAttribute('data-tone'))])).toEqual([
    ['Planned', 'planned', 'planned', 'planned'], ['Running', 'building', 'building', 'building'], ['Retrying', 'retrying', 'retrying', 'retrying'],
    ['Needs you', 'needs_user', 'needs_user', 'needs_user'], ['Merged', 'completed', 'completed', 'completed'], ['Released', 'released', 'released', 'released'],
  ]);
  expect(Object.values(SLICE_STATUS_TONE)).toEqual(['planned', 'queued', 'building', 'retrying', 'needs_user', 'held', 'archived', 'completed', 'released']);
  expect(MILESTONE_STATUS_TONE.shipped).toEqual({ word: 'Shipped', tone: 'released' });
  expect(STEP_STATUS_TONE.waiting).toBe('needs_user');
});

test('work types: built-in slugs and templates by kind, every custom workflow as custom, an inherited key never read', () => {
  expect(['feature', 'bugfix', 'docs', 'revert', 'release', 'research', 'architecture', 'ui_design', 'hotfix', 'constructor'].map(workTypeFromSlug)).toEqual([
    'feature', 'bugfix', 'docs', 'revert', 'release', 'spike', 'spike', 'spike', 'custom', 'custom',
  ]);
});

test('work labels use neutral line icons and preserve custom names', () => {
  const cases = [
    ['feature', 'Feature', 'sparkles'], ['bugfix', 'Bug fix', 'bug'], ['docs', 'Docs', 'book-open'],
    ['revert', 'Revert', 'rotate-ccw'], ['spike', 'Research', 'binoculars'],
    ['release', 'Release', 'rocket'], ['custom', 'Hotfix', 'workflow'],
  ] as const;
  for (const [type, label, name] of cases) {
    const host = mount(type === 'custom' ? <WorkTypeLabel type={type} label={label} /> : <WorkTypeLabel type={type} />);
    const row = one(host, '[data-work-type]');
    expect(row.textContent).toBe(label);
    expect(row.classList.contains('text-muted-foreground')).toBe(true);
    const svg = one(row, 'svg');
    expect(svg.getAttribute('fill')).toBe('none');
    expect(svg.getAttribute('stroke-width')).toBe('1.75');
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.classList.contains(`lucide-${name}`)).toBe(true);
  }
});

test('no kit control submits its enclosing form, unless it says type="submit"', () => {
  const submitted = vi.fn();
  const host = mount(
    <form onSubmit={(event) => (event.preventDefault(), submitted())}>
      <Button>Plain</Button>
      <Button loading icon="plus" iconRight="x">Busy</Button>
      <IconButton icon="plus" label="Icon" />
      <NavRail groups={[[{ id: 'a', label: 'A', icon: 'house' }]]} activeId="b" />
      <TopBar leading={<span />}><span /></TopBar>
      <Tabs items={[{ value: 'a', label: 'A' }]} value="a" />
      <SegmentedControl items={[{ value: 'a', label: 'A' }]} value="a" />
      <Pills items={[{ value: 'a', label: 'A' }]} value="a" />
      <Chip onRemove={() => undefined}>file</Chip>
      <TextLink>Go</TextLink>
      <ContextSwitcher label="Home" />
      <PickRow>Row</PickRow>
      <PickerTitle>Title</PickerTitle>
      <DrillBar backLabel="List" />
      <Switch checked={false} aria-label="Switch" />
      <Checkbox checked={false}>Box</Checkbox>
      <Select value="a" options={[{ value: 'a', label: 'A' }]} aria-label="Select" />
      <ActionMenu label="Actions" items={[]} />
      <Button type="submit">Send</Button>
    </form>,
  );
  const buttons = all(host, 'button') as HTMLButtonElement[];
  expect(buttons.length).toBeGreaterThanOrEqual(18);
  const submit = buttons.pop() as HTMLButtonElement;
  for (const button of buttons) {
    expect(button.type, button.outerHTML.slice(0, 80)).toBe('button');
    click(button);
  }
  expect(submitted).not.toHaveBeenCalled();
  click(submit);
  expect(submitted).toHaveBeenCalledOnce();
});

test('the project menu opens start-aligned with a frosted surface and opaque fallback', () => {
  mount(
    <Popover defaultOpen>
      <PopoverTrigger>Projects</PopoverTrigger>
      <PopoverContent variant="menu">Home</PopoverContent>
    </Popover>,
  );
  const menu = one(document, '[data-slot="popover-content"]');
  expect(menu.dataset.align).toBe('start');
  expect(menu.className.split(' ')).toEqual(expect.arrayContaining(['bg-popover', 'supports-[backdrop-filter]:bg-popover/90', 'backdrop-blur-md', 'rounded-lg', 'border-glass-edge', 'overflow-y-auto']));
});

test('toolbar actions share the same pill chrome with a square target for icons', () => {
  const host = mount(<><Button variant="toolbar" shortcut="⌘K">Search</Button><IconButton variant="toolbar" icon="plus" label="Add" /></>);
  const buttons = all(host, 'button');
  for (const button of buttons) {
    expect(button.className.split(' ')).toEqual(expect.arrayContaining(['rounded-full', 'border-raised-edge', 'bg-edge', 'hover:bg-glass-edge', 'cursor-pointer']));
  }
  expect(all(host, 'kbd').map((key) => key.textContent)).toEqual(['⌘', 'K']);
  expect(buttons[1]?.classList.contains('size-8')).toBe(true);
});

test('Button covers its variants, a busy state that keeps the label, block width and a stretched ButtonGroup', () => {
  const host = mount(
    <ButtonGroup stretch>
      <Button variant="primary" size="touch" icon="plus">Add</Button>
      <Button loading block>Saving</Button>
      <Button disabled>Off</Button>
      <IconButton icon="ellipsis" label="Slice actions" size="touch" />
    </ButtonGroup>,
  );
  const [add, saving, off, more] = all(host, 'button') as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement, HTMLButtonElement];
  expect([add.className.includes('h-11'), add.className.includes('bg-primary')]).toEqual([true, true]);
  expect([saving.disabled, saving.getAttribute('aria-busy'), saving.textContent, glyphOf(saving), saving.className.includes('w-full')]).toEqual([true, 'true', 'Saving', 'lucide-loader-circle', true]);
  expect(off.disabled).toBe(true);
  expect([more.getAttribute('aria-label'), more.title, more.className.includes('size-11')]).toEqual(['Slice actions', 'Slice actions', true]);
  expect(host.firstElementChild?.className).toContain('[&>button]:flex-1');
  expect(host.querySelector('svg')?.getAttribute('class')).toContain('size-[18px]'); // the button's own svg rule does not resize a kit Icon
  expect(mount(<><Badge>Idle</Badge><Badge variant="outline">v3</Badge><Monogram name="relay" size="lg" /></>).textContent).toBe('Idlev3R');
});

test('Tabs, SegmentedControl, Switch, Checkbox, Select and Pills show only what they are given, report a change, and keep their value until the parent changes it', () => {
  const tabs = vi.fn();
  const segments = vi.fn();
  const toggled = vi.fn();
  const pills = vi.fn();
  const host = mount(
    <>
      <Tabs items={[{ value: 'a', label: 'One', count: 3 }, { value: 'b', label: 'Two' }]} value="a" onValueChange={tabs} variant="row" />
      <SegmentedControl items={[{ value: 'a', label: 'Day', count: 2 }, { value: 'b', label: 'Week' }]} value="a" onValueChange={segments} aria-label="Range" size="touch" />
      <Switch checked touch aria-label="Notify" onCheckedChange={toggled} />
      <Checkbox checked={false} onCheckedChange={toggled}>Agree</Checkbox>
      <Select value="b" options={[{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }]} size="touch" aria-label="Pick" />
      <Select value="Only" size="sm" aria-label="Fixed" />
      <Pills items={[{ value: 'a', label: 'Open', count: 1 }, { value: 'b', label: 'Done', leading: <StatusDot tone="completed" /> }]} value="a" onValueChange={pills} aria-label="Lane" />
    </>,
  );
  const [one, two] = all(host, '[role="tab"]') as [HTMLElement, HTMLElement];
  expect([one.textContent, one.getAttribute('aria-selected'), two.getAttribute('aria-selected')]).toEqual(['One3', 'true', 'false']);
  act(() => void two.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })));
  expect(tabs).toHaveBeenCalledWith('b');
  expect(one.getAttribute('aria-selected')).toBe('true'); // the parent did not move it, so it did not move
  vi.useFakeTimers(); // Radix moves focus on a timer after an arrow key
  act(() => one.focus());
  press(one, 'ArrowRight'); // Radix: the arrow keys move between tabs
  act(() => void vi.runAllTimers());
  vi.useRealTimers();
  expect(document.activeElement).toBe(two);

  const [day, week] = all(host, '[role="radio"][data-state]') as [HTMLElement, HTMLElement];
  expect([day.getAttribute('data-state'), week.getAttribute('data-state')]).toEqual(['on', 'off']);
  click(week);
  click(day); // the lit one again is no change
  expect(segments.mock.calls).toEqual([['b']]);
  expect(day.getAttribute('data-state')).toBe('on');

  const [notify, agree] = all(host, '[role="switch"], [role="checkbox"]') as [HTMLElement, HTMLElement];
  click(notify);
  click(agree);
  expect(toggled.mock.calls).toEqual([[false], [true]]);
  expect([notify.getAttribute('aria-checked'), agree.getAttribute('aria-checked')]).toEqual(['true', 'false']);
  expect(notify.className).toContain('scale-125');

  const [pick, fixed] = all(host, '[role="combobox"]') as [HTMLElement, HTMLElement];
  expect([pick.textContent, pick.getAttribute('data-size'), pick.className.includes('data-[size=default]:h-11'), fixed.textContent, fixed.getAttribute('data-size')]).toEqual(['Beta', 'default', true, 'Only', 'sm']);

  const [open, done] = all(host, '[role="radiogroup"][aria-label="Lane"] [role="radio"]') as [HTMLElement, HTMLElement];
  click(done);
  expect(pills).toHaveBeenCalledWith('b');
  expect([open.getAttribute('aria-checked'), done.getAttribute('aria-checked')]).toEqual(['true', 'false']);
  expect([open.tabIndex, done.tabIndex]).toEqual([0, -1]);
  press(open, 'ArrowRight');
  expect(pills).toHaveBeenLastCalledWith('b');
  expect(document.activeElement).toBe(done);
  press(done, 'ArrowRight'); // wraps
  expect(pills).toHaveBeenLastCalledWith('a');
  press(open, 'End');
  expect(pills).toHaveBeenLastCalledWith('b');
  press(done, 'Home');
  expect(pills).toHaveBeenLastCalledWith('a');
  press(done, 'x'); // another key moves nothing
  expect(pills).toHaveBeenCalledTimes(5);
  expect(all(mount(<Pills items={[{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]} value="none" />), '[role="radio"]').map((pill) => pill.tabIndex)).toEqual([0, -1]); // none chosen: the first is the tab stop
});

test('Input keeps the 16px iOS-zoom text below md, sizes by height only, and Field, Textarea and Progress follow their props', () => {
  const field = (node: ReactNode) => all(mount(node), 'input')[0] as HTMLInputElement;
  expect(field(<Input size="touch" />).className).toMatch(/h-11.*px-3.*text-\[16px\].*md:text-\[15px\]|text-\[16px\].*h-11/);
  expect(field(<Input />).className).toContain('text-[16px]');
  expect(field(<Input size="sm" align="right" code invalid />).className).toEqual(expect.stringContaining('h-7'));
  expect(field(<Input size="sm" align="right" code invalid />).getAttribute('aria-invalid')).toBe('true');
  const iconField = mount(<Input icon="search" className="w-40" placeholder="Find" />);
  expect([iconField.firstElementChild?.className.includes('w-40'), one(iconField, 'input').className.includes('pl-8'), glyphOf(iconField)]).toEqual([true, true, 'lucide-search']);
  expect(one(mount(<Textarea code invalid />), 'textarea').className).toContain('font-mono');

  const hinted = mount(<Field label="Name" hint="Shown to you"><Input /></Field>);
  expect(hinted.textContent).toBe('NameShown to you');
  const failed = mount(<Field label="Name" hint="Shown to you" error="Required"><Input /></Field>);
  expect([failed.textContent, failed.querySelector('.text-destructive')?.textContent]).toEqual(['NameRequired', 'Required']);

  const bars = mount(<><Progress value={140} /><Progress value={-5} variant="meter" /><Progress value={85} variant="meter" /><Progress value={50} variant="meter" warnAt={40} /></>);
  expect(all(bars, '[role="progressbar"]').map((bar) => [bar.getAttribute('aria-valuenow'), (bar.firstElementChild as HTMLElement).className.match(/bg-(primary|info|warning)/)?.[1]])).toEqual([['100', 'primary'], ['0', 'info'], ['85', 'warning'], ['50', 'warning']]);
  const alerts = mount(<><Progress value={30} tone="warning" aria-label="Update progress" /><Progress value={30} variant="meter" tone="destructive" /></>);
  expect(all(alerts, '[role="progressbar"]').map((bar) => [bar.getAttribute('aria-label'), (bar.firstElementChild as HTMLElement).className.match(/bg-(info|warning|destructive)/)?.[1]])).toEqual([['Update progress', 'warning'], [null, 'destructive']]);
});

test('Layout primitives apply their spacing, alignment, type styles and tags', () => {
  const host = mount(
    <Column gap={4} align="start">
      <Row gap={3} justify="between" wrap align="baseline"><Spacer /><Divider /></Row>
      <Grid cols={4} gap={6}>x</Grid>
      <Text variant="overline" as="h2" truncate muted>Label</Text>
      <Text>Body</Text>
    </Column>,
  );
  const [column, row, grid] = [host.firstElementChild, host.querySelector('.gap-3'), host.querySelector('.grid')] as HTMLElement[];
  expect(column?.className).toEqual(expect.stringContaining('flex-col gap-4 items-start'));
  expect(row?.className).toEqual(expect.stringContaining('justify-between'));
  expect(row?.className).toEqual(expect.stringContaining('flex-wrap'));
  expect(grid?.className).toEqual(expect.stringContaining('lg:grid-cols-4 gap-6'));
  expect(host.querySelector('[role="separator"]')?.className).toContain('h-px');
  const heading = one(host, 'h2');
  expect(heading.className.split(' ')).toEqual(expect.arrayContaining(['relay-overline', 'text-muted-foreground', 'truncate']));
  expect(one(host, 'span.body').tagName).toBe('SPAN');
});

test('Menu and ActionMenu open with the keyboard, run a choice and list a destructive one in red', () => {
  const rename = vi.fn();
  const remove = vi.fn();
  mount(
    <Menu
      defaultOpen
      trigger={<Button>Open</Button>}
      items={[{ heading: 'Chat' }, { id: 'rename', label: 'Rename', icon: 'pen-line', shortcut: '⌘R', onSelect: rename }, 'separator', { id: 'delete', label: 'Delete…', destructive: true, onSelect: remove }, { id: 'off', label: 'Off', disabled: true }]}
    />,
  );
  const items = all(document.body, '[role="menuitem"]');
  expect(one(document.body, '[role="menu"]').className.split(' ')).toEqual(expect.arrayContaining(['bg-popover', 'supports-[backdrop-filter]:bg-popover/90', 'backdrop-blur-md', 'rounded-lg', 'border-glass-edge', 'shadow-glass']));
  expect(items[0]?.className.split(' ')).toEqual(expect.arrayContaining(['min-h-7', 'pointer-coarse:min-h-11']));
  expect(items.map((item) => [item.textContent, item.getAttribute('data-variant'), item.hasAttribute('data-disabled')])).toEqual([['Rename⌘R', 'default', false], ['Delete…', 'destructive', false], ['Off', 'default', true]]);
  expect(document.body.textContent).toContain('Chat');
  click(items[0]);
  expect(rename).toHaveBeenCalledOnce();
  const actions = mount(<ActionMenu label="Slice actions" items={[{ id: 'x', label: 'Go', shortcut: '⇧⌘D' }]} />);
  const trigger = one(actions, 'button');
  press(trigger, 'Enter');
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  expect(trigger.getAttribute('aria-label')).toBe('Slice actions');
  expect(all(document.body, '[role=menuitem] kbd').map((key) => key.textContent)).toEqual(['⇧', '⌘', 'D']);
});

test('Panel, rows, cards and states lay out their parts; a pressable row answers Enter and Space; a repeated step label keys cleanly', () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const opened = vi.fn();
  const host = mount(
    <>
      <Panel title="Milestones" count={3} actions={<Badge>x</Badge>} tone="attention"><PanelRow touch top onClick={opened}>Row</PanelRow><PanelRow>Plain</PanelRow></Panel>
      <Panel tone="failed"><Panel>Bare</Panel></Panel>
      <SettingRow label="Theme" description="Surface" control={<Button>Change</Button>} />
      <Card dashed>Add</Card>
      <Card>Info</Card>
      <IconTile icon="bug" tone="attention" size="lg" />
      <IconTile icon="bug" size="sm" />
      <S1StepTrack steps={[{ label: 'Build', state: 'done' }, { label: 'Review', state: 'active' }, { label: 'Review', state: 'pending' }, { label: 'Merge', state: 'needs_user' }, { label: 'Done', state: 'failed' }]} />
    </>,
  );
  expect(one(host, 'section > div').className).toContain('divide-hairline');
  const nested = one(host, '[data-slot="panel"] [data-slot="panel"]');
  expect(nested.className.split(' ')).toEqual(expect.arrayContaining(['rounded-lg', 'border-edge', 'bg-card', 'in-[[data-slot=panel]]:border-0']));
  expect(nested.className).toContain('in-[[data-slot=panel]]:bg-secondary');
  const panels = all(host, 'section');
  expect([panels[0]?.className.includes('border-warning/35'), panels[1]?.className.includes('border-destructive/35'), panels[0]?.querySelector('header')?.textContent]).toEqual([true, true, 'Milestones3x']);
  const row = one(host, '[role="button"]');
  expect([row.tabIndex, row.className.includes('min-h-13'), row.className.includes('items-start')]).toEqual([0, true, true]);
  press(row, 'Enter');
  press(row, ' ');
  press(row, 'a');
  expect(opened).toHaveBeenCalledTimes(2);
  expect(all(host, '[role="button"]')).toHaveLength(1); // a row with no click is no button
  expect(host.textContent).toContain('SurfaceChange');
  expect(all(host, 'article').map((card) => card.className.includes('border-dashed'))).toEqual([true, false]);
  expect(all(host, '.bg-warning\\/12, .bg-secondary').length).toBeGreaterThan(1);
  const track = host.lastElementChild as HTMLElement;
  expect(all(track, '[data-tone]').map((icon) => icon.getAttribute('data-tone'))).toEqual(['done', 'active', 'pending', 'needs_user', 'failed']);
  expect(error).not.toHaveBeenCalled(); // no duplicate-key warning
  error.mockRestore();
});

test('StatusRow lays out inline for desktop and stacked for touch, and EmptyState has three sizes', () => {
  const opened = vi.fn();
  const inline = mount(<StatusRow tone="building" code="02" title="Build the thing" workType="feature" meta="0/1 checks" cue="4m 12s" badge={<StatusBadge tone="building" icon={false}>Running</StatusBadge>} actions={<span>⋯</span>} onClick={opened} />);
  expect([inline.textContent, one(inline, '.truncate').textContent, glyphOf(inline)]).toEqual(['02Build the thingFeature·0/1 checks4m 12sRunning⋯', 'Build the thing', 'lucide-loader-circle']);
  click(one(inline, '[role="button"]'));
  expect(opened).toHaveBeenCalledOnce();
  const stacked = mount(<StatusRow layout="stacked" icon="file" code="v3" title="Long title" workType="docs" badge="B" meta="m" cue="c" onClick={opened} />);
  expect(all(stacked, 'svg').map((svg) => svg.closest('[data-work-type]')?.getAttribute('data-work-type') ?? svg.getAttribute('class')?.match(/lucide-[a-z-]+/)?.[0])).toEqual(['lucide-file', 'docs', 'lucide-chevron-right']);
  expect(stacked.textContent).toBe('Long titlev3DocsBmc');
  expect(one(mount(<StatusRow title="Bare" />), '[role="button"]')).toBeNull();

  const states = mount(<><EmptyState icon="rocket" title="No releases" description="Approve one." action={<Button>Go</Button>} /><EmptyState size="panel" description="Panel" /><EmptyState size="inline" description="Inline" /></>);
  expect(states.textContent).toBe('No releasesApprove one.GoPanelInline');
  expect(all(states, '.border-dashed')).toHaveLength(2);
  const [pageState, panelState, inlineState] = Array.from(states.children) as HTMLElement[];
  expect(pageState?.getAttribute('data-empty-state')).toBe('page');
  expect(pageState?.className).toContain('flex-1 justify-center');
  expect([panelState, inlineState].map((each) => [each?.hasAttribute('data-empty-state'), each?.className.includes('w-full')])).toEqual([[false, true], [false, true]]);
  expect(panelState?.className).toContain('justify-center');
  expect(mount(<EmptyState role="status" description="Quiet" />).firstElementChild?.getAttribute('role')).toBe('status');

  const alone = one(mount(<Page><EmptyState description="Nothing" /></Page>), '[data-empty-state="page"]')?.parentElement;
  expect(alone?.className).toContain('has-[>[data-empty-state=page]:only-child]:max-w-none');
  expect(alone?.className).toContain('min-h-full w-full shrink-0');
  const wrapped = one(mount(<Page><div><EmptyState description="Nothing" /></div></Page>), '[data-empty-state="page"]')?.parentElement?.parentElement;
  expect(wrapped?.className).toContain('has-[>:only-child>[data-empty-state=page]:only-child]:max-w-none');
  expect(wrapped?.className).toContain('has-[[data-empty-state=page]]:mx-auto');
});

test('NavRail is a fixed Sidebar landmark with a header, groups, back action and pinned footer; the drawer shares its groups with touch rows', () => {
  const select = vi.fn();
  const groups = [[{ id: 'lead', label: 'Lead', icon: 'messages-square' as const, unread: true }, { id: 'work', label: 'Work', icon: 'square-kanban' as const, unread: true }], [{ id: 'docs', label: 'Docs', icon: 'file-text' as const, unread: true, unreadLabel: 'Update available' }]];
  const host = mount(<><NavRail header="Switcher" backAction={<button type="button">Back</button>} groups={groups} activeId="work" onSelect={select} footer="v3.26" /><NavRail groups={[]} activeId="" label="Settings" emptyBody={<p>Pick a project</p>} /></>);
  const [rail, empty] = all(host, 'aside') as [HTMLElement, HTMLElement];
  expect(rail.className).toContain('w-rail-nav');
  expect(one(rail, 'nav').getAttribute('aria-label')).toBe('Navigation');
  expect(one(empty, 'nav').getAttribute('aria-label')).toBe('Settings');
  expect(empty.textContent).toBe('Pick a project');
  expect(all(rail, 'nav > div').map((group) => group.textContent)).toEqual(['LeadWork', 'Docs']);
  expect(all(rail, 'nav > button').map((button) => button.textContent)).toEqual(['Back']);
  expect(Array.from(one(rail, '[aria-current="page"]').classList)).toEqual(expect.arrayContaining(['h-[34px]', 'text-sm', 'px-2.5', 'gap-2.5', 'rounded-[10px]']));
  expect(all(rail, '[aria-current="page"]').map((button) => button.textContent)).toEqual(['Work']);
  expect(all(rail, '[role="img"]').map((dot) => dot.getAttribute('aria-label'))).toEqual(['Unread', 'Update available']); // the open item's dot is hidden
  expect([rail.firstElementChild?.textContent, rail.lastElementChild?.textContent]).toEqual(['Switcher', 'v3.26']);
  click(all(rail, 'nav [aria-label="Unread"]')[0]?.closest('button') as HTMLElement);
  expect(select.mock.calls).toEqual([['lead']]);

  const drawer = mount(<NavDrawer open onOpenChange={() => undefined} header="Switcher" groups={groups} activeId="work" footer="v3.26" />);
  const sheet = document.querySelector('[role="dialog"]') as HTMLElement;
  expect(drawer).toBeTruthy();
  expect(sheet.getAttribute('data-side')).toBe('left');
  expect(sheet.textContent).toContain('Switcher');
  expect(one(sheet, '[aria-current="page"]').className).toContain('min-h-12');
  expect(one(sheet, '[aria-current="page"]').querySelector('svg.lucide-check')).not.toBeNull();
  expect(one(sheet, 'button[aria-label="Close navigation"]')).not.toBeNull();
  expect(sheet.textContent).toContain('v3.26');
});

test('PageHeader lays out inline with no outlet, and portals into the HeaderSlotOutlet on desktop and on a phone', () => {
  const header = <PageHeader title="Work" tabs={<span>tabs</span>} meta="5 slices" actions={<Button>New</Button>} />;
  const inline = mount(header);
  const wrapper = one(inline, '[data-slot="page-header"]');
  expect(wrapper.className).toEqual(expect.stringContaining('h-full'));
  expect(Array.from(wrapper.children).map((child) => child.textContent)).toEqual(['Work', 'tabs', '', '5 slices', 'New']);
  expect(one(inline, 'h1').className).toContain('truncate');
  expect(one(mount(<PageHeader title={<b>Custom</b>} />), 'b').textContent).toBe('Custom');

  for (const phone of [false, true]) {
    if (phone) stubPhone();
    const app = mount(<HeaderSlotProvider><TopBar><HeaderSlotOutlet /></TopBar><main>{header}</main></HeaderSlotProvider>);
    const outlet = one(app, 'header > div');
    expect(Array.from(outlet.children).map((child) => child.textContent), `phone ${phone}`).toEqual(['Work', 'tabs', '', '5 slices', 'New']);
    expect(outlet.className).toEqual(expect.stringContaining('h-full'));
    expect(outlet.className).toEqual(expect.stringContaining('gap-1.5 md:gap-4'));
    expect(app.querySelector('main')?.textContent).toBe(''); // nothing doubled in the page
    expect(app.querySelector('[data-slot="page-header"]')).toBeNull();
  }
  const toolbar = mount(<Toolbar result="5 slices"><span>filters</span></Toolbar>);
  expect(toolbar.textContent).toBe('filters5 slices');
});

function PortaledRail() {
  const slot = useRightRailSlot();
  const rail = <Rail side="right" width="lead" topBarAligned label="Lead panel">items</Rail>;
  return slot === null ? <div id="inline">{rail}</div> : createPortal(rail, slot);
}

test('a right rail portals into the full-height outlet beside the top bar and page, aligned to the 52px top bar; standalone it stays inline', () => {
  const shell = mount(
    <HeaderSlotProvider>
      <AppShell topBar={<TopBar><HeaderSlotOutlet /></TopBar>} aside={<RightRailSlotOutlet />}><PortaledRail /></AppShell>
    </HeaderSlotProvider>,
  );
  expect(one(shell, 'aside').classList.contains('w-rail-lead')).toBe(true);
  const column = one(shell, 'aside').parentElement;
  expect(column?.parentElement?.lastElementChild).toBe(column); // trailing sibling of the top bar + page column
  expect(shell.querySelector('main aside')).toBeNull();
  expect(one(shell, 'aside > div').className).toEqual(expect.stringContaining('h-13'));
  expect(one(shell, 'aside > div').className).not.toMatch(/\bborder-b\b/);
  const empty = mount(<HeaderSlotProvider><AppShell topBar={<TopBar>x</TopBar>} aside={<RightRailSlotOutlet />}>page</AppShell></HeaderSlotProvider>);
  expect(empty.querySelector('aside')).toBeNull();
  expect(mount(<PortaledRail />).querySelector('#inline aside')).not.toBeNull();
});

test('the four templates lay out; the feed sits at the bottom with mt-auto, never justify-end, so a tall one scrolls from its top', () => {
  const host = mount(
    <AppShell className="h-full" topBar={<TopBar>m</TopBar>} nav={<NavRail groups={[]} activeId="" />}>
      <WorkspaceSplit footer={<span>composer</span>} inspector={<Rail side="right" label="Work" count={2} action={<span>+</span>}>r</Rail>}>feed</WorkspaceSplit>
    </AppShell>,
  );
  const main = one(host, 'main');
  expect(main.textContent).toBe('feedcomposerWork2+r');
  const scroller = one(main, '.overflow-y-auto');
  expect(scroller.className).not.toContain('justify-end');
  expect(scroller.firstElementChild?.className).toEqual(expect.stringContaining('mt-auto'));
  expect(one(main, 'span').parentElement?.parentElement?.className.split(' ')).toEqual(expect.arrayContaining(['relative', 'z-10', 'bg-background', 'pt-3'])); // the composer's footer is opaque, so scrolled messages never bleed into it
  expect(one(main, 'aside').className.split(' ')).toEqual(expect.arrayContaining(['w-rail-list', 'border-l']));

  const page = mount(<Page width="narrow" gap={4} toolbar={<Toolbar>t</Toolbar>}>content</Page>);
  expect([one(page, '.overflow-y-auto > div').className.includes('max-w-3xl'), one(page, '.overflow-y-auto > div').className.includes('md:gap-6')]).toEqual([true, false]);
  expect(one(mount(<Page>c</Page>), '.overflow-y-auto > div').className).toEqual(expect.stringContaining('max-w-5xl'));

  const split = mount(
    <MasterDetail toolbar={<Banner>note</Banner>} rail={<Rail label="Milestones" header={undefined}><RailLabel>Needs you · 1</RailLabel><RailItem selected onClick={() => undefined}>One</RailItem><RailItem>Two</RailItem></Rail>} detailHeader={<h2>Detail</h2>}>body</MasterDetail>,
  );
  expect(one(split, 'aside').classList.contains('w-rail-list')).toBe(true);
  expect(split.textContent).toBe('noteMilestonesNeeds you · 1OneTwoDetailbody');
  expect(all(split, '[aria-current="true"]')).toHaveLength(1);
  expect(all(split, '[role="button"]')).toHaveLength(1); // only an item with a click is a button
  expect(one(mount(<CanvasPage rail={<Rail header={<span>tabs</span>}>r</Rail>} toolbar={<Toolbar>t</Toolbar>}>canvas</CanvasPage>), '.overflow-hidden').textContent).toBe('canvas');
});

test('a desktop Sheet is a side drawer with its actions; a 680px inspector overrides the primitive’s width', () => {
  const onOpenChange = vi.fn();
  mount(
    <Sheet open onOpenChange={onOpenChange} kind="inspector" wrapTitle title="Slice 02" breadcrumb="M65 › 02" badges={<Badge>Idle</Badge>} actions={<Button>Stop</Button>} below={<span>steps</span>} footer={<Button>Save</Button>}>
      body
    </Sheet>,
  );
  const dialog = one(document.body, '[role="dialog"]');
  expect(dialog.getAttribute('data-side')).toBe('right');
  expect(dialog.className).toEqual(expect.stringContaining('md:w-sheet-lg md:max-w-sheet-lg'));
  expect(dialog.className).not.toContain('md:w-3/4');
  expect(dialog.className).toContain('bg-background');
  expect(dialog.textContent).toBe('M65 › 02Slice 02StopIdlestepsbodySave');
  expect(one(dialog, 'footer').className).toContain('pb-5');
  expect(one(dialog, '[data-slot="sheet-title"]').className).toContain('wrap-anywhere');
  expect(dialog.querySelector('[aria-hidden="true"].rounded-full')).toBeNull(); // no drag handle on a drawer
  click(one(dialog, 'button[aria-label="Close"]'));
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

test('Sheet focuses its heading, contains focus and returns it to the opener after Escape', () => {
  vi.useFakeTimers();
  try {
    function Inspector() {
      const [open, setOpen] = useState(false);
      return <>
        <Button onClick={() => setOpen(true)}>Inspect</Button>
        <Sheet open={open} kind="inspector" title="Activity" onOpenChange={setOpen}>Details</Sheet>
      </>;
    }
    const opener = one(mount(<Inspector />), 'button');
    opener.focus();
    click(opener);
    const title = one(document, '[data-slot="sheet-title"]');
    expect(document.activeElement).toBe(title);
    const close = one(document, 'button[aria-label="Close"]');
    expect(close.className.split(' ')).toEqual(expect.arrayContaining(['focus-visible:outline-2', 'focus-visible:outline-primary']));
    // Tailwind's outline-none also sets the outline-style variable used by focus-visible:outline-2.
    expect(close.className).not.toMatch(/\bfocus:|(?:^|\s|:)outline-none(?:\s|$)/);
    act(() => close.focus());
    act(() => opener.focus());
    expect(document.activeElement).toBe(close);
    press(close, 'Escape');
    act(() => vi.runOnlyPendingTimers());
    expect(document.activeElement).toBe(opener);
  } finally {
    vi.useRealTimers();
  }
});

test('below md every Sheet is a bottom sheet: drag handle, 44px close, no desktop actions, a truncating title and one bottom inset under its footer', () => {
  stubPhone();
  mount(
    <Sheet open kind="form" side="right" title="A very long title that has to give way to the close button" actions={<Button>Desktop only</Button>} footer={<Button size="touch">Save</Button>}>
      body
    </Sheet>,
  );
  const dialog = one(document.body, '[role="dialog"]');
  expect(dialog.getAttribute('data-side')).toBe('bottom');
  expect(dialog.className).toEqual(expect.stringContaining('bg-card'));
  expect(dialog.className).not.toContain('pb-[max(1rem');
  expect(dialog.className.split(' ')).toContain('pb-0');
  expect(dialog.querySelector('[aria-hidden="true"].rounded-full')).not.toBeNull();
  expect(dialog.textContent).not.toContain('Desktop only');
  expect(one(dialog, 'button[aria-label="Close"]').className).toContain('size-11');
  expect(one(dialog, '[data-slot="sheet-title"]').className.split(' ')).toEqual(expect.arrayContaining(['title', 'truncate']));
  expect(one(dialog, 'footer').className).toContain('pb-[max(1.25rem,env(safe-area-inset-bottom))]');

  unmountAll();
  mount(<Sheet open kind="picker" side="bottom" title="Pick">rows</Sheet>);
  expect(one(document.body, '[role="dialog"]').className).toContain('pb-[max(1rem,env(safe-area-inset-bottom))]'); // no footer: the sheet keeps its own inset
});

test('Callout shows its action row only when it has something to put there, and StatGrid leaves no empty cell for a false child', () => {
  const rows = (node: ReactNode) => all(mount(node), 'section > div').length;
  expect(rows(<Callout icon="hand" title="Decide" />)).toBe(1);
  expect(rows(<Callout icon="hand" title="Decide" aside={<TextLink>Details</TextLink>} />)).toBe(2);
  expect(rows(<Callout icon="hand" title="Decide" stacked aside={<TextLink>Details</TextLink>} />)).toBe(1); // stacked drops the aside, so no empty row
  const full = mount(<Callout tone="neutral" icon="hand" title="Decide" description="Why" badges={<Badge>Gate</Badge>} actions={<><Button>Approve</Button><Button>Reject</Button></>} aside={<TextLink arrow>Open</TextLink>} />);
  expect(full.textContent).toBe('DecideWhyGateApproveRejectOpen');
  expect(full.querySelector('section')?.className).toContain('border-hairline');
  const stacked = mount(<Callout icon="hand" title="Decide" badges={<Badge>Gate</Badge>} actions={<Button>Approve</Button>} stacked />);
  expect(one(stacked, 'section > div:last-child').className).toContain('[&>button]:flex-1');
  const failed = mount(<Callout tone="destructive" icon="hand" title="Failed" actions={<Button>Restart</Button>}><pre>tail</pre></Callout>);
  expect(failed.querySelector('section')?.className).toContain('border-destructive/35');
  expect([one(failed, 'pre').textContent, all(failed, 'section > div').length]).toEqual(['tail', 3]); // header, body, actions

  const grid = mount(<StatGrid cols={3} framed>{false}<Stat label="Cost" value="$4" sub="today" /><Stat label="Runs" value={9} meter={<Progress value={9} />} size="lg" />{null}</StatGrid>);
  expect(all(grid, '.bg-card')).toHaveLength(2);
  expect(grid.textContent).toBe('Cost$4todayRuns9');
  expect(one(grid, 'div').className.split(' ')).toEqual(expect.arrayContaining(['tabular-nums', 'md:grid-cols-3', 'rounded-lg']));
  expect(one(grid, '[role="progressbar"]')).not.toBeNull();
});

test('Chip, Banner, Section, GroupLabel, TextLink, ContextSwitcher and Skeleton render their parts', () => {
  const remove = vi.fn();
  const open = vi.fn();
  const host = mount(
    <>
      <Chip icon="file" code onRemove={remove}>a/b.ts</Chip>
      <Banner actions={<Button size="sm">Undo</Button>}>Saved</Banner>
      <Section title="Cards" count={2} hint="newest first">grid</Section>
      <GroupLabel>Awaiting you · 1</GroupLabel>
      <TextLink arrow onClick={open}>Open</TextLink>
      <ContextSwitcher project="relay" label="Relay" />
      <ContextSwitcher label="All projects" aria-expanded />
      <Skeleton className="h-3 w-1/2" />
    </>,
  );
  click(one(host, 'button[aria-label="Remove"]'));
  expect(remove).toHaveBeenCalledOnce();
  expect(host.textContent).toBe('a/b.tsSavedUndoCards2newest firstgridAwaiting you · 1OpenRRelayAll projects'); // the project's monogram then its name; the mark then All projects
  expect(one(host, 'h2').textContent).toBe('Cards2newest first');
  click(one(host, 'button.underline-offset-4'));
  expect(open).toHaveBeenCalledOnce();
  const [project, home] = all(host, 'button.h-9.w-full') as [HTMLElement, HTMLElement];
  expect([project.querySelector('svg[viewBox="0 0 100 100"]') === null, home.querySelector('svg[viewBox="0 0 100 100"]') !== null, home.textContent, home.getAttribute('aria-expanded')]).toEqual([true, true, 'All projects', 'true']);
  expect(one(host, '.shimmer[aria-hidden="true"]').className.split(' ')).toEqual(expect.arrayContaining(['shrink-0', 'h-3', 'w-1/2']));
});

test('mobile primitives: PickRow, PickerTitle, a body whose end-pinned feed still scrolls from its top, a footer, and DrillPage going back', () => {
  const picked = vi.fn();
  const host = mount(
    <>
      <PickRow selected leading={<Icon name="house" />} trailing={<span>›</span>} onClick={picked}>Home</PickRow>
      <PickerTitle leading={<Icon name="messages-square" />} onClick={picked}>Plan M6</PickerTitle>
      <MobileBody end><i>first</i><i>second</i></MobileBody>
      <MobileBody flush>flush</MobileBody>
      <MobileFooter><Button size="touch">A</Button></MobileFooter>
    </>,
  );
  const [row, title] = all(host, 'button') as [HTMLElement, HTMLElement];
  expect([row.getAttribute('aria-current'), row.textContent, glyphOf(row), title.getAttribute('aria-haspopup'), title.textContent]).toEqual(['true', 'Home›', 'lucide-house', 'dialog', 'Plan M6']);
  click(row);
  click(title);
  expect(picked).toHaveBeenCalledTimes(2);
  const [end, flush] = all(host, '.overflow-y-auto') as [HTMLElement, HTMLElement];
  expect(end.className).not.toContain('justify-end');
  expect(end.className).toContain('[&>*:first-child]:mt-auto');
  expect(end.className).toContain('p-4');
  expect(flush.className).not.toContain('p-4');
  expect(one(host, 'div.border-t').className).toContain('[&>button]:flex-1');

  window.location.hash = '#/p/1/work';
  const drill = mount(
    <HeaderSlotProvider>
      <TopBar><HeaderSlotOutlet /></TopBar>
      <DrillPage title="Milestone 65" backLabel="Milestones" backTo="#/p/1/work?tab=roadmap" meta={<span>Active</span>} actions={<IconButton icon="ellipsis" label="More" size="touch" />} footer={<Button size="touch">Approve</Button>} overlays={<i id="overlay" />}>
        detail
      </DrillPage>
    </HeaderSlotProvider>,
  );
  expect(one(drill, 'header').textContent).toContain('Milestone 65'); // the item's name is the top-bar title
  expect(drill.textContent).toContain('MilestonesActivedetailApprove');
  expect(drill.querySelector('#overlay')).not.toBeNull();
  click(one(drill, 'button[aria-label="Back to Milestones"]'));
  expect(window.location.hash).toBe('#/p/1/work?tab=roadmap');
});

test('FullScreenStage keeps its children in place across open and close, covers the shell with one 48px bar, and closes on Escape', () => {
  const onClose = vi.fn();
  const stage = (open: boolean) => (
    <FullScreenStage open={open} label="Annotate" bar={<b id="bar">bar</b>} footer={<i id="foot" />} onClose={onClose}>
      <p id="canvas">page</p>
    </FullScreenStage>
  );
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(stage(false)));
  const canvas = one(host, '#canvas');
  expect(host.querySelector('[role="dialog"], #bar, #foot')).toBeNull();
  press(document.body, 'Escape');
  expect(onClose).not.toHaveBeenCalled();

  act(() => root.render(stage(true)));
  const dialog = one(host, '[role="dialog"]');
  expect(dialog.className).toContain('fixed inset-0 z-30 flex flex-col bg-background');
  expect(one(dialog, '#bar').parentElement?.className).toContain('h-12');
  expect(one(dialog, '#foot')).not.toBeNull();
  expect(one(host, '#canvas')).toBe(canvas); // the same node: a frame inside is not reloaded
  press(document.body, 'Escape');
  expect(onClose).toHaveBeenCalledTimes(1);
});

test('a step track step given a click is a button that fires it; one without stays plain text', () => {
  const open = vi.fn();
  const host = mount(<S1StepTrack steps={[{ label: 'Build', state: 'done', onClick: open }, { label: 'Merge', state: 'pending' }]} />);
  expect(one(host, 'li').className).toContain('after:bg-muted-foreground');
  const buttons = all(host, 'button');
  expect(buttons.map((each) => each.textContent)).toEqual(['Build']);
  expect(buttons[0]?.getAttribute('type')).toBe('button');
  act(() => (buttons[0] as HTMLElement).click());
  expect(open).toHaveBeenCalledTimes(1);
});

test('SegmentedControl hugs its options at sm and md, and size touch spans the full width', () => {
  const items = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }];
  const host = mount(
    <>
      <SegmentedControl items={items} value="a" aria-label="Md" />
      <SegmentedControl items={items} value="a" aria-label="Sm" size="sm" />
      <SegmentedControl items={items} value="a" aria-label="Touch" size="touch" />
      <SegmentedControl items={items} value="a" aria-label="Slim" size="slim" />
    </>,
  );
  const [md, sm, touch, slim] = all(host, '[data-slot="toggle-group"]') as [HTMLElement, HTMLElement, HTMLElement, HTMLElement];
  expect(Array.from(slim.classList)).toEqual(expect.arrayContaining(['h-7', 'p-[2px]', 'border-0', 'items-center', 'pointer-coarse:h-11', 'pointer-coarse:min-h-11']));
  expect(Array.from(one(slim, '[data-state="on"]').classList)).toEqual(expect.arrayContaining(['h-6', 'pointer-coarse:h-11']));
  expect(md.className.split(' ')).toEqual(expect.arrayContaining(['bg-track', 'rounded-full', 'p-[3px]']));
  expect(one(md, '[data-state="on"]').className.split(' ')).toEqual(expect.arrayContaining(['rounded-full', 'data-[state=on]:bg-selected']));
  expect([md, sm].map((el) => el.classList.contains('w-fit'))).toEqual([true, true]);
  expect([touch.classList.contains('w-full'), touch.classList.contains('w-fit')]).toEqual([true, false]);
});
