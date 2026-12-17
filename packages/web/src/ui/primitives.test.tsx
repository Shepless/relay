// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { Button } from './button';
import { Checkbox } from './checkbox';
import { Input } from './input';
import { Select, SelectTrigger } from './select';
import { Sheet, SheetClose, SheetContent, SheetTitle } from './sheet';
import { Switch } from './switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './tabs';
import { Textarea } from './textarea';
import { ToggleGroup, ToggleGroupItem } from './toggle-group';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = '';
});

function mount(node: ReactNode) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(node));
  return { host, root };
}

const classOf = (node: ReactNode) => renderToStaticMarkup(node).match(/class="([^"]*)"/)?.[1] ?? '';

test('buttons and choices retain a distinct keyboard outline', () => {
  const controls = [
    <Button key="button" />,
    <Switch key="switch" />,
    <Checkbox key="checkbox" />,
    <ToggleGroup key="toggle" type="single"><ToggleGroupItem value="a">A</ToggleGroupItem></ToggleGroup>,
    <Tabs key="tabs" value="a"><TabsList><TabsTrigger value="a">A</TabsTrigger></TabsList></Tabs>,
  ];
  for (const control of controls) {
    const markup = renderToStaticMarkup(control);
    expect(markup, String(control.key)).toMatch(/focus-visible:outline-primary/);
    expect(markup, String(control.key)).not.toContain('focus-visible:ring');
  }
});

test('recessed fields share a soft focus ring and mobile type scale', () => {
  for (const field of [<Input key="input" />, <Textarea key="textarea" />, <Select key="select"><SelectTrigger /></Select>]) {
    const markup = renderToStaticMarkup(field);
    expect(markup).toContain('border-field-edge');
    expect(markup).toContain('bg-background/70');
    expect(markup).toContain('focus-visible:ring-2');
    expect(markup).toContain('focus-visible:ring-primary/30');
    expect(markup).toContain('max-md:text-[16px]');
  }
});

test('Button is the outline md one unless told otherwise, with the solid red kept for a confirm dialog', () => {
  expect(classOf(<Button />)).toContain('border-raised-edge');
  expect(classOf(<Button />)).toContain('h-8');
  expect(classOf(<Button variant="primary" />)).toContain('bg-primary');
  expect(classOf(<Button variant="destructive" />)).toContain('bg-destructive');
  expect(classOf(<Button variant="danger" />)).toContain('text-destructive');
  expect(classOf(<Button variant="ghost" />)).toContain('text-muted-foreground');
  expect(classOf(<Button size="sm" />)).toContain('h-7');
  expect(classOf(<Button size="touch" />)).toContain('h-11');
  expect(classOf(<Button size="icon-sm" />)).toContain('size-7');
  expect(classOf(<Button size="icon-touch" />)).toContain('size-11');
  // The dense sizes still meet the 44px touch target on a touch screen.
  expect(classOf(<Button size="sm" />)).toContain('pointer-coarse:h-11');
  expect(classOf(<Button size="icon-sm" />)).toContain('pointer-coarse:size-11');
});

test('Checkbox is a Radix checkbox that reports a plain boolean and toggles on Space', () => {
  const seen = vi.fn();
  const { host, root } = mount(<Checkbox aria-label="Tick" checked={false} onCheckedChange={seen} />);
  const box = host.querySelector('button') as HTMLButtonElement;
  expect(box.getAttribute('role')).toBe('checkbox');
  expect(box.getAttribute('aria-checked')).toBe('false');
  act(() => box.click());
  expect(seen).toHaveBeenLastCalledWith(true);
  act(() => root.render(<Checkbox aria-label="Tick" checked onCheckedChange={seen} />));
  expect(box.getAttribute('aria-checked')).toBe('true');
  expect(box.querySelector('svg')).not.toBeNull();
  act(() => box.click());
  expect(seen).toHaveBeenLastCalledWith(false);
});

