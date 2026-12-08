import type { EngineToServer } from '@relay-v3/contract';
import { openProjectDatabase } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { LEAD_CHAT } from '../views/fixture';
import { hostTools } from './host-tools';
import { HostBridge, PreviewForwarder } from './preview';
import { ToolServer } from './server';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const STATUS = {
  state: 'running', url: 'http://localhost:5173', pinned: false, adapter: 'web-compose', target: null,
  services: [{ name: 'web', state: 'running' }, { name: 'db', state: 'running' }],
  targets: [{ branch: 'main', path: '/project' }, { branch: 'slice/7', path: '/worktrees/7' }],
};
const CODER = { name: 'Coder', role: 'coder', instructions: 'Code.', readOnly: false, tools: [], knowledgePacks: ['v3'] };

/** The host tools on a fresh project, behind the ToolServer as Lead calls them, with a server that answers every call it is sent. */
function lead() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-host-tools-'));
  dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  const sent: EngineToServer[] = [];
  const bridge: HostBridge = new HostBridge((message) => {
    sent.push(message);
    if (message.type === 'preview.command') {
      const output = message.command.tool === 'status' ? STATUS : message.command.tool === 'logs' ? { lines: ['ready'] } : { ok: true };
      queueMicrotask(() => bridge.receive({ type: 'preview.answer', callId: message.callId, answer: { tool: message.command.tool, output } as never }));
    } else if (message.type === 'host.call') {
      queueMicrotask(() => bridge.receive({ type: 'host.answer', callId: message.callId, answer: { name: message.call.name, output: { ok: true } } as never }));
    }
  });
  const snapshots = { workflows: null, config: null, agents: [CODER, { ...CODER, name: 'Reviewer' }], quota: { subscriptions: [] } } as never;
  const server = new ToolServer(hostTools({ conn, bridge, projectId: 'p1', snapshots: () => snapshots, now: () => 5 }));
  const token = server.grant({ role: 'lead', readOnly: false, sessionId: LEAD_CHAT, dispatchId: null });
  /** Calls `tool` and answers its value, with what it sent over IPC (the preview command or host call alone). */
  const call = async (tool: string, args: Record<string, unknown>) => {
    const from = sent.length;
    const outcome = await server.call(token, tool, args);
    if (!outcome.ok) throw new Error(outcome.error);
    return { value: outcome.value, sent: sent.slice(from).map((m) => (m.type === 'host.call' ? m.call : m.type === 'preview.command' ? m.command : m)) };
  };
  return { conn, call };
}

test('HostBridge pairs preview and host answers with their calls by callId, in any order, and close refuses what waits and what comes after', async () => {
  const sent: EngineToServer[] = [];
  const bridge = new PreviewForwarder((message) => sent.push(message));
  expect(bridge).toBeInstanceOf(HostBridge);

  const logs = bridge.preview('logs', { lines: 2 });
  const backups = bridge.host('global.projects.backups', { op: 'list', projectId: 'p1' });
  const status = bridge.host('global.server.status', {});
  const exec = bridge.preview('exec', { service: 'web', command: 'ls' });
  const restore = bridge.host('global.projects.backups', { op: 'restore', projectId: 'p1', backupId: 'b0' });
  expect(sent.map((m) => [m.type, 'callId' in m ? m.callId : null])).toEqual([
    ['preview.command', 1], ['host.call', 2], ['host.call', 3], ['preview.command', 4], ['host.call', 5],
  ]);

  bridge.receive({ type: 'host.error', callId: 5, error: { code: 'failed', message: 'no backup b0' } });
  bridge.receive({ type: 'host.answer', callId: 2, answer: { name: 'global.projects.backups', output: { backups: [] } } });
  bridge.receive({ type: 'preview.error', callId: 4, error: { code: 'failed', message: 'no such service' } });
  bridge.receive({ type: 'preview.answer', callId: 1, answer: { tool: 'logs', output: { lines: ['up'] } } });
  bridge.receive({ type: 'host.answer', callId: 99, answer: { name: 'global.projects.backups', output: { backups: [] } } });
  expect(await backups).toEqual({ backups: [] });
  expect(await logs).toEqual({ lines: ['up'] });
  await expect(exec).rejects.toThrow('no such service');
  await expect(restore).rejects.toThrow('no backup b0');

  bridge.close(new Error('the engine is draining'));
  await expect(status).rejects.toThrow('the engine is draining');
  await expect(bridge.host('global.server.status', {})).rejects.toThrow('the engine is draining');
  expect(sent).toHaveLength(5);
});

