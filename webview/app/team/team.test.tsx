import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { act } from 'react';
import type { createRoot as CreateRootFn } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Bridge } from '../bridge';
import type { Dashboard, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { AgentEdit, Team, TeamAgent } from '../../../src/shared/contracts/team';
import { connect } from '../bridge';
import { chatCacheOf } from '../chat/ChatView';
import { AgentList } from '../shell/Sections';
import { AgentEditor, AgentForm, AgentRead, agentSentences, applyRemoveFromTeam, applySaveToTeam, Choice, formValuesOf, TIER_CHOICES, tierChoiceOf, YesNo } from './AgentEditor';
import { liveStates, modelName, SOURCE_LABEL } from './TeamTab';

const agent = (name: string, more: Partial<TeamAgent> = {}): TeamAgent => ({ name, description: null, icon: null, effort: null, mode: null, tier: 'standard', handoffs: [], knowledge: [], maxRounds: 3, readOnly: false, access: null, isDefault: false, nativeSubagents: true, source: 'builtin', canReset: false, checks: [], ...more });
const team: Team = {
  agents: [agent('Lead', { icon: 'compass', effort: 'medium', tier: 'deep', isDefault: true, handoffs: ['Coder'], description: 'Plans' }), agent('Coder', { tier: 'standard', source: 'builtin_changed', canReset: true }), agent('Loner', { tier: 'fast', source: 'yours' })],
  runners: ['Claude Code', 'Antigravity'],
  problems: [],
  catalog: { 'Claude Code': { models: [{ id: 'fable', label: 'Fable 5.2' }, { id: 'opus', label: 'Opus 5.5' }], efforts: ['low', 'medium', 'high'], modes: ['auto', 'plan'] }, Antigravity: { models: [{ id: 'gemini-4-argon', label: 'gemini-4-argon' }], efforts: ['low', 'medium', 'high'], modes: [] } },
  topics: [{ name: 'overview', title: 'Overview', everyone: true }, { name: 'parser', title: 'The parser', everyone: false }],
};

// A small DOM, enough for React to render and for clicks, mouse-downs and typing to reach it in plain Node
class FakeNode {
  nodeType: number;
  nodeName: string;
  tagName: string;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  listeners = new Map<string, { fn: (event: any) => void; capture: boolean }[]>();
  private text = '';
  constructor(tag: string, doc: FakeDocument, nodeType = 1) {
    this.nodeType = nodeType;
    this.nodeName = nodeType === 3 ? '#text' : nodeType === 8 ? '#comment' : tag.toUpperCase();
    this.tagName = this.nodeName;
    this.ownerDocument = doc;
  }
  get namespaceURI(): string {
    return 'http://www.w3.org/1999/xhtml';
  }
  /** (React only reads an input event as a change on a text box) */
  get type(): string {
    return this.attrs.get('type') ?? '';
  }
  set type(next: string) {
    this.attrs.set('type', String(next));
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    const at = this.parentNode ? this.parentNode.childNodes.indexOf(this) : -1;
    return at >= 0 ? (this.parentNode?.childNodes[at + 1] ?? null) : null;
  }
  get nodeValue(): string {
    return this.text;
  }
  set nodeValue(next: string) {
    this.text = next ?? '';
  }
  get textContent(): string {
    return this.nodeType === 3 || this.nodeType === 8 ? this.text : this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(next: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this.text = String(next ?? '');
      return;
    }
    this.childNodes.forEach((child) => (child.parentNode = null));
    this.childNodes = next ? [Object.assign(this.ownerDocument.createTextNode(String(next)), { parentNode: this })] : [];
  }
  appendChild(child: FakeNode): FakeNode {
    return this.insertBefore(child, null);
  }
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    const at = ref ? this.childNodes.indexOf(ref) : -1;
    if (at >= 0) {
      this.childNodes.splice(at, 0, child);
    } else {
      this.childNodes.push(child);
    }
    return child;
  }
  removeChild(child: FakeNode): FakeNode {
    const at = this.childNodes.indexOf(child);
    if (at >= 0) {
      this.childNodes.splice(at, 1);
      child.parentNode = null;
    }
    return child;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  focus(): void {
    this.ownerDocument.activeElement = this;
  }
  blur(): void {
    this.ownerDocument.activeElement = null;
  }
  contains(other: FakeNode | null): boolean {
    for (let at = other; at; at = at.parentNode) {
      if (at === this) {
        return true;
      }
    }
    return false;
  }
  addEventListener(type: string, fn: (event: any) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), { fn, capture }]);
  }
  removeEventListener(type: string, fn: (event: any) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((entry) => entry.fn !== fn || entry.capture !== capture));
  }
  dispatchEvent(event: Record<string, any>): boolean {
    const chain: FakeNode[] = [this];
    for (let at = this.parentNode; at; at = at.parentNode) {
      chain.unshift(at);
    }
    let stopped = false;
    const evt: Record<string, any> = { ...event, target: this, currentTarget: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { stopped = true; } };
    const phase = (node: FakeNode, capture: boolean) => {
      for (const entry of (node.listeners.get(String(evt.type)) ?? []).filter((item) => item.capture === capture)) {
        evt.currentTarget = node;
        entry.fn(evt);
      }
    };
    chain.forEach((node) => !stopped && phase(node, true));
    if (evt.bubbles !== false) {
      [...chain].reverse().forEach((node) => !stopped && phase(node, false));
    }
    return !evt.defaultPrevented;
  }
  findAll(predicate: (node: FakeNode) => boolean): FakeNode[] {
    const out: FakeNode[] = [];
    const walk = (node: FakeNode) => node.childNodes.forEach((child) => (child.nodeType === 1 && predicate(child) && out.push(child), walk(child)));
    walk(this);
    return out;
  }
}

