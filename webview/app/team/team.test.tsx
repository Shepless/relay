import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Dashboard, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { AgentEdit, Team, TeamAgent } from '../../../src/shared/contracts/team';
import { connect } from '../bridge';
import { chatCacheOf } from '../chat/ChatView';
import { AgentList } from '../shell/Sections';
import { AgentEditor, AgentForm, AgentRead, agentSentences, applyRemoveFromTeam, applySaveToTeam, Choice, Fallbacks, parseFallback, YesNo } from './AgentEditor';
import { liveStates, modelName, SOURCE_LABEL } from './TeamTab';
import { TeamNode, teamPicture } from './TeamMap';

const agent = (name: string, more: Partial<TeamAgent> = {}): TeamAgent => ({ name, description: null, icon: null, runsOn: 'Claude Code', model: null, effort: null, mode: null, fallbacks: [], handoffs: [], knowledge: [], maxRounds: 3, readOnly: false, access: null, isDefault: false, nativeSubagents: true, source: 'builtin', canReset: false, checks: [], ...more });
const team: Team = {
  agents: [agent('Lead', { icon: 'compass', model: 'fable', effort: 'medium', isDefault: true, handoffs: ['Coder'], description: 'Plans' }), agent('Coder', { model: 'opus', source: 'builtin_changed', canReset: true }), agent('Loner', { source: 'yours' })],
  runners: ['Claude Code', 'Antigravity'],
  problems: [],
  catalog: { 'Claude Code': { models: [{ id: 'fable', label: 'Fable 5.2' }, { id: 'opus', label: 'Opus 5.5' }], efforts: ['low', 'medium', 'high'], modes: ['auto', 'plan'] }, Antigravity: { models: [{ id: 'gemini-4-argon', label: 'gemini-4-argon' }], efforts: ['low', 'medium', 'high'], modes: [] } },
  topics: [{ name: 'overview', title: 'Overview', everyone: true }, { name: 'parser', title: 'The parser', everyone: false }],
};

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
    const html = renderToStaticMarkup(<AgentRead team={team} values={shared.own} instructions={shared.instructions} />);
    assert.doesNotMatch(html, /<input|k-select-btn|<textarea|<button|k-panel|k-facts/, 'nothing to change while it is read, and no panels');
    assert.match(html, /<p class="agent-says">Runs on Claude Code · Fable 5\.2, thinking at medium · if its usage runs out: Antigravity · gemini-4-argon, then Claude Code · Opus 5\.5 · starts new chats · may give work to Coder, Loner\.<\/p>/);
    assert.doesNotMatch(html, /compass|helpers|tries|usual|overview|Plans the work|for this project/);
    assert.match(html, /<\/p><div class="agent-text"><div class="md"><h1>Lead<\/h1><p>Plan first\.<\/p><\/div><\/div>$/);
    assert.deepEqual(agentSentences(team, { agent: 'Claude Code', 'max-rounds': '5', access: 'read-only', knowledge: 'parser', 'native-subagents': 'true' }), ['Runs on Claude Code', "may use its AI tool's own helpers", '5 tries for a build, check and review', 'read only: it cannot change files', 'is given The parser']);
    assert.deepEqual(agentSentences(team, { agent: 'Cursor', 'max-rounds': '3' }), ['Runs on Cursor (not set up)', "may use its AI tool's own helpers"], 'helpers are used unless it says no');
  });

  test('a model is shown by the name its AI tool gives it, else as written', () => {
    assert.deepEqual([modelName(team.catalog, 'Claude Code', 'fable'), modelName(team.catalog, 'Claude Code', 'OPUS'), modelName(team.catalog, 'Claude Code', 'Opus 5.5'), modelName(team.catalog, 'Claude Code', 'sonnet'), modelName(team.catalog, 'Cursor', 'gpt-6')], ['Fable 5.2', 'Opus 5.5', 'Opus 5.5', 'sonnet', 'gpt-6']);
  });

  test('the global agent form renders all fields cleanly with no project-override or scope chrome', () => {
    const html = renderToStaticMarkup(<AgentForm team={team} isNew={false} name="Lead" values={{ agent: 'Claude Code', model: 'fable', handoffs: 'Loner', knowledge: 'parser, gone', access: 'read-only' }} instructions="You lead." onName={() => undefined} onValue={() => undefined} onInstructions={() => undefined} />);
    assert.match(html, /<input type="text" disabled="" value="Lead"\/>/);
    assert.match(html, /<input type="checkbox" checked=""\/>.*Loner<\/label>/);
    assert.match(html, /<label class="check" title="The parser"><input type="checkbox" checked=""\/> parser<\/label><label class="check" title=""><input type="checkbox" checked=""\/> gone \(not found\)<\/label>/);
    assert.match(html, /Every agent is given anyway: overview\./);
    assert.equal(/aria-label="Mode"|Same as the shared agent|Changed for this project|Added for this project|Use the shared agent|Promote to shared|Clear project override/.test(html), false);

    const fresh = renderToStaticMarkup(<AgentForm team={team} isNew name="" values={{}} instructions="" onName={() => undefined} onValue={() => undefined} onInstructions={() => undefined} />);
    assert.match(fresh, /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Choose…<\/span><\/li><li data-i="\d+" role="option" aria-selected="false" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true"><\/span><span>Claude Code<\/span><\/li>/);
    assert.match(fresh, /Relay has not been able to ask this tool for its models yet\./);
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
    assert.match(html, /<button type="button" class="k-select-btn" aria-haspopup="listbox" aria-expanded="false" aria-label="Fallback 3: model">.*?<ul class="k-select-list" role="listbox" aria-label="Fallback 3: model" hidden="">.*<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Cursor\/x<\/span><\/li>/);
    assert.match(html, /Add a fallback<\/button>/);
  });

  test('a yes/no setting writes nothing when it is left at its default', () => {
    const picked: string[] = [];
    const render = (value: string | undefined, fallback: boolean) => renderToStaticMarkup(<YesNo value={value} fallback={fallback} onChange={(next) => picked.push(next)} />);
    assert.match(render(undefined, true), /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Yes<\/span><\/li>/);
    assert.match(render('false', true), /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>No<\/span><\/li>/);
    assert.doesNotMatch(render(undefined, false), /Same as the shared agent/);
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
        values: { agent: 'Claude Code', model: 'fable', fallbacks: 'Antigravity/gemini-4-argon' },
      }),
    );
    assert.equal(latestTeam?.agents.find((one) => one.name === 'Coder')?.model, 'fable');
    assert.deepEqual(latestTeam?.agents.find((one) => one.name === 'Coder')?.fallbacks, ['Antigravity/gemini-4-argon']);
    assert.equal(latestTeam?.agents.find((one) => one.name === 'Coder')?.source, 'builtin_changed');
    const listHtml = renderToStaticMarkup(<AgentList agents={latestTeam?.agents} catalog={latestTeam?.catalog ?? {}} dashboard={undefined} asking={new Set()} selected="Coder" onPick={() => undefined} onNew={() => undefined} onMap={() => undefined} />);
    assert.match(listHtml, /<b>Coder<\/b><span class="rl-ago">Fable 5\.2<\/span>/);
    layer.settle(false);
    assert.equal(latestTeam?.agents.find((one) => one.name === 'Coder')?.model, 'opus', 'failing save reverts optimistic layer');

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
