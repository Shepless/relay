import * as assert from 'assert';
import { agentOfName, isInstance, isRunnerCopy, laneName, parseName, shownName, staleRunnerProcesses, stripInstance } from '../config/AgentNames';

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
  test('stale runners: decided from what runs, never a runner copy; busy or claimed ones wait', () => {
    const running = [
      { name: 'Lead', runner: 'Claude Code' }, { name: 'Lead#2', runner: 'Claude Code' }, { name: 'Lead#3', runner: 'Claude Code' },
      { name: 'Lead@Codex', runner: 'Codex' }, { name: 'Lead@Claude Code#2', runner: 'Claude Code' },
      { name: 'Coder', runner: 'Claude Code' }, { name: 'Writer', runner: 'Claude Code' }, { name: 'Claude Code', runner: undefined },
    ];
    const now: Record<string, string> = { Lead: 'Codex', Coder: 'Claude Code' }; // (Writer's file deleted)
    const r = staleRunnerProcesses(running, a => now[a], n => n !== 'Lead#3');
    assert.deepStrictEqual(r, { stop: ['Lead', 'Lead#2', 'Writer'], wait: ['Lead#3'] });
    assert.deepStrictEqual(staleRunnerProcesses(running, a => (a === 'Writer' ? 'Claude Code' : now[a]), () => true).stop, ['Lead', 'Lead#2', 'Lead#3']);
  });
});
