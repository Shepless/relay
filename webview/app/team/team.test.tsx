import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Dashboard, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { AgentEdit, Team, TeamAgent } from '../../../src/shared/contracts/team';
import { AgentForm, YesNo } from './AgentEditor';
import { AgentCard, Structure, liveStates, scopeOf } from './TeamTab';

const agent = (name: string, more: Partial<TeamAgent> = {}): TeamAgent => ({ name, description: null, icon: null, runsOn: 'Claude Code', model: null, effort: null, mode: null, fallbacks: [], handoffs: [], knowledge: [], maxRounds: 3, readOnly: false, isDefault: false, nativeSubagents: true, source: 'builtin', canReset: false, checks: [], ...more });
const team: Team = {
  agents: [agent('Lead', { icon: 'compass', model: 'fable', effort: 'medium', isDefault: true, handoffs: ['Coder', 'Ghost'], description: 'Plans' }), agent('Coder', { model: 'opus', source: 'project_change' }), agent('Loner', { source: 'project' })],
  runners: ['Claude Code', 'Antigravity'],
  problems: [],
  hasProject: true,
};

suite('Team tab and agent editor', () => {
  test('an agent card says what it runs on, where it comes from, what it is doing now, and what will not work', () => {
    const html = renderToStaticMarkup(<AgentCard agent={agent('Reviewer', { icon: 'eye', model: 'fable', effort: 'high', readOnly: true, source: 'builtin_changed', description: 'Reviews', checks: ['Runs on "Cursor", which is not set up.'] })} state="working" onOpen={() => undefined} />);
    assert.match(html, /<span class="codicon codicon-eye" aria-hidden="true"><\/span><span class="node-agent">Reviewer<\/span><span class="read-only" title="Can look, cannot change">/);
    assert.match(html, /<span class="agent-card-meta">Claude Code · fable · high<\/span><span class="agent-card-desc">Reviews<\/span><span class="agent-source source-builtin_changed">Built-in, changed by you<\/span>/);
    assert.match(html, /class="pill tone-working">.*Working<\/span>/);
    assert.match(html, /class="agent-card has-checks"/);
    assert.match(html, /<span class="team-check">.*Runs on &quot;Cursor&quot;, which is not set up\.<\/span>/);
    assert.match(renderToStaticMarkup(<AgentCard agent={team.agents[0]} state={undefined} onOpen={() => undefined} />), /starts new chats/);
    assert.deepEqual([scopeOf('builtin'), scopeOf('builtin_changed'), scopeOf('yours'), scopeOf('project'), scopeOf('project_change')], ['shared', 'shared', 'shared', 'project', 'project_change']);
  });

  test('the structure draws who may give work to whom, and sets apart agents nobody gives work to', () => {
    const html = renderToStaticMarkup(<Structure team={team} onOpen={() => undefined} />);
    assert.match(html, /<span class="fl-card-name">Lead<\/span><\/span><span class="fl-card-meta">fable · medium<\/span><\/button><div class="fl-targets" aria-label="Lead may give work to">.*<span class="fl-card-name">Coder<\/span>.*<span class="fl-card-name">Ghost<\/span><\/span><span class="fl-card-meta">no such agent<\/span>/);
    assert.match(html, /Work on their own.*<div class="fl-loose">.*<span class="fl-card-name">Loner<\/span>/);
  });

  test('live states come from the trees of work; needing you outranks working', () => {
    const node = (name: string, state: WorkNode['state'], children: WorkNode[] = []): WorkNode => ({ sessionId: name + state, agent: name, headline: null, state, activity: '', since: null, reasons: [], result: null, dispatchId: null, children });
    const dashboard = { needsYou: [], recent: [], usage: [], now: [{ sessionId: 'a', title: '', runId: null, active: true, loops: [], updatedAt: 0, root: node('Lead', 'idle', [node('Coder', 'working'), node('Coder', 'waiting'), node('Critic', 'done')]) }] } as Dashboard;
    assert.deepEqual([...liveStates(dashboard)], [['Coder', 'waiting']]);
  });

  test('the form for a project\'s changes shows the shared agent\'s values as placeholders and its hand-offs as fixed', () => {
    const edit: AgentEdit = { name: 'Lead', scope: 'project_change', exists: false, own: {}, inherited: { agent: 'Claude Code', model: 'fable', handoffs: 'Coder', 'read-only': 'false', default: 'true', 'native-subagents': 'false' }, instructions: '', baseInstructions: 'You lead.', source: 'builtin', canReset: false, hasProjectChange: false };
    const html = renderToStaticMarkup(<AgentForm edit={edit} team={team} isNew={false} name="Lead" values={{ handoffs: 'Loner' }} instructions="" onName={() => undefined} onValue={() => undefined} onInstructions={() => undefined} />);
    assert.match(html, /<input type="text" disabled="" value="Lead"\/>/);
    assert.match(html, /<input type="text" placeholder="fable" value=""\/>/);
    assert.match(html, /<option value="" selected="">Same as the shared agent \(Claude Code\)<\/option>/);
    assert.match(html, /<input type="checkbox" disabled="" checked=""\/>.*Coder<\/label>/);
    assert.match(html, /<input type="checkbox" checked=""\/>.*Loner<\/label>/);
    assert.match(html, /<option value="" selected="">Same as the shared agent \(no\)<\/option>/);
    assert.match(html, /<summary>The shared agent&#x27;s instructions \(these come first\)<\/summary><pre>You lead\.<\/pre>/);
    // A new shared agent: plain choices, nothing underneath
    const fresh = renderToStaticMarkup(<AgentForm edit={undefined} team={team} isNew name="" values={{}} instructions="" onName={() => undefined} onValue={() => undefined} onInstructions={() => undefined} />);
    assert.match(fresh, /<option value="" selected="">Choose…<\/option><option value="Claude Code">Claude Code<\/option>/);
    assert.equal(fresh.includes('Same as the shared agent'), false);
  });

  test('a yes/no setting writes nothing when it is left at its default', () => {
    const picked: string[] = [];
    const render = (value: string | undefined, fallback: boolean, inherited?: string) => renderToStaticMarkup(<YesNo value={value} fallback={fallback} inherited={inherited} onChange={(next) => picked.push(next)} />);
    assert.match(render(undefined, true), /<option value="true" selected="">Yes<\/option>/);
    assert.match(render('false', true), /<option value="false" selected="">No<\/option>/);
    assert.match(render(undefined, false, 'true'), /<option value="" selected="">Same as the shared agent \(yes\)<\/option>/);
  });
});
