import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Dashboard, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { AgentEdit, Team, TeamAgent } from '../../../src/shared/contracts/team';
import { AgentForm, ChangeSummary, Choice, Fallbacks, parseFallback, projectChanges, YesNo } from './AgentEditor';
import { AgentCard, TeamTree, liveStates, scopeOf, teamTree } from './TeamTab';
import { TeamNode, teamPicture } from './TeamMap';

const agent = (name: string, more: Partial<TeamAgent> = {}): TeamAgent => ({ name, description: null, icon: null, runsOn: 'Claude Code', model: null, effort: null, mode: null, fallbacks: [], handoffs: [], knowledge: [], maxRounds: 3, readOnly: false, access: null, isDefault: false, nativeSubagents: true, source: 'builtin', canReset: false, checks: [], ...more });
const team: Team = {
  agents: [agent('Lead', { icon: 'compass', model: 'fable', effort: 'medium', isDefault: true, handoffs: ['Coder', 'Ghost'], description: 'Plans' }), agent('Coder', { model: 'opus', source: 'project_change' }), agent('Loner', { source: 'project' })],
  runners: ['Claude Code', 'Antigravity'],
  problems: [],
  hasProject: true,
  catalog: { 'Claude Code': { models: [{ id: 'fable', label: 'Fable 5.2' }, { id: 'opus', label: 'Opus 5.5' }], efforts: ['low', 'medium', 'high'], modes: ['auto', 'plan'] }, Antigravity: { models: [{ id: 'gemini-4-argon', label: 'gemini-4-argon' }], efforts: ['low', 'medium', 'high'], modes: [] } },
  topics: [{ name: 'overview', title: 'Overview', everyone: true }, { name: 'parser', title: 'The parser', everyone: false }],
};

