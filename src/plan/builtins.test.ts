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

  test('there is no Tester any more: Relay runs the tests and the Coder writes them; no built-in agent names it; and no workflow is written at all', () => {
    syncBuiltins(resources, relay);
    const written = fs.readdirSync(agents());
    assert.deepEqual(written.sort(), ['Architect.agent.md', 'Coder.agent.md', 'Lead.agent.md', 'Researcher.agent.md', 'Reviewer.agent.md', 'Security.agent.md', 'UIDesigner.agent.md', 'Writer.agent.md']);
    // (the slice pipeline is the only workflow: Relay ships none, and nothing reads the folder)
    assert.equal(fs.existsSync(path.join(resources, 'workflows')), false);
    assert.equal(fs.existsSync(path.join(relay, 'workflows')), false);
    for (const file of written.map((name) => path.join(agents(), name))) {
      assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /Tester/, `${path.basename(file)} still names the Tester`);
    }
    const { definitions, errors } = loadAgentDefinitions([agents()]);
    assert.deepEqual(errors, []);
    assert.deepEqual(definitions.get('Lead')?.handoffs, ['Architect', 'UIDesigner', 'Coder', 'Reviewer', 'Researcher', 'Writer', 'Security']);
  });

  test('the team is told how a step of the pipeline ends, the way Relay tells it in the task: a builder\'s reply ending is the signal, a reviewer ends with the verdict tool, and nobody is told to agree a plan or get a sign-off', () => {
    const text = (name: string) => fs.readFileSync(path.join(resources, 'team-defaults', `${name}.agent.md`), 'utf8');
    // The builder: ending its reply is the signal for a slice; a report is for any other task
    assert.match(text('Coder'), /A slice Relay gave you to build: when you are done, simply end your reply\. That is the signal/);
    assert.match(text('Coder'), /Nothing has to be reported/);
    assert.match(text('Coder'), /Any other task a coordinator gave you: report it with report_done exactly once/);
    assert.doesNotMatch(text('Coder'), /signed-off specs/);
    // Whoever checks a change: one call of the verdict tool, in the words the tool takes
    for (const name of ['Reviewer', 'Security', 'UIDesigner']) {
      assert.match(text(name), /A check Relay gave you ends with ONE call of the `verdict` tool: "approve", "approve_with_fixes" \(only small fixes are left\) or "changes_needed"/, name);
      assert.match(text(name), /Any other review a coordinator gave you: report it with report_done and a `verdict` of "approved" or "changes_needed"/, name);
    }
    // Nobody agrees a plan or signs one off, and nobody is told to: only Lead mentions it, to say it is gone
    for (const name of fs.readdirSync(path.join(resources, 'team-defaults')).map((file) => file.replace(/\.agent\.md$/, ''))) {
      assert.doesNotMatch(text(name), /sign-?off|signed[- ]off|agreed-hash|spec_signoff/i, `${name} is still told of a sign-off`);
    }
    assert.match(text('Lead'), /nobody signs it off, and you do not ask another agent to agree it/);
  });

  test('Lead\'s instructions follow the design: every change is a slice, nothing gates a merge, the release is the owner\'s go, no git or code question, decisions written down; an unedited copy of the version before is brought up to date, an edited one is left', () => {
    const shipped = fs.readFileSync(path.join(resources, 'team-defaults', 'Lead.agent.md'), 'utf8');
    for (const said of [/Every change to the project is a slice on the roadmap/, /You plan, answer and coordinate/, /Nothing waits for anyone before a merge/, /their one go-ahead is the release, which is theirs alone: you never release/, /Never ask them a git or code question/, /written down where the team will find it, not left in this chat/, /In the project folder you only read/]) {
      assert.match(shipped, said);
    }
    // (what the design took away is not asked for any more: a plan signed off by other agents, a gate, a workflow)
    assert.doesNotMatch(shipped, /spec_signoff_start|gate_create|\/research|\/paidrun|signed off with/);
    // The version before this one, as Relay wrote it and nobody changed it: updated at the next start
    const before = fs.readFileSync(path.resolve(resources, '..', 'src', 'plan', 'fixtures', 'Lead.before-2026-11-29.agent.md'), 'utf8');
    fs.mkdirSync(agents(), { recursive: true });
    for (const name of fs.readdirSync(path.join(resources, 'team-defaults'))) {
      fs.copyFileSync(path.join(resources, 'team-defaults', name), path.join(agents(), name));
    }
    fs.writeFileSync(path.join(agents(), 'Lead.agent.md'), before);
    syncBuiltins(resources, relay);
    assert.equal(fs.readFileSync(path.join(agents(), 'Lead.agent.md'), 'utf8'), shipped);
    // Only its model changed by the owner: the model is kept, and the instructions are brought up to date
    fs.writeFileSync(path.join(agents(), 'Lead.agent.md'), before.replace('model: fable', 'model: opus'));
    fs.rmSync(path.join(relay, '.builtins.json'), { force: true });
    syncBuiltins(resources, relay);
    const kept = fs.readFileSync(path.join(agents(), 'Lead.agent.md'), 'utf8');
    assert.match(kept, /^model: opus$/m);
    assert.match(kept, /Nothing waits for anyone before a merge/);
    // Its instructions changed by the owner: theirs, left exactly as they are
    const theirs = before.replace('You lead the team.', 'You lead my team, my way.');
    fs.writeFileSync(path.join(agents(), 'Lead.agent.md'), theirs);
    fs.rmSync(path.join(relay, '.builtins.json'), { force: true });
    syncBuiltins(resources, relay);
    assert.equal(fs.readFileSync(path.join(agents(), 'Lead.agent.md'), 'utf8'), theirs);
  });

  test('Lead and the house rules keep replies short (the owner, 2026-11-30: "lean, the right info, no info overload"): no closing Requested → Done; the copies before reach an install whose files were not edited, and an edited one keeps the owner\'s words', () => {
    const shipped = fs.readFileSync(path.join(resources, 'team-defaults', 'Lead.agent.md'), 'utf8');
    const rules = fs.readFileSync(path.join(resources, 'rules.md'), 'utf8');
    assert.match(shipped, /Keep your replies to the user short/);
    assert.match(shipped, /No closing summary/);
    assert.doesNotMatch(shipped, /Finish with a short summary/);
    assert.doesNotMatch(rules, /Requested/);
    assert.match(rules, /never restate what a card or a page in Relay shows/);
    const fixture = (name: string) => fs.readFileSync(path.resolve(resources, '..', 'src', 'plan', 'fixtures', name), 'utf8');
    const lead = fixture('Lead.before-2026-11-30.agent.md');
    // (as on the owner's machine: its front matter changed by them, its instructions Relay's; the rules as Relay wrote them)
    syncBuiltins(resources, relay);
    fs.writeFileSync(path.join(agents(), 'Lead.agent.md'), lead.replace('gemini-4-argon', 'gemini-4-neon'));
    fs.writeFileSync(path.join(relay, 'rules.md'), fixture('rules.before-2026-11-30.md'));
    fs.rmSync(path.join(relay, '.builtins.json'), { force: true });
    syncBuiltins(resources, relay);
    const updated = fs.readFileSync(path.join(agents(), 'Lead.agent.md'), 'utf8');
    assert.match(updated, /gemini-4-neon/);
    assert.match(updated, /Keep your replies to the user short/);
    assert.equal(fs.readFileSync(path.join(relay, 'rules.md'), 'utf8'), rules);
    // The owner's own words: left as they are, Lead's and the rules'
    const theirs = lead.replace('8. Finish with a short summary', '8. Finish with my kind of summary');
    fs.writeFileSync(path.join(agents(), 'Lead.agent.md'), theirs);
    fs.writeFileSync(path.join(relay, 'rules.md'), `${fixture('rules.before-2026-11-30.md')}\n- My own rule.\n`);
    fs.rmSync(path.join(relay, '.builtins.json'), { force: true });
    syncBuiltins(resources, relay);
    assert.equal(fs.readFileSync(path.join(agents(), 'Lead.agent.md'), 'utf8'), theirs);
    assert.match(fs.readFileSync(path.join(relay, 'rules.md'), 'utf8'), /Requested → Done[\s\S]*My own rule/);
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

  test('the workflows Relay shipped are retired: one nobody changed is removed; one the owner changed stays, and nothing starts it', () => {
    syncBuiltins(resources, relay);
    const release = '---\nname: Release\ncommand: release\n---\n## Notes\nagent: Writer\n';
    const asWritten = () => {
      fs.mkdirSync(path.join(relay, 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(relay, 'workflows', 'release.md'), release);
      fs.writeFileSync(path.join(relay, 'workflows', 'research.md'), release.replace(/[Rr]elease/g, 'research'));
      fs.writeFileSync(path.join(relay, '.builtins.json'), JSON.stringify({ ...manifest(), 'workflows/release.md': builtinHash(release), 'workflows/research.md': builtinHash(release.replace(/[Rr]elease/g, 'research')) }));
    };
    asWritten();
    syncBuiltins(resources, relay);
    assert.deepEqual(fs.readdirSync(path.join(relay, 'workflows')), []);
    assert.equal(Object.keys(manifest()).some((key) => key.startsWith('workflows/')), false);
    // Changed by the owner: theirs, kept as a file
    asWritten();
    fs.writeFileSync(path.join(relay, 'workflows', 'release.md'), `${release}my own step\n`);
    syncBuiltins(resources, relay);
    assert.deepEqual(fs.readdirSync(path.join(relay, 'workflows')), ['release.md']);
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
