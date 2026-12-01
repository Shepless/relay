import * as assert from 'assert';
import { blockingLimit, chooseRoute, describeSkip, executionRoutes, limitsFor, parseRoute, routeEntry, routeOrder, words, type Route } from '../team/ModelRouting';
import type { UsageLimit } from '../shared/contracts/usage';

const set = (...texts: string[]) => new Set(texts.flatMap(words));
const claudeRunner = set('fable', 'Claude Fable 5.2', 'opus', 'Claude Opus 5.5', 'sonnet', 'haiku', 'anthropic');
const agyRunner = set('gemini-4-carbon', 'Gemini 4 Carbon', 'gemini-4-argon', 'claude-sonnet-5-5', 'Claude Sonnet 5.5', 'gpt-6', 'GPT 6', 'google', 'anthropic', 'openai');
const limit = (label: string, usedPercent: number, resetsAt?: number) => ({ label, usedPercent, resetsAt });

suite('Model routing', () => {
  test("Claude's model limit applies to that model only; the general limit to every model", () => {
    const limits = [limit('Weekly limit', 67), limit('Weekly · Fable', 100)];
    assert.deepStrictEqual(limitsFor(limits, claudeRunner, set('fable', 'Claude Fable 5.2')).map(l => l.label), ['Weekly limit', 'Weekly · Fable']);
    assert.deepStrictEqual(limitsFor(limits, claudeRunner, set('opus', 'Claude Opus 5.5')).map(l => l.label), ['Weekly limit']);
  });
  test("Antigravity's per-provider limits match by provider words", () => {
    const limits = [limit('Gemini · Weekly limit', 100), limit('Claude & GPT · Weekly limit', 1)];
    assert.deepStrictEqual(limitsFor(limits, agyRunner, set('gemini-4-carbon', 'Gemini 4 Carbon')).map(l => l.label), ['Gemini · Weekly limit']);
    assert.deepStrictEqual(limitsFor(limits, agyRunner, set('claude-sonnet-5-5', 'Claude Sonnet 5.5')).map(l => l.label), ['Claude & GPT · Weekly limit']);
  });
  test('a used-up limit blocks until it resets', () => {
    assert.ok(blockingLimit([limit('Weekly · Fable', 100)], 100));
    assert.strictEqual(blockingLimit([limit('Weekly · Fable', 100, 1000)], 100, 2000), undefined);
    assert.strictEqual(blockingLimit([limit('Weekly limit', 67)], 100), undefined);
    assert.ok(blockingLimit([limit('Weekly limit', 96)], 95));
  });
  test('the first unblocked model of [model, ...fallbacks] is chosen; all blocked keeps the first', () => {
    const blocked = new Set(['fable']);
    const by = (r: { model?: string }) => blocked.has(r.model ?? '') ? limit('Weekly · Fable', 100) : undefined;
    const routes = () => routeOrder({ agent: 'Claude Code', model: 'fable', fallbacks: ['opus'] }, ['Claude Code']);
    assert.deepStrictEqual(chooseRoute(routes(), by).route.model, 'opus');
    blocked.add('opus');
    const all = chooseRoute(routes(), by);
    assert.strictEqual(all.route.model, 'fable');
    assert.strictEqual(all.skipped.length, 2);
    assert.strictEqual(chooseRoute(routeOrder({ agent: 'Claude Code', fallbacks: [] }, []), by).route.model, undefined);
  });
});

suite('Fallback routes (any runner)', () => {
  const runners = ['Claude Code', 'Antigravity'];
  test('a fallback is Runner/model on another runner, a plain model on its own', () => {
    assert.deepStrictEqual(parseRoute('Antigravity/gemini-4-carbon', 'Claude Code', runners), { runner: 'Antigravity', model: 'gemini-4-carbon' });
    assert.deepStrictEqual(parseRoute('sonnet', 'Claude Code', runners), { runner: 'Claude Code', model: 'sonnet' });
    // A model id with a slash of its own stays a model of the agent's runner
    assert.deepStrictEqual(parseRoute('openai/gpt-6', 'Codex', runners), { runner: 'Codex', model: 'openai/gpt-6' });
    assert.strictEqual(routeEntry({ runner: 'Antigravity', model: 'gemini-4-carbon' }, 'Claude Code'), 'Antigravity/gemini-4-carbon');
    assert.strictEqual(routeEntry({ runner: 'Claude Code', model: 'sonnet' }, 'Claude Code'), 'sonnet');
  });
  test('routes: own runner and model first, then fallbacks, each once', () => {
    const def = { agent: 'Claude Code', model: 'opus', fallbacks: ['sonnet', 'Antigravity/gemini-4-carbon', 'Claude Code/opus'] };
    assert.deepStrictEqual(routeOrder(def, runners), [
      { runner: 'Claude Code', model: 'opus' }, { runner: 'Claude Code', model: 'sonnet' }, { runner: 'Antigravity', model: 'gemini-4-carbon' },
    ]);
  });
  test('the first route not used up is chosen, across runners', () => {
    const routes = routeOrder({ agent: 'Claude Code', model: 'opus', fallbacks: ['Antigravity/gemini-4-carbon'] }, runners);
    const used: UsageLimit = { label: 'Weekly', usedPercent: 100 };
    const choice = chooseRoute(routes, r => (r.runner === 'Claude Code' ? used : undefined));
    assert.strictEqual(choice.index, 1);
    assert.deepStrictEqual(choice.route, { runner: 'Antigravity', model: 'gemini-4-carbon' });
    assert.strictEqual(choice.skipped.length, 1);
    // Every route used up: the first is kept (its runner says what is wrong)
    assert.strictEqual(chooseRoute(routes, () => used).index, 0);
  });
});

