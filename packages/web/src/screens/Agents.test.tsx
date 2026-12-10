// @vitest-environment jsdom
import { TOOL_REGISTRY } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { Agents } from './Agents';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };

/** The Agents page on a socket over a fake wire: `show` pushes a view, `calls` reads calls' inputs, `answer` answers the last call. */
function renderAgents() {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><Agents /></TooltipProvider></TransportProvider>));
  let rev = 0;
  const show = (name: string, value: object) => {
    const subId = sent.find((message) => message.view?.name === name)?.subId;
    act(() => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: ++rev, view: { name, value } })));
  };
  const calls = (name: string) => sent.filter((message) => message.call?.name === name).map((message) => message.call?.input);
  /** The call named `name` at `at` (from the end when negative), as `Array.at` counts. */
  const callOf = (name: string, at: number) => sent.filter((message) => message.call?.name === name).at(at);
  const answer = async (name: string, output: object, at = -1) => {
    await act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: callOf(name, at)?.callId, answer: { name, output } })));
  };
  const fail = async (name: string, message: string, at = -1) => {
    await act(async () => events?.message(JSON.stringify({ type: 'rpc.error', callId: callOf(name, at)?.callId, error: { code: 'failed', message } })));
  };
  const subscribed = () => sent.flatMap((message) => (message.view === undefined ? [] : [message.view.name]));
  return { root, show, calls, answer, fail, subscribed };
}

const summary = (name: string, extra: object = {}) => ({ name, role: name.toLowerCase(), custom: false, ...extra });
const agent = (name: string, extra: object = {}) => ({ ...summary(name), instructions: 'Plan.', tools: [], ...extra });
const LISTED = { agents: [summary('Coder'), summary('Zed', { custom: true }), summary('Lead'), summary('Alpha', { custom: true }), summary('Architect')] };
const DONE = { ok: true };

