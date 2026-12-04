import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { invalidateAgentConfigs } from '../config/AgentConfig';
import type { Runtime } from '../runtime/Runtime';
import { readSettings } from '../shared/settings';
import { invalidateKnowledgeCache } from '../team/Knowledge';
import { useWorkspace } from '../utils/Workspace';
import { projectRiskRules, runtimeDeps } from './runtimeDeps';

const REPO_ROOT = fs.existsSync(path.join(process.cwd(), 'resources', 'team-defaults'))
  ? process.cwd()
  : path.resolve(__dirname, '..', '..');

suite('runtimeDeps: risk rules, required reviewers, and routeFor by tier', () => {
  let tmp: string;
  let relayHome: string;
  let project: string;
  let prevRelayHome: string | undefined;

  const writeAgent = (name: string, frontMatter: Record<string, string | string[]>) => {
    const dir = path.join(relayHome, 'agents');
    fs.mkdirSync(dir, { recursive: true });
    const lines = Object.entries(frontMatter).map(([key, val]) =>
      Array.isArray(val) ? `${key}: [${val.join(', ')}]` : `${key}: ${val}`,
    );
    fs.writeFileSync(path.join(dir, `${name}.agent.md`), `---\n${lines.join('\n')}\n---\nInstructions for ${name}.\n`);
    invalidateAgentConfigs();
  };

  const writePack = (name: string, frontMatter: string) => {
    const dir = path.join(project, '.relay', 'knowledge', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'README.md'), `---\n${frontMatter}\n---\n# ${name}\n`);
    invalidateKnowledgeCache();
  };

  const makeDeps = (
    runners: Record<string, { command: string; args?: string[] }>,
    opts: { effortFollowsSize?: boolean; usage?: Array<{ runnerKind: string; label: string; usedPercent: number; resetsAt?: number | null; status?: string | null }>; settings?: Record<string, unknown> } = {},
  ) => {
    useWorkspace({
      folders: () => [project],
      setting: (key) => (key === 'agents' ? runners : undefined),
      onSettingsChange: () => () => undefined,
      onFoldersChange: () => () => undefined,
    });
    invalidateAgentConfigs();
    const fakeRuntime = {
      usage: { list: () => opts.usage ?? [] },
      journal: { getSession: () => undefined },
    } as unknown as Runtime;
    return runtimeDeps(
      {
        storePath: path.join(tmp, 'relay.db'),
        log: { info: () => undefined, warn: () => undefined },
        version: '0.0.0',
        installRoot: REPO_ROOT,
        settings: readSettings((key) => (key === 'review.effortFollowsSize' ? (opts.effortFollowsSize ?? true) : opts.settings?.[key])),
      },
      () => fakeRuntime,
    );
  };

  setup(() => {
    prevRelayHome = process.env.RELAY_HOME;
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-rdeps-')));
    relayHome = path.join(tmp, 'relay-home');
    project = path.join(tmp, 'project');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    process.env.RELAY_HOME = relayHome;
    invalidateAgentConfigs();
    invalidateKnowledgeCache();
  });

  teardown(() => {
    useWorkspace(undefined);
    invalidateAgentConfigs();
    invalidateKnowledgeCache();
    if (prevRelayHome === undefined) {
      delete process.env.RELAY_HOME;
    } else {
      process.env.RELAY_HOME = prevRelayHome;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('projectRiskRules keeps UIDesigner-only packs in uiPaths while requiredReviewersFor still returns UIDesigner for risky UI changes', () => {
    writePack('ui-kit', 'title: UI Kit\ninclude: [webview/app]\nrequire-review: [UIDesigner]');
    writePack('auth', 'title: Auth\ninclude: [src/auth]\nrequire-review: [Security]');
    writePack('combo', 'title: Combo\ninclude: [webview/auth]\nrequire-review: [UIDesigner, Security]');
    const deps = makeDeps({ 'Claude Code': { command: 'claude' }, Antigravity: { command: 'agy' } });

    const rules = projectRiskRules();
    assert.deepEqual(rules.uiPaths, ['webview/app']);
    assert.deepEqual(rules.reviewed.sort(), ['src/auth', 'webview/auth']);

    assert.deepEqual(deps.requiredReviewersFor?.(['webview/app/Button.tsx'], project), [
      { agent: 'UIDesigner', reason: 'pack "ui-kit" requires UIDesigner for webview/app/Button.tsx' },
    ]);
    assert.deepEqual(deps.requiredReviewersFor?.(['webview/app/settings.tsx'], project), [
      { agent: 'UIDesigner', reason: 'pack "ui-kit" requires UIDesigner for webview/app/settings.tsx' },
    ]);
    assert.deepEqual(deps.requiredReviewersFor?.(['webview/auth/Login.tsx'], project), [
      { agent: 'UIDesigner', reason: 'pack "combo" requires UIDesigner for webview/auth/Login.tsx' },
      { agent: 'Security', reason: 'pack "combo" requires Security for webview/auth/Login.tsx' },
    ]);
  });

  test('routeFor: a check\'s size and round pick its tier, never a guessed fast model; the "effort follows check size" setting changes nothing', () => {
    writeAgent('Reviewer', { name: 'Reviewer', agent: 'Antigravity', model: 'gemini-4-carbon', effort: 'medium', fallbacks: ['Claude Code/opus', 'Antigravity/gemini-4-hydrogen', 'Claude Code/haiku'] });
    const runners = { Antigravity: { command: 'agy' }, 'Claude Code': { command: 'claude' } };
    const tiers = { 'modelTiers.fast': 'Antigravity/gemini-4-hydrogen, Claude Code/haiku', 'modelTiers.standard': 'Claude Code/opus', 'modelTiers.deep': 'Claude Code/fable' };
    const on = (route: { runner: string; model?: string; effort?: string } | undefined) => route && [route.runner, route.model, route.effort];
    // (Hydrogen is at its usage limit: quota first inside the Fast pool)
    const usage = [{ runnerKind: 'antigravity', label: 'Weekly Hydrogen limit', usedPercent: 100 }];
    for (const effortFollowsSize of [true, false]) {
      const deps = makeDeps(runners, { effortFollowsSize, usage, settings: tiers });
      assert.deepEqual(on(deps.routeFor?.('Reviewer', { tier: 'ui', round: 2 })), ['Claude Code', 'haiku', 'low'], 'a round 2 re-check: Fast');
      assert.deepEqual(on(deps.routeFor?.('Reviewer', { tier: 'small', round: 1 })), ['Claude Code', 'haiku', 'low'], 'a small check: Fast');
      assert.deepEqual(on(deps.routeFor?.('Reviewer', { tier: 'risky', round: 1 })), ['Claude Code', 'fable', 'high'], 'a risky check: Deep');
      assert.deepEqual(on(deps.routeFor?.('Reviewer', { tier: 'normal', round: 1 })), ['Claude Code', 'opus', 'medium'], 'a normal check: Standard, at its own effort');
    }
  });

  test('routeFor never routes to an AI tool that is not set up', () => {
    writeAgent('Reviewer', { name: 'Reviewer', agent: 'Claude Code', model: 'opus', effort: 'high' });
    const deps = makeDeps({ 'Claude Code': { command: 'claude' } }, { settings: { 'modelTiers.fast': 'Antigravity/gemini-4-hydrogen, Claude Code/haiku', 'modelTiers.standard': '', 'modelTiers.deep': '' } });
    const r2 = deps.routeFor?.('Reviewer', { tier: 'ui', round: 2 });
    assert.deepEqual([r2?.runner, r2?.model], ['Claude Code', 'haiku']);
  });

  test('routeFor: the small fixes after an approval run on the Fast pool, whatever the builder\'s own model; with no Fast pool they stay where the builder is', () => {
    fs.mkdirSync(path.join(relayHome, 'agents'), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'resources', 'team-defaults', 'Coder.agent.md'), path.join(relayHome, 'agents', 'Coder.agent.md'));
    writeAgent('Pinned', { name: 'Pinned', agent: 'Claude Code', model: 'opus' });
    const runners = { 'Claude Code': { command: 'claude' }, Antigravity: { command: 'agy' } };
    const tiers = { 'modelTiers.fast': 'Claude Code/haiku, Antigravity/gemini-4-hydrogen', 'modelTiers.standard': 'Antigravity/gemini-4-argon', 'modelTiers.deep': 'Claude Code/fable' };
    const on = (route: { runner: string; model?: string } | undefined) => route && [route.runner, route.model];

    const deps = makeDeps(runners, { settings: tiers });
    assert.deepEqual(on(deps.routeFor?.('Coder', { step: 'fix' })), ['Claude Code', 'haiku'], 'a fix: Fast');
    assert.match(deps.routeFor?.('Coder', { step: 'fix' })?.why ?? '', /Fast tier \(small fixes after an approval\)/);
    assert.deepEqual(on(deps.routeFor?.('Coder', { step: 'build' })), ['Antigravity', 'gemini-4-argon'], 'a build: Standard');
    assert.deepEqual(on(deps.routeFor?.('Coder', {})), ['Antigravity', 'gemini-4-argon']);
    // (quota first inside the Fast pool, as for any step)
    const limited = makeDeps(runners, { settings: tiers, usage: [{ runnerKind: 'claude', label: 'Weekly Haiku limit', usedPercent: 100 }] });
    assert.deepEqual(on(limited.routeFor?.('Coder', { step: 'fix' })), ['Antigravity', 'gemini-4-hydrogen']);
    assert.deepEqual(on(deps.routeFor?.('Pinned', { step: 'fix' })), ['Claude Code', 'haiku'], 'an agent naming its own model: Fast too');
    assert.equal(makeDeps(runners, { settings: { ...tiers, 'modelTiers.fast': '' } }).routeFor?.('Coder', { step: 'fix' }), undefined, 'an empty Fast pool: where the builder is');
    assert.equal(makeDeps(runners, { settings: { 'modelTiers.fast': '', 'modelTiers.standard': '', 'modelTiers.deep': '' } }).routeFor?.('Coder', { step: 'fix' }), undefined, 'no pools: where the builder is');
  });
});
