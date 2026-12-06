import * as assert from 'assert';
import type { UsageLimit } from '../shared/contracts/usage';
import { describeSkip, effortAtLeast, executionRoutes, formatSessionModelLabel, isFastTierModel, modelProviderOf, planEnsembleRoutes, planRoute, Route, runWithRateLimitRetry } from '../team/ModelRouting';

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

  test('a fast job names its fast-tier pick; none when the first route is already fast or none is fast', () => {
    const promoted = planRoute([sonnet, haiku], free, { thoroughness: 'fast' });
    assert.deepStrictEqual([promoted.route, promoted.index, promoted.reason], [haiku, 1, 'fast tier']);
    assert.strictEqual(planRoute([haiku, sonnet], free, { tier: 'fast' }).reason, undefined);
    assert.strictEqual(planRoute([sonnet, opus], free, { tier: 'fast' }).reason, undefined);
    assert.strictEqual(planRoute([sonnet, haiku], free, {}).reason, undefined);
  });

  test('a second family passed over for its quota is recorded as skipped', () => {
    const geminiFlash: Route = { runner: 'Antigravity', model: 'gemini-flash' };
    const two = planEnsembleRoutes([sonnet], r => (r === gemini ? full : undefined), { thoroughness: 'thorough', diverseFrom: gpt }, { extraCandidates: [gemini, geminiFlash] });
    assert.strictEqual(two.length, 2);
    assert.deepStrictEqual([two[1].route, two[1].skipped.map(s => s.route)], [geminiFlash, [gemini]]);
  });

  test('a skipped route is listed once even when both routing passes passed it over', () => {
    const allOut = planRoute([sonnet, gemini], r => (r === gemini ? full : undefined), { diverseFrom: opus });
    assert.deepStrictEqual(allOut.skipped.map(s => s.route), [gemini]);
  });
});

suite('Route notices (describeSkip)', () => {
  const weekly = (usedPercent: number) => ({ label: 'Weekly', usedPercent } as UsageLimit);
  const base = { provider: 'Anthropic' as const };

  test('a route picked on purpose with nothing skipped never says "used up" (nor an empty reason)', () => {
    for (const reason of ['cross-checking opus (Anthropic)', 'fast tier']) {
      const choice = { ...base, index: 2, route: gemini, skipped: [], reason };
      assert.strictEqual(describeSkip('Reviewer', choice, 'Claude', { suppressPureReorder: true }), '');
      const shown = describeSkip('Reviewer', choice, 'Claude');
      assert.strictEqual(shown, `_Reviewer: running on **gemini-4-carbon on Antigravity** (${reason})._`);
      assert.doesNotMatch(shown, /used up|: {2}/);
    }
    assert.strictEqual(describeSkip('Lead', { index: 1, route: sonnet, skipped: [] }, 'Claude'), '', 'no reason, nothing skipped: nothing to say');
    assert.strictEqual(describeSkip('Lead', { index: 0, route: opus, skipped: [] }, 'Claude'), '');
  });

  test('a pure quota skip: "is" for one route, "are" for two, duplicates listed once', () => {
    assert.strictEqual(describeSkip('Lead', { index: 1, route: sonnet, skipped: [{ route: opus, limit: weekly(100) }] }, 'Claude'),
      '_Lead: claude-opus-5-5 (Weekly at 100%) is used up, so this turn runs on **claude-sonnet-5-5**._');
    const two = describeSkip('Lead', { index: 2, route: gemini, skipped: [{ route: opus, limit: weekly(99.6) }, { route: sonnet, limit: weekly(100) }] }, 'Claude');
    assert.strictEqual(two, '_Lead: claude-opus-5-5 (Weekly at 100%), claude-sonnet-5-5 (Weekly at 100%) are used up, so this turn runs on **gemini-4-carbon on Antigravity**._');
    const dup = describeSkip('Lead', { index: 1, route: sonnet, skipped: [{ route: opus, limit: weekly(100) }, { route: { ...opus, model: 'CLAUDE-OPUS-5-5' }, limit: weekly(100) }] }, 'Claude');
    assert.match(dup, /claude-opus-5-5 \(Weekly at 100%\) is used up/);
  });

  test('a rival family whose first pick was used up names both the limit and the cross-check', () => {
    const p = planRoute([sonnet, gemini, gpt], r => (r === gemini ? full : undefined), { diverseFrom: opus });
    assert.strictEqual(describeSkip('Reviewer', p, 'Claude', { suppressPureReorder: true }),
      '_Reviewer: gemini-4-carbon on Antigravity (Weekly at 100%) is used up; running on **gpt-6 on Codex** (cross-checking claude-opus-5-5 (Anthropic))._');
  });

  test('every rival used up: the fallback reason is given', () => {
    const p = planRoute([sonnet, gemini], r => (r === gemini ? full : undefined), { diverseFrom: opus });
    assert.strictEqual(describeSkip('Reviewer', p, 'Claude'),
      '_Reviewer: gemini-4-carbon on Antigravity (Weekly at 100%) is used up (rival-family routes out of quota), so this turn runs on **claude-sonnet-5-5**._');
  });

  test('every route used up: says so, and that the first is tried anyway', () => {
    const p = planRoute([opus, sonnet], () => full);
    assert.strictEqual(p.index, 0);
    assert.strictEqual(describeSkip('Lead', p, 'Claude'),
      '_Lead: every configured route is at its usage limit (claude-opus-5-5 (Weekly at 100%), claude-sonnet-5-5 (Weekly at 100%)); trying **claude-opus-5-5** anyway._');
  });
});

