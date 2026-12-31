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
    ['packages/contract/src/event-policy.ts', "const catalog = { 'slice.completed': {} } as const; export type DomainEvent = { kind: keyof typeof catalog };"],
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
      "import * as barrel from './barrel';",
      'save.call(null);',
      'save.apply(null, []);',
      'save.bind(null)();',
      'onEvent.call(null, fact);',
      "barrel['send']();",
      'const { send: deliver } = barrel; deliver();',
      'const api = barrel; api.send(conn, mail);',
      'const use = ({ record: write }: Store) => write();',
      'declare const env: { store: Store }; const { store: { record: put } } = env; put();',
      "sink['on' + suffix]();",
      "const verb = 'DELETE FROM'; const sql = `${verb} agent_mail`; db.exec(sql);",
      "const parts = ['DELETE FROM', 'agent_mail', 'WHERE id = ?']; db.prepare(parts.join(' ')).run(id);",
      "const remove = (table: string) => 'DELETE FROM ' + table + ' WHERE id = ?';",
      "db.exec(remove('event_outbox'));",
      "import type { DomainEvent } from '../../../contract/src/event-policy';",
      "type Fact = DomainEvent & { payload: object }; type Context = { fact: Readonly<Fact> };",
      'interface Subscription { revision(): number; prepare(context: Context): Promise<() => "delivered"> }',
      'declare const base: Subscription;',
      'const nextSub: Subscription = { ...base, async prepare({fact}) {',
      '  void hooks.forward(fact);',
      '  return () => { advance(); return "delivered" as const; };',
      '} };',
      'const forward = (context: Context) => hooks.forward(context.fact);',
      "const change = conn.prepare('UPDATE slices SET state = ? WHERE id = ?');",
      'const execute = (stmt: Statement) => stmt.iterate(next, id);',
      'const renamedHandler = async () => () => {',
      '  change.run(next, id);',
      '  execute(change);',
      '  return "delivered" as const;',
      '};',
      'const registry = new Map<string, Subscription>();',
      'const replacement: Subscription = Object.assign({}, base, { prepare: renamedHandler });',
      'registry.set("other", replacement);',
      'function apply(sql: string) { conn.exec(sql); }',
      'registry.set("third", { ...base, async prepare() { return () => {',
      '  apply("DELETE FROM runs"); return "delivered" as const;',
      '} } });',
    ].join('\n')],
  ]);
  assert.deepEqual(deliveryViolations(sources), [
    '3:keepMail', '4:event-callback', '5:event-callback', '6:event-callback', '7:record', '8:mail-write',
    '9:outbox-write', '10:listener-pipeline-write', '13:unresolved-dispatch', '14:domain-emitter',
    '16:event-callback', '17:listener-pipeline-write', '19:unresolved-write', '20:event-callback',
    '22:keepMail', '23:keepMail', '24:keepMail', '25:event-callback', '26:keepMail', '27:keepMail', '28:keepMail',
    '29:record', '30:record', '31:unresolved-dispatch', '32:mail-write', '33:mail-write',
    '34:unresolved-write', '35:outbox-write', '41:event-callback', '42:listener-pipeline-write',
    '44:event-callback', '46:listener-pipeline-write', '48:listener-pipeline-write', '55:listener-pipeline-write',
  ].map(result => file + ':' + result).sort());
});
