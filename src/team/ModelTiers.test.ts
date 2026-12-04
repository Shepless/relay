import * as assert from 'node:assert/strict';
import type { ModelTiersConfig } from '../shared/settings';
import { nextTierRoute, pickTierRoute, tierForStep, tierRoutes, usesTiers } from './ModelTiers';

/**
 * The pure rules of the global model tiers (ModelTiers.ts). The test runner reads only some folders (scripts/runtime-test.mjs),
 * so this suite is defined here and run from src/plan/leadTools.test.ts, which calls it once as it loads.
 */
export function modelTiersSuite(): void {
  suite('Global model tiers: which step runs on which tier, and where in its pool', () => {
    const runners = ['Claude Code', 'Antigravity'];
    const tiers: ModelTiersConfig = {
      fast: ['Claude Code/haiku', 'Antigravity/gemini-4-hydrogen'],
      standard: ['Claude Code/opus', 'Antigravity/gemini-4-argon', 'Codex/gpt-6'],
      deep: ['Claude Code/fable', 'Antigravity/gemini-4-argon'],
      effort: { fast: 'low', standard: 'medium', deep: 'high' },
    };
    const limits: Record<string, { label: string; usedPercent: number }[]> = {};
    const question = (more: Record<string, unknown> = {}) => ({
      agentName: 'Reviewer',
      runners,
      switchAtPercent: 95,
      limitsOf: (runner: string) => limits[runner] ?? [],
      modelsOf: () => ['haiku', 'opus', 'fable', 'gemini-4-hydrogen', 'gemini-4-argon'],
      now: 1_000,
      ...more,
    });
    setup(() => {
      for (const key of Object.keys(limits)) {
        delete limits[key];
      }
    });


    test('routing: each step has one fixed tier', () => {
      const tierOf = (step: Parameters<typeof tierForStep>[0]) => tierForStep(step).tier;
      const reviewer = { name: 'Reviewer' };
      assert.equal(tierOf({ agent: { name: 'Coder' } }), 'standard', 'a normal build');
      assert.equal(tierOf({ agent: reviewer, review: 'normal' }), 'standard');
      assert.equal(tierOf({ agent: { name: 'UIDesigner' }, review: 'ui' }), 'standard');
      assert.equal(tierOf({ agent: reviewer, review: 'small' }), 'fast');
      assert.equal(tierOf({ agent: reviewer, review: 'risky' }), 'deep');
      assert.equal(tierOf({ agent: reviewer, review: 'risky', round: 2 }), 'fast', 'a Round 2 re-check');
      assert.equal(tierOf({ agent: reviewer, review: 'normal', round: 3 }), 'fast');
      assert.equal(tierOf({ agent: { name: 'Lead', isDefault: true } }), 'deep');
      assert.equal(tierOf({ agent: { name: 'Architect' } }), 'deep');
      assert.equal(tierOf({ agent: { name: 'Security' }, review: 'normal' }), 'deep');
      assert.equal(tierOf({ agent: { name: 'Architect', tier: 'standard' } }), 'standard', 'the agent\'s own tier wins over its role');
      assert.deepEqual(tierForStep({ agent: reviewer, review: 'normal', round: 2 }), { tier: 'fast', why: 'a round 2 re-check' });
    });

    test('routing: the small fixes after an approval run Fast, ahead of the agent\'s role and its own tier', () => {
      const tierOf = (step: Parameters<typeof tierForStep>[0]) => tierForStep(step).tier;
      assert.deepEqual(tierForStep({ agent: { name: 'Coder' }, step: 'fix' }), { tier: 'fast', why: 'small fixes after an approval' });
      assert.equal(tierOf({ agent: { name: 'Coder' }, step: 'build' }), 'standard', 'a build stays Standard');
      assert.equal(tierOf({ agent: { name: 'Coder', tier: 'deep' }, step: 'fix' }), 'fast', 'ahead of its own tier');
      assert.equal(tierOf({ agent: { name: 'Architect' }, step: 'fix' }), 'fast', 'ahead of its role');
      assert.equal(tierOf({ agent: { name: 'Coder', tier: 'deep' }, step: 'build' }), 'deep');
      // (a pinned builder is never asked: usesTiers keeps it on its own model)
      assert.equal(usesTiers(tiers, {}, true), false);
    });

    test('routing: unset tiers and pinned agents keep their own model and fallbacks; an agent\'s own tier wins over its pin', () => {
      assert.equal(usesTiers(undefined, {}, false), false);
      assert.equal(usesTiers(tiers, {}, false), true);
      assert.equal(usesTiers(tiers, {}, true), false);
      assert.equal(usesTiers(tiers, { tier: 'fast' }, true), true);
    });

    test('routing: a pool is its set-up routes in order; the first with room is picked, at the tier\'s effort', () => {
      assert.deepEqual(tierRoutes(tiers, 'standard', runners), [{ runner: 'Claude Code', model: 'opus' }, { runner: 'Antigravity', model: 'gemini-4-argon' }], 'a tool that is not set up is left out');
      const pick = pickTierRoute(question(), tiers, tierForStep({ agent: { name: 'Coder' } }));
      assert.deepEqual(pick, { runner: 'Claude Code', model: 'opus', effort: 'medium', why: 'Reviewer runs on Claude Code · opus from the Standard tier (a normal build), at medium effort.', tag: 'Standard tier' });
      // Quota first: a used-up model moves to the next in the pool, on another tool too, keeping the tier's effort
      limits['Claude Code'] = [{ label: 'Weekly Opus limit', usedPercent: 100 }];
      const moved = pickTierRoute(question(), tiers, { tier: 'standard', why: 'a normal build' });
      assert.deepEqual([moved?.runner, moved?.model, moved?.effort], ['Antigravity', 'gemini-4-argon', 'medium']);
      assert.match(moved?.why ?? '', /Opus on Claude Code is used up, in the Standard tier \(a normal build\) at medium effort\.$/);
      // Every route used up: the first is still tried
      limits.Antigravity = [{ label: 'Weekly limit', usedPercent: 100 }];
      const stuck = pickTierRoute(question(), tiers, { tier: 'standard', why: 'a normal build' });
      assert.deepEqual([stuck?.runner, stuck?.model, stuck?.tag], ['Claude Code', 'opus', 'every option is at its usage limit']);
      assert.equal(pickTierRoute(question(), { ...tiers, standard: [] }, { tier: 'standard', why: 'a normal build' }), undefined, 'an empty pool: the agent\'s own routes decide');
    });

    test('routing: a check in a pool prefers a different model family from the builder, and a second opinion one from the first reviewer', () => {
      const chosen = tierForStep({ agent: { name: 'Reviewer' }, review: 'risky' });
      const check = pickTierRoute(question({ differFrom: { runner: 'Claude Code', model: 'fable' } }), tiers, chosen);
      assert.deepEqual([check?.runner, check?.model, check?.effort], ['Antigravity', 'gemini-4-argon', 'high']);
      const second = pickTierRoute(question({ avoid: { runner: 'Antigravity', model: 'gemini-4-argon' } }), tiers, chosen);
      assert.deepEqual([second?.runner, second?.model], ['Claude Code', 'fable']);
    });

    test('routing: a chat cut off by a limit carries on in the pool it is on; on a route no pool holds, nothing (its own fallbacks decide)', () => {
      const next = nextTierRoute(question(), tiers, 'fast', { runner: 'Claude Code', model: 'haiku' });
      assert.deepEqual([next?.runner, next?.model, next?.effort, next?.room], ['Antigravity', 'gemini-4-hydrogen', 'low', true]);
      const onDeep = nextTierRoute(question(), tiers, 'fast', { runner: 'Claude Code', model: 'fable' });
      assert.deepEqual([onDeep?.runner, onDeep?.model, onDeep?.effort], ['Antigravity', 'gemini-4-argon', 'high']);
      assert.equal(nextTierRoute(question(), tiers, 'standard', { runner: 'Claude Code', model: 'sonnet' }), undefined);
      assert.equal(nextTierRoute(question(), tiers, 'fast', { runner: 'Claude Code', model: 'haiku' }, [{ runner: 'Antigravity', model: 'gemini-4-hydrogen' }]), undefined);
    });
  });
}