suite('Retry order on a usage limit (executionRoutes)', () => {
  test('the planned route first, then the other routes not used up, in priority order', () => {
    const routes = [opus, sonnet, gemini];
    assert.deepStrictEqual(executionRoutes(routes, { index: 2, route: gemini, skipped: [] }), [gemini, opus, sonnet], 'a rival at index 2');
    assert.deepStrictEqual(executionRoutes([sonnet, haiku, opus], { index: 1, route: haiku, skipped: [] }), [haiku, sonnet, opus], 'a fast pick at index 1');
    assert.deepStrictEqual(executionRoutes([sonnet], { index: 0, route: gemini, skipped: [] }), [gemini, sonnet], 'a rival from another runner, outside the routes');
    assert.deepStrictEqual(executionRoutes(routes, { index: 2, route: gemini, skipped: [{ route: opus, limit: full }] }), [gemini, sonnet], 'a used-up route is not retried');
    assert.deepStrictEqual(executionRoutes(routes, { index: 0, route: opus, skipped: routes.map(route => ({ route, limit: full })) }), [opus], 'all used up: the first, once');
    assert.deepStrictEqual(executionRoutes(routes), routes);
    assert.deepStrictEqual(executionRoutes([], { index: 0, route: opus, skipped: [] }), []);
    assert.deepStrictEqual(executionRoutes([opus, { runner: 'Claude', model: 'CLAUDE-OPUS-5-5' }, sonnet], { index: 0, route: opus, skipped: [] }), [opus, sonnet], 'each route once');
  });

  test('a planned route that is itself used up is tried alone, never followed by the others', () => {
    assert.deepStrictEqual(executionRoutes([opus, sonnet, gemini], { index: 0, route: opus, skipped: [{ route: opus, limit: full }] }), [opus]);
  });

  test('runWithRateLimitRetry moves on only after a usage-limit error', async () => {
    const tried: string[] = [];
    const ran = await runWithRateLimitRetry([gemini, opus, sonnet], async route => {
      tried.push(route!.model!);
      return route === sonnet ? { error: undefined } : { error: '429 Too Many Requests' };
    });
    assert.deepStrictEqual([tried, ran.route], [['gemini-4-carbon', 'claude-opus-5-5', 'claude-sonnet-5-5'], sonnet]);
    const other: string[] = [];
    await runWithRateLimitRetry([gemini, opus], async route => { other.push(route!.model!); return { error: 'syntax error' }; });
    assert.deepStrictEqual(other, ['gemini-4-carbon']);
    const none = await runWithRateLimitRetry([], async route => ({ error: route ? 'x' : undefined }));
    assert.strictEqual(none.route, undefined);
  });
});

suite('Subagent model labels (formatSessionModelLabel)', () => {
  const sessions = (agentName: string, model?: string, effort?: string) => ({
    getSession: () => ({ agentName, configOptions: [...(model ? [{ category: 'model', currentValue: model }] : []), ...(effort ? [{ category: 'thought_level', currentValue: effort }] : [])] }),
  });
  const reviewer = { agent: 'Antigravity', model: 'gemini-4-argon', effort: 'medium' };

  test('a runner copy names the runner it runs on, never the home runner or the instance', () => {
    assert.strictEqual(formatSessionModelLabel(sessions('Reviewer@Claude Code#2', 'opus', 'high'), 's', reviewer, 'cross-checking gpt-6 (OpenAI)'),
      'Claude Code · opus (high) · cross-checking gpt-6 (OpenAI)');
    assert.strictEqual(formatSessionModelLabel(sessions('Reviewer@Claude Code'), 's', reviewer), 'Claude Code', 'the home model and effort are not shown on another runner');
  });

  test("the agent's own runner, model and effort; a planned route when the session reports none", () => {
    assert.strictEqual(formatSessionModelLabel(sessions('Reviewer#2'), 's', reviewer), 'Antigravity · gemini-4-argon (medium)');
    assert.strictEqual(formatSessionModelLabel({}, 's', reviewer, undefined, gpt), 'Codex · gpt-6');
    assert.strictEqual(formatSessionModelLabel(undefined, undefined, undefined), undefined);
  });
});
