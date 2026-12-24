import { expect, test } from 'vitest';
import { validateToolArgs } from './tool-schemas';

test('ai_tools.usageDays takes only the windows global.usage.summary answers', () => {
  for (const usageDays of [7, 30, 90]) expect(validateToolArgs('ai_tools', { include: ['usage'], usageDays }), String(usageDays)).toBeNull();
  for (const usageDays of [14, 45]) expect(validateToolArgs('ai_tools', { include: ['usage'], usageDays }), String(usageDays)).not.toBeNull();
});
