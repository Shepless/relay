import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Dashboard, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { AgentEdit, Team, TeamAgent } from '../../../src/shared/contracts/team';
import { connect } from '../bridge';
import { chatCacheOf } from '../chat/ChatView';
import { AgentList } from '../shell/Sections';
import { AgentEditor, AgentForm, AgentRead, agentSentences, applyRemoveFromTeam, applySaveToTeam, ChangeSummary, Choice, effectiveScopeFor, Fallbacks, mergeOverrideIntoShared, parseFallback, projectChanges, SharedOverrideBanner, YesNo } from './AgentEditor';
import { liveStates, modelName, scopeOf } from './TeamTab';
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
  test('which of an agent\'s files a change edits: the project\'s own only when the agent is particular to the project', () => {
    assert.deepEqual([scopeOf('builtin'), scopeOf('builtin_changed'), scopeOf('yours'), scopeOf('project'), scopeOf('project_change')], ['shared', 'shared', 'shared', 'project', 'project_change']);
  });

  test('live states come from the trees of work; needing you outranks working', () => {
    const node = (name: string, state: WorkNode['state'], children: WorkNode[] = []): WorkNode => ({ sessionId: name + state, agent: name, headline: null, state, activity: '', since: null, reasons: [], result: null, dispatchId: null, startedAt: null, endedAt: null, verdict: null, children });
    const dashboard = { needsYou: [], yourTurn: [], recent: [], usage: [], now: [{ sessionId: 'a', title: '', runId: null, active: true, stage: 'working', why: '', asks: false, loops: [], updatedAt: 0, startedAt: 0, endedAt: null, root: node('Lead', 'idle', [node('Coder', 'working'), node('Coder', 'waiting'), node('Critic', 'done')]) }] } as Dashboard;
    assert.deepEqual([...liveStates(dashboard)], [['Coder', 'waiting']]);
  });

  test('an agent is read as a few sentences of what is set beyond the usual, then its instructions as text; what a project changes is marked', () => {
    const shared: AgentEdit = { name: 'Lead', scope: 'shared', exists: true, own: { agent: 'Claude Code', model: 'fable', effort: 'medium', icon: 'compass', description: 'Plans the work', default: 'true', handoffs: 'Coder, Loner', fallbacks: 'Antigravity/gemini-4-argon, opus', 'native-subagents': 'false' }, inherited: {}, instructions: '# Lead\n\nPlan first.', baseInstructions: null, source: 'builtin', canReset: false, hasProjectChange: false } as never;
    const html = renderToStaticMarkup(<AgentRead edit={shared} team={team} values={shared.own} instructions={shared.instructions} />);
    assert.doesNotMatch(html, /<input|k-select-btn|<textarea|<button|k-panel|k-facts/, 'nothing to change while it is read, and no panels');
    // (the model by its tool's name, the fallbacks too; the usual left out: no icon, no helpers, 3 tries, Relay's usual access, no own knowledge, what every agent is given)
    assert.match(html, /<p class="agent-says">Runs on Claude Code · Fable 5\.2, thinking at medium · if its usage runs out: Antigravity · gemini-4-argon, then Claude Code · Opus 5\.5 · starts new chats · may give work to Coder, Loner\.<\/p>/);
    assert.doesNotMatch(html, /compass|helpers|tries|usual|overview|Plans the work/);
    // Its instructions come straight after, as text
    assert.match(html, /<\/p><div class="agent-text"><div class="md"><h1>Lead<\/h1><p>Plan first\.<\/p><\/div><\/div>$/);
    // What is set beyond the usual is said
    assert.deepEqual(agentSentences(undefined, team, { agent: 'Claude Code', 'max-rounds': '5', access: 'read-only', knowledge: 'parser', 'native-subagents': 'true' }), ['Runs on Claude Code', "may use its AI tool's own helpers", '5 tries for a build, check and review', 'read only: it cannot change files', 'is given The parser']);
    assert.deepEqual(agentSentences(undefined, team, { agent: 'Cursor', 'max-rounds': '3' }), ['Runs on Cursor (not set up)', "may use its AI tool's own helpers"], 'helpers are used unless it says no');
    // A project's changes, read: what holds is the shared agent's with the project's on top, and each change says so
    const layered: AgentEdit = { ...shared, scope: 'project_change', own: { model: 'opus', handoffs: 'Ghost' }, inherited: shared.own, instructions: '', baseInstructions: '# Lead' } as never;
    const over = renderToStaticMarkup(<AgentRead edit={layered} team={team} values={layered.own} instructions="" />);
    assert.match(over, /Runs on Claude Code · Opus 5\.5 \(for this project\), thinking at medium · /);
    assert.match(over, /may give work to Coder, Loner, Ghost \(for this project\)/);
    assert.match(over, /<div class="agent-text"><div class="md"><h1>Lead<\/h1><\/div><p class="k-hint">This project adds nothing to these instructions\.<\/p><\/div>/);
  });

  test('a model is shown by the name its AI tool gives it, else as written', () => {
    assert.deepEqual([modelName(team.catalog, 'Claude Code', 'fable'), modelName(team.catalog, 'Claude Code', 'OPUS'), modelName(team.catalog, 'Claude Code', 'Opus 5.5'), modelName(team.catalog, 'Claude Code', 'sonnet'), modelName(team.catalog, 'Cursor', 'gpt-6')], ['Fable 5.2', 'Opus 5.5', 'Opus 5.5', 'sonnet', 'gpt-6']);
  });

  test('the form for a project\'s changes offers "same as the shared agent" first, and shows its hand-offs as fixed', () => {
    const edit: AgentEdit = { name: 'Lead', scope: 'project_change', exists: false, own: {}, inherited: { agent: 'Claude Code', model: 'fable', effort: 'medium', icon: 'compass', handoffs: 'Coder', fallbacks: 'Antigravity/gemini-4-argon', 'read-only': 'false', default: 'true', 'native-subagents': 'false' }, instructions: '', baseInstructions: 'You lead.', source: 'builtin', canReset: false, hasProjectChange: false };
    const html = renderToStaticMarkup(<AgentForm edit={edit} team={team} isNew={false} name="Lead" values={{ handoffs: 'Loner', knowledge: 'parser, gone' }} instructions="" onName={() => undefined} onValue={() => undefined} onInstructions={() => undefined} />);
    assert.match(html, /<input type="text" disabled="" value="Lead"\/>/);
    assert.match(html, /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Same as the shared agent \(Claude Code\)<\/span><\/li>/);
    // The model is a choice from what the shared agent's tool offers
    assert.match(html, /<button type="button" class="k-select-btn" aria-haspopup="listbox" aria-expanded="false" aria-label="Model">.*?<ul class="k-select-list" role="listbox" aria-label="Model" hidden=""><li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Same as the shared agent \(fable\)<\/span><\/li><li data-i="\d+" role="option" aria-selected="false" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true"><\/span><span>Fable 5\.2<\/span><\/li><li data-i="\d+" role="option" aria-selected="false" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true"><\/span><span>Opus 5\.5<\/span><\/li><li data-i="\d+" role="option" aria-selected="false" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true"><\/span><span>Something else…<\/span><\/li><\/ul><\/span>/);
    assert.match(html, /<button type="button" class="k-select-btn" aria-haspopup="listbox" aria-expanded="false" aria-label="Icon">.*?<ul class="k-select-list" role="listbox" aria-label="Icon" hidden=""><li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Same as the shared agent \(compass\)<\/span><\/li><li data-i="\d+" role="option" aria-selected="false" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true"><\/span><span>person<\/span><\/li>/);
    assert.match(html, /<input type="checkbox" disabled="" checked=""\/>.*Coder<\/label>/);
    assert.match(html, /<input type="checkbox" checked=""\/>.*Loner<\/label>/);
    assert.match(html, /Same as the shared agent: Antigravity\/gemini-4-argon\. Adding one here replaces that list\./);
    // Knowledge is ticked from the project's topics; a name that is gone can still be unticked; topics for everyone are only mentioned
    assert.match(html, /<label class="check" title="The parser"><input type="checkbox" checked=""\/> parser<\/label><label class="check" title=""><input type="checkbox" checked=""\/> gone \(not found\)<\/label>/);
    assert.match(html, /Every agent is given anyway: overview\./);
    assert.match(html, /<summary>The shared agent&#x27;s instructions \(these come first\)<\/summary><pre>You lead\.<\/pre>/);
    // A new shared agent: plain choices, nothing underneath
    const fresh = renderToStaticMarkup(<AgentForm edit={undefined} team={team} isNew name="" values={{}} instructions="" onName={() => undefined} onValue={() => undefined} onInstructions={() => undefined} />);
    assert.match(fresh, /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Choose…<\/span><\/li><li data-i="\d+" role="option" aria-selected="false" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true"><\/span><span>Claude Code<\/span><\/li>/);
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
    assert.match(form, /<label class="field changed"><span class="k-field-name">What it may do<\/span>.*?<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Read only: looks, runs commands and reports back; cannot change files<\/span><\/li>.*?The shared agent has: auto/);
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
    assert.match(draw(undefined), /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>The tool&#x27;s own choice<\/span><\/li>/);
    assert.match(draw('Opus 5.5'), /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Opus 5\.5<\/span><\/li>/);
    assert.match(draw('sonnet'), /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>sonnet<\/span><\/li><li data-i="\d+" role="option" aria-selected="false" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true"><\/span><span>Something else…<\/span><\/li>/);
    assert.equal(draw('fable').includes('<input'), false);
  });

  test('fallbacks are an ordered list of tool and model, each a choice', () => {
    assert.deepEqual([parseFallback('Antigravity/gemini-4-argon', 'Claude Code', team.runners), parseFallback('opus', 'Claude Code', team.runners), parseFallback('Antigravity/', 'Claude Code', team.runners)], [
      { runner: 'Antigravity', model: 'gemini-4-argon' },
      { runner: 'Claude Code', model: 'opus' },
      { runner: 'Antigravity', model: '' },
    ]);
    const html = renderToStaticMarkup(<Fallbacks value="Antigravity/gemini-4-argon, opus, Cursor/x" own="Claude Code" team={{ ...team, runners: [...team.runners] }} onChange={() => undefined} />);
    assert.match(html, /<span class="node-round">1<\/span><span class="k-select"><button type="button" class="k-select-btn" aria-haspopup="listbox" aria-expanded="false" aria-label="Fallback 1: AI tool">.*?<ul class="k-select-list" role="listbox" aria-label="Fallback 1: AI tool" hidden=""><li data-i="\d+" role="option" aria-selected="false" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true"><\/span><span>Claude Code<\/span><\/li><li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Antigravity<\/span><\/li><\/ul><\/span>.*<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>gemini-4-argon<\/span><\/li>/);
    assert.match(html, /<button type="button" class="k-select-btn" aria-haspopup="listbox" aria-expanded="false" aria-label="Fallback 2: AI tool">.*?<ul class="k-select-list" role="listbox" aria-label="Fallback 2: AI tool" hidden=""><li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Claude Code<\/span><\/li>.*<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Opus 5\.5<\/span><\/li>/);
    // A fallback written by hand that names something unknown is kept as it is
    assert.match(html, /<button type="button" class="k-select-btn" aria-haspopup="listbox" aria-expanded="false" aria-label="Fallback 3: model">.*?<ul class="k-select-list" role="listbox" aria-label="Fallback 3: model" hidden="">.*<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Cursor\/x<\/span><\/li>/);
    assert.match(html, /Add a fallback<\/button>/);
  });

  test('a yes/no setting writes nothing when it is left at its default', () => {
    const picked: string[] = [];
    const render = (value: string | undefined, fallback: boolean, inherited?: string) => renderToStaticMarkup(<YesNo value={value} fallback={fallback} inherited={inherited} onChange={(next) => picked.push(next)} />);
    assert.match(render(undefined, true), /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Yes<\/span><\/li>/);
    assert.match(render('false', true), /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>No<\/span><\/li>/);
    assert.match(render(undefined, false, 'true'), /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Same as the shared agent \(yes\)<\/span><\/li>/);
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
    assert.match(renderToStaticMarkup(<TeamNode box={picture.nodes[0].data} />), /In charge/);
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

suite('AgentEditor effective scope, promote/clear, live team updates, and ChatView cache invalidation', () => {
  test('effectiveScopeFor chooses project_change or project when opening without an explicit scope, and AgentEditor selects the override tab on mount', () => {
    assert.equal(effectiveScopeFor(undefined, 'project_change'), 'project_change');
    assert.equal(effectiveScopeFor(undefined, 'builtin', true), 'project_change');
    assert.equal(effectiveScopeFor(undefined, 'project'), 'project');
    assert.equal(effectiveScopeFor(undefined, 'builtin', false), 'shared');
    assert.equal(effectiveScopeFor('shared', 'project_change', true), 'shared');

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

    const html = renderToStaticMarkup(<AgentEditor bridge={bridge} agentName="Coder" scope={undefined} start="read" />);
    assert.match(html, /role="tab" aria-selected="false" class="k-tab">In every project<\/button>/);
    assert.match(html, /role="tab" aria-selected="true" class="k-tab">Changes for this project only<\/button>/);
    unwatch();
  });

  test('ChangeSummary renders one-click Promote to shared and Clear project override actions, and mergeOverrideIntoShared merges overrides onto shared defaults', () => {
    const changes = projectChanges({ model: 'opus', handoffs: 'Loner' }, { agent: 'Claude Code', model: 'fable', handoffs: 'Coder' }, 'Be terse.');
    const summary = renderToStaticMarkup(<ChangeSummary changes={changes} onPromote={() => undefined} onClear={() => undefined} />);
    assert.match(summary, />Promote to shared<\/button>/);
    assert.match(summary, />Clear project override<\/button>/);
    assert.doesNotMatch(summary, /Take back the change to/, 'read-only diff omits per-row discard buttons when onReset is not passed');

    const emptyWithClear = renderToStaticMarkup(<ChangeSummary changes={[]} onClear={() => undefined} />);
    assert.match(emptyWithClear, />Clear project override<\/button>/);

    const banner = renderToStaticMarkup(<SharedOverrideBanner onEditOverride={() => undefined} onPromote={() => undefined} onClear={() => undefined} />);
    assert.match(banner, /Project override active/);
    assert.match(banner, />Edit project override<\/button>/);
    assert.match(banner, />Promote to shared<\/button>/);
    assert.match(banner, />Clear project override<\/button>/);

    const merged = mergeOverrideIntoShared(
      { agent: 'Claude Code', model: 'fable', effort: 'medium', handoffs: 'Coder', knowledge: 'overview' },
      'Base instructions.',
      { model: 'opus', fallbacks: 'Antigravity/gemini-4-argon', handoffs: 'Loner, Coder', knowledge: 'parser' },
      'Project rule.',
    );
    assert.deepEqual(merged.values, {
      agent: 'Claude Code',
      model: 'opus',
      effort: 'medium',
      fallbacks: 'Antigravity/gemini-4-argon',
      handoffs: 'Coder, Loner',
      knowledge: 'overview, parser',
    });
    assert.equal(merged.instructions, 'Base instructions.\n\nProject rule.');
  });

  test('saving or clearing an override updates the team view layer and AgentList immediately with the new effective model and fallbacks', () => {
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

    const edit: AgentEdit = {
      name: 'Coder',
      scope: 'project_change',
      exists: true,
      own: { model: 'opus' },
      inherited: { agent: 'Claude Code', model: 'fable', fallbacks: 'Antigravity/gemini-4-argon' },
      instructions: '',
      baseInstructions: 'Write code.',
      source: 'project_change',
      canReset: false,
      hasProjectChange: true,
    };

    const layer = bridge.layer('team', (current: Team) =>
      applySaveToTeam(current, {
        name: 'Coder',
        scope: 'project_change',
        values: { model: 'fable', fallbacks: 'Antigravity/gemini-4-argon' },
        edit,
      }),
    );
    assert.equal(latestTeam?.agents.find((one) => one.name === 'Coder')?.model, 'fable');
    assert.deepEqual(latestTeam?.agents.find((one) => one.name === 'Coder')?.fallbacks, ['Antigravity/gemini-4-argon']);
    const listHtml = renderToStaticMarkup(<AgentList agents={latestTeam?.agents} catalog={latestTeam?.catalog ?? {}} dashboard={undefined} asking={new Set()} selected="Coder" onPick={() => undefined} onNew={() => undefined} onMap={() => undefined} />);
    assert.match(listHtml, /<b>Coder<\/b><span class="rl-ago">Fable 5\.2<\/span>/);
    layer.settle(false);
    assert.equal(latestTeam?.agents.find((one) => one.name === 'Coder')?.model, 'opus', 'failing save reverts optimistic layer');

    // Clearing project override reverts to shared inherited model and fallbacks
    const clearLayer = bridge.layer(
      'team',
      (current: Team) => applyRemoveFromTeam(current, { name: 'Coder', scope: 'project_change', edit }),
      (real: Team) => real.agents.find((one) => one.name === 'Coder')?.source !== 'project_change',
    );
    assert.equal(latestTeam?.agents.find((one) => one.name === 'Coder')?.model, 'fable');
    assert.deepEqual(latestTeam?.agents.find((one) => one.name === 'Coder')?.fallbacks, ['Antigravity/gemini-4-argon']);
    assert.equal(latestTeam?.agents.find((one) => one.name === 'Coder')?.source, 'builtin');
    clearLayer.settle(true);
    // Real team arriving with builtin_changed retires the layer immediately via `shown`
    deliver({
      type: 'view',
      view: 'team',
      version: 2,
      value: {
        ...team,
        agents: team.agents.map((one) => (one.name === 'Coder' ? { ...one, model: 'fable', fallbacks: ['Antigravity/gemini-4-argon'], source: 'builtin_changed' as const, canReset: true } : one)),
      },
    });
    assert.equal(latestTeam?.agents.find((one) => one.name === 'Coder')?.source, 'builtin_changed');
    assert.equal(latestTeam?.agents.find((one) => one.name === 'Coder')?.canReset, true);
    unwatch();
  });

  test('clearing an override from a shared-scope edit keeps shared settings and canReset intact, and emptied project_change saves keep source=project_change', () => {
    const sharedEditBuiltinChanged: AgentEdit = {
      name: 'Coder',
      scope: 'shared',
      exists: true,
      own: {
        agent: 'Claude Code',
        model: 'fable',
        effort: 'high',
        fallbacks: 'Antigravity/gemini-4-argon',
        handoffs: 'Lead',
      },
      inherited: {},
      instructions: 'Write clean code.',
      baseInstructions: '',
      source: 'project_change',
      canReset: true,
      hasProjectChange: true,
    };

    const revertedChanged = applyRemoveFromTeam(team, { name: 'Coder', scope: 'project_change', edit: sharedEditBuiltinChanged });
    const coder = revertedChanged.agents.find((one) => one.name === 'Coder');
    assert.equal(coder?.runsOn, 'Claude Code');
    assert.equal(coder?.model, 'fable');
    assert.equal(coder?.effort, 'high');
    assert.deepEqual(coder?.fallbacks, ['Antigravity/gemini-4-argon']);
    // Project-only expert 'Loner' is appended to handoffs when handoffs is non-empty, matching AgentDefinitions
    assert.deepEqual(coder?.handoffs, ['Lead', 'Loner']);
    assert.equal(coder?.source, 'builtin_changed');
    assert.equal(coder?.canReset, true);

    const sharedEditYours: AgentEdit = { ...sharedEditBuiltinChanged, canReset: false, source: 'yours' };
    const revertedYours = applyRemoveFromTeam(team, { name: 'Coder', scope: 'project_change', edit: sharedEditYours });
    assert.equal(revertedYours.agents.find((one) => one.name === 'Coder')?.source, 'yours');
    assert.equal(revertedYours.agents.find((one) => one.name === 'Coder')?.canReset, false);

    // Saving an emptied project_change override keeps source === 'project_change' (no ping-pong back to shared)
    const emptiedOverrideEdit: AgentEdit = {
      name: 'Coder',
      scope: 'project_change',
      exists: true,
      own: { model: 'opus' },
      inherited: { agent: 'Claude Code', model: 'fable' },
      instructions: '',
      baseInstructions: 'Write clean code.',
      source: 'project_change',
      canReset: false,
      hasProjectChange: true,
    };
    const savedEmpty = applySaveToTeam(team, { name: 'Coder', scope: 'project_change', values: {}, instructions: '', edit: emptiedOverrideEdit });
    const emptiedCoder = savedEmpty.agents.find((one) => one.name === 'Coder');
    assert.equal(emptiedCoder?.source, 'project_change');
    assert.equal(emptiedCoder?.model, 'fable');
    assert.deepEqual(
      savedEmpty.agents.map((one) => one.name),
      ['Lead', 'Coder', 'Loner'],
      'applySaveToTeam keeps buildTeam ordering (default first, then handoffs, then name)',
    );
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
