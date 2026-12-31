import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliveryViolations } from './boundaries.mjs';

test('Lead identity and live turn insertion stay with the approved operations', () => {
  const file = 'packages/engine/src/views/other.ts';
  const sources = new Map([
    ['packages/engine/src/views/constants.ts', "export const role = ' Lead '; export const table = 'sessions';"],
    ['packages/engine/src/acp/btw-runner.ts', [
      "const ADD_SESSION = \"INSERT INTO sessions (id, agent_name) VALUES (?, 'Lead')\";",
    ].join('\n')],
    ['packages/engine/src/acp/handover-fork.ts', [
      "const ADD_SESSION = 'INSERT INTO sessions (id, agent_name) VALUES (?, ?)';",
      "const helper = 'Lead'; db.prepare(ADD_SESSION).run(id, helper);",
    ].join('\n')],
    [file, [
      "import { role as agent, table } from './constants';",
      "const request = { kind: 'agent', agent }; chats.open(request);",
      "db.exec('REPLACE INTO main.' + table + \" (agent_name) VALUES ('Lead')\");",
      'db.prepare(`UPDATE [sessions] SET "is_primary_lead" = 0 WHERE id = ?`).run(id);',
      "db.exec(\"INSERT INTO turns (source) VALUES ('system')\");",
      "const key = 'append'; queue?.[key]?.(id, prompt, false, 'system');",
      "records.startTurn('system');",
      "chats.open({kind: 'lead'});",
      "db.prepare('SELECT agent_name FROM sessions WHERE is_primary_lead = 1');",
    ].join('\n')],
  ]);
  assert.deepEqual(deliveryViolations(sources), [
    'packages/engine/src/acp/btw-runner.ts:1:lead-identity',
    'packages/engine/src/acp/handover-fork.ts:2:lead-identity',
    ...['2:lead-identity', '3:lead-identity', '4:lead-identity', '5:turn-write', '6:append', '7:startTurn']
      .map(result => file + ':' + result),
  ]);
});
