import * as assert from 'assert';
import type { UsageLimit } from '../core/AgentStatus';
import { effortAtLeast, isFastTierModel, modelProviderOf, planEnsembleRoutes, planRoute, Route } from '../team/ModelRouting';

const free = () => undefined;
const full: UsageLimit = { label: 'Weekly', usedPercent: 100 } as UsageLimit;
const opus: Route = { runner: 'Claude', model: 'claude-opus-5-5' };
const sonnet: Route = { runner: 'Claude', model: 'claude-sonnet-5-5' };
const haiku: Route = { runner: 'Claude', model: 'claude-haiku-5-5' };
const gemini: Route = { runner: 'Antigravity', model: 'gemini-4-carbon' };
const gpt: Route = { runner: 'Codex', model: 'gpt-6' };

suite('Smart and ensemble routing', () => {
  test('model families, fast tier and effort floors', () => {
    assert.strictEqual(modelProviderOf(opus), 'Anthropic');
    assert.strictEqual(modelProviderOf(gemini), 'Google');
    assert.strictEqual(modelProviderOf(gpt), 'OpenAI');
    assert.strictEqual(modelProviderOf({ runner: 'Codex' }), 'OpenAI');
    assert.strictEqual(modelProviderOf({ runner: 'Local', model: 'llama' }), 'Other');
    assert.strictEqual(modelProviderOf({ runner: 'Local', model: 'x1' }, () => [{ id: 'x1', provider: 'Google' }]), 'Google');
    assert.ok(isFastTierModel('gemini-flash') && !isFastTierModel('claude-opus-5-5'));
    assert.strictEqual(effortAtLeast('low', 'high'), 'high');
    assert.strictEqual(effortAtLeast('max', 'medium'), 'max');
    assert.strictEqual(effortAtLeast('low', 'high', ['low', 'medium', 'xhigh']), 'xhigh');
    assert.strictEqual(effortAtLeast('low', 'max', ['low', 'medium']), 'medium');
    assert.strictEqual(effortAtLeast(undefined, 'medium', []), 'medium');
  });

  test('a critic goes to another family; quota and single-family fallbacks', () => {
    const p = planRoute([sonnet, gemini], free, { diverseFrom: opus });
    assert.deepStrictEqual([p.route, p.provider, p.reason], [gemini, 'Google', 'cross-checking claude-opus-5-5 (Anthropic)']);
    const viaExtra = planRoute([sonnet], free, { diverseFrom: opus }, { extraCandidates: [gemini] });
    assert.deepStrictEqual(viaExtra.route, gemini);
    const quota = planRoute([sonnet, gemini, gpt], r => (r === gemini ? full : undefined), { diverseFrom: opus });
    assert.deepStrictEqual([quota.route, quota.skipped.map(s => s.route)], [gpt, [gemini]]);
    const allOut = planRoute([sonnet, gemini], r => (r === gemini ? full : undefined), { diverseFrom: opus });
    assert.deepStrictEqual([allOut.route, allOut.fallbackReason], [sonnet, 'rival-family routes out of quota']);
    const single = planRoute([sonnet, haiku], free, { diverseFrom: opus, minEffort: 'high' }, { defaultEffort: 'low', effortsLookup: () => ['low', 'high'] });
    assert.deepStrictEqual([single.route, single.fallbackReason, single.effort], [sonnet, 'single model family available', 'high']);
    assert.deepStrictEqual(planRoute([sonnet, haiku], free, { tier: 'fast' }).route, haiku);
    assert.deepStrictEqual(planRoute([sonnet, haiku], free, { tier: 'fast', minEffort: 'high' }).route, sonnet);
  });

  test('a thorough check uses two families, never the same one twice', () => {
    const two = planEnsembleRoutes([sonnet], free, { thoroughness: 'thorough', diverseFrom: opus }, { extraCandidates: [gemini, gpt] });
    assert.deepStrictEqual(two.map(c => c.provider), ['Google', 'Anthropic']);
    const one = planEnsembleRoutes([sonnet, haiku], free, { thoroughness: 'thorough', diverseFrom: opus });
    assert.strictEqual(one.length, 1);
    assert.ok(one[0].fallbackReason);
    assert.strictEqual(planEnsembleRoutes([sonnet], free, { thoroughness: 'balanced', diverseFrom: opus }, { extraCandidates: [gemini] }).length, 1);
  });
});
