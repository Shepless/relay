import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Bridge } from '../bridge';
import type { Team, TeamAgent } from '../../../src/shared/contracts/team';
import { TeamMap, TeamNode, teamPicture, tierSaid } from './TeamMap';

const agent = (name: string, more: Partial<TeamAgent> = {}): TeamAgent => ({ name, description: null, icon: null, runsOn: 'Claude Code', model: null, effort: null, mode: null, fallbacks: [], tier: 'standard', handoffs: [], knowledge: [], maxRounds: 3, readOnly: false, access: null, isDefault: false, nativeSubagents: true, source: 'builtin', canReset: false, checks: [], ...more });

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

  test('team-map-says-tier: each box and the picked agent name its tier; no fallbacks, no tool boxes, and it fits a phone', () => {
    const lead = agent('Lead', { isDefault: true, tier: 'deep', effort: 'high', model: 'fable', fallbacks: ['Codex/gpt-5', 'Antigravity/'], handoffs: ['Coder'] });
    const coder = agent('Coder', { model: 'opus', fallbacks: ['Codex/'] });
    const team: Team = { agents: [lead, coder], runners: ['Claude Code'], problems: [], catalog: {}, topics: [] };

    const picture = teamPicture(team);
    assert.deepEqual(picture.nodes.map((node) => node.data.kind), ['agent', 'agent'], 'fallbacks are never boxes');
    assert.ok(picture.edges.every((edge) => edge.kind !== 'fallback'));
    const leadBox = renderToStaticMarkup(<TeamNode box={picture.nodes[0].data} />);
    assert.match(leadBox, /<span class="hint">Deep tier · thinks at high<\/span>/);
    assert.doesNotMatch(leadBox, /Claude Code|fable|Codex/);
    assert.match(renderToStaticMarkup(<TeamNode box={picture.nodes[1].data} />), /<span class="hint">Standard tier<\/span>/);
    assert.deepEqual([tierSaid({ tier: 'fast', effort: null }), tierSaid({ tier: null, effort: 'low' })], ['Fast tier', 'thinks at low']);

    // The page: no "Show fallbacks", no fallback key, and the picked agent's detail says its tier
    const bridge = { host: async () => ({ ok: true, value: {} }), peekView: (view: string) => (view === 'team' ? team : undefined), watchView: () => () => undefined, on: () => () => undefined } as unknown as Bridge;
    const page = renderToStaticMarkup(<TeamMap bridge={bridge} agentName="Lead" />);
    assert.doesNotMatch(page, /Show fallbacks|falls back|usage runs out|graph-line kind-fallback|job-key kind-fallback|type="checkbox"|Claude Code|fable|Codex/);
    assert.match(page, /Runs on the Deep tier, thinking at high\. Hands work to Coder\./);

    // On a phone: the detail wraps rather than scrolling sideways, and its Edit button is a full touch target
    const css = fs.readFileSync(path.join(process.cwd(), 'webview', 'app', 'app.css'), 'utf8');
    assert.match(css, /\.run\.map-page \.plan-map-picked \{[^}]*min-width: 0;[^}]*overflow-wrap: anywhere;/);
    assert.match(css, /@media \(max-width: 899px\) \{\s*\.run\.map-page \.plan-map-milestone \.k-btn \{\s*min-height: 44px;/);
    assert.match(css, /\.sf-mobile \.run\.map-page \.plan-map-milestone \.k-btn \{\s*min-height: 44px;/);
    assert.doesNotMatch(css, /team-map-toggle|team-node\.tool|kind-fallback/);
  });
});
