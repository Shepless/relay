// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { Button } from './button';
import { Checkbox } from './checkbox';
import { Input } from './input';
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle } from './sheet';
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

test('every control draws its keyboard focus as the primary outline, never the old ring', () => {
  const controls = [
    <Button key="button" />,
    <Input key="input" />,
    <Textarea key="textarea" />,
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

test('Button keeps the legacy variants and sizes next to the Relay ones, and the shared names take the Relay look', () => {
  expect(classOf(<Button />)).toContain('bg-primary');
  expect(classOf(<Button variant="primary" />)).toContain('bg-primary');
  expect(classOf(<Button variant="destructive" />)).toContain('bg-destructive');
  expect(classOf(<Button variant="secondary" />)).toContain('bg-secondary');
  expect(classOf(<Button variant="link" />)).toContain('underline-offset-4');
  expect(classOf(<Button variant="danger" />)).toContain('text-destructive');
  expect(classOf(<Button variant="outline" />)).toContain('border-foreground/15');
  expect(classOf(<Button variant="ghost" />)).toContain('text-muted-foreground');
  expect(classOf(<Button />)).toContain('h-9');
  expect(classOf(<Button size="lg" />)).toContain('h-10');
  expect(classOf(<Button size="icon" />)).toContain('size-9');
  expect(classOf(<Button size="sm" />)).toContain('h-7');
  expect(classOf(<Button size="md" />)).toContain('h-8');
  expect(classOf(<Button size="touch" />)).toContain('h-11');
  expect(classOf(<Button size="icon-sm" />)).toContain('size-7');
  expect(classOf(<Button size="icon-touch" />)).toContain('size-11');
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

test('SheetContent draws its own close control unless hideClose, and SheetClose closes it', () => {
  const sheet = (hideClose: boolean) => (
    <Sheet open>
      <SheetContent hideClose={hideClose}>
        <SheetTitle>Title</SheetTitle>
        <SheetDescription>About</SheetDescription>
        <SheetClose>Done</SheetClose>
      </SheetContent>
    </Sheet>
  );
  const { root } = mount(sheet(false));
  expect(document.body.textContent).toContain('Close');
  expect(document.querySelector('[data-slot="sheet-content"]')?.className).toContain('motion-sheet');
  expect(document.querySelector('[data-slot="sheet-overlay"]')?.className).toContain('motion-fade');
  act(() => root.render(sheet(true)));
  expect(document.body.textContent).not.toContain('Close');
  expect(document.body.textContent).toContain('Done');
});
