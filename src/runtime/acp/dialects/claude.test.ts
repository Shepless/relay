import assert from 'node:assert/strict';
import { claudeDialect } from './claude';

const off = (options: { nativeSubagents: boolean; readOnly?: boolean }) =>
  (claudeDialect.sessionMeta?.(options) as { claudeCode: { options?: { disallowedTools: string[] } } }).claudeCode.options?.disallowedTools;

suite('The Claude dialect: tools switched off', () => {
  test('a look-only Claude Code session has connector, scheduling and remote tools switched off', () => {
    const list = off({ nativeSubagents: true, readOnly: true }) ?? [];
    for (const name of ['mcp__claude_ai_*', 'CronCreate', 'CronDelete', 'RemoteTrigger', 'SendToProject', 'SendToProjectContext', 'Workflow', 'EnterWorktree', 'ExitWorktree', 'PushNotification', 'Edit', 'Write']) {
      assert.ok(list.includes(name), name);
    }
  });

  test("Relay's own tools stay available, and a session that is not look-only is unchanged", () => {
    const list = off({ nativeSubagents: true, readOnly: true }) ?? [];
    assert.ok(!list.some((n) => n.startsWith('mcp__relay') || n === 'mcp__*'));
    assert.equal(off({ nativeSubagents: true }), undefined);
    assert.deepEqual(off({ nativeSubagents: false }), ['Task', 'Agent']);
  });
});