test('the 12 host-backed tools reach the host only over the bridge, and keep the project\'s own settings in project.db', async () => {
  const { conn, call } = lead();
  const routes: [string, Record<string, unknown>, unknown[]][] = [
    ['preview_logs', { service: 'web', lines: 5 }, [{ tool: 'logs', input: { service: 'web', lines: 5 } }]],
    ['preview_snapshot', { path: '/board' }, [{ tool: 'snapshot', input: { path: '/board' } }]],
    ['preview_exec', { service: 'web', command: 'ls' }, [{ tool: 'exec', input: { service: 'web', command: 'ls' } }]],
    ['product_run', { do: 'start', target: 'slice/7' }, [
      { tool: 'status', input: {} }, { tool: 'control', input: { action: 'start', target: { branch: 'slice/7', path: '/worktrees/7' } } },
    ]],
    ['product_run', { do: 'stop' }, [{ tool: 'control', input: { action: 'stop' } }]],
    ['product_services', { do: 'restart', name: 'db' }, [{ tool: 'control', input: { action: 'restartService', service: 'db' } }]],
    ['product_backup', { do: 'now' }, [{ name: 'global.projects.backups', input: { op: 'create', projectId: 'p1' } }]],
    ['run_recipe_save', { start: 'npm run dev', url: 'http://localhost:5173', prove: true }, [
      { name: 'preview.saveRecipe', input: { recipe: 'npm run dev', startNew: true } },
    ]],
    ['build_recipe_save', { install: ['npm ci'], test: 'npm test' }, []],
    ['project_setting_set', { setting: 'lead_model', value: 'opus' }, []],
    ['project_setting_set', { setting: 'notifyEvents.failures', value: 'off' }, [
      { name: 'global.settings.set', input: { changes: { notifyEvents: { failures: false } } } },
    ]],
    ['project_setting_set', { setting: 'access', agent: 'Coder', value: 'read-only' }, [
      { name: 'global.agents.change', input: { op: 'save', ...CODER, readOnly: true } },
    ]],
    ['agent_save', { name: 'Coder', renameTo: 'Builder', knowledge: ['web'] }, [
      { name: 'global.agents.change', input: { op: 'save', ...CODER, name: 'Builder', knowledgePacks: ['web'] } },
      { name: 'global.agents.change', input: { op: 'remove', name: 'Coder' } },
    ]],
    ['ai_tools', { do: 'workflow_reset', slug: 'feature', projectScoped: true }, [
      { name: 'global.workflows.change', input: { op: 'reset', slug: 'feature', projectId: 'p1' } },
    ]],
    ['ai_tools', { do: 'subscription_add', label: 'Work', providerKey: 'claude' }, [
      { name: 'global.subscriptions.change', input: { op: 'add', label: 'Work', providerKey: 'claude' } },
    ]],
  ];
  for (const [tool, args, expected] of routes) expect({ tool, args, sent: (await call(tool, args)).sent }).toEqual({ tool, args, sent: expected });

  expect(await call('preview_status', { includeTargets: false, service: 'db' })).toEqual({
    value: { state: 'running', url: STATUS.url, pinned: false, adapter: 'web-compose', target: null, services: [{ name: 'db', state: 'running' }] },
    sent: [{ tool: 'status', input: {} }],
  });
  expect(await call('ai_tools', { section: 'subscriptions' })).toEqual({ value: { subscriptions: [] }, sent: [] });
  await expect(call('agent_save', { name: 'Nobody', instructions: 'x' })).rejects.toThrow('No agent Nobody');
  // A rename never lands on an agent that is there, nor renames one being added.
  await expect(call('agent_save', { name: 'Coder', renameTo: 'Reviewer' })).rejects.toThrow('There is already an agent Reviewer');
  await expect(call('agent_save', { name: 'Tester', new: true, instructions: 'x', renameTo: 'Checker' })).rejects.toThrow('renameTo is for an existing one');
  expect(conn.prepare('SELECT check_command AS check_, lead_model AS model FROM project_settings').get()).toEqual({ check_: 'npm test', model: 'opus' });
  expect(conn.prepare("SELECT key, value FROM standing_consents WHERE key LIKE 'recipe:%' ORDER BY key").all()).toEqual([
    { key: 'recipe:build', value: JSON.stringify({ install: ['npm ci'], test: 'npm test' }) },
    { key: 'recipe:run', value: JSON.stringify({ start: 'npm run dev', url: 'http://localhost:5173' }) },
  ]);
});
