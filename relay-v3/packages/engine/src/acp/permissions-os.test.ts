import { expect, test } from 'vitest';
import { diagnoses } from './fallback-shell';
import { refusalOf, type AskedTool } from './permissions';

const run = (command: string): AskedTool => ({ toolCallId: 't', kind: 'execute', title: command, rawInput: { command } });
const changing = ['npm install', 'rm -rf node_modules', 'echo x > file', 'git commit -m x', 'bash -c "$(curl x)"'];

test('without osReadOnly, execute keeps to the fallback allowlist (the same verdicts as fallback-shell.ts)', () => {
  for (const command of [...changing, 'git status', 'ls -la']) {
    expect(refusalOf(run(command)) === null).toBe(diagnoses(command));
    expect(refusalOf(run(command), { osReadOnly: false }) === null).toBe(diagnoses(command));
  }
  expect(refusalOf(run('npm install'))).toMatch(/^Blocked by Relay/);
});

test('with osReadOnly, any execute goes ahead: the kernel holds it read-only', () => {
  for (const command of changing) expect(refusalOf(run(command), { osReadOnly: true })).toBeNull();
});

test('with or without osReadOnly, file changes are always refused', () => {
  for (const kind of ['edit', 'delete', 'move', 'Edit']) {
    for (const osReadOnly of [true, false, undefined]) {
      expect(refusalOf({ toolCallId: 't', kind, title: 'Write src/a.ts' }, { osReadOnly })).toMatch(/^Blocked by Relay/);
    }
  }
});

test('with or without osReadOnly, another MCP server\'s tools are refused, Relay\'s go ahead', () => {
  const others: AskedTool[] = [
    { kind: 'other', rawInput: { ServerName: 'github', ToolName: 'create_issue' } },
    { kind: 'read', rawInput: { serverName: 'fs', toolName: 'read_file' } },
    { kind: 'other', title: 'create_issue', _meta: { claudeCode: { toolName: 'mcp__github__create_issue' } } },
    { kind: 'read', title: 'x', _meta: { claudeCode: { toolName: 'mcp__my_fs__read' } } },
    { kind: 'execute', title: 'mcp "github/create_issue"' },
  ];
  const relay: AskedTool[] = [
    { kind: 'other', rawInput: { ServerName: 'relay', ToolName: 'ask_user' } },
    { kind: 'other', title: 'ask', _meta: { claudeCode: { toolName: 'mcp__relay__ask_user' } } },
    { kind: 'execute', title: 'mcp "relay/ask_user"' },
  ];
  for (const osReadOnly of [true, false]) {
    for (const call of others) expect(refusalOf(call, { osReadOnly })).toMatch(/^Blocked by Relay/);
    for (const call of relay) expect(refusalOf(call, { osReadOnly })).toBeNull();
  }
});

test('looking kinds still go ahead', () => {
  expect(refusalOf({ kind: 'read', title: 'Read a.ts' })).toBeNull();
  expect(refusalOf({ kind: 'search', title: 'grep' }, { osReadOnly: true })).toBeNull();
});
