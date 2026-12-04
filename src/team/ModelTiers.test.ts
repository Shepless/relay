import * as assert from 'node:assert/strict';
import type { ModelTiersConfig } from '../shared/settings';
import { defaultTierOf, effortForStep, homeRoute, nextTierRoute, pickTierRoute, POOL_ORDER, tierForStep, tierRoutes, usesTiers } from './ModelTiers';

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

    test('routing: the tier rule decides fix, re-check, risky, small, then the agent\'s own tier, in that order', () => {
      const tierOf = (step: Parameters<typeof tierForStep>[0]) => tierForStep(step).tier;
      assert.equal(tierOf({ agent: { name: 'Architect' }, review: 'small' }), 'fast', 'a small check wins over a Deep role');
      assert.equal(tierOf({ agent: { name: 'Reviewer', tier: 'deep' }, review: 'small' }), 'fast', 'a small check wins over the agent\'s own tier');
      assert.equal(tierOf({ agent: { name: 'Reviewer', tier: 'fast' }, review: 'risky' }), 'deep', 'a risky check wins over the agent\'s own tier');
      assert.equal(tierOf({ agent: { name: 'Reviewer' }, review: 'small', round: 2 }), 'fast');
      assert.equal(tierOf({ agent: { name: 'Researcher' } }), 'deep');
      assert.equal(tierOf({ agent: { name: 'Writer', tier: 'fast' } }), 'fast');
      assert.deepEqual(tierForStep({ agent: { name: 'Reviewer' }, review: 'small' }), { tier: 'fast', why: 'a quick evidence check' });
    });

    test('routing: an agent\'s default tier is its own tier:, else Deep for the agent in charge and the Deep roles, else Standard', () => {
      assert.equal(defaultTierOf({ name: 'Coder' }), 'standard');
      assert.equal(defaultTierOf({ name: 'Reviewer' }), 'standard');
      assert.equal(defaultTierOf({ name: 'Lead', isDefault: true }), 'deep');
      for (const name of ['Architect', 'Security', 'Researcher']) {
        assert.equal(defaultTierOf({ name }), 'deep', name);
      }
      assert.equal(defaultTierOf({ name: 'Architect', tier: 'fast' }), 'fast');
      assert.equal(defaultTierOf({ name: 'Coder', tier: 'deep' }), 'deep');
    });

    test('routing: an agent\'s own effort applies only on its own tier; elsewhere the tier\'s effort', () => {
      assert.equal(effortForStep(tiers, { name: 'Coder', effort: 'high' }, 'standard'), 'high');
      assert.equal(effortForStep(tiers, { name: 'Coder', effort: 'high' }, 'fast'), 'low', 'a fix on Fast');
      assert.equal(effortForStep(tiers, { name: 'Coder' }, 'standard'), 'medium', 'no own effort');
      assert.equal(effortForStep(tiers, { name: 'Architect', effort: 'medium' }, 'deep'), 'medium');
      assert.equal(effortForStep(tiers, { name: 'Architect', effort: 'medium' }, 'standard'), 'medium', 'the Standard tier\'s effort');
      assert.equal(effortForStep(tiers, { name: 'Writer', tier: 'fast', effort: 'high' }, 'fast'), 'high');
      assert.equal(effortForStep(tiers, { name: 'Writer', tier: 'fast', effort: 'high' }, 'deep'), 'high', 'the Deep tier\'s effort');
      assert.equal(effortForStep(tiers, { name: 'Writer', tier: 'fast', effort: 'medium' }, 'deep'), 'high');
    });

    test('routing: the pool order and a step\'s home route', () => {
      assert.deepEqual(POOL_ORDER, { fast: ['fast', 'standard', 'deep'], standard: ['standard', 'deep', 'fast'], deep: ['deep', 'standard', 'fast'] });
      assert.deepEqual(homeRoute(tiers, 'standard', runners), { runner: 'Claude Code', model: 'opus', tier: 'standard' });
      const noStandard = { ...tiers, standard: ['Codex/gpt-6'] };
      assert.deepEqual(homeRoute(noStandard, 'standard', runners), { runner: 'Claude Code', model: 'fable', tier: 'deep' }, 'a pool naming no set-up tool falls to the next');
      assert.deepEqual(homeRoute({ ...noStandard, deep: [] }, 'standard', runners), { runner: 'Claude Code', model: 'haiku', tier: 'fast' });
      assert.equal(homeRoute({ ...tiers, fast: [], standard: ['Codex/gpt-6'], deep: [] }, 'deep', runners), undefined);
    });

    test('routing: without spill a full pool stays put; with spill it falls to the next pool in order at that pool\'s effort', () => {
      const chosen = { tier: 'standard' as const, why: 'a normal build' };
      limits['Claude Code'] = [{ label: 'Weekly Opus limit', usedPercent: 100 }];
      limits.Antigravity = [{ label: 'Weekly Argon limit', usedPercent: 100 }];
      const stays = pickTierRoute(question(), tiers, chosen);
      assert.deepEqual([stays?.runner, stays?.model, stays?.tag], ['Claude Code', 'opus', 'every option is at its usage limit'], 'spill is off by default');
      const spilled = pickTierRoute(question(), tiers, chosen, { spill: true });
      assert.deepEqual([spilled?.runner, spilled?.model, spilled?.effort], ['Claude Code', 'fable', 'high'], 'Standard falls to Deep');
      assert.match(spilled?.why ?? '', /the Deep tier, as the Standard tier has no room \(a normal build\), at high effort\.$/);
      // Deep's Argon is Standard's, already asked: next is Fast
      limits['Claude Code'] = [{ label: 'Weekly Opus limit', usedPercent: 100 }, { label: 'Weekly Fable limit', usedPercent: 100 }];
      const toFast = pickTierRoute(question(), tiers, chosen, { spill: true });
      assert.deepEqual([toFast?.runner, toFast?.model, toFast?.effort], ['Claude Code', 'haiku', 'low']);
      // With room in its own pool it stays there, as without spill
      delete limits.Antigravity;
      const own = pickTierRoute(question(), tiers, chosen, { spill: true });
      assert.deepEqual([own?.runner, own?.model, own?.effort], ['Antigravity', 'gemini-4-argon', 'medium']);
    });

    test('routing: with spill and no room anywhere the home route is tried, and says so; nothing with no set-up pool', () => {
      limits['Claude Code'] = [{ label: 'Weekly limit', usedPercent: 100 }];
      limits.Antigravity = [{ label: 'Weekly limit', usedPercent: 100 }];
      const stuck = pickTierRoute(question(), tiers, { tier: 'deep', why: 'a risky check' }, { spill: true });
      assert.deepEqual([stuck?.runner, stuck?.model, stuck?.effort, stuck?.tag], ['Claude Code', 'fable', 'high', 'every option is at its usage limit']);
      assert.match(stuck?.why ?? '', /^Every pool is at its usage limit, so Reviewer tries Claude Code · fable from the Deep tier anyway/);
      const empty = { ...tiers, fast: [], standard: [], deep: ['Codex/gpt-6'] };
      assert.equal(pickTierRoute(question(), empty, { tier: 'deep', why: 'a risky check' }, { spill: true }), undefined);
    });

    test('routing: a chat cut off with spill walks the pool order, each route once, and never loops', () => {
      const fromOpus = nextTierRoute(question(), tiers, 'standard', { runner: 'Claude Code', model: 'opus' }, [], { spill: true });
      assert.deepEqual([fromOpus?.runner, fromOpus?.model, fromOpus?.effort, fromOpus?.room], ['Antigravity', 'gemini-4-argon', 'medium', true]);
      const tried = [{ runner: 'Antigravity', model: 'gemini-4-argon' }];
      const toDeep = nextTierRoute(question(), tiers, 'standard', { runner: 'Claude Code', model: 'opus' }, tried, { spill: true });
      assert.deepEqual([toDeep?.runner, toDeep?.model, toDeep?.effort], ['Claude Code', 'fable', 'high'], 'Standard falls to Deep, skipping the Argon already tried');
      limits['Claude Code'] = [{ label: 'Weekly Fable limit', usedPercent: 100 }];
      const toFast = nextTierRoute(question(), tiers, 'standard', { runner: 'Claude Code', model: 'opus' }, tried, { spill: true });
      assert.deepEqual([toFast?.runner, toFast?.model, toFast?.effort, toFast?.room], ['Claude Code', 'haiku', 'low', true]);
      limits.Antigravity = [{ label: 'Weekly limit', usedPercent: 100 }];
      limits['Claude Code'] = [{ label: 'Weekly limit', usedPercent: 100 }];
      const full = nextTierRoute(question(), tiers, 'standard', { runner: 'Claude Code', model: 'opus' }, tried, { spill: true });
      assert.deepEqual([full?.runner, full?.model, full?.room], ['Claude Code', 'fable', false]);
      const all = [{ runner: 'Claude Code', model: 'haiku' }, { runner: 'Antigravity', model: 'gemini-4-hydrogen' }, { runner: 'Claude Code', model: 'fable' }, ...tried];
      assert.equal(nextTierRoute(question(), tiers, 'standard', { runner: 'Claude Code', model: 'opus' }, all, { spill: true }), undefined, 'every route asked once: nothing left');
      assert.equal(nextTierRoute(question(), tiers, 'standard', { runner: 'Claude Code', model: 'sonnet' }), undefined, 'without spill unchanged');
    });
  });
}
