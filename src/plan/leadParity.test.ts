import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';
import { installBuiltins } from '../config/Builtins';
import { invalidateAgentConfigs } from '../config/AgentConfig';
import { APP_ACTIONS, HOST_ACTIONS, RUNTIME_ACTIONS, type OwnerAction } from '../runtime/orchestration/ownerActions';
import { callTool, describeTools, TOOLS, TOUCHES } from '../runtime/orchestration/tools';
import { buildDashboard } from '../runtime/board/dashboard';
import { useRecordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import { TestWorld } from '../runtime/testing/harness';
import { runtimeRequests } from '../shared/contracts/runtimeApi';
import type { Item, Session } from '../shared/contracts/journal';
import { hostRequests } from '../shared/contracts/webviewProtocol';
import { changeSaid, CHANGED_NOTICE } from '../shared/relayChanged';
import { DEFAULTS, readSettings } from '../shared/settings';
import { DISMISS } from '../shared/needs';
import { linksOf } from '../shared/touched';
import { useWorkspace } from '../utils/Workspace';
import { agentTools } from './agentTools';
import type { HostEnv } from './hostEnv';
import { knowledgeHost } from './knowledge';
import { leadPartsOf } from './leadActions';
import { createPlan } from './PlanService';
import { LEAD_TOOLS_NOTE } from './runtimeDeps';
import { subscriptionsHost } from './subscriptions';
import { teamHost } from './team';
import { healthHost } from './health';
import { screenRequests } from './screenRequests';
import type { HostRequestName } from '../shared/contracts/webviewProtocol';

const ROOT = path.resolve(__dirname, '..', '..');
/** Lead's tools: the agent in charge's own, and those of every chat with the owner. */
const offered = describeTools({ session: () => ({ id: 's', agentName: 'Lead', dispatchId: null, runner: {} }) as unknown as Session, mayCoordinate: () => true, leads: () => true } as never, 's').map((one) => one.name);

suite('Lead can do everything the owner can do in Relay: one table, and nothing left out of it', () => {
  const every: [string, Record<string, OwnerAction>, string[]][] = [
    ['the window\'s requests (hostRequests)', HOST_ACTIONS, Object.keys(hostRequests)],
    ['the engine\'s requests (runtimeRequests)', RUNTIME_ACTIONS, Object.keys(runtimeRequests)],
    // (what the app's thin remote window sends its main process, read from the preload itself)
    ['the app\'s own messages (remotePreload.ts)', APP_ACTIONS, [...fs.readFileSync(path.join(ROOT, 'src', 'app', 'main', 'remotePreload.ts'), 'utf8').matchAll(/ipcRenderer\.send\('([^']+)'/g)].map((found) => found[1])],
  ];

  test('every request the window can send is in OWNER_ACTIONS: a new button with a new request fails here until it is given a Lead tool, a card, or a reason', () => {
    for (const [what, table, names] of every) {
      assert.ok(names.length >= 4, `${what} were read`);
      const missing = names.filter((name) => !Object.hasOwn(table, name));
      assert.deepEqual(missing, [], `${what} with no entry in OWNER_ACTIONS (src/runtime/orchestration/ownerActions.ts): give each the Lead tool that does it, "click" for a card of one, or "owner" with why`);
      const stale = Object.keys(table).filter((name) => !names.includes(name));
      assert.deepEqual(stale, [], `${what}: entries for requests that are no longer there`);
    }
  });

  test('every tool the table names is one Lead is offered, and each card is one that puts the question to the owner', () => {
    for (const [, table] of every) {
      for (const [name, action] of Object.entries(table)) {
        const tool = 'tool' in action ? action.tool : 'click' in action ? action.click : 'read' in action ? action.read : null;
        if (tool) {
          assert.ok(offered.includes(tool), `${name} names ${tool}, which Lead is not offered`);
        }
        if ('click' in action) {
          assert.match(TOOLS.find((one) => one.name === action.click)?.description ?? '', /card|confirm/i, `${name}: ${action.click} must put it to the owner`);
        }
      }
    }
  });

  test('what is the owner\'s alone is a short list, each with its reason: secrets and sign-ins, their own answers and words, picking a folder, restarting Relay', () => {
    const only = every.flatMap(([, table]) => Object.entries(table).filter(([, action]) => 'owner' in action)) as [string, { owner: string }][];
    assert.deepEqual(only.map(([name]) => name).sort(), ['gate.resolve', 'host.adding.act', 'host.subs.add', 'host.subs.edit', 'host.subs.signIn', 'session.answer', 'session.answers', 'session.signIn', 'session.takeBack']);
    for (const [name, action] of only) {
      assert.ok(action.owner.length > 20, `${name} says why`);
    }
  });

  test('every Relay setting can be set by Lead: project_setting_set takes every key of the settings\' schema, and the app\'s own', () => {
    const tool = TOOLS.find((one) => one.name === 'project_setting_set');
    const settings = (tool?.input.shape.setting as z.ZodEnum).options as string[];
    for (const key of [...Object.keys(DEFAULTS), 'theme', 'startAtLogin', 'notify', 'new_core', 'access']) {
      assert.ok(settings.includes(key), `${key} cannot be set by Lead`);
    }
    assert.ok(!settings.includes('agents'), 'the AI tools\' commands (where keys are kept) are never reached');
  });

  test('Lead is told to use its tools for anything in Relay, and to name what is missing rather than send the owner to a screen; its note names exactly its tools', () => {
    assert.match(LEAD_TOOLS_NOTE, /If the user asks you to do anything in Relay, do it with your tools\. If no tool does it, say exactly which and that it is missing; never tell the user to do it in a screen unless it is theirs alone/);
    const shipped = fs.readFileSync(path.join(ROOT, 'resources', 'team-defaults', 'Lead.agent.md'), 'utf8');
    assert.match(shipped, /If the user asks you to do anything in Relay, do it with your tools\. If no tool does it, say exactly which and that it is missing; never tell the user to do it in a screen unless it is in the owner-only list/);
    for (const text of [LEAD_TOOLS_NOTE, shipped]) {
      assert.match(text, /Never give the user a command to run, a file to edit, or a screen to click for something your tools can do: do it yourself and say in one line that you did\./);
      assert.match(text, /after a slice merges \(restarting a running service, starting the product again\) Relay does by itself with the recipe's refresh rules; when they are missing or wrong, set them with run_recipe_save, and restart the one service, or the product, /);
    }
    const named = new Set([...LEAD_TOOLS_NOTE.matchAll(/\b([a-z]+(?:_[a-z]+)+)\b/g)].map((found) => found[1]).filter((name) => TOOLS.some((one) => one.name === name)));
    assert.deepEqual([...named].sort(), TOOLS.filter((one) => one.audience === 'lead').map((one) => one.name).sort());
  });

  test('each new tool links what it touched: the Agents, Knowledge, Git and Subscriptions pages, a topic, a milestone, Settings', () => {
    assert.deepEqual(linksOf(TOUCHES.agent_save({ name: 'Coder' })), [{ to: 'agents' }]);
    assert.deepEqual(linksOf(TOUCHES.agent_remove({ agents: ['TikTok'] })), [{ to: 'agents' }]);
    assert.deepEqual(linksOf(TOUCHES.topic_save({ title: 'Payments' })), [{ to: 'knowledge' }]);
    assert.deepEqual(linksOf(TOUCHES.topic_write({ topic: 'payments' })), [{ to: 'topic', name: 'payments' }]);
    assert.deepEqual(linksOf(TOUCHES.house_rules({ scope: 'project', text: 'x' })), [{ to: 'settings' }]);
    assert.deepEqual(linksOf(TOUCHES.house_rules({ scope: 'project' })), [], 'a rules read touches nothing');
    assert.deepEqual(linksOf(TOUCHES.git_tidy({ do: 'remove_copy' })), [{ to: 'git' }]);
    assert.deepEqual(linksOf(TOUCHES.ai_tools({ do: 'update' })), [{ to: 'usage' }]);
    assert.deepEqual(linksOf(TOUCHES.slice_move({ to: 'm2' })), [{ to: 'milestone', id: 'm2' }]);
    assert.deepEqual(linksOf(TOUCHES.slice_build({ milestone: 'm1' })), [{ to: 'milestone', id: 'm1' }]);
  });

  test('each line is said from one place', () => {
    assert.equal(changeSaid({ kind: 'agent_saved', name: 'Coder', where: 'app', added: false, fields: ['fallbacks'] }), 'Lead changed Coder\'s fallbacks for every project.');
    assert.equal(changeSaid({ kind: 'agent_saved', name: 'Scout', where: 'app', added: true, fields: [] }), 'Lead made the agent Scout, for every project.');
    assert.equal(changeSaid({ kind: 'agent_saved', name: 'Shop', where: 'app', added: false, fields: [], renamedFrom: 'TikTok' }), 'Lead renamed the agent TikTok to Shop.');
    assert.equal(changeSaid({ kind: 'asked', what: 'remove the agents A, B from tiktok' }), 'Lead asked you whether to remove the agents A, B from tiktok.');
    assert.equal(changeSaid({ kind: 'card_done', did: 'The agents A, B are removed from tiktok', problem: null }), 'The agents A, B are removed from tiktok, as you said.');
    assert.equal(changeSaid({ kind: 'rules', scope: 'project', note: 'Never touch the payments schema without a backup.' }), 'Lead changed the house rules for this project: Never touch the payments schema without a backup.');
  });
});

/**
 * The new tools on an engine with scripted agents and the screens' real hosts (the Agents page's, the Knowledge page's),
 * on a project called tiktok, with Relay's own folder a temporary one: each acts as its page does, refuses with a plain
 * reason, says one line, and a card does nothing until the owner clicks it.
 */
suite('Lead managing a project, at work', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  let records: string;
  let home: string;
  let lead: Session;
  let team: ReturnType<typeof teamHost>;
  const stops: (() => void)[] = [];
  const written: { key: string; value: unknown }[] = [];
  const removals: Record<string, unknown>[] = [];
  const homeBefore = process.env.RELAY_HOME;
  const call = async (name: string, args: Record<string, unknown> = {}) => callTool(runtime.tools, lead.id, name, args);
  const lines = () => runtime.journal.listItems(lead.id).filter((item: Item) => item.kind === 'notice' && item.payload.noticeKind === CHANGED_NOTICE).map((item) => String(item.payload.text));
  const card = () => runtime.journal.listItems(lead.id).filter((item) => item.kind === 'question' && item.payload.state === 'open').at(-1) as Item;
  const click = (label: string) => {
    const option = (card().payload.options as { id: string; label: string }[]).find((one) => one.label === label);
    assert.ok(option, `the card has "${label}"`);
    assert.ok(runtime.sessions.answer(lead.id, card().itemId, { optionId: option.id }).ok);
  };
  const waitFor = async (what: string, check: () => boolean) => {
    const deadline = Date.now() + 10000;
    while (!check()) {
      assert.ok(Date.now() < deadline, `timed out waiting for ${what}: the lines were ${JSON.stringify(lines().slice(-2))}`);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  };
  const agents = () => team.get().agents.map((agent) => agent.name);
  const agentFile = (name: string) => path.join(home, 'agents', `${name}.agent.md`);

  setup(async () => {
    world = new TestWorld();
    world.inCharge = 'Lead';
    world.permissions = 'auto';
    home = fs.realpathSync(fs.mkdtempSync(path.join(world.dir, 'home-')));
    process.env.RELAY_HOME = home;
    repo = path.join(fs.realpathSync(world.dir), 'tiktok');
    fs.mkdirSync(repo);
    records = path.join(fs.realpathSync(world.dir), 'records');
    useRecordsRoot((project) => (project === repo ? records : path.join(project, '.relay')));
    useWorkspace({ folders: () => [repo], setting: () => undefined, onSettingsChange: () => () => undefined, onFoldersChange: () => () => undefined });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['-c', 'user.email=o@example.test', '-c', 'user.name=O', 'commit', '-q', '--allow-empty', '-m', 'start'], { cwd: repo });
    // (the built-in team, as Relay installs it, into Relay's own folder: here a temporary one)
    installBuiltins(ROOT);
    invalidateAgentConfigs();
    written.length = 0;
    removals.length = 0;
    runtime = await world.start();
    const state = new Map<string, unknown>();
    const env: HostEnv = {
      root: () => repo,
      folders: () => [repo],
      installRoot: ROOT,
      version: '1.0.0',
      runningIn: 'the Relay app',
      storageDir: path.join(world.dir, 'storage'),
      watchRecords: () => () => undefined,
      state: { get: (key) => state.get(key) as never, set: (key, value) => void state.set(key, value) },
      settings: readSettings(() => undefined),
      leadAgent: () => 'Lead',
      openChat: () => undefined,
      openToRead: async () => undefined,
      openToEdit: async () => undefined,
      ask: async () => undefined,
      // (a dialog of the window's: never asked here, as Lead's cards are the asking)
      confirm: async () => assert.fail('the window asked again after the owner\'s click'),
      pick: async () => undefined,
      withProgress: (_title, work) => work(),
      notify: () => undefined,
      copy: async () => undefined,
      trash: async (file) => fs.rmSync(file, { recursive: true, force: true }),
      openExternal: async () => undefined,
      showText: async () => undefined,
      showDiff: async () => undefined,
      openSettings: async () => undefined,
      showGit: async () => undefined,
      runInTerminal: () => undefined,
      writeAgents: async () => undefined,
      onDispose: (stop) => void stops.push(stop),
    };
    const plan = createPlan(env, runtime, () => undefined);
    const subs = subscriptionsHost(env, runtime, () => undefined);
    team = teamHost(env, runtime, subs.catalogs, () => undefined);
    const knowledge = knowledgeHost(env, runtime, () => undefined);
    // (the window's own handlers, as the app gives them; taking the project out of Relay is the app's, so only noted)
    const screens = screenRequests({ env, runtime, plan, knowledge, team, subs, health: healthHost(env, runtime, () => undefined), tell: () => undefined });
    const host = async (name: HostRequestName, params: Record<string, unknown>) => (name === 'host.project.remove' ? (removals.push(params), { problem: null, said: 'Removed.' }) : (screens.handlers as Record<string, (params: unknown) => Promise<unknown>>)[name]?.(params));
    runtime.relayActions = agentTools(runtime, plan, () => repo, knowledge, undefined, async () => null, {
      ...leadPartsOf({ root: () => repo, team, knowledge, subs, host }),
      write: async (key, value) => void written.push({ key, value }),
      runners: () => ['Claude Code', 'Antigravity'],
    });
    const opened = await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo });
    assert.ok(opened.ok);
    lead = opened.value;
  });
  teardown(async () => {
    stops.splice(0).forEach((stop) => stop());
    await world.shutdown();
    useRecordsRoot((project) => path.join(project, '.relay'));
    useWorkspace(undefined);
    invalidateAgentConfigs();
    if (homeBefore === undefined) {
      delete process.env.RELAY_HOME;
    } else {
      process.env.RELAY_HOME = homeBefore;
    }
  });

  test('five global specialist agents are made, then removed through ONE card that does nothing until the owner clicks; Lead, Coder and Reviewer are never removed', async () => {
    const legacyFile = path.join(records, 'agents', 'LegacyOnly.agent.md');
    fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
    fs.writeFileSync(legacyFile, '---\nagent: Claude Code\n---\nLegacy.\n');

    const five = ['TikTok', 'Instagram', 'UniFi', 'Signer-Transport', 'Frontend-UX'];
    for (const name of five) {
      const made = await call('agent_save', { name, new: true, description: `${name} work`, instructions: `You handle ${name}.` });
      assert.equal(made.isError, false, made.text);
    }
    assert.equal(lines().at(-1), 'Lead made the agent Frontend-UX, for every project.');
    assert.ok(five.every((name) => agents().includes(name) && fs.existsSync(agentFile(name))), 'the Agents page shows them at once, kept globally');
    assert.equal(agents().includes('LegacyOnly'), false, 'legacy project/records agent files are ignored');
    assert.equal(fs.readFileSync(legacyFile, 'utf8'), '---\nagent: Claude Code\n---\nLegacy.\n');
    // Refusals, with the reason, and nothing asked
    assert.match((await call('agent_remove', { agents: ['Coder'] })).text, /^Refused: Coder is never removed: Relay runs every project with Lead, Coder and Reviewer/);
    assert.match((await call('agent_remove', { agents: ['TikTok', 'Lead'] })).text, /^Refused: Lead is never removed/);
    assert.match((await call('agent_remove', { agents: ['Architect'] })).text, /^Refused: Architect is built in, so it is not removed: it can be put back to the file Relay ships with agent_reset/);
    assert.match((await call('agent_remove', { agents: ['Nobody'] })).text, /^Refused: there is no agent called Nobody\./);
    assert.match((await call('agent_remove', { agents: ['TikTok'], where: 'project' })).text, /^Refused: agents are global across every project; per-project agent scope "project" is retired/);
    assert.equal(card(), undefined, 'a refusal puts no card up');
    // One card for the five
    const asked = await call('agent_remove', { agents: five });
    assert.equal(asked.isError, false, asked.text);
    assert.equal(card().payload.title, 'Remove the agents TikTok, Instagram, UniFi, Signer-Transport, Frontend-UX from every project?');
    assert.deepEqual((card().payload.options as { label: string }[]).map((option) => option.label), ['Remove them', 'Keep them']);
    assert.equal(lines().at(-1), 'Lead asked you whether to remove the agents TikTok, Instagram, UniFi, Signer-Transport, Frontend-UX from every project.');
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(five.every((name) => fs.existsSync(agentFile(name)) && agents().includes(name)), 'nothing is removed before the click');
    // "Keep them": nothing removed
    click('Keep them');
    await waitFor('"kept" to be said', () => lines().at(-1) === 'Nothing was done: you chose not to remove the agents TikTok, Instagram, UniFi, Signer-Transport, Frontend-UX from every project.');
    assert.ok(five.every((name) => agents().includes(name)));
    // "Remove them": all five go, the Agents page shows it at once, and Lead is told
    await call('agent_remove', { agents: five });
    click('Remove them');
    await waitFor('the line', () => lines().at(-1) === 'The agents TikTok, Instagram, UniFi, Signer-Transport, Frontend-UX are removed from every project, as you said.');
    assert.deepEqual(five.filter((name) => agents().includes(name) || fs.existsSync(agentFile(name))), []);
    assert.ok(['Lead', 'Coder', 'Reviewer'].every((name) => agents().includes(name)));
    await waitFor('Lead to be told', () => runtime.journal.listItems(lead.id).some((item) => item.kind === 'user_message' && /^The user said "Remove them": The agents TikTok/.test(String(item.payload.text))));
  });

  test('Lead edits Coder\'s tier and effort globally, rejects legacy project scopes, renames a custom agent, and asks before a built-in is reset', async () => {
    assert.match((await call('agent_save', { name: 'Coder' })).text, /^Refused: say what changes/);
    // (an AI tool, model or fallbacks of its own are not taken: an agent runs on its tier's pool alone)
    assert.match((await call('agent_save', { name: 'Coder', fallbacks: ['Claude Code/opus'], model: 'opus', runs_on: 'Claude Code' })).text, /^Refused: say what changes/);
    const saved = await call('agent_save', { name: 'Coder', tier: 'deep', effort: 'high' });
    assert.equal(saved.isError, false, saved.text);
    assert.equal(lines().at(-1), 'Lead changed Coder\'s effort and model tier for every project.');
    assert.deepEqual(['tier', 'effort'].map((key) => team.get().agents.find((agent) => agent.name === 'Coder')?.[key as 'tier' | 'effort']), ['deep', 'high']);
    assert.match((await call('agent_read', { name: 'Coder' })).text, /^- Coder: built in, changed\. Tier deep, effort high;/);
    // Legacy per-project scopes are rejected clearly
    assert.match((await call('agent_save', { name: 'Coder', where: 'project_change', tier: 'fast' })).text, /^Refused: agents are global across every project; per-project agent scope "project_change" is retired/);
    assert.match((await call('agent_save', { name: 'Scout', new: true, where: 'project' })).text, /^Refused: agents are global across every project; per-project agent scope "project" is retired/);
    // A built-in is reset only by the owner's click; a custom global agent is renamed
    assert.match((await call('agent_save', { name: 'Coder', rename_to: 'Builder' })).text, /^Refused: Coder is built in: Relay knows it by that name/);
    // (a new agent given only its name is made on its default tier)
    assert.equal((await call('agent_save', { name: 'TikTok', new: true })).isError, false);
    assert.match((await call('agent_read', { name: 'TikTok' })).text, /^- TikTok: every project\. Tier standard, effort the tier's;/);
    assert.equal((await call('agent_save', { name: 'TikTok', rename_to: 'Shop' })).isError, false);
    assert.equal(lines().at(-1), 'Lead renamed the agent TikTok to Shop.');
    assert.deepEqual([agents().includes('Shop'), agents().includes('TikTok')], [true, false]);
    const reset = await call('agent_reset', { name: 'Coder' });
    assert.equal(reset.isError, false, reset.text);
    assert.equal(card().payload.title, 'Put Coder back to the file Relay ships? Your changes to it are lost.');
    assert.match(fs.readFileSync(path.join(home, 'agents', 'Coder.agent.md'), 'utf8'), /gemini-4-argon/, 'nothing until the click');
    click('Reset it');
    await waitFor('the reset', () => !/gemini-4-argon, Claude Code\/opus\]/.test(fs.readFileSync(path.join(home, 'agents', 'Coder.agent.md'), 'utf8')));
    assert.equal(fs.readFileSync(path.join(home, 'agents', 'Coder.agent.md'), 'utf8'), fs.readFileSync(path.join(ROOT, 'resources', 'team-defaults', 'Coder.agent.md'), 'utf8'));
  });

  test('Lead makes a knowledge topic pointed at files, writes its knowledge, splits and merges topics, and asks before one is deleted', async () => {
    assert.match((await call('topic_save', { title: 'Payments' })).text, /^Refused: a new topic needs its title and one line on what it covers/);
    const made = await call('topic_save', { title: 'Payments', description: 'How card payments are taken and refunded', covers: ['src/payments'] });
    assert.equal(made.isError, false, made.text);
    assert.equal(lines().at(-1), 'Lead made the knowledge topic "Payments".');
    const dir = path.join(records, 'knowledge', 'payments');
    assert.match(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), /include: \[src\/payments\]/);
    assert.equal((await call('topic_write', { topic: 'payments', file: 'How refunds work', text: 'Refunds go back to the card within five days.' })).isError, false);
    assert.equal(lines().at(-1), 'Lead added "how-refunds-work.md" in the knowledge topic "Payments".');
    assert.equal(fs.readFileSync(path.join(dir, 'how-refunds-work.md'), 'utf8'), '# How refunds work\n\nRefunds go back to the card within five days.\n');
    assert.equal((await call('topic_write', { topic: 'Payments', file: 'Card fees', text: '# Card fees\n\n1.4% for European cards.' })).isError, false);
    assert.match((await call('topic_write', { topic: 'payments', file: 'README', text: 'x' })).text, /^Refused: the topic's front page is Relay's/);
    assert.match((await call('topic_save', { topic: 'payments', review_every: 'often' })).text, /^Refused: the arguments are not valid/);
    assert.equal((await call('topic_save', { topic: 'payments', everyone: true, covers: ['src/payments', 'src/refunds'] })).isError, false);
    assert.equal(lines().at(-1), 'Lead changed the knowledge topic "Payments": the files it points at and who gets it.');
    // Split, then merged back
    assert.equal((await call('topic_split', { from: 'payments', files: ['card-fees.md'], title: 'Fees', description: 'What each card costs us' })).isError, false);
    assert.equal(lines().at(-1), 'Lead moved 1 file of the knowledge topic "Payments" into a new topic, "Fees".');
    assert.ok(fs.existsSync(path.join(records, 'knowledge', 'fees', 'card-fees.md')) && !fs.existsSync(path.join(dir, 'card-fees.md')));
    assert.equal((await call('topic_merge', { from: 'fees', into: 'payments' })).isError, false);
    assert.equal(lines().at(-1), 'Lead merged the knowledge topic "Fees" into "Payments" (1 file moved); "Fees" went to the bin.');
    assert.ok(fs.existsSync(path.join(dir, 'card-fees.md')) && !fs.existsSync(path.join(records, 'knowledge', 'fees')));
    // Deleted only by the owner's click
    assert.equal((await call('topic_remove', { topics: ['payments'] })).isError, false);
    assert.equal(card().payload.title, 'Delete the knowledge topic "Payments"? Its files go to your computer\'s bin.');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(fs.existsSync(dir), 'nothing until the click');
    click('Delete');
    await waitFor('the topic to go', () => !fs.existsSync(dir));
  });

  test('Lead reads and edits the project\'s house rules with a one-line note, and the app\'s too; and sets any setting from the schema, each value checked', async () => {
    assert.equal((await call('house_rules', { scope: 'project' })).text, 'There are no house rules for this project yet.');
    assert.match((await call('house_rules', { scope: 'project', text: '- Never touch the payments schema.' })).text, /^Refused: say in one line what you changed \(note\)/);
    const saved = await call('house_rules', { scope: 'project', text: '- Never change the payments schema without a backup first.', note: 'never change the payments schema without a backup' });
    assert.equal(saved.isError, false, saved.text);
    assert.equal(lines().at(-1), 'Lead changed the house rules for this project: never change the payments schema without a backup.');
    assert.equal(fs.readFileSync(path.join(records, 'rules.md'), 'utf8'), '# House rules (tiktok)\n\n- Never change the payments schema without a backup first.\n');
    assert.match((await call('house_rules', { scope: 'project' })).text, /Never change the payments schema without a backup first/);
    assert.equal((await call('house_rules', { scope: 'app', text: '- Write in plain English.', note: 'plain English everywhere' })).isError, false);
    assert.match(fs.readFileSync(path.join(home, 'rules.md'), 'utf8'), /Write in plain English/);
    // Settings, from the schema
    assert.equal((await call('project_setting_set', { setting: 'plan.buildAtOnce', value: '2' })).isError, false);
    assert.equal(lines().at(-1), 'Lead set how many slices are built at once to 2.');
    assert.deepEqual(await call('project_setting_set', { setting: 'plan.buildAtOnce', value: '9' }), { text: 'Refused: plan.buildAtOnce is a whole number from 1 to 8, not "9"', isError: true });
    assert.deepEqual(await call('project_setting_set', { setting: 'permissions', value: 'maybe' }), { text: 'Refused: permissions is one of auto, ask, not "maybe"', isError: true });
    assert.deepEqual(await call('project_setting_set', { setting: 'theme', value: 'pink' }), { text: 'Refused: the theme is one of original, graphite, midnight, carbon, not "pink"', isError: true });
    assert.match((await call('project_setting_set', { setting: 'agents', value: '{}' })).text, /^Refused: the arguments are not valid/);
    assert.equal((await call('project_setting_set', { setting: 'theme', value: 'Graphite' })).isError, false);
    assert.equal((await call('project_setting_set', { setting: 'tests.fullRunBudget', value: '5' })).isError, false);
    assert.equal((await call('project_setting_set', { setting: 'notify', value: 'off' })).isError, false);
    assert.equal((await call('project_setting_set', { setting: 'knowledge.quickRunsOn', value: 'Claude Code/opus' })).isError, false);
    assert.deepEqual(written, [{ key: 'plan.buildAtOnce', value: 2 }, { key: 'theme', value: 'graphite' }, { key: 'tests.fullRunBudget', value: 5 }, { key: 'notify', value: false }, { key: 'knowledge.quickRunsOn', value: 'Claude Code/opus' }]);
  });

  test('Lead renames and deletes another chat (deleting is a card), and never acts on its own chat', async () => {
    const other = await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: repo });
    assert.ok(other.ok);
    const listed = await call('chat_manage', { do: 'list' });
    assert.match(listed.text, new RegExp(`^- ${other.value.id}: "Coder's chat" with Coder`));
    assert.equal((await call('chat_manage', { do: 'title', chats: [other.value.id], text: 'Camera fixes' })).isError, false);
    assert.equal(lines().at(-1), 'Lead renamed the chat "Coder\'s chat" to "Camera fixes".');
    assert.match((await call('chat_manage', { do: 'stop', chats: [lead.id] })).text, /^Refused: that is this chat, your own/);
    assert.equal((await call('chat_manage', { do: 'delete', chats: [other.value.id] })).isError, false);
    assert.equal(card().payload.title, 'Delete the chat "Camera fixes"? Their messages and the records of their jobs go; your files are not touched.');
    assert.ok(runtime.journal.getSession(other.value.id), 'nothing until the click');
    click('Delete');
    await waitFor('the chat to go', () => !runtime.journal.getSession(other.value.id));
  });

  test('Lead reaches the helpers of its own chats and of slice jobs, marked with who started them, and closes a failed one: it leaves Needs you', async () => {
    const { journal, orchestration } = runtime;
    const run = orchestration.createRun({ objective: 'Build 02', coordinatorSessionId: lead.id, specPath: '.relay/milestones/m1/02-export.md' });
    const task = orchestration.createTask({ runId: run.id, title: 'Build it', spec: 's', role: 'build' });
    orchestration.setTaskState(task.id, 'ready');
    orchestration.setTaskState(task.id, 'dispatched');
    // (a helper works in a copy of its own, outside the project's folder)
    journal.createSession({ id: 'helper', agentName: 'Coder', runnerKind: 'generic', cwd: path.join(os.tmpdir(), 'a-copy'), parentSessionId: lead.id, dispatchId: 'd-helper' });
    assert.equal(orchestration.createDispatch({ id: 'd-helper', taskId: task.id, agentName: 'Coder', sessionId: 'helper' }).ok, true);
    for (const state of ['idle', 'working', 'failed'] as const) {
      journal.setSessionState('helper', state);
    }
    const asked = () => buildDashboard(journal, orchestration, [], { recent: 12 }).needsYou.filter((need) => need.sessionId === 'helper').map((need) => need.kind);
    assert.deepEqual(asked(), ['failed']);
    assert.match((await call('chat_manage', { do: 'list' })).text, /^- helper: ".*" with Coder, failed, a helper started by the job building 02-export\.md$/m);
    const closed = await call('chat_manage', { do: 'close', chats: ['helper'] });
    assert.equal(closed.isError, false, closed.text);
    assert.deepEqual(asked(), []);
    assert.deepEqual(journal.listItems('helper').filter((item) => item.kind === 'notice').map((item) => item.payload.text), [DISMISS.closed]);
    // needs_dismiss: a problem card, as its Dismiss does; never a question, which is the owner's
    journal.createSession({ id: 'broken', agentName: 'Coder', runnerKind: 'generic', cwd: repo });
    for (const state of ['idle', 'working', 'failed'] as const) {
      journal.setSessionState('broken', state);
    }
    const question = runtime.sessions.askUser('broken', { title: 'Keep going?', options: [{ id: 'yes', label: 'Yes' }] });
    assert.ok(question.ok);
    assert.match((await call('needs_dismiss', { chat: 'broken', question: question.value.itemId })).text, /^Refused: a question is the owner's to answer or dismiss/);
    runtime.sessions.withdraw([{ sessionId: 'broken', item: question.value }], 'the test moved on');
    const dismissed = await call('needs_dismiss', { chat: 'broken' });
    assert.equal(dismissed.isError, false, dismissed.text);
    assert.deepEqual(buildDashboard(journal, orchestration, [], { recent: 12 }).needsYou.filter((need) => need.sessionId === 'broken'), []);
  });

  test('Lead deletes a slice or a milestone only through a card the owner clicks (never a window\'s dialog, which with no window was taken for a refusal); one being worked on is refused before any card', async () => {
    const write = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
    const plan = (title: string) => `---\ntitle: ${title}\n---\n\n## Outcome\n\nIt works.\n\n## Acceptance\n\n- [ ] It works (proof: tests | id: works)\n\n## Tasks\n\n- [ ] Write it\n`;
    write(path.join(records, 'roadmap.md'), '# Roadmap\n\n## m1: First things\n\n- status: active\n\n## m2: Later things\n\n- status: scoped\n');
    write(path.join(records, 'milestones', 'm1', 'roadmap.md'), '---\ntitle: First things\nmilestone: m1\n---\n\n- [ ] `01-parser.md` The parser\n');
    write(path.join(records, 'milestones', 'm2', 'roadmap.md'), '---\ntitle: Later things\nmilestone: m2\n---\n\n- [ ] `01-printer.md` The printer\n');
    write(path.join(records, 'milestones', 'm1', '01-parser.md'), plan('The parser'));
    write(path.join(records, 'milestones', 'm2', '01-printer.md'), plan('The printer'));
    const parser = path.join(records, 'milestones', 'm1', '01-parser.md');
    assert.match((await call('slice_remove', { slice: '.relay/milestones/m1/09-nothing.md' })).text, /^Refused: \.relay\/milestones\/m1\/09-nothing\.md is not a slice of this project's roadmap/);
    assert.match((await call('milestone_remove', { id: 'm9' })).text, /^Refused: there is no milestone "m9"/);
    assert.equal(card(), undefined, 'a refusal puts no card up');
    // A card, at once: nothing is deleted, and Lead is not told the owner refused
    const asked = await call('slice_remove', { slice: '.relay/milestones/m1/01-parser.md' });
    assert.equal(asked.isError, false, asked.text);
    assert.match(asked.text, /^Waiting for the owner's click on the card in this chat: only "Delete" does it, and nothing is done yet\./);
    assert.equal(card().payload.title, 'Delete the slice "The parser"? Its plan file and its line in First things are removed.');
    assert.deepEqual((card().payload.options as { label: string }[]).map((option) => option.label), ['Delete', 'Keep']);
    assert.equal(lines().at(-1), 'Lead asked you whether to delete the slice "The parser" from tiktok.');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(fs.existsSync(parser), 'nothing until the click');
    click('Keep');
    await waitFor('"kept"', () => lines().at(-1) === 'Nothing was done: you chose not to delete the slice "The parser" from tiktok.');
    assert.ok(fs.existsSync(parser));
    await call('slice_remove', { slice: '01-parser.md' });
    click('Delete');
    await waitFor('the slice to go', () => !fs.existsSync(parser));
    await waitFor('the line', () => lines().at(-1) === 'The slice "The parser" is deleted, as you said.');
    assert.doesNotMatch(fs.readFileSync(path.join(records, 'milestones', 'm1', 'roadmap.md'), 'utf8'), /The parser/);
    // A milestone with a slice being built: refused, with the reason, before any card
    const spec = '.relay/milestones/m2/01-printer.md';
    const run = runtime.orchestrator.runCreate(lead.id, { objective: 'build the printer', specPath: spec });
    assert.ok(run.ok);
    await waitFor('its record', () => runtime.sliceRecords.get(repo, spec)?.state === 'building');
    const open = runtime.journal.listItems(lead.id).filter((item) => item.kind === 'question').length;
    assert.match((await call('slice_remove', { slice: spec })).text, /^Refused: It is being worked on\. Stop its chat first, then delete it\./);
    assert.match((await call('milestone_remove', { id: 'm2' })).text, /^Refused: One of its slices is being worked on\. Stop its chat first, then delete the milestone\./);
    assert.equal(runtime.journal.listItems(lead.id).filter((item) => item.kind === 'question').length, open, 'no card was put up');
    // A milestone nobody is working on: its card says what goes
    const m1 = await call('milestone_remove', { id: 'm1' });
    assert.equal(m1.isError, false, m1.text);
    assert.equal(card().payload.title, 'Delete the milestone "First things"? Its entry in the roadmap and its 0 slice plans are removed. Work already merged stays in your project.');
    click('Delete');
    await waitFor('the milestone to go', () => !fs.existsSync(path.join(records, 'milestones', 'm1')));
    await waitFor('the line', () => lines().at(-1) === 'The milestone "First things" is deleted (work already merged stays in the project), as you said.');
  });

  test('the rest: the Agents page read, a slice moved, how it is released, the AI tools, the set-up, git, a failure and the project itself, each card waiting for the click', async () => {
    // The Agents page, read
    assert.match((await call('agent_read', {})).text, /^The agents \(8\):\n- Lead \(in charge\): built in\. Tier deep, effort medium; access Relay's own;[\s\S]*\n- Architect: built in\. Tier deep, effort high; access read only\./);
    assert.match((await call('agent_read', { name: 'lead' })).text, /^- Lead \(in charge\): built in\. Tier deep, effort medium[\s\S]*Its instructions:\n\nYou lead the team\./);
    assert.match((await call('agent_read', { name: 'Nobody' })).text, /^Refused: there is no agent called Nobody/);
    // A slice never built, moved to another milestone
    const write = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
    write(path.join(records, 'roadmap.md'), '# Roadmap\n\n## m1: First things\n\n- status: active\n\n## m2: Later things\n\n- status: scoped\n');
    write(path.join(records, 'milestones', 'm1', 'roadmap.md'), '---\ntitle: First things\nmilestone: m1\n---\n\n- [ ] `01-parser.md` The parser\n');
    write(path.join(records, 'milestones', 'm2', 'roadmap.md'), '---\ntitle: Later things\nmilestone: m2\n---\n\n');
    write(path.join(records, 'milestones', 'm1', '01-parser.md'), '---\ntitle: The parser\n---\n\n## Outcome\n\nThe parser works.\n\n## Acceptance\n\n- [ ] It parses (proof: tests | id: parses)\n\n## Tasks\n\n- [ ] Write it\n');
    assert.match((await call('slice_move', { slice: '.relay/milestones/m1/01-parser.md', to: 'm9' })).text, /^Refused: there is no milestone "m9"/);
    const moved = await call('slice_move', { slice: '.relay/milestones/m1/01-parser.md', to: 'm2' });
    assert.equal(moved.isError, false, moved.text);
    assert.equal(lines().at(-1), 'Lead moved "The parser" to Later things.');
    assert.match(fs.readFileSync(path.join(records, 'milestones', 'm2', 'roadmap.md'), 'utf8'), /The parser/);
    assert.doesNotMatch(fs.readFileSync(path.join(records, 'milestones', 'm1', 'roadmap.md'), 'utf8'), /The parser/);
    // (a milestone's ready slices, or one queued: refused with the reason when it cannot)
    assert.match((await call('slice_build', {})).text, /^Refused: say which slice, or which milestone to build every ready slice of/);
    assert.match((await call('slice_build', { milestone: 'm9' })).text, /^Refused: there is no milestone "m9"/);
    // How it is released
    assert.match((await call('release_recipe_save', { how: 'command' })).text, /^Refused: give the command that releases it/);
    assert.equal((await call('release_recipe_save', { how: 'tag' })).isError, false);
    assert.equal(lines().at(-1), 'Lead set how this project is released: by tagging the version and pushing.');
    const prevRegistry = process.env.RELAY_REGISTRY;
    try {
      delete process.env.RELAY_REGISTRY;
      assert.match((await call('release_recipe_save', { how: 'registry', image: 'shepless/tiktok' })).text, /^Refused: give the registry host/);
      assert.match((await call('release_recipe_save', { how: 'registry', registry: '10.99.0.1:5000' })).text, /^Refused: give the image name/);
      assert.match((await call('release_recipe_save', { how: 'registry', registry: '10.99.0.1:5000', image: 'shepless/tiktok:latest' })).text, /^Refused: image name must not include spaces, a :tag, or an @digest/);
      assert.match((await call('release_recipe_save', { how: 'registry', registry: '10.99.0.1:5000', image: 'shepless/tiktok', dockerfile: '../Dockerfile' })).text, /^Refused: dockerfile must stay inside the project folder/);
      assert.match((await call('release_recipe_save', { how: 'registry', registry: '10.99.0.1:5000', image: 'shepless/tiktok', dockerfile: '/etc/Dockerfile' })).text, /^Refused: dockerfile must stay inside the project folder/);
      fs.mkdirSync(path.join(repo, 'docker-folder'), { recursive: true });
      assert.match((await call('release_recipe_save', { how: 'registry', registry: '10.99.0.1:5000', image: 'shepless/tiktok', dockerfile: 'docker-folder' })).text, /^Refused: docker-folder is not a regular file/);
      write(path.join(repo, 'docker', 'Dockerfile.prod'), 'FROM node:22-slim\n');
      const regSaved = await call('release_recipe_save', {
        how: 'registry',
        registry: 'http://10.99.0.1:5000/',
        image: '/shepless/tiktok/',
        dockerfile: 'docker/Dockerfile.prod',
      });
      assert.equal(regSaved.isError, false, regSaved.text);
      assert.match(regSaved.text, /docker\/Dockerfile\.prod is in the project\./);
      assert.equal(lines().at(-1), 'Lead set how this project is released: by tagging and publishing to `10.99.0.1:5000/shepless/tiktok`.');
      assert.deepEqual(runtime.releases.recipe(repo)?.recipe, {
        kind: 'registry',
        registry: '10.99.0.1:5000',
        image: 'shepless/tiktok',
        dockerfile: 'docker/Dockerfile.prod',
      });
      process.env.RELAY_REGISTRY = 'http://10.99.0.1:5000/';
      write(path.join(repo, 'Dockerfile'), 'FROM node:22-slim\n');
      const foundSaved = await call('release_recipe_save', { how: 'found' });
      assert.equal(foundSaved.isError, false, foundSaved.text);
      assert.deepEqual(runtime.releases.recipe(repo)?.recipe, {
        kind: 'registry',
        registry: '10.99.0.1:5000',
        image: 'shepless/tiktok',
        dockerfile: 'Dockerfile',
      });
    } finally {
      if (prevRegistry === undefined) {
        delete process.env.RELAY_REGISTRY;
      } else {
        process.env.RELAY_REGISTRY = prevRegistry;
      }
    }
    // The AI tools: listed, and removing one is a card
    assert.match((await call('ai_tools', { do: 'list' })).text, /^- Claude Code \(/m);
    assert.match((await call('ai_tools', { do: 'update', name: 'Nope' })).text, /^Refused: there is no AI tool "Nope"/);
    assert.equal((await call('ai_tools', { do: 'remove', name: 'Antigravity' })).isError, false);
    assert.equal(card().payload.title, 'Remove the AI tool Antigravity? The Fast, Standard and Deep tiers use it: their pools lose it, and a tier with nothing else set up has nowhere to run until another AI tool is added to it.');
    click('Keep it');
    await waitFor('"kept"', () => lines().at(-1) === 'Nothing was done: you chose not to remove the AI tool Antigravity.');
    // The set-up: listed, the test command set as the window would have asked it, an allowance forgotten
    assert.match((await call('project_setup', { do: 'list' })).text, /^Left to set up \(fix with its id\):/);
    assert.match((await call('project_setup', { do: 'fix', id: 'setCheck' })).text, /^Refused: give the command that runs the project's tests/);
    assert.equal((await call('project_setup', { do: 'fix', id: 'setCheck', value: 'npm test' })).isError, false);
    assert.equal(lines().at(-1), 'Lead set the project\'s test command to `npm test`.');
    assert.match(fs.readFileSync(path.join(records, 'rules.md'), 'utf8'), /check-command: npm test/);
    assert.match((await call('project_setup', { do: 'forget' })).text, /^Refused: say which allowance to forget/);
    // Git: a copy that is not there; put-aside changes dropped only by a click
    assert.match((await call('git_tidy', { do: 'remove_copy', copy: 'relay/nothing' })).text, /^Refused: there is no copy "relay\/nothing"/);
    assert.equal((await call('git_tidy', { do: 'drop_stash', stash: 'stash@{0}' })).isError, false);
    assert.equal(card().payload.title, 'Drop the changes Relay put aside as stash@{0}? They cannot be got back.');
    click('Keep them');
    await waitFor('"kept"', () => /^Nothing was done: you chose not to drop/.test(lines().at(-1) ?? ''));
    // A failure only the owner settles
    assert.match((await call('failure_settle', { action: 'switch' })).text, /^Refused: say which slice or milestone/);
    // The project itself: a card; only the click takes it out of Relay
    assert.equal((await call('project_remove', { work: 'later', data: 'keep' })).isError, false);
    assert.equal(card().payload.title, 'Remove tiktok from Relay? Its unfinished work kept for later; its chats, roadmap and records kept. Its folder is not touched.');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(removals, [], 'nothing until the click');
    click('Remove it');
    await waitFor('the removal', () => removals.length === 1);
    assert.deepEqual(removals, [{ work: 'later', data: 'keep', name: 'tiktok' }]);
    await waitFor('the line', () => lines().at(-1) === 'tiktok is removed from Relay, as you said.');
  });
});

