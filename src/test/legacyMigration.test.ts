import * as assert from 'assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';

import { bodyHash, builtinAgentStatus, builtinHash, installBuiltins, listBuiltinAgentStatuses, resetBuiltinAgent, splitAgentDoc } from '../config/Builtins';
import { detectLegacyProject, proposeProjectUpgrade, registerUpgradeHandlers } from '../team/LegacyMigration';
import { ReviewInbox } from '../team/ReviewInbox';
import { loadAgentDefinitions, parseList, readRaw } from '../team/AgentDefinitions';
import { rulesTemplate } from '../team/HouseRules';
import { parseWorkflow } from '../workflows/WorkflowDefinitions';
import { formOf, projectOverrideFile } from '../team/Proposals';

const REPO = nodePath.resolve(__dirname, '..', '..');
const tmp = (p: string) => fs.mkdtempSync(nodePath.join(os.tmpdir(), p));
const read = (p: string) => fs.readFileSync(p, 'utf8');
const write = (p: string, text: string) => { fs.mkdirSync(nodePath.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };

/** A Memento in memory (the inbox's storage). */
function memento(): vscode.Memento {
  const data = new Map<string, unknown>();
  return {
    keys: () => [...data.keys()],
    get: <T>(k: string, d?: T) => (data.has(k) ? data.get(k) as T : d),
    update: async (k: string, v: unknown) => { data.set(k, v); },
  } as vscode.Memento;
}

suite('Built-ins: auto-update untouched files', () => {
  test('a fresh folder gets every built-in and the manifest', () => {
    const home = tmp('relay-bi-');
    installBuiltins(vscode.Uri.file(REPO), home);
    const relay = nodePath.join(home, '.relay');
    const agents = fs.readdirSync(nodePath.join(relay, 'agents')).sort();
    assert.deepStrictEqual(agents, fs.readdirSync(nodePath.join(REPO, 'resources', 'team-defaults')).filter(f => f.endsWith('.agent.md')).sort());
    assert.ok(fs.existsSync(nodePath.join(relay, 'workflows', 'feature.md')));
    const manifest = JSON.parse(read(nodePath.join(relay, '.builtins.json')));
    assert.strictEqual(manifest['agents/Lead.agent.md'], builtinHash(read(nodePath.join(REPO, 'resources', 'team-defaults', 'Lead.agent.md'))));
    assert.ok(manifest['workflows/bugfix.md']);
  });

  test('a shipped 0.3.0 Lead is updated; an edited Coder is kept; a deleted Writer stays deleted', function () {
    let legacyLead: string;
    try { legacyLead = execFileSync('git', ['show', 'v0.3.0:resources/team-defaults/Lead.agent.md'], { cwd: REPO, encoding: 'utf8' }); } catch { this.skip(); return; }
    assert.strictEqual(builtinHash(legacyLead), '4df0cbfd6fef67cdb8654234a4da970c68b223aa577bf98f76b5b12e42b744dc');
    const home = tmp('relay-bi-');
    const agents = nodePath.join(home, '.relay', 'agents');
    const shipped = (f: string) => read(nodePath.join(REPO, 'resources', 'team-defaults', f));
    write(nodePath.join(agents, 'Lead.agent.md'), legacyLead.replace(/\n/g, '\r\n')); // (CRLF: still recognised)
    const coder = shipped('Coder.agent.md') + '\nMy own rule.\n';
    write(nodePath.join(agents, 'Coder.agent.md'), coder);
    installBuiltins(vscode.Uri.file(REPO), home);
    assert.strictEqual(read(nodePath.join(agents, 'Lead.agent.md')), shipped('Lead.agent.md'));
    assert.strictEqual(read(nodePath.join(agents, 'Coder.agent.md')), coder);
    assert.ok(!fs.existsSync(nodePath.join(agents, 'Writer.agent.md')));
  });

  /** v0.3.0's Lead with its front matter swapped for the user's (Antigravity, gemini-4-carbon). */
  function customisedLegacyLead(test: Mocha.Context): { text: string; frontMatter: string } | undefined {
    let legacyLead: string;
    try { legacyLead = execFileSync('git', ['show', 'v0.3.0:resources/team-defaults/Lead.agent.md'], { cwd: REPO, encoding: 'utf8' }); } catch { test.skip(); return undefined; }
    const split = splitAgentDoc(legacyLead);
    assert.ok(split, 'v0.3.0 Lead has front matter');
    const frontMatter = '---\nname: Lead\ndescription: My lead\nagent: Antigravity\nmodel: gemini-4-carbon\nfallbacks: [Claude Code/opus]\ndefault: true\n---\n';
    return { text: frontMatter + split.body, frontMatter };
  }

  test('a Lead with only its front matter edited gets the new instructions and keeps its front matter', function () {
    const lead = customisedLegacyLead(this);
    if (!lead) { return; }
    const home = tmp('relay-bi-');
    const agents = nodePath.join(home, '.relay', 'agents');
    write(nodePath.join(agents, 'Lead.agent.md'), lead.text);
    installBuiltins(vscode.Uri.file(REPO), home);
    const after = read(nodePath.join(agents, 'Lead.agent.md'));
    const shipped = splitAgentDoc(read(nodePath.join(REPO, 'resources', 'team-defaults', 'Lead.agent.md')));
    assert.ok(after.startsWith(lead.frontMatter), 'front matter kept verbatim');
    assert.strictEqual(bodyHash(splitAgentDoc(after)!.body), bodyHash(shipped!.body));
    const manifest = JSON.parse(read(nodePath.join(home, '.relay', '.builtins.json')));
    assert.strictEqual(manifest['agents/Lead.agent.md#body'], bodyHash(shipped!.body));
    // (a second run changes nothing)
    installBuiltins(vscode.Uri.file(REPO), home);
    assert.strictEqual(read(nodePath.join(agents, 'Lead.agent.md')), after);
  });

  test('a fresh folder gets the shipped shared house rules', () => {
    const home = tmp('relay-bi-');
    installBuiltins(vscode.Uri.file(REPO), home);
    const relay = nodePath.join(home, '.relay');
    const shipped = read(nodePath.join(REPO, 'resources', 'rules.md'));
    assert.strictEqual(read(nodePath.join(relay, 'rules.md')), shipped);
    const manifest = JSON.parse(read(nodePath.join(relay, '.builtins.json')));
    assert.strictEqual(manifest['rules.md'], builtinHash(shipped));
  });

  test('shared rules: the empty template is upgraded, an edited file is kept, a deleted one stays deleted', () => {
    const shipped = read(nodePath.join(REPO, 'resources', 'rules.md'));
    const template = tmp('relay-bi-');
    write(nodePath.join(template, '.relay', 'rules.md'), rulesTemplate('shared'));
    installBuiltins(vscode.Uri.file(REPO), template);
    assert.strictEqual(read(nodePath.join(template, '.relay', 'rules.md')), shipped);

    const edited = tmp('relay-bi-');
    const own = rulesTemplate('shared') + '- Always answer in French.\n';
    write(nodePath.join(edited, '.relay', 'rules.md'), own);
    installBuiltins(vscode.Uri.file(REPO), edited);
    assert.strictEqual(read(nodePath.join(edited, '.relay', 'rules.md')), own);

    const deleted = tmp('relay-bi-');
    installBuiltins(vscode.Uri.file(REPO), deleted);
    const rules = nodePath.join(deleted, '.relay', 'rules.md');
    assert.ok(fs.existsSync(rules));
    fs.unlinkSync(rules);
    installBuiltins(vscode.Uri.file(REPO), deleted);
    assert.ok(!fs.existsSync(rules));
  });

  /** The built-in agents shipped at a git revision (file name → text), or undefined without git history. */
  function shippedAgentsAt(rev: string): Map<string, string> | undefined {
    const git = (args: string[]) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const files = git(['ls-tree', '--name-only', `${rev}:resources/team-defaults`]).split('\n').filter(f => f.endsWith('.agent.md'));
      return new Map(files.map(f => [f, git(['show', `${rev}:resources/team-defaults/${f}`])]));
    } catch { return undefined; }
  }

  /** A folder holding the given agents as they shipped (so it counts as set up by that Relay). */
  function upgradeFrom(legacy: Map<string, string>): string {
    const home = tmp('relay-bi-');
    for (const [f, text] of legacy) { write(nodePath.join(home, '.relay', 'agents', f), text); }
    installBuiltins(vscode.Uri.file(REPO), home);
    return nodePath.join(home, '.relay', 'agents');
  }

  for (const rev of ['v0.5.0', 'efc185c', 'a4594b0']) {
    test(`every ${rev} built-in agent is recognised as untouched and updated`, function () {
      const legacy = shippedAgentsAt(rev);
      if (!legacy) { this.skip(); return; }
      assert.strictEqual(legacy.size, 8, `${rev} shipped 8 agents`);
      const agents = upgradeFrom(legacy);
      for (const f of legacy.keys()) {
        assert.strictEqual(read(nodePath.join(agents, f)), read(nodePath.join(REPO, 'resources', 'team-defaults', f)), f);
      }
    });
  }

  test('a4594b0 agents with only their front matter edited get the new instructions and keep their front matter', function () {
    const legacy = shippedAgentsAt('a4594b0');
    if (!legacy) { this.skip(); return; }
    const customised = new Map<string, string>();
    const frontMatters = new Map<string, string>();
    for (const [f, text] of legacy) {
      const split = splitAgentDoc(text);
      assert.ok(split, f);
      const name = f.replace(/\.agent\.md$/, '');
      const frontMatter = `---\nname: ${name}\ndescription: My ${name}\nagent: Antigravity\nmodel: gemini-4-argon\nnative-subagents: false\n---\n`;
      frontMatters.set(f, frontMatter);
      customised.set(f, frontMatter + split.body);
    }
    const agents = upgradeFrom(customised);
    for (const f of legacy.keys()) {
      const after = read(nodePath.join(agents, f));
      assert.ok(after.startsWith(frontMatters.get(f)!), `${f}: front matter kept verbatim`);
      const shipped = splitAgentDoc(read(nodePath.join(REPO, 'resources', 'team-defaults', f)))!;
      assert.strictEqual(bodyHash(splitAgentDoc(after)!.body), bodyHash(shipped.body), `${f}: instructions updated`);
    }
  });

  test('UIDesigner is installed fresh, added once to a folder set up before it shipped, and stays deleted', () => {
    const shipped = read(nodePath.join(REPO, 'resources', 'team-defaults', 'UIDesigner.agent.md'));
    const home = tmp('relay-bi-');
    installBuiltins(vscode.Uri.file(REPO), home);
    const agents = nodePath.join(home, '.relay', 'agents');
    const file = nodePath.join(agents, 'UIDesigner.agent.md');
    assert.strictEqual(read(file), shipped);
    // (an older Relay wrote the folder: no UIDesigner and no record of it)
    const manifestPath = nodePath.join(home, '.relay', '.builtins.json');
    const manifest = JSON.parse(read(manifestPath));
    delete manifest['agents/UIDesigner.agent.md'];
    delete manifest['agents/UIDesigner.agent.md#body'];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    fs.rmSync(file);
    installBuiltins(vscode.Uri.file(REPO), home);
    assert.strictEqual(read(file), shipped);
    const after = JSON.parse(read(manifestPath));
    assert.strictEqual(after['agents/UIDesigner.agent.md'], builtinHash(shipped));
    assert.strictEqual(after['agents/UIDesigner.agent.md#body'], bodyHash(splitAgentDoc(shipped)!.body));
    // (deleted by the user once Relay recorded it: stays deleted)
    fs.rmSync(file);
    installBuiltins(vscode.Uri.file(REPO), home);
    assert.ok(!fs.existsSync(file));
  });

  test('every shipped agent loads cleanly, with a real codicon, and the advisers are read-only', () => {
    const dir = nodePath.join(REPO, 'resources', 'team-defaults');
    const { definitions, errors } = loadAgentDefinitions([{ dir, scope: 'shared' }]);
    assert.deepStrictEqual(errors, []);
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.agent.md'));
    assert.strictEqual(definitions.size, files.length);
    const codicons = read(nodePath.join(REPO, 'resources', 'codicons', 'codicon.css'));
    for (const def of definitions.values()) {
      assert.ok(def.icon, `${def.name}: has an icon`);
      assert.ok(codicons.includes(`.codicon-${def.icon}:before`), `${def.name}: codicon ${def.icon} exists`);
    }
    for (const name of ['Architect', 'Reviewer', 'Security', 'Researcher', 'UIDesigner']) {
      assert.strictEqual(definitions.get(name)?.readOnly, true, `${name} is read-only`);
    }
  });

  test('the /pr workflow is installed fresh, and added to a folder set up before it shipped', () => {
    const home = tmp('relay-bi-');
    installBuiltins(vscode.Uri.file(REPO), home);
    const wfDir = nodePath.join(home, '.relay', 'workflows');
    const pr = parseWorkflow(read(nodePath.join(wfDir, 'pr.md')), 'pr.md', 'shared');
    assert.ok(typeof pr !== 'string', String(pr));
    assert.strictEqual(pr.command, 'pr');
    assert.deepStrictEqual(pr.stages.map(s => s.agent), ['Lead']);
    // (an older Relay wrote the folder: no pr.md and no record of it)
    const manifestPath = nodePath.join(home, '.relay', '.builtins.json');
    const manifest = JSON.parse(read(manifestPath));
    delete manifest['workflows/pr.md'];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    fs.rmSync(nodePath.join(wfDir, 'pr.md'));
    installBuiltins(vscode.Uri.file(REPO), home);
    assert.strictEqual(read(nodePath.join(wfDir, 'pr.md')), read(nodePath.join(REPO, 'resources', 'workflows', 'pr.md')));
    // (deleted by the user once Relay recorded it: stays deleted)
    fs.rmSync(nodePath.join(wfDir, 'pr.md'));
    installBuiltins(vscode.Uri.file(REPO), home);
    assert.ok(!fs.existsSync(nodePath.join(wfDir, 'pr.md')));
  });

  test('the feature and bugfix workflows shipped before the fast Ship stage are updated', function () {
    const home = tmp('relay-bi-');
    const wfDir = nodePath.join(home, '.relay', 'workflows');
    for (const f of ['feature.md', 'bugfix.md']) {
      let legacy: string;
      try { legacy = execFileSync('git', ['show', `efc185c:resources/workflows/${f}`], { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { this.skip(); return; }
      write(nodePath.join(wfDir, f), legacy);
    }
    installBuiltins(vscode.Uri.file(REPO), home);
    for (const f of ['feature.md', 'bugfix.md']) {
      const after = read(nodePath.join(wfDir, f));
      assert.strictEqual(after, read(nodePath.join(REPO, 'resources', 'workflows', f)), f);
      const wf = parseWorkflow(after, f, 'shared');
      assert.ok(typeof wf !== 'string');
      assert.strictEqual(wf.stages.at(-1)?.agent, 'Lead', `${f}: Ship runs on Lead`);
    }
  });

  test('a Lead whose instructions the user edited is left alone', function () {
    const lead = customisedLegacyLead(this);
    if (!lead) { return; }
    const home = tmp('relay-bi-');
    const agents = nodePath.join(home, '.relay', 'agents');
    const edited = lead.text + '\n- Always answer in French.\n';
    write(nodePath.join(agents, 'Lead.agent.md'), edited);
    installBuiltins(vscode.Uri.file(REPO), home);
    assert.strictEqual(read(nodePath.join(agents, 'Lead.agent.md')), edited);
  });
});

suite('Built-ins: reset an agent to its default', () => {
  const ext = vscode.Uri.file(REPO);
  const shipped = (f: string) => read(nodePath.join(REPO, 'resources', 'team-defaults', f));
  const setUp = () => {
    const home = tmp('relay-reset-');
    installBuiltins(ext, home);
    const relay = nodePath.join(home, '.relay');
    return { home, relay, agents: nodePath.join(relay, 'agents'), manifest: () => JSON.parse(read(nodePath.join(relay, '.builtins.json'))) };
  };

  test('states: default, modified and deleted', () => {
    const { home, agents } = setUp();
    write(nodePath.join(agents, 'Coder.agent.md'), shipped('Coder.agent.md').replace(/^agent: .*$/m, 'agent: Antigravity'));
    fs.unlinkSync(nodePath.join(agents, 'Writer.agent.md'));
    assert.strictEqual(builtinAgentStatus(ext, 'Lead', home)?.state, 'default');
    assert.strictEqual(builtinAgentStatus(ext, 'Coder', home)?.state, 'modified');
    const writer = builtinAgentStatus(ext, 'Writer', home);
    assert.strictEqual(writer?.state, 'deleted');
    assert.strictEqual(writer?.sharedFile, nodePath.join(agents, 'Writer.agent.md'));
    assert.strictEqual(writer?.shippedText, shipped('Writer.agent.md'));
    const all = listBuiltinAgentStatuses(ext, home);
    assert.deepStrictEqual(all.map(s => `${s.name}.agent.md`).sort(), fs.readdirSync(nodePath.join(REPO, 'resources', 'team-defaults')).filter(f => f.endsWith('.agent.md')).sort());
    assert.deepStrictEqual(all.filter(s => s.state !== 'default').map(s => s.name).sort(), ['Coder', 'Writer']);
  });

  test('reset rewrites a front-matter-edited file and both manifest hashes; a later sync treats it as untouched', () => {
    const { home, agents, relay, manifest } = setUp();
    const file = nodePath.join(agents, 'Lead.agent.md');
    // (only the front matter edited: syncBuiltins keeps such an edit forever)
    write(file, shipped('Lead.agent.md').replace(/^agent: .*$/m, 'agent: Antigravity'));
    const m = manifest();
    m['agents/Lead.agent.md'] = 'stale';
    m['agents/Lead.agent.md#body'] = 'stale';
    write(nodePath.join(relay, '.builtins.json'), JSON.stringify(m));
    const r = resetBuiltinAgent(ext, 'Lead', home);
    assert.ok(typeof r !== 'string', String(r));
    assert.strictEqual(r.state, 'default');
    assert.strictEqual(read(file), shipped('Lead.agent.md'));
    assert.strictEqual(manifest()['agents/Lead.agent.md'], builtinHash(shipped('Lead.agent.md')));
    assert.strictEqual(manifest()['agents/Lead.agent.md#body'], bodyHash(splitAgentDoc(shipped('Lead.agent.md'))!.body));
    const before = manifest();
    installBuiltins(ext, home);
    assert.strictEqual(read(file), shipped('Lead.agent.md'));
    assert.deepStrictEqual(manifest(), before);
    assert.strictEqual(builtinAgentStatus(ext, 'Lead', home)?.state, 'default');
  });

  test('reset restores a deleted built-in that the manifest tracks, and a later sync keeps it', () => {
    const { home, agents, manifest } = setUp();
    const file = nodePath.join(agents, 'Writer.agent.md');
    fs.unlinkSync(file);
    installBuiltins(ext, home);
    assert.ok(!fs.existsSync(file), 'a deleted, tracked built-in stays deleted on sync');
    const r = resetBuiltinAgent(ext, 'Writer', home);
    assert.ok(typeof r !== 'string', String(r));
    assert.strictEqual(read(file), shipped('Writer.agent.md'));
    assert.strictEqual(manifest()['agents/Writer.agent.md'], builtinHash(shipped('Writer.agent.md')));
    installBuiltins(ext, home);
    assert.strictEqual(read(file), shipped('Writer.agent.md'));
  });

  test('reset into an empty Relay folder creates the agents folder and the manifest', () => {
    const home = tmp('relay-reset-');
    const r = resetBuiltinAgent(ext, 'Coder', home);
    assert.ok(typeof r !== 'string', String(r));
    assert.strictEqual(read(nodePath.join(home, '.relay', 'agents', 'Coder.agent.md')), shipped('Coder.agent.md'));
    assert.ok(JSON.parse(read(nodePath.join(home, '.relay', '.builtins.json')))['agents/Coder.agent.md#body']);
  });

  test('a malformed manifest (an array, a number, not JSON) is replaced, never thrown on', () => {
    for (const bad of ['["agents/Lead.agent.md"]', '42', '{not json']) {
      const { home, relay, agents, manifest } = setUp();
      const file = nodePath.join(agents, 'Lead.agent.md');
      write(file, shipped('Lead.agent.md').replace(/^agent: .*$/m, 'agent: Antigravity'));
      write(nodePath.join(relay, '.builtins.json'), bad);
      const r = resetBuiltinAgent(ext, 'Lead', home);
      assert.ok(typeof r !== 'string', `${bad}: ${String(r)}`);
      assert.strictEqual(read(file), shipped('Lead.agent.md'), bad);
      const m = manifest();
      assert.ok(m && typeof m === 'object' && !Array.isArray(m), bad);
      assert.strictEqual(m['agents/Lead.agent.md'], builtinHash(shipped('Lead.agent.md')), bad);
      // (and the sync at start-up copes with the same files)
      write(nodePath.join(relay, '.builtins.json'), bad);
      assert.doesNotThrow(() => installBuiltins(ext, home), bad);
    }
  });

  test('a symlinked agent file reads as modified and is replaced, never written through', function () {
    const { home, agents } = setUp();
    const file = nodePath.join(agents, 'Coder.agent.md');
    const outside = nodePath.join(tmp('relay-outside-'), 'target.md');
    write(outside, 'outside\n');
    fs.unlinkSync(file);
    try { fs.symlinkSync(outside, file); } catch { this.skip(); }
    assert.strictEqual(builtinAgentStatus(ext, 'Coder', home)?.state, 'modified');
    const r = resetBuiltinAgent(ext, 'Coder', home);
    assert.ok(typeof r !== 'string', String(r));
    assert.strictEqual(read(outside), 'outside\n', 'the link target is untouched');
    assert.ok(!fs.lstatSync(file).isSymbolicLink());
    assert.strictEqual(read(file), shipped('Coder.agent.md'));
    // A dangling link is not "deleted": the confirmation still shows
    fs.unlinkSync(file);
    fs.symlinkSync(nodePath.join(agents, 'nowhere.md'), file);
    assert.strictEqual(builtinAgentStatus(ext, 'Coder', home)?.state, 'modified');
    assert.ok(typeof resetBuiltinAgent(ext, 'Coder', home) !== 'string');
    assert.ok(!fs.existsSync(nodePath.join(agents, 'nowhere.md')));
    assert.strictEqual(read(file), shipped('Coder.agent.md'));
  });

  test('unknown and traversal names are refused, and nothing is written', () => {
    const home = tmp('relay-reset-');
    for (const name of ['Nobody', '../Lead', '../../etc/passwd', nodePath.join(REPO, 'resources', 'team-defaults', 'Lead'), 'Lead.agent.md', '', 'team-defaults/Lead']) {
      assert.strictEqual(builtinAgentStatus(ext, name, home), undefined, name);
      assert.strictEqual(typeof resetBuiltinAgent(ext, name, home), 'string', name);
    }
    assert.ok(!fs.existsSync(nodePath.join(home, '.relay')), 'nothing written for a refused name');
  });
});

suite('Legacy .relay/ migration', () => {
  test('an Argus-like project folds its specialists, upgrades Lead and its workflows', async () => {
    const ws = tmp('relay-legacy-');
    const agents = nodePath.join(ws, '.relay', 'agents');
    const agent = (name: string, front: string, body: string) => write(nodePath.join(agents, `${name}.agent.md`), `---\nname: ${name}\nagent: Claude Code\n${front}---\n${body}\n`);
    agent('Architect', 'extends: Architect\n', 'Prefer small modules.');
    agent('UIDesigner', 'read-only: true\n', '# UIDesigner\n\nUse the design tokens in tokens.css.');
    agent('Rust', 'effort: medium\nknowledge: [rust-core]\n', '# Rust\n\nUse thiserror for errors. Never unwrap in library code.');
    agent('Tax', 'effort: high\nknowledge: [uk-tax]\n', '# Tax\n\nApply HMRC share-pooling rules (Section 104).');
    agent('Trading', 'effort: high\nknowledge: [deployments-and-risk]\n', '# Trading\n\nNever deploy with open positions; check the kill switch first.');
    agent('Backend', 'knowledge: [control-and-trading]\n', '# Backend\n\nAll endpoints are idempotent.');
    agent('Control-Extra', 'knowledge: [control-and-trading]\n', '# Control-Extra\n\nControl messages are versioned.');
    agent('Lead', 'extends: Lead\nhandoffs: [Architect, UIDesigner, Coder, Reviewer, Rust, Tax, Trading, Backend, Control-Extra]\n', 'Keep plans short.');
    const wfDir = nodePath.join(ws, '.relay', 'workflows');
    write(nodePath.join(wfDir, 'feature.md'), '---\nname: Feature\ncommand: feature\n---\n## Plan\nagent: Lead\ngate: you\nPlan it.\n\n## Build\nagent: Lead\nBuild it.\n\n## Review\nagent: Reviewer\ngate: verdict\non-fail: Build\nmax-rounds: 2\nCheck the risk limits.\n');
    write(nodePath.join(wfDir, 'release.md'), '---\nname: Release\ncommand: ship\n---\n## Ship\nagent: Release\nTag and publish.\n');

    const status = detectLegacyProject(ws);
    assert.ok(status);
    assert.deepStrictEqual(status.specialists.map(s => s.name).sort(), ['Backend', 'Control-Extra', 'Rust', 'Tax', 'Trading']);
    assert.strictEqual(status.leadNeedsUpdate, true);
    assert.deepStrictEqual(status.legacyWorkflows.map(f => nodePath.basename(f)).sort(), ['feature.md', 'release.md']);

    const inbox = new ReviewInbox(memento());
    registerUpgradeHandlers(inbox);
    const { added } = proposeProjectUpgrade(ws, inbox);
    assert.strictEqual(added, 8);
    assert.strictEqual(proposeProjectUpgrade(ws, inbox).added, 8, 'asked again: replaces, not duplicates');
    assert.strictEqual(inbox.list().length, 8);
    const result = await inbox.keepAll();
    assert.deepStrictEqual(result, { kept: 8, errors: [] });

    const k = (p: string) => read(nodePath.join(ws, '.relay', 'knowledge', p));
    assert.match(k('rust-core/conventions.md'), /thiserror/);
    assert.match(k('rust-core/README.md'), /^min-effort: medium$/m);
    assert.match(k('uk-tax/README.md'), /^min-effort: high$/m);
    assert.match(k('deployments-and-risk/README.md'), /^min-effort: high$/m);
    assert.match(k('deployments-and-risk/README.md'), /^require-review: \[Security\]$/m);
    assert.match(k('control-and-trading/conventions.md'), /idempotent/);
    assert.match(k('control-and-trading/control-extra-conventions.md'), /versioned/);
    for (const n of ['Rust', 'Tax', 'Trading', 'Backend', 'Control-Extra']) { assert.ok(!fs.existsSync(nodePath.join(agents, `${n}.agent.md`)), n); }
    assert.ok(fs.existsSync(nodePath.join(agents, 'Architect.agent.md')));
    assert.match(read(nodePath.join(agents, 'UIDesigner.agent.md')), /design tokens/, 'a UIDesigner override is a universal role, not a folded specialist');
    assert.ok(!fs.existsSync(nodePath.join(ws, '.relay', 'knowledge', 'uidesigner')));
    const lead = readRaw(read(nodePath.join(agents, 'Lead.agent.md')), 'Lead.agent.md');
    assert.ok(typeof lead !== 'string');
    assert.strictEqual(lead.meta.extends, 'Lead');
    assert.deepStrictEqual(parseList(lead.meta.handoffs), ['Architect', 'UIDesigner', 'Coder', 'Reviewer', 'Tester', 'Researcher', 'Writer', 'Security']);
    assert.match(lead.instructions, /Keep plans short\./);

    const feature = parseWorkflow(read(nodePath.join(wfDir, 'feature.md')), 'feature.md', 'project');
    assert.ok(typeof feature !== 'string', String(feature));
    assert.deepStrictEqual(feature.stages.map(s => `${s.name}:${s.agent}:${s.loop ?? '-'}:${s.critic ?? '-'}:${s.maxRounds}`), ['Plan:Lead:-:-:3', 'Build:Coder:review:Reviewer:2']);
    assert.match(feature.stages[1].instructions, /risk limits/);
    const release = parseWorkflow(read(nodePath.join(wfDir, 'release.md')), 'release.md', 'project');
    assert.ok(typeof release !== 'string');
    assert.strictEqual(release.stages[0].agent, 'Coder');
    assert.strictEqual(detectLegacyProject(ws), undefined);
  });
});

suite('propose_agent on an existing project override', () => {
  test("extends: Lead updates the project's Lead.agent.md, keeping its knowledge and model", () => {
    const ws = tmp('relay-override-');
    const file = nodePath.join(ws, '.relay', 'agents', 'Lead.agent.md');
    write(file, '---\nextends: Lead\nmodel: opus\nknowledge: [build-plan-and-progress]\nhandoffs: [Coder]\n---\nOld project rules.\n');
    const p = { extends: 'Lead', instructions: 'Updated instructions' } as Parameters<typeof formOf>[0];
    assert.strictEqual(projectOverrideFile(p, ws), file);
    const form = formOf(p, ws);
    assert.strictEqual(form.name, 'Lead');
    assert.strictEqual(form.model, 'opus');
    assert.deepStrictEqual(form.knowledge, ['build-plan-and-progress']);
    assert.deepStrictEqual(form.handoffs, ['Coder']);
    assert.strictEqual(form.instructions, 'Updated instructions');
    // (fields the proposal sets win)
    assert.deepStrictEqual(formOf({ ...p, handoffs: ['Coder', 'Writer'] }, ws).handoffs, ['Coder', 'Writer']);
    assert.strictEqual(projectOverrideFile(p, tmp('relay-none-')), undefined);
  });
});
