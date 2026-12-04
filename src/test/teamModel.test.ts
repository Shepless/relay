import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadAgentDefinitions } from '../team/AgentDefinitions';
import { agentFile, buildTeam, readAgentForEdit, removeAgent, saveAgent, type TeamPlaces } from '../team/TeamModel';

suite('Team model: the global roster, and edits written back to global agent files', () => {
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
  });
  teardown(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('the roster reads only global agents, ignores legacy project agent files without deleting them, and reports checks', () => {
    const legacyExpert = '---\nagent: Antigravity\n---\nKnows this project.\n';
    const legacyOverride = '---\nextends: Coder\nmodel: sonnet\n---\nUse tabs here.\n';
    const legacyBroken = '---\nbad frontmatter without closing fence';
    write(project('Expert'), legacyExpert);
    write(project('Coder'), legacyOverride);
    write(project('Broken'), legacyBroken);

    const team = buildTeam({ ...places, notOffered: (agent) => (agent === 'Coder' ? ['Last time it started, its AI tool did not offer model "opus".'] : []) });
    assert.deepStrictEqual(team.agents.map((agent) => [agent.name, agent.source, agent.runsOn, agent.model, agent.canReset]), [
      ['Lead', 'builtin', 'Claude Code', 'fable', false],
      ['Coder', 'builtin_changed', 'Claude Code', 'opus', true],
      ['Mine', 'yours', 'Cursor', null, false],
    ]);
    assert.deepStrictEqual(team.agents[0].handoffs, ['Coder', 'Ghost']);
    // Where an agent runs is its tier: no line about an AI tool or fallback that is not set up
    assert.deepStrictEqual(team.agents[0].checks, ['May give work to "Ghost", but there is no agent of that name.']);
    assert.deepStrictEqual(team.agents[1].checks, ['Last time it started, its AI tool did not offer model "opus".']);
    assert.deepStrictEqual(team.agents[2].checks, []);
    // Each agent carries its resolved tier: the default agent is Deep, the rest Standard unless their file says
    assert.deepStrictEqual(team.agents.map((agent) => agent.tier), ['deep', 'standard', 'standard']);
    assert.deepStrictEqual(team.problems, ['Built-in agents that were deleted: Writer.']);

    // Legacy project files remain completely untouched on disk
    assert.strictEqual(fs.readFileSync(project('Expert'), 'utf8'), legacyExpert);
    assert.strictEqual(fs.readFileSync(project('Coder'), 'utf8'), legacyOverride);
    assert.strictEqual(fs.readFileSync(project('Broken'), 'utf8'), legacyBroken);
  });

  test('saving a global agent keeps keys Relay does not know and drops what was emptied', () => {
    const edit = ok(readAgentForEdit(places, 'Lead', 'shared'));
    assert.deepStrictEqual([edit.exists, edit.own.model, edit.own.handoffs, edit.own.default, edit.instructions], [true, 'fable', 'Coder, Ghost', 'true', 'You lead.']);
    ok(saveAgent(places, { name: 'Lead', scope: 'shared', values: { ...edit.own, model: 'opus', effort: '', handoffs: 'Coder', 'max-rounds': '5' }, instructions: 'You lead well.\n' }));
    assert.strictEqual(
      fs.readFileSync(shared('Lead'), 'utf8'),
      '---\nname: Lead\ndescription: Plans\nicon: compass\nagent: Claude Code\nmodel: opus\nfallbacks: [Antigravity/gemini, Codex/gpt]\nhandoffs: [Coder]\nmax-rounds: 5\ndefault: true\nx-custom: keep me\n---\nYou lead well.\n',
    );
    assert.strictEqual(buildTeam(places).agents[0].maxRounds, 5);
  });

  test('legacy project and project_change scopes are rejected cleanly and global edits persist across projects', () => {
    const legacyOverride = '---\nextends: Coder\nmodel: sonnet\n---\nProject override.\n';
    write(project('Coder'), legacyOverride);

    assert.match(String(readAgentForEdit(places, 'Coder', 'project_change' as never)), /retired/);
    assert.match(String(readAgentForEdit(places, 'Expert', 'project' as never)), /retired/);
    assert.match(String(saveAgent(places, { name: 'Coder', scope: 'project_change' as never, values: { model: 'sonnet' }, instructions: '' })), /retired/);
    assert.match(String(saveAgent(places, { name: 'Expert', scope: 'project' as never, values: { agent: 'Antigravity' }, instructions: '', isNew: true })), /retired/);
    assert.match(String(removeAgent(places, 'Coder', 'project_change' as never)), /retired/);
    assert.strictEqual(agentFile(places, 'Coder', 'project_change' as never), undefined);
    assert.strictEqual(fs.readFileSync(project('Coder'), 'utf8'), legacyOverride);

    // Saving a global agent persists regardless of which project is open
    ok(saveAgent(places, { name: 'GlobalExpert', scope: 'shared', values: { agent: 'Antigravity', model: 'gemini-4-argon' }, instructions: 'Shared expert.', isNew: true }));
    const otherProject = { ...places, project: path.join(dir, 'other-ws') };
    const noProject = { ...places, project: undefined };
    assert.strictEqual(buildTeam(otherProject).agents.find((a) => a.name === 'GlobalExpert')?.model, 'gemini-4-argon');
    assert.strictEqual(buildTeam(noProject).agents.find((a) => a.name === 'GlobalExpert')?.model, 'gemini-4-argon');
  });

  test('what an agent may do is one setting: the older read-only and mode keys are read, and leave the file when it is set', () => {
    write(shared('Old'), '---\nagent: Claude Code\nread-only: true\nmode: plan\n---\nOld.\n');
    write(shared('New'), '---\nagent: Claude Code\naccess: asks\n---\nNew.\n');
    const team = buildTeam(places);
    const level = (name: string) => [team.agents.find((agent) => agent.name === name)?.access, team.agents.find((agent) => agent.name === name)?.readOnly];
    assert.deepStrictEqual([level('Old'), level('New'), level('Coder')], [['read', true], ['ask', false], [null, false]]);
    assert.deepStrictEqual(team.agents.find((agent) => agent.name === 'Old')?.checks, ['Its file sets mode "plan", which is no longer used: Relay picks the AI tool\'s mode from what the agent may do.']);
    const edit = ok(readAgentForEdit(places, 'Old', 'shared'));
    assert.strictEqual(edit.own.access, 'read-only');
    ok(saveAgent(places, { name: 'Old', scope: 'shared', values: { ...edit.own, access: 'auto' }, instructions: 'Old.' }));
    assert.strictEqual(fs.readFileSync(shared('Old'), 'utf8'), '---\nagent: Claude Code\naccess: auto\n---\nOld.\n');
    ok(saveAgent(places, { name: 'Old', scope: 'shared', values: { agent: 'Claude Code', access: '' }, instructions: 'Old.' }));
    assert.strictEqual(fs.readFileSync(shared('Old'), 'utf8'), '---\nagent: Claude Code\n---\nOld.\n');
    assert.match(String(saveAgent(places, { name: 'Old', scope: 'shared', values: { agent: 'Claude Code', access: 'sometimes' }, instructions: '' })), /one of: read-only, auto, asks/);
  });

  test('a new agent is refused when its name is taken or unsafe; a built-in cannot be deleted', () => {
    const fresh = { scope: 'shared' as const, values: { agent: 'Antigravity', description: 'Tests things' }, instructions: 'You test.', isNew: true };
    assert.match(String(saveAgent(places, { ...fresh, name: 'Lead' })), /already an agent called Lead/);
    for (const bad of ['../evil', 'a/b', 'Lead@Codex', 'Coder#2', '', '9lives']) {
      assert.match(String(saveAgent(places, { ...fresh, name: bad })), /A name starts with a letter/, bad);
    }
    assert.match(String(saveAgent(places, { ...fresh, name: 'Probe', values: { agent: 'Antigravity', 'max-rounds': 'lots' } })), /whole number/);
    ok(saveAgent(places, { ...fresh, name: 'Probe' }));
    assert.strictEqual(fs.readFileSync(shared('Probe'), 'utf8'), '---\ndescription: Tests things\nagent: Antigravity\n---\nYou test.\n');
    assert.strictEqual(buildTeam(places).agents.find((agent) => agent.name === 'Probe')?.source, 'yours');
    ok(removeAgent(places, 'Probe', 'shared'));
    assert.strictEqual(fs.existsSync(shared('Probe')), false);
    assert.match(String(removeAgent(places, 'Lead', 'shared')), /built in: it can be reset/);
    ok(removeAgent(places, 'Mine', 'shared'));
    assert.strictEqual(fs.existsSync(shared('Mine')), false);
    // Works with no project open too
    ok(saveAgent({ ...places, project: undefined }, { ...fresh, name: 'Probe' }));
    assert.strictEqual(fs.existsSync(shared('Probe')), true);
  });

  test('an agent is saved with no AI tool named, and a tool that is not set up is not refused', () => {
    ok(saveAgent(places, { name: 'Tierless', scope: 'shared', values: { description: 'Runs on its tier', tier: 'deep' }, instructions: 'Tiers only.', isNew: true }));
    assert.strictEqual(fs.readFileSync(shared('Tierless'), 'utf8'), '---\ndescription: Runs on its tier\ntier: deep\n---\nTiers only.\n');
    ok(saveAgent(places, { name: 'Mine', scope: 'shared', values: { agent: 'Cursor', effort: 'high' }, instructions: 'Mine.' }));
    assert.match(fs.readFileSync(shared('Mine'), 'utf8'), /agent: Cursor\neffort: high/);
  });

  test('all agent fields and custom prompts round-trip losslessly in global scope and restart reloads', () => {
    const fullShared = {
      description: 'Leads: "complex" work #1',
      icon: 'compass',
      agent: 'Antigravity',
      model: 'gemini-4-carbon',
      effort: 'xhigh',
      access: 'asks',
      fallbacks: 'Claude Code/opus, Antigravity/gemini-4-argon, Claude Code/fable',
      handoffs: 'Coder',
      knowledge: 'architecture, persistence',
      'max-rounds': '12',
      default: 'true',
      'native-subagents': 'false',
    };
    const prompt = 'Line one.\n\n## Rules\n- Keep everything.\n- Never drop fallbacks.';
    ok(saveAgent(places, { name: 'Lead', scope: 'shared', values: fullShared, instructions: prompt }));

    const editShared = ok(readAgentForEdit(places, 'Lead', 'shared'));
    assert.deepStrictEqual(editShared.own, fullShared);
    assert.strictEqual(editShared.instructions, prompt);

    ok(saveAgent(places, { name: 'Lead', scope: 'shared', values: editShared.own, instructions: editShared.instructions }));
    const reloadedShared = loadAgentDefinitions([path.join(dir, 'relay', 'agents')]).definitions.get('Lead')!;
    assert.strictEqual(reloadedShared.description, 'Leads: "complex" work #1');
    assert.strictEqual(reloadedShared.icon, 'compass');
    assert.strictEqual(reloadedShared.agent, 'Antigravity');
    assert.strictEqual(reloadedShared.model, 'gemini-4-carbon');
    assert.strictEqual(reloadedShared.effort, 'xhigh');
    assert.strictEqual(reloadedShared.access, 'ask');
    assert.deepStrictEqual(reloadedShared.fallbacks, ['Claude Code/opus', 'Antigravity/gemini-4-argon', 'Claude Code/fable']);
    assert.deepStrictEqual(reloadedShared.handoffs, ['Coder']);
    assert.deepStrictEqual(reloadedShared.knowledge, ['architecture', 'persistence']);
    assert.strictEqual(reloadedShared.maxRounds, 12);
    assert.strictEqual(reloadedShared.isDefault, true);
    assert.strictEqual(reloadedShared.nativeSubagents, false);
    assert.strictEqual(reloadedShared.instructions, prompt);
  });

  test('access aliases normalize, clearing read-only succeeds, and multi-line YAML lists survive saveAgent', () => {
    write(shared('Researcher'), '---\nname: Researcher\nagent: Antigravity\nread-only: true\nfallbacks:\n  - Claude Code/fable\n  - Antigravity/gemini-4-argon\n---\nResearch.\n');
    ok(saveAgent(places, { name: 'Researcher', scope: 'shared', values: { agent: 'Antigravity', access: '', fallbacks: ok(readAgentForEdit(places, 'Researcher', 'shared')).own.fallbacks }, instructions: 'Research.' }));
    const sharedText = fs.readFileSync(shared('Researcher'), 'utf8');
    assert.doesNotMatch(sharedText, /read-only|access:/);
    assert.match(sharedText, /fallbacks: \[Claude Code\/fable, Antigravity\/gemini-4-argon\]/);

    write(shared('Helper'), '---\nagent: Claude Code\naccess: ask\n---\nHelp.\n');
    const helperEdit = ok(readAgentForEdit(places, 'Helper', 'shared'));
    assert.strictEqual(helperEdit.own.access, 'asks');
    ok(saveAgent(places, { name: 'Helper', scope: 'shared', values: { ...helperEdit.own, access: 'read' }, instructions: 'Help.' }));
    assert.match(fs.readFileSync(shared('Helper'), 'utf8'), /^access: read-only$/m);
  });

  test('bracketed fallback model IDs round-trip losslessly and named extends agents in shared scope inherit runner', () => {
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

    write(shared('Multi'), '---\nname: Multi\nagent: Claude Code\nfallbacks:\n  - Claude Code/opus[1m]\n  - Antigravity/gemini-4-carbon\n---\nMulti.\n');
    const multiEdit = ok(readAgentForEdit(places, 'Multi', 'shared'));
    assert.strictEqual(multiEdit.own.fallbacks, 'Claude Code/opus[1m], Antigravity/gemini-4-carbon');
    ok(saveAgent(places, { name: 'Multi', scope: 'shared', values: multiEdit.own, instructions: 'Multi.' }));
    assert.deepStrictEqual(loadAgentDefinitions([path.join(dir, 'relay', 'agents')]).definitions.get('Multi')?.fallbacks, ['Claude Code/opus[1m]', 'Antigravity/gemini-4-carbon']);

    write(shared('Reviewer'), '---\nname: Reviewer\nagent: Antigravity\nread-only: true\n---\nReview.\n');
    write(shared('Quant-Reviewer'), '---\nname: Quant-Reviewer\nextends: Reviewer\nmodel: gemini-4-carbon\n---\nCheck math.\n');
    const quantEdit = ok(readAgentForEdit(places, 'Quant-Reviewer', 'shared'));
    assert.strictEqual(quantEdit.own.agent, undefined);
    ok(saveAgent(places, { name: 'Quant-Reviewer', scope: 'shared', values: { ...quantEdit.own, model: 'gemini-4-argon' }, instructions: 'Check math carefully.' }));
    const quant = loadAgentDefinitions([path.join(dir, 'relay', 'agents')]).definitions.get('Quant-Reviewer')!;
    assert.strictEqual(quant.agent, 'Antigravity');
    assert.strictEqual(quant.model, 'gemini-4-argon');
    assert.strictEqual(quant.readOnly, true);
    assert.strictEqual(quant.instructions, 'Review.\n\nCheck math carefully.');
  });
});
