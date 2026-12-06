import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getAgentConfigs, invalidateAgentConfigs } from '../config/AgentConfig';
import type { Runtime } from '../runtime/Runtime';
import type { Session } from '../shared/contracts/journal';
import { readSettings } from '../shared/settings';
import { agentFileText, parseAgentDefinition } from '../team/AgentDefinitions';
import { defaultTierOf } from '../team/ModelTiers';
import { buildTeam, readAgentForEdit, saveAgent } from '../team/TeamModel';
import { useWorkspace } from '../utils/Workspace';
import { runtimeDeps } from './runtimeDeps';

/**
 * Where runtimeDeps starts and carries on a chat: the model tiers alone decide (`tierForStep`, `effortForStep`,
 * `pickTierRoute`); an agent's own AI tool, model and fallbacks do not. Each test sets the three pools itself.
 */
suite('Routing runs on the tiers alone: where a chat starts and carries on', () => {
  const repoRoot = fs.existsSync(path.join(process.cwd(), 'resources', 'team-defaults')) ? process.cwd() : path.resolve(__dirname, '..', '..');
  let tmp: string;
  let relayHome: string;
  let prevRelayHome: string | undefined;
  const shipped = (name: string) => fs.readFileSync(path.join(repoRoot, 'resources', 'team-defaults', `${name}.agent.md`), 'utf8');
  /** An agent file: a built-in as Relay ships it with some lines changed, or one of the owner's own. */
  const writeAgent = (name: string, text: string) => {
    fs.mkdirSync(path.join(relayHome, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(relayHome, 'agents', `${name}.agent.md`), text);
    invalidateAgentConfigs();
  };
  const changed = (name: string, line: RegExp, to: string) => writeAgent(name, shipped(name).replace(line, to));
  const stored: Record<string, unknown> = {};
  let usage: { runnerKind: string; label: string; usedPercent: number }[] = [];
  const makeDeps = () => {
    useWorkspace({ folders: () => [tmp], setting: (key) => (key === 'agents' ? { 'Claude Code': { command: 'claude' }, Antigravity: { command: 'agy' } } : undefined), onSettingsChange: () => () => undefined, onFoldersChange: () => () => undefined });
    invalidateAgentConfigs();
    const fakeRuntime = { usage: { list: () => usage }, journal: { getSession: () => undefined } } as unknown as Runtime;
    return runtimeDeps({ storePath: path.join(tmp, 'relay.db'), log: { info: () => undefined, warn: () => undefined }, version: '0.0.0', installRoot: repoRoot, settings: readSettings((key) => stored[key]) }, () => fakeRuntime);
  };
  const on = (route: { runner: string; model?: string; effort?: string } | undefined) => route && [route.runner, route.model, route.effort];
  const session = (agentName: string, runner: Record<string, unknown> | null, runnerKind = 'claude') => ({ agentName, runnerKind, runner }) as unknown as Session;
  setup(() => {
    prevRelayHome = process.env.RELAY_HOME;
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-tiers-')));
    relayHome = path.join(tmp, 'relay-home');
    process.env.RELAY_HOME = relayHome;
    usage = [];
    for (const key of Object.keys(stored)) {
      delete stored[key];
    }
    Object.assign(stored, {
      'modelTiers.fast': 'Claude Code/haiku, Antigravity/gemini-4-hydrogen',
      'modelTiers.standard': 'Antigravity/gemini-4-argon, Claude Code/opus',
      'modelTiers.deep': 'Claude Code/fable, Antigravity/gemini-4-carbon',
      'modelTiers.standardEffort': 'low',
    });
    for (const name of ['Coder', 'Reviewer', 'Architect', 'Lead']) {
      writeAgent(name, shipped(name));
    }
  });
  teardown(() => {
    useWorkspace(undefined);
    invalidateAgentConfigs();
    if (prevRelayHome === undefined) {
      delete process.env.RELAY_HOME;
    } else {
      process.env.RELAY_HOME = prevRelayHome;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('every step runs on its tier\'s pool, at the agent\'s effort on its own tier, else the tier\'s', () => {
    const deps = makeDeps();
    assert.deepEqual(on(deps.routeFor?.('Coder', {})), ['Antigravity', 'gemini-4-argon', 'medium'], 'a build: Standard, at the Coder\'s own effort');
    assert.deepEqual(on(deps.routeFor?.('Reviewer', { tier: 'normal', round: 1 })), ['Antigravity', 'gemini-4-argon', 'high'], 'a Round 1 Normal check: Standard');
    assert.deepEqual(on(deps.routeFor?.('Reviewer', { tier: 'risky', round: 1 })), ['Claude Code', 'fable', 'high'], 'a Risky check: Deep');
    assert.deepEqual(on(deps.routeFor?.('Reviewer', { tier: 'small', round: 1 })), ['Claude Code', 'haiku', 'low'], 'a Small check: Fast, at the tier\'s effort');
    assert.deepEqual(on(deps.routeFor?.('Reviewer', { tier: 'normal', round: 2 })), ['Claude Code', 'haiku', 'low'], 'a Round 2 re-check: Fast');
    assert.deepEqual(on(deps.routeFor?.('Architect', {})), ['Claude Code', 'fable', 'high'], 'Architect: Deep');
    assert.match(deps.routeFor?.('Architect', {})?.why ?? '', /from the Deep tier \(Architect's role\), at high effort\.$/);
    // (quota first inside the pool)
    usage = [{ runnerKind: 'antigravity', label: 'Weekly Argon limit', usedPercent: 100 }];
    assert.deepEqual(on(deps.routeFor?.('Coder', {})), ['Claude Code', 'opus', 'medium']);
  });

  test('an agent\'s own AI tool, model, effort size and fallbacks do not move it off its tier; a tier: in its file does', () => {
    const deps = makeDeps();
    changed('Coder', /^model: .*$/m, 'model: sonnet');
    changed('Coder', /^fallbacks: .*$/m, 'fallbacks: [Claude Code/haiku]');
    assert.deepEqual(on(deps.routeFor?.('Coder', {})), ['Antigravity', 'gemini-4-argon', 'medium'], 'a changed model and fallbacks');
    changed('Reviewer', /^agent: .*$/m, 'agent: Claude Code');
    assert.deepEqual(on(deps.routeFor?.('Reviewer', { tier: 'normal', round: 1 })), ['Antigravity', 'gemini-4-argon', 'high'], 'another AI tool');
    writeAgent('Helper', '---\nname: Helper\nagent: Antigravity\nmodel: gemini-4-carbon\n---\nHelp.\n');
    assert.deepEqual(on(deps.routeFor?.('Helper', {})), ['Antigravity', 'gemini-4-argon', 'low'], 'the owner\'s own agent: its tier\'s pool and effort');
    writeAgent('Helper', '---\nname: Helper\nagent: Antigravity\nmodel: gemini-4-carbon\ntier: fast\n---\nHelp.\n');
    assert.deepEqual(on(deps.routeFor?.('Helper', {})), ['Claude Code', 'haiku', 'low']);
    assert.deepEqual(on(makeDeps().routeFor?.('Reviewer', { tier: 'normal', round: 2 })), ['Claude Code', 'haiku', 'low']);
  });

  test('a pool with no room spills to the next in order; the small fixes ask only the Fast pool', () => {
    const deps = makeDeps();
    stored['modelTiers.standard'] = '';
    const spilled = deps.routeFor?.('Coder', {});
    assert.deepEqual(on(spilled), ['Claude Code', 'fable', 'high'], 'no Standard pool: Deep, at its effort');
    assert.match(spilled?.why ?? '', /the Deep tier, as the Standard tier has no room/);
    assert.deepEqual(on(deps.routeFor?.('Coder', { step: 'fix' })), ['Claude Code', 'haiku', 'low'], 'a fix: Fast');
    assert.match(deps.routeFor?.('Coder', { step: 'fix' })?.why ?? '', /Fast tier \(small fixes after an approval\)/);
    stored['modelTiers.fast'] = '';
    assert.equal(deps.routeFor?.('Coder', { step: 'fix' }), undefined, 'no Fast pool: the fixes carry on where the builder is');
  });

  test('when no pool names a set-up AI tool, the first set-up tool at its own model, and the chat says so', () => {
    const deps = makeDeps();
    Object.assign(stored, { 'modelTiers.fast': '', 'modelTiers.standard': '', 'modelTiers.deep': '' });
    const last = deps.routeFor?.('Coder', {});
    assert.deepEqual(on(last), ['Claude Code', undefined, 'medium']);
    assert.equal(last?.runnerKind, 'claude');
    assert.match(last?.why ?? '', /^No model tier names an AI tool that is set up, so Coder runs on Claude Code at its own model \(a normal build\), at medium effort\.$/);
    Object.assign(stored, { 'modelTiers.standard': 'Codex/gpt-6' });
    assert.deepEqual(on(deps.routeFor?.('Architect', {})), ['Claude Code', undefined, 'high'], 'a pool naming only a tool not set up');
    assert.equal(deps.routeFor?.('Coder', { step: 'fix' }), undefined);
  });

  test('a chat cut off by a limit walks the pools only, from its step\'s tier', () => {
    const deps = makeDeps();
    assert.deepEqual(on(deps.nextRouteFor?.(session('Coder', { route: { runner: 'Antigravity', model: 'gemini-4-argon' } }))), ['Claude Code', 'opus', 'medium']);
    // (a route no pool holds: the pools, never the agent's own fallbacks)
    changed('Coder', /^fallbacks: .*$/m, 'fallbacks: [Antigravity/gemini-4-carbon]');
    assert.deepEqual(on(deps.nextRouteFor?.(session('Coder', { route: { runner: 'Claude Code', model: 'sonnet' } }))), ['Antigravity', 'gemini-4-argon', 'medium']);
    // A route in two pools: the chat carries on in the pool it was started in (its kept need)
    stored['modelTiers.deep'] = 'Claude Code/fable, Antigravity/gemini-4-argon';
    const argon = { runner: 'Antigravity', model: 'gemini-4-argon' };
    const reviewing = (routeNeed: Record<string, unknown>) => session('Reviewer', { route: argon, routeNeed });
    assert.deepEqual(on(deps.nextRouteFor?.(reviewing({ tier: 'risky', round: 1 }))), ['Claude Code', 'fable', 'high'], 'a Risky check stays in Deep');
    assert.deepEqual(on(deps.nextRouteFor?.(reviewing({ tier: 'normal', round: 1 }))), ['Claude Code', 'opus', 'high'], 'a Normal check stays in Standard');
    // (every route tried: nothing left)
    Object.assign(stored, { 'modelTiers.fast': '', 'modelTiers.standard': 'Antigravity/gemini-4-argon', 'modelTiers.deep': '' });
    assert.equal(deps.nextRouteFor?.(reviewing({ tier: 'normal', round: 1 })), undefined);
  });

  test('a tool the chat cannot use is skipped with its reason, never picked, and the pick says when nothing usable has room', () => {
    const deps = makeDeps();
    const noAgy = (_runner: string, kind: string) => kind !== 'antigravity';
    const skipped = deps.routeFor?.('Coder', { canUse: noAgy });
    assert.deepEqual(on(skipped), ['Claude Code', 'opus', 'medium']);
    assert.match(skipped?.why ?? '', /Skipped Antigravity \(this chat cannot use it\)\.$/);
    assert.equal(skipped?.tag, 'skipped Antigravity (this chat cannot use it)');
    assert.equal(skipped?.room, true);
    usage = [{ runnerKind: 'claude', label: 'Weekly limit', usedPercent: 100 }];
    const full = deps.routeFor?.('Coder', { canUse: noAgy });
    assert.deepEqual([full?.runner, full?.room], ['Claude Code', false], 'every usable option at its limit: room false, not the unusable tool with room');
    assert.equal(deps.routeFor?.('Coder', { canUse: () => false }), undefined, 'no usable tool: no pick');
    usage = [];
    assert.deepEqual(on(deps.nextRouteFor?.(session('Coder', { route: { runner: 'Claude Code', model: 'opus' } }), [], noAgy)), ['Claude Code', 'fable', 'high'], 'the carry-on skips it too');
    const first = deps.routeFor?.('Architect', { canUse: noAgy });
    assert.deepEqual([first?.tag, first?.why.includes('Skipped')], ['Deep tier', false], 'a tool named only after the pick was never passed over');
    const fixing = session('Coder', { route: { runner: 'Claude Code', model: 'haiku' }, routeNeed: { step: 'fix' } });
    assert.equal(deps.nextRouteFor?.(fixing, [], noAgy), undefined, 'a fix: the only other Fast option is on a tool it cannot use');
    Object.assign(stored, { 'modelTiers.fast': 'Antigravity/gemini-4-hydrogen', 'modelTiers.standard': 'Antigravity/gemini-4-argon', 'modelTiers.deep': '' });
    usage = [{ runnerKind: 'claude', label: 'Weekly limit', usedPercent: 100 }];
    const untiered = deps.routeFor?.('Coder', { canUse: noAgy });
    assert.deepEqual([untiered?.runner, untiered?.tag, untiered?.room], ['Claude Code', 'skipped Antigravity (this chat cannot use it)', false], 'no tier names a usable tool: it says so, and that it has no room');
    usage = [];
    Object.assign(stored, { 'modelTiers.fast': '', 'modelTiers.standard': '' });
    const noClaude = deps.routeFor?.('Coder', { canUse: (_runner, kind) => kind !== 'claude' });
    assert.deepEqual([noClaude?.runner, noClaude?.tag], ['Antigravity', 'skipped Claude Code (this chat cannot use it)'], 'no tier set up: the first usable tool, not the first set up');
  });

  test('routeTo picks the first model the agent\'s tier names for the tool; settingsFor and the agent list give the agent\'s effort or its tier\'s', () => {
    const deps = makeDeps();
    assert.deepEqual(on(deps.routeTo?.(session('Coder', null), 'Claude Code', undefined)), ['Claude Code', 'opus', 'medium']);
    assert.deepEqual(on(deps.routeTo?.(session('Coder', null), 'Claude Code', 'sonnet')), ['Claude Code', 'sonnet', 'medium'], 'a model named wins');
    assert.deepEqual(on(deps.routeTo?.(session('Lead', null), 'Antigravity', undefined)), ['Antigravity', 'gemini-4-carbon', 'medium'], 'Lead: its Deep tier\'s model');
    writeAgent('Helper', '---\nname: Helper\n---\nHelp.\n');
    assert.equal(deps.settingsFor?.(session('Coder', null))?.effort, 'medium');
    assert.equal(deps.settingsFor?.(session('Helper', null))?.effort, 'low', 'no effort of its own: the tier\'s');
    assert.equal(deps.settingsFor?.(session('Lead', null))?.access, 'read');
    const runsOn = Object.fromEntries((deps.agents?.() ?? []).map((agent) => [agent.name, agent.runsOn]));
    assert.deepEqual([runsOn.Architect, runsOn.Lead, runsOn.Coder, runsOn.Helper], ['Deep tier · high', 'Deep tier · medium', 'Standard tier · medium', 'Standard tier · low']);
  });
});

suite('Routing runs on the tiers alone: agent files and the AI tool a chat starts on', () => {
  const repoRoot = fs.existsSync(path.join(process.cwd(), 'resources', 'team-defaults')) ? process.cwd() : path.resolve(__dirname, '..', '..');
  let tmp: string;
  let relayHome: string;
  let prevRelayHome: string | undefined;
  const writeAgent = (name: string, text: string) => {
    fs.mkdirSync(path.join(relayHome, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(relayHome, 'agents', `${name}.agent.md`), text);
    invalidateAgentConfigs();
  };
  const stored: Record<string, unknown> = {};
  const makeDeps = () => {
    useWorkspace({ folders: () => [tmp], setting: (key) => (key === 'agents' ? { 'Claude Code': { command: 'claude' }, Antigravity: { command: 'agy' } } : undefined), onSettingsChange: () => () => undefined, onFoldersChange: () => () => undefined });
    invalidateAgentConfigs();
    const fakeRuntime = { usage: { list: () => [] }, journal: { getSession: () => undefined } } as unknown as Runtime;
    return runtimeDeps({ storePath: path.join(tmp, 'relay.db'), log: { info: () => undefined, warn: () => undefined }, version: '0.0.0', installRoot: repoRoot, settings: readSettings((key) => stored[key]) }, () => fakeRuntime);
  };
  const session = (agentName: string, runner: Record<string, unknown> | null, runnerKind: string) => ({ agentName, runnerKind, runner }) as unknown as Session;
  setup(() => {
    prevRelayHome = process.env.RELAY_HOME;
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-tiers-')));
    relayHome = path.join(tmp, 'relay-home');
    process.env.RELAY_HOME = relayHome;
    for (const key of Object.keys(stored)) {
      delete stored[key];
    }
    Object.assign(stored, { 'modelTiers.fast': 'Claude Code/haiku', 'modelTiers.standard': 'Antigravity/gemini-4-argon, Claude Code/opus', 'modelTiers.deep': 'Claude Code/fable' });
  });
  teardown(() => {
    useWorkspace(undefined);
    invalidateAgentConfigs();
    if (prevRelayHome === undefined) {
      delete process.env.RELAY_HOME;
    } else {
      process.env.RELAY_HOME = prevRelayHome;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('agents: an optional tier, parsed and written back; an older file\'s tool, model and fallbacks load and are ignored', () => {
    const plain = parseAgentDefinition('---\nname: Coder\nagent: Claude Code\nmodel: opus\nfallbacks: [Antigravity/gemini-4-argon]\n---\nBuild.', 'Coder.agent.md');
    assert.ok(typeof plain !== 'string', String(plain));
    assert.equal(plain.tier, undefined);
    assert.deepEqual(['agent', 'model', 'fallbacks'].filter((key) => key in plain), [], 'the old lines are not read');
    assert.equal(defaultTierOf(plain), 'standard');
    const tiered = parseAgentDefinition('---\nname: Scout\nagent: Claude Code\ntier: Deep\n---\nLook.', 'Scout.agent.md');
    assert.ok(typeof tiered !== 'string');
    assert.equal(tiered.tier, 'deep');
    const wrong = parseAgentDefinition('---\nname: Scout\nagent: Claude Code\ntier: turbo\n---\nLook.', 'Scout.agent.md');
    assert.ok(typeof wrong !== 'string');
    assert.equal(wrong.tier, undefined);
    assert.match(agentFileText({ name: 'Scout', tier: 'fast', handoffs: ['Coder'] }, 'Look.'), /^---\nname: Scout\ntier: fast\nhandoffs: \[Coder\]\n---/);
  });

  test('every agent\'s base tool is the first set up, whatever an older file names', () => {
    const bare = parseAgentDefinition('---\nname: Scout\ntier: deep\n---\nLook.', 'Scout.agent.md');
    assert.ok(typeof bare !== 'string', String(bare));
    assert.deepEqual([bare.name, bare.tier], ['Scout', 'deep']);
    makeDeps();
    writeAgent('Scout', '---\nname: Scout\n---\nLook.\n');
    writeAgent('Other', '---\nname: Other\nagent: Antigravity\n---\nLook.\n');
    writeAgent('Gone', '---\nname: Gone\nagent: Codex\n---\nLook.\n');
    const configs = getAgentConfigs();
    assert.deepEqual([configs.Scout?.runner, configs.Scout?.command], ['Claude Code', 'claude'], 'no agent: the first set up');
    assert.deepEqual([configs.Other?.runner, configs.Other?.command], ['Claude Code', 'claude'], 'an old agent: line is ignored');
    assert.deepEqual([configs.Gone?.runner, configs.Gone?.command], ['Claude Code', 'claude'], 'an old agent: line naming no tool set up is ignored');
    assert.deepEqual([configs['Other@Antigravity']?.runner, configs['Other@Antigravity']?.command], ['Antigravity', 'agy'], 'its copy on another tool');
  });

  test('a chat with no recorded route starts on its tier\'s home route, not its old tool, unless its owner hand-picked a model; a routed one on its route', () => {
    const deps = makeDeps();
    writeAgent('Coder', '---\nname: Coder\nagent: Claude Code\nmodel: opus\n---\nBuild.\n');
    writeAgent('Lead', '---\nname: Lead\ndefault: true\n---\nLead.\n');
    stored['modelTiers.deep'] = 'Antigravity/gemini-4-neon, Claude Code/fable';
    assert.equal(deps.launchKindFor?.(session('Lead', null, 'claude')), 'antigravity', 'Lead on Claude Code before: its Deep tier\'s first option');
    assert.equal(deps.settingsFor?.(session('Lead', null, 'claude'))?.model, 'gemini-4-neon');
    assert.equal(deps.launchKindFor?.(session('Lead', { chosen: { model: 'default' } }, 'claude')), 'antigravity', 'a model left at default is no pick');
    const picked = session('Coder', { chosen: { model: 'opus' } }, 'claude');
    assert.equal(deps.launchKindFor?.(picked), 'claude', 'a hand-picked model keeps its tool');
    assert.equal(deps.launchFor?.(picked)?.command, 'claude');
    assert.equal(deps.launchKindFor?.(session('Coder', { route: { runner: 'Claude Code', model: 'opus' } }, 'antigravity')), 'claude', 'a routed chat: its route');
  });

  test('saveAgent: a tier is refused when it is not one, written in its own word, and read back', () => {
    const places = { relay: relayHome, runners: ['Claude Code', 'Antigravity'], builtins: [] };
    assert.equal(saveAgent(places, { name: 'Scout', scope: 'shared', values: { agent: 'Claude Code', tier: 'turbo' }, instructions: 'Look.', isNew: true }), 'The model tier is one of: fast, standard, deep.');
    const saved = saveAgent(places, { name: 'Scout', scope: 'shared', values: { agent: 'Claude Code', tier: 'Deep' }, instructions: 'Look.', isNew: true });
    assert.ok(typeof saved !== 'string', String(saved));
    assert.match(fs.readFileSync(saved.file, 'utf8'), /\ntier: deep\n/);
    assert.equal(buildTeam(places).agents.find((agent) => agent.name === 'Scout')?.tier, 'deep');
    // A word that is not a tier, written by hand, reads as the agent's default tier and does not stop a save of something else
    fs.writeFileSync(saved.file, fs.readFileSync(saved.file, 'utf8').replace('tier: deep', 'tier: turbo'));
    const edit = readAgentForEdit(places, 'Scout');
    assert.ok(typeof edit !== 'string');
    assert.equal(buildTeam(places).agents.find((agent) => agent.name === 'Scout')?.tier, 'standard');
    const again = saveAgent(places, { name: 'Scout', scope: 'shared', values: { ...edit.own, model: 'opus' }, instructions: 'Look.' });
    assert.ok(typeof again !== 'string', String(again));
    assert.doesNotMatch(fs.readFileSync(again.file, 'utf8'), /tier:/);
    assert.equal(saveAgent(places, { name: 'Scout', scope: 'shared', values: { ...edit.own, tier: 'warp' }, instructions: 'Look.' }), 'The model tier is one of: fast, standard, deep.');
  });
});
