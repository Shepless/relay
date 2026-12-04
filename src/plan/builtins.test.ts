import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { builtinHash, syncBuiltins } from '../config/Builtins';
import { withShippedAccess } from '../config/agentWords';
import { loadAgentDefinitions } from '../team/AgentDefinitions';
import { defaultTierOf } from '../team/ModelTiers';
import { buildTeam, saveAgent } from '../team/TeamModel';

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

  test('upgrades and restarts preserve every user frontmatter edit (tier, effort, access, handoffs, knowledge, max-rounds, native-subagents, default) and custom prompts', () => {
    const customRes = path.join(tmp, 'resources');
    const defaults = path.join(customRes, 'team-defaults');
    fs.mkdirSync(defaults, { recursive: true });
    const v1Lead = '---\nname: Lead\nagent: Claude Code\nmodel: fable\neffort: medium\nfallbacks: [Antigravity/gemini-4-argon]\nhandoffs: [Coder]\nmax-rounds: 3\ndefault: true\nnative-subagents: false\n---\nShipped Lead v1 instructions.\n';
    const v1Researcher = '---\nname: Researcher\nagent: Antigravity\nmodel: gemini-4-carbon\nread-only: true\nnative-subagents: false\n---\nShipped Researcher v1 instructions.\n';
    const v1Coder = '---\nname: Coder\nagent: Claude Code\nmodel: opus\n---\nShipped Coder v1 instructions.\n';
    fs.writeFileSync(path.join(defaults, 'Lead.agent.md'), v1Lead);
    fs.writeFileSync(path.join(defaults, 'Researcher.agent.md'), v1Researcher);
    fs.writeFileSync(path.join(defaults, 'Coder.agent.md'), v1Coder);

    syncBuiltins(customRes, relay);

    // User edits Lead's frontmatter fields via saveAgent (keeping shipped instructions)
    const places = { relay, runners: ['Claude Code', 'Antigravity'], builtins: [] };
    const savedLead = saveAgent(places, {
      name: 'Lead',
      scope: 'shared',
      values: {
        description: 'Custom lead',
        icon: 'star',
        tier: 'fast',
        effort: 'high',
        access: 'auto',
        handoffs: 'Coder, Researcher',
        knowledge: 'arch, ops',
        'max-rounds': '7',
        default: 'false',
        'native-subagents': 'true',
      },
      instructions: 'Shipped Lead v1 instructions.',
    });
    assert.notStrictEqual(typeof savedLead, 'string', String(savedLead));
    // (the AI tool, model and fallbacks it shipped with leave the file: its tier alone says where it runs)
    assert.doesNotMatch(fs.readFileSync(path.join(agents(), 'Lead.agent.md'), 'utf8'), /^(agent|model|fallbacks):/m);

    // User clears Researcher's read-only access ("Relay's usual") and sets its tier
    const savedResearcher = saveAgent(places, {
      name: 'Researcher',
      scope: 'shared',
      values: { tier: 'deep', access: '', 'native-subagents': 'false' },
      instructions: 'Shipped Researcher v1 instructions.',
    });
    assert.notStrictEqual(typeof savedResearcher, 'string', String(savedResearcher));

    // User customizes Coder's prompt AND effort
    const savedCoder = saveAgent(places, {
      name: 'Coder',
      scope: 'shared',
      values: { effort: 'high' },
      instructions: 'My custom Coder prompt.',
    });
    assert.notStrictEqual(typeof savedCoder, 'string', String(savedCoder));

    // Restart on same version: all edits stay intact (Researcher does NOT regain read-only: true)
    syncBuiltins(customRes, relay);
    let defs = loadAgentDefinitions([agents()]).definitions;
    assert.equal(defs.get('Researcher')?.access, undefined);
    assert.equal(defs.get('Researcher')?.readOnly, false);

    // Upgrade to v2 where all three shipped bodies and Researcher's frontmatter syntax change (read-only: true -> access: read-only)
    fs.writeFileSync(path.join(defaults, 'Lead.agent.md'), v1Lead.replace('Shipped Lead v1 instructions.', 'Shipped Lead v2 instructions.'));
    fs.writeFileSync(
      path.join(defaults, 'Researcher.agent.md'),
      v1Researcher.replace('read-only: true', 'access: read-only').replace('Shipped Researcher v1 instructions.', 'Shipped Researcher v2 instructions.'),
    );
    fs.writeFileSync(path.join(defaults, 'Coder.agent.md'), v1Coder.replace('Shipped Coder v1 instructions.', 'Shipped Coder v2 instructions.'));

    syncBuiltins(customRes, relay);
    defs = loadAgentDefinitions([agents()]).definitions;

    // Lead kept every edited frontmatter field and got v2 instructions
    const lead = defs.get('Lead')!;
    assert.equal(lead.description, 'Custom lead');
    assert.equal(lead.icon, 'star');
    assert.equal(lead.tier, 'fast');
    assert.equal(lead.effort, 'high');
    assert.equal(lead.access, 'auto');
    assert.deepEqual(lead.handoffs, ['Coder', 'Researcher']);
    assert.deepEqual(lead.knowledge, ['arch', 'ops']);
    assert.equal(lead.maxRounds, 7);
    assert.equal(lead.isDefault, false);
    assert.equal(lead.nativeSubagents, true);
    assert.equal(lead.instructions, 'Shipped Lead v2 instructions.');

    // Researcher kept cleared access and its tier, and got v2 instructions
    const researcher = defs.get('Researcher')!;
    assert.equal(researcher.tier, 'deep');
    assert.equal(researcher.access, undefined);
    assert.equal(researcher.readOnly, false);
    assert.equal(researcher.instructions, 'Shipped Researcher v2 instructions.');

    // Coder kept BOTH custom prompt and custom frontmatter
    const coder = defs.get('Coder')!;
    assert.equal(coder.effort, 'high');
    assert.equal(coder.instructions, 'My custom Coder prompt.');
  });

  test('custom agents present before install do not block built-ins, and deleted built-ins stay deleted even if all are removed', () => {
    fs.mkdirSync(agents(), { recursive: true });
    const customFile = path.join(agents(), 'MyHelper.agent.md');
    const customText = '---\nname: MyHelper\nagent: Claude Code\n---\nCustom helper.\n';
    fs.writeFileSync(customFile, customText);

    syncBuiltins(resources, relay);
    const installed = fs.readdirSync(agents());
    assert.ok(installed.includes('MyHelper.agent.md'));
    assert.ok(installed.includes('Lead.agent.md'));
    assert.equal(fs.readFileSync(customFile, 'utf8'), customText);

    // Deleting every built-in (leaving only custom agent or empty folder) does not resurrect them on restart
    for (const f of installed) {
      if (f !== 'MyHelper.agent.md') {
        fs.rmSync(path.join(agents(), f));
      }
    }
    syncBuiltins(resources, relay);
    assert.deepEqual(fs.readdirSync(agents()), ['MyHelper.agent.md']);

    fs.rmSync(customFile);
    syncBuiltins(resources, relay);
    assert.deepEqual(fs.readdirSync(agents()), []);
  });

  test('syncBuiltins handles BOM, CRLF, and trailing spaces on frontmatter fences, and withShippedAccess handles CRLF and casing', () => {
    const crlfShipped = '---\r\nname: Researcher\r\nmodel: gemini-4-carbon\r\nread-only: true\r\n---\r\n';
    const crlfInstalled = '---\r\nname: Researcher\r\nmodel: gemini-4-argon\r\n---\r\n';
    assert.equal(withShippedAccess(crlfInstalled, crlfShipped), '---\r\nname: Researcher\r\nmodel: gemini-4-argon\r\nread-only: true\r\n---\r\n');
    assert.equal(withShippedAccess('---\r\nname: Researcher\r\nAccess: auto\r\n---\r\n', crlfShipped), undefined);

    const customRes = path.join(tmp, 'resources-crlf');
    const defaults = path.join(customRes, 'team-defaults');
    fs.mkdirSync(defaults, { recursive: true });
    const v1 = '---\nname: Lead\nagent: Claude Code\nmodel: fable\n---\nOld body.\n';
    fs.writeFileSync(path.join(defaults, 'Lead.agent.md'), v1);
    syncBuiltins(customRes, relay);

    // User edits file with BOM, CRLF, and trailing spaces on closing fence
    fs.writeFileSync(path.join(agents(), 'Lead.agent.md'), '\uFEFF---\r\nname: Lead\r\nagent: Claude Code\r\nmodel: opus\r\n---   \r\nOld body.\r\n');
    fs.writeFileSync(path.join(defaults, 'Lead.agent.md'), '---\nname: Lead\nagent: Claude Code\nmodel: fable\n---\nNew body.\n');
    syncBuiltins(customRes, relay);

    const def = loadAgentDefinitions([agents()]).definitions.get('Lead');
    assert.match(fs.readFileSync(path.join(agents(), 'Lead.agent.md'), 'utf8'), /model: opus/, 'the owner\'s edit is kept');
    assert.equal(def?.instructions, 'New body.');
  });

  test('Lead built-in defaults include the unified local-registry + app-updater.mjs self-update playbook and upgrade pre-playbook installs without clobbering user edits', () => {
    const shipped = fs.readFileSync(path.join(resources, 'team-defaults', 'Lead.agent.md'), 'utf8');
    for (const expected of [/app-updater\.mjs/, /argus-updater/, /release_recipe_save/, /iptv.*argus.*docker-manager.*zfs.*wan-editor.*tiktok/, /POST \/apply/, /X-Updater-Token/]) {
      assert.match(shipped, expected);
    }
    const prePlaybook = shipped.replace(/\n## Local Docker registry releases[\s\S]*$/, '\n');
    syncBuiltins(resources, relay);
    // Unedited pre-playbook Lead upgrades cleanly even without .builtins.json
    fs.writeFileSync(path.join(agents(), 'Lead.agent.md'), prePlaybook);
    fs.rmSync(path.join(relay, '.builtins.json'), { force: true });
    syncBuiltins(resources, relay);
    assert.equal(fs.readFileSync(path.join(agents(), 'Lead.agent.md'), 'utf8'), shipped);

    // Frontmatter-edited pre-playbook Lead keeps its custom effort while upgrading instructions
    fs.writeFileSync(path.join(agents(), 'Lead.agent.md'), prePlaybook.replace('effort: medium', 'effort: high'));
    fs.rmSync(path.join(relay, '.builtins.json'), { force: true });
    syncBuiltins(resources, relay);
    const upgraded = fs.readFileSync(path.join(agents(), 'Lead.agent.md'), 'utf8');
    assert.match(upgraded, /^effort: high$/m);
    assert.match(upgraded, /app-updater\.mjs/);

    // Custom body edit is never clobbered
    const custom = prePlaybook.replace('You lead the team.', 'You lead my custom team.');
    fs.writeFileSync(path.join(agents(), 'Lead.agent.md'), custom);
    fs.rmSync(path.join(relay, '.builtins.json'), { force: true });
    syncBuiltins(resources, relay);
    assert.equal(fs.readFileSync(path.join(agents(), 'Lead.agent.md'), 'utf8'), custom);
  });

  test('the shipped team names no AI tool, model, fallbacks or tier; each agent resolves to its tier by its role', () => {
    const defaults = path.join(resources, 'team-defaults');
    for (const name of fs.readdirSync(defaults)) {
      const front = fs.readFileSync(path.join(defaults, name), 'utf8').split(/\r?\n---/)[0];
      assert.doesNotMatch(front, /^(agent|model|fallbacks|tier)\s*:/m, `${name} still names one`);
    }
    const { definitions, errors } = loadAgentDefinitions([defaults]);
    assert.deepEqual(errors, []);
    const tiers = Object.fromEntries([...definitions.values()].map((definition) => [definition.name, defaultTierOf(definition)]));
    assert.deepEqual(tiers, {
      Architect: 'deep', Coder: 'standard', Lead: 'deep', Researcher: 'deep', Reviewer: 'standard', Security: 'deep', UIDesigner: 'standard', Writer: 'standard',
    });
  });

  test('an untouched copy of the version that named a tool, model and fallbacks is replaced by the trimmed one, for every shipped agent; an edited copy is left alone', () => {
    const defaults = path.join(resources, 'team-defaults');
    // (the lines each shipped file lost: put back in front of its effort, where they were)
    const lost: Record<string, string> = {
      Architect: 'agent: Claude Code\nmodel: fable\neffort: high\nfallbacks: [Antigravity/gemini-4-carbon, Claude Code/opus]\n',
      Coder: 'agent: Claude Code\nmodel: opus\neffort: medium\nfallbacks: [Antigravity/gemini-4-argon, Antigravity/gemini-4-carbon]\n',
      Lead: 'agent: Claude Code\nmodel: fable\neffort: medium\nfallbacks: [Antigravity/gemini-4-argon, Claude Code/opus]\n',
      Researcher: 'agent: Antigravity\nmodel: gemini-4-carbon\neffort: medium\nfallbacks: [Claude Code/fable, Antigravity/gemini-4-argon]\n',
      Reviewer: 'agent: Antigravity\nmodel: gemini-4-carbon\neffort: high\nfallbacks: [Claude Code/opus, Antigravity/gemini-4-argon]\n',
      Security: 'agent: Antigravity\nmodel: gemini-4-carbon\neffort: high\nfallbacks: [Claude Code/opus, Antigravity/gemini-4-argon]\n',
      UIDesigner: 'agent: Claude Code\nmodel: fable\neffort: medium\nfallbacks: [Antigravity/gemini-4-hydrogen, Antigravity/gemini-4-argon]\n',
      Writer: 'agent: Claude Code\nmodel: opus\neffort: medium\nfallbacks: [Antigravity/gemini-4-argon, Claude Code/sonnet]\n',
    };
    // (the two whose instructions changed too: the words that were taken out are put back)
    const bodyBefore: Record<string, (text: string) => string> = {
      Security: (text) => text
        .replace('4. When given a quick question', '4. Note on model routing: keep fallbacks on unlocked defensive-capable models (`Claude Code/opus` or `Antigravity/gemini-4-argon`); avoid routing security audits to safety-throttled planner tiers that block legitimate defensive inspection.\n5. When given a quick question')
        .replace('\n5. When you check a change', '\n6. When you check a change'),
      UIDesigner: (text) => text.replace('when the model you run on can watch video', 'when running on a multimodal video-capable fallback'),
    };
    const shipped = (name: string) => fs.readFileSync(path.join(defaults, `${name}.agent.md`), 'utf8');
    const before = (name: string) => (bodyBefore[name] ?? ((text: string) => text))(shipped(name).replace(/^effort: [^\n]*\n/m, lost[name]));
    const names = fs.readdirSync(defaults).map((file) => file.replace(/\.agent\.md$/, ''));
    assert.deepEqual(Object.keys(lost).sort(), names.sort());
    for (const name of names) {
      assert.notEqual(before(name), shipped(name), `${name}: the old copy differs from the shipped one`);
    }
    // (no manifest: only the shipped versions' hashes say the copy was never edited)
    fs.mkdirSync(agents(), { recursive: true });
    for (const name of names) {
      fs.writeFileSync(path.join(agents(), `${name}.agent.md`), before(name));
    }
    syncBuiltins(resources, relay);
    for (const name of names) {
      assert.equal(fs.readFileSync(path.join(agents(), `${name}.agent.md`), 'utf8'), shipped(name), `${name}: an untouched old copy is replaced`);
    }
    // An old copy whose front matter was edited keeps it, and its untouched instructions are brought up to date
    for (const name of ['Security', 'UIDesigner']) {
      fs.writeFileSync(path.join(agents(), `${name}.agent.md`), before(name).replace(/^effort: [^\n]*$/m, 'effort: low'));
    }
    fs.rmSync(path.join(relay, '.builtins.json'), { force: true });
    syncBuiltins(resources, relay);
    for (const name of ['Security', 'UIDesigner']) {
      const kept = fs.readFileSync(path.join(agents(), `${name}.agent.md`), 'utf8');
      assert.match(kept, /^effort: low$/m, `${name}: its front matter is kept`);
      assert.equal(kept.slice(kept.indexOf('\n---', 4)), shipped(name).slice(shipped(name).indexOf('\n---', 4)), `${name}: its instructions are the shipped ones`);
    }
    // An edited copy is left alone, its old lines ignored on read
    const edited = before('Security').replace('You are the Security specialist.', 'You are my security specialist.');
    fs.writeFileSync(path.join(agents(), 'Security.agent.md'), edited);
    fs.rmSync(path.join(relay, '.builtins.json'), { force: true });
    syncBuiltins(resources, relay);
    assert.equal(fs.readFileSync(path.join(agents(), 'Security.agent.md'), 'utf8'), edited);
    const { definitions, errors } = loadAgentDefinitions([agents()]);
    assert.deepEqual(errors, []);
    assert.equal(definitions.get('Security')?.effort, 'high');
    assert.deepEqual(['agent', 'model', 'fallbacks'].filter((key) => key in (definitions.get('Security') ?? {})), []);
  });
});
