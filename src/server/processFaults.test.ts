import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { onProcessFaults } from './processFaults';

suite('Process faults', () => {
  for (const event of ['unhandledRejection', 'uncaughtException'] as const) {
    test(`an ${event} is logged with its stack and shuts down exactly once, even when a second fault arrives`, () => {
      const source = new EventEmitter();
      const lines: string[] = [];
      let shutdowns = 0;
      onProcessFaults((line) => lines.push(line), () => shutdowns++, source);

      const first = new Error('first fault');
      source.emit(event, first);
      source.emit('uncaughtException', new Error('second fault'));

      assert.equal(shutdowns, 1);
      assert.equal(lines.length, 2);
      assert.ok(lines[0].includes(first.stack as string));
      assert.match(lines[1], /while shutting down.*second fault/);
    });
  }
});
