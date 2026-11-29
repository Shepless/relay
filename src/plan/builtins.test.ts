import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { builtinHash, syncBuiltins } from '../config/Builtins';
import { loadAgentDefinitions } from '../team/AgentDefinitions';
import { buildTeam } from '../team/TeamModel';

suite('The built-in team', () => {
  const resources = path.resolve(__dirname, '..', '..', 'resources');
  let tmp: string;
  let relay: string;
  const agents = () => path.join(relay, 'agents');
  const manifest = (): Record<string, string> => JSON.parse(fs.readFileSync(path.join(relay, '.builtins.json'), 'utf8'));

  setup(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-builtins-')));
    relay = path.join(tmp, 'relay');
  });
  teardown(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test('there is no Tester any more: Relay runs the tests and the Coder writes them; no built-in agent or workflow names it', () => {
    syncBuiltins(resources, relay);
    const written = fs.readdirSync(agents());
    assert.deepEqual(written.sort(), ['Architect.agent.md', 'Coder.agent.md', 'Lead.agent.md', 'Researcher.agent.md', 'Reviewer.agent.md', 'Security.agent.md', 'UIDesigner.agent.md', 'Writer.agent.md']);
    for (const file of [...written.map((name) => path.join(agents(), name)), ...fs.readdirSync(path.join(relay, 'workflows')).map((name) => path.join(relay, 'workflows', name))]) {
      assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /Tester/, `${path.basename(file)} still names the Tester`);
    }
    const { definitions, errors } = loadAgentDefinitions([agents()]);
    assert.deepEqual(errors, []);
    assert.deepEqual(definitions.get('Lead')?.handoffs, ['Architect', 'UIDesigner', 'Coder', 'Reviewer', 'Researcher', 'Writer', 'Security']);
  });

  test('a Tester Relay wrote and nobody changed is removed; one the owner changed stays, as their own agent', () => {
    syncBuiltins(resources, relay);
    const tester = '---\nname: Tester\nagent: Claude Code\n---\nYou are the Tester.\n';
    const asWritten = () => {
      fs.writeFileSync(path.join(agents(), 'Tester.agent.md'), tester);
      fs.writeFileSync(path.join(relay, '.builtins.json'), JSON.stringify({ ...manifest(), 'agents/Tester.agent.md': builtinHash(tester), 'agents/Tester.agent.md#body': 'x' }));
    };
    asWritten();
    syncBuiltins(resources, relay);
    assert.equal(fs.existsSync(path.join(agents(), 'Tester.agent.md')), false);
    assert.equal(Object.keys(manifest()).some((key) => key.startsWith('agents/Tester')), false);
    // Changed by the owner: theirs, kept, and on the team as theirs
    asWritten();
    fs.writeFileSync(path.join(agents(), 'Tester.agent.md'), tester.replace('Claude Code', 'Antigravity'));
    syncBuiltins(resources, relay);
    assert.equal(fs.existsSync(path.join(agents(), 'Tester.agent.md')), true);
    const team = buildTeam({ relay, runners: ['Claude Code', 'Antigravity'], builtins: [] });
    assert.equal(team.agents.find((agent) => agent.name === 'Tester')?.source, 'yours');
  });

  test('a team that still names the Tester works without it: no hand-off to no one, no arrow to nowhere, no file skipped', () => {
    const project = path.join(tmp, 'project');
    fs.mkdirSync(path.join(project, '.relay', 'agents'), { recursive: true });
    fs.mkdirSync(agents(), { recursive: true });
    // (the owner's own Lead, from before, still hands work to the Tester; the project changed the Tester too)
    fs.writeFileSync(path.join(agents(), 'Lead.agent.md'), '---\nname: Lead\nagent: Claude Code\nhandoffs: [Coder, Tester]\ndefault: true\n---\nLead.\n');
    fs.writeFileSync(path.join(agents(), 'Coder.agent.md'), '---\nname: Coder\nagent: Claude Code\n---\nCode.\n');
    fs.writeFileSync(path.join(project, '.relay', 'agents', 'Tester.agent.md'), '---\nname: Tester\nextends: Tester\nmodel: opus\n---\nMore.\n');
    const team = buildTeam({ relay, project, runners: ['Claude Code'], builtins: [] });
    assert.deepEqual(team.agents.map((agent) => agent.name), ['Lead', 'Coder']);
    assert.deepEqual(team.agents[0].handoffs, ['Coder']);
    assert.deepEqual(team.agents[0].checks, []);
    assert.deepEqual(team.problems, []);
    // An agent named by mistake is still said to be missing
    fs.writeFileSync(path.join(agents(), 'Lead.agent.md'), '---\nname: Lead\nagent: Claude Code\nhandoffs: [Coder, Ghost]\ndefault: true\n---\nLead.\n');
    assert.deepEqual(buildTeam({ relay, project, runners: ['Claude Code'], builtins: [] }).agents[0].checks, ['May give work to "Ghost", but there is no agent of that name.']);
  });
});
