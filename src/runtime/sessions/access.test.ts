import * as assert from 'node:assert/strict';
import { changesFiles, decide, modeFor } from './access';
import { dialectFor } from '../acp/dialects';

suite('What an agent may do', () => {
  test('one rule decides every permission request: read only is refused what changes files, auto is allowed, asks goes to the user', () => {
    const asked = (toolKind: string | undefined, title = 'Something') => ({ toolKind, title });
    // Read only: by the kind the tool gives...
    assert.deepEqual(['edit', 'delete', 'move', 'read', 'search', 'execute', 'fetch', 'think', 'other', 'switch_mode'].map((kind) => decide('read', asked(kind))), ['refuse', 'refuse', 'refuse', 'allow', 'allow', 'allow', 'allow', 'allow', 'allow', 'allow']);
    // ... and by the title when it gives none
    assert.deepEqual(['Edit a.txt', 'Write src/a.ts', 'Create a file', 'Delete it', 'Rename a.ts', 'git diff', 'report_done', 'Read a.ts'].map((title) => decide('read', asked(undefined, title))), ['refuse', 'refuse', 'refuse', 'refuse', 'refuse', 'allow', 'allow', 'allow']);
    // (a kind, when given, is believed over the title)
    assert.equal(changesFiles(asked('read', 'Edit a.txt')), false);
    assert.deepEqual(['edit', 'execute', undefined].map((kind) => decide('auto', asked(kind))), ['allow', 'allow', 'allow']);
    assert.deepEqual(['edit', 'read', undefined].map((kind) => decide('ask', asked(kind))), ['ask', 'ask', 'ask']);
  });

  test('each AI tool\'s mode follows from the level, by that tool\'s table; never a planning mode', () => {
    const claude = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'];
    const antigravity = ['default', 'accept-edits', 'auto', 'plan'];
    const codex = ['read-only', 'workspace-write', 'agent', 'agent-full-access'];
    const pick = (kind: string, offered: string[]) => (['read', 'auto', 'ask'] as const).map((access) => modeFor(access, dialectFor(kind), offered));
    assert.deepEqual(pick('claude', claude), ['default', 'auto', 'default']);
    // (Antigravity's planning mode does not wait for approval, and is the one of its modes that holds read only)
    assert.deepEqual(pick('antigravity', antigravity), ['plan', 'auto', 'default']);
    assert.deepEqual(pick('codex', codex), ['read-only', 'agent', 'read-only']);
    // A tool Relay has no table for: its own read-only mode if it has one, else the mode that asks
    assert.deepEqual(pick('generic', ['Plan', 'Default', 'Auto', 'Read-Only']), ['Read-Only', 'Auto', 'Default']);
    assert.deepEqual(pick('generic', ['plan', 'default']), ['default', undefined, 'default']);
    // A tool that offers none of them is left as it is
    assert.deepEqual(pick('generic', ['plan', 'yolo']), [undefined, undefined, undefined]);
    assert.deepEqual(pick('claude', []), [undefined, undefined, undefined]);
  });

  test('Claude Code has its own editing tools switched off for a read-only agent, since it cannot be relied on to ask', () => {
    const off = (options: { nativeSubagents: boolean; readOnly?: boolean }) => (dialectFor('claude').sessionMeta?.(options) as { claudeCode: { options?: { disallowedTools: string[] } } }).claudeCode.options?.disallowedTools;
    assert.deepEqual(off({ nativeSubagents: true, readOnly: true }), ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
    assert.deepEqual(off({ nativeSubagents: false, readOnly: true }), ['Task', 'Agent', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
    assert.deepEqual([off({ nativeSubagents: true }), off({ nativeSubagents: false })], [undefined, ['Task', 'Agent']]);
  });
});