class FakeDocument extends FakeNode {
  body: FakeNode;
  documentElement: FakeNode;
  activeElement: FakeNode | null = null;
  defaultView: any = null;
  // (React checks for these to know the document has input and change events)
  oninput: any = null;
  onchange: any = null;
  constructor() {
    super('#document', null as unknown as FakeDocument, 9);
    this.ownerDocument = this;
    this.documentElement = new FakeNode('html', this);
    this.body = new FakeNode('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  createElement(tag: string): FakeNode {
    return new FakeNode(tag, this);
  }
  createElementNS(_ns: string, tag: string): FakeNode {
    return new FakeNode(tag, this);
  }
  createTextNode(text: string): FakeNode {
    return Object.assign(new FakeNode('#text', this, 3), { nodeValue: text });
  }
  createComment(text: string): FakeNode {
    return Object.assign(new FakeNode('#comment', this, 8), { nodeValue: text });
  }
}

function installFakeDom() {
  const keys = ['window', 'document', 'Node', 'HTMLElement', 'HTMLIFrameElement', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT'] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, (globalThis as any)[key]]));
  const frames = new Set<ReturnType<typeof setTimeout>>();
  const requestAnimationFrame = (run: (at: number) => void) => {
    const timer = setTimeout(() => (frames.delete(timer), run(Date.now())), 0);
    frames.add(timer);
    return timer;
  };
  const cancelAnimationFrame = (timer: ReturnType<typeof setTimeout>) => (clearTimeout(timer), frames.delete(timer));
  const doc = new FakeDocument();
  const win = { document: doc, innerWidth: 1400, innerHeight: 900, Node: FakeNode, HTMLElement: FakeNode, HTMLIFrameElement: class {}, requestAnimationFrame, cancelAnimationFrame, addEventListener: doc.addEventListener.bind(doc), removeEventListener: doc.removeEventListener.bind(doc) };
  doc.defaultView = win;
  Object.assign(globalThis as any, { window: win, document: doc, Node: FakeNode, HTMLElement: FakeNode, HTMLIFrameElement: win.HTMLIFrameElement, requestAnimationFrame, cancelAnimationFrame, IS_REACT_ACT_ENVIRONMENT: true });
  return { doc, restore: () => (frames.forEach((timer) => clearTimeout(timer)), Object.assign(globalThis as any, saved)) };
}

function click(node: FakeNode) {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
}

suite('Team tab and agent editor', () => {
  test('agent sources are purely global (built-in, built-in changed, yours)', () => {
    assert.deepEqual(Object.keys(SOURCE_LABEL), ['builtin', 'builtin_changed', 'yours']);
  });

  test('live states come from the trees of work; needing you outranks working', () => {
    const node = (name: string, state: WorkNode['state'], children: WorkNode[] = []): WorkNode => ({ sessionId: name + state, agent: name, headline: null, state, activity: '', since: null, reasons: [], result: null, dispatchId: null, startedAt: null, endedAt: null, verdict: null, children });
    const dashboard = { needsYou: [], yourTurn: [], recent: [], usage: [], now: [{ sessionId: 'a', title: '', runId: null, active: true, stage: 'working', why: '', asks: false, loops: [], updatedAt: 0, startedAt: 0, endedAt: null, root: node('Lead', 'idle', [node('Coder', 'working'), node('Coder', 'waiting'), node('Critic', 'done')]) }] } as Dashboard;
    assert.deepEqual([...liveStates(dashboard)], [['Coder', 'waiting']]);
  });

  test('an agent is read as a few sentences of what is set beyond the usual, then its instructions as text', () => {
    const shared: AgentEdit = { name: 'Lead', scope: 'shared', exists: true, own: { agent: 'Claude Code', model: 'fable', effort: 'medium', icon: 'compass', description: 'Plans the work', default: 'true', handoffs: 'Coder, Loner', fallbacks: 'Antigravity/gemini-4-argon, opus', 'native-subagents': 'false' }, instructions: '# Lead\n\nPlan first.', source: 'builtin', canReset: false };
    const html = renderToStaticMarkup(<AgentRead team={team} name="Lead" values={shared.own} instructions={shared.instructions} />);
    assert.doesNotMatch(html, /<input|k-select-btn|<textarea|<button|k-panel|k-facts/, 'nothing to change while it is read, and no panels');
    assert.match(html, /<p class="agent-says">Runs on the Deep tier, thinking at medium · starts new chats · may give work to Coder, Loner\.<\/p>/, 'its tier from the team view, and nothing of an AI tool, model or fallbacks');
    assert.doesNotMatch(html, /compass|helpers|tries|usual|overview|Plans the work|for this project|Claude Code|Fable|Antigravity|usage runs out/);
    assert.match(renderToStaticMarkup(<AgentRead team={team} name="Lead" values={{ tier: 'fast' }} instructions="" />), /Runs on the Fast tier · may use/, "the file's own tier wins");
    assert.match(html, /<\/p><div class="agent-text"><div class="md"><h1>Lead<\/h1><p>Plan first\.<\/p><\/div><\/div>$/);
    assert.deepEqual(agentSentences(team, { agent: 'Claude Code', 'max-rounds': '5', access: 'read-only', knowledge: 'parser', 'native-subagents': 'true' }), ["may use its AI tool's own helpers", '5 tries for a build, check and review', 'read only: it cannot change files', 'is given The parser']);
    assert.deepEqual(agentSentences(team, { agent: 'Cursor', 'max-rounds': '3' }), ["may use its AI tool's own helpers"], 'helpers are used unless it says no');
  });

  test('a model is shown by the name its AI tool gives it, else as written', () => {
    assert.deepEqual([modelName(team.catalog, 'Claude Code', 'fable'), modelName(team.catalog, 'Claude Code', 'OPUS'), modelName(team.catalog, 'Claude Code', 'Opus 5.5'), modelName(team.catalog, 'Claude Code', 'sonnet'), modelName(team.catalog, 'Cursor', 'gpt-6')], ['Fable 5.2', 'Opus 5.5', 'Opus 5.5', 'sonnet', 'gpt-6']);
  });

  test('the global agent form renders all fields cleanly with no project-override or scope chrome', () => {
    const html = renderToStaticMarkup(<AgentForm team={team} isNew={false} name="Lead" values={{ agent: 'Claude Code', model: 'fable', handoffs: 'Loner', knowledge: 'parser, gone', access: 'read-only' }} instructions="You lead." onName={() => undefined} onValue={() => undefined} onInstructions={() => undefined} detailsOpen />);
    assert.match(html, /<input type="text" disabled="" value="Lead"\/>/);
    assert.match(html, /<input type="checkbox" checked=""\/>.*Loner<\/label>/);
    assert.match(html, /<label class="check" title="The parser"><input type="checkbox" checked=""\/> parser<\/label><label class="check" title=""><input type="checkbox" checked=""\/> gone \(not found\)<\/label>/);
    assert.match(html, /Every agent is given anyway: overview\./);
    assert.equal(/aria-label="Mode"|Same as the shared agent|Changed for this project|Added for this project|Use the shared agent|Promote to shared|Clear project override/.test(html), false);
  });

  test('tier-choice-only: what it runs on is one of three tiers, pressed from the file, else from the team view', () => {
    const form = (values: Record<string, string>, name = 'Coder', isNew = false) =>
      renderToStaticMarkup(<AgentForm team={team} isNew={isNew} name={name} values={values} instructions="" onName={() => undefined} onValue={() => undefined} onInstructions={() => undefined} />);
    const pressed = (html: string) => [...html.matchAll(/<button type="button" aria-pressed="true">([^<]+)<\/button>/g)].map((match) => match[1]);
    const tiers = (html: string) => [...(html.match(/role="group" aria-label="Tier">(.*?)<\/span>/)?.[1] ?? '').matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((match) => match[1]);
    assert.deepEqual(TIER_CHOICES.map((choice) => choice.label), ['Fast', 'Standard', 'Deep']);

    const resolved = form({});
    assert.deepEqual(tiers(resolved), ['Fast', 'Standard', 'Deep'], 'three tiers, no Custom pin');
    assert.doesNotMatch(resolved, /Custom pin/);
    assert.deepEqual(pressed(resolved), ['Standard'], 'no tier in the file: the tier the team view resolved');
    assert.deepEqual(pressed(form({ tier: 'Deep' })), ['Deep'], "the file's own tier");
    assert.deepEqual(pressed(form({ tier: 'nonsense' }, 'Lead')), ['Deep'], 'a word that is no tier reads as the resolved one');
    assert.deepEqual(pressed(form({}, '', true)), [], 'a new agent has no tier until one is pressed');
    assert.match(resolved, /<span class="hint">What each tier runs on is set once for every agent, in Global Settings under Model tiers\.<\/span>/);

    assert.equal(tierChoiceOf({ tier: 'Standard' }, 'deep'), 'standard');
    assert.equal(tierChoiceOf({}, 'fast'), 'fast');
    assert.equal(tierChoiceOf({}, null), '');
  });

  test('global-agent-editor-spatial: flat hairline rows, 220px | 1fr on desktop and one column on a phone, advanced fields behind a closed More details', () => {
    const html = renderToStaticMarkup(<AgentForm team={team} isNew={false} name="Coder" values={{ description: 'Codes', handoffs: 'Lead' }} instructions="Code." onName={() => undefined} onValue={() => undefined} onInstructions={() => undefined} />);
    assert.match(html, /^<div class="ag-form">/);
    assert.doesNotMatch(html, /k-panel|form-body/, 'no panels: one level of surface');
    const names = [...html.matchAll(/<span class="k-field-name">([^<]+)<\/span>/g)].map((match) => match[1]);
    assert.deepEqual(names, ['Name', 'What it is for', 'Tier', 'How hard it thinks', 'Instructions'], 'what most edits touch shows; the rest waits behind More details');
    assert.match(html, /<div class="ag-more"><button type="button" class="k-disc" aria-expanded="false">.*<span>More details<\/span><\/button><\/div><\/div>$/);
    assert.doesNotMatch(html, /type="checkbox"|May give work to|What it may do|Tries for a build/);
    const open = renderToStaticMarkup(<AgentForm team={team} isNew={false} name="Coder" values={{ handoffs: 'Lead' }} instructions="" onName={() => undefined} onValue={() => undefined} onInstructions={() => undefined} detailsOpen />);
    const more = open.slice(open.indexOf('class="ag-more"'));
    assert.deepEqual([...more.matchAll(/<span class="k-field-name">([^<]+)<\/span>/g)].map((match) => match[1]), ['Icon', 'New chats start with this agent', "May use its AI tool&#x27;s own helpers", 'May give work to', 'Tries for a build, check and review', 'What it may do', 'Knowledge topics it is given']);
    assert.match(more, /aria-expanded="true"/);

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const css = (require(path.join(process.cwd(), 'scripts', 'app-styles.cjs')) as { styleFiles(root: string): { screens: string[] } }).styleFiles(process.cwd()).screens.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    const rule = (selector: string, from = 0) => {
      const at = css.indexOf(`${selector} {`, from);
      assert.ok(at >= 0, `a rule for ${selector}`);
      return css.slice(at, css.indexOf('}', at));
    };
    assert.match(rule('.agent-editor .ag-form .field'), /grid-template-columns: 220px minmax\(0, 1fr\);[\s\S]*border-bottom: 1px solid var\(--r-line\);[\s\S]*min-width: 0;/);
    const phone = css.indexOf('@media (max-width: 899px) {\n  .agent-editor .ag-form .field {');
    assert.ok(phone >= 0, 'a phone rule for the form');
    assert.match(rule('.agent-editor .ag-form .field', phone), /grid-template-columns: minmax\(0, 1fr\);/);
    assert.match(rule('.sf-mobile .agent-editor .ag-form .field'), /grid-template-columns: minmax\(0, 1fr\);/);
    assert.match(css.slice(phone, css.indexOf('.sf-mobile .agent-editor .ag-form .field {')), /\.ag-row,\n  \.agent-editor \.k-disc,\n  \.agent-editor \.ag-form \.k-seg button,\n  \.agent-editor \.ag-form \.field input\[type='text'\],\n  \.agent-editor \.ag-form \.check \{\n    min-height: 44px;/, 'touch targets of 44px on a phone');
    assert.match(rule('.ag-row'), /grid-template-columns: auto minmax\(0, 1fr\) auto;[\s\S]*min-height: 48px;[\s\S]*min-width: 0;[\s\S]*border-bottom: 1px solid var\(--r-line\);/, 'the list: full-bleed hairline rows that never push sideways');
    assert.match(css, /\n\.ag-row-t span \{\n  font-size: var\(--k-t-sm\);/, 'what it is for: one quiet line');
  });

  test('no-model-fields: no AI tool, model or fallbacks; how hard it thinks is its tier\'s effort, low, medium or high', () => {
    const html = renderToStaticMarkup(<AgentForm team={team} isNew={false} name="Coder" values={{ agent: 'Claude Code', model: 'opus', fallbacks: 'Antigravity/gemini-4-argon' }} instructions="" onName={() => undefined} onValue={() => undefined} onInstructions={() => undefined} />);
    assert.doesNotMatch(html, /aria-label="AI tool"|aria-label="Model"|>AI tool<|>Model<|If its usage runs out|Model and fallbacks|Add a fallback|Claude Code|opus|Antigravity/);
    assert.deepEqual([...html.matchAll(/class="k-disc" aria-expanded="(true|false)">.*?<span>([^<]+)<\/span><\/button>/g)].map((match) => `${match[2]}:${match[1]}`), ['More details:false'], 'one disclosure, More details, closed: never a model or fallbacks fold');
    const efforts = (values: Record<string, string>) => {
      const list = renderToStaticMarkup(<AgentForm team={team} isNew={false} name="Coder" values={values} instructions="" onName={() => undefined} onValue={() => undefined} onInstructions={() => undefined} />).match(/role="listbox" aria-label="How hard it thinks"[^>]*>(.*?)<\/ul>/)?.[1] ?? '';
      return [...list.matchAll(/aria-selected="(true|false)"[^>]*><span class="k-select-tick" aria-hidden="true">✓?<\/span><span>([^<]+)<\/span>/g)].map((match) => (match[1] === 'true' ? `[${match[2]}]` : match[2]));
    };
    assert.deepEqual(efforts({}), ['[Its tier&#x27;s effort]', 'low', 'medium', 'high']);
    assert.deepEqual(efforts({ effort: 'high' }), ['Its tier&#x27;s effort', 'low', 'medium', '[high]']);
    assert.deepEqual(efforts({ effort: 'max' }), ['Its tier&#x27;s effort', 'low', 'medium', 'high', '[max]'], "the file's own word is kept and shown");
    assert.deepEqual(formValuesOf({ agent: 'Claude Code', model: 'opus', fallbacks: 'x/', effort: 'low', tier: 'deep' }), { effort: 'low', tier: 'deep' });
  });

  test('untouched-save-clean: pressing a tier sends it; saving an untouched built-in sends no tier, AI tool, model or fallbacks', async () => {
    const dom = installFakeDom();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      const seg = (label: string) => {
        const group = container.findAll((node) => node.getAttribute('aria-label') === 'Tier')[0];
        const found = group.findAll((node) => node.tagName === 'BUTTON' && node.textContent === label)[0];
        assert.ok(found, `Expected "${label}"`);
        return found;
      };
      const saves: { values: Record<string, string> }[] = [];
      // (a built-in file as Relay once shipped it: an AI tool, model and fallbacks of its own, and no tier)
      const edit: AgentEdit = { name: 'Coder', scope: 'shared', exists: true, own: { agent: 'Claude Code', model: 'opus', fallbacks: 'Antigravity/gemini-4-argon', effort: 'medium', description: 'Codes', handoffs: 'Loner' }, instructions: 'Code.', source: 'builtin', canReset: false };
      const bridge = {
        host: async (name: string, params: { values: Record<string, string> }) => {
          if (name === 'host.team.read') {
            return { ok: true, value: { edit, problem: null } };
          }
          if (name === 'host.team.save') {
            saves.push(params);
            return { ok: true, value: { problem: null } };
          }
          return { ok: false, error: { code: 'not_found', issues: ['unhandled'] } };
        },
        peekView: (view: string) => (view === 'team' ? team : undefined),
        watchView: () => () => undefined,
        on: () => () => undefined,
      } as unknown as Bridge;
      const open = async () => {
        await act(async () => root.render(<></>));
        await act(async () => {
          root.render(<AgentEditor bridge={bridge} agentName="Coder" start="edit" />);
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      };
      const save = async () => {
        const button = container.findAll((node) => node.tagName === 'BUTTON' && node.textContent === 'Save')[0];
        assert.ok(button, 'a Save button');
        await act(async () => {
          click(button);
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      };

      await open();
      assert.equal(seg('Standard').getAttribute('aria-pressed'), 'true', 'the resolved tier is pressed');
      // (what sits behind the closed More details, its hand-offs here, is kept and saved just as it was)
      assert.equal(container.findAll((node) => node.getAttribute('aria-label') === 'Instructions').length, 1);
      assert.equal(container.findAll((node) => node.getAttribute('type') === 'checkbox').length, 0, 'More details starts closed');
      await save();
      assert.deepEqual(saves[0].values, { effort: 'medium', description: 'Codes', handoffs: 'Loner' });

      await open();
      await act(async () => click(seg('Deep')));
      assert.equal(seg('Deep').getAttribute('aria-pressed'), 'true');
      await save();
      assert.deepEqual(saves[1].values, { effort: 'medium', description: 'Codes', handoffs: 'Loner', tier: 'deep' });
    } finally {
      await act(async () => root.unmount());
      dom.restore();
    }
  });

  test('a choice keeps a value that is not in its list, and matches a model by the name the tool shows', () => {
    const models = team.catalog['Claude Code'].models;
    const draw = (value: string | undefined) => renderToStaticMarkup(<Choice label="Model" value={value} options={models} empty="The tool's own choice" onChange={() => undefined} />);
    assert.match(draw(undefined), /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>The tool&#x27;s own choice<\/span><\/li>/);
    assert.match(draw('Opus 5.5'), /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Opus 5\.5<\/span><\/li>/);
    assert.match(draw('sonnet'), /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>sonnet<\/span><\/li><li data-i="\d+" role="option" aria-selected="false" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true"><\/span><span>Something else…<\/span><\/li>/);
    assert.equal(draw('fable').includes('<input'), false);
  });

  test('a yes/no setting writes nothing when it is left at its default', () => {
    const picked: string[] = [];
    const render = (value: string | undefined, fallback: boolean) => renderToStaticMarkup(<YesNo value={value} fallback={fallback} onChange={(next) => picked.push(next)} />);
    assert.match(render(undefined, true), /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Yes<\/span><\/li>/);
    assert.match(render('false', true), /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>No<\/span><\/li>/);
    assert.doesNotMatch(render(undefined, false), /Same as the shared agent/);
  });
});

suite('AgentEditor global-only UI, live team updates, and ChatView cache invalidation', () => {
  test('AgentEditor renders without scope picker, scope tabs, or project-override controls on both existing and new agents', () => {
    let deliver: (data: unknown) => void = () => undefined;
    const bridge = connect({
      postMessage: () => undefined,
      onMessage: (handler) => {
        deliver = handler;
      },
      getState: () => undefined,
      setState: () => undefined,
    });
    const unwatch = bridge.watchView('team', () => undefined);
    deliver({ type: 'view', view: 'team', version: 1, value: team });

    const existingHtml = renderToStaticMarkup(<AgentEditor bridge={bridge} agentName="Coder" scope={undefined} start="read" />);
    assert.doesNotMatch(existingHtml, /role="tablist"|In every project|Changes for this project only|Project override active|Promote to shared|Clear project override/);

    const newHtml = renderToStaticMarkup(<AgentEditor bridge={bridge} agentName={undefined} scope={undefined} start="edit" />);
    assert.doesNotMatch(newHtml, /Where it lives|This project only|In every project/);
    assert.match(newHtml, /New agent/);
    unwatch();
  });

  test('saving or removing a global agent updates the team view layer and AgentList immediately', () => {
    let deliver: (data: unknown) => void = () => undefined;
    const bridge = connect({
      postMessage: () => undefined,
      onMessage: (handler) => {
        deliver = handler;
      },
      getState: () => undefined,
      setState: () => undefined,
    });
    let latestTeam: Team | undefined;
    const unwatch = bridge.watchView('team', (value) => {
      latestTeam = value as Team;
    });
    deliver({ type: 'view', view: 'team', version: 1, value: team });

    const layer = bridge.layer('team', (current: Team) =>
      applySaveToTeam(current, {
        name: 'Coder',
        values: { tier: 'deep', effort: 'high' },
      }),
    );
    assert.equal(latestTeam?.agents.find((one) => one.name === 'Coder')?.tier, 'deep');
    assert.equal(latestTeam?.agents.find((one) => one.name === 'Coder')?.effort, 'high');
    assert.equal(latestTeam?.agents.find((one) => one.name === 'Coder')?.source, 'builtin_changed');
    const listHtml = renderToStaticMarkup(<AgentList agents={latestTeam?.agents} catalog={latestTeam?.catalog ?? {}} dashboard={undefined} asking={new Set()} selected="Coder" onPick={() => undefined} onNew={() => undefined} onMap={() => undefined} />);
    assert.match(listHtml, /<b>Coder<\/b>/);
    layer.settle(false);
    assert.equal(latestTeam?.agents.find((one) => one.name === 'Coder')?.tier, 'standard', 'failing save reverts optimistic layer');

    const removeLayer = bridge.layer(
      'team',
      (current: Team) => applyRemoveFromTeam(current, { name: 'Loner' }),
      (real: Team) => !real.agents.some((one) => one.name === 'Loner'),
    );
    assert.equal(latestTeam?.agents.some((one) => one.name === 'Loner'), false);
    removeLayer.settle(true);
    deliver({
      type: 'view',
      view: 'team',
      version: 2,
      value: {
        ...team,
        agents: team.agents.filter((one) => one.name !== 'Loner'),
      },
    });
    assert.deepEqual(
      latestTeam?.agents.map((one) => one.name),
      ['Lead', 'Coder'],
    );

    // Non-default agents with multiple handoffs sort alphabetically regardless of handoff count (matching buildTeam)
    const multiHandoffTeam: Team = {
      ...team,
      agents: [
        agent('Lead', { isDefault: true, handoffs: ['Zeta'] }),
        agent('Zeta', { handoffs: ['Lead', 'Coder', 'Alpha'] }),
        agent('Alpha', { handoffs: ['Lead'] }),
        agent('Coder'),
      ],
    };
    const sortedAfterZetaSave = applySaveToTeam(multiHandoffTeam, {
      name: 'Zeta',
      values: { agent: 'Claude Code', handoffs: 'Lead, Coder' },
    });
    assert.deepEqual(
      sortedAfterZetaSave.agents.map((one) => one.name),
      ['Lead', 'Alpha', 'Zeta', 'Coder'],
    );
    const sortedAfterAlphaSave = applySaveToTeam(multiHandoffTeam, {
      name: 'Alpha',
      values: { agent: 'Claude Code', handoffs: 'Lead, Coder, Zeta' },
    });
    assert.deepEqual(
      sortedAfterAlphaSave.agents.map((one) => one.name),
      ['Lead', 'Alpha', 'Zeta', 'Coder'],
    );
    unwatch();
  });

  test('ChatView cache invalidates team and icons immediately when a team topic arrives, even while unmounted', () => {
    let deliver: (data: unknown) => void = () => undefined;
    const bridge = connect({
      postMessage: () => undefined,
      onMessage: (handler) => {
        deliver = handler;
      },
      getState: () => undefined,
      setState: () => undefined,
    });
    const cache = chatCacheOf(bridge);
    cache.team = team;
    cache.icons = new Map([['Lead', 'compass']]);
    assert.ok(chatCacheOf(bridge).team);
    assert.ok(chatCacheOf(bridge).icons);

    deliver({ type: 'topic', topic: 'team' });
    assert.equal(chatCacheOf(bridge).team, undefined);
    assert.equal(chatCacheOf(bridge).icons, undefined);
  });
});
