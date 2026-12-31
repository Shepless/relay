import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { deliveryViolations } from './boundaries.mjs';

test('production events, mail and Lead turns have only registered writers', () => {
  const packages = new URL('../packages/', import.meta.url);
  const sources = new Map();
  for (const file of readdirSync(packages, { recursive: true })) {
    const path = file.replaceAll('\\', '/');
    if (!/^[^/]+\/src\/.*\.[cm]?tsx?$/.test(path) || /(?:\.test|[./]fixture)\.tsx?$/.test(path)) continue;
    sources.set('packages/' + path, readFileSync(new URL(path, packages), 'utf8'));
  }
  assert.deepEqual(deliveryViolations(sources), []);
});

test('aliases, wrappers and indirect subscriptions cannot bypass delivery boundaries', () => {
  const file = 'packages/engine/src/events/other.ts';
  const sources = new Map([
    ['packages/contract/src/event-policy.ts', "const catalog = { 'slice.completed': {} } as const;"],
    ['packages/storage/src/index.ts', [
      'export class DomainEventsStore { record() {} }',
      "export const table = 'agent_mail';",
    ].join('\n')],
    ['packages/engine/src/pipeline/mail.ts', 'export function keepMail() {}'],
    ['packages/engine/src/events/barrel.ts', [
      "export { keepMail as send } from '../pipeline/mail';",
      "export { writeMove as change } from './core';",
    ].join('\n')],
    ['packages/engine/src/events/core.ts', 'export function writeMove() {}'],
    [file, [
      "import { send as save, change as advance } from './barrel';",
      "import { DomainEventsStore as Store, table } from '@relay-v3/storage';",
      'const wrapped = () => save?.(); wrapped();',
      "const key = 'on' + 'Event'; void service?.[key]?.(fact);",
      'const { onEvent: renamed } = service; renamed(fact);',
      "service.notify({ kind: 'slice.completed' });",
      'const record = new Store().record.bind(store); record();',
      'db.exec(`INSERT OR IGNORE INTO main."${table}" VALUES (?)`);',
      "db.exec('DELETE /*raw*/ FROM [event_deliveries]');",
      'function helper() { advance(); }',
      'const disguised = () => helper();',
      'const subscription = { revision: () => 1, prepare: disguised };',
      'declare const sink: { onEvent(): void }; sink[dynamic]();',
      "events.emit('rogue');",
      "child.stdout.on('data', chunk => process.stdout.write(chunk));",
      "const copy = { type: 'slice.completed' } as const; void renamedHook(copy);",
      "const mutate = () => db.prepare('UPDATE slices SET state = ?').run(next);",
      "registerListener('other', mutate);",
      "db.exec(`INSERT INTO ${unknownTable} VALUES (?)`);",
      "void hooks.onReleaseShipped?.();",
    ].join('\n')],
  ]);
  assert.deepEqual(deliveryViolations(sources), [
    '3:keepMail', '4:event-callback', '5:event-callback', '6:event-callback', '7:record', '8:mail-write',
    '9:outbox-write', '10:listener-pipeline-write', '13:unresolved-dispatch', '14:domain-emitter',
    '16:event-callback', '17:listener-pipeline-write', '19:unresolved-write', '20:event-callback',
  ].map(result => file + ':' + result).sort());
});
