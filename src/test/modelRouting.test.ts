import * as assert from 'assert';
import { blockingLimit, chooseRoute, limitsFor, parseRoute, routeEntry, routeOrder, words } from '../team/ModelRouting';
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