suite('Team tab and agent editor', () => {
  test('an agent card says who it is, what it runs on, where it comes from when that is not built in, what it is doing now, and what will not work', () => {
    const html = renderToStaticMarkup(<AgentCard agent={agent('Reviewer', { icon: 'eye', model: 'fable', effort: 'high', readOnly: true, source: 'builtin_changed', description: 'Reviews', checks: ['Runs on "Cursor", which is not set up.'] })} state="working" onOpen={() => undefined} />);
    assert.match(html, /<span class="agent-face" aria-hidden="true"><span class="codicon codicon-eye" aria-hidden="true"><\/span><\/span>/);
    assert.match(html, /<span class="node-agent">Reviewer<\/span><span class="read-only" title="Read only">/);
    // Changed for every project is the baseline: no mark for it. Only what is particular to this project is marked.
    assert.match(html, /<span class="agent-card-desc">Reviews<\/span><span class="agent-card-meta">Claude Code · fable · high<\/span>/);
    const marked = (source: 'builtin' | 'builtin_changed' | 'yours' | 'project' | 'project_change') => renderToStaticMarkup(<AgentCard agent={agent('Reviewer', { source })} state={undefined} onOpen={() => undefined} />).includes('agent-source');
    assert.deepEqual([marked('builtin'), marked('builtin_changed'), marked('yours'), marked('project'), marked('project_change')], [false, false, false, true, true]);
    assert.match(html, /class="k-chip tone-working">.*Working<\/span>/);
    assert.match(html, /class="k-card agent-tile has-checks"/);
    assert.match(html, /<span class="team-check">.*Runs on &quot;Cursor&quot;, which is not set up\.<\/span>/);
    const lead = renderToStaticMarkup(<AgentCard agent={team.agents[0]} state={undefined} onOpen={() => undefined} />);
    assert.match(lead, /class="k-card agent-tile is-lead"/);
    assert.match(lead, /starts new chats/);
    // A plain built-in carries no mark: only what differs is said
    assert.equal(lead.includes('agent-source'), false);
    assert.deepEqual([scopeOf('builtin'), scopeOf('builtin_changed'), scopeOf('yours'), scopeOf('project'), scopeOf('project_change')], ['shared', 'shared', 'shared', 'project', 'project_change']);
  });

  test('the team is one tree: each agent drawn once under the highest agent that gives it work, a pointer anywhere else', () => {
    const deep: Team = {
      ...team,
      agents: [
        agent('Lead', { isDefault: true, handoffs: ['Architect', 'Coder', 'Reviewer', 'Ghost'] }),
        agent('Architect', { handoffs: ['Reviewer', 'Scout'] }),
        agent('Coder', { handoffs: ['Reviewer', 'Lead'] }),
        agent('Reviewer'),
        agent('Scout'),
        agent('Loner'),
        agent('Ping', { handoffs: ['Pong'] }),
        agent('Pong', { handoffs: ['Ping'] }),
      ],
    };
    const shape = (node: ReturnType<typeof teamTree>['roots'][number]): unknown => (node.again ? `${node.name} (again)` : node.agent ? (node.children.length ? [node.name, node.children.map(shape)] : node.name) : `${node.name} (missing)`);
    const tree = teamTree(deep);
    assert.deepEqual(tree.roots.map(shape), [
      ['Lead', [['Architect', ['Reviewer (again)', 'Scout']], ['Coder', ['Reviewer (again)', 'Lead (again)']], 'Reviewer', 'Ghost (missing)']],
      // Two agents that only give work to each other still get a place
      ['Ping', [['Pong', ['Ping (again)']]]],
    ]);
    assert.deepEqual(tree.loose.map((entry) => entry.name), ['Loner']);
    const html = renderToStaticMarkup(<TeamTree team={deep} live={new Map([['Coder', 'working']])} onOpen={() => undefined} />);
    assert.match(html, /<div class="tree-children" aria-label="Lead may give work to"><div class="tree-branch"><div class="tree-node"><button type="button" class="k-card agent-tile" title="Change Architect">/);
    assert.match(html, /<button type="button" class="tree-ref" title="Reviewer is shown higher up">.*Reviewer <span class="hint">also<\/span><\/button>/);
    assert.match(html, /<div class="tree-ref missing">.*Ghost: there is no agent of that name<\/div>/);
    assert.match(html, /<div class="tree-loose"><h2>On their own<\/h2>.*title="Change Loner"/);
    assert.equal(html.split('title="Change Reviewer"').length - 1, 1);
    assert.equal(html.split('Working').length - 1, 1);
  });

  test('live states come from the trees of work; needing you outranks working', () => {
    const node = (name: string, state: WorkNode['state'], children: WorkNode[] = []): WorkNode => ({ sessionId: name + state, agent: name, headline: null, state, activity: '', since: null, reasons: [], result: null, dispatchId: null, startedAt: null, endedAt: null, verdict: null, children });
    const dashboard = { needsYou: [], yourTurn: [], recent: [], usage: [], now: [{ sessionId: 'a', title: '', runId: null, active: true, stage: 'working', why: '', asks: false, loops: [], updatedAt: 0, startedAt: 0, endedAt: null, root: node('Lead', 'idle', [node('Coder', 'working'), node('Coder', 'waiting'), node('Critic', 'done')]) }] } as Dashboard;
    assert.deepEqual([...liveStates(dashboard)], [['Coder', 'waiting']]);
  });

  test('the form for a project\'s changes offers "same as the shared agent" first, and shows its hand-offs as fixed', () => {
    const edit: AgentEdit = { name: 'Lead', scope: 'project_change', exists: false, own: {}, inherited: { agent: 'Claude Code', model: 'fable', effort: 'medium', icon: 'compass', handoffs: 'Coder', fallbacks: 'Antigravity/gemini-4-argon', 'read-only': 'false', default: 'true', 'native-subagents': 'false' }, instructions: '', baseInstructions: 'You lead.', source: 'builtin', canReset: false, hasProjectChange: false };
    const html = renderToStaticMarkup(<AgentForm edit={edit} team={team} isNew={false} name="Lead" values={{ handoffs: 'Loner', knowledge: 'parser, gone' }} instructions="" onName={() => undefined} onValue={() => undefined} onInstructions={() => undefined} />);
    assert.match(html, /<input type="text" disabled="" value="Lead"\/>/);
    assert.match(html, /<option value="" selected="">Same as the shared agent \(Claude Code\)<\/option>/);
    // The model is a choice from what the shared agent's tool offers
    assert.match(html, /<select aria-label="Model"><option value="" selected="">Same as the shared agent \(fable\)<\/option><option value="fable">Fable 5\.2<\/option><option value="opus">Opus 5\.5<\/option><option value="\u0000other">Something else…<\/option><\/select>/);
    assert.match(html, /<select aria-label="Icon"><option value="" selected="">Same as the shared agent \(compass\)<\/option><option value="person">person<\/option>/);
    assert.match(html, /<input type="checkbox" disabled="" checked=""\/>.*Coder<\/label>/);
    assert.match(html, /<input type="checkbox" checked=""\/>.*Loner<\/label>/);
    assert.match(html, /Same as the shared agent: Antigravity\/gemini-4-argon\. Adding one here replaces that list\./);
    // Knowledge is ticked from the project's topics; a name that is gone can still be unticked; topics for everyone are only mentioned
    assert.match(html, /<label class="check" title="The parser"><input type="checkbox" checked=""\/> parser<\/label><label class="check" title=""><input type="checkbox" checked=""\/> gone \(not found\)<\/label>/);
    assert.match(html, /Every agent is given anyway: overview\./);
    assert.match(html, /<summary>The shared agent&#x27;s instructions \(these come first\)<\/summary><pre>You lead\.<\/pre>/);
    // A new shared agent: plain choices, nothing underneath
    const fresh = renderToStaticMarkup(<AgentForm edit={undefined} team={team} isNew name="" values={{}} instructions="" onName={() => undefined} onValue={() => undefined} onInstructions={() => undefined} />);
    assert.match(fresh, /<option value="" selected="">Choose…<\/option><option value="Claude Code">Claude Code<\/option>/);
    assert.equal(fresh.includes('Same as the shared agent'), false);
    assert.match(fresh, /Relay has not been able to ask this tool for its models yet\./);
  });

  test('what a project changes about an agent is listed at the top and marked on each setting, with a way to take each back', () => {
    const inherited = { agent: 'Claude Code', model: 'fable', effort: 'medium', handoffs: 'Coder', access: 'auto', default: 'true' };
    const values = { model: 'opus', access: 'read-only', handoffs: 'Loner', effort: '  ' };
    const changes = projectChanges(values, inherited, 'Use tabs here.');
    assert.deepEqual(changes.map((change) => [change.key, change.from, change.to]), [
      ['model', 'fable', 'opus'],
      ['access', 'auto', 'read-only'],
      ['handoffs', 'Coder', 'Loner'],
      ['instructions', '', 'extra instructions added'],
    ]);
    const summary = renderToStaticMarkup(<ChangeSummary changes={changes} onReset={() => undefined} />);
    assert.match(summary, /This project changes 4 things about this agent/);
    assert.match(summary, /<span class="change-what">Model<\/span><span class="change-values"><s>fable<\/s> → <b>opus<\/b><\/span><button type="button" class="k-btn k-btn-quiet k-btn-icon" aria-label="Take back the change to Model" title="Take this change back: use the shared agent&#x27;s model"/);
    assert.match(summary, /<span class="change-what">May give work to<\/span><span class="change-values">added: Loner<\/span>/);
    assert.match(summary, /<span class="change-what">What it may do<\/span><span class="change-values"><s>auto<\/s> → <b>read-only<\/b>/);
    assert.match(renderToStaticMarkup(<ChangeSummary changes={[]} onReset={() => undefined} />), /This project changes nothing about this agent yet\. It works exactly like the shared agent\./);
    // On the form: a changed setting is marked and says what the shared agent has; an unchanged one is not
    const edit: AgentEdit = { name: 'Lead', scope: 'project_change', exists: true, own: values, inherited, instructions: 'Use tabs here.', baseInstructions: 'You lead.', source: 'project_change', canReset: false, hasProjectChange: true };
    const form = renderToStaticMarkup(<AgentForm edit={edit} team={team} isNew={false} name="Lead" values={values} instructions="Use tabs here." onName={() => undefined} onValue={() => undefined} onInstructions={() => undefined} />);
    assert.match(form, /<label class="field changed"><span class="k-field-name">Model<\/span>.*?<span class="k-chip k-chip-accent">Changed for this project<\/span><span class="hint">The shared agent has: fable<\/span><button type="button" class="k-btn k-btn-quiet">Use the shared agent&#x27;s<\/button>/);
    assert.match(form, /<label class="field"><span class="k-field-name">How hard it thinks<\/span>/);
    assert.match(form, /<label class="field changed"><span class="k-field-name">What it may do<\/span>.*?<option value="read-only" selected="">Read only: looks, runs commands and reports back; cannot change files<\/option>.*?The shared agent has: auto/);
    // The AI tool's own mode is not something to choose any more
    assert.equal(/aria-label="Mode"/.test(form), false);
    assert.match(form, /<div class="field changed"><span class="k-field-name">May give work to<\/span><span class="changed-line">/);
    assert.match(form, /<span class="k-chip k-chip-accent">Added for this project<\/span>/);
    assert.equal(form.split('k-chip k-chip-accent').length - 1, 4);
    // The shared agent's own page marks nothing
    const shared = renderToStaticMarkup(<AgentForm edit={{ ...edit, scope: 'shared', inherited: {} }} team={team} isNew={false} name="Lead" values={values} instructions="x" onName={() => undefined} onValue={() => undefined} onInstructions={() => undefined} />);
    assert.equal(/k-chip k-chip-accent|field changed|instructions changed/.test(shared), false);
  });

  test('a choice keeps a value that is not in its list, and matches a model by the name the tool shows', () => {
    const models = team.catalog['Claude Code'].models;
    const draw = (value: string | undefined) => renderToStaticMarkup(<Choice label="Model" value={value} options={models} empty="The tool's own choice" onChange={() => undefined} />);
    assert.match(draw(undefined), /<option value="" selected="">The tool&#x27;s own choice<\/option>/);
    assert.match(draw('Opus 5.5'), /<option value="opus" selected="">Opus 5\.5<\/option>/);
    assert.match(draw('sonnet'), /<option value="sonnet" selected="">sonnet<\/option><option value="\u0000other">Something else…<\/option>/);
    assert.equal(draw('fable').includes('<input'), false);
  });

  test('fallbacks are an ordered list of tool and model, each a choice', () => {
    assert.deepEqual([parseFallback('Antigravity/gemini-4-argon', 'Claude Code', team.runners), parseFallback('opus', 'Claude Code', team.runners), parseFallback('Antigravity/', 'Claude Code', team.runners)], [
      { runner: 'Antigravity', model: 'gemini-4-argon' },
      { runner: 'Claude Code', model: 'opus' },
      { runner: 'Antigravity', model: '' },
    ]);
    const html = renderToStaticMarkup(<Fallbacks value="Antigravity/gemini-4-argon, opus, Cursor/x" own="Claude Code" team={{ ...team, runners: [...team.runners] }} onChange={() => undefined} />);
    assert.match(html, /<span class="node-round">1<\/span><select aria-label="Fallback 1: AI tool"><option value="Claude Code">Claude Code<\/option><option value="Antigravity" selected="">Antigravity<\/option><\/select>.*<option value="gemini-4-argon" selected="">gemini-4-argon<\/option>/);
    assert.match(html, /<select aria-label="Fallback 2: AI tool"><option value="Claude Code" selected="">Claude Code<\/option>.*<option value="opus" selected="">Opus 5\.5<\/option>/);
    // A fallback written by hand that names something unknown is kept as it is
    assert.match(html, /<select aria-label="Fallback 3: model">.*<option value="Cursor\/x" selected="">Cursor\/x<\/option>/);
    assert.match(html, /Add a fallback<\/button>/);
  });

  test('a yes/no setting writes nothing when it is left at its default', () => {
    const picked: string[] = [];
    const render = (value: string | undefined, fallback: boolean, inherited?: string) => renderToStaticMarkup(<YesNo value={value} fallback={fallback} inherited={inherited} onChange={(next) => picked.push(next)} />);
    assert.match(render(undefined, true), /<option value="true" selected="">Yes<\/option>/);
    assert.match(render('false', true), /<option value="false" selected="">No<\/option>/);
    assert.match(render(undefined, false, 'true'), /<option value="" selected="">Same as the shared agent \(yes\)<\/option>/);
  });
});

suite('The team map', () => {
  test('an arrow for each hand-off from the agent in charge down; a missing agent, a loop and an agent nothing reaches are each shown and named', () => {
    const team = { agents: [agent('Lead', { isDefault: true, handoffs: ['Coder', 'Writer', 'Ghost'] }), agent('Coder', { handoffs: ['Critic'] }), agent('Critic', { handoffs: ['Coder'], access: 'read' }), agent('Writer'), agent('Loner')] };
    const picture = teamPicture(team, { live: new Map([['Coder', 'working']]) });
    assert.deepEqual(
      picture.nodes.map((node) => node.id),
      ['agent:Lead', 'agent:Coder', 'agent:Critic', 'agent:Writer', 'agent:Loner', 'missing:Ghost'],
    );
    assert.deepEqual(
      picture.edges.map((edge) => `${edge.from}>${edge.to}:${edge.kind}`),
      ['agent:Lead>agent:Coder:then', 'agent:Lead>agent:Writer:then', 'agent:Lead>missing:Ghost:then', 'agent:Coder>agent:Critic:back', 'agent:Critic>agent:Coder:back'],
    );
    assert.deepEqual(picture.missing, ['Lead → Ghost']);
    assert.deepEqual(picture.loops, ['Coder → Critic → Coder'], 'a loop is named once, whichever agent it is found from');
    assert.deepEqual(picture.loose, ['Loner']);
    const coder = picture.nodes.find((node) => node.id === 'agent:Coder')?.data;
    assert.equal(coder?.kind === 'agent' && coder.status, 'work', 'an agent at work shows it');
    assert.match(renderToStaticMarkup(<TeamNode box={picture.nodes[2].data} />), /Read only/);
    assert.match(renderToStaticMarkup(<TeamNode box={picture.nodes[0].data} />), /in charge/);
    assert.match(renderToStaticMarkup(<TeamNode box={picture.nodes[5].data} />), /No agent has this name/);
  });

  test('fallbacks are hidden until asked for; then each AI tool an agent falls back to is a box with a dotted arrow to it', () => {
    const team = { agents: [agent('Lead', { isDefault: true, fallbacks: ['Codex/gpt-5', 'Codex/'] }), agent('Coder', { fallbacks: ['Antigravity/'] })] };
    assert.equal(teamPicture(team).edges.length, 0);
    const shown = teamPicture(team, { fallbacks: true });
    assert.deepEqual(shown.nodes.filter((node) => node.data.kind === 'tool').map((node) => node.id), ['tool:Codex', 'tool:Antigravity']);
    assert.deepEqual(shown.edges.map((edge) => `${edge.from}>${edge.to}:${edge.kind}`), ['agent:Lead>tool:Codex:fallback', 'agent:Coder>tool:Antigravity:fallback'], 'one arrow per tool, however many of its models');
  });
});
