import { expect, test } from 'vitest';
import { OWNER_VOICE_RULE } from './voice';

test('owner voice rule tells agents to write in plain words with exact technical details separate', () => {
  expect(OWNER_VOICE_RULE).toContain('Write for the person using the product.');
  expect(OWNER_VOICE_RULE).toContain('Put exact technical evidence in the details.');
});
