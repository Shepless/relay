import * as assert from 'assert';
import { blockingLimit, chooseModel, limitsFor, modelOrder, words } from '../team/ModelRouting';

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
    const by = (m: string) => blocked.has(m) ? limit('Weekly · Fable', 100) : undefined;
    assert.deepStrictEqual(chooseModel(modelOrder({ model: 'fable', fallbacks: ['opus'] }), by).model, 'opus');
    blocked.add('opus');
    const all = chooseModel(modelOrder({ model: 'fable', fallbacks: ['opus'] }), by);
    assert.strictEqual(all.model, 'fable');
    assert.strictEqual(all.skipped.length, 2);
    assert.strictEqual(chooseModel(modelOrder({ fallbacks: [] }), by).model, undefined);
  });
});