const button = (text: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string) => act(() => button(text).click());
const fill = (label: string, value: string) => {
  const byLabel = Array.from(document.querySelectorAll('label')).findLast((each) => each.textContent?.startsWith(label));
  const field = (byLabel === undefined ? document.querySelector(`[aria-label="${label}"]`) : document.getElementById(byLabel.htmlFor)) as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const option = (name: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]')).find((each) => each.querySelector('.truncate')?.textContent === name);
const pick = (name: string) => act(() => void option(name)?.click());
const options = () => Array.from(document.querySelectorAll('[role="option"]')).map((each) => each.querySelector('.truncate')?.textContent);

afterEach(() => {
  document.body.innerHTML = '';
});

test('lists built-in then custom agents, edits and saves one, creates and deletes a custom agent, with no model controls', async () => {
  const screen = renderAgents();
  screen.show('agents', LISTED);
  expect(options()).toEqual(['Lead', 'Architect', 'Coder', 'Alpha', 'Zed']);
  expect(screen.calls('global.agents.read')).toEqual([{ name: 'Lead' }]);
  await screen.fail('global.agents.read', 'unreadable');
  click('Retry'); // a failed read is read again
  expect(screen.calls('global.agents.read')).toEqual([{ name: 'Lead' }, { name: 'Lead' }]);
  await screen.answer('global.agents.read', agent('Lead', { tools: ['artifact'] }));
  expect(document.body.textContent).not.toMatch(/model|tier|effort/i);
  expect(() => button('Delete agent')).toThrow(); // built-ins are never deleted
  expect(button('Save').disabled).toBe(true);

  fill('Role', '  ');
  expect(button('Save').disabled).toBe(true); // a blank role is never sent
  fill('Role', ' planner ');
  click('Save');
  expect(screen.calls('global.agents.change')).toEqual([{ op: 'save', name: 'Lead', role: 'planner', instructions: 'Plan.' }]);
  await screen.answer('global.agents.change', DONE);
  await screen.answer('global.agents.read', agent('Lead', { role: 'planner', tools: ['artifact'] }));
  expect(button('Save').disabled).toBe(true); // the re-read draft is the saved agent

  click('New agent');
  fill('Name', 'lead');
  click('Create');
  expect(document.body.textContent).toContain('An agent called lead already exists.');
  fill('Name', 'Helper');
  click('Create');
  expect(options()).toEqual(['Lead', 'Architect', 'Coder', 'Alpha', 'Helper', 'Zed']);
  expect(screen.calls('global.agents.change')).toHaveLength(1); // a new agent is only a draft until Save
  click('Save');
  expect(screen.calls('global.agents.change').at(-1)).toEqual({ op: 'save', name: 'Helper', role: 'Helper', instructions: '' });
  await screen.answer('global.agents.change', DONE);
  await screen.answer('global.agents.read', agent('Helper', { custom: true, instructions: '' }));

  pick('Zed');
  expect(screen.calls('global.agents.read').at(-1)).toEqual({ name: 'Zed' });
  await screen.answer('global.agents.read', agent('Zed', { custom: true }));
  expect(() => button('Reset to default')).toThrow(); // a custom agent has no default
  click('Delete agent');
  click('Delete');
  expect(screen.calls('global.agents.change').at(-1)).toEqual({ op: 'remove', name: 'Zed' });
  act(() => screen.root.unmount());
});

test('the Documents link opens the packs of the project Settings was opened from', async () => {
  window.location.hash = '#/settings/agents?from=p1';
  const screen = renderAgents();
  screen.show('agents', LISTED);
  await screen.answer('global.agents.read', agent('Lead'));
  expect(document.querySelector('a[href="#/p/p1/documents?tab=packs"]')?.textContent).toBe('Documents');
  window.location.hash = '';
  act(() => screen.root.unmount());
});

test('Relay tools is a read-only summary of the context\'s real tools, packs and workspace access are gone, and leaving unsaved edits asks first', async () => {
  const screen = renderAgents();
  screen.show('agents', LISTED);
  await screen.answer('global.agents.read', agent('Lead'));
  // knowledge is project-scoped: no project view is read here, no pack is offered, only a pointer to the Documents screen
  expect(screen.subscribed()).toEqual(['agents']);
  expect(document.querySelector('a[href="#/home"]')?.textContent).toBe('Documents');

  // the dead editable picker is gone; Lead's summary counts the tools its context really has, never the stored empty list
  for (const gone of ['Add tool', 'All tools']) expect(() => button(gone)).toThrow();
  const lead = Object.keys(TOOL_REGISTRY).filter((name) => TOOL_REGISTRY[name]?.audiences.includes('lead')).sort();
  const summaryButton = button(`Lead · ${lead.length} tools`);
  expect(lead.length).toBeGreaterThan(0);
  act(() => summaryButton.click());
  expect(Array.from(document.querySelectorAll('ul[aria-label="Relay tools"] li')).map((each) => each.textContent)).toEqual(lead);
  expect(document.querySelector('ul[aria-label="Relay tools"] button')).toBeNull(); // nothing in it can be removed

  expect(document.querySelector('[aria-label="Workspace access"]')).toBeNull();
  expect(document.body.textContent).not.toContain('Workspace access');

  fill('Role', 'planner');
  expect(button('Save').disabled).toBe(false);
  act(() => (document.querySelectorAll<HTMLButtonElement>('[role="option"]')[2]?.click(), undefined));
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('Your unsaved changes to Lead will be lost.');
  click('Cancel');
  expect(roleField()).toBe('planner'); // cancelling keeps the draft
  expect(screen.calls('global.agents.read')).toEqual([{ name: 'Lead' }]);
  act(() => (document.querySelectorAll<HTMLButtonElement>('[role="option"]')[2]?.click(), undefined));
  click('Discard');
  expect(screen.calls('global.agents.read').at(-1)).toEqual({ name: 'Coder' });
  await screen.answer('global.agents.read', agent('Coder'));
  const worker = Object.keys(TOOL_REGISTRY).filter((name) => TOOL_REGISTRY[name]?.audiences.includes('worker'));
  expect(() => button(`Worker · ${worker.length} tools`)).not.toThrow();
  act(() => screen.root.unmount());
});

test('with no agents listed the screen offers to create one instead of loading forever', () => {
  const screen = renderAgents();
  screen.show('agents', { agents: [] });
  expect(document.body.textContent).toContain('No agents yet');
  expect(document.body.textContent).not.toContain('Loading');
  expect(screen.calls('global.agents.read')).toEqual([]);
  click('New agent');
  fill('Name', 'Helper');
  click('Create');
  expect(options()).toEqual(['Helper']);
  expect(button('Save').disabled).toBe(false);
  act(() => screen.root.unmount());
});

const instructions = () => document.querySelector('textarea')?.value;
const roleField = () => (document.getElementById(Array.from(document.querySelectorAll('label')).find((each) => each.textContent === 'Role')?.htmlFor ?? '') as HTMLInputElement).value;
const editing = () => document.querySelector('section')?.getAttribute('aria-label') ?? document.body.textContent;

test('a built-in agent resets to its default after confirming, its draft and saved copy both replaced', async () => {
  const screen = renderAgents();
  screen.show('agents', LISTED);
  await screen.answer('global.agents.read', agent('Lead', { role: 'planner', instructions: 'Mine.' }));
  fill('Role', 'edited');
  click('Reset to default');
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Lead's role and instructions go back to Relay's default");
  click('Cancel');
  expect(screen.calls('global.agents.change')).toEqual([]);

  click('Reset to default');
  click('Reset');
  expect(screen.calls('global.agents.change')).toEqual([{ op: 'reset', name: 'Lead' }]);
  expect(button('Reset to default').disabled).toBe(true);
  await screen.answer('global.agents.change', DONE);
  await screen.answer('global.agents.read', agent('Lead'));
  expect({ role: roleField(), instructions: instructions(), save: button('Save').disabled }).toEqual({ role: 'lead', instructions: 'Plan.', save: true });
  act(() => screen.root.unmount());
});

test('an agents patch from elsewhere re-reads the shown agent: its draft follows unless edited, and only the newest read lands', async () => {
  const screen = renderAgents();
  screen.show('agents', LISTED);
  await screen.answer('global.agents.read', agent('Lead'));

  screen.show('agents', LISTED); // the same list: an instructions-only change elsewhere
  expect(screen.calls('global.agents.read')).toHaveLength(2);
  await screen.answer('global.agents.read', agent('Lead', { instructions: 'Theirs.' }));
  expect({ instructions: instructions(), save: button('Save').disabled }).toEqual({ instructions: 'Theirs.', save: true });

  fill('Role', 'mine');
  for (let n = 0; n < 3; n += 1) screen.show('agents', LISTED);
  await screen.answer('global.agents.read', agent('Lead', { instructions: 'Newest.' }));
  // older reads answering late, either way, change nothing: had this one landed, undoing the edit would leave none
  await screen.answer('global.agents.read', agent('Lead', { instructions: 'Theirs.' }), -3);
  await screen.fail('global.agents.read', 'stale failure', -2);
  // the edited draft stays; its saved copy is the newest, so undoing the edit still leaves a change to save
  expect({ role: roleField(), instructions: instructions() }).toEqual({ role: 'mine', instructions: 'Theirs.' });
  fill('Role', 'lead');
  expect(button('Save').disabled).toBe(false);
  expect(document.querySelector('[role="alert"]')).toBeNull();
  act(() => screen.root.unmount());
});

test('a save reads back once despite its own patch, and a failed one still says why and reads a change made elsewhere meanwhile', async () => {
  const screen = renderAgents();
  screen.show('agents', LISTED);
  await screen.answer('global.agents.read', agent('Lead'));
  fill('Role', 'planner');
  click('Save');
  screen.show('agents', LISTED); // the save's own patch
  expect(screen.calls('global.agents.read')).toHaveLength(1);
  await screen.answer('global.agents.change', DONE);
  expect(screen.calls('global.agents.read')).toHaveLength(2);
  await screen.answer('global.agents.read', agent('Lead', { role: 'planner' }));

  fill('Role', 'again');
  click('Save');
  screen.show('agents', LISTED);
  await screen.fail('global.agents.change', 'refused');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('refused');
  expect(screen.calls('global.agents.read')).toHaveLength(3);
  await screen.answer('global.agents.read', agent('Lead', { role: 'planner', instructions: 'Theirs.' }));
  expect({ role: roleField(), alert: document.querySelector('[role="alert"]')?.textContent }).toEqual({ role: 'again', alert: 'refused' });
  act(() => screen.root.unmount());
});

test('switching agents while a save or reset is on its way never stalls the agent switched to', async () => {
  const screen = renderAgents();
  screen.show('agents', LISTED);
  await screen.answer('global.agents.read', agent('Lead'));
  fill('Role', 'planner');
  click('Save');
  pick('Coder');
  click('Discard');
  await screen.answer('global.agents.change', DONE);
  await screen.answer('global.agents.read', agent('Coder'));
  expect(editing()).toBe('Coder');

  click('Reset to default');
  click('Reset');
  pick('Architect');
  await screen.answer('global.agents.change', DONE, -1);
  await screen.answer('global.agents.read', agent('Architect'));
  expect(editing()).toBe('Architect');
  expect(screen.calls('global.agents.read')).toEqual([{ name: 'Lead' }, { name: 'Coder' }, { name: 'Architect' }]);
  act(() => screen.root.unmount());
});

test('the shown agent deleted elsewhere falls back to the first listed, never reading the deleted one', async () => {
  const screen = renderAgents();
  screen.show('agents', LISTED);
  await screen.answer('global.agents.read', agent('Lead'));
  pick('Zed');
  await screen.answer('global.agents.read', agent('Zed', { custom: true }));
  screen.show('agents', { agents: LISTED.agents.filter((each) => each.name !== 'Zed') });
  expect(screen.calls('global.agents.read')).toEqual([{ name: 'Lead' }, { name: 'Zed' }, { name: 'Lead' }]);
  await screen.answer('global.agents.read', agent('Lead'));
  expect(editing()).toBe('Lead');
  act(() => screen.root.unmount());
});