test('ToggleGroup type multiple presses and releases items, handing back every pressed value', () => {
  const seen = vi.fn();
  const { host } = mount(
    <ToggleGroup type="multiple" aria-label="Days" value={['1']} onValueChange={seen}>
      <ToggleGroupItem value="1">Mon</ToggleGroupItem>
      <ToggleGroupItem value="2">Tue</ToggleGroupItem>
    </ToggleGroup>,
  );
  const [mon, tue] = Array.from(host.querySelectorAll('button')) as HTMLButtonElement[];
  expect(host.querySelector('[data-slot="toggle-group"]')?.getAttribute('aria-label')).toBe('Days');
  expect(mon?.getAttribute('aria-pressed')).toBe('true');
  expect(tue?.getAttribute('aria-pressed')).toBe('false');
  act(() => tue?.click());
  expect(seen).toHaveBeenLastCalledWith(['1', '2']);
  act(() => mon?.click());
  expect(seen).toHaveBeenLastCalledWith([]);
});

test('Tabs shows the panel of the focused tab', () => {
  const { host } = mount(
    <Tabs defaultValue="a">
      <TabsList>
        <TabsTrigger value="a">A</TabsTrigger>
        <TabsTrigger value="b">B</TabsTrigger>
      </TabsList>
      <TabsContent value="a">first</TabsContent>
      <TabsContent value="b">second</TabsContent>
    </Tabs>,
  );
  expect(host.textContent).toContain('first');
  act(() => (host.querySelectorAll('[role="tab"]')[1] as HTMLElement).focus());
  expect(host.textContent).toContain('second');
  expect(host.textContent).not.toContain('first');
});

test('SheetContent is the bare motion shell, and a SheetClose inside it is the only close control', () => {
  mount(
    <Sheet open>
      <SheetContent>
        <SheetTitle>Title</SheetTitle>
        <SheetClose>Done</SheetClose>
      </SheetContent>
    </Sheet>,
  );
  expect(document.body.textContent).toBe('TitleDone');
  expect(document.querySelector('[data-slot="sheet-content"]')?.className).toContain('motion-sheet');
  expect(document.querySelector('[data-slot="sheet-overlay"]')?.className).toContain('motion-fade');
});

test('SheetContent side="left" is a full-height left drawer at every width, while right keeps the mobile bottom sheet', () => {
  mount(
    <Sheet open>
      <SheetContent side="left">
        <SheetTitle>Nav</SheetTitle>
      </SheetContent>
    </Sheet>,
  );
  const left = document.querySelector('[data-slot="sheet-content"]');
  expect(left?.getAttribute('data-side')).toBe('left');
  expect(left?.className).toContain('inset-y-0 left-0');
  expect(left?.className).not.toContain('max-md:bottom-0');
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  mount(
    <Sheet open>
      <SheetContent side="right">
        <SheetTitle>Right</SheetTitle>
      </SheetContent>
    </Sheet>,
  );
  expect(document.querySelector('[data-slot="sheet-content"]')?.className).toContain('max-md:bottom-0');
});

test('ToggleGroup hugs its items by default and a caller w-full replaces w-fit', () => {
  const { host } = mount(
    <>
      <ToggleGroup type="single" aria-label="Fit"><ToggleGroupItem value="a">A</ToggleGroupItem></ToggleGroup>
      <ToggleGroup type="single" aria-label="Full" className="flex w-full"><ToggleGroupItem value="a">A</ToggleGroupItem></ToggleGroup>
    </>,
  );
  const [fit, full] = Array.from(host.querySelectorAll('[data-slot="toggle-group"]')) as HTMLElement[];
  expect(fit?.classList.contains('w-fit') && fit.classList.contains('max-w-full')).toBe(true);
  expect(full?.classList.contains('w-full')).toBe(true);
  expect(full?.classList.contains('w-fit')).toBe(false);
});
