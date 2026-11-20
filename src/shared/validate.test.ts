import * as assert from 'node:assert/strict';
import { appBootSchema } from './contracts/appBoot';
import { validate } from './validate';

suite('Boundary validation', () => {
  test('a valid message passes and keeps fields the schema does not know', () => {
    const result = validate(appBootSchema, { route: 'chat', sessionId: 's1', addedLater: 7 });
    assert.deepEqual(result, { ok: true, value: { route: 'chat', sessionId: 's1', addedLater: 7 } });
  });

  test('an invalid message is refused with paths and kinds, never the value', () => {
    const result = validate(appBootSchema, { route: 'secret-text', sessionId: '' });
    assert.deepEqual(result, { ok: false, issues: ['route: invalid_value', 'sessionId: too_small'] });
  });

  test('a non-object is refused at the root', () => {
    assert.deepEqual(validate(appBootSchema, 'chat'), { ok: false, issues: ['(root): invalid_type'] });
  });
});
