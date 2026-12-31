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
      "const stmt = db.prepare(ADD_SESSION); const saved = stmt;",
      "saved.run(id, 'Lead');",
      "stmt.run('Lead', 'Helper');",
    ].join('\n')],
    ['packages/engine/src/views/chat-writes.ts', [
      'export class ChatWrites { open(input: unknown) {} send(input: unknown) {} }',
      "const INSERT_SESSION = 'INSERT INTO sessions (agent_name, is_primary_lead) VALUES (?, 1)';",
    ].join('\n')],
    ['packages/engine/src/views/handover-cutover.ts', "const DEMOTE = 'UPDATE sessions SET is_primary_lead = 1 WHERE id = ?';"],
    ['packages/engine/src/views/chat-handlers.ts', [
      "import { ChatWrites } from './chat-writes';",
      "export function chatHandlers(writes: ChatWrites) { writes.open({kind: 'askLead'}); writes.send(input); }",
    ].join('\n')],
    ['packages/engine/src/acp/records.ts', [
      "const OPEN_SESSION = 'UPDATE sessions SET agent_name = ? WHERE id = ?';",
      "db.prepare(OPEN_SESSION).all('Lead', id);",
      "const prefix = 'UPDATE sessions SET '; const update = `${prefix}is_primary_lead = 1 WHERE id = ?`;",
      'db.prepare(update).run(id);',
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
      "import { ChatWrites } from './chat-writes'; declare const background: ChatWrites;",
      "const wake = () => background.open({kind: 'askLead', topic: 'Build held'}); wake();",
      "const { send: post } = background; post(input);",
      "class ChatQueue { append() {} } class SessionRecords { startTurn() {} }",
      "const add = ({append: push}: ChatQueue) => push();",
      "const turn = ({startTurn: begin}: SessionRecords) => begin();",
    ].join('\n')],
  ]);
  assert.deepEqual(deliveryViolations(sources), [
    'packages/engine/src/acp/btw-runner.ts:1:lead-identity',
    'packages/engine/src/acp/handover-fork.ts:2:lead-identity',
    'packages/engine/src/acp/handover-fork.ts:4:lead-identity',
    'packages/engine/src/acp/records.ts:2:lead-identity',
    'packages/engine/src/acp/records.ts:3:lead-identity',
    'packages/engine/src/views/chat-writes.ts:2:lead-identity',
    'packages/engine/src/views/handover-cutover.ts:1:lead-identity',
    ...['11:open', '12:send', '14:append', '15:startTurn', '2:lead-identity', '3:lead-identity', '4:lead-identity', '5:turn-write', '6:append', '7:startTurn']
      .map(result => file + ':' + result),
  ]);
});
