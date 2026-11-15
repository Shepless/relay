import * as assert from 'assert';
import { buildCatalog } from '../chat/ModelCatalog';

// Model lists as Claude Code (claude-agent-acp) and Antigravity (agy acp) offered them on 2026-11-15
const CLAUDE = [
  ['default', 'Default (recommended)'], ['opus', 'Opus 5.5'], ['fable', 'Fable 5.2'], ['sonnet', 'Sonnet 5.5'],
  ['haiku', 'Haiku 5.5'], ['claude-fable-5-1', 'Fable 5.1'], ['claude-haiku-4-5-20251001', 'Haiku 4.5'],
  ['claude-sonnet-5', 'Sonnet 5'], ['claude-opus-5', 'Opus 5'], ['claude-fable-5', 'Fable 5'],
  ['claude-opus-4-8', 'Opus 4.8'], ['claude-opus-4-7', 'Opus 4.7'], ['claude-opus-4-6', 'Opus 4.6'], ['claude-sonnet-4-6', 'Sonnet 4.6'],
].map(([id, name]) => ({ id, name }));
const AGY = [
  ['gemini-4-carbon', 'Gemini 4 Carbon'], ['gemini-4-argon', 'Gemini 4 Argon'], ['gemini-4-hydrogen', 'Gemini 4 Hydrogen'],
  ['gemini-pro-orchestrator', 'Orchestrator (Carbon)'], ['gemini-pro-orchestrator-argon', 'Orchestrator (Argon)'],
  ['gemini-3.8-flash', 'Gemini 3.8 Flash'], ['claude-opus-5-5', 'Claude Opus 5.5'], ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
  ['gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)'],
].map(([id, name]) => ({ id, name }));

const path = (list: typeof CLAUDE, id: string) => {
  const e = buildCatalog(list).find(x => x.id === id)!;
  return `${e.provider} / ${e.family} / ${e.version}`;
};

suite('Model chooser catalog', () => {
  test('Claude Code models sort into Anthropic / family / version', () => {
    assert.strictEqual(path(CLAUDE, 'opus'), 'Anthropic / Opus / 5.5');
    assert.strictEqual(path(CLAUDE, 'claude-opus-4-8'), 'Anthropic / Opus / 4.8');
    assert.strictEqual(path(CLAUDE, 'fable'), 'Anthropic / Fable / 5.2');
    assert.strictEqual(path(CLAUDE, 'claude-haiku-4-5-20251001'), 'Anthropic / Haiku / 4.5');
    assert.strictEqual(path(CLAUDE, 'default'), 'Anthropic / Default / Latest');
    assert.deepStrictEqual([...new Set(buildCatalog(CLAUDE).map(e => e.provider))], ['Anthropic']);
  });

  test('Antigravity models span Google, Anthropic and OpenAI', () => {
    assert.strictEqual(path(AGY, 'gemini-4-carbon'), 'Google / Carbon / 4');
    assert.strictEqual(path(AGY, 'gemini-3.8-flash'), 'Google / Flash / 3.8');
    assert.strictEqual(path(AGY, 'claude-opus-5-5'), 'Anthropic / Opus / 5.5');
    assert.strictEqual(path(AGY, 'gpt-oss-120b-medium'), 'OpenAI / GPT-OSS / 120B');
    // Two orchestrators without a version are told apart by name
    assert.strictEqual(path(AGY, 'gemini-pro-orchestrator-argon'), 'Google / Orchestrator / Orchestrator (Argon)');
  });
});
