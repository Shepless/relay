import * as assert from 'assert';
import { removalDetail } from '../plan/subscriptions';
import { buildSubscriptions, commandOfListed, laterThan, listedVersions, packageOf, runnerCatalogs, tiersUsing, versionOf, withVersion, type SubscriptionFacts } from '../team/Subscriptions';

suite('Subscriptions: the AI tools that are set up, and what each offers', () => {
  const facts: SubscriptionFacts = {
    runners: { 'Claude Code': { command: 'npx', args: ['@agentclientprotocol/claude-agent-acp@latest'] }, Antigravity: { command: 'agy', args: ['acp'] }, Mine: { command: 'my-agent' } },
    kindOf: (runner) => ({ 'Claude Code': 'claude', Antigravity: 'antigravity' })[runner] ?? 'generic',
    agents: [
      { name: 'Lead', agent: 'Claude Code', model: 'fable', fallbacks: ['Antigravity/gemini-4-argon', 'Claude Code/opus'] },
      { name: 'Reviewer', agent: 'Antigravity', model: 'gemini-4-carbon', fallbacks: ['sonnet-ish', 'Claude Code/opus'] },
    ],
    sessions: [
      { runnerKind: 'claude', working: false, options: [{ category: 'model', values: [{ id: 'old', label: 'Old' }] }] },
      { runnerKind: 'claude', working: true, options: [{ category: 'model', values: [{ id: 'fable', label: 'Fable 5.2' }, { id: 'opus', label: 'Opus 5.5' }] }, { category: 'effort', values: [{ id: 'low', label: 'Low' }, { id: 'max', label: 'Max' }] }, { category: 'permission_mode', values: [{ id: 'auto', label: 'Auto' }, { id: 'plan', label: 'Plan' }] }] },
      { runnerKind: 'claude', working: true, options: [] },
    ],
    accounts: { claude: { label: null, email: 'someone@example.com', plan: 'Max' } },
    usage: [
      { runnerKind: 'claude', label: 'Current session', usedPercent: 40, resetsAt: null, status: null, updatedAt: 1 },
      { runnerKind: 'antigravity', label: 'Weekly limit', usedPercent: 5, resetsAt: 9, status: null, updatedAt: 1 },
    ],
  };

  test('each subscription carries its command, agents at work, usage and models, and no per-agent tool list', () => {
    assert.deepStrictEqual(
      buildSubscriptions(facts).map((sub) => [sub.name, sub.kind, sub.command, sub.working, sub.usageSupported, sub.limits.map((row) => row.label), sub.models.map((model) => model.id)]),
      [
        ['Claude Code', 'claude', 'npx @agentclientprotocol/claude-agent-acp@latest', 2, true, ['Current session'], ['fable', 'opus']],
        ['Antigravity', 'antigravity', 'agy acp', 0, true, ['Weekly limit'], []],
        ['Mine', 'generic', 'my-agent', 0, false, [], []],
      ],
    );
    // Where an agent runs is its tier's pool: a subscription no longer lists agents or fallbacks of its own
    assert.ok(buildSubscriptions(facts).every((sub) => !('agents' in sub) && !('fallbacks' in sub)));
  });

  test('each subscription names the tiers whose pool uses it, fastest first', () => {
    const pools = { ...facts, tierPools: { fast: ['Antigravity/gemini-4-hydrogen', 'Claude Code/haiku'], standard: ['Claude Code/opus'], deep: ['Claude Code/fable', 'Antigravity/gemini-4-argon', 'Gone/x'] } };
    assert.deepStrictEqual(buildSubscriptions(pools).map((sub) => [sub.name, sub.tiers]), [
      ['Claude Code', ['fast', 'standard', 'deep']],
      ['Antigravity', ['fast', 'deep']],
      ['Mine', []],
    ]);
    // No tier set up: no tier uses any tool
    assert.deepStrictEqual(buildSubscriptions(facts).map((sub) => sub.tiers), [[], [], []]);
    // A name that only starts like another tool's does not count
    assert.deepStrictEqual(tiersUsing({ tierPools: { fast: ['Claude Code Pro/x'] } }, 'Claude Code'), []);
  });

  test('removing a subscription names the tiers that use it', () => {
    assert.strictEqual(removalDetail([]), 'No model tier uses it.');
    assert.match(removalDetail(['deep']), /^The Deep tier uses it: its pool loses it/);
    assert.match(removalDetail(['fast', 'standard', 'deep']), /^The Fast, Standard and Deep tiers use it: their pools lose it/);
  });

  test('what a tool answered when Relay asked it directly wins over a chat on a tool of the same kind', () => {
    const asked = { ...facts, asked: { Mine: [{ category: 'model', values: [{ id: 'm1', label: 'Mine One' }] }], Antigravity: [] }, asking: new Set(['Antigravity']), failed: new Set(['Antigravity', 'Claude Code']) };
    assert.deepStrictEqual(buildSubscriptions(asked).map((sub) => [sub.name, sub.models.map((model) => model.id), sub.modelsState]), [
      // (a chat on it already told us, so a failed ask does not hide that)
      ['Claude Code', ['fable', 'opus'], 'read'],
      ['Antigravity', [], 'reading'],
      ['Mine', ['m1'], 'read'],
    ]);
    assert.strictEqual(buildSubscriptions({ ...asked, asking: new Set() })[1].modelsState, 'failed');
    assert.strictEqual(buildSubscriptions(facts)[1].modelsState, 'unknown');
    assert.deepStrictEqual(runnerCatalogs(asked).Mine.models, [{ id: 'm1', label: 'Mine One' }]);
  });

  test('a tool from the public list is started with its package runner, on the version the list names; one that is only a download has no command', () => {
    assert.deepStrictEqual(commandOfListed({ distribution: { npx: { package: '@agentclientprotocol/codex-acp@2.8.0' } } }), { command: 'npx', args: ['@agentclientprotocol/codex-acp@2.8.0'], env: {} });
    assert.deepStrictEqual(commandOfListed({ distribution: { npx: { package: 'some-agent@1.0.0', args: ['--acp'], env: { A: '1' } } } }), { command: 'npx', args: ['some-agent@1.0.0', '--acp'], env: { A: '1' } });
    assert.deepStrictEqual(commandOfListed({ distribution: { uvx: { package: 'py-agent==1.0', args: ['acp'] } } }), { command: 'uvx', args: ['py-agent==1.0', 'acp'], env: {} });
    assert.strictEqual(commandOfListed({ distribution: {} }), undefined);
    assert.strictEqual(commandOfListed({}), undefined);
  });

  test('a start command\'s version is read, compared with the listed one, and changed without touching the rest', () => {
    const claude = { command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp@0.108.1', '--flag'], env: { A: '1' } };
    assert.deepStrictEqual(packageOf(claude), { package: '@agentclientprotocol/claude-agent-acp', version: '0.108.1', index: 1, runner: 'npx' });
    assert.deepStrictEqual([packageOf({ command: 'npx', args: ['cline@latest'] })?.version, packageOf({ command: '/usr/local/bin/npx', args: ['cline'] })?.version, packageOf({ command: 'uvx', args: ['fast-agent-acp==0.10.1', '-x'] })?.version, packageOf({ command: 'agy', args: ['acp'] })], [null, null, '0.10.1', undefined]);
    assert.deepStrictEqual(withVersion(claude, '0.109.0'), { command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp@0.109.0', '--flag'], env: { A: '1' } });
    assert.deepStrictEqual([withVersion(claude, 'latest').args[1], withVersion({ command: 'uvx', args: ['fast-agent-acp==0.10.1'] }, '0.11.0').args, withVersion({ command: 'agy', args: ['acp'] }, '2').args], ['@agentclientprotocol/claude-agent-acp@latest', ['fast-agent-acp==0.11.0'], ['acp']]);
    assert.deepStrictEqual([laterThan('0.109.0', '0.108.1'), laterThan('0.108.1', '0.109.0'), laterThan('1.10.0', '1.9.9'), laterThan('2.0.0', '2.0.0'), laterThan('1.0.1', '1.0')], [true, false, true, false, true]);
    const listed = listedVersions([{ distribution: { npx: { package: '@agentclientprotocol/claude-agent-acp@0.109.0' } } }, { distribution: { uvx: { package: 'fast-agent-acp==0.10.1' } } }, { distribution: {} }]);
    assert.deepStrictEqual(listed, { '@agentclientprotocol/claude-agent-acp': '0.109.0', 'fast-agent-acp': '0.10.1' });
    assert.deepStrictEqual(versionOf(claude, listed), { kind: 'fixed', current: '0.108.1', available: '0.109.0' });
    // On the listed version, or ahead of it: nothing to move to
    assert.deepStrictEqual([versionOf(withVersion(claude, '0.109.0'), listed).available, versionOf(withVersion(claude, '0.110.0'), listed).available], [null, null]);
    assert.deepStrictEqual(versionOf(withVersion(claude, 'latest'), listed), { kind: 'newest', current: null, available: '0.109.0' });
    assert.deepStrictEqual(versionOf({ command: 'agy', args: ['acp'] }, listed), { kind: 'own', current: null, available: null });
    // The list could not be read: the version is still shown, with nothing offered
    assert.deepStrictEqual(versionOf(claude, {}), { kind: 'fixed', current: '0.108.1', available: null });
  });

  test('who is signed in is shown on the subscriptions of that kind of tool, when the tool has said', () => {
    assert.deepStrictEqual(buildSubscriptions(facts).map((sub) => [sub.name, sub.account?.email ?? null, sub.account?.plan ?? null]), [['Claude Code', 'someone@example.com', 'Max'], ['Antigravity', null, null], ['Mine', null, null]]);
  });

  test('the editor\'s choices are what the tool last offered, plus the models the team already names', () => {
    const catalogs = runnerCatalogs(facts);
    // Offered by the tool, newest chat that reported any; "opus" is not added twice
    assert.deepStrictEqual(catalogs['Claude Code'], { models: [{ id: 'fable', label: 'Fable 5.2' }, { id: 'opus', label: 'Opus 5.5' }], efforts: ['low', 'max'], modes: ['auto', 'plan'] });
    // Never started: the models the team's files name, and the usual efforts
    assert.deepStrictEqual(catalogs.Antigravity, { models: [{ id: 'gemini-4-argon', label: 'gemini-4-argon' }, { id: 'gemini-4-carbon', label: 'gemini-4-carbon' }, { id: 'sonnet-ish', label: 'sonnet-ish' }], efforts: ['low', 'medium', 'high'], modes: [] });
    assert.deepStrictEqual(catalogs.Mine, { models: [], efforts: ['low', 'medium', 'high'], modes: [] });
  });
});