suite('Route notices and retry order (describeSkip, executionRoutes)', () => {
  const opus: Route = { runner: 'Claude', model: 'opus' };
  const sonnet: Route = { runner: 'Claude', model: 'sonnet' };
  const gemini: Route = { runner: 'Antigravity', model: 'gemini-4-carbon' };
  const gpt: Route = { runner: 'Codex', model: 'gpt-6' };
  const used = (usedPercent = 100) => limit('Weekly', usedPercent) as UsageLimit;

  test('"is" for one route used up, "are" for two', () => {
    assert.strictEqual(describeSkip('Lead', { index: 1, route: sonnet, skipped: [{ route: opus, limit: used() }] }, 'Claude'),
      '_Lead: opus (Weekly at 100%) is used up, so this turn runs on **sonnet**._');
    assert.strictEqual(describeSkip('Lead', { index: 2, route: gemini, skipped: [{ route: opus, limit: used(99.6) }, { route: sonnet, limit: used() }] }, 'Claude'),
      '_Lead: opus (Weekly at 100%), sonnet (Weekly at 100%) are used up, so this turn runs on **gemini-4-carbon on Antigravity**._');
  });

  test('nothing skipped past the first route: silent under suppressPureReorder, and never "used up"', () => {
    const picked = { index: 2, route: gemini, skipped: [], reason: 'cross-checking opus (Anthropic)' };
    assert.strictEqual(describeSkip('Reviewer', picked, 'Claude', { suppressPureReorder: true }), '');
    const shown = describeSkip('Reviewer', picked, 'Claude');
    assert.strictEqual(shown, '_Reviewer: running on **gemini-4-carbon on Antigravity** (cross-checking opus (Anthropic))._');
    assert.doesNotMatch(shown, /used up/);
    assert.strictEqual(describeSkip('Lead', { index: 1, route: sonnet, skipped: [] }, 'Claude'), '', 'no reason: nothing to say');
    assert.strictEqual(describeSkip('Lead', { index: 1, route: sonnet, skipped: [] }, 'Claude', { suppressPureReorder: true }), '');
  });

  test('a rival whose first pick was used up names the limit and the reason, even under suppressPureReorder', () => {
    const choice = { index: 3, route: gpt, skipped: [{ route: gemini, limit: used() }], reason: 'cross-checking opus (Anthropic)' };
    assert.strictEqual(describeSkip('Reviewer', choice, 'Claude', { suppressPureReorder: true }),
      '_Reviewer: gemini-4-carbon on Antigravity (Weekly at 100%) is used up; running on **gpt-6 on Codex** (cross-checking opus (Anthropic))._');
  });

  test('a fallback reason is given when the rivals were used up', () => {
    const choice = { index: 1, route: sonnet, skipped: [{ route: gemini, limit: used() }], fallbackReason: 'rival-family routes out of quota' };
    assert.strictEqual(describeSkip('Reviewer', choice, 'Claude'),
      '_Reviewer: gemini-4-carbon on Antigravity (Weekly at 100%) is used up (rival-family routes out of quota), so this turn runs on **sonnet**._');
  });

  test('every route blocked (index 0): says so and tries the first anyway', () => {
    const choice = { index: 0, route: opus, skipped: [{ route: opus, limit: used() }, { route: sonnet, limit: used() }] };
    assert.strictEqual(describeSkip('Lead', choice, 'Claude'),
      '_Lead: every configured route is at its usage limit (opus (Weekly at 100%), sonnet (Weekly at 100%)); trying **opus** anyway._');
  });

  test('executionRoutes: the chosen route first, then the unblocked ones in order, each once', () => {
    const routes = [opus, sonnet, gemini, { ...sonnet, model: 'SONNET' }];
    assert.deepStrictEqual(executionRoutes(routes, { index: 2, route: gemini, skipped: [{ route: opus, limit: used() }] }), [gemini, sonnet]);
    assert.deepStrictEqual(executionRoutes(routes, { index: 0, route: gpt, skipped: [] }), [gpt, opus, sonnet, gemini], 'a chosen rival outside the routes comes first');
    assert.deepStrictEqual(executionRoutes(routes), routes, 'no choice: the routes as they are');
    assert.deepStrictEqual(executionRoutes([], { index: 0, route: opus, skipped: [] }), []);
  });

  test('executionRoutes: every route blocked leaves only the chosen one', () => {
    const choice = { index: 0, route: opus, skipped: [{ route: opus, limit: used() }, { route: sonnet, limit: used() }] };
    assert.deepStrictEqual(executionRoutes([opus, sonnet], choice), [opus]);
  });
});
