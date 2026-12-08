import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { authorizeTool, LEAD_PARITY_EXCEPTIONS, RPC_CATALOG, TOOL_REGISTRY, type ToolSession } from './index';

const MATRIX = join(import.meta.dirname, '..', '..', '..', 'parity-matrix.json');
const NEW_V3_TOOLS = ['efficiency_suggestions', 'preview_status', 'preview_logs', 'preview_snapshot', 'preview_exec'];

/** The tools that only look: every other tool sends, saves, starts, stops or removes something. */
const LOOK_ONLY = [
  'agent_read', 'chat_history', 'efficiency_report', 'efficiency_suggestions', 'git_status', 'inbox', 'knowledge_get',
  'preview_logs', 'preview_snapshot', 'preview_status', 'roadmap_item', 'roadmap_status', 'worker_read',
];

/** The tools that only put a card to the owner: their click, never the agent's call, does it. */
const OWNER_CARDS = [
  'agent_remove', 'agent_reset', 'backup_restore', 'command_run', 'failure_settle', 'milestone_remove', 'project_remove',
  'release_go', 'slice_remove', 'topic_remove',
];

const tools = Object.entries(TOOL_REGISTRY);

test('every RPC the owner\'s screens use is reachable by a Lead tool, or is a stated owner-only exception', () => {
  const leadReaches = new Set(tools.filter(([, tool]) => tool.audiences.includes('lead')).flatMap(([, tool]) => tool.rpc));
  const excepted = LEAD_PARITY_EXCEPTIONS.map((exception) => exception.rpc);
  expect(new Set(excepted).size).toBe(excepted.length);
  expect(LEAD_PARITY_EXCEPTIONS.filter((exception) => exception.reason.trim() === '')).toEqual([]);
  expect(Object.keys(RPC_CATALOG).filter((rpc) => !leadReaches.has(rpc as never) && !excepted.includes(rpc as never))).toEqual([]);
  // an exception the Lead can reach after all is stale: the list stays minimal
  expect(excepted.filter((rpc) => leadReaches.has(rpc))).toEqual([]);
});

test('look-only tools declare readOnlyHint: true, and access is denied by default', () => {
  expect(tools.filter(([, tool]) => tool.annotations.readOnlyHint).map(([name]) => name).sort()).toEqual(LOOK_ONLY);

  const lead: ToolSession = { role: 'lead', readOnly: false };
  const lookingLead: ToolSession = { role: 'lead', readOnly: true };
  const worker: ToolSession = { role: 'worker', readOnly: false };
  for (const unknown of ['', 'nope', '__proto__', 'toString', 'constructor']) {
    expect(authorizeTool(unknown, lead), unknown).toMatchObject({ ok: false });
  }
  expect(authorizeTool('slice_build', worker)).toEqual({ ok: false, reason: 'slice_build is not given to a worker' });
  expect(authorizeTool('report_done', lead)).toMatchObject({ ok: false });
  expect(authorizeTool('slice_save', lookingLead)).toEqual({ ok: false, reason: 'slice_save changes something, and this session may only look' });
  for (const name of LOOK_ONLY) {
    expect(authorizeTool(name, lookingLead), name).toMatchObject({ ok: true, tool: TOOL_REGISTRY[name] });
  }
  expect(authorizeTool('slice_save', lead)).toMatchObject({ ok: true });
  // a worker may run tests and the preview, unless it was asked only to look
  for (const name of ['tests_run', 'preview_exec']) {
    expect(authorizeTool(name, worker), name).toMatchObject({ ok: true });
    expect(authorizeTool(name, { role: 'worker', readOnly: true }), name).toMatchObject({ ok: false });
  }
});

test('removing a milestone, slice, topic, agent or project, and the other owner cards, need the owner\'s click', () => {
  expect(tools.filter(([, tool]) => tool.approval === 'owner').map(([name]) => name).sort()).toEqual(OWNER_CARDS);
});

test('the registry declares exactly the active parity-matrix tools plus the new v3 tools, and imports only the contract\'s own modules', () => {
  const { entries } = JSON.parse(readFileSync(MATRIX, 'utf8')) as { entries: { status: string; v3?: { surface: string; target: string } }[] };
  const active = entries.filter((entry) => entry.status === 'active' && entry.v3?.surface === 'tool').map((entry) => entry.v3!.target);
  expect(active).toHaveLength(72);
  expect(Object.keys(TOOL_REGISTRY).sort()).toEqual([...active, ...NEW_V3_TOOLS].sort());
  expect(tools.filter(([, tool]) => tool.audiences.length === 0).map(([name]) => name)).toEqual([]);

  for (const file of ['tools.ts', 'tool-schemas.ts']) {
    const from = [...readFileSync(join(import.meta.dirname, file), 'utf8').matchAll(/^import .* from '(.*)';$/gm)].map((match) => match[1]);
    expect(from.length, file).toBeGreaterThan(0);
    expect(from.filter((path) => !path?.startsWith('./')), file).toEqual([]);
  }
});
