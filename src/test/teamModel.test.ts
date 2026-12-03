import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadAgentDefinitions } from '../team/AgentDefinitions';
import { buildTeam, readAgentForEdit, removeAgent, saveAgent, type TeamPlaces } from '../team/TeamModel';

suite('Team model: the roster, and edits written back to agent files', () => {
  let dir: string;
  let places: TeamPlaces;
  const shared = (name: string) => path.join(dir, 'relay', 'agents', `${name}.agent.md`);
  const project = (name: string) => path.join(dir, 'ws', '.relay', 'agents', `${name}.agent.md`);
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const ok = <T>(result: T | string): T => {
    assert.notStrictEqual(typeof result, 'string', String(result));
    return result as T;
  };

  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-team-'));
    places = { relay: path.join(dir, 'relay'), project: path.join(dir, 'ws'), runners: ['Claude Code', 'Antigravity'], builtins: [{ name: 'Lead', state: 'default' }, { name: 'Coder', state: 'modified' }, { name: 'Writer', state: 'deleted' }] };
    write(shared('Lead'), '---\nname: Lead\ndescription: Plans\nicon: compass\nagent: Claude Code\nmodel: fable\neffort: medium\nfallbacks: [Antigravity/gemini, Codex/gpt]\nhandoffs: [Coder, Ghost]\ndefault: true\nx-custom: keep me\n---\nYou lead.\n');
    write(shared('Coder'), '---\nagent: Claude Code\nmodel: opus\n---\nYou code.\n');
    write(shared('Mine'), '---\nagent: Cursor\nread-only: true\n---\nMine.\n');
    write(project('Expert'), '---\nagent: Antigravity\n---\nKnows this project.\n');
  });
  teardown(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('the roster says where each agent comes from and what will not work as written', () => {
    write(project('Coder'), '---\nextends: Coder\nmodel: sonnet\n---\nUse tabs here.\n');
    const team = buildTeam({ ...places, notOffered: (agent) => (agent === 'Coder' ? ['Last time it started, its AI tool did not offer model "sonnet".'] : []) });
    assert.deepStrictEqual(team.agents.map((agent) => [agent.name, agent.source, agent.runsOn, agent.model, agent.canReset]), [
      ['Lead', 'builtin', 'Claude Code', 'fable', false],
      ['Coder', 'project_change', 'Claude Code', 'sonnet', true],
      ['Expert', 'project', 'Antigravity', null, false],
      ['Mine', 'yours', 'Cursor', null, false],
    ]);
    // The project's own expert joined the agent that gives work out
    assert.deepStrictEqual(team.agents[0].handoffs, ['Coder', 'Ghost', 'Expert']);
    assert.deepStrictEqual(team.agents[0].checks, ['May give work to "Ghost", but there is no agent of that name.', 'Falls back to "Codex/gpt", which names an AI tool that is not set up.']);
    assert.deepStrictEqual(team.agents[1].checks, ['Last time it started, its AI tool did not offer model "sonnet".']);
    assert.match(team.agents[3].checks[0], /^Runs on "Cursor", which is not set up\. Set up: Claude Code, Antigravity\.$/);
    assert.deepStrictEqual(team.problems, ['Built-in agents that were deleted: Writer.']);
    assert.strictEqual(team.hasProject, true);
  });

  test('saving the shared agent keeps keys Relay does not know and drops what was emptied', () => {
    const edit = ok(readAgentForEdit(places, 'Lead', 'shared'));
    assert.deepStrictEqual([edit.exists, edit.own.model, edit.own.handoffs, edit.own.default, edit.instructions, edit.inherited], [true, 'fable', 'Coder, Ghost', 'true', 'You lead.', {}]);
    ok(saveAgent(places, { name: 'Lead', scope: 'shared', values: { ...edit.own, model: 'opus', effort: '', handoffs: 'Coder', 'max-rounds': '5' }, instructions: 'You lead well.\n' }));
    assert.strictEqual(
      fs.readFileSync(shared('Lead'), 'utf8'),
      '---\nname: Lead\ndescription: Plans\nicon: compass\nagent: Claude Code\nmodel: opus\nfallbacks: [Antigravity/gemini, Codex/gpt]\nhandoffs: [Coder]\nmax-rounds: 5\ndefault: true\nx-custom: keep me\n---\nYou lead well.\n',
    );
    assert.strictEqual(buildTeam(places).agents[0].maxRounds, 5);
  });

  test('a change for this project only is its own small file on top of the shared agent, which is not touched', () => {
    const before = fs.readFileSync(shared('Coder'), 'utf8');
    const empty = ok(readAgentForEdit(places, 'Coder', 'project_change'));
    assert.deepStrictEqual([empty.exists, empty.own, empty.inherited.model, empty.baseInstructions, empty.hasProjectChange], [false, {}, 'opus', 'You code.', false]);
    ok(saveAgent(places, { name: 'Coder', scope: 'project_change', values: { model: 'sonnet' }, instructions: 'Use tabs here.' }));
    assert.strictEqual(fs.readFileSync(project('Coder'), 'utf8'), '---\nextends: Coder\nmodel: sonnet\n---\nUse tabs here.\n');
    assert.strictEqual(fs.readFileSync(shared('Coder'), 'utf8'), before);
    const coder = buildTeam(places).agents.find((agent) => agent.name === 'Coder');
    assert.deepStrictEqual([coder?.source, coder?.model], ['project_change', 'sonnet']);
    const again = ok(readAgentForEdit(places, 'Coder', 'project_change'));
    assert.deepStrictEqual([again.exists, again.own, again.instructions, again.hasProjectChange], [true, { model: 'sonnet' }, 'Use tabs here.', true]);
    // Removing the project's changes gives the shared agent back
    ok(removeAgent(places, 'Coder', 'project_change'));
    assert.strictEqual(fs.existsSync(project('Coder')), false);
    assert.strictEqual(buildTeam(places).agents.find((agent) => agent.name === 'Coder')?.model, 'opus');
    assert.match(String(saveAgent(places, { name: 'Nobody', scope: 'project_change', values: {}, instructions: '' })), /no shared agent called Nobody/);
  });

  test('what an agent may do is one setting: the older read-only and mode keys are read, and leave the file when it is set', () => {
    write(shared('Old'), '---\nagent: Claude Code\nread-only: true\nmode: plan\n---\nOld.\n');
    write(shared('New'), '---\nagent: Claude Code\naccess: asks\n---\nNew.\n');
    const team = buildTeam(places);
    const level = (name: string) => [team.agents.find((agent) => agent.name === name)?.access, team.agents.find((agent) => agent.name === name)?.readOnly];
    assert.deepStrictEqual([level('Old'), level('New'), level('Coder')], [['read', true], ['ask', false], [null, false]]);
    assert.deepStrictEqual(team.agents.find((agent) => agent.name === 'Old')?.checks, ['Its file sets mode "plan", which is no longer used: Relay picks the AI tool\'s mode from what the agent may do.']);
    // The editor shows the level the older key means, and saving writes the one setting
    const edit = ok(readAgentForEdit(places, 'Old', 'shared'));
    assert.strictEqual(edit.own.access, 'read-only');
    ok(saveAgent(places, { name: 'Old', scope: 'shared', values: { ...edit.own, access: 'auto' }, instructions: 'Old.' }));
    assert.strictEqual(fs.readFileSync(shared('Old'), 'utf8'), '---\nagent: Claude Code\naccess: auto\n---\nOld.\n');
    // Back to Relay's usual: no level in the file at all
    ok(saveAgent(places, { name: 'Old', scope: 'shared', values: { agent: 'Claude Code', access: '' }, instructions: 'Old.' }));
    assert.strictEqual(fs.readFileSync(shared('Old'), 'utf8'), '---\nagent: Claude Code\n---\nOld.\n');
    assert.match(String(saveAgent(places, { name: 'Old', scope: 'shared', values: { agent: 'Claude Code', access: 'sometimes' }, instructions: '' })), /one of: read-only, auto, asks/);
    // A project can make a shared read-only agent work again, or the other way round
    write(project('Old'), '---\nextends: Old\naccess: read-only\n---\n');
    assert.strictEqual(buildTeam(places).agents.find((agent) => agent.name === 'Old')?.access, 'read');
  });

  test('a new agent is refused when its name is taken or unsafe, or it names no AI tool; a built-in cannot be deleted', () => {
    const fresh = { scope: 'project' as const, values: { agent: 'Antigravity', description: 'Tests things' }, instructions: 'You test.', isNew: true };
    assert.match(String(saveAgent(places, { ...fresh, name: 'Lead' })), /already an agent called Lead/);
    for (const bad of ['../evil', 'a/b', 'Lead@Codex', 'Coder#2', '', '9lives']) {
      assert.match(String(saveAgent(places, { ...fresh, name: bad })), /A name starts with a letter/, bad);
    }
    assert.match(String(saveAgent(places, { ...fresh, name: 'Probe', values: {} })), /Choose the AI tool/);
    assert.match(String(saveAgent(places, { ...fresh, name: 'Probe', values: { agent: 'Cursor' } })), /"Cursor" is not an AI tool that is set up/);
    assert.match(String(saveAgent(places, { ...fresh, name: 'Probe', values: { agent: 'Antigravity', 'max-rounds': 'lots' } })), /whole number/);
    ok(saveAgent(places, { ...fresh, name: 'Probe' }));
    assert.strictEqual(fs.readFileSync(project('Probe'), 'utf8'), '---\ndescription: Tests things\nagent: Antigravity\n---\nYou test.\n');
    assert.strictEqual(buildTeam(places).agents.find((agent) => agent.name === 'Probe')?.source, 'project');
    ok(removeAgent(places, 'Probe', 'project'));
    assert.match(String(removeAgent(places, 'Lead', 'shared')), /built in: it can be reset/);
    assert.match(String(removeAgent(places, 'Expert', 'project_change')), /does not change Expert/);
    ok(removeAgent(places, 'Mine', 'shared'));
    assert.strictEqual(fs.existsSync(shared('Mine')), false);
    // With no project open, nothing can be kept in one
    assert.match(String(saveAgent({ ...places, project: undefined }, { ...fresh, name: 'Probe' })), /Open a project folder first/);
  });

  test('all agent fields and custom prompts round-trip losslessly across shared, project, and project_change scopes and restart reloads', () => {
    const fullShared = {
      description: 'Leads: "complex" work #1',
      icon: 'compass',
      agent: 'Antigravity',
      model: 'gemini-4-carbon',
      effort: 'xhigh',
      access: 'asks',
      fallbacks: 'Claude Code/opus, Antigravity/gemini-4-argon, Claude Code/fable',
      handoffs: 'Coder, Expert',
      knowledge: 'architecture, persistence',
      'max-rounds': '12',
      default: 'true',
      'native-subagents': 'false',
    };
    const prompt = 'Line one.\n\n## Rules\n- Keep everything.\n- Never drop fallbacks.';
    ok(saveAgent(places, { name: 'Lead', scope: 'shared', values: fullShared, instructions: prompt }));

    // Re-read editor state and loaded definitions from disk (simulating a server restart)
    const editShared = ok(readAgentForEdit(places, 'Lead', 'shared'));
    assert.deepStrictEqual(editShared.own, fullShared);
    assert.strictEqual(editShared.instructions, prompt);

    // Save again from editShared.own unchanged
    ok(saveAgent(places, { name: 'Lead', scope: 'shared', values: editShared.own, instructions: editShared.instructions }));
    const reloadedShared = loadAgentDefinitions([path.join(dir, 'relay', 'agents')]).definitions.get('Lead')!;
    assert.strictEqual(reloadedShared.description, 'Leads: "complex" work #1');
    assert.strictEqual(reloadedShared.icon, 'compass');
    assert.strictEqual(reloadedShared.agent, 'Antigravity');
    assert.strictEqual(reloadedShared.model, 'gemini-4-carbon');
    assert.strictEqual(reloadedShared.effort, 'xhigh');
    assert.strictEqual(reloadedShared.access, 'ask');
    assert.deepStrictEqual(reloadedShared.fallbacks, ['Claude Code/opus', 'Antigravity/gemini-4-argon', 'Claude Code/fable']);
    assert.deepStrictEqual(reloadedShared.handoffs, ['Coder', 'Expert']);
    assert.deepStrictEqual(reloadedShared.knowledge, ['architecture', 'persistence']);
    assert.strictEqual(reloadedShared.maxRounds, 12);
    assert.strictEqual(reloadedShared.isDefault, true);
    assert.strictEqual(reloadedShared.nativeSubagents, false);
    assert.strictEqual(reloadedShared.instructions, prompt);

    // Project-scoped agent round-trips all fields
    const projectValues = {
      description: 'Project specialist',
      icon: 'beaker',
      agent: 'Claude Code',
      model: 'sonnet',
      effort: 'low',
      access: 'auto',
      fallbacks: 'Antigravity/gemini-4-hydrogen, Claude Code/haiku',
      handoffs: 'Lead',
      knowledge: 'db',
      'max-rounds': '4',
      default: 'false',
      'native-subagents': 'true',
    };
    ok(saveAgent(places, { name: 'Specialist', scope: 'project', values: projectValues, instructions: 'Run migrations carefully.', isNew: true }));
    const editProject = ok(readAgentForEdit(places, 'Specialist', 'project'));
    assert.deepStrictEqual(editProject.own, projectValues);
    assert.strictEqual(editProject.instructions, 'Run migrations carefully.');

    // Project override (project_change) overrides all fields cleanly and preserves inherited base
    const overrideValues = {
      model: 'opus',
      effort: 'high',
      access: 'read-only',
      fallbacks: 'Antigravity/gemini-4-carbon',
      handoffs: 'Specialist',
      knowledge: 'security',
      'max-rounds': '8',
      default: 'false',
      'native-subagents': 'true',
    };
    ok(saveAgent(places, { name: 'Lead', scope: 'project_change', values: overrideValues, instructions: 'Project addendum.' }));
    const editOverride = ok(readAgentForEdit(places, 'Lead', 'project_change'));
    assert.deepStrictEqual(editOverride.own, overrideValues);
    assert.strictEqual(editOverride.instructions, 'Project addendum.');
    assert.strictEqual(editOverride.baseInstructions, prompt);

    const team = buildTeam(places);
    const mergedLead = team.agents.find((a) => a.name === 'Lead')!;
    assert.strictEqual(mergedLead.model, 'opus');
    assert.strictEqual(mergedLead.effort, 'high');
    assert.strictEqual(mergedLead.access, 'read');
    assert.strictEqual(mergedLead.readOnly, true);
    assert.deepStrictEqual(mergedLead.fallbacks, ['Antigravity/gemini-4-carbon']);
    assert.deepStrictEqual(mergedLead.handoffs, ['Coder', 'Expert', 'Specialist']);
    assert.deepStrictEqual(mergedLead.knowledge, ['architecture', 'persistence', 'security']);
    assert.strictEqual(mergedLead.maxRounds, 8);
    assert.strictEqual(mergedLead.isDefault, false);
    assert.strictEqual(mergedLead.nativeSubagents, true);
    assert.strictEqual(mergedLead.source, 'project_change');
  });

  test('access aliases normalize, clearing shared read-only succeeds despite a project override, and multi-line YAML lists survive saveAgent', () => {
    write(shared('Researcher'), '---\nname: Researcher\nagent: Antigravity\nread-only: true\nfallbacks:\n  - Claude Code/fable\n  - Antigravity/gemini-4-argon\n---\nResearch.\n');
    write(project('Researcher'), '---\nextends: Researcher\naccess: auto\n---\n');

    // Clearing read-only on shared Researcher works even though project override has access: auto
    ok(saveAgent(places, { name: 'Researcher', scope: 'shared', values: { agent: 'Antigravity', access: '', fallbacks: ok(readAgentForEdit(places, 'Researcher', 'shared')).own.fallbacks }, instructions: 'Research.' }));
    const sharedText = fs.readFileSync(shared('Researcher'), 'utf8');
    assert.doesNotMatch(sharedText, /read-only|access:/);
    assert.match(sharedText, /fallbacks: \[Claude Code\/fable, Antigravity\/gemini-4-argon\]/);

    // Alias access words ("read", "ask") normalize cleanly through readAgentForEdit -> saveAgent
    write(shared('Helper'), '---\nagent: Claude Code\naccess: ask\n---\nHelp.\n');
    const helperEdit = ok(readAgentForEdit(places, 'Helper', 'shared'));
    assert.strictEqual(helperEdit.own.access, 'asks');
    ok(saveAgent(places, { name: 'Helper', scope: 'shared', values: { ...helperEdit.own, access: 'read' }, instructions: 'Help.' }));
    assert.match(fs.readFileSync(shared('Helper'), 'utf8'), /^access: read-only$/m);

    // Refuses saving project scope over a project_change file (and vice versa)
    assert.match(String(saveAgent(places, { name: 'Researcher', scope: 'project', values: { agent: 'Antigravity' }, instructions: '' })), /change to a shared agent/);
    assert.match(String(saveAgent(places, { name: 'Expert', scope: 'project_change', values: {}, instructions: '' })), /no shared agent called Expert/);
  });

  test('bracketed fallback model IDs round-trip losslessly and named extends agents inherit their runner when saved without agent:', () => {
    const bracketValues = {
      agent: 'Claude Code',
      model: 'opus[1m]',
      fallbacks: 'Claude Code/opus[1m], Antigravity/gemini-4-argon',
    };
    ok(saveAgent(places, { name: 'Lead', scope: 'shared', values: bracketValues, instructions: 'Lead.' }));
    const edit = ok(readAgentForEdit(places, 'Lead', 'shared'));
    assert.strictEqual(edit.own.fallbacks, 'Claude Code/opus[1m], Antigravity/gemini-4-argon');
    const reloaded = loadAgentDefinitions([path.join(dir, 'relay', 'agents')]).definitions.get('Lead')!;
    assert.deepStrictEqual(reloaded.fallbacks, ['Claude Code/opus[1m]', 'Antigravity/gemini-4-argon']);

    // Multi-line YAML fallback with brackets survives saveAgent too
    write(shared('Multi'), '---\nname: Multi\nagent: Claude Code\nfallbacks:\n  - Claude Code/opus[1m]\n  - Antigravity/gemini-4-carbon\n---\nMulti.\n');
    const multiEdit = ok(readAgentForEdit(places, 'Multi', 'shared'));
    assert.strictEqual(multiEdit.own.fallbacks, 'Claude Code/opus[1m], Antigravity/gemini-4-carbon');
    ok(saveAgent(places, { name: 'Multi', scope: 'shared', values: multiEdit.own, instructions: 'Multi.' }));
    assert.deepStrictEqual(loadAgentDefinitions([path.join(dir, 'relay', 'agents')]).definitions.get('Multi')?.fallbacks, ['Claude Code/opus[1m]', 'Antigravity/gemini-4-carbon']);

    // Named extends agent (e.g. Quant-Reviewer extending shared Reviewer) inherits runner when saved without values.agent
    write(shared('Reviewer'), '---\nname: Reviewer\nagent: Antigravity\nread-only: true\n---\nReview.\n');
    write(project('Quant-Reviewer'), '---\nname: Quant-Reviewer\nextends: Reviewer\nmodel: gemini-4-carbon\n---\nCheck math.\n');
    const quantEdit = ok(readAgentForEdit(places, 'Quant-Reviewer', 'project'));
    assert.strictEqual(quantEdit.own.agent, undefined);
    ok(saveAgent(places, { name: 'Quant-Reviewer', scope: 'project', values: { ...quantEdit.own, model: 'gemini-4-argon' }, instructions: 'Check math carefully.' }));
    const quant = loadAgentDefinitions([path.join(dir, 'relay', 'agents'), path.join(dir, 'ws', '.relay', 'agents')]).definitions.get('Quant-Reviewer')!;
    assert.strictEqual(quant.agent, 'Antigravity');
    assert.strictEqual(quant.model, 'gemini-4-argon');
    assert.strictEqual(quant.readOnly, true);
    assert.strictEqual(quant.instructions, 'Review.\n\nCheck math carefully.');
  });
});
