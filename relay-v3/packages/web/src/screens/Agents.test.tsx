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
function renderAgents(projectId: string | null = null) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><Agents projectId={projectId} /></TooltipProvider></TransportProvider>));
  let rev = 0;
  const show = (name: string, value: object) => {
    const subId = sent.find((message) => message.view?.name === name)?.subId;
    act(() => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: ++rev, view: { name, value } })));
  };
  const calls = (name: string) => sent.filter((message) => message.call?.name === name).map((message) => message.call?.input);
  const answer = async (name: string, output: object) => {
    const call = sent.findLast((message) => message.call?.name === name);
    await act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: call?.callId, answer: { name, output } })));
  };
  const fail = async (name: string, message: string) => {
    const call = sent.findLast((each) => each.call?.name === name);
    await act(async () => events?.message(JSON.stringify({ type: 'rpc.error', callId: call?.callId, error: { code: 'failed', message } })));
  };
  return { root, show, calls, answer, fail };
}

const summary = (name: string, extra: object = {}) => ({ name, role: name.toLowerCase(), readOnly: false, custom: false, ...extra });
const agent = (name: string, extra: object = {}) => ({ ...summary(name), instructions: 'Plan.', tools: [], knowledgePacks: [], ...extra });
const LISTED = { agents: [summary('Coder'), summary('Zed', { custom: true }), summary('Lead', { readOnly: true }), summary('Alpha', { custom: true }), summary('Architect')] };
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
  await screen.answer('global.agents.read', agent('Lead', { readOnly: true, tools: ['show_file'] }));
  expect(document.body.textContent).not.toMatch(/model|tier|effort/i);
  expect(() => button('Reset')).toThrow(); // no reset for built-ins: the server cannot serve it yet
  expect(() => button('Delete agent')).toThrow(); // built-ins are never deleted
  expect(button('Save').disabled).toBe(true);

  fill('Role', '  ');
  expect(button('Save').disabled).toBe(true); // a blank role is never sent
  fill('Role', ' planner ');
  click('Read & Write');
  click('Save');
  expect(screen.calls('global.agents.change')).toEqual([{ op: 'save', name: 'Lead', role: 'planner', instructions: 'Plan.', readOnly: false, knowledgePacks: [] }]);
  await screen.answer('global.agents.change', DONE);
  await screen.answer('global.agents.read', agent('Lead', { role: 'planner', tools: ['show_file'] }));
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
  expect(screen.calls('global.agents.change').at(-1)).toEqual({ op: 'save', name: 'Helper', role: 'Helper', instructions: '', readOnly: true, knowledgePacks: [] });
  await screen.answer('global.agents.change', DONE);
  await screen.answer('global.agents.read', agent('Helper', { custom: true, instructions: '', readOnly: true }));

  pick('Zed');
  expect(screen.calls('global.agents.read').at(-1)).toEqual({ name: 'Zed' });
  await screen.answer('global.agents.read', agent('Zed', { custom: true }));
  click('Delete agent');
  click('Delete');
  expect(screen.calls('global.agents.change').at(-1)).toEqual({ op: 'remove', name: 'Zed' });
  act(() => screen.root.unmount());
});

test('Relay tools is a read-only summary of the context\'s real tools, Workspace access is a highlighted group, and leaving unsaved edits asks first', async () => {
  const screen = renderAgents('p1');
  screen.show('agents', LISTED);
  screen.show('knowledge', { packs: [{ pack: 'ui-kit', title: 'UI kit', standing: 'fresh', files: [] }] });
  await screen.answer('global.agents.read', agent('Lead', { knowledgePacks: ['legacy'] }));
  const packPills = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-pressed][class*="rounded-[13px]"]'));
  expect(packPills().map((pill) => pill.textContent)).toEqual(['ui-kit', 'legacy']);

  // the dead editable picker is gone; Lead's summary counts the tools its context really has, never the stored empty list
  for (const gone of ['Add tool', 'All tools']) expect(() => button(gone)).toThrow();
  const lead = Object.keys(TOOL_REGISTRY).filter((name) => TOOL_REGISTRY[name]?.audiences.includes('lead')).sort();
  const summaryButton = button(`Lead · ${lead.length} tools`);
  expect(lead.length).toBeGreaterThan(0);
  act(() => summaryButton.click());
  expect(Array.from(document.querySelectorAll('ul[aria-label="Relay tools"] li')).map((each) => each.textContent)).toEqual(lead);
  expect(document.querySelector('ul[aria-label="Relay tools"] button')).toBeNull(); // nothing in it can be removed

  const chosen = document.querySelector('[role="radiogroup"][aria-label="Workspace access"] [aria-checked="true"]');
  expect(chosen?.textContent).toBe('Read & Write');
  expect(chosen?.className).toContain('bg-primary');
  expect(document.body.textContent).toContain('edit project files and run shell commands');

  act(() => packPills()[0]?.click());
  expect(button('Save').disabled).toBe(false);
  act(() => (document.querySelectorAll<HTMLButtonElement>('[role="option"]')[2]?.click(), undefined));
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('Your unsaved changes to Lead will be lost.');
  click('Cancel');
  expect(packPills()[0]?.getAttribute('aria-pressed')).toBe('true'); // cancelling keeps the draft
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
