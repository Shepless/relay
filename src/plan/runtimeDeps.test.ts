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

suite('runtimeDeps: risk rules, required reviewers, and routeFor effort/Round 2 scaling', () => {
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

  test('routeFor honors user-edited effort overrides on risky Round 1 and keeps Round 1 small untouched for user choices', () => {
    // Built-in Reviewer ships with model: gemini-4-carbon, effort: high
    writeAgent('Reviewer', {
      name: 'Reviewer',
      agent: 'Antigravity',
      model: 'gemini-4-carbon',
      effort: 'medium',
      fallbacks: ['Claude Code/opus', 'Antigravity/gemini-4-hydrogen'],
    });
    writeAgent('CustomReviewer', {
      name: 'CustomReviewer',
      agent: 'Claude Code',
      model: 'sonnet',
      effort: 'low',
      fallbacks: ['Claude Code/haiku'],
    });
    const deps = makeDeps({
      Antigravity: { command: 'agy' },
      'Claude Code': { command: 'claude' },
    });

    // User edited Reviewer effort to medium: Round 1 risky must NOT raise to high
    assert.equal(deps.routeFor?.('Reviewer', { tier: 'risky', round: 1 }), undefined);
    // Custom reviewer with low effort: Round 1 risky must NOT raise to high
    assert.equal(deps.routeFor?.('CustomReviewer', { tier: 'risky', round: 1 }), undefined);
    // Round 1 small must NOT override user-edited effort/model
    assert.equal(deps.routeFor?.('Reviewer', { tier: 'small', round: 1 }), undefined);
    assert.equal(deps.routeFor?.('CustomReviewer', { tier: 'small', round: 1 }), undefined);

    // Untouched Reviewer (effort: high) DOES scale to high on Round 1 risky and fast/low on Round 1 small
    writeAgent('Reviewer', {
      name: 'Reviewer',
      agent: 'Antigravity',
      model: 'gemini-4-carbon',
      effort: 'high',
      fallbacks: ['Claude Code/opus', 'Antigravity/gemini-4-hydrogen'],
    });
    assert.equal(deps.routeFor?.('Reviewer', { tier: 'risky', round: 1 })?.effort, 'high');
    const small = deps.routeFor?.('Reviewer', { tier: 'small', round: 1 });
    assert.deepEqual([small?.runner, small?.model, small?.effort], ['Antigravity', 'gemini-4-hydrogen', 'low']);
  });

  test('routeFor scales Round 2 re-checks to an available fast model at low/medium effort, even when effort was edited', () => {
    writeAgent('Reviewer', {
      name: 'Reviewer',
      agent: 'Antigravity',
      model: 'gemini-4-carbon',
      effort: 'medium',
      fallbacks: ['Claude Code/opus', 'Antigravity/gemini-4-hydrogen', 'Claude Code/haiku'],
    });
    writeAgent('LowReviewer', {
      name: 'LowReviewer',
      agent: 'Claude Code',
      model: 'opus',
      effort: 'low',
      fallbacks: ['Claude Code/haiku'],
    });
    const deps = makeDeps(
      {
        Antigravity: { command: 'agy' },
        'Claude Code': { command: 'claude' },
      },
      {
        // Antigravity Hydrogen is at its usage limit, so Round 2 must pick available Claude Code/haiku
        usage: [{ runnerKind: 'antigravity', label: 'Weekly Hydrogen limit', usedPercent: 100 }],
      },
    );

    const r2Ui = deps.routeFor?.('Reviewer', { tier: 'ui', round: 2 });
    assert.deepEqual([r2Ui?.runner, r2Ui?.model, r2Ui?.effort], ['Claude Code', 'haiku', 'low']);

    const r2Risky = deps.routeFor?.('Reviewer', { tier: 'risky', round: 2 });
    assert.deepEqual([r2Risky?.runner, r2Risky?.model, r2Risky?.effort], ['Claude Code', 'haiku', 'medium']);

    // Explicitly configured low effort caps Round 2 risky at low (never raises to medium)
    const r2Low = deps.routeFor?.('LowReviewer', { tier: 'risky', round: 2 });
    assert.deepEqual([r2Low?.runner, r2Low?.model, r2Low?.effort], ['Claude Code', 'haiku', 'low']);

    // Disabled setting turns off Round 2 scaling
    const offDeps = makeDeps(
      { Antigravity: { command: 'agy' }, 'Claude Code': { command: 'claude' } },
      { effortFollowsSize: false },
    );
    assert.equal(offDeps.routeFor?.('Reviewer', { tier: 'ui', round: 2 }), undefined);
  });

  test('routeFor never routes fast selection to an unconfigured runner', () => {
    // Reviewer is on Claude Code with an unconfigured Antigravity/gemini-4-hydrogen fallback,
    // and an agent named Antigravity shadows the Antigravity runner key so Antigravity is not in question.runners.
    writeAgent('Antigravity', {
      name: 'Antigravity',
      agent: 'Antigravity',
      model: 'gemini-4-hydrogen',
      effort: 'medium',
      fallbacks: ['Claude Code/opus'],
    });
    writeAgent('Reviewer', {
      name: 'Reviewer',
      agent: 'Claude Code',
      model: 'opus',
      effort: 'high',
      fallbacks: ['Antigravity/gemini-4-hydrogen'],
    });
    const deps = makeDeps({ 'Claude Code': { command: 'claude' }, Antigravity: { command: 'agy' } });

    const shadowR2 = deps.routeFor?.('Antigravity', { tier: 'ui', round: 2 });
    assert.equal(shadowR2?.runner, 'Claude Code');
    assert.equal(shadowR2?.effort, 'low');

    const reviewerR2 = deps.routeFor?.('Reviewer', { tier: 'ui', round: 2 });
    assert.equal(reviewerR2?.runner, 'Claude Code');
    assert.equal(reviewerR2?.effort, 'low');
  });

  test('routeFor: the small fixes after an approval run on the Fast pool when the tiers are set; with none, or a pinned builder, they stay where the builder is', () => {
    // (Coder as Relay ships it; an agent of the owner's own naming its model is pinned)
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
    assert.equal(deps.routeFor?.('Pinned', { step: 'fix' }), undefined, 'a pinned builder keeps its own route');
    assert.equal(makeDeps(runners).routeFor?.('Coder', { step: 'fix' }), undefined, 'no tiers: as today');
    assert.equal(makeDeps(runners, { settings: { ...tiers, 'modelTiers.fast': '' } }).routeFor?.('Coder', { step: 'fix' }), undefined, 'an empty Fast pool: as today');
  });
});
