import * as assert from 'assert';
import { agentOfName, isInstance, isRunnerCopy, laneName, parseName, shownName, stripInstance } from '../config/AgentNames';

suite('Agent names', () => {
  test('agents, runner copies and instances parse alike everywhere', () => {
    assert.deepStrictEqual(parseName('Reviewer'), { agent: 'Reviewer' });
    assert.deepStrictEqual(parseName('Reviewer@Claude Code'), { agent: 'Reviewer', runner: 'Claude Code' });
    assert.deepStrictEqual(parseName('Reviewer#2'), { agent: 'Reviewer', instance: 2 });
    assert.deepStrictEqual(parseName('Reviewer@Claude Code#2'), { agent: 'Reviewer', runner: 'Claude Code', instance: 2 });
  });
  test('each view of a name keeps what it should', () => {
    const n = 'Reviewer@Claude Code#2';
    assert.strictEqual(agentOfName(n), 'Reviewer');
    assert.strictEqual(stripInstance(n), 'Reviewer@Claude Code');
    assert.strictEqual(laneName(n), 'Reviewer#2');
    assert.strictEqual(shownName(n), 'Reviewer #2');
    assert.ok(isInstance(n) && !isInstance('Reviewer@Claude Code'));
    assert.ok(isRunnerCopy(n, 'Claude Code') && !isRunnerCopy('Claude Code', 'Claude Code'));
  });
});
